/**
 * dsh-assistant 目标（工作 / 生活）的装配：目标存储、`assistantWork` 服务、`/dsh-assistant/api/goals`
 * 路由与主会话工具 `assistant_goal`。
 *
 * 和调度门面（`scheduler/`）的分工：那一层管「什么时候发生」，这一层管「目标是什么、
 * 做得怎么样、要不要继续」。目标与工单的关系只有两个 ID：`lastRun.ticketId` 与
 * `progress[].ticketId`；页面、主会话工具、E3 派工都通过 `assistantWork` 读写。
 *
 * 工单状态从 Superagent 声明的 scoped 面读：
 * `ctx.get('orchestrator').context({kind:'assistant', health:['assistant-report']}).tickets.get(id)`
 * （从 scoped 面读），不越过接口去摸 `store`。
 * @module dsh-assistant/work
 */

import { join } from 'node:path'
import { createStore, StoreError } from '../scheduler/store.js'
import { failure } from '../scheduler/domain.js'
import { mainSessionId } from '../dispatch/session.js'
import { AssistantWork } from './goals.js'
import { bindAssistantGoalTool } from './tool.js'
import { internalAuthHeaders } from '../../_shared/internal-auth.mjs'

/** 本插件要提供的第二个服务名（契约 §3 冻结）。 */
export const SERVICE = 'assistantWork'

/** 工作路由（契约 §8 冻结的前缀 + `/goals`）。 */
export const GOALS_PATH = '/dsh-assistant/api/goals'

/** POST 体上限，与调度路由同档。 */
const MAX_BYTES = 64 * 1024

/** 错误码 → HTTP 状态：与 E1 的调度路由同一张表。 */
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

/**
 * 建一个工作服务实例。
 * @param {{root: string, logger?: Function, scheduler?: object, pollMs?: number,
 *   readTicket?: Function, readDecisions?: Function, sessionId?: Function, planNext?: Function,
 *   continuationMs?: number, now?: () => number}} options
 * @returns {AssistantWork}
 */
export function createAssistantWork(options) {
  const store = createStore({ dir: join(options.root, 'assistant'), file: 'goals.json' })
  return new AssistantWork({
    store,
    now: options.now,
    readTicket: options.readTicket,
    readDecisions: options.readDecisions,
    scheduler: options.scheduler,
    sessionId: options.sessionId,
    planNext: options.planNext,
    pollMs: options.pollMs,
    continuationMs: options.continuationMs,
    log: options.log ?? options.logger,
  })
}

/**
 * 没有 DSH_HOME 时的降级门面：所有命令都是 `dependency_missing`，不假装空库、不悄悄丢写。
 * @param {string} message 原因。
 * @returns {object} 与 `AssistantWork` 同形的方法面（`start` / `stop` 是空操作）。
 */
export function unavailableWork(message) {
  const denied = async () => failure('dependency_missing', message)
  return {
    available: false,
    list: denied,
    get: denied,
    upsert: denied,
    pause: denied,
    resume: denied,
    complete: denied,
    advance: denied,
    reconcile: denied,
    start() {},
    stop() {},
    get polling() {
      return false
    },
  }
}

/**
 * 把 POST 信封（契约 §8）映射成 `AssistantWork` 命令。
 * @param {object} work 工作服务。
 * @param {object} body `{action,id?,expectedVersion?,idempotencyKey?,input?}`。
 * @returns {Promise<object>} 冻结服务结果。
 */
export async function dispatchGoalCommand(work, body) {
  const action = body?.action
  const input = body?.input === undefined ? {} : body?.input
  const idempotencyKey = body?.idempotencyKey ?? input?.idempotencyKey
  const base = {
    ...(body?.id === undefined ? {} : { id: body.id }),
    ...(body?.expectedVersion === undefined ? {} : { expectedVersion: body.expectedVersion }),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  }
  const picked = fields => {
    const value = {}
    for (const field of fields) {
      // 契约 §8：complete 的 `satisfied` 与 advance 的 `note` 在顶层，
      // 与 `{action,id,expectedVersion}` 平级；`input.*` 只作兼容回退。
      const raw = body?.[field] !== undefined ? body[field] : input?.[field]
      if (raw !== undefined) value[field] = raw
    }
    return value
  }
  switch (action) {
    case 'upsert': return work.upsert(input)
    case 'pause': return work.pause(base)
    case 'resume': return work.resume(base)
    case 'advance': return work.advance({ ...base, ...picked(['note', 'ticketId', 'artifactRef']) })
    case 'complete': return work.complete({ ...base, ...picked(['satisfied']) })
    case 'delete': return work.delete({ ...base, confirm: body?.confirm ?? input?.confirm })
    default: return failure('invalid_input', 'action 必须是 upsert / pause / resume / advance / complete / delete')
  }
}

/**
 * 装配 E4 的全部宿主面：`assistantWork` 服务、`/dsh-assistant/api/goals`、
 * 主会话工具 `assistant_goal`、结果回写轮询。
 *
 * 可在没有 DSH_HOME 时调用（服务降级成 `dependency_missing`，路由回 503），
 * 与 E1 的调度装配同一约定。
 * @param {object} ctx Cordis 上下文。
 * @param {{root: string|null, logger?: Function, scheduler?: object, config?: object, planNext?: Function}} options
 * @returns {object} 工作服务（测试可直接用）。
 */
export function registerAssistantWork(ctx, options) {
  const { root, log, scheduler, config, planNext } = options
  /** orchestrator 的 scoped 面按实例缓存；换实例（热重载）自动重建。 */
  let host
  let scoped

  const scopedContext = (orchestrator) => {
    if (host !== orchestrator || scoped === undefined) {
      host = orchestrator
      scoped = orchestrator.context({ kind: 'assistant', health: ['assistant-report'] })
    }
    return scoped
  }

  const readTicket = (ticketId) => {
    const orchestrator = ctx.get?.('orchestrator')
    if (orchestrator === undefined || orchestrator === null || typeof orchestrator.context !== 'function') {
      throw Object.assign(new Error('宿主没有 orchestrator 服务，读不到工单'), { code: 'dependency_missing' })
    }
    return scopedContext(orchestrator).tickets.get(ticketId)
  }

  /**
   * 读 Superagent 的决策列表：每一项带 `triggerIds` 与 `ticketId`，用来把 E3 派工的
   * 触发锚到真实工单（`/orchestrator/api/decisions`，只读，带请求头）。端口每次现取，
   * 宿主还没起监听时明确降级，不猜。
   */
  const readDecisions = async () => {
    const server = ctx.get?.('webServer')
    const port = server?.port
    if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0) {
      throw Object.assign(new Error('宿主 webServer 还没有端口，读不到决策'), { code: 'dependency_missing' })
    }
    const response = await fetch(`http://127.0.0.1:${port}/orchestrator/api/decisions?limit=200`, {
      headers: { 'x-orchestrator-request': '1', ...internalAuthHeaders() },
    })
    if (!response.ok) {
      throw Object.assign(new Error(`GET /orchestrator/api/decisions → HTTP ${response.status}`), { code: 'dependency_missing' })
    }
    const payload = await response.json()
    return Array.isArray(payload?.items) ? payload.items : Array.isArray(payload) ? payload : []
  }

  const sessionId = () => mainSessionId(ctx.get?.('agents'))

  const work = root === null || root === undefined
    ? unavailableWork('DSH_HOME 未设置，个人目标没有落点')
    : createAssistantWork({
        root,
        log,
        scheduler,
        planNext,
        pollMs: config?.pollMs,
        readTicket,
        readDecisions,
        sessionId,
      })

  ctx.provide(SERVICE, work)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      work.start()
      return () => work.stop()
    }, 'assistant: goal run writeback polling')
  } else {
    // 最小假件（别的 harness）可能没有 effect：轮询照样起，收尾交给宿主进程退出。
    work.start()
  }

  ctx.inject(['agents', 'orchestrator'], (scope) => {
    if (typeof scope.effect !== 'function') {
      const registration = bindAssistantGoalTool({ ctx: scope, agents: scope.get?.('agents'), work })
      return () => registration.dispose()
    }
    scope.effect(() => {
      const registration = bindAssistantGoalTool({ ctx: scope, agents: scope.get('agents'), work })
      return () => registration.dispose()
    }, 'assistant: Superagent main goal tool')
  })

  ctx.inject(['webServer', 'connection'], scope => {
    const server = scope.get('webServer')
    if (typeof server?.register !== 'function') return undefined
    const connection = scope.get('connection')
    const dispose = server.register({
      kind: 'prefix',
      path: GOALS_PATH,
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
          return send(res, 503, { ok: false, code: 'dependency_missing', message: 'DSH_HOME 未设置，个人目标没有落点' })
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname !== GOALS_PATH && url.pathname !== `${GOALS_PATH}/`) {
          return send(res, 404, { ok: false, code: 'not_found', message: '没有这个接口' })
        }
        try {
          if (req.method === 'GET') {
            const status = url.searchParams.get('status') ?? undefined
            const listed = await work.list(status === undefined ? {} : { status })
            return send(res, listed.ok === true ? 200 : STATUS_OF_CODE[listed.code] ?? 400,
              listed.ok === true ? { ok: true, goals: listed.items } : listed)
          }
          if (req.method === 'POST') {
            let body
            try {
              const raw = await readBody(req)
              body = raw === '' ? {} : JSON.parse(raw)
            } catch (error) {
              return send(res, 400, { ok: false, code: 'invalid_input', message: `请求体不是 JSON：${error?.message ?? String(error)}` })
            }
            if (body?.action === 'delete') {
              const id = typeof body?.id === 'string' ? body.id.trim() : ''
              if (id === '' || body?.confirm !== id) {
                return send(res, 400, { ok: false, code: 'invalid_input', message: '删除目标需要 id，且 confirm 必须等于 id' })
              }
              const { mkdir, cp, rm } = await import('node:fs/promises')
              const { existsSync } = await import('node:fs')
              const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/.\d+Z$/, 'Z')
              const backup = join(root, 'backups', `goal-delete-${id}-${stamp}`)
              await mkdir(backup, { recursive: true })
              for (const name of ['goals.json', 'todos.json', 'persists.json']) {
                const file = join(root, 'assistant', name)
                if (existsSync(file)) await cp(file, join(backup, name))
              }
              const boardFile = join(root, 'daily', 'boards', id + '.json')
              if (existsSync(boardFile)) await cp(boardFile, join(backup, 'board.json'))
              /* 先删卡片，再删目标；卡片删不掉就不动目标，保证可重试。 */
              const todo = ctx.get?.('assistantTodo')
              let removedTodos = 0
              if (todo && typeof todo.list === 'function' && typeof todo.remove === 'function') {
                const listed = await todo.list({ goalId: id, limit: 500 })
                if (listed?.ok !== true) return send(res, 500, { ok: false, code: 'dependency_missing', message: '读目标卡片失败，目标未删除：' + (listed?.message ?? '未知原因') })
                for (const item of listed.items ?? []) {
                  const reply = await todo.remove({ id: item.id, expectedVersion: item.version })
                  if (reply?.ok !== true) return send(res, 500, { ok: false, code: 'dependency_missing', message: '删卡片失败，目标未删除：' + (reply?.message ?? '未知原因') })
                  removedTodos += 1
                }
              }
              const result = await dispatchGoalCommand(work, body)
              if (result.ok === true) {
                if (existsSync(boardFile)) await rm(boardFile, { force: true })
                return send(res, 200, { ...result, backup, removedTodos, boardRemoved: existsSync(boardFile) === false })
              }
              return send(res, STATUS_OF_CODE[result.code] ?? 400, result)
            }
            const result = await dispatchGoalCommand(work, body)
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
  }, 'assistant: /dsh-assistant/api/goals routes')

  return work
}
