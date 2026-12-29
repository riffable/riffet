---
module: packages.timeline
verify:
  - npx vitest run packages/timeline
  - pnpm gen:timeline-fixtures:check
co-change:
  - when: toolPresentation.ts#describeToolRow
    with:
      - apps/mobile/core/src/commonMain/kotlin/riffet/core/ToolRowPresentation.kt#describeToolRow
    reason: 四槽位工具行呈现规则在 Kotlin core 有一份同构端口，修改解析或归类规则须同步更新两侧与测试
  - when: shellCommandParsing.ts
    with:
      - apps/mobile/core/src/commonMain/kotlin/riffet/core/ShellCommandParsing.kt
    reason: shell 命令解析规则与 Kotlin 端口同构，修改引号、heredoc 或命令段切分须同步
  - when: shellToolPresentation.ts#presentShellCommand
    with:
      - apps/mobile/core/src/commonMain/kotlin/riffet/core/ShellToolPresentation.kt#presentShellCommand
    reason: shell 内联脚本和文件引用呈现规则与 Kotlin 端口同构，修改呈现层级须同步
---

## 职责

无状态的时间线折叠规则、事件投影、回合划分与工具行四槽位展示语义（被服务端、Web 与跨端规则共同复用）。

## 入口

- `buildTimeline.ts#buildTimeline`：从日志事件与 Run 列表构建时间线项的主入口。
- `projectEvents.ts`：原始事件流归一化与实体合并规则。
- `timelineTurns.ts`：回合切分、锚点与页脚归属计算。
- `toolPresentation.ts#describeToolRow`：工具调用统一四槽位呈现与 `mergeKey` 规则（新增命令展示规则落于此）。
- `shellCommandParsing.ts`：shell 链式命令、引号、heredoc 与命令段解析。
- `shellToolPresentation.ts`：shell 内联脚本、文件引用和命令段的呈现规则。
- `toolTitle.ts`：命令名、文件路径缩短与标题提取。

## 不变量

- 全部模块必须保持纯计算、无 I/O、无宿主状态，且禁止导入 `apps/`。
- 修改折叠结果结构或排序语义时，须同步检查服务端 `apps/server/src/timeline/fold.ts#FOLD_VERSION` 是否需要升级。
- `describeToolRow` 的动词、图标分类与 `mergeKey` 必须与 Kotlin 端口保持一致。

## 外部行为

- `Skill` 调用从工具输入的 `skill` 字段读取技能名，缺失时只显示 `Skill`。时间线与聊天机器人共用这条规则。
- `prose/wire.ts#decodeProseStreamDelta` 按同一句柄的上一帧补回定稿块、标题和可见文字。后缀坐标已是全局 UTF-16 偏移。
- 工具行和文件变更汇总优先使用 diff 块记录的增删行数。只有缺少计数时才用前后文本计算，预览可能只包含部分正文。

- 折叠规则被服务端 `apps/server/src/timeline/` 持久化并经同步协议 v3 推送给各端；工具呈现规则同时被 Web `apps/web/src/app/session/toolView.ts` 直接消费。

## 排障

- 工具行展示或合并在 Web 与移动端表现不一致：对比 `toolPresentation.ts#describeToolRow` 与 `apps/mobile/core/src/commonMain/kotlin/riffet/core/ToolRowPresentation.kt`，补齐回归用例。
- 软链接 `$HOME`（如 `/home/<user>` -> `/data00/home/<user>`）下点击文件预览路径被截坏（如 `/data00files/...`）：`toolTitle.ts#stripRoot` 与 Kotlin `apps/mobile/core/src/commonMain/kotlin/riffet/core/Model.kt#stripRoot` 必须只在路径起止边界处剥离项目根，禁止无边界的全局子串替换。
- 回合内 steer 或错误行位置错乱：跑 `npx vitest run packages/timeline/src/projectEvents.test.ts` 排查 `buildTimeline.ts` 的放置逻辑。
