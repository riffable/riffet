---
module: server.backends
verify:
  - npx vitest run apps/server/src/backends/conformance.test.ts apps/server/src/backends/dispatch-feed.test.ts apps/server/src/backends/plugin-backend.test.ts apps/server/src/backends/service-config.test.ts apps/server/src/backends/service-dialogs.test.ts apps/server/src/backends/service-watch.test.ts apps/server/src/backends/stats-observe.test.ts apps/server/src/backends/no-cursor.test.ts
---

## 职责

各 Agent 驱动之上的公共一层：驱动注册、会话的发送与观察、模型与命令目录、插件提供的驱动适配，以及把转写接到调度器。

## 入口

- `types.ts#NativeBackendDriver`：驱动要实现的接口；可选成员缺省即表示不支持，服务按有无决定提供什么。
- `service.ts#NativeBackendService`：一切请求经此找到驱动、写会话状态、挂观察。
- `registry.ts#NativeBackendRegistry`：驱动注册表；未注册的后端在 `require` 时报 `NATIVE_BACKEND_UNAVAILABLE`。
- `plugin-backend.ts#PluginBackendDriver`：把插件的 `AgentBackend` 包成核心驱动，插件只见到 `AgentHost`。
- `plugin-backends.ts#PluginBackends`：随插件启停注册与撤回驱动。
- `dispatch-feed.ts#DispatchFeed`：调度器听到的会话事件与状态。
- `catalog.ts#BackendCatalog`：模型、斜杠命令、可用性探测的缓存。

## 不变量

- 读屏推断、多步按键、按推测补写 CLI 状态（L2）只在已验证的版本上做：用后端声明的 `cliVersions` 配 `cliCapabilityMode` / `isVerifiedCliVersion` 判断，未验证版本上交给终端或报告待操作，不按画面猜着继续（[cli-compat.md](../../../../docs/guide/cli-compat.md) §5.3）。只认一个确切版本号的写法不行：CLI 一升级就失效（`plugins/riffet/antigravity/config.ts#ONBOARDING_CACHE_RANGE`）。
- 会话的运行状态只由 `service.ts#deriveSessionState` 根据证据推出；插件传来的状态不能直接写入，否则会与核心的证据竞争（`plugin-backend.ts#PluginBackendDriver` 的 `host.view` 写入处）。证据除了 CLI 报的阶段，还有正在投递的消息（`delivering`）：CLI 收下消息前会报空闲。
- 日志里的事件号以第一行为准，围栏的 `baselineSequence` 用同一套编号（`service.ts#journalBaseline`）。
- 回合的结束就是它那次运行的结果：`dispatch-feed.ts#DispatchFeed` 先读并发出转写里记下的结局，再处理指名下一回合的状态，使前一回合自己的结局先于较新的回合把它判为未确认。
- Claude Code 的结束行成批写入而 hook 立即到达，所以状态指向下一回合时要再读一小段时间（`dispatch-feed.ts#TURN_END_WAIT_MS`）。切换原生会话 ID 前用 `host.transcript.drain(sessionId, { deliver: true })`，让调度器在旧 ID 下收到这批回执。
- 插件被关闭后，它的 host 在激活释放前仍可被调用，之后一律拒绝；已关闭的驱动不会再注册，新激活建新驱动（`plugin-backend.ts#PluginBackendDriver`）。
- 驱动不在时，等它的工作按插件激活的时限排队而不是立即失败（`registry.ts#NativeBackendRegistry` 的 `pending`）；撤回后新请求立刻失败。
- 会话绑定的原生会话 id 只因能对应到本次启动的证据改变：Riffet 指定的 id、协议返回的 id、带本次启动归属的 hook 或进程信号。按工作区、目录或修改时间推断的候选不算，问不到就保持原绑定，也不把「无法确认」报给用户（[NATIVE-BINDING.md](../../../../docs/NATIVE-BINDING.md) §3；`plugins/riffet/cursor/native/service.ts#scan` 曾按修改时间猜，成员的 `/new` 会认回刚归档的 chat）。
- 核心在 Agent 插件关闭或缺失时仍启动。会话、已写入 Riffet 的历史和配置保留，需要后端的操作报 `NATIVE_BACKEND_UNAVAILABLE`（`no-cursor.test.ts`、[Droid](../../../../plugins/riffet/droid/AGENTS.md)）。
- 停服不是会话的结束：`service.ts#NativeBackendService.closeAll` 只调用各驱动的 `close`，插件驱动的 `close` 先对每个会话 `detach`（`plugin-backend.ts`）；`dispose` 和插件的 `stop` 结束原生进程，只留给归档、删除、关闭终端。停服时逐个 `dispose` 曾让插件的 `stop` 关掉终端宿主里的 Antigravity 等插件 Agent，每次重启都中断它们的回合。
- 用户显式配置的标准目录适配器按档案的 API 连接探测可用性。其他模型源在探测后端可用性之前先完成 `prepare`（`catalog.ts#prepareSource`）：自带进程的模型源在此之前只回答未就绪，结果会被缓存 30 秒，刚启动时提供方会显示为不可用（b6108c7）。

## 外部行为

- 普通发送复用 `service-dispatch.ts` 的 `driver.send`。协议驱动直接绑定原生会话。TUI 驱动只在 `replaceInput === true` 时可以替换旧输入，自动任务和引导不能借用这个权限。

- 插件 Agent 需要模型源时，`plugin-backend.ts` 的 `modelSources.resolve` 带 `required` 会报告脱敏原因。适配器停用且档案有自己的地址时，`profileView` 只传普通 API 配置。目录读取失败时 `catalog.ts#entry` 保留手填模型并返回原因。
- `accountUsageProfile` 指定的账号按当前已存提供商读取，项目、会话和插件页共用该账号缓存。带旧登录态的会话不提供账号读数。返回客户端前只投影基础字段和当前插件摘要，插件停用后缓存命中也不附摘要。

- `AgentHost.terminals.loopbackPorts` 仅向插件返回其当前会话终端内唯一匹配启动记录的进程所监听的回环端口。读取前后核对进程实例和终端归属，换绑、撤权或未查全时不返回端口。

- 同一请求有协议和终端两种表示时，驱动可提供 `screenDialogHandoff`。读取时只判断能否移交，提交时先在终端锁内复核原菜单、版本和选项，再释放协议请求。旧协议卡不得提交，其他驱动沿用协议优先。

- 成员选择器先选 Agent 再选配置。默认配置的 CLI 版本较旧时，`catalog.ts#listBackends` 同时检查其他配置的成员能力。创建会话以选中的配置为准。
- 额度在 30 秒内复用服务端缓存。`wait=1` 在缓存过期后等待同一趟上游读取，默认调用可在陈旧期内先返回旧值。`refresh=1` 跳过新鲜期，复用在途读取。普通驱动保留项目与全局缓存隔离。
- `supportsUsage` 按会话绑定档案的当前额度来源判断。`supportsMcpQuery` 取自 `sessionMcp` 或 `loaded`，读权限与开关分别声明。按会话查询 MCP 时，先读当前会话的在线状态，结果只返回给这次请求。缺少在线读数时使用项目启动清单，只有启动清单进入项目缓存。两者都缺时返回 `MCP_QUERY_UNAVAILABLE`。

- App Server 驱动经 `appServerRuntime` 报告已加载的实际进程。关闭已加载进程走驱动，服务重启后尚未重连时按存储的地址清理。强停只有已确认停止或进程已退出时才成功，地址仍被其他会话占用或查验不全时返回 `NATIVE_STOP_SHUTDOWN_UNCONFIRMED`。
- Pi 的项目初次信任报告待操作，终端确认后恢复原队列。DeepSeek Harness 的可执行文件或版本检查失败显示 Agent 设置入口。模型对话的 HTTP 401/403 随失败回答保留提供商入口。

- DSH 的会话和分享读取共用 `dsh/log-store.ts#mountDshLogReader`。按安装版本交给 Cordis 挂载类插件或模块插件，读取完释放其 fiber。直接调用模块的 `apply` 会让 0.2.0-rc.2 丢失回执。
- DSH 的斜杠技能来自原生 `runtime/skills`。首次读取 DSH 目录时也要初始化 profile。DSH 的用户技能在 `DSH_HOME/skills` 和共享 agents home 下，profile 子目录只放配置。
- 命令目录以驱动返回的顺序处理同名项。动态命令可补充静态命令的描述，并保留静态声明的结果位置和目标操作。动态 Skill 替换同名命令时不继承这些行为。侧聊能力取自驱动的 `streamDiscussion` 或 `gatewayProfile`，实际发送时再校验该会话的模型和凭据。

- Pi 1.7 的斜杠菜单把技能列为命令 `/skill:name`。同名技能先取当前项目的 `.pi/skills`，再沿父目录找 `.agents/skills`（含最近的 Git 根），最后找 profile 的 `skills` 和用户的 `~/.agents/skills`。

- 侧边聊天沿用主会话的 profile。直接跑 CLI 的驱动通过 `streamDiscussion` 执行无工具的独立文本请求；同一 profile 可连接多个提供方时，用 `discussionModelScope` 约束模型切换。

- Agent 列表的 `cliMissing` 表示所有提供商都已确认找不到 CLI。`GET /api/backends?recheckMissing=1` 会重新探测缓存中缺失的 CLI，已安装的仍沿用正常的缓存时限。
- 可用性探测要启动 CLI，结果按 Agent、提供商和整份配置缓存 30 秒，改了提供商即是新键。`GET /api/backends` 过期后先回上一次结果、后台重探；模型目录（`catalog.ts#BackendCatalog.entry`）复用 30 秒内的「可用」结果，「不可用」每次重探以给出原因。
- 模型探测和档案保存共用 `../settings/index.ts#sameNativeProfileKeyTarget`。保留旧 API Key 需要同一地址、同一模型源，或者在同一地址上切换普通 API 和网关适配器。省略 Key 表示按上述规则保留，传空字符串或 `null` 表示清空本次探测或保存所用的 Key。
- 没有外部输入：消费的是各驱动经 `types.ts#NativeBackendHost` 回报的状态、转写批和事件，以及插件进程经 `AgentHost` 传来的普通数据。各驱动的 CLI 录制放在各自目录。

## 排障

- `service-dispatch.ts#sendRun` 把 Claude 的粘贴回执和 Enter 意图记为 `pasted`、`submitting`。按原 Run 尝试和终端绑定核对，超时查 `diagnostic.stage`，重启查 `native.stage`，都不自动重发。
- DSH、Droid 的取消 RPC 以会话为目标，不宣称原子具名停止。驱动状态从原生 turn/start 或 user-message 记录暴露活动回合，actor 的 Run 与租约检查仍在 RPC 写入前执行。Codex/TRAE、Pi、Droid 的协议取消受理回执报告 `onAccepted`；只有具名结束才报告 `onConfirmed`。

- 模型对话执行 `/clear` 后一直显示启动中、到期也不归档时，检查 `../store/runs.ts#isDeliveringRun`。已完成的斜杠命令会保留 `input_sent` 作为投递凭据，`watch-hub.ts#noteRun` 应结束投递并重算会话状态。

- 发送或新建会话时会话在「进行中」和「今天」之间来回跳，页面在后台时误报「已完成」：冷启动的 CLI 先报 `starting`，启动完报 `idle`，几秒后才收下消息。消息在投递（run 处于 `preparing`、`dispatching`、`input_sent`）期间，`service.ts#deriveSessionState` 凭 `delivering`（`Store.isDeliveringNativeRun`）保持 `starting`；核心观察的后端，状态写入者都要传这条事实（自己管状态的 Cursor 不传，否则投递结束后没人把它推回 `idle`），投递阶段变化时由 `watch-hub.ts#noteRun` 重新推导。Claude 主车道的回合标记到达时由 `watch-hub.ts#readJournal` 重读驱动状态，回合身份与进程存活由 Claude 驱动核对。
- Antigravity 1.5.18 的输入框边框从第 1 列开始，正文续行缩进两格。首轮刚提交时模型可能已经在输出，status hook 还没绑定 cascade ID；此时停止要等本次启动的绑定，再调用取消 RPC。

- 定向停止期间，驱动在每次写入停止按键前调用 `beforeWrite`（插件用 `host.checkStopTarget`）。该检查用写入时的状态核对调用轮次和当前终端租约；重试按键时也要重新核对。
- 请求报 `NATIVE_BACKEND_UNAVAILABLE`：看原因文本，来自 `registry.ts#NativeBackendRegistry` 的 `describeUnavailable`；插件关闭或激活失败时 `riffet logs --scope riffet` 里有 `agent backend <id> of <owner> was not registered`。
- 运行一直不结束或被判为未确认：先看该会话的 journal 里 `turn_ended` 是否已写，再看 `dispatch-feed.ts` 的 `outcomeType` 映射。
- 插件驱动没有观察到会话：日志里 `observing <id> failed` 或 `readers were not re-attached`，对应 `plugin-backend.ts`、`plugin-backends.ts`。
- Pi 重启后终端仍在、运行却无法继续观察时，检查 `PI_TRAITS.survivesRestart`、`../session-identity.ts#restartObservation` 和会话保存的启动标记。终端回执只认扩展记录的 commandId 与原生 user entry。
- 重启后终端宿主里的插件 Agent 退出、回合记为「CLI 在回复过程中退出」（`runtime_exit`）：看该会话 CLI 自己的日志在停服那一刻是否收到挂断（agy 的 `--log-file` 里是 `Terminal gone`），再查停服路径上是谁调用了插件的 `stop` 或 `host.terminals.stop`。
- 模型列表陈旧或为空：`catalog.ts#BackendCatalog` 的缓存先返回旧值再后台刷新，失败时保留上一次读到的值；先确认探测本身能跑通。
- 空闲原生会话拉起或重建附着 TUI 后状态卡在 `running` / `starting`：`service.ts#deriveSessionState` 在仅有 `terminalLive: true` 而无 provider `phase` 时必须保持已有状态，不能把 `starting` / `interrupted` 推成 `running`；不持有会话阶段的伴随 TUI（如 Codex/TRAE 经 `CodexTerminal.ensureTui` 启动的远程 TUI）需带 `preserveSessionState: true`，且 `relaunchForAppearance` 在重建后经 `publishStatus` 对账真实 phase。
