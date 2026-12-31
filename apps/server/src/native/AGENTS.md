---
module: server.native
verify:
  - npx vitest run apps/server/src/native
---

## 职责

把工作台消息投递到各 Agent CLI 并收敛结果：派发排队、空闲回收、终端接管、外部导入与客户端能力过滤。

## 入口

- `dispatch.ts#NativeDispatcher`：消息从 `queued` 到终态的唯一推进方，兼管暂停派发与重启判断。
- `session-actor.ts#SessionActor`：单会话调度与在途操作；唤醒、观测与命令结束经 `mailbox.ts#Mailbox` 串行处理。
- `session-machine.ts#reduce`：纯函数状态归约，返回 `Effect`；`actor-observations.ts` 备输入并按序应用（docs/TURN-LIFECYCLE.md §12.8）。
- `lane.ts#admission`、`lane.ts#runtimeAdmissionHold`、`lane.ts#queueOf`、`lane.ts#nextLook`：准入判定（派发前、`execution-adapter.ts` 写前复核与 `recoverDelivery` 共用同一运行时门禁）、客户端队列视图与下次唤醒时刻。
- `reclaim.ts#AgentReclaimer`（空闲与内存回收）、`terminal-hold.ts#TerminalHolds`（终端接管单写入约束）、`client-features.ts#clientSupportsFeature`（能力过滤）。

## 不变量

- 至多一次写入：超时/重启/收敛不重发；不确定投递记 `uncertain` 占队列（`lane.ts#holdsUnconfirmed`），可人工确认或凭后端证据写 `queueReleasedAt` 放行，迟到带标回执仍可更正（docs/DELIVERY.md §2）。
- 非活跃回合下被拒（含非 `busy`/`attention` 时的 `CLI_INTERACTION_REQUIRED`）受 `session-actor.ts#CLI_BUSY_LIMIT_MS` 约束；仅待应用配置重启暂停计时，进 `attention` 清零 `blockedAt`。
- `session-machine.ts` 保持纯函数：不写存储、不调 `Date.now()`、不碰 actor Map；读走 `DurableView`/`Ledger`（复用 `apps/server/src/store/run-step.ts`），时间走传入 `clock`，写以 `Effect` 返回并校验 `expect`。
- 画面空闲不结算 Run，终态只认带 `commandId` 或回合 ID 的结束事件（T4）；证据按回合归属（`session-machine.ts#ownTurn`、`session-machine.ts#earlierTurn`，T5）；`turnNamedAt` 须持久化。
- 派发受阻时空闲不结算。确认空闲 `session-machine.ts#IDLE_RECONCILE_MS`（60 s）记「结果未确认」；持久绑定 App Server 的已回执 Run 重启后继续等原生结局。
- 回合链（T7）：`native_turn_continued` 换新 `nativeTurnId`、旧 ID 进 `previousTurnIds`（`session-machine.ts#continueTurn`）；推断/驱动结局随接续重开并标 `observed`，用户停止、非本 Run 停止中或已有更晚写入（`overtaken`）不重开。
- 判定窗口一律用 `options.clock.elapsedSince` 防墙钟跳变（T9）；`SessionActor.wake()` 将同次 `now()` 快照共传 `watchDeliveries` 与 `scheduleTimer` 防跨毫秒推迟。
- checkpoint 与消息并行，`dispatch.ts#NativeDispatcher` 的 `beforeTurn` 只留早于认领的内容；`SessionActor` 处理不嵌套，内部即时观测调 `apply` 不调 `observe`。
- `session-actor.ts#configBlockage` 所有权五问：`SessionActor` 首次见待应用配置创建并唯一写入，按 `sessionId + revision` 索引，收敛/移交清空并随 actor 释放，晚到状态重读配置、旧动作由锁内版本校验拒。
- `trace.ts#SessionPhase` 由活跃 Run 与在途操作推导，跨重启唯一依据是 `runs` 表；展示位（`control.ts#placementOf`、`control.ts#ownProgress`）与准入（`lane.ts#admission`）分离，纯后端阻塞由 `lane.ts#heldByProvider` 定期重读。
- 同会话启停、配置、发送准入和中断在 `apps/server/src/agent-host/session-lock.ts#SessionLock` 下串行；改配置先 `dispatch.ts#reserveSessionStart` 再拿锁（`configure.ts#configureNative`）；建会话入口统一经 `session-input.ts#resolveNativeSessionInput`（内部常驻成员允许 `dontAsk`）。
- 回收依持久化 `reclaim.ts#UsageRecord`（agent-usage.json）与 `reclaim.ts#settledScreen`，无抓屏或拿不到锁均保留；终端接管期间单写入方，进程按 pid+启动时间识别（`terminal-hold.ts#TerminalHolds`）。

## 外部行为

- `actor-blockage.ts#buildAttentionBlockage` 仅为真实交互或被终端挡住的队首消息提供终端入口。

- `agent_call` 按服务器容量排队，见 `call-capacity.ts#CallCapacity`。等待确认让出容量，恢复时重新计入。重启按活跃 Run 恢复。

- 渠道身份随 Run 同步和导出。派发时 `renderChannelInput` 只附姓名、时间和短引用，命令保持原样。

- 未确认投递留有粘贴回执，或输入阶段的错误指向终端时，给同一会话的原终端保留查看入口。仅凭写入阶段无法断言草稿仍在。

- `listed: false` 未置顶插件会话仅在 `visibleSessionsForClient` 过滤；客户端能力取 `CLIENT_FEATURES_HEADER` 或 GET 流 `?features=`（`client-features.ts#registerSessionVisibilityHook`）。
- Web 停止走 `delivery=stream`：先落 `requestId` 回执再发 `control.stops`；写入前可撤回，仅换 `terminalId` 或目标变动作废（`stop-receipt.ts#runMatchesStopRuntime` 不看 `epoch`）；替换须停后放行，`replaceTurn` 无新回执与 `nativeTurnId` 抛 `NATIVE_STOP_UNCONFIRMED`。
- 主会话无参 `/new` 空话题可由驱动在启 CLI 前提交栅栏并直结；启动设置/登录/信任提示报 `phase: attention` + `requiredAction`，就绪后恢复。
- 无命令 ID 回执经 `packages/contracts/src/prompt-match.ts#samePromptText` 匹配（仅 `U+FFFD` 处允许差异）；调度验证用 `dispatch.test.ts` 与 `dispatch.property.test.ts`（`RIFFET_PROPERTY_RUNS=5000`），录屏在 `apps/server/src/backends/claude/fixtures/screens/`。
- 回收共用单次进程快照与 `agent-processes.ts#memoryPressure`（快照不全跳内存回收、持锁后 epoch 变保留）；`agent-processes.ts#agentMemoryBreakdown` 计入 `daemonPid`，`reclaim.ts#AgentReclaimer` 巡检 `riffet-mux` RSS 与 `buildHash` 漂移，超 `muxRssCriticalBytes` 且空闲可恢复时锁内立即回收。

## 排障

- 仅工作调用可授予 `call-screen:`。解除配对后丢弃控制、委派和打开授权。工具未更新查 `reclaim.ts#restartWhenRested`，空闲或 Run 结束时持锁检查再停旧进程。
- 查消息/会话流转：`riffet logs --scope dispatch`（`trace.ts#DispatchTrace`，看 `event=run`/`phase`）；状态写不进查 `Store.applyRunEvent` 拒边或 `Store.annotateNativeRun` 拒状态补丁；卡 `queued/waiting` 查 `lane.ts#admission` 与 `native.diagnostic`。
- 软停收 `onAccepted` 等至 13 s（共享 23 s、有绑定上限 30 s），超时由 `actor-interrupt-execution.ts#performInterrupt` 锁内复核写 `NATIVE_STOP_FORCED`；具名停止经 `execution-adapter.ts#stopTurn` 先写 Journal 再结算，写败保 `pending`、换租约结未确认。
- `replaceTurn` 回退排队须同步清 `nextAttempt`；`agent_stop` 在锁内与 `beforeWrite` 双核身份；停止后仍「停止中」查 `dispatch.ts#NativeDispatcher.watchPhase`；睡眠/断网后误停查 `event loop blocked` 与 T7 换 ID。
- 停止退回未领 steer 留 `queued / steer_fallback`（`session-machine.ts#canApplyTurnOutcome` 不因旧回合结算）；hook steer 不凭父回合 `busy`/`running` 豁免 `confirmationMs` 超时（仅 `providerAcceptedAt` 豁免）；Cursor 补充消息查 `native.nativeInputBoundary` 的 `toolCallId`。
- 旧 `uncertain`/steer 锁死队列：目标回合结束后由 `session-actor.ts#SessionActor` 与 `apps/server/src/store.ts#Store` 按 `isSteerTargetTurnEnded` 写 `queueReleasedAt`；普通 `uncertain` 经 `canReleaseAfterLaterTurn` 与 `SERVER_BUDGET` 重试放行；历史 `reconcilable` 进调度门禁须经 `apps/server/src/store/runs.ts#hasReleasedUnheardTurn` 排除 `steer` 与已退出/换代终端，后台任务只挡 `pendingRelaunch`、不挡普通发送。
- 未绑 `nativeSessionId` 首条消息经 `actor-recovery.ts#mayReleaseInput` 仅在同一 `backendId + terminalId` 放行；原生协议凭后续回合证据可在无终端时放行。只留粘贴回执时给原绑定提供检查入口，普通等待不按提示文字推断草稿。
- 启动被拒（`session-actor.ts#LAUNCH_REFUSED`）或确定未写正文（`NATIVE_INPUT_NOT_TAKEN`）记可恢复失败，可能写入时按未确认投递处理；一直 `running` 查 `watchDeliveries` 与 `session-actor.ts#IDLE_RECONCILE_MS`。
- 重启等待查 `GET /api/service/restartable`（`dispatch.ts#restartability`、`dispatch.ts#DRAIN_LEASE_MS`）；空闲回收查 `agentProcesses` 与 `subscribed`；终端接管失败查日志与 `terminal-hold.ts#SECRET_PREFIX`。
