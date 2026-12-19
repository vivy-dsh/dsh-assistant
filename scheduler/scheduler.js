/**
 * AssistantScheduler：个人助手唯一的调度门面。
 *
 * 契约见 `docs/personal-assistant-contract.md` §4。这个类不碰 DSH、不碰 HTTP，
 * 只依赖两样可替换的东西：存储（`store.js`）与底层调度适配器（`adapters/`）。
 * 页面、主会话工具、测试都只从这个门面进出，所以换实现只换构造参数。
 *
 * 三条硬规矩（每条都有对应测试）：
 * 1. **旧版本唤醒不生效**：`resolveDue` 先比 `version`，不一致回 `version_conflict`，
 *    不补偿、不照旧执行。
 * 2. **窗口内最多补发一个**：轮询投影为周期规则取「最近一次到期」作为槽位，
 *    超窗口的只标 missed。
 * 3. **不抛异常当控制流**：所有命令回 `{ok:true,…}` 或 `{ok:false, code, message}`。
 * @module dsh-assistant/scheduler
 */

import {
  DEFAULT_MISSED_WINDOW_HOURS, MAX_CONSUMED_SLOTS, MAX_INSTRUCTION_LENGTH, MAX_TITLE_LENGTH,
  SCHEDULE_ID_PREFIX, SCHEDULE_KINDS, SCHEDULE_STATUSES,
  businessId, canonicalTimeZone, failure, instantMs, isoTime, latestOccurrence, nextOccurrence,
  normalizeRule, parseSlot, projectRecord, slotOf, success,
} from './domain.js'
import { normalizeBlocks, planWindow } from '../dispatch/window.js'
import { StoreError } from './store.js'

/** 默认轮询间隔：到期事件靠宿主内轮询投影，不依赖底层调度器的回调。 */
export const DEFAULT_POLL_MS = 30_000

/** 提醒类等待底层确认投递的宽限：超过它还没回执就兜底。 */
export const DEFAULT_REMINDER_GRACE_MS = 5 * 60_000

/** 内存里记住的「已发但未 resolve」槽位上限；只是防同一进程内重复发，不是真相。 */
const EMITTED_LIMIT = 500

/** `list` 的条数上限。 */
const LIST_LIMIT = 500

/** 把 StoreError 映射成冻结错误码。 */
const storeFailure = error => error instanceof StoreError
  ? failure('dependency_missing', error.message)
  : undefined

/** 非空且已 trim 的字符串。 */
const text = value => typeof value === 'string' && value.trim() !== '' && value.trim() === value ? value : undefined

export class AssistantScheduler {
  /**
   * @param {{store: object, adapter: object, now?: () => number, missedWindowHours?: number, pollMs?: number, log?: (level: string, message: string) => void, canDispatch?: (record: object) => boolean}} options
   *   `store` 来自 `createStore`，`adapter` 需实现 `kind`、`arm`、`disarm`，可选 `next`。
   */
  constructor(options) {
    this.store = options.store
    this.adapter = options.adapter
    this.now = options.now ?? Date.now
    this.missedWindowHours = options.missedWindowHours ?? DEFAULT_MISSED_WINDOW_HOURS
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS
    this.graceMs = options.graceMs ?? DEFAULT_REMINDER_GRACE_MS
    this.log = options.log ?? (() => {})
    /* Developer mode off keeps non-reminder schedules dormant: skip before the
       missed-window bookkeeping so nothing is consumed or marked missed. */
    this.canDispatch = options.canDispatch ?? (() => true)
    this.handlers = new Set()
    this.emitted = new Set()
    this.timer = undefined
  }

  /** 底层适配器种类，页面用它区分「真调度」与「假调度（测试/降级）」。 */
  get adapterKind() {
    return this.adapter.kind
  }

  /**
   * 读一条安排（只读快照，不写盘）。
   * @param {string} id 业务 ID。
   * @returns {Promise<object>} `{ok:true, item}` 或 `{ok:false, code:'not_found'}`。
   */
  async get(id) {
    let records
    try {
      records = this.store.snapshot()
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
    const record = records.find(item => item.id === id)
    return record === undefined ? failure('not_found', `没有安排 ${id}`) : success({ item: projectRecord(record) })
  }

  /**
   * 查询投影。
   * @param {{status?: string, kind?: string, goalId?: string, dueBefore?: string, limit?: number}} [query] 过滤条件。
   * @returns {Promise<object>} `{ok:true, items}`，按 `nextRunAt` 升序、空值在后。
   */
  async list(query = {}) {
    const status = query.status
    const kind = query.kind
    if (status !== undefined && !SCHEDULE_STATUSES.includes(status)) {
      return failure('invalid_input', `status 必须是 ${SCHEDULE_STATUSES.join(' / ')}`)
    }
    if (kind !== undefined && !SCHEDULE_KINDS.includes(kind)) {
      return failure('invalid_input', `kind 必须是 ${SCHEDULE_KINDS.join(' / ')}`)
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
    if (status !== undefined) items = items.filter(item => item.status === status)
    if (kind !== undefined) items = items.filter(item => item.kind === kind)
    if (query.goalId !== undefined) items = items.filter(item => item.goalId === query.goalId)
    if (dueBefore !== undefined) {
      items = items.filter(item => item.nextRunAt !== undefined && Date.parse(item.nextRunAt) <= dueBefore)
    }
    const ordered = [...items].sort((left, right) => {
      const leftAt = left.nextRunAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(left.nextRunAt)
      const rightAt = right.nextRunAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(right.nextRunAt)
      if (leftAt !== rightAt) return leftAt - rightAt
      if (left.createdAt !== right.createdAt) return left.createdAt.localeCompare(right.createdAt)
      return left.id.localeCompare(right.id)
    })
    // 显式传时钟：.map(projectRecord) 会把下标当第二个参数，overdue 永远算成 false。
    const now = this.now()
    return success({ items: ordered.slice(0, limit).map(item => projectRecord(item, now)) })
  }

  /**
   * 新建或更新一条安排。
   *
   * 有 `id` 且存在 = 更新（`expectedVersion` 必填）；无 `id` = 新建。改期也走这里：
   * 写新 `rule`，`version+1`，旧底层任务删除、新任务建立。
   * @param {object} input 见契约 §4；`adapter.sessionId` 在 DSH 适配器下必填。
   * @returns {Promise<object>} `{ok:true, item, created, version}` 或冻结错误。
   */
  async upsert(input) {
    const checked = this.checkedInput(input)
    if (checked.ok !== true) return checked
    const now = this.now()
    if (input.id === undefined) return this.createRecord(checked.value, now)

    let unknown = false
    try {
      const result = await this.store.mutate(records => {
        const index = records.findIndex(item => item.id === input.id)
        if (index < 0) {
          unknown = true
          return undefined
        }
        return this.updateRecord(records, index, checked.value, input.expectedVersion, now)
      })
      if (unknown) return failure('not_found', `没有安排 ${input.id}`)
      return result
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
  }

  /**
   * 暂停：`status='paused'`、清 `nextRunAt`、删底层任务，保留记录与句柄留痕，`version+1`。
   * 已经暂停的再暂停是幂等成功（不加版本）。
   * @param {{id: string, expectedVersion?: number}} command 命令。
   * @returns {Promise<object>}
   */
  async pause(command) {
    return this.command(command, async (record) => {
      if (record.status === 'paused') return success({ item: projectRecord(record), version: record.version })
      if (record.status !== 'active') return failure('invalid_input', `状态 ${record.status} 的安排不能暂停`)
      const disarmed = await this.disarm(record)
      if (disarmed.ok !== true) return disarmed
      record.status = 'paused'
      delete record.nextRunAt
      delete record.missedSlot
      record.version += 1
      record.updatedAt = isoTime(this.now())
      return success({ item: projectRecord(record), version: record.version })
    })
  }

  /**
   * 恢复：重建底层任务、`version+1`、`status='active'`。
   *
   * 语义（写进交付 deviation）：`at` 规则可给新的 `at`（改写规则）；周期规则拒绝 `at`
   * ——周期规则的下一次时间由规则本身重算，单次改时刻请用 `upsert` 改 `rule`。
   * @param {{id: string, expectedVersion?: number, at?: string}} command 命令。
   * @returns {Promise<object>}
   */
  async resume(command) {
    return this.command(command, async (record) => {
      if (record.status === 'active') return success({ item: projectRecord(record), version: record.version })
      if (record.status !== 'paused') return failure('invalid_input', `状态 ${record.status} 的安排不能恢复`)
      const now = this.now()
      if (record.rule.type === 'at') {
        const at = command.at === undefined ? record.rule.at : command.at
        const ms = instantMs(at)
        if (ms === undefined) return failure('invalid_input', 'resume.at 要写成带偏移的 ISO 时刻')
        if (ms <= now) return failure('invalid_input', 'resume.at 必须晚于当前时刻')
        record.rule = { type: 'at', at }
      } else {
        if (command.at !== undefined) {
          return failure('invalid_input', '周期规则不能指定单次时刻；改期请用 upsert 改 rule')
        }
        const next = nextOccurrence(record.rule, record.timeZone, now)
        if (next === undefined) return failure('invalid_input', '这条规则在这个时区里没有可到的下一次')
      }
      const draft = { ...record, version: record.version + 1 }
      const armed = await this.armFor(draft, now)
      if (armed.ok !== true) return armed
      record.status = 'active'
      record.version += 1
      this.applyHandle(record, armed)
      record.nextRunAt = armed.nextRunAt ?? nextOccurrence(record.rule, record.timeZone, now)
      delete record.missedSlot
      record.updatedAt = isoTime(now)
      return success({ item: projectRecord(record), version: record.version })
    })
  }

  /**
   * 取消：`status='cancelled'`、删底层任务、保留记录供追溯。已经取消的再取消是幂等成功。
   * @param {{id: string, expectedVersion?: number}} command 命令。
   * @returns {Promise<object>}
   */
  async cancel(command) {
    return this.command(command, async (record) => {
      if (record.status === 'cancelled') return success({ item: projectRecord(record), version: record.version })
      if (record.status === 'completed') return failure('invalid_input', '已经结束的安排不能再取消')
      const disarmed = await this.disarm(record)
      if (disarmed.ok !== true) return disarmed
      record.status = 'cancelled'
      delete record.nextRunAt
      delete record.missedSlot
      record.version += 1
      record.updatedAt = isoTime(this.now())
      return success({ item: projectRecord(record), version: record.version })
    })
  }

  /**
   * 删除：先把底层任务卸下来，再把业务记录**从库里摘掉**。和「取消」的区别只有一句：
   * 取消是「停了但留档」，删除是「不留」。
   *
   * 两条刻意的选择：
   * 1. **已经不在的顺序按幂等成功**（`deleted:false`）——用户连点两次、或两个页签同时删，
   *    后一次不该看到红字；「没有可删的」和「删失败」是两件事。
   * 2. **底层卸不掉就不删记录**：否则业务记录没了、DSH 那边还在跑，就出现一条谁也管不到的
   *    定时任务。宁可报错让用户重试。
   * @param {{id: string, expectedVersion?: number}} command 命令。
   * @returns {Promise<object>} `{ok:true, deleted, id}` 或错误。
   */
  async remove(command) {
    const id = text(command?.id)
    if (id === undefined) return failure('invalid_input', '命令需要 id')
    try {
      return await this.store.mutate(async (records) => {
        const index = records.findIndex(item => item.id === id)
        if (index < 0) return success({ deleted: false, id })
        const record = records[index]
        if (command?.expectedVersion !== undefined && command.expectedVersion !== record.version) {
          return failure('version_conflict', `记录版本是 ${record.version}，命令期望 ${command.expectedVersion}`)
        }
        const disarmed = await this.disarm(record)
        if (disarmed.ok !== true) return disarmed
        records.splice(index, 1)
        return success({ deleted: true, id })
      })
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
  }

  /**
   * 手动运行：把**当前** `nextRunAt` 那一个槽位立刻派工一次。
   *
   * 这一步只做校验与拼事件，**不写盘**：真正的结算仍由派工器在投递完成后调用
   * `resolveDue`——所以「手动跑了一次」与「到点跑了一次」的证据口径完全一致
   * （`lastRun` / `delivery` / `version` 都由同一条路写），页面不用另学一套。
   *
   * 三条刻意的边界：
   * 1. **提醒不在这里跑**：`reminder` 只由 DSH 原生 schedule 投递（契约 §4 单路径），
   *    手动再发一次就是第二条投递通道。
   * 2. **不预写状态**：事件没被派出去（通道断了、进程退出）时记录保持原样，
   *    不做「先记跑过」的假成功。
   * 3. **版本对不上就拒绝**：页面拿着旧版本号点，回 `version_conflict`，旧事件到不了派工器。
   * @param {{id: string, expectedVersion?: number}} command 命令。
   * @returns {Promise<object>} `{ok:true, item, event}` 或冻结错误。
   */
  async runNow(command) {
    const id = text(command?.id)
    if (id === undefined) return failure('invalid_input', '命令需要 id')
    let records
    try {
      records = this.store.snapshot()
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
    const record = records.find(item => item.id === id)
    if (record === undefined) return failure('not_found', `没有安排 ${id}`)
    if (command?.expectedVersion !== undefined && command.expectedVersion !== record.version) {
      return failure('version_conflict', `记录版本是 ${record.version}，命令期望 ${command.expectedVersion}`)
    }
    if (record.status !== 'active') return failure('invalid_input', `状态 ${record.status} 的安排不能现在运行`)
    if (record.kind === 'reminder') {
      return failure('invalid_input', '提醒由 DSH 原生投递，不能手动运行；要提前说一次请改期')
    }
    if (record.nextRunAt === undefined) return failure('invalid_input', '这条安排没有下次时间，先恢复或改期')
    const now = this.now()
    return success({
      item: projectRecord(record, now),
      event: { id: record.id, version: record.version, slot: slotOf(record, record.nextRunAt), at: record.nextRunAt },
    })
  }

  /**
   * 订阅到期事件。
   * @param {(event: {id: string, version: number, slot: string, at: string, scheduleId?: string}) => void} handler 消费方。
   * @returns {() => void} 取消订阅。
   */
  subscribeDue(handler) {
    if (typeof handler !== 'function') throw new TypeError('subscribeDue 需要一个函数')
    this.handlers.add(handler)
    return () => { this.handlers.delete(handler) }
  }

  /**
   * 消费一个到期槽位：记进 `consumedSlots`、推进 `nextRunAt`、写 `lastRun`、`version+1`。
   *
   * 版本不一致（改期、暂停、取消之后的旧唤醒）一律 `version_conflict`，不改任何东西。
   *
   * `evidence` 只给宿主内部的投递方用（页面与工具不传）：`{delivery, outcome}` 会写进
   * 记录的投递证据，让 `/state` 能说清「这条是 DSH 原生说出去的，还是兜底补发的」。
   * @param {string} slot 槽位键 `id@version#slotISO`。
   * @param {{delivery?: object, outcome?: 'delivered'|'fallback'|'dispatched'}} [evidence] 投递证据。
   * @returns {Promise<object>} `{ok:true, item, version}` 或冻结错误。
   */
  async resolveDue(slot, evidence = {}) {
    const parsed = parseSlot(slot)
    if (parsed === undefined) return failure('invalid_input', '槽位键要写成 id@version#带偏移的ISO时刻')
    try {
      const result = await this.store.mutate(async (records) => {
        const index = records.findIndex(item => item.id === parsed.id)
        if (index < 0) return failure('not_found', `没有安排 ${parsed.id}`)
        const record = records[index]
        if (record.status !== 'active') return failure('version_conflict', `安排当前状态是 ${record.status}，旧槽位不生效`)
        if (record.version !== parsed.version) {
          return failure('version_conflict', `记录版本是 ${record.version}，槽位版本是 ${parsed.version}；旧唤醒不生效`)
        }
        if (record.nextRunAt === undefined) return failure('version_conflict', '活跃记录没有 nextRunAt，拒绝消费槽位')
        const now = this.now()
        record.consumedSlots = [...record.consumedSlots, slot].slice(-MAX_CONSUMED_SLOTS)
        record.lastRun = { at: isoTime(now), outcome: evidence.outcome ?? 'delivered' }
        if (evidence.delivery !== undefined) record.delivery = { ...evidence.delivery, at: isoTime(now) }
        delete record.missedSlot
        delete record.planBlocked
        const next = await this.nextRunAfterConsume(record, now)
        if (next === undefined) {
          record.status = 'completed'
          delete record.nextRunAt
        } else {
          record.nextRunAt = next
        }
        record.version += 1
        record.updatedAt = isoTime(now)
        return success({ item: projectRecord(record), version: record.version })
      })
      return result
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
  }

  /**
   * 起轮询投影。定时器 `unref()`：它不该拖住进程退出；插件卸载时 `stop()` 清掉。
   * @returns {void}
   */
  start() {
    if (this.timer !== undefined) return
    this.timer = setInterval(() => {
      this.tick().catch(error => this.log('warn', `assistant: 到期轮询失败：${String(error)}`))
    }, this.pollMs)
    this.timer.unref?.()
  }

  /** 停轮询投影并清定时器（插件卸载、测试收尾都走这里）。 */
  stop() {
    if (this.timer === undefined) return
    clearInterval(this.timer)
    this.timer = undefined
  }

  /** 轮询是否在跑（卸载测试与 HMR 泄漏检查用）。 */
  get polling() {
    return this.timer !== undefined
  }

  /**
   * 跑一轮投影：把到期的活跃记录变成事件。
   *
   * 超 `missedWindowHours` 的槽位只写 `lastRun.outcome='missed'`，不发事件；
   * 窗口内的周期规则取「最近一次到期」作槽位，所以积压多少也只补一个。
   * @returns {Promise<object[]>} 本轮真正发出的事件。
   */
  async tick() {
    const now = this.now()
    const windowMs = this.missedWindowHours * 3_600_000
    const events = []
    let records
    try {
      records = this.store.snapshot()
    } catch (error) {
      this.log('warn', `assistant: 到期轮询读不到存储：${String(error)}`)
      return events
    }
    for (const record of records) {
      if (record.status !== 'active' || record.nextRunAt === undefined) continue
      const at = Date.parse(record.nextRunAt)
      if (!Number.isFinite(at) || at > now) continue
      if (record.missedSlot === record.nextRunAt) continue
      if (record.kind !== 'reminder' && !this.canDispatch(record)) continue
      const slot = slotOf(record, record.nextRunAt)
      if (now - at > windowMs) {
        this.remember(slot)
        await this.markMissed(record.id, record.version, record.nextRunAt)
        continue
      }
      // 提醒类只有一条投递路径：DSH 原生投递负责「说出来」，这里只做标记与漏投兜底，
      // 绝不发 due 事件；否则用户会收到两遍。
      if (record.kind === 'reminder') {
        await this.settleReminder(record, at, now)
        continue
      }
      const occurrence = record.rule.type === 'at'
        ? record.nextRunAt
        : latestOccurrence(record.rule, record.timeZone, now, at) ?? record.nextRunAt
      const event = {
        id: record.id,
        version: record.version,
        slot: slotOf(record, occurrence),
        at: occurrence,
        ...(record.adapter.scheduleId === undefined ? {} : { scheduleId: record.adapter.scheduleId }),
      }
      if (this.emitted.has(event.slot)) continue
      this.remember(event.slot)
      events.push(event)
    }
    for (const event of events) this.deliver(event)
    return events
  }

  /**
   * 提醒类到期结算：先问底层投递方，再决定「已说出去」还是「兜底补发」。
   *
   * - 底层有回执且回执的 `scheduledAt` 就是这一槽位 → 记为 `path:'dsh'` 已投递；
   * - 底层已把下一次时间推到未来（回执没留）→ 记为 `assumed`（不重复打扰）；
   * - 底层还停在原时刻且已过宽限 `graceMs` → 兜底：发一个 `reason:'fallback'` 事件给
   *   派工方（监督者会说一句），并写进投递证据；没有订阅者时直接标 `blocked`，
   *   让 `/state` 说清「没送出去也没人兜底」，避免安静地假成功。
   * @param {object} record 业务记录。
   * @param {number} dueMs 到期毫秒。
   * @param {number} now 当前毫秒。
   * @returns {Promise<void>}
   */
  async settleReminder(record, dueMs, now) {
    const slot = slotOf(record, record.nextRunAt)
    const key = `native:${slot}`
    if (this.emitted.has(key)) return
    const observed = await this.observeUnderlying(record)
    const receipt = observed?.lastDelivery
    if (receipt !== undefined && receipt.scheduledAt === record.nextRunAt) {
      this.remember(key)
      this.remember(slot)
      await this.resolveDue(slot, {
        outcome: 'delivered',
        delivery: { path: 'dsh', status: 'delivered', scheduledAt: receipt.scheduledAt, deliveredAt: receipt.deliveredAt, messageId: receipt.messageId },
      })
      return
    }
    const advanced = observed?.scheduledAt !== undefined && Date.parse(observed.scheduledAt) > dueMs
    if (advanced) {
      this.remember(key)
      this.remember(slot)
      await this.resolveDue(slot, { outcome: 'delivered', delivery: { path: 'dsh', status: 'assumed' } })
      return
    }
    if (now - dueMs < this.graceMs) return
    const fallback = `fallback:${slot}`
    if (this.emitted.has(fallback)) return
    this.remember(fallback)
    this.remember(slot)
    if (this.handlers.size === 0) {
      await this.resolveDue(slot, {
        outcome: 'fallback',
        delivery: { path: 'fallback', status: 'blocked', reason: 'no_dispatch_subscriber', message: '提醒没确认投递，也没有兜底接收方' },
      })
      return
    }
    this.deliver({
      id: record.id,
      version: record.version,
      slot,
      at: record.nextRunAt,
      reason: 'fallback',
      ...(record.adapter.scheduleId === undefined ? {} : { scheduleId: record.adapter.scheduleId }),
    })
  }

  /** 读底层调度器对这条记录的观察（投递回执/下一次时间）；读不到就交给上层算。 */
  async observeUnderlying(record) {
    try {
      const observed = await this.adapter.observe?.(record)
      if (observed !== undefined) return observed
      const next = await this.adapter.next?.(record)
      return next === undefined ? undefined : { scheduledAt: next }
    } catch (error) {
      this.log('warn', `assistant: 读底层投递状态失败：${String(error)}`)
      return undefined
    }
  }

  /** 修改一条记录：统一 CAS、统一错误映射。 */
  async command(command, change) {
    const id = text(command?.id)
    if (id === undefined) return failure('invalid_input', '命令需要 id')
    try {
      return await this.store.mutate(async (records) => {
        const record = records.find(item => item.id === id)
        if (record === undefined) return failure('not_found', `没有安排 ${id}`)
        if (command.expectedVersion !== undefined && command.expectedVersion !== record.version) {
          return failure('version_conflict', `记录版本是 ${record.version}，命令期望 ${command.expectedVersion}`)
        }
        return change(record)
      })
    } catch (error) {
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
  }

  /** 新建：先建底层任务，落盘失败时把它删掉，不留孤儿。 */
  async createRecord(value, now) {
    const record = {
      id: businessId(SCHEDULE_ID_PREFIX),
      version: 1,
      kind: value.kind,
      title: value.title,
      instruction: value.instruction,
      timeZone: value.timeZone,
      rule: value.rule,
      status: 'active',
      ...(value.goalId === undefined ? {} : { goalId: value.goalId }),
      adapter: {
        kind: this.adapter.kind,
        ...(value.sessionId === undefined ? {} : { sessionId: value.sessionId }),
      },
      consumedSlots: [],
      createdAt: isoTime(now),
      updatedAt: isoTime(now),
    }
    if (value.windows !== undefined) {
      record.windows = value.windows
      record.durationMinutes = value.durationMinutes ?? 30
      const plan = planWindow({ windows: value.windows, busy: value.busy, durationMinutes: record.durationMinutes, now })
      if (plan.ok !== true) {
        // 无可行窗口是确定的失败，不是「稍后再说」：把冲突原因一并带回去，页面要能说清为什么。
        return { ...plan, details: { conflicts: plan.conflicts } }
      }
      record.rule = { type: 'at', at: plan.start }
    }
    const armed = await this.armFor(record, now)
    if (armed.ok !== true) return armed
    this.applyHandle(record, armed)
    record.nextRunAt = armed.nextRunAt ?? nextOccurrence(record.rule, record.timeZone, now)
    if (record.nextRunAt === undefined) {
      await this.disarm(record)
      return failure('invalid_input', '规则在这个时区里没有可到的下一次')
    }
    try {
      await this.store.mutate(records => { records.push(record) })
    } catch (error) {
      await this.disarm(record)
      return storeFailure(error) ?? { ok: false, code: 'dependency_missing', message: String(error) }
    }
    return success({ item: projectRecord(record), created: true, version: record.version })
  }

  /** 更新：内容改动不升版本；时间/状态改动升版本并重建底层任务。 */
  async updateRecord(records, index, value, expectedVersion, now) {
    const record = records[index]
    if (record.status === 'cancelled') return failure('invalid_input', '已取消的安排不能更新')
    if (expectedVersion === undefined) return failure('invalid_input', '更新已有安排必须给 expectedVersion')
    if (expectedVersion !== record.version) {
      return failure('version_conflict', `记录版本是 ${record.version}，命令期望 ${expectedVersion}`)
    }
    if (record.adapter.kind !== this.adapter.kind) {
      return failure('adapter_refused', `记录由 ${record.adapter.kind} 适配器装载，当前是 ${this.adapter.kind}；切换实现需要先对账`)
    }
    const timingChanged = value.timeZone !== record.timeZone
      || JSON.stringify(value.rule) !== JSON.stringify(record.rule)
      || JSON.stringify(value.windows ?? null) !== JSON.stringify(record.windows ?? null)
      || (value.sessionId !== undefined && value.sessionId !== record.adapter.sessionId)
    record.kind = value.kind
    record.title = value.title
    record.instruction = value.instruction
    record.timeZone = value.timeZone
    record.rule = value.rule
    if (value.windows === undefined) {
      delete record.windows
      delete record.durationMinutes
    } else {
      record.windows = value.windows
      record.durationMinutes = value.durationMinutes ?? 30
    }
    if (value.goalId === undefined) delete record.goalId
    else record.goalId = value.goalId
    if (value.sessionId !== undefined) record.adapter.sessionId = value.sessionId
    if (record.status !== 'active') {
      // 暂停/完成态只改内容：规则变了也不重建底层任务，那要显式 resume。
      if (timingChanged) record.version += 1
      record.updatedAt = isoTime(now)
      return success({ item: projectRecord(record), created: false, version: record.version })
    }
    if (!timingChanged) {
      record.updatedAt = isoTime(now)
      return success({ item: projectRecord(record), created: false, version: record.version })
    }
    if (record.windows !== undefined) {
      const plan = planWindow({ windows: record.windows, busy: value.busy, durationMinutes: record.durationMinutes, now })
      if (plan.ok !== true) return { ...plan, details: { conflicts: plan.conflicts } }
      record.rule = { type: 'at', at: plan.start }
    }
    const draft = { ...record, version: record.version + 1 }
    const retired = record.adapter.scheduleId
    const armed = await this.armFor(draft, now)
    if (armed.ok !== true) return armed
    record.version += 1
    if (retired !== undefined) {
      // 先建新、再删旧：中间没有「一条安排既没底层任务也没新任务」的空档。
      // 删旧失败不让整条更新失败——旧句柄留在 lastScheduleId 里，能按句柄清理。
      const disarmed = await this.adapter.disarm({ ...record, adapter: { ...record.adapter, scheduleId: retired } })
      if (disarmed.ok !== true) this.log('warn', `assistant: 改期后旧底层任务删不掉（句柄 ${retired}）：${disarmed.message}`)
      record.adapter.lastScheduleId = retired
    }
    this.applyHandle(record, armed)
    record.nextRunAt = armed.nextRunAt ?? nextOccurrence(record.rule, record.timeZone, now)
    delete record.missedSlot
    record.updatedAt = isoTime(now)
    return success({ item: projectRecord(record), created: false, version: record.version })
  }

  /**
   * 建底层任务：**只有提醒**需要 DSH 原生投递，`routine`/`autonomous` 一律不建 DSH 任务。
   *
   * 单路径的理由（README「投递路径」）：DSH 的 schedule 一旦建出来，到点就会把 prompt 投成会话里的
   * 一条 `[SCHEDULE REMINDER]` 用户消息；routine/autonomous 本来就要走 `assistant` 源派工，
   * 两条路并存等于用户看到两遍。所以它们的到期由本类的 `tick()` 轮询发现，精度等于 `pollMs`。
   * @param {object} record 草稿记录（带最新 rule/kind）。
   * @param {number} now 当前毫秒。
   * @returns {Promise<{ok: true, nextRunAt?: string, scheduleId?: string} | {ok: false, code: string, message: string}>}
   */
  async armFor(record, now) {
    if (record.kind !== 'reminder') {
      const next = nextOccurrence(record.rule, record.timeZone, now)
      return { ok: true, ...(next === undefined ? {} : { nextRunAt: next }) }
    }
    const armed = await this.adapter.arm(record)
    if (armed.ok !== true) return armed
    return { ok: true, ...(armed.nextRunAt === undefined ? {} : { nextRunAt: armed.nextRunAt }), ...(armed.scheduleId === undefined ? {} : { scheduleId: armed.scheduleId }) }
  }

  /**
   * 把建任务结果写回记录：没有句柄就**不要**写 `scheduleId`（`lastScheduleId` 也不要乱写，
   * 它是「删掉的旧句柄」留痕，不是空值垃圾桶）。
   * @param {object} record 记录。
   * @param {{scheduleId?: string}} armed 建任务结果。
   * @returns {void}
   */
  applyHandle(record, armed) {
    if (armed.scheduleId === undefined) {
      delete record.adapter.scheduleId
      return
    }
    record.adapter.scheduleId = armed.scheduleId
  }

  /** 校验 upsert 输入。 */
  checkedInput(input) {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      return failure('invalid_input', 'upsert 需要对象')
    }
    if (input.id !== undefined && text(input.id) === undefined) return failure('invalid_input', 'id 必须是非空字符串')
    const kind = input.kind
    if (!SCHEDULE_KINDS.includes(kind)) return failure('invalid_input', `kind 必须是 ${SCHEDULE_KINDS.join(' / ')}`)
    const title = text(input.title)
    if (title === undefined || title.length > MAX_TITLE_LENGTH) {
      return failure('invalid_input', `title 必填、已 trim、最多 ${MAX_TITLE_LENGTH} 字`)
    }
    const instruction = text(input.instruction)
    if (instruction === undefined || instruction.length > MAX_INSTRUCTION_LENGTH) {
      return failure('invalid_input', `instruction 必填、已 trim、最多 ${MAX_INSTRUCTION_LENGTH} 字`)
    }
    const timeZone = canonicalTimeZone(input.timeZone)
    if (timeZone === undefined) return failure('invalid_input', 'timeZone 要是 IANA 时区名或 UTC')
    const normalized = normalizeRule(input.rule)
    if (normalized.ok !== true) return normalized
    const rule = normalized.rule
    if (rule.type === 'at') {
      const ms = instantMs(rule.at)
      if (ms === undefined || ms <= this.now()) {
        return failure('invalid_input', 'at 规则的时刻必须晚于当前时刻')
      }
    }
    if (input.goalId !== undefined && text(input.goalId) === undefined) {
      return failure('invalid_input', 'goalId 必须是非空字符串')
    }
    const sessionId = input.adapter?.sessionId
    if (sessionId !== undefined && text(sessionId) === undefined) {
      return failure('invalid_input', 'adapter.sessionId 必须是非空字符串')
    }
    if (this.adapter.kind === 'dsh' && sessionId === undefined) {
      return failure('invalid_input', 'DSH 适配器需要 adapter.sessionId：底层 schedule 绑定会话才能投递')
    }
    const windows = input.windows === undefined ? undefined : normalizeBlocks(input.windows)
    if (input.windows !== undefined && windows.length === 0) {
      return failure('invalid_input', 'windows 里的时段必须写成 {start, end} 且 end 晚于 start')
    }
    if (kind === 'autonomous' && windows === undefined) {
      return failure('invalid_input', '自主排期需要允许时段（windows）：没有允许时段就无从选窗，不能随便挑个时间')
    }
    const durationMinutes = input.durationMinutes ?? 30
    if (!Number.isFinite(durationMinutes) || durationMinutes < 1 || durationMinutes > 1440) {
      return failure('invalid_input', 'durationMinutes 要在 1–1440 分钟之间')
    }
    return success({
      value: {
        kind,
        title,
        instruction,
        timeZone,
        rule,
        ...(input.goalId === undefined ? {} : { goalId: input.goalId }),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(windows === undefined ? {} : { windows }),
        ...(windows === undefined ? {} : { durationMinutes }),
        ...(input.busy === undefined ? {} : { busy: normalizeBlocks(input.busy) }),
      },
    })
  }

  /** 交给适配器删底层任务；没有句柄视为已删。删成功才清句柄、留痕到 lastScheduleId。 */
  async disarm(record) {
    const handle = record.adapter.scheduleId
    if (handle === undefined) return success({ deleted: false })
    const result = await this.adapter.disarm(record)
    if (result.ok === true) {
      record.adapter.lastScheduleId = handle
      delete record.adapter.scheduleId
    }
    return result
  }

  /**
   * 消费掉一个槽位之后的下一次时间。
   *
   * 有允许时段（自主排期）→ 从当前时刻往后重新选窗；选不出来不是静默顺延，而是
   * 记 `planBlocked`（原因 + 冲突时段）并结束本次安排，等调用方带新忙碌块重排。
   * @param {object} record 业务记录（就地改 `planBlocked`）。
   * @param {number} now 当前毫秒。
   * @returns {Promise<string | undefined>}
   */
  async nextRunAfterConsume(record, now) {
    if (record.windows !== undefined) {
      const plan = planWindow({ windows: record.windows, durationMinutes: record.durationMinutes, now: now + 60_000 })
      if (plan.ok !== true) {
        record.planBlocked = { code: plan.code, message: plan.message, conflicts: plan.conflicts, at: isoTime(now) }
        return undefined
      }
      return plan.start
    }
    if (record.rule.type === 'at') return undefined
    return this.nextAfter(record, now)
  }

  /** 记录一次「已发出」，并给集合封顶。 */
  remember(slot) {
    this.emitted.add(slot)
    while (this.emitted.size > EMITTED_LIMIT) {
      const oldest = this.emitted.values().next().value
      this.emitted.delete(oldest)
    }
  }

  /** 把一条到期槽位分发给订阅者；单个订阅者抛错不影响其他人。 */
  deliver(event) {
    for (const handler of this.handlers) {
      try {
        handler(event)
      } catch (error) {
        this.log('warn', `assistant: 到期订阅者失败：${String(error)}`)
      }
    }
  }

  /** 标一条为「错过」：周期规则推进到未来，一次性规则原地留痕（版本不变）。 */
  async markMissed(id, version, slotISO) {
    try {
      await this.store.mutate(async (records) => {
        const record = records.find(item => item.id === id)
        if (record === undefined || record.status !== 'active' || record.version !== version) return
        if (record.nextRunAt !== slotISO) return
        const now = this.now()
        record.lastRun = { at: isoTime(now), outcome: 'missed' }
        // 契约 §4：错过的那一次必须留痕（页面显示「错过 10:00 那次」）。
        // 单次规则停在原地 → 派生态 `missed`；周期规则同时推进下一次 → `scheduled` + 这条留痕。
        record.missedSlot = slotISO
        if (record.rule.type === 'at') {
          // 单次安排没有下一次：保留 nextRunAt，让「错过的是哪一次」可读。
        } else {
          const next = nextOccurrence(record.rule, record.timeZone, now)
          if (next === undefined) {
            record.status = 'completed'
            delete record.nextRunAt
          } else {
            record.nextRunAt = next
          }
          record.version += 1
        }
        record.updatedAt = isoTime(now)
      })
    } catch (error) {
      // 标错过失败不该让整轮投影停住：下一轮会重新看到这条记录。
      this.log('warn', `assistant: 标错过失败：${String(error)}`)
    }
  }

  /**
   * 一次执行之后的下一次时间：优先读底层调度器（真实现才是投递的真相），
   * 读不到或读到的是过去，就按规则自己算。
   */
  async nextAfter(record, now) {
    let next
    try {
      next = await this.adapter.next?.(record)
    } catch (error) {
      this.log('warn', `assistant: 读底层下一次时间失败：${String(error)}`)
    }
    if (next === undefined || Date.parse(next) <= now) next = nextOccurrence(record.rule, record.timeZone, now)
    return next
  }
}






