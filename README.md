# dsh-assistant

个人助手的宿主半身。E1 只交付**调度门面** `assistantScheduler`；目标（`assistantWork`）、
悄悄话（`assistantWhisper`）、追溯（`assistantTrace`）按同一服务面在 E4/E5/E6 加进本插件。

页面在哪：工作 / 任务在「日常」右栏，**悄悄话与它的追溯在 `VIVY工具 › 个人助手` 面板**
（2026-12-10 从「日常 › 悄悄话」整页搬过去；日常那一页只剩一句指路，服务与路由没动）。

冻结接口见 [`docs/personal-assistant-contract.md`](../../docs/personal-assistant-contract.md)
（服务名、记录字段、槽位键、路由前缀、状态词表都是冻结项）。设计背景见
[`docs/personal-assistant-design.md`](../../docs/personal-assistant-design.md)。

## 它解决什么

DSH 的 `schedule` 服务只做一件事：到点把一段 prompt 投进某个会话。它没有 pause/resume，
也没有「到期」回调。个人助手需要的是另一层语义：

- **稳定业务 ID**（`sch_…`）跨改期、跨重启不变；
- **版本**：改期后旧唤醒必须失效，而不是补偿；
- **关联目标**（`goalId`）、**时区**、**下次运行时刻**（`nextRunAt`）；
- **槽位去重**：同一业务 ID 的同一版本、同一槽位时刻最多消费一次；
- **可替换实现**：底层可以是 DSH，也可以是以后的心流系统或测试假实现。

这些都在本插件里，调用方（页面、主会话工具、测试）只依赖门面。

## 数据与配置

```
$DSH_HOME/assistant/
  schedules.json   # 调度业务记录，业务 ID 是主键
  config.json      # 本插件自己的配置（不接管 dsh-daily 的简报配置）
```

`config.json`（全部可选，缺省即默认）：

```json
{ "adapter": "dsh", "pollMs": 30000, "missedWindowHours": 24 }
```

- `adapter`：`dsh`（默认，真调度）或 `memory`（假实现/降级档：不落任何底层任务，只靠轮询投影）。
- `pollMs`：到期轮询间隔，最小 1000。
- `missedWindowHours`：错过窗口，超过它的槽位只标 `missed`，不进到期事件。

写入规矩：一次写 = 读最新 → 改 → 原子 rename；同一文件一个写队列串行；改期用
`expectedVersion` 做 CAS，冲突回 `version_conflict`，不覆盖。

## 服务（`ctx.provide('assistantScheduler')`）

| 方法 | 说明 |
| --- | --- |
| `get(id)` | 读一条安排。 |
| `list(query)` | `{status?, kind?, goalId?, dueBefore?, limit?}` → `{ok:true, items}`，`nextRunAt` 升序、空值在后。 |
| `upsert(input)` | 无 `id` = 新建；有 `id` = 更新（`expectedVersion` 必填）。改期也走这里。 |
| `pause({id, expectedVersion?})` | 暂停。 |
| `resume({id, expectedVersion?, at?})` | 恢复。 |
| `cancel({id, expectedVersion?})` | 取消，记录保留供追溯。 |
| `remove({id, expectedVersion?})` | 删除：先卸底层任务，再把记录从库里摘掉（**不留档**）。已经不在是幂等成功 `{ok:true, deleted:false}`；底层卸不掉就不删记录，报错让用户重试。 |
| `runNow({id, expectedVersion?})` | 手动运行：把**当前** `nextRunAt` 那一个槽位立刻派工一次。只校验并拼出事件、**不写盘**；结算仍由派工器调 `resolveDue`（所以「手动跑」与「到点跑」证据口径一致）。`reminder` 不给跑（原生投递单路径）。 |
| `subscribeDue(handler)` | 订阅到期事件，返回 `unsubscribe`。 |
| `resolveDue(slot)` | 消费槽位：记 `consumedSlots`、推进 `nextRunAt`、写 `lastRun`。 |
| `start()` / `stop()` / `tick()` | 轮询投影的起停与单轮执行（测试与诊断用）。 |
| `adapterKind` | 当前底层实现种类。 |

命令结果统一是 `{ok:true, item?, created?, version?}` 或 `{ok:false, code, message}`，
`code ∈ {invalid_input, not_found, version_conflict, adapter_refused, dependency_missing}`。
**不抛异常当控制流**。

## 开发者模式

`$DSH_HOME/developer-mode.json` 关闭时，`scheduler.tick()` 对非 `reminder` 的到期记录直接跳过：
不消费槽位、不写 `lastRun`、不标 `missed`。`reminder` 仍走原路径；打开开关后按现有
missed-window 语义恢复。见 [`docs/companion-developer-mode.md`](../../docs/companion-developer-mode.md)。

## 到期语义（E1 的关键取舍）

DSH 的 schedule 没有「到期」事件，只有 `schedule/changed`。要拿到到期回调就得改上游
（本 Epic 默认不打补丁），所以到期事件是**宿主内轮询投影**：

1. 每 `pollMs` 读一遍 `schedules.json`，取 `status='active'` 且 `nextRunAt <= now` 的记录；
2. 超 `missedWindowHours` 的槽位只写 `lastRun.outcome='missed'`，**不发事件**（避免恢复后连续打扰）；
3. 窗口内的周期规则取「最近一次到期」作为槽位，所以积压多少轮也只补一个；
4. 事件形状 `{id, version, slot, at, scheduleId?}`，`slot = ${id}@${version}#${slotISO}`；
5. 消费方处理完调 `resolveDue(slot)`；`version` 或 `status` 不一致一律 `version_conflict`，
   **旧版本唤醒不生效**（不是补偿）。

定时器 `unref()`、`stop()` 清 timer：插件卸载或热重载不会留一个永远跑着的 interval。

### 手动运行（`runNow`）

「立即运行」= 把当前 `nextRunAt` 这个槽位立刻派工一次，**不是另一条投递通道**：

1. `runNow` 只做校验（`active`、非 `reminder`、有 `nextRunAt`、版本对得上）并返回
   `event = {id, version, slot: id@version#nextRunAt, at: nextRunAt}`，**不写盘**；
2. 路由把事件交给同一个派工器 → `/orchestrator/api/inputs` → 结算走 `resolveDue`；
3. 一次性安排结算为 `completed`；周期安排按规则从此刻重算下一次（原本未到的那次仍在原地，
   所以会照常再跑，页面上的「下次执行」照实显示）；派工失败就记 `blocked` 证据，不假装成功；
4. 路由等派工队列排空后重读记录再回包，页面拿到的是**结算之后**的投影；版本没变说明这次没跑成，
   回 `409 version_conflict`。

`reminder` 没有手动运行：它只由 DSH 原生 schedule 投递（投递单路径），面板不摆这个键，
详情里说明原因。

## 与契约的偏差（deviation）

契约 §4 只冻结了 `pause` / `resume` 的名字，没有冻结语义。本实现的确定语义：

- **pause**：`status='paused'`、清 `nextRunAt`、删底层 DSH 任务、`version+1`；业务记录保留，
  `adapter.scheduleId` 清空并把旧句柄留在 `adapter.lastScheduleId` 供追溯与清理。
  已经暂停的再暂停是幂等成功（不加版本）。
- **resume**：必须能算出下一次（周期规则按规则重算；`at` 规则可由调用方给新 `at`，否则要求
  原来的 `at` 仍在未来），重建底层任务、`version+1`、`status='active'`。
  **周期规则拒绝 `at`**（单次改时刻请用 `upsert` 改 `rule`），不做静默忽略。
- 底层删除失败时 `pause`/`cancel` 返回 `adapter_refused` 且**不改记录**，让调用方重试，
  而不是留下「记录说暂停、底层还在跑」的分裂状态。
- 内容改动（`title` / `instruction` / `goalId` / `kind`）不升版本；影响时间或状态的改动升版本。
- `upsert` 若发现记录由另一种适配器装载（`record.adapter.kind !== 当前 adapterKind`），返回
  `adapter_refused`：**切换实现前要按业务 ID 对账**，不能混着写。

## 可替换性证明

`tests/assistant-contract.test.mjs` 把同一组契约测试跑两遍：一遍用 `memory` 适配器，
一遍用 `dsh` 适配器（底下是一个按 DSH `schedule` 服务面实现的测试替身）。两边断言完全一致，
证明调用方只依赖门面。`tests/assistant-scheduler.test.mjs` 另测插件装配、路由护栏、
轮询 unref/清理与存储原子写。

## 路由（`/dsh-assistant/api`）

```
GET  /dsh-assistant/api/state        一次读全量投影（E1：adapter + schedules）
GET  /dsh-assistant/api/schedules    列表（status/kind/goalId 过滤）
POST /dsh-assistant/api/schedules    {action: upsert|pause|resume|cancel|remove|runNow|resolveDue, ...}
```

与 `dsh-daily` 同款护栏：只认本机 host、非 GET 要求同源、过 `connection.requestRejection`、
POST 体上限 64 KB。页面不缓存结果当真相，每次打开重读。

## 投递路径（E3 定死，只有一条）

| 类型 | 谁负责「说出来」 | 调度层做什么 |
| --- | --- | --- |
| `reminder`（提醒） | **DSH 原生投递**（`schedule` 到点把 prompt 投进会话） | 只读回执、标已投递；宽限内没回执才兜底，**从不另发通知** |
| `routine`（周期例行） | 派工：`assistant` 源入站 → Superagent 决策/工单 | 到期事件 → 派工 → 写投递证据 |
| `autonomous`（自主安排） | 同上，但先选窗 | 允许时段扣忙碌块选出最早可行窗，无窗是确定失败 |

**提醒为什么不能走派工**：走两条路就等于同一条提醒通知用户两遍。所以 `tick()` 对
`reminder` 不发事件，只做三件事：

1. 读底层 `observe()`。回执的 `scheduledAt` 正好是这一槽位 → 记 `delivery:{path:'dsh',status:'delivered'}`（带 `deliveredAt`/`messageId`）；
2. 底层已把下一次推到未来但没留回执 → 记 `status:'assumed'`，不重复打扰；
3. 底层停在原时刻且已过宽限 `graceMs`（默认 5 分钟）→ **兜底**：发一个
   `reason:'fallback'` 事件给派工方，记 `delivery:{path:'assistant',status:'delivered',triggerId}`。
   没有订阅者时记 `status:'blocked',reason:'no_dispatch_subscriber'`——宁可让 `/state` 说
   「没送出去也没人兜底」，也不假装成功。

**漏投兜底在 `/state` 里就这么看**（E7 按这三个字段验）：

```json
{ "id": "sch_…", "state": "scheduled", "overdue": true,
  "delivery": { "path": "fallback", "status": "blocked", "reason": "no_dispatch_subscriber", "at": "…" } }
```

`delivery.path` 只有三个值：`dsh`（原生投递）/ `assistant`（派工兜底）/ `fallback`（兜底本身失败）。
`delivery.status`：`delivered` / `assumed` / `duplicate` / `filtered` / `blocked`。

## 展示态（契约 §9，派生不改存储）

存储态只有 4 个：`active` / `paused` / `cancelled` / `completed`。投影另给：

- `status`：**存储态原样**（页面既有映射继续用，不改字段语义）；
- `state`：契约 §9 的**安排态** `scheduled|paused|cancelled|succeeded|missed`；
- `overdue: true`：`active` 且已到期但**还在 missed 窗口内**——页面显示「已到期，等待投递」，
  **不显示 running**（`running/waiting/failed_*` 是执行态，只由 E4/E5 按真实工单回填，调度层不猜）。

## 派工与去重（E3）

- 触发 ID：`assistant:<槽位键>`，槽位键本身就是 `业务ID@版本#带偏移的ISO时刻`，跨重启稳定；
  改期后版本变了，旧唤醒在 `resolveDue` 就被 `version_conflict` 挡住，根本到不了派工。
- 源：`kind='assistant'`，`sources.register(assistantSourceKind)`，健康条目 `assistant`；
  `report` 随「有没有 orchestrator」在 ready/paused 间切换，用户在源设置里看得见。
- 派工结果照实记：`delivered` / `duplicate` / `filtered` / `blocked`（含 `orchestrator_unavailable`、
  `source_unregistered`、`receive_failed`），一个槽位只消费一次。

## 会话归属（E3）

1. 调用方显式给 `adapter.sessionId` → 用它；
2. 主会话工具调用 → 用**调用方会话**（`agent.session.id`）；
3. 页面 POST 创建 → 回落**用户可见主会话**：`agents.list()` 里 `orchestrator-` 前缀且没有
   `header.parentSession` 的那一个；
4. 都找不到 → `adapter_refused` 并说明原因，**不建底层任务**，不落悬空 sessionId。

## 主会话工具

`assistant_schedule`（只挂主会话）：`action=create|list|pause|resume|cancel`。
`create` 带 `id`+`expectedVersion` 就是改期；`windows`+`durationMinutes`+`busy` 只在
`kind=autonomous` 时用，无可行窗直接回 `adapter_refused` 并把冲突时段带回来。

## 自主排期选窗

`dispatch/window.js` 是纯函数（`earliestFreeSlot` 语义独立保留；原参考的 Google 连接器选窗实现
已随连接器退役；不 import 别的插件）：允许时段按开始排序，逐段跳过忙碌块，第一段放得下 `durationMinutes`
就是它；放不下就 `adapter_refused` + `details.conflicts`（哪段被哪些块吃掉、剩几分钟）。
消费完一个槽位后若记录带 `windows`，从当前时刻往后重选；重选失败记 `planBlocked`
（code/message/conflicts/at）并结束本次安排，不静默顺延。

## 追溯（E6，只读）

`GET /dsh-assistant/api/trace?type=<schedule|ticket|goal|whisper>&id=<id>`，不带参数回自检
（支持哪些入口、面板通不通、哪些段读不到）。服务名 `assistantTrace`。

**只读**：只读本插件记录、`assistantWork`（若已装）和面板 API 的 GET；不写文件、不 requeue/retry/stop。
恢复操作走既有入口，`recover[]` 只是把**已有**的两条面板 API 列出来给页面用。

链的段（能取到就给，取不到进 `missing[]`，不报错、不空白）：

| 段 | 来源 | 缺了会怎样 |
| --- | --- | --- |
| `source` 来源 | 工单第一条触发输入的 `trigger`（source/actor/preview/thread） | `missing:['source']` |
| `decision` 决定 | 面板 `GET /tickets/:id` 的 `decision` | `missing:['decision']` |
| `ticket` 工单 | 面板工单详情（stage/label/tone/ended/mandate/channels/execution） | `missing:['ticket']`，`recover` 仍给 |
| `retries` 重试 | `assignments[]`（attempt/state/startedAt/report/ref） | `missing:['assignment']` |
| `receipts` 回执 | `inputs[]`（delivered/readAt/deliveredTo） | 与 `retries` 同批 |
| `artifacts` 成果 | 最近一次报告（state/summary/at）+ 执行器会话 `refs` | 无报告就是空 refs |
| `delivery` 投递 | 本插件记录的 `delivery`（E3 冻结字段） | 无投递记录时 `null` |

**面板 API 没有 effect/outbox 的读接口**，所以两条入口都会把 `effect`/`outbox` 列进 `missing`——
是「读不到」不是「没有」，E7 别把它们当缺失证据。

反查靠面板 `GET /decisions` 的 `triggerIds[]` + `ticketId`：安排派工后 `delivery.triggerId` 就是我们
自己写下的稳定键，一次请求对到工单，不用猜。

- `type=goal|whisper` 在 E4/E5 落地前返回 `degraded:true` + `missing:['work'|'whisper']`（有记录就带上记录）；
- 提醒是 DSH 原生投递、没有派工工单——这不是缺引用，`reason` 会说明；
- 还没到点/没派过工的安排：`missing:['dispatch']`。
## 已知限制 / 未验证

- 真实 DSH 投递端到端未在真宿主验证（E1/E3 用隔离实例验证插件装载；E7 统一验收）。
- `daily`/`weekly`/`cron` 的下一次时间优先取 DSH `catalog()` 的值；DSH 读不到时才用本插件
  自己的纯函数计算，两者在夏令时边界上可能差一次，接真投递时要对账。
- 切换实现后的底层孤儿任务清理（用 `lastScheduleId` 反查）还没做。
- 自主排期的忙碌块由调用方每次带上（E4 接真实日历时改成从日历读），当前不持久化。
- `assistantWhisper` / `assistantTrace` 未实现（E5/E6）；`/state` 是它们共享的投影入口。


