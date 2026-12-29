# Android 流畅度规范

返回 [中文 README](../../README.zh-CN.md)。

本文规定 Android 客户端的帧预算、主线程上能做什么、怎么测，以及每次改动要跑的场景。内存、缓存、流队列这类资源预算在 [性能与资源规范](performance.md)，本文不重复；Compose 写法的细则在 [apps/mobile/AGENTS.md](../../apps/mobile/AGENTS.md)「Compose 约定」，本文给出它们背后的预算和验证方法。

规则来自 2026-11-21 的一次排查：在模拟器上造了 48 个会话（一个 260 轮、带图表与表格的长会话，700 行的编辑，6000 行的命令输出，成组的截图），走遍列表、转录、终端、文件、Git、图片、设置与断网恢复。找到的问题和改法记在每条规则下面。

2026-12-07 在 120 Hz 真机（1522 个会话，开着无障碍服务）上全场景复测，输入、键盘、进入会话、切页、流式消息都超出预算，而按旧量法这些场景是通过的。原因在量法和数据，不在场景：只看「输入到提交渲染」和 `Flags = 0` 的帧，看不到帧外的主线程阻塞和渲染线程；只在 48 个会话、60 Hz、没有无障碍服务的模拟器上量；§2.9 只管「画」，不管隐藏页的重组。§1、§2.4、§2.9、§2.11 和 §3 按这次的结论改过。

## 1. 预算

帧时按整帧计：从该帧的 vsync 到 GPU 画完（`FrameCompleted − IntendedVsync`，见 §3.2），帧前的主线程阻塞和渲染线程都算在里面，`Flags ≠ 0` 的帧也算。主线程的份额另列，用来定位。在 benchmark 构建上量。

| 场景 | 整帧 | 说明 |
|---|---|---|
| 滑动、拖动、输入、键盘起落 | 不超过一个刷新周期（120 Hz 为 8.3 ms），掉帧不超过 5% | 滑动途中不建 WebView、不解析、不解码 |
| 一次点击引起的变化（展开、切页、打开面板） | 单帧不超过 32 ms | 超过的部分拆到后台或分帧 |
| 打开会话、冷启动后首屏 | 单帧不超过 50 ms；冷启动 `TotalTime` ≤ 400 ms | 模拟器数值，真机应更低 |
| 静止页面 | 0 帧 | 只有可见的动效（品牌标志、运行中的指示）可以出帧，看不见时停；循环的指示按 `ANDROID_INDICATOR_STEP_MS` 步进（§2.9） |
| 后台与断线 | 不出帧；断线 30 秒 CPU 不超过 0.5 秒 | 重连按 `RetryPolicy` 退避，不轮询界面 |

模拟器用 `-gpu host` 启动；SwiftShader 的渲染线程很慢，整帧没有参考价值，只能看主线程。真机结论以真机为准；模拟器上主线程时间翻倍的改动，在真机上同样是退步。

## 2. 规则

每条写明它防的是什么，以及这次排查里的实例。

### 2.1 主线程不做随内容大小增长的工作

解析、diff、语法高亮、转义、解压、UTF-8 解码、图片解码都随输入变大。它们放在 `Dispatchers.Default` 上做，或在 presenter 的 `prepare` 钩子里做；组合阶段只读结果。小输入可以同步算，但要有明确的阈值常量。

- 图表预览原先每块都在主线程上把 5 MB 的渲染页解码、转义四遍、再交给 WebView：快速滑过时单帧 120–218 ms。改为后台解码、单遍转义，由 `RendererShells` 按装载实例和路径缓存转义后的 UTF-8 字节。每个图表只编码自己的主题和正文，WebView 顺序读取这一段和共享的脚本。
- 编辑的 diff（最多 120 万格的 LCS）和逐行高亮在组合里算：超过 `SYNC_DIFF_CHARS` 的改到后台，先占住块的高度（`DiffBlock.kt`）。
- 代码围栏沿用每块 24 行的分段。超过 `SYNC_HIGHLIGHT_CHARS` 的片段在后台高亮。对多块代码，主线程先排版原文，再给视口命中的块及相邻块应用颜色。已着色的块在本次组合内保留样式。复制、选择和滚动范围始终使用完整正文。

### 2.2 能变大的内容只组合可见的部分

行数可能过百的内容用 `LazyColumn`，嵌套在转录里时给出有界高度（`heightIn(max = …)`）。需要按最宽行对齐时，量最长的几行定宽，不用 `IntrinsicSize.Max` 让每一行都量两遍。

- 700 行的编辑展开时一次组合 1100 行，单帧 845 ms；改成懒加载、量最长 8 行定宽后 27 ms，块内快滑每帧不超过 9 ms。

会话和子 Agent 页面各自负责本次访问的视口与折叠选择。调度器在后台按工具身份复用摘要，展开的工具、合并详情和长回答片段交给同一个列表，离开页面就取消本次准备。正文版本及同步游标仍由 SessionSync 提供，组件只消费对应版本的内容。保留原有滚动冻结和阅读锚点，去掉整组组合、屏外取全文和独立图片比例表。

历史回答预热完成后，只有仍在屏外且版本匹配的行才切成多段。已显示的行沿用原有分段，避免其他消息更新时阅读位置跳动。

图片读取由当前装载管理，同一授权范围内的不可变资源按来源、版本和规格复用。预览和原图共用手机磁盘上限，查看器在用的文件保留到最后一个读者退出。切服、移除会话和清除缓存使对应旧任务失效，晚到结果不能写入新实例。可变项目路径、授权不明、失败和不完整的响应不落盘。

### 2.3 滚动时暂缓普通刷新和重量级视图创建

WebView、视频、地图这类视图的创建和加载都在主线程上有固定开销。在列表里，它们等列表停止滚动（`LocalListSettled`）再创建，之前显示同尺寸的占位；同类视图共用的大资源只取一次。公式和图表通过 `SettledPreview` 在真正创建前核对占位是否进入窗口、页面是否活动以及列表是否停稳。文档下载期间可能又开始滑动。一般网页保留到行释放。生成页收到匹配的主文档提交回调后，在第一次绘制时再读列表状态。加载期间若有人重新拖动，等停稳才画。已画出的图表继续跟随滚动。回调只确认主文档，图表是否完整仍要实测。WebView 在树内时让 Haze 来源停用，保持占位高度与修饰符顺序。

静态 Mermaid 图表在文档内栅格化，成功后释放临时 WebView，点开复用原图片查看器。图片和其他会话图片共享 Coil 内存上限，单图不超过手机解码预算的八分之一。缓存键包含装载身份、显示密度、源码和配色的摘要。过高、动画、交互、失败或超时的图表保留已加载的网页。详见[实测与限制](android/measurement.md#静态图表与启动复测)。

会话列表和转录各自读取 `LazyListState.isScrollInProgress`，与 `LocalListSettled` 的判定一致。手指拖动或惯性滚动期间，列表保留已显示的快照，数据源继续接收更新。停下时即使没有新事件，也要提交最新快照。首次数据、审批和提问的出现或变化、失败与中断，以及用户的发送、停止、筛选和定位都直接更新。会话页的等待提示和交互卡直接订阅会话状态。

主会话和子 Agent 转录共用关键行判定。失败详情晚于消息到达时也要立即显示。读取历史、跳转定位和回到最新由单独的请求版本触发刷新，翻入的旧消息不会被当作新提示。

### 2.4 派生值按输入的身份缓存，不按列表的身份

流式更新时，每帧都有一份新的行列表；只要某一行的对象没变，它的派生值就不重算。按行键加对象身份做记忆（`TimelineLoadCoordinator.kt` 的工具摘要），不要用整份列表做 `remember` 的键去算每一行。

- 会话列表任一会话更新就把上千个会话重新分组三遍，排序比较器里反复解析 ISO 时间：一次列表更新主线程约 30 ms。改为一遍过滤排序后直接分段（`SidebarModel.kt` 的 `timelineSessions`、`timeBandsInOrder`），归属一遍算出（`sidebarOwners`），时间解析不分配字符串（`TimelineFormat.kt`）。

### 2.5 每次按键、每帧只算用得到的东西

输入框的每次按键、流的每一帧，只算当前会显示的结果。正则写成顶层常量，不在函数里每次编译。

- 输入框每次按键都对全部会话做一次过滤和四键排序，即使没有打开 @ 提及；改为只在提及打开时、按查询记忆（`Composer.kt`）。
- 运行中通知的「当前步骤」每个流帧在主线程上算一次；改到 `Dispatchers.Default`（`RiffetHost.kt`）。

### 2.6 组合和高频路径上不调系统服务

Binder 调用（`LocaleManager`、`PackageManager`、`ConnectivityManager`）和 `createConfigurationContext` 都可能耗毫秒。结果在状态变化的回调里取一次，用时读缓存。

- 每个宿主字符串都经过 `AppLanguages.localize`，每次两个 Binder 调用加一个新的配置上下文，包括组合阶段；改为在 `refresh` 时解析一次。

### 2.7 失败的网络结果不缓存

磁盘缓存只存成功的响应。失败要能被下一次请求或「点按重试」恢复。

- Coil 3 的默认策略把 404 存进磁盘缓存并在以后每次重放：Agent 提到、但当时还没写出的图片，此后永远显示「图片加载失败」，重试也一样。现在只由 `AndroidImageFiles` 缓存配对范围内验证成功且允许复用的响应。普通网络请求关闭磁盘缓存。

### 2.8 截断的数据要能取全

服务端按同步预算截断的行（`truncated`）在读者打开时取全行（`SessionStore.holdExpandedRow`）。在取全之前，不把截断后的内容当成完整数据去计算统计和 diff。

- 截断的编辑只剩旧文本的开头、新文本为空，显示成「整段删除，−194」；打开时取全行后为 +466 −466。取全行的解码曾因服务端的行内容不带 `seq`、`rev` 而对工具行全部失败（`LaneRows.kt` 的 `expandedRow`，`ExpandedRowTest` 覆盖）。

### 2.9 看不见的不画

隐藏的页面、标签页和后台不出帧（`visualWorkActive`、`rememberVisualWorkVisibility`）。无限动效只在可见时运行。

一直在转的指示（运行中的角标、头像的弧、进度、工作中的脉冲）用 `rememberSteppedTurn`（`Progress.kt`）按 `ANDROID_INDICATOR_STEP_MS` 步进，画在自己的图层上，所有指示落在同一组时刻上。每一步都要重画整窗（含磨砂），跟着屏幕刷新转，运行期间窗口就一直按 120 Hz 重画。不用 Material 的不定进度圈：它每帧伸缩弧长，没法降频。

- 列表里两个会话在运行时，静置 10 秒出 688 帧、渲染线程 1.6 秒；步进后 362 帧、1.0 秒（模拟器 60 Hz；120 Hz 真机上减得更多）。

### 2.10 只在 benchmark 构建上下结论

debug 构建可调试，代码大多解释执行，帧时是 release 的数倍，热点分布也不同。量、比、写进文档的数字都来自 benchmark 构建（§3.1）。

### 2.11 隐藏的页面不跟着变

启动任务按 [Tempo](android/startup.md) 的任务表和窗口信号放行。Perfetto 的 `riffet.tempo.*.wait` 记录排队时间，`run` 包含协程挂起时间，核算主线程占用要看线程轨道。

工作台启动时，页签按 `ANDROID_TAB_WARM_INTERVAL_MS` 逐步扩大保留范围。工作台可见、窗口获得焦点、横向滚动停止且键盘和侧栏收起后才扩大范围。未露出的会话列表逐帧扩大首屏测量高度，设置按分组排版。页签进入视口或被选中就展示全部内容，随后保持完整布局。预热进度和滚动位置一同保存。已预热的标签页和压在下面的页面保持组合（返回时不重建），所以它们读的高频状态要在看不见时停下：列表这类每秒变几次的流用 `collectAsStateWhileShown`（`VisualWork.kt`），看不见时最多每 `ANDROID_HIDDEN_LIST_REFRESH_MS` 取一次，回到可见时立即取最新；在布局阶段读 insets 的修饰符，页面不活跃时保持上一次的值（`KeyboardPadding.kt`）。交给子组件的修饰符要在输入不变时保持同一个实例，`layout {}` 每次调用都是新的，会让接收方无法跳过重组（`SystemBarsCover.kt`）。

窗口停止时，`collectAsStateWhileStarted` 取消高频展示订阅，隐藏列表的定时采样也随之停止。窗口再次可见时读取最新值。[生命周期](android/lifecycle.md#2-什么情况下用户正在阅读)说明停止订阅与连接、已读判定的区别。

- 会话里每 0.25 秒一次列表更新：隐藏的会话列表和新会话页每次都重组，主线程 377 ms / 8 秒；改后 150 ms。列表可见时 1088 ms、32 帧超过 8 ms，改后 538 ms、1 帧。

## 3. 测量

需要 `adb` 在 `PATH` 里。模拟器可以无窗口启动（`emulator -avd <名字> -no-window -no-audio`），App 经 `adb reverse tcp:<App 里的端口> tcp:<服务端口>` 连到本机的测试服务。

### 3.1 构建

```bash
cd apps/mobile && ./gradlew :androidApp:assembleBenchmark
adb install -r androidApp/build/outputs/apk/benchmark/androidApp-benchmark.apk
adb shell cmd package compile -m speed -f io.github.riffable.android.benchmark   # 免去 JIT 预热，前后对比时先做
```

benchmark 默认沿用 release 的 R8 收缩、优化与混淆，使用调试签名和独立包名 `io.github.riffable.android.benchmark`，清单声明 `profileable`。为 simpleperf 定位真实方法名时，执行 `./gradlew :androidApp:assembleBenchmark -Priffet.benchmark.readableStacks=true`，启用 `benchmark-rules.pro` 关闭混淆与优化。两种构建的包名相同，测量前核对 APK 摘要和构建选项。性能对照两版使用同一配置。

### 3.2 数据、帧与采样

```bash
pnpm perf:android seed /tmp/riffet-perf --server http://127.0.0.1:4399   # 造会话（默认 1500 个）、项目、图片并导入
pnpm perf:android startup 20 --json  # 每轮强停所选测试包并重新启动
pnpm perf:android resume 20 --json   # 先打开要测的页面，每轮回桌面 3 秒再从启动器恢复
pnpm perf:android frames reset
# 操作 App
pnpm perf:android frames report 转录快滑
pnpm perf:android profile 8 'riffet\.ui\.timeline'                        # 采样主线程 8 秒，期间操作 App
pnpm perf:android:gate                                                    # 一键跑冷启、冷启后立即切 4 Tab、稳态连切 12 次与静置 3s 0Hz 硬断言
pnpm perf:android:profiles                                                # 真机重采 Baseline / Startup Profile
```

- `pnpm perf:android:gate` 串联冷启动、冷启后立即切 4 个底栏标签、稳态连续切 12 次标签与静置 3 秒 0Hz 断言，任一项不达标直接非零退出；适合作为改动启动或切页热路径后的真机回归门禁。
- `pnpm perf:android:profiles` 在真机 benchmark 包上重采 `baseline-prof.txt` 与 `baselineProfiles/startup-prof.txt`，重采后运行 `pnpm check:android-profiles` 核对格式与 R8 配置。
- `seed` 写的是 Claude Code 的转录文件，服务端以 `CLAUDE_CONFIG_DIR=<目录>/claude RIFFET_ENV_KEEP=CLAUDE_CONFIG_DIR` 启动，`--no-auth`，不碰正式服务。不调用任何 Agent。往某个转录文件追加行，服务端会实时读到，可以模拟进行中的会话。
- 数据用真实规模：会话列表上千条（`--sessions`），至少两个会话在运行。
- 每个场景量两遍：没有无障碍服务，和开着一个无障碍服务（如系统的「无障碍菜单」，用户手机上常见的是 GKD 这类自动化工具）。开着时 Compose 每次变化都重算语义树，输入时约占主线程四分之一。
- `startup` 只记录 `am start -W` 返回成功且为 COLD 的 TotalTime，任一轮无效时整组失败。冷启动逐轮核对 400 ms 预算。另按每次启动前的日志标记匹配同一 Activity 的 Fully drawn 耗时，缺少记录时留空。
- 中位数取中间值，偶数个取中间两值的平均，p95 取从小到大第 ⌈0.95 × 样本数⌉ 个值。启动前固定配对、缓存和编译状态，另测可操作时间。
- `resume` 每轮要求 `am start -W` 成功、LaunchState 为 HOT、TotalTime 为正整数，且包进程 PID 与开始时相同。任一轮无效时整组失败。JSON 的 `hotResumeMs` 是逐轮系统耗时，统计口径同 `startup`。检查草稿、阅读位置和最新消息时，另录屏幕与流的进度。
- `frames` 读 `dumpsys gfxinfo` 最后 120 帧，报整帧和主线程两列。交互场景没有帧时重测。用 `frames report 场景 --stdin --json` 回放原始 framestats。无完整帧时退出码为 2。存在未完成帧或缺少有效截止时间时超时率为 null，单列有效帧分母。带 [HWUI SkippedFrame 位](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/libs/hwui/FrameInfo.h#81) 的记录计入 `incomplete`，其中的 `skipped` 单列。它们可能保留以前的完成时间。其他非零标记照常统计。长场景拆开量，或在 Android 12 及以上另行采集 [Perfetto FrameTimeline](android/measurement.md#2-用一条真实路径校准)。
- `profile` 用 simpleperf 的 `cpu-clock`（模拟器没有硬件计数器），按包含时间列出 App 的帧。看到某个函数占比高，再用 `simpleperf report --symbols '<名字>' -g callee` 看调用方。
- 用 `pnpm trace:android 10 io.github.riffable.android.benchmark` 定位主线程阻塞。脚本分别查询主线程 `doFrame` 和 FrameTimeline 的卡顿类型。缺少后者时查看原始 trace，保留缺测标记。找不到完整的主线程帧，或追踪缓冲区已覆盖旧记录时，脚本以 2 退出。缩短时间后再测。
- 启动回归加 `--check-tempo`。指定旅程用 `--check-tempo=PREFETCH_PLAN,INDEX_WRITE` 等任务名。每个进程单独判定，超限、缺样、未完成和失败或取消均返回 2。执行经过时间包含挂起，排队另列。详见[预算与回归](android/startup.md#预算与回归)。
- 用 `pnpm trace:android --replay 本地文件.pftrace` 回放已有记录。输出最长的五次主线程 `postAndWait` 及其与同进程渲染工作的重叠时间，单位为毫秒。按时间区间关联，上一帧的绘制也可能挡住这一帧。列之间存在嵌套，不能相加。空值表示没有记录到对应切片。
- 对照图表首次绘制时，同时看脚本中的触摸区间。按进程、主线程和输入设备配对相邻的 DOWN 与 UP 或 CANCEL。只统计已配对区间，边界不全时检查 `unmatched_edges`，手势数要对得上实际操作。表中给出与这些区间有交集的最长 doFrame 和 WebView 绘制的完整时长。空值表示没有匹配，抬手后的惯性滚动、输入排队时间和整段操作的卡顿另查原始切片。Perfetto 的 `data_loss` 或覆盖旧记录会让脚本以 2 退出，标为 `info` 的计数保留作诊断。

### 3.3 同级会话切换

从列表进入会话和从会话打开关联会话时保留入场动画。已在会话中切换同级会话时直接替换，消息就绪就显示。用下面的小样本单独核对这段等待，完整帧预算仍按 §4 验收。

用 §3.2 的 `seed` 命令加 `--sessions 44` 生成 49 个会话，选其中 4 轮和 260 轮的两条。保持配对、数据和编译方式一致，先各打开一次。开始录制后，每组强停并冷启两次进入长会话，再从短会话开始交替打开 8 次，每次等 1.6 秒。用下面的命令打开指定会话。

```bash
adb shell am start -W -n io.github.riffable.android.benchmark/riffet.android.RiffetActivity -a android.intent.action.VIEW -d "riffet://session/$SESSION_ID"
```

在 Perfetto 中为测试包启用应用跟踪，按时间读取 `riffet.open`。每组应有 10 条完整记录，缺样、出现 `data_loss` 或缓冲区覆盖时重测。计时从会话同步开始到首批消息进入绘制帧，未包含系统分发链接的时间。对照时只改同级入场判断，按新版、旧版、旧版、新版的顺序取样。

2026-12-27 在 Galaxy S24（Android 14）上对照，两个 benchmark 包使用相同的原生排版库，均按 `speed` 编译。每版各 8 次切入短会话、8 次切入长会话，表中为中位数。

| 操作 | 重播入场动画 | 同级直接替换 |
|---|---:|---:|
| 切到 4 轮会话 | 349.3 ms | 27.3 ms |
| 切到 260 轮会话 | 347.3 ms | 60.7 ms |

## 4. 场景回归清单

改动涉及下列任一页面时，在 benchmark 构建上跑对应场景，结果写进 PR 描述。

| 场景 | 操作 | 通过 |
|---|---|---|
| 冷启后立即切 4 Tab | 冷启内容就绪后依次切完底栏四个标签 | `--check-tempo` 必测项全通过；`RiffetLifecycle` 零 Tab 销毁 |
| 稳态连续切 12 次 Tab | 预热完成后连续点击切换底栏标签 12 次；设置里进出子页 3 次 | 迟到率 ≤ 2%、`mainMs` p99 ≤ 8 ms；单帧 ≤ 32 ms；隐藏的标签不出现在采样里 |
| 静置 0Hz | 无运行中会话时停在 Tab 0（环境品牌标志播完一周期后）静置 3 秒 | 0 帧绘制、0 `Buffer Stuffing` |
| 隐藏页 | 会话页打开时，每 0.25 秒更新一次列表，持续 8 秒 | 隐藏的列表和新会话页不随每次更新重组 |
| 运行中静置 | 列表里两个会话在运行，静置 10 秒 | 出帧不超过 `1000 / ANDROID_INDICATOR_STEP_MS` 每秒 |
| 任务列表 | 慢滑、快滑各 4 次，上下各半；滑动中更新普通会话并将一条可见会话改为等待 | §1 滑动预算；普通更新在停下时出现，等待状态从客户端收到到可见小于 1 秒 |
| 长转录 | 打开 260 轮的会话；连续上滑 12 次（加载更早的页）；慢滑 | 打开 ≤ 50 ms；滑动预算；不跳到中间再跳回底部 |
| 图表与表格 | 快滑经过含 mermaid、公式、表格的回答 | 滑动中不建 WebView；停下后出图 |
| 大编辑与长输出 | 展开 700 行编辑、6000 行输出、2100 行读取 | 单次展开 ≤ 32 ms；块内快滑符合滑动预算；统计与内容完整 |
| 图片 | 展开成组截图，打开查看器，双击缩放，平移，下载 | 首次失败的图片在文件出现后能加载 |
| 输入框 | 聚焦（键盘起落）、连续输入 60 个字符、输入 `@` 和 `/` | 每帧 ≤ 16 ms |
| 进行中的会话 | 每 0.5 秒追加一轮，持续 10 秒；滑动中发起提问 | 每帧 ≤ 16 ms；未变化的行不重算，提问从客户端收到到可见小于 1 秒 |
| 终端、文件、Git | 打开 shell；打开 1 MB 日志并快滑；打开 diff | 打开 ≤ 50 ms；滑动预算 |
| 设置 | 逐个打开子页并上下滑 | 单帧 ≤ 32 ms |
| 日常返回 | 从首页草稿、滚动后的列表、二级设置页、长转录分别回桌面再返回。长转录分别在贴底、停读历史时持续追加，期间断流再恢复 | 同进程保留草稿、当前页面和阅读锚点。贴底时追平最新行。比较恢复首帧、后台 CPU、`client.present`、`riffet.sync.build`，按游标核对重连和末条消息。 |
| 断线与恢复 | 停掉服务 30 秒，再启动；切到后台 20 秒再回来 | §1 断线预算；恢复后数据补齐 |
| 冷启动 | `am force-stop` 后 `am start -W` 三次 | `TotalTime` ≤ 400 ms |

复杂会话回归用同一份正文对照。分别打开连续 8、45、120 和 500 次不同路径的工具调用，记录实际驻留行与首帧测量节点数。把 80 节 Markdown 放在一条回答中，再拆到多轮对比。单独测长表、代码、查找、跨段选择和折叠后返回。

用一组 45 张横竖混合的快照测首屏、反复滑动、三次查看原图以及进程重启。检查图片请求数、行高变化、最慢帧和超时率。只对同一配对且仍在有效期内的版本统计重复下载，超过磁盘预算 5% 的单文件只临时使用。再在四个会话同时追加工具时重复。切换入口和删除会话后确认旧缓存失效。

## 5. 检查

- `pnpm check:compose`：组合阶段的写法（`apps/mobile/AGENTS.md`）。拦下 `ui/timeline/` 下的 `withContext(Dispatchers.…)` 与 `produceState`（确实占住了最终尺寸的，在该行写 `compose-pitfalls: allow <原因>`），以及未限频帧循环（`while (true) { withFrameNanos / withFrameMillis }` / `rememberInfiniteTransition`）、组合阶段 `calculate*Padding()` 和未门控的 `store.list.collectAsState` 调用。
- `pnpm check:android-profiles`：校验 `apps/mobile/androidApp/src/main/baseline-prof.txt`、`apps/mobile/androidApp/src/main/baselineProfiles/startup-prof.txt` 的规则格式与 `android.experimental.r8.dex-startup-optimization=true` 配置。
- `pnpm check:perf`：缓存上限与流队列（[performance.md](performance.md) §3）。
- 代码审查时按 §2 逐条看：新出现的「随内容增长的工作」在哪个线程上、列表有没有回收、重量级视图何时创建、缓存键是不是对象身份、失败会不会被缓存。

## 6. 现状

与规则不符的现有代码。改掉哪条就删哪条；新留下的不一致也记进来。

- §2.3 静态 Mermaid 成图后释放 WebView，首次使用仍有 Chromium 主线程初始化开销。交互预览与图表回退路径仍会触发 WebView 硬件绘制。见[图表复测](android/measurement.md#静态图表与启动复测)。
- §1 冷启时原生恢复图标可以先出现。低端机首次工作台排版与隐藏页签预热仍有超预算的长帧。对照[原生恢复与工作台首绘](android/startup.md#原生恢复与工作台首绘)和[页签预热](android/measurement.md#首帧与页签预热)，同时记录系统首帧、Fully drawn 与实际内容绘制。

- §2.2：斜杠菜单、项目选择面板、助理面板、配置选择器用 `Column + verticalScroll` 一次组合全部条目（`SlashMenu.kt`、`ProjectPickerSheet.kt`、`AssistantSheets.kt`、`ConfigPickers.kt`、`ToolsPicker.kt`）。
- §2.8：服务端截断 diff 时旧文本先用完 16 KB 预算，新文本被截成空（`apps/server/src/timeline/budget.ts` 的 `clipped`），折叠行上的增删统计在读者打开前是错的；Web 与 iPhone 同样受影响。
- §2.5：统计页的图表动画每帧在组合里重采样所有曲线（`StatsCharts.kt` 的 `rememberMorphedTracks`）。
- §1：键盘起落时会话页每帧随 `WindowInsets.ime` 重新测量整页（`forceMeasure`、输入框的 `notifyFocusedRect`），模拟器上键盘起落 4 次主线程约 420 ms。改成平移而不是改尺寸是结构改动，未做。
- §2.1：入口与对端的增量合并已迁到后台。`SessionListState.equals` 仍在发布线程上，需单独测量列表变更时的开销。
- §2.1：打开会话的首帧主要是可见行的首次组合（`TimelineEntryView`、`MarkdownDocument`），模拟器上约 150 ms 主线程，真机上 94–105 ms 一帧。
- §3.2：开着无障碍服务时，语义树的比对和边界更新（`checkForSemanticsChanges`、`boundsUpdatesEventLoop`）占主线程 12–27%；减少隐藏页语义节点的尝试没有可测的收益。
