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

Android 的 Compose Material 3 界面与平台适配。iPhone 和 macOS 各用原生界面。

## 入口

- 新增页面或导航路由 → `src/commonMain/kotlin/riffet/ui/app/RiffetNavigation.kt#RiffetNavigation`，页面进出栈走 `src/commonMain/kotlin/riffet/ui/page/PageStack.kt#PageStack`。
- 新增返回手势处理 → `src/commonMain/kotlin/riffet/ui/page/PageBackDispatcher.kt#PageBackDispatcher`，不在页面里各自拦截返回。
- 新增控件、间距、圆角或动效取值 → `src/commonMain/kotlin/riffet/ui/design/DesignTokens.kt#DesignMetrics` 与 `src/commonMain/kotlin/riffet/ui/design/Controls.kt`，`src/commonMain/kotlin/riffet/ui/design/MobileStyles.generated.kt` 由脚本生成。
- 新增主题配色 → `src/commonMain/kotlin/riffet/theme/RiffetTheme.kt#riffetTheme`，数据由 `pnpm gen:theme` 生成。
- 新增只在某平台可用的能力 → 在 commonMain 声明 `expect`，各平台源集写 `actual`，不在 commonMain 里判断平台。

## 不变量

- 设计组件和主题只接收状态、值和回调。设备外观绑定、配对身份、资源请求与跨端加载在 `ui/app`，`ui/theme` 负责解析、选择和显示。
- 界面是 `:client` 状态的只读投影；排序、重试、命令 ID 与时间线投影不在这里重算。
- 页面结构、重组与帧预算受 `pnpm check:compose` 与 `pnpm check:perf` 约束；新页面按页面类型组织，复用 `src/commonMain/kotlin/riffet/ui/design` 的控件，不写一次性控件。
- 底栏用 `RiffetRetainedTabPager` 非对称常驻。`LocalPageVisibility` 和 `collectAsStateWhileShown()` 隔离切 Tab 重组。
- 非主流程视觉增强与重型次级子树（实时毛玻璃 `LIVE_MATERIAL`、后台预热 `BACKGROUND_WARMUP`、未水合页签首次滑入 `DEFERRED_CONTENT`）走 `src/commonMain/kotlin/riffet/ui/design/DeferredCapability.kt#TempoCapabilities` / `TempoDeferred` 门控；材质修饰符隔离在 `RiffetMaterialBackdrop` 等独立叶子内，禁止挂在 `SubcomposeLayout` 或整屏根作用域上。
- `LiveBrandMark` 环境态单周期归零 0Hz，仅显式 `LiveBrandStyle.Run` 循环；静置页面不得持续 120Hz 绘制或 `Buffer Stuffing`。
- 用户可见文字走 `composeResources` 与各源集的 `res`，中英文同步，`pnpm check:mobile-strings` 校验。
- 图标与主题表由脚本生成。

## 外部行为

- 终端宽度取显示帧列数，断线后仍可横滑。
- 成员配置、资料和可绑定项目都在入口服务器。未改绑定时保留全部项目。
- 压缩命令改写后仍按原文清草稿。
- 团队话题按成员 ID 隔离。
- 同地址、同码重试复用完整 `PairingPayload`。

- `AppUpdates` 按进程管理更新，独立于配对和服务器。仅 `ApkInstaller` 校验 APK，授权往返沿用 `InstallDownloadActivity`。
- WebView 会对 206 媒体响应再跳一次偏移。
- 外链预填用临时草稿，离开即恢复。主转录投影跟随 InstalledWorkbench，速率单独订阅。下载按入口和对端匹配，来源未知时仅留文件操作。

- 同步、缓存和 API 用 `:client`，终端用 `:terminal`，数据结构用 `:contracts`。通知、前台服务和设备能力走 Android 宿主接口。
- 会话有 `control.blockage` 时，原因与出路在输入框上方显示，原有运行时、设置延后和同因等待条让位；独立的首次设置、登录与信任提示保留。快照未提供阻塞时沿用旧字段。只能检查结果的阻塞保留消息处的检查入口。
- 停止结果未确认时，按阻塞指名的 Run 或原生回合隐藏该回合的旧「已停止」标记；时间与复制保留，阻塞解除后恢复原标记。
- 界面默认用 Lucide，七个旧内置图标包的偏好回退到 Lucide。外观插件图标包按服务器加载，暂不可用时保留选择。

## 排障

- `checkProseJni` 报旧库时运行 `pnpm build:prose --android`。

- 回前台后页签或转录落后，先查 `src/commonMain/kotlin/riffet/ui/theme/VisualWork.kt#collectAsStateWhileStarted`。窗口停止时只暂停高频界面投影，保留最后快照和滚动位置。分屏可见时继续收集，装饰动画另看焦点和 RESUMED。删除、授权和跳转等一次性事件不能跟着界面暂停。

- 快速打开两个链接后跳回旧会话，先查 `RiffetNavigation.requested`。系统入口等待配对前预留请求，恢复后只能领取一次。切服、打开审批、配对和用户直接进入其他会话都会使原请求失效。收藏目录写入可以结束，旧访问的回调不能再跳转或显示错误。凭据已撤销时到达的链接直接失效，仍有效的配对离线时可以查看本地缓存。

- 转录首次贴底时，即使上一段滚动方向朝向底部，下一屏也应向历史消息预热。首屏按整篇准备 Markdown，超过字符预算的最后一篇仍要完整解析。
- 默认 Lucide 在首屏后才读取图标目录。排查离线自定义图标时，同时对照当前服务器、包 id 和资源哈希。

- 长代码块出现长帧时分别查后台语法扫描和主线程文本排版。整段着色结果一次交给所有 Text 仍会触发屏外重排，保留原文字段和按可见块应用样式的路径。
- 全屏会话下面的页签保持布局，遮挡完全且不透明时跳过绘制。手势返回和系统预览的进度必须在绘制阶段读取，露出第一页时立即恢复绘制。

- 转录滑过公式或图表时出现长帧，查 `WebViewChromium.init` 是否落在手势内。文档准备完成后仍要经 `SettledPreview` 核对窗口可见性和滚动状态，避免预取行直接创建 WebView。生成的图表页只把短地址交给主线程。图表切回预览时重复请求脚本，先看按 UTF-8 字节计费的 `renderer-pages` 和本次装载的 `LocalImageScope`。WebView 为每个请求各开一条流。页面加载期间列表可能重新滚动，首次绘制再读一次 `LocalListSettled`，已画出的图表保持显示。只响应当前文档的主框架 GET，子框架保留原来的 sandbox 和 CSP。

- Mermaid 静态图走系统图片查看器。只有本地外页能收到一次性图片端口，子框架只使用原有图表结果消息。不要给页面注册应用对象或把返回的 SVG 写入外页 DOM。动态、超高、出错或不兼容时保留已加载的网页预览。
- 可延后的后台步骤走 [TempoWork](src/commonMain/kotlin/riffet/ui/app/TempoWork.kt)。进入额度前先释放锁，恢复后再次校验目标。界面预热还要考虑惯性滚动与设备压力，已露出的内容直接显示。
- 工作台入口不取出转录 Presenter。由实际会话页取本次装载的实例。启动等待与执行时长查 [Tempo](../../../docs/guide/android/startup.md) 的 wait 和 run。
- 首页就绪后停顿、切 Tab 重组或静置 120Hz / `Buffer Stuffing`：核对 `RiffetRetainedTabPager` 按 `ANDROID_TAB_WARM_INTERVAL_MS` 调 `tabPager.mountNextNearest()` 预热（覆盖/失焦/横滑/键盘/侧栏时暂停，未露出页签分帧排版，露出即全量并保留滚动位置），以及 `TempoLoad.tabSwitching`、`LocalPageVisibility` / `collectAsStateWhileShown()` 和 `LiveBrandMark` 归零。

- Codex 的 `sandbox:/…` 文件链接由 `src/commonMain/kotlin/riffet/ui/timeline/FileAccess.kt#markdownLinkTarget` 提取绝对路径，再按会话项目打开。`sandbox://主机/…` 不交给系统打开。
- 子树被意外重建或行高在稳定后变化：按 `apps/mobile/AGENTS.md` 的排查方法打开 `RiffetLifecycle` 日志。
- 快速连滑底栏 tab 后，手势按上一个 tab 处理（如在「设置」左滑弹出「团队」的详情面板）：`navigation.tab` 要等页面停稳才更新，按 tab 决定手势的条件改读 `tabSwipe.heading`。
- 若切换语言后只有部分标题保留旧语言，先查两个语言目录，再核对 `AppLanguageEnvironment`。直接调用 `L10n.uiText` 的组件可能没有读取 Compose 的 `LocalConfiguration`，切换语言时也要重组，页面和草稿继续使用原实例。
- 扫码无请求时查 `ImageReader-<宽>x<高>`。CameraX 默认 640×480，复杂配对码每模块不足 3 像素时 zxing 解不出。查 [QrScanner.android.kt](src/androidMain/kotlin/riffet/shared/QrScanner.android.kt) 的 `ANALYSIS_RESOLUTION`。
- 设计取值与 Web 不一致：先看 `pnpm gen:theme:check` 与 `pnpm gen:icons:check`，再看是否绕过了 `DesignMetrics`。
