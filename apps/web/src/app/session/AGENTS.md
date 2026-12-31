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

- `TranscriptView.tsx#TranscriptView`：时间线容器、虚拟窗口化、选区冻结与行渲染；新行展示去 `Timeline*.tsx`，不往主容器塞业务分支。
- `useTranscriptScroll.ts#useTranscriptScroll`：转录区唯一滚动所有者、跟底与披露切换时的锚点保持。
- `readingAnchor.ts#readingAnchorTop`：锚点捕获/恢复、跨文件 DOM 契约 `TRANSCRIPT_ATTR` 与折叠策略 `decideProcessFold`。
- `TurnProcess.tsx#TurnProcess`：过程组折叠与推迟收起调度。
- `useSessionSync.ts#useSessionSync`：接入同步引擎，提供时间线、状态与大纲。
- `nativeRunCommands.ts#useNativeRunCommands`：发送、插话、重试与 outbox 恢复，新运行动作落于此。
- `Composer.tsx#Composer`：输入框、草稿持久化、附件与提交意图。

## 不变量

- 滚动容器固定禁用原生锚定（`[overflow-anchor:none]`，`TranscriptView.tsx#TranscriptView`）；`useTranscriptScroll.ts#useTranscriptScroll` 是唯一滚动所有者，非虚拟列表行禁用 `content-visibility: auto`。
- 自动收起过程块必须 render 期同步算出状态，经 `apps/web/src/components/ui/collapse.tsx#Collapse` 的 `still` 在同一 commit 落位，禁止拆到 `useEffect` 产生首帧跳动。
- `TurnProcess.tsx#TurnProcess`、锚点逻辑、`TurnRail.tsx` 与滚动容器共享 `readingAnchor.ts#TRANSCRIPT_ATTR` 和 `apps/web/src/components/ui/collapse.tsx#COLLAPSE_STATE_ATTR`，不手写 `data-*`；消息行统一挂 `[data-transcript-rows]`，与 `FeedbackNotice`、`PageProbe`、交互卡隔离。
- 禁止用末尾 spacer 保旧 `scrollTop`：锚点上方折叠同步减小锚点目标与可滚底边；锚点下方近末尾的折叠（`ToolRun` 收）直接钳到新底部，防露白或阻断跟底。
- 离底且过程块底边在视口底上方（`!following`）时走 `readingAnchor.ts#decideProcessFold` 的 `defer`，待恢复跟底（`data-transcript-following="true"`）或过程块落出视口（`boxTop >= viewBottom`）后释放。
- 折叠触顶（目标 <0）时 `readingAnchor.ts#readingAnchorTop` 钳到 `0`，不回退锚定折叠中的标题；流式草稿被正式行替换凭 `data-row-slot` 保锚点连续；`captureReadingAnchor` 二分跳过未布局节点，空结果线性回退。
- 选中文字时 `TranscriptView.tsx#TranscriptView` 冻结 `rowTurns` 重分组，避免流式工具/状态卸载选中正文。
- 草稿内 `@` 引用按写入时名字匹配（`agentMentions.tsx#referenceLabel`），不按当前名字：名字随最近列 Agent 的服务器变化而正文不变。
- `agentMentions.tsx#ComposerMentionLayer` 在 textarea 挂 ref 前布局，按回调 ref 存 state 的元素测量；`@Agent` 箭头跟随末尾占位符，跨行整段宽度会让箭头越界。

## 外部行为

- 朗读只取回答菜单对应的正文。只有内置语音输出插件可以协商服务器合成，首次查询不发正文。停用插件时移除该项并停止播放。

- 每个分栏订阅所属服务器和会话的收藏，关闭最后一个读者才释放。
- 长会话的侧列大纲沿用 `useListWindow`，按完整轮次编号定位。正文按总高度决定是否窗口化，选中时固定模式，视口增高或行高修正后检查跟底区域。
- 大纲、产出和实时速度随正文逐帧发布。每个运行只保留这一帧内最后的速度，随后到达的运行快照可覆盖同一运行的速度。切换会话后丢弃旧订阅的待发布数据。
- 输入框高亮和顶部引用共用行内匹配，同名引用按对象区分。完整行已撑满输入框，或粘贴和编辑时原生输入框已确认超出高度上限，就跳过镜像测量。缩短内容时仍用镜像复测。

- 回合导航按大纲、用户行和运行更新，旧消息缺键用完整时间线推断。
- 成员会话和普通会话都按会话 ID 路由到所属服务器。当前入口和创建来源可以不同。

- 普通提及保留原调用与聊天室路由；选定协作方式后由 `composerCollaboration.ts` 单独提交，原消息不重发。运行从来源会话读取，按创建时间锚到下一条用户消息，无后续消息时放转录末尾。
- `Timeline.tsx#UserMessage` 常显群聊 `senderName`。发送失败无记录时显示原因和恢复操作，优先按错误码取文案，原始诊断折叠一层。恢复读 `RunStanding`，`target` 只用于导航。
- `useComposerUploads.ts` 同次上传固定目标服务器，普通文件按服务端偏移分块、重试换上传 ID；进度只在附件芯片订阅，草稿只留元数据。首页任务与快速聊天共享草稿，直连模型发送前查附件内联上限；成员新会话按 `composerDraft.ts#creationDraftKey` 隔离草稿/引用/回执，核对回执去掉箭头占位符。
- `ComposerPickers.tsx#ContextActions` 与上下文查询共用压缩操作。自动压缩入口只认驱动声明的内置命令，阈值以 CLI 回执为准。
- `slashRouting.ts` 只把完整首个斜杠标记交命令分发，无参查询菜单、提交和定时发送共用一份归属判定；选区引用拼 Markdown 前先核对命令；目录未完整加载时保留本地写操作草稿。
- `toolView.ts#groupAdjacentToolRunEntries` 执行中就按相邻 `mergeKey` 合并；回合结束仍缺结果的调用单独保留「未完成」。
- `ComposerDock` 在排队区说明消息等待新设置生效；等待期只可编辑/移除队列，派发由服务端按生效设置恢复。
- 右栏和信息里的子 Agent 按最近一轮开始时间倒序，缺时间用父调用开始时间；折叠时仍显示所有运行中子 Agent。
- 待操作原因按会话终端能力或所在服务器给处理入口，由读者决定何时开终端；结构化审批仍在原卡片，模型直连失败的配置入口在该分支失败行。
- 正文宽度手柄命中区贯穿正文高度；「双击恢复默认宽度」提示在手柄侧面与静止居中短线对齐。
- 展开具有 `member-memory-read` 回执的 `member_memory` 工具结果时，可查看当前成员记忆。按工具事件的会话归属和项目定位，打开时重新读取主题和来源。
- 展开会话中 Claude `Read` 图片时，`TimelineTools.tsx#ToolImage` 经原会话读当次工具返回图；子 Agent 转录沿用原会话图片来源，分享页用分享包图片。
- 同服务器调用交付消息在来源会话与 worktree 归属都确认后，相对文件链接、磁盘图片和交互预览以被调用会话 worktree 根为准；缺来源 worktree 时相对引用保持文字；Diff 优先读记录变更的会话快照，工作区比较读文件所在 worktree 的 Git 状态。
- 工作台返回会话时 `TranscriptView.tsx#TranscriptView` 按本次访问的行 ID 与视口偏移恢复，从调用行离开优先恢复该行；复用 `useTranscriptScroll.ts#useTranscriptScroll` 与分页定位，过程分组按已挂载行或虚拟位置定位。恢复目标持续作锚点直到用户接管滚动；访问记录只存可序列化坐标。
- 同一调用多次后台任务通知只有最近一条能读启动行输出：`TimelineTools.tsx#TaskNotificationRow` 按 `blobRef` 重置已加载全文，较早通知展开显示自己的内容。
- 调用行仅页面可见且调用进行中/等数据时轮询；`agentCalls.tsx#AgentCallsProvider` 对当前会话存 ETag，304 复用，一条变化时其他行保留原对象。`agentToolName` 兼容无前缀裸名（如 Cursor `agent_call`/`agent_wait`），`parsedCallOutput` 同步解析 `data.content` 嵌套 ACP 输出；带回终态的 `agent_wait` 单独成行展示首行并可分屏打开被调用会话。
- 过程组运行时，一条斜向亮带扫过固定的九点阵。条目和外层行的间距在 `transcriptRows.ts` 按相邻内容决定；调整时核对展开、折叠和同回合最终回答的位置。
- Agent 调用展开只留一个箭头，正文用浅底保留请求、回复、进展与操作。
- 过程块默认回合结束收起（可由 `viewPrefs.ts#setProcessFoldTiming` 切为发送下一条时收起）；进行中标题只显示「处理中」，回合计时统一由末尾 `WorkingIndicator` 承担；界面规则见 `docs/design/system/surfaces.md` §1.4 与 `docs/design/DECISIONS.md`。
- 同一回合某条 `final_answer` 后还有非 `activity`/`task_notification`/未收件 steer 的后续工作时，`transcriptRows.ts#transcriptTurns` 把回合 `held`/`shown` 页脚移交后续末尾，避免 `WorkingIndicator` 夹在回复与尾部过程块间。
- 「等待本轮结束」「正在重试」取各会话自己的 `control.activeTurn.progress` 显示在前台转录末尾，都隐藏输出速度；重试诊断跟该行，主会话抑制重复浮动警告；断线清细进度，等新快照再显示。
- 新建会话的 Agent 菜单打开时重读目标服务器 Agent 列表；无候选或目录读取失败仍能打开并重新检测。
- 模型菜单和草稿 `@Agent` 菜单订阅提供商额度：打开且可见时轮询，读取中/失败保留最近成功读数；模型弹窗不显示额度加载态和刷新按钮。
- 真实浏览器回放入口 `scripts/replay-transcript.ts`（页面 `apps/web/src/replay/ReplayView.tsx`），可录制并检测非动画位移。
- `sessionViewCache.ts#WarmSessionView` 随热切池保留子 Agent、作业、`linkedActivities`、实测行高与折叠状态；`useSessionTranscript.ts#useSessionTranscript` 结合车道 `toolSummaries` 与 `TurnOutlineV3.at` 维持窗口无关的活动去重与计时。
- `TranscriptRowView.tsx#TranscriptRowView` 对 `ToolRun` 维护不可变 `ToolRunSlice`；已确认展开的末尾工具组以被动 `tool-run-confirmed` 在热恢复期间保持展开，合并吸收尾部经 `absorbedTail` + `Collapse` `still` 同步落位。

## 排障

- Codex 回复 `[文件](sandbox:/…)` 只剩文件名：查 `Markdown.tsx#urlTransform` 是否在默认协议过滤前提取绝对路径；保留原始编码行号，交 `MarkdownLink` 按项目打开。
- 图片全屏起飞闪黑或关闭跳帧：查 `imageViewerMotion.ts#startViewerMotion`；能定终点且有已解码图才同时启动飞行与遮罩，限边缩略图 100% 时只能给比例；交接须等原图解码且 `ZoomPanImage` 按原图尺寸排版，反向退场从屏幕飞行副本取矩形。
- 静止运行会话频繁触发 Chrome `UpdateLayoutTree`：查 `TimelineBlocks.tsx` 运行指示是否复用 `apps/web/src/components/ui/controls.tsx` 的 `ShimmerText`/`StatusDot`，无限 CSS 动画在循环边界唤醒主线程；用 `pnpm perf:web run runningAnimations` 核对。
- 文件链接打开停在第一行：查链接目标/同名链接是否带行号，再查文件面板和分栏标签是否把该行绑到本次预览返回路径；服务器把项目内绝对路径和唯一匹配短名统一成项目相对路径。
- 回合结束正文上跳：先看 `readingAnchor.ts#decideProcessFold`、`TurnProcess.tsx#TurnProcess`（`deferredFold`/`instantFold`）、`useTranscriptScroll.ts#useTranscriptScroll`（`data-transcript-following` 是否同步），再 `pnpm replay:transcript` 复现；若仅完整 `Workbench`（带顶栏且有 `empty:hidden` `FeedbackNotice`）出现，查 `readingAnchor.ts#captureReadingAnchor` 二分跳过是否破坏单调性。
- 切草稿到正式回答视口跳动：查 `TranscriptView.tsx#TranscriptView` 的 `data-row-slot` 分配与 `readingAnchor.ts#readingAnchorTop` 文本回退。
- 行内代码文件名点不开：看 `fileAccess.ts#codeFileMention` 字符集，文件名可含中文等非 ASCII，不能用 `\w`；移动端与 Mac 共用 `apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/FileAccess.kt`，两处一起改。
- 相对路径 Markdown 链接跳新标签页 404：查 `Markdown.tsx#MarkdownLink` 是否把 `!files?.open` 并入外链分支，宿主是否传 `onOpenPath` 且 `apps/web/src/app/panels/useSidebarViews.ts` 允许该项目的 `files` 视图。
- 折叠工具/过程块后底部露白或回弹：确认转录末尾无撑高节点，再查 `useTranscriptScroll.ts#useTranscriptScroll` 的 `hold` 生命周期与 `Collapse` 收拢状态。
- 切终端或其他视图再切回，草稿重复/已删复活：`Composer` 的 `restoreDraft`/`quote` 是一次性指令，由 `useComposerDraftSync.ts` 按对象实例去重并在消费后经 `onRestoreDraftConsumed`/`onQuoteConsumed` 清宿主状态。
