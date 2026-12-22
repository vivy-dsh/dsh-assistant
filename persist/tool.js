/**
 * `assistant_persist`：个人助手持久化的主会话工具。
 *
 * 只绑用户可见的 Superagent 主会话（复用 `work/tool.js` 的 `isMainAgent`）。
 * 建 / 改 / 停 / 启 / 收 / 列都在这里。active 的持久化由 `armSchedule` 排 routine，
 * 暂停 / 收起时停掉或撤掉底层安排；排不上会在页面上写 `scheduleError`。
 * @module dsh-assistant/persist/tool
 */

import { failure } from '../scheduler/domain.js'
import { isMainAgent } from '../work/tool.js'
import { PERSIST_DOMAINS, PERSIST_STATUSES } from './domain.js'

/** 工具动作。 */
export const PERSIST_ACTIONS = ['add', 'update', 'pause', 'resume', 'close', 'list']

/** 只挑出调用方真的给了的字段。 */
function pick(source, fields) {
  const value = {}
  for (const field of fields) {
    if (source?.[field] !== undefined) value[field] = source[field]
  }
  return value
}

/**
 * 把工具参数映射成 `AssistantPersist` 命令（导出给测试直接用）。
 * @param {object} persist `AssistantPersist`。
 * @param {object} args 工具参数。
 * @returns {Promise<object>}
 */
export function runPersistAction(persist, args = {}) {
  const action = args?.action
  const id = args?.id
  const expectedVersion = args?.expectedVersion
  const base = {
    ...(id === undefined ? {} : { id }),
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  }
  switch (action) {
    case 'add':
      if (id !== undefined) return failure('invalid_input', 'add 不接受 id；改已有的用 update')
      return persist.upsert(pick(args, ['domain', 'goalId', 'title', 'instruction', 'policy', 'cadence', 'nextWakeAt']))
    case 'update':
      if (id === undefined) return failure('invalid_input', 'update 需要 id')
      return persist.upsert({ ...base, ...pick(args, ['title', 'instruction', 'policy', 'cadence', 'nextWakeAt']) })
    case 'pause': return persist.pause(base)
    case 'resume': return persist.resume(base)
    case 'close': return persist.close(base)
    case 'list': return persist.list(pick(args, ['domain', 'goalId', 'limit']))
    default:
      return failure('invalid_input', `action 必须是 ${PERSIST_ACTIONS.join(' / ')}`)
  }
}

/** 工具定义。 */
function persistTool(persist, registrations) {
  return {
    name: 'assistant_persist',
    description: '个人助手的持久化（长期反复查看 / 检查的一件事，不是长期目标本身，也不是到点提醒）。add 新建（title + instruction 必填；work 域必须给 goalId，life 域可留空归「其他想法」）、update 改标题/指令/策略/节奏、pause 暂停、resume 恢复、close 收起、list 列出。active 的条目会按节奏排 routine 唤醒；排不上会在页面上显示原因。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: PERSIST_ACTIONS, description: '要做的动作。' },
        id: { type: 'string', maxLength: 64, description: '持久化 ID（persist_…）；update / pause / resume / close 必填。' },
        expectedVersion: { type: 'integer', minimum: 1, description: '乐观并发版本；对不上回版本冲突。' },
        domain: { type: 'string', enum: PERSIST_DOMAINS, description: 'add：工作还是生活；默认 work。' },
        goalId: { type: 'string', maxLength: 64, description: 'add：归属目标（goal_…）；生活侧可留空归「其他想法」。' },
        title: { type: 'string', maxLength: 200, description: 'add 必填；update 可改。' },
        instruction: { type: 'string', maxLength: 2000, description: 'add 必填：到点要它做什么。' },
        policy: {
          type: 'object',
          additionalProperties: false,
          properties: {
            include: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 60 }, description: '要看的。' },
            exclude: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 60 }, description: '不看的。' },
            decide: { type: 'string', maxLength: 500, description: '什么样的结果算值得打扰主人。' },
          },
          description: '看什么、什么算重要。',
        },
        cadence: {
          type: 'object',
          additionalProperties: false,
          properties: {
            minHours: { type: 'integer', minimum: 1, maximum: 720, description: '两次之间最少隔多久。' },
            maxHours: { type: 'integer', minimum: 1, maximum: 720, description: '最久多久必须看一次。' },
          },
          description: '唤醒节奏的上下界；缺省 12–168 小时。',
        },
        nextWakeAt: { type: 'string', maxLength: 40, description: '下次唤醒意向（带偏移 ISO）；null 清空。' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'list：最多返回几条。' },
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
      return runPersistAction(persist, args)
    },
  }
}

/**
 * 把工具绑定到当前的主会话，并在会话创建/销毁时跟随。
 * @param {{ctx: object, agents: object, persist: object}} options
 * @returns {{refresh: Function, visible: Function, dispose: Function}}
 */
export function bindAssistantPersistTool({ ctx, agents, persist }) {
  const registrations = new Map()
  const bind = ({ agent }) => {
    if (registrations.has(agent) || !isMainAgent(agent)) return
    if (typeof agent?.ctx?.tools?.register !== 'function') return
    const dispose = agent.ctx.tools.register(persistTool(persist, registrations))
    registrations.set(agent, [dispose])
  }
  const release = ({ agent }) => {
    const disposers = registrations.get(agent)
    registrations.delete(agent)
    for (const stop of disposers ?? []) {
      try {
        stop()
      } catch {
        // 单个释放失败不影响其余。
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
