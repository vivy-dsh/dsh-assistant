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
   * 排序：优先级高的在前；同级按 `dueAt` 升序（没到期时间排在有之后的后面）；
   * 再按 `createdAt` 升序。页面不需要二次排序。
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
    const ordered = [...filtered].sort((left, right) => {
      const byPriority = priorityRank(left.priority) - priorityRank(right.priority)
      if (byPriority !== 0) return byPriority
      const leftDue = left.dueAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(left.dueAt)
      const rightDue = right.dueAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(right.dueAt)
      if (leftDue !== rightDue) return leftDue - rightDue
      const byCreated = String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? ''))
      return byCreated !== 0 ? byCreated : left.id.localeCompare(right.id)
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
        if (value === null) delete record[key]
        else record[key] = value
      }
      record.version += 1
      record.updatedAt = isoTime(this.now())
      return success({ item: projectTodo(record), version: record.version })
    })
  }

  /**
   * 工作侧挪列：改 `column`，可选同时改状态（待开始 / 进行中 / 已完成）。
   * @param {{id: string, column?: string|null, status?: string, expectedVersion?: number}} command 命令。
   * @returns {Promise<object>} `{ok:true, item, version}` 或冻结错误。
   */
  async move(command) {
    if (!isPlainObject(command)) return failure('invalid_input', 'move 需要对象')
    if (command.column === undefined && command.status === undefined) {
      return failure('invalid_input', 'move 至少要给 column 或 status')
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
    return this.mutateOne(command.id, command.expectedVersion, record => {
      if (column !== undefined) {
        if (column === null) delete record.column
        else record.column = column
      }
      if (command.status !== undefined) record.status = command.status
      record.version += 1
      record.updatedAt = isoTime(this.now())
      return success({ item: projectTodo(record), version: record.version })
    })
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
    const record = {
      id: businessId(TODO_ID_PREFIX),
      version: 1,
      ...checked.value,
      status: 'open',
      createdAt: stamp,
      updatedAt: stamp,
    }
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
        return change(record)
      })
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
  }
}
