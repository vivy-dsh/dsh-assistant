/**
 * 派工：把到期事件变成宿主能接的收入站触发。
 *
 * 走的是**本机受信输入**（`POST /orchestrator/api/inputs`，见 `./inputs.js`），不是
 * `orchestrator.context(kind).receive(trigger)`：后者送进 `source:'assistant'` 的 Trigger
 * 在 Policy 里判 `not_human` → `ignore`，**永远不会有工单**（2026-11-25 E7 实测）。
 * 工单、决策、审计、线程仍由 Superagent 自己建，我们不拼会话、不绕过审计。
 *
 * 去重键是**槽位键**（`id@version#slotISO`）：同一槽位重放（进程重启、tick 抖动、重复事件）
 * 由宿主判 `duplicate`（`key('input','local',dedupeKey)`），我在 `/state` 里也照实记成
 * `duplicate`，不假装又送了一次。通道断了就记 `path:'fallback'` + `blocked`，
 * 不假装派工成功。
 * @module dsh-assistant/dispatch
 */

/**
 * 源名。触发里的 `meta.scheduleSlot` 是稳定去重键。
 */
export const ASSISTANT_SOURCE = 'assistant'

/** 主视觉之外唯一对 Superagent 有要求的东西：健康条目名。 */
const HEALTH = 'assistant'

/** 兜底路径的固定标签：走 HTTP 通道失败时，证据里要能看出「不是没派，是路断了」。 */
export const FALLBACK_PATH = 'fallback'

const text = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)

/** 源描述（Superagent 设置页要显示中英文两套）。 */
export const assistantSourceKind = {
  kind: ASSISTANT_SOURCE,
  title: { zh: '个人助手', en: 'Personal assistant' },
  description: {
    zh: '个人助手到点派出的周期例行与自主安排。这些触发由宿主的调度服务产生，不是第二套投递通道；提醒仍由 DSH 原生投递。',
    en: 'Periodic routines and autonomous schedules dispatched by the personal assistant. These triggers come from the host scheduler; reminders still use native DSH delivery.',
  },
  /* 没有用户可改的配置：调度器是宿主的内部服务，不在源设置里暴露开关。 */
  schema: {
    parse: value => (value === undefined || value === null ? {} : value),
    safeParse(value) {
      try { return { success: true, data: this.parse(value) } }
      catch (error) { return { success: false, error } }
    },
  },
  fields: [],
  health: [HEALTH],
}

/**
 * 一次派工的稳定触发 ID：`assistant:<槽位键>`。
 *
 * 槽位键本身已经是 `业务ID@版本#带偏移的ISO时刻`，所以这个 ID 跨进程重启、跨 tick 不变；
 * 改期后版本变了，ID 自然就是新的——旧唤醒到不了这里（`resolveDue` 先按版本拒绝）。
 * @param {string} slot 槽位键。
 * @returns {string}
 */
export const dispatchTriggerId = slot => `${ASSISTANT_SOURCE}:${slot}`

/**
 * 把一条业务记录 + 到期事件拼成 `Trigger`。
 * @param {object} record 投影后的记录。
 * @param {{slot: string, at: string, reason?: string}} event 到期事件。
 * @returns {object}
 */
export function buildTrigger(record, event) {
  const fallback = event.reason === 'fallback'
  return {
    id: dispatchTriggerId(event.slot),
    source: ASSISTANT_SOURCE,
    threads: [{ source: ASSISTANT_SOURCE, id: record.id }],
    actor: { source: ASSISTANT_SOURCE, id: '' },
    human: false,
    at: event.at,
    text: text(record.instruction) ?? record.title,
    meta: {
      scheduleId: record.id,
      scheduleSlot: event.slot,
      version: record.version,
      kind: record.kind,
      title: record.title,
      timeZone: record.timeZone,
      rule: record.rule,
      ...(record.goalId === undefined ? {} : { goalId: record.goalId }),
      ...(fallback ? { fallback: true, fallbackReason: 'reminder_not_delivered' } : {}),
    },
  }
}

/**
 * 建派工器：订阅到期事件 → 串行派给 Superagent → 写投递证据。
 * @param {{scheduler: object, getOrchestrator: () => object|undefined, log?: Function}} options
 * @returns {{handle: Function, drain: () => Promise<void>, pending: number}}
 */
export function createDispatcher(options) {
  const log = options.log ?? (() => {})
  const queue = []
  let pumping = false

  const settle = async (event, delivery, outcome) => {
    const result = await options.scheduler.resolveDue(event.slot, { outcome, delivery })
    if (result.ok !== true) log('warn', `assistant: 派工后结算槽位失败（${result.code}）：${result.message}`)
  }

  /**
   * 派一条到期记录。
   *
   * 唯一入站通道是本机受信输入（`POST /orchestrator/api/inputs`）：`triggerId` 用宿主返回的那个，
   * `duplicate` 照实记、不重派。通道不可用就记**兜底证据**（`path:'fallback'`/`blocked`/
   * `orchestrator_unavailable`），不假装派工成功。
   * @param {{id: string, slot: string, version: number, at: string, reason?: string}} event 到期事件。
   * @returns {Promise<void>}
   */
  const deliverOne = async (event) => {
    const found = await options.scheduler.get(event.id)
    if (found.ok !== true) return
    if (found.item.version !== event.version) return
    const client = options.inputs
    const instruction = text(found.item.instruction)
    const deliveredVia = event.reason === 'fallback' ? 'fallback' : 'dispatched'
    if (client === undefined || typeof client.submit !== 'function') {
      await settle(event, {
        path: FALLBACK_PATH,
        status: 'blocked',
        reason: 'orchestrator_unavailable',
        message: '没有本机受信输入通道，派工无法送达',
      }, 'blocked')
      return
    }
    if (instruction === undefined) {
      await settle(event, {
        path: FALLBACK_PATH,
        status: 'blocked',
        reason: 'empty_instruction',
        message: '这条安排没有可派工的文字，不拿标题顶替',
      }, 'blocked')
      return
    }
    const submitted = await client.submit({
      dedupeKey: event.slot,
      externalEventId: event.slot,
      text: instruction,
      actor: 'assistant',
      note: 'personal-assistant',
    })
    if (submitted.ok !== true) {
      // 400（来源没信任 / subject 对不上 / 请求不合法）与通道不可用都记证据，但原因分开。
      await settle(event, {
        path: FALLBACK_PATH,
        status: 'blocked',
        reason: submitted.reason,
        code: submitted.code,
        message: submitted.message,
        ...(submitted.status === 0 ? {} : { httpStatus: submitted.status }),
      }, 'blocked')
      return
    }
    await settle(event, {
      path: ASSISTANT_SOURCE,
      status: submitted.outcome === 'duplicate' ? 'duplicate' : 'delivered',
      triggerId: submitted.triggerId,
      dedupeKey: event.slot,
    }, submitted.outcome === 'duplicate' ? 'duplicate' : deliveredVia)
  }

  const pump = async () => {
    if (pumping) return
    pumping = true
    try {
      while (queue.length > 0) {
        const event = queue.shift()
        try {
          await deliverOne(event)
        } catch (error) {
          log('warn', `assistant: 派工失败（${event.slot}）：${String(error)}`)
        }
      }
    } finally {
      pumping = false
    }
  }

  return {
    /** 到期回调：入队并立刻开泵（不阻塞 tick）。 */
    handle(event) {
      queue.push(event)
      pump().catch(error => log('warn', `assistant: 派工泵异常：${String(error)}`))
    },
    /** 等队列清空（测试与优雅停机用）。 */
    async drain() {
      while (pumping || queue.length > 0) await new Promise(resolve => setTimeout(resolve, 5))
    },
    get pending() {
      return queue.length
    },
    /** 源健康上报：本机受信输入通道通了就是 ready，否则 paused。 */
    report(context) {
      const client = options.inputs
      const ready = client !== undefined && typeof client.available === 'function' && client.available() === true
      context.report(HEALTH, {
        state: ready ? 'ready' : 'paused',
        detail: ready ? '到期派工已接通本机受信输入（/orchestrator/api/inputs）' : '宿主 webServer 还没有端口，派工暂时发不出去',
        at: new Date().toISOString(),
      })
    },
  }
}


