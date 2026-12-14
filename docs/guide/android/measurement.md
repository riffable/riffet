# Android 性能工程与持续验证

[返回 Android 架构](../android-architecture.md) · 调研基线 `e9828f8f` · 2026-12-12

**测量先检查样本是否有效。** 首次评审只测过未配对启动。本次增加已配对有缓存场景、可重放的帧统计和 FrameTimeline 采集。通过线沿用 [Android 流畅度规范](../android-performance.md)，新的探索目标单独列出。

### 已配对真机对照

2026-12-12，SM-S9360、Android 15、120 Hz、开启无障碍，使用同一测试入口和已有本机副本。两版都安装 benchmark，ART 编译模式为 speed。服务端装入 1,505 个合成会话，长会话 260 轮。按原版、改造版的顺序测量。先各做 20 次强停后启动，另用 3 次强停后启动固定滚动实验的起点。每次滑动持续 420 ms。前后均用新版脚本回放原始帧。

| 观测 | 改造前 | 改造后 |
|---|---:|---:|
| 冷启动 TotalTime 中位数 / p95 / 最大值（ms） | 95.5 / 102 / 102 | 97 / 100 / 100 |
| 列表滑动三次，完整帧中位数 / p95 / 最大值（ms） | 8.82 / 10.70 / 19.17 | 8.01 / 10.47 / 29.04 |
| 深链打开长会话一次，最慢帧（ms） | 23.95 | 28.33 |
| 会话滑动三次，完整帧中位数 / p95 / 最大值（ms） | 12.23 / 15.42 / 23.91 | 11.01 / 13.46 / 19.94 |
| 场景结束时 PSS（KiB） | 262,924 | 233,666 |

- 冷启动 20 次均为 COLD，满足 400 ms 的首屏预算。启动中位数增加 1.5 ms，首帧到能够输入的时间仍缺样本。打开会话的 62 帧里两版各有 2 帧超过系统截止时间，单帧均在 50 ms 内。最慢帧不能用作点击到可操作的总时长。
- 列表超时帧为 6/309 和 9/305，长会话为 6/294 和 4/292。每组三次滑动均另有 3 条完成时间早于起点的记录，超时率留空。分位数合并各次完整帧计算，最大值保留。列表最慢帧升高，长会话中位数仍超过 8.33 ms。短测结束时的 PSS 从 256.8 MiB 降到 228.2 MiB，全天稳态仍需测量。
- 冷启动可用 `pnpm perf:android startup 20 --json` 复测。帧从 `adb shell dumpsys gfxinfo io.github.riffable.android.benchmark framestats` 获取，保留 Flags 和五个时间列即可重放。发布前按 §4 补齐交错重复、多设备、真实流式负载和发布优化构建。

### 断网、重启和草稿

停止隔离测试服务并确认端口不可达。强停 App 后做三次冷启动，TotalTime 分别为 91、96、96 ms。进入列表仍显示 1,505 个会话，深链能打开长会话的本机正文，输入框显示离线状态。此前的集成包另验证了首页草稿、外部链接预填、切页再返回的路径，原草稿文本保留。未在真机触发真实 Agent 或付费任务。

### 长会话中的 WebView

短距离滑动没有经过需要启动 Chromium 的行。另从长会话底部向上翻 12 次，每次手势 420 ms，间隔约 800 ms。最初在触摸移动期间看到 `WebViewChromium.init`，同一主线程帧耗时 163.71 ms。由此补了预览挂载条件和下面两次独立冷进程对照。

| 同一设备，同一 Mermaid 图表 | 只在可见且停稳时创建 | 停稳后异步启动再创建 |
|---|---:|---:|
| 最后一次抬手到 WebViewChromium.init 开始 | 506 ms | 575 ms |
| WebViewChromium.init | 54.83 ms | 13.86 ms |
| 主线程最慢 doFrame | 202.49 ms | 138.89 ms |
| 图层最长 actual frame | 222.36 ms | 158.63 ms |
| benchmark APK 字节 | 13,705,120 | 13,721,665 |

两次都显示出完整图表。保留了 [AndroidX WebKit 的异步启动接口](https://developer.android.com/develop/ui/views/layout/webapps/optimize-webview-startup)。依赖只进入 Android，版本 1.18.0，Apache-2.0。页面复用现有失败提示，公式失败时回退到原文。退出页面后回调只能更新原占位的本地状态。初始化和挂载分别检查可见性与滚动状态。

**首个图表仍有长帧。** 异步版本在创建视图前另有 44.7 ms 的主线程 Chromium 启动切片。最慢帧包含 102.09 ms 的 Compose 应用变更和约 36 ms 的布局绘制。后续要分别量出视图绑定、HTML 传递和首绘开销。两组诊断追踪都记录到 12 次按下，环形缓冲区未覆盖，Perfetto 另报 4 和 5 个丢弃数据块。各一次追踪只用于定位，不能据此推断稳定收益或全程掉帧率。

### 复测图表文档传递

审查修复后的基线为 `4e2a9425`。在另一台 SM-S9360（Android 15，1440 × 3120）上用相同的 1,505 个合成会话、benchmark 包、ART speed 和冷进程复测。每次从 260 轮长会话底部开始，向上读历史，手势持续 420 ms，间隔约 800 ms。第 7 次停在 Mermaid 图表，继续到第 12 次会经过其他内容。两条路径各单独重启。

改造复用 [Android 本地内容加载机制](https://developer.android.com/develop/ui/views/layout/webapps/load-local-content)。生成页只把临时地址交给 `loadUrl`。已有的 `shouldInterceptRequest` 仅为当前文档的主框架 GET 返回内存中的 UTF-8 流，响应禁止缓存。正文继续放在受限的 srcdoc 子框架里，沿用原 CSP 和导航限制。普通 HTML 文件仍走原加载方式。

| 一次实验中的最大时长（ms） | 基线 | 改造后 |
|---|---:|---:|
| 7 次，主线程 doFrame | 141.55 | 63.21 |
| 7 次，图层 actual frame | 164.97 | 109.03 |
| 12 次，主线程 doFrame | 99.75 | 92.82 |
| 12 次，图层 actual frame | 143.02 | 102.11 |

两版都完整显示图表。7 次手势场景的首次图表帧中，Compose 应用变更从 99.35 ms 降到 26.01 ms。12 次手势中优化后最慢帧的 91.34 ms 在 `postAndWait`，需进一步核对渲染线程。Perfetto 报告 7 次场景丢弃数据块各 1、2 个，12 次场景各 0、3 个。每种组合只跑了一次，未达到持续交互的预算。

### 长代码与短距离滚动

对照版本为 `fbf66c84`。SM-S9360，1440 × 3120，Android 15，120 Hz，benchmark 安装后以 speed 编译，使用本机缓存和 1,505 个合成会话。下表取 `gfxinfo framestats`，采集时未运行 Perfetto。只对比同设备、同内容的读数。

**代码块**　在「进行中（追加写入）」的合成转录追加一条含 576 行 Kotlin 的回答，第 i 行为 `val sum{i} = sumOf({i}, {i+1}) // demo`，i 从 0 到 575。每次强停后打开工作台，3 秒后重置帧计数，深链到该会话，3 秒后读数。表中每个数都是一次打开过程中最慢的一帧。不能把它当作打开操作的总耗时。

| 实现 | 第一次（ms） | 第二次（ms） | 第三次（ms） | 中位数（ms） |
|---|---:|---:|---:|---:|
| 组合中高亮和排版 | 98.18 | 99.17 | 88.48 | 98.18 |
| 后台高亮，所有块同时应用样式 | 77.79 | 77.24 | 73.26 | 77.24 |
| 后台高亮，可见块与邻块应用样式 | 38.06 | 40.01 | 40.36 | 40.01 |

后台仍扫描完整代码以保留跨块注释与字符串的样式。过早给屏外文本加上大量样式会触发二次排版。现在先用原文确定尺寸，按可见范围应用样式，已着色的块在本次组合内保留颜色。三个版本的运行顺序为第二行、第一行、第三行。短测只能说明此样本的变化。长代码复制仍取整段原文。

**转录滚动**　从 260 轮会话的底部向上读。每版强停启动三轮，每轮三次 420 ms 手势，每次滑动前重置计数，完成后等 1 秒读取。中位数与 p95 合并完整帧。两组各有 9 条完成时间早于起点的记录。回放确认这 18 条均带有 HWUI 的 `SkippedFrame` 位，保留原始分母，超时率留空。

| 观测 | 对照 | 本轮 |
|---|---:|---:|
| 完整帧中位数 / p95（ms） | 12.60 / 17.05 | 11.87 / 16.22 |
| 主线程 HandleInputStart 至 SyncQueued 中位数 / p95（ms） | 2.79 / 4.60 | 3.10 / 5.17 |
| SyncStart 至 SwapBuffers 中位数 / p95（ms） | 4.58 / 7.06 | 3.71 / 5.61 |
| 超过系统截止时间的完整帧 | 24 / 979 | 23 / 983 |

整帧和提交绘制的耗时降低，主线程区间增加。不同区间可能重叠。对照数据也有波动，尚不能判定 120 Hz 滚动达标。

### 对齐主线程等待和 WebView 绘制

同机用 Perfetto 单独定位图表长帧。将 `postAndWait` 的时间段与同进程 `DrawFrames` 线程的工作求交。设备上有些线程没有名称，使用顶层绘制切片识别。主线程可能在等前一帧，按相同 vsync ID 关联会漏掉等待。用 `pnpm trace:android --replay 本地文件.pftrace` 可复查最长的五次等待。重叠时间只能说明同步发生的工作，不能单独证明阻塞原因。

| 上翻 7 次停在同一张图表，单位 ms | 基线 | 本轮 |
|---|---:|---:|
| 创建 WebView 这一帧的 doFrame | 56.72 | 37.04 |
| 最慢 doFrame | 56.72 | 77.58 |
| 最长图层帧 | 91.48 | 95.78 |

本轮保留占位，避免切换材质录制时把图表行的高度降到零。生成页的 [onPageCommitVisible](https://developer.android.com/reference/android/webkit/WebViewClient#onPageCommitVisible(android.webkit.WebView,%20java.lang.String)) 到达前跳过空白绘制。没有改变文档来源、沙箱、模糊质量或返回手势。同一会话的滑动返回预览、取消、完成均在手机上复核。

**图表首绘仍会超预算。** 创建时的主线程帧缩短，稍后一次 76.99 ms 的等待与 WebView Vulkan 绘制重叠 72.82 ms。该轮对照各有 8、9 个丢弃数据块，两版均观察到图表完整显示。追加实验把显示时机改为页面加载完成后的可绘制回调，连续上翻 12 次仍有约 69 ms 的主线程帧，未保留额外的回调。这些单次诊断不作为帧率通过依据。

### 图表加载期间再次拖动

用上一轮的 `7a619ffc` APK 作对照。两版同一部 SM-S9360、Android 15、1440 × 3120、120 Hz、无障碍开启。benchmark 包以 speed 编译，测试服务有 1,505 个合成会话。每次强停，进入同一份有缓存的 260 轮会话。自底部向上读，连续 7 次从 (680,614) 滑到 (680,2133)，每次 420 ms，间隔 800 ms。第 7 次抬手后等 1,050 ms，从 (340,720) 拖到 (340,1260)，持续 1,250 ms。Perfetto 录最后 3 次手势和停稳后的绘制。

| 观测（ms） | 对照 | 本轮第一次 | 本轮第二次 |
|---|---:|---:|---:|
| 与按住区间相交的最长主线程 doFrame | 71.60 | 8.29 | 9.42 |
| 最长 WebView 绘制 | 64.35 | 70.45 | 54.09 |
| 最长 WebView 绘制开始距最后一次抬手 | −1,098 | +137 | +142 |
| 全段最长主线程 doFrame | 71.60 | 72.66 | 61.60 |

三次都在最后一次按下前创建 WebView。对照在拖动中首次绘制。改动后两次都在抬手后才绘制，停下后能看到图表。已显示的图表保留内容。表里的按住区间按主线程分发事件配对，每份记录都是 3 组，未配对事件为 0。时间差按整毫秒估算。三份记录的 `traced_chunks_discarded` 分别为 26、27、28，处理器标成 `info`。单机短测可以核对事件顺序。首次绘制仍有长帧，不能据此判定 120 Hz 达标。

### 预览脚本与重复打开

当前 Mermaid 响应为 5,340,432 个字符，旧缓存把转义结果按每字符两字节计为 12,220,852 字节，超过 8 MiB 限制。改为共享转义后的 UTF-8 字节，含固定结尾共 6,110,621 字节。每次 [WebResourceResponse](https://developer.android.com/reference/android/webkit/WebResourceResponse) 先读当前图表前缀，再读同一份渲染脚本。正文、主题和读取位置不共享，脚本复用范围见[资源回收](resources.md#4-谁负责回收)。

从底部上翻 7 次停在同一图表，另录整段。对照与本轮的最长主线程 doFrame 分别为 92.94、74.16 ms，最长图层帧分别为 110.63、92.52 ms。带 App Deadline Missed 的图层记录从 47/811 增至 54/809。两次 `traced_chunks_discarded` 分别为 19、29。以上各一次，只描述该次录制。

同一会话内切到源码，等 550 ms，再切回图表，等 1,450 ms，以 `dumpsys meminfo` 读取应用进程。连续 8 次的读数如下。内存采样可能触发 GC，单独采集，不能用这段过程评价流畅度。

| 观测（MiB） | 对照 | 本轮 |
|---|---:|---:|
| 总 PSS 中位数 | 403.89 | 370.18 |
| Dalvik Heap 的 PSS 中位数 | 67.23 | 33.62 |
| 总 PSS 采样最大值 | 428.91 | 379.20 |

两版都在上述 8 次切换后关闭隔离测试服务，确认端口不可达，再切一次源码和预览。对照提示无法连接，本轮仍能显示相同图表。复用限于同一装载且脚本仍在缓存内。脚本被清理、所在进程重启或重新配对后，需要重新获取。

在 `7b7b9218` 上再做 20 轮。切到源码等待 650 ms，WebView 数量 20 次均为 0。切回预览等待 1,350 ms，20 次均为 1。预览状态总 PSS 的前五轮中位数 371.74 MiB，后五轮 371.62 MiB。退出会话回列表 5 秒后，WebView 为 0，总 PSS 385.19 MiB，其中 Graphics 155.17 MiB。送入后台 5 秒后总 PSS 239.64 MiB，Graphics 16.05 MiB。回前台 4 秒后总 PSS 355.66 MiB。能看到视图释放，短测中总 PSS 仍超过 375 MiB 峰值预算。后台读数不能代替全天前台稳态。

普通切到后台后再回前台，断开测试服务，仍能从已有的会话打开图表。另用 `adb shell am send-trim-memory 包名 RUNNING_LOW` 主动触发清理，再次断网并从源码切回预览，客户端显示连接失败。恢复服务后重试，图表重新显示。不要用应用切到后台这一动作推定设备已投递特定的内存回调。

### 静态图表与启动复测

应用代码 `ea2d8ec3`，对照为 `7b7b9218`。本节列出两次改动对测量的影响。旧的 benchmark 会关掉 R8 优化和混淆，新版默认采用发布配置。单独列出可读栈构建，避免把编译优化计入同一项代码改动的收益。

**静态图表。** 服务端已有的 [Mermaid 渲染结果](../../../apps/server/src/previews/diagram-runtime.ts)包含清理过的 SVG。保留子框架的 opaque origin、CSP 和无网络权限。只有本地外页可以收到应用发给固定来源的[一次性端口](https://developer.android.com/reference/androidx/webkit/WebMessagePortCompat)。外页将 SVG 当图片栅格化，应用只收有界 PNG，后台核对尺寸后解码。新 WebView 传字节，旧版传 PNG 数据网址。图表超出窗口、含交互或动画、失败或 4 秒内没有返回图片，继续用已经载入的 WebView。未给网页注册原生对象，未启用 [Chromium 已弃用的软件绘制](https://chromium.googlesource.com/chromium/src/+/HEAD/android_webview/docs/software_draw_deprecated.md)。

同一台 SM-S9360，Android 15、1440 × 3120、120 Hz、WebView 127、无障碍服务开启。每次安装后用 ART speed 编译，强停后打开缓存的 260 轮会话，按前节坐标上翻 7 次，停在 A → B → C 图。Perfetto 每次录 14 秒，确认手势数为 7，未配对事件为 0。每版一次。图层统计可能包含 Buffer Stuffing，次数不能用来计算用户掉帧率。

| 构建 | 最长 doFrame（ms） | 最长图层帧（ms） | 标注 App Deadline Missed 的图层记录 | 成图后 WebView 数 |
|---|---:|---:|---:|---:|
| 对照，可读栈 | 81.20 | 98.46 | 37 / 817 | 1 |
| 静态图实验，可读栈 | 27.01 | 33.10 | 35 / 816 | 0 |
| 本轮，可读栈 | 31.28 | 38.51 | 36 / 815 | 0 |
| 本轮，发布优化 | 29.23 | 35.14 | 31 / 819 | 0 |

本轮发布优化包在这次录制中未出现 WebView 绘制切片。仍有 43.33 ms 的 Chromium 启动切片。对照、静态图实验、本轮可读栈和发布优化包的追踪块丢弃计数分别为 0、2、6、5。首次图表的初始化耗时、完整帧和抬手到出图时间要分别判断。点开静态图会用已有的全屏图片查看器。HTML、SVG 源码块和通用文件预览仍用独立网页。

**冷启动。** 两台设备各自连接隔离服务，使用 1,505 个合成会话。旧版、发布优化、移除重复主题与分批预热、后台创建客户端依次测试。各自强停，保留已配对和已有缓存。只统计系统标记 COLD 的 TotalTime。内容就绪采用 `ReportDrawnWhen` 对应的 Fully drawn，仍等配对恢复结束和列表可用。首次能输入需要单独测。

| 本轮机型 | 20 次首帧中位数 / p95 / 最大值（ms） | Fully drawn 中位数（ms） | 可用就绪样本 |
|---|---:|---:|---:|
| SM-S9360，Android 15，120 Hz | 88.5 / 92 / 93 | 137 | 13 / 20 |
| SM-A215U1，Android 12，720 × 1600，60 Hz，WebView 102，3 GB | 500 / 526 / 552 | 1,005.5 | 20 / 20 |

低端机开着无障碍服务和指针位置显示。首次安装旧包后的未配对启动 1,026 ms 单列。已配对的 5 次预实验首帧中位数，依次为 573、523、496、497 ms。创建客户端移出主线程后，首帧收益未超出波动。另录各版本启动过程的 8 秒 trace，最长 doFrame 从旧版 753.78 ms、仅发布优化 681.97 ms 降到本轮 306.01 ms。原来工作台一次性组合三个隐藏页签，现在以 600 ms 为间隔扩大保留范围，工作台被覆盖时停止扩展。主线程仍有较长的首次排版和预热工作，低端机未过 400 ms 首帧线。

**内存。** SM-S9360 上翻 7 次后，源码和预览切换 8 轮，同前节方法。对照和本轮发布优化包总 PSS 中位数分别是 366.74 和 311.75 MiB。两次运行的编译参数有差异。只替换静态图路径的可读栈实验是 354.32 MiB，本轮最终代码的可读栈包是 330.34 MiB。对照的 8 次观测均有 1 个 WebView，本轮均为 0。低端机两版首轮图表分别在不同滑动次数后进入视口，按截图核对，不合并比较滚动耗时。

**进出长会话。** 使用上述发布优化包，保持同一应用进程。用深链打开上述会话，等 2 秒采样，返回列表后等 2 秒再采样。以 `dumpsys meminfo --local` 取应用总 PSS，按进程号确认全程一致。每轮两点，首尾各 5 轮使用各 10 个读数。采样最大值可能漏掉两点之间的瞬时峰值。

| 机型 | 轮数 / 采样跨度 | 前 5 轮中位数 | 后 5 轮中位数 | 全程中位数 | 采样最大值 |
|---|---:|---:|---:|---:|---:|
| SM-S9360 | 60 / 249 s | 298.37 MiB | 276.56 MiB | 282.01 MiB | 313.48 MiB |
| SM-A215U1 | 40 / 178 s | 195.85 MiB | 196.45 MiB | 195.91 MiB | 202.95 MiB |

两台手机的这批读数都低于 375 MiB 峰值预算。旗舰机中位数仍高于 250 MiB。上述旅程覆盖反复打开与退出，缺少全天使用、真实多会话流式和关闭无障碍的对照。旧版可读栈与本轮发布优化不能直接比较并据此归因。

### 首帧与页签预热

2026-12-12，用上一节交付的 benchmark 包和本轮优化包在两台真机上对照。设备、测试服务和缓存按机固定，两台各有 1,505 个合成会话。ART speed，已配对，无障碍开启，低端机保留指针位置显示。顺序为旧版、分帧实验、最终版。实验版也测了 20 次冷启动。最终版额外把慢恢复动画延迟到显示时创建，并去掉列表默认筛选时的两次全量归属计算。

**启动。** 每版强停再启动 20 次。每次完整保留本机缓存。首帧取系统的 COLD TotalTime，内容就绪取系统日志中仍可读的 Fully drawn。报告时点仍需完成恢复，且列表可用、为空、出错或不可达。输入法和首个字符响应另测。

| 设备 | 旧版 → 最终版首帧中位数 / p95 / 最大值（ms） | 内容就绪中位数（ms） |
|---|---|---|
| SM-S9360 | 87 / 90 / 90 → 86 / 88 / 89 | 136（13 次） → 130（13 次） |
| SM-A215U1 | 495 / 521 / 524 → 470.5 / 490 / 497 | 1045（20 次） → 898.5（20 次） |

**预热。** 启动时设备观察器照常注册，首次使用时才查询权限。设备控制或前台服务需要时主动刷新。网络监听在 IO 线程注册，事件送回主线程。恢复本机数据的 IO 调度提到首帧前。语言未变且没有本进程已发通知时，跳过重复的会话渠道更新和已发通知查询。

工作台只在窗口活跃、没有键盘或侧栏遮挡、没有横滑时扩大保留范围。未露出的会话列表在同一个 LazyColumn 中分帧扩展测量高度，设置按现有分组准备。首次滑入就给出完整布局，随后保留进度和滚动位置。平板侧栏、设置双栏和搜索定位直接用完整布局。

**分时段复核。** 另录每次 8 秒的 Perfetto。下表按应用主线程第一条切片对齐，列出各时段内开始的最长 doFrame，单位为 ms。按两机各自工作台出现的时间，分别取会话列表和设置的预热时段。高刷机取 1.2–1.8 秒、1.8–2.4 秒，低端机取 1.8–2.4 秒、2.4–3.2 秒。读数包含同一帧的其他工作。两个数表示两次录制，旗舰机旧版只录了一次。

| 设备 | 整次启动 | 会话列表预热 | 设置预热 |
|---|---|---|---|
| SM-S9360 | 34.99 → 22.81、21.29 | 30.69 → 22.81、20.52 | 34.99 → 15.16、17.76 |
| SM-A215U1 | 344.43、276.63 → 200.88、216.83 | 231.17、242.14 → 86.42、70.93 | 344.43、276.63 → 85.01、79.87 |

首次工作台排版仍有长帧。一次启动中的预热帧只用于定位，持续交互还要另测图层帧和截止时间。追踪中有丢弃块，计数和原始样本一同保留。

**内存。** 同一进程反复打开和退出 260 轮长会话，20 轮，每次进出各停 2 秒取总 PSS，共 40 点。下表为中位数和采样最大值，单位为 MiB。

| 设备 | 旧版 | 最终版 |
|---|---|---|
| SM-S9360 | 283.07 / 325.58 | 281.69 / 299.78 |
| SM-A215U1 | 154.69 / 172.66 | 146.83 / 151.93 |

高刷机中位数基本持平。循环后单独取样，图形部分为 151.0 MiB，GPU 缓存中有 62.57 MiB 可回收。总 PSS 保留这些占用。20 轮读数覆盖数分钟，尚缺 24 小时数据。两机均使用相同顺序测试，未随机交替版本，不能把小差异归因到单项修改。

**单独核对前后台。** 最终版另起进程，从设置返回首页，在同一进程依次采样。下表每格为总 PSS / 其中的图形占用，单位为 MiB。高刷机在后台的交换区 PSS 为 45.95 MiB。回前台后图形占用恢复，需和连续进出长会话的场景分开看。

| 设备 | 首页 | 后台 20 秒 | 回到前台 3 秒 | 再等 20 秒 |
|---|---|---|---|---|
| SM-S9360 | 198.85 / 100.00 | 68.61 / 11.28 | 176.24 / 88.05 | 182.33 / 88.05 |
| SM-A215U1 | 119.92 / 23.93 | 109.06 / 14.81 | 129.67 / 20.60 | 129.66 / 20.60 |

在两台手机分别提前切入会话列表和设置，再核对列表纵向滚动后横滑往返的位置。隔离构建中用 160 个合成会话对比旧版与最终版的完整筛选结果，两个布局、五种筛选、五组搜索、六个项目范围和两种选中状态共 600 组均相同。

### 热恢复与长流

用 [`pnpm perf:android resume 20 --json`](../android-performance.md#32-数据帧与采样) 逐页采样。首页留未发送草稿，列表滚动到可辨认的条目，设置进入二级页。长转录分别停在末尾和历史位置，后台继续追加带编号的合成消息。另测断流后多次返回，记录请求时间、续传游标、恢复到最新编号的时间和可见锚点。

系统 HOT TotalTime、主线程恢复首帧和追平最新消息分开报告。用 Perfetto 划出 Activity 停止到恢复的区间，排除切换动效后，核对后台 `riffet.sync.build` 和 `client.present` 的次数。前者包含收到的新正文，后者记录展示计算。区分应用图层实际交付的帧与无绘制的主线程回调。断线 30 秒取同一进程的用户态和内核态 CPU 增量，另录在线空闲对照。记录垃圾回收开销，预算按进程总量判断。

## 1. 评审时的测量能力

| 观测 | 能回答的问题 | 缺口与修正 |
|---|---|---|
| [benchmark 构建](../../../apps/mobile/androidApp/build.gradle.kts)、[R8 配置](../../../apps/mobile/androidApp/benchmark-rules.pro) | 可做同配置前后对照和方法采样。 | 关闭了混淆和优化。与用户安装的 release 代码布局可能不同。保留诊断构建，验证发布收益时另用相同优化、仅开放 profileable 的受控构建。 |
| `am start -W` | SM-S9360、Android 15、开启无障碍、ART speed，下发冷启动命令得到 107、93、85 ms。 | 只到未配对引导首屏。缺少恢复列表、进入会话和允许输入的时刻。强制预编译条件下也无法量出应用 Baseline Profile 的边际收益。 |
| [OpenTrace](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/Trace.kt) | 从非重拨打开到 [Timeline](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/Timeline.kt) 观察到条目并等待一次帧回调。 | 一个全局标记，固定 cookie。连续打开会结束上一次，空会话没有首行。改用访问级标识和完成、空、失败、取消结果。帧回调与实际呈现分别记录。 |
| [性能脚本](../../../scripts/android-perf.mjs) | gfxinfo 最近每帧的总耗时、主线程局部耗时和可用截止时间。 | 无效样本可能输出 0。长场景会丢开头。短场景保留原始帧、分母和缺失项。 |
| [追踪脚本](../../../scripts/android-frame-trace.mjs) | 采集 ftrace 和进程数据，统计主线程顶层 doFrame，按整数毫秒列出超过 16、32、100 ms 的次数。 | 当前未请求 FrameTimeline 数据源。不能用这三档判断 120 Hz 超时，也不能推断 GPU 何时交付。 |
| [MetricsReporter](../../../apps/mobile/androidApp/src/main/kotlin/riffet/android/MetricsReporter.kt)、[ClientPerf](../../../apps/mobile/client/src/commonMain/kotlin/riffet/shared/ClientPerf.kt) | 前台每 5 分钟采总 PSS、Java 堆和登记缓存。共享投影可以通过 sink 计时。 | 短时峰值、后台和频繁切换可能漏采。Android 未找到设置 ClientPerf.sink 的生产路径，`client.present` 不能假定已有读数。 |

### 脚本回放

分别将下列三组 CSV 交给 `node scripts/android-perf.mjs frames report case --stdin --json`。第 2、3 组均为 Flags=1，整帧 40 ms，脚本中的主线程区间 2 ms。它们是解析器输入，未使用真机计时。

```text
Flags,IntendedVsync,FrameCompleted,HandleInputStart,SyncQueued,FrameDeadline,

Flags,IntendedVsync,FrameCompleted,HandleInputStart,SyncQueued,
1,1000000,41000000,1000000,3000000,

Flags,IntendedVsync,FrameCompleted,HandleInputStart,SyncQueued,FrameDeadline,
1,1000000,41000000,1000000,3000000,17666667,
```

| 输入 | 当前输出 | 进入持续验证的判定 |
|---|---|---|
| 只有表头 | 0 帧，统计为 null，退出码 2 | 交互场景无效。静止场景另需证明确实观测到有效窗口与完整时间段。 |
| 没有 FrameDeadline | 1 帧，缺失 1，超时数与比例为 null | 保留整帧数据，截止时间缺失。超时率不可用。 |
| 有 FrameDeadline | 1 帧，超时 1 | 有效，保留非零 Flags 和原始时间。 |

判定器先核对进程、窗口、采样覆盖和时序合法性，再计算分位数。输出总帧数、有效截止时间帧数、超时数、缺失数、整帧 p50/p95/p99/max。截止时间缺失时不把该帧计为达标，缺少必需证据的整次实验标为待重测。不要把不同口径混入同一趋势。

## 2. 用一条真实路径校准

以「点开已有会话，看到缓存正文，开始输入，远端追平」为第一个实验。每次打开用独立短期编号关联各阶段。只在诊断构建记录，排除配对信息、服务器地址、消息、项目路径和持久标识。

1. 记录点击、控制器接收、发起磁盘读取、应用缓存、投影完成、第一帧可见、输入可用、首次追平。输入可用和网络追平是两个独立里程碑。已打开列表、空状态、离线可读、必须配对和拒绝访问分别统计。成功口径不能把错误页算作快速恢复。
2. 沿用 `riffet.cache.load`、`riffet.sync.restore`、`riffet.sync.build`、`riffet.markdown.prepare` 和 `riffet.timeline.layout`。跨挂起阶段使用成对的异步区间，取消也要结束。为 `client.present` 接入可关闭的本地计时，统计正文重算次数、解析输入字符、队列字节峰值、重拨与缓存命中。测速完毕移除观察者。
3. [Android 启动指标](https://developer.android.com/topic/performance/vitals/launch-time) 区分首帧 TTID 和可交互 TTFD。对启动目标，Android Activity 的 Compose 宿主已接入 [ReportDrawnWhen](https://developer.android.com/topic/performance/benchmarking/macrobenchmark-metrics)。恢复结束后，列表有缓存、已加载、报错或不可达时可以绘制。这个信号与会话输入就绪时间分别记录。应用内后续切页单独计时。
4. [Perfetto FrameTimeline](https://perfetto.dev/docs/data-sources/frametimeline) 要求 Android 12 及以上。追踪脚本已启用下面的数据源。采集后先查应用和目标图层有无记录，再对照 expected 与 actual、渲染线程和调度情况。按显示帧、图层和进程区分样本，避免多窗口重复计数。较低 API 单独保留可用的 gfxinfo 与系统跟踪。

```text
data_sources { config { name: "android.surfaceflinger.frametimeline" } }
```

可用以下 SQL 检查数据源和图层覆盖。它只列记录数，禁止直接当作掉帧率。

```sql
select p.name, a.layer_name, a.jank_type, count(*) as samples
from actual_frame_timeline_slice a
join process p using (upid)
where p.name = 'io.github.riffable.android.benchmark' and a.dur > 0
group by p.name, a.layer_name, a.jank_type
```

## 3. 工具选型与采用条件

| 工具和上游证据 | 先做的实验 | 何时进入常规流程 |
|---|---|---|
| [Now in Android StartupBenchmark](https://github.com/android/nowinandroid/blob/2982e63cb691ad49cd009aab43dc206fee6699c2/benchmarks/src/main/kotlin/com/google/samples/apps/nowinandroid/startup/StartupBenchmark.kt) 每个编译模式冷启动 20 次并等待内容。 | 先在同一优化包、同样数据下用 [Macrobenchmark](https://developer.android.com/topic/performance/benchmarking/macrobenchmark-overview) 试验启动与滚动。收集 StartupTimingMetric、FrameTimingMetric 和 trace。 | 用固定场景重跑能稳定定位同一瓶颈再引入测试模块。该模块只做性能旅程，不扩张为 UI 样式测试。 |
| [Baseline Profile](https://developer.android.com/topic/performance/baselineprofiles/measure-baselineprofile) 影响设备端编译。[Startup Profile](https://developer.android.com/topic/performance/startupprofiles/overview) 影响构建期 DEX 布局。 | 同包比较 None、Partial 禁用与要求 Profile、Full，记录预热次数。再固定编译条件，对照是否应用 Startup Profile 的两份构建。 | 观察有缓存和无缓存的启动、首次进入会话、包体和构建耗时。每次只变一个因素，收益超出重复实验波动才保留。 |
| [Compose 编译器报告](https://developer.android.com/develop/ui/compose/performance/stability/diagnose) 与 [强跳过机制](https://developer.android.com/develop/ui/compose/performance/stability/strongskipping) | 只在分析构建输出报告。先用 trace 定位组合，再检查参数稳定性、对象身份和读状态的层级。 | 用重组次数、整帧及交互延迟验收。禁止仅为改善报告给可变对象标记 Immutable。 |
| [JankStats](https://developer.android.com/topic/performance/jankstats) 可按 Window 附加当前场景。 | 确认离线实验缺少的上下文后再试。只标记页面类别、滚动、输入法、流式和窗口模式。对照启停采集的成本。 | 只保留聚合数据，不自动上传。它的卡顿判定和系统帧截止时间分别报告。 |
| [LeakCanary](https://square.github.io/leakcanary/fundamentals-how-leakcanary-works/) 与 [Android 内存分析](https://developer.android.com/topic/performance/memory) | 先看总 PSS、缓存和存活实例，出现持续增长再用独立调试构建观察旧 Activity、store、Presenter 和 WebView 的引用链。 | 堆转储只用合成数据并限制访问，分析结束清理。转储会暂停进程，不和帧测量一起跑。 |

## 4. 发布前要看到的证据

- **每次改动**运行现有检查，选择对应的[场景](../android-performance.md#4-场景回归清单)。使用相同 APK 变体、设备、系统、刷新率、温度范围、数据和网络条件。记录提交、设备档位、无障碍状态、编译模式、有效样本和失败数。
- **受控设备**分别覆盖低内存 60 Hz 和高刷新率真机，开启与关闭无障碍各跑一组。开机后稳定再测，基线与候选交替运行，热降频和无效数据单列。固定 1500 个会话、260 轮长转录、至少两个活跃会话。离线恢复、键盘、快滑、双窗格另分场景。
- **初次建立基线**先用相同版本做重复对照，测出噪声。启动专项每模式 20 次，报告中位数、p95 和原始值。滑动目标若要从现行 5% 向 1% 收紧，每组先收集至少 1000 个有有效截止时间的交互帧，跨多次旅程报告分布。1% 是探索目标，三次启动或单批 120 帧都不足以证明达成。
- **持续集成**先按 [Android CI 指引](https://developer.android.com/topic/performance/benchmarking/benchmarking-in-ci) 保存指标、设备上下文和脱敏 trace 的受限引用。样本不足显示未测。先观察，待相同版本重复对照稳定后，才按设备与场景拦截可复现的退步。当前 [移动 CI](../../../.github/workflows/ci-mobile.yml) 只负责编译应用，尚未启用该门槛。
