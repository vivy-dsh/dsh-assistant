/**
 * 个人助手跨模块共用的「触发 ID ↔ 决策 ↔ 工单」映射。
 *
 * E4（目标）与 E5（悄悄话）都靠同一条 Superagent 链路把一次派工锚到真实工单：
 * 派工时给一个稳定 `triggerId` → 决策记录里 `triggerIds` 带上它 → 决策落定后带
 * `ticketId`。这里只放纯函数，两边共用一份，避免各写一套匹配规则。
 * @module dsh-assistant/shared/links
 */

/** 个人助手派工的来源名（与 `dispatch/index.js` 的 `ASSISTANT_SOURCE` 一致）。 */
export const ASSISTANT_SOURCE = 'assistant'

/** 安排派工的触发 ID 前缀：`assistant:<槽位键>`。 */
export const TRIGGER_PREFIX = `${ASSISTANT_SOURCE}:`

/** 悄悄话派工的触发 ID 前缀：`assistant:whisper:<id>@<version>`。 */
export const WHISPER_TRIGGER_PREFIX = `${TRIGGER_PREFIX}whisper:`

/**
 * 安排槽位 → 触发 ID。
 * @param {string} slot 槽位键 `业务ID@版本#带偏移的ISO时刻`。
 * @returns {string}
 */
export const triggerIdOfSlot = slot => `${TRIGGER_PREFIX}${slot}`

/**
 * 悄悄话 → 触发 ID。同一个 id+version 永远同一个 ID，双击/重放不会派第二次。
 * @param {string} whisperId 悄悄话 ID。
 * @param {number} version 悄悄话版本。
 * @returns {string}
 */
export const whisperTriggerId = (whisperId, version) => `${WHISPER_TRIGGER_PREFIX}${whisperId}@${version}`

/**
 * 触发 ID → 决策 的索引（一次遍历，供多批记录共用）。
 * @param {object[]} decisions `GET /orchestrator/api/decisions` 的 `items`。
 * @returns {Map<string, object>}
 */
export function decisionIndex(decisions) {
  const index = new Map()
  for (const decision of decisions ?? []) {
    if (decision === null || typeof decision !== 'object') continue
    for (const triggerId of Array.isArray(decision.triggerIds) ? decision.triggerIds : []) {
      if (typeof triggerId === 'string' && triggerId !== '') index.set(triggerId, decision)
    }
  }
  return index
}

/**
 * 决策已经派出的工单 ID；没有就返回 `undefined`（还在等或没派工）。
 * @param {object} decision 决策视图。
 * @returns {string|undefined}
 */
export function decisionTicketId(decision) {
  return typeof decision?.ticketId === 'string' && decision.ticketId !== '' ? decision.ticketId : undefined
}

/**
 * 决策明确没派工的原因；`accept`/`reopen` 还没有 ticketId 时返回 `undefined`（下一轮再看）。
 * @param {object} decision 决策视图。
 * @returns {string|undefined}
 */
export function decisionSkipReason(decision) {
  if (decision?.kind === 'ignore') return 'decision_ignore'
  if (decision?.kind === 'unavailable') return 'decision_unavailable'
  return undefined
}

/**
 * 证据合并：同一 `sourceType + ref` 只留一条，新字段覆盖旧字段；顺序稳定，页面不跳。
 * @param {object[]} existing 已有证据。
 * @param {object[]} incoming 新证据。
 * @returns {object[]}
 */
export function mergeEvidence(existing, incoming) {
  const merged = []
  const keyOf = item => `${item?.sourceType ?? ''}\u0000${item?.ref ?? ''}`
  const seen = new Set()
  for (const item of [...(existing ?? []), ...(incoming ?? [])]) {
    if (item === null || typeof item !== 'object' || typeof item.ref !== 'string' || item.ref === '') continue
    const key = keyOf(item)
    const index = merged.findIndex(entry => keyOf(entry) === key)
    if (index >= 0) merged[index] = item
    else if (!seen.has(key)) {
      seen.add(key)
      merged.push(item)
    }
  }
  return merged
}
