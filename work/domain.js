/**
 * dsh-assistant 目标域（工作 / 生活的持久目标）：纯函数，零 I/O、零时钟副作用。
 *
 * 这里管三件事：输入校验、`GoalRecord` 投影、Superagent 工单到「执行态」的映射。
 * 状态迁移与落盘在 `goals.js`，HTTP/工具在 `index.js` / `tool.js`——分开是为了让
 * 「成功条件未被显式判定满足不得完成」「一次执行只记一次进度」这类规矩能被单测直接钉住。
 *
 * 冻结项来自 `docs/personal-assistant-contract.md` §5：`GoalRecord` 字段、`goal_…` 业务 ID、
 * 执行态词表（§9：`waiting / running / succeeded / failed_retryable / failed_terminal`）。
 * 内部字段（`idempotency`）不投影给调用方；新增字段允许，改冻结项要先改契约。
 * @module dsh-assistant/work/domain
 */

import { success, failure, instantMs, canonicalTimeZone, clockTime, weekdays, nextOccurrence } from '../scheduler/domain.js'

/** 目标业务 ID 前缀（契约 §2）。 */
export const GOAL_ID_PREFIX = 'goal_'

/** 目标 ID 形状：`goal_` + 稳定业务串。 */
export const GOAL_ID = /^goal_[A-Za-z0-9-]+$/

/** 目标状态（契约 §5 冻结）。 */
export const GOAL_STATUSES = ['active', 'paused', 'done', 'blocked']

/** 目标域（2026-12-22 追加）：决定去工作页还是生活页；旧记录缺省按 work。 */
export const GOAL_DOMAINS = ['work', 'life']

/** 执行态（契约 §9 冻结）：Ticket / Assignment 的投影词表。 */
export const EXECUTION_STATES = ['waiting', 'running', 'succeeded', 'failed_retryable', 'failed_terminal']

/**
 * 终结态：执行已经结束，结果回写后可以判断要不要续排。
 * `skipped` 不是执行态：它表示决策明确没派工（例如被忽略），这次执行没有 ticket。
 */
const TERMINAL_STATES = new Set(['succeeded', 'failed_retryable', 'failed_terminal', 'skipped'])

/** E3 派工的触发 ID 前缀：`assistant:<槽位键>`（公共映射见 `shared/links.js`）。 */
export { TRIGGER_PREFIX } from '../shared/links.js'

/** `statement` 上限：用户原话原样保存，只做长度保护。 */
export const MAX_STATEMENT_LENGTH = 2000

/** 成功条件条数与单条长度上限。 */
export const MAX_CRITERIA = 20
export const MAX_CRITERION_LENGTH = 500

/** 允许时段条数上限。 */
export const MAX_WINDOWS = 14

/** 单次推进说明与成果引用长度上限。 */
export const MAX_PROGRESS_NOTE = 1000
export const MAX_ARTIFACT_REF = 1000

/** 单条目标记住的幂等键条数上限（超出按最旧淘汰）。 */
export const MAX_IDEMPOTENCY_KEYS = 50

/** 默认下一次检查间隔：没有显式 `nextCheckAt`、也没有选窗实现时的兜底。 */
export const DEFAULT_CONTINUATION_MS = 3_600_000

/** 非空且已 trim 的字符串：拒收未规范化的输入，而不是替调用方改写。 */
export const text = value => typeof value === 'string' && value.trim() !== '' && value.trim() === value ? value : undefined

/** 纯对象（不含数组 / null）。 */
export const isPlainObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

/** 执行态是否已经结束。 */
export const isTerminalState = state => TERMINAL_STATES.has(state)

/**
 * 校验并规范化成功条件。
 * @param {unknown} value 候选数组。
 * @returns {{ok: true, value: string[]}|{ok: false, code: string, message: string}}
 */
export function normalizeCriteria(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CRITERIA) {
    return failure('invalid_input', `successCriteria 必须是 1–${MAX_CRITERIA} 条的非空数组`)
  }
  const criteria = []
  for (const item of value) {
    const line = text(item)
    if (line === undefined || line.length > MAX_CRITERION_LENGTH) {
      return failure('invalid_input', `successCriteria 每条必须非空、已 trim、最多 ${MAX_CRITERION_LENGTH} 字`)
    }
    if (criteria.includes(line)) return failure('invalid_input', `successCriteria 有重复：${line}`)
    criteria.push(line)
  }
  return success({ value: criteria })
}

/**
 * 校验并规范化允许时段。
 * @param {unknown} value 候选数组；`undefined` 表示不提供，`null` 表示清空。
 * @returns {{ok: true, value?: object[]}|{ok: false, code: string, message: string}}
 */
export function normalizeAllowedWindows(value) {
  if (value === undefined) return success({})
  if (value === null) return success({ value: undefined })
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_WINDOWS) {
    return failure('invalid_input', `allowedWindows 必须是 1–${MAX_WINDOWS} 条的非空数组`)
  }
  const windows = []
  for (const [index, raw] of value.entries()) {
    const label = `allowedWindows 第 ${index + 1} 条`
    if (!isPlainObject(raw)) return failure('invalid_input', `${label}必须是对象`)
    const days = weekdays(raw.days)
    if (days === undefined) return failure('invalid_input', `${label}的 days 要给出 1–7 的不重复整数（1=周一）`)
    const startTime = clockTime(raw.startTime)
    const endTime = clockTime(raw.endTime)
    if (startTime === undefined || endTime === undefined) {
      return failure('invalid_input', `${label}的 startTime / endTime 要写成 HH:mm:ss`)
    }
    if (startTime >= endTime) return failure('invalid_input', `${label}的 startTime 必须早于 endTime`)
    const timeZone = canonicalTimeZone(raw.timeZone)
    if (timeZone === undefined) return failure('invalid_input', `${label}的 timeZone 要是 IANA 时区名或 UTC`)
    windows.push({ days, startTime, endTime, timeZone })
  }
  return success({ value: windows })
}

/**
 * 校验 `estimateMinutes`。
 * @param {unknown} value 候选值；`undefined` 不提供，`null` 清空。
 * @returns {{ok: true, value?: number}|{ok: false, code: string, message: string}}
 */
export function normalizeEstimate(value) {
  if (value === undefined) return success({})
  if (value === null) return success({ value: undefined })
  if (!Number.isInteger(value) || value < 1 || value > 1440) {
    return failure('invalid_input', 'estimateMinutes 必须是 1–1440 的整数')
  }
  return success({ value })
}

/**
 * 校验带显式偏移的 ISO 时刻字段（`dueAt` / `nextCheckAt`）。
 * @param {unknown} value 候选值；`undefined` 不提供，`null` 清空。
 * @param {string} label 字段名，错误信息用。
 * @returns {{ok: true, value?: string}|{ok: false, code: string, message: string}}
 */
export function normalizeInstant(value, label) {
  if (value === undefined) return success({})
  if (value === null) return success({ value: undefined })
  if (instantMs(value) === undefined) {
    return failure('invalid_input', `${label} 要写成带显式偏移（Z 或 ±hh:mm）的 ISO 时刻`)
  }
  return success({ value })
}

/**
 * 校验 `complete` 的 `satisfied` 列表。是否覆盖全部条件由状态迁移那层判。
 * @param {unknown} value 候选数组。
 * @returns {{ok: true, value: string[]}|{ok: false, code: string, message: string}}
 */
export function normalizeSatisfied(value) {
  const checked = normalizeCriteria(value)
  if (checked.ok !== true) {
    return failure('invalid_input', 'complete 需要 satisfied：逐条列出已满足的成功条件（至少一条）')
  }
  return checked
}

/**
 * 从原始记录投影出冻结形状（不泄露 `idempotency` 等内部字段）。
 * @param {object} record 存储记录。
 * @returns {object} `GoalRecord`。
 */
export function projectGoal(record) {
  return {
    id: record.id,
    version: record.version,
    domain: GOAL_DOMAINS.includes(record.domain) ? record.domain : 'work',
    statement: record.statement,
    successCriteria: [...record.successCriteria],
    ...(record.dueAt === undefined ? {} : { dueAt: record.dueAt }),
    ...(record.allowedWindows === undefined
      ? {}
      : { allowedWindows: record.allowedWindows.map(window => ({ ...window, days: [...window.days] })) }),
    ...(record.estimateMinutes === undefined ? {} : { estimateMinutes: record.estimateMinutes }),
    progress: (record.progress ?? []).map(entry => ({ ...entry })),
    status: record.status,
    ...(record.blockedReason === undefined ? {} : { blockedReason: record.blockedReason }),
    ...(record.nextCheckAt === undefined ? {} : { nextCheckAt: record.nextCheckAt }),
    ...(record.lastRun === undefined ? {} : { lastRun: { ...record.lastRun } }),
    scheduleIds: [...(record.scheduleIds ?? [])],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

/**
 * 把一张 Superagent 工单投影成执行态（契约 §9）。
 *
 * 判定顺序与 `superagent/src/core/stage.ts` 一致：先看是否 ended，再看最新报告的
 * `ready/failed/blocked/waiting/progress/dropped`，最后才按 assignment 状态兜底。
 * 读不到报告时按「还在队列/执行中」算，不凭猜测判成功或失败。
 * @param {object} ticket Superagent `Ticket`（`store.tickets.get(id)` 的原样对象）。
 * @returns {{state: string, ended?: string, report?: string}} 执行态与来源字段。
 */
export function ticketExecutionState(ticket) {
  if (!isPlainObject(ticket)) return { state: 'waiting' }
  const ended = ticket.ended
  if (isPlainObject(ended)) {
    const outcome = typeof ended.outcome === 'string' ? ended.outcome : ''
    return {
      state: outcome === 'completed' || outcome === 'merged' ? 'succeeded' : 'failed_terminal',
      ended: outcome === '' ? 'ended' : outcome,
    }
  }
  const assignments = Array.isArray(ticket.assignments) ? ticket.assignments : []
  let report
  for (let index = assignments.length - 1; index >= 0; index -= 1) {
    if (isPlainObject(assignments[index]?.report)) {
      report = assignments[index].report
      break
    }
  }
  const state = report?.state
  switch (state) {
    case 'ready': return { state: 'succeeded', report: 'ready' }
    case 'failed': return { state: 'failed_retryable', report: 'failed' }
    case 'blocked': return { state: 'waiting', report: 'blocked' }
    case 'waiting': return { state: 'waiting', report: 'waiting' }
    case 'dropped': return { state: 'failed_terminal', report: 'dropped' }
    case 'progress': return { state: 'running', report: 'progress' }
    default: break
  }
  const last = assignments.at(-1)
  // assignment 已结束但没有任何报告 = 工人这一轮没活可干，等下一次唤醒，不是失败。
  if (isPlainObject(last) && last.state === 'ended') return { state: 'waiting' }
  return { state: 'running' }
}

/**
 * 一次执行终结时写进 `progress` 的说明。
 * @param {string} ticketId 工单 ID。
 * @param {string} state 终结执行态。
 * @returns {string}
 */
export function progressNote(ticketId, state) {
  switch (state) {
    case 'succeeded': return `执行成功（工单 ${ticketId}）`
    case 'failed_retryable': return `执行失败，可重试（工单 ${ticketId}）`
    case 'failed_terminal': return `执行失败（工单 ${ticketId}）`
    default: return `执行中（工单 ${ticketId}）`
  }
}

/** 截断到指定长度，超出补省略号。 */
function clip(value, maximum) {
  const text = String(value)
  return text.length <= maximum ? text : `${text.slice(0, Math.max(0, maximum - 1))}…`
}

/**
 * 续排时给下一次检查安排写什么。
 * @param {object} goal 目标记录（存储原样）。
 * @param {{at: string, timeZone: string, sessionId?: string, title?: string, instruction?: string}} plan 计划。
 * @returns {object} AssistantScheduler `upsert` 输入。
 */
export function continuationInput(goal, plan) {
  const ticketId = goal.lastRun?.ticketId
  const criteria = goal.successCriteria.map(item => `- ${item}`).join('\n')
  const instruction = plan.instruction ?? [
    `继续推进目标 ${goal.id}。`,
    `用户原话：${goal.statement}`,
    `成功条件（必须逐条显式满足）：\n${criteria}`,
    ...(ticketId === undefined ? [] : [`最近一次执行：工单 ${ticketId}（结果 ${goal.lastRun?.outcome ?? '未知'}）。`]),
    ...(plan.note === undefined ? [] : [`附注：${plan.note}`]),
    '请先核对目标当前状态：若已完成或已暂停，不要执行任何操作；否则推进剩余工作并调用 assistant_goal 的 advance 记录；',
    '只有全部成功条件都已被显式判定满足时，才调用 complete 并在 satisfied 里逐条列出。',
  ].join('\n')
  return {
    kind: plan.kind ?? 'autonomous',
    title: clip(plan.title ?? `目标检查：${goal.statement}`, 120),
    instruction: clip(instruction, 2000),
    timeZone: plan.timeZone,
    rule: { type: 'at', at: plan.at },
    goalId: goal.id,
    ...(goal.allowedWindows === undefined ? {} : { allowedWindows: goal.allowedWindows }),
    ...(goal.estimateMinutes === undefined ? {} : { estimateMinutes: goal.estimateMinutes }),
    ...(goal.dueAt === undefined ? {} : { dueAt: goal.dueAt }),
    ...(plan.windows === undefined ? {} : { windows: plan.windows }),
    ...(plan.durationMinutes === undefined ? {} : { durationMinutes: plan.durationMinutes }),
    ...(plan.busy === undefined ? {} : { busy: plan.busy }),
    ...(plan.sessionId === undefined ? {} : { adapter: { sessionId: plan.sessionId } }),
  }
}

/** `HH:mm:ss` → 当天毫秒数。 */
const clockMs = value => {
  const [hour, minute, second] = value.split(':').map(Number)
  return ((hour * 60 + minute) * 60 + second) * 1000
}

/**
 * 把周期性的允许时段物化成最近几条具体区间。
 *
 * E3 的调度器对 `kind:'autonomous'` 只收具体 `windows`（`{start,end}` ISO），再由
 * `planWindow` 在区间里按忙碌块与时长选窗。这里只做「用户允许的时段落在哪几个具体
 * 区间」的展开，不选窗、不避忙——选窗仍然归调度器；`allowedWindows` 同时原样带给它。
 *
 * 非法/缺字段的允许时段返回 `invalid_input` 并点名第几条，不抛异常（损坏的历史数据
 * 也要能走成一条可读的失败，而不是把轮询打断）。
 * @param {Array<{days: number[], startTime: string, endTime: string, timeZone: string}>|undefined} allowedWindows 允许时段。
 * @param {number} nowMs 当前时刻。
 * @returns {{ok: true, windows: {start: string, end: string}[]}|{ok: false, code: string, message: string}}
 */
export function materializeWindows(allowedWindows, nowMs) {
  const checked = normalizeAllowedWindows(allowedWindows)
  if (checked.ok !== true) return checked
  const windows = []
  for (const [index, window] of (checked.value ?? []).entries()) {
    const span = clockMs(window.endTime) - clockMs(window.startTime)
    if (!(span > 0)) {
      return failure('invalid_input', `allowedWindows 第 ${index + 1} 条的时段长度不合法`)
    }
    const rule = { type: 'weekly', weekdays: window.days, time: window.startTime }
    let from = nowMs
    for (let round = 0; round < 3; round += 1) {
      let start
      try {
        start = nextOccurrence(rule, window.timeZone, from)
      } catch (error) {
        return failure('invalid_input', `allowedWindows 第 ${index + 1} 条无法展开：${error?.message ?? String(error)}`)
      }
      if (start === undefined) break
      const startMs = Date.parse(start)
      if (!Number.isFinite(startMs)) {
        return failure('invalid_input', `allowedWindows 第 ${index + 1} 条展开出了非法时刻`)
      }
      windows.push({ start: new Date(startMs).toISOString(), end: new Date(startMs + span).toISOString() })
      from = startMs + 1000
    }
  }
  windows.sort((left, right) => left.start.localeCompare(right.start))
  return success({ windows: windows.slice(0, 8) })
}
