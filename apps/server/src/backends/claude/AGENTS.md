---
module: server.backends.claude
recordings: fixtures
verify:
  - npx vitest run apps/server/src/backends/claude
---

## 职责

Claude Code 的驱动：在终端里运行真实 TUI，Journal 持有转写和回合结局。Hook 持有实时请求，当前终端画面决定按键、忙闲和后台。

## 入口

- `index.ts#ClaudeBackendAdapter`：驱动接口的实现，预热池、hook 桥的启动与重试。
- `runtime.ts#ClaudeSessionRuntime`：经 `session-state.ts#reduce` 归约进程与实时 Hook 状态，统一执行副作用、发布状态。
- 审批和提问经 `interactions.ts#ClaudeInteractions`，发送与回执经 `sends.ts#ClaudeSends`，中断回合和后台任务经 `stops.ts#ClaudeStops`。准入规则在 `admission.ts#admit`，调用处负责绑定、锁和按键。
- `screen-watch.ts#ClaudeScreenWatch`：轮询和收敛。状态发布所用的读屏快照与日志去重在 `surface-observation.ts#ClaudeSurfaceObservation`。
- `surface-navigation.ts#CLAUDE_NAVIGATION_GRAPH`：多键走屏的界面、标签和按键。已启用的边用 `CLAUDE_CLI_VERSIONS` 判定版本范围，`composer.ts#ComposerDriver` 在终端锁内执行，`surface-navigation.test.ts` 回放 2.1.332 的转移录制。
- `transcript-source.ts#ClaudeTranscriptSource`：转写摄取唯一入口，单车道读取用 `lane-read.ts#LaneRead`。回执认领和旧游标回补分别从 `input-receipts.ts#ClaudeInputReceipts` 和 `transcript-repairs.ts#ClaudeTranscriptRepairs` 进入。
- `rows.ts#claudeRowSignals`、`row-mapper.ts#mapRow`：一行转录分别给 Journal 回合边界和时间线事件。改一处的行类型判断时看另一处。

## 不变量

- 主线程的 `PreToolUse` 和 `PermissionRequest` 可恢复当前 Hook 回合。结束与续接按已绑定原生会话的 Journal 游标判定，迟到的工具 Hook 不会重开已结束回合。
- 转写只追加：游标是字节偏移加文件身份，`transcript-source.ts#ClaudeTranscriptSource` 按行自带的 `uuid` 与内容分段命名实体，重读不写新行（G2、G7、G8）。
- 流式草稿只是转写的占位：`live/drafts.ts` 宁可判为「已写入」而少一会儿流式，也不能让答案出现两份；重启之后不为已开始的回合起草。唯一的例外是以 failed 结束的回合：草稿按原 id 转正为这一回合的正文（`live/drafts.ts#plan`），之后转写里又写出同一段时收回转正的那份。转正的正文只在 journal 里，车道按转写重建后就没有了。
- 自动压缩的 PreCompact hook 可能先于该 prompt 的转写行到达，要按 hook 的 `prompt_id` 压住，等 prompt 行读到后并入同一回合，否则会写成上一回合的尾巴并开出第二个压缩。
- 新启动的 CLI 在 SessionStart 之后还要看到输入框才算就绪（`ready-gate.ts#ReadyGate`）；超时只接受 hook，所以不会比只看 hook 更慢。
- `stops.ts#stopMainTurn` 在发 Esc 前复核当前目标、键盘归属和终端 epoch。停止等待期间读取 Journal；自然完成或失败保留原结局。仅收到退出信息时继续核对原回合。具名确认先记入派发回执，落盘后由 `DispatchFeed` 结算。
- 30 秒内连续退出两次，下一次启动去掉 `--resume` 新开会话（`launch-guard.ts#QUICK_EXIT_LIMIT`）；计数存在会话上，重启服务不清零。
- 发布新的会话 id（`setNativeSessionId`）会同步重绑服务端已有的监听，所以 `index.ts#ClaudeBackendAdapter` 先登记本次启动的运行时再发布 id，否则监听会另起一个 CLI；启动失败且终端没换时撤回这个 id，重试才不会去 `--resume` 一个从未写下的对话。
- 恢复会话会启动新的 CLI，此时旧终端的退出观察或在途的状态轮询可能晚到，不能把新进程记成已退出（`binding.ts#refreshTerminalStatus` 用启动计数 `launches` 丢弃启动之前开始的检查，修复 1a06647）。
- 只有 `runtime.ts#ClaudeSessionRuntime` 给 `state` 赋值，`setStatus` 与 `dispatchSignal` 只在它上面定义；各组拿到的是取值函数和回调（各自的 `…Deps` 接口），不拿运行时本身。一组要改另一组的数据时调对方的方法，不就地改字段。
- 对所有 hook 都成立的步骤在 `hook-routes.ts#handleHook` 里按固定顺序先做，`matchesTurn` 在分发前取值：工具 hook 自己可能开出它所属的回合（`noteToolHook`），分发后再取，开出回合的那个 hook 就会被算作属于已发布的回合，引导会在它身上被取走。
- `index.test.ts` 与 `recording.ts` 经适配器的 `runtimes` 直接调用运行时上的 `refreshTranscript`、`refreshScreenState`、`convergeBackground`、`refreshTerminalStatus`，读 `screenDialogTask`、`pendingSend`、`state`，写 `started`，并替换实例上的 `screenConvergenceSupported`。这些成员在运行时上是转发，不能删；`screenConvergenceSupported` 必须留在运行时实例上并经回调传给 `screen-watch.ts#ClaudeScreenWatch`，搬进别的组后测试的替换不再生效。
- 预热键由 `warm.ts#sessionClaudeWarmKey` 从 `apps/server/src/backends/shared/launch-input.ts#SessionLaunchInput` 派生；键与启动不一致时静默冷启动。
- 屏幕读取的版面约定属于 CLI。`surface.ts#ClaudeSurfaceReader` 用独立轮询累计未知尾行的稳定证据，锁内重读核对绑定和输出。屏幕不可读时保留转写。草稿报 `live draft differs from its transcript text` 时按 `live/screen.ts` 补录新版屏幕。无法定位停止键时 `stops.ts#interrupt` 返回未确认。CLI 存活且本地未跟踪回合时，`runtime.ts#openJournalTurn` 从同一原生会话的服务车道取活跃回合，用于状态和派发。
- 被后一条 prompt 顶掉、又没有具名结束的主回合按 T8 记为 `interrupted`。`lane-read.ts#open` 写结束行，`runtime.ts#onTurnEnded` 跳过 `superseded`。结束行让时间线收起进行中状态并满足 G3。当前核心仍把 `interrupted` 结算为 `provider_cancelled`。子车道没有 Run，沿用 `completed`。

## 外部行为

- Journal 摄取独立于时间线订阅。有打开的回合、待答交互或未结算的 Run 时每 300 ms 检查一次，尚未释放队列的 `uncertain` 投递也保持这个节奏。空闲满 30 秒后每 5 秒检查一次，当前转写变更、hook 或提交发送栅栏会立即唤醒。主尾读取会重新核对新字节对应的 Run。迟到的结束行仍由 `DispatchFeed` 在等待窗口内主动读主尾。
- `transcript-repairs.ts#planLifecycleRepair` 在主写队列外扫描旧主车道游标，核对文件、代次和游标后提交修复。`input-receipts.ts#scanInputs` 保留完整行的位置和队列状态，追加时从该位置继续。
- 统计用同一会话内的 provider `stepId` 覆盖同一步。回填用当前文件末尾的 Journal 游标确认结束；终端退出后的旧日志仍可按文件静默补齐末尾用量。
- 原生多题或多选提问在终端作答，状态为 `attention`。每次启动的 `--settings` 都把 `skillOverrides.auto-mode-setup` 设为 `off`：auto 模式下 CLI 会在回合结束后弹环境引导，读 shell 历史和其他仓库后写全局 `autoMode.environment`，未关联项目的会话每次换新目录，于是反复弹出并记下临时目录。2.1.332 里这项同时收起邀请、拒绝命令。改动前启动、仍在运行的 CLI 还会弹：邀请里的 Yes 由 Claude 自己推进到 `/auto-mode-setup`，已有配置的三项选择经共享终端交互逐页作答。冷重接、轮询和发送前用 `launch.ts#inspectClaudeScreen` 判断键盘归属，识别冷启动的主题选择和登录方式页。上一张卡消失或捕获失败时，仍等下一页或输入框。恢复后由状态变化唤醒队列。协议路径上的 `AskUserQuestion` 会把选项 `description` 与 `preview` 原样透传到 `NativeInteraction`；带双栏预览和 `n to add notes` 的 CLI 原生提问布局只标记为终端阻塞（`attention`），不提升为可作答卡片。
- Riffet 的 `--mcp-config` 给 HTTP 和 stdio 连接都写入毫秒级 `timeout`。Claude Code 也用它抬高 HTTP 首字节和工具空闲超时的下限。
- 常驻主会话的 `/new` 先检查当前原生会话的发送记录、prompt hook 和转写，空话题直接结算。`/clear` 的新会话 ID 来自主线程的 `SessionStart(source=clear)`。交接时先从旧转写认领回执，再让旧 ID 下仍未认领的 `uncertain` 消息让出队列。下一条消息等 hook 确认后写入同一终端。新转写可能还没创建，读取器接收 hook 里的路径。Claude 2.1.332 把 `/clear` 写入新文件，读取器按相邻的会话 ID 和发送时间认领属于 `/new` 的命令行，并在这一行结束本地命令回合。终端手打的 `/clear` 仍显示原文。
- 打开页脚任务入口时，2.1.332 只有一项任务会直接显示详情页，多项才打开列表。版面约定见 `live/screen.ts#CLAUDE_SCREEN_LAYOUT`，录制见 `fixtures/screens/`。
- 表格在屏幕上有两种画法（2.1.322 渲染器）：放得下时是框线表，表头居中、单元格按列折行并在行内上下居中；比窗格宽或单元格折行超过 4 行时改成逐条记录，每行 `列名: 值`，续行缩进 2 格，记录间是一行 `─`。流式中途从框线表改成记录时，已滚出的框线行留在上方。`live/markdown.ts#drawnTables` 把两种画法及这种拼接还原成 Markdown 表格，读不出就仍放代码块。
- 新版本验证：`pnpm record claude frames` 用隔离的 Claude 配置、tmux socket 和本地模型桩重录。`fixtures/frames/<版本>/<场景>.json` 保存脱敏的物理行、SGR、光标、pane 状态、输出修订号和相对时间。运行 `surface-frames.test.ts`、`screen-fixtures.test.ts` 和 `recordings.test.ts`，通过后再提高 `launch.ts#CLAUDE_CLI_VERSIONS` 的 `testedThrough`。多键走屏只在该版本以内进行。
- 转写 JSONL（`<projects>/<dir>/<sessionId>.jsonl`，子 agent 在 `subagents/agent-<id>.jsonl`）：CLI 成批写入，hook 即时到达，所以 hook 报告的新回合可能早于上一回合的结束行。录制在 `fixtures/transcript-hooks/<版本>`（与 hook 同一条时间线），测试 `recordings.test.ts`，重录用 `pnpm record claude <场景|all>`，漂移检查加 `--check`。场景含 `resume`、`compact`、`clear`、`stop-failure`、`approval-stop`（审批卡等待时停止）；`/clear` 之后的新会话转写以 `2:` 为文件名前缀。原生分叉把来源转写复制到新 ID 的文件头部，会话记下复制的字节数（`Session.inheritedHistory`）；Journal 摄取（`ClaudeTranscriptSource.start`）、分享读取（`share-read.ts`）和用量回填（`readClaudeMeasurements`）都按 ID 从这个偏移读起，否则来源的回合、工具调用和用量会在分叉里再记一遍。
- `Read` 结果的图片取自该次调用在转写中的字节，原路径留在工具记录。路径图片只记引用，已内联的小图沿用原数据。`image-snapshots.ts#readClaudeImage` 经所属会话的日志核对引用后按行偏移读取。打开以前导入的会话时，`transcript-repairs.ts#repairReadImages` 给已有结果补引用，保留原有回合和日志代次。
- hook（UserPromptSubmit、Stop、StopFailure、PermissionRequest、PreToolUse、PreCompact 等）：入口 `hook-bridge.ts#ClaudeHookBridge`，再由 `hook-routes.ts#ClaudeHookRoutes` 按事件名分发。改变回合状态的 hook 在会话未就绪时要等其运行时拉起。录制与转写同在 `fixtures/transcript-hooks/<版本>`，重录方式同上。
- 权限对话框先在屏幕上读出（`claude-screen:` 卡），PermissionRequest hook 随后到达并取代它；此时回答屏幕卡返回 `NATIVE_INTERACTION_STALE`，客户端等协议卡到达后再答，自动化脚本要等 `transport === 'protocol'`。 权限卡的额外选项只来自 PermissionRequest 的 `permission_suggestions`，由 `permission-suggestions.ts` 逐项映射为 `suggestion:<序号>`，按 id 在服务端取回当初收到的原对象，作为 `decision.updatedPermissions` 回给 CLI，客户端无法自拟。2.1.332 用真实 CLI 验证过会生效的只有：`addRules`（allow，四种 destination 都会写入对应 settings 文件，下一次匹配的调用不再询问）、`addDirectories` 和 `setMode: acceptEdits`（仅 `session`）；其余类型（deny/ask 规则、replace/remove、其他模式）与计划卡不出额外选项。
- `PermissionRequest` 缺少 `tool_use_id` 时，提问先追平转写，再处理 hook 的回合信号。缺少对应的 `PreToolUse` 时，只接回当前主回合中输入完全相同且唯一未闭合的 `AskUserQuestion`。启动时在转写服务就绪后、等待插件和任务恢复前注册 hook 的会话唤醒回调。 描述文件的重连规则见共享后端模块。
- 流在输出中途断开时（`isApiErrorMessage`、`truncatedAfterOutput: true`，2.1.322 的 `API Error: Connection lost mid-response`），CLI 只写这条错误行，已经画到屏幕上的正文不进转写。错误在屏幕上是回答下面单独的一个 `⏺` 块（`fixtures/transcript-hooks/2.1.322/stop-failure.jsonl`），会接替草稿的 id，所以要记住它接替的那一块；StopFailure hook 先于错误行到达。草稿若按普通的回合结束收回，这段回答会从时间线上消失，阅读中的视图也会落在空白处。
- 子 agent 的后台任务（例如 Bash 超时后被转入后台）完成时，CLI 也会在主转写里写一条 `queue-operation` enqueue/remove，`<tool-use-id>` 指向子 agent 的调用，随后由子 agent 取走。主会话既没发起也没挂着这个调用的报告不建活动（`activity.ts#notified`），否则它会作为孤立的一行出现在主时间线末尾。子 agent 的 meta 文件缺终态标记时，`transcript-source.ts#children` 按父车道 `activityId('claude', meta.agentId)` 终态（编入 `seen` 键）收口子车道开放回合：`completed` 等 `queued` 消费后再收口以免抢在子尾行前拆回合，并核对开放回合时间 `<= endedAt`（`mtimeMs + 2s` 兜底）防误关二次唤醒。
- 子 agent 的转写也会自动压缩：写下 `system/compact_boundary` 和一条 `isCompactSummary` 的 user 行，两行都带 `isSidechain` 与 `agentId`。子 agent 车道只为压缩建活动（`row-mapper.ts#MapperState` 的 `compactions`），与主车道同样合成一行压缩，摘要不当作用户消息；它的后台任务仍由主车道上报和收尾，子车道不建。本次改动前已读入的车道不回补：活动只能落在当前打开的回合，补写会出现在末尾而不是原位置。
- CLI 重启后会补报上一进程遗留的后台任务：先写 `queue-operation` enqueue/dequeue，再写一条 `queueTranscriptOnly: true` 的 task-notification 行，这一行不开回合；主车道和回执扫描共用 `rows.ts#ClaudeInputQueue`。通知和消息各自优先匹配内容键，同类按入队顺序兜底；无正文的 dequeue 等 prompt 确定类别。旧游标用内容键或已有回执识别类别，无回执的项按类别保留最近 64 条。多行粘贴经 `<pasted_content id="xxxx">` 包裹前，CLI 会把正文里的 `<pasted_content` / `</pasted_content` 转义为 `<\pasted_content` / `<\/pasted_content`：`rows.ts#stripPastedContent` 单趟按相同 `id` 配对解包并在块内逆转义，所有文本回执比对经 `rows.ts#claudeSamePrompt` 走 `samePromptText`（队列哈希经 `claudePromptKey` 归一化，兼容旧游标），已写 `queueReleasedAt` 的旧 Run 不再参与无标文本认领；`screen-watch.ts#canReleaseAfterLaterTurn` 仅在栅栏后存在独立归属且有显式 `turn_duration`/`stop_hook_summary` 结束的已完成回合且终端空闲无接管时自动释放旧 `uncertain` 队列锁。
- 后台 Bash 的通知 summary 是 `Background command "<X>" completed (exit code N)`，X 是调用的 `description`；Agent 没写 description 时（本机历史约 16%）X 是整条命令，连重定向和 `tail` 一起。所以通知不能拿 summary 当标题：标题取启动时记下的活动（`activity.ts#noticeInfo`），客户端按 `describeJobRow` 取命令要义；退出码只在 summary 的文字里，取最后一处（X 里也可能写着 exit code），映射时放进通知的 `jobResult`（`row-mapper.ts`）。
- 转写 JSONL 里的异步辅助行（`attachment`、`queue-operation`、`file-history-delta` 等）可能乱序写入、时间戳早于或晚于紧邻的 `assistant` 行；`step-meter.ts#ClaudeStepMeter` 测速时只认 `api-request`、`user`、`assistant` 三类对话边界且优先取紧邻的 `api-request`，忽略辅助行，避免耗时归零、倒挂或虚高。
- 回合在模型输出前被手动中断后，Claude Code 恢复会话时会在转写里补写一条非 API 错误的合成 `assistant` 占位行（`model: "<synthetic>"`、`isApiErrorMessage: false`、正文 `No response requested.`、`usage` 全为 0）来闭合未答复的 `user` 行；`rows.ts#isClaudeSyntheticPlaceholder` 将其跳过，避免在「已停止」下方多出一条孤立回复或计入测速。
- 停止键（2.1.322 实测）：Esc 在模型生成、工具执行、工具审批框上都会结束回合，审批框上是拒绝并中断，转写写 `[Request interrupted by user for tool use]`；空闲时按一次 Esc 没有反应，连按两次打开回退列表。`C-c` 在工具审批框上完全没有反应，空闲时连按两次会退出 CLI。后台 agent 仍用 `C-c` 停止，CLI 回 `agents_killed`（`stops.ts#stopBackground`）。停止时挂着的 PermissionRequest hook 以 `deny` 加 `interrupt: true` 作答（`interactions.ts#cancelPending`），不带 `interrupt` 时 CLI 只拒绝这个工具，回合会继续。停止等待确认期间，屏幕上还没关掉的审批框不再发布成卡片（`screen-watch.ts#refreshScreenState`），否则会闪回一次「等你确认」。
- auto 模式的安全检查在服务端做；网关不放行时，CLI 先弹全屏说明（`screen-dialog.ts` 的 `AUTO_MODE_TITLE`），选留在 auto 后在转写写一行 `system`/`informational`，正文以 `rows.ts#AUTO_MODE_UNCHECKED` 开头并点名网关，之后需要检查的操作逐个弹审批框。读到这一行时把当前 profile 记进数据目录（`auto-mode.ts#ClaudeAutoModeChecks`，文件名 claude-auto-mode.json；存 profile 的 `apiEndpoint` 与 `modelSource` 的哈希，不存地址原文），该 profile 的 Auto 带说明并标 `warning`。当前会话的 `status.approvalWarning` 同步这项历史记录，Web 当场显示提示，切离 Auto 后清除。地址或模型源一改，或者 profile 被删，记录就失效。同样经网关，有的网关会放行检查，所以只按 CLI 的报告标，不按是否用了网关猜。
- 思考块是进度说明（narration，正文直接显示）还是推理（折叠），只看签名头是否带 `narration` 标记（`rows.ts#isNarration`）。行上的 `thinkingDisplay: 'updates'` 只说明 CLI 这样请求过：经网关接 Gemini 等模型时，每行照样带这个字段，返回的却是该模型自己的思考摘要（`**标题**` 加一段第一人称），签名被网关填成占位串（如 `[aiden-redacted-signature]`）。按字段判断会把这些推理当成说明直接铺在正文里。
- `AskUserQuestion` 的结果正文只是一句 `The user answered: "问题"="回答", …`；作答在同一行的 `toolUseResult.answers` 里，按问题原文作键，多选用 `, ` 连成一个字符串，没答的问题不出现。`row-mapper.ts#questionAnswers` 从这里生成 `question_answer`，标题取第一个问题的 `header`，和 Codex、Cursor 的提问行一致；只读正文会让提问行既看不出问了什么，也看不出答了什么。
- 转写里的 `api-request-shape` / `api-request` / `api-request-blob` 是 Claude Code 的私有记录（2.1.322 起见到），没有文档承诺；`api-request` 的消息是上一请求的前 `keep` 条加 `tail` 哈希，`tail` 里只有非对话消息有 blob。格式变了追踪显示 `unrecognized`，改 `request-records.ts` 并补 `../shared/trace-requests.test.ts`。
- 原生分叉按实际复制的 JSONL 记录检查磁盘预算。历史与阅读分享逐行读取当前及前序会话，跳过 API 请求载荷，按保留内容检查上限。超长单行先取回合、消息与工具状态等所需字段，原始工具输入输出和内联媒体留在转写。日志以校验过文件身份的批次前进。子 Agent 发现、用量回填和图片引用补录也按段读取。
- CLI 发生拒绝回落写下 `system/model_refusal_fallback`（含 `originalModel`、`fallbackModel`、`scope`、`trigger` 与原因说明）或状态栏与请求模型偏离时，`row-mapper.ts` 发出 `model_fallback` 活动并在后续降级 `assistant` 回答上保留实际 `model`，`runtime.ts` 在保留 `session.model` 不变的前提下按当前配置、status line 与已发射运行对账出 `NativeStatus.modelFallback`，在模型恢复或用户切到其他模型时自动清除。

## 排障

- 粘贴后迟迟不提交时，查 `[claude-surface]` 的 `op: enter` 和本机漂移样本。Claude 2.1.332 在输入区右侧留两列，宽字符还可能在折行前留一列。草稿按单元格核对。上边线显示 `↑ N more` 或整个上边线滚出可视区时，滚动粘贴（含多行未折叠草稿）要有末行光标并从末尾反向逐行匹配可见尾部。约 5 秒仍无法提交时，Run 进入未确认。Claude 会把可见草稿里的 Tab 展开成四个空格并裁掉尾部换行，读屏核对使用这个形态；发送 `!` 本地 bash 命令时会切入 bash 模式并只吃掉单个前导 `!`（保留其后空格），粘贴前仍拦截用户手动切出的 `!`，粘贴后由 `composer.ts#claudeExpectedDraft` 统一规范化。
- 新会话菜单里找不到 Claude Code：`launch.ts#claudeAvailability` 会在启动探测收到 `ENOENT` 后核对可执行文件是否存在。安装后探测会重新读取可执行文件。
- 回合一直忙或切换模型被拒时，查看最新 `[claude-surface]` 和当前 pane。已验证版本上，`screen-watch.ts#convergeMainTurn` 看到同一绑定持续 10 秒且至少 3 帧明确空闲、期间主转写和 Hook 无活动时，经 `stops.ts#endJournalTurn` 写 `interrupted`，日志记 `op: converge`。停止一个已空闲且有输出的回合也走这个窗口。
- 终端按 Esc 后 Web 仍显示处理中时，看开放的 Journal 回合与 `[claude-surface]`。全屏分栏从暗色竖线左侧读状态，窄屏跳过 diff 面板的三行尺寸提示。明确就绪需连续 10 秒、至少 3 帧。只剩没有状态标记的主输入框时，要求空输入框、无前台或后台活动、状态尾部连续 30 秒且至少 5 帧一致。Riffet 已向同一回合发 Esc 且尚无输出时，此窗口缩为 3 秒、至少 3 帧。任一窗口内新的转录、Hook 或读屏活动会重新计时。停止和「检查状态」复用窗口，结算前追平转录并复核当前绑定。屏幕只能补 `interrupted`，并保留输入框里已有的草稿。
- `[claude-surface]` 按终端、回合和操作记录阻塞变化，`surface.reason` 保留底层读数。回合仍打开时，未知读数持续 8 秒也会进入本机漂移样本，沿用同一保留和脱敏规则。
- 消息排队时保持主动读屏。发送要求 Hook 和 Journal 均无打开的回合，且画面显示空主输入框或占位提示、没有前台忙碌证据。输入框恢复后收回提示并唤醒投递。若主回合在投递栅栏后抢先启动，`sends.ts#submitLate` 保留原草稿，等主回合结束后复核同一终端和草稿再按一次 Enter，避免把同一消息吸入旧回合。
- 切换模型或服务商后消息一直排队：`configure` 把待应用状态和新选择交给通用服务一次提交，避免用上一版配置发布阻塞。`runtime.ts#relaunchControl` 按 `relaunchAdmission` 报告原因，Web 在输入区呈现。重启前重验终端、配置 revision 和已识别任务。选择原设置由通用配置层撤回。
- 发送长期显示等待确认：主车道确认的 CLI 入队回执由 `lane-read.ts#flush` 同时交给 `sends.ts#settleReceipt`。`absorbed_mid_turn` 给原回执补上活跃回合 ID，等这一回合结束才结算。运行时读盘失败会记录 `runtime transcript read failed` 与偏移。粘贴后未提交查 `composer.ts#submitPaste`。日志 `first prompt after dispatch does not read as the message sent` 来自 `sends.ts#claimingSend`，附 `sentLength`、`hookLength`、`firstDiffOffset`。
- hook 全部没有反应：`riffet logs --scope claude` 中的 `hook descriptor could not be written` 或 `hook bridge could not start`。
- 回合进行中重启服务后看不到引导按钮：冷回放打开的回合不发布 `activeTurn`（没收到 hook 的忙碌终端不能当引导目标），要等这一回合的主线程工具 hook 到达，由 `runtime.ts#adoptPublishedTurn` 补发；补发它的 `PreToolUse` 本身就是引导的落点。服务没启动这个 CLI 时，`runtime.ts#steerTarget` 要求同一回合的工具 hook 已到达（`outputPromptId`），否则以 `STEER_TARGET_CHANGED` 转为排队发送。
- 点停止后提示「暂时无法确认任务是否已停止」，回合照常在跑：先用 `screen-fixtures.test.ts` 和 `recordings.test.ts` 核对审批框上的 Esc 与停键回执。界面显示已停止但 CLI 仍在跑时，查 `journal.db` 是否提前写入 `turn_ended(cancelled)`。尚无具名确认时，`repeatableStop` 允许纯停止重试对同一回合再按一次（`apps/server/src/native/actor-interrupt.ts#beginInterrupt`）。停止回执在会话设置 `native-stops:<会话 id>` 里，`error` 是上一次失败的原因。首个 token 前按 Esc，CLI 可能把消息放回输入框；清理按键要用停止开始时撤下的原回合目标复核。
- 消息在回合结束后还转圈约一分钟，然后显示「结果未确认」：画面空闲不结算消息，结局要么来自转写的结束行（`turn_duration`、Stop 汇总，经日志的回合结束），要么来自 hook 按 `commandId` 报的结束。直接 Hook 结局只用于转写读不到、且没有具名停止在途的回合。先看那段时间的 `transcript` 状态和日志里这一回合有没有 `meta.turn_ended`。
- 停止后会话顶部一直挂着「Claude was interrupted before the web interaction completed.」：审批卡上点了允许、回执还没到时又点了停止。停止由读者发起，`stops.ts#stopMainTurn` 以 `quiet` 取消待确认的回答，不再发提示；结果看工具行。其余「Claude 没确认回答」的提示经 `runtime.ts` 的 `turnNotice` 只属于那一回合，下一回合开始时收回。之前状态里的 `notice` 会一直带到 CLI 重启。
- 排查压缩状态时，按 PreCompact 的活动 ID 核对当前服务车道。尾窗收到的 hook 和中断按文件及字节位置在主车道重放。异步 hook 等待读盘期间若已出现匹配的压缩边界，沿用完成结果。运行时已确认的失败或中断先撤下压缩提示，journal 写入失败由转写轮询重试。后台任务的停止仍核对终端回执。
- 点「停止」或「停止并发送」没有反应，日志里每次都是 `op: interrupt, reason: native_stop_target_changed`，而回合其实没变：正在跑的是 CLI 自己开的回合（后台任务通知唤醒），它的日志回合键是 `claude-turn:<uuid>`，不等于客户端点名的 prompt id。停止开始时已撤下发布的回合，`stops.ts#assertExpectedStop` 要先认这次停止自己撤下的目标（`stopping`），再回落到 `nativeTurn`；顺序反了就会拿日志键去比 prompt id。
