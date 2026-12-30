---
module: macos
verify:
  - pnpm check:design
  - pnpm check:perf
  - pnpm gen:shortcuts:check
  - pnpm gen:mac-icons:check
---

## 职责

Mac 原生客户端的其余部分：窗口与各功能页（侧栏、会话、输入框、检查器、画布、设置等）、本机服务托管、主题与控件、系统集成。工作台状态在 `App/`，转录列表在 `Features/Transcript/`，两者各有模块文档。

## 入口

- 新增本机服务托管或重启处理 → `Server/ServerHost.swift#ServerHost`。
- 新增对 Kotlin `StateFlow` 的订阅 → `Bridge/Flows.swift#FlowSubscriptions`，不在视图里直接收集。
- 新增 RiffetKit 尚无方法的服务端 JSON 调用 → `Services/ServerJSON.swift#ServerJSON`；有方法的走 `:client`，不在 Swift 里另写请求。
- 新增颜色、字体角色或控件 → `Theme/Theme.swift#Palette`、`Theme/Theme.swift#RiffetFont`，业务视图只取这些值。
- 新增快捷键 → `Services/ShortcutStore.swift#ShortcutStore`，定义来自 `pnpm gen:shortcuts` 生成的 `Services/Shortcuts.generated.swift`。
- 新增插件命令或视图 → `Services/PluginsStore.swift#PluginsStore`，不在功能页里自己拉插件清单。
- 新增设置页 → `Features/Settings/SettingsView.swift#SettingsView`；M 类内容放 Web 入口，不做原生页。

## 不变量

- 本机服务的托管者同一时刻只有一个：`ServerManager` 的三种来源（App 内 LaunchAgent、登录服务、终端启动的守护进程）争用同一个 `server.lock`，只能显式切换，不能并存。
- Kotlin 流的订阅由 `FlowSubscriptions` 统一持有并一起取消；流元素只表示变化，应用的永远是 `flow.value`，迟到元素不得写回旧值。
- 业务逻辑、排序、重试与时间线投影留在服务端或 `:client`，Swift 只做状态镜像与展示。
- `*.generated.swift` 不手改，改生成脚本后重新生成。
- 主线程上不做磁盘与进程等待；长期子进程和观察者要有所有者与回收点。

## 外部行为

- 从回答的「更多」菜单朗读该条回答。入口插件选定本机语音或服务器合成，使用同一音色读完全文。听写、离开会话、停用插件或断线会停止。见 `Features/Conversation/AppleReplySpeech.swift#AppleReplySpeech`。

- 手机屏幕在当前连接解出首帧后才显示绿色状态和延迟。

- 会话内编辑工作流时，WebHandoff 在会话所属服务器打开 `/collaborations` 并保留项目。
- 活动页和统计页用同一个看板列宽。活动页的分组表单只排卡片，由页面负责居中、留白和滚动。

- 系统支持的音视频由 `MediaFilePreview` 播放，其余格式沿用文档预览。与 iPhone 共用 `AuthenticatedMediaLoader`，每次读取都经 `ProjectDownloads.authorized` 取原文件。只在创建可见的视频播放器时自动播放。视图更新和媒体就绪回调都不能恢复用户已暂停的播放。

- 页头、侧栏、设置、扩展和文件面板的搜索框共用 `RiffetSearchField`。清除内容后焦点留在输入框，侧栏由原来的焦点桥接处理 Esc 和输入法组词。图标按钮最小点击区为 24 pt。

- 侧栏的团队、会话和项目共用 `CustomSectionTitle`，由 `topSection` 统一留外边距。栏目标题和日期标题按文字对齐。AppKit 用 `frame(forAlignmentRect:)` 换算字段外框。悬浮面板的把手和页签共用 `InspectorMetrics.headerHeight`，单独增加把手高度会重复占位。

- 侧栏顶部在 SwiftUI 内按内容量一次高度，宿主靠上对齐。再用 fittingSize 改行高会让标题在展开时跳半个高度差。
- 悬浮面板移动时跟随窗口坐标里的指针，松手才吸附并保存位置。缩放热区跨在边线上，不能占掉顶部把手。排查落点时对照 `Features/Inspector/FloatingPanel.swift#FloatBox` 和 `FloatMoveOffset`。
- 悬浮面板贴顶时，WindowServer 会先于 SwiftUI 拖动窗口。检查 `WindowTitleBarBinder` 的 `isMovable` 和 `WindowDragArea`。验证要经过系统鼠标事件，同时量面板和主窗口的位移，`NSApp.sendEvent` 会绕过这一步。
- 内联提问的数字键提示跟随标题焦点。编辑「其他」时只显示输入框的焦点，数字写进回答。见 `Features/Conversation/InteractionCard.swift#InteractionCardView`。
- 文件历史的撤销预览按本次请求隔离，差异视图呈现后才能确认（`Features/Inspector/ProjectFileHistory.swift#FileRevisionUndoSheet`）。
- 经 SKIE 使用 `apps/mobile/client` 导出的 `RiffetKit.framework`。
- 本机服务由 App 内 LaunchAgent、`riffet service install` 或 `riffet start` 之一托管，状态来自服务器健康检查与守护进程记录。
- 界面默认用 SF Symbols，可选 Riffet（`web`，来自 Lucide）。旧 `lucide` 选择沿用 Riffet，其他已移除的图标包跟随默认。

- Canvas 的阻塞原因在输入面板打开时随输入框显示，关闭时留在页脚，同一时刻只有一个入口。停止结果未确认时，按会话、Run 或原生回合隐藏目标卡片的停止标记，阻塞清除后恢复。

## 排障

- Mac 的 `ServerJSON.failure` 复用共享层 `httpFailure`，会话操作用 `OperationFailure` 分开摘要和脱敏详情。iPhone 也编译 `Bridge/Flows.swift`，引用 ServerJSON 要限定在 `#if os(macOS)` 内。
- 普通行用 AppKit，成员行和标签用 SwiftUI。修改会话任务操作时核对两套入口和会话「更多」，统一从 `SessionTaskMenu` 取右键目标。

- 互联转发会过滤重定向地址。远端 HTML 报告由 `HtmlSitePreview` 读取正文和相对图片，勿把设备凭据交给网页。
- 图片准备阶段也要阻止提交，检查 `ComposerModel.preparing`。取回队列消息复用草稿合并，包含取回期间新增的输入。
- 文件冲突后普通保存和 ⌘S 都要停用。只有「覆盖保存」携带用户已看到冲突的磁盘版本。
- 互联服务器的附件能显示名称和大小，点开却报 404 时，检查元数据、缩略图、原图、预览和下载是否都经 `Services/Downloads.swift#ProjectDownloads.attachment` 选服务器。重启后用会话的项目定位旧附件。
- 菜单栏面板从 `InboxSnapshot` 选择可操作项，分组和空态只看实际显示的内容。待验收按会话展开，留在完整收件箱；不要连带改动 Dock 角标或通知。

- 插件面板激活后一直加载，检查 `PluginViewActivation` 的任务标识。目录刷新只改了状态说明或配置时，激活仍可完成，但不能覆盖新目录。
- 插件介绍里缺少工作室入口时，检查 `Features/Plugins/PluginsPage.swift` 是否读取 `webMainViews`。服务端会从 Mac 的 `declared.views` 过滤掉仅在 Web 提供的主视图。回答菜单中的命令需要消息上下文，只在回答上执行。
- 开关插件时整页变暗，检查卡片是否误用了全页 `busy`。启停进度由 `PluginManagementStore.switching` 按插件记录。介绍页加载 README 不依赖可选的功能入口。
- 插件更新后应留在原列表。排查授权与详情切换时，检查当前源、已选版本和连接。详情正文随父窗口压缩，避免用上一个授权窗的高度固定正文。
- 悬停时崩溃，系统日志里 `TipPanel` 反复更新约束，先查 `Theme/Tooltip.swift#TipCenter`。提示窗口由 `show` 测量并设置大小，手动定尺寸的浮层统一用 `NSPanel.installManuallySizedContent` 让 SwiftUI 跟随容器，直接作为窗口根视图会触发重复调整。
- 重启服务器被拒或一直等待：看 `Server/ServerHost.swift#RestartBlocker` 列出的阻塞项，对应服务端有未结束的回合或任务。
- 开关或服务状态在界面里回到旧值：先查对应订阅是否经 `FlowSubscriptions`，直接读流会让迟到元素覆盖新值。
- 快捷键或图标与源数据不一致：运行 `pnpm gen:shortcuts` 或 `pnpm gen:mac-icons`。
