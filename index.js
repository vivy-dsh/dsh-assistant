/**
 * dsh-assistant —— 个人助手的宿主半身（E1：调度门面）。
 *
 * 这个插件持有个助手的领域状态与调度门面：页面、主会话工具、Superagent 执行链都
 * 只从 `assistantScheduler` 这一个服务读写安排，不各自去碰 DSH 的 schedule。底层用
 * 哪个调度实现由 `$DSH_HOME/assistant/config.json` 的 `adapter` 决定（`dsh` 默认，
 * `memory` 是假实现/降级档），调用方看不出区别——可替换性由 `tests/assistant-contract.test.mjs`
 * 对两个适配器跑同一组契约测试来证明。
 *
 * 冻结项（服务名、字段、槽位键、路由前缀）见 `docs/personal-assistant-contract.md`；
 * 本文件里的路由按契约 §8 只开 E1 需要的两条，E3/E4/E6 在这个插件里加 goals /
 * whispers / trace 时由同一维护者补注册。
 *
 * 到期事件是**宿主内轮询投影**（`AssistantScheduler.tick`），不是 DSH 回调：DSH 的
 * schedule 只把 prompt 投进会话，没有「到期」事件可订阅，要拿回调就得改上游。
 * @module dsh-assistant
 */

import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { internalAuthHeaders } from '../_shared/internal-auth.mjs'
import { AssistantScheduler, DEFAULT_POLL_MS } from './scheduler/scheduler.js'
import { createStore, StoreError } from './scheduler/store.js'
import { createDshAdapter } from './scheduler/adapters/dsh.js'
import { createMemoryAdapter } from './scheduler/adapters/memory.js'
import { DEFAULT_MISSED_WINDOW_HOURS, failure } from './scheduler/domain.js'
import { assistantSourceKind, createDispatcher } from './dispatch/index.js'
import { createInputsClient } from './dispatch/inputs.js'
import { resolveSessionId } from './dispatch/session.js'
import { registerAssistantTool } from './dispatch/tool.js'
import { createTrace, TRACE_SERVICE, unavailableTrace } from './trace/index.js'
import { createUpstream } from './trace/upstream.js'
// E4 goals：持久目标（工作）的宿主半身；注册块在 apply() 末尾，不碰上面的 E1/E3 段落。
import { registerAssistantWork } from './work/index.js'
// E5 whispers：悄悄话宿主半身（propose/accept/ignore + 幂等派工 + blocked）。
import { registerAssistantWhisper } from './whisper/index.js'
// DV-LIFE-001 待办：总体待办库（工作/生活共用一份，domain 打标）。
import { registerAssistantTodo } from './todo/index.js'
// DV-LIFE-002 持久化：长期反复看的事（记录 + routine 排期）。
import { registerAssistantPersist } from './persist/index.js'

/** Cordis 插件名。 */
export const name = 'dsh-assistant'

/** 宿主服务名（契约 §3 冻结）。 */
export const SERVICE = 'assistantScheduler'

/** 路由前缀（契约 §8 冻结）。 */
export const API_PREFIX = '/dsh-assistant/api'

/** POST 体上限，与 dsh-daily 同档。 */
const MAX_BYTES = 64 * 1024

/** 宿主内轮询的最小间隔：比一分钟更细的轮询对「到点提醒」没有意义，只是白烧 CPU。 */
const MIN_POLL_MS = 1_000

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
      // 超限后继续读完再拒：先 destroy 会让调用方收不到 413，只能看到一个断连。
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
 * 读本插件的配置（`$DSH_HOME/assistant/config.json`）。
 * 不存在就用默认值；写坏了一个字段就退回该项默认值，不让插件起不来。
 * @param {string} root `$DSH_HOME`。
 * @returns {{adapter: 'dsh'|'memory', pollMs: number, missedWindowHours: number, note?: string}}
 */
export function readConfig(root) {
  const defaults = { adapter: 'dsh', pollMs: DEFAULT_POLL_MS, missedWindowHours: DEFAULT_MISSED_WINDOW_HOURS }
  let raw
  try {
    raw = JSON.parse(readFileSync(join(root, 'assistant', 'config.json'), 'utf8'))
  } catch {
    return defaults
  }
  const adapter = raw?.adapter === 'memory' ? 'memory' : raw?.adapter === 'dsh' ? 'dsh' : defaults.adapter
  const pollMs = Number.isInteger(raw?.pollMs) && raw.pollMs >= MIN_POLL_MS ? raw.pollMs : defaults.pollMs
  const missedWindowHours = Number.isInteger(raw?.missedWindowHours) && raw.missedWindowHours >= 0
    ? raw.missedWindowHours : defaults.missedWindowHours
  return { adapter, pollMs, missedWindowHours }
}

/** 没有 DSH_HOME 时的降级门面：所有命令都是 dependency_missing，不让调用方炸。 */
export function unavailableScheduler(message) {
  const denied = async () => failure('dependency_missing', message)
  return {
    adapterKind: 'none',
    polling: false,
    get: denied,
    list: denied,
    upsert: denied,
    pause: denied,
    resume: denied,
    cancel: denied,
    remove: denied,
    runNow: denied,
    resolveDue: denied,
    subscribeDue: () => () => {},
    start: () => {},
    stop: () => {},
    tick: async () => [],
  }
}

/**
 * 装配调度门面（供 index 与测试共用）。
 * @param {{root: string, ctx: object, logger: object}} options
 * @returns {AssistantScheduler}
 */
export function createAssistantScheduler({ root, ctx, logger }) {
  const config = readConfig(root)
  mkdirSync(join(root, 'assistant'), { recursive: true })
  const store = createStore({ dir: join(root, 'assistant') })
  const log = (level, message) => (logger?.[level] ?? logger?.info ?? (() => {}))(message)
  const adapter = config.adapter === 'memory'
    ? createMemoryAdapter()
    : createDshAdapter({ getSchedule: () => ctx.get('schedule'), log })
  return new AssistantScheduler({
    store,
    adapter,
    pollMs: config.pollMs,
    missedWindowHours: config.missedWindowHours,
    log,
    canDispatch: () => true,
  })
}

/** 结果码 → HTTP 状态：调用方按 `ok`/`code` 分支，状态码只是给浏览器与日志看的。 */
const STATUS_OF_CODE = {
  invalid_input: 400,
  not_found: 404,
  version_conflict: 409,
  adapter_refused: 502,
  dependency_missing: 503,
}

/**
 * 挂上服务、路由与到期轮询。
 * @param {object} ctx Cordis 上下文。
 */
export function apply(ctx) {
  const logger = typeof ctx.logger === 'function' ? ctx.logger('assistant') : ctx.logger
  // 唯一的 logger→log 适配点：函数形状从这里往下传，模块内部再做形状归一兜底。
  const log = (level, message) => (logger?.[level] ?? logger?.info ?? (() => {}))(message)
  const root = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : null
  const scheduler = root === null
    ? unavailableScheduler('DSH_HOME 未设置，个人助手的调度存储没有落点')
    : createAssistantScheduler({ root, ctx, logger })
  if (root === null) logger?.warn?.(`assistant: ${'DSH_HOME 未设置'}，调度门面以 dependency_missing 提供服务`)

  ctx.provide(SERVICE, scheduler)

  // 到期事件 → 派工（source inbound）。提醒类不发事件（单路径），这里只收周期例行、
  // 自主安排，以及提醒在宽限内没拿到投递回执时的兜底事件。
  // 派工的唯一入站通道：本机受信输入（`POST /orchestrator/api/inputs`）。
  // `subjectId` 必填且必须等于本机 subject：读一次缓存起来，`subject_mismatch` 时作废重取。
  const webBase = () => {
    const port = ctx.get('webServer')?.port
    return typeof port === 'number' && Number.isInteger(port) && port > 0 ? `http://127.0.0.1:${port}` : undefined
  }
  let cachedSubjectId
  const readSubjectId = async () => {
    if (typeof cachedSubjectId === 'string' && cachedSubjectId !== '') return cachedSubjectId
    const base = webBase()
    if (base === undefined) return undefined
    const response = await fetch(`${base}/orchestrator/api/subject`, { headers: { 'x-orchestrator-request': '1', ...internalAuthHeaders() } })
    if (!response.ok) throw new Error(`GET /orchestrator/api/subject → HTTP ${response.status}`)
    const payload = await response.json()
    const id = payload?.subjectId ?? payload?.binding?.subjectId
    if (typeof id === 'string' && id !== '') cachedSubjectId = id
    return cachedSubjectId
  }
  const inputs = createInputsClient({
    getBase: webBase,
    getSubjectId: readSubjectId,
    log: (level, message) => logger?.[level]?.(message),
  })
  const dispatcher = createDispatcher({
    scheduler,
    inputs,
    log: (level, message) => logger?.[level]?.(message),
  })
  ctx.effect(() => {
    const unsubscribe = scheduler.subscribeDue(event => dispatcher.handle(event))
    scheduler.start()
    return () => {
      unsubscribe()
      scheduler.stop()
    }
  }, 'assistant: due polling + dispatch')

  ctx.inject(['orchestrator'], (scope) => {
    const orchestrator = scope.get('orchestrator')
    let unregister
    let context
    try {
      unregister = orchestrator.sources.register(assistantSourceKind)
      context = orchestrator.context(assistantSourceKind)
    } catch (error) {
      logger?.warn?.(`assistant: 注册 ${assistantSourceKind.kind} 源失败：${String(error?.message ?? error)}`)
      return
    }
    // 健康条目要让用户在源设置里看见「派工接没接通」，别只在日志里。
    const report = () => {
      try { dispatcher.report(context) } catch (error) { logger?.warn?.(`assistant: 上报源健康失败：${String(error)}`) }
    }
    report()
    const timer = setInterval(report, 60_000)
    timer.unref?.()
    // 用外层 ctx.effect：某些装配路径（测试的假 scope）没有 effect 方法，别让注册把它炸掉。
    ctx.effect(() => () => {
      clearInterval(timer)
      unregister()
    }, 'assistant: source lifecycle')
  }, 'assistant: source registration')

  const disposeTool = registerAssistantTool(ctx, scheduler)
  ctx.effect(() => () => disposeTool(), 'assistant: main session tool')

  // === E6 trace begin（只读追溯：assistantTrace 服务 + /api/trace 路由）===
  const trace = root === null
    ? unavailableTrace('DSH_HOME 未设置，追溯没有可查的记录')
    : createTrace({
      scheduler,
      work: () => ctx.get('assistantWork'),
      whisper: () => ctx.get('assistantWhisper'),
      upstream: createUpstream({
        // 端口在宿主起来后才定：每次现取，拿不到就是面板不可用（降级，不猜）。
        getBase: () => {
          const port = ctx.get('webServer')?.port
          return typeof port === 'number' && port > 0 ? `http://127.0.0.1:${port}` : undefined
        },
        log: (level, message) => logger?.[level]?.(message),
      }),
      log: (level, message) => logger?.[level]?.(message),
    })
  ctx.provide(TRACE_SERVICE, trace)

  ctx.inject(['webServer', 'connection'], (scope) => {
    const server = scope.get('webServer')
    if (typeof server?.register !== 'function') return
    const dispose = server.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: async (req, res) => {
        if (!allowedHost(req.headers.host)) return send(res, 403, { ok: false, code: 'invalid_input', message: '只接受本机访问' })
        if (req.method !== 'GET' && !sameOrigin(req)) return send(res, 403, { ok: false, code: 'invalid_input', message: '跨站请求被拒绝' })
        const connection = scope.get('connection')
        const rejection = typeof connection?.requestRejection === 'function' ? connection.requestRejection(req) : undefined
        if (rejection !== undefined && rejection !== null && rejection !== false) {
          return send(res, typeof rejection === 'number' ? rejection : 403, { ok: false, code: 'invalid_input', message: '会话未通过验证' })
        }
        if (root === null) return send(res, 503, { ok: false, code: 'dependency_missing', message: 'DSH_HOME 未设置' })

        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const route = url.pathname.slice(API_PREFIX.length)
        try {
          if (route === '/state' && req.method === 'GET') {
            const listed = await scheduler.list({})
            // E4：契约 §8 冻结 `/state` 要带 goals；服务没提供时按空数组，不伪造。
            const goalsService = ctx.get?.('assistantWork')
            const goals = goalsService === undefined ? { ok: true, items: [] } : await goalsService.list({})
            // E5：同一响应还要带 whispers；四页共用一次读全量。
            const whisperService = ctx.get?.('assistantWhisper')
            const whispers = whisperService === undefined ? { ok: true, items: [] } : await whisperService.list({})
            // DV-LIFE-001：总体待办（工作 + 生活共用一份库）。服务没提供时按空数组，不伪造。
            const todoService = ctx.get?.('assistantTodo')
            const todos = todoService === undefined ? { ok: true, items: [] } : await todoService.list({})
            // DV-LIFE-002：持久化（记录 + routine 排期）。
            const persistService = ctx.get?.('assistantPersist')
            const persists = persistService === undefined ? { ok: true, items: [] } : await persistService.list({})
            return send(res, 200, {
              ok: true,
              adapter: scheduler.adapterKind,
              schedules: listed.ok === true ? listed.items : [],
              goals: goals.ok === true ? goals.items : [],
              whispers: whispers.ok === true ? whispers.items : [],
              todos: todos.ok === true ? todos.items : [],
              persists: persists.ok === true ? persists.items : [],
              ...(listed.ok === true && goals.ok === true && whispers.ok === true && todos.ok === true && persists.ok === true
                ? {}
                : { problems: [listed, goals, whispers, todos, persists].filter(result => result.ok !== true) }),
            })
          }
          if (route === '/schedules' && req.method === 'GET') {
            const query = {
              ...(url.searchParams.get('status') === null ? {} : { status: url.searchParams.get('status') }),
              ...(url.searchParams.get('kind') === null ? {} : { kind: url.searchParams.get('kind') }),
              ...(url.searchParams.get('goalId') === null ? {} : { goalId: url.searchParams.get('goalId') }),
            }
            const listed = await scheduler.list(query)
            return send(res, listed.ok === true ? 200 : STATUS_OF_CODE[listed.code] ?? 400, listed)
          }
          if (route === '/schedules' && req.method === 'POST') {
            let body
            try {
              body = JSON.parse((await readBody(req)) || '{}')
            } catch (error) {
              const code = error?.code === 'too_large' ? 413 : 400
              return send(res, code, { ok: false, code: 'invalid_input', message: error?.code === 'too_large' ? '请求体超过 64 KB' : '请求体不是合法 JSON' })
            }
            // 页面创建不带会话：回落到用户可见主会话（规则见 dispatch/session.js）。
            // 找不到就明确 adapter_refused，不让底层 schedule 拿到一个不存在的会话。
            if (body?.action === 'upsert' && scheduler.adapterKind === 'dsh') {
              const resolved = resolveSessionId({
                agents: scope.get('agents'),
                explicit: body?.input?.adapter?.sessionId,
              })
              if (resolved.ok !== true) return send(res, 502, resolved)
              body.input = { ...(body.input ?? {}), adapter: { ...(body?.input?.adapter ?? {}), sessionId: resolved.id } }
            }
            const result = await dispatchCommand(scheduler, body)
            /* 手动运行：命令本身只校验并拼出事件（不写盘），真正的派工与结算走
               同一条到期链路。所以这里替调度器把事件交给派工器，等队列排空后再
               读一次——回给页面的是「投递之后」的投影，不是「已提交」的猜测。
               版本没变说明结算没发生（被别的改动抢先），回 409 而不是假成功。 */
            if (body?.action === 'runNow' && result.ok === true) {
              dispatcher.handle(result.event)
              await dispatcher.drain()
              const after = await scheduler.get(result.event.id)
              if (after.ok !== true) return send(res, STATUS_OF_CODE[after.code] ?? 404, after)
              if (after.item.version === result.event.version) {
                return send(res, STATUS_OF_CODE.version_conflict, {
                  ok: false,
                  code: 'version_conflict',
                  message: `这条安排在你点之前被改过（版本仍是 ${after.item.version}），这次没跑；刷新后再试`,
                })
              }
              return send(res, 200, { ok: true, item: after.item })
            }
            return send(res, result.ok === true ? 200 : STATUS_OF_CODE[result.code] ?? 400, result)
          }
          // 追溯只读：只开 GET，动作一律拒（恢复操作走既有入口，不在追溯里造）。
          if (route === '/trace') {
            if (req.method !== 'GET') return send(res, 405, { ok: false, code: 'invalid_input', message: '追溯只读，只接受 GET' })
            const type = url.searchParams.get('type')
            const id = url.searchParams.get('id')
            if (type === null && id === null) return send(res, 200, await trace.describe())
            const result = await trace.query({ type, id })
            return send(res, result.ok === true ? 200 : STATUS_OF_CODE[result.code] ?? 400, result)
          }
          return send(res, 404, { ok: false, code: 'not_found', message: '未知操作' })
        } catch (error) {
          const store = error instanceof StoreError
          return send(res, store ? 503 : 500, {
            ok: false,
            code: store ? 'dependency_missing' : 'invalid_input',
            message: store ? error.message : `内部错误：${error?.message ?? String(error)}`,
          })
        }
      },
    })
    return () => { dispose() }
  }, 'assistant: /dsh-assistant/api routes')

  // ─────────────────────────────────────────────────────────────────────────
  // 后续 E4/E5/E6 的注册块追加在这里（各自 `ctx.provide` + 路由段），
  // 用 `// === <owner> begin` / `// === <owner> end` 包起来；不要改上面的段落。
  // 当前段落归属：E1（scheduler / 装配 / 两条路由）属 host-orchestration。
  // ─────────────────────────────────────────────────────────────────────────

  // === E4 goals begin（assistantWork 服务 + /api/goals + assistant_goal 工具 + 结果回写）===
  registerAssistantWork(ctx, {
    root,
    log,
    scheduler,
    config: root === null ? undefined : readConfig(root),
  })
  // === E4 goals end ===

  // === E5 whispers begin（assistantWhisper 服务 + /api/whispers + 发现轮询 + 派工/Evolution）===
  registerAssistantWhisper(ctx, {
    root,
    log,
    inputs,
    config: root === null ? undefined : readConfig(root),
  })
  // === E5 whispers end ===

  // === DV-LIFE-001 todo begin（assistantTodo 服务 + /api/todos + assistant_todo 工具）===
  registerAssistantTodo(ctx, { root, log })
  // === DV-LIFE-001 todo end ===

  // === DV-LIFE-002 persist begin（assistantPersist 服务 + /api/persists + assistant_persist 工具）===
  registerAssistantPersist(ctx, { root, log })
  // === DV-LIFE-002 persist end ===
}



/** POST 体 → 门面命令。 */
export async function dispatchCommand(scheduler, body) {
  const action = body?.action
  switch (action) {
    case 'upsert': return scheduler.upsert(body.input ?? {})
    case 'pause': return scheduler.pause({ id: body.id, expectedVersion: body.expectedVersion })
    case 'resume': return scheduler.resume({ id: body.id, expectedVersion: body.expectedVersion, ...(body.at === undefined ? {} : { at: body.at }) })
    case 'cancel': return scheduler.cancel({ id: body.id, expectedVersion: body.expectedVersion })
    case 'remove': return scheduler.remove({ id: body.id, expectedVersion: body.expectedVersion })
    case 'runNow': return scheduler.runNow({ id: body.id, expectedVersion: body.expectedVersion })
    case 'resolveDue': return scheduler.resolveDue(body.slot)
    default: return failure('invalid_input', 'action 必须是 upsert / pause / resume / cancel / remove / runNow / resolveDue')
  }
}






