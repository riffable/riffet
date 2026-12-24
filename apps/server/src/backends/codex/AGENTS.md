---
module: server.backends.codex
recordings: fixtures
verify:
  - npx vitest run apps/server/src/backends/codex
---

## 职责

Codex 与 TRAE CLI（共用 App Server 协议，`flavors.ts`）驱动：启动或连接 App Server，将工作台输入转为回合，把线程读入会话日志。

## 入口

- `index.ts#CodexBackendAdapter`（驱动入口、预热）与 `runtime.ts#CodexSessionRuntime`（会话协调、通知分发与 `livePhase` 状态推导）。
- `connection.ts#CodexConnection`（传输/启停/切配置）、`terminal.ts#CodexTerminal`（TUI 启动）、`turns.ts#CodexTurns`（回合/命令/Run 映射唯一写入方）、`thread.ts#CodexThread`（线程与归属）。
- `pending.ts#CodexInteractions`（审批/提问/hook 确认）、`settings.ts#CodexSettings`（权限/协作模式/模型）、`dispatch.ts#CodexDispatch`（发送/插话/打断/斜杠命令）。
- `notifications.ts#CodexNotifications`（按 `NotificationGate` 顺序分发）、`event-log.ts#CodexEventLog`（事件窗口）、`history-sync.ts#CodexHistorySync`（历史同步）。
- `transcript-source.ts#CodexTranscriptSource`（入 journal 唯一路径）、`apps/server/src/backends/shared/codex-app-server.ts#CodexAppServer`（进程与 JSON-RPC）、`recording.ts#replayFactory`、`request-records.ts#readCodexRequests`。

## 不变量

- App Server 是线程唯一读源；日志实体按 item id 命名（`project-item.ts`），实时通知、重读与重启写同一实体。
- 回合读到定稿副本才算结束；历史暂返 `interrupted` 时 `transcript-source.ts#turnReopened` 只恢复最后一个已结算回合；补读核对线程/连接/运行版本，已结束回合不因迟到开始通知抢前台。
- 运行时须在宿主提供 `host.transcript` 后创建，否则 `event-log.ts#CodexEventLog` 的 `journalRead` 为 false，导致草稿流与转写源双写。
- 预热 App Server 只交予 `launch.ts#warmKey` 完全一致的新会话；`launch.ts#sessionWarmKey` 从 `apps/server/src/backends/shared/launch-input.ts#SessionLaunchInput` 派生，`launch.ts#startCodexWarm` 拿临时 MCP 签名后拉进程前即 `alias` 真实键。
- `turn/start` 未应答期间开始的回合仅凭命令标记或 `turn/start` 应答绑给 Run（`turns.ts#bindDispatchedTurn`、`noteUserMessage`），不按到达顺序或 `onServerRequest` 认领。
- 能力按 `config.ts#probeAppServer` 与 `initialize` 的 `userAgent` 判断（如 `config.ts#supportsSteerVersion`），不按路径缓存；自定义权限只更新状态，不写回预设。

## 外部行为

- 成员的 Codex 进程与线程配置关闭原生记忆读取及贡献，TRAE 继续使用关闭 `features.memories` 的派生配置。Riffet 显式提供允许的索引。原生恢复保留历史，已加载的线程与旧原生整理记录要用原生侧另行验证。

- 普通消息、引导和原生命令走同一 App Server，`dispatch.ts` 不等伴随终端的查询。模型准备后复核连接和线程，服务端在提交时从存储读取可选终端身份供停止使用。

- 用卡只在用户确认后通过同一条短连接重新查卡并提交指定卡号。缺少完整明细、账号或目标变化时不代选其他卡。结果不确定时不自动重试。
- 官方登录的额度与权益只从同一次 `account/rateLimits/read` 构造（`account-usage.ts`）。总数以 `availableCount` 为准，卡片明细可能缺失或截断。无凭据和兑换 ID 的详情只在服务端缓存，手填密钥、地址和模型源不读官方登录额度。

- 协作模式存 `agent`/`plan`：下发 `agent` 写原生 `default`，`plan` 的 `collaborationMode` 须带模型与推理强度；`flavors.ts#CodexFlavor.nativeCommands` 管斜杠命令与回执（`/goal` 按 `goals` 显示、以 RPC 结算、由 Codex 自主开工，重连冲突只读回一次）。
- TRAE CLI 0.217.0+ 团队成员用独立 `TRAE_HOME` 与共用 `TRAECLI_HOME`，命名权限须写专用 `traecli.toml`（`standing-home.ts`），公共会话按群隔离记忆并关提权、后台用 `never`。
- Codex 跨模型家族续聊须共享会话目录、CLI 和原生 `model_provider`（`index.ts#canContinueProfile`）。切换失败时用原模型恢复。
- `trae-gateway` 注入 `TRAE_API_BASE_URL`/`TRAE_*_FUNCTION`，同 `TRAECLI_HOME` Profile 支持跨模型系原位续聊；目录/管理/侧边聊天优先鉴权回环 WS，否则 Unix socket。
- 回看历史与正式回合共用 `CodexBackendAdapter` runtime 表，仅确认原生线程归属后写持久绑定；MCP 共用秒级 `tool_timeout_sec`，查询仅走当前在线 App Server 并核对线程/连接/配置；子任务与父回合后残留的原生命令可单独停止。
- `turn/completed` 报 `codexErrorInfo: unauthorized` 显示登录入口；`final_answer` 与 `error.willRetry` 发临时进度提示；普通 `turn/start` 返回回合 ID 后 `dispatch.ts#CodexDispatch.send` 立即发 `native_input_receipt`（`turn/steer` 仍等回显）。
- 等待审批时保留 `activeTurn.turnId` 供停止，`dispatch.ts#foregroundTarget` 拒引导；App Server 进程组退出关伴随 TUI 并结算中断，仅 socket 断开则等重连；外部持有者探测不全时 `external-sessions.ts#CodexExternalSessions.holder` 报 `PROCESS_UNVERIFIED`。
- 伴随 TUI 仅 `attachTerminal: true` 拉起；连接时经 `observation.ts#CodexObservation.trust` 自动信任自有 hook。已启用的外部 hook 仅 `untrusted` 和 `modified` 交给 `pending.ts#CodexInteractions.noteUntrustedHooks` 审核，`managed` 由系统策略信任。reasoning 旁白/思考由 `drafts.ts#reasoningChannel` 看粗体标题判定。
- 录制与回放：App Server（含 Bash hook，`recording.ts#hookProblems` 校验）在 `fixtures/app-server/` 与 `fixtures/traex/`（`pnpm record codex all --check`、`recordings.test.ts`），rollout（`rollout-records.ts#rolloutRows`）在 `fixtures/rollout/`；录制自动保护 `config.toml` 的 hook 信任。
- rollout 按已提交行增量恢复计划、固定边界补读用量/分享/追踪（首回合前 developer 归首回合、重复 `base_instructions` 算提示词）；`imageGeneration` 投影为 `image_generation` 并剥离大 base64；打断后未完回答不在定稿副本中。
- 测速（`metering.ts`）将全部 `subAgentActivity` 计入等待、无流式参数按 `observed` 扩展；`transcript-source.ts#writeTurn` 容忍并行/跨旁白 `tool_call` 与 `tool_call_update` 交错，仅跨回合、非工具逆序或临时 id（`item-*`）越位时 `rebuild`。

## 排障

- 停止后立即续聊遇到旧终端地址失效时，`connection.ts#CodexConnection.start` 复用旧连接的进程组退出检查。确认退出且原线程、终端和地址仍匹配，才清理伴随终端并恢复原线程。失败时查 `codex-recovery` 日志。
- 菜单找不到 CLI：`availability.ts#availabilityOf` 在 `ENOENT` 后复核文件；升级首次探测超时：`config.ts#probeAppServer` 回收进程组重试一次并共用在途探测。
- 流式末行闪现片段：查 `journal_events` `kind='draft'` 的 `-draft:<n>`，说明有路径创建运行时缺 `host.transcript`。
- 正文缺失/不结束：查 `riffet logs --scope codex-history,codex-journal`；归属冲突/恢复失败：查 `--scope codex-recovery`；协议复现用 `pnpm record codex <场景>`。
- 新建未落盘线程报错：TRAE `-32600 missing current rollout` 在首落盘窗口按待落盘；Codex 0.177+ `thread/turns/list` 报 `... rollout at ... is empty` 经 `errors.ts#isEmptyThreadRolloutError` 判 `pending`。
- 恢复后上回合 token 变小、耗时暴涨：`thread/resume` 重发旧 `thread/tokenUsage/updated`，`metering.ts#noteTurnUsage` 只计正在计量的回合。
- TRAE CLI 多轮会话第 2 轮起 TPS 虚高、`stream` 误降级 `observed`：`traex` 在 `turn/started` 后立即带着新 `turnId` 重发上一轮的 `thread/tokenUsage/updated`（`total` 未超过上一次高水位）；`metering.ts#turnUsageOf` 据 `CodexContextMeter.lastTotal` 忽略该陈旧帧并将新回合基线锁定为 `total`。
- `turn/start` 刚应答即 `turn/interrupt` 报 `-32600 no active turn to interrupt`：具名停止在原窗口内核对回合与租约后重试。
- 改权限/模型报 `no rollout found` 或权限回读 `custom`：在线更新走 `settings.ts#CodexSettings.applyThreadConfig`（`thread/settings/update`）并清旧 `status.approval`；Codex 0.177+ 须在 `config.ts#permissionOf` 与 `permissionParamsOf` 显式传 `approvalsReviewer: 'user'`。
