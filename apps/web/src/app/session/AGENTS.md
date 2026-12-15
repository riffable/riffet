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

- `TranscriptView.tsx#TranscriptView`：时间线容器、虚拟窗口化、选区冻结与行渲染（新增行展示去 `Timeline*.tsx`，不往主容器塞业务分支）。
- `useTranscriptScroll.ts#useTranscriptScroll`：转录区唯一滚动所有者、跟底状态与披露切换期间的锚点保持。
- `readingAnchor.ts#readingAnchorTop`：阅读锚点捕获/恢复、跨文件 DOM 契约 `TRANSCRIPT_ATTR` 与过程折叠策略 `decideProcessFold`。
- `TurnProcess.tsx#TurnProcess`：回合过程组折叠与推迟收起调度。
- `useSessionSync.ts#useSessionSync`：接入同步引擎并向视图提供时间线、状态与大纲。
- `nativeRunCommands.ts#useNativeRunCommands`：发送、插话、重试与 outbox 恢复命令（新增运行动作落于此）。
- `Composer.tsx#Composer`：输入框、草稿持久化、附件与提交意图。

## 不变量

- 滚动容器固定禁用浏览器原生锚定（`[overflow-anchor:none]`，`TranscriptView.tsx#TranscriptView`），`useTranscriptScroll.ts#useTranscriptScroll` 是唯一滚动所有者，不在非虚拟列表行上使用 `content-visibility: auto`。
- 自动收起过程块必须在 render 期同步算出状态并通过 `apps/web/src/components/ui/collapse.tsx#Collapse` 的 `still` 在同一 commit 落位，禁止拆到 `useEffect` 产生首帧跳动。
- `TurnProcess.tsx#TurnProcess`、锚定逻辑、`TurnRail.tsx` 与滚动容器共享 `readingAnchor.ts#TRANSCRIPT_ATTR` 与 `apps/web/src/components/ui/collapse.tsx#COLLAPSE_STATE_ATTR`，不各自手写 `data-*` 选择器；消息行统一挂在独立的 `[data-transcript-rows]` 容器内，与头尾 `FeedbackNotice`、`PageProbe` 和交互卡隔离。
- 禁止在转录区末尾用临时空白撑垫（spacer）保住旧 `scrollTop`：锚点上方的折叠会同步减小锚点目标与可滚底边（无需撑垫），锚点下方靠近末尾的折叠（如 `ToolRun` 自动收起或手动折叠）直接钳位到新底部，避免在末尾露出空白或阻断重新跟底。
- 读者离底阅读过程块下方或同屏正文时（`!following` 且过程块底边在视口底边上方），无论上方 `scrollTop` 余量多少都走 `readingAnchor.ts#decideProcessFold` 的 `defer` 推迟收起，待恢复跟底（`data-transcript-following="true"`）或滚离使过程块落到视口下方（`boxTop >= viewBottom`）后再释放收起。
- 过程块折叠触顶（目标值 < 0）时 `readingAnchor.ts#readingAnchorTop` 钳位到 `0`，不回退锚定到折叠中的过程块标题；流式草稿被正式行替换时凭 `data-row-slot` 保持锚点连续；`captureReadingAnchor` 二分查找跳过未参与布局的节点并在异常命中空结果时线性回退。
- 读者在转录区内选中文字时由 `TranscriptView.tsx#TranscriptView` 冻结 `rowTurns` 重分组，避免流式工具/状态把选中正文卸载。
- 草稿里的行内 `@` 引用按写入正文时存下的名字匹配（`agentMentions.tsx#referenceLabel`），不按 Agent 当前的名字：名字来自最近一次列出 Agent 的服务器，会在草稿之下变化，而正文不会。
- 输入框高亮层（`agentMentions.tsx#ComposerMentionLayer`）排在 textarea 之前，按 textarea 元素本身（`Composer.tsx#Composer` 的回调 ref 存成 state）测量，不读 ref：它的 layout effect 先于 textarea 挂 ref 执行，草稿一挂载就带标记时（切回会话）读 ref 只会拿到 `null`，之后不再测量。

## 外部行为
- `Timeline.tsx#UserMessage` 在确认发送失败且没有对应失败记录时展示原因和恢复操作。有 `native.diagnostic` 时也要优先按错误码查文案，原始诊断只折叠一层。恢复动作读 `RunStanding`，目录中的 `target` 只用于导航。
- `useComposerUploads.ts` 在同一次上传中固定目标服务器，普通文件按服务端确认的偏移分块上传，重试换上传 ID。进度只在附件芯片订阅，草稿只保留元数据。首页任务和快速聊天共享草稿，切到直连模型发送前还要检查已有附件是否超出内联上限。
- `slashRouting.ts` 只将完整的首个斜杠标记交给命令分发。无参查询的菜单、提交和定时发送共用一份归属判定。选区引用拼成 Markdown 前先核对命令，避免误发为普通消息。目录未完整加载时保留本地写操作的草稿，避免抢占尚未发现的同名技能。
- `toolView.ts#groupAdjacentToolRunEntries` 在调用执行中就按相邻的 `mergeKey` 合并。回合结束后，仍缺结果的调用单独保留「未完成」。
- `ComposerDock` 在排队区域说明消息等待新设置生效；等待期间只提供队列编辑和移除，派发由服务端按当前生效设置恢复。
- 会话右栏和会话信息里的子 Agent 按最近一轮开始时间倒序排列，缺少回合时间时用父调用的开始时间。折叠时仍显示所有运行中的子 Agent。
- 收到 Agent 的待操作原因后，按会话的终端能力或所在服务器给出处理入口。由读者决定何时打开终端。结构化审批仍在原有卡片处理，模型直连失败的配置入口放在该分支的失败行。
- 正文宽度手柄的命中区贯穿正文高度。「双击恢复默认宽度」的提示放在手柄侧面，与静止时居中的短线对齐。
- 展开会话中的 Claude `Read` 图片时，`TimelineTools.tsx#ToolImage` 通过原会话读取当次工具返回的图片。子 Agent 转录沿用原会话的图片来源，分享页使用分享包中的图片。
- 同服务器的调用交付消息在来源会话与 worktree 归属都已确认时，正文相对文件链接、磁盘图片和交互预览都以被调用会话的 worktree 根为准。已报告分支但缺少来源 worktree 时，相对引用保持为文字。产出 Diff 优先读记录变更的会话快照，工作区比较读取文件所在 worktree 的 Git 状态。

- 工作台返回会话时，`TranscriptView.tsx#TranscriptView` 按本次访问的行 ID 和视口偏移恢复阅读位置，从调用行离开时优先恢复那一行。复用 `useTranscriptScroll.ts#useTranscriptScroll` 和已有的分页定位。过程分组可按已挂载的行或虚拟列表位置定位。恢复后的目标继续作为阅读锚点，直到用户接管滚动，避免延迟展开的过程块移动调用行。访问记录只保留可序列化的坐标。

- 同一调用的多次后台任务通知中，只有最近一条能读取启动行上的输出。`TimelineTools.tsx#TaskNotificationRow` 按 `blobRef` 重置已加载的全文，较早通知展开时显示它自己的内容。
- 调用行仅在页面可见且调用进行中或等待数据时轮询。 `agentCalls.tsx#AgentCallsProvider` 对当前会话保存 ETag，收到 304 时复用原列表。一条调用变化时，其他调用行保留原对象。`agentToolName` 兼容无前缀的裸工具名（如 Cursor 的 `agent_call`、`agent_wait`），`parsedCallOutput` 同步解析嵌套在 `data.content` 的 ACP 工具输出；带回终态结果的 `agent_wait` 单独成行展示回答首行并可分屏打开被调用会话。
- 过程块默认在回合结束收起（用户可在 `viewPrefs.ts#setProcessFoldTiming` 切换为发送下一条时收起）；进行中的过程块标题只显示「处理中」不重复计时，回合计时统一由末尾 `WorkingIndicator` 承担；界面规则见 `docs/design/system/surfaces.md` §1.4 与 `docs/design/DECISIONS.md`。
- 同一回合内若某条 `final_answer` 之后还有非 `activity` / 非 `task_notification` / 非未收件 steer 的后续工作，`transcriptRows.ts#transcriptTurns` 将回合的 `held`/`shown` 页脚归属移交到后续工作末尾，避免 `WorkingIndicator` 夹在中间回复和尾部过程块之间。
- 「等待本轮结束」和「正在重试」取各会话自己的 `control.activeTurn.progress`，在前台转录末尾显示，两种进度都隐藏输出速度。重试的原始诊断跟随该行，主会话抑制重复的浮动警告。断线清掉细进度，等新连接的控制快照再显示。待操作与交互优先显示。
- 新建会话的 Agent 菜单打开时重新读取目标服务器的 Agent 列表；即使没有候选项或当前模型目录读取失败，仍能打开并重新检测。
- 模型菜单和草稿里的 `@Agent` 菜单订阅提供商最新额度。菜单打开且页面可见时轮询，读取期间和失败时保留最近一次成功的读数。模型弹窗不显示额度加载状态和刷新按钮。
- 真实浏览器回放验证入口为 `scripts/replay-transcript.ts`（页面 `apps/web/src/replay/ReplayView.tsx`），可录制并检测非动画位移。

## 排障

- Codex 回复里的 `[文件](sandbox:/…)` 只剩文件名时，检查 `Markdown.tsx#urlTransform` 是否在默认协议过滤前提取了绝对文件路径。保留原始编码和行号，交给 `MarkdownLink` 按会话项目打开。
- 图片全屏预览在起飞前闪黑或中途关闭跳帧时，检查 `imageViewerMotion.ts#startViewerMotion`。能确定终点并有已解码的图片时才同时启动飞行与遮罩；限边缩略图在 100% 时只能提供比例。交接须等原图解码且 `ZoomPanImage` 已按原图尺寸排版，反向退场从屏幕上的飞行副本取矩形。

- 静止的运行会话频繁触发 Chrome `UpdateLayoutTree`：检查 `TimelineBlocks.tsx` 的运行指示是否仍复用 `apps/web/src/components/ui/controls.tsx` 的 `ShimmerText` 和 `StatusDot`。无限 CSS 动画会在循环边界前唤醒主线程。用 `pnpm perf:web run runningAnimations` 核对。

- 文件链接打开后停在第一行：先查链接目标或同名链接文字是否带行号，再查文件面板和分栏标签页是否把该行绑定到了本次预览返回的路径。服务器会把项目内的绝对路径和唯一匹配的短名统一成项目相对路径。

- 回合结束正文上跳：先看 `readingAnchor.ts#decideProcessFold`、`TurnProcess.tsx#TurnProcess`（`deferredFold` / `instantFold`）与 `useTranscriptScroll.ts#useTranscriptScroll`（`data-transcript-following` 是否同步），再用 `pnpm replay:transcript` 复现；若仅在完整 `Workbench`（带顶栏且有 `empty:hidden` `FeedbackNotice` 子节点）出现，检查 `readingAnchor.ts#captureReadingAnchor` 对非布局节点的二分跳过是否破坏单调性。
- 切换草稿到正式回答时视口跳动：检查 `TranscriptView.tsx#TranscriptView` 的 `data-row-slot` 分配与 `readingAnchor.ts#readingAnchorTop` 的文本引用回退。
- 正文里的行内代码文件名点不开：看 `fileAccess.ts#codeFileMention` 的字符集，文件名可能含中文等非 ASCII 字符，不能用 `\w`；移动端与 Mac 共用 `apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/FileAccess.kt` 的同一条规则，两处一起改。
- 正文里的相对路径 Markdown 链接点开跳新标签页报 404：检查 `Markdown.tsx#MarkdownLink` 是否把 `!files?.open` 合并进外链分支，以及宿主是否给会话传了 `onOpenPath` 且 `apps/web/src/app/panels/useSidebarViews.ts` 允许对应项目的 `files` 视图。
- 折叠某工具或过程块后底部露出空白或回弹：确认转录区末尾未被任何撑高节点占位，再检查 `useTranscriptScroll.ts#useTranscriptScroll` 的 `hold` 生命周期与 `Collapse` 结束收拢状态。
- 切到终端或其他视图再切回会话页时输入框草稿重复或已删内容复活：`Composer` 的 `restoreDraft` 与 `quote` 是一次性指令，由 `useComposerDraftSync.ts` 按对象实例去重并在消费后通过 `onRestoreDraftConsumed` / `onQuoteConsumed` 清掉宿主状态，避免重挂 `Composer` 时重复回放。
