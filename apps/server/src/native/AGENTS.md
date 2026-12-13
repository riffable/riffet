---
module: server.native
verify:
  - npx vitest run apps/server/src/native
---

## 职责

把工作台的消息投递到各 Agent 的 CLI 并收敛结果：派发与排队、空闲 CLI 回收、交给终端的会话、外部会话导入、按客户端能力过滤可见内容。

## 入口

- `dispatch.ts#NativeDispatcher`：消息从 `queued` 到终态的唯一推进方，也负责暂停派发与重启判断。
- `session-actor.ts#SessionActor`：一个会话的调度状态与在途操作。外部来的三类消息（唤醒、后端观测、命令结束）都经 `mailbox.ts#Mailbox` 逐条处理。
- `session-machine.ts#reduce`：一次观测（CLI 事件、后端状态、回执超时检查）对会话里各条 Run 的结论，纯函数，返回要做的写入（`Effect`）。`actor-observations.ts` 是它的外壳：备好输入、按顺序应用 Effect（docs/TURN-LIFECYCLE.md §12.8）。
- `lane.ts#admission`：下一条该谁启动、被什么挡住；客户端看到的队列状态与调度器用同一份结果（`lane.ts#queueOf`）。`lane.ts#nextLook` 给出该会话下一次需要再看的时刻。
- `reclaim.ts#AgentReclaimer`：按上次使用时间与内存预算停掉空闲 CLI。
- `terminal-hold.ts#TerminalHolds`：会话交给终端（`riffet resume`）期间的单写入方约束。
- `client-features.ts#clientSupportsFeature`：旧客户端看不到它解不了的 Agent、项目和行。

## 不变量

- 一条消息写入 CLI 至多一次，超时、重启、收敛都不重写；不确定的投递记为 `uncertain` 并占住队列（`lane.ts#holdsUnconfirmed`），可由用户确认，也可凭后端证据写入 `queueReleasedAt`。放行只解除队列阻塞，历史结果仍可由带标回执更正。契约见 docs/DELIVERY.md §2。
- CLI 不在提示符、也没有在跑回合时，消息只允许反复被拒 `session-actor.ts#CLI_BUSY_LIMIT_MS`；排在活跃回合后面不计时。只有待处理的设置重启可以暂停这个计时，后台任务不行。
- `session-machine.ts` 里不写存储、不调 `Date.now()`、不碰 actor 的 Map：读走 `DurableView` 和 `Ledger`，时间走传入的 `clock`，写入只以 `Effect` 返回。同一步里要读到自己前面的写入时经 `Ledger`，它用 `apps/server/src/store/run-step.ts` 的同一组函数叠加，不在内核里另写一遍写入规则。存储实际写出的结果与 Effect 的 `expect` 不一致会被报告并让测试失败。
- 画面空闲不指明回合，不结算任何 Run：完成、失败、取消只来自带 `commandId` 或回合 ID 的结束事件（docs/TURN-LIFECYCLE.md T4）。只能看画面判断结束的后端，在驱动里判断并指明回合后再报。
- 证据按回合归属（docs/TURN-LIFECYCLE.md T5）：`busyAt`、`firstOutputAt` 只认写入之后、属于本回合的状态和输出（`session-machine.ts#ownTurn`）；状态点名我们更早一条消息的回合时，它落后于那一回合的结束，不触发「被后续回合取代」（`session-machine.ts#earlierTurn`）。「直接发送」紧跟在停止之后，前一回合的尾部输出和滞后的状态都会出现。
- 空闲收敛只有一档 `session-machine.ts#IDLE_RECONCILE_MS`（60 s），把丢了结束事件的回合记为「结果未确认」，迟到的真实结局仍可更正。它要盖过 Stop hook 链和转写的批量落盘，缩短会先显示「结果未确认」再自我更正。
- 持久绑定到 App Server 的会话由该进程持有回合。重启时附着终端已退出且观察端暂时离线，已收到回执的 Run 继续等其原生结局。
- 「状态点名了另一个回合」只对状态点名过本回合的 Run 生效（Run 的 `timings.turnNamedAt`，要持久化：只放内存的话，重启后这条规则对所有 Run 失效），否则回合 ID 不属于同一套编号的后端会在一开始就被判为结果未确认。
- 一条消息对应一条回合链（docs/TURN-LIFECYCLE.md T7）：`native_turn_continued` 把 Run 的 `nativeTurnId` 换成新 ID、旧 ID 进 `previousTurnIds`（`session-machine.ts#continueTurn`）。旧 ID 迟到的结束不再结算它；推断或驱动给的结局（结果未确认、`provider_cancelled`、`provider_failed`、`runtime_exit`）随接续重新打开，但用户的停止、不以它为目标的停止进行中、之后已有消息写入（按写入栅栏时间比较，`overtaken`）都不重新打开；进行中的停止要结束的正是这条 Run 时照常重新打开，由停止的结果结算它。重新打开的 Run 记为已收到（`observed`），回显没到也不退回等回执：回合在跑就说明输入被收下了，否则它会在回执超时后变成 `uncertain` 占住队列。
- 判定窗口（回执确认、空闲收敛、CLI 忙的退避、`lane.ts#nextLook` 的调度时刻）一律用 `options.clock.elapsedSince`，不直接用 `Date.now()` 差值：睡眠或事件循环卡住之后墙钟差值会让所有窗口同时到期（T9）。测试不传 `clock` 时退回墙钟。
- 回合的 checkpoint 与消息同时发出，不等待它；checkpoint 只保留能证明早于回合认领时间的内容，宁可拒绝恢复也不还原回合自己的改动（`dispatch.ts#NativeDispatcher` 内的 `beforeTurn`）。
- `SessionActor` 的处理函数不嵌套：处理一条消息期间到达的消息排在它后面。处理函数内部要应用自己读到的观测时调 `apply`，不调 `observe`，否则会被排到当前消息之后。
- `session-actor.ts#configBlockage` 的五问：`SessionActor` 首次观察待应用配置时创建，只有该 actor 写快照；按会话 ID 与配置 revision 索引；配置收敛或会话移交时清空，最后一个订阅和队列工作结束后随 actor 释放；晚到的状态重新读取当前配置和投递门控，旧动作由原会话锁内的版本校验拒绝。
- 会话所处阶段（`trace.ts#SessionPhase`）由活动的 run 与在途操作推导，不单独存储：`runs` 表是跨重启的唯一依据。
- 客户端看到的位置（`control.ts#placementOf`）与调度（`lane.ts#admission`）回答的是两件事：后者是「现在能不能派发」，前者是「这条消息是不是排在别的东西后面」。下一条消息被服务端接手后，挡住它的只是它自己的进展（worker 已接手在等会话锁、被 CLI 拒绝后的退避、为它拉起的 CLI 仍在 `starting`）时，它留在内容区（docs/DISPATCH-ARCHITECTURE.md A6）。不要为了改显示去改 `admission` 的 `held`：`heldByProvider` 靠不带 `runId` 的 `turn_running` 决定是否按间隔重读状态。
- 队列只被后端状态挡住时（不是我们发起的回合、对话框），调度器按 `intervalMs` 自己再读状态（`lane.ts#heldByProvider`），不依赖后端一定会推送「空闲」。
- 同一会话的启动、配置、发送、中断都在 `apps/server/src/agent-host/session-lock.ts#SessionLock` 下串行；修改配置要先同步 `dispatch.ts#reserveSessionStart` 再等锁（`configure.ts#configureNative`）。
- 回收判断依赖持久化的 `reclaim.ts#UsageRecord`（agent-usage.json）：没有上次抓屏的 pane 记为 `unobserved` 并保留，在会话锁下读不到的 pane 也保留。比较前要先过 `reclaim.ts#settledScreen`，否则 spinner 与时钟让空闲规则永不触发。
- 交给终端的会话只有终端 CLI 一个写入方：发送、启动、回收都拒绝或跳过。CLI 用 pid 加启动时间识别，pid 被复用不算同一进程（`terminal-hold.ts#TerminalHolds`）。
- 新建会话的所有入口（输入框、尝试、交接、定时）都经 `session-input.ts#resolveNativeSessionInput`，预热键才会一致。

## 外部行为

- 插件创建且明确标为 `listed: false` 的未置顶会话由插件展示。列表过滤在 `visibleSessionsForClient`，按 ID 读会话仍走原来的可见性检查。
- Web 停止请求用 `delivery=stream`。会话 actor 先存 `requestId` 回执，再在 `control.stops` 发布进行中的请求和近期结局。重连可重放原请求，超过流窗口的结局仍能从 SQLite 回执取回。提前停止只等该 `commandId` 自己的 Run 和回合绑定，写入栅栏前可撤回，终端 epoch 或目标回合变化就作废。已尝试停止的具名回合可先收到 Journal 的中断结局，驱动随后再确认。受理的替换消息只在停止确认后放行。
- 主会话的无参 `/new` 可以由驱动在启动 CLI 前结算。驱动确认话题为空后先提交发送栅栏，调度器再完成 Run；已有对话的请求继续走原有启动和投递流程。
- 驱动用 `phase: attention` 和 `requiredAction` 报告已经识别的启动设置、登录或信任提示。队列等到驱动重新报告就绪，期间可编辑或取消原消息。启动设置本身没有可中断的前台回合；完成设置后按原发送记录恢复投递。
- 输入：各驱动的 `AgentBackend` 回传的事件与状态（`dispatch.ts#DispatchObservation`），以及终端画面。画面录制在 `apps/server/src/backends/claude/fixtures/screens/`，CLI 升级后的重录见 docs/guide/aif.md §5.4；dispatch 本身没有独立录制，用 `dispatch.test.ts` 的场景，以及 `dispatch.property.test.ts`：模拟的 CLI 加随机交错（命令、CLI 事件、迟到或缺失的状态推送、异步步骤的完成与失败、时钟、重启），检查至多一次写入、回合隔离、停止后必结算、静止后无残留。改调度逻辑后用 `RIFFET_PROPERTY_RUNS=5000 RIFFET_PROPERTY_SEED=<n>` 多跑几个种子。
- 无命令 ID 的 CLI 回执用 `packages/contracts/src/prompt-match.ts#samePromptText` 匹配发出的提示词。规整空白后，只有 `U+FFFD` 所在位置允许字符差异，且模糊匹配至少需要一个相同的非空白字符。服务端和时间线共用此规则。
- 客户端能力来自请求头 `CLIENT_FEATURES_HEADER`；EventSource 与 WebSocket 不能带头，只有 GET 流接受 `?features=`（`client-features.ts#registerSessionVisibilityHook`）。
- 回收时共用一次进程快照核对 App Server、孤儿终端和内存。快照不完整时跳过按内存回收，持锁后终端或 epoch 已变化时保留新实例。压力由 `agent-processes.ts#memoryPressure` 读取，读不到按 `normal`。

## 排障

- 软停在 5 秒内收到原生会话和原回合的取消受理 `onAccepted` 后，可等结束至 13 秒；软停与回收共享 23 秒，已有绑定总上限仍为 30 秒。晚到或其他回合的回执不延长等待。写入前暂时无法核对的拒绝在同一窗口重查，已受理的取消不重发。用完时间后，`actor-interrupt-execution.ts#performInterrupt` 在会话锁中复核绑定并释放原运行时。强停的 Run 写入 `NATIVE_STOP_FORCED`，保留原生会话 ID 供后续队列恢复。
- 历史 Codex 会话空闲后还有进程时，查巡检的 `subscribed` 保留条件。控制 watch 释放和转写跟随结束后，以 runtime 报告的最近使用时间计算空闲期。持久 socket 地址可以仍指向上一次写入的进程。
- 用户停止当前轮时，hook 可以先退回尚未领取的引导。停止结束后保留已经进入 `queued / steer_fallback` 的消息，继续作为下一轮发送。它沿用原 `commandId`，原目标回合的结束事件带着这个 ID 到达时不结算它：未过写入栅栏的输入没有启动任何回合（`session-machine.ts#canApplyTurnOutcome`）。
- Cursor 补充消息要按 `commandId` 查 Run。停在 `steer_waiting_boundary` 时，插件还在等目标回合的模型工具。领取后，`native.nativeInputBoundary` 记录 hook 事件、`tool_name`、`tool_use_id` 和主会话里的 `toolCallId`。用后者核对 Cursor chat store 的工具结果，再看 Run 的 `nativeMessageId`。CLI 日志中的成功 hook 也可能是 `AwaitShell` 的内部读文件。
- 合盖睡眠或网络中断后，消息显示「已停止」或「结果未确认」，CLI 却还在干活：先看服务日志有没有 `event loop blocked`（挂起），再看 dispatch 日志里那条 run 的 `turn` 与 CLI 正在跑的回合 ID 是否不同。不同就是 CLI 换 ID 重发了请求（T7），查驱动有没有写带 `continues` 的 `meta.turn_started`（Cursor 看 live 文件里有没有 `request` 字段）。
- 一条消息或一个会话经历了什么：`riffet logs --scope dispatch`。`event=run` 是某条消息的投递状态或阶段变了（`from`、`to`、`attempt`、`code`；`turn` 是它绑定的回合，`source` 是当时在处理什么：`status`、`echo`、`turn_end`、`events`、`wake`、`settle`），`event=phase` 是会话阶段变了，`ms` 是在上一个阶段停了多久（`trace.ts#DispatchTrace`）。两条消息之间由在途操作造成的多步变化合并成一行。
- 消息停在 `queued` 且队列有 `held`：看 `lane.ts#admission` 的返回，再看该会话 `runs` 表里 json 的 `native.delivery` 与 `native.stage`。一次状态写入没有生效、日志里有 `was refused a transition its lifecycle does not allow` 时，是 `Store.applyRunEvent` 拒绝了模型不认识的迁移（docs/TURN-LIFECYCLE.md §12.2），括号里是被拒的边：先分清是调用方写错，还是迁移表漏了一条真实路径。事件在 Run 当前状态不适用时不写入也不记日志；`was refused a data patch` 是 `Store.annotateNativeRun` 收到了会改状态的补丁，该处要改成发事件。
- 消息一直是 `running` 而 CLI 早已空闲：回合在回执到达前就结束、期间没有收到过 busy 状态时出现过，原因是只对见过输出或 busy 的消息读状态。现在有回执就读（`session-actor.ts#SessionActor` 的 `watchDeliveries`），空闲满 `session-actor.ts#IDLE_RECONCILE_MS` 后按「结果未确认」关闭。
- 补充消息（hook steer）一直停在 `input_sent` 且前端看起来像已送达：hook 返回 `additional_context` 但 CLI 未写入 transcript 时，父轮次原本就处于 `busy`，不能用 `busy`/`attention` 跳过 `confirmationMs` 超时（仅带 `providerAcceptedAt` 的直接 RPC steer 豁免），且客户端判定 steer `received` 时不能采信父轮次的 `hasTurnOutput` 或 `running`。
- 上一轮早已结束但后续消息卡在「等待上一条消息确认」或终端离线后不再拉起：旧的未确认 steer（`steer_stopped` 或回执超时）若未在目标回合结束时持久化 `queueReleasedAt`，CLI 在线 `idle` 时会被 `steerTurnEnded` 暂时放行，但 CLI 退出/服务重启进入 `offline` 后会重新触发 `unconfirmed` 死锁；同时 `lane.ts` 对 `queueReleasedAt` 历史记录的放行判断需允许 `offline` 状态下放行拉起终端。现已在 `session-actor.ts#SessionActor` 与 `apps/server/src/store.ts#Store` 的重启恢复中按 `isSteerTargetTurnEnded` 持久化释放，且空闲回收、终端接管、编排忙碌与删除校验均忽略已释放的历史记录。
- 自动放行首次核对失败后，actor 用同一个定时器在 `SERVER_BUDGET` 的次数和间隔内重查。次数用尽后等待新证据或人工检查。Claude 的 CLI 队列清空，或用于放行的终端读屏恢复后，都会触发核对。
- 普通的 `uncertain` 消息（回执超时、CLI 退出或重启恢复）在之后已有更晚独立回合正常完成且 CLI 回到空闲，或更晚独立回合已运行且终端输入框与内部排队区均已清空（如 Cursor）时，不会再永久阻塞队列：调度器通过后端的 `canReleaseAfterLaterTurn` 自动写入 `queueReleasedAt` 释放队列（运行中放行只解除阻塞提示，后续排队仍等待该回合结束再派发），并在浏览器释放终端控制权、终端重连、状态切换或收到新 `user_message_chunk` 时刷新探测；已释放记录的迟到带标回执仍经全局事件通道纠正历史，但不再参与无标签文本回显匹配。
- `execution-adapter.ts#stopTurn` 将具名停止结果交给 actor。确认的中断先写 Journal，再由 `DispatchFeed` 结算。写入失败时回执保持 `pending`，保留队列栅栏；同一个 `requestId` 重试只核对或补写原回合。只有尚无具名确认的纯停止，才允许在支持 `repeatableStop` 的后端复核当前目标后重发。
- 恢复等待绑定的停止回执时，如果旧 Run 的终端租约已换，原回执结算为未确认。旧 Run 仍可从转写补齐，新的租约不收到停止键。
- 停止早已完成，界面却一直显示「停止中」：停止的 Run 结算时推出去的控制帧还带着 `held: stopping`，随后 `interrupting` 清掉时既没有 Run 变化也没有后端状态变化。现在 `SessionActor` 每次阶段（`trace.ts#SessionPhase`）变化都经 `dispatch.ts#NativeDispatcher.watchPhase` 让同步流重推状态与控制帧。
- 消息在 `queued/waiting` 与 `preparing/runtime` 之间反复（每 1.5 s 一次）：后端每次退回的原因记在 Run 的 `native.diagnostic`（`stage: 'waiting'`），重新 arm 时清掉；超过 `CLI_BUSY_LIMIT_MS` 失败时保留最后一次原因。
- `agent_stop` 用调用轮次的 `runId` 撤销排队或发起停止，停止重试沿用该轮次的回执。已发送的调用在会话锁里核对当前执行身份，驱动写入前通过 `beforeWrite` 再核对一次。只有旧格式 `activeTurnId` 时，同一终端需空出控制权，ID 需匹配当前调用。后端缺少当前回合 ID 时，须是同一终端租约内唯一已收到回执的运行中主消息。后端不支持指明目标时，在被调用会话里停止当前任务。
- 原子替换回合（`replaceTurn` / 立即发送）必须观察到新回合回执与新 `nativeTurnId` 才可结算旧回合，否则抛 `NATIVE_STOP_UNCONFIRMED` 保持失败封闭，不会在未确认替换时把仍在运行的旧回合误标为已中断。
- 没恢复的会话里发消息，先进内容区、跳到排队栏、恢复后又回内容区：快照的 `placement` 曾直接取 `admission` 的 `held`，worker 接手到 arm 之间的 `sending`、`CLI_BUSY` 后的 `retrying`、CLI 冷启动的 `turn_running` 都会把它算成排队。现在按 `control.ts#ownProgress` 区分；仍跳时看快照里 `held.reason` 与 `dispatch.ts#NativeDispatcher` 的 `taken`。
- 新会话的第一条消息显示「暂时无法确认是否已发送」，CLI 却从没起来过：argv 路径的 fence 在拉起进程之前提交，终端服务校验启动参数时就拒绝（例如单个参数超过 8 KiB）也曾被记成 `uncertain`。现在这几种拒绝（`session-actor.ts#LAUNCH_REFUSED`）记为可恢复的失败；仍出现时看 `riffet logs --scope dispatch` 里那条 run 的 `code`。
- Cursor 会话里出现一条用户没发过的「用户消息」，内容是成员规则（`<riffet-member>`）中间的一截：冷 `--resume` 后 CLI 卡顿，吞掉了大段粘贴的开头和 bracketed paste 起始标记，剩下的字节被当作普通输入打进输入框，原来的读屏判断认作「我们的消息」并按了回车。现在 `plugins/riffet/cursor/cli-adapter.ts#cursorComposerWriteBroken` 识别这种残缺（折叠占位的行数不对，或长消息以纯文本显示却不见结尾），`plugins/riffet/cursor/native/input-delivery.ts#writePrompt` 清空输入框后重贴，始终不对就不按回车，抛 `NATIVE_INPUT_NOT_TAKEN`，这里记为可恢复的失败；清空途中 CLI 自己跑起来了或输入框仍残余草稿则抛 `NATIVE_INPUT_PARTIAL`，记为结果未确认，且 `actor-blockage.ts#buildInputReleaseBlockage` 在 `idle` 下仍为此类 `NATIVE_INPUT_PARTIAL` 提供 `end-runtime`（含 `check-status`）与 `open-terminal` 出口，避免会话被残留草稿锁死。
- 重启被拒或一直等待：`GET /api/service/restartable`，对应 `dispatch.ts#restartability`；暂停派发是 30 s 租约（`dispatch.ts#DRAIN_LEASE_MS`），等待方不续期会自行失效。
- 空闲 CLI 不被回收或被误回收：监控接口 `agentProcesses` 给出每个 CLI 的 `AgentRetention` 与预计停止时间；回收日志无 scope，按消息文本过滤 `riffet logs`，如 `reclaimed idle agent CLIs`、`agent reclaim pass failed`。生命周期见 docs/guide/performance.md §3.10。
- `riffet-mux` 宿主自身内存归属与异常保护：`agent-processes.ts#agentMemoryBreakdown` 现将 `daemonPid` 计入对应会话的独占内存；`reclaim.ts#AgentReclaimer` 在每轮巡检中校验存活 `riffet-mux` 的 OS RSS（按 `TERMINAL_BUDGET.muxRssWarnBytes` / `muxRssCriticalBytes` 分级）与 `buildHash` 漂移，结果记入 `report().muxDaemons` 并去重落日志（`stale riffet-mux daemons running`、`riffet-mux memory anomaly`）。当单宿主突破 `muxRssCriticalBytes` 且所属会话无前台/后台在途工作并可按原生 ID 恢复时，跳过空闲时长、`subscribed` 与 `unobserved` 约束立即在会话锁内安全回收（`reclaimed runaway riffet-mux daemon`），避免失控宿主拖垮机器。
- 终端持有的会话无法发送：日志 `releasing a terminal hold failed`、`following a terminal-held conversation failed`；持有的 token 存在会话旁的 `terminal-hold:` 密钥里（`terminal-hold.ts#SECRET_PREFIX`）。
- `input_sent` 回执超时偶发被推迟一整段 `intervalMs`：定时器提前 1ms 醒来时，若 `watchDeliveries` 读到的 `now()` 刚未超过 `confirmationMs`，紧随其后的 `scheduleTimer` 跨毫秒后再读 `now()` 会使 `lane.ts#nextLook` 误以为已过窗口被 `busy` 豁免而改排 `intervalMs`。现 `SessionActor.wake()` 把同一次 `now()` 快照同时传给 `watchDeliveries` 与 `scheduleTimer`，消除跨毫秒裂缝。
- 立即替换发送（`replaceTurn`）回退到「先停再发」后仍被旧的 `CLI_BUSY` 退避挡住 1.5s：`execution-adapter.ts#replaceTurn` 在 `recover` 将消息退回 `queued` 时返回 `skipped`，`actor-interrupt-execution.ts#performInterrupt` 原先只在 `delivered` 分支清理 `nextAttempt`。现回退分支同步清理 `accepted.id` 的 `nextAttempt`，停完回合即可立刻派发。
- 使用 Cursor 或 Antigravity 的常驻团队成员后台任务（如记忆整理）启动即报 `Choose a permission setting supported by this backend`：二者的底层驱动通过常驻 `preToolUse` 钩子实现后台 `dontAsk`，但为了避免普通项目用户在输入框误选，未将 `dontAsk` 暴露进 `capabilities.permissions`。现 `session-input.ts#resolveNativeSessionInput` 对内部调用（`headers === undefined`）且属于常驻成员会话的 `dontAsk` 放行，交互式 HTTP 请求仍按 `capabilities.permissions` 校验。
- 首条消息未绑定 `nativeSessionId` 即落入 `uncertain` 导致「检查状态/继续」失效：`actor-recovery.ts#mayReleaseInput` 在 `native.nativeSessionId` 缺失时改为要求匹配的 `backendId` 与同一 `terminalId`（即便是重连放行也不放松到新终端），交由驱动核对空提示符与启动边界。
- 驱动反复返回 `CLI_INTERACTION_REQUIRED` 却始终报告 `phase: 'idle'`（未发布 `attention`）导致每 1.5s 死循环卡在「发送中」：`session-actor.ts#recoverDelivery` 对未处于 `busy`/`attention` 时的 `CLI_INTERACTION_REQUIRED` 同样计入 `CLI_BUSY_LIMIT_MS` 上限，并在进入 `attention`（含 `requiredAction` 或 `interaction`）时清零 `blockedAt`。
- 任意 `uncertain` 消息在空闲终端输入框仍留有草稿时（不限于 `NATIVE_INPUT_PARTIAL`），`actor-blockage.ts#buildInputReleaseBlockage` 统一按 `dispatchHold === 'attention'` 识别并附带 `context.cause = 'composer_draft'` 与 `open-terminal` 出口（`phase === 'attention'` 且终端存活时亦提供 `open-terminal`），避免仅剩无反馈的「检查状态」。
