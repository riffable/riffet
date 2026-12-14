---
module: server.adapters
verify:
  - npx vitest run apps/server/src/adapters
---

## 职责

核心驱动用来读 CLI 终端屏幕的标记与读取函数，目前只有 Claude Code。

## 入口

- `cli/registry.ts#getScreenMarkers`：按 CLI id 取就绪与忙碌的正则，只有协议之外要看屏幕的 CLI 才登记。
- `cli/claude-code.ts#claudeComposerVisible`：输入框是否画出。
- `cli/claude-code.ts#claudeComposerHoldsPrompt`：输入框里是否已有要发送的文本。

## 不变量

- 屏幕只用来交叉校验，不决定回合状态，且未命中忙碌规则时默认保守（不据此跳过控制动作或伪造空闲）：Claude 在回合中输入框仍然画着并可输入，状态来自转写与 hook（`cli/claude-code.ts#CLAUDE_CODE_READY_PATTERN`）。
- 输入框以顶部的横线为准，不以 `❯` 为准：空输入框里有灰色的建议文字，与已输入的文本无法区分（`cli/claude-code.ts#claudeComposerBounds`）。
- `cli/claude-code.ts#CLAUDE_SURFACE_PROFILE` 在输入框上方识别实时 spinner、工具运行行和已核验的空闲尾行。未知尾行交给 `SurfaceTracker` 比对连续帧。`CLAUDE_CODE_BUSY_PATTERN` 保留老版本的中断提示。
- `cli/claude-code.ts` 中所有依赖 TUI 版面的判断与解析函数，新增或修改时都必须在 `apps/server/src/backends/claude/screen-fixtures.test.ts` 对每版真实录屏校验，不以单元测试里的手写假屏幕代替。
- 粘贴的长文本在输入框里显示为占位符，比较输入框内容时要先处理它（`cli/claude-code.ts#CLAUDE_CODE_PASTE_PLACEHOLDER_PATTERN`）。
- 宽字符按单元格宽度计算，不按字符数（`cli/claude-code.ts#cellWidth`）。

## 外部行为

- 读取的是 Claude Code 的 TUI 屏幕：输入框、页脚 agent 列表与任务入口、Background 任务列表。录制在 `apps/server/src/backends/claude/fixtures/screens/<版本>/`，由 `apps/server/src/backends/claude/screen-fixtures.test.ts` 回放；本目录的 `cli/claude-code.test.ts` 只测函数。
- Claude 2.1.332 的草稿占满窗格时，顶部横线可能滚出屏幕。此时用底部横线、页脚、正文行的几何位置和光标定位，提交仍由 `ComposerDriver` 核对可见尾部。帧在 Claude 的 `fixtures/frames` 中。
- CLI 升级后的验证步骤在 `cli/claude-code.ts` 顶部注释，提高 `apps/server/src/backends/claude/launch.ts#CLAUDE_CLI_VERSIONS` 的 `testedThrough`。
- `cli/claude-code.ts#claudeSurface` 只读单帧。带结束汇总的回答可直接返回 `ready`，单独的 `⏺` 回答需要稳定观测。

## 排障

- 发送一直不确认、认为输入框没出现：用 `scripts/probe-claude-e2e.ts --capture` 抓当前版本的屏幕，对照 `claudeComposerBounds` 的规则；日志见 `riffet logs --scope claude`。
- 新版 CLI 后 agent 列表或任务入口读不到：`npx vitest run apps/server/src/backends/claude/screen-fixtures.test.ts`，先补新版本的录制，再改这里的正则。
- 正文里引用 `Enter to confirm · Esc to cancel` / `Esc to close` 或短横线引用块误触发弹窗/假输入框：`cli/claude-code.ts#CLAUDE_SURFACE_PROFILE.overlayRegions` 由引擎强制分区隔离——`above_composer_card`（`maxGap: 2`、`cardRow` 遇 `⏺`/`●`/`❯ ` 立即截断）只认紧邻输入框上方且顶边与输入框等宽的 `stacked_panel`，`fullscreen_absent` 仅在无输入框时识别 `background_panel` / `dialog`；`locateBoxedComposer` 要求底边横线从列 0 起且达到窗格最小宽度。
