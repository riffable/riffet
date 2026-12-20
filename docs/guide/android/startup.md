# Android 启动任务

## 评审基线

2026-12-12，基线 `e3919247`。任务的归属已有约束，执行顺序还分散在构造函数、宿主协程和 Compose 副作用中。下表记录改造前的状态。每次变更要同时核对桌面冷启、通知进入、后台设备唤醒和切服重建。

| 位置 | 已有保障 | 缺口 |
|---|---|---|
| 进程与入口 | 合并后的 benchmark Manifest 有 EmojiCompat、ProcessLifecycle、OkHttp 和 ProfileInstaller 四个 AndroidX 初始化器。Host 统一恢复配对，通知可等待同一次恢复。 | 进程启动、装载入口和打开窗口有不同的必需任务。后台唤醒没有可供等待的首帧。 |
| 本地优先 | 列表先读缓存再请求 bootstrap，飞行中的首刷合并，旧写收尾后新装载才读。 | Host 轮询和 Workbench 都能触发首刷。搜索索引检查随 SessionStore 构造启动，可能和首屏争用磁盘。 |
| 首屏 | 首帧与内容可用分开报告，工作台按可见性分批准备页签。 | 转录 Presenter 声明为 lazy，进入工作台就被取出。自定义配色需要首帧正确，当前每次创建主题缓存时都在组合内同步读整份库。 |
| 调度 | 数据解码、增量合并、转录投影已有后台执行路径，Outbox 等有局部并发约束。 | 不同模块之间缺少统一的启动条件和优先级。多服务器列表发布时仍可能在主线程合并排序。 |
| 观测 | 有 Perfetto、会话打开跟踪、冷启动和内容就绪指标。 | 任务等待、实际执行、失败和取消缺少统一记录。 |

[两台真机的基线](measurement.md#首帧与页签预热)中，低端机首帧中位数 470.5 ms，内容就绪中位数 898.5 ms。预热最慢帧已有改善，首次工作台排版仍有约 200 ms 的主线程帧。排查时要分别看排队、CPU、磁盘和主线程提交。

## Tempo 的执行约定

代号 **Tempo**。每次装载有自己的启动任务表。为每项任务确定所有者、最早执行时间、依赖和实际工作线程。相同装载内按任务名合并，窗口重建复用，A → B → A 的最后一次 A 有新表。进程必需工作和用户直接操作不排在预热后面。

- 参考 [AndroidX App Startup](https://developer.android.com/topic/libraries/app-startup) 的显式前置条件和同一实例只初始化一次。进程级依赖继续用原初始化器，业务任务按服务器装载隔离。
- 参考 Chromium 的 [DeferredStartupHandler](https://github.com/chromium/chromium/blob/main/chrome/android/java/src/org/chromium/chrome/browser/DeferredStartupHandler.java) 分批放行延后任务。Compose 提供实际绘制、窗口和手势信号。每帧最多启动一项，等待时不持续申请帧。
- 沿用现有协程和 [调度器的并行度约束](https://kotlinlang.org/api/kotlinx.coroutines/kotlinx-coroutines-core/kotlinx.coroutines/-coroutine-dispatcher/limited-parallelism.html)。在 Main 决定放行和提交状态。I/O、解码交回对应工作线程。放行控制只约束新工作，已发出的请求沿用各自的取消规则。

### 设计前置核对

1. 复用 `RiffetHost#install`、`InstalledWorkbench`、`SessionLists#startRefresh`、`RiffetActivity` 的内容就绪判断和现有异步 trace。
2. Host 创建装载及其子作用域，Tempo 在该作用域内按任务名持有一次性工作。窗口只提供绘制和交互信号，销毁后退出。切服撤销旧装载，晚到结果只归原实例。
3. 用桌面冷启、后台无窗口、直接打开会话、Activity 重建、切服和失败恢复验证。以原有 1,505 个会话、260 轮长会话场景核对首屏和后续工作。
4. 用真实内容就绪及绘制信号替代启动猜时。移除组合内同步读取主题、工作台入口强制取出转录对象和重复首刷。保留系统入口、前台服务及设备授权的原有因果顺序，不增加进程级定时器或线程池。

## 第一版任务表

[Tempo.kt](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/app/Tempo.kt) 定义有限的任务键、阶段和前置关系。Host 用当前装载的 Main 子作用域构造它。表中每个任务最多一个 Job，重复请求返回同一个 Job，结束后也保留到本次装载结束。先记录 Job 再启动，防止 Main.immediate 同步回入。窗口、手势和页面对象不存进任务表。

| 工作 | 谁启动 | 最早放行条件 | 执行与失败处理 |
|---|---|---|---|
| 恢复配对和列表 | Host 的 start、watch 和 SessionLists | 入口需要时直接执行，包括通知或设备服务。 | 本机恢复优先，首刷复用原有进行中任务。保留显式刷新、唤醒和断线恢复。 |
| THEME_CACHE | 首次挂接窗口 | 当前选中了自定义主题时立即执行。内置配色等内容画出。 | 在 IO 读取、解析并准备目录。失败后解除等待，保留选择。 |
| THEME_SYNC | 首次挂接窗口 | 内容已画出且本机读取已结束，包括失败。 | Default 获取并解析，Main 更新目录，IO 写缓存。只有成功的有效响应可以使已删除的主题回退。 |
| SHORTCUTS | Host.watch | 内容已画出。 | 注册装载期观察器，Default 计算最近会话，发布前核对 store。系统限流沿用原有前台重试。 |
| INDEX_REPAIR | SessionStore | 内容已画出，键盘及两侧面板收起。 | 由原缓存的 IO 和锁核对缺失的索引。保存产生的增量继续按原延迟处理，搜索直接读取已有索引。 |
| 页签预热 | Workbench | 内容已画出，工作台可见且可交互。 | 沿用预热间隔、滑动避让和分帧排版。用户直接切页优先。 |
| 转录投影 | 实际装配会话页的调用点 | 首次有转录消费者，包括助理和团队页。 | 装载内复用同一个 Presenter。转录数据、网络连接和通知继续由各自原有对象维护。 |

### 窗口和调度

1. Activity 区分恢复、当前配色可用、列表可用。空列表、缓存、失败和不可达都能结束列表等待。首帧、系统 Fully drawn、内容实际绘制及首次输入是四个不同信号。
2. [TempoFrames.kt](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/app/TempoFrames.kt) 在列表可用后等当前窗口完成一次内容绘制。就绪标志只在绘制时读取，避免为这个信号替换根布局的 Modifier。后台启动没有这个信号。延后任务保留到用户真正打开窗口或装载取消。
3. Activity 在 dispatchTouchEvent 观察按下、抬起和取消，onStop 清除状态。事件继续完整交给原目标。手指可能早于工作台按下，页面挂载时才注册手势监听会错过这次按下。
4. 窗口恢复、获得焦点且没有手指按住时，按任务表顺序选择满足依赖的内容任务，再选择安静时才能做的维护任务。等待期间只观察状态，有候选才请求下一帧，在帧边界再核对一次。放行后任务可以重叠执行。
5. 任务失败只结束本项。依赖表示前项已经收尾，需要成功结果的业务必须另行核对数据有效性。取消继续传播，切服取消队列和执行中的工作。当前任务表只允许依赖前面已声明的任务。没有动态注册任意名称的队列。

### 接入与排查

新增一次性启动任务先找现有写入者。由业务模块提供可挂起的工作，宿主决定放行时间。会话回复、认证、缓存终写、通知和设备授权不得等待界面。长期订阅只把首次挂接放入表，订阅本身由装载持有。提交点和状态变更在主线程，重计算和阻塞读取在任务内部切到对应调度器。没有窗口依赖的共享模块保留默认行为。

在应用启动前开始录制，按设备和进程查看时间线。已有跟踪可直接回放，命令中的路径替换为本地文件。

```bash
pnpm trace:android 8
pnpm trace:android --replay /path/to/trace.pftrace
```

脚本把进程异步切片和线程同步切片归到同一进程，按开始时间列出任务。未结束的切片没有耗时。缺少记录时要先核对采集范围、进程名和缓冲区丢弃情况。

在 Perfetto 按 `riffet.tempo.*` 查询。RESTORE 是配对恢复，CONTENT 是首次内容绘制后发出的信号。任务的 wait 记录从入队到放行，run 记录包含挂起在内的经过时间。failure 和 cancel 标记失败和取消。SHORTCUTS 的 run 只覆盖挂接订阅。统计主线程占用另看线程轨道，不能把跨线程耗时相加。记录只含固定任务名。

运行时的工作分段、优先级和资源限制见[运行时调度设计](#运行时调度设计)。

## 首轮真机验证

2026-12-12，SM-A215U1，Android 12，3 GB，60 Hz，已开启无障碍与指针显示。使用独立 benchmark 包、ART speed、同一配对和本机缓存，测试服务有 1,505 个合成会话。首轮用 `e3919247` 对照包与修复触摸后的中间版，第二轮重装对照包再测最终版。以下各次跟踪独立录制，以当次主线程首个有效切片为零点。脚本回放时以 trace 起点为零点，比较相对间隔即可。

**中间版启动顺序。** 内置主题冷启时 CONTENT 在 954.82 ms。主题缓存、快捷方式观察、主题同步、首次索引检查分别在 1,001.66、1,012.75、1,035.73、1,052.46 ms 开始。主题缓存结束前，快捷方式可先挂接。同步只等本机读取完成。首次工作台排版仍有约 201 ms 的主线程帧。

**启动中持续按压，修复前后。** 分别在 `am start -W` 返回后约 250 ms、60 ms 开始长按并小幅移动，注入持续 1,550 ms。设备没有可匹配的 ACTION_DOWN / ACTION_UP 切片，表中采用 Compose 的 AndroidOwner:onTouch 首末事件。两次都在工作台内容首次绘制前收到触摸。单位为 ms。

| 版本 | 首次触摸 | 内容绘制信号 | 末次触摸 | 首个延后任务 |
|---|---:|---:|---:|---:|
| 页面挂载后监听 | 708.19 | 960.26 | 2,312.08 | 1,021.16 |
| Activity 监听 | 683.09 | 1,172.19 | 2,232.26 | 2,325.88 |
| 页面挂载后监听，提前按下 | 628.59 | 912.88 | 2,019.23 | 993.39 |
| Activity 监听，提前按下 | 652.38 | 952.04 | 2,039.24 | 2,139.00 |

原先页面没有收到第一次按下，四项工作都在触摸期间开始。修复后两次都等末次触摸之后再放行。该实验核对的是任务顺序，手势流畅度还需另测图层帧。

**最终实现。** 就绪状态改在绘制阶段读取，保留原有 ReportDrawnWhen 条件。联网内置主题录制中，CONTENT 在 1,092.05 ms，四个延后任务最早在 1,134.29 ms 启动。主题同步在本机读取返回后启动。两次跨首屏触摸复测如下。

| 按下时机 | 首次触摸 | 内容绘制信号 | 末次触摸 | 首个延后任务 |
|---|---:|---:|---:|---:|
| 250 ms | 672.66 | 977.40 | 2,225.71 | 2,308.62 |
| 60 ms | 619.92 | 982.70 | 2,026.58 | 2,144.74 |

**离线。** 从隔离服务加载自定义主题并在手机选中，停止服务并强停应用。重启后本地主题读取在 437.73 ms 开始，CONTENT 在 1,021.26 ms，远端主题同步在 1,124.62 ms 报错。核对主题页仍选中缓存的配色。恢复服务后单独从深链打开 260 轮合成会话，确认读到第 260 轮并返回含 1,505 个会话的列表。

**耗时对照。** 每版 20 次强停后冷启。表中耗时均为 ms。首帧使用 COLD TotalTime，内容就绪取系统日志里的 Fully drawn。

| 顺序 | 首帧中位数 | 首帧 p95 | 内容就绪中位数 | 就绪样本数 |
|---|---:|---:|---:|---:|
| 首次对照 | 469.5 | 479 | 894 | 20 |
| Activity 监听版 | 471.5 | 500 | 929 | 20 |
| 重装对照 | 472 | 497 | 1013.5 | 20 |
| 最终版 | 487.5 | 506 | 915 | 20 |

同一对照包两轮的内容就绪中位数相差 119.5 ms。版本按顺序运行，追踪记录有丢弃块。任务顺序、离线恢复和触摸避让有直接证据。冷启动仍超过 400 ms 预算，暂不归因单项耗时变化。JVM 测试用尚未绘制、重复提交、依赖失败和取消装载来验证调度器。后台设备唤醒、Activity 重建和跨服切换的完整链路尚缺真机复核。

## 运行时调度设计

1. 复用 Tempo 的装载作用域、窗口绘制与按压信号、SessionLists 的单个预取 Job、TimelineCache 的版本核对和原索引锁。契约预算继续从 budgets.ts 生成。
2. Activity 持有本窗口的帧、滚动和温度信号，退出清除监听。每个装载有独立的调度状态，等待随原任务取消。客户端业务保留对数据的唯一写入权。
3. 用跨首屏长按、惯性滚动、切服取消、低内存与热压力恢复、已有回放和真实 Perfetto 检查是否让路。排队与执行分开计时。
4. 在会话和索引的工作边界直接让路。复用系统回调及 Compose 嵌套滚动，去掉仅凭固定延迟放行的假设。已开始的原子写入完成后再暂停。用户发送、当前会话加载、搜索读取、配对恢复及通知都不等后台额度。

### 所有权和优先级

[TempoWork](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/app/TempoWork.kt) 跟随装载。入口仍由业务模块控制，每个生产者一次只提交一个可挂起的步骤。队列只记等待者的种类，原协程保留输入，取消时删除等待项，已获得的名额在 finally 中释放。主线程决定次序，磁盘和计算仍由已有 IO 与 Default 调度器执行。无需新建线程池。

| 顺序 | 工作 | 让路位置 |
|---|---|---|
| 用户直接操作 | 打开会话、读取已有索引、发送、必要的缓存写入、通知摘要 | 不排后台队列。转录优先准备当前视口，视口前方的 Markdown 可暂停。 |
| 快捷方式 | 从最新会话生成系统快捷方式 | 后台计算前等待名额，系统发布前再检查负载和装载身份。 |
| 预取 | 筛选最近会话、读本机副本、构建变化、保存 | 每步独立申请。最近八条按活动时间保序选取。网络等待不持名额，回来后核对会话 epoch、目标服务器和对端实例。 |
| 索引维护 | 按文档回放并替换全文索引 | 每份文档结束后释放名额，再申请下一份。已经开始的写入按原有版本校验完成，其他任务可先取得名额。 |
| 隐藏页签 | 扩大保留范围，逐帧排版设置和列表 | 先让等待中的任务和后台步骤通过，再等预热间隔并复核条件。滑入页面直接显示全部内容。 |

一旦窗口收到按下、滚动、帧压力或严重发热信号，后续可选步骤停止进入。已挂起或执行中的步骤在下一个边界让路。预取 HTTP 请求、SQLite 事务和一次正在运行的文本解析没有强制抢占。返回后台时按一个名额串行处理，由前一项完成直接唤醒下一项，服务冷启也可工作。页面预热仍需活跃窗口。各端共用客户端的默认策略是直接运行，Android 宿主只给自己的装载注入 Tempo。

### 负载信号

[窗口采集](../../../apps/mobile/androidApp/src/main/kotlin/riffet/android/TempoMonitor.kt) 只在 Activity 启动期间注册，停止时解除并清理。帧回调立即读出数值，不持有系统复用的 FrameMetrics 实例。调度只读取本窗口的 [TempoLoad](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/app/TempoLoad.kt) 状态。

- 内存按系统低内存设备标志或总内存不超过 4 GiB 判定。普通设备允许两个可选步骤并发，低内存设备或中度热压力收紧到一个。系统报告严重或更高热压力时停止放行。中度及以上暂停隐藏页和屏外 Markdown 预热。温度取自 Android 10 及以上 [PowerManager](https://developer.android.com/reference/android/os/PowerManager)，不自行推算摄氏度。缺失信号时继续依靠帧和交互。
- [FrameMetrics](https://developer.android.com/reference/android/view/FrameMetrics) 使用 TOTAL_DURATION 与 DEADLINE。Android 12 以前或缺少截止时间时用当前刷新周期。忽略首次布局帧和无效读数。连续两帧超时或一帧达到两倍预算后暂停 250 ms，资源受限时暂停 500 ms。
- 根布局观察嵌套滚动，不消费手势。最后一次非零滚动增量后保留 120 ms，覆盖松手后的惯性滚动。触摸继续由 Activity 观察。各信号延长同一个恢复截止时间，较短的暂停不能提前释放较长的暂停。空闲时没有帧轮询。
- 底栏切页通过 `TempoLoad.tabSwitching` 开启 600 ms 静默窗口（异步切片 `riffet.tempo.tabSwitching`），暂停排队中的启动任务、后台切片与非关键 `ScrollSnapshot` 刷新；连续切页时自动顺延截止时间，不额外堆叠定时器。
- 可延后的 `TempoWork` 后台切片经 [tempoBackgroundDispatcher](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/BackgroundDispatcher.kt) 派发。Android 实现（[BackgroundDispatcher.android.kt](../../../apps/mobile/client/src/androidMain/kotlin/riffet/ui/state/BackgroundDispatcher.android.kt)）使用独立的双线程 `THREAD_PRIORITY_BACKGROUND` 线程池，避免预取、索引与快捷方式抢占 Main 与 RenderThread，同时不改共享 `Dispatchers.Default` / `Dispatchers.IO` 线程优先级。并行上限仅约束这些后台步骤，不限制网络连接数或模型生成；持续压力会继续推迟低优先级任务。

### 主流程优先与视觉能力门控

[DeferredCapability.kt](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/design/DeferredCapability.kt) 将 `Tempo` 调度扩展到主线程渲染与 UI 能力层，通过窗口级稳定容器 `TempoCapabilities`（`LocalTempoCapabilities`）统一门控非主流程开销，仅触发订阅该能力的最小叶子重组：

| 能力 | 放行条件 | 降级与恢复行为 |
|---|---|---|
| `LIVE_MATERIAL` | `mainFlowSettled && !inMotion && !motionCooldown && !severePressure` | 冷启首帧、全屏横滑（`TabSwipe`）、底栏切页脉冲及重度热压力期间不挂 `HazeSourceNode` / `HazeEffectNode`，直接绘制同形状同色调的轻量背景；首帧就绪并静默 1 帧后晋升，手势结束且静默 180 ms（无按压）后恢复。材质修饰符隔离在 `RiffetMaterialBackdrop` / `TabBarBackdrop` 等叶子节点内，切换时不重组 `RiffetPageScaffold`、`Composer` 或 `RiffetTabBar`。 |
| `BACKGROUND_WARMUP` | `mainFlowSettled && !inMotion && !motionCooldown && !severePressure` | 门控未访问页签的后台预热（`Workbench`），与 `TempoWork` 和手势避让保持同一状态源。 |
| `DEFERRED_CONTENT` | `!inMotion` | `TempoDeferred(active, sticky)` 在冷启后立刻横滑经过未挂载页签时先出纯色占位，拖动/回弹一结束（0 ms，不等 180 ms 材质冷却）仅水合当前活跃页，水合完成后 `sticky` 常驻，避免多页同帧踩踏挂载；底栏直接点击仅触发 `motionCooldown` 脉冲而不阻塞 `DEFERRED_CONTENT`。 |

Perfetto 同步标记 `riffet.tempo.stage.enhanced`、`riffet.tempo.motion.start/end`、`riffet.tempo.cooldown.start/end` 与 `riffet.tempo.cap.pressure.*` 记录各门控切换时刻。

## 预算与回归

[ANDROID_TEMPO](../../../packages/contracts/src/budgets.ts) 是调度参数和单次执行上限的唯一来源。修改后运行 `pnpm gen:budgets`。启动、预取和索引的 run 切片记录执行经过时间，包含工作线程派发和协程挂起。wait 独立记录。超限的受控步骤增加 over 标记。其他已有切片在回放时按同一表核对。指标可能嵌套，不相加。初始阈值用于发现需要复查的样本，不能据此宣称设备已达标。

| 场景 | 预算键 |
|---|---|
| 启动 | RESTORE、THEME_CACHE、THEME_SYNC、SHORTCUTS、INDEX_REPAIR |
| 后台 | SHORTCUT_UPDATE、PREFETCH_PLAN、PREFETCH_READ、PREFETCH_BUILD、PREFETCH_SAVE、INDEX_WRITE |
| 会话与渲染 | SESSION_OPEN、SYNC_BUILD、PRESENT、MARKDOWN、TIMELINE_LAYOUT |
| 缓存 | CACHE_LOAD、CACHE_SAVE |

```bash
pnpm trace:android --replay /path/to/paired-start.pftrace --check-tempo
pnpm trace:android --replay /path/to/scroll.pftrace --check-tempo=PRESENT,TIMELINE_LAYOUT
```

只输出报告时保留原有跟踪质量检查。增加 --check-tempo 以五项已配对启动任务为必测项，也可显式给出本次旅程要出现的任务。按进程列出完整执行数、p95、最大值、上限、超限次数、最长等待、失败或取消以及未完成数。必测项有任意超限、失败、取消、未完成或无完整执行时退出码为 2。低版本缺少异步切片时按缺样处理。未选择的任务只报告。现阶段由场景命令显式启用，尚未对所有设备强制同一条 CI 门槛。

### 运行时真机验证

在同一台 Android 12、60 Hz 的 SM-A215U1 上，保留配对和 1,505 条会话，按 speed 编译后每次强停再启动。先测 `12611651`，再测本轮版本，每组 20 次。跟踪另录，避免混入计时。

| 版本 | 首帧中位数 | 首帧 p95 | 内容就绪中位数 |
|---|---:|---:|---:|
| Tempo 启动任务 | 471.5 ms | 511 ms | 917 ms |
| 加入运行时调度 | 485 ms | 520 ms | 930 ms |

本轮首帧中位数多了 13.5 ms，内容就绪多了 13 ms。单机顺序采样，暂时无法归因。常规冷启和启动时长按两次跟踪的五个启动必测项都通过。设备上报内存受限和正常温度。中、重度热压力的降级与恢复由协程测试覆盖。

- 启动时持续按住屏幕。以进程主线程首个切片为起点，最后一次触摸回调在 2,167 ms，帧压力在 2,287 ms 解除。预取计划排队 630 ms，2,289 ms 才开始，执行 3.93 ms。首个试验包在相同场景执行了 133.55 ms，随后改为只选取最近会话，并错开隐藏页预热。
- 冷启直达 260 轮会话并连续滑动三次。帧压力解除后，索引检查开始执行，后两次滚动分别观察到约 821 和 828 ms 的暂停窗口。会话打开耗时 901.85 ms。所选五项中，PRESENT 六次有一次达到 68.11 ms，超过 50 ms，命令返回 2。该次包含 49 ms 的 Markdown 准备。另一个观察项 CACHE_LOAD 为 435.53 ms，超过 100 ms。两项超限均在工作线程，耗时不能换算成主线程卡顿时间。

## 缓存命中与首屏工作量

1. 复用 TimelineCache 的互斥锁、日志和当前元数据表，图标加载沿用 IconPackState 与 Tempo 的内容就绪信号，列表查找用同一份 SessionListPresentation。
2. 缓存对象按服务器隔离，单条元数据仍按会话和通道索引，关闭装载时随实例释放。图标目录跟随 API 实例，显示前核对选中项和内容哈希。
3. 用 TimelineCacheTest 检查中断写入、删除、重开和容量淘汰。用 1,505 个会话与 260 轮转录对照首帧、已缓存会话打开、贴底和历史滚动。
4. 日志格式与服务端协议沿用原定义。删除打开时的全目录扫描、主线程重复的列表索引和默认图标的同步读取。首次发布只预热尾部整篇 Markdown，后续交给已有的视口预热。

读取缓存时，常见消息沿用现有 v3 日志布局，直接解码为字段，跳过整行 JSON 对象树。只有本机写出的 user 和 assistant 前缀会尝试这条路径。其余类型、缺少必填字段和序列化异常交给原 TimelineRow 解码器。缓存写入、服务端解码、续传游标的校验仍各有一个入口。用混合消息回读和协议样本核对两条路径。

首次打开时，SessionSync 复用原有订阅协程和窗口锁。磁盘读取在锁外完成，装入窗口、构建时间线在同一次后台调度里完成。回到原作用域后核对订阅序号和窗口实例，一次提交缓存时间、上下文和内容。新建会话或缓存缺失也要发布已有的首条提问与发件箱。用会话切换、未送达消息、离线恢复和相同真机回放核对，去掉恢复与构建之间的主线程往返。

### 同机分阶段对照

SM-A215U1、Android 12、60 Hz、ART speed，1,505 个合成会话。三组各自清空测试包数据并重新配对，热身后各强停启动 20 次。额外录制主页和 260 轮长会话的 Perfetto。每组先直达未缓存的会话，然后强停重开三次，每次打开后做三次滑动。

单位为毫秒。首帧取系统 TotalTime，内容就绪取同一次启动的 Fully drawn。

| 版本 | 首帧中位数 | 首帧 p95 | 内容就绪中位数 | 未缓存会话打开 | 首次命中时缓存读取 |
|---|---:|---:|---:|---:|---:|
| d01ab702 | 475 | 490 | 899.5 | 1092.8 | 453.5 |
| 缓存与预热调整 | 479 | 494 | 894 | 1421.7 | 102.2 |
| 再合并恢复与构建 | 477 | 504 | 904.5 | 1179.0 | 97.8 |

下表只看三次命中缓存的冷打开。每次取该任务最长一次执行，再对三次取中位数。内容准备包含 Markdown，整次打开包含发布到界面的等待。

| 版本 | 缓存读取 | Markdown | 内容准备 | 会话打开 | 整条回放通过次数 |
|---|---:|---:|---:|---:|---:|
| d01ab702 | 113.3 | 52.3 | 58.9 | 560.7 | 0/3 |
| 缓存与预热调整 | 102.2 | 26.6 | 33.6 | 605.5 | 1/3 |
| 再合并恢复与构建 | 97.8 | 27.5 | 35.2 | 466.3 | 3/3 |

必测项为 SESSION_OPEN、SYNC_BUILD、PRESENT、MARKDOWN、TIMELINE_LAYOUT 和 CACHE_LOAD。回放记录里的 CACHE_LOAD.meta、read、replay 分别对应元数据、文件读取和日志回放，只计入外层读取一次。

- 缓存重开的中位数缩短约 17%。在第二次命中的跟踪里，旧版从打开到开始构建为 213 ms，最终版为 100 ms。三次最终读取分别为 97.75、97.28、97.85 ms，接近 100 ms 上限。首次命中的差异明显大于后续样本，不能把单次差值当成稳定收益。
- 首次无缓存打开只有一次样本。最终版耗时 1,179 ms，超过 1,000 ms。缓存未命中耗时约 0.65 ms，第一次有内容的投影在打开后约 912 ms 开始。该段还包含建立订阅、等待服务端和处理首批数据。后台索引写入耗时 194.7 ms，超过 150 ms。
- 主页启动中位数和 p95 均未改善。最终版的主页跟踪仍有 213 ms 的主线程帧。三次缓存重开的滑动区间内，主线程最长帧分别约 53、53、48 ms。单机顺序采样，网络、服务端缓存、后台活动和设备热状态都会影响结果。

## 原生恢复与工作台首绘

### 生命周期

1. [RiffetActivity](../../../apps/mobile/androidApp/src/main/kotlin/riffet/android/RiffetActivity.kt) 在创建工作台窗口时派发已有的配对恢复，让读取与系统窗口初始化重叠。只有打开工作台或明确需要 SessionStore 的入口触发恢复。应用进程单独被拉起时，通知、设备与服务仍沿用各自入口。
2. 配对尚未确定时，在同一窗口显示当前启动图标和已有的明暗背景。配对、首屏必需的本地配色和首次本地列表读取共用原有的 400 ms 等待上限。提前完成就直接挂载工作台。超时时如果仍在等配对或配色，沿用动态标志。只剩列表未就绪时，工作台本身可以展示加载状态。
3. [InstalledWorkbench](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/app/InstalledWorkbench.kt) 持有本次装载的主题任务。Activity 只等待自定义配色的本地读取。内置配色的 THEME_CACHE 依赖内容已画出，首屏必须能在它之前完成。重建窗口沿用同一任务。切服取消旧任务，挂载时读取当前装载。
4. 列表由原有的轮询启动首次读取。窗口只等当前装载的 listPresentation 有本地副本、返回错误、不可达，或进入 loading。SessionLists 在本机读取结束后、请求网络之前发布 loading。缺少缓存就可以显示工作台。换服会结束原窗口对旧列表的等待。
5. 系统首帧、工作台首次绘制、列表可用分别测量。AndroidX [FullyDrawnReporter](https://developer.android.com/reference/androidx/activity/FullyDrawnReporter) 由 Compose 的 ReportDrawnWhen 注册。恢复结束、选定配色可用、列表有数据或已返回空、失败或不可达时，才满足已配对工作台的报告条件。

### 性能口径

| 信号 | 它量到什么 |
|---|---|
| 系统 TotalTime | 从启动到系统确认应用的第一帧。配对恢复时这帧可能是原生启动图标。 |
| riffet.tempo.WORKBENCH_DRAW | 本次挂载的工作台首次完成 drawContent。此时项目和列表可能仍在加载。 |
| 系统 Fully drawn | 已满足配对、配色和数据就绪条件的绘制周期。回调可以早于同帧的绘制结束。 |
| riffet.tempo.CONTENT | 就绪后工作台完成绘制，允许后续任务按负载和依赖关系调度。 |

同一条跟踪内用同一时间原点。多次冷启动计时单独跑，保留当前设备的缓存和配对。还需检查内容绘制、实际可交互时间及首屏长帧。

### 进程初始化

- 保留 AndroidX 的四个初始化器。把 OkHttp 初始化移到 Application 后，启动跟踪里的 Startup 缩短约 6 ms，平台注册却用了约 9–11 ms。检查 5.5.0 字节码，手动注册上下文也会触发平台检测。EmojiCompat 使用进程生命周期安排首次字体加载。
- [应用入口](../../../apps/mobile/androidApp/src/main/kotlin/riffet/android/RiffetApplication.kt) 在 attachBaseContext 使用 [ForkJoinPool.commonPool](https://developer.android.com/reference/java/util/concurrent/ForkJoinPool#commonPool()) 准备 RiffetHost 的进程作用域，与 ContentProvider 装配重叠。显示偏好的预取交给这个作用域的 IO 调度器。版本号使用构建时的值。通知渠道更新继续与发布和取消串行，由 IO 线程调用系统服务。
- [配对恢复](../../../apps/mobile/androidApp/src/main/kotlin/riffet/android/RiffetHost.kt) 在同一次 IO 派发内准备 HTTP 客户端和配对记录。旧发件箱先绑定旧入口，才能迁移配对。配对锁仍覆盖记录读取、地址与设备绑定更新，主线程只接收已完成的结果。调试地址覆盖继续走原有显式连接流程。
- 只有窗口首次恢复可以预读列表。主线程先记录入口和上一个装载的写入任务。IO 在可信配对记录中找到当前服务后，按它的地址派发[列表预读](../../../apps/mobile/client/src/commonMain/kotlin/riffet/cache/ListCache.kt)，不在配对锁内等结果。读取仍要等旧写入完成。主线程复核前台状态、连接实例、服务地址、当前仓库和写入任务后，把同一份缓存交给 SessionStore。首次读取消费结果，读取异常回到常规路径。切服、未交接、写入、清除或消费方取消时释放预读。
- Activity 使用 ComponentActivity。Android 13 起由 LocaleManager 负责系统应用语言，旧版沿用本机偏好。Compose 和原生提示共享实际显示语言。语言变化会让直接读取 L10n 的组件也重组，页面和草稿仍由原实例持有。
- 配对恢复仍归进程，网络和设备权限也随进程观察。通知渠道刷新与权限观察器注册排到主线程队列，先来的权限请求会在读取前完成注册。首个 SessionStore 或已成功提升的前台服务开始观察保活条件。后台唤醒没有窗口时也保留自动停服逻辑。热压力和帧指标从工作台即将挂载时开始观察，窗口停止时解除。
- 启动与切页热路径打包 [baseline-prof.txt](../../../apps/mobile/androidApp/src/main/baseline-prof.txt) 与 [startup-prof.txt](../../../apps/mobile/androidApp/src/main/baselineProfiles/startup-prof.txt)，并在 [gradle.properties](../../../apps/mobile/gradle.properties) 启用 `android.experimental.r8.dex-startup-optimization=true` 做 R8 DEX 启动布局与 ART AOT 编译。由 `pnpm check:android-profiles` 校验格式，改动热路径后经 `pnpm perf:android:profiles` 在真机重采。

### 提前初始化的边界

1. 提前创建的是同一个进程作用域、空状态流和唤醒通道。系统已提供主线程 Looper，创建 MainScope 只需要取得它。类初始化期间不能等待主线程回调，也不能发起权限查询或读取配对。Android 上下文的绑定、设备平台安装和网络监听仍由 Application.onCreate 发起。
2. JVM 负责同一个类的初始化互斥。后台任务晚到时，主线程仍按原入口初始化，或等正在进行的类初始化结束。显示偏好只预取文件引用，实际读键仍以 SharedPreferences 返回值为准。后台调度晚于首次读键时只会失去预取收益。
3. 通知和设备唤醒可以独立启动服务。它们沿用同一次配对恢复，只有窗口入口传入 openingWindow。已在恢复的进程再打开窗口时直接复用现有任务。无窗口启动没有列表预读、工作台帧等待或提前的界面创建。
4. 排查时看 `riffet.start.runtime`、`preferences`、`language` 和 `host`。若平台上无法从重叠执行中获益，可去掉 attachBaseContext 中的后台派发，保留 onCreate 原入口和普通偏好读取。主流程不依赖后台任务返回信号。
5. 冷启动深链仍归本次访问。等待时按 Home，Activity 停止后到销毁前仍可能提前选中已请求的会话并启动读取。已读和通知按前台、窗口焦点及实际可见的会话核对。按返回退出时，正在结束的 Activity 跳过挂载。

### 关键路径对照

对照 SM-A215U1 上各阶段单独录制的 Perfetto。以各自应用主线程第一条有效切片为起点。旧发件箱迁移看 `riffet.start.legacy`，HTTP 客户端看 `riffet.start.client`，解密看 `riffet.pairings.read`。只记录任务和时间，令牌及服务地址不进入标签。

- 分两次派发时，迁移和客户端在 199 ms 完成，主线程正忙于创建窗口和首帧，321 ms 才派发配对读取。解密耗时 35 ms，更新设备绑定耗时 2.7 ms，安装耗时 42 ms。整段 RESTORE 为 245 ms。
- 合并派发后，HTTP 在 177–197 ms 构建，解密在 183–206 ms 执行，与原生窗口启动重叠。首帧后直接更新设备绑定，整段 RESTORE 为 191 ms。这两次观测说明了调度时序，稳定性仍需用多次冷启动核对。
- 列表预读单独录制时，本机读取在 224–234 ms，解码在 234–323 ms，原生窗口首帧在 248–321 ms。安装发生在 328–348 ms，此时可直接消费已解码的副本。
- 提前创建进程作用域时，runtime 用了 26.5 ms，与 20.3 ms 的 AndroidX Startup 重叠。主线程 host 从 20.0 ms 缩到 2.2 ms，bindApplication 从 107.7 ms 缩到 85.7 ms。偏好预取在 112.6 ms 才启动，晚于语言初始化的 111.1 ms。该次语言初始化从 2.2 ms 增至 5.3 ms。

## 工作台与长会话真机复测

SM-A215U1、Android 12、60 Hz，已配对，1,505 个合成会话，保留本机缓存。相同的 benchmark 配置按 speed 编译。每版先热身，再强停冷启 20 次。对照为 `ea88f643`。系统首帧按 TotalTime 计，Fully drawn 逐次匹配。耗时单位为 ms。

| 版本 | 首帧中位数 | p95 | 最大 | ≤400 次数 | Fully drawn 中位数 | p95 | 最大 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 对照 | 484.5 | 504 | 529 | 0/20 | 946.5 | 1058 | 1132 |
| 本轮 | 394.5 | 440 | 480 | 13/20 | 875.5 | 991 | 1001 |

首帧中位数缩短 90 ms，Fully drawn 中位数缩短 71 ms。原生恢复图标计入首帧，内容就绪另计。按每次启动不超过 400 ms 的预算，仍有 7 次超出。20 次 Fully drawn 都超过本轮 750 ms 目标。单独看提前创建进程作用域前的中间包，20 次中位数为 408 / 885.5 ms，p95 为 421 / 900 ms。最终包中位数更低，尾部波动更大。

另录两次 Perfetto，以下时间改用系统启动时间为零点。对照的首个主线程帧为 119.5 ms，随后的首次工作台和列表更新分两帧，用时 245.2、192.3 ms。最终版的首个主线程帧为 70.6 ms，工作台首次绘制在 922.7 ms，CONTENT 从 1,143.8 ms 提前至 977.5 ms。缓存到位后一次布局的代价也更集中，首次工作台帧升至 346.4 ms，其中测量 261.0 ms、绘制 51.2 ms，仍超出 50 ms 预算。Tempo 可以推迟排队中的预热。已经开始的组合和测量会占用主线程直到该步完成。

另一次冷启动输入跟踪里，工作台首次绘制在 910.1 ms，CONTENT 在 960.5 ms，触摸回调在 1,014.5 ms，按键在 1,180.5 ms。按键后的下一帧在 1,196.8 ms 开始，耗时 10.1 ms。这是一次输入样本，触摸与按键之间还包含测试驱动的等待。

### 已缓存的长会话

另录三次冷进程深链，打开同一个 260 轮会话的本地窗口（800 行，2,636,438 字节），随后向下拖动三次查看较早的内容。每列独立取中位数。启动从 Perfetto 的 android_startups.ts 算起。会话打开取 riffet.open 的持续时间。[SessionSync](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/SessionSync.kt) 在开始首次订阅时计时，[Timeline](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/Timeline.kt) 在列表非空后的下一次帧回调结束计时。表中“正文帧”指这个回调，屏幕实际呈现时间尚需图层数据。缓存读取包含日志回放。

| 版本 | 启动到会话开始 | 缓存读取 | 日志回放 | 会话打开 | 启动到正文帧 | 打开区间最长主线程帧 |
|---|---:|---:|---:|---:|---:|---:|
| 对照复跑 | 1303.8 | 396.3 | 314.1 | 770.3 | 2075.4 | 159.9 |
| 本轮 | 495.9 | 184.2 | 127.0 | 1121.7 | 1576.3 | 415.8 |

三次启动到正文帧为 2,515.38、1,576.29、1,567.84 ms，中位数比对照的 2,075.42 ms 缩短 24.1%。最慢一次超过对照最慢的 2,161.99 ms，打开区间内最长主线程帧达到 601.92 ms。三次缓存读取都超过 100 ms，整个会话打开区间也都超过 1,000 ms。

冷进程收到可定位到普通会话的深链时，导航先选中会话并派发磁盘读取。原先这一步要等首页挂载。现在首个工作台的排版也落进会话打开区间。比较用户等待时间用启动到正文帧，另看区间内的长帧。团队、助理和未命中的目标沿用原有工作台路由。

前台恢复完整的满窗口快照时分两段并行解码，仍按原顺序回放。损坏后停在可读前缀并放弃旧游标。未命中时网络订阅可先连接，本地首条消息和发件箱发布后才消费已接收的帧。以上读数限于同一设备的顺序采样，缺少热进程连续重开的对照。
