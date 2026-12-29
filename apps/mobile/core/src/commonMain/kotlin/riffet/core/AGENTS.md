---
module: mobile.timeline.core
verify:
  - pnpm gen:timeline-fixtures:check
co-change:
  - when: ToolRowPresentation.kt#describeToolRow
    with:
      - packages/timeline/src/toolPresentation.ts#describeToolRow
    reason: Kotlin core 的工具行呈现规则是 packages/timeline 的同构端口，修改归类或 mergeKey 须两边同步
  - when: ShellCommandParsing.kt
    with:
      - packages/timeline/src/shellCommandParsing.ts
    reason: shell 命令解析规则与 TypeScript 端口同构，修改引号、heredoc 或命令段切分须同步
  - when: ShellToolPresentation.kt#presentShellCommand
    with:
      - packages/timeline/src/shellToolPresentation.ts#presentShellCommand
    reason: shell 内联脚本和文件引用呈现规则与 TypeScript 端口同构，修改呈现层级须同步
---

## 职责

无平台依赖的 Kotlin 时间线核心规则与工具行四槽位呈现端口（供 Android、iOS 与 macOS 共用）。

## 入口

- `ToolRowPresentation.kt#describeToolRow`：统一工具行动词、图标与 `mergeKey` 计算（与 TS 单一真源保持同构）。
- `ShellCommandParsing.kt`：shell 链式命令、引号、heredoc 与命令段解析。
- `ShellToolPresentation.kt`：shell 内联脚本、文件引用和命令段的呈现规则。

## 不变量

- `:core` 不依赖任何平台 API（Android/iOS/macOS），必须可仅用 JDK 运行 `:core:jvmTest`。
- 禁止在此模块单方面发明与 `packages/timeline/src/toolPresentation.ts` 不同的工具归类规则。

## 外部行为

- 为 Android Compose、iOS SwiftUI 与 macOS AppKit 共同提供工具行展示模型。
- `Skill` 调用按次统计，工具行只取输入中的 `skill` 名称，省略调用参数。
- `Subagents.kt#subagentEntries` 按最近一轮的开始时间倒序列出子 Agent。缺少开始时间时用父会话工具调用的时间，同时间保持原顺序。

## 排障

- Windows 或 Mac 发布版打开带引号的命令时若报 `Unexpected receiver type: kotlin.Char`，检查 `ShellCommandParsing.kt` 的引号状态是否都用 `NO_QUOTE`，越界预读用 `charOr`。用 Windows Release 或默认的 Mac 测试构建验证，JVM 和 Debug Kotlin 框架无法复现这个优化问题。

- 长命令触发栈溢出时，检查 `cleanSegment` 和 `extractScriptFiles`。环境变量逐个消费，路径分段单独校验，避免正则按变量或目录层级递归。
- 跨端工具图标或标题不一致：对照 `ToolRowPresentation.kt#describeToolRow` 与 `packages/timeline/src/toolPresentation.ts#describeToolRow`，并运行 `./gradlew :core:jvmTest`。
