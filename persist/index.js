/**
 * dsh-assistant 持久化的装配：`assistantPersist` 服务、`/dsh-assistant/api/persists`
 * 路由与主会话工具 `assistant_persist`。
 *
 * 落点 `$DSH_HOME/assistant/persists.json`，存储复用 `scheduler/store.js`。
 * active 的记录会经 `armSchedule` 排 routine（`scheduleId` / `nextWakeAt` 有值）；暂停或收起时停掉 / 撤掉底层安排。
 *
 * GET 查询参数：`domain`、`goalId`、`status`（逗号分隔）、`limit`。
 * POST 信封与契约 §8 同款：`{action, id?, expectedVersion?, input?}`。
 * @module dsh-assistant/persist
 */

import { join } from 'node:path'

import { failure } from '../scheduler/domain.js'
import { resolveSessionId as resolveMainSessionId } from '../dispatch/session.js'
import { createStore, StoreError } from '../scheduler/store.js'
import { AssistantPersist } from './items.js'
import { bindAssistantPersistTool } from './tool.js'

/** 服务名。 */
export const SERVICE = 'assistantPersist'

/** 路由。 */
export const PERSISTS_PATH = '/dsh-assistant/api/persists'

/** POST 体上限。 */
const MAX_BYTES = 64 * 1024

/** 错误码 → HTTP 状态。 */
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

/** 读请求体；测试里的假请求按空 body 处理。 */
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

/** 逗号分隔查询参数 → 数组。 */
function listOf(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  return value.split(',').map(item => item.trim()).filter(item => item !== '')
}

/**
 * 建一个持久化服务实例。
 * @param {{root: string, logger?: Function, now?: () => number}} options
 * @returns {AssistantPersist}
 */
export function createAssistantPersist(options) {
  const store = createStore({ dir: join(options.root, 'assistant'), file: 'persists.json' })
  return new AssistantPersist({
    store,
    now: options.now,
    log: options.log ?? options.logger,
    getScheduler: options.getScheduler,
    resolveSessionId: options.resolveSessionId,
  })
}

/**
 * 没有 DSH_HOME 时的降级门面。
 * @param {string} message 原因。
 * @returns {object}
 */
export function unavailablePersist(message) {
  const denied = async () => failure('dependency_missing', message)
  return {
    available: false,
    list: denied,
    get: denied,
    upsert: denied,
    pause: denied,
    resume: denied,
    close: denied,
  }
}

/**
 * 把 POST 信封映射成命令。
 * @param {object} persist 持久化服务。
 * @param {object} body `{action,id?,expectedVersion?,input?}`。
 * @returns {Promise<object>}
 */
export async function dispatchPersistCommand(persist, body) {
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
    case 'add': return persist.upsert(input)
    case 'update': return persist.upsert({ ...base, ...picked(['title', 'instruction', 'policy', 'cadence', 'nextWakeAt']) })
    case 'pause': return persist.pause(base)
    case 'resume': return persist.resume(base)
    case 'close': return persist.close(base)
    default: {
      const query = picked(['domain', 'goalId', 'limit'])
      const statuses = listOf(body?.status)
      if (statuses !== undefined) query.status = statuses
      return persist.list(query)
    }
  }
}

/**
 * 装配持久化的全部宿主面。
 * @param {object} ctx Cordis 上下文。
 * @param {{root: string|null, log?: Function, logger?: Function, now?: () => number}} options
 * @returns {object}
 */
export function registerAssistantPersist(ctx, options) {
  const { root, log } = options
  const persist = root === null || root === undefined
    ? unavailablePersist('DSH_HOME 未设置，持久化没有落点')
    : createAssistantPersist({
      root, log, logger: options.logger, now: options.now,
      /* 惰性取：装配顺序无关；测试可直接传替身。 */
      getScheduler: options.getScheduler ?? (() => ctx.get?.('assistantScheduler')),
      resolveSessionId: options.resolveSessionId ?? (() => {
        const resolved = resolveMainSessionId({ agents: ctx.get?.('agents') })
        return resolved.ok === true ? resolved.id : undefined
      }),
    })

  ctx.provide(SERVICE, persist)

  ctx.inject(['agents'], (scope) => {
    if (typeof scope.effect !== 'function') {
      const registration = bindAssistantPersistTool({ ctx: scope, agents: scope.get?.('agents'), persist })
      return () => registration.dispose()
    }
    scope.effect(() => {
      const registration = bindAssistantPersistTool({ ctx: scope, agents: scope.get('agents'), persist })
      return () => registration.dispose()
    }, 'assistant: Superagent main persist tool')
  })

  ctx.inject(['webServer', 'connection'], (scope) => {
    const server = scope.get('webServer')
    if (typeof server?.register !== 'function') return undefined
    const connection = scope.get('connection')
    const dispose = server.register({
      kind: 'prefix',
      path: PERSISTS_PATH,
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
          return send(res, 503, { ok: false, code: 'dependency_missing', message: 'DSH_HOME 未设置，持久化没有落点' })
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname !== PERSISTS_PATH && url.pathname !== `${PERSISTS_PATH}/`) {
          return send(res, 404, { ok: false, code: 'not_found', message: '没有这个接口' })
        }
        try {
          if (req.method === 'GET') {
            const query = {}
            const domain = url.searchParams.get('domain')
            const goalId = url.searchParams.get('goalId')
            const status = listOf(url.searchParams.get('status') ?? '')
            const limit = url.searchParams.get('limit')
            if (domain !== null) query.domain = domain
            if (goalId !== null) query.goalId = goalId
            if (status !== undefined) query.status = status
            if (limit !== null) query.limit = Number(limit)
            const listed = await persist.list(query)
            return send(res, listed.ok === true ? 200 : STATUS_OF_CODE[listed.code] ?? 400,
              listed.ok === true ? { ok: true, persists: listed.items } : listed)
          }
          if (req.method === 'POST') {
            let body
            try {
              const raw = await readBody(req)
              body = raw === '' ? {} : JSON.parse(raw)
            } catch (error) {
              return send(res, 400, { ok: false, code: 'invalid_input', message: `请求体不是 JSON：${error?.message ?? String(error)}` })
            }
            const result = await dispatchPersistCommand(persist, body)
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
  }, 'assistant: /dsh-assistant/api/persists routes')

  return persist
}
