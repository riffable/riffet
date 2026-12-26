---
module: server
verify:
  - pnpm check:layers
---

## 职责

服务端根模块：没有自己模块文档的目录和根目录文件归这里，并承载对整个服务端都成立的约束。

## 入口

- `app.ts#createApp`：组装全部服务；需要上层能力的模块由这里注入，不自己导入。
- `scripts/check-layers.mjs#LAYERS`：各目录所在层的唯一声明（`pnpm aif modules` 据此得出模块层）。
- `native/session-input.ts#resolveNativeSessionInput`：页面发来的会话请求都经它解析。

## 不变量

- 按层组织，导入只能指向下层（[架构分层](../../../docs/guide/architecture.md)）；越层导入由 `pnpm check:layers` 拦下，需要上层能力时由 `app.ts#createApp` 传入或下沉公共部分。
- 预热进程只交给启动配置与预热键完全一致的新会话，不一致时静默冷启动、不报错（[插件架构](../../../docs/PLUGIN_ARCHITECTURE.md)「预热」）。页面请求一律经 `native/session-input.ts#resolveNativeSessionInput` 解析，会话侧读存储的会话。
- 给会话加影响启动或工具列表的字段，必须进 `backends/shared/launch-input.ts#SessionLaunchInput`，各后端预热键在类型检查时要求处理它；内置 Cursor 插件的 `resourceKey` 在 `plugins/riffet/cursor/native/runtime.ts` 同步；影响 Riffet MCP 工具的还要让 `riffet-mcp/service.ts#draftOf` 跟上。
- 原生 Run 的状态组合只在 `store/run-lifecycle.ts#lifecycleOf` 一处解读（[TURN-LIFECYCLE §12](../../../docs/TURN-LIFECYCLE.md)）。「还占着会话吗」一律问 `Store.listActiveRuns`，不自行按 `delivery`/`state`/`queueReleasedAt` 过滤；`Store.listReconcilableRuns`（已放行、回执或结局未闻）只给更正历史用，位置登记在 §12.3。
- Run 改状态走 `Store.applyRunEvent`：调用点给出发生了什么（`store/run-machine.ts#RunEvent`），下一状态由 `store/run-machine.ts#advance` 决定，事件不适用就不写入；同批旧字段要与状态机结果读成同一状态，不一致会报告并让测试失败（§12.7）。只改数据（ID、回合绑定、时间点、诊断）走 `Store.annotateNativeRun`，它拒绝读出状态已变的补丁；`Store.updateRun` 改不了生命周期。新迁移先加事件并在 `store/run-machine.test.ts` 事件表登记；测试直接把 Run 放进某状态用 `store/testing.ts#seedNativeRun`。

## 外部行为

- `terminal_act` 带 `expected` 时，首笔写入前核对终端、控制权和画面版本。
- 看板核验漏读版本时记为无法判断。
- 插件按原声明分组，webMainViews 只供跳转。
- 成员记忆由 `assistant/member-memory.ts` 校验来源和版本。只有有效的 `run_report` 才推进整理进度，入队和会话结束都保留未确认内容。

- 群话题默认逐条 @，私聊免 @。先判断触发，再登记和处理命令。
- 群聊提问、停止和 @ 只认 `channels/senders.ts` 的本轮身份和引用。
- 推测结束时 `channels/turn-tracker.ts` 保留原卡，待同一 `runId` 的结果确认后更正。
- 通道上下文为零时，`stats/ledger.ts#lastPromptTokens` 按结束时间截断，后台续跑可能复用回合 ID 和回执。

- 成员导出预览和打包共用 `assistant/member-package.ts#gatherMemberPackage`。清单计入文件数和解压大小，记忆经 `MemberMemoryService.exportFiles` 排除已忘掉的主题。
- `riffet-mcp/service.ts#serversOf` 每次按会话当前的 `server:<id>` 和互联列表取可用机器。授权由会话所属服务器校验，后续消息共用，撤销后下一次调用立即生效。
- 屏幕操作、预授权、启动应用和主屏插件的 `watch_frame`、`act_if_unchanged` 由 `riffet-mcp/devices.ts#boundAction` 绑定单一在线流，断线或重启后不补发。
- `wait_change.identity` 仅用于 `tap(ref)` 后紧跟读数复查的两步批次。须带 `observe: true`，失败时不可去掉身份重发。
- 各来源独立读登录状态，未激活只给静态信息。

- 旧插件接口 `assistantMainSessionId` 只认迁移来的个人助理；删除或归档后返回 `undefined`，避免把设备请求转给其他成员。
- 插件错误参数经 `packages/plugin-api/src/kit/error-diagnostics.ts#safeErrorParams` 保留标量和长度上限；隔离子进程可沿用已有业务错码，宿主目录的插值参数、登录和恢复入口由宿主决定（`plugins-host/process.ts#childError`）。
- 插件更新由 Web 打开工作台时请求 `GET /api/integrations/updates`，`apps/server/src/plugins/update-check.ts` 按安装来源存 24h 检查结果；清单定期读取，勿把检查挂到 `GET /api/integrations`。
- 改提供商连接时，`settings/index.ts#saveNativeBackendProfile` 用合并后的地址和 Key 校验适配器，等候期间同一档案变更返回 409，其他档案变更保留；读标准目录时仍由宿主直接访问显式配置的网关。
- 账号页由 `app.ts` 显式绑定内置插件与驱动：只有对应插件在本次激活期间持只读入口，写操作仅注入管理员请求的按钮回调，关闭插件撤销未提交操作；插件摘要不决定跳转目的地，宿主按提供商读数生成路径。
- 权限通知只在同时有明确单次允许和拒绝动作时给快捷按钮；带授权详情或只有中性选项时打开会话看原文（`push/service.ts#interactionCategory`）。
- 外部输入在各自模块解析。CLI 归 `backends/`，宿主归 `terminal/`，HTTP/WS 归 `routes/`。
- `sqlite-storage.ts` 打开数据目录（默认 `~/.local/share/riffet`）的 SQLite 文件。

## 排障

- 启动附带观察还需 `screen.observe`，无画面时只补读。安装页先核对来源和目标，见 `prompts/screen-help-flow.md`。
- 默认 `riffet pair` 原样绘制 `/api/pairing/code` 的 `payload`，保留证书指纹和候选地址；仅显式 `--url` 或旧服务缺载荷时用 `pairing.ts#pairingPayload` 组码。v1 缺省 HTTP，读取时合并 `host`/`hosts` 去重。
- 进程列表为空或恢复长期占锁：先 `riffet doctor --json` 看 riffet-process，再核对任务目录 exit/lifetime/cancel；任务宿主与主命令是不同实例，宿主退出或查询失败不能据此释放主命令锁；源码开发用 `pnpm build:process` 刷新原生模块和任务宿主。
- WSL 下 Agent 命中 Windows npm 脚本：看 `doctor --json` 的 `environment.pathSource`；自动解析的 PATH 把默认挂载盘排在 Linux 目录后，显式 `RIFFET_PATH` 保留用户顺序。
- 丢弃尝试后会话已归档、工作树仍在：看接口返回的 `warnings`。`git/worktrees.ts#removeWorktree` 用 C locale 区分分支未设上游与上游损坏：未设上游时与主工作树比较，上游损坏则保留工作树。
- 隔离插件在 Linux 报 `PLUGIN_ISOLATION_UNAVAILABLE`：查 bwrap 能否以服务用户建用户/网络命名空间并启动 Node；用户级 systemd scope 只增限额，缺它仍可用 bwrap。
- 后台补标题阻塞事件循环：查 `Store.titleBackfillPage` 是否按活动时间和会话 ID 用 `sessions_title_backfill` 索引；已归档、手工命名会话在 SQL 排除；导入会话读到第一条用户消息再判旧标题，本地新会话只读首个 Run 的 prompt。
- `agent_call`/`agent_wait` 前台等待从入口计时最多 300 秒，给 MCP 单次请求预留 15 秒（未声明超时按 60 秒）；仅调用方回合被明确停止才联动停子调用，断连、`notifications/cancelled`、正常结束或被新 `agent_wait` 取代均不误停。
- 停止后原会话继续、结果迟未回投：按 `agent_call_turns.run_id` 与 `active_run_id` 查 `runs`（`delivered_state`/`delivered_revision`/`suppressed`/`abandoned_by_stop`），再看 T7/T8 是否重开；投递、steer、截断（`AGENT_CALL_BUDGET`）、退避见 [Agent 调用 §4.1–§4.2、§7](../../../docs/AGENT-CALLS.md)，入口 `agent-calls/delivery.ts#DeliveryCoordinator`。
- 协作席位首次设定取当前格式的 `brief`，回看历史按保存的 `runId` 读 `Run.prompt` 并核对归属；结构化记录是另一回合，用 `recordRunId` 定位；旧记录缺关联时不按时间猜。
- 中途停止或重启后已完成发言保留，恢复只重跑被打断的席位；裁判等仍在生成结构化记录时其发言也算进行中；补跑辩手遵守同轮互不可见，下一轮才加入已听过的记录。
- 新发言加入列表就要落库再等席位拉起 Agent，否则拉起期间重启会丢发言，讨论恢复成无可继续步骤的「暂停」。
- 结构化记录先按整段或最外层花括号解析 JSON，失败才取代码围栏：审阅建议字段常含 ```，先取围栏会截到字符串内部；记录失败写 `recordError`，可用 `continue` 的 `record` 单独重跑。
- 一场讨论持有的会话是席位当前会话加各发言的 `runId`/`recordRunId` 所在会话（`sessionsOf`）：换模型、归档重开后旧会话仍有此前过程和输入，只随讨论删除；启动清理不被任何讨论持有的席位会话（`council.holds`），首条发送时会话已建、席位还没记下它就重启的也在其中。
- 首次启动生成证书报 OpenSSL `illegal padding`：检查 `links/identity.ts` 的序列号，DER 要求正整数用最短编码，随机首字节清符号位后可能为零。
- 链接服务因 `ERR_HTTP2_INVALID_STREAM` 崩溃：对端以 `NGHTTP2_NO_ERROR` 关流且 `HEADERS` 与 `RST_STREAM` 合并到达时，`'stream'` 里 `closed` 已真而 `destroyed` 仍假；`links/service.ts` 回复前必须同时查 `stream.destroyed || stream.closed || stream.headersSent`（经 `links/wire.ts#respond`）。
- 日志反复 `link <name>: socket disconnected ...` 后 `ABORT_ERR` 打崩进程：`links/tunnel.ts#secure` 的握手错误监听不能只用 `once`；`fail()` 后主动销毁 socket，仍可能异步来第二个 `ABORT_ERR`，要持续监听且失败只收口一次。`<stateDir>/diagnostics/crash-guard.json` 也匹配 `crash-*.json`，`crash-diagnostics.ts#readRecentCrashes` 必须排除它，否则 `status` 把保护记录当崩溃报告、格式化 `error.code` 时失败。
- 异常退出或重启后脱离托管：`cli/launch.ts` 经 `crash-diagnostics.ts` 的 `uncaughtExceptionMonitor` 在退出前同步写 `<stateDir>/diagnostics/crash-*.json`（含插件归因，`status`/`doctor` 展示 24h 内崩溃）；同插件 2 分钟内崩 ≥2 次启动前自动停用，总崩 ≥3 次进 `recovery` 并记入 `<stateDir>/diagnostics/crash-guard.json`；当前目录的登录服务（launchd/systemd）由 `cli/service.ts` 接管，systemd unit 默认 `KillMode=process` 保住 Agent 子进程；无登录服务可用 `riffet start --supervise`（`cli/supervise.ts`）。
- 手机能读列表却一直离线、日志反复 `TLSV1_ALERT_INTERNAL_ERROR`：会话恢复报 `ERR_SSL_SESSION_ID_CONTEXT_UNINITIALIZED`。`access/tls.ts#acceptTlsOnSamePort` 要求客户端证书，自建 `createSecureContext` 必须带 `sessionIdContext`（裸 context 不会，`tls.createServer` 自动设），否则首次握手成功、重连恢复都被拒。
- 主端口在 HTTP/TLS 接手前持有原始 TCP 连接；`access/tls.ts#acceptTlsOnSamePort` 从接入时起处理 socket 错误，读失败只关该连接。
- 新会话没用上预热进程：日志出现 `prewarm: a new session did not match the warm one`（`packages/plugin-api/src/kit/warm-pool.ts`），日志带着持有键和想要的键，对比即知哪个字段不同。
- `riffet start`/`restart` 启动失败或等得久：监听前写 `server.log` 的 `[riffet] starting: <阶段>`，就绪写 `ready in …`，慢先看最长段；`cli/startup.ts#waitForStartup` 只在进程退出或 `SERVER_BUDGET.startupStallMs` 内无新日志时报错，卡住的进程不结束、`riffet stop` 会结束它。持 `server.lock` 但未写 `<stateDir>/daemon.json` 的 `serve` 算启动中，各命令都等它或报告，不拉第二个撞锁。
- `riffet update` 报 `Could not tell which source CLI process <pid> uses`：`cli/source-update.ts#assertSourceProcessesStopped` 读不到 cwd，无法判断相对路径 `dist/cli.js` 或 `apps/server/src/cli.ts` 是否本仓库入口；核对原生模块对该实例 argv/cwd 的读权限，无原生模块才回退 ps/lsof。
- 设备在「设置 › 设备管理」显示离线但 App 开着且能用：`DeviceInfo.online` 来自 `riffet-mcp/devices.ts`，要么开着设备流，要么开着以该设备身份认证的 `/api/lists/stream`（`attend`）；两条都没有时看客户端列表流是否在后台被关——没开操作权限的 Android、iPhone 和浏览器永远离线。
- 环境与依赖：`doctor --json` 列出 Node、`riffet-mux`/`tmux`、各 CLI、端口和数据目录。
- 数据库疑似损坏：启动一分钟后 worker 对 `workbench.db`、`journal.db` 各跑只读 `quick_check`（`storage/integrity.ts`），失败只写一条 integrity check 错误日志、不删不改；`doctor` Storage 节另查跨库一致性（孤儿块、无会话日志、derived 超前等）；恢复用 `riffet restore --backup <dir> --state-dir <空目录>`。
- 跨会话搜两个字符的词（如「部署」）漏掉很久以前的消息：不足 3 字符或含通配符的查询用不上 trigram 索引，按 `message_index_at` 从新到旧读，最多 `MESSAGE_SEARCH_BUDGET.scanRows` 条（`store.ts#searchIndexedMessages`）；索引超过行数时更早消息搜不到且不告知截断，按会话搜索不受限。
- MCP 工具结果里 Agent 只读到计数或 id、没有正文：Claude Code 在结果带 `structuredContent` 时只把它交给模型，`content` 里的文字和图片被忽略；要模型读正文的工具不带 `structuredContent`（`channels/reading.ts#createChatReading`），或让两者一致（`riffet-mcp/tool-catalog.ts#textResult`）。
- 越层导入：`node scripts/check-layers.mjs --list` 按模块列出越层导入及所在文件。
- 被调用会话（`origin.kind === 'call'`）不生成标题或混入 `[Riffet 调用]` 导语：`agent-calls/service.ts` 传占位 `title` 须经 `orchestration.start` 标 `titleSource: 'prompt'`（避免误标 `'user'`），`Store.firstUserMessage` 对 `call` 会话优先读 `agent_call_turns.prompt`；旧库由 `store/maintenance.ts#repairAgentCallTitles` 启动恢复。
- 被调用会话进入 `waiting` 的提醒：`agent-calls/delivery.ts#DeliveryCoordinator` 以幂等键 `call-waiting:<calleeId>` 写往 `callee.id`（`kind: 'waiting'`），跳过 `app.ts#stopNoticePush` 以免与 `PushService.sendWaiting` 重复；离开 `waiting`、调用结束或重启对账时由 `reconcileWaitingNotices` 撤回。
- 远程后台作业通知堆积进「排队消息」或停止后仍回投：`riffet-mcp/remote-delivery.ts#RemoteJobDelivery` 运行中优先走 `orchestration.steer` 注入当前回合，暂不可 steer 时先挂内存而非落入 `runs` 队列，空闲时合并未消费通知单次唤醒，`user_stop` 时丢弃；`remote_wait`/`remote_stop`/`remote_read` 均持前台租约并在终态或 `REMOTE_JOB_NOT_FOUND` 时 `consume()` 并撤回同 `jobId` 未派发的队列 Run。
