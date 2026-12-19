/**
 * dsh-assistant 待办的装配：`assistantTodo` 服务、`/dsh-assistant/api/todos` 路由与
 * 主会话工具 `assistant_todo`。
 *
 * 落点是 `$DSH_HOME/assistant/todos.json`（与 goals / schedules 同一目录），
 * 存储复用 `scheduler/store.js` 的一条写队列 + 原子 rename。
 *
 * GET 查询参数：`domain`、`goalId`、`lane`（逗号分隔）、`status`（逗号分隔）、`limit`。
 * POST 信封与契约 §8 同款：`{action, id?, expectedVersion?, input?}`。
 * @module dsh-assistant/todo
 */

import { join } from 'node:path'

import { failure } from '../scheduler/domain.js'
import { createStore, StoreError } from '../scheduler/store.js'
import { AssistantTodo } from './items.js'
import { bindAssistantTodoTool } from './tool.js'

/** 本插件要提供的服务名。 */
export const SERVICE = 'assistantTodo'

/** 待办路由。 */
export const TODOS_PATH = '/dsh-assistant/api/todos'

/** POST 体上限，与调度/目标路由同档。 */
const MAX_BYTES = 64 * 1024

/** 错误码 → HTTP 状态：与 E1/E4 路由同一张表。 */
const STATUS_OF_CODE = {
  invalid_input: 400,
  not_found: 404,
  version_conflict: 409,
  adapter_refused: 422,
  dependency_missing: 503,
}

function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

function allowedHost(host) {
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(String(host ?? '').toLowerCase())
}

function sameOrigin(req) {
  if (req.headers.origin === undefined) return true
  try {
    return new URL(req.headers.origin).host.toLowerCase() === String(req.headers.host).toLowerCase()
  } catch {
    return false
  }
}

/** 读请求体，超限即拒；测试里的假请求没有流接口时按空 body 处理。 */
function readBody(req, limit = MAX_BYTES) {
  return new Promise((resolve, reject) => {
    if (typeof req.on !== 'function') {
      resolve('')
      return
    }
    let size = 0
    let oversized = false
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) oversized = true
      else chunks.push(chunk)
    })
    req.on('end', () => {
      if (oversized) reject(Object.assign(new Error('请求体太大'), { code: 'too_large' }))
      else resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', reject)
  })
}

/** 逗号分隔的查询参数 → 数组；空串按没有处理。 */
function listOf(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  return value.split(',').map(item => item.trim()).filter(item => item !== '')
}

/**
 * 建一个待办服务实例。
 * @param {{root: string, logger?: Function, now?: () => number}} options
 * @returns {AssistantTodo}
 */
export function createAssistantTodo(options) {
  const store = createStore({ dir: join(options.root, 'assistant'), file: 'todos.json' })
  return new AssistantTodo({ store, now: options.now, log: options.log ?? options.logger })
}

/**
 * 没有 DSH_HOME 时的降级门面：所有命令 `dependency_missing`，不假装空库。
 * @param {string} message 原因。
 * @returns {object}
 */
export function unavailableTodo(message) {
  const denied = async () => failure('dependency_missing', message)
  return {
    available: false,
    list: denied,
    get: denied,
    upsert: denied,
    move: denied,
    complete: denied,
    dismiss: denied,
    remove: denied,
  }
}

/**
 * 把 POST 信封映射成 `AssistantTodo` 命令。
 * @param {object} todo 待办服务。
 * @param {object} body `{action,id?,expectedVersion?,input?}`。
 * @returns {Promise<object>} 冻结服务结果。
 */
export async function dispatchTodoCommand(todo, body) {
  const action = body?.action
  const input = body?.input === undefined ? {} : body.input
  const base = {
    ...(body?.id === undefined ? {} : { id: body.id }),
    ...(body?.expectedVersion === undefined ? {} : { expectedVersion: body.expectedVersion }),
  }
  const picked = fields => {
    const value = {}
    for (const field of fields) {
      const raw = body?.[field] !== undefined ? body[field] : input?.[field]
      if (raw !== undefined) value[field] = raw
    }
    return value
  }
  switch (action) {
    case 'add': return todo.upsert(input)
    case 'update': return todo.upsert({ ...base, ...picked(['title', 'note', 'lane', 'priority', 'dueAt', 'column', 'subtasks']) })
    case 'move': return todo.move({ ...base, ...picked(['column', 'status', 'position']) })
    case 'complete': return todo.complete(base)
    case 'dismiss': return todo.dismiss(base)
    case 'remove': return todo.remove(base)
    default: {
      const query = picked(['domain', 'goalId', 'limit'])
      const lanes = listOf(body?.lane)
      const statuses = listOf(body?.status)
      if (lanes !== undefined) query.lane = lanes
      if (statuses !== undefined) query.status = statuses
      return todo.list(query)
    }
  }
}

/**
 * 装配待办的全部宿主面。
 * @param {object} ctx Cordis 上下文。
 * @param {{root: string|null, log?: Function, logger?: Function, now?: () => number}} options
 * @returns {object} 待办服务（测试可直接用）。
 */
export function registerAssistantTodo(ctx, options) {
  const { root, log } = options
  const todo = root === null || root === undefined
    ? unavailableTodo('DSH_HOME 未设置，待办没有落点')
    : createAssistantTodo({ root, log, logger: options.logger, now: options.now })

  ctx.provide(SERVICE, todo)

  ctx.inject(['agents'], (scope) => {
    if (typeof scope.effect !== 'function') {
      const registration = bindAssistantTodoTool({ ctx: scope, agents: scope.get?.('agents'), todo })
      return () => registration.dispose()
    }
    scope.effect(() => {
      const registration = bindAssistantTodoTool({ ctx: scope, agents: scope.get('agents'), todo })
      return () => registration.dispose()
    }, 'assistant: Superagent main todo tool')
  })

  ctx.inject(['webServer', 'connection'], (scope) => {
    const server = scope.get('webServer')
    if (typeof server?.register !== 'function') return undefined
    const connection = scope.get('connection')
    const dispose = server.register({
      kind: 'prefix',
      path: TODOS_PATH,
      handler: async (req, res) => {
        if (!allowedHost(req.headers.host)) return send(res, 403, { ok: false, code: 'invalid_input', message: '只接受本机访问' })
        if (req.method !== 'GET' && !sameOrigin(req)) {
          return send(res, 403, { ok: false, code: 'invalid_input', message: '跨站请求被拒绝' })
        }
        const rejection = typeof connection?.requestRejection === 'function' ? connection.requestRejection(req) : undefined
        if (rejection !== undefined && rejection !== null && rejection !== false) {
          return send(res, typeof rejection === 'number' ? rejection : 403, { ok: false, code: 'invalid_input', message: '会话未通过验证' })
        }
        if (root === null || root === undefined) {
          return send(res, 503, { ok: false, code: 'dependency_missing', message: 'DSH_HOME 未设置，待办没有落点' })
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname !== TODOS_PATH && url.pathname !== `${TODOS_PATH}/`) {
          return send(res, 404, { ok: false, code: 'not_found', message: '没有这个接口' })
        }
        try {
          if (req.method === 'GET') {
            const query = {}
            const domain = url.searchParams.get('domain')
            const goalId = url.searchParams.get('goalId')
            const lane = listOf(url.searchParams.get('lane') ?? '')
            const status = listOf(url.searchParams.get('status') ?? '')
            const limit = url.searchParams.get('limit')
            if (domain !== null) query.domain = domain
            if (goalId !== null) query.goalId = goalId
            if (lane !== undefined) query.lane = lane
            if (status !== undefined) query.status = status
            if (limit !== null) query.limit = Number(limit)
            const listed = await todo.list(query)
            return send(res, listed.ok === true ? 200 : STATUS_OF_CODE[listed.code] ?? 400,
              listed.ok === true ? { ok: true, todos: listed.items } : listed)
          }
          if (req.method === 'POST') {
            let body
            try {
              const raw = await readBody(req)
              body = raw === '' ? {} : JSON.parse(raw)
            } catch (error) {
              return send(res, 400, { ok: false, code: 'invalid_input', message: `请求体不是 JSON：${error?.message ?? String(error)}` })
            }
            const result = await dispatchTodoCommand(todo, body)
            return send(res, result.ok === true ? 200 : STATUS_OF_CODE[result.code] ?? 400, result)
          }
          return send(res, 405, { ok: false, code: 'invalid_input', message: '只接受 GET / POST' })
        } catch (error) {
          if (error instanceof StoreError) return send(res, 503, { ok: false, code: 'dependency_missing', message: error.message })
          return send(res, 500, { ok: false, code: 'dependency_missing', message: `内部错误：${error?.message ?? String(error)}` })
        }
      },
    })
    return () => dispose()
  }, 'assistant: /dsh-assistant/api/todos routes')

  return todo
}
