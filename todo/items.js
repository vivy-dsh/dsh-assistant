/**
 * AssistantTodo：个人助手的总体待办门面。
 *
 * 一份库装下工作与生活两侧的待办：`domain` 打标决定它去哪边，`goalId` 决定它归哪个目标，
 * `lane` 决定它要不要打扰主人，`column` 只在工作侧参与看板分区。
 *
 * 四条硬规矩（每条都有对应测试）：
 * 1. **完成与搁置都不删记录**：`complete` / `dismiss` 只改状态，Today 点掉之后档案还在。
 * 2. **归属不可改**：`domain` / `goalId` 只在新建立时定，改归属要新建一条。
 * 3. **状态只走动作**：`move`（工作挪列）/ `complete` / `dismiss`；补丁改不了 status。
 * 4. **并发不覆盖**：带 `expectedVersion` 且对不上就回 `version_conflict`，不静默覆盖。
 *
 * 这个类不碰 DSH、不碰 HTTP，只依赖存储（复用 `scheduler/store.js`）。
 * @module dsh-assistant/todo/items
 */

import { businessId, failure, isoTime, success } from '../scheduler/domain.js'
import { StoreError } from '../scheduler/store.js'
import {
  MAX_LIMIT, TODO_DOMAINS, TODO_ID, TODO_ID_PREFIX, TODO_LANES, TODO_STATUSES,
  isPlainObject, normalizeCreate, normalizePatch, priorityRank, projectTodo,
} from './domain.js'

/**
 * 把客户端提交的整组子待办合进现有记录。
 * - 新增项没有 id → 生成 sub_…
 * - 更新项带 id → 必须已存在于当前记录，防止伪造/跨卡覆盖
 * - done 变 true 时补 doneAt；变回 false 时清掉
 * @param {object} record 当前记录（新建时传 {}）。
 * @param {object[]} raw 已由 normalizeSubtasks 校验过的数组。
 * @param {ReturnType<typeof isoTime>} stamp 当前时刻。
 * @param {boolean} requireExisting 更新时 true：带 id 的必须已存在。
 * @returns {{ok:true, value:object[]}|{ok:false, code:string, message:string}}
 */
function mergeSubtasks(record, raw, stamp, requireExisting) {
  const existing = new Map((Array.isArray(record?.subtasks) ? record.subtasks : []).map(item => [item.id, item]))
  const seen = new Set()
  const result = []
  for (const item of raw) {
    let id = item.id
    if (id === undefined) {
      id = businessId('sub_')
    } else if (requireExisting && !existing.has(id)) {
      return failure('invalid_input', `没有子待办 ${id}`)
    }
    if (seen.has(id)) return failure('invalid_input', `子待办 id 重复：${id}`)
    seen.add(id)
    const prior = existing.get(id)
    const done = item.done === true
    const doneAt = done ? (prior?.doneAt ?? stamp) : undefined
    result.push({
      id,
      title: item.title,
      ...(item.note === undefined ? {} : { note: item.note }),
      done,
      ...(doneAt === undefined ? {} : { doneAt }),
    })
  }
  return success({ value: result })
}

/** 把 StoreError 映射成冻结错误码：存储坏了是宿主问题，不是调用方的输入问题。 */
const storeFailure = error => error instanceof StoreError
  ? failure('dependency_missing', error.message)
  : undefined

/**
 * 统一日志形状：函数直接用，logger 对象按级别取；日志自己抛错也吞掉。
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

/** 列内顺序的最小间隔：两个邻居的差比它还窄就认为「这一段的精度用完了」。 */
const MIN_GAP = 1e-9

/** `position` 的上限：看板一块最多 200 张卡，这里给宽一点，只用来挡坏输入。 */
const MAX_POSITION = 1000

/**
 * 归列分组。看板默认四列里，拖过的卡片带列 id（`col_todo`）、没拖过的只带状态，
 * 两者显示在同一列，必须算同一组，否则 `position` 会数错邻居；自定义分区只按列 id
 * 分组（同一分区里的卡片状态可能各不相同）。
 */
const DEFAULT_COLUMN_GROUP = Object.freeze({ col_todo: 'open', col_doing: 'doing', col_done: 'done' })

function groupKeyOf(record) {
  if (record.column === undefined) return 'status:' + record.status
  const alias = DEFAULT_COLUMN_GROUP[record.column]
  return alias === undefined ? 'column:' + record.column : 'status:' + alias
}

/** 旧排序：优先级 → 到期 → 新建时间 → id。没有 order 的记录只有这一种顺序。 */
function legacyCompare(left, right) {
  const byPriority = priorityRank(left.priority) - priorityRank(right.priority)
  if (byPriority !== 0) return byPriority
  const leftDue = left.dueAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(left.dueAt)
  const rightDue = right.dueAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(right.dueAt)
  if (leftDue !== rightDue) return leftDue - rightDue
  const byCreated = String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? ''))
  return byCreated !== 0 ? byCreated : left.id.localeCompare(right.id)
}

/**
 * 有效顺序值：显式 `order` 优先；没有就用它在旧排序里的位次（整数）。
 * 全库都没有 `order` 时每个值就是位次本身，排序结果与旧实现逐条一致——向后兼容靠这条。
 */
function effectiveKey(record, rank) {
  return Number.isFinite(record.order) ? record.order : rank
}

/** 旧排序的整库位次：一次算好，list 与挪位都用它。 */
function rankOf(items) {
  const base = [...items].sort(legacyCompare)
  return { base, rank: new Map(base.map((item, index) => [item.id, index])) }
}

/** 规范化 `status` 查询参数：单值或数组都收，全部合法才行。 */
function requestedStatuses(value) {
  if (value === undefined) return undefined
  const list = Array.isArray(value) ? value : [value]
  if (list.length === 0) return undefined
  for (const item of list) {
    if (!TODO_STATUSES.includes(item)) return null
  }
  return [...new Set(list)]
}

export class AssistantTodo {
  /**
   * @param {{store: object, now?: () => number, log?: Function}} options
   *   `store` 是 `createStore({dir, file:'todos.json'})` 的产物。
   */
  constructor(options) {
    this.store = options.store
    this.now = options.now ?? Date.now
    this.log = normalizeLog(options.log)
  }

  /**
   * 查询待办投影。
   *
   * 排序：显式 `order` 升序在前（看板上人工拖出来的列内位置）；没有 `order` 的按它在
   * 旧排序里的位次算——旧排序是优先级高的在前、同级按 `dueAt` 升序（没有到期时间的
   * 垫底）、再按 `createdAt` 升序。全库都没有 `order` 时，结果与旧实现逐条一致。
   * @param {{domain?: string, goalId?: string, lane?: string|string[], status?: string|string[], limit?: number}} [query]
   * @returns {Promise<object>} `{ok:true, items}`
   */
  async list(query = {}) {
    if (query.domain !== undefined && !TODO_DOMAINS.includes(query.domain)) {
      return failure('invalid_input', `domain 必须是 ${TODO_DOMAINS.join(' / ')}`)
    }
    const lanes = query.lane === undefined ? undefined : Array.isArray(query.lane) ? query.lane : [query.lane]
    if (lanes !== undefined) {
      for (const lane of lanes) {
        if (!TODO_LANES.includes(lane)) return failure('invalid_input', `lane 必须是 ${TODO_LANES.join(' / ')}`)
      }
    }
    const statuses = requestedStatuses(query.status)
    if (statuses === null) return failure('invalid_input', `status 必须是 ${TODO_STATUSES.join(' / ')}`)
    const limit = query.limit ?? MAX_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      return failure('invalid_input', `limit 必须是 1–${MAX_LIMIT} 的整数`)
    }
    let items
    try {
      items = this.store.snapshot()
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
    let filtered = items
    if (query.domain !== undefined) filtered = filtered.filter(item => item.domain === query.domain)
    if (query.goalId !== undefined) filtered = filtered.filter(item => item.goalId === query.goalId)
    if (lanes !== undefined) filtered = filtered.filter(item => lanes.includes(item.lane))
    if (statuses !== undefined) filtered = filtered.filter(item => statuses.includes(item.status))
    /* 位次在整库上算（不随筛选变化），所以旧记录（全都没有 order）的相对顺序与旧实现
       逐条一致：Today 与任务页不受影响。 */
    const { rank } = rankOf(items)
    const ordered = [...filtered].sort((left, right) => {
      const byOrder = effectiveKey(left, rank.get(left.id)) - effectiveKey(right, rank.get(right.id))
      return byOrder !== 0 ? byOrder : legacyCompare(left, right)
    })
    return success({ items: ordered.slice(0, limit).map(projectTodo) })
  }

  /**
   * 读一条待办（只读快照，不写盘）。
   * @param {string} id 业务 ID（`todo_…`）。
   * @returns {Promise<object>} `{ok:true, item}` 或冻结错误。
   */
  async get(id) {
    if (typeof id !== 'string' || !TODO_ID.test(id)) return failure('invalid_input', 'id 必须写成 todo_…')
    let items
    try {
      items = this.store.snapshot()
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
    const record = items.find(item => item.id === id)
    return record === undefined ? failure('not_found', `没有待办 ${id}`) : success({ item: projectTodo(record) })
  }

  /**
   * 新建或更新一条待办。
   *
   * 无 `id` = 新建（`goalId` 与 `title` 必填）；有 `id` = 更新补丁（`expectedVersion` 必填）。
   * @param {object} input 见 `domain.js` 的两个 normalize。
   * @returns {Promise<object>} `{ok:true, item, created?, version}` 或冻结错误。
   */
  async upsert(input) {
    if (!isPlainObject(input)) return failure('invalid_input', 'upsert 需要对象')
    if (input.id === undefined) return this.createRecord(input)
    const patch = { ...input }
    delete patch.id
    delete patch.expectedVersion
    const checked = normalizePatch(patch)
    if (checked.ok !== true) return checked
    return this.mutateOne(input.id, input.expectedVersion, record => {
      // 可选字段传 null = 清空：删字段，不存 null，投影与看板都按「没有」处理。
      for (const [key, value] of Object.entries(checked.value)) {
        if (key === 'subtasks') {
          if (value === null) {
            delete record.subtasks
          } else {
            const merged = mergeSubtasks(record, value, isoTime(this.now()), true)
            if (merged.ok !== true) return merged
            if (merged.value.length === 0) delete record.subtasks
            else record.subtasks = merged.value
          }
          continue
        }
        if (value === null) delete record[key]
        else record[key] = value
      }
      record.version += 1
      record.updatedAt = isoTime(this.now())
      return success({ item: projectTodo(record), version: record.version })
    })
  }

  /**
   * 工作侧挪列 / 改状态 / 挪列内位置。
   *
   * `position` 是**目标列里从 0 开始的插槽序号**（看板拖拽的落点）。真正落盘的是 `order`：
   * 取目标位置前后两张卡有效顺序值的中点；两个邻居挨得太近（精度用完了）就把整列重新
   * 等距编号，只重排这一列。没有 `position` 时保持旧行为：只换列 / 状态。
   *
   * 完成（`status: 'done'`）不看 `position`：已完成那列按状态落位，列内位置不再有意义。
   * @param {{id: string, column?: string|null, status?: string, position?: number, expectedVersion?: number}} command 命令。
   * @returns {Promise<object>} `{ok:true, item, version}` 或冻结错误。
   */
  async move(command) {
    if (!isPlainObject(command)) return failure('invalid_input', 'move 需要对象')
    if (command.column === undefined && command.status === undefined && command.position === undefined) {
      return failure('invalid_input', 'move 至少要给 column、status 或 position')
    }
    let column
    if (command.column !== undefined) {
      if (command.column === null) column = null
      else if (typeof command.column === 'string' && /^col_[A-Za-z0-9-]{1,48}$/.test(command.column)) column = command.column
      else return failure('invalid_input', 'column 要写成 col_…')
    }
    if (command.status !== undefined && !['open', 'doing', 'done'].includes(command.status)) {
      return failure('invalid_input', 'move 的 status 只能是 open / doing / done')
    }
    let position
    if (command.position !== undefined) {
      if (!Number.isInteger(command.position) || command.position < 0 || command.position > MAX_POSITION) {
        return failure('invalid_input', `position 必须是 0–${MAX_POSITION} 的整数`)
      }
      position = command.position
    }
    return this.mutateOne(command.id, command.expectedVersion, (record, items) => {
      const groupBefore = groupKeyOf(record)
      if (column !== undefined) {
        if (column === null) delete record.column
        else record.column = column
      }
      if (command.status !== undefined) {
        record.status = command.status
        /* 完成即离开看板上的手工分区（待验收 / 待拍板）；看板按 done 落回「已完成」。 */
        if (command.status === 'done') delete record.column
      }
      if (command.status === 'done') {
        /* 已完成那一列按状态落位：旧 order 是别的列的位置，别再留着。 */
        delete record.order
      } else if (position !== undefined) {
        record.order = this.placeAt(record, position, items)
      } else if (groupKeyOf(record) !== groupBefore) {
        /* 换了列 / 状态但没给落点：旧 order 是原来那一列的，别把它带过去。 */
        delete record.order
      }
      record.version += 1
      record.updatedAt = isoTime(this.now())
      return success({ item: projectTodo(record), version: record.version })
    })
  }

  /**
   * 把一条卡放进它所在列的 `position` 位，返回要写进 `order` 的值。
   * 正常只写这一条；精度用完时交给 `renumber` 给同列卡片重新编号。
   * @param {object} record 已带上目标列 / 状态的记录。
   * @param {number} position 目标插槽序号。
   * @param {object[]} items 同一份快照里的整库。
   * @returns {number}
   */
  placeAt(record, position, items) {
    const { rank } = rankOf(items)
    const members = this.groupMembers(record, items, rank)
    const keys = members.map(item => effectiveKey(item, rank.get(item.id)))
    const at = Math.min(position, members.length)
    const before = at === 0 ? undefined : keys[at - 1]
    const after = at === keys.length ? undefined : keys[at]
    if (before === undefined && after === undefined) return 0
    if (before === undefined) return after - 1
    if (after === undefined) return before + 1
    if (after - before < MIN_GAP) return this.renumber(record, members, at, keys)
    return (before + after) / 2
  }

  /**
   * 同组卡片：同一列、同一侧、未搁置，不含自己，按当前有效顺序排好。
   * @param {object} record 目标记录。
   * @param {object[]} items 整库。
   * @param {Map<string, number>} rank 旧位次。
   * @returns {object[]}
   */
  groupMembers(record, items, rank) {
    const key = groupKeyOf(record)
    return items
      .filter(item => item.id !== record.id
        && groupKeyOf(item) === key
        && item.domain === record.domain
        && item.status !== 'dismissed')
      .map(item => ({ item, key: effectiveKey(item, rank.get(item.id)) }))
      .sort((left, right) => left.key - right.key || legacyCompare(left.item, right.item))
      .map(entry => entry.item)
  }

  /**
   * 整列重排：把这一列（含插进来的这条）的顺序值重新等距铺开。
   * 只碰这一列；被重新编号的邻居各自 +version，别的列一条都不动。
   * @param {object} record 插进来的记录。
   * @param {object[]} members 同组其它卡片（不含自己）。
   * @param {number} at 插槽序号。
   * @param {number[]} keys 同组其它卡片的有效顺序值。
   * @returns {number} 写进 `record.order` 的值。
   */
  renumber(record, members, at, keys) {
    const sequence = [...members]
    sequence.splice(at, 0, record)
    const low = keys.length === 0 ? 0 : Math.min(...keys)
    const high = keys.length === 0 ? 0 : Math.max(...keys)
    const span = Math.max(high - low, sequence.length + 1)
    const start = low - (span - (high - low)) / 2
    const step = span / (sequence.length + 1)
    sequence.forEach((item, index) => {
      item.order = start + (index + 1) * step
      if (item === record) return
      item.version += 1
      item.updatedAt = isoTime(this.now())
    })
    return record.order
  }

  /**
   * 完成：状态改 `done`。已经是 `done` 时幂等成功，不再 +version。
   * @param {{id: string, expectedVersion?: number}} command 命令。
   * @returns {Promise<object>}
   */
  async complete(command) {
    return this.settle(command, 'done')
  }

  /**
   * 搁置：状态改 `dismissed`（Today 点掉的就是它）。已经是 `dismissed` 时幂等成功。
   * @param {{id: string, expectedVersion?: number}} command 命令。
   * @returns {Promise<object>}
   */
  async dismiss(command) {
    return this.settle(command, 'dismissed')
  }

  /**
   * 从库里摘掉一条（不留档）。不存在时幂等成功 `{ok:true, deleted:false}`。
   * @param {{id: string, expectedVersion?: number}} command 命令。
   * @returns {Promise<object>}
   */
  async remove(command) {
    if (!isPlainObject(command) || typeof command.id !== 'string' || !TODO_ID.test(command.id)) {
      return failure('invalid_input', 'remove 需要 todo_… 形式的 id')
    }
    try {
      const result = await this.store.mutate(items => {
        const index = items.findIndex(item => item.id === command.id)
        if (index < 0) return success({ deleted: false })
        if (command.expectedVersion !== undefined && items[index].version !== command.expectedVersion) {
          return failure('version_conflict', `记录版本是 ${items[index].version}，命令期望 ${command.expectedVersion}`)
        }
        items.splice(index, 1)
        return success({ deleted: true })
      })
      return result
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
  }

  /**
   * 新建一条待办并落盘。
   * @param {object} input 原始输入。
   * @returns {Promise<object>}
   */
  async createRecord(input) {
    const checked = normalizeCreate(input)
    if (checked.ok !== true) return checked
    const now = this.now()
    const stamp = isoTime(now)
    const rawSubtasks = checked.value.subtasks
    const merged = Array.isArray(rawSubtasks) && rawSubtasks.length > 0
      ? mergeSubtasks({}, rawSubtasks, stamp, false)
      : null
    if (merged !== null && merged.ok !== true) return merged
    const record = {
      id: businessId(TODO_ID_PREFIX),
      version: 1,
      ...checked.value,
      ...(merged === null ? {} : { subtasks: merged.value }),
      status: 'open',
      createdAt: stamp,
      updatedAt: stamp,
    }
    if (merged === null) delete record.subtasks
    try {
      await this.store.mutate(items => {
        items.push(record)
      })
      return success({ item: projectTodo(record), created: true, version: record.version })
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
  }

  /**
   * 把一条记录推进到终态（`done` / `dismissed`）；同态幂等。
   * @param {object} command 命令。
   * @param {'done'|'dismissed'} status 目标状态。
   * @returns {Promise<object>}
   */
  async settle(command, status) {
    if (!isPlainObject(command)) return failure('invalid_input', `${status} 需要对象`)
    return this.mutateOne(command.id, command.expectedVersion, record => {
      if (record.status === status) {
        return success({ item: projectTodo(record), version: record.version })
      }
      record.status = status
      /* 收尾即离开工作板上的手工分区：看板按状态落「已完成」，不在「待验收 / 待拍板」
         里留一张已经做完的卡。历史记录仍带原 column 可追溯，不在这里保留。 */
      if (status === 'done') {
        delete record.column
        delete record.order
      }
      record.version += 1
      record.updatedAt = isoTime(this.now())
      return success({ item: projectTodo(record), version: record.version })
    })
  }

  /**
   * 在写队列里对一条记录做改动。
   * @param {string} id 业务 ID。
   * @param {number|undefined} expectedVersion 期望版本。
   * @param {(record: object) => object} change 改动并返回服务结果。
   * @returns {Promise<object>}
   */
  async mutateOne(id, expectedVersion, change) {
    if (typeof id !== 'string' || !TODO_ID.test(id)) return failure('invalid_input', 'id 必须写成 todo_…')
    try {
      return await this.store.mutate(items => {
        const record = items.find(item => item.id === id)
        if (record === undefined) return failure('not_found', `没有待办 ${id}`)
        if (expectedVersion !== undefined && record.version !== expectedVersion) {
          return failure('version_conflict', `记录版本是 ${record.version}，命令期望 ${expectedVersion}`)
        }
        return change(record, items)
      })
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
  }
}
