---
module: server.backends
verify:
  - npx vitest run apps/server/src/backends/conformance.test.ts apps/server/src/backends/dispatch-feed.test.ts apps/server/src/backends/plugin-backend.test.ts apps/server/src/backends/service-config.test.ts apps/server/src/backends/service-dialogs.test.ts apps/server/src/backends/service-watch.test.ts apps/server/src/backends/stats-observe.test.ts apps/server/src/backends/no-cursor.test.ts
---

## 职责

各 Agent 驱动之上的公共一层：驱动注册、会话发送与观察、模型与命令目录、插件驱动适配，以及转写接到调度器。

## 入口

- `types.ts#NativeBackendDriver`：驱动接口；可选成员缺省即不支持，服务按有无决定能力。
- `service.ts#NativeBackendService`：请求经此找驱动、写会话状态、挂观察。
- `registry.ts#NativeBackendRegistry`：驱动注册表；未注册后端在 `require` 时报 `NATIVE_BACKEND_UNAVAILABLE`。
- `plugin-backend.ts#PluginBackendDriver`：把插件 `AgentBackend` 包成核心驱动，插件只见 `AgentHost`。
- `plugin-backends.ts#PluginBackends`：随插件启停注册与撤回驱动。
- `dispatch-feed.ts#DispatchFeed`：调度器听到的会话事件与状态。
- `catalog.ts#BackendCatalog`：模型、斜杠命令、可用性探测缓存。

## 不变量

- 读屏推断、多步按键、按推测补写 CLI 状态（L2）只在已验证版本上做：按后端 `cliVersions` 配 `cliCapabilityMode` / `isVerifiedCliVersion` 判断，未验证版本交终端或报告待操作，不按画面猜（[cli-compat §5.3](../../../../docs/guide/cli-compat.md)）。只认单一确切版本号会随 CLI 升级失效（`plugins/riffet/antigravity/config.ts#ONBOARDING_CACHE_RANGE`）。
- 运行状态只由 `service.ts#deriveSessionState` 据证据推出；插件状态不得直接写入，否则与核心证据竞争（`plugin-backend.ts#PluginBackendDriver` 的 `host.view` 写入处）。证据含 CLI 阶段与正在投递的 `delivering`：CLI 收下消息前会报空闲。
- 日志事件号以第一行为准，围栏 `baselineSequence` 用同一套编号（`service.ts#journalBaseline`）。
- 回合结束就是那次运行的结果：`dispatch-feed.ts#DispatchFeed` 先发出转写里记下的结局，再处理指名下一回合的状态，避免前一回合结局被较新回合判为未确认。
- Claude Code 结束行成批写入而 hook 立即到达，状态指向下一回合后要再读一小段（`dispatch-feed.ts#TURN_END_WAIT_MS`）；切换原生会话 ID 前先 `host.transcript.drain(sessionId, { deliver: true })`，让调度器在旧 ID 下收到这批回执。
- 插件关闭后 host 在激活释放前仍可调用，之后一律拒绝；已关闭驱动不再注册，新激活建新驱动（`plugin-backend.ts#PluginBackendDriver`）。
- 驱动不在时，等它的工作按插件激活时限排队而非立即失败（`registry.ts#NativeBackendRegistry` 的 `pending`）；撤回后新请求立刻失败。
- 会话绑定的原生 id 只因本次启动证据改变：Riffet 指定 id、协议返回 id、带启动归属的 hook 或进程信号；按工作区/目录/mtime 推断的候选不算，问不到保持原绑定，也不报「无法确认」（[NATIVE-BINDING §3](../../../../docs/NATIVE-BINDING.md)；`plugins/riffet/cursor/native/service.ts#scan` 曾按 mtime 猜，成员 `/new` 会认回刚归档的 chat）。
- 核心在插件关闭或缺失时仍启动：会话、历史、配置保留，需后端的操作报 `NATIVE_BACKEND_UNAVAILABLE`（`no-cursor.test.ts`、[Droid](../../../../plugins/riffet/droid/AGENTS.md)）。
- 停服不是会话结束：`service.ts#NativeBackendService.closeAll` 只调驱动 `close`，插件驱动先逐会话 `detach`；`dispose` 与插件 `stop` 才结束原生进程，只留给归档、删除、关终端。曾逐个 `dispose` 导致插件 `stop` 关掉终端宿主里的 Antigravity 等 Agent，每次重启中断它们的回合。
- 显式配置的标准目录适配器按档案 API 连接探测；其他模型源探测前先完成 `prepare`（`catalog.ts#prepareSource`）：自带进程的模型源此前只答未就绪，结果缓存 30 秒，启动初期提供方会显示不可用（b6108c7）。

## 外部行为

- 模型源额度写入缓存前复核账号键，切换账号后拒绝旧请求结果。

- 普通发送复用 `service-dispatch.ts` 的 `driver.send`；协议驱动直绑原生会话。TUI 驱动仅在 `replaceInput === true` 时可替换旧输入，自动任务和引导不能借用此权限。
- 插件 Agent 取模型源时 `plugin-backend.ts` 的 `modelSources.resolve` 带 `required` 报告脱敏原因；适配器停用且档案有自有地址时 `profileView` 只传普通 API 配置；目录读取失败时 `catalog.ts#entry` 保留手填模型并返回原因。
- `accountUsageProfile` 指定账号按当前已存提供商读取，项目/会话/插件页共用账号缓存；带旧登录态的会话不提供读数；返回前只投影基础字段和当前插件摘要，插件停用后缓存命中也不附摘要。
- `AgentHost.terminals.loopbackPorts` 仅返回当前会话终端内唯一匹配启动记录的进程监听的回环端口；读取前后核对进程实例与终端归属，换绑、撤权或未查全时不返回。
- 同一请求有协议和终端两种表示时驱动可给 `screenDialogHandoff`：读取只判能否移交，提交时先在终端锁内复核原菜单、版本、选项再释放协议请求；旧协议卡不得提交，其他驱动协议优先。
- 成员会话查询 `loaded-extensions` 要传 `sessionId`。同一工作目录下，启动清单按成员和群聊分开缓存。
- 成员选择器先选 Agent 再选配置；默认配置 CLI 版本较旧时 `catalog.ts#listBackends` 同时检查其他配置的成员能力；创建会话以选中配置为准。
- 额度 30 秒内复用服务端缓存：`wait=1` 过期后等同一趟上游读取，默认调用可在陈旧期先返旧值；`refresh=1` 跳过新鲜期、复用在途读取；普通驱动保留项目与全局缓存隔离。
- `supportsUsage` 按会话绑定档案的当前额度来源判断；`supportsMcpQuery` 取自 `sessionMcp` 或 `loaded`，读权限与开关分别声明。按会话查 MCP 先读当前会话在线状态、结果只给该请求；缺在线读数用项目启动清单，只有启动清单进项目缓存；两者都缺返回 `MCP_QUERY_UNAVAILABLE`。
- App Server 驱动经 `appServerRuntime` 报告已加载的实际进程；关闭已加载进程走驱动，重启后未重连时按存储地址清理。强停仅在已确认停止或进程已退出时成功，地址仍被占用或查验不全返回 `NATIVE_STOP_SHUTDOWN_UNCONFIRMED`。
- Pi 项目初次信任报待操作，终端确认后恢复原队列；DeepSeek Harness 可执行文件或版本检查失败显示 Agent 设置入口；模型对话 HTTP 401/403 随失败回答保留提供商入口。
- DSH 会话与分享读取共用 `dsh/log-store.ts#mountDshLogReader`，按安装版本交给 Cordis 挂载类或模块插件，读完释放 fiber；直接调模块 `apply` 会让 0.2.0-rc.2 丢回执。斜杠技能来自原生 `runtime/skills`，首次读 DSH 目录也要初始化 profile；用户技能在 `DSH_HOME/skills` 与共享 agents home，profile 子目录只放配置。
- 同名项按驱动顺序合并。动态命令补描述、保留结果位置和目标操作，同名技能替换命令。侧聊按 `streamDiscussion` 或 `gatewayProfile` 判断，发送时校验会话模型和凭据。
- `compactCommand` 默认在会话输出，显式结果、技能和文件命令优先。
- Pi 1.7 斜杠菜单把技能列为 `/skill:name`；同名技能依次取项目 `.pi/skills`、父目录 `.agents/skills`（含最近 Git 根）、profile `skills`、用户 `~/.agents/skills`。
- 侧边聊天沿用主会话 profile：直跑 CLI 的驱动经 `streamDiscussion` 执行无工具独立文本请求；同一 profile 可连多个提供方时用 `discussionModelScope` 约束模型切换。
- `cliMissing` 表示所有提供商都确认找不到 CLI；`GET /api/backends?recheckMissing=1` 重探缓存缺失项，已安装的沿用正常缓存时限。
- 可用性探测要启动 CLI，结果按 Agent、提供商、整份配置缓存 30 秒，改提供商即新键；`GET /api/backends` 过期先回旧结果再后台重探；模型目录（`catalog.ts#BackendCatalog.entry`）复用 30 秒内「可用」，「不可用」每次重探给原因。
- 模型探测与档案保存共用 `../settings/index.ts#sameNativeProfileKeyTarget`：保留旧 Key 需同地址同模型源，或同地址切换普通 API/网关适配器；省略 Key 按规则保留，传空串或 `null` 清空本次所用 Key。
- 没有外部输入：只消费各驱动经 `types.ts#NativeBackendHost` 回报的状态、转写批、事件和插件经 `AgentHost` 传来的普通数据；各驱动 CLI 录制在各自目录。

## 排障

- 会话进入或退出等待时，`watch-hub.ts#applyState` 记录 `[attention]`，可按会话和回合核对交互类型、来源和操作原因。自己维护会话状态的插件另查驱动日志。
- `service-dispatch.ts#sendRun` 把 Claude 粘贴回执和 Enter 意图记为 `pasted`、`submitting`；按原 Run 尝试与终端绑定核对，超时查 `diagnostic.stage`，重启查 `native.stage`，都不自动重发。
- DSH、Droid 取消 RPC 以会话为目标，不宣称原子具名停止；活动回合从原生 turn/start 或 user-message 记录暴露，actor 的 Run 与租约检查仍在 RPC 写入前。Codex/TRAE、Pi、Droid 受理回执报 `onAccepted`，只有具名结束报 `onConfirmed`。
- `/clear` 后一直启动中、到期不归档：查 `../store/runs.ts#isDeliveringRun`；已完成斜杠命令保留 `input_sent` 作投递凭据，`watch-hub.ts#noteRun` 应结束投递并重算状态。
- 会话在「进行中」「今天」间跳、后台误报「已完成」：冷启动 CLI 先 `starting`、完后 `idle`、数秒后才收消息；投递中（`preparing`/`dispatching`/`input_sent`）`service.ts#deriveSessionState` 凭 `delivering`（`Store.isDeliveringNativeRun`）保持 `starting`，核心观察的后端都要传该事实（自管状态的 Cursor 不传，否则投递结束无人推回 `idle`），阶段变化由 `watch-hub.ts#noteRun` 重推导；Claude 回合标记到达由 `watch-hub.ts#readJournal` 重读，回合身份与进程存活由 Claude 驱动核对。
- Antigravity 1.5.18 输入框边框从第 1 列起、续行缩进两格；首轮刚提交时模型可能已输出而 status hook 未绑 cascade ID，此时停止要等本次启动绑定后再调取消 RPC。
- 定向停止每次写停止按键前调 `beforeWrite`（插件用 `host.checkStopTarget`），按写入时状态核对调用轮次与终端租约；重试按键也要重核。
- 报 `NATIVE_BACKEND_UNAVAILABLE`：看原因文本（`registry.ts#NativeBackendRegistry` 的 `describeUnavailable`）；插件关闭/激活失败时 `riffet logs --scope riffet` 有 `agent backend <id> of <owner> was not registered`。
- 运行不结束或判未确认：先看 journal 的 `turn_ended` 是否写，再看 `dispatch-feed.ts` 的 `outcomeType` 映射。
- 插件驱动没观察到会话：日志 `observing <id> failed` 或 `readers were not re-attached`，对应 `plugin-backend.ts`、`plugin-backends.ts`。
- Pi 重启后终端仍在却无法继续观察：查 `PI_TRAITS.survivesRestart`、`../session-identity.ts#restartObservation` 和会话保存的启动标记；终端回执只认扩展记录的 commandId 与原生 user entry。
- 重启后终端宿主插件 Agent 退出、回合记 `runtime_exit`：看该会话 CLI 日志停服时是否收到挂断（agy `--log-file` 里 `Terminal gone`），再查谁调了插件 `stop` 或 `host.terminals.stop`。
- 缺新模型查 `catalog.ts#withCurrentModels`，仅同一连接取最新模型设置。网关先回旧值再刷新。
- 空闲会话拉起或重建附着 TUI 后卡 `running`/`starting`：`deriveSessionState` 在仅有 `terminalLive: true` 而无 provider `phase` 时必须保持原状态，不能把 `starting`/`interrupted` 推成 `running`；不持阶段的伴随 TUI（如 Codex/TRAE 经 `CodexTerminal.ensureTui` 启动的远程 TUI）带 `preserveSessionState: true`，`relaunchForAppearance` 重建后经 `publishStatus` 对账真实 phase。
