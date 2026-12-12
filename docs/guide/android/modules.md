# Android 模块、功能边界与状态所有权

[返回 Android 架构](../android-architecture.md) · 调研基线 `e9828f8f` · 2026-12-12

**实施结果**　宿主显式引用 client 等直接依赖。窗口、可见性、图片和文件预览分别归设计、主题、平台和预览包。新增 `InstalledWorkbench`、`RiffetNavigation`、`DirectoryController`、`SessionListProjection`，沿用六个 Gradle 工程。依赖方向由 `pnpm check:compose` 检查显式导入。 下文保留重构前的证据和后续验收条件。

**现在保留六个 Gradle 工程。先让宿主声明实际依赖，拆开窗口、图片和预览的反向引用，再用增量构建对照决定是否独立编译。** 模块边界最先要解决的问题是同一份业务状态被多个页面写入。编译时间是另一项独立验收。

## 1. 三种实现分别解决什么问题

| 一手证据 | 取用的机制 | Riffet 的约束 |
|---|---|---|
| Now in Android 的 [模块设计](https://github.com/android/nowinandroid/blob/2982e63cb691ad49cd009aab43dc206fee6699c2/docs/ModularizationLearningJourney.md) 将导航键和实现拆开。[ForYouViewModel](https://github.com/android/nowinandroid/blob/2982e63cb691ad49cd009aab43dc206fee6699c2/feature/foryou/impl/src/main/kotlin/com/google/samples/apps/nowinandroid/feature/foryou/impl/ForYouViewModel.kt) 分开发布深链、信息流、新手引导状态，按订阅共享派生结果。 | 其他功能只传目的地、ID 与动作。状态按独立变化的消费者拆分。 | Riffet 保留隐藏页面，隐藏时订阅可能还在。仅切到 `WhileSubscribed` 无法停止这些工作。继续使用 [VisualWork](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/theme/VisualWork.kt) 的可见性条件。 |
| Slack Circuit 的 [Presenter](https://github.com/slackhq/circuit/blob/4e57ded7eb4d3721a3fd42cd472bfd531ac94377/circuit-runtime-presenter/src/commonMain/kotlin/com/slack/circuit/runtime/presenter/Presenter.kt) 在组合中返回状态，[Ui.Content](https://github.com/slackhq/circuit/blob/4e57ded7eb4d3721a3fd42cd472bfd531ac94377/circuit-runtime-ui/src/commonMain/kotlin/com/slack/circuit/runtime/ui/Ui.kt) 仅接状态和修饰符。 | 让页面的渲染部分能靠值和动作独立调用。 | 共享投影还服务 Swift、通知和后台同步。跨端沿用 Kotlin Flow，Compose 只在 Android 入口做适配。暂不引入第二套导航、Presenter 运行时或依赖注入框架。 |
| Firefox Android 的 [Store.dispatch](https://github.com/mozilla-firefox/firefox/blob/6db35b8f6d30d573a2814f1e9bf91e6464e519f2/mobile/android/android-components/components/lib/state/src/main/java/mozilla/components/lib/state/Store.kt) 在同步区内调用中间件和 reducer，状态变更后通知订阅者。源码提醒长任务会拖慢其他消费者。 | 需要同时成立的数据由同一处提交。 | [StateStore](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/StoreState.kt) 已有 epoch 和 dial 校验。变换中只做纯计算，命令发起、持久化和通知留在外层。列表、终端和当前会话不共享一个全局锁。 |

## 2. 依赖图里有两类容易混淆的边

**源码引用。** 在 `:shared/commonMain` 里，41 个 Kotlin 文件显式导入 `RiffetApi`，18 个导入 `SessionStore`，直接导入 Ktor client 的只有 `TimelineImages.kt`。因此只查 Ktor 导入仍会放过页面直接访问业务 API 的情形。计数按文件去重，不覆盖同包访问或全限定名。可以在仓库根运行下列命令复核。

```sh
base=apps/mobile/shared/src/commonMain/kotlin
for name in 'riffet\.shared\.RiffetApi' 'riffet\.ui\.state\.SessionStore' 'io\.ktor\.client\..*'
do
  rg -l -g '*.kt' "^import $name( |$)" "$base" | wc -l
done
```

**编译依赖。** [宿主](../../../apps/mobile/androidApp/build.gradle.kts) 只声明 `:shared` 一个工程依赖，却直接使用 client 的日志、配对、缓存和设备类。下面的对照在临时副本完成，使用 JDK 21、compileSdk 37 和同一套 Kotlin 源码。命令为 `./gradlew --offline :androidApp:compileBenchmarkKotlin`。配置变化逐行累加。

| 改动 | 观察 |
|---|---|
| 原配置 | 通过，编译任务命中缓存。 |
| 仅将 shared 对 client 的 `api` 改为 `implementation` | 编译失败。`AccessibilityControl.kt` 无法解析 `AccessibilityState`、`AppLog`。 |
| 宿主直接声明 `implementation(project(":client"))` 和 `implementation(project(":contracts"))` | 编译通过。此步同时声明两项，未单独证明二者都必需。 |
| 再将 shared 的 Ktor core 改为 `implementation`，加 `--rerun` 强制执行宿主编译 | 编译通过。`:androidApp:dependencyInsight --configuration benchmarkCompileClasspath --dependency ktor-client-core` 仍显示经 client 引入 Ktor 3.6.0。 |

该实验只验证当前宿主的编译可见性。没测编译加速，没验证外部消费者。正式改动先检查 [Gradle API 暴露规则](https://docs.gradle.org/current/userguide/java_library_plugin.html) 和 [Kotlin/Native 框架导出](https://kotlinlang.org/docs/multiplatform/multiplatform-build-native-binaries.html)。

- [RiffetApp](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/app/RiffetApp.kt) 的公开参数仍有 `SessionStore`、`RiffetConnection`、`RiffetApi`。保留 shared 对 client 的公开依赖，直至收窄公开入口。宿主直接声明所用模块能让依赖更清晰。
- [TerminalSurfaceState](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/terminal/TerminalCanvas.kt) 暴露模拟器。[createRiffetHttpClient](../../../apps/mobile/client/src/commonMain/kotlin/riffet/shared/RiffetClient.kt) 返回 Ktor 类型。两者先审查外部调用方，再考虑降低可见性。保持 [RiffetKit](../../../apps/mobile/client/build.gradle.kts) 导出 core 和 contracts。

## 3. 先改哪些文件

以下路径是包之间的直接引用。当前它们在同一 Gradle 工程，物理拆分时才会成为工程循环。按文件所在目录和导入命名空间计数，存在跨工程同包类型，迁移时以声明位置为准。

| 相互引用 | 最小改动 | 可以删除什么 |
|---|---|---|
| design → app 的 `Dialogs` 读取自适应窗口。app → design 有 12 个文件。 | 窗口测量留在宿主。把已有布局结果和弹窗参数交给设计组件。 | 设计层对页面路由所在包的直接引用。 |
| design → timeline 的 `OwnerAvatar` 读取图片加载器。timeline → design 有 15 个文件。 | 把现有 Coil 装配与资源身份处理从转录移到 shared 图片适配处，头像和转录复用。 | 头像对转录的引用，以及其他独立加载器的需要。 |
| design 有 19 个文件引用 theme，反向有 4 个。`VisualWork` 还依赖 app 与 timeline。 | 先让基础主题和组件留在一起。外观选择页面移回设置，减弱动效由窗口提供。页面可见性仍由页面栈决定。 | 基础主题对设置页和转录的依赖。 |
| files 的 `FilesPanel`、`HtmlPreview` 读取 timeline 的图片、代码高亮、进度和颜色助手。转录又使用 files 的 PDF 和 HTML 平台入口。 | 共用的预览、图片和高亮与业务操作分开。PDF 和 HTML 沿用已有 expect/actual。纯格式化仍留 client。 | 文件浏览与时间线对彼此页面实现的依赖。 |

核对入口见 [Dialogs](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/design/Dialogs.kt)、[OwnerAvatar](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/design/OwnerAvatar.kt)、[主题](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/theme/RiffetTheme.kt)、[FilesPanel](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/files/FilesPanel.kt) 和 [Attachments](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/Attachments.kt)。

## 4. 第一条业务路径怎么交付

用文件目录验证边界。下表是职责约定，具体方法名沿用已有代码。

| 调用者 | 输入 | 结果和有效期 |
|---|---|---|
| 功能入口 | 绑定的 API、项目、路径、页面访问 | 构造一次控制器。返回栈仍保留该访问时复用。目标变更使旧查询失效。 |
| 目录控制器 | 刷新、加载下一页、查询词和模式 | 同一次查询只允许一个相同页请求。刷新后旧分页无权追加。查询取消不覆盖新错误。控制器输出一份一致的列表状态。 |
| 渲染函数 | 只读目录状态与打开、重试、返回回调 | 页面自己维护焦点和滚动。文件编辑结果由原目标接收。页面不读取全局当前服务器。 |

沿用 [主设计的文件案例](../android-architecture.md#文件目录迁移样例)。同一改动删除页面旧请求和重复状态。验收要求新渲染函数没有 API 参数，刷新与旧分页交错仍只发布新目录，进出双窗格只产生一次写入。跨平台公共签名有变化时先编译 Apple 宿主。

**物理拆分的判据。** 在同一机器与依赖缓存、相同 Gradle 选项下，分别测空改动、控件私有实现、文件页私有实现、公开签名变化。每组预热后交替跑两方案各 10 次，记录编译任务集合、缓存命中、中位数、最慢两次和 APK 体积。候选模块必须消除对应反向引用。若目标是缩短构建，还须看到无关编译任务消失、耗时收益超过同配置重复运行的波动。否则在包级结束迁移。任何一次拆分都保留可单独回退的构建提交。
