/**
 * 主会话工具：让用户在主会话里直接说「每周五 17:00 提醒我交周报」，而不是只能开页面点。
 *
 * 会话归属：工具调用**用调用方会话**（谁在说就投给谁），这是 E3 冻结规则的第 2 条；
 * 页面 POST 才回落到「用户可见主会话」。所以这里把 `agent.session.id` 显式塞进
 * `adapter.sessionId`，不让调度层去猜。
 *
 * 只挂在主会话上（`orchestrator-` 前缀且没有 `header.parentSession`）：子代理不该替
 * 用户排自己的提醒，否则委派链会静默产生用户看不见的安排。
 * @module dsh-assistant/dispatch/tool
 */

import { isMainSession } from './session.js'

const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

const text = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)

/** 工具层缺省时区：跟随宿主；拿不到就 UTC（调度器仍会自己做合法性校验）。 */
function hostTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

/** 一条规则的 JSON Schema（与契约 §5 的 rule 同形）。 */
const ruleSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['type'],
  properties: {
    type: { type: 'string', enum: ['at', 'every', 'daily', 'weekly', 'cron'] },
    at: { type: 'string', description: '带时区偏移的 ISO 时刻，type=at 时必填' },
    seconds: { type: 'integer', minimum: 60, description: 'type=every 时的间隔秒数' },
    time: { type: 'string', description: 'type=daily/weekly 时的 HH:mm' },
    weekdays: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 7 }, description: 'type=weekly 时的 ISO 星期（1=周一）' },
    expression: { type: 'string', description: 'type=cron 时的五段表达式' },
  },
}

/**
 * 建工具定义。
 * @param {object} scheduler `assistantScheduler` 服务。
 * @param {string} sessionId 调用方会话 id。
 * @returns {object[]} 工具定义数组。
 */
export function buildAssistantTools(scheduler, sessionId) {
  return [
    {
      name: 'assistant_schedule',
      description: '读取或更改个人助手的安排（提醒、周期例行、自主安排）。用户说要提醒、每天/每周做什么、几号再跟进时用这个，不要用 DSH 自己的 schedule。action=create 需要 title、instruction、rule，可选 kind（reminder 默认 / routine / autonomous）、timeZone（缺省用宿主时区）、goalId、windows+durationMinutes（仅 autonomous，允许时段）。每天提醒长期想法时，用 kind=reminder，并把该想法的 goalId 填上：提醒会挂在目标下，生活页的想法详情会列出来，目标暂停/完成也会联动暂停/取消它。action=list 返回当前安排的权威状态；pause/resume/cancel 要带 id 与 expectedVersion。改期也是 create 带 id 与 expectedVersion——版本不对会被拒绝，旧唤醒不会生效。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['create', 'list', 'pause', 'resume', 'cancel'] },
          id: { type: 'string', maxLength: 200, description: '已有安排的业务 ID（create 改期 / pause / resume / cancel 必填）' },
          expectedVersion: { type: 'integer', minimum: 1, description: '期望的当前版本，防并发覆盖' },
          kind: { type: 'string', enum: ['reminder', 'routine', 'autonomous'] },
          title: { type: 'string', maxLength: 120 },
          instruction: { type: 'string', maxLength: 2000 },
          timeZone: { type: 'string', description: 'IANA 时区名；create 不填则用宿主时区（如 Asia/Shanghai）' },
          rule: ruleSchema,
          goalId: { type: 'string', maxLength: 200, description: '关联目标 ID（goal_…）。给长期想法挂提醒时填上；目标暂停/完成会联动暂停/取消这些安排，生活页的想法详情会列出挂在该目标下的提醒。' },
          at: { type: 'string', description: 'resume 时重新给的一次性时刻' },
          windows: {
            type: 'array',
            description: '仅 autonomous：允许时段数组',
            items: {
              type: 'object', additionalProperties: false, required: ['start', 'end'],
              properties: { start: { type: 'string' }, end: { type: 'string' } },
            },
          },
          durationMinutes: { type: 'integer', minimum: 1, maximum: 1440 },
          busy: {
            type: 'array',
            description: '自主排期时要避开的忙碌块',
            items: {
              type: 'object', additionalProperties: false, required: ['start', 'end'],
              properties: { start: { type: 'string' }, end: { type: 'string' } },
            },
          },
        },
      },
      output,
      async execute(args) {
        const action = text(args?.action)
        if (action === 'list') {
          const listed = await scheduler.list({})
          if (listed.ok !== true) throw new Error(`${listed.code}: ${listed.message}`)
          return { items: listed.items }
        }
        if (action === 'create') {
          const input = {
            kind: text(args?.kind) ?? 'reminder',
            title: text(args?.title),
            instruction: text(args?.instruction),
            rule: args?.rule,
            timeZone: text(args?.timeZone) ?? hostTimeZone(),
            ...(text(args?.goalId) === undefined ? {} : { goalId: text(args.goalId) }),
            ...(args?.windows === undefined ? {} : { windows: args.windows }),
            ...(args?.busy === undefined ? {} : { busy: args.busy }),
            ...(args?.durationMinutes === undefined ? {} : { durationMinutes: args.durationMinutes }),
            ...(text(args?.id) === undefined ? {} : { id: text(args.id) }),
            adapter: { sessionId },
          }
          if (args?.expectedVersion !== undefined) input.expectedVersion = args.expectedVersion
          const result = await scheduler.upsert(input)
          if (result.ok !== true) throw new Error(`${result.code}: ${result.message}`)
          return result
        }
        const id = text(args?.id)
        if (id === undefined) throw new Error('这个动作需要 id')
        const command = { id, ...(args?.expectedVersion === undefined ? {} : { expectedVersion: args.expectedVersion }) }
        const result = action === 'pause' ? await scheduler.pause(command)
          : action === 'resume' ? await scheduler.resume({ ...command, ...(text(args?.at) === undefined ? {} : { at: text(args.at) }) })
            : action === 'cancel' ? await scheduler.cancel(command)
              : { ok: false, code: 'invalid_input', message: `未知动作 ${action}` }
        if (result.ok !== true) throw new Error(`${result.code}: ${result.message}`)
        return result
      },
    },
  ]
}

/**
 * 在主会话上挂工具；agent 创建/销毁与既有会话都要覆盖，插件卸载时全部摘掉。
 * @param {object} ctx Cordis 上下文。
 * @param {object} scheduler `assistantScheduler` 服务。
 * @returns {() => void} 卸载函数。
 */
export function registerAssistantTool(ctx, scheduler) {
  const registrations = new Map()
  const bind = ({ agent }) => {
    const session = agent?.session
    if (!isMainSession(session) || registrations.has(agent)) return
    if (typeof agent?.ctx?.tools?.register !== 'function') return
    const dispose = buildAssistantTools(scheduler, session.id).map(tool => agent.ctx.tools.register(tool))
    registrations.set(agent, dispose)
  }
  const release = ({ agent }) => {
    const dispose = registrations.get(agent)
    registrations.delete(agent)
    for (const stop of dispose ?? []) {
      try { stop() } catch { /* agent 已在销毁，工具表可能先没了 */ }
    }
  }
  const stopCreated = ctx.on?.('agent/created', bind)
  const stopDisposed = ctx.on?.('agent/disposed', release)
  for (const agent of ctx.get?.('agents')?.list?.() ?? []) bind({ agent })
  return () => {
    stopCreated?.()
    stopDisposed?.()
    for (const agent of [...registrations.keys()]) release({ agent })
  }
}
