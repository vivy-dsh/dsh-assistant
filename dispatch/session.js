/**
 * 会话归属：DSH 的 `schedule` 必须绑一个会话才能投递，所以「这条安排属于谁」不能猜。
 *
 * 规则（E3 冻结）：
 * 1. 调用方显式给了 `adapter.sessionId` → 用它（工具调用、页面高级用法）；
 * 2. 主会话工具调用 → 用**调用方会话**；
 * 3. 页面 POST 创建 → 用**用户可见主会话**（`agents.list()` 里 `orchestrator-` 前缀且没有
 *    `header.parentSession` 的那一个，即 Superagent 主会话，子代理/委派会话不算）；
 * 4. 都找不到 → `adapter_refused` 并说明原因，**不落一个悬空 sessionId**。
 * @module dsh-assistant/dispatch/session
 */

import { failure, success } from '../scheduler/domain.js'

/** Superagent 主会话 id 前缀（同 `plugins/dsh-connectors/google-mail-tools.js:59` 的判断）。 */
export const MAIN_SESSION_PREFIX = 'orchestrator-'

/**
 * 判断一个会话是不是用户可见主会话。
 * @param {{id?: string, header?: {parentSession?: unknown}}} session 会话对象。
 * @returns {boolean}
 */
export function isMainSession(session) {
  if (typeof session?.id !== 'string' || !session.id.startsWith(MAIN_SESSION_PREFIX)) return false
  return session.header?.parentSession === undefined || session.header?.parentSession === null || session.header?.parentSession === ''
}

/**
 * 从 `agents` 服务里找主会话 id。
 * @param {{list?: () => {session?: {id?: string, header?: {parentSession?: unknown}}}[]}} agents `ctx.get('agents')`。
 * @returns {string | undefined}
 */
export function mainSessionId(agents) {
  if (typeof agents?.list !== 'function') return undefined
  for (const agent of agents.list() ?? []) {
    if (isMainSession(agent?.session)) return agent.session.id
  }
  return undefined
}

/**
 * 解析一条安排要绑的会话。
 * @param {{agents?: object, caller?: string, explicit?: string}} input 服务、调用方会话、显式指定。
 * @returns {{ok: true, id: string, source: 'explicit'|'caller'|'main'} | {ok: false, code: 'adapter_refused', message: string}}
 */
export function resolveSessionId(input) {
  if (typeof input.explicit === 'string' && input.explicit !== '') {
    return success({ id: input.explicit, source: 'explicit' })
  }
  if (typeof input.caller === 'string' && input.caller !== '') {
    return success({ id: input.caller, source: 'caller' })
  }
  const main = mainSessionId(input.agents)
  if (main !== undefined) return success({ id: main, source: 'main' })
  return failure('adapter_refused', '找不到用户可见主会话（agents 里没有 orchestrator- 前缀且非委派的会话），不能凭空绑一个不存在的会话；请在主会话里创建，或显式给 adapter.sessionId')
}
