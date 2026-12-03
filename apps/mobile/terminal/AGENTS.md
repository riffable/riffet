---
module: mobile.terminal
verify:
  - apps/mobile/gradlew -p apps/mobile :terminal:jvmTest
  - pnpm check:compose
  - pnpm check:perf
---

## 职责

KMP `:terminal`：移动端使用的终端模拟器，包含 ANSI 状态机、字符宽度、屏幕缓冲、颜色与按键编码。不含界面。

## 入口

- 新增转义序列处理 → `src/commonMain/kotlin/riffet/terminal/TerminalEmulator.kt#TerminalEmulator`。
- 新增屏幕缓冲或滚动行为 → `src/commonMain/kotlin/riffet/terminal/TerminalBuffer.kt#TerminalBuffer`，行存储在 `src/commonMain/kotlin/riffet/terminal/TerminalRow.kt`。
- 新增按键映射 → `src/commonMain/kotlin/riffet/terminal/KeyHandler.kt#KeyHandler`。
- 新增字符宽度规则 → `src/commonMain/kotlin/riffet/terminal/WcWidth.kt`。

## 不变量

- 模拟器是纯 commonMain 状态机，不依赖 Android、Compose 或网络；输出与输入都经 `TerminalSessionClient` 回调。
- 终端状态机与 Unicode 宽度属协议核心，修改须有 `fixtures/tmux` 里的屏幕样本验证。
- 缓冲行数有上限，回看内容由终端自身持有，不另存一份。

## 外部行为

- 数据来自服务端的 tmux 会话输出，渲染结果须与 tmux 实际屏幕一致；协议见 `docs/MOBILE-TERMINAL.md`。
- 带 `NOTICE` 的来源代码保留致谢。

## 排障

- 屏幕错位或残影：用 `fixtures/tmux` 中同尺寸的样本回放，对比 `TerminalBuffer` 的内容。
- CJK 或 emoji 对不齐：看 `src/commonMain/kotlin/riffet/terminal/WcWidth.kt` 的宽度表，不在界面层补偿。
