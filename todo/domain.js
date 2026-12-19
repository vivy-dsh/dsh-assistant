/**
 * dsh-assistant 待办域：纯函数，零 I/O、零时钟副作用。
 *
 * 待办是「要做的一件事」，不是「某个时刻要说的一句话」：它有自己的身份（`todo_…`）、
 * 域标签（工作 / 生活）、档位（要人注意 / 要人批 / 我自己办）、优先级与状态。
 * 状态只有四个：`open`（还没动）、`doing`（在做）、`done`（做完了）、`dismissed`（不做了）。
 * 完成与搁置都不删记录——Today 点掉之后档案里还查得到。
 *
 * 与 `work` 的分工：目标定义「为了什么」，待办定义「下一件具体的事」；待办必须挂一个目标，
 * 不存游离条目（生活侧的零散条目挂固定目标 `goal_life_inbox`，由页面/服务保证存在）。
 * @module dsh-assistant/todo/domain
 */

import { failure, instantMs, success } from '../scheduler/domain.js'
import { GOAL_ID } from '../work/domain.js'

/** 业务 ID 前缀。 */
export const TODO_ID_PREFIX = 'todo_'

/** 业务 ID 形状：`todo_` + 稳定业务串。 */
export const TODO_ID = /^todo_[A-Za-z0-9-]+$/

/** 域标签：决定这条待办去工作页还是生活页。 */
export const TODO_DOMAINS = ['work', 'life']

/** 档位：决定它要不要打扰主人。`attention` 与 `approval` 进 Today，`agent` 不进。 */
export const TODO_LANES = ['attention', 'approval', 'agent']

/** 优先级：只影响排序，不影响是否出现。 */
export const TODO_PRIORITIES = ['high', 'normal', 'low']

/** 状态（冻结四态）。 */
export const TODO_STATUSES = ['open', 'doing', 'done', 'dismissed']

/** 来源：人交代的、持久化生成的、agent 自己排的。 */
export const TODO_SOURCES = ['user', 'persist', 'agent']

/** 标题与备注上限（与看板卡同档）。 */
export const MAX_TITLE_LENGTH = 200
export const MAX_NOTE_LENGTH = 1000
export const MAX_SUBTASKS = 50
export const MAX_SUBTASK_TITLE = 200
export const MAX_SUBTASK_NOTE = 1000
const SUBTASK_ID = /^sub_[A-Za-z0-9-]{1,40}$/

/** 单次查询条数上限。 */
export const MAX_LIMIT = 500
/** 列内顺序（可选）的绝对值上限：只用来挡住坏数据，不是业务刻度。 */
export const MAX_ORDER = 1e9

/** 看板列 ID 形状（与 `dsh-daily/board.js` 的 `COLUMN_ID` 一致）。 */
export const COLUMN_ID = /^col_[A-Za-z0-9-]{1,48}$/

/** 非空、已 trim 的字符串；未规范化的输入拒收，不替调用方改写。 */
export const text = value => typeof value === 'string' && value.trim() !== '' && value.trim() === value ? value : undefined

/** 纯对象（不含数组 / null）。 */
export const isPlainObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 优先级排序权重：数字小的排前面。
 * @param {string} priority 优先级。
 * @returns {number}
 */
export function priorityRank(priority) {
  return priority === 'high' ? 0 : priority === 'low' ? 2 : 1
}
/**
 * 规范化可选的列内顺序：有限数字才收（允许负数与小数，中点法会用）；
 * `null` 由调用方按「清空」处理，这里只认数字。
 * @param {unknown} value 候选值。
 * @returns {number|undefined}
 */
export function orderOf(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.abs(value) > MAX_ORDER ? undefined : value
}

/**
 * 规范化域标签；缺省按 `work`（旧看板卡片都是工作侧）。
 * @param {unknown} value 候选值。
 * @returns {string|undefined}
 */
function domainOf(value) {
  if (value === undefined) return 'work'
  return TODO_DOMAINS.includes(value) ? value : undefined
}

/**
 * 规范化档位；缺省 `attention`——人交代的待办默认是要他看的。
 * @param {unknown} value 候选值。
 * @returns {string|undefined}
 */
function laneOf(value) {
  if (value === undefined) return 'attention'
  return TODO_LANES.includes(value) ? value : undefined
}

/**
 * 规范化优先级；缺省 `normal`。
 * @param {unknown} value 候选值。
 * @returns {string|undefined}
 */
function priorityOf(value) {
  if (value === undefined) return 'normal'
  return TODO_PRIORITIES.includes(value) ? value : undefined
}

/**
 * 规范化备注：空串与 `null` 都归一成空串，超长拒收。
 * @param {unknown} value 候选值。
 * @returns {string|undefined}
 */
function noteOf(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') return undefined
  const note = value.trim()
  return note.length > MAX_NOTE_LENGTH ? undefined : note
}

/**
 * 规范化来源：默认 `user`；`persist` / `agent` 可以带一个引用串。
 * @param {unknown} value 候选值。
 * @returns {{kind: string, ref?: string}|undefined}
 */
function sourceOf(value) {
  if (value === undefined) return { kind: 'user' }
  if (!isPlainObject(value) || !TODO_SOURCES.includes(value.kind)) return undefined
  if (value.ref === undefined) return { kind: value.kind }
  const ref = text(value.ref)
  return ref === undefined || ref.length > 200 ? undefined : { kind: value.kind, ref }
}

/**
 * 校验并规范化一组子待办（checklist）。
 *
 * - undefined = 调用方没提这个字段（更新时保持原样）
 * - null = 清空
 * - 数组 = 整组替换；带 id 的必须已存在（由 items 校验），没有 id 的是新增，由服务生成
 * @param {unknown} value
 * @returns {{ok:true, value:null|object[]}|{ok:false, code:string, message:string}}
 */
export function normalizeSubtasks(value) {
  if (value === undefined) return success({ value: undefined })
  if (value === null) return success({ value: null })
  if (!Array.isArray(value)) return failure('invalid_input', 'subtasks 必须是数组或 null')
  if (value.length > MAX_SUBTASKS) return failure('invalid_input', `subtasks 最多 ${MAX_SUBTASKS} 条`)
  const ids = new Set()
  const result = []
  for (const [index, raw] of value.entries()) {
    if (!isPlainObject(raw)) return failure('invalid_input', `第 ${index + 1} 条子待办必须是对象`)
    const title = text(raw.title)
    if (title === undefined) return failure('invalid_input', `第 ${index + 1} 条子待办 title 必填且非空`)
    if (title.length > MAX_SUBTASK_TITLE) return failure('invalid_input', `子待办 title 最多 ${MAX_SUBTASK_TITLE} 字`)
    let id
    if (raw.id !== undefined) {
      if (typeof raw.id !== 'string' || !SUBTASK_ID.test(raw.id)) {
        return failure('invalid_input', `第 ${index + 1} 条子待办 id 要写成 sub_…`)
      }
      if (ids.has(raw.id)) return failure('invalid_input', `子待办 id 重复：${raw.id}`)
      ids.add(raw.id)
      id = raw.id
    }
    let note
    if (raw.note !== undefined && raw.note !== null) {
      if (typeof raw.note !== 'string' || raw.note.length > MAX_SUBTASK_NOTE) {
        return failure('invalid_input', `子待办 note 最多 ${MAX_SUBTASK_NOTE} 字`)
      }
      const trimmed = raw.note.trim()
      if (trimmed !== '') note = trimmed
    }
    if (raw.done !== undefined && typeof raw.done !== 'boolean') {
      return failure('invalid_input', `第 ${index + 1} 条子待办 done 必须是布尔值`)
    }
    result.push({ ...(id === undefined ? {} : { id }), title, ...(note === undefined ? {} : { note }), done: raw.done === true })
  }
  return success({ value: result })
}

/**
 * 校验并规范化「新建一条待办」的输入。
 *
 * 新建不接受 `id`（由服务生成）、不接受 `status`（一律从 `open` 起）、不接受 `version`。
 * @param {unknown} input 工具或路由给的原始对象。
 * @returns {{ok: true, value: object}|{ok: false, code: string, message: string}}
 */
export function normalizeCreate(input) {
  if (!isPlainObject(input)) return failure('invalid_input', '新建待办需要一个对象')
  if (input.id !== undefined) return failure('invalid_input', '新建不接受 id；改已有待办用 update')

  const domain = domainOf(input.domain)
  if (domain === undefined) return failure('invalid_input', `domain 必须是 ${TODO_DOMAINS.join(' / ')}`)

  const goalId = text(input.goalId)
  if (domain === 'work') {
    // 工作侧不存游离条目：每条工作待办都必须归到某个目标。
    if (goalId === undefined || !GOAL_ID.test(goalId)) {
      return failure('invalid_input', 'work 域的 goalId 必填，且要写成 goal_…（工作目标不允许游离）')
    }
  } else if (goalId !== undefined && !GOAL_ID.test(goalId)) {
    // 生活侧允许不填：空的归到「其他想法」（视图兜底分组，不占一个假目标）。
    return failure('invalid_input', 'goalId 要写成 goal_…，或留空归入「其他想法」')
  }

  const title = text(input.title)
  if (title === undefined) return failure('invalid_input', 'title 必填且非空')
  if (title.length > MAX_TITLE_LENGTH) return failure('invalid_input', `title 最多 ${MAX_TITLE_LENGTH} 字`)

  const note = noteOf(input.note)
  if (note === undefined) return failure('invalid_input', `note 必须是字符串且最多 ${MAX_NOTE_LENGTH} 字`)

  const lane = laneOf(input.lane)
  if (lane === undefined) return failure('invalid_input', `lane 必须是 ${TODO_LANES.join(' / ')}`)

  const priority = priorityOf(input.priority)
  if (priority === undefined) return failure('invalid_input', `priority 必须是 ${TODO_PRIORITIES.join(' / ')}`)

  const source = sourceOf(input.source)
  if (source === undefined) return failure('invalid_input', `source 必须是 {kind: ${TODO_SOURCES.join(' / ')}, ref?}`)

  let dueAt
  if (input.dueAt !== undefined && input.dueAt !== null) {
    const ms = instantMs(input.dueAt)
    if (ms === undefined) return failure('invalid_input', 'dueAt 要写成带显式偏移（Z 或 ±hh:mm）的 ISO 时刻')
    dueAt = input.dueAt
  }

  const subtasks = normalizeSubtasks(input.subtasks)
  if (subtasks.ok !== true) return subtasks

  let column
  if (input.column !== undefined && input.column !== null) {
    if (typeof input.column !== 'string' || !COLUMN_ID.test(input.column)) {
      return failure('invalid_input', 'column 要写成 col_…（工作看板列 id）')
    }
    column = input.column
  }

  return success({
    value: {
      domain,
      ...(goalId === undefined ? {} : { goalId }),
      title,
      note,
      lane,
      priority,
      source,
      ...(dueAt === undefined ? {} : { dueAt }),
      ...(column === undefined ? {} : { column }),
      ...(subtasks.value === undefined ? {} : { subtasks: subtasks.value }),
    },
  })
}

/**
 * 校验并规范化「更新一条待办」的补丁。
 *
 * 可改 `title / note / lane / priority / dueAt / column / order`；`domain` 与 `goalId` 是归属身份，
 * 改归属等于换一条待办，不在补丁里开放。`status` 只走动作（move / complete / dismiss），
 * 不开放在补丁里，否则完成守卫会被绕过。
 * @param {unknown} patch 候选补丁。
 * @returns {{ok: true, value: object}|{ok: false, code: string, message: string}}
 */
export function normalizePatch(patch) {
  if (!isPlainObject(patch)) return failure('invalid_input', '更新需要对象')
  const value = {}
  if (patch.domain !== undefined || patch.goalId !== undefined) {
    return failure('invalid_input', 'domain / goalId 是归属身份，不能通过更新改；请新建一条')
  }
  if (patch.status !== undefined) {
    return failure('invalid_input', 'status 只走 move / complete / dismiss')
  }
  if (patch.title !== undefined) {
    const title = text(patch.title)
    if (title === undefined) return failure('invalid_input', 'title 不能为空')
    if (title.length > MAX_TITLE_LENGTH) return failure('invalid_input', `title 最多 ${MAX_TITLE_LENGTH} 字`)
    value.title = title
  }
  if (patch.note !== undefined) {
    const note = noteOf(patch.note)
    if (note === undefined) return failure('invalid_input', `note 必须是字符串且最多 ${MAX_NOTE_LENGTH} 字`)
    value.note = note
  }
  if (patch.lane !== undefined) {
    const lane = laneOf(patch.lane)
    if (lane === undefined) return failure('invalid_input', `lane 必须是 ${TODO_LANES.join(' / ')}`)
    value.lane = lane
  }
  if (patch.priority !== undefined) {
    const priority = priorityOf(patch.priority)
    if (priority === undefined) return failure('invalid_input', `priority 必须是 ${TODO_PRIORITIES.join(' / ')}`)
    value.priority = priority
  }
  if (patch.order !== undefined) {
    if (patch.order === null) value.order = null
    else {
      const order = orderOf(patch.order)
      if (order === undefined) {
        return failure('invalid_input', `order 必须是绝对值不超过 ${MAX_ORDER} 的有限数字，或 null 清空`)
      }
      value.order = order
    }
  }

  if (patch.dueAt !== undefined) {
    if (patch.dueAt === null) value.dueAt = null
    else {
      const ms = instantMs(patch.dueAt)
      if (ms === undefined) return failure('invalid_input', 'dueAt 要写成带显式偏移的 ISO 时刻')
      value.dueAt = patch.dueAt
    }
  }
  const subtasks = normalizeSubtasks(patch.subtasks)
  if (subtasks.ok !== true) return subtasks
  if (subtasks.value !== undefined) value.subtasks = subtasks.value

  if (patch.column !== undefined) {
    if (patch.column === null) value.column = null
    else {
      if (typeof patch.column !== 'string' || !COLUMN_ID.test(patch.column)) {
        return failure('invalid_input', 'column 要写成 col_…（工作看板列 id）')
      }
      value.column = patch.column
    }
  }
  return success({ value })
}

/**
 * 记录 → 给页面/工具看的投影（白名单）。内部字段不外泄。
 * @param {object} record 存储记录。
 * @returns {object}
 */
export function projectTodo(record) {
  return {
    id: record.id,
    version: record.version,
    domain: record.domain,
    ...(record.goalId === undefined ? {} : { goalId: record.goalId }),
    title: record.title,
    note: record.note,
    lane: record.lane,
    priority: record.priority,
    status: record.status,
    ...(record.column === undefined ? {} : { column: record.column }),    ...(Number.isFinite(record.order) ? { order: record.order } : {}),
    ...(record.dueAt === undefined ? {} : { dueAt: record.dueAt }),
    ...(Array.isArray(record.subtasks) && record.subtasks.length > 0
      ? {
        subtasks: record.subtasks.map(item => ({
          id: item.id, title: item.title, ...(item.note === undefined ? {} : { note: item.note }),
          done: item.done === true, ...(item.doneAt === undefined ? {} : { doneAt: item.doneAt }),
        })),
        subtaskProgress: { done: record.subtasks.filter(item => item.done === true).length, total: record.subtasks.length },
      }
      : {}),
    ...(record.remindScheduleId === undefined ? {} : { remindScheduleId: record.remindScheduleId }),
    ...(record.reminderBlocked === undefined ? {} : { reminderBlocked: record.reminderBlocked }),
    source: { ...record.source },
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}
