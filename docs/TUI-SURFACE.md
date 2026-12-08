# TUI 的物理屏幕与输入判定

终端服务采集 tmux 的屏幕事实。插件知道自己 CLI 的输入框、选择器和对话框长什么样。会话状态、输入授权和投递回执仍由原来的所有者维护。

## 一次采集

`TerminalService.surfaceFrame(id, { fresh? })` 返回一张只读的 `TerminalSurfaceFrame`，采集失败时返回 `undefined`。插件可通过 `AgentTerminals.surfaceFrame?` 被动读取。交互中的 `AgentTerminalControl.surfaceFrame?()` 在现有锁内重新采集，前后都校验终端归属和 epoch。

- 一张帧记录 terminalId、tmux paneId、epoch、可选 streamId、frameId、尺寸、零起点的光标坐标、光标可见性、备用屏幕、tmux 模式和 pane 死活。右边界待换行时 cursorX 可等于 cols。paneInMode 表示 tmux 正接管按键，采集的是应用 pane 的网格。
- 已附着时，同一条 control 请求依次执行 `display-message` 和 `capture-pane -p -e -C -N`。第二个回复块结束时同步记录时间、输出修订号和连续性。退出控制流回调后才解码正文。分离时，一次有超时和字节上限的 tmux 子进程执行同一组命令。被动读取不会附着 viewer。
- capturedAt 和 lastOutputAt 是墙钟毫秒。outputRevision 按这个 pane 的每条非空原始输出通知递增，包括尚未拼成 UTF-8 字符的字节。它独立于 viewer 的批次序号。quietMs 由单调时钟计算，从最后收到字节和连续观测起点中较晚者算起。
- `continuous` 只证明当前观测窗口。初次对齐、重连、暂停、积压或控制流中断会切断这段时间。`gap` 缺少 quietMs。tmux 报告积压后，下一次有序采集先返回 gap，并从该回复边界重新计时。暂停则等待恢复通知或恢复命令回包。`detached` 只有这次采集的事实，缺少流修订号、最后输出时间和静默时长。
- 每个 pane 同时最多采集一次，每个服务同时最多采集四次。最多接纳 68 个正在采集或排队的 pane，超额返回 `undefined`。被动读取合并相同 terminalId、epoch、streamId、输出修订号、覆盖状态代次和写入／尺寸代次的请求。已完成帧最多缓存八张，按文本、列映射和样式区间估算的缓存上限为 8 MiB，复用窗口从发起采集时算 120 ms。复用返回原 frameId 和原 quietMs。fresh 读取等待旧采集结束，再发起采集。frameId 在同一服务实例中递增。
- 回复保留上限为 2 MiB。附着时保留完整物理行的前缀并继续排空控制流。分离时子进程超过上限会使本次读取失败。缺少所需 tmux 格式或采集选项时同样返回 `undefined`。

## CellGrid

`@riffet/plugin-api/kit` 提供纯函数 `decodeSurfaceGrid`。输入是已经解开 tmux 八进制转义的物理行。网格按行保存文本、必要的列映射和样式区间。区间用零起点的半开列坐标。SGR 画笔跨行延续，支持前景、背景、粗体、暗淡、反显和下划线。OSC 内容不进入文本。

`cell(x, y)` 返回该列的字符、宽度、宽字符后半格标志和样式。组合符附着到前一个字符。`rowText(y)` 和 `plainText()` 保留已采集的行界及显式空格。`styledRuns(y)` 给出样式区间。纯文本输入的 styleAvailable 为 false。TAB、字符集切换和无法确定终端宽度的 emoji 等会使该行的 geometryUnknown 为 true。

每帧最多表示 250,000 格，最多扫描 512 Ki 个 UTF-16 码元，最多处理 16,384 个 SGR 序列。预算耗尽时保留原尺寸，帧和网格标记 truncated。缺失的行或格返回 `undefined`。调用方可以检查有证据的区域，完整布局判定需要完整的相关边界。

## 插件判定与恢复

第二阶段在 `plugin-api/kit` 定义纯接口 `TuiSurfaceProfile`。每个 CLI 插件提供自己的 profile，由它从帧中定位区域、解释样式并输出有证据的结论或 unknown。终端服务不包含 CLI 版本、文案和快捷键规则。

| 判定 | 所需证据 |
| --- | --- |
| Layout（布局） | 在同一帧中确定输入区域的上下左右边界，并识别覆盖它的对话框。缺行、行列位置不确定或多个候选区域都返回 unknown。 |
| Focus（焦点） | 可见光标位于已识别的输入区域，或该 CLI 定义的选中样式能唯一定位焦点。检查 geometryUnknown、styleAvailable、paneInMode 和 paneDead。 |
| Draft（草稿） | 只读取输入区域内的文本，按物理宽度及 CLI 的换行规则还原草稿。提示文字、占位符和历史回显需要各自的识别证据。无法确定已有输入时保留草稿。 |
| Temporal（时间） | 在同一个终端、epoch 和 stream 中比较新帧及输出修订号。只有 continuous 覆盖内的 quietMs 才能用于稳定性判定。缓存命中只算一次观测。 |

unknown 启动有截止时间的重新观测，等待新输出或下一次新鲜帧。截止时保留待处理输入和已有草稿，报告等待原因，释放交互锁。后续输出、重新附着或操作者处理后，从新帧重新验证布局和焦点。无法确认投递结果时保留原投递标识与回执，交给现有恢复流程判断，避免重复提交。

## 分阶段启用

1. **物理事实。** 提供原子帧、解码器、覆盖状态、限流缓存和可选插件接口。现有后端继续使用原有读屏与按键路径。
2. **只读判定。** 在 kit 加入 profile 接口，由插件实现四类判定。使用录制帧和真实 pane 对照现有判定，记录 unknown、版本差异和误判，先验证无副作用的观测。
3. **按后端迁移输入。** 已验证的插件在交互锁内重新采集，确认布局、焦点、草稿和稳定性后才按既有权限执行输入。动作后重新观测并沿用投递回执。各后端独立启用和回退。
