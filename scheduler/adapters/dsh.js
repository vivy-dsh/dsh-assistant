/**
 * `dsh` 适配器：把一条业务安排委托给 DSH 自己的 `schedule` 服务。
 *
 * 这一层只做三件事：规则翻译、装载/卸载、读回底层下次时间。业务状态、版本、
 * 槽位去重都在 `scheduler.js`——DSH 的 `schedule` 只提供「到点把 prompt 投进某个
 * 会话」，没有 pause/resume，也没有「到期回调」，所以编排语义不能放在它那边。
 *
 * 依赖用 `ctx.get('schedule')` 现取而不是 `inject`：没有 schedule 服务时插件要能
 * 用 memory 档起来（见 `index.js`），硬注入会连装配都失败。
 * @module dsh-assistant/scheduler/adapters/dsh
 */

import { failure, success } from '../domain.js'

/**
 * 把业务规则翻译成 DSH `ScheduleCreateRequest` 的选择器。
 * @param {object} record 业务记录。
 * @returns {object} DSH 创建请求（不含 title/prompt）。
 */
export function dshSelector(record) {
  const rule = record.rule
  switch (rule.type) {
    case 'at':
      return { at: rule.at }
    case 'every':
      return { every_seconds: rule.seconds }
    case 'daily':
      return { daily: { time: rule.time, time_zone: record.timeZone } }
    case 'weekly':
      return { weekly: { weekdays: rule.weekdays, time: rule.time, time_zone: record.timeZone } }
    case 'cron':
      return { cron: { expression: rule.expression, time_zone: record.timeZone } }
    default:
      return undefined
  }
}

/**
 * 建一个 DSH 适配器。
 * @param {{getSchedule: () => object|undefined, log?: (level: string, message: string) => void}} options
 *   `getSchedule` 每次装载/卸载时现取 `ctx.get('schedule')`。
 * @returns {object} 适配器（`kind` / `arm` / `disarm` / `next`）。
 */
export function createDshAdapter(options) {
  const log = options.log ?? (() => {})

  return {
    kind: 'dsh',

    /**
     * 用 DSH `schedule.create` 建底层任务。
     * @param {object} record 业务记录（`adapter.sessionId` 必填）。
     * @returns {Promise<object>} `{ok:true, scheduleId, nextRunAt}` 或错误。
     */
    async arm(record) {
      const schedule = options.getSchedule()
      if (schedule === undefined || schedule === null) {
        return failure('dependency_missing', '宿主没有 schedule 服务，DSH 适配器装不上；换 memory 适配器或先启用 schedule 插件')
      }
      const sessionId = record.adapter.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') {
        return failure('invalid_input', 'DSH 适配器需要 adapter.sessionId：底层 schedule 绑定会话才能投递')
      }
      const selector = dshSelector(record)
      if (selector === undefined) return failure('invalid_input', `未知规则类型 ${record.rule.type}`)
      try {
        const created = await schedule.create(sessionId, { title: record.title, prompt: record.instruction, ...selector })
        return success({ scheduleId: created.id, nextRunAt: created.scheduledAt })
      } catch (error) {
        return failure('adapter_refused', `DSH schedule 拒绝了这条安排：${error?.message ?? String(error)}`)
      }
    },

    /**
     * 用 DSH `schedule.delete` 删底层任务；已经不在时算已删。
     * @param {object} record 业务记录。
     * @returns {Promise<object>} `{ok:true, deleted}` 或错误。
     */
    async disarm(record) {
      const schedule = options.getSchedule()
      const id = record.adapter.scheduleId
      const sessionId = record.adapter.sessionId
      if (schedule === undefined || schedule === null || id === undefined || sessionId === undefined) {
        log('warn', 'assistant: 没有底层句柄或 schedule 服务，视为已删')
        return success({ deleted: false })
      }
      try {
        const result = await schedule.delete({ sessionId, id })
        return success({ deleted: result.deleted === true })
      } catch (error) {
        return failure('adapter_refused', `DSH schedule 删不掉这条任务：${error?.message ?? String(error)}`)
      }
    },

    /**
     * 从 DSH `catalog()` 读回这条底层任务的下一次到期；读不到就交给上层按规则算。
     * @param {object} record 业务记录。
     * @returns {Promise<string|undefined>}
     */
    async next(record) {
      const observed = await this.observe(record)
      return observed?.scheduledAt
    },

    /**
     * 读底层任务的观察值：`scheduledAt`（下次到期）、`status`、`lastDelivery`（投递回执）。
     *
     * 回执是「提醒真的说出去了」的硬证据：`scheduledAt` 等于我这一槽位、`deliveredAt`
     * 有时间，就能让 `/state` 说清是原生投递，而不是我猜的。
     * @param {object} record 业务记录。
     * @returns {Promise<{scheduledAt?: string, status?: string, lastDelivery?: object} | undefined>}
     */
    async observe(record) {
      const schedule = options.getSchedule()
      const id = record.adapter.scheduleId
      if (schedule === undefined || schedule === null || id === undefined) return undefined
      try {
        const catalog = await schedule.catalog()
        const entry = catalog.find(item => item.id === id)
        if (entry === undefined) return undefined
        return {
          ...(entry.scheduledAt === undefined ? {} : { scheduledAt: entry.scheduledAt }),
          ...(entry.status === undefined ? {} : { status: entry.status }),
          ...(entry.lastDelivery === undefined ? {} : { lastDelivery: entry.lastDelivery }),
        }
      } catch (error) {
        log('warn', `assistant: 读 DSH 任务目录失败：${error?.message ?? String(error)}`)
        return undefined
      }
    },
  }
}
