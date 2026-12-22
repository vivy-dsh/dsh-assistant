/**
 * 派工的唯一入站通道：本机受信输入（`POST /orchestrator/api/inputs`）。
 *
 * 为什么不用 `context.receive`（契约 §1 冻结理由，2026-11-25 E7 实测）：`receive` 送进
 * `source:'assistant'` 的 Trigger 在 Policy 里走 `machineGate`——该来源没登记在
 * `settings.sources`、actor 不是列名 bot → 判 `not_human` → `ignore` → **永远不会有工单**。
 * `local` 是本机受信来源（`trusted:true`），Policy 直接放行；人与机器的区别由 `layer`/`human`
 * 承担（日程提醒与 Evolution 提交任务走的也是这条同路）。
 *
 * 这条路径的语义是「用户本人授权助手发起」，所以 `provenance.actor`/`note` 必须写清楚是谁发的，
 * 不能让宿主以为这是用户自己说的话。
 * @module dsh-assistant/dispatch/inputs
 */

import { internalAuthHeaders } from '../../_shared/internal-auth.mjs'

/** 受信来源 ID（Superagent 既有来源，`trusted:true`）。 */
export const LOCAL_SOURCE = 'local'

/** 本机输入的提交路径。 */
export const INPUTS_PATH = '/orchestrator/api/inputs'

/** 取当前 subject 的只读路径（`subjectId` 必填，且必须等于本机 subject）。 */
export const SUBJECT_PATH = '/orchestrator/api/subject'

/** 助手发起的活用 `person`（`human` 省略时等于 `layer === 'person'`；这里显式写 true）。 */
export const ASSISTANT_LAYER = 'person'

/** 请求体上限 128 KiB；派工只发一段 instruction，给个保守的天花板。 */
export const MAX_INPUT_TEXT = 100_000

/** `dedupeKey` / `externalEventId` 上限 200。 */
export const MAX_DEDUPE_KEY = 200

const text = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)

/**
 * HTTP 失败 → 冻结错误码。
 *
 * 400 的三种码是宿主对**我们自己**的拒绝（来源没信任、subject 对不上、请求不合法），
 * 记成 `adapter_refused` 并把原文留在 message；5xx/网络/没端口算依赖不可用。
 * @param {number} status HTTP 状态。
 * @param {object|null} payload 响应体。
 * @returns {{code: string, reason: string}}
 */
export function classifyInputFailure(status, payload) {
  const raw = typeof payload?.code === 'string' ? payload.code : (typeof payload?.error === 'string' ? payload.error : undefined)
  const message = text(payload?.message) ?? text(payload?.error) ?? `HTTP ${status}`
  if (raw === 'source_not_trusted' || raw === 'subject_mismatch' || raw === 'invalid') {
    return { code: 'adapter_refused', reason: `adapter_refused:${raw}`, message }
  }
  if (status === 0) return { code: 'dependency_missing', reason: 'orchestrator_unavailable', message }
  if (status >= 500) return { code: 'dependency_missing', reason: 'orchestrator_unavailable', message }
  return { code: 'adapter_refused', reason: `adapter_refused:${raw ?? `http_${status}`}`, message }
}

/**
 * 建「本机受信输入」客户端。
 *
 * 只做一件事：把一段 instruction 变成宿主的 Trigger，并拿回**宿主派生**的 `triggerId`
 * （`key('input','local',dedupeKey)`，跨重启稳定）。不缓存回执：去重由宿主判 `duplicate`。
 * @param {{getBase: () => string|undefined, getSubjectId?: () => Promise<string|undefined>, fetchImpl?: Function, log?: Function, timeoutMs?: number}} options 依赖。
 * @returns {{submit: Function, available: Function}} 客户端。
 */
export function createInputsClient(options) {
  const log = options.log ?? (() => {})
  const timeoutMs = options.timeoutMs ?? 8_000
  const fetchImpl = () => (typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch)

  const base = () => {
    const value = typeof options.getBase === 'function' ? options.getBase() : options.getBase
    return typeof value === 'string' && value !== '' ? value.replace(/\/$/, '') : undefined
  }

  const subjectId = async () => {
    if (typeof options.getSubjectId === 'function') {
      try { return await options.getSubjectId() } catch (error) {
        log('warn', `assistant: 读 subject 失败：${String(error?.message ?? error)}`)
        return undefined
      }
    }
    return undefined
  }

  return {
    /** 有没有 HTTP 通道（端口起来了、有 fetch）。 */
    available: () => base() !== undefined && typeof fetchImpl() === 'function',

    /**
     * 提交一条本机受信输入。
     * @param {{dedupeKey: string, text: string, externalEventId?: string, actor?: string, note?: string}} input 提交内容。
     * @returns {Promise<{ok: true, triggerId: string, outcome: 'stored'|'duplicate'} | {ok: false, code: string, reason: string, message: string, status: number}>}
     */
    async submit(input) {
      const dedupeKey = text(input?.dedupeKey)
      const body = text(input?.text)
      if (dedupeKey === undefined || dedupeKey.length > MAX_DEDUPE_KEY) {
        return { ok: false, code: 'invalid_input', reason: 'invalid_dedupe_key', message: `dedupeKey 必须是非空字符串且不超过 ${MAX_DEDUPE_KEY} 字`, status: 0 }
      }
      if (body === undefined) {
        return { ok: false, code: 'invalid_input', reason: 'empty_instruction', message: '派工文本不能为空（不拿标题顶替用户的话）', status: 0 }
      }
      // text 有上限；instruction 本身已在调度器侧限长，这里只兜底截断，不改用户原话的语义。
      const payloadText = body.length > MAX_INPUT_TEXT ? body.slice(0, MAX_INPUT_TEXT) : body
      const origin = base()
      if (origin === undefined) {
        return { ok: false, code: 'dependency_missing', reason: 'orchestrator_unavailable', message: '宿主 webServer 还没有端口，派工发不出去', status: 0 }
      }
      const subject = await subjectId()
      if (subject === undefined) {
        return { ok: false, code: 'dependency_missing', reason: 'orchestrator_unavailable', message: '读不到本机 subject，派工可能被宿主判 subject_mismatch', status: 0 }
      }
      const payload = {
        subjectId: subject,
        sourceId: LOCAL_SOURCE,
        externalEventId: input?.externalEventId ?? dedupeKey,
        dedupeKey,
        layer: ASSISTANT_LAYER,
        human: true,
        payload: { text: payloadText },
        provenance: {
          actor: text(input?.actor) ?? 'assistant',
          note: text(input?.note) ?? 'personal-assistant',
        },
      }
      const doFetch = fetchImpl()
      if (typeof doFetch !== 'function') {
        return { ok: false, code: 'dependency_missing', reason: 'orchestrator_unavailable', message: '没有可用的 fetch', status: 0 }
      }
      let response
      try {
        response = await doFetch(`${origin}${INPUTS_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1', accept: 'application/json', ...internalAuthHeaders() },
          body: JSON.stringify(payload),
          signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
        })
      } catch (error) {
        return { ok: false, code: 'dependency_missing', reason: 'orchestrator_unavailable', message: `POST ${INPUTS_PATH} 失败：${String(error?.message ?? error)}`, status: 0 }
      }
      let parsed = null
      try { parsed = await response.json() } catch { parsed = null }
      const triggerId = text(parsed?.triggerId)
      if (response.ok !== true || triggerId === undefined) {
        const failed = classifyInputFailure(Number(response.status) || 0, parsed)
        log('warn', `assistant: 派工被拒（${response.status} ${failed.reason}）：${failed.message}`)
        return { ok: false, ...failed, status: Number(response.status) || 0 }
      }
      return { ok: true, triggerId, outcome: parsed?.outcome === 'duplicate' ? 'duplicate' : 'stored' }
    },
  }
}
