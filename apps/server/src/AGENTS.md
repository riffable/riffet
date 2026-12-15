---
module: server
verify:
  - pnpm check:layers
---

## 职责

服务端的根模块：没有自己模块文档的目录和根目录下的文件归这里，并承载对整个服务端都成立的约束。

## 入口

- `app.ts#createApp`：组装全部服务；需要上层能力的模块由这里注入，不自己导入。
- `scripts/check-layers.mjs#LAYERS`：各目录所在的层，是层级的唯一声明（`pnpm aif modules` 由它得出模块的层）。
- `native/session-input.ts#resolveNativeSessionInput`：页面发来的会话请求都经它解析。

## 不变量

- 按层组织，导入只能指向下层（`docs/guide/architecture.md`「服务端分层」）。`pnpm check:layers` 拦下新增的越层导入；需要上层的东西时由 `app.ts#createApp` 传进来，或者把公共部分下沉。
- 预热的进程只交给启动配置与预热键完全一致的新会话，不一致时静默冷启动，不报错（`docs/PLUGIN_ARCHITECTURE.md`「预热」）。页面的请求一律经 `native/session-input.ts#resolveNativeSessionInput` 解析，会话一侧读存储的会话。
- 给会话加了影响启动或工具列表的字段，加进 `backends/shared/launch-input.ts#SessionLaunchInput`，各后端的预热键在类型检查时会要求处理它；内置 Cursor 插件的 `resourceKey` 在 `plugins/riffet/cursor/native/runtime.ts`，要同步跟上；影响 Riffet MCP 工具的还要让 `riffet-mcp/service.ts#draftOf` 跟上。
- 原生 Run 的状态组合只在 `store/run-lifecycle.ts#lifecycleOf` 一处解读（docs/TURN-LIFECYCLE.md §12）。「还占着会话吗」一律问 `Store.listActiveRuns`，不自己按 `delivery`、`state`、`queueReleasedAt` 过滤；`Store.listReconcilableRuns`（已放行、回执或结局未闻）只给更正历史的路径用，用到的位置列在该文档 §12.3，新增一处要同时登记。
- 原生 Run 改状态走 `Store.applyRunEvent`：调用点给出发生了什么（`store/run-machine.ts#RunEvent`），下一个状态由 `store/run-machine.ts#advance` 决定，事件不适用就不写入。同时给出的旧字段要和状态机的结果读成同一个状态，不一致会被报告并让测试失败（docs/TURN-LIFECYCLE.md §12.7）。只改数据（ID、回合绑定、时间点、诊断）走 `Store.annotateNativeRun`，它拒绝读出来状态变了的补丁；`Store.updateRun` 改不了生命周期。需要一种新迁移时先加事件并在 `store/run-machine.test.ts` 的事件表里登记。测试要把 Run 直接放进某个状态，用 `store/testing.ts#seedNativeRun`。

## 外部行为

- 插件错误的参数经 `packages/plugin-api/src/kit/error-diagnostics.ts#safeErrorParams` 保留标量和长度上限。隔离子进程可沿用已有业务错码，宿主目录的插值参数、登录和恢复入口由宿主决定（`plugins-host/process.ts#childError`）。
- 插件更新由 Web 打开工作台时请求 `GET /api/integrations/updates`，`apps/server/src/plugins/update-check.ts` 按安装来源保存 24 小时的检查结果。插件清单会被定期读取，勿将检查挂到 `GET /api/integrations`。
- 修改提供商连接时，`settings/index.ts#saveNativeBackendProfile` 用合并后的地址和 Key 校验适配器，等候期间同一档案变更则返回 409，其他档案的变更保留。读取标准目录时仍由宿主直接访问显式配置的网关。
- 账号页由 `app.ts` 显式绑定内置插件与驱动。只有对应的内置插件在本次激活期间持有只读入口。写操作仅注入管理员请求的按钮回调，关闭插件会撤销未提交的操作。插件摘要不决定跳转目的地，宿主按读数的提供商生成路径。

- 权限通知只在同时有明确的单次允许和拒绝动作时给出快捷按钮。带授权详情或只有中性选项时打开会话查看原文（`push/service.ts#interactionCategory`）。

- 本模块不直接解析外部输入：Agent CLI 归 `backends/` 下各模块，终端宿主（`riffet-mux` 与 `tmux`）归 `terminal/`，HTTP 与 WebSocket 契约归 `routes/`。
- 持久状态在数据目录（默认 `~/.local/share/riffet`）的 SQLite 文件里，打开方式在 `sqlite-storage.ts`。

## 排障

- 进程列表为空或任务恢复时长期占锁，先用 `riffet doctor --json` 看 riffet-process，再核对任务目录的 exit、lifetime 和 cancel。任务宿主和主命令是不同实例，宿主退出或系统查询失败时不能据此释放主命令的锁。源码开发环境用 `pnpm build:process` 刷新原生模块和任务宿主。

- WSL 下 Agent 命中 Windows npm 脚本时，先看 `riffet doctor --json` 的 `environment.pathSource`。自动解析的 PATH 把默认挂载盘排在 Linux 目录后，显式 `RIFFET_PATH` 保留用户顺序。
- 丢弃尝试后会话已归档、工作树仍在时，查看接口返回的 `warnings`。`git/worktrees.ts#removeWorktree` 用 C locale 区分分支尚未设置上游和上游损坏。未设置上游时与主工作树比较，上游损坏时保留工作树。

- 隔离插件在 Linux 上报 `PLUGIN_ISOLATION_UNAVAILABLE` 时，检查 bwrap 能否以服务用户创建用户和网络命名空间并启动 Node。用户级 systemd scope 只增加资源限额，缺少它时仍可用 bwrap。
- 后台补标题阻塞事件循环时，检查 `Store.titleBackfillPage` 是否按活动时间和会话 ID 使用 `sessions_title_backfill` 索引。已归档、手工命名的会话在 SQL 中排除。导入的会话等日志中能读到第一条用户消息再判断旧标题，本地新会话可只读首个 Run 的 prompt。

- `agent_call`、`agent_wait` 的前台等待从请求入口计时，最多 300 秒，并给调用方的 MCP 单次请求预留 15 秒（未声明超时按 60 秒算）。仅调用方回合被明确停止时才联动停止前台等待的子调用；连接断开、收到 `notifications/cancelled`、调用方正常结束（`completed`/`failed`/非取消类 `interrupted`）或被新的 `agent_wait` 取代时均不误停子调用。
- Agent 调用报并发上限、停止后原会话继续未回传或结果迟迟未回投时，按 `agent_call_turns.run_id` 与 `active_run_id` 查 `runs`（交付状态与版本在 `delivered_state`、`delivered_revision`、`suppressed`、`abandoned_by_stop`）。并发名额看 `active_run_id` 是否结束；同 Run 经 T7/T8 重开或非 `agent_stop` 停止后用户在原会话续发消息会自动重武装 `active_run_id`，待 `completed` 时以 `call-<run_id>-r<n>` 补发最终回答；调用方对运行中的调用传 `call` 时会经 `orchestration.steer`（`call-follow-steer-*`）引导当前回合，同步或异步 `steer_fallback` 会自动登记为新调用轮次；后台投递在调用方空闲时走 `call-<run_id>[-r<n>]`，调用方忙且可 steer、无 `ForegroundLease` 与 `uncertain` 阻塞时走 `call-<run_id>[-r<n>]-steer`（内联正文按 `AGENT_CALL_BUDGET.steerAnswerChars` 截断并附 `agent_read` 指引），steer 失败不推进水位并在空闲后回退普通队列；后台投递遇到暂态失败由 `agent-calls/delivery.ts#DeliveryCoordinator` 指数退避重试，长回合答案倒序从回合末尾读取并带时间线折叠滞后保护。
- 协作席位的首次设定取当前格式的 `brief`，回看历史发言则按保存的 `runId` 读取 `Run.prompt` 并核对会话的讨论归属。结构化记录是另一个回合，用 `recordRunId` 定位；旧记录缺少关联时不按时间猜测。
- 中途停止或重启后，已完成的发言保留，恢复时只重跑被打断的席位。裁判等席位仍在生成结构化记录时，发言也属于进行中。补跑的辩手也要遵守同轮互不可见；到下一轮再把这条发言加入它已听过的记录。
- 新发言加入列表就要落库，再等席位拉起 Agent。否则在拉起期间重启，库里没有这条发言，讨论恢复成没有可继续步骤的「暂停」（审阅会卡在禁用的「生成修订稿」）。
- 结构化记录先按整段或最外层花括号解析 JSON，失败才取代码围栏：审阅的修改建议字段里常带 ```，先取围栏会截到字符串内部。记录回合失败写 `recordError`，读者可用 `continue` 的 `record` 单独重跑。
- 一场讨论持有的会话是席位当前的会话，加上各发言的 `runId`、`recordRunId` 所在的会话（`sessionsOf`）：换模型、会话被归档后重开，旧会话里还有此前发言的过程和输入，只随讨论删除。启动时清理的是不被任何讨论持有的席位会话（`council.holds`），首次发送时会话已建好、席位还没记下它就重启的那种也在其中。

- 首次启动生成服务器链接证书时报 OpenSSL `illegal padding`：检查 `links/identity.ts` 的证书序列号。DER 要求正整数采用最短编码，随机首字节清除符号位后可能为零。
- 服务器链接服务端因 `ERR_HTTP2_INVALID_STREAM` 崩溃：当对端以 `NGHTTP2_NO_ERROR`（如正常关闭连接或浏览器取消预连接）关闭流且 `HEADERS` 与 `RST_STREAM` 合并到达时，Node HTTP/2 派发 `'stream'` 时 `stream.closed` 已为 `true` 而 `stream.destroyed` 仍为 `false`。`links/service.ts` 对流回复必须同时检查 `stream.destroyed || stream.closed || stream.headersSent`（经 `links/wire.ts#respond` 辅助函数）。
- 服务端异常退出无上下文或重启后脱离托管：`cli/launch.ts` 通过 `crash-diagnostics.ts` 的 `uncaughtExceptionMonitor` 在退出前同步写入 `<stateDir>/diagnostics/crash-*.json`（含插件堆栈归因，`riffet status` / `riffet doctor` 自动展示 24h 内的最近崩溃）；2 分钟内同插件崩溃 ≥ 2 次时启动前自动停用该插件，总崩溃 ≥ 3 次时自动启用插件 `recovery` 模式并记入 `<stateDir>/diagnostics/crash-guard.json`；已安装且匹配当前目录的登录服务（launchd/systemd）由 `cli/service.ts` 统一接管 `start` / `stop` / `restart`，systemd unit 默认带 `KillMode=process` 保住 Agent 子进程；无登录服务环境可用 `riffet start --supervise` 启用轻量重启守护（`cli/supervise.ts`）。
- 手机能读列表却一直显示离线，日志里会话流和列表流反复报 `TLSV1_ALERT_INTERNAL_ERROR`：服务端在会话恢复时报 `ERR_SSL_SESSION_ID_CONTEXT_UNINITIALIZED`。`access/tls.ts#acceptTlsOnSamePort` 要求客户端证书，自己建的 `createSecureContext` 必须带 `sessionIdContext`（`tls.createServer` 会自动设，裸 context 不会），否则第一次握手成功、之后每次重连恢复会话都被拒。
- 主端口在 HTTP 或 TLS 接手前就持有原始 TCP 连接。`access/tls.ts#acceptTlsOnSamePort` 从接入时起处理原始 socket 的错误，读失败只关闭这条连接。

- 新会话没有用上预热的进程：服务日志里出现 `prewarm: a new session did not match the warm one`（`packages/plugin-api/src/kit/warm-pool.ts`），日志里带着持有的键和想要的键，对比二者即可知道哪个字段不同。
- `riffet start` / `restart` 报启动失败或等得久：服务在监听前写 `server.log` 的 `[riffet] starting: <阶段>`，就绪时写一行 `ready in …`，括号里是各阶段耗时，启动慢先看哪段最长。CLI 跟随这些行等待（`cli/startup.ts#waitForStartup`），只在进程退出或 `SERVER_BUDGET.startupStallMs` 内没有新日志时报错；卡住的进程不结束，`riffet stop` 会结束它。持有 `server.lock` 但还没写 `<stateDir>/daemon.json` 的 `serve` 进程算作启动中（`startingServer`）：`start`、`restart`、`stop`、`status` 都等它或报告它，不再拉起第二个去撞锁。
- `riffet update` 报 `Could not tell which source CLI process <pid> uses`：`cli/source-update.ts#assertSourceProcessesStopped` 读不到该进程的 cwd，没法判断它命令行里的相对路径 `dist/cli.js` 或 `apps/server/src/cli.ts` 是不是本仓库的入口。核对原生模块对该实例的 argv 和 cwd 读取权限，源码没有原生模块时才回退到 ps 和 lsof。相对路径从 cwd 解析后不存在的进程不算。
- 设备在「设置 › 设备管理」里显示离线，但 App 开着且能用：`DeviceInfo.online` 来自 `riffet-mcp/devices.ts`，要么开着设备流，要么开着以该设备身份认证的 `/api/lists/stream`（`attend`）。两条都没有时，看客户端的列表流是否在后台被关掉；只看设备流的话，没开操作权限的 Android、iPhone 和浏览器永远离线。
- 环境与依赖问题：`riffet doctor --json` 逐项列出 Node、`riffet-mux` / `tmux`、各 CLI、端口和数据目录。
- 数据库疑似损坏：服务启动一分钟后在 worker 里对 `workbench.db`、`journal.db` 各跑一次只读 `quick_check`（`storage/integrity.ts`），失败只写一条 `[riffet] <库>.db failed its integrity check` 错误日志，不删不改；`riffet doctor` 的 Storage 一节另做跨库一致性（缺失的大块数据、孤儿块、没有会话的日志、derived 超前于日志）。恢复用 `riffet restore --backup <dir> --state-dir <空目录>`。
- 跨会话搜索两个字符的词（如「部署」）漏掉很久以前的消息：不足 3 个字符或含通配符的查询用不上 trigram 索引，按 `message_index_at` 索引从新到旧读，最多读 `MESSAGE_SEARCH_BUDGET.scanRows` 条（`store.ts#searchIndexedMessages`），索引超过这个行数时更早的消息搜不到，接口不告诉调用方结果被截断；按会话搜索不受限。
- Riffet MCP 工具结果里 Agent 读到的只有一个计数或 id、没有正文：Claude Code 在结果带 `structuredContent` 时只把它交给模型，`content` 里的文字和图片被忽略。要模型读正文的工具不带 `structuredContent`（`channels/reading.ts#createChatReading`），或让两者内容一致（`riffet-mcp/tool-catalog.ts#textResult`）。
- 越层导入：`node scripts/check-layers.mjs --list` 按模块对列出每个越层导入及所在文件。
- 被调用会话（`origin.kind === 'call'`）不生成标题或标题里混入 `[Riffet 调用]` 导语：`agent-calls/service.ts` 传入占位 `title` 时须经 `orchestration.start` 显式标为 `titleSource: 'prompt'`（避免 `clientTitleSource` 误标成 `'user'`），且 `Store.firstUserMessage` 对 `call` 会话优先读取 `agent_call_turns.prompt`；旧库由 `store/maintenance.ts#repairAgentCallTitles` 启动时恢复。
- 被调用会话进入 `waiting` 时的收件箱提醒：由 `agent-calls/delivery.ts#DeliveryCoordinator` 以幂等键 `call-waiting:<calleeId>` 写往 `callee.id`（`kind: 'waiting'`，`senderName` 保留调用方名称），跳过 `app.ts#stopNoticePush` 以免与 `PushService.sendWaiting` 重复推送，并在 `callee` 离开 `waiting`、调用结束或服务重启对账时由 `reconcileWaitingNotices` 自动撤回。
