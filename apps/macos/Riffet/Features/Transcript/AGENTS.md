---
module: macos.transcript
verify:
  - pnpm check:design
  - pnpm check:perf
co-change:
  - when: TranscriptLayout.swift#toolRun
    with:
      - apps/mobile/client/src/commonMain/kotlin/riffet/ui/timeline/ToolPresentation.kt#toolRunSummary
      - apps/mobile/iosApp/Riffet/Features/Conversation/ConversationRenderPlan.swift#appendChildren
      - apps/web/src/app/session/toolView.ts#toolRunSummary
    reason: tool run 折叠、合并与汇总语义在 macOS、Kotlin、iOS 与 Web 端必须保持一致
---

## 职责

macOS 原生会话转录的 AppKit 列表控制、后台布局计算、工具行与正文视图渲染。

## 入口

- `TranscriptController.swift#TranscriptController`：列表数据源、滚动锚定与交互协调（新增独立交互如查找/菜单应拆协作者）。
- `TranscriptLayout.swift#toolRun`：行布局与工具回合折叠渲染规则。

## 不变量

- 后台布局线程与主线程表视图状态必须严格同步，滚动锚定与查找定位只由单一协调路径写入。
- 工具回合汇总与合并规则须与 Kotlin/iOS/Web 保持同构，不得单端分叉。

## 外部行为

- 过程组内的旁白与工具行、组外的最终回答由 `TranscriptRhythm` 按相邻内容排版。章节目录的窗口与按钮共用 `ChapterNavigationView.preferredHeight` 的行高，切换文字和圆点时先重排再定位。

- 朗读只出现在主会话已完成回答页脚的「更多」菜单。正文右键、用户消息、工具和旁白不显示。

- 工作流弹窗和卡片共用运行状态。操作错误只返回发起处。切换会话时关闭弹窗，丢弃旧响应。
- 服务端搜索命中优先按回合或原消息 ID 定位，目标早于已加载历史时继续翻页。跨会话来信按共享层解析结果显示正文和可跳转的来源。
- 群聊用户消息的 `senderName` 复用气泡下的来源位置，与原有时间一起显示。
- 预览或下载消息附件时，随操作传递当前转录的 `feed.projectId`。独立窗口和子会话各自使用自己的项目。
- 消费 KMP `:client` 产出的已折叠时间线行并渲染原生 AppKit 视图。

- 输入区提供结束会话进程时，只有控制快照指向的消息隐藏未确认结果和检查入口；该 run ID 进入布局缓存键，阻塞解除后重新显示消息恢复入口。

- 仅允许检查状态的阻塞在目标消息下方显示检查按钮，按控制快照执行，不依赖旧后端的恢复能力声明。

- 停止释放尚未确认时，控制快照指向的回合不显示已停止标记；消息和过程的时间、复制与展开入口仍保留，阻塞解除后恢复标记。
- 确认发送失败且转录中缺少对应失败记录时，消息下面显示原地失败卡片。恢复入口读 `RunStanding`，终端与 Web 设置只在会话可以打开时出现。

## 排障

- 行内代码在行首没有前一个字可调字距。由 `CodeChipTextContainer` 在排版时给实际行首留出内边距，`CodeChipLayoutManager` 负责画到底色左缘。

- 过程组的斜向亮带跟随 `TimelineRowProcess.running`，与文字的横向流光分别设置宽度。滚回屏幕后亮度停在中间时，检查遮罩上的 `shimmer` 动画。AppKit 复用行时可能保留遮罩却移除动画。

- 插件说明复用 `MarkdownView` 的受限模式，只允许网页链接。表格省略空表头时，排版与绘制都使用 `TableSpec.rowHeights` 中的可见行。
- 打开引用时若快照损坏，走原会话的 `SessionStore.sessionReferencePages`，让解析失败回到行内重试。直接在 Swift 调用不带 `@Throws` 的 Kotlin 原文解析函数会让异常终止进程。
- Mac 和 iPhone 共用 `MarkdownModel.swift#FileLink.target(href:)` 解析 Codex 的 `sandbox:/…` 文件链接。只取绝对文件路径，按原会话的项目预览。
- macOS 与移动端/Web 工具组汇总不一致：按 `co-change` 对照 `TranscriptLayout.swift#toolRun` 与 `apps/mobile/client/src/commonMain/kotlin/riffet/ui/timeline/ToolPresentation.kt#toolRunSummary`。
- 启动即崩在 `transcript.layout`、栈顶是 `swift_dynamicCastFailure` + `Dictionary._unconditionallyBridgeFromObjectiveC`：不要把 KMP 的 `JsonObject`（如 `TimelineItem.Tool.event.data`）直接传给吃字典的 KMP 谓词，跨边界无条件桥接异构值会 abort。改用吃整个 `TimelineItem.Tool` 的 Kotlin 谓词（`apps/mobile/client/src/commonMain/kotlin/riffet/ui/timeline/AgentCallPresentation.kt#isAgentCallToolItem`），字典读取留在 Kotlin 内。
