---
module: server
verify:
  - pnpm check:layers
---

## 职责

服务端根模块：没有自己模块文档的目录和根目录下的文件归这里，并承载对整个服务端都成立的约束。

## 入口

- `app.ts#createApp`：组装全部服务；需要上层能力的模块由这里注入，不自己导入。
- `scripts/check-layers.mjs#LAYERS`：各目录所在层的唯一声明（`pnpm aif modules` 据此得出模块的层）。
- `native/session-input.ts#resolveNativeSessionInput`：页面发来的会话请求都经它解析。

## 不变量

- 按层组织，导入只能指向下层（[架构分层](../../../docs/guide/architecture.md)）；越层导入由 `pnpm check:layers` 拦下，需要上层能力时由 `app.ts#createApp` 传入，或把公共部分下沉。
- 预热进程只交给启动配置与预热键完全一致的新会话，不一致时静默冷启动、不报错（[插件架构](../../../docs/PLUGIN_ARCHITECTURE.md)「预热」）。页面请求一律经 `native/session-input.ts#resolveNativeSessionInput` 解析，会话一侧读存储的会话。
- 给会话加影响启动或工具列表的字段，必须加进 `backends/shared/launch-input.ts#SessionLaunchInput`，各后端预热键在类型检查时要求处理它；内置 Cursor 插件的 `resourceKey` 在 `plugins/riffet/cursor/native/runtime.ts` 同步；影响 Riffet MCP 工具的还要让 `riffet-mcp/service.ts#draftOf` 跟上。
- 原生 Run 的状态组合只在 `store/run-lifecycle.ts#lifecycleOf` 一处解读（[TURN-LIFECYCLE §12](../../../docs/TURN-LIFECYCLE.md)）。「还占着会话吗」一律问 `Store.listActiveRuns`，不自己按 `delivery`、`state`、`queueReleasedAt` 过滤；`Store.listReconcilableRuns`（已放行、回执或结局未闻）只给更正历史的路径用，使用位置登记在该文档 §12.3。
- Run 改状态走 `Store.applyRunEvent`：调用点给出发生了什么（`store/run-machine.ts#RunEvent`），下一状态由 `store/run-machine.ts#advance` 决定，事件不适用就不写入；同批旧字段要和状态机结果读成同一状态，不一致会被报告并让测试失败（§12.7）。只改数据（ID、回合绑定、时间点、诊断）走 `Store.annotateNativeRun`，它拒绝读出来状态已变的补丁；`Store.updateRun` 改不了生命周期。新迁移先加事件并在 `store/run-machine.test.ts` 事件表登记；测试要把 Run 直接放进某状态时用 `store/testing.ts#seedNativeRun`。

## 外部行为

- 旧插件接口 `assistantMainSessionId` 只认迁移来的个人助理。删除或归档后返回 `undefined`，避免把设备请求转给其他成员。
- 插件错误的参数经 `packages/plugin-api/src/kit/error-diagnostics.ts#safeErrorParams` 保留标量和长度上限。隔离子进程可沿用已有业务错码，宿主目录的插值参数、登录和恢复入口由宿主决定（`plugins-host/process.ts#childError`）。
- 插件更新由 Web 打开工作台时请求 `GET /api/integrations/updates`，`apps/server/src/plugins/update-check.ts` 按安装来源保存 24 小时检查结果；插件清单定期读取，勿将检查挂到 `GET /api/integrations`。
- 修改提供商连接时，`settings/index.ts#saveNativeBackendProfile` 用合并后的地址和 Key 校验适配器，等候期间同一档案变更返回 409，其他档案的变更保留；读取标准目录时仍由宿主直接访问显式配置的网关。
- 账号页由 `app.ts` 显式绑定内置插件与驱动：只有对应内置插件在本次激活期间持有只读入口，写操作仅注入管理员请求的按钮回调，关闭插件撤销未提交操作；插件摘要不决定跳转目的地，宿主按读数的提供商生成路径。
- 权限通知只在同时有明确的单次允许和拒绝动作时给快捷按钮；带授权详情或只有中性选项时打开会话查看原文（`push/service.ts#interactionCategory`）。
- 本模块不直接解析外部输入：Agent CLI 归 `backends/` 下各模块，终端宿主（`riffet-mux` 与 `tmux`）归 `terminal/`，HTTP 与 WebSocket 契约归 `routes/`。
- 持久状态在数据目录（默认 `~/.local/share/riffet`）的 SQLite 文件里，打开方式在 `sqlite-storage.ts`。

## 排障

- 默认 `riffet pair` 原样绘制 `/api/pairing/code` 的 `payload`，保留服务器证书指纹和候选地址。仅显式 `--url` 或旧服务缺少载荷时用 `pairing.ts#pairingPayload` 组码。v1 缺省协议为 HTTP，读取时合并 `host` 和 `hosts` 再去重。

- 进程列表为空或任务恢复时长期占锁：先用 `riffet doctor --json` 看 riffet-process，再核对任务目录的 exit、lifetime 和 cancel。任务宿主和主命令是不同实例，宿主退出或系统查询失败时不能据此释放主命令的锁；源码开发环境用 `pnpm build:process` 刷新原生模块和任务宿主。
- WSL 下 Agent 命中 Windows npm 脚本：先看 `riffet doctor --json` 的 `environment.pathSource`。自动解析的 PATH 把默认挂载盘排在 Linux 目录后，显式 `RIFFET_PATH` 保留用户顺序。
- 丢弃尝试后会话已归档、工作树仍在：查看接口返回的 `warnings`。`git/worktrees.ts#removeWorktree` 用 C locale 区分分支尚未设置上游和上游损坏：未设上游时与主工作树比较，上游损坏时保留工作树。
- 隔离插件在 Linux 报 `PLUGIN_ISOLATION_UNAVAILABLE`：检查 bwrap 能否以服务用户创建用户和网络命名空间并启动 Node；用户级 systemd scope 只增加资源限额，缺少它仍可用 bwrap。
- 后台补标题阻塞事件循环：检查 `Store.titleBackfillPage` 是否按活动时间和会话 ID 使用 `sessions_title_backfill` 索引；已归档、手工命名的会话在 SQL 中排除；导入的会话等日志能读到第一条用户消息再判断旧标题，本地新会话只读首个 Run 的 prompt。
- `agent_call`、`agent_wait` 的前台等待从请求入口计时，最多 300 秒，并给调用方 MCP 单次请求预留 15 秒（未声明超时按 60 秒算）；仅调用方回合被明确停止时才联动停止前台等待的子调用，断连、`notifications/cancelled`、调用方正常结束或被新的 `agent_wait` 取代均不误停子调用。
- 并发上限、停止后原会话继续、结果迟迟未回投等问题：先按 `agent_call_turns.run_id` 与 `active_run_id` 查 `runs`（`delivered_state`、`delivered_revision`、`suppressed`、`abandoned_by_stop`），再看并发名额与 T7/T8 重开重武装。完整投递、steer 与截断阈值（`AGENT_CALL_BUDGET`）、退避规则见 [Agent 调用 §4.1–§4.2、§7](../../../docs/AGENT-CALLS.md)，投递协调入口 `agent-calls/delivery.ts#DeliveryCoordinator`。
- 协作席位的首次设定取当前格式的 `brief`，回看历史发言按保存的 `runId` 读取 `Run.prompt` 并核对讨论归属；结构化记录是另一个回合，用 `recordRunId` 定位；旧记录缺少关联时不按时间猜测。
- 中途停止或重启后，已完成的发言保留，恢复时只重跑被打断的席位；裁判等席位仍在生成结构化记录时，其发言也算进行中；补跑的辩手遵守同轮互不可见，到下一轮再把该发言加入它已听过的记录。
- 新发言加入列表就要落库，再等席位拉起 Agent；否则拉起期间重启会丢发言，讨论恢复成没有可继续步骤的「暂停」（审阅会卡在禁用的「生成修订稿」）。
- 结构化记录先按整段或最外层花括号解析 JSON，失败才取代码围栏：审阅的修改建议字段常含 ```，先取围栏会截到字符串内部；记录回合失败写 `recordError`，读者可用 `continue` 的 `record` 单独重跑。
- 一场讨论持有的会话是席位当前会话加上各发言的 `runId`、`recordRunId` 所在会话（`sessionsOf`）：换模型、会话归档后重开，旧会话里仍有此前发言的过程和输入，只随讨论删除；启动时清理不被任何讨论持有的席位会话（`council.holds`），首次发送时会话已建好、席位还没记下它就重启的也在其中。
- 首次启动生成服务器链接证书时报 OpenSSL `illegal padding`：检查 `links/identity.ts` 的证书序列号，DER 要求正整数采用最短编码，随机首字节清除符号位后可能为零。
- 服务器链接服务端因 `ERR_HTTP2_INVALID_STREAM` 崩溃：对端以 `NGHTTP2_NO_ERROR`（正常关闭或浏览器取消预连接）关流且 `HEADERS` 与 `RST_STREAM` 合并到达时，派发 `'stream'` 中 `stream.closed` 已为真而 `stream.destroyed` 仍为假；`links/service.ts` 对流回复必须同时检查 `stream.destroyed || stream.closed || stream.headersSent`（经 `links/wire.ts#respond`）。
- 启动后日志反复出现 `link <name>: Client network socket disconnected before secure TLS connection was established`，随后 `ABORT_ERR` 打崩进程：`links/tunnel.ts#secure` 的握手错误监听不能只用 `once`；第一次重置触发 `fail()` 后主动销毁 socket，还可能异步产生第二个 `ABORT_ERR`，需要持续 error 接收并保证失败只收口一次。`<stateDir>/diagnostics/crash-guard.json` 也匹配 `crash-*.json`，`crash-diagnostics.ts#readRecentCrashes` 必须排除它，否则普通 `riffet status` 会把保护记录当崩溃报告并在格式化 `error.code` 时失败。
- 服务端异常退出无上下文或重启后脱离托管：`cli/launch.ts` 经 `crash-diagnostics.ts` 的 `uncaughtExceptionMonitor` 在退出前同步写 `<stateDir>/diagnostics/crash-*.json`（含插件堆栈归因，`riffet status` / `riffet doctor` 展示 24h 内最近崩溃）；2 分钟内同插件崩溃 ≥2 次启动前自动停用，总崩溃 ≥3 次启用插件 `recovery` 模式并记入 `<stateDir>/diagnostics/crash-guard.json`；匹配当前目录的登录服务（launchd/systemd）由 `cli/service.ts` 统一接管 `start`/`stop`/`restart`，systemd unit 默认带 `KillMode=process` 保住 Agent 子进程；无登录服务可用 `riffet start --supervise`（`cli/supervise.ts`）。
- 手机能读列表却一直显示离线、日志反复报 `TLSV1_ALERT_INTERNAL_ERROR`：会话恢复时报 `ERR_SSL_SESSION_ID_CONTEXT_UNINITIALIZED`。`access/tls.ts#acceptTlsOnSamePort` 要求客户端证书，自建 `createSecureContext` 必须带 `sessionIdContext`（`tls.createServer` 自动设，裸 context 不会），否则首次握手成功、之后每次重连恢复会话都被拒。
- 主端口在 HTTP 或 TLS 接手前就持有原始 TCP 连接；`access/tls.ts#acceptTlsOnSamePort` 从接入时起处理原始 socket 错误，读失败只关闭这条连接。
- 新会话没有用上预热进程：日志出现 `prewarm: a new session did not match the warm one`（`packages/plugin-api/src/kit/warm-pool.ts`），日志带着持有的键和想要的键，对比即可知道哪个字段不同。
- `riffet start` / `restart` 报启动失败或等得久：监听前写 `server.log` 的 `[riffet] starting: <阶段>`，就绪写 `ready in …`（各阶段耗时），慢先看最长段；`cli/startup.ts#waitForStartup` 只在进程退出或 `SERVER_BUDGET.startupStallMs` 内无新日志时报错，卡住的进程不结束、`riffet stop` 会结束它。持 `server.lock` 但未写 `<stateDir>/daemon.json` 的 `serve` 算启动中（`startingServer`），各命令都等它或报告，不再拉第二个撞锁。
- `riffet update` 报 `Could not tell which source CLI process <pid> uses`：`cli/source-update.ts#assertSourceProcessesStopped` 读不到该进程 cwd，无法判断命令行里的相对路径 `dist/cli.js` 或 `apps/server/src/cli.ts` 是否本仓库入口；核对原生模块对该实例 argv 和 cwd 的读取权限，源码没有原生模块时才回退 ps 和 lsof；相对路径从 cwd 解析后不存在的进程不算。
- 设备在「设置 › 设备管理」显示离线但 App 开着且能用：`DeviceInfo.online` 来自 `riffet-mcp/devices.ts`，要么开着设备流，要么开着以该设备身份认证的 `/api/lists/stream`（`attend`）；两条都没有时看客户端列表流是否在后台被关，只看设备流的话，没开操作权限的 Android、iPhone 和浏览器永远离线。
- 环境与依赖问题：`riffet doctor --json` 逐项列出 Node、`riffet-mux` / `tmux`、各 CLI、端口和数据目录。
- 数据库疑似损坏：服务启动一分钟后在 worker 里对 `workbench.db`、`journal.db` 各跑一次只读 `quick_check`（`storage/integrity.ts`），失败只写一条 `[riffet] <库>.db failed its integrity check` 错误日志，不删不改；`riffet doctor` 的 Storage 节另做跨库一致性（缺失大块、孤儿块、无会话日志、derived 超前日志）；恢复用 `riffet restore --backup <dir> --state-dir <空目录>`。
- 跨会话搜索两个字符的词（如「部署」）漏掉很久以前的消息：不足 3 个字符或含通配符的查询用不上 trigram 索引，按 `message_index_at` 索引从新到旧读，最多读 `MESSAGE_SEARCH_BUDGET.scanRows` 条（`store.ts#searchIndexedMessages`），索引超过行数时更早消息搜不到且接口不告知截断；按会话搜索不受限。
- Riffet MCP 工具结果里 Agent 只读到一个计数或 id、没有正文：Claude Code 在结果带 `structuredContent` 时只把它交给模型，`content` 里的文字和图片被忽略；要模型读正文的工具不带 `structuredContent`（`channels/reading.ts#createChatReading`），或让两者内容一致（`riffet-mcp/tool-catalog.ts#textResult`）。
- 越层导入：`node scripts/check-layers.mjs --list` 按模块列出每个越层导入及所在文件。
- 被调用会话（`origin.kind === 'call'`）不生成标题或标题混入 `[Riffet 调用]` 导语：`agent-calls/service.ts` 传入占位 `title` 时须经 `orchestration.start` 显式标为 `titleSource: 'prompt'`（避免 `clientTitleSource` 误标成 `'user'`），且 `Store.firstUserMessage` 对 `call` 会话优先读 `agent_call_turns.prompt`；旧库由 `store/maintenance.ts#repairAgentCallTitles` 启动时恢复。
- 被调用会话进入 `waiting` 时的收件箱提醒：由 `agent-calls/delivery.ts#DeliveryCoordinator` 以幂等键 `call-waiting:<calleeId>` 写往 `callee.id`（`kind: 'waiting'`，`senderName` 保留调用方名称），跳过 `app.ts#stopNoticePush` 以免与 `PushService.sendWaiting` 重复推送；callee 离开 `waiting`、调用结束或服务重启对账时由 `reconcileWaitingNotices` 自动撤回。
- 远程后台作业完成通知堆积进「排队消息」或停止后仍回投：`riffet-mcp/remote-delivery.ts#RemoteJobDelivery` 在会话运行中优先走 `orchestration.steer` 注入当前回合，暂不可 steer 时先挂起在内存而非提前落入 `runs` 队列，空闲时合并未消费通知单次唤醒，用户主动 `user_stop` 停止会话时丢弃已挂起的完成通知；`remote_wait` / `remote_stop` / `remote_read` 均持有前台租约并在终态或 `REMOTE_JOB_NOT_FOUND` 时 `consume()` 并撤回同 `jobId` 尚未派发的队列 Run。
