---
module: mobile.ios
verify:
  - pnpm check:design
  - pnpm check:perf
  - pnpm check:a11y
---

## 职责

iPhone 原生客户端：SwiftUI 与 UIKit 界面、系统集成（通知、推送、小组件、快捷指令、Bonjour、配对扫描）与 Swift 侧状态镜像。业务逻辑来自 `RiffetKit`（`:client`）。

## 入口

- 应用状态与命令 → `Riffet/App/Workbench.swift#Workbench`，连接与切服 → `Riffet/App/AppModel.swift#AppModel`。
- 快捷指令 → `Riffet/App/RiffetApp.swift#RiffetShortcuts`。
- 页面类型与控件 → `Riffet/Design/RiffetPages.swift`、`Riffet/Design/RiffetControls.swift`、`Riffet/Design/RiffetGroups.swift`，功能页放 `Riffet/Features/`。
- 系统能力适配在 `Riffet/Platform/` 单独建文件。
- 小组件与实时活动 → `RiffetWidgets/`。

## 不变量

- `Workbench` 只镜像 `SessionStore` 的状态；排序、投影、重试与命令 ID 留在 Kotlin，Swift 不重算。
- 一个 `Workbench` 绑定一个服务器的 `api`，挂起的操作不得用到另一台服务器。
- 用户可见字符串用 `bundle: .riffet`；导航标题与搜索提示用 `String`，应用内切换语言才能生效。
- 取值只用 `Riffet/Theme/` 与 `Riffet/Design/` 的变量，工程由 XcodeGen 的 `project.yml` 生成，不手改 `.xcodeproj` 的目标设置。

## 外部行为

- 音视频与 Mac 共用 `AuthenticatedMediaLoader`，iPhone 单独校验配对证书。

- 续读只认主会话 turn 起点，失败或拖动即取消。

- 工作流面板固定运行和版本。人工决定按尝试提交，轮询不能覆盖操作回执。任务撤销只确认原服务器的整组预览。

- 插件中心和设置里的插件目录共用 `PluginServer.phoneEntry`，主视图优先，`allowManagement` 只控制无可用页面时的管理入口。机器人和设备授权由宿主展示，只有插件提供页面或通用字段时才加载表单。编辑器等本次保存成功后再关闭或清空。
- 会话页待处理计数与审批行的服务器范围一致。
- Git 检查器的 File History 读取项目所属服务器上的保存版本，缺少快照的差异只显示提示。
- 忘掉一条记忆时，确认框绑定成员 ID 和文件名。切换成员后，之前的读取和删除回执不能改动当前列表。
- 输入框发送压缩命令时使用共享路由返回的文本，成功后按原文和版本清理草稿。
- 会话页顶部和输入框上方共用一条提示。多项并存时，详情里的操作跟随当前状态，不能复用过期的 `control.blockage`。破坏性出路先确认，动作由 `SessionStore` 核对目标和版本。
- 确认发送失败且转录中没有对应的失败记录时，消息下面直接显示原因，原始错误可展开复制。创建请求按草稿、项目和目标服务器恢复。结果未知时重试沿用原请求；找不到原请求时保留草稿，避免重复创建。
- 最低 iOS 18.0；设备令牌存 Keychain，只发给签发源。
- 扫码配对把完整二维码交给共享客户端选地址和校验证书，随后打开成功配对的地址。编辑地址或配对码后走手输流程。
- 配有 APNs 密钥的入口可代推对端会话提醒。按 `serverId` 找配对入口，再按 `targetServer` 转发操作。
- 构建、真机安装与验收见 `README.md` 与 `docs/IOS.md`。

## 排障

- 重开会话时消息跳动，用 `pnpm perf:ios open <会话 ID>` 对照贴底偏差和同一行位移。首次贴底由 `ConversationTranscriptList.Controller` 在回复栏和末屏测量后完成，页面只对具体跳转发定位请求。
- 模型面板的 Agent 行只列出当前项和可用项。切换时高亮跟随草稿，服务商不足两个时不留空行。目录和用量缓存的编解码由 `ModelPanelStorage` 串行处理，视图只查内存。
- 会话详情靠转录列表的底部留量让末条消息滚到操作区上方，底色只画在控件内。
- 团队根页滚动或选字时保留底栏，只有压栈会话详情使用阅读栏。长按正文选字时，可选文本会接管输入焦点。回复框的显示还要看当前会话的草稿，空框拖动时才主动失焦。硬件键盘下轻点正文也要能收起空框，不能依赖屏幕键盘通知。

- 打开成员或会话时在 `Dictionary._forceBridgeFromObjectiveC` 崩溃，检查过程标题是否读取了 `ToolView.contents`。嵌套 JSON 会在 Swift 取数组时强转失败。工具内容由 Kotlin 解析，Swift 只读展示结果。回归时从两个入口打开带嵌套工具输出的已完成回合。

- 会话列表滚动时，行在顶栏下沿被切断，检查 `SessionHomeView.decoratedHome` 是否让集合视图延伸到顶部安全区。首行位置由 UIKit 调整，导航栏用系统滚动边缘效果。iPhone 上集合视图延伸到底栏下方，`contentInset.bottom` 只补底栏高度，保证末行能滚到底栏上方。
- 会话列表或长转录卡顿，用 `pnpm perf:ios` 测量，断开 XCTest。诊断入口在 `Riffet/Platform/PerfProbe.swift`。真机先跑 `pnpm perf:ios trace 45 ConversationView.body.getter`，连接已运行的 App。
- 工具组在 `ConversationToolPresentationMemo` 按条目身份复用。合并详情每项独占一行，`ExpandedToolReader` 只在行可见时持有当前通道的全文。
- 首屏空白查 `ConversationTranscriptProse` 的排版回调。首次定位前先保留排好的行，显示后再按视口裁剪。滚动只暂停新图片和详情读取，已显示的内容保留。
- 切服后出现旧数据，检查操作是否仍持有旧 `Workbench.api`。
- 切换标签时选中动画播两次、目标页 `onAppear` → `onDisappear` → `onAppear`：`TabView` 的选中值不能只放在 `@SceneStorage`，同一次更新里读回的是旧值，标签栏会先退回原标签。选中值用 `@State`，`@SceneStorage` 只做恢复（`Riffet/Features/Home/HomeView.swift`）。真机上用 `devicectl device process launch --console` 加 `OS_ACTIVITY_DT_MODE=1` 读日志和 `StallMonitor`（启动参数 `-riffet.perf.stallMs 17`）。
- 头像、附件、图片在 iPhone 上都不显示，Android 正常，`devicectl --console` 里请求发往配对时的地址并超时：原生加载资源（`Riffet/App/ResourceClient.swift`）不经共享客户端的 `ServerRouting`，地址要用 `transportUrl` 换成服务器当前的路由（`ServerRoutes`），凭据仍按配对的源取。项目 HTML 站点（`siteURL`）载入 WebView 的地址还没走路由。
- 推送未到或无法打开时，检查 `Riffet/Platform/RiffetPush.swift` 的注册、密钥配置和入口的 `/health`。
- 展开或收起后某一行停在原处、动画结束才跳走：`TranscriptLayout` 为原地变高（`adopt`）时移进、移出可视区的行给出起止位置（`reflowedFrames`），不能退回 `super` 的默认值。用 `simctl io recordVideo` 录屏逐帧看，不只看最终截图。
- 行内代码前的全角标点被挤成半角、代码后空出一截：文字系统挤压与代码相邻的全角标点，把省下的宽度加给代码末字。`ConversationFormulaText.attributed` 给这些标点单独设 `.kern: 0`，不要给整段正文设字距。
- 首次按住说话授权后加载圈转不停且全屏点不动：未定麦克风权限（`.undetermined`）须在开浮层前单独请求；`ComposerVoice.scenePhaseChanged` 只在 `.background` 收尾录音（系统授权弹窗只会触发 `.inactive`）；`RiffetVoiceHold.finishing` 仅匹配 `.finishing`，`release()` 不得隐藏 `.failed` 浮层且 `window.isUserInteractionEnabled` 只在失败浮层可见时为真。
- 点击按钮卡顿 1–4 秒、Time Profiler 显示大量 `Dictionary._unconditionallyBridgeFromObjectiveC` 与 `_StringGutsSlice._normalizedHash`：不要在 Swift 里直接下标访问 Kotlin 的大 `Map` 属性（如 `list.objectServers[id]`、`workItemsById[id]`、`projectNames[id]`，即使写 `as NSDictionary` 也会先全量桥接成 Swift `Dictionary`）；一律通过 Kotlin 单键查询方法（`list.serverOf(objectId:)`、`presentation.workItemOf(workItemId:)`、`presentation.projectNameOf(projectId:)`）做 O(1) 查找。
