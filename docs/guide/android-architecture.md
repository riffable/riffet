# Riffet Android 架构

适用于 Android 宿主、Compose 界面和它们使用的 Kotlin 共享代码。新功能按本文设计。存量代码按 §8 逐项迁移，表里的目标不能当成已实现的能力。协议和用户行为见 [移动客户端](../MOBILE.md)，各模块的具体入口见 [移动端工程规则](../../apps/mobile/AGENTS.md)。

**保留 Kotlin Multiplatform、Compose 和现有六个 Gradle 模块。先修状态归属，再拆功能。** 最先要保证的是切服、重连、切页和进程重启后，旧操作只影响原目标。其次，让一条增量只更新受影响的视图。能独立验证的功能才值得独立编译。

日常开发可直接看 [启动任务](android/startup.md)、[生命周期](#4-生命周期和唯一写入者)、[功能落点](#6-功能怎么写) 和 [验收](#每次改动怎么验收)。

### 六项专项调研与基线

2026-12-12 在 `e9828f8f` 上核对开源实现并回放关键路径。以下各篇列出上游源码、Riffet 调用位置、方案取舍、验证与撤回条件。总设计约定跨功能边界，专项负责具体实现。表中记录重构前的发现。当前实现见下方和各专项开头。项目没有与其他 App 在相同负载和设备上的横向数据，暂不评定性能等级。

| 专项 | 影响决策的证据 | 先做什么 |
|---|---|---|
| [模块与状态](android/modules.md) | 隔离编译确认 Android 宿主依赖 shared 间接暴露的 client。仅收紧 shared 的 Ktor 声明后，宿主仍通过 client 获得 Ktor。 | 显式声明直接使用的依赖，梳理公开类型，先解开设计组件和功能页的相互引用。 |
| [会话渲染](android/rendering.md) | JVM 合成输入每次追加一段，100 次累计交给解析器的字符数是最终前缀的 50.5 倍。 | 速率脱离正文，淘汰旧前缀，再验证普通段落的局部复用。真机帧时另测。 |
| [本地数据](android/data.md) | 模拟中断后，新正文配上旧游标。文件索引重启后还可能命中已删除内容。中文日志按字符计费会漏算字节。 | 先保护续传和查找，再评估数据库。 |
| [调度与资源](android/resources.md) | JVM 暂停消费时，终端的 1 万条尺寸变化和 1 万条输入全部留在队列。日志也有无界队列。 | 按语义决定哪些可合并、哪些必须按序接收或明确拒绝。限定等待与在途工作量。 |
| [生命周期与系统集成](android/lifecycle.md) | 已读看窗口，通知主要看导航，前台服务请求与实际启动也有区别。 | 统一阅读目标与回调身份，区分保活需求和服务结果。目标 SDK 37 的局域网权限单独迁移。 |
| [性能工程](android/measurement.md) | 合成帧数据中缺少截止时间时脚本仍报超时 0。原追踪脚本未启用 FrameTimeline。 | 先补采样有效性、已配对可用时间和整帧证据，再设置持续集成门槛。 |

### 已落地的边界

- [运行时调度](android/startup.md#运行时调度设计)把可延后的 CPU 和 IO 工作分成可独立收尾的步骤，窗口提供帧、触摸、滚动和温度信号。接入前先确定用户直达路径、重新校验目标的位置和单步预算。
- [Tempo](android/startup.md) 按装载管理启动任务。内容画出前只读取已选自定义配色所需的主题库。快捷方式观察、远端主题刷新和索引修复分帧放行，后台设备唤醒不依赖窗口。
- `RiffetHost` 一次发布一份 `InstalledWorkbench`。Activity、通知与页面复用装载实例，页面导航与草稿按访问隔离。会话命令在挂起前确认目标，返回时核对原对端实例。切服时取消原作用域，旧写结束后再读同一目录。
- 本地日志标记版本和身份，索引可重建。待发命令写入成功后才提交。流、终端、下载、日志、文件和图片按各自预算处理积压。具体故障和兼容条件见[数据](android/data.md)与[资源](android/resources.md)。
- 列表增量在后台合并，展示摘要供导航消费。转录正文与速率分开，普通流式段落复用稳定前缀。文件目录的请求与分页归 `DirectoryController`。设计组件使用公共窗口信息，图片加载与内容预览脱离业务页面。
- [实机验证和采样口径](android/measurement.md)记录已配对启动、列表及长会话。§1 是改动前的证据，§8 是持续演进的验收标准。全量页面迁移、数据库替换、新增 Gradle 模块和发布优化各自需要收益证据。

### 验收结论

截至 `ea2d8ec3`，Android 已完成 debug、benchmark 和 release 三种 APK 构建。五个 Kotlin 模块共 476 项 JVM 测试通过，2 项跳过。实测使用独立包名、调试签名的 benchmark 包。第四轮起默认启用发布版 R8 优化，另保留可读调用栈的诊断构建。

- [第一轮架构改造](android/measurement.md#已配对真机对照)在单机有缓存时测得 20 次冷启动中位数 97 ms，打开 260 轮会话的最慢帧 28.33 ms。列表滑动最慢帧从 19.17 ms 增到 29.04 ms。
- [第二轮渲染优化](android/measurement.md#长代码与短距离滚动)以 `fbf66c84` 为对照。打开含 576 行 Kotlin 的会话，三次最慢帧的中位数从 98.18 ms 降至 40.01 ms。长会话滚动整帧 p95 从 17.05 ms 降至 16.22 ms，主线程区间 p95 从 4.60 ms 增至 5.17 ms。[图表首次显示](android/measurement.md#对齐主线程等待和-webview-绘制)仍有长帧，同一位置最慢的 doFrame 从 56.72 ms 增至 77.58 ms。
- [第三轮图表预览](android/measurement.md#图表加载期间再次拖动)按装载实例共享渲染脚本。WebView 创建后若用户再次拖动，等列表停稳才首次绘制。该场景按住期间的最长主线程帧从 71.60 ms 降至两次复测的 8.29 和 9.42 ms。抬手后仍有超过 60 ms 的主线程帧。
- [第四轮静态图表和启动](android/measurement.md#静态图表与启动复测)在同一可读栈配置下，同机复测包含 WebView 创建与图表首次显示的最长主线程帧从 81.20 ms 降至 31.28 ms。最终发布优化包为 29.23 ms，成图后释放 WebView。低端机分批加载隐藏页签后，启动追踪中最长主线程帧从 753.78 ms 降至 306.01 ms。
- [第五轮启动与预热](android/measurement.md#首帧与页签预热)在低端机上将首帧中位数从 495 ms 降至 470.5 ms。分帧准备列表和设置，滑入后保留完整布局。

120 Hz 持续交互、低端机 400 ms 冷启动、全天 250 MiB 稳态和正式签名安装包尚缺达标证据。Apple 消费端需要在对应构建环境复核。

## 1. 评审结论

基线为 `89401da9`。从 Android 启动入口追到网络、磁盘和各平台调用方，重点检查写操作、数据隔离、资源释放和高频更新。下表用文件名和符号定位，行号对应基线。除标明实测的项目外，风险来自静态调用链，发生频率和耗时待验证。

### 已经有的能力

- [SessionStore](../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/SessionStore.kt) 对外提供只读状态和命令。内部的 `StateStore.reduce`、`reduceDial` 分别拒绝过期的会话和连接结果。扩展这个机制即可。
- [SessionSync](../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/SessionSync.kt) 持有会话窗口，按已应用的游标恢复。服务端负责按协议折叠时间线，客户端保留窗口、展示分组和平台交互。终端有独立的纯 Kotlin 状态机。
- [SessionLists](../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/SessionLists.kt) 已区分命令同步读取的列表与后台生成的 `SessionListPresentation`。后者有按 ID 查询和优先更新的依据。Git、设置和统计也已有无 Compose 依赖的控制器。
- 页面栈有访问 ID，预测返回能锁定目标。保留页面、横滑仲裁、贴底列表和 Markdown 预处理都有明确的交互原因。沿用 [Android 设计规范](../design/system/android.md) 和 [流畅度规范](android-performance.md)。

### 先解决哪些问题

| 顺序 | 现状和证据 | 可能影响与验收 |
|---|---|---|
| 1 | [RiffetHost](../../apps/mobile/androidApp/src/main/kotlin/riffet/android/RiffetHost.kt) 448、454–515 只取消 store 的子作用域。[RiffetApp](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/app/RiffetApp.kt) 581、668–670、1099 用进程作用域在组合中创建 [TimelinePresenter](../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/timeline/TimelinePresenter.kt) 210–217 的常驻订阅。 | 重建 Activity 可能重复订阅，切服旧任务仍存活。强制重建后同一 store 至多一份主转录投影，切服后旧投影归零。 |
| 1 | `RiffetApp.kt` 973–992 在删除成员完成后直接关闭当前页面。`SessionLists.kt` 1043–1066 在更新返回后重新查归属，270–278 解绑时已清理归属表。 | 等待中切页可能关闭新会话，解绑后旧结果可能进入入口列表。延迟响应后切页、解绑再绑定，检查导航、内存和磁盘。 |
| 1 | `RiffetHost.install` 将上次终写交给 `TimelineCache`。`SessionStore.captureFinalFlush` 还会写入口和对端列表，[ListCache](../../apps/mobile/client/src/commonMain/kotlin/riffet/cache/ListCache.kt) 只有实例内互斥。 | 快速 A → B → A 可能读旧列表或被迟来的写入覆盖。阻塞旧写，验证同一目录的新读写都等待它。 |
| 1 | [RiffetDevice](../../apps/mobile/androidApp/src/main/kotlin/riffet/android/RiffetDevice.kt) 64–71 复用进程级回执和预约。[DeviceChannel](../../apps/mobile/client/src/commonMain/kotlin/riffet/shared/DeviceChannel.kt) 145–163、353–359 按调用 ID 回放，按心跳核对全部预约。 | 缺少按配对隔离的证据。用两个入口相同的调用和预约 ID，验证结果不会互认，重连不会取消另一入口的预约。 |
| 1 | `RiffetApp.kt` 1047–1060 把外部预填写入首页草稿，清空引用，保留原附件。 | 旧文本被覆盖，新文本可能带旧附件。带草稿和附件打开链接再返回，原草稿须完整，预填单独暂存。 |
| 2 | [SyncStream](../../apps/mobile/client/src/commonMain/kotlin/riffet/shared/SyncStream.kt) 128–134、200–230、281–300 在快照期间暂存 rows。只用字符串长度计费，批量释放时只有首帧记账。`SessionSync.collectBounded` 位于其后。 | 暂存和多字节文本会绕开部分队列预算。模拟长快照、中文和连续增量，验证峰值和溢出恢复。 |
| 2 | `RiffetHost.install` 的 Main.immediate → `SessionStore` 330–338 → [SessionComposer](../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/SessionComposer.kt) 216、250–262 → [Android Outbox](../../apps/mobile/client/src/androidMain/kotlin/riffet/ui/composer/Outbox.android.kt) 52–65，同步遍历偏好或 commit。 | 发送时主线程可能等磁盘。验证主线程无磁盘读写、写失败不发请求、进程被杀后用原命令核对。 |
| 3 | `SessionLists.readSessionDelta` 的网络请求在后台，合并排序回到调用线程。`RiffetHost.watch` 先对全列表排序取三条快捷方式，再去重。`Workbench` 838 订阅整份列表。速率变化也进入 `TimelinePresenter.present`。 | 小更新带动整页计算。记录每次增量的排序、分组和发布次数。单独改变速率时，正文分组次数应为零。 |
| 2 | [FileCache](../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/files/FileCache.kt) 是进程单例，目录和列表无容量上限。预览只限制条数。键使用项目与路径。 | 长期浏览会保留目录，切换入口后仍可命中旧内容。按来源限定访问，按资源预算淘汰。登出、移除链接和内存压力下验证回收。 |
| 4 | [FilesPanel](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/files/FilesPanel.kt) 251–333、370、432 直接查询、分页、判断写能力，698–706 在组合时切分全文。设计组件 `Dialogs` 反向引用 app 的窗口逻辑，`OwnerAvatar` 引用 timeline 的图片加载器。 | 页面在处理数据竞争，设计层难以独立复用。先迁文件页，随后再评估模块拆分。 |

### 规模和测量边界

- 以 `git ls-files 'apps/mobile/**/*.kt'` 为清单，只取 `src/{main,commonMain,androidMain}`，排除文件名含 `.generated.` 的文件。共 483 个文件，其中 `:shared` 260 个、`:client` 151 个。仅 `:shared/commonMain` 就有 47 个文件提及 `RiffetApi`，含导入、类型和注释。这个数字用于定位审查范围，不能换算为请求数。
- 真机测于 2026-12-12，SM-S9360、Android 15、无障碍开启。全新安装 benchmark，ART 按 `speed` 编译，三次强停后 `am start -W` 均为 COLD，首次引导页 `TotalTime` 分别为 **107、93、85 ms**。均在 400 ms 内。该构建保留 R8 收缩，关闭混淆和优化。样本只有未配对首屏，缺少已配对恢复、可操作时间和长会话整帧数据。
- [历史测量](android-performance.md#6-现状) 记录过打开会话真机单帧 94–105 ms，超过 50 ms 预算。修改前用同设备、同输入重新建立基线。两个场景分开报告。

## 2. 决策依据与取舍

选取与 Riffet 的实时消息、长生命周期状态、构建和性能问题相近的开源实现。参考的是具体职责与验证方法。

| 来源 | 采用 | 在 Riffet 的取舍 |
|---|---|---|
| [Now in Android 数据流](https://github.com/android/nowinandroid/blob/2982e63cb691ad49cd009aab43dc206fee6699c2/docs/ArchitectureLearningJourney.md) 与 [模块依赖](https://github.com/android/nowinandroid/blob/2982e63cb691ad49cd009aab43dc206fee6699c2/docs/ModularizationLearningJourney.md) | 数据向上、动作向下，跨功能只见入口和导航参数。 | 保留现有 Store 和 Controller。按需要引入共享用例。目录先隔离，避免每页增加 api、impl 和一层转发。 |
| Element X 的 [消息页](https://github.com/element-hq/element-x-android/blob/ecec98d33b7786b41c9bba420da893f431036f67/features/messages/impl/src/main/kotlin/io/element/android/features/messages/impl/MessagesPresenter.kt) 和 [架构说明](https://github.com/element-hq/element-x-android/blob/ecec98d33b7786b41c9bba420da893f431036f67/docs/_developer_onboarding.md#global-architecture) | 消息页组合输入、时间线和独立交互的状态，区分会话工作和界面任务。 | Riffet 的跨端投影保持纯 Kotlin Flow。Compose 只负责 Android 展示和交互，不把 Compose runtime 带进 RiffetKit。 |
| Firefox 的 [BrowserStore](https://github.com/mozilla-firefox/firefox/blob/6db35b8f6d30d573a2814f1e9bf91e6464e519f2/mobile/android/android-components/components/browser/state/README.md) 与 [Reducer](https://github.com/mozilla-firefox/firefox/blob/6db35b8f6d30d573a2814f1e9bf91e6464e519f2/mobile/android/android-components/components/lib/state/README.md) | 相关事实在一个更新步骤内变更，副作用和纯状态转换分开。 | 每组需要一起成立的事实各有一个写入者。列表、会话、终端屏幕和键盘动画有各自的时钟，不集中到全局状态树。 |
| [Now in Android 启动基准](https://github.com/android/nowinandroid/blob/2982e63cb691ad49cd009aab43dc206fee6699c2/benchmarks/src/main/kotlin/com/google/samples/apps/nowinandroid/startup/StartupBenchmark.kt) 与 [Android 测量指南](https://developer.android.com/topic/performance/baselineprofiles/measure-baselineprofile) | 区分编译模式、首帧和内容就绪。 | 日常回归复用现有脚本。单独评估应用 Baseline Profile 的收益，完整预编译数据无法回答安装后收益。 |

技术栈以 [版本目录](../../apps/mobile/gradle/libs.versions.toml) 为准。CI 用 JDK 21 构建，应用目标 JVM 17。SDK、Kotlin、Compose、AGP 的升级和架构迁移分开提交，分别检查构建、运行时行为、包体和回退。

- **装配与状态**沿用构造参数、协程、StateFlow 和显式关闭。宿主装配的依赖图仍能手工检查。引入 DI 框架前，先给出重复装配、生命周期错误和编译成本的对照。AndroidX ViewModel 可用于确实由 Android 导航条目管理的状态，已有 Store、页面栈和 Controller 各自只保留一份可写状态。遵循 [Android 架构建议](https://developer.android.com/topic/architecture/recommendations) 中的生命周期收集原则。
- **网络与存储**沿用 Ktor、OkHttp、kotlinx.serialization、现有缓存与索引。服务端是远端状态的权威来源。草稿和未确认命令由本机负责。只有跨记录原子性、查询或恢复指标确实需要数据库时，再对比现有实现与 SQLite 方案的迁移、维护和跨端成本。
- **导航与展示**沿用 Compose Material 3、现有页面栈和手势分发、Coil 与 Markdown 渲染器。替换导航前先证明预测返回取消、深链、保留页和双窗格行为等价。图表和公式复用系统 WebView，Android 专用的初始化由 `SettledPreview` 经 AndroidX WebKit 调度。终端复用 `:terminal`，按 [终端协议样本](../MOBILE-TERMINAL.md) 验收。

## 3. 模块与依赖方向

箭头表示编译依赖。实线为现有 Gradle 项目依赖，虚线为 Apple 宿主通过框架消费。Kotlin 的包名沿用历史名字，判断模块以源文件所在工程为准。

```mermaid
flowchart TD
    A[":androidApp · Android 系统入口"] --> U[":shared · Compose"]
    U --> C[":client · 同步、命令、控制器"]
    U --> T[":terminal · 终端状态机"]
    U --> K[":core · 时间线规则"]
    U --> D[":contracts · 协议与预算"]
    A --> C
    A --> D
    C --> K
    C --> D
    K --> D
    I["iOS / macOS · RiffetKit"] -.-> C
```

| 位置 | 接收与产出 | 禁止越过的边界 |
|---|---|---|
| `:contracts` | 线上 DTO、兼容解码、由 TypeScript 同步的预算 | 无平台、网络、页面和客户端派生状态。 |
| `:core` | 纯计算，输入契约，输出时间线、工具呈现和 Run 规则 | commonMain 无平台与网络。平台源集只实现必要的 actual。与 Web 同构的变化同步更新样本。 |
| `:terminal` | 字节、字符宽度、按键与屏幕状态 | 连接归 client，绘制和 IME 归 shared。终端输出保持顺序，不能套用会话的丢帧恢复策略。 |
| `:client` | `RiffetApi*` 处理传输，缓存负责物理读写，Store 协调数据，Controller 负责功能操作，Presenter 产生展示模型 | 不依赖 Compose、窗口或 Android 服务。平台差异下沉到对应源集。公共签名与 Flow 行为同时服务 Swift。 |
| `:shared` | `ui/app` 装配路由与布局，功能目录连接状态和动作，`ui/design` 只接收值、插槽和回调 | 业务渲染函数不取令牌、不直发 HTTP、不自行重试或分配命令 ID。Coil 的传输适配集中在 `ui/platform/RiffetImages.kt`。 |
| `:androidApp` | 系统入口、进程级装配、服务、通知、权限、设备执行 | 依赖 client 的状态与动作，不复制同步、消息判定或业务排序规则。系统对象不能逃逸到长寿命数据层。 |

`:androidApp` 直接声明 shared、client、contracts、协程和序列化依赖。`:shared` 通过 `api` 暴露四个工程，Ktor 改为 `implementation`。client 的公开签名仍涉及 Ktor，宿主的导入边界由检查脚本约束。保持 `:client` 对 `:core`、`:contracts` 的框架导出。改公开 API 时在同一变更里验证 Swift 调用、取消和初始值。

### 目标依赖

下图表示代码可以直接调用谁。每个方框是一组职责，优先由现有类承担。

```mermaid
flowchart LR
    Host["Android 宿主"] --> Root["装配与导航"]
    Host --> Store["会话、列表、设备状态"]
    Root --> Route["功能入口"]
    Route --> View["页面与设计组件"]
    Route --> Control["功能 Controller"]
    Route --> Present["只读 Presenter"]
    Present --> Store
    Present --> Rules["纯规则"]
    Control --> Store
    Control --> Api["按目标绑定的 API"]
    Store --> Api
    Store --> Disk["本机存储"]
    Store --> Rules
```

写同一份会话事实的动作必须走 Store。只属于该功能的查询可以由 Controller 调 API。Presenter 可以读取 Store 和纯规则，不能修改会话。页面拿到的是渲染值和动作回调。跨功能只能请求导航或调用公开能力，禁止直接修改另一页的内部状态。

**拆分条件**。先在现有功能包消除反向引用。只有边界可以通过少量参数表达、无循环，并且有独立消费方或实测增量构建收益时，才提升为 Gradle 模块。首选候选是设计系统。窗口信息和图片加载能力已经移出 app 与 timeline。拆分前先对比修改一个控件和一个业务页各触发哪些编译任务。拆分无收益就保留包。新增物理模块时同步检查主题和资源生成路径、AIF 归属、CI、静态扫描清单及 Apple 导出。

## 4. 生命周期和唯一写入者

**一次配对、一次装载、一次访问是三个不同的身份。** 配对决定凭据和长期数据的归属。每次 `RiffetHost.install` 装载一套新的会话状态。每次入栈产生一次访问。同一入口 A 切到 B 再切回 A 时，本机草稿可以恢复，第一次 A 的回调已经过期。只比较 URL 或会话 ID 会漏掉这类情况。

| 生命周期 | 创建者和唯一写入者 | 身份、释放及迟到结果 |
|---|---|---|
| 进程 | `RiffetApplication` 初始化 `RiffetHost`，Host 负责连接选择、导航模型、服务策略与装载交接 | 只持应用上下文。进程退出可能没有清理回调。已确认保存的内容必须能独立恢复。 |
| 入口装载 | `RiffetHost.install` 创建一组 API、store、marks、插件、子作用域及按需创建的主转录 presenter | 以本次 store 实例为身份。切换、撤销或失效时停止相关工作。业务写入可以跨 Activity 重建，不得借用进程作用域无限运行。 |
| 对端 | `SessionLists.adoptServers` 创建 `PeerList`，请求层用 `ObjectServerLocator` 定位 | 当前装载、serverId 和对端实例共同决定归属。撤销链接先使实例失效，随后取消请求、忘记路由、清理对应缓存。 |
| 会话与车道 | `SessionStore` 协调，`StateStore` 更新会话事实，`SessionSync` 更新行窗口 | 会话 ID、lane、打开代次 epoch、拨号代次 dial 各有范围。换会话拒绝旧 epoch，换连接拒绝旧 dial。协议 generation 与 seq 用于检查数据连续性。 |
| 可恢复操作 | `SessionComposer`、新会话创建流程、设备调用各自持有自己的记录 | 配对与目标下的 commandId、requestId 或 callId。结果可结算原记录，只有仍匹配的访问能触发关闭、清稿或跳转。 |
| 窗口和页面 | Activity 挂接当前窗口，`PageStack` 管理访问，功能入口创建页面控制器 | 栈实例和 `PageEntry.id` 标识一次访问，另校验目标，因 replace 可保留 ID。弹栈取消查询，隐藏暂停展示工作，窗口销毁注销回调。 |
| 控件 | Compose 维护焦点、选择、滚动和动画 | 依稳定行键或访问 ID 保存。控件卸载即释放。需要跨进程恢复的草稿由草稿存储负责。 |

表中身份是判定所需的信息。进程内优先复用实例、已有 ID 和版本。持久记录用可恢复的稳定键，禁止把临时对象地址、访问序号或令牌当作持久身份。

### 装载和释放

1. 由 Host 串行处理恢复、用户切服和配对。异步恢复只在仍是本次选择时安装。先准备同一装载的依赖，再一次发布给 UI。首屏不等网络或全文索引。
2. 第一次需要主转录时，由 `:shared` 的装配函数把 `prepareTranscriptMarkdown` 交给 `TimelinePresenter`，由 Host 的 store 子作用域持有。Activity 重建复用。迁移时删掉 `Workbench` 与 `SessionScreen` 的隐式构造。参考 `IOSHost` 和 `MacHost` 的子作用域，后台通知启动不预热界面。
3. 退出先让旧装载失去发布权，再捕获不可变终写内容、取消订阅和请求、清空引用。沿用 `cacheFinalizer`，让同一存储目录的入口列表、对端列表、时间线和索引在首次读写前等待旧写结束。禁用或删除时保证清理排在终写之后。网络与磁盘等待均不阻塞主线程。
4. 旧 HTTP 请求可能已在服务端生效。取消只结束本地等待。结算原记录后，若装载、对端或访问已变，丢弃对应范围的回写。新实例从权威数据刷新。进程死亡时从已持久化的内容恢复，终写仅减少丢失的缓存。

### 导航、可见性和后台

- 保留 singleTask、`onNewIntent`、`PageBackDispatcher` 和窗口横滑仲裁。系统返回、标题栏返回和横滑共用同一目标与未保存检查。返回取消时栈不变。手机和平板挂接相同控制器，布局变化不能再发一次写命令。
- 深链、通知、快捷方式统一解析成目标和最小参数。等入口已确认后校验归属与权限，再消费一次。恢复只保存目标 ID、定位锚点和必要的小参数，重新解析最新对象。无法定位时留在可用页面。外部文本只作为本次预填，保持原草稿、附件与引用成组。
- **在同步、在导航栈、正在被读**分别判定。会话离开页面仍可保流。前台窗口只上报实际可见且未被遮盖的会话集合，包含团队页、助理页和双窗格。已读、取消通知、提醒抑制共用它，异步取完摘要在发通知前复核。当前 `RiffetHost.watch` 主要看 `navigation.session`，需迁移。
- 保活归 `RiffetHost.syncKeepAlive`。凭据有效时，开启后台跟进且有回合进行、允许设备调用、前台打开会话流，满足任一条件就有保活需求。退出宽限沿用 `STOP_GRACE_MILLIS`。服务只执行策略并上报失败。进程被系统停止后，下次前台重新验证连接并补齐状态。按 [设备能力](../DEVICES.md) 处理预约唤醒和权限降级。

## 5. 数据一致性和故障恢复

### 读路径

```text
本机副本 ── 恢复仍匹配的窗口 ─────────────┐
HTTP 列表与分页 ── 校验来源和读取版本 ────┤
SSE ── SyncGate ── 有界队列 ── SessionSync ─┴→ 各自的状态写入者
                                               ├→ 后台派生 → 页面按需订阅
                                               └→ 有界副本与可重建索引
```

- 服务器拥有已提交业务事实。列表是摘要，打开的会话以同步状态为准，新旧比较沿用上游版本。磁盘副本可先显示，晚到的旧副本不能覆盖在线结果。列表流正常时使用推送，失效时由现有同步层接管补读，页面不发起第二套轮询。
- [协议 v3](../SYNC-V3.md) 的 generation 是不透明标识，只比较相等性。同一代内去重并检查连续 seq。快照到 final 才确立其游标。控制帧独立处理，不推进正文游标。历史分页校验会话、lane、代次与锚点，浏览中段的窗口不能作为最新尾页续传。
- 从接收、快照暂存到交给消费者，逐个列出实际队列。应用管理的待处理帧共享 `STREAM_QUEUE_FRAMES` 和 `STREAM_QUEUE_BYTES` 额度，按 UTF-8 帧文本字节计。移交时保留权重，只在消费或丢弃时释放。检查 `produceIn` 的预读，避免叠加一层未计费缓冲。窗口另受 `LANE_WINDOW_PHONE_ROWS/BYTES` 约束。
- 溢出时丢弃未消费队列，取消本次生产，重用 `OverflowPacing` 和已应用游标恢复。未完成的快照重取。协议输入不做覆盖式合并。只允许可重新计算的展示快照跳过中间值，审批、提问、错误和用户操作保留优先更新标记。
- 网络中断由 `RiffetConnection`、可达性状态和现有退避规则处理。入口凭据被拒后停止该入口的订阅、轮询与自动重试。对端不可达只影响该对端。协议版本过旧、能力缺失、权限拒绝、临时离线分别处理。协程取消继续向上传播。
- 终端单独走 [TerminalConnection](../../apps/mobile/client/src/commonMain/kotlin/riffet/shared/TerminalConnection.kt) 的 WebSocket。先应用屏幕快照，再按 streamId 和序号应用后续输出。只有持有控制权时才发送尺寸。异步粘贴完成时复核连接、控制权和输入位置。退出、撤权、重连和控制权转移用 `TerminalConnectionSocketTest` 与终端样本验证。

### 写路径

| 阶段 | 必须成立 | 恢复方式 |
|---|---|---|
| 发起 | 捕获入口装载、对象所有者和操作目标。由现有状态写入者原子认领，固定正文、附件引用、配置版本及命令 ID。 | 连点或重复投递复用已有的防重机制。 |
| 本机接收 | 按存储键串行读写 Outbox。落盘成功才触发已保存回调和 POST。写入失败保留草稿并释放认领。 | Android 保留 commit 成功语义，将实际 I/O 移出主线程。挂起后复核身份，只清除提交时的那一版草稿。 |
| 等待回执 | 网络超时或进程死亡可能留下未知结果。HTTP 202 仅表示停止请求已受理。 | 以原请求 ID 和目标从服务端回执、控制快照或重连 hello 核对。缺回执保留原记录。只有协议保证幂等的路径才用原 ID 和原载荷重试。 |
| 结算 | 业务结果按原目标更新。终态确认后移除对应记录，拒绝时按现有可恢复语义保留输入。 | 同一结果经 HTTP 与 SSE 到达只结算一次。旧访问不能清新草稿、关闭新页面或触发第二次发送。 |

这张表约束现有可恢复命令。普通查询随访问取消。缺少幂等契约的文件写入、Git 操作和设备执行，超时后先核对当前事实，禁止自动重放。任何时候都不要用缓存淘汰策略删除待确认命令。

### 多服务器、设备与隐私

按 [多服务器规范](multi-server.md) 分类。A 类对象在列表、搜索、详情和写操作保留所有者。B 类配置按目标读取，修改入口遵循对端管理规则。C 类偏好按入口或明确的本机范围保存。D 类设备、语音和通知由入口提供。新增路由和插件另按该规范 §2 核对。

- `RiffetApi.forServer` 和 `ObjectServerLocator` 共用传输。入口凭据只发给签发源，换线路沿用 `TransportPins` 和现有信任流程。已知属于对端的对象一旦失去路由，操作失效。禁止回退到入口执行。通知去重包含入口、所有者和对象 ID。
- 命令发出前捕获目标。以修改会话为例，返回时先核对原 store 与原 `PeerList` 实例，再把原 serverId 传给 `applySession`。对端刚被移除后即使同 ID 重新上线，也要走新列表刷新。离线可读最后副本并显示来源，移除链接清理对应副本。
- 配对凭据继续由 Android Keystore 保护。本机授权开关归本机。`DeviceGate` 负责期限、防重、当前许可和执行，敏感操作继续走 `ScreenActionGate`。回执、预约和系统 PendingIntent 应绑定可持久识别的配对及调用或预约 ID，重启、撤销、切服和心跳对账均验证身份。旧回执归属不明时先核对，避免重复执行。
- 图片和预览沿用 `resourceHeaders` 的同源校验。缓存键包含来源和资源身份。诊断只收集阶段、耗时、数量、错误类别及脱敏标识。禁止记录凭据、配对码、正文、附件和屏幕内容。

## 6. 功能怎么写

### 从状态的寿命选位置

| 需求 | 首选落点 | 参考 |
|---|---|---|
| 已有页面多一个展示字段 | 从现有模型取值。多端共用且有计算成本时放入对应的纯投影 | `TimelinePresenter`、`SessionListPresentation` |
| 单页读写、分页、取消、重试 | 功能目录内的 Controller 提供只读状态和明确方法。纯界面状态留在 Compose | [GitPanelController](../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/git/GitPanelController.kt)、`StatsController` |
| 多页或通知共用的事实 | 由现有 Store 统一合并，按消费者输出窄的只读流 | `SessionStore`、`PluginApprovalStore` |
| 新路由或布局 | 入口传目标 ID 和回调，页面只依赖需要的状态。跨功能跳转交由页面栈 | `RiffetNavigation`、`PageStack` |
| 权限、系统启动、后台执行 | 宿主适配系统 API，向共享层返回可判断的结果。权限必须在执行时复核 | `RiffetDevice`、`RiffetSyncService` |
| 新协议 | 先核对服务端契约、路由授权、旧端缺省和预算，后接入 client，再接各端 | `RiffetApiFiles.kt`、`ServerRoutes`、`RiffetJson` |

**功能入口负责连接，页面负责显示。** 入口从上一级取得已绑定目标的依赖，订阅页面所需的状态，传入值和动作。一次点击只进一个命令入口。可以直接表达为方法的动作不额外建事件总线。跨重建仍需处理的确认、失败和未提交内容必须可从状态恢复。短暂反馈留在当前访问。

**按变化频率切开会话页。** 顶层只订阅当前目标、布局和面板开关。列表按已有 `presentation` 分发。会话正文、活动摘要、速率、审批与输入框分别消费自己需要的输入。只依赖同一份数据且要求原子一致的派生应从同一快照产生。不同流合并时携带会话身份，避免切换瞬间把旧指标贴到新正文。保留 `SessionStore` 的 Swift 入口。

### 文件目录迁移样例

1. **复用** `RiffetApiFiles`、现有目录缓存的读写逻辑、分页参数、错误映射和 `PageStack`。`:client` 的 `ui/files/DirectoryController.kt` 负责目录读取和搜索。Compose 的路径面包屑、搜索框、焦点、回退和滚动仍在 `:shared`。
2. **所有权**由页面访问创建目录控制器。输入是绑定目标的 API、项目、目录和查询。输出含目录项、分页位置、搜索结果、加载和错误。刷新使旧分页失效，搜索模式或词改变只接受最新查询，弹栈取消。缓存随入口装载创建，按所有者和项目隔离。移除进程级可写集合。由 Android 宿主向 `CacheRegistry` 登记一次，回调只访问当前缓存，避免持有旧实例。client 只提供统计与清理方法。
3. **验证**先触发加载下一页，再刷新并切换服务器，最后返回旧分页结果。新目录与缓存不能被追加。使用现有 1 MB 日志场景量首次打开与快滑。编辑保存另按写操作验证。
4. **删除** `DirectoryPage` 内的请求、合并、重复加载标记与搜索定时逻辑，搜索等待只留一处。写能力使用目标服务器已协商的协议特性，缺少上游信号时在 client 补齐。不要由每个预览页单独拉取 bootstrap。

## 7. 性能是每条数据路径的验收条件

预算以 [Android 流畅度规范](android-performance.md) 和 [资源规范](performance.md) 为准。容量从 [budgets.ts](../../packages/contracts/src/budgets.ts) 生成。以下是改动时选择测量场景的规则。

| 路径 | 执行和发布 | 如何判断 |
|---|---|---|
| 启动 | 主线程只装配首屏必要依赖。恢复令牌、列表、索引分阶段。缓存首屏可读后再校验远端。 | 分开记录未配对、已配对有缓存、离线恢复。冷启动三次各 ≤ 400 ms。另记列表可操作、会话可输入和首次在线追平时间。 |
| 列表 | 保留单一写入者。后台对不可变输入做合并、索引、排序和摘要，提交前校验输入版本。过期就从最新输入重算或重读，不能跳过增量。 | 千级会话以上，至少两个运行。关注更新至可见的延迟、快捷方式计算、隐藏页重组。滚动中等待状态应在客户端收到后 1 秒内可见。 |
| 时间线与输入 | 复用稳定行对象，在后台 prepare 会改变行高的结果。键盘按布局阶段读取。普通刷新可在滚动结束时一次提交最新值。 | 260 轮、连续分页、流式追加、键盘、输入 60 字符。打开会话单帧 ≤ 50 ms。持续交互按刷新周期计，掉帧 ≤ 5%。 |
| 文件、终端、图片 | 文本切行、高亮、diff 和解码移出主线程。只组合可见行。大资源按尺寸取用，滚动停下再建重型视图。 | 覆盖大编辑、大输出、日志、截图组和终端 resize。单次展开 ≤ 32 ms。检查滚动锚点、缓存峰值和退出后的释放。 |
| 待机与后台 | 隐藏页依 `collectAsStateWhileShown` 等已有机制降频，暂停不可见动画。重要命令继续由数据层处理。 | 无可见动效的静止页 0 帧。断线 30 秒 CPU ≤ 0.5 秒。切服、后台恢复后旧任务和打开的文件句柄不能持续累积。 |

### 调度与测量

- **主线程**处理窗口、手势、轻量状态提交与系统交互。**Default** 处理解码、全量排序和投影。**IO** 处理阻塞磁盘操作。调度切换放在实际执行工作的层。已能挂起且主线程安全的客户端调用无需再包一层线程切换。
- 保持当前状态变更的顺序。先把纯计算移出写入者。若发布时的大对象比较仍是瓶颈，再把该组状态的全部写入移到同一串行执行路径。逐一检查同步读取、挂起期间的交错和取消，禁止把共享可变集合直接交给后台并发修改。
- 资源新增时写清容量、键、淘汰与清理时机，沿用 `CacheRegistry`。持久命令、缓存、全文索引各自处理损坏和版本升级。内存压力先回收不可见派生、大图与可重建缓存。超出预算的新任务应等待、拒绝或从游标恢复，具体选择取决于协议。
- 用 benchmark 包在同设备、系统、刷新率、编译模式和数据规模下做前后对照。无障碍开、关各测一次。记录整帧分位数、最大值、超预算帧数和样本数。超过 gfxinfo 最近 120 帧的场景拆开测或用 Perfetto。保留最慢帧的主线程和渲染线程证据。
- 先复用 `ClientPerf.measure("client.present")`、`riffet.sync.build`、`riffet.cache.load` 和 `RiffetLifecycle`。确认采集端已启用，缺失的指标记为未测。按输入到达、状态提交、投影完成、下一可见帧分段定位。恢复类问题另记队列峰值、重拨原因和仍存活的订阅数。
- 基准稳定后，若启动或关键路径仍受编译影响，再单独试验 Macrobenchmark 和应用 Baseline Profile。用同一旅程比较无预编译、部分编译启用与禁用配置文件、完整编译。以首帧和可操作时间的重复测量决定是否引入，连同 APK 大小、CI 成本和维护责任一起评审。

## 8. 迁移与长期维护

**新功能立即按目标边界落位。已有行为一次迁一条路径。** 每个小改动只有一个生效的写入者，能单独撤回。跨端或存储变更先确立兼容读法与回退条件，再切换写入。独立的功能改动可以并行，下面的顺序用于安排系统性重构。

| 批次 | 最小可交付内容 | 完成证据与回退 |
|---|---|---|
| 0 · 基线 | 保留协议差异测试与依赖检查。补帧采样有效性和已配对、离线、流式与切服数据。 | 五组 JVM 测试、benchmark 构建、同设备原始测量。未测场景保留空缺。 |
| 1 · 恢复与归属 | 数据侧分步修复日志与游标匹配、索引版本对账、同目录终写顺序。宿主侧先改主转录 presenter 的装配和释放，再处理页面回调、对端归属、预填、设备回执与预约。 | 中断后错误续传与孤立命中均为 0。重建、A → B → A、解绑同 ID、同名调用、旧草稿分别验收。格式迁移单独评审，归属不明的旧任务不自动执行。 |
| 2 · 可靠交付 | 统一字节计费和流恢复。将 Outbox 的读、存、删迁出主线程。分别限制终端输入、日志、文件缓存和并发下载。 | 扩展现有溢出、重连和幂等用例。注入落盘失败、发送后断线和进程重启。保留原命令身份，同一请求远端副作用至多一次。 |
| 3 · 高频更新 | 列表后台合并和快捷方式摘要、转录与速率分离、流式前缀复用、预热与可见性分开交付。 | 每项对比 §7 对应场景。任何优先更新丢失、滚动跳动或帧回退均撤回对应变更。 |
| 4 · 功能迁移 | 文件目录先行，再按改动频率迁移团队、项目主页和会话操作。保留已有控制器与平台入口。 | 页面删除原请求和重复状态，手机和平板同一操作只执行一次。移除旧调用后再收紧依赖。 |
| 5 · 按证据拆模块 | 评估设计系统的编译隔离、公共 API、资源生成和启动优化。 | 比较编译任务、构建耗时、包体及真机读数。达不到预期就停止在包边界。 |

### 每次改动怎么验收

1. 开工运行 `pnpm aif context <改动路径>`，明确谁创建、谁写、按什么身份、何时释放、迟到写给谁。出现 [AIF §5.1.2](aif.md) 的情形时，按 §6 样例写清复用点、所有权、验证以及删除项和上游信号。
2. 选择离风险最近的现有验证。路由与授权看 `LinkedServerRoutingTest`、`RiffetApiAuthTest`、`DeviceGateTest`。流和持久化看 `CollectBoundedTest`、`SyncStreamTest`、`SessionSyncTest`、`TimelineCacheTest`、`NativeSendOutboxTest`。只为未覆盖的协议、隔离、幂等、并发或恢复风险补代表用例。
3. 运行 `pnpm verify <改动路径>`。触及跨模块边界时，在 `apps/mobile` 运行 `./gradlew :contracts:jvmTest :core:jvmTest :terminal:jvmTest :client:jvmTest :shared:jvmTest`。改宿主需编译 APK。改共享 API 或框架导出需在 Apple 构建环境检查 iOS、macOS 消费端。性能按 [场景清单](android-performance.md#4-场景回归清单) 选择并附原始数据。
4. `pnpm check:compose` 检查生产源码的显式导入。设计和主题层不得依赖 app、timeline、settings。共享逻辑不导入 Compose，Android 界面与宿主仅平台图片适配器可直接导入 Ktor 客户端，设计组件不导入 `RiffetApi` 或 `SessionStore`。类型穿透、作用域误用和跨页面回写仍需代码审查与运行验证。
5. 变更边界或技术选型时，同一改动更新本文、受影响模块入口与可自动识别的检查。记录原约束、可复现的问题、比较结果、迁移和撤回方式。迁移完成就删除对应现状和过渡路径。性能预算、设计变量和线上协议继续由各自规范维护。
