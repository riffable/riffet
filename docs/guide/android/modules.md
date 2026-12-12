# Android 模块、功能边界与状态所有权

[返回 Android 架构](../android-architecture.md) · [工程清单](../../../apps/mobile/settings.gradle.kts) · [边界检查](../../../scripts/check-compose-pitfalls.mjs)

**保留六个工程。** 契约、纯规则、终端和无界面客户端已有不同的消费方与独立测试。Apple 通过 `:client` 导出的 RiffetKit 消费 `:core` 和 `:contracts`。Android 的系统入口和 Compose 则分属宿主与 `:shared`。现有十条直接工程边没有环。功能包仍有双向引用，尚无把这些包独立编译后改善增量构建的对照。

## 1. 三种实现分别解决什么问题

| 一手证据 | 取用的机制 | Riffet 的约束 |
|---|---|---|
| Now in Android 的 [模块设计](https://github.com/android/nowinandroid/blob/2982e63cb691ad49cd009aab43dc206fee6699c2/docs/ModularizationLearningJourney.md) 将导航键和实现拆开。[ForYouViewModel](https://github.com/android/nowinandroid/blob/2982e63cb691ad49cd009aab43dc206fee6699c2/feature/foryou/impl/src/main/kotlin/com/google/samples/apps/nowinandroid/feature/foryou/impl/ForYouViewModel.kt) 分开发布深链、信息流、新手引导状态，按订阅共享派生结果。 | 其他功能只传目的地、ID 与动作。状态按独立变化的消费者拆分。 | Riffet 保留隐藏页面，隐藏时订阅可能还在。仅切到 `WhileSubscribed` 无法停止这些工作。继续使用 [VisualWork](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/theme/VisualWork.kt) 的可见性条件。 |
| Slack Circuit 的 [Presenter](https://github.com/slackhq/circuit/blob/4e57ded7eb4d3721a3fd42cd472bfd531ac94377/circuit-runtime-presenter/src/commonMain/kotlin/com/slack/circuit/runtime/presenter/Presenter.kt) 在组合中返回状态，[Ui.Content](https://github.com/slackhq/circuit/blob/4e57ded7eb4d3721a3fd42cd472bfd531ac94377/circuit-runtime-ui/src/commonMain/kotlin/com/slack/circuit/runtime/ui/Ui.kt) 仅接状态和修饰符。 | 让页面的渲染部分能靠值和动作独立调用。 | 共享投影还服务 Swift、通知和后台同步。跨端沿用 Kotlin Flow，Compose 只在 Android 入口做适配。暂不引入第二套导航、Presenter 运行时或依赖注入框架。 |
| Firefox Android 的 [Store.dispatch](https://github.com/mozilla-firefox/firefox/blob/6db35b8f6d30d573a2814f1e9bf91e6464e519f2/mobile/android/android-components/components/lib/state/src/main/java/mozilla/components/lib/state/Store.kt) 在同步区内调用中间件和 reducer，状态变更后通知订阅者。源码提醒长任务会拖慢其他消费者。 | 需要同时成立的数据由同一处提交。 | [StateStore](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/StoreState.kt) 已有 epoch 和 dial 校验。变换中只做纯计算，命令发起、持久化和通知留在外层。列表、终端和当前会话不共享一个全局锁。 |

## 2. 依赖图里有两类容易混淆的边

**直接工程依赖。** 与[架构总图](../android-architecture.md#3-模块与依赖方向)一致。`:androidApp` 用 `implementation` 引用 `:shared`、`:client` 和 `:contracts`。`:shared` 用 `api` 暴露 `:client`、`:contracts`、`:core` 和 `:terminal`。`:client` 公开 `:contracts` 与 `:core`，后者公开 `:contracts`。`export` 表示框架导出，不能把三个 Apple 目标上的重复声明计作额外的工程边。

**源码引用。** 以下按 `10c47f83`、`80786ca5` 和本轮改动分别在干净快照复查。仅统计 Android 宿主的 `main` 和 KMP 的 `androidMain`、`commonMain` 生产源集，不含其他平台实现和测试。只计 Kotlin 文件，排除文件名含 `.generated.` 的文件。每列按文件去重。行数按换行符计，含空行和注释，与 AIF 有效行口径不同。

| 范围 | `10c47f83` | `80786ca5` | 本轮 |
|---|---:|---:|---:|
| 六工程生产文件 | 501 | 506 | 512 |
| `:androidApp` / `:shared` / `:client` | 20 / 272 / 156 | 21 / 275 / 157 | 21 / 278 / 160 |
| `:contracts` / `:core` / `:terminal` | 29 / 13 / 11 | 29 / 13 / 11 | 29 / 13 / 11 |
| 超过 1,000 行的文件 | 17 | 17 | 16 |
| `:shared` 在 ui/app 外显式导入 ui.app | 57 | 57 | 3 |
| `:shared` 显式导入 RiffetApi / SessionStore | 44 / 21 | 45 / 21 | 46 / 22 |
| 未导入、直接写全限定名的额外文件 | 1 / 1 | 1 / 1 | 1 / 1 |
| design 或 theme 的代码提及 RiffetApi / SessionStore | 3 / 0 | 0 / 0 | 0 / 0 |

在仓库根目录的干净检出中执行以下命令。最后两条列出原始匹配，需剔除注释、字面量和已经导入该类型的文件。

```sh
rg '^\s*(api|implementation)\(project\(' apps/mobile/*/build.gradle.kts
sources() {
  rg --files --no-ignore apps/mobile/*/src -g '*.kt' -g '!*.generated.*' | grep -E '/src/(main|androidMain|commonMain)/'
}
sources | cut -d/ -f3 | sort | uniq -c
sources | xargs wc -l | sort -rn | head -19
cd apps/mobile/shared/src
for name in 'riffet\.shared\.RiffetApi' 'riffet\.ui\.state\.SessionStore' 'io\.ktor\.client\..*'
do
  rg -l -g '*.kt' -g '!*.generated.*' "^import $name( |$)" commonMain androidMain | wc -l
done
rg -l -g '*.kt' -g '!*.generated.*' '^import riffet\.ui\.app\.' commonMain androidMain | grep -v '/ui/app/' | wc -l
rg -l -g '*.kt' '^import riffet\.ui\.theme\.' commonMain androidMain | grep '/ui/design/' | wc -l
rg -l -g '*.kt' '^import riffet\.ui\.design\.' commonMain androidMain | grep '/ui/theme/' | wc -l
rg -n -g '*.kt' -g '!*.generated.*' '\briffet\.(shared\.RiffetApi|ui\.state\.SessionStore)\b' commonMain androidMain | grep -v ':import '
rg -n -g '*.kt' '\b(RiffetApi|SessionStore)\b' commonMain androidMain | grep -E '/ui/(theme|design)/' || true
```

[PluginPageView](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/plugins/PluginPageView.kt) 的参数和 [TimelinePrimitives](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/TimelinePrimitives.kt) 的 CompositionLocal 分别使用全限定名。`ActivityRows.kt` 仅在注释引用后者。与 `80786ca5` 相比，新增的 API 和 Store 导入分别位于拆出的 `Workbench.kt` 和 `WorkbenchNavigation.kt`。上述扫描能定位审查范围，不统计请求次数、二进制 ABI 或动态调用。

**公开面。** [RiffetApp](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/app/RiffetApp.kt) 公开 `InstalledWorkbench` 和 `RiffetConnection`，前者又持有 `RiffetApi`、`SessionStore`。[TerminalSurfaceState](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/terminal/TerminalCanvas.kt) 暴露模拟器。[createRiffetHttpClient](../../../apps/mobile/client/src/commonMain/kotlin/riffet/shared/RiffetClient.kt) 返回 Ktor 类型。[client](../../../apps/mobile/client/build.gradle.kts) 的 Ktor core、协程和序列化仍是 `api`。[shared](../../../apps/mobile/shared/build.gradle.kts) 的 Ktor 声明改为 `implementation` 后，宿主仍可能经 client 看见它。显式导入 Ktor client 的界面文件只有 [RiffetImages](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/platform/RiffetImages.kt)。

**早期隔离编译记录。** 在 `e9828f8f` 的临时副本中，[宿主](../../../apps/mobile/androidApp/build.gradle.kts) 当时只声明 shared。使用 JDK 21、compileSdk 37 和同一套 Kotlin 源码，运行 `./gradlew --offline :androidApp:compileBenchmarkKotlin`。下表的配置变化逐行累加。

| 改动 | 观察 |
|---|---|
| 原配置 | 通过，编译任务命中缓存。 |
| 仅将 shared 对 client 的 `api` 改为 `implementation` | 编译失败。`AccessibilityControl.kt` 无法解析 `AccessibilityState`、`AppLog`。 |
| 宿主直接声明 `implementation(project(":client"))` 和 `implementation(project(":contracts"))` | 编译通过。此步同时声明两项，未单独证明二者都必需。 |
| 再将 shared 的 Ktor core 改为 `implementation`，加 `--rerun` 强制执行宿主编译 | 编译通过。`:androidApp:dependencyInsight --configuration benchmarkCompileClasspath --dependency ktor-client-core` 仍显示经 client 引入 Ktor 3.6.0。 |

该实验仅验证当时的编译可见性。调整公开签名前，检查 [Gradle API 暴露规则](https://docs.gradle.org/current/userguide/java_library_plugin.html)、[Kotlin/Native 框架导出](https://kotlinlang.org/docs/multiplatform/multiplatform-build-native-binaries.html) 和外部调用方。

## 3. 先改哪些文件

- **装配与业务。** `RiffetApp.kt` 从 1,617 行降至 546 行，负责连接和装载。[Workbench](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/app/Workbench.kt) 装配页签和功能入口，[WorkbenchNavigation](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/app/WorkbenchNavigation.kt) 恢复导航并处理等待中的链接。返回栈、页面容器、顶栏和提示统一由 [ui/page](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/page/PageHost.kt) 提供。功能页通过值和回调接入工作台。
- **仍有三处反向引用。** `Composer.kt` 用生成的快捷键类型，`IconPackState.kt` 用 Tempo，`SettingsNavigation.kt` 用首页页签、团队可用性和标题。边界检查按文件和符号保留现有引用，新增引用需移到装配层。页面基础组件不能依赖工作台。
- **基础层。** 按显式导入统计，20 个 design 文件使用 theme，反向有 4 个。两者先留在同一工程。窗口信息归设计层，图片归平台适配器，文件与转录共用预览能力。外观资源加载和设备绑定由 [ui/app](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/app/AppearanceResources.kt) 负责。主题保留解析、选择状态和偏好。
- **同步。** [SyncDial](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/SyncDial.kt) 持有单次订阅的有界队列。[LaneRows](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/LaneRows.kt) 持有行窗口和已应用游标，[MainLane](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/MainLane.kt) 构建主转录并跟踪待发布的变更。`SessionSync.kt` 保留拨号、分页和发布，从 1,436 行降至 967 行。`SessionStore.kt` 把列表推送交给 `SessionLists.kt`，每台服务器的全量读取、增量合并和并发请求由 [SessionReads](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/SessionReads.kt) 统一处理。列表里的项目、团队和本地写入仍由 `SessionLists` 协调。
- **持续检查。** `pnpm check:compose` 检查逻辑模块导入 Compose、宿主和界面导入 Ktor client、design/theme 导入 app、timeline、settings。对 design/theme 另查 `RiffetApi` 和 `SessionStore` 标识符，覆盖别名导入、全限定引用和通配导入后的显式类型。它仍是文本规则，无法证明推断类型、跨包转发、反射或生命周期正确。新增隐式依赖须审查具体调用方和公开签名。

核对入口见 [Dialogs](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/design/Dialogs.kt)、[OwnerAvatar](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/design/OwnerAvatar.kt)、[主题](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/theme/RiffetTheme.kt)、[FilesPanel](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/files/FilesPanel.kt) 和 [Attachments](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/Attachments.kt)。

## 4. 第一条业务路径怎么交付

用文件目录验证边界。下表是职责约定，具体方法名沿用已有代码。

| 调用者 | 输入 | 结果和有效期 |
|---|---|---|
| 功能入口 | 绑定的 API、项目、路径、页面访问 | 构造一次控制器。返回栈仍保留该访问时复用。目标变更使旧查询失效。 |
| 目录控制器 | 刷新、加载下一页、查询词和模式 | 同一次查询只允许一个相同页请求。刷新后旧分页无权追加。查询取消不覆盖新错误。控制器输出一份一致的列表状态。 |
| 渲染函数 | 只读目录状态与打开、重试、返回回调 | 页面自己维护焦点和滚动。文件编辑结果由原目标接收。页面不读取全局当前服务器。 |

沿用[主设计的文件案例](../android-architecture.md#文件目录迁移样例)。同一改动删除页面旧请求和重复状态。验收要求新渲染函数没有 API 参数，刷新与旧分页交错仍只发布新目录，进出双窗格只产生一次写入。跨平台公共签名有变化时先编译 Apple 宿主。

**物理拆分的判据。** 在同一机器与依赖缓存、相同 Gradle 选项下，分别测空改动、控件私有实现、文件页私有实现、公开签名变化。每组预热后交替跑两方案各 10 次，记录编译任务集合、缓存命中、中位数、最慢两次和 APK 体积。候选模块必须消除对应反向引用。若目标是缩短构建，还须看到无关编译任务消失、耗时收益超过同配置重复运行的波动。否则在包级结束迁移。任何一次拆分都保留可单独回退的构建提交。
