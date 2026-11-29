/**
 * dsh-assistant 悄悄话的装配：`assistantWhisper` 服务、`/dsh-assistant/api/whispers`
 * 路由、发现轮询与派工/Evolution 适配。
 *
 * 页面（`dsh-daily` 的悄悄话页）只依赖契约 §6/§8：GET 拿倒序消息流，POST 发
 * `{action, id, idempotencyKey, scope?}`。这里不碰 evolution 源码，只调它已有的
 * `/dsh-evolution/api/dream*` 路由。
 * @module dsh-assistant/whisper
 */

import { join } from 'node:path'
import { createStore, StoreError } from '../scheduler/store.js'
import { failure } from '../scheduler/domain.js'
import { mainSessionId } from '../dispatch/session.js'
import { AssistantWhisper } from './whispers.js'

/** 契约 §3 冻结的服务名。 */
export const SERVICE = 'assistantWhisper'

/** 契约 §8 冻结的悄悄话路由。 */
export const WHISPERS_PATH = '/dsh-assistant/api/whispers'

const MAX_BYTES = 64 * 1024

const STATUS_OF_CODE = {
  invalid_input: 400,
  not_found: 404,
  blocked: 409,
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
 * 建一个悄悄话服务。
 * @param {{root: string, logger?: Function, readDecisions?: Function, receive?: Function,
 *   evolution?: object, sessionId?: Function, available?: object,
 *   pollMs?: number, now?: () => number}} options
 * @returns {AssistantWhisper}
 */
export function createAssistantWhisper(options) {
  const store = createStore({ dir: join(options.root, 'assistant'), file: 'whispers.json' })
  const ignoredStore = createStore({ dir: join(options.root, 'assistant'), file: 'whisper-ignored.json' })
  return new AssistantWhisper({
    store,
    ignoredStore,
    now: options.now,
    readDecisions: options.readDecisions,
    // 主路径（本机受信输入）与兜底（旧 receive）都要往下传：少一个就会静默退回 receive。
    dispatch: options.dispatch,
    receive: options.receive,
    evolution: options.evolution,
    sessionId: options.sessionId,
    available: options.available,
    pollMs: options.pollMs,
    log: options.log ?? options.logger,
  })
}

/** 没有 DSH_HOME 时的降级门面：不假装空库、不悄悄丢写。 */
export function unavailableWhisper(message) {
  const denied = async () => failure('dependency_missing', message)
  return {
    available: false,
    list: denied,
    get: denied,
    propose: denied,
    accept: denied,
    ignore: denied,
    reconcile: denied,
    start() {},
    stop() {},
    get polling() {
      return false
    },
  }
}

/**
 * POST 体 → 悄悄话命令。顶层字段优先，`input.*` 兼容回退（与目标路由同一约定）。
 * @param {object} service 悄悄话服务。
 * @param {object} body `{action,id?,idempotencyKey?,scope?,input?,…}`。
 * @returns {Promise<object>}
 */
export async function dispatchWhisperCommand(service, body) {
  const action = body?.action
  const input = body?.input === undefined ? {} : body.input
  const pick = field => (body?.[field] !== undefined ? body[field] : input?.[field])
  const id = body?.id ?? input?.id
  const idempotencyKey = body?.idempotencyKey ?? input?.idempotencyKey
  switch (action) {
    case 'propose':
      return service.propose({
        kind: pick('kind'),
        title: pick('title'),
        body: pick('body'),
        evidence: pick('evidence'),
        // 外层的 action 是信封动作名（'propose'），不是悄悄话的 action；只认 input.action。
        action: input?.action,
        dedupeKey: pick('dedupeKey'),
      })
    case 'accept':
      return service.accept({ id, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) })
    case 'ignore':
      return service.ignore({
        id,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        ...(body?.scope === undefined && input?.scope === undefined ? {} : { scope: pick('scope') }),
        ...(pick('reason') === undefined ? {} : { reason: pick('reason') }),
      })
    default:
      return failure('invalid_input', 'action 必须是 accept / ignore / propose')
  }
}

/**
 * 装配 E5 的宿主面：服务、路由、发现轮询、Orchestrator/Evolution 适配。
 * @param {object} ctx Cordis 上下文。
 * @param {{root: string|null, logger?: Function, config?: object}} options
 * @returns {object} 悄悄话服务。
 */
export function registerAssistantWhisper(ctx, options) {
  const { root, log, config } = options

  const webPort = () => {
    const port = ctx.get?.('webServer')?.port
    return typeof port === 'number' && Number.isInteger(port) && port > 0 ? port : undefined
  }

  const readDecisions = async () => {
    const port = webPort()
    if (port === undefined) throw Object.assign(new Error('宿主 webServer 还没有端口，读不到决策'), { code: 'dependency_missing' })
    const response = await fetch(`http://127.0.0.1:${port}/orchestrator/api/decisions?limit=50`, {
      headers: { 'x-orchestrator-request': '1' },
    })
    if (!response.ok) {
      throw Object.assign(new Error(`GET /orchestrator/api/decisions → HTTP ${response.status}`), { code: 'dependency_missing' })
    }
    const payload = await response.json()
    return Array.isArray(payload?.items) ? payload.items : []
  }

  const orchestrator = () => {
    const service = ctx.get?.('orchestrator')
    return service !== undefined && service !== null && typeof service.context === 'function' ? service : undefined
  }

  /**
   * 主路径：本机受信输入（`POST /orchestrator/api/inputs`）。
   *
   * 不用 `context.receive`：`source:'assistant'` 在 Policy 里判 `not_human` → `ignore`，
   * **不会产生工单**（契约 §1，2026-11-25 E7 实测）。装配里没有客户端时返回 undefined，
   * 服务退回旧 `receive`（只在单测/旧装配里出现）。
   * @returns {object|undefined}
   */
  const dispatch = options.inputs !== undefined && typeof options.inputs.submit === 'function'
    ? async (input) => {
      // 通道没起来时不发半条请求：按「不可用」返回，服务自己走兜底（receive）。
      if (typeof options.inputs.available === 'function' && options.inputs.available() !== true) {
        return { ok: false, code: 'dependency_missing', reason: 'orchestrator_unavailable', message: '宿主 webServer 还没有端口，派工发不出去', status: 0 }
      }
      return options.inputs.submit(input)
    }
    : undefined

  /**
   * 兜底：旧装配面（只在通道不可用时才用）。
   *
   * `context.receive` 送进 `source:'assistant'` 的 Trigger 在 Policy 里判 `not_human` →
   * `ignore`，**不会产生工单**（契约 §1）。所以它只在 HTTP 通道断掉时兜底，主路径不用。
   * @param {object} trigger 旧触发形状。
   * @returns {Promise<string>} 回执。
   */
  const receive = async (trigger) => {
    const service = orchestrator()
    if (service === undefined) throw Object.assign(new Error('宿主没有 orchestrator 服务'), { code: 'dependency_missing:orchestrator' })
    const scoped = service.context({ kind: 'assistant', health: ['assistant-report'] })
    if (typeof scoped?.receive !== 'function') {
      throw Object.assign(new Error('orchestrator 装配面没有 receive'), { code: 'dependency_missing:orchestrator' })
    }
    return scoped.receive(trigger)
  }

  const evolution = {
    refine: async ({ instructions, sessionId, whisperId, evidence }) => {
      const port = webPort()
      if (port === undefined) throw Object.assign(new Error('宿主 webServer 还没有端口'), { code: 'evolution_unavailable' })
      const body = {
        instructions,
        ...(sessionId === undefined ? { crossSession: true } : { sessionId }),
        metadata: { whisperId, evidence },
      }
      const response = await fetch(`http://127.0.0.1:${port}/dsh-evolution/api/dream/refine`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok || payload?.ok === false) {
        throw Object.assign(new Error(`POST /dsh-evolution/api/dream/refine → ${response.status}`), { code: 'evolution_unavailable' })
      }
      return { requestId: payload?.id ?? payload?.requestId, candidateId: payload?.candidateId }
    },
    status: async () => {
      const port = webPort()
      if (port === undefined) throw Object.assign(new Error('宿主 webServer 还没有端口'), { code: 'evolution_unavailable' })
      const response = await fetch(`http://127.0.0.1:${port}/dsh-evolution/api/dream`)
      if (!response.ok) throw Object.assign(new Error(`GET /dsh-evolution/api/dream → HTTP ${response.status}`), { code: 'evolution_unavailable' })
      return response.json()
    },
  }

  const available = {
    orchestrator: () => orchestrator() !== undefined,
    // 进化接口不能只看端口：真发一次只读请求，失败就当依赖没恢复。
    evolution: async () => {
      try {
        await evolution.status()
        return true
      } catch {
        return false
      }
    },
    gmail: () => {
      const service = orchestrator()
      if (typeof service?.sources !== 'function') return false
      try {
        return service.sources().some(source => source?.id === 'gmail' || source?.kind === 'gmail')
      } catch {
        return false
      }
    },
  }

  const service = root === null || root === undefined
    ? unavailableWhisper('DSH_HOME 未设置，悄悄话没有落点')
    : createAssistantWhisper({
        root,
        log,
        readDecisions,
        // 宿主注入的时钟必须透传：装配时丢掉它，服务只能退回真实 Date.now，
        // 同一毫秒内建的几条悄悄话 createdAt 就全相同，倒序退化成按随机 id 排。
        now: options.now,
        // 主路径：本机受信输入；没有客户端时才退回旧 receive。
    ...(dispatch === undefined ? {} : { dispatch }),
    receive,

        evolution,
        sessionId: () => mainSessionId(ctx.get?.('agents')),
        available,
        pollMs: config?.whisperPollMs ?? config?.pollMs,
      })

  ctx.provide(SERVICE, service)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      service.start()
      return () => service.stop()
    }, 'assistant: whisper discovery polling')
  } else {
    service.start()
  }

  ctx.inject(['webServer', 'connection'], (scope) => {
    const server = scope.get('webServer')
    if (typeof server?.register !== 'function') return undefined
    const connection = scope.get('connection')
    const dispose = server.register({
      kind: 'prefix',
      path: WHISPERS_PATH,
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
          return send(res, 503, { ok: false, code: 'dependency_missing', message: 'DSH_HOME 未设置，悄悄话没有落点' })
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname !== WHISPERS_PATH && url.pathname !== `${WHISPERS_PATH}/`) {
          return send(res, 404, { ok: false, code: 'not_found', message: '没有这个接口' })
        }
        try {
          if (req.method === 'GET') {
            const status = url.searchParams.get('status') ?? undefined
            const kind = url.searchParams.get('kind') ?? undefined
            const listed = await service.list({
              ...(status === undefined ? {} : { status }),
              ...(kind === undefined ? {} : { kind }),
            })
            return send(res, listed.ok === true ? 200 : STATUS_OF_CODE[listed.code] ?? 400,
              listed.ok === true ? { ok: true, whispers: listed.items } : listed)
          }
          if (req.method === 'POST') {
            let body
            try {
              const raw = await readBody(req)
              body = raw === '' ? {} : JSON.parse(raw)
            } catch (error) {
              return send(res, 400, { ok: false, code: 'invalid_input', message: `请求体不是 JSON：${error?.message ?? String(error)}` })
            }
            const result = await dispatchWhisperCommand(service, body)
            return send(res, result.ok === true ? 200 : STATUS_OF_CODE[result.code] ?? 400, result)
          }
          return send(res, 405, { ok: false, code: 'invalid_input', message: '悄悄话只接受 GET / POST' })
        } catch (error) {
          if (error instanceof StoreError) {
            return send(res, 503, { ok: false, code: 'dependency_missing', message: error.message })
          }
          return send(res, 500, { ok: false, code: 'invalid_input', message: `悄悄话内部错误：${error?.message ?? String(error)}` })
        }
      },
    })
    return () => { dispose() }
  }, 'assistant: /dsh-assistant/api/whispers route')

  return service
}

