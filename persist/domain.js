/**
 * dsh-assistant 持久化域：纯函数，零 I/O、零时钟副作用。
 *
 * 一条持久化回答三件事：「看什么」（`policy`）、「什么时候看」（`nextWakeAt` / `cadence`）、
 * 「看完了交给谁」（阶段四的产出分档）。它和定时任务的分界在第二条：`nextWakeAt` 是它
 * **上一次跑完自己排的**，不是人配的周期；`cadence` 只是给「下次该排多远」一个上下界。
 *
 * 排期已接：active 的记录经 `armSchedule` 排 routine，`scheduleId` / `nextWakeAt` 回写记录；
 * 排不上写 `scheduleError`，页面照实显示有没有排。
 *
 * 与目标 / 待办的分工：目标定义「为了什么」，待办是「下一件具体的事」，持久化是
 * 「要反复看的那件事」。三者都挂目标（工作侧必挂，生活侧可空）。
 * @module dsh-assistant/persist/domain
 */

import { failure, instantMs, success } from '../scheduler/domain.js'
import { GOAL_ID } from '../work/domain.js'

/** 业务 ID 前缀。 */
export const PERSIST_ID_PREFIX = 'persist_'

/** 业务 ID 形状。 */
export const PERSIST_ID = /^persist_[A-Za-z0-9-]+$/

/** 域标签。 */
export const PERSIST_DOMAINS = ['work', 'life']

/** 状态（冻结三态：`closed` 是走完/不做了，保留记录供追溯）。 */
export const PERSIST_STATUSES = ['active', 'paused', 'closed']

/** 标题、指令、策略文字的上限。 */
export const MAX_TITLE_LENGTH = 200
export const MAX_INSTRUCTION_LENGTH = 2000
export const MAX_DECIDE_LENGTH = 500

/** 策略里的纳入 / 排除清单上限。 */
export const MAX_POLICY_ITEMS = 8
export const MAX_POLICY_ITEM_LENGTH = 60

/** 节奏上下界（小时）：默认 12 小时到 7 天。 */
export const DEFAULT_MIN_HOURS = 12
export const DEFAULT_MAX_HOURS = 168
export const MIN_HOURS_FLOOR = 1
export const MAX_HOURS_CEIL = 24 * 30

/** 单次查询条数上限。 */
export const MAX_LIMIT = 500

/** 非空、已 trim 的字符串。 */
export const text = value => typeof value === 'string' && value.trim() !== '' && value.trim() === value ? value : undefined

/** 纯对象（不含数组 / null）。 */
export const isPlainObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 规范化策略：缺省是一个空策略（看什么、什么算重要都交给 instruction 里的自由文字）。
 * @param {unknown} value 候选值。
 * @returns {{include: string[], exclude: string[], decide?: string}|undefined}
 */
function policyOf(value) {
  if (value === undefined || value === null) return { include: [], exclude: [] }
  if (!isPlainObject(value)) return undefined
  const lists = {}
  for (const key of ['include', 'exclude']) {
    const raw = value[key]
    if (raw === undefined) {
      lists[key] = []
      continue
    }
    if (!Array.isArray(raw) || raw.length > MAX_POLICY_ITEMS) return undefined
    const items = []
    for (const item of raw) {
      const line = text(item)
      if (line === undefined || line.length > MAX_POLICY_ITEM_LENGTH) return undefined
      if (items.includes(line)) continue
      items.push(line)
    }
    lists[key] = items
  }
  if (value.decide === undefined) return { ...lists }
  const decide = text(value.decide)
  if (decide === undefined || decide.length > MAX_DECIDE_LENGTH) return undefined
  return { ...lists, decide }
}

/**
 * 规范化节奏：必须满足 `1 ≤ minHours ≤ maxHours ≤ 30 天`。
 * @param {unknown} value 候选值。
 * @returns {{minHours: number, maxHours: number}|undefined}
 */
function cadenceOf(value) {
  if (value === undefined || value === null) return { minHours: DEFAULT_MIN_HOURS, maxHours: DEFAULT_MAX_HOURS }
  if (!isPlainObject(value)) return undefined
  const minHours = value.minHours === undefined ? DEFAULT_MIN_HOURS : value.minHours
  const maxHours = value.maxHours === undefined ? DEFAULT_MAX_HOURS : value.maxHours
  if (!Number.isInteger(minHours) || !Number.isInteger(maxHours)) return undefined
  if (minHours < MIN_HOURS_FLOOR || maxHours > MAX_HOURS_CEIL || minHours > maxHours) return undefined
  return { minHours, maxHours }
}

/**
 * 校验并规范化「新建一条持久化」。
 * @param {unknown} input 原始输入。
 * @returns {{ok: true, value: object}|{ok: false, code: string, message: string}}
 */
export function normalizeCreate(input) {
  if (!isPlainObject(input)) return failure('invalid_input', '新建持久化需要一个对象')
  if (input.id !== undefined) return failure('invalid_input', '新建不接受 id；改已有的用 update')

  const domain = input.domain === undefined ? 'work' : input.domain
  if (!PERSIST_DOMAINS.includes(domain)) return failure('invalid_input', `domain 必须是 ${PERSIST_DOMAINS.join(' / ')}`)

  const goalId = text(input.goalId)
  if (domain === 'work') {
    if (goalId === undefined || !GOAL_ID.test(goalId)) {
      return failure('invalid_input', 'work 域的 goalId 必填，且要写成 goal_…（工作目标不允许游离）')
    }
  } else if (goalId !== undefined && !GOAL_ID.test(goalId)) {
    return failure('invalid_input', 'goalId 要写成 goal_…，或留空归入「其他想法」')
  }

  const title = text(input.title)
  if (title === undefined) return failure('invalid_input', 'title 必填且非空')
  if (title.length > MAX_TITLE_LENGTH) return failure('invalid_input', `title 最多 ${MAX_TITLE_LENGTH} 字`)

  const instruction = text(input.instruction)
  if (instruction === undefined) {
    return failure('invalid_input', 'instruction 必填：到点要它做什么，写清楚')
  }
  if (instruction.length > MAX_INSTRUCTION_LENGTH) {
    return failure('invalid_input', `instruction 最多 ${MAX_INSTRUCTION_LENGTH} 字`)
  }

  const policy = policyOf(input.policy)
  if (policy === undefined) {
    return failure('invalid_input', `policy 的 include / exclude 各最多 ${MAX_POLICY_ITEMS} 条、每条 ${MAX_POLICY_ITEM_LENGTH} 字`)
  }
  const cadence = cadenceOf(input.cadence)
  if (cadence === undefined) {
    return failure('invalid_input', `cadence 要满足 ${MIN_HOURS_FLOOR} ≤ minHours ≤ maxHours ≤ ${MAX_HOURS_CEIL}（整数小时）`)
  }

  let nextWakeAt
  if (input.nextWakeAt !== undefined && input.nextWakeAt !== null) {
    if (instantMs(input.nextWakeAt) === undefined) {
      return failure('invalid_input', 'nextWakeAt 要写成带显式偏移（Z 或 ±hh:mm）的 ISO 时刻')
    }
    nextWakeAt = input.nextWakeAt
  }

  return success({
    value: {
      domain,
      ...(goalId === undefined ? {} : { goalId }),
      title,
      instruction,
      policy,
      cadence,
      ...(nextWakeAt === undefined ? {} : { nextWakeAt }),
    },
  })
}

/**
 * 校验并规范化更新补丁。
 *
 * 可改 `title / instruction / policy / cadence / nextWakeAt`；`domain` / `goalId` 是归属身份，
 * 不在补丁里开放；`status` 只走 `pause` / `resume` / `close`。
 * @param {unknown} patch 候选补丁。
 * @returns {{ok: true, value: object}|{ok: false, code: string, message: string}}
 */
export function normalizePatch(patch) {
  if (!isPlainObject(patch)) return failure('invalid_input', '更新需要对象')
  if (patch.domain !== undefined || patch.goalId !== undefined) {
    return failure('invalid_input', 'domain / goalId 是归属身份，不能通过更新改；请新建一条')
  }
  if (patch.status !== undefined) return failure('invalid_input', 'status 只走 pause / resume / close')
  const value = {}
  if (patch.title !== undefined) {
    const title = text(patch.title)
    if (title === undefined) return failure('invalid_input', 'title 不能为空')
    if (title.length > MAX_TITLE_LENGTH) return failure('invalid_input', `title 最多 ${MAX_TITLE_LENGTH} 字`)
    value.title = title
  }
  if (patch.instruction !== undefined) {
    const instruction = text(patch.instruction)
    if (instruction === undefined) return failure('invalid_input', 'instruction 不能为空')
    if (instruction.length > MAX_INSTRUCTION_LENGTH) {
      return failure('invalid_input', `instruction 最多 ${MAX_INSTRUCTION_LENGTH} 字`)
    }
    value.instruction = instruction
  }
  if (patch.policy !== undefined) {
    const policy = policyOf(patch.policy)
    if (policy === undefined) return failure('invalid_input', 'policy 形状不对（include / exclude 各最多 8 条）')
    value.policy = policy
  }
  if (patch.cadence !== undefined) {
    const cadence = cadenceOf(patch.cadence)
    if (cadence === undefined) return failure('invalid_input', 'cadence 形状不对（整数小时，1 ≤ min ≤ max ≤ 720）')
    value.cadence = cadence
  }
  if (patch.nextWakeAt !== undefined) {
    if (patch.nextWakeAt === null) value.nextWakeAt = null
    else {
      if (instantMs(patch.nextWakeAt) === undefined) {
        return failure('invalid_input', 'nextWakeAt 要写成带显式偏移的 ISO 时刻')
      }
      value.nextWakeAt = patch.nextWakeAt
    }
  }
  return success({ value })
}

/**
 * 记录 → 给页面/工具看的投影（白名单）。
 * @param {object} record 存储记录。
 * @returns {object}
 */
export function projectPersist(record) {
  return {
    id: record.id,
    version: record.version,
    domain: record.domain,
    ...(record.goalId === undefined ? {} : { goalId: record.goalId }),
    title: record.title,
    instruction: record.instruction,
    policy: {
      include: [...(record.policy?.include ?? [])],
      exclude: [...(record.policy?.exclude ?? [])],
      ...(record.policy?.decide === undefined ? {} : { decide: record.policy.decide }),
    },
    cadence: { ...record.cadence },
    ...(record.nextWakeAt === undefined ? {} : { nextWakeAt: record.nextWakeAt }),
    ...(record.scheduleId === undefined ? {} : { scheduleId: record.scheduleId }),
    ...(record.scheduleError === undefined ? {} : { scheduleError: record.scheduleError }),
    ...(record.lastRun === undefined ? {} : { lastRun: { ...record.lastRun } }),
    history: Array.isArray(record.history) ? record.history.map(row => ({ ...row })) : [],
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}
