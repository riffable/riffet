# TUI 的物理屏幕与输入判定

> 演进架构与事件驱动 TUI 自动化引擎规格见 [RIFFET-SURFACE.md](RIFFET-SURFACE.md)。

终端服务通过 `riffet-mux` 宿主的原生单元格网格采集屏幕事实。插件知道自己 CLI 的输入框、选择器和对话框长什么样。会话状态、输入授权和投递回执仍由原来的所有者维护。

## 一次采集

`TerminalService.surfaceFrame(id, { fresh? })` 返回一张只读的 `TerminalSurfaceFrame`，采集失败时返回 `undefined`。插件可通过 `AgentTerminals.surfaceFrame?` 被动读取。交互中的 `AgentTerminalControl.surfaceFrame?()` 在现有锁内重新采集，前后都校验终端归属和 epoch。

- 一张帧记录 terminalId、稳定的 paneId（`riffet-mux` 下取终端标识，形如 `mux:<terminalId>`）、epoch、可选 streamId、frameId、尺寸、零起点的光标坐标、光标可见性、备用屏幕、模式位和 pane 死活。右边界待换行时 cursorX 可等于 cols。`paneInMode` 作为兼容字段保留，在 `riffet-mux` 下恒为 `false`；键盘是否被应用接管改由宿主直接上报的 `?2004` 括号粘贴、`?1` 应用光标、`?1004` 焦点与 kitty 键盘模式位判定。
- 采集不再经过 tmux control mode：Node 经 Unix socket 向该终端的 `riffet-mux` 宿主发一次 `surface_frame` RPC，宿主用 `libghostty-vt` 的 `ghostty_render_state_*` 直接遍历活动物理行，序列化行文本、物理列映射、样式区间、光标与模式；也可订阅 `watch_surface`，由 `DECSET 2026` 同步帧闭合与 `deltaOnly` 脏行增量推送。帧在同一采集边界带上输出修订号、单调时钟 `quietMs` 与连续性，Node 侧解码后才对外返回。无论是否有 viewer，宿主都在每个终端独立进程内运行，被动读取只是复用最近帧或一次轻量 RPC，不会附着额外 viewer。
- capturedAt 和 lastOutputAt 是墙钟毫秒。outputRevision 按这个终端的每条非空原始输出通知递增，包括尚未拼成 UTF-8 字符的字节。它独立于 viewer 的批次序号。quietMs 由单调时钟计算，从最后收到字节和连续观测起点中较晚者算起。
- `continuous` 只证明当前观测窗口。初次对齐、重连、暂停、积压或控制流中断会切断这段时间。`gap` 缺少 quietMs。慢查看者导致序号缺口或宿主报告积压后，下一次有序采集先返回 gap，并从该回复边界重新计时。暂停则等待恢复通知或恢复命令回包。`detached` 只有这次采集的事实，缺少流修订号、最后输出时间和静默时长。
- 每个 pane 同时最多采集一次，每个服务同时最多采集四次。最多接纳 68 个正在采集或排队的 pane，超额返回 `undefined`。被动读取合并相同 terminalId、epoch、streamId、输出修订号、覆盖状态代次和写入／尺寸代次的请求。已完成帧最多缓存八张，按文本、列映射和样式区间估算的缓存上限为 8 MiB，复用窗口从发起采集时算 120 ms。复用返回原 frameId 和原 quietMs。fresh 读取等待旧采集结束，再发起采集。frameId 在同一服务实例中递增。
- 采集受 RPC 超时与帧预算约束：宿主不可达、超时或返回无法解码时本次读取返回 `undefined`。网格超过下文的单元格、码元或 SGR 预算时保留原尺寸并把帧和网格标记为 `truncated`，而不是整帧失败。

## CellGrid

`@riffet/plugin-api/kit` 提供纯函数 `decodeSurfaceGrid`。它的输入是物理行文本与列映射；`riffet-mux` 的 `surface_frame` 直接给出 UTF-8 文本、物理列映射和样式区间，旧 tmux 路径里“先解开 tmux 八进制转义”的预处理已不存在。网格按行保存文本、必要的列映射和样式区间。区间用零起点的半开列坐标。SGR 画笔跨行延续，支持前景、背景、粗体、暗淡、反显和下划线。OSC 内容不进入文本。

`cell(x, y)` 返回该列的字符、宽度、宽字符后半格标志和样式。组合符附着到前一个字符。`rowText(y)` 和 `plainText()` 保留已采集的行界及显式空格。`styledRuns(y)` 给出样式区间。纯文本输入的 styleAvailable 为 false。TAB、字符集切换和无法确定终端宽度的 emoji 等会使该行的 geometryUnknown 为 true。

每帧最多表示 250,000 格，最多扫描 512 Ki 个 UTF-16 码元，最多处理 16,384 个 SGR 序列。预算耗尽时保留原尺寸，帧和网格标记 truncated。缺失的行或格返回 `undefined`。调用方可以检查有证据的区域，完整布局判定需要完整的相关边界。

## 插件判定与恢复

`@riffet/plugin-api/kit` 导出 `TuiSurfaceProfile` 和 `SurfaceTracker`。profile 描述当前 CLI 的输入框、页脚、状态标记和提示样式。tracker 按物理列判断键盘归属、草稿和前台活动。CLI 版本、文案和快捷键由各驱动维护。

| 判定 | 所需证据 |
| --- | --- |
| Layout（布局） | 在同一帧中确定输入区域的上下左右边界，并识别覆盖它的对话框。缺行、行列位置不确定或多个候选区域都返回 unknown。 |
| Focus（焦点） | 可见光标位于已识别的输入区域，或该 CLI 定义的选中样式能唯一定位焦点。检查 geometryUnknown、styleAvailable、paneInMode 和 paneDead。 |
| Draft（草稿） | 只读取输入区域内的文本，按物理宽度及 CLI 的换行规则还原草稿。提示文字、占位符和历史回显需要各自的识别证据。无法确定已有输入时保留草稿。 |
| Temporal（时间） | 在同一个终端、epoch 和 stream 中比较新帧及输出修订号。只有 continuous 覆盖内的 quietMs 才能用于稳定性判定。缓存命中只算一次观测。 |

unknown 启动有截止时间的重新观测，等待新输出或下一次新鲜帧。截止时保留待处理输入和已有草稿，报告等待原因，释放交互锁。后续输出、重新附着或操作者处理后，从新帧重新验证布局和焦点。无法确认投递结果时保留原投递标识与回执，交给现有恢复流程判断，避免重复提交。

## 闭环走屏

`@riffet/plugin-api/kit` 的 `navigateSurface` 接收界面图、当前 CLI 版本、目标节点和可选的目标标签。节点用 `TerminalSurfaceFrame` 识别界面，返回标签、焦点和界面身份。边声明起点、单个按键、允许的终点和已验证 CLI 版本范围。`verifiedSurfaceEdges` 用 `isVerifiedCliVersion` 选出可用边，执行器在可用的导航边中按最少按键找路线。

调用方持有终端交互锁。执行器每步重新采帧，要求恰好识别一个节点，执行调用方的绑定或目标校验，再按一个键。它等待输出修订号变化后静默，或用独立帧核对稳定的识别变化。分离采集用有期限的轮询核对识别变化。终点超出该边的声明、绑定变化或没有可验证的路线时停下，结果包含步骤、原因和最后观测到的节点。调用方可以允许执行器沿已声明的回退边回到起点，回退也要逐键验帧。

提交边带明确的目标标签，由调用方单独指定。调用方先按该操作的规则复核目标或保存回执，执行器再重新采帧，核对同一界面上唯一的标签和它的焦点标记。提交键只发一次，未看到允许的终点就返回 `unconfirmed`。字符串画面按文本推算尺寸，提交后的分离采集以同一终端绑定和可识别的终点做确认。

Claude 已启用的边沿用 `CLAUDE_CLI_VERSIONS`。屏幕提问沿用交互请求回执。后台停止在按键前复核停止目标，由 CLI 写入转写的报告确认结果。

Claude 转移录制放在 `fixtures/frames/<版本>/transitions/`，当前样本来自 2.1.332。每个样本包含按键前后的连续帧及按键位置。`surface-navigation.test.ts` 用录制顺序响应按键，检查到达、未确认、版面漂移、目标标签缺失和超出验证范围。复录走 `scripts/probe-claude-e2e.ts --mock --capture <目录> --scenes <转移场景>`，录制脚本声明可选场景。服务、模型桩和终端宿主（`riffet-mux` 或其测试桩）都在独立实例中启动和清理。

## Claude 的读屏与输入

Claude 每个运行时使用一个 tracker。轮询通过 `observe` 记录独立采集。发送、配置重启和未确认输入的释放会重新采集，通过 `readCurrent` 核对当前帧。终端提供原子帧时优先使用它。只提供 `screen()` 的旧接口按分离采集处理。

输入区域里的草稿有五种结果。空白和经样式确认的占位提示可以接收新输入。受控粘贴按预期文本核对，已有草稿和无法辨认的内容留给操作者。样式齐备时可以识别新文案的暗淡提示。纯文本捕获沿用 Claude 已知提示的兼容规则。长草稿会把顶部横线推到屏幕外。此时底部边框和页脚定位输入区，末行光标与逐行匹配的正文尾部共同确认粘贴。

Claude 根据 Hook 和 Journal 阻止向打开的主回合发送。画面要看到主输入框为空或只有占位提示，且没有前台忙碌标记、状态区动画或增长的输出尾部。主输入框恢复后，驱动撤回提示并通知投递器重新检查。有后台任务时，配置会等任务结束，授权结束后台任务后可在空主输入框处应用。释放未确认输入需要确定没有后台活动。停止确认可用同一回合的 Stop hook 和空主输入框。清除草稿前会核对它是 Riffet 写入的文本。

空白或分隔横线、回合汇总、等待后台 agent 的提示、API 错误告示、模型警告和启动横幅可在单帧确认前台就绪。其他尾行需要跨独立帧稳定至少 2 秒，满足静默条件，且原生回合已关闭。锁内重读会复核该帧的绑定、静默和未变更的输出。改变 pane、epoch、流、缓冲区或尺寸，以及观测覆盖中断，都会切断此前的稳定性证据。

## Cursor 的按键

Cursor 每个会话共用一个 tracker。轮询按物理行定位 `→` 输入栏、工作区页脚和输入栏上方的状态区。发送、切换设置和停止在终端交互锁内重新读帧。子视图、登录、反馈、审批和 follow-ups 各有自己的按键含义。命令菜单替换页脚时，选中项和草稿行定位输入区。长草稿滚动时，六个物理行都参与尾部核对，包括空白行。

- 看到 spinner 可以判定前台忙碌。只有当前输入栏明确显示 `ctrl+c to stop` 才能用 Ctrl+C 中断。看到 `Press Ctrl+C again to exit` 时保留终端进程。
- follow-ups 框里的 `enter steer`、`interrupt and send` 和 `send now` 属于队列操作。审批内容被截断时，响应仍由宿主在有界回滚区内核对。停止结果沿用 `AgentInterruptOutcome`，投递仍通过 `dispatchHold`。
- 终端连续 8 秒无法辨认时，会话提示打开终端。已知的配置重启沿用原有启动宽限。重新识别到可用输入栏后撤回提示并重新检查队列。未知画面的日志只记录判定原因、尺寸和区域坐标。

## Antigravity 的输入与选择面板

Antigravity 每个运行时共用一个 tracker。profile 用第 0 列起始的成对横线定位 `>` 输入区，区分输入栏下方的后台任务框、初次设置、调查、编号选项和复选框。发送还要核对原生运行状态。终端中的草稿由操作者保留，受控粘贴的文本要在同一输入区核对。长草稿出现 `↑ N more lines` 时，驱动按窗格高度核对可见尾部和末行光标。

选择面板可能在第一次 Enter 后约 180 ms 出现。再次按 Enter 前，插件在同一交互锁内重新核对终端绑定、自己的草稿和选择面板。等待首次连接、等待原生状态或原生会话空闲时，画面持续未知满 8 秒就提示打开终端。输入区恢复后撤回提示，原生状态也确认就绪后重新派发。

## Grok Build 的读屏与输入

Grok Build 每个运行时使用一个 `GrokSurfaceReader`（`GROK_SURFACE_PROFILE` + `SurfaceTracker`）。profile 定位带圆角边框的 `❯` 输入区（自动排除滚动条列）、底栏与审批/信任覆盖层，轮询、发送、停止和输入释放检查优先使用原子 `TerminalSurfaceFrame`。粘贴按原文、`[Pasted: N lines]`、字节占位 `[Pasted: N KB]` 及可视尾部核对；未提交且确认是己方残缺草稿时清理并退回 `NATIVE_INPUT_NOT_TAKEN`。画面持续未知满 8 秒（按 `AwakeClock` 清醒时间计）上报本机结构样本并提示打开终端。

## 本机漂移诊断

Claude、Cursor、Antigravity 和 Grok Build 在持续未知的等待达到期限时，按本次等待记录 `surface-unknown`。`SurfaceTracker` 的未知画面与未知尾行稳定计时使用 `AwakeClock` 清醒时间，避免休眠或事件循环卡顿恢复后瞬间误升级。Claude 的采样去重在 [ClaudeSurfaceObservation](../apps/server/src/backends/claude/surface-observation.ts)。有实际帧时，宿主将其转换成结构样本。插件宿主核对终端归属与 epoch。旧宿主只有 `screen()` 时使用带样式的分离采集；原子采集失败时保留未知状态。

Claude 粘贴后等 2 秒仍未提交时，`[claude-surface]` 的 `op: enter` 会记录草稿核对或 Enter 准入的阻塞原因，并保存这次核对最近一张可用帧的脱敏样本。同一次粘贴后续只在阻塞原因变化时再记录。

`<stateDir>/diagnostics/surface-drift.json` 保存后端、已识别的 CLI 版本、profile、终端尺寸和光标标志、覆盖情况、静默时长、原因和区域坐标。行骨架最多取末尾 20 行的前 120 列。边框和少数控件符号按白名单保留，其余内容逐格写为字符类别，样式只保留暗淡、反显和粗体。屏幕正文、草稿、文件路径、命令和 OSC 链接均不写入样本。

样本按结构的 SHA-256 指纹去重。目录权限为 `0700`，文件权限为 `0600`。单个样本上限 12 KiB，整个文件上限 64 KiB，最多 16 个样本，保留期与 `compatSignalDays` 相同。`riffet doctor` 在兼容性计数旁显示本机样本数和指纹前 12 位。

## 实现进度

| 阶段 | 状态 | 已交付 |
| --- | --- | --- |
| 1 | 完成 | 原子终端帧、CellGrid、采集预算和可选插件接口 |
| 2 | 完成 | 共享 profile 与 tracker、Claude 读屏和输入控制 |
| 3 | 完成 | Cursor 和 Antigravity 接入、未知状态恢复、本机结构样本和 doctor 汇总 |
| 4 | 完成 | `SurfaceTracker` 接入 `AwakeClock`、Grok Build 原子读屏、共享对话框与 Claude Continue 表单/Cursor 任务列表闭环走屏 |
