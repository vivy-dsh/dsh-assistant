/**
 * 选窗：给定「允许时段」与「忙碌块」，找出最早能放下 `duration` 的空档。
 *
 * 语义照 `plugins/dsh-connectors/google-assistant.js:165` 的 `earliestFreeSlot`（25 行），
 * 但**不 import 别的插件**：这里只有纯函数，输入输出都是毫秒，跨插件复制语义而不是耦合实现。
 *
 * 找不到时不是「随便顺延」，而是把冲突原因逐条带回去：哪一段被哪些忙碌块吃掉了、
 * 哪一段本来就比 `duration` 短。页面要能回答「为什么排不上」。
 * @module dsh-assistant/dispatch/window
 */

/** 默认单次占用时长：30 分钟。 */
export const DEFAULT_DURATION_MS = 30 * 60_000

/** 把 ISO / 毫秒统一成毫秒；非法返回 undefined。 */
const instant = value => {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : undefined
  }
  return undefined
}

/**
 * 规范化一个区间数组：按开始时间排序、丢掉非法项、把首尾相同的空区间丢掉。
 * @param {unknown} value 原始数组，元素 `{start, end}` 或 `[start, end]`。
 * @returns {{start: number, end: number}[]}
 */
export function normalizeBlocks(value) {
  if (!Array.isArray(value)) return []
  const blocks = []
  for (const item of value) {
    const start = instant(Array.isArray(item) ? item[0] : item?.start)
    const end = instant(Array.isArray(item) ? item[1] : item?.end)
    if (start === undefined || end === undefined || end <= start) continue
    blocks.push({ start, end })
  }
  return blocks.sort((left, right) => left.start - right.start)
}

/**
 * 最早的可行空档。
 * @param {{start: number, end: number}[]} windows 允许时段（毫秒）。
 * @param {{start: number, end: number}[]} busy 忙碌块（毫秒）。
 * @param {number} duration 需要的时长（毫秒）。
 * @returns {{start: number, end: number} | null}
 */
export function earliestFreeSlot(windows, busy, duration) {
  const ordered = [...busy].sort((a, b) => a.start - b.start)
  for (const window of [...windows].sort((a, b) => a.start - b.start)) {
    let start = window.start
    for (const block of ordered) {
      if (block.end <= start) continue
      if (block.start >= window.end || block.start - start >= duration) break
      start = Math.max(start, block.end)
    }
    if (start + duration <= window.end) return { start, end: start + duration }
  }
  return null
}

/**
 * 给每个允许时段算一句「为什么没用上」，供页面展示。
 * @param {{start: number, end: number}[]} windows 允许时段。
 * @param {{start: number, end: number}[]} busy 忙碌块。
 * @param {number} duration 需要的时长。
 * @param {number} from 只看这个时刻之后的空档。
 * @returns {{window: {start: string, end: string}, reason: string, busy: {start: string, end: string}[]}[]}
 */
export function describeConflicts(windows, busy, duration, from) {
  const iso = ms => new Date(ms).toISOString()
  const ordered = [...busy].sort((a, b) => a.start - b.start)
  return [...windows].sort((a, b) => a.start - b.start).map((window) => {
    const start0 = Math.max(window.start, from)
    const occupied = ordered.filter(block => block.end > start0 && block.start < window.end)
    const free = Math.max(0, window.end - start0)
    const busyTotal = occupied.reduce((sum, block) => sum + Math.max(0, Math.min(block.end, window.end) - Math.max(block.start, start0)), 0)
    const reason = window.end < from
      ? '这个时段已经过去'
      : free < duration
        ? `这个时段只剩 ${Math.round(Math.max(0, free - busyTotal) / 60_000)} 分钟，不够 ${Math.round(duration / 60_000)} 分钟`
        : '被忙碌块切碎，放不下连续时段'
    return {
      window: { start: iso(window.start), end: iso(window.end) },
      reason,
      busy: occupied.map(block => ({ start: iso(block.start), end: iso(block.end) })),
    }
  })
}

/**
 * 规划一次自主安排的下一次时间。
 * @param {{windows: unknown, busy?: unknown, durationMinutes?: number, now: number}} input 允许时段/忙碌块/时长/当前时刻。
 * @returns {{ok: true, start: string, end: string} | {ok: false, code: 'adapter_refused'|'invalid_input', message: string, conflicts: unknown[]}}
 */
export function planWindow(input) {
  const windows = normalizeBlocks(input.windows)
  if (windows.length === 0) {
    return { ok: false, code: 'invalid_input', message: '自主排期需要至少一个允许时段（windows）', conflicts: [] }
  }
  const durationMinutes = input.durationMinutes ?? 30
  if (!Number.isFinite(durationMinutes) || durationMinutes < 1 || durationMinutes > 24 * 60) {
    return { ok: false, code: 'invalid_input', message: 'durationMinutes 要在 1–1440 分钟之间', conflicts: [] }
  }
  const duration = Math.round(durationMinutes * 60_000)
  const busy = normalizeBlocks(input.busy)
  const future = windows
    .map(window => ({ start: Math.max(window.start, input.now), end: window.end }))
    .filter(window => window.end > window.start)
  const slot = earliestFreeSlot(future, busy, duration)
  if (slot === null) {
    return {
      ok: false,
      code: 'adapter_refused',
      message: '允许时段里没有能放下这次安排的连续空档',
      conflicts: describeConflicts(windows, busy, duration, input.now),
    }
  }
  return { ok: true, start: new Date(slot.start).toISOString(), end: new Date(slot.end).toISOString() }
}
