# Android 生命周期与系统集成

返回[Android 架构](../android-architecture.md)。以下为当前职责和验收条件。历史评审基线为 `e9828f8f`，设备与版本覆盖见[实测](startup.md#工作台与长会话真机复测)。

**让宿主管理连接的寿命，让窗口报告正在阅读的内容，让 Android 决定服务能否运行。** 用户离开会话后，计算仍在服务端继续。通知依赖客户端能否收到变化。系统收回进程后，下一次打开要能从已确认的进度继续。

## 1. 两个项目如何处理后台工作

| 源码 | 可复用的选择 | Riffet 的适用范围 |
|---|---|---|
| Termux 的 [TermuxActivity](https://github.com/termux/termux-app/blob/29e2f153cbc2434c7a448b16125cd800889ccf15/app/src/main/java/com/termux/app/TermuxActivity.java#L348-L365) 在窗口销毁时解除绑定。[TermuxService.unsetTermuxTerminalSessionClient](https://github.com/termux/termux-app/blob/29e2f153cbc2434c7a448b16125cd800889ccf15/app/src/main/java/com/termux/app/TermuxService.java#L760-L774) 让所有终端会话改用服务持有的回调。 | 窗口只在挂接期间接收界面回调，底层工作有自己的所有者。 | Riffet 的终端进程在远端。本机保留 Host 和 Store，窗口重建只重新挂接。无需为每个会话新建 Android Service。 |
| AntennaPod 的 [Media3PlaybackService.onDestroy](https://github.com/AntennaPod/AntennaPod/blob/69ed9d1822056030546153aca978a64567703164/playback/service/src/main/java/de/danoeh/antennapod/playback/service/Media3PlaybackService.java#L495-L528) 释放播放器、观察者和会话。[FeedUpdateManagerImpl](https://github.com/AntennaPod/AntennaPod/blob/69ed9d1822056030546153aca978a64567703164/net/download/service/src/main/java/de/danoeh/antennapod/net/download/service/feed/FeedUpdateManagerImpl.java#L45-L89) 单独调度订阅更新，按网络条件、工作名和替换规则去重。 | 持续交互和可延迟任务分别管理。 | 实时连接继续使用现有同步层。只有出现可推迟、需跨进程完成、能安全重复的维护任务时，再考虑 [WorkManager 唯一工作](https://developer.android.com/develop/background-work/background-tasks/persistent/how-to/manage-work)。 |

## 2. 什么情况下用户正在阅读

[SessionScreen](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/session/SessionScreen.kt) 通过 [visualWorkActive](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/theme/VisualWork.kt) 核对窗口恢复、页面活跃和焦点。每个阅读者在当前 `InstalledWorkbench` 以独立键登记会话，释放时只移除本次登记。`RiffetHost.isReading` 还检查前台和 store 身份。导航保留的会话可能正被文件页覆盖。

**窗口什么时候停止计算。** [WindowStartedEffect](../../../apps/mobile/shared/src/androidMain/kotlin/riffet/ui/theme/VisualWork.android.kt) 用 `repeatOnLifecycle(STARTED)` 控制高频列表、转录和速率的界面订阅。窗口停止时立即取消收集，保留页面和上次显示的快照。分屏可见但失焦的窗口仍可更新正文。恢复和焦点变化只影响读取这些信号的组件。命令、通知和 SSE 仍由宿主管理。

Android 的 [TimelinePresenter](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/timeline/TimelinePresenter.kt) 按订阅共享展示结果。最后一个订阅者退出后，停止为新帧分组和预处理 Markdown。同一次打开恢复时先沿用已有内容，再从当前窗口追平。即使会话 ID 相同，重新打开后的 epoch 也会阻止上次快照回放。

**谁需要探测地址。** `RiffetHost.updateProbes` 根据当前窗口、保活需求和系统网络限制决定是否运行地址探测。后台没有活跃跟进和设备调用需求时，流继续按原退避重连，暂停额外的地址尝试和 mDNS 发现。系统限制网络时，即使切回前台也要等待解除限制。换网事件仍由宿主记录，回前台通过 `wake` 唤醒等待中的连接。通知和保活服务沿用原有条件。

**谁取消等待。** [RiffetHost](../../../apps/mobile/androidApp/src/main/kotlin/riffet/android/RiffetHost.kt) 按装载启动 `watch`，新观察任务等上一个 `cacheFinalizer` 完成。卸载时先撤下旧实例，再取消子作用域，收尾等待旧订阅退出。新任务只等待安装前捕获的前代，不能在运行时改读可能已等待自身的收尾任务。

[SessionAlertWork](../../../apps/mobile/androidApp/src/main/kotlin/riffet/android/SessionAlertWork.kt) 以入口来源和会话 ID 识别通知槽。新读取替换旧任务，状态变化、归档、撤销和取消会让未完成读取失效。提交和清理都要核对本次任务身份，防止旧请求清掉替代者。取消通知读取时保留真实的回复和审批操作。`SessionAlertWorkTest` 覆盖并发替换与撤销，系统是否真正展示通知需另测。

- 在窗口失焦、被覆盖、退出组合或切服时撤销对应访问。旧窗口注销只能移除自己的登记。双窗格逐个登记，不能由一个全局布尔值覆盖。保留 `singleTask`，先验证分屏与折叠。同一应用同时开多个独立任务需要先把导航和返回分发下移至各窗口。
- 已读、会话提醒和设备提醒共用该判定。审批页按审批目标独立判断。[RiffetNotifier.alert](../../../apps/mobile/androidApp/src/main/kotlin/riffet/android/RiffetNotifier.kt) 等待正文或交互详情期间，读者可能已经进入会话。发出前再次核对原 store、目标状态与阅读集合。返回手势取消时保持原登记。
- [通知操作](../../../apps/mobile/androidApp/src/main/kotlin/riffet/android/RiffetNotificationReceiver.kt) 已有 9 秒处理预算，沿用它和原 store 校验。广播结束或超时后，已落盘的命令按原 ID 核对结果。取消界面等待时保留业务回执。
- [RiffetActivity](../../../apps/mobile/androidApp/src/main/kotlin/riffet/android/RiffetActivity.kt) 的通知、快捷方式和深链在等待恢复前调用 `reserveLaunch`，只有仍是最新的请求才能领取。`RiffetNavigation` 以请求实例区分同一目标的重复打开，访问或入口失效时撤销。收藏目录的迟到结果还需核对原页面与项目。恢复后按当前配对和目标权限核对。重建只恢复 ID 与锚点，外部预填与现有草稿分开。遵循 [Compose 状态保存规则](https://developer.android.com/develop/ui/compose/state-saving)，大对象从本机副本或服务端重新加载。

### 撤销配对与正常离线

已复现的故障是前台撤销配对后，新到的会话和预填链接仍能盖住重新配对页。回归时保留同一份可读缓存，分别验证以下时序。

- **入口明确拒绝凭据。** 先发链接再收到入口 401，以及重新配对页出现后再次发链接，两种顺序都要测。消费导航请求前复核当前装载与授权。已失效的请求不能弹掉或盖住配对页，也不能等下一次配对成功后重放。主、子订阅、分页和预取都应停止。
- **正常离线。** 仍有有效本机配对，只有网络不可达时，允许打开该入口缓存中的会话，恢复网络后按原目标追平。不能因为超时、断网或某个对端的转发请求返回 401 就要求整个入口重新配对。

## 3. 前台服务按实际启动结果运行

[清单](../../../apps/mobile/androidApp/src/main/AndroidManifest.xml#L347-L355) 声明 `dataSync|specialUse|location`。[RiffetSyncService.enterForeground](../../../apps/mobile/androidApp/src/main/kotlin/riffet/android/RiffetSyncService.kt) 从 API 34 起选 specialUse，API 29–33 选 dataSync，API 26–28 用旧签名。设备开关和定位权限允许时尝试追加 location。Android 15 上目标 35 的 [dataSync 后台限额](https://developer.android.com/develop/background-work/services/fgs/timeout) 为 24 小时内共 6 小时。当前 Android 15 路径选的是 specialUse。若改经 Play 分发，需单独核对 [服务类型与用途审查](https://developer.android.com/develop/background-work/services/fgs/service-types)。

[Host](../../../apps/mobile/androidApp/src/main/kotlin/riffet/android/RiffetHost.kt) 已有保活需求判定。凭据有效时，只要满足一个条件就请求保活。三个条件分别是开启后台跟进且有活跃回合、设备可调用、App 在前台且会话流打开。[RiffetDevice.wake](../../../apps/mobile/androidApp/src/main/kotlin/riffet/android/RiffetDevice.kt) 在启动请求被拒时直接退出。前台服务的 `active` 标志只在成功提升后置位。保活观察者接收结果时核对 store，旧装载不能改变新实例的需求。按 [启动前台服务的两个步骤](https://developer.android.com/develop/background-work/services/fgs/launch)，要分别记录请求和服务实际升到前台的结果。

| 输入 | 目标行为 |
|---|---|
| 保活需求改变，或有效预约唤醒 | Host 统一接收触发原因。合法时立即请求，服务在 onCreate 及时提交前台通知。只有升到前台成功后才报告运行中及实际类型。网络是否在线另读连接状态。 |
| 请求被拒、服务升前台失败或超时 | 更新服务状态，记录原因类别，结束失败实例。下一次合法前台事件重新核对，不添加定时拉起。保留 `START_NOT_STICKY`。 |
| 定位不可用 | [Android 14 起的使用期间权限检查](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start) 还取决于启动时机。当前未声明后台定位。优先在可见窗口按需启用，拒绝时保留合法基础类型，执行前检查定位开关、权限与实际类型。 |
| 通知权限被拒 | [Android 13 起](https://developer.android.com/develop/ui/compose/notifications/notification-permission) 仍要为前台服务提交通知。单独反映提醒能否展示。回前台从同步状态恢复待办。 |
| 需求消失或进程终止 | 沿用 15 秒通知收尾宽限。区分划掉最近任务与 [系统任务管理器停止应用](https://developer.android.com/develop/background-work/services/fgs/handle-user-stopping)，后者没有清理回调且已有闹钟可能仍触发。已接收命令须提前持久化。 |

## 4. 预约、授权与 SDK 升级

[DeviceLeases](../../../apps/mobile/androidApp/src/main/kotlin/riffet/android/DeviceLeases.kt) 按配对、预约 ID 和时间校验触发。[DeviceCallJournal](../../../apps/mobile/client/src/commonMain/kotlin/riffet/shared/DeviceChannel.kt) 按配对与调用 ID 查回执，切服暂停原入口的预约，移除配对时清理失效记录。

- 按配对身份和预约 ID 建立 [PendingIntent](https://developer.android.com/reference/android/app/PendingIntent) 的 data，使用不含凭据的本地标识。触发时原子核对配对、仍有效的预约版本和本机许可，重复或过期广播直接结束。设备调用继续经 DeviceGate，回执按配对与调用 ID 隔离。唤醒只恢复连接，不能授权执行。
- [精确闹钟](https://developer.android.com/develop/background-work/services/alarms) 只用于用户明确要求准时的动作。撤销权限会停止应用并取消未来的精确闹钟。重新授权、重启或回前台时复用 restore 核对未到期预约。非精确降级要计入延迟，并单独判定后台服务能否启动。开机广播只恢复有效预约和允许的服务类型。目标 35 在 Android 15 上禁止由开机广播启动 [dataSync 类型](https://developer.android.com/develop/background-work/services/fgs/service-types)。
- [当前目标 35，编译 37](../../../apps/mobile/gradle/libs.versions.toml#L81-L86)。[升到 36](https://developer.android.com/about/versions/16/behavior-changes-16) 验证预测返回和最小宽度至少 600 dp 的窗口。[升到 37](https://developer.android.com/privacy-and-security/local-network-permission) 时 Android 17 默认限制局域网访问。单机发现先评估系统 NSD 选择器。扫码直连、多机自动发现和后台重连另评估运行时局域网权限。当前目标保持清单不变。届时要改掉 [发现失败一律返回空列表](../../../apps/mobile/client/src/androidMain/kotlin/riffet/shared/ServerDiscovery.android.kt) 的处理，明确区分权限受限与没有设备。

## 5. 分批迁移和真机验收

每次修改需覆盖已读与提醒、服务拉起、配对记录和闹钟中受影响的路径。旧回执不能确定归属时先与原入口核对，禁止盲目重放。SDK 升级另行验证。

| 试验 | 建议通过条件 |
|---|---|
| 强制重建 Activity 10 次，覆盖正文、切双窗格、取消返回，延迟通知详情响应 | 每次访问最多一份登记，旧窗口残留 0，取消返回导致的出栈 0，正在阅读的目标误提醒 0。 |
| 发送落盘后杀进程，分别从通知、深链、桌面恢复。另测系统任务管理器停止 | 同一操作产生的远端副作用最多 1 次。旧入口误写 0，输入草稿丢失 0。 |
| API 33、34、35 分别拒绝通知、定位、精确闹钟，测试前台、锁屏、重启和撤权 | 启动异常导致的崩溃 0，越权执行 0。记录计划时刻、实际唤醒、服务结果与首次在线时刻，区分精确和降级样本。 |
| 两个入口复用同一预约 ID 和调用 ID，撤销并重复投递。目标 37 另测局域网授权、拒绝和恢复 | 跨入口回放或误取消 0，撤权后执行 0。访问被拒时不进入持续重拨，恢复授权后能重新发现和直连。 |
