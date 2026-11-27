/**
 * 悄悄话（Whisper）的纯域：字段校验、投影与常量。
 *
 * 契约见 `docs/personal-assistant-contract.md` §6：一条悄悄话是一条**有依据的发现**，
 * 证据必须来自真实来源（gmail/calendar/goal/schedule/ticket/user），没证据不许提。
 * @module dsh-assistant/whisper/domain
 */

import { businessId } from '../scheduler/domain.js'

/** 悄悄话 ID 前缀与形状（契约 §6）。 */
export const WHISPER_ID_PREFIX = 'whisper_'
export const WHISPER_ID = /^whisper_[A-Za-z0-9-]+$/

/** kind / status 冻结词表（契约 §6）。 */
export const WHISPER_KINDS = ['finding', 'suggestion', 'capability']
export const WHISPER_STATUSES = ['new', 'accepted', 'ignored', 'blocked']
export const WHISPER_SOURCE_TYPES = ['gmail', 'calendar', 'goal', 'schedule', 'ticket', 'user']
export const WHISPER_ACTION_KINDS = ['create_ticket', 'create_goal', 'create_schedule', 'propose_capability']

/** 长度与条数上限：页面一条消息不该无限长。 */
export const MAX_TITLE_LENGTH = 200
export const MAX_BODY_LENGTH = 4000
export const MAX_EVIDENCE = 20
export const MAX_EVIDENCE_REF = 1000
export const MAX_EVIDENCE_QUOTE = 1000
export const MAX_DEDUPE_KEY = 500
export const MAX_BLOCKED_REASON = 300
export const MAX_IDEMPOTENCY = 50
export const MAX_IGNORED_KEYS = 200

/** 冻结错误码的构造（与 work/scheduler 同一约定）。 */
export const success = value => ({ ok: true, ...value })
export const failure = (code, message) => ({ ok: false, code, message })

/** 非空字符串（trim 后）；不是字符串或空串返回 undefined。 */
export function text(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** 普通对象（不是数组/null）。 */
export const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 截断到上限（按字符）。 */
export const clip = (value, limit) => (value.length <= limit ? value : value.slice(0, limit))

/**
 * 校验证据数组：至少一条、每条来源在白名单、`ref` 必填。
 * @param {unknown} value 候选证据。
 * @returns {{ok: true, value: object[]}|{ok: false, code: string, message: string}}
 */
export function normalizeEvidence(value) {
  if (!Array.isArray(value) || value.length === 0) return failure('invalid_input', 'evidence 至少要有一条真实来源（没有依据不许提）')
  if (value.length > MAX_EVIDENCE) return failure('invalid_input', `evidence 最多 ${MAX_EVIDENCE} 条`)
  const items = []
  for (const [index, raw] of value.entries()) {
    const label = `evidence 第 ${index + 1} 条`
    if (!isPlainObject(raw)) return failure('invalid_input', `${label}必须是对象`)
    const sourceType = text(raw.sourceType)
    if (sourceType === undefined || !WHISPER_SOURCE_TYPES.includes(sourceType)) {
      return failure('invalid_input', `${label}的 sourceType 必须是 ${WHISPER_SOURCE_TYPES.join(' / ')}`)
    }
    const ref = text(raw.ref)
    if (ref === undefined) return failure('invalid_input', `${label}的 ref 必填（来源里的真实引用）`)
    if (ref.length > MAX_EVIDENCE_REF) return failure('invalid_input', `${label}的 ref 最多 ${MAX_EVIDENCE_REF} 字`)
    const at = raw.at === undefined ? undefined : text(raw.at)
    if (raw.at !== undefined && at === undefined) return failure('invalid_input', `${label}的 at 必须是非空字符串`)
    const quote = raw.quote === undefined ? undefined : text(raw.quote)
    if (raw.quote !== undefined && quote === undefined) return failure('invalid_input', `${label}的 quote 必须是非空字符串`)
    if (quote !== undefined && quote.length > MAX_EVIDENCE_QUOTE) {
      return failure('invalid_input', `${label}的 quote 最多 ${MAX_EVIDENCE_QUOTE} 字`)
    }
    items.push({
      sourceType,
      ref,
      ...(at === undefined ? {} : { at }),
      ...(quote === undefined ? {} : { quote }),
    })
  }
  return success({ value: items })
}

/**
 * 校验可选动作。
 * @param {unknown} value 候选动作。
 * @returns {{ok: true, value?: object}|{ok: false, code: string, message: string}}
 */
export function normalizeAction(value) {
  if (value === undefined || value === null) return success({})
  if (!isPlainObject(value)) return failure('invalid_input', 'action 必须是对象')
  const kind = text(value.kind)
  if (kind === undefined || !WHISPER_ACTION_KINDS.includes(kind)) {
    return failure('invalid_input', `action.kind 必须是 ${WHISPER_ACTION_KINDS.join(' / ')}`)
  }
  if (value.payload !== undefined && !isPlainObject(value.payload)) {
    return failure('invalid_input', 'action.payload 必须是对象')
  }
  return success({ value: { kind, ...(value.payload === undefined ? {} : { payload: value.payload }) } })
}

/** 校验 blockedReason：blocked 状态必须有具体原因，不能泛化。 */
export function normalizeBlockedReason(value) {
  if (value === undefined) return success({})
  const reason = text(value)
  if (reason === undefined) return failure('invalid_input', 'blockedReason 必须是非空字符串')
  if (reason.length > MAX_BLOCKED_REASON) return failure('invalid_input', `blockedReason 最多 ${MAX_BLOCKED_REASON} 字`)
  return success({ value: reason })
}

/** 校验 dedupeKey（同一事实的合并键）。 */
export function normalizeDedupeKey(value) {
  const key = text(value)
  if (key === undefined) return failure('invalid_input', 'dedupeKey 必填（同一事实的合并键）')
  if (key.length > MAX_DEDUPE_KEY) return failure('invalid_input', `dedupeKey 最多 ${MAX_DEDUPE_KEY} 字`)
  return success({ value: key })
}

/** 生成业务 ID（跨重启稳定前缀 + 12 位十六进制）。 */
export const newWhisperId = () => businessId(WHISPER_ID_PREFIX)

/**
 * 只读投影：契约 §6 的字段 + 什么都不多。内部账（幂等表、触发 ID、Evolution 请求 ID、
 * 暂停过的恢复标记）不出去。
 * @param {object} record 存储里的记录。
 * @returns {object} `WhisperRecord`。
 */
export function projectWhisper(record) {
  return {
    id: record.id,
    version: record.version,
    kind: record.kind,
    evidence: (record.evidence ?? []).map(item => ({ ...item })),
    title: record.title,
    body: record.body,
    ...(record.action === undefined ? {} : { action: { ...record.action, ...(record.action.payload === undefined ? {} : { payload: { ...record.action.payload } }) } }),
    status: record.status,
    ...(record.blockedReason === undefined ? {} : { blockedReason: record.blockedReason }),
    dedupeKey: record.dedupeKey,
    ...(record.ticketId === undefined ? {} : { ticketId: record.ticketId }),
    ...(record.candidateId === undefined ? {} : { candidateId: record.candidateId }),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    history: (record.history ?? []).map(item => ({ ...item })),
    ...(record.decidedAt === undefined ? {} : { decidedAt: record.decidedAt }),
  }
}

/**
 * 从一条 Superagent 决策生成「发现」所需的素材；证据不齐返回 `undefined`（不编）。
 *
 * 只认来自 Gmail 线程的决策：线程键形如 `gmail:<threadId>`（`superagent/src/core/model.ts`
 * 的 `threadKey`），预览是真实邮件摘要。标题优先线程标题，其次工单标题、预览。
 * @param {object} decision 决策视图（`GET /orchestrator/api/decisions`）。
 * @returns {{title: string, body: string, evidence: object[], dedupeKey: string}|undefined}
 */
export function findingFromDecision(decision) {
  if (!isPlainObject(decision)) return undefined
  const thread = text(decision.thread)
  if (thread === undefined || !thread.startsWith('gmail:')) return undefined
  const preview = text(decision.preview)
  const at = text(decision.at)
  if (preview === undefined || at === undefined) return undefined
  const decisionId = text(decision.id)
  if (decisionId === undefined) return undefined
  const title = text(decision.threadTitle) ?? text(decision.ticketTitle) ?? clip(preview, MAX_TITLE_LENGTH)
  const body = [preview, decision.threadTitle === undefined ? undefined : `线程：${decision.threadTitle}`]
    .filter(item => item !== undefined)
    .join('\n')
  return {
    title: clip(title, MAX_TITLE_LENGTH),
    body: clip(body, MAX_BODY_LENGTH),
    evidence: [{ sourceType: 'gmail', ref: thread, at, quote: clip(preview, MAX_EVIDENCE_QUOTE) }],
    dedupeKey: `decision:${decisionId}`,
  }
}
