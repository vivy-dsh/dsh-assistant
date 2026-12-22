/**
 * AssistantPersist：个人助手的持久化门面。
 *
 * 记录与排期：建、改、停、启、收之外，active 的持久化经 `armSchedule` 建 routine 安排，
 * 暂停 / 收起时由 `reconcileSchedule` 停掉或撤掉底层安排。排不上就写 `scheduleError`，不假装会醒。
 *
 * 三条硬规矩（每条都有对应测试）：
 * 1. **归属不可改**：`domain` / `goalId` 只在新建立时定；改归属等于换一条持久化。
 * 2. **状态只走动作**：`pause` / `resume` / `close`；补丁写不了 status。
 * 3. **并发不覆盖**：`expectedVersion` 对不上回 `version_conflict`。
 *
 * 存储复用 `scheduler/store.js`（同一文件一把写队列 + 原子 rename + CAS）。
 * @module dsh-assistant/persist/items
 */

import { businessId, failure, isoTime, success } from '../scheduler/domain.js'
import { StoreError } from '../scheduler/store.js'
import {
  MAX_LIMIT, PERSIST_DOMAINS, PERSIST_ID, PERSIST_ID_PREFIX, PERSIST_STATUSES,
  isPlainObject, normalizeCreate, normalizePatch, projectPersist,
} from './domain.js'

/** 把 StoreError 映射成冻结错误码。 */
const storeFailure = error => error instanceof StoreError
  ? failure('dependency_missing', error.message)
  : undefined

/** 状态排序：active 先、paused 次之、closed 最后。 */
const STATUS_RANK = { active: 0, paused: 1, closed: 2 }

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

export class AssistantPersist {
  /**
   * @param {{store: object, now?: () => number, log?: Function}} options
   *   `store` 是 `createStore({dir, file:'persists.json'})` 的产物。
   */
  constructor(options) {
    this.store = options.store
    this.now = options.now ?? Date.now
    this.log = normalizeLog(options.log)
    /* 调度复用 assistantScheduler（同一套节拍、同一个 dsh 适配器），不另起定时器。 */
    this.getScheduler = options.getScheduler
    this.resolveSessionId = options.resolveSessionId
  }

  /** 当前可用的调度服务（惰性取：装配顺序无关）。 */
  scheduler() {
    return typeof this.getScheduler === 'function' ? this.getScheduler() : undefined
  }

  /**
   * 把一条 active 持久化映射成 scheduler 里的 routine 安排。
   *
   * 规则 `every seconds = cadence.minHours × 3600`（min=max 即固定间隔）；会话由
   * `resolveSessionId` 给（orchestrator-* 主会话）。底层由 scheduler 的 dsh 适配器在
   * 到点把 instruction 投进会话——复用现有派发通路，持久化不再拥有自己的定时器。
   * 排不上时写 `scheduleError`，页面照实显示未排期。
   * @param {object} record 存储记录（就地写 scheduleId / nextWakeAt / scheduleError）。
   * @returns {Promise<void>}
   */
  async armSchedule(record) {
    const scheduler = this.scheduler()
    if (scheduler === undefined || scheduler === null || typeof scheduler.upsert !== 'function') {
      record.scheduleError = '调度服务不可用（assistantScheduler 未装配），这条不会被自动唤起'
      return
    }
    if (record.status !== 'active') return
    const sessionId = typeof this.resolveSessionId === 'function' ? this.resolveSessionId() : undefined
    if (typeof sessionId !== 'string' || sessionId === '') {
      record.scheduleError = '找不到可绑定的主会话（orchestrator-*），这条不会被自动唤起'
      return
    }
    const cadence = record.cadence ?? {}
    const hours = Number.isInteger(cadence.minHours) && cadence.minHours > 0 ? cadence.minHours : 3
    const existingId = typeof record.scheduleId === 'string' ? record.scheduleId : undefined
    let expectedVersion
    if (existingId !== undefined) {
      const existing = await scheduler.get(existingId)
      if (existing?.ok === true) expectedVersion = existing.item.version
    }
    const reply = await scheduler.upsert({
      kind: 'routine',
      title: record.title,
      instruction: record.instruction,
      timeZone: 'Asia/Shanghai',
      rule: { type: 'every', seconds: hours * 3600 },
      adapter: { sessionId },
      ...(existingId === undefined || expectedVersion === undefined ? {} : { id: existingId, expectedVersion }),
    })
    if (reply?.ok !== true) {
      record.scheduleError = '排期没建成：' + String(reply?.message ?? reply?.code ?? '未知原因')
      return
    }
    record.scheduleId = reply.item.id
    if (typeof reply.item.nextRunAt === 'string') record.nextWakeAt = reply.item.nextRunAt
    delete record.scheduleError
  }

  /** 排期字段回写存储（不 bump version：不是用户编辑）。 */
  async persistScheduleFields(id, record) {
    try {
      await this.store.mutate(items => {
        const target = items.find(item => item.id === id)
        if (target === undefined) return
        if (record.scheduleId === undefined) delete target.scheduleId
        else target.scheduleId = record.scheduleId
        if (record.nextWakeAt === undefined) delete target.nextWakeAt
        else target.nextWakeAt = record.nextWakeAt
        if (record.scheduleError === undefined) delete target.scheduleError
        else target.scheduleError = record.scheduleError
      })
    } catch (error) {
      this.log('warn', 'assistant: 持久化排期字段回写失败：' + String(error?.message ?? error))
    }
  }

  recordOf(id) {
    try {
      return this.store.snapshot().find(item => item.id === id)
    } catch {
      return undefined
    }
  }

  /** 建立 / 更新排期；paused / closed 时把底层安排停掉或撤掉。 */
  async reconcileSchedule(id) {
    const scheduler = this.scheduler()
    if (scheduler === undefined || scheduler === null) return
    const record = this.recordOf(id)
    if (record === undefined) return
    if (record.status === 'active') {
      await this.armSchedule(record)
    } else if (typeof record.scheduleId === 'string') {
      const existing = await scheduler.get(record.scheduleId)
      if (existing?.ok === true) {
        const command = { id: record.scheduleId, expectedVersion: existing.item.version }
        if (record.status === 'paused') await scheduler.pause(command)
        else await scheduler.cancel(command)
      }
    }
    await this.persistScheduleFields(id, record)
  }

  /**
   * 查询持久化投影。
   *
   * 排序：状态 active → paused → closed；同状态内按下一次唤醒升序（没排期排在有之后），
   * 再按新建时间。页面不需要二次排序。
   * @param {{domain?: string, goalId?: string, status?: string|string[], limit?: number}} [query]
   * @returns {Promise<object>} `{ok:true, items}`
   */
  async list(query = {}) {
    if (query.domain !== undefined && !PERSIST_DOMAINS.includes(query.domain)) {
      return failure('invalid_input', `domain 必须是 ${PERSIST_DOMAINS.join(' / ')}`)
    }
    const statuses = query.status === undefined
      ? undefined
      : Array.isArray(query.status) ? query.status : [query.status]
    if (statuses !== undefined) {
      for (const status of statuses) {
        if (!PERSIST_STATUSES.includes(status)) return failure('invalid_input', `status 必须是 ${PERSIST_STATUSES.join(' / ')}`)
      }
    }
    const limit = query.limit ?? MAX_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      return failure('invalid_input', `limit 必须是 1–${MAX_LIMIT} 的整数`)
    }
    let items
    try {
      items = this.store.snapshot()
      /* 旧记录（本功能上线前建的）没有 scheduleId：读一次就补一次排期，不要求用户重存。 */
      if (this.scheduler() !== undefined) {
        const pending = items.filter(item => item.status === 'active' && item.scheduleId === undefined)
        if (pending.length > 0) {
          for (const item of pending) await this.reconcileSchedule(item.id)
          items = this.store.snapshot()
        }
      }
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
    let filtered = items
    if (query.domain !== undefined) filtered = filtered.filter(item => item.domain === query.domain)
    if (query.goalId !== undefined) filtered = filtered.filter(item => item.goalId === query.goalId)
    if (statuses !== undefined) filtered = filtered.filter(item => statuses.includes(item.status))
    const ordered = [...filtered].sort((left, right) => {
      const byStatus = (STATUS_RANK[left.status] ?? 9) - (STATUS_RANK[right.status] ?? 9)
      if (byStatus !== 0) return byStatus
      const leftWake = left.nextWakeAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(left.nextWakeAt)
      const rightWake = right.nextWakeAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(right.nextWakeAt)
      if (leftWake !== rightWake) return leftWake - rightWake
      const byCreated = String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? ''))
      return byCreated !== 0 ? byCreated : left.id.localeCompare(right.id)
    })
    return success({ items: ordered.slice(0, limit).map(projectPersist) })
  }

  /**
   * 读一条持久化（只读快照，不写盘）。
   * @param {string} id 业务 ID（`persist_…`）。
   * @returns {Promise<object>}
   */
  async get(id) {
    if (typeof id !== 'string' || !PERSIST_ID.test(id)) return failure('invalid_input', 'id 必须写成 persist_…')
    let items
    try {
      items = this.store.snapshot()
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
    const record = items.find(item => item.id === id)
    return record === undefined ? failure('not_found', `没有持久化 ${id}`) : success({ item: projectPersist(record) })
  }

  /**
   * 新建或更新一条持久化。
   * @param {object} input 见 `domain.js` 的两个 normalize。
   * @returns {Promise<object>}
   */
  async upsert(input) {
    if (!isPlainObject(input)) return failure('invalid_input', 'upsert 需要对象')
    if (input.id === undefined) return this.createRecord(input)
    const patch = { ...input }
    delete patch.id
    delete patch.expectedVersion
    const checked = normalizePatch(patch)
    if (checked.ok !== true) return checked
    const result = await this.mutateOne(input.id, input.expectedVersion, record => {
      for (const [key, value] of Object.entries(checked.value)) {
        if (value === null) delete record[key]
        else record[key] = value
      }
      record.version += 1
      record.updatedAt = isoTime(this.now())
      return success({ item: projectPersist(record), version: record.version })
    })
    if (result?.ok === true) await this.reconcileSchedule(input.id)
    return result
  }

  /** 暂停：`paused`；同态幂等。 */
  async pause(command) {
    return this.settle(command, 'paused')
  }

  /**
   * 恢复：只有 `paused` 能恢复；`closed` 是终态，要重新开始请新建一条。
   */
  async resume(command) {
    if (!isPlainObject(command)) return failure('invalid_input', 'resume 需要对象')
    const result = await this.mutateOne(command.id, command.expectedVersion, record => {
      if (record.status === 'closed') return failure('invalid_input', '已收起的持久化不能恢复；要重新开始请新建一条')
      if (record.status === 'active') return success({ item: projectPersist(record), version: record.version })
      record.status = 'active'
      record.version += 1
      record.updatedAt = isoTime(this.now())
      return success({ item: projectPersist(record), version: record.version })
    })
    if (result?.ok === true) await this.reconcileSchedule(command.id)
    return result
  }

  /** 收起：`closed` 终态；同态幂等。 */
  async close(command) {
    return this.settle(command, 'closed')
  }

  /**
   * 新建一条并落盘。
   * @param {object} input 原始输入。
   * @returns {Promise<object>}
   */
  async createRecord(input) {
    const checked = normalizeCreate(input)
    if (checked.ok !== true) return checked
    const stamp = isoTime(this.now())
    const record = {
      id: businessId(PERSIST_ID_PREFIX),
      version: 1,
      ...checked.value,
      history: [],
      status: 'active',
      createdAt: stamp,
      updatedAt: stamp,
    }
    await this.armSchedule(record)
    try {
      await this.store.mutate(items => {
        items.push(record)
      })
      return success({ item: projectPersist(record), created: true, version: record.version })
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
  }

  /**
   * 推进到某个状态（幂等）。
   * @param {object} command 命令。
   * @param {'paused'|'closed'} status 目标状态。
   * @returns {Promise<object>}
   */
  async settle(command, status) {
    if (!isPlainObject(command)) return failure('invalid_input', `${status} 需要对象`)
    const result = await this.mutateOne(command.id, command.expectedVersion, record => {
      if (record.status === status) return success({ item: projectPersist(record), version: record.version })
      if (status === 'paused' && record.status === 'closed') {
        return failure('invalid_input', '已收起的持久化不能再暂停')
      }
      record.status = status
      record.version += 1
      record.updatedAt = isoTime(this.now())
      return success({ item: projectPersist(record), version: record.version })
    })
    if (result?.ok === true) await this.reconcileSchedule(command.id)
    return result
  }

  /**
   * 在写队列里对一条记录做改动。
   * @param {string} id 业务 ID。
   * @param {number|undefined} expectedVersion 期望版本。
   * @param {(record: object) => object} change 改动并返回服务结果。
   * @returns {Promise<object>}
   */
  async mutateOne(id, expectedVersion, change) {
    if (typeof id !== 'string' || !PERSIST_ID.test(id)) return failure('invalid_input', 'id 必须写成 persist_…')
    try {
      return await this.store.mutate(items => {
        const record = items.find(item => item.id === id)
        if (record === undefined) return failure('not_found', `没有持久化 ${id}`)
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
