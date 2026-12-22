/**
 * AssistantWork：个人助手的持久目标门面（工作 / 生活共用，domain 区分）。
 *
 * 契约见 `docs/personal-assistant-contract.md` §5 与 §3。这个类不碰 DSH、不碰 HTTP，
 * 只依赖三样可替换的东西：存储（复用 `scheduler/store.js`）、调度门面
 * （`assistantScheduler`，用于续排与级联暂停/恢复/取消）、工单读取器（E4 装配时注入
 * Superagent `SourceContext.tickets.get`；测试用夹具）。页面、主会话工具、测试都只从
 * 这一层读写。
 *
 * 四条硬规矩（每条都有对应测试）：
 * 1. **用户原话不改写**：`statement` 非空且已 trim 才收，存进去一个字符都不改。
 * 2. **成功条件未被显式判定满足不得 `complete`**：`complete` 的 `satisfied` 必须逐条覆盖。
 * 3. **一次执行只记一次进度**：同一 `ticketId` 不会重复进 `progress`；`advance`/`complete`
 *    带 `idempotencyKey` 时重放返回同一结果。
 * 4. **不误标完成**：工单结束只写 `lastRun.outcome` 与一条 `progress`；成功条件未满足就
 *    `assistantScheduler.upsert` 安排下一次检查（`nextCheckAt`），状态保持 `active`。
 * @module dsh-assistant/work/goals
 */

import { businessId, isoTime, success, failure, instantMs } from '../scheduler/domain.js'

/**
 * 统一日志形状：函数直接用；Cordis logger 对象按级别取（缺级别回退 info）。
 *
 * 调用方可能传 `(level, message) => void`，也可能直接传 logger 对象；这里归一，
 * 并且连「logger 自己抛错」也吞掉——后台轮询里的日志绝不允许变成致命错误。
 * @param {Function|object|undefined} log
 * @returns {(level: string, message: string) => void}
 */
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
import { StoreError } from '../scheduler/store.js'
import {
  decisionIndex, decisionSkipReason, decisionTicketId, triggerIdOfSlot,
} from '../shared/links.js'
import {
  DEFAULT_CONTINUATION_MS, GOAL_DOMAINS, GOAL_ID, GOAL_ID_PREFIX, GOAL_STATUSES, MAX_ARTIFACT_REF, MAX_IDEMPOTENCY_KEYS,
  MAX_PROGRESS_NOTE, MAX_STATEMENT_LENGTH, continuationInput, isPlainObject, isTerminalState,
  materializeWindows, normalizeAllowedWindows, normalizeCriteria, normalizeEstimate, normalizeInstant,
  normalizeSatisfied, progressNote, projectGoal, text, ticketExecutionState,
} from './domain.js'

/** 单个文件的条数上限：目标记录不该无限长。 */
const LIST_LIMIT = 500

/** 每个目标最多记住多少条待认领触发 ID（安排只留最近 20 个槽位，这里再兜一层）。 */
const MAX_PENDING_TRIGGERS = 40

/** 把 StoreError 映射成冻结错误码：存储坏了是宿主问题，不是调用方的输入问题。 */
const storeFailure = error => error instanceof StoreError
  ? failure('dependency_missing', error.message)
  : undefined

/** 宿主时区：没有 allowedWindows 时的兜底（不写死 UTC 到冻结字段 `timeZone` 里）。 */
export function hostTimeZone() {
  try {
    const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof zone === 'string' && zone !== '' ? zone : 'UTC'
  } catch {
    return 'UTC'
  }
}

/** 深拷贝纯数据结果：幂等重放不能把同一份对象反复交给调用方改。 */
const clone = value => JSON.parse(JSON.stringify(value))

export class AssistantWork {
  /**
   * @param {{store: object, now?: () => number, readTicket?: (id: string) => object|undefined,
   *   readDecisions?: () => Promise<object[]>, scheduler?: object, sessionId?: () => string|undefined,
   *   planNext?: Function, pollMs?: number, continuationMs?: number,
   *   log?: (level: string, message: string) => void}} options
   *   `readTicket` 读真实例工单（Superagent `SourceContext.tickets.get`）；`readDecisions` 读
   *   Superagent 决策列表（`/orchestrator/api/decisions`，每一项含 `triggerIds` 与 `ticketId`），
   *   用来把派工触发锚到工单；`scheduler` 是 `AssistantScheduler`，缺省时续排返回
   *   `dependency_missing`；`planNext` 是 E3 的选窗注入点（返回
   *   `{at, timeZone?, title?, instruction?, sessionId?}`，`{ok:false}` 或 `undefined`）。
   */
  constructor(options) {
    this.store = options.store
    this.now = options.now ?? Date.now
    this.readTicket = options.readTicket
    this.readDecisions = options.readDecisions
    this.scheduler = options.scheduler
    this.sessionId = options.sessionId
    this.planNext = options.planNext
    this.pollMs = options.pollMs ?? 30_000
    this.continuationMs = options.continuationMs ?? DEFAULT_CONTINUATION_MS
    this.log = normalizeLog(options.log)
    this.timer = undefined
    this.reconciling = undefined
  }

  /**
   * 查询目标投影。
   * @param {{status?: string, dueBefore?: string, limit?: number}} [query] 过滤条件。
   * @returns {Promise<object>} `{ok:true, items}`，按 `updatedAt` 降序。
   */
  async list(query = {}) {
    if (query.status !== undefined && !GOAL_STATUSES.includes(query.status)) {
      return failure('invalid_input', `status 必须是 ${GOAL_STATUSES.join(' / ')}`)
    }
    const dueBefore = query.dueBefore === undefined ? undefined : instantMs(query.dueBefore)
    if (query.dueBefore !== undefined && dueBefore === undefined) {
      return failure('invalid_input', 'dueBefore 要写成带偏移的 ISO 时刻')
    }
    const limit = query.limit ?? LIST_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > LIST_LIMIT) {
      return failure('invalid_input', `limit 必须是 1–${LIST_LIMIT} 的整数`)
    }
    let items
    try {
      items = this.store.snapshot()
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
    if (query.status !== undefined) items = items.filter(item => item.status === query.status)
    if (dueBefore !== undefined) {
      items = items.filter(item => item.nextCheckAt !== undefined && Date.parse(item.nextCheckAt) <= dueBefore)
    }
    const ordered = [...items].sort((left, right) => {
      const byUpdated = String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? ''))
      return byUpdated !== 0 ? byUpdated : left.id.localeCompare(right.id)
    })
    return success({ items: ordered.slice(0, limit).map(projectGoal) })
  }

  /**
   * 读一条目标（只读快照，不写盘）。
   * @param {string} id 业务 ID（`goal_…`）。
   * @returns {Promise<object>} `{ok:true, item}` 或冻结错误。
   */
  async get(id) {
    if (typeof id !== 'string' || !GOAL_ID.test(id)) return failure('invalid_input', 'id 必须写成 goal_…')
    let items
    try {
      items = this.store.snapshot()
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
    const record = items.find(item => item.id === id)
    return record === undefined ? failure('not_found', `没有目标 ${id}`) : success({ item: projectGoal(record) })
  }

  /**
   * 新建或更新目标。
   *
   * 无 `id` = 新建（`statement` 与 `successCriteria` 必填）；有 `id` = 更新
   * （`expectedVersion` 必填，变了就 `version_conflict`）。状态只能走 `pause` / `resume` /
   * `complete`，`upsert` 里出现非 `active` 的 `status` 一律拒收——否则完成守卫会被绕过。
   * @param {object} input 见契约 §5。
   * @returns {Promise<object>} `{ok:true, item, created, version}` 或冻结错误。
   */
  async upsert(input) {
    if (!isPlainObject(input)) return failure('invalid_input', 'upsert 需要对象')
    if (input.id !== undefined) return this.updateRecord(input)
    const checked = checkedCreate(input)
    if (checked.ok !== true) return checked
    try {
      return await this.createRecord(checked.value)
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
  }

  /**
   * 暂停：状态 `paused`，并**尽力**把该目标下所有 active 安排一起暂停。
   *
   * 目标状态先落盘，安排失败只进 `problems`，不阻断、不吞。已经暂停的再暂停是幂等成功，
   * 但仍会重试级联（可能有后来新建的安排）。
   * @param {{id: string, expectedVersion?: number, idempotencyKey?: string}} command 命令。
   * @returns {Promise<object>} `{ok:true, item, version, problems?}` 或冻结错误。
   */
  async pause(command) {
    const result = await this.command(command, async record => {
      if (record.status === 'done') return failure('invalid_input', '已完成的目标不能暂停')
      if (record.status !== 'paused') {
        record.status = 'paused'
        record.version += 1
        record.updatedAt = isoTime(this.now())
      }
      return success({ item: projectGoal(record), version: record.version })
    })
    if (result.ok !== true) return result
    const problems = await this.applyToSchedules(result.item, 'pause')
    return withProblems(result, problems)
  }

  /**
   * 恢复：状态回到 `active`，并**尽力**把该目标下 paused 的安排重新装载。
   *
   * 一次性规则若原时刻已经过去，用 `nextCheckAt`（仍是将来时）或兜底间隔重算 `at`，
   * 不把过去时刻塞回调度器。
   * @param {{id: string, expectedVersion?: number, idempotencyKey?: string}} command 命令。
   * @returns {Promise<object>} `{ok:true, item, version, problems?}` 或冻结错误。
   */
  async resume(command) {
    const result = await this.command(command, async record => {
      if (record.status === 'done') return failure('invalid_input', '已完成的目标不能恢复')
      if (record.status !== 'active') {
        record.status = 'active'
        delete record.blockedReason
        record.version += 1
        record.updatedAt = isoTime(this.now())
      }
      return success({ item: projectGoal(record), version: record.version })
    })
    if (result.ok !== true) return result
    const problems = await this.applyToSchedules(result.item, 'resume')
    return withProblems(result, problems)
  }

  /**
   * 完成：只有 `satisfied` 逐条覆盖全部成功条件才置 `done`，并尽力取消该目标的活跃安排。
   *
   * 多报、漏报都回 `invalid_input` 且目标保持不变（矛盾项会逐条说明）。已完成再完成
   * 是幂等成功（不加版本）。
   * @param {{id: string, expectedVersion?: number, idempotencyKey?: string, satisfied: string[]}} command 命令。
   * @returns {Promise<object>} `{ok:true, item, version}` 或冻结错误。
   */
  async complete(command) {
    const checked = normalizeSatisfied(command?.satisfied)
    if (checked.ok !== true) return checked
    const satisfied = checked.value
    const result = await this.command(command, async record => {
      if (record.status === 'done') return success({ item: projectGoal(record), version: record.version })
      const missing = record.successCriteria.filter(item => !satisfied.includes(item))
      const unknown = satisfied.filter(item => !record.successCriteria.includes(item))
      if (missing.length > 0 || unknown.length > 0) {
        const parts = []
        if (missing.length > 0) parts.push(`未满足：${missing.join('；')}`)
        if (unknown.length > 0) parts.push(`不属于成功条件：${unknown.join('；')}`)
        return failure('invalid_input', `成功条件未被显式判定满足，不能完成（${parts.join('；')}）`)
      }
      record.status = 'done'
      delete record.nextCheckAt
      record.version += 1
      record.updatedAt = isoTime(this.now())
      return success({ item: projectGoal(record), version: record.version })
    })
    if (result.ok === true && result.item?.status === 'done') {
      const problems = await this.applyToSchedules(result.item, 'cancel')
      return withProblems(result, problems)
    }
    return result
  }

  /**
   * 推进：记一条进度；带 `ticketId` 时同时写 `lastRun`，作为「这一次执行」的锚点。
   *
   * 同一 `ticketId` 第二次推进直接回 `duplicate: true`，不重复计入 `progress`；
   * 带 `idempotencyKey` 的重放返回第一次的结果。已完成的目标不再接受推进。
   * @param {{id: string, expectedVersion?: number, idempotencyKey?: string, note?: string,
   *   ticketId?: string, artifactRef?: string}} command 命令。
   * @returns {Promise<object>} `{ok:true, item, version}` 或冻结错误。
   */
  /**
   * 彻底删除目标：confirm 必须等于 id；只删目标记录本身，看板/卡片由宿主路由在备份后清理。
   * @param {{id:string, confirm:string, expectedVersion?:number}} command
   * @returns {Promise<object>}
   */
  async delete(command) {
    const id = typeof command?.id === 'string' ? command.id.trim() : ''
    if (id === '') return failure('invalid_input', '删除目标需要 id')
    if (command?.confirm !== id) return failure('invalid_input', '删除目标需要 confirm 等于目标 id')
    try {
      return await this.store.mutate(items => {
        const index = items.findIndex(item => item.id === id)
        if (index < 0) return failure('not_found', `没有目标 ${id}`)
        const [record] = items.splice(index, 1)
        return success({ item: record, deleted: true, id })
      })
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
  }

  async advance(command) {
    const note = command?.note === undefined ? undefined : text(command.note)
    if (command?.note !== undefined && note === undefined) return failure('invalid_input', 'note 必须是非空字符串')
    if (note !== undefined && note.length > MAX_PROGRESS_NOTE) return failure('invalid_input', `note 最多 ${MAX_PROGRESS_NOTE} 字`)
    const ticketId = command?.ticketId === undefined ? undefined : text(command.ticketId)
    if (command?.ticketId !== undefined && ticketId === undefined) return failure('invalid_input', 'ticketId 必须是非空字符串')
    const artifactRef = command?.artifactRef === undefined ? undefined : text(command.artifactRef)
    if (command?.artifactRef !== undefined && artifactRef === undefined) return failure('invalid_input', 'artifactRef 必须是非空字符串')
    if (artifactRef !== undefined && artifactRef.length > MAX_ARTIFACT_REF) {
      return failure('invalid_input', `artifactRef 最多 ${MAX_ARTIFACT_REF} 字`)
    }
    if (note === undefined && ticketId === undefined) return failure('invalid_input', 'advance 需要 note 或 ticketId')
    return this.command(command, async record => {
      if (record.status === 'done') return failure('invalid_input', '已完成的目标不能再推进')
      const progress = record.progress ?? []
      if (ticketId !== undefined && progress.some(entry => entry.ticketId === ticketId)) {
        return success({ item: projectGoal(record), version: record.version, duplicate: true })
      }
      const at = isoTime(this.now())
      progress.push({
        at,
        note: note ?? progressNote(ticketId, 'running'),
        ...(ticketId === undefined ? {} : { ticketId }),
        ...(artifactRef === undefined ? {} : { artifactRef }),
      })
      record.progress = progress
      if (ticketId !== undefined) record.lastRun = { at, ticketId }
      record.version += 1
      record.updatedAt = at
      return success({ item: projectGoal(record), version: record.version })
    })
  }

  /**
   * 一次结果回写：读真实工单状态 → 更新 `lastRun.outcome` → 终结时记一条 progress →
   * 成功条件未满足（目标仍 active）就安排下一次检查并写 `nextCheckAt`。
   *
   * 只处理 `status='active'` 且 `lastRun.ticketId` 存在、结果未终结（或终结了但还没排上下一次）
   * 的目标；读不到工单、调度失败都进 `problems`，不改数据、不猜结果。
   * @returns {Promise<object>} `{ok:true, checked, updated, skipped, problems}` 或冻结错误。
   */
  async reconcile() {
    if (this.reconciling !== undefined) return this.reconciling
    const running = this.reconcileOnce()
    this.reconciling = running
    try {
      return await running
    } finally {
      if (this.reconciling === running) this.reconciling = undefined
    }
  }

  /** `reconcile` 的单次实现；并发调用由 `reconcile` 的单飞保证不会重复建安排。 */
  async reconcileOnce() {
    let goals
    try {
      goals = this.store.snapshot()
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
    const problems = []
    let bound = 0
    let skippedDecisions = 0

    // 阶段 1：从该目标的安排消费记录里收集触发 ID（`assistant:<槽位键>`），
    // 持久化到 `pendingTriggers`，进程重启后还能接着找 ticketId。
    const merged = new Map()
    for (const goal of goals) {
      if (goal.status !== 'active') continue
      const listed = await this.schedulesOf(goal.id)
      if (listed.problems.length > 0) {
        problems.push(...listed.problems.map(problem => ({ goalId: goal.id, ...problem })))
        continue
      }
      const triggers = new Set(goal.pendingTriggers ?? [])
      for (const item of listed.items) {
        // 派工走本机受信输入后，触发 ID 是**宿主派生的**（写进 delivery.triggerId），
        // 不再由槽位自造：决策列表里的 triggerIds 才是它的原样。
        const dispatched = item.delivery?.triggerId
        if (typeof dispatched === 'string' && dispatched !== '') triggers.add(dispatched)
      }
      if (triggers.size !== (goal.pendingTriggers?.length ?? 0)) {
        merged.set(goal.id, [...triggers].slice(-MAX_PENDING_TRIGGERS))
      }
    }
    if (merged.size > 0) {
      try {
        await this.store.mutate((records) => {
          const now = isoTime(this.now())
          for (const [goalId, triggers] of merged) {
            const record = records.find(item => item.id === goalId)
            if (record === undefined || record.status !== 'active') continue
            record.pendingTriggers = triggers
            record.version += 1
            record.updatedAt = now
          }
        })
      } catch (error) {
        return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
      }
      goals = this.store.snapshot()
    }

    // 阶段 2：拉决策列表，把 triggerIds 命中的 ticketId 挂到 lastRun；
    // 决策明确没派工（ignore / unavailable）就记 skipped，不再一直挂着。
    const withPending = goals.filter(goal => goal.status === 'active' && (goal.pendingTriggers?.length ?? 0) > 0)
    let decisions
    if (withPending.length > 0) {
      if (typeof this.readDecisions !== 'function') {
        problems.push({ code: 'dependency_missing', message: '没有决策读取器，派工拿不到 ticketId' })
      } else {
        try {
          decisions = await this.readDecisions()
        } catch (error) {
          problems.push({
            code: typeof error?.code === 'string' ? error.code : 'dependency_missing',
            message: `读决策失败：${error?.message ?? String(error)}`,
          })
        }
      }
    }
    if (decisions !== undefined) {
      const byTrigger = decisionIndex(decisions)
      const actions = []
      for (const goal of withPending) {
        for (const triggerId of goal.pendingTriggers) {
          const decision = byTrigger.get(triggerId)
          if (decision === undefined) continue
          const ticketId = decisionTicketId(decision)
          if (ticketId !== undefined) actions.push({ goalId: goal.id, triggerId, ticketId })
          else {
            const skipped = decisionSkipReason(decision)
            if (skipped !== undefined) actions.push({ goalId: goal.id, triggerId, skipped })
          }
        }
      }
      if (actions.length > 0) {
        try {
          const applied = await this.store.mutate((records) => {
            const now = isoTime(this.now())
            let matched = 0
            let dismissed = 0
            for (const action of actions) {
              const record = records.find(item => item.id === action.goalId)
              if (record === undefined || record.status !== 'active') continue
              if (!(record.pendingTriggers ?? []).includes(action.triggerId)) continue
              record.pendingTriggers = record.pendingTriggers.filter(id => id !== action.triggerId)
              if (action.ticketId !== undefined) {
                // 手动 advance 仍可先登记；这里只在还没有锚点时绑定，不覆盖用户给的 ticketId。
                if (record.lastRun?.ticketId === undefined) record.lastRun = { at: now, ticketId: action.ticketId }
                matched += 1
              } else {
                record.lastRun = { at: now, outcome: 'skipped', reason: action.skipped }
                dismissed += 1
              }
              record.version += 1
              record.updatedAt = now
            }
            return { matched, dismissed }
          })
          bound = applied.matched
          skippedDecisions = applied.dismissed
        } catch (error) {
          return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
        }
        goals = this.store.snapshot()
      }
    }

    // 阶段 3：读真实工单状态；`skipped` 没有工单，也作为一次终结观察走续排。
    const candidates = goals.filter(goal => goal.status === 'active' && (
      (typeof goal.lastRun?.ticketId === 'string' && (!isTerminalState(goal.lastRun.outcome) || goal.nextCheckAt === undefined))
      || (goal.lastRun?.outcome === 'skipped' && goal.nextCheckAt === undefined)
    ))
    if (candidates.length === 0) return success({ checked: 0, bound, skipped: skippedDecisions, updated: 0, problems })
    const observations = []
    for (const goal of candidates) {
      if (typeof goal.lastRun?.ticketId !== 'string') {
        observations.push({ goal, observation: { state: 'skipped' } })
        continue
      }
      if (typeof this.readTicket !== 'function') {
        return failure('dependency_missing', '没有工单读取器，执行结果无法回写')
      }
      try {
        const ticket = await this.readTicket(goal.lastRun.ticketId)
        if (!isPlainObject(ticket)) {
          problems.push({ goalId: goal.id, ticketId: goal.lastRun.ticketId, code: 'not_found', message: '读不到这张工单' })
          continue
        }
        observations.push({ goal, observation: ticketExecutionState(ticket) })
      } catch (error) {
        problems.push({
          goalId: goal.id,
          ticketId: goal.lastRun.ticketId,
          code: typeof error?.code === 'string' ? error.code : 'dependency_missing',
          message: `读工单失败：${error?.message ?? String(error)}`,
        })
      }
    }
    const plans = new Map()
    for (const entry of observations) {
      if (!isTerminalState(entry.observation.state)) continue
      const active = await this.schedulesOf(entry.goal.id)
      if (active.problems.length > 0) {
        problems.push(...active.problems.map(problem => ({ goalId: entry.goal.id, ...problem })))
        continue
      }
      const live = active.items.filter(item => item.status === 'active' || item.status === 'paused')
      if (live.length > 0) {
        // 上一次续排已经在盘上（可能是崩溃前建的）：认领下一次时间，不重复建。
        plans.set(entry.goal.id, { adopt: live[0] })
        continue
      }
      const planned = await this.planContinuation(entry.goal)
      if (planned.ok !== true) {
        problems.push({ goalId: entry.goal.id, code: planned.code, message: planned.message })
        continue
      }
      const created = await this.scheduler.upsert(planned.value)
      if (created?.ok !== true) {
        problems.push({
          goalId: entry.goal.id,
          code: created?.code ?? 'dependency_missing',
          message: created?.message ?? '安排下一次检查失败',
        })
        continue
      }
      plans.set(entry.goal.id, { item: created.item })
    }
    let applied
    try {
      applied = await this.store.mutate(records => {
        let updated = 0
        let skipped = 0
        const now = isoTime(this.now())
        for (const entry of observations) {
          const record = records.find(item => item.id === entry.goal.id)
          if (record === undefined || record.version !== entry.goal.version || record.status !== 'active'
            || record.lastRun?.ticketId !== entry.goal.lastRun.ticketId) {
            skipped += 1
            continue
          }
          const state = entry.observation.state
          const terminal = isTerminalState(state)
          const ticketId = entry.goal.lastRun.ticketId
          let changed = false
          if (record.lastRun.outcome !== state) {
            record.lastRun = { ...record.lastRun, outcome: state }
            changed = true
          }
          if (terminal && ticketId !== undefined) {
            const progress = record.progress ?? []
            const existing = progress.find(item => item.ticketId === ticketId)
            if (existing === undefined) {
              record.progress = [...progress, { at: now, note: progressNote(ticketId, state), ticketId }]
              changed = true
            } else if (existing.note !== progressNote(ticketId, state)) {
              // 同一次执行只留一条进度：结束时把派工那条改写成结果，不追加第二条。
              existing.at = now
              existing.note = progressNote(ticketId, state)
              changed = true
            }
          }
          const plan = plans.get(record.id)
          if (plan?.item !== undefined) {
            const at = plan.item.nextRunAt ?? plan.item.rule?.at
            if (typeof at === 'string' && record.nextCheckAt !== at) {
              record.nextCheckAt = at
              changed = true
            }
            if (!(record.scheduleIds ?? []).includes(plan.item.id)) {
              record.scheduleIds = [...(record.scheduleIds ?? []), plan.item.id]
              changed = true
            }
          } else if (plan?.adopt !== undefined) {
            const at = plan.adopt.nextRunAt
            if (typeof at === 'string' && record.nextCheckAt !== at) {
              record.nextCheckAt = at
              changed = true
            }
            if (!(record.scheduleIds ?? []).includes(plan.adopt.id)) {
              record.scheduleIds = [...(record.scheduleIds ?? []), plan.adopt.id]
              changed = true
            }
          }
          if (changed) {
            record.version += 1
            record.updatedAt = now
            updated += 1
          }
        }
        return { updated, stale: skipped }
      })
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
    return success({
      checked: candidates.length,
      bound,
      skipped: skippedDecisions,
      updated: applied.updated,
      stale: applied.stale,
      problems,
    })
  }

  /** 起结果回写轮询（`unref()`，插件卸载 `stop()`；与 E1 的到期投影同一口径）。 */
  start() {
    if (this.timer !== undefined) return
    this.timer = setInterval(() => {
      try {
        this.reconcile().then((result) => {
          if (result.ok !== true) this.log('warn', `assistant: 目标结果回写失败：${result.message}`)
          else if (result.problems.length > 0) {
            this.log('warn', `assistant: 目标结果回写有 ${result.problems.length} 个问题：${result.problems.map(item => item.message).join(' / ')}`)
          }
        }).catch(error => this.log('warn', `assistant: 目标结果回写异常：${String(error)}`))
      } catch (error) {
        // 同步异常（含日志自身）也只记一条，绝不让 interval 变成未处理异常。
        this.log('warn', `assistant: 目标轮询异常：${String(error)}`)
      }
    }, this.pollMs)
    this.timer.unref?.()
  }

  /** 停轮询（插件卸载、测试收尾）。 */
  stop() {
    if (this.timer === undefined) return
    clearInterval(this.timer)
    this.timer = undefined
  }

  /** 轮询是否在跑（卸载测试与泄漏检查用）。 */
  get polling() {
    return this.timer !== undefined
  }

  /** 修改一条记录：统一 CAS、统一幂等重放、统一错误映射。 */
  async command(command, change) {
    const id = text(command?.id)
    if (id === undefined) return failure('invalid_input', '命令需要 id（goal_…）')
    if (!GOAL_ID.test(id)) return failure('invalid_input', 'id 必须写成 goal_…')
    const key = command?.idempotencyKey === undefined ? undefined : text(command.idempotencyKey)
    if (command?.idempotencyKey !== undefined && key === undefined) {
      return failure('invalid_input', 'idempotencyKey 必须是非空字符串')
    }
    try {
      return await this.store.mutate(async records => {
        const record = records.find(item => item.id === id)
        if (record === undefined) return failure('not_found', `没有目标 ${id}`)
        const replayed = this.replay(record, key)
        if (replayed !== undefined) return replayed
        if (command.expectedVersion !== undefined && command.expectedVersion !== record.version) {
          return failure('version_conflict', `目标版本是 ${record.version}，命令期望 ${command.expectedVersion}`)
        }
        const result = await change(record)
        if (result?.ok === true && key !== undefined) this.remember(record, key, result)
        return result
      })
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
  }

  /** 幂等键命中：返回第一次的投影结果（深拷贝），不改版本。 */
  replay(record, key) {
    if (key === undefined) return undefined
    const stored = record.idempotency?.[key]
    if (stored === undefined) return undefined
    return { ...clone(stored.result), duplicate: true }
  }

  /** 记住一次成功命令的结果；超出上限按最旧淘汰。 */
  remember(record, key, result) {
    const entries = record.idempotency ?? (record.idempotency = {})
    entries[key] = { at: isoTime(this.now()), result: clone(result) }
    const keys = Object.keys(entries)
    if (keys.length <= MAX_IDEMPOTENCY_KEYS) return
    keys.sort((left, right) => String(entries[left].at).localeCompare(String(entries[right].at)))
    for (const old of keys.slice(0, keys.length - MAX_IDEMPOTENCY_KEYS)) delete entries[old]
  }

  /** 新建记录：业务 ID 稳定前缀，初始 `active`，进度与安排为空。 */
  async createRecord(value) {
    const now = isoTime(this.now())
    const record = {
      id: businessId(GOAL_ID_PREFIX),
      version: 1,
      domain: value.domain,
      statement: value.statement,
      successCriteria: value.successCriteria,
      ...(value.dueAt === undefined ? {} : { dueAt: value.dueAt }),
      ...(value.allowedWindows === undefined ? {} : { allowedWindows: value.allowedWindows }),
      ...(value.estimateMinutes === undefined ? {} : { estimateMinutes: value.estimateMinutes }),
      ...(value.nextCheckAt === undefined ? {} : { nextCheckAt: value.nextCheckAt }),
      progress: [],
      status: 'active',
      scheduleIds: [],
      createdAt: now,
      updatedAt: now,
    }
    await this.store.mutate(records => { records.push(record) })
    return success({ item: projectGoal(record), created: true, version: record.version })
  }

  /** 更新记录：内容变化一律升版本（CAS 保护并发的用户编辑）。 */
  async updateRecord(input) {
    const id = text(input.id)
    if (id === undefined || !GOAL_ID.test(id)) return failure('invalid_input', 'id 必须写成 goal_…')
    if (input.expectedVersion === undefined) return failure('invalid_input', '更新已有目标必须给 expectedVersion')
    try {
      return await this.store.mutate(records => {
        const record = records.find(item => item.id === id)
        if (record === undefined) return failure('not_found', `没有目标 ${id}`)
        if (input.expectedVersion !== record.version) {
          return failure('version_conflict', `目标版本是 ${record.version}，命令期望 ${input.expectedVersion}`)
        }
        if (record.status === 'done') return failure('invalid_input', '已完成的目标不能再更新')
        const checked = checkedUpdate(record, input)
        if (checked.ok !== true) return checked
        assignOptional(record, 'dueAt', checked.value.dueAt)
        assignOptional(record, 'nextCheckAt', checked.value.nextCheckAt)
        assignOptional(record, 'estimateMinutes', checked.value.estimateMinutes)
        if (checked.value.allowedWindows === undefined) delete record.allowedWindows
        else record.allowedWindows = checked.value.allowedWindows
        record.statement = checked.value.statement
        record.successCriteria = checked.value.successCriteria
        record.version += 1
        record.updatedAt = isoTime(this.now())
        return success({ item: projectGoal(record), created: false, version: record.version })
      })
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
  }

  /** 列出该目标下所有安排（`list({goalId})` + 记录里的 `scheduleIds` 兜底）。 */
  async schedulesOf(goalId) {
    const items = []
    const problems = []
    if (typeof this.scheduler?.list === 'function') {
      let listed
      try {
        listed = await this.scheduler.list({ goalId, limit: LIST_LIMIT })
      } catch (error) {
        return { items, problems: [{ code: 'dependency_missing', message: `读不到目标的安排：${error?.message ?? String(error)}` }] }
      }
      if (listed?.ok === true) items.push(...listed.items)
      else problems.push({ code: listed?.code ?? 'dependency_missing', message: listed?.message ?? '读不到目标的安排' })
    }
    return { items, problems }
  }

  /**
   * 级联暂停 / 恢复 / 取消该目标的安排。
   * @param {object} goal 投影后的目标（含 `scheduleIds`）。
   * @param {'pause'|'resume'|'cancel'} operation 操作。
   * @returns {Promise<object[]>} `problems`（没有问题时为空数组）。
   */
  async applyToSchedules(goal, operation) {
    if (typeof this.scheduler?.upsert !== 'function') return []
    const listed = await this.schedulesOf(goal.id)
    if (listed.problems.length > 0) return listed.problems.map(problem => ({ id: goal.id, ...problem }))
    const byId = new Map(listed.items.map(item => [item.id, item]))
    for (const scheduleId of goal.scheduleIds ?? []) {
      if (byId.has(scheduleId)) continue
      try {
        const read = await this.scheduler.get?.(scheduleId)
        if (read?.ok === true) byId.set(scheduleId, read.item)
      } catch {
        // 单条读不到就跳过：`list({goalId})` 已经是权威来源，取不到的老句柄不阻断主操作。
      }
    }
    const problems = []
    for (const item of byId.values()) {
      let result
      try {
        if (operation === 'pause') {
          if (item.status !== 'active') continue
          result = await this.scheduler.pause({ id: item.id })
        } else if (operation === 'resume') {
          if (item.status !== 'paused') continue
          result = await this.scheduler.resume({
            id: item.id,
            ...(item.rule?.type === 'at' && Date.parse(item.rule.at) <= this.now() ? { at: this.nextResumeAt(goal) } : {}),
          })
        } else {
          if (item.status !== 'active' && item.status !== 'paused') continue
          result = await this.scheduler.cancel({ id: item.id })
        }
      } catch (error) {
        result = { ok: false, code: 'dependency_missing', message: String(error?.message ?? error) }
      }
      if (result?.ok !== true) {
        problems.push({ id: item.id, code: result?.code ?? 'dependency_missing', message: result?.message ?? '安排操作失败' })
      }
    }
    return problems
  }

  /** 恢复一次性安排时用的新时刻：优先 `nextCheckAt`，否则兜底间隔。 */
  nextResumeAt(goal) {
    const now = this.now()
    if (goal.nextCheckAt !== undefined && Date.parse(goal.nextCheckAt) > now) return goal.nextCheckAt
    return isoTime(now + this.continuationMs)
  }

  /**
   * 生成下一次检查的调度输入。
   *
   * 默认 `at = nextCheckAt`（仍是将来时）否则 `now + continuationMs`；`planNext` 可整体
   * 覆盖。`timeZone` 依次取计划值、`allowedWindows[0].timeZone`、宿主时区——不写死 UTC。
   * `allowedWindows` / `estimateMinutes` / `dueAt` 原样带给调度器，选窗由 E3 消费。
   * @param {object} goal 存储原样的目标记录。
   * @returns {Promise<object>} `{ok:true, value}` 或冻结错误。
   */
  async planContinuation(goal) {
    if (this.scheduler === undefined || typeof this.scheduler.upsert !== 'function') {
      return failure('dependency_missing', '没有调度门面，安排不了下一次检查')
    }
    const now = this.now()
    let sessionId
    try {
      sessionId = typeof this.sessionId === 'function' ? this.sessionId() : this.sessionId
    } catch {
      sessionId = undefined
    }
    const materialized = materializeWindows(goal.allowedWindows, now)
    if (materialized.ok !== true) return materialized
    const materializedWindows = materialized.windows
    const baseAt = goal.nextCheckAt !== undefined && Date.parse(goal.nextCheckAt) > now
      ? goal.nextCheckAt
      : materializedWindows[0]?.start ?? isoTime(now + this.continuationMs)
    let plan = {}
    if (typeof this.planNext === 'function') {
      try {
        plan = (await this.planNext(goal, { now, sessionId, at: baseAt, windows: materializedWindows })) ?? {}
      } catch (error) {
        return failure('dependency_missing', `planNext 失败：${error?.message ?? String(error)}`)
      }
      if (plan?.ok === false) return plan
    }
    const at = plan.at ?? baseAt
    if (instantMs(at) === undefined || Date.parse(at) <= now) {
      return failure('invalid_input', '下一次检查时刻必须是晚于当前时刻的带偏移 ISO')
    }
    const windows = plan.windows ?? materializedWindows
    const timeZone = plan.timeZone ?? goal.allowedWindows?.[0]?.timeZone ?? hostTimeZone()
    // 没有允许时段就没有「自主选窗」可言：改排一次性例行检查，等下一次到点。
    // 这是降级不是默认：日志与安排说明都要写清楚，用户在「工作」页能看到。
    const kind = plan.kind ?? (windows.length > 0 ? 'autonomous' : 'routine')
    const useWindows = kind === 'autonomous' && windows.length > 0
    const degraded = goal.allowedWindows === undefined || goal.allowedWindows.length === 0
    const note = degraded
      ? '目标没有 allowedWindows：本次按一次性检查安排，不是自主选窗；补上允许时段后助手才会自己挑时间。'
      : undefined
    if (degraded) this.log('info', `assistant: 目标 ${goal.id} 没有允许时段，续排降级为一次性 routine：${at}`)
    return success({
      value: continuationInput(goal, {
        at,
        kind,
        timeZone,
        ...(useWindows ? { windows } : {}),
        ...(useWindows ? { durationMinutes: plan.durationMinutes ?? goal.estimateMinutes ?? 30 } : {}),
        ...(plan.busy === undefined ? {} : { busy: plan.busy }),
        ...((plan.sessionId ?? sessionId) === undefined ? {} : { sessionId: plan.sessionId ?? sessionId }),
        ...(plan.title === undefined ? {} : { title: plan.title }),
        ...(plan.instruction === undefined ? {} : { instruction: plan.instruction }),
        ...(note === undefined ? {} : { note }),
      }),
    })
  }
}

/** 给结果补 `problems`（只在非空时出现，保持冻结形状干净）。 */
function withProblems(result, problems) {
  return problems.length === 0 ? result : { ...result, problems }
}

/** 只在有值时写字段，否则删掉（可选字段的清除语义）。 */
function assignOptional(record, key, value) {
  if (value === undefined) delete record[key]
  else record[key] = value
}

/** 新建输入校验：`statement` 与 `successCriteria` 必填。 */
function checkedCreate(input) {
  if ('status' in input && input.status !== 'active') {
    return failure('invalid_input', '状态只能通过 pause / resume / complete 变更')
  }
  const domain = input.domain === undefined ? 'work' : input.domain
  if (!GOAL_DOMAINS.includes(domain)) {
    return failure('invalid_input', `domain 必须是 ${GOAL_DOMAINS.join(' / ')}`)
  }
  const statement = text(input.statement)
  if (statement === undefined || statement.length > MAX_STATEMENT_LENGTH) {
    return failure('invalid_input', `statement 必填、已 trim、最多 ${MAX_STATEMENT_LENGTH} 字（用户原话不改写）`)
  }
  const criteria = normalizeCriteria(input.successCriteria)
  if (criteria.ok !== true) return criteria
  const dueAt = normalizeInstant(input.dueAt, 'dueAt')
  if (dueAt.ok !== true) return dueAt
  const windows = normalizeAllowedWindows(input.allowedWindows)
  if (windows.ok !== true) return windows
  const estimate = normalizeEstimate(input.estimateMinutes)
  if (estimate.ok !== true) return estimate
  const nextCheckAt = normalizeInstant(input.nextCheckAt, 'nextCheckAt')
  if (nextCheckAt.ok !== true) return nextCheckAt
  return success({
    value: {
      domain,
      statement,
      successCriteria: criteria.value,
      dueAt: dueAt.value,
      allowedWindows: windows.value,
      estimateMinutes: estimate.value,
      nextCheckAt: nextCheckAt.value,
    },
  })
}

/** 更新输入校验：没给的字段保持原值，`null` 清空可选字段。 */
function checkedUpdate(record, input) {
  if ('status' in input && input.status !== 'active') {
    return failure('invalid_input', '状态只能通过 pause / resume / complete 变更')
  }
  if ('domain' in input) {
    return failure('invalid_input', 'domain 是归属身份，新建后不能改；要换一侧请新建目标')
  }
  if (input.status === 'active' && record.status !== 'active') {
    return failure('invalid_input', '恢复暂停的目标请用 resume')
  }
  const value = {
    statement: record.statement,
    successCriteria: record.successCriteria,
    dueAt: record.dueAt,
    allowedWindows: record.allowedWindows,
    estimateMinutes: record.estimateMinutes,
    nextCheckAt: record.nextCheckAt,
  }
  if ('statement' in input) {
    const statement = text(input.statement)
    if (statement === undefined || statement.length > MAX_STATEMENT_LENGTH) {
      return failure('invalid_input', `statement 必须非空、已 trim、最多 ${MAX_STATEMENT_LENGTH} 字`)
    }
    value.statement = statement
  }
  if ('successCriteria' in input) {
    const criteria = normalizeCriteria(input.successCriteria)
    if (criteria.ok !== true) return criteria
    value.successCriteria = criteria.value
  }
  if ('dueAt' in input) {
    const dueAt = normalizeInstant(input.dueAt, 'dueAt')
    if (dueAt.ok !== true) return dueAt
    value.dueAt = dueAt.value
  }
  if ('allowedWindows' in input) {
    const windows = normalizeAllowedWindows(input.allowedWindows)
    if (windows.ok !== true) return windows
    value.allowedWindows = windows.value
  }
  if ('estimateMinutes' in input) {
    const estimate = normalizeEstimate(input.estimateMinutes)
    if (estimate.ok !== true) return estimate
    value.estimateMinutes = estimate.value
  }
  if ('nextCheckAt' in input) {
    const nextCheckAt = normalizeInstant(input.nextCheckAt, 'nextCheckAt')
    if (nextCheckAt.ok !== true) return nextCheckAt
    value.nextCheckAt = nextCheckAt.value
  }
  return success({ value })
}
