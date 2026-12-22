/**
 * 追溯的读侧：只读地读 Superagent 面板 API（`/orchestrator/api/*`）。
 *
 * 面板路由的护栏是「回环 Host + `x-orchestrator-request: 1`」，不要求浏览器 Cookie
 * （`superagent/src/app/http.ts` 的 `sameOrigin`），所以宿主机内可以自己发 GET 读。
 *
 * 这里**只发 GET**：追溯不许改任何数据，重试按钮由页面走既有的
 * `POST /orchestrator/api/tickets/:id/retry`，不在这里造第二套恢复操作。
 * @module dsh-assistant/trace/upstream
 */

import { internalAuthHeaders } from '../../_shared/internal-auth.mjs'

/** 面板查询失败的原因码（喂给 `missing`）。 */
export const PANEL_UNAVAILABLE = 'orchestrator:panel'

/**
 * 建上游只读客户端。
 * @param {{getBase: () => string|undefined, fetchImpl?: Function, timeoutMs?: number, log?: Function}} options
 *   `getBase` 每次现取（宿主端口可能在启动后才定）；`fetchImpl` 给测试注入。
 * @returns {object} `{available, ticket, decisions, ticketByTrigger}`
 */
export function createUpstream(options) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 3_000
  const log = options.log ?? (() => {})

  const request = async (path) => {
    const base = options.getBase()
    if (typeof base !== 'string' || base === '') return { ok: false, reason: PANEL_UNAVAILABLE, message: '宿主没有可用的面板地址' }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    try {
      const response = await fetchImpl(`${base}/orchestrator/api/${path}`, {
        method: 'GET',
        headers: { 'x-orchestrator-request': '1', accept: 'application/json', ...internalAuthHeaders() },
        signal: controller.signal,
      })
      if (response.status === 404) return { ok: false, reason: 'not_found', message: 'Superagent 没有这条记录' }
      if (!response.ok) {
        return { ok: false, reason: PANEL_UNAVAILABLE, message: `面板 API 回 ${response.status}` }
      }
      return { ok: true, value: await response.json() }
    } catch (error) {
      const code = error?.name === 'AbortError' ? 'timeout' : (error?.cause?.code ?? error?.code ?? 'error')
      log('warn', `assistant: 读面板 API 失败（${code}）：${String(error?.message ?? error)}`)
      return { ok: false, reason: PANEL_UNAVAILABLE, message: String(code) }
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    /** 面板能不能读（只用来在页面里说清楚「追溯暂时不可用」）。 */
    get available() {
      return typeof options.getBase() === 'string' && options.getBase() !== ''
    },
    /** 一张工单的详情（含 decision / assignments / inputs / channels / stage）。 */
    ticket(id) {
      return request(`tickets/${encodeURIComponent(id)}`)
    },
    /** 决策列表（`triggerIds[]` 与 `ticketId` 在里面，用来把 trigger 对到工单）。 */
    async decisions(limit = 200) {
      const result = await request(`decisions?offset=0&limit=${limit}`)
      if (result.ok !== true) return result
      const items = Array.isArray(result.value?.items) ? result.value.items : Array.isArray(result.value) ? result.value : []
      return { ok: true, value: items }
    },
    /**
     * 用触发 ID 反查工单：面板决策列表里每一项都带 `triggerIds[]` 与 `ticketId`。
     * @param {string} triggerId 触发 ID。
     * @returns {Promise<{ok: boolean, ticketId?: string, decision?: object, reason?: string, message?: string}>}
     */
    async ticketByTrigger(triggerId) {
      const listed = await this.decisions()
      if (listed.ok !== true) return listed
      const hit = listed.value.find(item => Array.isArray(item.triggerIds) && item.triggerIds.includes(triggerId))
      if (hit === undefined) return { ok: false, reason: 'not_found', message: '没有包含这个触发的决策' }
      const ticketId = typeof hit.ticketId === 'string' ? hit.ticketId : undefined
      return { ok: true, ...(ticketId === undefined ? {} : { ticketId }), decision: hit }
    },
  }
}
