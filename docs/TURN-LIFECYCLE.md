# 用户输入与回合生命周期：单一事实来源

日期：2026-11-27。状态：P0–P4 已实施；P4 的验收（§4.6 对照重跑）要等升级后新启动的 Cursor CLI 跑满一段时间。2026-11-28 增补 §10（回合链、推断结局、挂起与运行状态，T7–T10），P5–P8 已实施。

本文补齐 [SESSION-JOURNAL.md](SESSION-JOURNAL.md) 不变量 4、5 和 [DISPATCH-ARCHITECTURE.md](DISPATCH-ARCHITECTURE.md) A1 在实现上留下的缺口：经 Riffet 发出的用户输入不在日志里，回合终态可以绕过日志直接写进 Run。两份文档的其余约定不变，[DELIVERY.md](DELIVERY.md) 的 S1–S3、L1–L4 不变。

## 1. 样本故障（2026-11-27，Cursor 会话）

用户发出 a，紧接着把排队的 b「直接发送」。结果 a 从时间线上消失；b 在 Cursor 还在执行时被结算为已完成，这一轮显示「已处理」，其下的工具调用继续增长。

| 时间 | 事件 | 来源 |
|---|---|---|
| 09:34:48.1 | a 写入终端 | dispatch 日志 |
| 09:34:49.4 | b 进入队列 | dispatch 日志 |
| 09:34:52.1 | 「直接发送」中断 a，a 记为 `interrupted` | dispatch 日志 |
| 09:34:52.4 | b 写入终端 | dispatch 日志 |
| 09:34:52.8 | 画面为忙，记为 b 的 `busyAt` | `runs` 表 |
| 09:34:59.6 | Cursor 开始执行 b（request `ea6a…`） | live tap |
| 09:35:00.0 | store 写入 b 的提示；时间戳取自 `<timestamp>`，精确到分钟 | chat store、journal |
| 09:35:00.1 | b 收到回执，`observed` | dispatch 日志 |
| 09:35:00.9 | 画面无忙碌提示（b 留在输入栏、没有 `ctrl+c to stop`），b 记为 `completed` | dispatch 日志 |
| 09:35:21 起 | Cursor 继续输出约 10 分钟 | journal |

两个直接原因：

1. **a 消失。** Cursor 中断时没有把 a 写进 store 和 transcript（只在 `prompt_history.json`）。a 没有回显，只能由 `packages/timeline/src/buildTimeline.ts#placeRunRows` 用 Run 补一行；该函数把「创建时间早于窗口第一条事件」的 Run 当作窗口之外的旧消息丢弃。窗口第一条是 b，其 Cursor 时间 09:35:00.000 晚于 a 的 09:34:48，a 被丢弃。
2. **b 提前结算。** `apps/server/src/native/actor-observations.ts#applyObservation` 的通用规则：已回执、见过忙或输出、画面空闲，就把 Run 记为 `completed`。b 的 `busyAt` 来自 a 停止期间的画面，b 开始后 Cursor 的画面没有忙碌提示。Cursor 自己的结束判定（`backend/steer.ts#answered`，要求 store 已答完）没有被等待；日志里没有 b 的 `meta.turn_ended`，Run 与日志从此不一致。

## 2. 为什么反复出现

这类问题不是个别条件写错，而是三处结构让新的边界情况不断出现，每次修复只能再加条件。

### 2.1 用户输入不在日志里

经 Riffet 发出的消息，Riffet 持有完整记录（`runs` 表），日志里却只有 CLI 的回显。时间线把回显当正本，Run 只在回显缺失时补位，补位的位置在折叠时现算：回执定位、压缩、排队、引导、按时间插入，加上 `echoedRuns`、`echoedPrompts`、文本匹配和 `oldestVisibleAt`。其中按时间插入比较的是两个时钟：Riffet 的毫秒时间和 CLI 记录的时间（Cursor 精确到分钟）。CLI 不回显的情况（中断、斜杠命令、压缩、CLI 自己丢弃）每多一种，补位规则就多一条。

这违反 SESSION-JOURNAL 不变量 4（服务端合成的事件与转写写入同一份日志），只是一直没有被当成缺口。

### 2.2 回合终态有两个写入方

日志的 `meta.turn_ended` 和 `runs` 表各自记录回合是否结束。各后端的转写读取写前者，`DispatchFeed` 把它翻译成 `run_completed` 等事件结算 Run；同时调度器还会根据画面状态直接改写 Run：

- `applyObservation` 的通用规则：画面空闲即 `completed`。声明了 `completesOnTurnEvent` 的后端（Codex、pi、chat、Antigravity）跳过；`reportsTurnOutcome` 的后端（Claude、Cursor）只在回合已被 hook 或活跃回合命名时跳过；Droid、DSH 始终适用。
- `reconcileIdleRun`：空闲满 `IDLE_RECONCILE_MS` / `IDLE_OUTCOME_GRACE_MS` 记为结果未确认。
- 停止确认、进程退出、换到后续回合时的结算。

画面空闲不说明是哪一轮空闲，`busyAt` 不说明是谁在忙，却可以改写某一条具体的 Run。为了减少误判，长出了后端特性开关（`completesOnTurnEvent`、`reportsTurnOutcome`、`untaggedEcho`）和多个时间窗（500 ms、3 s、15 s、60 s），通用规则一个判断有 8 个条件。

Dispatch v2 的 A1 规定回合终态由服务端单向写入日志，M1 落实了停止路径（停止确认后写 `meta.turn_ended`），回合的自然结束仍允许从画面推断并直接写 Run。

### 2.3 观测证据不分回合

`busyAt`、`firstOutputAt`、`paneBusyAt`、`idleSince`、`stoppedLiveSteps` 挂在 Run 或会话上，没有标明属于哪一次投递、哪一个回合。「直接发送」跨两个回合，前一回合的证据自然落到后一条消息上。现在的隔离靠在特定时刻重置时间戳（`native/service.ts#interrupt` 结束时把 `paneBusyAt` 设为当前时间），Dispatch v2 §4.4 第 3 条要求去掉这次重置，实现里保留了。

### 2.4 排障信息不足

dispatch 日志只记 `cause: observation`，不记是哪条观测、来自哪个信号源、指向哪个回合。本次故障只能从 `runs` 表的时间戳反推。

## 3. 不变量

在 SESSION-JOURNAL、DISPATCH-ARCHITECTURE、DELIVERY 的不变量之上增加：

- **T1 输入入日志。** 经 Riffet 发出的每条消息，在写入栅栏提交（`commitDispatchFence`）的同一步写一条 `meta.input` 到主车道日志。它在日志里的序号就是这条消息在时间线上的位置。写入栅栏之前取消的消息不写。
- **T2 回显是回执。** CLI 的用户消息事件与 `meta.input` 按 `commandId`（或回执里的原生消息 ID）合并成一行，行键为 `user:<commandId>`；回显带来的回合 ID 挂到这一行上。只有无法关联的回显（终端里直接输入的消息）单独成行。时间线不再用时间戳或文本决定用户消息的位置；无命令 ID 的后端用文本匹配建立关联（`packages/contracts/src/prompt-match.ts#samePromptText`），只用于关联，不用于定位。
- **T3 结局只有一条写入路径。** Run 的结局（完成、失败、取消）只来自指明回合（回合 ID）或指明 Run（`commandId`）的结束事件：日志里的 `meta.turn_ended` 经 `DispatchFeed` 投影，或驱动在转写之外报告的同一种事件。停止确认先写 `meta.turn_ended(interrupted)`，再经同一路径结算。调度器自己的判断（空闲收敛、进程退出、被后续回合取代）只得出「结果未确认」，记在 Run 上，不写进日志（§4.3）。
- **T4 无身份的信号不产生「完成」。** 画面空闲、进程空闲这类不指明回合的观测，最多触发空闲收敛，结果是 `outcome_unknown`；完成只来自指明回合的结束信号。
- **T5 证据按投递尝试隔离。** 每次写入栅栏提交分配一个尝试号；忙、输出、空闲起点等证据记在尝试上，只接受写入之后、并能归属到该尝试回合的证据。
- **T6 替换回合是一个操作。** 「直接发送」在 `SessionActor` 里是一个操作：受理并保存下一条，等到旧回合的结局（`meta.turn_ended`，或确认 CLI 未记录该输入），再放行下一条。下一条的证据从它自己的写入开始收集。支持原子替换的驱动可用一次写入证明旧回合结束和新回合开始。

## 4. 设计

### 4.1 `meta.input` 事件（P1 已实施）

主车道日志里的一条 `meta.input`，`nativeId` 为 `meta:input:<runId>`，载荷只有 `runId`、`commandId`。正文、附件、引导目标仍在 Run 上，日志只记位置。

- 写入方：`apps/server/src/sync/sent-input.ts#journalSentInputs`。所有发送路径都以 Run 进入 `dispatching` 作为写入栅栏，store 在提交后同步通知 Run 变化，所以记录发生在写入 CLI 之前，五条发送路径（启动参数、`sendRun`、插件的 `commitDispatchFence`、终端粘贴、引导）不需要各自改动。
- 写到哪份日志：`apps/server/src/journal/ingest.ts#JournalLaneWriter` 的 `inputSent`，写进当前服务主车道的那份日志（长会话首次导入期间是导入窗口）。Run 记下 `NativeRunDetails.inputEntry`：日志的 generation 和这条记录的 seq。
- 失效：导入窗口被提升、日志重建后 generation 变化，`inputEntry` 不再成立，该 Run 按旧规则放置（§7）。
- 写入失败只记日志警告，不拦下发送：失去的只是位置，Run 按旧规则放置。为一次日志写入失败拒绝发送，代价比位置不准大。
- 日志记录在监听里同步写，`inputEntry` 在下一个微任务才记到 Run 上：在 store 的变更监听里再改 Run，后面的监听会先收到新值、再收到这次栅栏的旧值。
- 已知局限：车道还没读过 CLI 的历史（游标为空，如接管一个已有对话后立刻发送）时，这条记录排在随后导入的整段历史之前。有回显的消息不受影响；没有回显的会显示在历史最上方。
- 写入栅栏之前的消息（`queued`、`preparing`）不进日志，由控制快照的 `inbox` 显示：`placement: 'queued'` 在输入框上方，`placement: 'sending'` 在内容区末尾（DISPATCH-ARCHITECTURE A6）。行键都是 `user:<commandId>`，进入日志后不重新挂载。

### 4.2 时间线折叠（P1 已实施）

- `TimelineSeed.log`（`packages/timeline/src/buildTimeline.ts#TimelineLog`）告诉时间线：事件来自哪份日志、窗口从哪个 seq 开始。服务端折叠（`apps/server/src/timeline/fold.ts`）每次建窗口时传入。
- 位置规则：
  - 有回显的 Run：行在回显的位置（不变）。引导消息的回执落在本回合首条输出之后时，行在回执位置。
  - 没有回显、`inputEntry` 属于这份日志的 Run：行在日志里 `meta.input` 的位置，按 seq 比较，不比较任何时钟。seq 早于窗口起点的跳过：它的行在已冻结的回合里。比较时一个回合的行都按该回合在日志里开始的位置算：在这条消息之前开始的回合，行即使在栅栏之后才写进日志（转写分批落盘），也排在消息上方；手动压缩活动本身不归属任何更早的回合，始终按自身 seq 排序。引导消息只和所进回合自己的行按 seq 比较。没有位置的 Run 行算作更早，还在等写入栅栏的（`queued`、`preparing`）算作更晚。
  - 没有 `inputEntry`（或 generation 不符）的 Run：沿用 `placeRunRows` 原有规则。
- CLI 未记录的输入（样本中的 a）：行保留，状态取自 Run（如「已中断」）。是否已进入模型上下文无法确认，文案不做断言。
- 折叠规则变化加大了 `FOLD_VERSION`（17；按回合起点比较后为 19；手动压缩与回合外活动归属修正后为 20）。

### 4.3 回合终态（P2 已实施）

- 删除了 `applyObservation` 的通用空闲完成规则：所有后端都按回合结束事件完成。`completesOnTurnEvent`、`reportsTurnOutcome`、`expectsTurnOutcome`、`hookedTurns` 不再参与判断；两个特性在插件 API、`expectsTurnOutcome` 在 Run 契约里保留为已废弃字段，旧插件和旧数据照常加载，取值被忽略。
- 空闲收敛（`reconcileIdleRun`）合并为一档 `IDLE_RECONCILE_MS`（60 s）：Run 等到画面空闲满 60 s 仍没有结束事件，记为结果未确认。期间界面显示进行中（DELIVERY §6 规则 1 的方向不变）。
- 结果未确认不写进日志。设计时打算写 `meta.turn_ended(outcome_unknown)`，实现时发现两处问题：各后端的转写读取在写结束前都查 `hasTurnEnded`，日志里先有一条「未知」，迟到的真实结束就不会再写，今天能自我更正的情形会变成永久未确认；`LaneFold` 在 `meta.turn_ended` 处丢弃草稿，一个仍在运行、只是画面不显示忙的回合会被截断。日志只记 CLI 做了什么，「未知」是缺少这条记录，所以留在 Run 上；大纲的 `outcome_unknown` 从 Run 的阶段得出（`timeline/fold.ts`），迟到的结局照常更正 Run（`canApplyTurnOutcome`）。结果未确认的 Run 怎样重新打开见 §10.3。
- 「被后续回合取代」只对状态点名过本回合的 Run 生效（Run 上的 `timings.turnNamedAt`，随 Run 持久化，服务重启后仍有效）：这证明后端状态里的回合 ID 与回显带来的回合 ID 是同一套编号。重启时把结果未确认的 Run 重新打开，也只对这类 Run 做（`store/maintenance.ts`）。
- 后端驱动的契约：每个回合都要报出指明回合或 Run 的结束。来源可以是实时信号（hook、协议事件），也可以是对账（服务重启后读到 store 里该回合已答完）。只能看画面判断结束的后端，在驱动内部完成判断并指明回合，核心不接受无身份的结束。

### 4.4 证据隔离（P3 已实施）

- 不另设尝试号：一条消息至多写入一次（DELIVERY S1），写入栅栏就标定了它唯一的一次尝试。证据只认写入之后的：`busyAt` 只在 `input_sent`、`observed` 时记，`firstOutputAt` 只认基线序号之后的输出，空闲起点只在 `observed` 后开始计。
- 证据按回合归属（`session-machine.ts#ownTurn`）：状态的 `activeTurn`、输出事件的回合 ID 与 Run 的回合不同就不计入；Run 还没有回合 ID 时，指向我们另一条消息的回合、或已听到结束的回合，也不计入。
- 状态点名的回合属于先写入的消息（按写入栅栏的时间 `dispatchAt`，不按创建顺序：「立即发送」和重启后的引导会先写入后创建的 Run），或者这个回合的结束已经听到（`heardEnds`，覆盖停下的消息在 Run 结算后才被 CLI 记下、没有 Run 绑定到该回合的情形）时（`session-machine.ts#earlierTurn`），这条状态落后于那一回合的结束：不据此把较新的消息判为「被后续回合取代」，也不因它推迟空闲收敛。
- 结束丢失、又没有 Run 绑定到该回合时，落后的状态无法和下一条消息自己的回合区分。这是结束丢失的问题，由迟到的结束或空闲收敛处理，不在证据隔离里猜。
- P2 之后这些证据不再决定结局，`busyAt`、`firstOutputAt` 只用于统计（首字耗时）和旧客户端的忙碌判断；隔离的作用是让它们和「被取代」的判断不被前一回合污染。
- Cursor `interrupt` 结束时对 `paneBusyAt` 的重置保留，只服务没有 live tap 的兜底路径；有 tap 时停下的 run 按它的 request 隔离（§4.6）。

### 4.5 替换回合

Web 在 `/cancel`、`runs/:runId/cancel`、`interrupt-and-send` 和 `send-now` 上用 `delivery=stream`。服务端先校验目标和能力，按会话及 `requestId` 保存回执，返回 202。替换请求同时保存或保留原 Run，并返回它；同一事务把它拦在普通派发之外。旧客户端省略该参数，等待原有结局。

会话控制帧继续报告 `stopping`，并用 `control.stops` 报告对应请求的受理、停止、撤回、已经结束、未确认或拒绝。点击时已知回合便带回合和终端实例 ID（`terminalId`）。尚未绑定时用主消息的 `commandId`，栅栏前撤回，栅栏后在原回合绑定且仍活动时执行。停止绑定等待至多 15 秒，超过窗口、回合已变或终端实例已更换（新 `terminalId`）时释放等待；打开/关闭终端抽屉或 mux 重连引起的 `terminal.epoch` 递增不改变进程归属，不会令停止失效。锁内及写入前重新核对目标。放行替换前，如已确认停止但 Journal 写入失败，保留队列栅栏直到核对或补写。

对可以认领的前台回合，用户一次点击授权完成停止。actor 先采用该回合已有的结束证据。驱动在 5 秒内报告属于原生会话和原回合的取消受理证据（含协议响应或 TUI 已写入中断键 `Escape`/`Ctrl+C`）时，软停止可继续等结束证据，最多 13 秒；软停和回收共享 23 秒预算，并扣除单次事件循环卡顿造成的未计时延。受理回执只延长等待，不结算 Run。驱动已能确认结束时可提前结算。失去确认时，actor 通过统一运行时归属判定（`runMatchesStopRuntime`，校验会话、原生会话与 `terminalId`，不校验短写租约 `terminalEpoch`）核对归属后，关闭该会话的 CLI，包括它的后台任务和子 Agent，并把原 Run 结算为中断。回执仍为 `stopped`，Run 诊断写入 `NATIVE_STOP_FORCED`。清掉终端和进程绑定后才放行排队消息，原生会话 ID 供下一次启动恢复。原 Run 从停止到恢复都不回到可派发状态。

会话交给用户终端时，只释放 Riffet 的 Run，回执为 `stopped`，Run 提示可在该终端结束 CLI。保留终端接管期间的排队限制。用户终端结束或交还控制权后，排队消息继续。

终端后端用现有的终端回收入口结束会话的 CLI。Codex 和 TRAE 还释放该会话的 App Server，Droid 回收该会话的进程组。DSH 会话使用独立的桥进程，停止一个会话只关闭这条桥。强制关闭时，同一进程里的后台工作也会结束，Run 的诊断说明这个范围。

已开始执行的停止请求遇到租约变化或进程回收错误时，原 Run 释放运行状态，投递保留为未确认，排队仍受原栅栏约束。回执仍报告原故障，避免把尚未证实的进程退出写成已确认停止。

普通流式停止从服务端受理后分段计时，预算统一取自 `SERVER_BUDGET`。已有结局可以直接返回；各段提前完成就立即前进。

| 阶段 | 上限 | 超时后 |
|---|---|---|
| 按 `commandId` 等原回合绑定 | 15 秒 | 已知原 Run 且仍在运行时结算为中断，保留未确认的写入栅栏 |
| 等会话锁 | 3 秒 | 放弃本次锁请求的操作，迟到的锁不再写键 |
| 检查驱动能否指定软停目标 | 1 秒 | 使用当前运行时的已核实归属来停止 |
| 已绑定回合的软停 | 无受理证据 5 秒；原回合协议受理后最多 13 秒清醒时间 | 按已有结束证据结算，或升级回收已核实归属的运行时 |
| 回收进程和转写连接 | 至多 18 秒，且不超过软停与回收合计 23 秒的剩余时间 | 停止回执结算为未确认，原 Run 退出运行状态。尚在收尾的旧运行时继续挡住拉起，直到收尾退出 |
| 等 Journal 写入 | 3 秒 | 已有结局继续有效，Journal 可按原回合核对和补写。已经回收 CLI 的队列可以继续 |

总上限为 15 + 3 + 1 + 23 + 3 = 45 秒，已绑定的请求省掉第一段，上限为 30 秒。软停用了 13 秒时，回收剩 10 秒；无受理证据的 5 秒软停仍给回收 18 秒。

| 后端 | 可延长窗口的取消受理正证据 | 结束证据 |
|---|---|---|
| Claude Code | 主回合成功写入 `Escape` 中断键后上报 `onAccepted` | Stop hook / 原回合 Journal |
| Codex、TRAE | 原 thread / turn 的 `turn/interrupt` 成功响应 | 原 turn 的 completed 通知和 Journal |
| Pi | 原 entry 的 `abort` 成功响应 | `agent_settled` 和 Journal |
| DSH | 当前没有提前受理回执；`session/interrupt` 响应已经等待 `whenIdle` | 原回合 Journal |
| Droid | 原活动 user-message 的 `droid.interrupt_session` 成功响应 | 原回合的协议结束和 Journal |
| Antigravity | 原 cascade / execution 的 `CancelCascadeInvocation` 成功响应 | 原 execution 的协议结束记录 |
| Cursor | 主回合成功写入 `Ctrl+C` 或审批取消键后上报 `onAccepted` | 原回合的 hook、原生存储和 Journal |
| Grok | 当前没有提前受理回执，使用无回执窗口 | StopCancelled hook / 原回合 Journal |

健康停止实测（2026-12-09，macOS，真实 CLI + 假 LLM）：普通轮每种支持状态 5 次，共 130 次；高负载三个后端并行，快的后端补跑以维持并发，计入补测共 193 次。所有有效停止均软停结算，NATIVE_STOP_FORCED 为 0。Droid 高负载有两次准备阶段已无活动前台回合，未发停止，单列并补齐有效采样。Pi 未提供子调用工具。Grok 的 Task 子调用直接按原生工具表验证。

| 后端 | 状态 | 普通 n；min / p50 / max（ms） | 高负载 n；min / p50 / max（ms） |
|---|---|---|---|
| claude | 文字流 | 5；236 / 239 / 240 | 5；200 / 222 / 746 |
| claude | 长工具 | 5；191 / 722 / 1081 | 5；203 / 211 / 1050 |
| claude | 子调用/后台 | 5；247 / 255 / 348 | 5；405 / 506 / 655 |
| codex | 文字流 | 5；52 / 52 / 53 | 5；52 / 53 / 56 |
| codex | 长工具 | 5；53 / 54 / 459 | 5；53 / 53 / 105 |
| codex | 子调用/后台 | 5；52 / 53 / 55 | 5；53 / 59 / 105 |
| TRAE | 文字流 | 5；52 / 53 / 54 | 5；52 / 53 / 56 |
| TRAE | 长工具 | 5；51 / 53 / 53 | 5；51 / 153 / 609 |
| TRAE | 子调用/后台 | 5；51 / 53 / 54 | 5；51 / 103 / 155 |
| pi | 文字流 | 5；159 / 205 / 206 | 10；166 / 207.5 / 212 |
| pi | 长工具 | 5；155 / 156 / 166 | 10；155 / 183 / 207 |
| pi | 子调用/后台 | 未提供子调用工具 | 未提供子调用工具 |
| dsh | 文字流 | 5；52 / 54 / 58 | 10；52 / 53 / 104 |
| dsh | 长工具 | 5；53 / 53 / 199 | 10；53 / 54 / 57 |
| dsh | 子调用/后台 | 5；53 / 53 / 54 | 10；52 / 52.5 / 59 |
| droid | 文字流 | 5；202 / 204 / 205 | 14；202 / 206.5 / 1178 |
| droid | 长工具 | 5；204 / 205 / 209 | 15；204 / 208 / 3957 |
| droid | 子调用/后台 | 5；203 / 204 / 206 | 14；203 / 205 / 2488 |
| antigravity | 文字流 | 5；319 / 323 / 769 | 5；357 / 2027 / 3696 |
| antigravity | 长工具 | 5；351 / 1002 / 1387 | 5；389 / 1575 / 6684 |
| antigravity | 子调用/后台 | 5；316 / 322 / 391 | 5；405 / 1087 / 2426 |
| cursor | 文字流 | 5；312 / 316 / 326 | 5；329 / 330 / 346 |
| cursor | 长工具 | 5；313 / 317 / 815 | 5；317 / 321 / 326 |
| cursor | 子调用/后台 | 5；314 / 316 / 329 | 5；322 / 326 / 336 |
| Grok | 文字流 | 5；186 / 220 / 1264 | 10；170 / 206.5 / 866 |
| Grok | 长工具 | 5；179 / 198 / 1274 | 10；174 / 180 / 725 |
| Grok | 子调用/后台 | 5；174 / 772 / 2112 | 5；184 / 195 / 625 |

耗时从服务端停止请求到驱动结束确认或 Journal 已保存的具名结束回执。Journal 轮询分辨率为 50 ms，表中取确认读到时的上界。受理回执不算结束。Antigravity 的长工具最大值为 6684 ms，Droid 为 3957 ms；无提前受理回执的 Claude、DSH、Cursor、Grok，全部状态最大值分别为 1081、199、815、2112 ms，5 秒仍有至少一倍余量。

绑定等待保护原命令认领，锁等待保护同会话单写入方，能力检查保护具名停止的协议选择，软停等待保护具名结局，回收等待保护进程退出与转写释放，Journal 等待保护持久结局。锁内归属核对和进程退出证据仍然保留。能力检查实测只需 0–2 ms，提前与锁等待并行的收益很小；软停与强停按顺序发起，软停撤销后的观察收尾可以与回收重叠。休眠、服务不可运行和受理前的网络时间不计入。替换发送另有它自己的停止确认和保序规则。

| 释放输入遇到的情况 | 自动处理 | 用户可以做什么 |
|---|---|---|
| 原命令尚未绑定，或等待会话锁过期 | 仍在写栅栏前时撤回。若已写入，等具名回执、进程退出或其他既有的投递放行证据 | 检查原 Run 状态。归属可核实时，可以结束该会话的 CLI 并释放输入 |
| 停止期间回合或终端租约变了 | 停止不会作用于新的回合。原投递由具名结局或已经退休的绑定收敛 | 刷新并检查旧 Run。若仍绑定同一会话且可识别 CLI，确认「结束 CLI 并释放输入」 |
| 进程回收报错、超时或缺少退出证据 | Run 结算，确认前保留写入栅栏。若收尾仍在执行，禁止拉起新的 CLI | 使用 `release_input` 提供的操作。明确结束运行时时核对该次 Run、当前原生会话及终端租约，版本变化就拒绝并要求重新查看 |
| 会话交给了用户终端 | 只结算 Riffet 的 Run。终端进程退出或交还后，持有关系解除 | 在该终端停止 CLI，随后交还会话。交还动作的版本绑定这次终端持有，仍有进程时提示先结束 |
| 已具名确认的停止暂时写不进 Journal | 停止证据保存在停止回执，稍后可核对和补写，已获得证据的 Run 保留结局 | 检查原 Run 状态，触发安全核对 |

`release_input` 由 `SessionActor` 根据 Run 诊断和当前绑定生成。知道当前 CLI 归属时可用现有 Run `resolve` 路由执行 `end-runtime`。用户终端使用带 `releaseToken` 的现有终端持有解除路由，它只在原进程退出之后交还。两个操作都核对回执中的版本令牌。

Cursor 的当前回合在底栏显示 CLI 错误且恢复了完整的已投递草稿时，按同一回合保存错误。只在同一终端租约、同一原生回合且浏览器没有占有终端时清理相符的草稿。附带的对话框选项行由 CLI 错误读取器截掉。

回执保存在 SQLite。重启时重新检查尚未进入写入阶段的受理请求；已进入写入阶段的请求只核对证据，补写已知结局。同一个 `requestId` 只关联原始目标和原替换 Run。

`replaceTurn` 的步骤与每步的结局：

| 步骤 | 前进条件 | 失败去向 |
|---|---|---|
| 停止 a | a 的具名结局已写，或确认 a 未被 CLI 记录 | 回执给出未确认或拒绝；已存在的 b 保留在队列，新替换可从失败行恢复。已确认停止但缺 Journal 时继续拦住 b |
| 写入 b | 写入栅栏提交（同时写 `meta.input`） | 按 DELIVERY §3 |
| 等待 b 的回执 | 回执带新回合 ID | `uncertain` |

a「未被 CLI 记录」的判定由后端驱动给出（Cursor：store 和 live tap 都没有 a 的 request id，而下一个回合已开始）。

现状（P3 核对）：仓库内没有后端声明 `sendsNow`，「直接发送」都走 `actor-interrupt-execution.ts#performInterrupt` 的先停后发：停止确认后结算 a（`settleInterrupted`）并写 `meta.turn_ended(interrupted)`（`endInterruptedTurns`），b 回到队列再按普通发送写入，与上表一致。声明 `sendsNow` 的插件走原子替换，旧回合要等到 b 带新回合 ID 的回执才结算，否则报 `NATIVE_STOP_UNCONFIRMED`。b 的证据从它自己的写入开始收集（§4.4）。

### 4.6 Cursor 的回合信号

现在的判定依次看画面、store 和 live tap，画面权重最大。改为按回合 ID 分层：

1. **协议流结束**：live tap 从 agent 流读到 request id（回合开始）和 `InteractionUpdate.turn_ended`（字段 14，回合结束），写入 live 文件。现在 turn_ended 只用于记用量（`usage_observations`）和封口。
2. **协议流中断与 CLI 报错**：流关闭而没有字段 14 时，live tap 记下该 request id 的流已中断；画面上的 CLI 错误文本（`watch.cliError`，已按 store 回合归属）给出失败原因。两者合起来结束为失败。
3. **store**：该回合已答完（`Transcript.turnState` 为 `answered` 或 `superseded`），用于服务重启后的对账和 live tap 缺失时（CLI 不是由 Riffet 启动、未注入 tap）。
4. **画面**：只用于对话框识别和进程存活，不参与回合开始和结束。

P4 的实现：

- live tap（`plugins/riffet/cursor/assets/live-tap.cjs`）在每个 run 的 live 文件里写 `turnEnds: true`，收到字段 14 时写 `ended`，流在此之前关闭（停止、网络错误、重试）时写 `broken`。旧 tap 写的文件没有 `turnEnds`：升级前启动的 CLI 照旧走第 3、4 层，直到它重启。
- 第 1 层（`native/service.ts#observeSettledTurn`、`settleEndedTurn`）：live 文件的回合就是 store 最后的回合、并且 `ended` 已写时，store 一有答案就结束这一回合，不等画面空闲和 3 s 静默；流仍开着时，画面空闲、store 看似答完都不结束它。
- 第 2 层：流 `broken`，或画面上出现这一回合的 CLI 错误时，交回原来的画面加 store 判断，错误文本给出失败原因。
- CLI 自己发起的回合（后台任务完成后的通知回合）在 store 里没有 request id，hook 桥却按 generation id 记它为当前回合。store 里没有提示指名的那条流就是它的流（`turn-evidence.ts#protocolTurn`），字段 14 照样结束它。这类回合可能停在确认通知的工具调用上，没有最终答案：协议流结束、store 读完且静默 3 s 后结算，不再要求 store 看似答完；store 也不再因为最后一条是工具结果就一直算「等待回复」挡住发送。
- 状态：流开着就是忙（`live.ts#cursorLiveOpen`），不管画面和 store 走到哪一回合；只有 tap 不跟这一回合时，才用 store 的增长推断被隐藏的回合（`transcriptWorking`）。
- 停止：确认停下后，那个 run 的流可能还在服务端收尾（实测 9 次中断里 2 次仍收到字段 14），它不算忙，也不挡结算（`native/service.ts#openUnstopped`，按 `stoppedLiveSteps` 的 request 比较）。停止和发送前的「还有回合在跑」检查（`hasActiveLiveStep`）仍只看正在输出的步骤：画面空闲时 Ctrl+C 不会发出，若也等流结束，停止只能超时。
- HTTP/1.1 的流请求在拿到响应之前失败或被中止，也记为 `broken`；否则文件一直显示流开着，状态卡在忙。
- 字段 14 之后又开始新步骤（字段 16），`ended` 撤回：这一回合还没完。
- 没有 tap 的兜底路径保留停止时把 `paneBusyAt` 设为当前时刻的时间栅栏。设计时打算换成按 store 回合的栅栏，评审发现 store 没有 request id 的回合（CLI 自己发起的任务通知回合）会因此永远不算隐藏回合，停止时留在画面上的错误也会被重新当成当前错误；有 tap 时回合由流隔离，兜底路径不值得为此冒险。
- 字段 14 本来就在解析（用量记录），协议解析没有变化，不需要补 `pnpm record` 录制。

#### 实测：字段 14 的到达率（2026-11-27）

数据：生产库 `usage_observations` 与 `runs` 对照。范围是 2026-11-13（第一条用量观测）至 2026-11-27 的 Cursor 普通消息，共 994 条，均经网关提供商。

| 回合结局 | 条数 | 收到字段 14 |
|---|---|---|
| 正常完成 | 975 | 973（99.8%） |
| CLI 报错失败（网络错误、连接卡住、鉴权失败、服务端错误） | 9 | 0 |
| 中断（用户停止、被取代、结果未确认） | 9 | 2 |

- 正常完成的回合，字段 14 是可靠信号。未收到的 2 条属于同一会话的相邻两轮，推测当时的 CLI 进程没有注入 tap，由第 3 层兜住。
- 失败的回合不会收到字段 14，必须靠第 2 层。
- 中断由 Riffet 自己的停止路径写结束（DISPATCH-ARCHITECTURE A3），不依赖字段 14。

拿协议流的结束时间和 Riffet 当时的结算时间相比（973 条）：

- 中位数上，协议流比 Riffet 早 4 s（Riffet 要等画面空闲加 3 s 静默）。
- Riffet 比协议流早结算超过 10 s 的有 6 次（37 s 到 659 s，含样本故障）：这一轮还在跑就显示了「已处理」。
- Riffet 比协议流晚结算超过 30 s 的有 5 次（531 s 到 992 s）：这一轮早已结束，界面还在转圈。

两类错误在两周里共 11 次，都由「结束看画面」造成，改用第 1 层后都会消失。

### 4.7 可观测性

dispatch 日志的 `event=run` 带 `turn`（Run 绑定的回合）和 `source`（P2 已实施）。`source` 是调度器当时在处理的消息：`status`（状态）、`echo`（回显）、`turn_end`（结束事件）、`events`（其他事件）、`wake`（定时或派发）、`settle`（自己的操作返回）。空闲收敛、进程退出、被取代从 `to` 的阶段区分（`turn_outcome_unknown`、`runtime_exit`）。结束事件来自 hook、协议还是 store 要由驱动给事件打标，留到 P4 与 Cursor 分层一起做。

时间线折叠在合并回执失败时记一行（`commandId`、回显的 nativeId），未实施。

## 5. 各后端现状与改动

| 后端 | 结束信号 | 指明回合 | 回显关联 | 服务重启 | 是否受通用空闲规则影响 | 需要的改动 |
|---|---|---|---|---|---|---|
| Claude | Stop / StopFailure hook；转写的 `turn_duration`、Stop 汇总、中断标记（`claude/rows.ts`） | hook 的 `promptId` 可缺省；转写结束带回合 | 回显带 `commandId` | CLI 继续运行；hook 记忆丢失，靠转写结束行，否则空闲收敛 | 否（`reportsTurnOutcome` 命名回合后设 `expectsTurnOutcome`）；回合未被命名时是 | P2：转写读不到时，hook 报的结束按 `commandId` 直接发给 Run（`claude/runtime.ts#onTurnEnded`）；读得到时仍等转写结束行 |
| Codex / TraeX | app-server `turn/completed`；读历史时 `settleOutcome` | 是，RPC 回合 ID | 带标记的消息 ID | app-server 独立运行，重读线程补出结束 | 否（`completesOnTurnEvent`） | 无 |
| pi | 自身会话 JSONL 的回合结束；进程退出由 `finishDelivery` 结束 | 是：`finishDelivery` 用提示条目 ID 结束回合，与转写的回合 ID 相同；没有条目 ID 时按 `commandId` | 带 `commandId` | 不跨重启，重启前须无在途回合 | 否 | 无（核对后确认已指明回合） |
| chat | 自己写的回答记录带状态 | 是 | 带 `commandId` | 进程内；启动时把未结束回合记为中断 | 否 | 无 |
| Droid | JSONL `agent_turn_outcome`、实时 `agent_turn_completed` | 是，回合 ID 为发起它的用户消息 ID | `commandId` 在 `nativeAliases` | 不跨重启 | **是**（未声明 `completesOnTurnEvent`） | 只需删除通用规则，信号已具备 |
| DSH | 会话记录 `turn/end`（`reason.kind`） | 是：结束事件带 `commandId`，日志的回合结束带回合 ID（`dsh/journal-source.ts`） | 带 `commandId` | 不跨重启 | **是** | 无（核对后确认已指明 Run） |
| Cursor | hook（经网关时只有本地工具 hook）；协议流的字段 14；流中断或无 tap 时：画面空闲 + store 答完 + 静默 3 s | 是：都结束 store 的回合，带 `commandId` 和回合 ID（`cursor/backend/steer.ts`） | 文本匹配（`untaggedEcho`） | CLI 继续运行；无 hook 记忆时从前台 Run 推断活跃回合 | 是（回合未被命名时） | P4 已实施（§4.6） |
| Antigravity | 守护进程轨迹步骤的终态（`_DONE`、`_ERROR`、`_CANCELED`） | 是，`executionId` | 服务端写的回执带 `commandId` 和回合 | 守护进程独立运行，重读轨迹补出结束 | 否（`completesOnTurnEvent`） | 无 |

要点：

- 「是否受通用空闲规则影响」一列是 P2 之前的情况，P2 删除了这条规则。核对后 Droid、DSH、pi 的结束事件都已指明 Run 或回合，不需要额外工作。
- Claude 和 Cursor 是两个依赖「回合已被命名」才不走通用规则的后端，P2 之前它们在回合未被命名时（重启后、经网关、替换回合时）都会被画面空闲提前结算。样本故障就是 Cursor 的这一情形。
- 回显关联只有 Cursor 用文本匹配。T2 下文本匹配只建立关联；匹配失败时用户行仍在，只是缺回合 ID，与样本中 a 的处理一致。

## 6. 客户端

- 行全部由服务端折叠下发，四端不再自行放置用户行。
- 写入栅栏之前的本地占位行使用 `user:<commandId>`，与日志行同键。
- 回合状态读 `TurnOutlineV3.status`，不再从 Run 状态推断「已处理」。
- Web 收到受理后等控制流和 Run 结局。原 Run 的未确认状态沿用「检查状态」「继续」入口。请求或响应丢失时按本地保存的原 `requestId` 重放。

Mac：W，原生实现。Android、iPhone 和 Mac 在收到受理响应后继续编辑草稿，由 `control.stops` 中同一请求 ID 的回执结束等待。重连和重新打开会话从 `hello` 恢复未结算请求。快照中缺少回执时，客户端用 Outbox 中的原请求和 ID 核对。

### 多服务器

停止属于 A 类会话操作。会话列表和搜索保留原归属，Web 经统一 API 层向该会话所在服务器发请求，离线时用现有会话提示。沿用原路由和链接策略，ID 沿用会话、Run 和命令 ID；入口只持有会话流和浏览器里的待重放记录。手机和 Mac 按会话 ID 路由停止请求、终端查询和状态流，本地刚发出的 Run 也沿用会话归属。目标会话的控制快照含 `stops` 字段时走流式停止，空数组也表示支持。旧对端保留同步接口，只按原有回合或终端目标停止。此次没有新增插件扩展点、助理工具、提醒或远程控制权限。

Mac：W，沿用同步接口。iPhone 和 Android 同样沿用同步接口。

## 7. 迁移

| 阶段 | 内容 | 删除 | 验收 |
|---|---|---|---|
| P0 | 样本故障写成用例，以 `it.fails` 标为已知缺陷：`dispatch.property.test.ts` 的模拟 CLI 加「画面不显示忙」，检查「Run 不早于本回合结束完成」（该性质同时加进原有性质，原有调度下成立）；`timeline/service.test.ts` 检查「写入过栅栏的消息不从时间线消失」 | — | 两个用例在当前代码上失败；修好的阶段把 `it.fails` 改回 `it` |
| P1（已实施） | `meta.input` 写入与 `inputEntry`；有 `inputEntry` 的 Run 按日志位置放置；客户端占位行键已是 `user:<commandId>`，无需改动 | 对有 `inputEntry` 的 Run 不再使用时间比较；旧规则只服务旧 Run | P0 时间线用例改为 `it` 并通过；`sync/sent-input.test.ts` 检查记录先于回显、只记一次 |
| P2（已实施） | dispatch 日志加 `source`、`turn`（§4.7）；结局只来自指明回合或 Run 的结束事件；空闲收敛合并为一档，结果未确认留在 Run 上（§4.3）；Claude 转写读不到时按 `commandId` 报 hook 的结束 | 通用空闲完成规则；`completesOnTurnEvent`、`reportsTurnOutcome`、`expectsTurnOutcome` 不再参与判断（保留为已废弃字段）；`hookedTurns` 改为只服务「被后续回合取代」、随 Run 持久化的 `timings.turnNamedAt`；`IDLE_OUTCOME_GRACE_MS` | P0 调度用例改为 `it` 并通过；`dispatch.property.test.ts` 的模拟终端 CLI 按回合报结束；各后端测试 |
| P3（已实施） | 证据按写入和回合归属（§4.4）；核对 `replaceTurn` 与 §4.5 一致 | 写入前（`dispatching`）的忙碌证据；落后状态对「被取代」的触发 | `dispatch.property.test.ts` 加「停止后立刻发送」：停下的回合仍有输出、状态仍点名它，检查证据不串到下一条、下一条不被判为结果未确认；「回合开始前画面空闲」由 P0 的 `hide` 覆盖；模拟 CLI 还会丢失结束事件（`loseEnd`、`lateEnd`），终端 CLI 的状态也点名回合 |
| P4（已实施） | Cursor 按 §4.6 分层；live tap 记录回合结束与流中断；`paneBusyAt` 的时间栅栏换成回合栅栏 | tap 跟着的回合不再由画面判定；`interrupt` 对 `paneBusyAt` 的重置 | `live-tap.test.ts`（结束与中断）、`service-configure.test.ts`（流开着不结算、结束即结算、中断交回画面）；待做：升级并让 CLI 重启后，按 §4.6 的方法重跑对照，目标提前或滞后结算 0 次 |

每个阶段删除对应的旧规则，不与新规则并存。

已有会话的日志里没有 `meta.input`。日志只追加，无法在旧位置补写。切换之前创建的 Run 继续用现有的放置规则，切换之后创建的 Run 只走 `meta.input`；判断依据是 Run 有没有对应的 `meta.input`，不按时间。旧规则只服务旧数据，不再修改。

## 8. 范围之外

- 多服务器：行由会话所在服务器折叠，经链接只读，不新增路由。
- Mac：W 类，随同步协议生效，无单独改动。
- 性能：每条消息多一条日志事件；正文超过 `STORAGE_BUDGET.journalInlineBytes` 按 blob 存。

## 9. 已定事项（2026-11-27）

1. 旧会话的 Run 沿用现有放置规则，只对切换之前的 Run 生效（§7）。
2. Cursor 在四层信号都缺失时（store 解码失败、CLI 格式变化且没有 tap），等空闲收敛记为结果未确认，不再按画面空闲记为完成。
3. CLI 未记录的输入显示为「已中断」，不断言模型是否收到。
4. 字段 14 经网关可靠，见 §4.6 实测；P4 不需要另做前置验证。

## 10. 极端场景：回合链、推断结局、挂起与运行状态（2026-11-28）

### 10.1 样本故障（Cursor 会话，合盖睡眠）

| 时间（UTC） | 事件 | 来源 |
|---|---|---|
| 11:42:43 | 消息写入终端，回执把 Run 绑到 request `c4f7…` | dispatch 日志 |
| 11:42:45–11:48:20 | Mac 合盖睡眠；服务日志 `event loop blocked { blockedMs: 334348 }` | `pmset -g log`、服务日志 |
| 11:48 | CLI 的请求在睡眠中断开，CLI 以新 request `f497…` 重发同一条提示，请求头 `x-original-request-id` 是 `c4f7…`；store 只记下 `f497…` 的提示 | chat store、live 文件 |
| 11:48:41 | live tap 把重发记为回合 `c4f7…`、步骤 `f497…:n`；转写读取器的草稿找不到同名步骤，`endLivePrompt` 以 `interrupted` 结束 `c4f7…`，Run 记为 `provider_cancelled`（「已停止」） | dispatch 日志、`backend/transcript-source.ts` |
| 11:48:56 起 | `retiredBarrier` 让 store 的后续写入被当成冲突，日志三次 `identity-changed` 重建，每次把同一 live 文件重新起草成回合，提示显示两遍 | journal 日志 |
| 之后 | CLI 在 `f497…` 下照常工作（提问、回答、写文件）；没有 Run 认领它，会话状态一直 `running` | 终端画面 |

同类问题的排查（2026-11-28，全部后端）：

| 后端 | 同类问题 | 其他风险 |
|---|---|---|
| Cursor | 有：断线重发（不必睡眠，网络重置即可）、停止后重试 | 同文本两次无法绑定；`Date.now()` 窗口在唤醒后一起到期 |
| Antigravity | 有：执行器以 CHAINED、EARLY_CONTINUE 结束时 Run 记为完成，新 execution 没有 Run（`transcript.ts` 的终止原因映射） | 停止不能指定回合 |
| Claude | 无 | 被下一条提示顶掉的回合报为完成（`runtime.ts#onTurnEnded` 的 `superseded`）；唤醒后几秒内 hook 因心跳过期被丢 |
| Codex、TraeX | 无 | `turn/start` 期间开始的任何回合都绑到在发的消息（`turns.ts#bindDispatchedTurn`）；重启后读到的临时 `interrupted` 会结算仍在运行的回合 |
| pi、chat、Droid、DSH | 无 | 计时窗口的低风险问题 |

回合 ID 由 Riffet 生成或来自 CLI 持久记录的后端天然安全；CLI 临时生成回合 ID 的（Cursor request、Antigravity execution）会把同一个用户请求拆成多个 ID。

### 10.2 结构原因

1. Run 一次只绑一个原生回合 ID，且只写一次（`actor-observations.ts` 的回执绑定）；插件契约没有「新回合接续旧回合」的说法。
2. 驱动把缺席、被顶掉、临时状态推断成终态（`endLivePrompt`、Claude 的 `superseded`、Antigravity 的 CHAINED），绕过了 T3、T4。
3. 结果未确认的两个写入点（空闲收敛、被后续回合取代）都写 `delivery: 'cancelled'`，而重新打开的分支要求 `uncertain`，§4.3 说的「迟到的状态重新打开」实际不会发生；`provider_cancelled` 只能被同一回合 ID 的更正撤回。
4. 「是否在跑」有三个来源：会话状态（`deriveSessionState`，看 CLI）、调度阶段（看 Run）、大纲（看日志标记再看 Run），没有对账。没有 Run 也没有开始标记的回合，大纲默认「已处理」。
5. 计时都用墙钟差值。睡眠或事件循环卡住之后所有窗口同时到期，判定用的还是之前的证据；`loop-health` 测到停顿只写日志。
6. 日志重建（`identity-changed`）丢掉服务端写的 `meta.input` 和 `turn_started.runId`，Run 的位置退回旧的按时间放置。

### 10.3 不变量

- **T7 回合链。** 一条消息对应一条回合链：CLI 把同一个请求换 ID 继续（断线重发、链式执行、提前续接）时，驱动报「`to` 接续 `from`」（`LaneWriter.turnContinued`，日志里是带 `continues` 的 `meta.turn_started`）。核心把 Run 的 `nativeTurnId` 换成新 ID，旧 ID 记进 `previousTurnIds`；之后的证据、结束、回显都按新 ID 归属，旧 ID 迟到的结束不再结算这条 Run。仍点名旧 ID 的状态算滞后，不据此判定被后续回合取代：按 Run 的 `previousTurnIds`，以及会话记住的近期接续（接续早于 Run 绑定回合时只有后者）。点名旧 ID 的停止和停止回执仍对这条 Run 生效（`actor-observations.ts#turnChain`）。接续只来自 CLI 或协议给出的关联（请求头、执行器字段），不按文本或时间猜。接续回合的提示行带上原回合提示的别名（Cursor 是 `request:<原 ID>`），时间线把两次回显合成一行。
- **T8 推断不产生终态，推断的结论可以撤回。** 驱动只报指明回合、由 CLI 或协议给出的结束。暂时缺席（草稿找不到对应步骤，但 CLI 仍在这个回合上）、只凭 hook 看到被顶掉、重启后读到的临时状态不报结束，交给核心的空闲收敛记为结果未确认。CLI 自己的记录里出现下一条提示（Claude 的转写、Cursor 的 store）不证明上一回合完成：Claude 主车道上，上一回合有结束行或已记录的 hook 结局时按记录结算，没有时与 CLI 退出、转去别的请求一样，算 CLI 丢弃了它，以 `interrupted` 结束，Run 记为结果未确认，之后的接续仍可重新打开。重新打开的条件：
  - 同一回合链收到接续（T7）：结果未确认、`provider_cancelled`、`provider_failed`、`runtime_exit` 都重新打开为运行中。
  - 状态点名该回合正在运行（忙或等待确认），且该回合的结束没有被听到：只重新打开结果未确认。驱动报过的结局由驱动撤回（`turnReopened`）或由接续推翻。
  - 不重新打开：用户停下的回合（停止回执或停止结算的 `interrupted`）；停止进行中而这条 Run 不是它的目标（证据记为结果未确认，停止结束后按当时的状态再判断）；之后已有消息写入或正在写入（迟到的证据只把 Run 换到新 ID，结局记为结果未确认）。比较的是写入栅栏的时间，不是创建顺序。
- **T9 计时按清醒时间。** 核心和驱动的判定窗口（回执确认、空闲收敛、静默结算、CLI 忙的退避）都用 `awakeClock.elapsedSince(at)`：从墙钟差值里扣掉进程挂起的时长。挂起由心跳检测：心跳比预定晚到超过 `SUSPEND_GAP_MS` 记为一次挂起（墙钟被向前校准也会被当成挂起，只会让窗口多等），不论原因是睡眠还是事件循环卡住，挂起期间没有处理过任何证据。检测到挂起后发出恢复通知，调度器对每个会话清空空闲起点、重读一次状态再推进；转写照常由各自的读取循环跟上。持久化的时间戳仍是墙钟，扣除只在进程内计算；重启不保留挂起记录。
- **T10 运行状态有单一结论，无主回合可见。** CLI 正在跑、但没有 Run 认领的回合，大纲显示为进行中而不是「已处理」：日志有开始标记且没有结束标记的回合是进行中（转写源按 G3 给每个回合写开始标记，大纲的规则已经如此，不另改）。日志重建后读回当前时，为尚未结束的 Run 在新日志里重写 `meta.input`，位置在重读的历史之后。
- **G3 的修订。** 日志约束 G3 要求非末尾回合都有结束标记；被另一回合接续的回合（有指向它的 `continues`）不再需要自己的结束（`journal/ingest-contract.ts`、Cursor 插件的 `testing/ingest-checks.ts`）。

### 10.4 各后端的改动

| 后端 | 改动 |
|---|---|
| Cursor | live tap 在请求头带 `x-original-request-id` 且与本次请求不同时写 `request`（`assets/live-tap.cjs`）；转写读取器记下 `[原始, 重发]`（`LaneState.chains`），store 以重发的请求记下提示时报接续，并给提示行加上原始请求的别名（`backend/transcript-source.ts#step`）；live 步骤暂时不可起草、但 live 文件仍点名该回合时保留提示草稿；store 越过它的位置或 CLI 退出时，没有被接续的回合以 `interrupted` 结束（`endLivePrompt`）；第 1 层判定、`turnState`、`requestStarted` 按回合链比较（`native/live.ts#cursorLiveTurnIs`）；静默结算按清醒时间 |
| Antigravity | CHAINED、EARLY_CONTINUE 不结束回合；下一个 execution 按 agy 自己的顺序（下一条执行器记录与步骤里出现的下一个 execution 一致）报为接续（`transcript.ts#mapAgySnapshot`）；下一个 execution 出现但对不上时按完成结束；下一个还没出现时回合保持开着；agy 此时退出，Run 由空闲收敛记为结果未确认，日志里的回合没有结束（已知缺口） |
| Claude | 只凭 hook 看到被顶掉（`superseded`）时不报 Run 终态（`runtime.ts#onTurnEnded`）；转写里的下一条提示行结束上一回合：有具名结束按记录，没有时写 `interrupted`（`lane-read.ts#open`），Run 记为结果未确认。完整导入保留 scratch 中已有的结束 |
| Codex、TraeX | 发送期间开始的回合只在用户项带本条消息标记、或 `turn/start` 应答给出该回合时认领（`turns.ts#bindDispatchedTurn`）；审批请求不再认领 |
| 核心 | 接续与重新打开（`session-machine.ts#continueTurn`、`reopenNamedTurn`）；停止结束后重读状态（`actor-interrupt.ts`）；清醒时钟（`packages/plugin-api/src/kit/awake-clock.ts`）接入回执确认、空闲收敛、CLI 忙的退避和调度时刻（`lane.ts#nextLook`），恢复通知让每个会话清空空闲起点并重读状态（`session-actor.ts#resumed`）；重建后重写 `meta.input`（`sync/sent-input.ts#rejournal`） |

### 10.5 迁移

| 阶段 | 内容 | 验收 |
|---|---|---|
| P5（已实施） | 契约：`AgentTurnEdge` 的 `continued`、`LaneWriter.turnContinued`、Run 的 `previousTurnIds`；核心处理接续与重新打开；修好结果未确认的重新打开 | `dispatch.property.test.ts` 的模拟 CLI 加「换 ID 重发」：检查 Run 跟到新 ID、最终按新 ID 的结局结算、提示不重复 |
| P6（已实施） | Cursor、Antigravity 报接续；各驱动去掉推断的终态（Cursor 缺席、Claude 被顶掉）；Codex 去掉按到达顺序认领 | Cursor 的 `live-tap.test.ts`、转写读取的接续用例；各后端已有测试 |
| P7（已实施） | 清醒时钟接入核心与 Cursor 驱动；恢复通知触发重读 | 模拟 CLI 加「挂起」：挂起前开始的窗口在恢复后不立刻到期 |
| P8（已实施） | 重建后重写 `meta.input`；大纲的无主回合由 G3 保证，不另改 | 已有时间线与同步测试 |

每个阶段删除对应的旧规则，不与新规则并存。

验收（2026-11-28）：`dispatch.property.test.ts` 加了 `resend`、`resendAfterEnd`、`lagResent`、`suspend` 四种步骤，检查「CLI 换 ID 继续的请求不显示为已停止」「仍点名旧 ID 的状态不把它记为结果未确认」「挂起期间不让窗口到期」。去掉接续处理、旧 ID 的归属或清醒时钟，对应的检查都会失败。默认种子和多个 1500 次的种子都通过。转写读取的接续用例在 `plugins/riffet/cursor/backend/transcript-source.test.ts`，Antigravity 的在 `plugins/riffet/antigravity/transcript.test.ts`。

未验证：Cursor 重发时 `x-original-request-id` 的取值来自代码和样本会话的 live 文件，没有抓到真实请求头；macOS 睡眠期间 Node 的计时器是否暂停没有实测，清醒时钟靠心跳检测，不依赖这一点。

已知缺口：Cursor 重发期间排队等待的引导消息被拒绝（「Cursor started another generation」），不转到重发后的请求，`DeferredSteerInputs` 还不能改投目标回合；改动前它们同样被拒绝或一直等到回合结束。


### 原生 steer 的队列栅栏

驱动在写入边界要求独立释放证据时，原生 steer 在原回合结束、换回合和重启后仍占住队列，直到原生回执、驱动证明未投递后自动转入 fallback，或用户安全释放。明确的普通新请求回执把同一 Run 绑定到 CLI 实际启动的回合并记录 fallback 时间。等待中的替换消息先于需要重新出队的 fallback。详见 [Cursor 原生投递与结算](STEER.md#cursor-原生投递与结算)。

## 11. 阻塞

`SessionControlSnapshot.blockage` 说明当前哪项操作在等什么。字段缺省表示服务器或后端暂未接入，`null` 表示当前无阻塞。`operation` 表明受影响的操作，`reason` 是稳定的原因代码，客户端据此生成文案。`target` 带受影响的 Run、配置版本或回合身份。`context` 带原因细项、任务数或确认所需的任务名称。

`SessionActor` 是唯一写入方。驱动报告当前 CLI 的状态和可校验的动作证据，`lane.ts#admission` 标记何时由待应用配置持有队列。快照、同步流和客户端沿用 actor 的 `blockage`。同一次配置 revision 使用同一 `id`，从 `reconfigure` 切到 `send` 时保留 `id` 与 actor 首次发布的 `since`。配置生效或撤销时清空。订阅和派发结束后 actor 可释放，重新建立的 actor 会重新记录首次观察时间。

有界等待填写 `deadline`，无界等待至少有一个可用动作。动作的 `token` 有版本，执行时通过原入口校验。Claude 的结束后台任务沿用终端 epoch、配置 revision 和后台任务集合的校验，原设置使用配置 revision。打开终端只导航到快照所指的终端实例。阻塞可能先于队列消息出现，同一 `id` 的原因和可用动作只渲染一次。

终端能否写入与会话是否在等人分开判断。尚未回答的请求、密码输入、明确占用键盘的对话框可以让会话进入 `attention`。看不清输入框时，驱动按回合证据保留执行状态，通过 `dispatchHold` 暂停发送。持续无法识别时可以把派发限制从 `turn_running` 升为 `attention`，仅为被它挡住的消息提供终端入口。即使会话状态没变，驱动也要在派发限制改变时通知调度器。派发受阻时，单凭空闲状态不能推断回合结束或放行未确认的引导消息。具名回合结束事件仍然生效。恢复后由原队列继续发送，写入前仍要核对当前终端。

| 期次 | `operation` | 来源 |
|---|---|---|
| 第一期 | `reconfigure` | Claude 配置待应用，`config_pending` |
| 第一期 | `send` | 同一配置扣住队列头部的消息，`send_waiting_for_config` |
| 第二期 | `stop` | `SessionActor` 在流式停止受理期间发布 `stop_waiting_for_cli`（带 30 s / 45 s `deadline`），与 `stops` 回执一致 |
| 第二期 | `release_input` | 终端占有（`stop_held_by_terminal`）、停止未确认（`stop_release_unconfirmed`）及任意占用队列的 `uncertain` 投递（`input_unconfirmed`）；CLI 运行中阻塞恢复时提供 `end-runtime`，空闲或已退出时由消息处「检查状态」继续 |
| 第三/四期 | `reconfigure` / `send` | 全 9 后端经 `configWait` 接入配置等待（含 Codex `profile_pending` 的 `restart-backend`）；终端注意力阻塞经 `send_waiting_for_terminal` 提供 `open-terminal` |

`release_input` 的 `end-runtime` 只针对已核对归属的会话进程；`return-after-terminal-exit` 只在接管进程退出后解除占用。未知结果的 `check-status` 位于受影响消息下方。动作版本过期时，Web 重读同步快照。

`held` 继续描述通用队列投递。`runtimeControl.notice`、`requiredAction`、`notice`、`profilePending`、`connection` 和 `stops` 保留给旧服务器与独立引导/登录/信任提示，存在 `blockage` 时四端抑制重复展示。经服务器链接时沿用会话同步流和动作接口的 A 类归属，旧对端缺少该字段时沿用原反馈和投递控制。

Android、iPhone 和 Mac 通过 KMP SessionStore 消费同一阻塞快照，动作沿用运行时、Run 释放和终端交还入口，携带快照 token 与目标 Run。409 重读该会话同步流，按阻塞 ID 与动作版本去重；缺少字段时保留旧呈现。

Mac：W，阻塞原因、出路和排队等待原生实现。

## 12. Run 生命周期模型（2026-12-10）

`runs` 表里一条原生 Run 的状态原先由五组自由字段组合表达：`state`、`native.delivery`、无类型的 `native.stage`、`native.queueReleasedAt`、`native.nativeMessageId` 与 `native.intent`。组合的含义分散在约 70 处写入和 80 多处读取里，同一个问题（「这条 Run 还占着会话吗」）各处答法不一。本节把它收拢成一个封闭模型，分四期落地（§12.6）。

### 12.1 两台正交的状态机

模型在 `apps/server/src/store/run-lifecycle.ts`。一条 Run 回答两个互不依赖的问题：

| 状态机 | 问题 | 取值 |
|---|---|---|
| `IngressState` | 输入进了 CLI 没有 | `queued`、`preparing`、`fenced`（已过写入栅栏，写入中或等回执）、`delivered`（有回执）、`unconfirmed_blocking`（写了但没回执，占着队列）、`unconfirmed_released`（没回执，已放行，带放行依据 `proof`）、`aborted`（撤回、被 steer 取代、未发出、被拒） |
| `TurnExecution` | 它启动的回合怎样了 | 无（输入还没写入）、`running`（可带 `stopUnconfirmed`：停止没能确认、回合仍按运行中看着）、`unresolved`（服务端放弃了没能确认的停止、不再看着这个回合，或运行时丢失；占住队列直到核对或放行）、`settled`（`authoritative`：provider 的结束事件、用户停止、用户确认；`inferred`：空闲收敛、被后续回合取代、换 ID 续跑、CLI 退出、放行） |

`RunLifecycle` 按角色分两支：`message` 带 `ingress` 和可选的 `execution`（输入未写入时类型上不允许有 `execution`）；`steer` 只有 `ingress` 和它指向的回合 `target`，不拥有回合。

第一期里持久化的仍是旧字段，`lifecycleOf` 是唯一的解读处，对任意历史组合都有定义（全函数）。旧字段每种写入组合对应的模型值列在 `run-lifecycle.test.ts` 的 `WRITTEN` 表里，那张表是对照的权威。

### 12.2 迁移表

输入只能沿下表前进；同一状态内的数据补丁和子步骤总是允许。

| 从 | 可到 |
|---|---|
| `queued` | `preparing`、`aborted` |
| `preparing` | `queued`、`fenced`、`aborted`、`unconfirmed_blocking` |
| `fenced` | `delivered`、`unconfirmed_blocking`、`unconfirmed_released`、`aborted` |
| `unconfirmed_blocking` | `delivered`、`unconfirmed_released`、`aborted`、`queued`（仅驱动证明已撤回的 steer 转为下一条消息） |
| `unconfirmed_released` | `delivered`、`aborted` |
| `delivered`、`aborted` | 无 |

回合：无 → `running` / `unresolved` / `settled`；`running` → `unresolved` / `settled`；`unresolved` → `running` / `settled`；`settled` → `running`（仅推断结局被迟到的真实状态更正）。另有几条不能用表格表达的规则：

- 用户停止、用户确认是吸收态，之后任何证据都不改它。
- 权威结局只在两种情况下改写：provider 记为取消的回合被确认的停止取代；CLI 换 ID 续跑（T7）使旧 ID 的非完成结局失效。
- 已放行的输入不再回到 `running` 或 `unresolved`（放行依据是回合结局本身的除外）。
- 等回执不退回写入中。
- 角色只在 steer 回退为消息、或回退后原 steer 绑定仍成立时改变。

状态只经 `Store.applyRunEvent` 改变（§12.7），写入前再过一遍 `illegalEdge`；`Store.annotateNativeRun` 只写数据，读出来状态变了就拒绝；`Store.updateRun` 改不了原生 Run 的生命周期（抛 `RUN_TRANSITION_ILLEGAL`）。被拒的迁移与不适用的事件同样返回 `undefined`，并在服务日志写一行 `[dispatch] run <id> was refused a transition its lifecycle does not allow (<边>)`。升级前创建的 Run（早于设置项 `run-lifecycle-model-since`）只记录不拒绝，避免历史行卡死。测试套件里任何一次违规都让当次用例失败（`tests/setup-run-lifecycle.ts`），即使写入发生在吞掉异常的处理函数里。

### 12.3 存储分桶

`runs.lifecycle_bucket` 由 `bucketOf` 从模型单源导出，随每次写入更新：

| 桶 | 条件 | 谁读 |
|---|---|---|
| `active` | 输入在 `queued`、`preparing`、`fenced`、`unconfirmed_blocking`；或回合 `running`、`unresolved`；或 steer 的目标回合仍开着 | `Store.listActiveRuns`：调度、队列、阶段推导、停止目标、回收、删除保护、终端接管、编排、agent-calls、频道、council |
| `reconcilable` | 不在 `active`，已放行，回执未到，或回执晚于放行而它启动的回合无人看过 | `Store.listReconcilableRuns`，只在下表列出的位置显式读取 |
| 关闭（列值为 NULL） | 其余 | 不进任何列表查询 |

两个桶各有一个部分索引（`run_active`、`run_reconcilable`），关闭的行不占索引，升级回填也不改写它们的 JSON。原来的 `listUnfinishedNativeRuns` 与索引 `run_native_unfinished` 已删除。

读 `reconcilable` 的位置：

| 位置 | 用途 |
|---|---|
| `native/lane.ts#runtimeAdmissionHold`（经 `admission`、`execution-adapter.ts#startTurn` 与 `session-actor.ts#recoverDelivery` 共用） | 仅在存在可归属当前运行时的放行未闻主消息（`store/runs.ts#hasReleasedUnheardTurn`，排除 `steer`、旧原生会话与已退出/换代终端）时，按 provider 自身边界拦截状态不明、启动中、活动回合或压缩中的写入；后台任务只阻塞 `pendingRelaunch`，不阻塞普通发送 |
| `native/actor-observations.ts#applyObservation` | 迟到的回声和首个输出仍更正它的历史 |
| `native/session-actor.ts` | 保留已放行 steer 等回执期间暂存的回合结局；`DispatchTrace` 静默建档后只记录后续变化 |
| `backends/watch-hub.ts` | 日志型后端仅在 `hasReleasedUnheardTurn` 为真时为它保留转写跟随 |
| `store.ts#assertNativeIdentityAvailable`、`maintenance.ts#pruneExitedTerminals` | 它引用的原生会话和终端记录不被别的会话占用、不被清理 |
| `maintenance.ts#recoverInterruptedRuns` | 重启恢复只读两个桶，不再遍历全部 Run |
| `app.ts` 的同步 Run 列表与控制快照、插件的 `runs.find({ unfinished: true })` | 客户端和驱动仍能看到并认领它 |

与旧查询（「列出且未放行」为活动，「列出且已放行」为放行未闻）相比，分桶只在三类组合上不同，由 `run-lifecycle.test.ts` 穷举固定：

- 已送达但 Run 为 `interrupted`、未放行（例如被停止的 steer 之后收到了回执）：旧查询永远算未完结，现在是关闭。
- 已送达又放行的 steer：没有可再等的东西，现在是关闭。
- `queued` / `preparing` 上的放行标记：输入从未写入，标记没有含义，现在与调度器的实际行为一致，算活动。

### 12.4 第一期保留的旧编码缺口

- 旧编码把「回执」等同于 `nativeMessageId`。回合在回声之前被重新打开时，旧代码把投递写回 `input_sent`，模型上表现为 `unconfirmed_*` 或无 ID 的 `delivered` 回到 `fenced`，以及未确认的输入丢掉它绑定的回合。重新打开现在写 `observed`（§12.7），写入点全部改成事件后 `illegalEdge` 里为这三条边留的口子已删除。旧服务端留下的 `input_sent` 且 `running` 的行读作已收到并运行，重启时改记为 `observed`。
- steer 回退为消息后沿用原 `commandId`。它重新过栅栏并清掉回合绑定后，原目标回合迟到或重放的结局若带着这个 `commandId` 仍能绑上并结算它。第一期只挡住了尚未过栅栏的情形（`session-machine.ts#canApplyTurnOutcome`）。
- 对单条 Run 读 `queueReleasedAt`、`stage` 的判断还留在 `native/`、`store/` 和各后端的回执认领里；列表级的放行过滤已全部由分桶取代。
- 属性测试曾有一个早于这次重构的反例：停止在途时 CLI 换 ID 重发请求（旧 ID 先报取消、再报续跑），随后停止调用失败，Run 停在 `turn_outcome_unknown` 而回合仍在新 ID 下运行。原因是「停止进行中」一律不重新打开。现在停止记下它要结束的 Run（`SessionActor` 的 `stopTargets`），续跑的正是其中之一时照常重新打开（`session-machine.ts#continueTurn`）：停止成功会把它作为目标结算为用户停止，失败则它继续运行。

### 12.5 不变量

第二期的状态机要逐条保证，属性测试逐条检查：

| 编号 | 内容 |
|---|---|
| I1 | 一个会话同一时刻至多一条主 Run 在 `fenced` 之后、回合未结束 |
| I2 | `delivered` 是吸收态 |
| I3 | 已放行的输入不回到 `running` |
| I4 | 栅栏单调，唯一例外是驱动证明已撤回的 steer 回退 |
| I5 | 用户停止与用户确认是吸收态 |
| I6 | 活性：没有外部等待时，活动 Run 在有限步内前进或被命名的原因挡住 |
| I7 | 一条消息至多写入 CLI 一次 |

### 12.6 分期

| 期次 | 内容 | 状态 |
|---|---|---|
| P1 | 模型与旧字段解码、迁移校验、分桶与两个列表查询、清除列表级放行过滤 | 已落地 |
| P2 | 按 Run 推进的纯内核与事件写入口（§12.7，已落地，写入点全部改完，§12.4 的三条边已删）；会话级 `reduce(state, event, clock) → { state, effects }` 与 Effect 外壳（§12.8：观测与回执超时已落地，唤醒与准入、发送、引导、恢复、停止还在外壳里）；内核层属性测试（I1、I2、I3、I5 已落地） | 进行中 |
| P3 | 持久化模型本身，删除旧字段（契约升大版本，四端与插件 API 同一次升级），时间线与控制快照共用一份投递状态投影，历史行一次性迁移 | 进行中：服务端读点先经 `store/run-lifecycle.ts#agree` 按旧字段和生命周期各算一次（返回旧答案，两者不同即报告并让测试失败），全部一致后改为只读生命周期 |
| P4 | TUI Surface Kit 的输入框几何原语（`packages/plugin-api/src/kit/surface.ts`），四个后端 × 五类画面的 tmux 与 riffet-mux 读数一致性门禁（`apps/server/src/terminal/mux-parity.test.ts` 第 2 组） | 已落地 |

### 12.7 按 Run 推进的内核

`apps/server/src/store/run-machine.ts#advance(lifecycle, event)` 给出一条 Run 在一个事件之后的生命周期，事件在当前状态不适用时返回 `undefined`。它不读时钟也不读存储，能产生的每条边都能从代码里读出来。事件是封闭的 `RunEvent`：

| 组 | 事件 |
|---|---|
| 队列 | `held_for_stop`、`follows_stop`、`hold_lifted`、`unblocked` |
| 送入 | `taken`、`step`、`refused`、`deferred`、`returned`、`fenced`、`submitted`、`command_settled`、`receipt`、`unconfirmed`、`released` |
| 未运行即出队 | `withdrawn`、`dismissed`、`replaced_by_steer`、`not_sent`、`rejected` |
| steer 与它转成的消息 | `fell_back`、`proven_empty`、`started_own_turn`、`steer_unproven`、`received_as_steer`、`target_ended`、`target_reopened`、`target_stopped` |
| 回合 | `turn_bound`、`continued`、`busy`、`first_output`、`ended`、`guessed`、`reopened`、`stopped`、`stop_unconfirmed`、`stop_abandoned`、`runtime_lost` |

`run-machine.test.ts` 从「刚被接受」出发，在每一步从当前适用的事件里随机选一个，检查：产生的边都在 §12.2 的迁移表里；收到回执的输入一直是已收到，回执指向的消息不变（I2）；放行的输入不再运行或被看管（I3）；写入后不回队列，唯一例外是驱动证明从未收下的 steer（I4）；用户停止之后结局不变（I5）；只有写入过的输入才有回合。

事件集合对照过现有代码在全套调度测试里实际走过的 157 种边：生产路径上的边都能由一到两个事件得到，只在下面几处有意不同，都是 §12.4 第一条缺口的修正：

- 回合的结局（完成、失败、取消）本身就是输入的回执：还没等到回声的输入在结局到达时记为已收到（`receipt.via = 'outcome'`），不再记成「已放行、未确认」。只有推断出来的结局（空闲收敛等）证明不了输入被收下，那时才放行并保持未确认。
- 回合在回声之前被重新打开时，输入保持已收到，不退回等回声。
- 服务端放弃的停止（`unresolved`）不会被 `reopened` 重新打开，也不会被推断的结局（`guessed`）结束，只能被确认的停止、真实结局或用户放行结束。停止还在途、尚未有结果时到达的换 ID 续跑不在此列：那时 Run 还没有被记为停止未确认，处理见 §12.4。
- 队列放行之后才到的回执标 `late`（用户放行、后续回合、会话轮换、运行时结束、旧数据的放行）。被回合结局或确认的停止结算的输入不算放行，之后到的回执不标 `late`，与旧字段（这两种情况都不写 `queueReleasedAt`）一致。
- 已收到回执的输入被用户放行时（停止没能确认），放行记在 `delivered.releasedAt` 上。之后到的回合结局照样记下，但与 `late` 一样，它不会再被 `reopened`、推断结局或停止带回运行（I3 跨多步成立）。

写入入口是 `Store.applyRunEvent(id, event, nativePatch, runPatch)`（`store/runs.ts`）：调用点说明发生了什么，存储层用 `advance` 得出下一个生命周期，事件不适用时不写入并返回 `undefined`，取代原来按 `delivery` 列表做的比较后写入。P3 之前旧字段仍是对外的投影，所以调用点同时给出旧字段的写法，入口做两件事：

- 把状态机的结果存在 Run 的 `native.lifecycle` 上，`lifecycleOf` 优先读它。旧字段表达不了的状态（没有消息 ID 的回执）由此保留。这个字段只在服务端读，客户端的解码会忽略它。
- 核对旧字段读出来的状态（`legacyLifecycleOf`）与状态机的结果是否同形（`shapeOf`：队列通道、暂挂、被拒、步骤、未确认原因、放行依据的类别、能否恢复、回合结局）。不一致时报告，测试里视为失败。只容许一种差别：状态机记着一个旧字段写不下的回执，旧字段读成尚未确认。

状态以状态机为准，数据（消息 ID、回合绑定、各时间点）仍以旧字段为准，每次写入后从旧字段重新读入生命周期（`refreshed`）。数据放在哪一处留到 P3 与删除旧字段一起定。

所有改状态的写入点都发事件：投递步骤、观测处理、停止与中断、恢复与放行、重启恢复、用户命令、`requeueSteer`。只改数据的写入（回合绑定、消息 ID、`busyAt`、`firstOutputAt`、`turnNamedAt`、诊断信息、`inputEntry`）不是事件，走 `Store.annotateNativeRun(id, nativePatch, runPatch)`：它保留状态机存下的生命周期并刷新数据，补丁读出来的状态与写入前不同就拒绝并报告。原来的 `Store.transitionNativeRun` 已删除，测试要把 Run 直接放进某个状态用 `store/testing.ts#seedNativeRun`。

迁移时对齐出来的规则：

- 退回队列分三种：`refused` 计入 `CLI_BUSY_LIMIT_MS`；`deferred` 是 CLI 明显被占着（回合、对话框、待应用的重启），回原通道、不计时；`returned` 是重启或「直接发送」的停止目标变了，回到普通队列，只有 steer 转成的消息保留它的通道。
- steer 没有自己的回合。它目标回合的结局对它是 `target_ended`，结局被更正时是 `target_reopened`；结局带来消息 ID 而 steer 还没有回执时，这个结局就是它的回执。收到回执的 steer 不再需要驱动证明输入已清空。
- 驱动证明首次写入未被收下、因而转成消息排队的 steer，之后的回执仍可能说 CLI 收下了：开了自己的回合是 `started_own_turn`，进了目标回合是 `received_as_steer`。这是未写入的输入直接变成已收到的唯一路径。
- 还占着队列、没有回合记录的未确认输入，在它绑定的回合被发现仍在运行时可以 `reopened`，记为已收到并运行。
- 旧服务端留下的「用户已确认」记录（`state: cancelled`、`stage: acknowledged`）读作已写入、由用户结束，迟到的回执仍能给它补上消息 ID。
- 「原本是 steer」是转成消息之后一直成立的事实（`sentOn`，旧字段里是 `timings.fallbackAt`），与它此刻排在哪条通道无关：它之后改为跟随停止、被退回或重启，首次写入的迟到回执仍能认领它。
- 撤回分两种：`withdrawn` 只对还没过写入栅栏的输入，`dismissed` 是用户放弃一条发送前就失败的输入。steer 转成消息也分两种：`fell_back` 是没写进去（目标回合结束、变了或正在被停止），`proven_empty` 是写过、由驱动证明 CLI 没留下任何内容。
- 停止没能确认分两种，旧字段里一直分着写：停止调用失败、回合照常算运行（`observed` 加阶段 `stop_unconfirmed`）是 `stop_unconfirmed`，回合记为带 `stopUnconfirmed` 的 `running`，空闲收敛和状态重读照常，自己的结局、之后确认的停止或用户放行结束它；服务端放下运行态、留着写入栅栏等恢复（`uncertain` 加 `stop_unconfirmed`）是 `stop_abandoned`，回合记为 `unresolved`，占住队列。两者的投递状况都是 `outcome_unknown` 并提供核对。还在等回执的输入继续等，只在旧字段上留一个阶段标记，回执超时或重启时它的未确认原因是 `stop_unconfirmed`。重启不再把停止未确认的回合改回运行中。
- 用户放行或结束 CLI 时，还在等回执的输入也可以直接放行（`released`，依据为 `user` 或 `runtime_ended`）。
- 停止结束了 CLI 本身时（`target_stopped` 带 `runtimeEnded`），要求驱动证明的 steer 也随之放行。

P2 里 steer 仍在目标回合结束时才关闭（`target.open`），因为客户端还在按旧字段显示它，改为送达即关闭放在 P3。

### 12.8 会话级内核

`apps/server/src/native/session-machine.ts#reduce(state, event, clock)` 决定一次观测对这个会话的 Run 意味着什么，返回 `{ state, effects, failure? }`。它不写存储、不读墙钟：

- `state.durable`（`DurableView`）是到存储的只读端口，按需读取，不是第二份副本。`state.memory`（`ActorMemory`）是 actor 在消息之间记住的东西：空闲起点、回执前到达的结局、修订号、听到过的结束和接续、停止是否在途及其目标。内核不改传入的 Map，只在第一次要改时复制，没动过的字段原样返回。
- 事件目前有三种：`events`（CLI 写下的事件）、`status`（后端报告的状态）、`delivery_check`（回执是否超时）。唤醒与准入、发送、引导、恢复、停止还在外壳里，按 §12.6 逐步移入。
- `Effect` 是内核要外壳做的事，按原处理顺序排列：`run_event`（`Store.applyRunEvent`）、`annotate`（`Store.annotateNativeRun`）、`requeue_steer`、`wake_soon`、`session_activity`、`release_ended_steers`。最后一种仍由外壳对着存储判断，因为「目标回合是否结束」要查会话里别的 Run，必须在前面的写入生效之后再查。
- 同一步里后面的判断要读到前面的写入（回执先绑定回合，结局再按回合找到这条 Run）。内核通过 `Ledger` 读：它把这一步已经产生的写入叠在 `durable` 上，叠加用的是存储自己写入时调用的同一组纯函数（`store/run-step.ts#stepRun`、`annotatedRun`、`steerFallbackPatch`），所以只有一份「一条 Run 写入后变成什么」的实现。
- 每个写入类 Effect 带着内核的预期（`expect`：写入后的状态，或存储会拒绝）。外壳 `actor-observations.ts#applyEffect` 写完后比较，不一致就报告 `session step expected run …`，测试里任何一次报告都会让用例失败。
- 外壳先把内核改过的记忆写回 actor，再按顺序应用 Effect；某次读取抛错时，之前的 Effect 照常应用，随后把错误抛出。存储的同步订阅者（`runChanged` 等）因此在整步结束后才运行，不再夹在两次写入之间。

内核层属性测试（`session-machine.test.ts`）用一个只靠 `stepRun` 应用 Effect 的内存存储，随机交错回声、回执、结局及其修订、重新打开、接续、输出、状态、时钟推进、丢失回执、用户放行和停止，每步检查 I1、I2、I3、I5 以及每个 Effect 都是合法迁移。I1 有两处不是无条件成立：驱动明确报告更早的回合重新运行（`native_turn_reopened`，或修订号更高的结局推翻猜测的结束）时，内核照驱动说的重新打开，即使之后已有消息写入；生成器在后一条消息写入后不产生这两种事件。端到端的 `dispatch.property.test.ts`（真实存储、actor、锁）继续保留。

### 12.9 投递状况

客户端不解读生命周期。服务端由生命周期算出一份「投递状况」（`packages/contracts/src/run-standing.ts#standingOf`，纯函数，只看生命周期），放在 `run.native.standing` 和收件箱条目的 `standing` 上：

| 字段 | 含义 |
|---|---|
| `status` | 这条 Run 现在的状况，封闭词表：`queued`、`sending`、`resuming`、`waiting_boundary`、`awaiting_receipt`、`received`、`running`、`completed`、`unconfirmed`、`outcome_unknown`、`task_failed`、`send_failed`、`stopped`、`cancelled`。`submitting` 只由客户端用在自己尚未得到应答的副本上 |
| `kind` | `message` 或 `steer` |
| `input` | 输入走到哪一步：`unwritten`（CLI 没有它：排队、准备中、撤回、未发出、被拒）、`written`（已写入，没有被收下的消息）、`received`（回显、提供方对调用的确认，或它启动的回合由提供方报告的结局说明它被收下；推断出的结局不算） |
| `sentOn` | 原本是 steer、转成消息发送 |
| `occupying` | 仍占着会话（分桶 `active`） |
| `actions` | 只取决于这条 Run 的动作：`check`（状况为 `unconfirmed` 或 `outcome_unknown`）、`restore`（未写入且可恢复）、`cancel`（还在排队或准备中）。`retry` 只由客户端用在自己的副本上 |

- 写入点只有两处：`store/run-lifecycle.ts#withLifecycle` 在写生命周期的同时写它，所以状态机写出的 Run 和随之发出的 `run_updated` 都带着；`store.ts#identified` 是从数据库读出 Run 的唯一解码点，每次读出都重算，所以不会过期，旧行也有。
- 取决于会话的动作（立即发送、引导、编辑）留在控制快照的收件箱条目上：它们随当前回合变化，不随 Run 变化。
- `received` 表示 CLI 已收下、此后不再跟踪：steer（它的回合是目标回合），或回合没被看着就被放行的消息。CLI 退出打断的回合读作 `stopped`。
- 生命周期类型在 `packages/contracts/src/run-lifecycle.ts`，随 `run.native.lifecycle` 出现在 TS 契约里，供服务端和插件使用；Kotlin 与 Swift 不解码它。
- `tests/run-standing-parity.test.ts` 用服务端写得出的全部旧字段组合（`store/run-lifecycle-rows.ts#WRITTEN`）逐行对照 Web 原有的标签、核对与恢复规则。对不上的行在测试里逐条列为例外；目前只有一条标签差异：被 CLI 拒绝的斜杠命令由「任务失败」改读作「发送失败」。
- 这一步只加不删：旧字段仍在线上，四端改读 `standing` 之后一并删除。
