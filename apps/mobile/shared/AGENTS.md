---
module: mobile.shared
verify:
  - apps/mobile/gradlew -p apps/mobile :shared:jvmTest
  - pnpm check:compose
  - pnpm check:android-profiles
  - pnpm check:mobile-strings
  - pnpm check:perf
  - pnpm gen:theme:check
  - pnpm gen:icons:check
---

## 职责

Android 的 Compose Material 3 界面与平台适配。

## 入口

- 页面路由 → `src/commonMain/kotlin/riffet/ui/app/RiffetNavigation.kt#RiffetNavigation`，进出栈走 `src/commonMain/kotlin/riffet/ui/page/PageStack.kt#PageStack`。
- 返回手势 → `src/commonMain/kotlin/riffet/ui/page/PageBackDispatcher.kt#PageBackDispatcher`，页面不单独拦截。
- 新增控件、间距、圆角或动效取值 → `src/commonMain/kotlin/riffet/ui/design/DesignTokens.kt#DesignMetrics` 与 `src/commonMain/kotlin/riffet/ui/design/Controls.kt`，`src/commonMain/kotlin/riffet/ui/design/MobileStyles.generated.kt` 由脚本生成。
- 新增主题配色 → `src/commonMain/kotlin/riffet/theme/RiffetTheme.kt#riffetTheme`，数据由 `pnpm gen:theme` 生成。
- 平台差异用 `expect` / `actual`，commonMain 不判断平台。

## 不变量

- 设计组件和主题只接收状态、值和回调。设备外观绑定、配对身份、资源请求与跨端加载在 `ui/app`，`ui/theme` 负责解析、选择和显示。
- 界面是 `:client` 状态的只读投影；排序、重试、命令 ID 与时间线投影不在这里重算。
- 页面按类型组织，复用 `src/commonMain/kotlin/riffet/ui/design` 控件。执行 `pnpm check:compose` 和 `pnpm check:perf`。
- 底栏用 `RiffetRetainedTabPager` 非对称常驻。`LocalPageVisibility` 和 `collectAsStateWhileShown()` 隔离切 Tab 重组。
- 非主流程视觉增强与重型次级子树（实时毛玻璃 `LIVE_MATERIAL`、后台预热 `BACKGROUND_WARMUP`、未水合页签首次滑入 `DEFERRED_CONTENT`）走 `src/commonMain/kotlin/riffet/ui/design/DeferredCapability.kt#TempoCapabilities` / `TempoDeferred` 门控；材质修饰符隔离在 `RiffetMaterialBackdrop` 等独立叶子内，禁止挂在 `SubcomposeLayout` 或整屏根作用域上。
- `LiveBrandMark` 环境态单周期归零 0Hz，仅显式 `LiveBrandStyle.Run` 循环；静置页面不得持续 120Hz 绘制或 `Buffer Stuffing`。
- 用户可见文字走 `composeResources` 与各源集的 `res`，中英文同步，`pnpm check:mobile-strings` 校验。
- 图标与主题表由脚本生成。

## 外部行为

- 图片查看器只给预览加 `maxEdge`。查看和保存用同一来源的原图，保留对端与快照参数。图片行回收不关窗口，关窗或切服取消读取并删除临时文件。

- 听写失败撤掉浮层，录音栏报错，返回保留文字。
- 筛选单台服务器时，当前会话也要匹配。
- 模型菜单按提供商显示金额和比例，补充余额单列。实时倍率优先于目录倍率。
- 终端宽度取显示帧列数，断线仍可横滑。
- 成员配置、资料和可绑定项目都在入口服务器。未改绑定时保留全部项目。
- 压缩命令改写后仍按原文清草稿。
- 团队话题按成员 ID 隔离。
- 同地址同码重试复用完整 `PairingPayload`。

- `AppUpdates` 按进程管理更新，独立于配对和服务器。仅 `ApkInstaller` 校验 APK，授权往返沿用 `InstallDownloadActivity`。
- WebView 会对 206 媒体响应再跳一次偏移。
- 外链预填用临时草稿，离开即恢复。主转录投影跟随 InstalledWorkbench，速率单独订阅。下载按入口和对端匹配，来源未知时仅留文件操作。

- 同步、缓存和 API 用 `:client`，终端用 `:terminal`，数据结构用 `:contracts`。通知、前台服务和设备能力走 Android 宿主接口。
- 会话提示按严重程度显示一条，详情保留各项操作。`control.blockage` 取代同因等待、运行时和设置延后提示，独立设置、登录和信任提示保留。无阻塞时沿用旧字段，仅检查结果时入口在消息处。
- 停止结果未确认时，按阻塞指名的 Run 或原生回合隐藏该回合的旧「已停止」标记；时间与复制保留，阻塞解除后恢复原标记。
- 界面默认用 Lucide，七个旧内置图标包的偏好回退到 Lucide。外观插件图标包按服务器加载，暂不可用时保留选择。

## 排障

- 任务行和项目标题的 `combinedClickable` 自带长按震动，回调只开菜单。

- `checkProseJni` 报旧库时运行 `pnpm build:prose --android`。

- 回前台状态滞后查 `src/commonMain/kotlin/riffet/ui/theme/VisualWork.kt#collectAsStateWhileStarted`。窗口停止只暂停高频投影，保留快照和滚动位置。分屏可见时继续收集，一次性事件不停。

- 快速开两个链接后跳回旧会话，先查 `RiffetNavigation.requested`。系统入口在配对前预留请求，恢复后只领取一次；切服、开审批、配对或进入其他会话都会使它失效。收藏目录写入可结束，但旧回调不能再跳转或报错；凭据已撤销的链接直接失效，配对仍有效时离线可看本地缓存。

- 转录首次贴底时，即使上一段朝底部滚动，下一屏也应预热历史消息。首屏按整篇准备 Markdown，超字符预算的最后一篇仍要完整解析。
- 默认 Lucide 首屏后才读图标目录。排查离线自定义图标时对照当前服务器、包 id 和资源哈希。

- 长代码块出现长帧时分别查后台语法扫描和主线程排版。整段着色结果一次交给所有 Text 会触发屏外重排，应保留原文字段并按可见块应用样式。
- 全屏会话下面的页签保持布局，遮挡完全且不透明时跳过绘制。手势返回和系统预览的进度必须在绘制阶段读取，露出第一页时立即恢复绘制。

- 转录滑过公式或图表出现长帧，查 `WebViewChromium.init` 是否落在手势内。文档准备完仍要经 `SettledPreview` 核对可见性与滚动，避免预取行直接建 WebView；图表页只把短地址交主线程。切回预览重复请求脚本时看按 UTF-8 字节计费的 `renderer-pages` 与本次 `LocalImageScope`。WebView 每请求一条流；页面加载中列表可能重滚，首绘再读一次 `LocalListSettled`，已画图表保留。只响应当前文档主框架 GET，子框架保留 sandbox/CSP。

- Mermaid 静态图走系统图片查看器。只有本地外页能收到一次性图片端口，子框架只使用原有图表结果消息。不要给页面注册应用对象或把返回的 SVG 写入外页 DOM。动态、超高、出错或不兼容时保留已加载的网页预览。
- 可延后的后台步骤走 [TempoWork](src/commonMain/kotlin/riffet/ui/app/TempoWork.kt)。进入额度前先释放锁，恢复后再次校验目标。界面预热还要考虑惯性滚动与设备压力，已露出的内容直接显示。
- 工作台入口不取出转录 Presenter。由实际会话页取本次装载的实例。启动等待与执行时长查 [Tempo](../../../docs/guide/android/startup.md) 的 wait 和 run。
- 首页就绪后停顿、切 Tab 重组或静置 120Hz / `Buffer Stuffing`：核对 `RiffetRetainedTabPager` 按 `ANDROID_TAB_WARM_INTERVAL_MS` 调 `tabPager.mountNextNearest()` 预热（覆盖/失焦/横滑/键盘/侧栏时暂停，未露出页签分帧排版，露出即全量并保留滚动），以及 `TempoLoad.tabSwitching`、`LocalPageVisibility` / `collectAsStateWhileShown()` 和 `LiveBrandMark` 归零。

- Codex 的 `sandbox:/…` 文件链接由 `src/commonMain/kotlin/riffet/ui/timeline/FileAccess.kt#markdownLinkTarget` 提取绝对路径，再按会话项目打开。`sandbox://主机/…` 不交给系统打开。
- 子树被意外重建或行高在稳定后变化：按 `apps/mobile/AGENTS.md` 的排查方法打开 `RiffetLifecycle` 日志。
- 快速连滑底栏 tab 后，手势按上一个 tab 处理（如在「设置」左滑弹出「团队」的详情面板）：`navigation.tab` 要等页面停稳才更新，按 tab 决定手势的条件改读 `tabSwipe.heading`。
- 切换语言后部分标题仍是旧语言：查两个语言目录和 `AppLanguageEnvironment`。直接调 `L10n.uiText` 的组件可能没读 Compose `LocalConfiguration`，切语言也要重组；页面和草稿沿用原实例。
- 扫码无请求时查 `ImageReader-<宽>x<高>`。CameraX 默认 640×480，复杂配对码每模块不足 3 像素时 zxing 解不出。查 [QrScanner.android.kt](src/androidMain/kotlin/riffet/shared/QrScanner.android.kt) 的 `ANALYSIS_RESOLUTION`。
- 设计取值与 Web 不一致：先跑 `pnpm gen:theme:check`、`pnpm gen:icons:check`，再查是否绕过 `DesignMetrics`。
