# Android 本地数据、同步与一致性

[返回 Android 架构](../android-architecture.md) · [同步协议 v3](../../SYNC-V3.md) · [多服务器](../multi-server.md)

**保留文件副本和可重建索引。** 时间线日志负责离线窗口和续传，Android SQLite FTS4 只负责查找。Android 待发记录在 IO 线程写入，失败保留草稿并阻止提交。服务端协议沿用原版本。若待确认命令需要跨记录事务，按 §4 做独立对照。

## 1. 本机的哪份数据可信

| 数据 | 当前实现 | 恢复原则 |
|---|---|---|
| 远端会话、列表、历史窗口 | [SessionLists](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/SessionLists.kt) 保存入口与各对端摘要。[TimelineCache](../../../apps/mobile/client/src/commonMain/kotlin/riffet/cache/TimelineCache.kt) 先写行日志，再写元数据。 | 可先读设备上次保存的内容。授权恢复后按同一目标追平。晚到副本不得覆盖在线结果。过期或损坏的游标作废，可读的正文留作离线预览。 |
| 全文索引 | [Android](../../../apps/mobile/client/src/androidMain/kotlin/riffet/cache/TranscriptIndex.android.kt) 通过 SQLite 事务替换消息和 FTS4 词条，中文用重叠双字。iOS 用 [FileTranscriptIndex](../../../apps/mobile/client/src/commonMain/kotlin/riffet/cache/FileTranscriptIndex.kt)，macOS 用内存索引。 | 只索引主车道。索引允许落后，返回结果前核对来源、可见权限和版本。升级可重建。 |
| 待确认操作 | [OutboxEntry](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/composer/Outbox.kt) 保存原请求和附件 ID。Android 用 [SharedPreferences](../../../apps/mobile/client/src/androidMain/kotlin/riffet/ui/composer/Outbox.android.kt)，Apple 用文件。新建会话另由 [NativeSessionCreationOutbox](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/composer/NativeSessionCreationOutbox.kt) 保存目标和首条消息。 | 记录从本机受理到远端明确回执之间的事实。不能被缓存淘汰。损坏或归属不明时保留原始记录、停止自动发送，允许核对或取回可读输入。 |

### JVM 回放发现

以下是修复前的故障样本。当前约束见 §2。

在 `e9828f8f` 的 JVM 构建产物上直接调用 [SyncFixtures.row](../../../apps/mobile/client/src/jvmTest/kotlin/riffet/sync/SyncFixtures.kt)、`TimelineCache` 和 `FileTranscriptIndex`，使用同一个 `InMemoryLocalFiles` 模拟跨实例保留的文件。样本行用 `row("a", 1, seq, text)` 的默认 assistant 类型，窗口取 `SyncWindow.PHONE`，`TimelineSnapshot.changed = null` 触发全量重写。每次重建缓存和索引，均丢弃旧实例的内存队列。以下数字来自合成数据，Android FTS4 和真实进程被杀仍待复测。

| 操作 | 实际结果 | 原因 |
|---|---|---|
| 单行 `alpha` 完成索引，同一行改为 `bravo`，保存后跳过索引。重建并执行 `indexMissing()`、`indexPending()`。再 `forgetSession`，跳过索引并重复重建。 | 更新后日志 seq=2，旧词命中 1，新词 0。删除后日志为空，旧词仍命中 1。 | [SessionStore](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/SessionStore.kt) 在连续保存告一段落后补索引。待办只在内存中，启动时只找缺少会话 ID 的索引，遗漏同 ID 的旧内容与孤立条目。 |
| 把一行一操作的 g1/10 改写成一行一操作的 g2/1，保留新日志并恢复旧元数据，模拟两次写之间退出。 | 读取的行 seq=1，元数据仍为 g1/10。 | `TimelineCache.read` 只校验格式、解析完整性、操作数和行数。等量改写可以通过。 |
| 同样的单行样本文本改为 1000 个“汉”字，seq=3，比较元数据与日志实际 UTF-8 编码长度。 | `logBytes` 为 1225，实际 3225 字节。 | `String.length` 计算代码单元。[rowBytes](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/LaneRows.kt) 与磁盘日志都使用此口径。 |

## 2. 修复路径与接口约束

**恢复时保持一次有效订阅。** [SyncStream](../../../apps/mobile/client/src/commonMain/kotlin/riffet/shared/SyncStream.kt) 只唤醒当前退避。回前台时，连接中和已就绪的请求继续使用原队列。切换网络时立即替换旧连接。主通道应用快照或增量后，如果在发布前被取消，下一次拨号先在窗口锁内补发当前结果，再带已应用游标续传。即使服务端只回 hello，最后一行仍能显示。换会话后旧订阅失去发布权。

**长会话先回放用量时也要读到正文。** [SyncDial](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/SyncDial.kt) 按运行 ID 或原生消息 ID 合并连续的累计指标。遇到其他帧、队列读空或达到帧数预算时发布。指标帧填满队列时，生产者等待消费端排空，超过流静默时限才重拨。字节超限、正文和控制帧沿用原有溢出处理。

**列表读取按服务器合并。** [SessionReads](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/SessionReads.kt) 让推送与轮询复用正在执行的读取。期间只保留最后一次推送的版本，结束时对照 ETag 决定是否补读。缺少版本或重启后版本回退也要核对。入口推送只读入口，宿主的兜底轮询会检查可用的对端。移除对端时取消其读取。

**预取不能覆盖较新的副本。** `SessionPrefetch` 在磁盘读取、联网返回和提交前核对当前访问、装载与目标对端。网络等待不持缓存锁。`TimelineCache.readForPrefetch` 返回本次读取的写回条件。`Prefetch.save` 在同一把锁内比较原始元数据，只忽略访问时间。即使没有行变化，游标也可能已前进。读时未命中则要求该通道仍为空且期间没有移除操作。删除后再建、清空缓存和重启恢复用 `TimelineCacheTest` 核对。条件不满足时放弃本次预取，后续刷新再追平。

**授权按实际请求判定。** HTTP 与会话 SSE 将收到 401 的请求是否经过链接保留在异常里，结果返回后不重新查询对象位置来猜测请求去向。经链接的 401 不能确定拒绝来自哪台服务器，只终止相应读取或标记对端离线。入口的凭据被拒时，`SessionStore.signedOut` 收回主订阅和子通道的执行权，停止翻页和预取。配对页可能覆盖仍在收集数据的子会话页，不能靠退出组合取消上游。`SessionSyncTest` 要同时覆盖转发和直连，确认同名子通道重新进入时不接收上次分页结果。

**日志与游标。** 沿用 `TimelineSnapshot` 和 `TimelineMeta`。全量重写时给日志首记录与元数据写入同一新标识，空日志也要有标识。追加沿用该标识，保留操作数、行数和尾部完整性检查。读取时标识不同、日志残缺、旧格式无标识，都清除续传游标并重取快照，舍弃未经核实的上下文与大纲。generation 只判相等，seq 仅在同代有序。浏览历史中段和快照未收完时沿用 `LaneRows.capture` 的空游标。

**让索引可以自愈。** 以日志标识和已提交操作数表示内容版本，追加改变计数，重写改变标识。全文索引接口从只返回会话 ID 演进到返回每会话的已索引版本。Android 在替换消息与词条的同一事务写版本，文件索引将版本和内容原子替换。空结果也记录版本。启动时先比对元数据，增补缺失、重建错版、删除孤立项。搜索命中还要核验对应日志完整性，无法核实就暂时隐藏并排队修复。版本比对只加载必要的日志，不能在启动时回放全部历史。

索引写入中有新保存时，完成回调只能确认自己消费的版本。失败保留待办，在下次已有调度或启动时继续。回收、解绑与删除先从可查询集合移除。复用 `cacheFinalizer`，使同一目录的列表、对端副本、行日志与索引在新装载首次访问前等待旧写和清理结束。

**统一字节口径。** 以 [预算常量](../../../packages/contracts/src/budgets.ts) 为准。流队列当前为 256 帧、8 MiB，手机窗口为 800 行、4 MiB。帧按 UTF-8 文本、行按序列化内容、日志按实际写入字节计量，复用已算的长度。把 [SyncGate](../../../apps/mobile/client/src/commonMain/kotlin/riffet/shared/SyncStream.kt) 暂存的 rows 与消费队列共用限额，释放时逐帧移交权重。超额取消该次生产，从已应用的游标恢复，未完成快照重新取。单行超限走协议截断和按需取全，不能静默丢行。

## 3. 写操作怎样跨进程恢复

Signal Android 的 [IndividualSendJobV2](https://github.com/signalapp/Signal-Android/blob/a012ce59ad3838d4fa90c0e899cf4c59774abb6f/app/src/main/java/org/thoughtcrime/securesms/jobs/IndividualSendJobV2.kt) 持久化消息 ID，执行时重读本地记录，跳过已发送消息。[JobDatabase.insertJobs](https://github.com/signalapp/Signal-Android/blob/a012ce59ad3838d4fa90c0e899cf4c59774abb6f/app/src/main/java/org/thoughtcrime/securesms/database/JobDatabase.kt) 用事务保存任务、约束与依赖。[JobController.init](https://github.com/signalapp/Signal-Android/blob/a012ce59ad3838d4fa90c0e899cf4c59774abb6f/app/src/main/java/org/thoughtcrime/securesms/jobmanager/JobController.java#L102-L106) 启动时将未结任务重新置为待处理。

Riffet 缺少可按 ID 重建整份发送请求的本地消息表。保留完整请求，借鉴执行前复核的做法。继续由 [SessionComposer](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/SessionComposer.kt) 认领和结算，沿用 [服务端发送接口](../../../apps/server/src/routes/native.ts) 按会话和 commandId 查回执的契约。

1. **绑定目标。** 普通发送向新建会话看齐，持久保存配对来源、明确的入口或对端、会话与原命令 ID。物理线路由 `ServerRoutes` 选择。入口地址相同但重新配对时，需核对配对记录和服务端身份。老记录缺失目标且无法证明归属时暂停。在线回调另验 store 与 `PeerList` 实例，解绑后不重新查路由把结果写进入口。
2. **持久接收。** 将 `list/save/remove` 的阻塞访问移到按存储文件串行的 IO 路径，保留同步命令判定所需的已确认快照。保存成功才允许 POST。生产环境无法打开持久存储时应返回失败，移除静默回退内存的路径。写失败保留草稿，晚到成功只能清除发起时的草稿版本。
3. **核对结果。** 在途、进程退出与超时均可能留下未知结果。先按原 ID 核对 HTTP、控制帧及 Run 列表。明确受理后结束发送待办，任务执行结果由同步流继续更新。停止请求的 202 仍需匹配最终回执。只有契约允许重试时才发送原 ID 和原载荷。删除持久记录失败时，重启仍先核对，禁止生成新命令补发。

## 4. 用什么证据决定换库

| 候选 | 适用条件与代价 |
|---|---|
| 现有文件与偏好 | 第一轮保留。修复上面三处，记录待办扫描、写放大、恢复与查找成本。 |
| [系统 SQLite 事务](https://www.sqlite.org/transactional.html) | Android 待办需要按键查询或多条原子变更时先试。独立于升级时会删表的搜索库。[WAL](https://www.sqlite.org/wal.html) 可并行读写，仍只有一个写者，长读可能阻碍检查点。事务内禁止等待网络。 |
| [Room KMP](https://developer.android.com/kotlin/multiplatform/room) | 多端共享实体和 DAO 时比较。需配置各目标 KSP、schema 和平台构造。内置驱动有利于统一 SQLite 版本，必须实测包体、Apple 链接与编译成本。 |
| [SQLDelight](https://sqldelight.github.io/sqldelight/2.1.0/multiplatform_sqlite/) | 复杂 SQL 与查询计划需要跨端共用时试验。由 SQL 生成类型安全接口，各目标选择驱动。[迁移](https://sqldelight.github.io/sqldelight/2.1.0/multiplatform_sqlite/migrations/) 用版本化 SQL，逐驱动验证事务与回滚。 |

### 迁移与验收

- 先扩展现有 `TimelineCacheTest`、`CollectBoundedTest`、`NativeSendOutboxTest`、`LinkedServerRoutingTest`。上表三例须做到旧词和孤立命中 0、新词补索引后命中 1、跨代游标为空、字节与 UTF-8 一致。落盘失败时 POST 为 0，同一请求丢回执后远端只产生 1 个 Run，解绑再连错误回写 0。
- 在相同 benchmark 设备上用 1500 个会话、260 轮长转录、两路流式更新，另造 1、100、1000 条合成待办。每档重复 30 次，分别报告冷恢复、待办保存和查询的中位数、p95、主线程磁盘访问次数、实际写入量及峰值空间。采集首次打开、使用中和重启后数据。此处为拟议实验，帧预算沿用 [流畅度规范](../android-performance.md)。
- 同等正确性下，若目标瓶颈在重复实验中未稳定改善，保留原实现。若迁库，先验证旧格式可读。暂停该来源写入，单事务导入并核对身份、载荷和条数，提交切换标记后只用新写入者。切换前中断可重试导入。切换后回退必须先反向导出并核对最新记录。回退窗口结束后删除旧读取与迁移分支，禁止双写。
