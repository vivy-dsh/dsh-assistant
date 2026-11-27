/**
 * `memory` 适配器：一个不落盘的假调度器。
 *
 * 它的用途是把「调用方只依赖契约」这件事变成可执行的证明：同一组契约测试对
 * `memory` 与 `dsh` 两个适配器各跑一遍，页面/主会话工具不该看出区别。
 * 它也算降级档：宿主没有 schedule 服务时插件用它可以起来，只是到点事件要靠
 * 自己的轮询投影（本来就是这样），而不会真的把消息投进任何会话。
 * @module dsh-assistant/scheduler/adapters/memory
 */

import { nextOccurrence, success, failure } from '../domain.js'

/**
 * 建一个内存适配器。
 * @param {{now?: () => number, failArm?: boolean}} [options] `failArm` 用来验证 `adapter_refused` 分支。
 * @returns {object} 适配器（`kind` / `arm` / `disarm` / `next` / `armed` / `calls`）。
 */
export function createMemoryAdapter(options = {}) {
  const now = options.now ?? Date.now
  const armed = new Map()
  const calls = []
  let sequence = 0

  return {
    kind: 'memory',
    armed,
    calls,

    /**
     * 记下一条底层任务。
     * @param {object} record 业务记录。
     * @returns {Promise<object>} `{ok:true, scheduleId, nextRunAt}` 或错误。
     */
    async arm(record) {
      calls.push({ op: 'arm', id: record.id, version: record.version })
      if (options.failArm === true) return failure('adapter_refused', 'memory 适配器被配置为拒绝装载')
      const nextRunAt = nextOccurrence(record.rule, record.timeZone, now())
      if (nextRunAt === undefined) return failure('invalid_input', '规则在这个时区里没有可到的下一次')
      sequence += 1
      const scheduleId = `mem-${record.id}-${sequence}`
      armed.set(scheduleId, { recordId: record.id, version: record.version, nextRunAt })
      return success({ scheduleId, nextRunAt })
    },

    /**
     * 删掉一条底层任务（幂等）。
     * @param {object} record 业务记录。
     * @returns {Promise<object>} `{ok:true, deleted}`。
     */
    async disarm(record) {
      calls.push({ op: 'disarm', id: record.id, version: record.version })
      const deleted = armed.delete(record.adapter.scheduleId)
      return success({ deleted })
    },

    /**
     * 读底层任务记住的下一次时间（模拟 DSH `catalog()` 里那一条 `scheduledAt`）。
     * @param {object} record 业务记录。
     * @returns {Promise<string|undefined>}
     */
    async next(record) {
      return armed.get(record.adapter.scheduleId)?.nextRunAt
    },

    /**
     * 读底层任务的观察值（`scheduledAt` / `status` / `lastDelivery`）。
     * @param {object} record 业务记录。
     * @returns {Promise<object | undefined>}
     */
    async observe(record) {
      const entry = armed.get(record.adapter.scheduleId)
      if (entry === undefined) return undefined
      return {
        scheduledAt: entry.nextRunAt,
        status: 'active',
        ...(entry.lastDelivery === undefined ? {} : { lastDelivery: entry.lastDelivery }),
      }
    },

    /**
     * 模拟底层「真的把这条提醒投进了会话」：留回执，并把下一次时间推后。
     *
     * 这只是测试与降级档用的模拟，不是第二套投递路径——提醒的投递方永远是底层。
     * @param {string} scheduleId 底层句柄。
     * @param {{deliveredAt?: string, nextRunAt?: string}} [receipt] 回执与新的下一次。
     * @returns {object | undefined} 更新后的底层条目。
     */
    fire(scheduleId, receipt = {}) {
      const entry = armed.get(scheduleId)
      if (entry === undefined) return undefined
      const scheduledAt = entry.nextRunAt
      const next = { ...entry, lastDelivery: { scheduledAt, deliveredAt: receipt.deliveredAt ?? new Date(now()).toISOString(), messageId: `msg-${scheduleId}-${sequence}` } }
      if (receipt.nextRunAt !== undefined) next.nextRunAt = receipt.nextRunAt
      armed.set(scheduleId, next)
      return next
    },
  }
}

