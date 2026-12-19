/**
 * AssistantWhisper：悄悄话的持久门面（契约 §6）。
 *
 * 一条悄悄话的完整生命周期：
 * `new`（有真实证据）→ `accepted`（已派工/已提交 Evolution，等待 ticketId/candidateId）
 * / `ignored`（once 或 always）/ `blocked`（外部依赖未满足，原因必须具体）。
 *
 * 三条硬规矩：
 * 1. **没证据不许提**：`propose` 的 evidence 至少一条，来源在白名单里。
 * 2. **先持久登记幂等键再派工**：accept 同一键不会派第二次；崩溃后重放会接着等/重试。
 * 3. **blocked 用具体原因**，依赖恢复后 reconcile 把它放回 `new`，不用「失败」糊过去。
 * @module dsh-assistant/whisper/whispers
 */

import { StoreError } from '../scheduler/store.js'
import { isoTime } from '../scheduler/domain.js'
import {
  MAX_IDEMPOTENCY, MAX_IGNORED_KEYS, WHISPER_ID, WHISPER_KINDS, WHISPER_STATUSES,
  clip, failure, findingFromDecision, newWhisperId, normalizeAction,
  normalizeDedupeKey, normalizeEvidence, projectWhisper, success, text,
  MAX_BODY_LENGTH, MAX_TITLE_LENGTH, MAX_EVIDENCE_REF, MAX_EVIDENCE_QUOTE,
} from './domain.js'
import { decisionIndex, decisionTicketId, mergeEvidence, whisperTriggerId } from '../shared/links.js'

const storeFailure = error => error instanceof StoreError
  ? failure('dependency_missing', error.message)
  : undefined

const MAX_IDEMPOTENCY_KEY = 200

/** 日志形状归一：函数直接用；logger 对象按级别取（缺级别回退 info），日志自身抛错也吞掉。 */
function normalizeLog(log) {
  if (typeof log === 'function') {
    return (level, message) => {
      try { log(level, message) } catch {}
    }
  }
  const source = log ?? {}
  return (level, message) => {
    try {
      const target = source[level] ?? source.info
      if (typeof target === 'function') target.call(source, message)
    } catch {}
  }
}

/** 这些 blocked 原因在依赖恢复后可以自动回到 `new`；其它原因保持原状。 */
const RECOVERABLE = {
  'dependency_missing:orchestrator': 'orchestrator',
  gmail_not_connected: 'gmail',
  evolution_unavailable: 'evolution',
}

const clone = value => JSON.parse(JSON.stringify(value))

export class AssistantWhisper {
  /**
   * @param {{store: object, ignoredStore?: object, now?: () => number,
   *   readDecisions?: () => Promise<object[]>, receive?: (trigger: object) => Promise<string>,
   *   evolution?: {refine?: Function, status?: Function}, sessionId?: () => string|undefined,
   *   available?: {orchestrator?: () => boolean, gmail?: () => boolean, evolution?: () => boolean},
   *   pollMs?: number, log?: (level: string, message: string) => void}} options
   */
  constructor(options) {
    this.store = options.store
    this.ignoredStore = options.ignoredStore
    this.now = options.now ?? Date.now
    this.readDecisions = options.readDecisions
    this.receive = options.receive
    // 主路径：本机受信输入（POST /orchestrator/api/inputs）；receive 只作旧装配兜底。
    this.dispatch = options.dispatch
    this.evolution = options.evolution
    this.sessionId = options.sessionId
    this.available = options.available ?? {}
    this.pollMs = options.pollMs ?? 30_000
    this.log = normalizeLog(options.log)
    this.timer = undefined
    this.ticking = undefined
  }

  nowIso() {
    return isoTime(this.now())
  }

  ignoredKeys() {
    try {
      return this.ignoredStore?.snapshot() ?? []
    } catch (error) {
      throw error
    }
  }

  /**
   * 列表：契约 §8 GET 按时 `createdAt` 倒序。
   * @param {{status?: string, kind?: string, limit?: number}} [query]
   * @returns {Promise<object>} `{ok:true, items}`。
   */
  async list(query = {}) {
    if (query.status !== undefined && !WHISPER_STATUSES.includes(query.status)) {
      return failure('invalid_input', `status 必须是 ${WHISPER_STATUSES.join(' / ')}`)
    }
    if (query.kind !== undefined && !WHISPER_KINDS.includes(query.kind)) {
      return failure('invalid_input', `kind 必须是 ${WHISPER_KINDS.join(' / ')}`)
    }
    let items
    try {
      items = this.store.snapshot()
    } catch (error) {
      return storeFailure(error) ?? failure('dependency_missing', String(error))
    }
    const rows = items
      .filter(item => query.status === undefined || item.status === query.status)
      .filter(item => query.kind === undefined || item.kind === query.kind)
      .sort((left, right) => {
        const order = String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? ''))
        return order !== 0 ? order : String(right.id ?? '').localeCompare(String(left.id ?? ''))
      })
      .slice(0, query.limit ?? 500)
      .map(projectWhisper)
    return success({ items: rows })
  }

  /**
   * 单条投影。
   * @param {string} id 悄悄话 ID。
   * @returns {Promise<object>} `{ok:true, item}` 或 `not_found`。
   */
  async get(id) {
    if (typeof id !== 'string' || !WHISPER_ID.test(id)) return failure('invalid_input', 'id 必须是 whisper_…')
    let items
    try {
      items = this.store.snapshot()
    } catch (error) {
      return storeFailure(error) ?? failure('dependency_missing', String(error))
    }
    const record = items.find(item => item.id === id)
    return record === undefined ? failure('not_found', `没有悄悄话 ${id}`) : success({ item: projectWhisper(record) })
  }

  /**
   * 提出一条悄悄话。同 `dedupeKey` 且已有 `new`/`accepted`/`blocked` → 合并证据不新增；
   * `always` 忽略过的键直接抑制，不编新的。
   * @param {object} input `{kind,title,body?,evidence,action?,dedupeKey}`
   * @returns {Promise<object>}
   */
  async propose(input) {
    const kind = text(input?.kind)
    if (kind === undefined || !WHISPER_KINDS.includes(kind)) {
      return failure('invalid_input', `kind 必须是 ${WHISPER_KINDS.join(' / ')}`)
    }
    const title = text(input?.title)
    if (title === undefined) return failure('invalid_input', 'title 必填')
    if (title.length > MAX_TITLE_LENGTH) return failure('invalid_input', `title 最多 ${MAX_TITLE_LENGTH} 字`)
    const body = input?.body === undefined ? '' : text(input.body)
    if (input?.body !== undefined && body === undefined) return failure('invalid_input', 'body 必须是非空字符串')
    if (body !== undefined && body.length > MAX_BODY_LENGTH) return failure('invalid_input', `body 最多 ${MAX_BODY_LENGTH} 字`)
    const evidence = normalizeEvidence(input?.evidence)
    if (evidence.ok !== true) return evidence
    const action = normalizeAction(input?.action)
    if (action.ok !== true) return action
    const dedupeKey = normalizeDedupeKey(input?.dedupeKey)
    if (dedupeKey.ok !== true) return dedupeKey

    let ignored
    try {
      ignored = new Set(this.ignoredKeys())
    } catch (error) {
      return storeFailure(error) ?? failure('dependency_missing', String(error))
    }
    if (ignored.has(dedupeKey.value)) {
      const existing = this.store.snapshot().find(item => item.dedupeKey === dedupeKey.value)
      return success({
        item: existing === undefined ? undefined : projectWhisper(existing),
        duplicate: true,
        suppressed: true,
      })
    }

    let result
    try {
      result = await this.store.mutate((items) => {
        const now = this.nowIso()
        const existing = items.find(item => item.dedupeKey === dedupeKey.value
          && ['new', 'accepted', 'blocked'].includes(item.status))
        if (existing !== undefined) {
          const merged = mergeEvidence(existing.evidence, evidence.value)
          if (JSON.stringify(merged) !== JSON.stringify(existing.evidence)) {
            existing.evidence = merged
            existing.version += 1
            existing.updatedAt = now
          }
          return { item: projectWhisper(existing), duplicate: true }
        }
        const record = {
          id: newWhisperId(),
          version: 1,
          kind,
          evidence: evidence.value,
          title,
          body: body ?? '',
          ...(action.value === undefined ? {} : { action: action.value }),
          status: 'new',
          dedupeKey: dedupeKey.value,
          createdAt: now,
          updatedAt: now,
          history: [{ at: now, status: 'new' }],
          idempotency: [],
        }
        items.push(record)
        return { item: projectWhisper(record), duplicate: false }
      })
    } catch (error) {
      return storeFailure(error) ?? failure('dependency_missing', String(error))
    }
    return success(result)
  }

  /**
   * 把一条「桌面发现」（旧观察）转成悄悄话。
   *
   * 这是给**同进程的其他插件**用的内部入口：dsh-daily 的早间 digest 直接调它，
   * 不走 `/dsh-assistant/api/whispers`（那条路只认已登录面板的同源 cookie）。
   *
   * 映射是确定性的，所以同一条发现反复转只会命中已有记录：
   * 来源类型用 `user`（桌面上的东西是主人自己的），`ref` 写观察位置，
   * `dedupeKey` 用观察 id。
   * @param {{id: string, label: string, location?: string, text?: string, firstSeen?: string}} finding 一条桌面观察。
   * @returns {Promise<object>} 与 `propose` 相同的结果形状。
   */
  async proposeDiscovery(finding) {
    const id = text(String(finding?.id ?? '').trim())
    if (id === undefined) return failure('invalid_input', '发现缺少 id')
    const label = text(String(finding?.label ?? '').trim())
    if (label === undefined) return failure('invalid_input', '发现缺少 label')
    const location = text(String(finding?.location ?? '').trim())
    const explanation = text(String(finding?.text ?? '').trim())
    const firstSeen = text(String(finding?.firstSeen ?? '').trim())
    return this.propose({
      kind: 'finding',
      title: clip(label, MAX_TITLE_LENGTH),
      ...(explanation === undefined ? {} : { body: clip('推断：' + explanation, MAX_BODY_LENGTH) }),
      evidence: [{
        sourceType: 'user',
        ref: clip('桌面：' + (location ?? '未知位置'), MAX_EVIDENCE_REF),
        ...(explanation === undefined ? {} : { quote: clip(explanation, MAX_EVIDENCE_QUOTE) }),
        ...(firstSeen === undefined ? {} : { at: firstSeen }),
      }],
      dedupeKey: 'desktop:' + id,
    })
  }

  /**
   * 接受一条悄悄话：先持久登记幂等键，再派工/提交 Evolution。
   *
   * 同一 `idempotencyKey` 重放（双击、崩溃恢复、切页重试）不会派第二次；已完成时
   * 返回同一个 `ticketId`/`candidateId` 与 `duplicate:true`。
   * @param {{id: string, idempotencyKey?: string, expectedVersion?: number}} command
   * @returns {Promise<object>}
   */
  async accept(command) {
    const id = command?.id
    if (typeof id !== 'string' || !WHISPER_ID.test(id)) return failure('invalid_input', 'id 必须是 whisper_…')
    const key = text(command?.idempotencyKey)
    if (key === undefined) return failure('invalid_input', 'accept 需要 idempotencyKey（先登记再派工）')
    if (key.length > MAX_IDEMPOTENCY_KEY) return failure('invalid_input', `idempotencyKey 最多 ${MAX_IDEMPOTENCY_KEY} 字`)

    let prepared
    try {
      prepared = await this.store.mutate((items) => {
        const record = items.find(item => item.id === id)
        if (record === undefined) return { missing: true }
        record.idempotency = record.idempotency ?? []
        const entry = record.idempotency.find(item => item.key === key)
        if (record.status === 'ignored') return { refused: '已忽略的悄悄话不能再接受' }
        if (record.status === 'blocked' && entry === undefined) {
          return { blocked: record.blockedReason ?? 'dependency_missing:unknown' }
        }
        if (entry?.state === 'done') {
          return {
            replay: {
              item: projectWhisper(record),
              duplicate: true,
              ...(record.ticketId === undefined ? {} : { ticketId: record.ticketId }),
              ...(record.candidateId === undefined ? {} : { candidateId: record.candidateId }),
            },
          }
        }
        if (record.status === 'accepted') {
          return {
            replay: {
              item: projectWhisper(record),
              duplicate: true,
              ...(record.ticketId === undefined ? {} : { ticketId: record.ticketId }),
              ...(record.candidateId === undefined ? {} : { candidateId: record.candidateId }),
            },
          }
        }
        if (entry === undefined) {
          // 先在盘上登记「这个键正在派工」，再出网；崩溃后重放能看到它。
          record.idempotency.push({ key, at: this.nowIso(), state: 'pending', scope: 'accept' })
          record.idempotency = record.idempotency.slice(-MAX_IDEMPOTENCY)
        }
        return { record: clone(record) }
      })
    } catch (error) {
      return storeFailure(error) ?? failure('dependency_missing', String(error))
    }

    if (prepared.missing === true) return failure('not_found', `没有悄悄话 ${id}`)
    if (prepared.refused !== undefined) return failure('invalid_input', prepared.refused)
    if (prepared.blocked !== undefined) return failure('dependency_missing', prepared.blocked)
    if (prepared.replay !== undefined) return success(prepared.replay)

    const record = prepared.record
    let outcome
    try {
      outcome = record.kind === 'capability'
        ? await this.submitCapability(record)
        : await this.dispatchFinding(record)
    } catch (error) {
      outcome = { blocked: typeof error?.code === 'string' ? error.code : `dependency_missing:${error?.message ?? 'unknown'}` }
    }

    try {
      const applied = await this.store.mutate((items) => {
        const current = items.find(item => item.id === id)
        if (current === undefined) return { missing: true }
        const entry = (current.idempotency ?? []).find(item => item.key === key)
        const now = this.nowIso()
        if (outcome.blocked !== undefined) {
          current.status = 'blocked'
          current.blockedReason = outcome.blocked
          current.history = [...(current.history ?? []), { at: now, status: 'blocked', reason: outcome.blocked }].slice(-20)
          current.version += 1
          current.updatedAt = now
          if (entry !== undefined) {
            entry.state = 'blocked'
            entry.reason = outcome.blocked
            entry.at = now
          }
          return { blocked: outcome.blocked, item: projectWhisper(current) }
        }
        current.status = 'accepted'
        current.history = [...(current.history ?? []), { at: now, status: 'accepted' }].slice(-20)
        delete current.blockedReason
        current.decidedAt = current.decidedAt ?? now
        current.version += 1
        current.updatedAt = now
        if (outcome.ticketId !== undefined) current.ticketId = outcome.ticketId
        if (outcome.candidateId !== undefined) current.candidateId = outcome.candidateId
        if (outcome.triggerId !== undefined) current.triggerId = outcome.triggerId
        if (outcome.evolutionRequestId !== undefined) current.evolutionRequestId = outcome.evolutionRequestId
        if (entry !== undefined) {
          entry.state = 'done'
          entry.at = now
          if (outcome.ticketId !== undefined) entry.ticketId = outcome.ticketId
          if (outcome.candidateId !== undefined) entry.candidateId = outcome.candidateId
        }
        return { item: projectWhisper(current) }
      })
      if (applied.missing === true) return failure('not_found', `没有悄悄话 ${id}`)
      if (applied.blocked !== undefined) return failure('dependency_missing', applied.blocked)
      return success({
        item: applied.item,
        duplicate: false,
        ...(applied.item.ticketId === undefined ? {} : { ticketId: applied.item.ticketId }),
        ...(applied.item.candidateId === undefined ? {} : { candidateId: applied.item.candidateId }),
      })
    } catch (error) {
      return storeFailure(error) ?? failure('dependency_missing', String(error))
    }
  }

  /**
   * 派一条「发现/建议」给 Superagent 主会话；返回触发 ID，ticketId 之后由 reconcile 锚定。
   *
   * 主路径是本机受信输入（`dispatch`）：宿主返回的 `triggerId` 才是记录里的那个（跨重启稳定），
   * `duplicate` 不算失败。只有没装配 `dispatch` 时（单测、旧装配）才退回 `receive`。
   * @param {object} record 悄悄话记录。
   * @returns {Promise<{triggerId: string}>}
   */
  async dispatchFinding(record) {
    if (typeof this.dispatch === 'function') {
      const dedupeKey = whisperTriggerId(record.id, record.version)
      const text = [record.title, record.body].filter(item => typeof item === 'string' && item !== '').join('\n\n')
      const submitted = await this.dispatch({
        dedupeKey,
        externalEventId: dedupeKey,
        text,
        actor: 'assistant',
        note: 'personal-assistant:whisper',
      })
      if (submitted.ok === true) return { triggerId: submitted.triggerId }
      // 宿主明确拒绝（400）要原样带回页面，不换条路假装成功。
      if (submitted.code !== 'dependency_missing' || typeof this.receive !== 'function') {
        // 宿主 400 的原始码（source_not_trusted / subject_mismatch / invalid）要留在 blocked 原因里：只写 adapter_refused 看不出是哪一条被拒。
        const raw = typeof submitted.reason === 'string' ? submitted.reason : ''
        const detail = raw.includes(':') ? raw.slice(raw.indexOf(':') + 1) : ''
        const code = submitted.code === 'dependency_missing'
          ? 'dependency_missing:orchestrator'
          : (detail === '' ? submitted.code : `${submitted.code}:${detail}`)
        throw Object.assign(new Error(submitted.message ?? '派工失败'), { code, reason: submitted.reason })
      }
      // 通道不可用（端口没起/网络断）才退回旧 receive：契约 §1 的兜底，记录里照样带 triggerId。
    }
    if (typeof this.receive !== 'function') throw Object.assign(new Error('没有 orchestrator 派工口'), { code: 'dependency_missing:orchestrator' })
    const triggerId = whisperTriggerId(record.id, record.version)
    const received = await this.receive({
      id: triggerId,
      source: 'assistant',
      threads: [{ source: 'assistant', id: record.id }],
      actor: { source: 'assistant', id: '' },
      human: false,
      at: this.nowIso(),
      text: [record.title, record.body].filter(item => typeof item === 'string' && item !== '').join('\n\n'),
      meta: {
        whisperId: record.id,
        whisperVersion: record.version,
        kind: record.kind,
        dedupeKey: record.dedupeKey,
        evidence: record.evidence,
      },
    })
    if (received === 'filtered') throw Object.assign(new Error('派工被接收范围筛掉了'), { code: 'scope_filtered' })
    if (received !== 'stored' && received !== 'duplicate') {
      throw Object.assign(new Error(`orchestrator 回执不可识别：${String(received)}`), { code: 'dependency_missing:orchestrator' })
    }
    return { triggerId }
  }

  /** 能力提案：Dream 链路已退役，明确拒绝而不是留一个永远等不到候选的请求。 */
  async submitCapability(record) {
    if (typeof this.evolution?.refine !== 'function') {
      throw Object.assign(new Error('Evolution 接口不可用'), { code: 'evolution_unavailable' })
    }
    const instructions = [
      `个人助手发现能力缺口：${record.title}`,
      record.body === '' ? undefined : record.body,
      `证据：${record.evidence.map(item => `${item.sourceType}:${item.ref}`).join('，')}`,
      '请评估是否值得沉淀为 skill 或 persona 候选；这里只提交请求，发布仍需人工批准。',
    ].filter(item => item !== undefined).join('\n')
    let response
    try {
      response = await this.evolution.refine({
        instructions: clip(instructions, 8000),
        sessionId: this.sessionId?.(),
        whisperId: record.id,
        evidence: record.evidence,
      })
    } catch (error) {
      // A retired producer is a product state, not a transient outage: keep its code and message.
      if (error?.code === 'evolution_retired') throw error
      throw Object.assign(new Error(`Evolution refine 失败：${error?.message ?? String(error)}`), { code: 'evolution_unavailable' })
    }
    const evolutionRequestId = text(response?.requestId ?? response?.id)
    if (evolutionRequestId === undefined) {
      throw Object.assign(new Error('Evolution refine 没有回请求 ID'), { code: 'evolution_unavailable' })
    }
    const candidateId = text(response?.candidateId)
    return {
      evolutionRequestId,
      ...(candidateId === undefined ? {} : { candidateId }),
    }
  }

  /**
   * 忽略一条悄悄话。`scope:'always'` 把 dedupeKey 放进永久抑制集合，同一事实不再提；
   * `once` 只影响这一条。
   * @param {{id: string, idempotencyKey?: string, scope?: 'once'|'always', reason?: string}} command
   * @returns {Promise<object>}
   */
  async ignore(command) {
    const id = command?.id
    if (typeof id !== 'string' || !WHISPER_ID.test(id)) return failure('invalid_input', 'id 必须是 whisper_…')
    const key = text(command?.idempotencyKey)
    if (key === undefined) return failure('invalid_input', 'ignore 需要 idempotencyKey')
    const scope = command?.scope ?? 'once'
    if (scope !== 'once' && scope !== 'always') return failure('invalid_input', "scope 必须是 'once' 或 'always'")
    const reason = command?.reason === undefined ? undefined : text(command.reason)

    let result
    try {
      result = await this.store.mutate((items) => {
        const record = items.find(item => item.id === id)
        if (record === undefined) return { missing: true }
        if (record.status === 'accepted') return { conflict: '这条已经派过工单，不能再忽略' }
        record.idempotency = record.idempotency ?? []
        const entry = record.idempotency.find(item => item.key === key)
        if (entry?.state === 'done') return { replay: { item: projectWhisper(record), duplicate: true } }
        if (entry === undefined) {
          record.idempotency.push({ key, at: this.nowIso(), state: 'done', scope })
          record.idempotency = record.idempotency.slice(-MAX_IDEMPOTENCY)
        }
        if (record.status !== 'ignored') {
          record.status = 'ignored'
          record.history = [...(record.history ?? []), { at: this.nowIso(), status: 'ignored' }].slice(-20)
          record.decidedAt = this.nowIso()
          record.version += 1
          record.updatedAt = record.decidedAt
          if (reason !== undefined) record.ignoreReason = reason
        }
        return { item: projectWhisper(record), dedupeKey: record.dedupeKey, duplicate: false }
      })
    } catch (error) {
      return storeFailure(error) ?? failure('dependency_missing', String(error))
    }
    if (result.missing === true) return failure('not_found', `没有悄悄话 ${id}`)
    if (result.conflict !== undefined) return failure('version_conflict', result.conflict)
    if (result.refused !== undefined) return failure('invalid_input', result.refused)
    if (result.duplicate === true) return success({ item: result.item, duplicate: true })

    if (scope === 'always' && typeof result.dedupeKey === 'string' && this.ignoredStore !== undefined) {
      try {
        await this.ignoredStore.mutate((keys) => {
          if (!keys.includes(result.dedupeKey)) keys.push(result.dedupeKey)
          const overflow = keys.length - MAX_IGNORED_KEYS
          if (overflow > 0) keys.splice(0, overflow)
        })
      } catch (error) {
        this.log('warn', `assistant: 永久忽略键写入失败：${String(error)}`)
      }
    }
    return success({ item: result.item, duplicate: false })
  }

  /**
   * 一轮对账：拉决策 → propose 新发现 / 回写 ticketId / 轮询能力候选 / 恢复 blocked。
   * @returns {Promise<object>} `{ok:true, proposed, anchored, candidates, recovered, problems}`。
   */
  async reconcile() {
    if (this.ticking !== undefined) return this.ticking
    this.ticking = this.reconcileOnce().finally(() => { this.ticking = undefined })
    return this.ticking
  }

  async reconcileOnce() {
    const problems = []
    let decisions
    if (typeof this.readDecisions === 'function') {
      try {
        decisions = await this.readDecisions()
      } catch (error) {
        problems.push({
          code: typeof error?.code === 'string' ? error.code : 'dependency_missing',
          message: `读决策失败：${error?.message ?? String(error)}`,
        })
      }
    } else {
      problems.push({ code: 'dependency_missing', message: '没有决策读取器，发现来源不可用' })
    }

    const proposed = decisions === undefined ? 0 : await this.proposeFromDecisions(decisions)
    const anchored = decisions === undefined ? 0 : await this.anchorTickets(decisionIndex(decisions), problems)
    const candidates = await this.pollCandidates(problems)
    const recovered = await this.recoverBlocked()
    let count
    try {
      count = this.store.snapshot().length
    } catch (error) {
      return storeFailure(error) ?? failure('dependency_missing', String(error))
    }
    return success({ proposed, anchored, candidates, recovered, count, problems })
  }

  /** 从决策里提新发现：只认 Gmail 线程、证据齐全的；同一 dedupeKey 合并不新增。 */
  async proposeFromDecisions(decisions) {
    const findings = []
    for (const decision of decisions ?? []) {
      const finding = findingFromDecision(decision)
      if (finding !== undefined) findings.push(finding)
    }
    if (findings.length === 0) return 0
    let ignored
    try {
      ignored = new Set(this.ignoredKeys())
    } catch {
      ignored = new Set()
    }
    let created = 0
    try {
      await this.store.mutate((items) => {
        const now = this.nowIso()
        for (const finding of findings) {
          if (ignored.has(finding.dedupeKey)) continue
          const existing = items.find(item => item.dedupeKey === finding.dedupeKey
            && ['new', 'accepted', 'blocked'].includes(item.status))
          if (existing !== undefined) {
            const merged = mergeEvidence(existing.evidence, finding.evidence)
            if (JSON.stringify(merged) !== JSON.stringify(existing.evidence)) {
              existing.evidence = merged
              existing.version += 1
              existing.updatedAt = now
            }
            continue
          }
          items.push({
            id: newWhisperId(),
            version: 1,
            kind: 'finding',
            evidence: finding.evidence,
            title: finding.title,
            body: finding.body,
            status: 'new',
            dedupeKey: finding.dedupeKey,
            createdAt: now,
            updatedAt: now,
            idempotency: [],
          })
          created += 1
        }
      })
    } catch (error) {
      this.log('warn', `assistant: 写入发现失败：${String(error)}`)
      return 0
    }
    return created
  }

  /** 把已接受的悄悄话按 triggerId 锚到真实工单。 */
  async anchorTickets(index, problems) {
    if (index.size === 0) return 0
    let items
    try {
      items = this.store.snapshot()
    } catch (error) {
      problems.push({ code: 'dependency_missing', message: String(error) })
      return 0
    }
    const anchors = []
    for (const record of items) {
      if (record.status !== 'accepted' || record.ticketId !== undefined) continue
      if (typeof record.triggerId !== 'string') continue
      const decision = index.get(record.triggerId)
      if (decision === undefined) continue
      const ticketId = decisionTicketId(decision)
      if (ticketId !== undefined) anchors.push({ id: record.id, ticketId })
    }
    if (anchors.length === 0) return 0
    try {
      await this.store.mutate((records) => {
        const now = this.nowIso()
        for (const anchor of anchors) {
          const record = records.find(item => item.id === anchor.id)
          if (record === undefined || record.status !== 'accepted' || record.ticketId !== undefined) continue
          record.ticketId = anchor.ticketId
          record.version += 1
          record.updatedAt = now
        }
      })
    } catch (error) {
      problems.push({ code: 'dependency_missing', message: String(error) })
      return 0
    }
    return anchors.length
  }

  /** 能力提案：向 Evolution 要候选；拿到就把 candidateId 回写。 */
  async pollCandidates(problems) {
    if (typeof this.evolution?.status !== 'function') return 0
    let items
    try {
      items = this.store.snapshot()
    } catch (error) {
      problems.push({ code: 'dependency_missing', message: String(error) })
      return 0
    }
    const waiting = items.filter(item => item.kind === 'capability' && item.status === 'accepted'
      && item.candidateId === undefined && typeof item.evolutionRequestId === 'string')
    if (waiting.length === 0) return 0
    let status
    try {
      status = await this.evolution.status()
    } catch (error) {
      problems.push({ code: 'evolution_unavailable', message: `读 Evolution 状态失败：${error?.message ?? String(error)}` })
      return 0
    }
    const runs = Array.isArray(status?.runs) ? status.runs : []
    const updates = []
    for (const record of waiting) {
      const run = runs.find(item => item?.requestId === record.evolutionRequestId)
      const candidate = (run?.candidates ?? []).find(item => typeof item?.id === 'string' && item.id !== '')
      if (candidate !== undefined) updates.push({ id: record.id, candidateId: candidate.id })
    }
    if (updates.length === 0) return 0
    try {
      await this.store.mutate((records) => {
        const now = this.nowIso()
        for (const update of updates) {
          const record = records.find(item => item.id === update.id)
          if (record === undefined || record.candidateId !== undefined) continue
          record.candidateId = update.candidateId
          record.version += 1
          record.updatedAt = now
        }
      })
    } catch (error) {
      problems.push({ code: 'dependency_missing', message: String(error) })
      return 0
    }
    return updates.length
  }

  /** blocked → new：只在具体依赖恢复时；不可恢复的原因保持原状。探针可以是异步的。 */
  async recoverBlocked() {
    let items
    try {
      items = this.store.snapshot()
    } catch {
      return 0
    }
    const blocked = items.filter(item => item.status === 'blocked' && RECOVERABLE[item.blockedReason] !== undefined)
    if (blocked.length === 0) return 0
    const probes = new Map()
    const recoverable = []
    for (const record of blocked) {
      const name = RECOVERABLE[record.blockedReason]
      const probe = this.available[name]
      if (typeof probe !== 'function') continue
      if (!probes.has(name)) {
        probes.set(name, Promise.resolve()
          .then(() => probe())
          .then(value => value === true, () => false))
      }
      if (await probes.get(name)) recoverable.push(record)
    }
    if (recoverable.length === 0) return 0
    try {
      await this.store.mutate((records) => {
        const now = this.nowIso()
        for (const record of recoverable) {
          const current = records.find(item => item.id === record.id)
          if (current === undefined || current.status !== 'blocked') continue
          current.status = 'new'
          current.history = [...(current.history ?? []), { at: now, status: 'new' }].slice(-20)
          delete current.blockedReason
          delete current.decidedAt
          current.version += 1
          current.updatedAt = now
        }
      })
    } catch {
      return 0
    }
    return recoverable.length
  }

  /** 起发现轮询；`unref()` 不拖进程，卸载时 `stop()`。 */
  start() {
    if (this.timer !== undefined) return
    this.timer = setInterval(() => {
      try {
        this.reconcile().catch(error => this.log('warn', `assistant: 悄悄话轮询失败：${String(error)}`))
      } catch (error) {
        this.log('warn', `assistant: 悄悄话轮询异常：${String(error)}`)
      }
    }, this.pollMs)
    this.timer.unref?.()
  }

  stop() {
    if (this.timer === undefined) return
    clearInterval(this.timer)
    this.timer = undefined
  }

  get polling() {
    return this.timer !== undefined
  }
}


