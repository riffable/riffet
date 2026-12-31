---
module: server.backends.claude
recordings: fixtures
verify:
  - npx vitest run apps/server/src/backends/claude
---

## 职责

Claude Code。Journal 管转写，Hook 管请求，画面管按键、忙闲与后台。

## 入口

- `index.ts#ClaudeBackendAdapter`（预热、hook）与 `runtime.ts#ClaudeSessionRuntime`（经 `session-state.ts#reduce` 归约发布状态）。
- `interactions.ts#ClaudeInteractions`（审批/提问）、`sends.ts#ClaudeSends`（发送/回执）、`stops.ts#ClaudeStops`（中断）、`admission.ts#admit`（准入）。
- `screen-watch.ts#ClaudeScreenWatch`、`surface-observation.ts#ClaudeSurfaceObservation`、`surface-navigation.ts#CLAUDE_NAVIGATION_GRAPH`（`composer.ts#ComposerDriver` 锁内走屏）。
- `transcript-source.ts#ClaudeTranscriptSource`（唯一转写摄取、`lane-read.ts#LaneRead`）、`input-receipts.ts#ClaudeInputReceipts`、`transcript-repairs.ts#ClaudeTranscriptRepairs`。
- `rows.ts#claudeRowSignals` 与 `row-mapper.ts#mapRow` 分别产回合边界和时间线事件，行分类同步改。

## 不变量

- 主线程 `PreToolUse`/`PermissionRequest` 可恢复 Hook 回合；结束与续接以 Journal 游标为准，迟到工具 Hook 不重开已结束回合。
- 转写只追加：游标为字节偏移+文件身份，`transcript-source.ts#ClaudeTranscriptSource` 按 `uuid`+分段命名实体（G2/G7/G8）。
- 流式草稿（`live/drafts.ts#plan`）仅作占位、宁缺勿重，重启不为已开回合起草；仅 `failed` 回合按原 id 转正，转写补出同段时收回。
- 早于 prompt 到达的 `PreCompact` 按 `prompt_id` 压住并入同回合；新启 CLI 经 `ready-gate.ts#ReadyGate` 在 `SessionStart` 后见输入框才就绪。
- `stops.ts#stopMainTurn` 发 Esc 前复核目标、键盘归属与 `terminalId`（不校验 `epoch`）并报 `onAccepted`；等期留 Journal 自然结局，具名确认先记回执，无停键返未确认。
- 30 s 内连退两次下次去 `--resume`（`launch-guard.ts#QUICK_EXIT_LIMIT`，持久化）；`index.ts#ClaudeBackendAdapter` 先登记运行时再 `setNativeSessionId`，失败且终端未换则撤回；`binding.ts#refreshTerminalStatus` 用 `launches` 丢弃旧终端晚到检查。
- 仅 `runtime.ts#ClaudeSessionRuntime` 写 `state`/调 `setStatus`/`dispatchSignal`，子组只拿 `…Deps`；`index.test.ts` 与 `recording.ts` 依赖运行时转发成员与 `screenConvergenceSupported`，不可删或搬走。
- `hook-routes.ts#handleHook` 固定前置，且 `matchesTurn` 须在分发前取值（防 `noteToolHook` 自开回合误领引导）。
- 预热键由 `warm.ts#sessionClaudeWarmKey` 从 `apps/server/src/backends/shared/launch-input.ts#SessionLaunchInput` 派生。
- 被顶掉且无具名结束的主回合按 T8 由 `lane-read.ts#open` 写 `interrupted`（`runtime.ts#onTurnEnded` 跳过 `superseded`，子车道仍写 `completed`）；本地未跟踪时 `runtime.ts#openJournalTurn` 取服务车道活跃回合。
- 读屏由 `surface.ts#ClaudeSurfaceReader` 轮询，锁内复核。读失败保留转写。

## 外部行为

- [主动发送](../../../../../docs/DELIVERY.md#11-原生-tui-消息投递)双 Esc 清输入，Ctrl+C 会停后台 Agent。Enter 未入队则撤销待停止标记。
- 停止遇 `NATIVE_HISTORY_CHANGED` 保留目标，原期限内重读，禁止补按。
- `sends.ts#promptConsistent` 认原文、已知回显、IDE 和粘贴包装。其余交 Journal，禁用子串匹配。
- [成员](../../../../../docs/TEAM.md)禁用自动记忆，由 Riffet 提供索引。群聊仅授权本群记忆，启动和探测都加载成员技能。

- `index.ts#continuationKey` 取配置目录真实路径。同目录的提供商可跨模型家族用 `--resume` 续聊。
- `models.ts#launchContext` 启动时取窗口（提供商 > 网关目录 > CLI）；`--mcp-config` 的 `timeout` 用毫秒。
- 设备截图用 MCP `content`，`structuredContent` 会遮住图片。
- `/plan` 静态列出，`/goal` 交 CLI，`/autocompact` 设置只认 CLI 列出的内置命令，同名 Skill 优先。
- Journal 独立摄取（活跃/未释放 `uncertain` 300 ms，空闲满 30 s 5 s，事件立即唤醒）；`transcript-repairs.ts#planLifecycleRepair` 修旧游标，`input-receipts.ts#scanInputs` 续扫；用量按 `stepId` 覆盖并可静默补尾。
- `--settings` 设 `skillOverrides.auto-mode-setup=off`，未配 `tui` 时默认 `fullscreen`；`launch.ts#inspectClaudeScreen` 判键盘归属并识引导页；`AskUserQuestion` 透传 `description`/`preview`，双栏预览与多题标 `attention`，按调用 ID 收到结果即撤下等待。作答取 `row-mapper.ts#questionAnswers`。
- 主会话 `/new` 空话题直结；`/clear` 新 ID 取 `SessionStart(source=clear)` 并交接回执/释放旧 `uncertain`，2.1.332 写新文件认领 `/new` 命令行。
- 版面见 `live/screen.ts#CLAUDE_SCREEN_LAYOUT` 与 `fixtures/screens/`；`live/markdown.ts#drawnTables` 还原框线/记录表；新版先 `pnpm record claude frames` 过测试再提 `launch.ts#CLAUDE_CLI_VERSIONS`。
- 转写与 Hook 录制在 `fixtures/transcript-hooks/`（`pnpm record claude <场景|all> [--check]`，`recordings.test.ts`）；分叉按 `Session.inheritedHistory` 偏移起读（`share-read.ts` 等）并控磁盘预算；`Read` 图片经 `image-snapshots.ts#readClaudeImage` 读、`transcript-repairs.ts#repairReadImages` 补旧会话。
- Hook：`hook-bridge.ts#ClaudeHookBridge` → `hook-routes.ts#ClaudeHookRoutes`；缺 id 追平转写接唯一 `AskUserQuestion`；`interactions.ts#permissionForDialog` 取整卡；主线程权限放行后见 `composer` 即由 `interactions.ts#confirmPermissionFromScreen` 确认。
- 流中途断流（`truncatedAfterOutput`）由错误行接替草稿 id 保正文；子 agent 后台通知未由主会话发起则跳过（`activity.ts#notified`），缺终态 meta 由 `transcript-source.ts#children` 按父车道收口，子压缩只在 `row-mapper.ts#MapperState` 建活动。
- 队列与回执共用 `rows.ts#ClaudeInputQueue`（`queueTranscriptOnly` 不开回合），多行粘贴经 `rows.ts#stripPastedContent` 解包并走 `rows.ts#claudeSamePrompt`（`queueReleasedAt` 退出无标认领）；`screen-watch.ts#canReleaseAfterLaterTurn` 仅在栅栏后有显式结束的已完成回合且空闲无接管时放行 `uncertain`。
- 后台 Bash 标题取 `activity.ts#noticeInfo`、退出码取 summary 末处写 `jobResult`；测速 `step-meter.ts#ClaudeStepMeter` 仅认 `api-request`/`user`/`assistant`；恢复占位行由 `rows.ts#isClaudeSyntheticPlaceholder` 跳过。
- 停键：主回合与审批框用 Esc，后台 agent 用 `C-c`（`stops.ts#stopBackground`）；停止时挂起 `PermissionRequest` 以 `deny + interrupt: true` 作答（`interactions.ts#cancelPending`），等待期不重发审批卡。
- 网关拒检 auto 记入 `auto-mode.ts#ClaudeAutoModeChecks` 标 `approvalWarning`；旁白只看签名 `narration`（`rows.ts#isNarration`）；私有 `api-request*` 改 `request-records.ts`；拒绝降级写 `model_fallback` 并对账 `NativeStatus.modelFallback`。

## 排障

- 粘贴未提交查 `[claude-surface]` 的 `op: enter`，正文与附件查模型请求或转写。
- 菜单缺 CLI 查 `launch.ts#claudeAvailability`。Hook 查 `riffet logs --scope claude`。关闭桥先等启动，再停心跳。
- 卡忙先查 Journal 与 `[claude-surface]`（未知 8 s 采样）。`screen-watch.ts#convergeMainTurn` 见稳定空闲（10 s/3 帧、无标记空框 30 s/5 帧、Esc 后无输出 3 s/3 帧）经 `stops.ts#endJournalTurn` 补 `interrupted`。
- 排队发不出时查 `sends.ts#ClaudeSends`、`composer.ts#submitPaste`，切配置查 `runtime.ts#relaunchControl`。
- 发送长等确认：查 `lane-read.ts#flush` → `sends.ts#settleReceipt`（`absorbed_mid_turn`）、`runtime transcript read failed` 与 `sends.ts#claimingSend`；回合后转圈 1 分钟变未确认查 `meta.turn_ended`。
- 重启后无引导按钮：冷回放不发 `activeTurn`，待主线程工具 hook 到达由 `runtime.ts#adoptPublishedTurn` 补发，否则 `runtime.ts#steerTarget` 返 `STEER_TARGET_CHANGED`。
- 停止未确认或 `native_stop_target_changed`：核对 `screen-fixtures.test.ts`、`native-stops:<会话 id>` 与 `repeatableStop`（`apps/server/src/native/actor-interrupt.ts#beginInterrupt`）；CLI 自开回合由 `stops.ts#assertExpectedStop` 先认 `stopping`；残留提示查 `stops.ts#stopMainTurn` 的 `quiet` 与 `turnNotice`。
- 压缩状态异常：按 `PreCompact` 活动 ID 核对服务车道与尾窗字节重放，失败/中断先撤提示、journal 写败交轮询重试。
- 2.1.346 后台提示忽略大小写，见 `apps/server/src/adapters/cli/claude-code.ts` 与 `fixtures/screens/2.1.346/background-list.txt`。
- 附加目录缺焦点、路径或有特殊按键时交终端。
