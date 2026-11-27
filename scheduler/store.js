/**
 * dsh-assistant 的调度存储：一个 JSON 文件 + 一条串行写队列 + 原子 rename。
 *
 * 为什么是文件而不是 SQLite：契约 §2 已经把这个插件的数据落在
 * `$DSH_HOME/assistant/*.json`，量级是「几十条安排」，读到内存改完再整体写回最省事；
 * 真需要并发事务时再换，那时 Adapter 层与这层的接口不变。
 *
 * 两条规矩是这段代码存在的理由：
 * 1. **同一文件一个写队列**：读最新 → 改 → 写回整段包在一格里，两个请求不会互相覆盖。
 * 2. **原子 rename**：先写同目录临时文件再 rename，进程中途死掉只会留下临时文件，
 *    不会把 `schedules.json` 写成半个 JSON。
 * @module dsh-assistant/scheduler/store
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 存储不可用（文件损坏、目录不可写）：服务层把它映射成 `dependency_missing`。 */
export class StoreError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'StoreError'
    this.code = 'store_unavailable'
  }
}

/** 文件格式版本；将来迁移时靠它分流。 */
const SCHEMA = 1

/**
 * 打开一个调度存储。
 * @param {{dir: string, file?: string}} options `dir` 是 `$DSH_HOME/assistant`。
 * @returns {object} `{path, read, snapshot, mutate}`
 */
export function createStore({ dir, file = 'schedules.json' }) {
  const path = join(dir, file)
  let queue = Promise.resolve()
  let scratch = 0

  function readDocument() {
    let text
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return { schema: SCHEMA, items: [] }
      throw new StoreError(`读不到 ${path}：${error.message}`, { cause: error })
    }
    let document
    try {
      document = JSON.parse(text)
    } catch (error) {
      throw new StoreError(`${path} 不是合法 JSON：${error.message}`, { cause: error })
    }
    if (document === null || typeof document !== 'object' || !Array.isArray(document.items)) {
      throw new StoreError(`${path} 缺 items 数组`)
    }
    return { schema: document.schema ?? SCHEMA, items: document.items }
  }

  function writeDocument(items) {
    mkdirSync(dir, { recursive: true })
    scratch += 1
    const stage = `${path}.${process.pid}.${scratch}.tmp`
    const text = `${JSON.stringify({ schema: SCHEMA, items }, null, 2)}\n`
    try {
      writeFileSync(stage, text, { mode: 0o600 })
      renameSync(stage, path)
    } catch (error) {
      rmSync(stage, { force: true })
      throw new StoreError(`写不进 ${path}：${error.message}`, { cause: error })
    }
  }

  /**
   * 在写队列里执行一次「读最新 → 改 → 写回」。
   * 回调抛出的异常不会毒化队列：下一个调用照常执行。
   * @param {(items: object[]) => Promise<*>|*} change 修改 items（原地）并返回结果。
   * @returns {Promise<*>} `change` 的返回值。
   */
  function mutate(change) {
    const run = queue.then(async () => {
      const { items } = readDocument()
      const result = await change(items)
      writeDocument(items)
      return result
    })
    queue = run.then(() => undefined, () => undefined)
    return run
  }

  /** 只读快照，不进写队列：轮询投影读它，读的时候不挡写。 */
  function snapshot() {
    return readDocument().items
  }

  return { path, read: readDocument, snapshot, mutate }
}
