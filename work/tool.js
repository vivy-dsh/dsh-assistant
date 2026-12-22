/**
 * `assistant_goal`：个人助手持久目标（工作 / 生活）的主会话工具。
 *
 * 只绑定用户可见的 Superagent 主会话（`orchestrator-…`、无 `parentSession` /
 * `delegationDepth` / `origin:'subagent'`），工人子会话与普通 DSH 会话都拿不到；`agent/disposed`
 * 立刻释放。工具只是 `AssistantWork` 的一层动作映射，页面与路由读同一份服务，没有第二套状态。
 * @module dsh-assistant/work/tool
 */

import { failure } from '../scheduler/domain.js'
import { GOAL_DOMAINS } from './domain.js'

/** 工具动作（冻结在任务口径里；新增动作要先改契约）。 */
export const GOAL_ACTIONS = ['create', 'update', 'pause', 'resume', 'advance', 'complete', 'list']

/** upsert 能改的字段。domain 只在新建时开放（归属身份，更新不可改）。 */
const UPSERT_FIELDS = ['statement', 'successCriteria', 'dueAt', 'allowedWindows', 'estimateMinutes', 'nextCheckAt']
const CREATE_FIELDS = ['domain', ...UPSERT_FIELDS]

/** 只挑出调用方真的给了的字段（`null` 保留，用来清空可选字段）。 */
function pick(source, fields) {
  const value = {}
  for (const field of fields) {
    if (source?.[field] !== undefined) value[field] = source[field]
  }
  return value
}

/**
 * 这个 agent 是不是用户可见的 Superagent 主会话。
 * @param {object} agent Cordis agent。
 * @returns {boolean}
 */
export function isMainAgent(agent) {
  const session = agent?.session
  if (typeof session?.id !== 'string' || !session.id.startsWith('orchestrator-')) return false
  const header = session.header
  return !header?.parentSession && !header?.delegationDepth && header?.origin !== 'subagent'
}

/**
 * 把工具参数映射成 `AssistantWork` 命令（导出给测试直接用）。
 * @param {object} work `AssistantWork`。
 * @param {object} args 工具参数。
 * @returns {Promise<object>} 冻结服务结果。
 */
export function runGoalAction(work, args = {}) {
  const action = args?.action
  const id = args?.id
  const expectedVersion = args?.expectedVersion
  const idempotencyKey = args?.idempotencyKey
  const base = {
    ...(id === undefined ? {} : { id }),
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  }
  switch (action) {
    case 'create':
      if (id !== undefined) return failure('invalid_input', 'create 不接受 id；改已有目标用 update')
      return work.upsert(pick(args, CREATE_FIELDS))
    case 'update':
      return work.upsert({ ...base, ...pick(args, UPSERT_FIELDS) })
    case 'pause': return work.pause(base)
    case 'resume': return work.resume(base)
    case 'advance': return work.advance({ ...base, ...pick(args, ['note', 'ticketId', 'artifactRef']) })
    case 'complete':
      return work.complete({ ...base, ...pick(args, ['satisfied']) })
    case 'list': return work.list(pick(args, ['status']))
    default: return failure('invalid_input', `action 必须是 ${GOAL_ACTIONS.join(' / ')}`)
  }
}

/** 工具定义（参数按动作给，模型只填当前动作需要的字段）。 */
function goalTool(work, registrations) {
  return {
    name: 'assistant_goal',
    description: '个人助手的持久目标（工作与生活的长期想法共用这一套，用 domain 区分，默认 work）。create 新建（生活目标填 domain="life"，会出现在「日常 → 生活」的长期想法里）、update 改原话/成功条件/截止/允许时段、advance 记录一次推进或执行、pause/resume、complete 完成、list 列出。domain 只在 create 时定，之后不能改。到点提醒用 assistant_schedule（把本目标 id 填进 goalId），长期反复查看用 assistant_persist。目标跨会话与重启保留；成功条件未逐条显式满足前不得 complete。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: GOAL_ACTIONS, description: '要做的动作。' },
        domain: { type: 'string', enum: GOAL_DOMAINS, description: 'create：work 或 life；默认 work。生活目标进「日常 → 生活」的长期想法；新建后不能改。' },
        id: { type: 'string', maxLength: 64, description: '目标 ID（goal_…）；update / pause / resume / advance / complete 必填。' },
        expectedVersion: { type: 'integer', minimum: 1, description: '乐观并发版本；update 必填，其他动作可选。' },
        idempotencyKey: { type: 'string', maxLength: 200, description: '重放键：同键重试返回同一结果（advance / complete）。' },
        statement: { type: 'string', maxLength: 2000, description: '用户原话，原样保存不改写；create 必填。' },
        successCriteria: {
          type: 'array', minItems: 1, maxItems: 20,
          items: { type: 'string', maxLength: 500 },
          description: '成功条件，至少一条；create 必填。complete 的 satisfied 必须逐条覆盖这些条件。',
        },
        dueAt: { type: 'string', maxLength: 40, description: '截止时刻（带 Z 或 ±hh:mm 的 ISO 时刻）。' },
        allowedWindows: {
          type: 'array', maxItems: 14,
          items: {
            type: 'object', additionalProperties: false, required: ['days', 'startTime', 'endTime', 'timeZone'],
            properties: {
              days: { type: 'array', minItems: 1, maxItems: 7, items: { type: 'integer', minimum: 1, maximum: 7 }, description: '1=周一 … 7=周日。' },
              startTime: { type: 'string', description: 'HH:mm:ss。' },
              endTime: { type: 'string', description: 'HH:mm:ss。' },
              timeZone: { type: 'string', description: 'IANA 时区，例如 Asia/Shanghai。' },
            },
          },
          description: '用户允许助手工作的时间段；选窗由调度器消费。',
        },
        estimateMinutes: { type: 'integer', minimum: 1, maximum: 1440, description: '预计用时（分钟）。' },
        nextCheckAt: { type: 'string', maxLength: 40, description: '下一次检查时刻（带偏移 ISO）；目标续排会参考它。' },
        note: { type: 'string', maxLength: 1000, description: 'advance：这次推进做了什么（ticketId 缺省时必填）。' },
        ticketId: { type: 'string', maxLength: 80, description: 'advance：关联的 Superagent 工单 ID；同一工单只计一次进度。' },
        artifactRef: { type: 'string', maxLength: 1000, description: 'advance：成果引用（文件、回执或链接）。' },
        satisfied: {
          type: 'array', minItems: 1, maxItems: 20,
          items: { type: 'string', maxLength: 500 },
          description: 'complete：逐条列出已满足的成功条件，必须覆盖全部 successCriteria。',
        },
        status: { type: 'string', enum: ['active', 'paused', 'done', 'blocked'], description: 'list：按状态过滤。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, context) {
      if (!isMainAgent(context?.agent) || !registrations.has(context.agent)) {
        throw new Error('仅 Superagent 主会话可调用')
      }
      return runGoalAction(work, args)
    },
  }
}

/**
 * 把工具绑定到当前的主会话，并在会话创建/销毁时跟随。
 * @param {{ctx: object, agents: object, work: object}} options
 *   `ctx` 是注入了 `agents` 的作用域（需要 `on`），`agents.list()` 给现有 agent。
 * @returns {{refresh: Function, visible: Function, dispose: Function}}
 */
export function bindAssistantGoalTool({ ctx, agents, work }) {
  const registrations = new Map()
  const bind = ({ agent }) => {
    if (registrations.has(agent) || !isMainAgent(agent)) return
    // 最小假件/别的 harness 可能没有工具注册面：跳过绑定，不炸整个装配。
    if (typeof agent?.ctx?.tools?.register !== 'function') return
    const dispose = agent.ctx.tools.register(goalTool(work, registrations))
    registrations.set(agent, [dispose])
  }
  const release = ({ agent }) => {
    const disposers = registrations.get(agent)
    registrations.delete(agent)
    for (const stop of disposers ?? []) {
      try {
        stop()
      } catch {
        // 单个工具释放失败不影响其余；agent 已经销毁，强引用会跟 registration 一起丢。
      }
    }
  }
  const stopCreated = ctx.on?.('agent/created', bind)
  const stopDisposed = ctx.on?.('agent/disposed', release)
  for (const agent of agents?.list?.() ?? []) bind({ agent })
  return {
    refresh() {
      for (const agent of agents?.list?.() ?? []) bind({ agent })
    },
    visible(agent) {
      return registrations.has(agent)
    },
    dispose() {
      stopCreated?.()
      stopDisposed?.()
      for (const agent of [...registrations.keys()]) release({ agent })
    },
  }
}
