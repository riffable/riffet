---
module: mobile.android
verify:
  - apps/mobile/gradlew -p apps/mobile :androidApp:testDebugUnitTest
  - pnpm check:perf
  - pnpm check:mobile-strings
---

## 职责

Android 应用壳：进程与前台服务、通知、系统入口、无障碍与设备能力执行。界面在 `:shared`，同步与 API 在 `:client`。

## 入口

- 新增后台监听或通知触发 → `src/main/kotlin/riffet/android/RiffetHost.kt#RiffetHost`，通知构造在 `src/main/kotlin/riffet/android/RiffetNotifier.kt#RiffetNotifier`。
- 新增前台服务行为 → `src/main/kotlin/riffet/android/RiffetSyncService.kt#RiffetSyncService`。
- 新增设备能力 → `src/main/kotlin/riffet/android/RiffetDevice.kt#RiffetDevice`，需要本人确认的动作经 `src/main/kotlin/riffet/android/ScreenActionGate.kt#ScreenActionGate`。
- 新增预约唤醒 → `src/main/kotlin/riffet/android/DeviceLeases.kt#AndroidLeaseScheduler`。
- 新增启动入口或快捷方式 → `src/main/kotlin/riffet/android/RiffetActivity.kt` 与 `src/main/kotlin/riffet/android/RiffetShortcuts.kt`。

## 不变量

- 会话仓库与列表轮询归 `RiffetHost` 持有，页面销毁不关闭；前台服务（`src/main/kotlin/riffet/android/RiffetHost.kt#syncKeepAlive`）在三种情况下保留：有回合进行、Agent 可能调用这台设备、App 在前台且会话流打开；三者都不成立后再留 `STOP_GRACE_MILLIS`（15 秒）让回合结束的通知读完回复。
- 设备能力只在服务端授权且本人确认之后执行；无障碍服务只处理这类动作，不读取其他内容。
- 不依赖 FCM 等公网推送中继，通知来自应用自己观察到的变化。
- 用户可见文字走 `res`，中英文同步。
- `RiffetActivity` 只有一个实例（`singleTask`）：导航和返回分发归进程（`RiffetHost`）持有，第二个实例会为同一页再注册一个返回目标，系统返回交给看不见的那个窗口。新的启动入口经 `onNewIntent` 进来。
- 启动与切页热路径依赖 `src/main/baseline-prof.txt`、`src/main/baselineProfiles/startup-prof.txt` 与 `android.experimental.r8.dex-startup-optimization=true`（`apps/mobile/gradle.properties`），由 `pnpm check:android-profiles` 与 `:androidApp:assembleBenchmark` 校验。

## 外部行为

- `RiffetHost` 随装载实例管理 `ImageFileBinding`。Activity 重建保留读取。

- 画布等首帧，断线抬指。Android 16 注入触摸设备号可能为 -1。
- 手势前查取消。启动只见系统栏则补读。仅按未封禁完整包名查版本和安装器。
- `src/main/kotlin/riffet/android/ScreenConditions.kt` 首击前校验整批 `screen.act.conditional`。身份复查回全屏。等待不改 `ScreenRefs.sentId`。仅动作后末步 `wait_for` 可等空窗或单一无根应用窗。`tap_when` 只点唯一目标，复用时核对标签。手势前查位置和遮挡，聚焦后查原节点、原文和唯一性。`wait_change` 和 `guard` 对照已送达观察，有变即停。断线、接管或回读失败时操作可能已生效。
- 仅 `tap_when` 接受空 `guard.label`。两次均须按 `resourceId` 唯一匹配同一非敏感控件，原文和描述皆空，空格不算空。
- 条件单击和滚动带 `ref`、`observe: true`，换行或目标行勾选变化即停。唯一容器只滚一次。前台暂空补读一次。同窗新增控件占多数且旧控件消失时，单步 `wait_stable` 回全屏，单击需原按钮消失。
- 后台无需保活时，`RiffetHost.updateProbes` 暂停额外地址探测和局域网发现。已有连接、重试和通知继续。回前台或需保活时恢复，系统断网则等恢复。
- 预约闹钟按配对、预约 ID 和时间核对，只能唤醒连接一次。晚到时仍可重连，设备动作只认服务端有效调用。切服暂停原闹钟，删除任意配对或重新配对更换身份后清除原预约和回执。
- Activity 重建复用同一份 InstalledWorkbench。切服先使原装载失效，列表和转录的新读写等待旧装载收尾。已读与通知共用实际可见、获得焦点的会话。前台服务需要核对启动结果和系统回调。
- 列表轮询、状态栏进度和通知准备随本次装载取消。切服后回来的旧结果不能更新当前服务器。相同来源和会话的通知最多保留一次准备读取。状态变化、已读或操作回执会使旧读取失效，用户发送和确认仍由接收器执行。入口已拒绝设备时，停止从通知发送或确认，挂起后回来的摘要和回执也不再显示。仅离线或互联服务器拒绝访问时保留通知能力。

- 需要通知、前台服务与按需开启的无障碍权限；签名只用仓库 debug keystore。
- 设计见 `docs/MOBILE.md` 与 `docs/DEVICES.md`。

## 排障

- 插件按活动应用窗核对树的包名与窗口 ID，换窗即弃。
- 批量点按报 `DEVICE_STOPPED`，查 benchmark 的 `ControlStep`，对照 `clickStartMs`–`clickEndMs` 与 `ACTION_OUTSIDE` 的 `outsideMs`。`deliveredMs` 只用于排查送达延迟。无障碍点击的合成触摸可能延迟，按发生时间在本批匹配一次。手势及其延迟期也只忽略非物理触屏，物理触摸仍要急停。
- 条件步骤读树时遇变化须重读。动画持续刷新时，原期限内连续两次命中同一唯一目标即可继续。
- 活动窗口的节点或观察元素超过上限时，条件批次以 `SCREEN_CHANGED` 停止。条件发送只认该窗口唯一的可编辑草稿，确认前后核对输入框和完整原文，禁止用截短、合并空白后的观察文字确认发送。
- Android 11 起，进程启动时按退出时间补录本应用主进程的系统记录。原生崩溃看 `[exit]` 的 `reason=CRASH_NATIVE`、`status` 信号和 `at` 退出时间（UTC）。内存为系统最后一次采样，0 表示未采到。系统描述与原始崩溃转储可能包含会话正文，不写入日志。
- `RiffetHost` 第一次访问可以来自应用启动时的后台线程。静态字段只建不依赖 Android 上下文的进程状态。用到上下文、权限、设备或窗口的工作放到 `initialize` 或实际入口。类初始化中等待主线程会和主线程首次访问同一个类互相阻塞。
- 帧回调只读取本次指标。温度监听和帧监听跟随工作台窗口，晚到的回调不得更新已关闭的窗口。任一监听不可用时其他信号继续工作。窗口停止后撤销热状态观察，后台可选工作按一个名额串行，服务冷启也能执行。调度异常先核对 `riffet.tempo.pressure.*` 和设备档位。
- 延后的一次性任务进本次装载的 [Tempo](../../../docs/guide/android/startup.md)。通知和设备唤醒可以没有窗口，恢复配对、首刷和服务响应不能等待内容帧。启动前已按下的手势由 Activity 观察，页面挂载后才监听会遗漏按下事件。
- 恢复窗口的原生图标可能成为系统首帧。排查首页延迟时分别看 `WORKBENCH_DRAW`、`CONTENT` 和系统 Fully drawn。`ReportDrawnWhen` 仍要等待配对、配色和列表可用。窗口只等待自己需要的自定义配色，内置配色的读取依赖内容绘制，提前等待会互相阻塞。
- 设备权限观察器随进程注册。若设备请求先到，必须在首次权限快照前完成注册。前台服务可以先于工作台启动，保活和仓库观察都要从这两个入口触发，进程内只注册一次。通知语言变化时要更新已创建的渠道，即使本进程没有已发通知。
- 默认 benchmark 与 release 使用同一套 R8 优化。采样需要可读调用栈时另加 `-Priffet.benchmark.readableStacks=true`，记录构建模式，性能对照两组保持一致。

- 后台收不到完成通知：看 `RiffetSyncService` 是否因无进行中回合而停止，以及系统电池限制。
- 切网络后连接停在旧状态：看 `RiffetHost` 的网络回调与 `:client` 的重连。
- 系统返回键在某页无效、页面左上角的返回却能用：`adb shell dumpsys activity activities` 看任务里是不是有两条 `RiffetActivity`/`MainActivity` 记录。
