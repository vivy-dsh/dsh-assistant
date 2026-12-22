/**
 * `assistant_todo`：个人助手总体待办的主会话工具。
 *
 * 只绑定用户可见的 Superagent 主会话（复用 `work/tool.js` 的 `isMainAgent`），
 * 工人子会话与普通 DSH 会话拿不到。工具只是 `AssistantTodo` 的一层动作映射：
 * 页面、路由、工具读同一份服务，没有第二套状态。
 *
 * 档位说清楚：`attention` / `approval` 会出现在 Today 的「需要注意」，
 * `agent` 不进 Today（agent 自己排的活，不打扰主人）。
 * @module dsh-assistant/todo/tool
 */

import { failure } from '../scheduler/domain.js'
import { isMainAgent } from '../work/tool.js'
import { TODO_DOMAINS, TODO_LANES, TODO_PRIORITIES, TODO_STATUSES } from './domain.js'

/** 工具动作。 */
export const TODO_ACTIONS = ['add', 'update', 'move', 'complete', 'dismiss', 'remove', 'list']

/** 只挑出调用方真的给了的字段。 */
function pick(source, fields) {
  const value = {}
  for (const field of fields) {
    if (source?.[field] !== undefined) value[field] = source[field]
  }
  return value
}

/**
 * 把工具参数映射成 `AssistantTodo` 命令（导出给测试直接用）。
 * @param {object} todo `AssistantTodo`。
 * @param {object} args 工具参数。
 * @returns {Promise<object>} 冻结服务结果。
 */
export function runTodoAction(todo, args = {}) {
  const action = args?.action
  const id = args?.id
  const expectedVersion = args?.expectedVersion
  const base = {
    ...(id === undefined ? {} : { id }),
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  }
  switch (action) {
    case 'add':
      if (id !== undefined) return failure('invalid_input', 'add 不接受 id；改已有待办用 update')
      return todo.upsert(pick(args, ['domain', 'goalId', 'title', 'note', 'lane', 'priority', 'dueAt', 'column', 'source', 'subtasks']))
    case 'update':
      if (id === undefined) return failure('invalid_input', 'update 需要 id')
      return todo.upsert({ ...base, ...pick(args, ['title', 'note', 'lane', 'priority', 'dueAt', 'column', 'subtasks']) })
    case 'move':
      if (id === undefined) return failure('invalid_input', 'move 需要 id')
      return todo.move({ ...base, ...pick(args, ['column', 'status', 'position']) })
    case 'complete': return todo.complete(base)
    case 'dismiss': return todo.dismiss(base)
    case 'remove': return todo.remove(base)
    case 'list': {
      const query = pick(args, ['domain', 'goalId', 'limit'])
      if (args.lanes !== undefined) query.lane = args.lanes
      if (args.statuses !== undefined) query.status = args.statuses
      return todo.list(query)
    }
    default:
      return failure('invalid_input', `action 必须是 ${TODO_ACTIONS.join(' / ')}`)
  }
}

/** 工具定义（参数按动作给，模型只填当前动作需要的字段）。 */
function todoTool(todo, registrations) {
  return {
    name: 'assistant_todo',
    description: '个人助手的总体待办（工作与生活共用一份库，用 domain 打标）。add 新建（title 必填；work 域必须给 goalId，life 域可留空归「其他想法」）、update 改标题/备注/档位/优先级/到期/看板列、move 挪列 / 改状态 / 挪列内位置、complete 完成、dismiss 搁置（不做了）、remove 删除、list 查询。档位 lane：attention（要主人注意，会出现在日常「需要注意」）、approval（要主人批）、agent（agent 自己办，不进 Today）。完成与搁置都保留档案。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: TODO_ACTIONS, description: '要做的动作。' },
        id: { type: 'string', maxLength: 64, description: '待办 ID（todo_…）；update / move / complete / dismiss / remove 必填。' },
        expectedVersion: { type: 'integer', minimum: 1, description: '乐观并发版本；对不上就返回版本冲突，不覆盖别人的改动。' },
        domain: { type: 'string', enum: TODO_DOMAINS, description: 'add：工作还是生活；默认 work。' },
        goalId: { type: 'string', maxLength: 64, description: 'add：归属目标（goal_…）；life 域可留空，归入「其他想法」。' },
        title: { type: 'string', maxLength: 200, description: 'add 必填；update 可改。' },
        note: { type: 'string', maxLength: 1000, description: '备注。' },
        lane: { type: 'string', enum: TODO_LANES, description: 'add / update：谁要看；默认 attention。' },
        priority: { type: 'string', enum: TODO_PRIORITIES, description: 'add / update：优先级；默认 normal。' },
        status: { type: 'string', enum: ['open', 'doing', 'done'], description: 'move：只在这个动作里改状态。' },
        column: { type: 'string', maxLength: 64, description: '工作侧看板列 ID（col_…）；move 时可传 null 清空。' },
        position: { type: 'integer', minimum: 0, maximum: 1000, description: 'move：目标列里的插槽序号（0 = 最前面）；给了它就按位置排，不给只换列。' },
        dueAt: { type: 'string', maxLength: 40, description: '到期时刻（带 Z 或 ±hh:mm 的 ISO）；null 清空。' },
        subtasks: {
          type: 'array', maxItems: 50,
          description: '子待办（checklist）：add / update 可选；update 传整组替换，null 清空。每项 {id?,title,note?,done?}。',
          items: {
            type: 'object', additionalProperties: false, required: ['title'],
            properties: {
              id: { type: 'string', maxLength: 44, description: '已有子待办的 id（sub_…）；新增不填。' },
              title: { type: 'string', maxLength: 200 },
              note: { type: 'string', maxLength: 1000, description: '子待办说明。' },
              done: { type: 'boolean' },
            },
          },
        },
        source: {
          type: 'object',
          additionalProperties: false,
          required: ['kind'],
          properties: {
            kind: { type: 'string', enum: ['user', 'persist', 'agent'], description: '来源。' },
            ref: { type: 'string', maxLength: 200, description: '来源引用（持久化 ID、目标 ID 等）。' },
          },
          description: 'add：来源；默认 {kind:"user"}。',
        },
        lanes: { type: 'array', maxItems: 3, items: { type: 'string', enum: TODO_LANES }, description: 'list：按档位过滤。' },
        statuses: { type: 'array', maxItems: 4, items: { type: 'string', enum: TODO_STATUSES }, description: 'list：按状态过滤。' },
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
      return runTodoAction(todo, args)
    },
  }
}

/**
 * 把工具绑定到当前的主会话，并在会话创建/销毁时跟随。
 * @param {{ctx: object, agents: object, todo: object}} options
 * @returns {{refresh: Function, visible: Function, dispose: Function}}
 */
export function bindAssistantTodoTool({ ctx, agents, todo }) {
  const registrations = new Map()
  const bind = ({ agent }) => {
    if (registrations.has(agent) || !isMainAgent(agent)) return
    if (typeof agent?.ctx?.tools?.register !== 'function') return
    const dispose = agent.ctx.tools.register(todoTool(todo, registrations))
    registrations.set(agent, [dispose])
  }
  const release = ({ agent }) => {
    const disposers = registrations.get(agent)
    registrations.delete(agent)
    for (const stop of disposers ?? []) {
      try {
        stop()
      } catch {
        // 单个工具释放失败不影响其余。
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
