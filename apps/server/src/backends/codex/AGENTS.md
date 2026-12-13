---
module: server.backends.codex
recordings: fixtures
verify:
  - npx vitest run apps/server/src/backends/codex
---

## 职责

Codex 与 TRAE CLI（同一套 App Server 协议，`flavors.ts`）的驱动：启动或连接 App Server，把工作台的输入变成回合，把线程读进会话日志。

## 入口

- `index.ts#CodexBackendAdapter`：驱动接口的实现，发送、打断、状态、预热。
- `runtime.ts#CodexSessionRuntime`：每个会话一个，协调下面几个对象，分发通知，推导状态（`refreshStatus`，phase 只在 `livePhase` 计算）。
- `connection.ts#CodexConnection`：传输、端点归属、启动与重启、配置切换。
- `terminal.ts#CodexTerminal`：TUI 启动与端点确认。
- `turns.ts#CodexTurns`：当前回合与回合、命令、Run 的对应，只能经它的方法改。
- `thread.ts#CodexThread`：打开或恢复线程、常驻配置、已加载线程的归属。
- `pending.ts#CodexInteractions`：审批、提问、异步问题与模式变更请求。
- `settings.ts#CodexSettings`：权限、协作模式、模型、目标、标题。Codex 启动、恢复和设置回报中的沙箱、审批策略与审核方共同决定显示的权限；自定义配置只更新状态，不写回保存的预设。
- `dispatch.ts#CodexDispatch`：发送、插话、打断、斜杠命令及其围栏。
- `notifications.ts#CodexNotifications`：通知分发表，按方法名交给负责的对象；顺序由连接的 `NotificationGate` 保证。
- `event-log.ts#CodexEventLog`：会话事件的常驻窗口、编号与 item 的投影。
- `history-sync.ts#CodexHistorySync`：读线程、导入历史、轮询。
- `transcript-source.ts#CodexTranscriptSource`：线程进入 journal 的唯一路径，合并实时通知与 `thread/turns/list`。
- `apps/server/src/backends/shared/codex-app-server.ts#CodexAppServer`：进程、socket 与 JSON-RPC。
- `recording.ts#replayFactory`：录制数据的回放，测试在 `recordings.test.ts`。
- `request-records.ts#readCodexRequests`：会话追踪的请求内容（docs/TRACE.md §2.1），读 rollout 的 `session_meta`、`additional_tools`、`turn_context` 和 developer 消息。

## 不变量

- App Server 是线程唯一的读取来源。日志实体按 item 自己的 id 命名（`project-item.ts`），实时通知、重读和重启写的是同一个实体。
- 回合读到定稿副本才算结束。历史读取暂时返回 `interrupted` 时，`transcript-source.ts#turnReopened` 撤销结束标记，但只恢复最后一个已结算的回合，更早的不回填。
- 历史补读用同一线程、连接和运行状态版本确认结果仍属于当前回合。等待和重试提示的变化不更新这个版本。原生已经确认结束的回合收到迟到的开始通知时，不再抢占前台。
- 运行时必须在宿主提供 `host.transcript` 之后创建。否则 `event-log.ts#CodexEventLog` 的 `journalRead` 为 false，草稿流把片段写进转写源写的同一个实体。
- 预热的 App Server 只交给预热键完全一致的新会话（`launch.ts#warmKey`）；不一致时静默冷启动，不报错。会话一侧的键由 `launch.ts#sessionWarmKey` 从 `apps/server/src/backends/shared/launch-input.ts#SessionLaunchInput` 派生，新增启动字段时类型检查会要求在这里处理。
- 发送期间（`turn/start` 还没应答）开始的回合，只在有证据是自己的时候才绑给这次发送的 Run：回合里的用户项带这条命令的标记（`turns.ts#bindDispatchedTurn`、`noteUserMessage`），或 `turn/start` 的应答给出这个回合 ID。不按到达顺序认领：同一 App Server 的另一个客户端或目标续跑的回合会在同一窗口开始，认领后它的结束会结算我们的 Run。`turn/started` 不带 items 时等应答或标记项；这之前到达的事件按回合 ID 写入，归属由日志按回合与命令的对应补上。审批请求（`onServerRequest`）也不再据此认领。
- 能力按 `config.ts#probeAppServer` 的结果和 `initialize` 返回的 userAgent 判断（如 `config.ts#supportsSteerVersion`），不按命令路径缓存。

## 外部行为

- Codex 会话继续保存 `agent` / `plan`。配置和开新回合时按连接的 `serverUserAgent` 核对能力，`agent` 写作原生 `default`。Plan 模式写 `collaborationMode` 时同时带模型和推理强度，它们优先于顶层同名参数。
- `flavors.ts#CodexFlavor.nativeCommands` 统一决定菜单、解析、保留名称和未确认回合。每条注册项声明回执来源。评审用应答里的回合 ID，压缩等唯一新回合里的 contextCompaction 事件，目标操作只等接口应答。激活前验证生效的协作模式，Plan 缺少确认或被改写时拒绝激活。Codex 的 `/goal` 菜单按 `experimentalFeature/list` 的 `goals` 开关显示。命令走 `thread/goal/get`、`set` 或 `clear`，以 RPC 应答结算。激活或恢复目标时由 Codex 自己决定何时开工，Riffet 不再发送 `turn/start`。尚未落盘的新线程用启动或最新设置通知和实时线程状态核对配置。重连时 `thread/resume` 可能在写入中途重放旧目标，证据冲突时只读回一次，避免重复激活。
- TRAE CLI 0.217.0 起支持团队成员。进程以成员专用的 `TRAE_HOME` 启动，`TRAECLI_HOME` 保留原生登录和历史。成员的命名权限必须写进专用的 `traecli.toml`（`standing-home.ts`）。只在 `thread/start` 传 `permissions` 表时，后续 `turn/start` 和 `thread/settings/update` 会因找不到表而失败。
- TRAE CLI 消费 `trae-gateway` 协议的模型源插件（`flavors.ts` 将解析出的 `baseUrl` 与 `x-ide-function` 分别注入 `TRAE_API_BASE_URL` 和 `TRAE_*_FUNCTION`），模型目录与额度仍由带对应环境变量的 CLI 自身提供（`modelSourceCatalogFromCli`）；共享同一 `TRAECLI_HOME` 和可执行文件的 TRAE Profile 允许在会话内跨模型系原位切换续聊（`crossFamilyProfileContinuation`）。
- TRAE 成员在创建、恢复和开始回合时按工作区、只读或完整访问选择对应的成员权限。公共会话的文件规则隐藏 Riffet 状态和原生配置，只开放本群记忆和成员技能；同一成员换群时使用另一份记忆。公共会话的 `granular` 审批关闭沙箱提权及额外权限申请。后台成员固定使用 `never`。

- 回看历史拉起的 App Server 和正式回合共用 `CodexBackendAdapter` 的 runtime 表。只有确认原生线程归属才能写入持久绑定。空闲回收从 runtime 取实际进程地址、进程组和读者状态。
- App Server 通过 `turn/completed` 明确报告 `codexErrorInfo: unauthorized` 时，会话显示登录或提供商配置入口。该回合按原生结局失败，后续回合开始时清掉旧提示。
- 当前回合的 `item/completed` 带有正文和 `final_answer` 时，发布等待回合结束的进度提示。`error.willRetry` 明确为真时，发布重试提示。两种提示随同回合的新活动、待用户操作、结束或 App Server 断连撤下。回合结局仍取定稿记录。
- 普通消息的 `turn/start` 应答返回回合 ID 后，`dispatch.ts#CodexDispatch.send` 立即经 `host.emitEvent` 发出同构 `nativeId`（`<thread>:<turn>:web:<commandId>:user`）的 `native_input_receipt`，不等 Codex 完成首轮 prewarm、插件拉取和 `SessionStart` hook 后的 `userMessage` 回显再脱离「发送中」；`turn/steer` 仍等待用户项回显。`launch.ts#startCodexWarm` 在拿到临时 MCP 签名后、拉起 App Server 之前即 `alias` 真实预热键，避免启动途中到达的新会话错过预热并重复冷启动。

- Codex 和 TRAE 的 Riffet MCP 配置共用秒级 `tool_timeout_sec`，与后端上报的超时取同一预算。会话的 MCP 查询只在该会话当前在线的 App Server 上请求 `mcpServerStatus/list`，带上原生线程 ID，返回前复核线程、连接和启动配置。切换中或离线时由目录层返回启动清单。
- Codex 和 TRAE 的子任务活动按后端、子线程和该次回合生成停止目标。父回合结束后仍在原生终端列表中的命令可以单独停止，即使 CLI 尚未发送命令完成通知。
- App Server 进程组退出后，关闭仍连到该端点的会话 TUI，按原回合 ID 结算中断。仅 socket 断开时保留原回合，等待重连。恢复会话前探测外部 CLI 持有者，进程快照或候选命令行读不全时，`external-sessions.ts#CodexExternalSessions.holder` 报 `PROCESS_UNVERIFIED`，派发按 `CLI_BUSY` 稍后重试。
- TRAE 的模型与技能目录、管理操作和独立侧边聊天复用鉴权回环 WebSocket。旧版没有该监听能力，或回环监听无法验证时，使用 Unix socket。侧边聊天借用主会话的连接时只断开自己的订阅。

- App Server 等待审批时，状态继续发布同一回合的原生 `activeTurn.turnId`，供停止请求使用。审批期间的引导仍由 `dispatch.ts#foregroundTarget` 拒绝。

- reasoning 是旁白还是思考看内容，不看字段（`drafts.ts#reasoningChannel`）：OpenAI 的 summary 每段以粗体标题开头，算旁白平铺；兼容 Responses 的网关会把别家模型（DeepSeek）的原始思维链放进 `summary_text`，没有标题，按思考折叠。
- App Server JSON-RPC：入口是 `runtime.ts#onNotification` 和 `runtime.ts#onServerRequest`。录制数据按 CLI 版本存放在 `fixtures/app-server/` 下，场景见 `recording.ts#CODEX_SCENARIOS`；TRAE CLI（`traex`）录制 answer 与 command，放在 `fixtures/traex/`，不含 hook，用 `pnpm record traex <场景>`。
- Codex 0.172.0 和 TRAE CLI 0.217.0 的录制使用真实 CLI 和回环模型服务。Codex 场景包括命令、审批、中断和 App Server 重连，TRAE 包括回复和 Bash。两者都用新版继续过上一版本写入的线程，历史条目 id 保留。
- rollout JSONL（`$CODEX_HOME/sessions/`）：用量、计划与分享读取，解析入口 `rollout-records.ts#rolloutRows`。录制数据在 `fixtures/rollout/`，只保留解析器读取的记录类型。
- 计划按 rollout 的已提交行增量恢复。补录、分享和请求追踪按固定的文件边界读取，文件更换或缩小时重新读取。用量补录只取计数和回合边界，即使结束记录附带长回答也能结算。上下文占用和压缩摘要从尾部向前定位，压缩记录里的替换历史不进入摘要。
- `imageGeneration`（rollout 中为 `Extension` + `kind: 'image_gen.generation'`，app-server 提升为顶层 `ThreadItem`）：按 `kind: 'image_generation'` 工具项投影，优先引用 `savedPath`，在 `raw` 与分享 rollout 中剥离超大内联 `result` base64；计入 `metering.ts` 的工具等待，完成通知补写 `title`/`rawInput`/`locations` 与实时项对齐。
- 打断后，未完成的回答不在 CLI 的定稿副本里（`thread/turns/list` 只返回用户消息），会话日志里也就没有这段回答。
- hook（PreToolUse / PostToolUse，只处理 Bash）：`observation.ts#CodexObservation`，记录命令改动的文件。hook 载荷与 App Server 消息录在同一份录制里；回放不投递它们（算改动需要真实的工作区），由 `recording.ts#hookProblems` 检查观察依赖的约定：每条命令有一对 hook，`tool_use_id` 是 item id，`session_id` 是线程，PreToolUse 先于 item 完成。伴随 TUI 按需拉起：`openOrResume` 仅在显式 `attachTerminal: true`（如打开终端视图）时启动 TUI，`send` 不拉起，`newTopic`/`switchProfile` 仅在原有 TUI 运行时重建；连接时复用 `observation.ts#CodexObservation.trust` 的 `hooks/list` 自动信任自有 `sessionFlags` hook，其余外部未信任启用 hook 经 `pending.ts#CodexInteractions.noteUntrustedHooks` 投影为协议级 `Hooks need review` 确认卡，确认写 `config/batchWrite`（`hooks.state`），跳过按 `(key, currentHash)` 仅在当前会话生效。
- 录制会按 Riffet 的方式确认 hook 信任，这会写用户 `config.toml` 里与正在运行的 Riffet 同名的信任项；`scripts/record.ts` 运行前记下、结束后写回。
- `pnpm record codex all --check` 用本机 CLI 跑一遍场景并与录制比较，不写入仓库；有漂移时再重录。CLI 升级后先运行 `pnpm record codex all`，再运行 `npx vitest run apps/server/src/backends/codex/recordings.test.ts -u`，在代码评审中检查行的差异。
- 测速（`metering.ts`）：`subAgentActivity` 的所有状态变更都属于等待事件（尽管只有 `kind: 'started'` 投影为时间线行），无 `item/started` 的子代理完成通知不得把子代理等待时间计入父模型生成耗时；当请求在短流式 delta 后继续生成未流式工具参数或隐藏推理时，请求窗口扩展为 `observed` 全程耗时。
- rollout 只按回合记请求内容：`turn_context` 先于这个回合的消息写入，首个回合之前写下的 developer 消息和 AGENTS.md、`<environment_context>` 归第一个回合；第一条 developer 消息重复 `base_instructions`，追踪把它算作提示词而不是注入的消息。
- 历史读取顺序（`transcript-source.ts#writeTurn`）：`thread/turns/list` 按 item 完成序返回，而实时通知 `item/started` 按开始序落盘。并行或跨旁白消息的长耗时 `tool_call` 以及合并到原卡片的 `tool_call_update` 在两者间交错属于正常现象，不触发 lane 重建；只有跨回合落位、非工具行逆序或临时 id（TRAE `item-*`）重命名越位时才 `rebuild`。

## 排障

- 新会话菜单里找不到 Codex 或 TRAE CLI：`availability.ts#availabilityOf` 会在启动探测收到 `ENOENT` 后核对可执行文件是否存在。文件存在但缺少解释器时仍会列出 Agent。
- CLI 升级后首次探测超时：`config.ts#probeAppServer` 回收超时的启动器及同组子进程，再重试一次。能力和可用性查询共用进行中的探测。再次超时会单独报告，并释放按可执行文件缓存的探测结果。
- 流式回答的最后一行轮流闪现片段：查该会话 `journal_events` 中 `kind='draft'` 的行。nativeId 以 `-draft:<n>` 结尾的是运行时写的片段，以 `:assistant` 结尾的是转写源写的累积版本；前者出现，说明有运行时在没有 `host.transcript` 的路径上被创建。
- 回合正文缺失或回合不结束：`riffet logs --scope codex-history,codex-journal`，确认是否读到了定稿副本。
- TRAE 0.217.0 的新线程可能返回 `missing current rollout`。只有 App Server 以 `-32600` 报告当前新建线程，且仍在首次落盘窗口内，才按待落盘处理。
- 线程归属冲突、启动或恢复失败：`riffet logs --scope codex-recovery`。
- 已结束回合的 token 数在下一条消息发出时变成带 `~` 的小数字、耗时长达数小时：`thread/resume` 之后 App Server 会重发上一回合的 `thread/tokenUsage/updated`（见 `fixtures/app-server/*/resume.jsonl`）。`metering.ts#noteTurnUsage` 只计入正在计量的回合，不为它新建计量。
- 协议层的问题：`pnpm record codex <场景>` 在临时项目里复现，录制数据包含运行时与 CLI 之间的每一条消息。
- 刚收到 `turn/start` 应答时，`turn/interrupt` 可能返回 `-32600 no active turn to interrupt`。有具名目标的停止会在原确认窗口内重试这一条明确拒绝，每次写入前重新核对目标回合和终端租约。
- 修改 Codex 会话权限或模型时报 `no rollout found for thread id ...`，或界面提示「会话选择了 X，当前权限为 Y」：Codex 对尚未落盘 rollout 的新建线程拒绝 `thread/resume`，对已加载线程又会忽略 `thread/resume` 传入的覆盖参数；在线线程配置更新须走 `settings.ts#CodexSettings.applyThreadConfig` 的 `thread/settings/update`，并在应答早于 `thread/settings/updated` 到达时清掉过期的 `status.approval`。另外 Codex 0.177+ 对符合条件的 OpenAI 会话默认将 `approvalsReviewer` 设为 `auto_review`，`config.ts#permissionOf` 与 `permissionParamsOf` 在 `thread/start`、`thread/resume`、`turn/start` 上均显式传 `approvalsReviewer: 'user'`，避免权限被回读成 `custom`。
- Codex 0.177+ 在新建线程首次落盘前调用 `thread/turns/list` 返回 `failed to list thread history: thread-store internal error: ... rollout at ... is empty`：`errors.ts#isEmptyThreadRolloutError` 须兼容该前缀，将其识别为首轮待落盘（`pending`）而非历史读取错误。
