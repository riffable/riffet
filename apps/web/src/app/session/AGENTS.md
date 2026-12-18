---
module: web.session
verify:
  - npx vitest run apps/web/src/app/session
co-change:
  - when: apps/web/src/components/ui/collapse.tsx#Collapse
    with: [TurnProcess.tsx#TurnProcess, readingAnchor.ts#readingAnchorTop]
    reason: Collapse 的 still 同步提交与 data-collapse-state 结构是过程块零位移收起和滚动锚定的前提
  - when: TurnProcess.tsx#TurnProcess
    with: [readingAnchor.ts#decideProcessFold, useTranscriptScroll.ts#useTranscriptScroll]
    reason: 过程块展开/收起时序与滚动所有权耦合，改一边要核对另一边的不变量
  - when: TranscriptView.tsx#TranscriptView
    with: [useTranscriptScroll.ts#useTranscriptScroll, readingAnchor.ts#readingAnchorTop]
    reason: 滚动容器属性、行布局与窗口化测高直接决定锚点能否保住阅读位置
---

## 职责

渲染单会话的时间线、过程折叠、阅读滚动锚定、输入框草稿与交互卡片。

## 入口

- `TranscriptView.tsx#TranscriptView`：时间线容器、虚拟窗口化、选区冻结与行渲染；新增行展示去 `Timeline*.tsx`，不往主容器塞业务分支。
- `useTranscriptScroll.ts#useTranscriptScroll`：转录区唯一滚动所有者、跟底状态与披露切换期间的锚点保持。
- `readingAnchor.ts#readingAnchorTop`：锚点捕获/恢复、跨文件 DOM 契约 `TRANSCRIPT_ATTR` 与折叠策略 `decideProcessFold`。
- `TurnProcess.tsx#TurnProcess`：回合过程组折叠与推迟收起调度。
- `useSessionSync.ts#useSessionSync`：接入同步引擎，向视图提供时间线、状态与大纲。
- `nativeRunCommands.ts#useNativeRunCommands`：发送、插话、重试与 outbox 恢复命令，新增运行动作落于此。
- `Composer.tsx#Composer`：输入框、草稿持久化、附件与提交意图。

## 不变量

- 滚动容器固定禁用原生锚定（`[overflow-anchor:none]`，`TranscriptView.tsx#TranscriptView`）；`useTranscriptScroll.ts#useTranscriptScroll` 是唯一滚动所有者，非虚拟列表行禁用 `content-visibility: auto`。
- 自动收起过程块必须在 render 期同步算出状态，经 `apps/web/src/components/ui/collapse.tsx#Collapse` 的 `still` 在同一 commit 落位，禁止拆到 `useEffect` 产生首帧跳动。
- `TurnProcess.tsx#TurnProcess`、锚点逻辑、`TurnRail.tsx` 与滚动容器共享 `readingAnchor.ts#TRANSCRIPT_ATTR` 和 `apps/web/src/components/ui/collapse.tsx#COLLAPSE_STATE_ATTR`，不各自手写 `data-*` 选择器；消息行统一挂在独立 `[data-transcript-rows]` 容器，与头尾 `FeedbackNotice`、`PageProbe` 和交互卡隔离。
- 禁止用末尾 spacer 保旧 `scrollTop`：锚点上方折叠同步减小锚点目标与可滚底边；锚点下方近末尾的折叠（`ToolRun` 自动/手动收）直接钳到新底部，避免露白或阻断跟底。
- 离底且过程块底边在视口底上方（`!following`）时，无论上方余量都走 `readingAnchor.ts#decideProcessFold` 的 `defer` 推迟收起，待恢复跟底（`data-transcript-following="true"`）或过程块落出视口（`boxTop >= viewBottom`）后释放。
- 折叠触顶（目标 <0）时 `readingAnchor.ts#readingAnchorTop` 钳到 `0`，不回退锚定到折叠中的标题；流式草稿被正式行替换时凭 `data-row-slot` 保持锚点连续；`captureReadingAnchor` 二分跳过未布局节点，异常命中空结果时线性回退。
- 读者在转录区选中文字时，`TranscriptView.tsx#TranscriptView` 冻结 `rowTurns` 重分组，避免流式工具/状态把选中正文卸载。
- 草稿行内 `@` 引用按写入时存下的名字匹配（`agentMentions.tsx#referenceLabel`），不按当前名字：名字来自最近一次列 Agent 的服务器，会在草稿之下变化而正文不变。
- `agentMentions.tsx#ComposerMentionLayer` 在 textarea 挂 ref 前布局，按回调 ref 存到 state 的元素测量；每处 `@Agent` 箭头跟随末尾占位符，跨行时整段宽度会让箭头越界。

## 外部行为

- 普通提及保留原来的调用与聊天室路由。选定协作方式后由 `composerCollaboration.ts` 单独提交，原消息不再发一遍。请求身份跟随输入草稿。运行从来源会话读取，按创建时间锚定到下一条用户消息，尚无后续消息时放在转录末尾。

- `Timeline.tsx#UserMessage` 在确认发送失败且无对应失败记录时展示原因和恢复操作；有 `native.diagnostic` 也优先按错误码查文案，原始诊断只折叠一层；恢复动作读 `RunStanding`，目录中的 `target` 只用于导航。
- `useComposerUploads.ts` 同一次上传固定目标服务器，普通文件按服务端确认偏移分块、重试换上传 ID；进度只在附件芯片订阅，草稿只留元数据。首页任务和快速聊天共享草稿，直连模型发送前检查附件内联上限；成员新会话按 `composerDraft.ts#creationDraftKey` 隔离草稿、引用和回执，核对回执时去掉箭头占位符。
- `slashRouting.ts` 只把完整首个斜杠标记交给命令分发，无参查询的菜单、提交和定时发送共用一份归属判定；选区引用拼 Markdown 前先核对命令；目录未完整加载时保留本地写操作草稿，避免抢占尚未发现的同名技能。
- `toolView.ts#groupAdjacentToolRunEntries` 在调用执行中就按相邻 `mergeKey` 合并；回合结束后仍缺结果的调用单独保留「未完成」。
- `ComposerDock` 在排队区域说明消息等待新设置生效；等待期只提供队列编辑和移除，派发由服务端按当前生效设置恢复。
- 会话右栏和信息里的子 Agent 按最近一轮开始时间倒序，缺回合时间用父调用开始时间；折叠时仍显示所有运行中的子 Agent。
- 收到待操作原因后按会话终端能力或所在服务器给处理入口，由读者决定何时开终端；结构化审批仍在原卡片处理，模型直连失败的配置入口放在该分支失败行。
- 正文宽度手柄命中区贯穿正文高度；「双击恢复默认宽度」提示放在手柄侧面，与静止时居中的短线对齐。
- 展开会话中 Claude `Read` 图片时，`TimelineTools.tsx#ToolImage` 经原会话读当次工具返回的图片；子 Agent 转录沿用原会话图片来源，分享页用分享包图片。
- 同服务器调用交付消息在来源会话与 worktree 归属都确认后，正文相对文件链接、磁盘图片和交互预览以被调用会话 worktree 根为准；已报告分支但缺来源 worktree 时相对引用保持文字；产出 Diff 优先读记录变更的会话快照，工作区比较读文件所在 worktree 的 Git 状态。
- 工作台返回会话时，`TranscriptView.tsx#TranscriptView` 按本次访问的行 ID 与视口偏移恢复位置，从调用行离开时优先恢复该行；复用 `useTranscriptScroll.ts#useTranscriptScroll` 和分页定位，过程分组按已挂载行或虚拟位置定位。恢复目标继续作锚点直到用户接管滚动，避免延迟展开的过程块移动调用行；访问记录只存可序列化坐标。
- 同一调用的多次后台任务通知中只有最近一条能读启动行输出：`TimelineTools.tsx#TaskNotificationRow` 按 `blobRef` 重置已加载全文，较早通知展开显示它自己的内容。
- 调用行仅在页面可见且调用进行中或等待数据时轮询；`agentCalls.tsx#AgentCallsProvider` 对当前会话存 ETag，304 复用原列表，一条变化时其他调用行保留原对象。`agentToolName` 兼容无前缀裸工具名（如 Cursor `agent_call`/`agent_wait`），`parsedCallOutput` 同步解析 `data.content` 嵌套的 ACP 输出；带回终态结果的 `agent_wait` 单独成行展示回答首行并可分屏打开被调用会话。
- 过程块默认回合结束收起（可在 `viewPrefs.ts#setProcessFoldTiming` 切为发送下一条时收起）；进行中标题只显示「处理中」不重复计时，回合计时统一由末尾 `WorkingIndicator` 承担；界面规则见 `docs/design/system/surfaces.md` §1.4 与 `docs/design/DECISIONS.md`。
- 同一回合某条 `final_answer` 后还有非 `activity`/`task_notification`/未收件 steer 的后续工作时，`transcriptRows.ts#transcriptTurns` 把回合 `held`/`shown` 页脚移交到后续末尾，避免 `WorkingIndicator` 夹在回复和尾部过程块之间。
- 「等待本轮结束」「正在重试」取各会话自己的 `control.activeTurn.progress`，在前台转录末尾显示，两种进度都隐藏输出速度；重试原始诊断跟该行，主会话抑制重复浮动警告；断线清掉细进度，等新控制快照再显示；待操作与交互优先。
- 新建会话的 Agent 菜单打开时重读目标服务器 Agent 列表；即使无候选项或模型目录读取失败仍能打开并重新检测。
- 模型菜单和草稿 `@Agent` 菜单订阅提供商最新额度：菜单打开且页面可见时轮询，读取期间和失败时保留最近成功读数；模型弹窗不显示额度加载状态和刷新按钮。
- 真实浏览器回放验证入口为 `scripts/replay-transcript.ts`（页面 `apps/web/src/replay/ReplayView.tsx`），可录制并检测非动画位移。
- `sessionViewCache.ts#WarmSessionView` 随热切池保留子 Agent、作业、`linkedActivities`、实测行高与折叠状态；`useSessionTranscript.ts#useSessionTranscript` 结合车道 `toolSummaries` 与 `TurnOutlineV3.at` 维持窗口无关的活动去重与回合计时。
- `TranscriptRowView.tsx#TranscriptRowView` 对 `ToolRun` 维护不可变 `ToolRunSlice` 切片；已确认展开的末尾工具组以被动 `tool-run-confirmed` 标记在热恢复期间保持展开，合并吸收尾部时经 `absorbedTail` + `Collapse` `still` 同步落位。

## 排障

- Codex 回复里 `[文件](sandbox:/…)` 只剩文件名：查 `Markdown.tsx#urlTransform` 是否在默认协议过滤前提取了绝对路径；保留原始编码和行号，交 `MarkdownLink` 按会话项目打开。
- 图片全屏预览起飞前闪黑或中途关闭跳帧：查 `imageViewerMotion.ts#startViewerMotion`；能确定终点且有已解码图片才同时启动飞行与遮罩，限边缩略图在 100% 时只能提供比例；交接须等原图解码且 `ZoomPanImage` 按原图尺寸排版，反向退场从屏幕飞行副本取矩形。
- 静止运行会话频繁触发 Chrome `UpdateLayoutTree`：查 `TimelineBlocks.tsx` 运行指示是否仍复用 `apps/web/src/components/ui/controls.tsx` 的 `ShimmerText` 和 `StatusDot`，无限 CSS 动画会在循环边界前唤醒主线程；用 `pnpm perf:web run runningAnimations` 核对。
- 文件链接打开后停在第一行：先查链接目标或同名链接文字是否带行号，再查文件面板和分栏标签页是否把该行绑到本次预览返回路径；服务器把项目内绝对路径和唯一匹配短名统一成项目相对路径。
- 回合结束正文上跳：先看 `readingAnchor.ts#decideProcessFold`、`TurnProcess.tsx#TurnProcess`（`deferredFold`/`instantFold`）与 `useTranscriptScroll.ts#useTranscriptScroll`（`data-transcript-following` 是否同步），再用 `pnpm replay:transcript` 复现；若仅完整 `Workbench`（带顶栏且有 `empty:hidden` `FeedbackNotice`）出现，查 `readingAnchor.ts#captureReadingAnchor` 对非布局节点的二分跳过是否破坏单调性。
- 切草稿到正式回答视口跳动：查 `TranscriptView.tsx#TranscriptView` 的 `data-row-slot` 分配与 `readingAnchor.ts#readingAnchorTop` 的文本引用回退。
- 行内代码文件名点不开：看 `fileAccess.ts#codeFileMention` 字符集，文件名可含中文等非 ASCII，不能用 `\w`；移动端与 Mac 共用 `apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/FileAccess.kt` 同一条规则，两处一起改。
- 相对路径 Markdown 链接点开跳新标签页报 404：查 `Markdown.tsx#MarkdownLink` 是否把 `!files?.open` 合并进外链分支，以及宿主是否传了 `onOpenPath` 且 `apps/web/src/app/panels/useSidebarViews.ts` 允许对应项目的 `files` 视图。
- 折叠工具/过程块后底部露白或回弹：确认转录区末尾无撑高节点，再查 `useTranscriptScroll.ts#useTranscriptScroll` 的 `hold` 生命周期与 `Collapse` 结束收拢状态。
- 切到终端或其他视图再切回，草稿重复或已删内容复活：`Composer` 的 `restoreDraft` 与 `quote` 是一次性指令，由 `useComposerDraftSync.ts` 按对象实例去重并在消费后经 `onRestoreDraftConsumed`/`onQuoteConsumed` 清掉宿主状态，避免重挂时重复回放。
