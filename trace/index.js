/**
 * 追溯：从一条**安排 / 工单 / 目标 / 悄悄话**出发，把「来源 → 决定 → 工单 → 重试 → 回执 → 成果」
 * 拼回一条链，给页面展示。
 *
 * 三条约束（E6 冻结）：
 * 1. **只读**：这里只读本插件的记录、`assistantWork`（如果已装）和 Superagent 面板 API 的 GET，
 *    不写任何文件、不 requeue/retry/stop——恢复操作仍走既有入口，页面照旧用。
 * 2. **缺引用不报错**：旧记录没有 `delivery.triggerId`、面板上没有工单、effect/outbox 没有读接口，
 *    都按 `degraded:true` + `missing[]` 降级显示已有字段，绝不编造。
 * 3. **不分页造假**：工单详情原样透传面板字段，页面按自己的渲染读。
 * @module dsh-assistant/trace
 */

import { failure, success } from '../scheduler/domain.js'
import { PANEL_UNAVAILABLE } from './upstream.js'

/** 服务名（与契约 §3 对齐）。 */
export const TRACE_SERVICE = 'assistantTrace'

/** 支持的入口类型。 */
export const TRACE_TYPES = ['schedule', 'ticket', 'goal', 'whisper']

/** 面板 API 没有暴露的段落：如实列出来，让页面显示「缺引用」，而不是假装没有。 */
const UNREADABLE = ['effect', 'outbox']

const text = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)

/**
 * 工单详情（面板视图）→ 追溯链里工单这一段。
 * @param {object} detail `GET /orchestrator/api/tickets/:id` 的返回。
 * @returns {object}
 */
export function ticketSegment(detail) {
  return {
    id: detail.id,
    title: detail.title,
    stage: detail.stage,
    ...(detail.label === undefined ? {} : { label: detail.label }),
    ...(detail.tone === undefined ? {} : { tone: detail.tone }),
    ...(detail.ended === undefined ? {} : { ended: detail.ended }),
    ...(detail.mandate === undefined ? {} : { mandate: detail.mandate }),
    ...(detail.basis === undefined ? {} : { basis: detail.basis }),
    ...(Array.isArray(detail.channels) ? { channels: detail.channels } : {}),
    ...(detail.execution === undefined ? {} : { execution: detail.execution }),
    ...(detail.paused === undefined ? {} : { paused: detail.paused }),
  }
}

/**
 * 工单的输入/回执：哪些触发到过、什么时候到、谁读过。
 * @param {object} detail 工单详情。
 * @returns {object[]}
 */
export function receiptsOf(detail) {
  const inputs = Array.isArray(detail.inputs) ? detail.inputs : []
  return inputs.map(input => ({
    id: input.id,
    kind: input.kind,
    at: input.at,
    delivered: input.delivered !== false,
    ...(input.triggerId === undefined ? {} : { triggerId: input.triggerId }),
    ...(input.trigger === undefined ? {} : { trigger: input.trigger }),
    ...(input.readAt === undefined ? {} : { readAt: input.readAt }),
    ...(input.deliveredTo === undefined ? {} : { deliveredTo: input.deliveredTo }),
    ...(input.human === true ? { human: true } : {}),
    ...(input.context === true ? { context: true } : {}),
  }))
}

/**
 * 来源段：从工单输入里挑第一条触发，说清这条活是「谁、从哪、什么时候」交来的。
 * @param {object} detail 工单详情。
 * @returns {object | undefined}
 */
export function sourceSegment(detail) {
  const inputs = Array.isArray(detail.inputs) ? detail.inputs : []
  const first = inputs.find(input => input.kind === 'trigger' && input.triggerId !== undefined)
  if (first === undefined) return undefined
  return {
    kind: 'trigger',
    triggerId: first.triggerId,
    at: first.at,
    ...(first.trigger === undefined ? {} : {
      source: first.trigger.actor?.source,
      actor: first.trigger.actor,
      human: first.trigger.human,
      preview: first.trigger.preview,
      thread: first.trigger.thread,
    }),
  }
}

/**
 * 重试段：同一张工单换过几次执行（每次 assignment 一条）。
 * @param {object} detail 工单详情。
 * @returns {object[]}
 */
export function retriesOf(detail) {
  const assignments = Array.isArray(detail.assignments) ? detail.assignments : []
  return assignments.map((assignment, index) => ({
    attempt: index + 1,
    id: assignment.id,
    state: assignment.state,
    createdAt: assignment.createdAt,
    ...(assignment.startedAt === undefined ? {} : { startedAt: assignment.startedAt }),
    ...(assignment.endedAt === undefined ? {} : { endedAt: assignment.endedAt }),
    ...(assignment.endedReason === undefined ? {} : { endedReason: assignment.endedReason }),
    ...(assignment.deliveredAt === undefined ? {} : { deliveredAt: assignment.deliveredAt }),
    ...(assignment.idleAt === undefined ? {} : { idleAt: assignment.idleAt }),
    ...(assignment.report === undefined ? {} : { report: assignment.report }),
    ...(assignment.ref === undefined ? {} : { ref: assignment.ref }),
    ...(assignment.turnEndedAt === undefined ? {} : { turnEndedAt: assignment.turnEndedAt }),
  }))
}

/**
 * 成果段：报告里的摘要与页面能点的引用（执行器会话）。
 * @param {object} detail 工单详情。
 * @returns {{summary?: string, at?: string, refs: object[]}}
 */
export function artifactsOf(detail) {
  const retries = retriesOf(detail)
  const last = [...retries].reverse().find(item => item.report !== undefined)
  const refs = retries.filter(item => item.ref !== undefined).map(item => ({ attempt: item.attempt, ref: item.ref }))
  return {
    ...(last?.report?.summary === undefined ? {} : { summary: last.report.summary }),
    ...(last?.report?.at === undefined ? {} : { at: last.report.at }),
    ...(last?.report?.state === undefined ? {} : { state: last.report.state }),
    refs,
  }
}

/**
 * 建追溯服务。
 *
 * 形状固定（契约 §7）：任何成功响应都带 `node / upstream / downstream / missing / degraded` 五键，
 * 页面缺一个就按 `bad_response` 判失败——所以这里**只有一个出口** `project()`，别在各分支自己拼。
 * @param {{scheduler: object, upstream: object, work?: () => object|undefined, whisper?: () => object|undefined, log?: Function}} options
 * @returns {{query: Function, describe: Function}}
 */
export function createTrace(options) {
  const log = options.log ?? (() => {})
  const panelUp = () => options.upstream.available === true

  /** §7 的 Ref：`{type,id,label,at?,state?}`（页面按这个白名单投影，半条记录不算引用）。 */
  const refOf = (type, id, extra = {}) => ({
    type,
    id: id === undefined ? 'unknown' : id,
    label: extra.label === undefined ? '' : extra.label,
    ...(extra.at === undefined ? {} : { at: extra.at }),
    ...(extra.state === undefined ? {} : { state: extra.state }),
  })

  /** 缺引用也写成 Ref：页面按 Ref 渲染「哪条记录找不到了」，纯字符串会被页面丢掉。 */
  const missingOf = (segment, id, label) => refOf(segment, id === undefined ? 'unknown' : id, {
    label: label === undefined ? `缺：${segment}` : label,
  })

  /**
   * 五键投影：**唯一出口**。`extra` 先铺，五键后写，调用方塞不坏形状。
   * @param {{type: string, id: string, node?: object, upstream?: object[], downstream?: object[], missing?: object[], extra?: object}} parts 段。
   * @returns {object} 服务结果。
   */
  const project = (parts) => {
    const missing = parts.missing ?? []
    const extra = parts.extra ?? {}
    return success({
      ...extra,
      type: parts.type,
      id: parts.id,
      node: parts.node ?? refOf(parts.type, parts.id),
      upstream: parts.upstream ?? [],
      downstream: parts.downstream ?? [],
      missing,
      // 面板没有 effect/outbox 读接口：这两个段永远列在 `missing` 里，但**不算「缺引用」**（不是记录丢了）。
      degraded: parts.degraded ?? (missing.length > 0 || extra.degraded === true),
      // 兼容 §7 的字符串口径：段名原样给一份，页面按 Ref 渲染，其它消费者按段名读。
      missingSegments: missing.map(item => item.type),
      panel: { available: panelUp() },
    })
  }

  /**
   * 降级响应：缺哪些段就点名哪些，已有字段照样给（不抛错、不空白）。
   * @param {string} type 入口类型。
   * @param {string} id 入口 ID。
   * @param {string[]} missing 缺的段名。
   * @param {object} extra `subject` / `delivery` / `reason` / `node` / `upstream` / `downstream`。
   * @returns {object}
   */
  const degradedBase = (type, id, missing, extra = {}) => project({
    type,
    id,
    node: extra.node,
    upstream: extra.upstreamRefs ?? [],
    downstream: extra.downstreamRefs ?? [],
    missing: missing.map(segment => missingOf(segment, extra.missingId ?? id)),
    extra: {
      ...(extra.subject === undefined ? {} : { subject: extra.subject }),
      ...(extra.delivery === undefined ? {} : { delivery: extra.delivery }),
      ...(extra.reason === undefined ? {} : { reason: extra.reason }),
      ...(extra.recover === undefined ? {} : { recover: extra.recover }),
    },
  })

  /**
   * 用面板详情拼完整链；面板读不到就降级，已有的字段照样给。
   *
   * `upstream` 是「谁交来的」（触发/来源），`downstream` 是「处理出了什么」（决定 → 工单 → 重试 → 回执 → 成果）。
   * @param {string} type 入口类型。
   * @param {string} id 入口 ID。
   * @param {string} ticketId 工单 ID。
   * @param {object} extra 额外字段（`subject` / `delivery` / `upstreamRefs` / `missing` / `node`）。
   * @returns {Promise<object>}
   */
  const chainOfTicket = async (type, id, ticketId, extra = {}) => {
    const inherited = [...(extra.missing ?? [])]
    const detail = await options.upstream.ticket(ticketId)
    if (detail.ok !== true) {
      return degradedBase(type, id, [...inherited, 'ticket'], {
        subject: extra.subject,
        delivery: extra.delivery,
        node: extra.node,
        upstreamRefs: [...(extra.upstreamRefs ?? []), ...(panelUp() ? [] : [])],
        missingId: ticketId,
        recover: existingActions(ticketId),
        reason: detail.message ?? detail.reason,
        downstreamRefs: [],
      })
    }
    const chain = {
      source: sourceSegment(detail.value),
      decision: detail.value.decision,
      ticket: ticketSegment(detail.value),
      retries: retriesOf(detail.value),
      receipts: receiptsOf(detail.value),
      artifacts: artifactsOf(detail.value),
    }
    const missing = []
    if (chain.source === undefined) missing.push('source')
    if (chain.decision === undefined) missing.push('decision')
    if (chain.retries.length === 0) missing.push('assignment')
    const upstream = [...(extra.upstreamRefs ?? [])]
    if (chain.source !== undefined) {
      upstream.push(refOf('trigger', chain.source.triggerId, { label: chain.source.source ?? '触发', at: chain.source.at }))
    }
    const downstream = []
    if (chain.decision !== undefined) {
      downstream.push(refOf('decision', chain.decision.id, {
        label: chain.decision.summary ?? chain.decision.action ?? '决定',
        at: chain.decision.at,
        state: chain.decision.action,
      }))
    }
    downstream.push(refOf('ticket', chain.ticket.id, { label: chain.ticket.title, state: chain.ticket.stage ?? 'unknown' }))
    for (const retry of chain.retries) {
      downstream.push(refOf('assignment', retry.id, {
        label: `第 ${retry.attempt} 次执行`,
        at: retry.startedAt ?? retry.createdAt,
        state: retry.report?.state ?? retry.state ?? 'unknown',
      }))
    }
    for (const receipt of chain.receipts) {
      downstream.push(refOf('receipt', receipt.id, { label: receipt.kind ?? '回执', at: receipt.at }))
    }
    for (const ref of chain.artifacts.refs ?? []) {
      downstream.push(refOf('artifact', `${chain.ticket.id}:${ref.attempt}`, { label: '成果引用', at: chain.artifacts.at }))
    }
    return project({
      type,
      id,
      node: extra.node ?? refOf(type, id, { label: extra.subject?.title ?? chain.ticket.title }),
      upstream,
      downstream,
      // effect / outbox 面板没有读接口：如实列进 missing（「读不到」不等于「没有」）。
      missing: [...missing, ...inherited, ...UNREADABLE].map(segment => missingOf(segment, ticketId)),
      degraded: missing.length > 0 || inherited.length > 0,
      extra: {
        ...(extra.subject === undefined ? {} : { subject: extra.subject }),
        ...(extra.delivery === undefined ? {} : { delivery: extra.delivery }),
        chain,
        upstreamDetail: { ticketId, panel: 'ok' },
        recover: existingActions(ticketId),
      },
    })
  }

  /**
   * 用触发 ID 拼链：面板反查工单 → 全链；对不上工单也把决定还给页面。
   * @param {string} type 入口类型。
   * @param {string} id 入口 ID。
   * @param {{subject?: object, delivery?: object|null, triggerId: string, missing?: string[], node?: object, upstreamRefs?: object[]}} input 上下文。
   * @returns {Promise<object>}
   */
  const viaTrigger = async (type, id, input) => {
    const inherited = [...(input.missing ?? [])]
    const located = await options.upstream.ticketByTrigger(input.triggerId)
    const triggerRef = refOf('trigger', input.triggerId, { label: '派工触发', at: input.delivery?.at })
    const context = {
      subject: input.subject,
      delivery: input.delivery ?? null,
      missing: inherited,
      node: input.node,
      upstreamRefs: [...(input.upstreamRefs ?? []), triggerRef],
    }
    if (located.ok !== true) {
      const reason = located.reason === PANEL_UNAVAILABLE ? PANEL_UNAVAILABLE : 'ticket'
      return degradedBase(type, id, [...inherited, reason], {
        ...context,
        missingId: input.triggerId,
        reason: located.message ?? '面板读不到，先显示已有的投递证据',
      })
    }
    if (located.ticketId === undefined) {
      return degradedBase(type, id, [...inherited, 'ticket'], {
        ...context,
        missingId: input.triggerId,
        downstreamRefs: located.decision === undefined
          ? []
          : [refOf('decision', located.decision.id ?? 'decision', { label: located.decision.summary ?? '决定', at: located.decision.at })],
        reason: '这条触发还没被接收成工单（或已被忽略）',
      })
    }
    return chainOfTicket(type, id, located.ticketId, context)
  }

  /**
   * 恢复操作**只描述既有入口**，不新造：页面照旧调面板 API / 本插件的 schedules 动作。
   * @param {string} ticketId 工单 ID。
   * @returns {object[]}
   */
  function existingActions(ticketId) {
    return [
      { kind: 'orchestrator', method: 'POST', path: `/orchestrator/api/tickets/${ticketId}/retry`, label: 'retry' },
      { kind: 'orchestrator', method: 'POST', path: `/orchestrator/api/tickets/${ticketId}/stop`, label: 'stop' },
    ]
  }

  return {
    /**
     * 查询一条追溯。
     *
     * **不按 id 格式拒**：store 里有就照常组链，没有才是 `not_found`——格式校验不该挡已存在的记录
     * （看板里播种的 id 没有 `whisper_`/`sch_` 前缀，页面因此打不开过一次）。
     * @param {{type?: string, id?: string}} input 入口类型与 ID。
     * @returns {Promise<object>} `{ok:true, node, upstream, downstream, missing, degraded, …}` 或冻结错误。
     */
    async query(input) {
      const type = text(input?.type)
      const id = text(input?.id)
      if (type === undefined || !TRACE_TYPES.includes(type)) return failure('invalid_input', `type 必须是 ${TRACE_TYPES.join(' / ')}`)
      if (id === undefined) return failure('invalid_input', '追溯需要 id')

      if (type === 'ticket') return chainOfTicket(type, id, id)

      if (type === 'goal') {
        // 目标 → 它名下的安排 → 派工触发 → 工单。
        const work = options.work?.()
        if (work === undefined || typeof work.get !== 'function') {
          return degradedBase(type, id, ['work'], { reason: '目标模块尚未落地，暂时只能显示已有记录' })
        }
        const goalFound = await work.get(id)
        if (goalFound.ok !== true) return goalFound
        const goal = goalFound.item
        const goalNode = refOf('goal', goal.id, { label: goal.statement, state: goal.status })
        const ticketId = goal.lastRun?.ticketId
        if (ticketId !== undefined) {
          return chainOfTicket(type, id, ticketId, { subject: { goal }, node: goalNode, missing: [] })
        }
        const listed = await options.scheduler.list({ goalId: id, limit: 20 })
        const schedules = listed.ok === true ? listed.items : []
        const scheduleRefs = schedules.map(item => refOf('schedule', item.id, { label: item.title, at: item.nextRunAt, state: item.state }))
        const dispatched = schedules.find(item => item.delivery?.triggerId !== undefined)
        if (dispatched === undefined) {
          return degradedBase(type, id, ['dispatch'], {
            subject: { goal, schedules },
            node: goalNode,
            downstreamRefs: scheduleRefs,
            reason: '这个目标还没有派出工单',
          })
        }
        return viaTrigger(type, id, {
          subject: { goal, schedule: dispatched },
          delivery: dispatched.delivery,
          triggerId: dispatched.delivery.triggerId,
          node: goalNode,
          upstreamRefs: scheduleRefs,
        })
      }

      if (type === 'whisper') {
        // 悄悄话：证据 → 决策 → 工单，缺什么进 missing；历史（含 blocked）放 downstream。
        const service = options.whisper?.()
        if (service === undefined || typeof service.get !== 'function') {
          return degradedBase(type, id, ['whisper'], { reason: '悄悄话模块尚未落地，暂时只能显示已有记录' })
        }
        let found = await service.get(id)
        // 悄悄话服务按新建格式校验 id（`whisper_…`）。播种/历史记录可能没有这个前缀——
        // 格式校验不该挡**已存在**的记录，所以退回按 id 在列表里找；找不到才 `not_found`。
        if (found.ok !== true && found.code === 'invalid_input' && typeof service.list === 'function') {
          const listed = await service.list({})
          const hit = listed.ok === true ? listed.items.find(item => item.id === id) : undefined
          found = hit === undefined ? failure('not_found', `没有悄悄话 ${id}`) : success({ item: hit })
        }
        if (found.ok !== true) return found
        const record = found.item
        const evidence = Array.isArray(record.evidence) ? record.evidence[0] : undefined
        const missing = []
        const upstream = []
        if (evidence === undefined) missing.push('source')
        else upstream.push(refOf('source', `${evidence.sourceType ?? 'source'}:${evidence.ref ?? id}`, { label: evidence.quote ?? evidence.sourceType, at: evidence.at }))
        const decisionId = typeof record.dedupeKey === 'string' && record.dedupeKey.startsWith('decision:')
          ? record.dedupeKey.slice('decision:'.length) : undefined
        if (decisionId === undefined) missing.push('decision')
        if (record.ticketId === undefined) missing.push('ticket')
        const downstream = []
        if (decisionId !== undefined) downstream.push(refOf('decision', decisionId, { label: '源决策', at: record.decidedAt }))
        if (record.ticketId !== undefined) downstream.push(refOf('ticket', record.ticketId, { label: '派工工单', state: record.status }))
        for (const item of record.history ?? []) {
          downstream.push(refOf('whisper', `${record.id}:${item.at ?? 'history'}`, {
            label: item.reason === undefined ? item.status : `${item.status} ${item.reason}`,
            at: item.at,
            state: item.status,
          }))
        }
        return project({
          type,
          id,
          node: refOf('whisper', record.id, { label: record.title, state: record.status }),
          upstream,
          downstream,
          missing: missing.map(segment => missingOf(segment, record.id)),
          extra: {
            subject: { whisper: record },
            chain: {
              ...(evidence === undefined ? {} : {
                source: { type: 'source', sourceType: evidence.sourceType, ref: evidence.ref, quote: evidence.quote, at: evidence.at },
              }),
              ...(decisionId === undefined ? {} : { decision: { id: decisionId } }),
              ...(record.ticketId === undefined ? {} : { ticket: { id: record.ticketId } }),
            },
            ...(record.blockedReason === undefined ? {} : { reason: record.blockedReason }),
          },
        })
      }

      // schedule：本插件自己的记录 → 投递证据 → 触发 ID → 面板反查工单。
      const found = await options.scheduler.get(id)
      if (found.ok !== true) return found
      const record = found.item
      const delivery = record.delivery
      const missing = []
      if (delivery === undefined) missing.push('dispatch')
      const node = refOf('schedule', record.id, { label: record.title, at: record.nextRunAt, state: record.state })
      const upstream = []
      if (record.goalId !== undefined) upstream.push(refOf('goal', record.goalId, { label: '所属目标' }))
      const triggerId = delivery?.triggerId
      if (triggerId === undefined) {
        // 提醒是 DSH 原生投递，没有派工触发——这不是缺引用，是设计如此。
        // 有派工记录却没带触发 ID（旧记录）才算缺 trigger，别和「没派过工」重复计。
        if (delivery !== undefined && record.kind !== 'reminder') missing.push('trigger')
        const downstream = []
        if (record.lastRun !== undefined && record.lastRun.ticketId !== undefined) {
          downstream.push(refOf('ticket', record.lastRun.ticketId, { label: '最近一次工单' }))
        }
        return degradedBase(type, id, missing, {
          subject: record,
          delivery: delivery ?? null,
          node,
          upstreamRefs: upstream,
          downstreamRefs: downstream,
          reason: record.kind === 'reminder'
            ? '提醒由 DSH 原生投递，没有派工工单可追'
            : '这条安排还没有派工记录（未到点或被跳过）',
        })
      }
      return viaTrigger(type, id, { subject: record, delivery, triggerId, missing, node, upstreamRefs: upstream })
    },

    /** 服务自检：面板通不通、有哪些入口（页面用它决定要不要显示追溯按钮）。 */
    async describe() {
      return success({
        types: TRACE_TYPES,
        readOnly: true,
        panel: { available: panelUp() },
        upstream: { panel: panelUp() ? 'ok' : 'unavailable' },
        unreadable: UNREADABLE,
      })
    },
  }
}

/**
 * 一个读不到记录时的兜底服务（DSH_HOME 缺失等）：所有查询都是明确错误，不让调用方炸。
 * @param {string} message 原因。
 * @returns {object}
 */
export function unavailableTrace(message) {
  return {
    query: async () => failure('dependency_missing', message),
    describe: async () => success({ types: TRACE_TYPES, readOnly: true, upstream: { panel: 'unavailable' }, unreadable: UNREADABLE }),
  }
}







