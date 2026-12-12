# Android 并发调度、内存与资源回收

[返回 Android 架构](../android-architecture.md) · 调研基线 `e9828f8f` · 2026-12-12

**实施结果**　应用 `CLIENT_WORK_BUDGET` 和已有流预算。终端输入、日志、文件缓存及下载受限，快照暂存和消费者共享流额度。图片按装载隔离，只复用内存缓存，进程重启后部分图片需联网重取。下载拒绝用当前入口重试归属未知的旧记录。预览脚本按装载实例共享转义后的字节。下文保留重构前的证据和后续验收条件。

**先限制能排队的工作量，再决定并行度。** 由每个队列的所有者控制接收和释放。终端按键、最新尺寸、可重建的索引、不可丢的提交各有不同的处理方式。让已有所有者决定满载时怎么办，只有竞争同一种稀缺资源的任务才共用额度。

## 1. 从两个无界队列开始

`e9828f8f` 中两个 `Channel.UNLIMITED` 曾登记在[性能检查基线](../../../scripts/perf-rules-baseline.json)。以下停滞实验只描述改造前的风险，现行容量来自 `CLIENT_WORK_BUDGET`。

**终端输入。** 在隔离副本的 client JVM 里创建 [TerminalConnection](../../../apps/mobile/client/src/commonMain/kotlin/riffet/shared/TerminalConnection.kt)，保持 Connecting，刻意不启动消费协程。循环一万次，每次交替请求 80 或 81 列、30 行并调用 `sendInput("x")`。测试用反射读取私有 commands，逐项 tryReceive 到空。得到 **10,000 条 Size 和 10,000 条 Input**。此实验只测生产者可堆积的条目，无真实网络、用户速度或内存峰值结论。

- 尺寸已经有 `wantedSize`。将尺寸和外观改为有界的最新值通知，更新消费标记时复查版本，避免最后一次变更丢失。需要维持输入与 resize 先后顺序时，用输入作为分界，只合并相邻的同类变更。
- 输入和粘贴必须有序。`commands` 和等待控制权的 `pending` 共用条数、UTF-8 字节额度。转交时不提前释放，发送、明确拒绝、断开或失去控制权后结算。控制权请求和释放保留独立容量及顺序。禁止丢弃最旧按键给新按键腾位置。
- 旧 `sendInput` 仍返回 Unit，需处理拒绝的调用方用 `trySendInput`。对 IME 和硬件按键分别处理拒绝，不能显示为成功。拒绝整个超大粘贴，保留原文供用户重试。断线时区分未接收和已交给网络但结果未知，旧代按键不自动重放。与 Swift 调用方一起迁移。
- [TerminalCanvas](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/terminal/TerminalCanvas.kt) 已有正确的区分。模拟器消费有序字节，画面更新只需要最新屏幕。保留绘制失效信号的合并和窗口复制。当前发布间隔 16 ms，120 Hz 设备上另测按键到回显时间，先区分网络、模拟器和绘制等待。

**日志。** [AppLog](../../../apps/mobile/client/src/commonMain/kotlin/riffet/shared/AppLog.kt) 按单行和队列的 UTF-8 字节限制待写内容，超额先丢明细并计数。文件轮转只限制已落盘内容。验收要覆盖批量写出、持续产生日志时的导出，以及出口脱敏。

## 2. 调度规则和调用约定

[协程 1.11.0 的实现说明](https://github.com/Kotlin/kotlinx.coroutines/blob/8564f65764d3d05893cec026c6e94250e2b23874/kotlinx-coroutines-core/common/src/CoroutineDispatcher.kt) 明确了 `limitedParallelism(1)` 只保证两次挂起之间串行。跨挂起等待必须按业务选择单一消费者、互斥或版本复核。[Semaphore.withPermit](https://github.com/Kotlin/kotlinx.coroutines/blob/8564f65764d3d05893cec026c6e94250e2b23874/kotlinx-coroutines-core/common/src/sync/Semaphore.kt) 可以限制在途数量。先创建任意多协程再让它们等许可，仍会保留全部请求和闭包。

[SyncDial](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/SyncDial.kt) 每次拨流创建一份 `SyncQueueBudget`，由快照暂存和消费队列共用。队列按原序消费，结束时取消生产者并释放未读数据。`redialOnOverflow` 负责连续溢出的等待，主通道和子通道各自从已应用游标恢复。子通道最后一个读者退出时，同步撤销该实例的流和翻页；同 ID 的新访问不能继承旧任务的加载标记。普通后台暂停与入口凭据失效分别处理，见[数据一致性](data.md#2-修复路径与接口约束)。

[Tempo](startup.md#运行时调度设计) 的恢复任务即使在第一次调度前就被取消，也要清除本次等待状态。停止窗口时注销帧、内存和温度观察，各个可选系统回调分别处理注册与注销失败。旧窗口迟到的回调不得恢复当前窗口的预热。

| 工作 | 谁接收和执行 | 满载、失效与释放 |
|---|---|---|
| 发送、停止和控制帧 | 原有会话写入者。阻塞 I/O 离开主线程，同一存储按顺序执行 | 可持久化命令先确认落盘。状态回写按原身份。流溢出从已应用的游标恢复，见[数据设计](data.md)。 |
| 可见正文、图片和预览 | 正文由装载下的 presenter 负责，图片复用 Coil。CPU 计算走 Default。按来源、正文版本与展示参数去重 | 旧版本计算可取消。最后一个读者离开才取消共享任务。结果过期不得重新填充缓存。 |
| 预取与索引 | [SessionLists.prefetch](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/SessionLists.kt) 已经串行抓取候选。按最近活动筛选在后台进行，按步骤取得名额。索引按版本补齐 | 有更新时只保留最新一批需求，暂停不可见预热。恢复索引从未完成版本继续。不能因旧任务仍在运行永久漏掉最后一次变更。 |
| 用户下载 | [DownloadCenter](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/shared/Downloads.kt) 已按 ID 和 run 去重。按来源和所有者核对，认领前限定等待数。实际传输共用并发额度 | 等待只留轻量参数。删除、取消和完成只结算匹配 run。重试须定位原来源，不能把历史路径交给当前入口。 |

所有者在接收时核对目标和预算，成功后才保留载荷。每项工作明确接收、执行、释放三个时刻。等待网络时不持有保护状态的锁。在途上限、队列上限与单项大小各自命名，数字只取 [budgets.ts](../../../packages/contracts/src/budgets.ts)。调整客户端终端输入、待写日志、并发下载的额度时，先采集正常峰值和最慢消费者的排空速度，再按可接受等待时间与内存余量取更小值。禁止直接套用 SSE 或服务端终端预算。

## 3. 复用 Coil 的能力

[Coil 文档](https://coil-kt.github.io/coil/image_loaders/) 建议共享 ImageLoader。[RiffetImages](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/platform/RiffetImages.kt) 统一适配传输与解码，转录与头像共享加载器。以下建议依据项目锁定的 3.6.3 源码。

1. [MemoryCacheService](https://github.com/coil-kt/coil/blob/29cae3b4212ebea927b15da5bf2ad79fbb6f5c99/coil-core/src/commonMain/kotlin/coil3/memory/MemoryCacheService.kt) 支持请求指定键并校验尺寸。[NetworkFetcher](https://github.com/coil-kt/coil/blob/29cae3b4212ebea927b15da5bf2ad79fbb6f5c99/coil-network-core/src/commonMain/kotlin/coil3/network/NetworkFetcher.kt) 未指定磁盘键时使用 URL。授权头的同源检查发生在联网时，缓存命中需另验身份。不可变附件按配对、所有者与资源 ID 区分。可改写文件另带版本，没有可信版本时重新验证或跳过缓存。键中不放令牌。
2. [DiskCache.Builder](https://github.com/coil-kt/coil/blob/29cae3b4212ebea927b15da5bf2ad79fbb6f5c99/coil-core/src/commonMain/kotlin/coil3/disk/DiskCache.kt) 默认按剩余磁盘的 2% 计算，限制在 10–250 MiB。当前图片适配器关闭了 Coil 磁盘缓存。仓库的 phone.diskBytes 注释针对 iPhone 附件。先明确 Android 持久化范围、清除路径与敏感内容策略，再用已有 Builder 设置额度。
3. 改造前 Markdown 图片按 `IMAGE_DISPLAY_EDGE_PX_PHONE` 限到 1080，`FlexibleImage` 固定请求 1440。现在两者使用统一上限。按显示框和统一长边预算选择解码尺寸，查看器另按缩放需求取图。以正方形 ARGB_8888 为例，1440² 的像素数据约 7.91 MiB，1080² 约 4.45 MiB。实际分配由解码器、源尺寸和像素格式决定。

## 4. 谁负责回收

[MetricsReporter](../../../apps/mobile/androidApp/src/main/kotlin/riffet/android/MetricsReporter.kt) 读取总 PSS、Java 堆和 [CacheRegistry](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/platform/CacheRegistry.kt)。已登记图片、渲染页、文件缓存和 Markdown 解析结果。文件和解析树按字符串长度及节点数估算。缓存总和无法代替 PSS。

[RendererShells](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/ServerContentPreview.kt) 在锁内检查缓存并登记共享请求，锁外联网、转义和编码。键由装载实例的 `LocalImageScope` 和渲染路径组成。切回同一地址会得到新身份，缺少身份时跳过缓存。缓存只保存渲染脚本与固定结束标记，每条消息的正文和主题留在自己的前缀里。WebView 每次请求新建独立的读取流。

最后一位读者离开时，在同一把锁下移除请求并取消任务。后台编码结束回到锁内，核对任务仍活动以及缓存清理版本。清理后旧读者可读到已请求的结果，旧结果不能再填入缓存。缓存按 UTF-8 数组实际长度计费，使用手机文本预算的一半，与[转录解析](rendering.md)分摊总额。超限的单页只供当前读者使用，已打开的预览持有的字节随视图释放。登记表不捕获旧 Activity 或旧 store。

## 5. 分批验证

1. 重放上面的停滞消费者，追加纯尺寸突发和等待控制权两组输入。记录接收、明确拒绝、取消、发送和待处理数，核对守恒及顺序。纯尺寸突发只保留最终尺寸，断线后旧代自动补发 0。用现有终端 socket 用例验证租约与粘贴。
2. 同时跑下载、流式会话和历史预热。暂停磁盘和网络消费者，再触发清理与切服。峰值不得越过各自额度，旧代缓存回填 0，清理后在途额度回到 0。先撤下低优先级预取，不能牺牲命令确认。
3. 真机整日普通使用按总 PSS 评估。现行稳态预算 250 MiB，峰值低于 375 MiB。另在固定场景重复打开和关闭 20 次，对比每轮静置后的 PSS、登记字节及残留对象。短时循环只能发现持续增长，不能替代整日测量。
