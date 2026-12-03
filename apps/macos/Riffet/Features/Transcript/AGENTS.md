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

- 消费 KMP `:client` 产出的已折叠时间线行并渲染原生 AppKit 视图。

## 排障

- macOS 与移动端/Web 工具组汇总不一致：按 `co-change` 对照 `TranscriptLayout.swift#toolRun` 与 `apps/mobile/client/src/commonMain/kotlin/riffet/ui/timeline/ToolPresentation.kt#toolRunSummary`。
