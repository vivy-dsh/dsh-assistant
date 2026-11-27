/**
 * dsh-assistant 调度域：纯函数，零 I/O、零时钟副作用。
 *
 * 这里只有三件事：输入校验、下一次/最近一次到期时间的计算、槽位键的拼装与解析。
 * 状态迁移与落盘在 `scheduler.js`，底层调度器映射在 `adapters/`——分层是为了让
 * 「旧版本唤醒必须失效」这类规矩能被单测直接钉住，不依赖任何宿主服务。
 *
 * 冻结项来自 `docs/personal-assistant-contract.md` §4：业务 ID `sch_…`、`version`、
 * 规则五型、`slot = id@version#slotISO`、`consumedSlots` 上限 20。改冻结项要先改契约。
 * @module dsh-assistant/scheduler/domain
 */

/** 业务 ID 前缀。 */
export const SCHEDULE_ID_PREFIX = 'sch_'

/** `every` 规则的最小间隔（秒），与 DSH schedule 的下限一致。 */
export const MIN_EVERY_SECONDS = 60

/** 标题上限，与 DSH schedule 的 title 上限一致（DSH 适配器要原样传下去）。 */
export const MAX_TITLE_LENGTH = 120

/** 指令上限：到点交给 worker 的那段话。 */
export const MAX_INSTRUCTION_LENGTH = 2000

/** `consumedSlots` 保留的最近槽位数。 */
export const MAX_CONSUMED_SLOTS = 20

/** 错过窗口默认小时数：超过它只标 missed，不进到期事件。 */
export const DEFAULT_MISSED_WINDOW_HOURS = 24

/** 安排种类（冻结）。 */
export const SCHEDULE_KINDS = ['reminder', 'routine', 'autonomous']

/** 安排状态（冻结）。 */
export const SCHEDULE_STATUSES = ['active', 'paused', 'cancelled', 'completed']

/**
 * 向前/向后找日期的硬上限（天）。
 *
 * 任何可满足的日历规则在 4 年内必有一解（含 2 月 29 日与星期组合）；把上限压在这里，
 * 一条永不匹配的规则（如 `0 0 31 2 *`）也只是固定代价，而不是逐日扫到四位数年份。
 */
const SEARCH_DAYS = 1500

/** 带显式偏移的 RFC 3339 时刻；不带时区的时间点一律拒。 */
const OFFSET_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

/** 本地钟点：HH:mm 或 HH:mm:ss[.SSS]。 */
const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d{1,3}))?)?$/

/** 槽位键：业务 ID + 版本 + 槽位时刻。 */
const SLOT = /^(sch_[A-Za-z0-9-]+)@(\d+)#(.+)$/

/** 成功结果：冻结形状是 `{ok:true, item?, created?, version?}`。 */
export function success(fields = {}) {
  return { ok: true, ...fields }
}

/** 失败结果：`{ok:false, code, message}`，`code` 属于冻结词表。 */
export function failure(code, message) {
  return { ok: false, code, message }
}

/** 当前时刻的 ISO 字符串。 */
export function isoTime(ms) {
  return new Date(ms).toISOString()
}

/**
 * 生成一个稳定业务 ID：前缀 + 12 位十六进制。
 * 用随机源而不是计数器：并发进程各写各的记录时不会撞号（撞了也只会被 CAS 挡住）。
 * @param {string} prefix - `sch_` / `goal_` / `whisper_`。
 * @returns {string}
 */
export function businessId(prefix) {
  const bytes = new Uint8Array(6)
  globalThis.crypto.getRandomValues(bytes)
  return prefix + [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * 解析带显式偏移的 RFC 3339 时刻。
 * @param {unknown} value 候选值。
 * @returns {number|undefined} 毫秒时间戳；非法时 undefined。
 */
export function instantMs(value) {
  if (typeof value !== 'string' || !OFFSET_INSTANT.test(value)) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * 规范化 IANA 时区名；`UTC` 原样接受。
 * @param {unknown} value 候选值。
 * @returns {string|undefined}
 */
export function canonicalTimeZone(value) {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) return undefined
  if (value !== 'UTC' && !/^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)+$/.test(value)) return undefined
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone
  } catch {
    return undefined
  }
}

/**
 * 规范化本地钟点为 `HH:mm:ss`。
 * @param {unknown} value 候选值。
 * @returns {string|undefined}
 */
export function clockTime(value) {
  const match = typeof value === 'string' ? CLOCK.exec(value) : null
  if (match === null) return undefined
  return `${match[1]}:${match[2]}:${match[3] ?? '00'}`
}

/**
 * 规范化 ISO 星期集合：去重、升序、1=周一…7=周日。
 * @param {unknown} value 候选数组。
 * @returns {number[]|undefined}
 */
export function weekdays(value) {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const unique = new Set()
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 1 || item > 7) return undefined
    if (unique.has(item)) return undefined
    unique.add(item)
  }
  return [...unique].sort((left, right) => left - right)
}

/** 五个 cron 字段的取值范围与名字。 */
const CRON_FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'dayOfMonth', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'dayOfWeek', min: 0, max: 6 },
]

/**
 * 解析一个 cron 字段。
 * @param {string} text 字段文本。
 * @param {number} min 下界。
 * @param {number} max 上界。
 * @returns {{values: Set<number>, star: boolean}|undefined}
 */
function cronField(text, min, max) {
  const star = text.startsWith('*')
  const values = new Set()
  for (const term of text.split(',')) {
    const stepMatch = /^(.+)\/(\d+)$/.exec(term)
    const step = stepMatch === null ? 1 : Number(stepMatch[2])
    if (!Number.isInteger(step) || step < 1) return undefined
    const body = stepMatch === null ? term : stepMatch[1]
    let low
    let high
    if (body === '*') {
      low = min
      high = max
    } else if (body.includes('-')) {
      const [from, to] = body.split('-')
      if (!/^\d+$/.test(from) || !/^\d+$/.test(to)) return undefined
      low = Number(from)
      high = Number(to)
    } else {
      if (!/^\d+$/.test(body)) return undefined
      low = Number(body)
      high = stepMatch === null ? low : max
    }
    if (low < min || high > max || low > high) return undefined
    for (let value = low; value <= high; value += step) values.add(value)
  }
  return values.size === 0 ? undefined : { values, star }
}

/**
 * 解析五字段 Vixie cron 表达式。
 * @param {string} expression 表达式。
 * @returns {{text: string, fields: ReturnType<typeof cronField>[]}|undefined}
 */
export function cronExpression(expression) {
  if (typeof expression !== 'string') return undefined
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) return undefined
  const fields = []
  for (const [index, part] of parts.entries()) {
    const field = cronField(part, CRON_FIELDS[index].min, CRON_FIELDS[index].max)
    if (field === undefined) return undefined
    fields.push(field)
  }
  return { text: parts.join(' '), fields }
}

/** 本地日期；只做公历运算，不碰时区。 */
function addDays(date, days) {
  const utc = Date.UTC(date.year, date.month - 1, date.day) + days * 86_400_000
  const value = new Date(utc)
  return { year: value.getUTCFullYear(), month: value.getUTCMonth() + 1, day: value.getUTCDate() }
}

/** 该日期是星期几（0=周日…6=周六），与 cron 的 0-6 对齐。 */
function weekdayOf(date) {
  const value = new Date(Date.UTC(date.year, date.month - 1, date.day))
  return value.getUTCDay()
}

/** 一日之内的钟点；`HH:mm` 的秒按 0 处理（校验层会把它规范化成 `HH:mm:ss`）。 */
function clockParts(time) {
  const [hour, minute, second = '0'] = time.split(':')
  return { hour: Number(hour), minute: Number(minute), second: Number(second) }
}

/** 每个时区一个 formatter：构造 Intl 实例不便宜，按 zone 复用。 */
const formatters = new Map()

function formatterOf(timeZone) {
  let formatter = formatters.get(timeZone)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
    formatters.set(timeZone, formatter)
  }
  return formatter
}

/** 把一个绝对时刻读成该时区的本地日历拆分。 */
function localParts(ms, timeZone) {
  const parts = {}
  for (const part of formatterOf(timeZone).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value)
  }
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second }
}

/** 该时刻所在时区相对 UTC 的偏移（毫秒）。 */
function offsetAt(ms, timeZone) {
  const parts = localParts(ms, timeZone)
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  return asUtc - Math.floor(ms / 1000) * 1000
}

/**
 * 把一个本地钟点解成绝对时刻；落在夏令时缺口里的本地时间不存在，返回 undefined。
 * 重叠（重复的本地时间）取较早的那个，与 DSH schedule 的 `earlier` 一致。
 * @param {{year:number,month:number,day:number}} date 本地日期。
 * @param {{hour:number,minute:number,second:number}} time 本地钟点。
 * @param {string} timeZone IANA 时区。
 * @returns {number|undefined}
 */
export function instantOfLocal(date, time, timeZone) {
  const asUtc = Date.UTC(date.year, date.month - 1, date.day, time.hour, time.minute, time.second)
  let ms = asUtc - offsetAt(asUtc, timeZone)
  const refined = asUtc - offsetAt(ms, timeZone)
  if (refined !== ms) ms = refined
  const back = localParts(ms, timeZone)
  if (back.year !== date.year || back.month !== date.month || back.day !== date.day
    || back.hour !== time.hour || back.minute !== time.minute || back.second !== time.second) return undefined
  return ms
}

/** 逐日向前找第一个「该日期满足条件且本地钟点存在且晚于 fromMs」的时刻。 */
function nextWallInstant(time, timeZone, fromMs, matches) {
  const clock = clockParts(time)
  const start = localParts(fromMs, timeZone)
  for (let offset = 0; offset <= SEARCH_DAYS; offset += 1) {
    const date = addDays(start, offset)
    if (!matches(date)) continue
    const ms = instantOfLocal(date, clock, timeZone)
    if (ms === undefined || ms <= fromMs) continue
    return ms
  }
  return undefined
}

/** 逐日向后找最后一个「该日期满足条件且本地钟点存在且落在 [floorMs, nowMs]」的时刻。 */
function latestWallInstant(time, timeZone, nowMs, floorMs, matches) {
  const clock = clockParts(time)
  const end = localParts(nowMs, timeZone)
  const floorDate = localParts(floorMs, timeZone)
  for (let offset = 0; offset <= SEARCH_DAYS; offset += 1) {
    const date = addDays(end, -offset)
    if (compareDate(date, floorDate) < 0) return undefined
    if (!matches(date)) continue
    const ms = instantOfLocal(date, clock, timeZone)
    if (ms === undefined || ms > nowMs || ms < floorMs) continue
    return ms
  }
  return undefined
}

/** 比较两个本地日期。 */
function compareDate(left, right) {
  if (left.year !== right.year) return left.year - right.year
  if (left.month !== right.month) return left.month - right.month
  return left.day - right.day
}

/** cron 的「日」匹配：两个日字段都受限时取或，否则取与（Vixie 语义）。 */
function cronDateMatches(parsed, date) {
  const [, , dayOfMonth, month, dayOfWeek] = parsed.fields
  if (!month.values.has(date.month)) return false
  const onDayOfMonth = dayOfMonth.values.has(date.day)
  const onDayOfWeek = dayOfWeek.values.has(weekdayOf(date))
  if (!dayOfMonth.star && !dayOfWeek.star) return onDayOfMonth || onDayOfWeek
  return onDayOfMonth && onDayOfWeek
}

/** cron 一日之内的候选钟点，升序。 */
function cronClocks(parsed) {
  const clocks = []
  for (const hour of [...parsed.fields[1].values].sort((a, b) => a - b)) {
    for (const minute of [...parsed.fields[0].values].sort((a, b) => a - b)) clocks.push({ hour, minute, second: 0 })
  }
  return clocks
}

/** 下一个 cron 时刻。 */
function nextCronInstant(parsed, timeZone, fromMs) {
  const start = localParts(fromMs, timeZone)
  const clocks = cronClocks(parsed)
  for (let offset = 0; offset <= SEARCH_DAYS; offset += 1) {
    const date = addDays(start, offset)
    if (!cronDateMatches(parsed, date)) continue
    for (const clock of clocks) {
      const ms = instantOfLocal(date, clock, timeZone)
      if (ms !== undefined && ms > fromMs) return ms
    }
  }
  return undefined
}

/** 最近的 cron 时刻。 */
function latestCronInstant(parsed, timeZone, nowMs, floorMs) {
  const end = localParts(nowMs, timeZone)
  const floorDate = localParts(floorMs, timeZone)
  const clocks = cronClocks(parsed).reverse()
  for (let offset = 0; offset <= SEARCH_DAYS; offset += 1) {
    const date = addDays(end, -offset)
    if (compareDate(date, floorDate) < 0) return undefined
    if (!cronDateMatches(parsed, date)) continue
    for (const clock of clocks) {
      const ms = instantOfLocal(date, clock, timeZone)
      if (ms !== undefined && ms <= nowMs && ms >= floorMs) return ms
    }
  }
  return undefined
}

/**
 * 计算规则在 `fromMs` 之后的第一次到期。
 *
 * `at` 已过期时返回 undefined；`every` 以推进时刻为锚（相对间隔），底层 DSH 的锚点
 * 以它自己的 `scheduledAt` 为准，真实适配器会用适配器返回值覆盖这里的计算。
 * @param {object} rule 规则。
 * @param {string} timeZone IANA 时区（daily/weekly/cron 必需）。
 * @param {number} fromMs 起算时刻。
 * @returns {string|undefined} ISO 时刻。
 */
export function nextOccurrence(rule, timeZone, fromMs) {
  switch (rule.type) {
    case 'at': {
      const ms = instantMs(rule.at)
      return ms !== undefined && ms > fromMs ? isoTime(ms) : undefined
    }
    case 'every':
      return isoTime(fromMs + rule.seconds * 1000)
    case 'daily':
      return optionalIso(nextWallInstant(rule.time, timeZone, fromMs, () => true))
    case 'weekly': {
      const selected = new Set(rule.weekdays)
      return optionalIso(nextWallInstant(rule.time, timeZone, fromMs, date => selected.has(weekdayOf(date))))
    }
    case 'cron': {
      const parsed = cronExpression(rule.expression)
      return parsed === undefined ? undefined : optionalIso(nextCronInstant(parsed, timeZone, fromMs))
    }
    default:
      return undefined
  }
}

/**
 * 计算 `[floorMs, nowMs]` 之间最近的一次到期。
 * 用在「错过槽位」判定：窗口内最多补发最近一个，而不是把积压逐个补发。
 * @param {object} rule 规则。
 * @param {string} timeZone IANA 时区。
 * @param {number} nowMs 当前时刻。
 * @param {number} floorMs 下界（当前记录的 `nextRunAt`）。
 * @returns {string|undefined}
 */
export function latestOccurrence(rule, timeZone, nowMs, floorMs) {
  switch (rule.type) {
    case 'at': {
      const ms = instantMs(rule.at)
      return ms !== undefined && ms <= nowMs && ms >= floorMs ? isoTime(ms) : undefined
    }
    case 'every': {
      if (nowMs < floorMs) return undefined
      const step = rule.seconds * 1000
      return isoTime(floorMs + Math.floor((nowMs - floorMs) / step) * step)
    }
    case 'daily':
      return optionalIso(latestWallInstant(rule.time, timeZone, nowMs, floorMs, () => true))
    case 'weekly': {
      const selected = new Set(rule.weekdays)
      return optionalIso(latestWallInstant(rule.time, timeZone, nowMs, floorMs, date => selected.has(weekdayOf(date))))
    }
    case 'cron': {
      const parsed = cronExpression(rule.expression)
      return parsed === undefined ? undefined : optionalIso(latestCronInstant(parsed, timeZone, nowMs, floorMs))
    }
    default:
      return undefined
  }
}

function optionalIso(ms) {
  return ms === undefined ? undefined : isoTime(ms)
}

/**
 * 校验并规范化一条 `rule`。
 * @param {unknown} rule 候选规则。
 * @returns {{ok: true, rule: object}|{ok: false, code: string, message: string}}
 */
export function normalizeRule(rule) {
  if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) {
    return failure('invalid_input', 'rule 必须是对象')
  }
  switch (rule.type) {
    case 'at':
      return instantMs(rule.at) === undefined
        ? failure('invalid_input', 'at 规则需要带显式偏移的 ISO 时刻（Z 或 ±hh:mm）')
        : success({ rule: { type: 'at', at: rule.at } })
    case 'every':
      if (!Number.isSafeInteger(rule.seconds) || rule.seconds < MIN_EVERY_SECONDS) {
        return failure('invalid_input', `every.seconds 必须是不小于 ${MIN_EVERY_SECONDS} 的整数秒`)
      }
      return success({ rule: { type: 'every', seconds: rule.seconds } })
    case 'daily': {
      const time = clockTime(rule.time)
      return time === undefined
        ? failure('invalid_input', 'daily.time 要写成 HH:mm:ss')
        : success({ rule: { type: 'daily', time } })
    }
    case 'weekly': {
      const time = clockTime(rule.time)
      const days = weekdays(rule.weekdays)
      if (time === undefined) return failure('invalid_input', 'weekly.time 要写成 HH:mm:ss')
      if (days === undefined) return failure('invalid_input', 'weekly.weekdays 要给出 1–7 的不重复整数')
      return success({ rule: { type: 'weekly', weekdays: days, time } })
    }
    case 'cron': {
      const parsed = cronExpression(rule.expression)
      return parsed === undefined
        ? failure('invalid_input', 'cron.expression 要是五字段表达式（分 时 日 月 周）')
        : success({ rule: { type: 'cron', expression: parsed.text } })
    }
    default:
      return failure('invalid_input', 'rule.type 必须是 at / every / daily / weekly / cron')
  }
}

/**
 * 槽位键：`${id}@${version}#${slotISO}`。
 * 版本进键是有意的：改期之后旧槽位自然不再等于新记录的槽位，旧唤醒不需要补偿，直接失效。
 * @param {{id: string, version: number}} record 记录。
 * @param {string} slotISO 槽位时刻。
 * @returns {string}
 */
export function slotOf(record, slotISO) {
  return `${record.id}@${record.version}#${slotISO}`
}

/**
 * 解析槽位键。
 * @param {unknown} value 槽位键。
 * @returns {{id: string, version: number, slotISO: string}|undefined}
 */
export function parseSlot(value) {
  if (typeof value !== 'string') return undefined
  const match = SLOT.exec(value)
  if (match === null) return undefined
  const version = Number(match[2])
  if (!Number.isSafeInteger(version) || version < 1) return undefined
  if (instantMs(match[3]) === undefined) return undefined
  return { id: match[1], version, slotISO: match[3] }
}

/**
 * 安排态（契约 §9）：`scheduled | paused | cancelled | succeeded | missed`。
 *
 * 存储态只有 4 个（`active|paused|cancelled|completed`），展示态是派生的：
 * `active` 且有 `nextRunAt` → `scheduled`；`completed` → `succeeded`；
 * `missedSlot` 命中当前 `nextRunAt` → `missed`。执行态（`waiting/running/failed_*`）
 * 只由 E4/E5 按真实工单回填，调度层**不猜**。
 * @param {object} record 业务记录。
 * @param {number} [now] 当前毫秒，用于 `overdue`。
 * @returns {{state: string, overdue: boolean}}
 */
export function scheduleState(record, now = Date.now()) {
  if (record.status === 'paused') return { state: 'paused', overdue: false }
  if (record.status === 'cancelled') return { state: 'cancelled', overdue: false }
  if (record.status === 'completed') return { state: 'succeeded', overdue: false }
  if (record.missedSlot !== undefined && record.missedSlot === record.nextRunAt) return { state: 'missed', overdue: false }
  const due = record.nextRunAt === undefined ? undefined : Date.parse(record.nextRunAt)
  if (due === undefined || !Number.isFinite(due)) return { state: 'scheduled', overdue: false }
  return { state: 'scheduled', overdue: due <= now }
}

/**
 * 记录里只给调用方看的字段（冻结形状）；内部字段（如 `missedSlot`）不投影出去。
 *
 * `status` 保持**存储态**（页面按它做既有映射，不破坏 E3b）；`state` 是契约 §9 的
 * 安排态；`overdue` 表示「已到期、等待投递」（页面显示「已到期，等待投递」而不是 running）；
 * `delivery` 是投递证据（含漏投兜底），`planBlocked` 是无窗受阻原因。
 * @param {object} record 存储记录。
 * @param {number} [now] 当前毫秒。
 * @returns {object}
 */
export function projectRecord(record, now = Date.now()) {
  const { state, overdue } = scheduleState(record, now)
  return {
    id: record.id,
    version: record.version,
    kind: record.kind,
    title: record.title,
    instruction: record.instruction,
    timeZone: record.timeZone,
    rule: record.rule,
    status: record.status,
    state,
    ...(overdue ? { overdue: true } : {}),
    ...(record.goalId === undefined ? {} : { goalId: record.goalId }),
    ...(record.nextRunAt === undefined ? {} : { nextRunAt: record.nextRunAt }),
    adapter: {
      kind: record.adapter.kind,
      ...(record.adapter.scheduleId === undefined ? {} : { scheduleId: record.adapter.scheduleId }),
      ...(record.adapter.sessionId === undefined ? {} : { sessionId: record.adapter.sessionId }),
      ...(record.adapter.lastScheduleId === undefined ? {} : { lastScheduleId: record.adapter.lastScheduleId }),
    },
    ...(record.windows === undefined ? {} : { windows: record.windows }),
    ...(record.durationMinutes === undefined ? {} : { durationMinutes: record.durationMinutes }),
    ...(record.delivery === undefined ? {} : { delivery: record.delivery }),
    ...(record.planBlocked === undefined ? {} : { planBlocked: record.planBlocked }),
    // 契约 §4：超窗被标错过时要带上那个槽位——页面靠它显示「错过的那一次」，不靠自己推。
    ...(record.missedSlot === undefined ? {} : { missedSlot: record.missedSlot }),
    ...(record.lastRun === undefined ? {} : { lastRun: record.lastRun }),
    consumedSlots: [...record.consumedSlots],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}


