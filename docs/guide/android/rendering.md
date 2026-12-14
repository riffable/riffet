# 实时会话与增量渲染

[返回 Android 架构](../android-architecture.md) · 调研基线 `e9828f8f` · 2026-12-12

**实施结果**　`TimelinePresenter.content` 与速率分流。独立普通段落复用稳定前缀，复杂 Markdown 走完整解析。相同 JVM 合成输入下，100 次追加累计解析 102,400 字符，结束时完整校验 102,598 字符，共 204,998，原为 5,181,100。仅更新速率 100 次，正文准备 0 次。字符数只衡量解析器输入量。 下文保留重构前的证据和后续验收条件。

**保留现有行分组、Compose 列表和 Markdown 解析器。先让速率更新绕开正文，再消除流式回答反复解析旧段落的成本。** 把长消息拆成多个列表项会改变整条选择、查找定位和无障碍阅读顺序，只有前两步后测量仍指向单条消息布局，才进入这项实验。下文的接口和验收值用于迁移，现状单独标出。

## 一条更新实际经过哪些层

| 阶段 | 已能复用 | 仍在重复的工作 |
|---|---|---|
| [LaneRows.kt](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/LaneRows.kt) 和 [MainLane.kt](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/MainLane.kt) | `RowWindow.apply` 按 key 更新和裁剪。`MainLane.build` 根据行实例、Run 和失败标记复用 TimelineItem。 | 同位置变更仍遍历窗口，新行或移动触发排序。`publishLocked` 在后台建模期间持有车道锁，应单独量持锁时长。 |
| [TimelinePresenter](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/timeline/TimelinePresenter.kt) 和 [TimelineRows](../../../apps/mobile/client/src/commonMain/kotlin/riffet/ui/timeline/TimelineRows.kt) | `updateTimelineGrouping` 能替换同一回合内的局部变化。结构变化时全量分组，再沿用相等的旧行。 | `speedInputs` 把速率和活跃回合一起交给 `present`。即使行都复用，仍要扫描分组、计算间距和回合导航，再调 `prepare`。 |
| [SessionScreen](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/session/SessionScreen.kt) 和 [TimelineLayout](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/TimelineLayout.kt) | 滚动时普通更新可缓发。展开的过程拆成多个列表项，`sameEntry` 复用不变的子项。 | 分组对象变化会在组合中重走 `layoutTimeline`，分配条目列表、行起点表和去重集合。 |
| [PlainText](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/PlainText.kt) 和 [ProseBlocks](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/ProseBlocks.kt) | 围栏外的完整段落交给 Markdown，尚在增长的尾部按纯文本绘制。 | 后台预热与组合都扫描流式文本。单条正文中的块由 Column 逐个组合，外层 LazyColumn 只能按条目回收。 |

[预热代码](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/TranscriptMarkdownWarmup.kt) 先准备最新文档，历史交给进程级 `history`。主会话、子 Agent 共用一个 `collectLatest`。一次发布可取消另一个车道的历史预热。新会话只有少量文档时不会覆盖旧值，旧文本可继续被引用。另一个差异是预热只检查运行中或有问题的过程，`ProcessFolds.isOpen` 还考虑能否自动折叠和读者的手动选择。

## 有多少文本被重复处理

在本仓库 `:shared` 的 JVM 产物中，以空缓存启动。每次提交一段新增的 ASCII 正文，实际调用分段、默认解析与[缓存](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/MarkdownRender.kt)。每次调用都成功返回了一个文本片段，其中可包含多个 Markdown 段落。可在同模块测试环境按下列输入复核。

```kotlin
val paragraph = "a".repeat(1024) + "\n\n"
val keys = mutableListOf<String>()
for (k in 1..100) {
    val source = splitStreamingMarkdown(paragraph.repeat(k)).settled
    if (cachedPreparedMarkdown(source) == null) {
        rememberParses(prepareMarkdown(source))
        keys += source
    }
    if (k % 25 == 0) {
        println(listOf(k, source.length, keys.sumOf { it.length },
            keys.count { cachedPreparedMarkdown(it) != null }))
    }
}
```

| 段落数 | 最新前缀字符数 | 累计交给解析器的字符数 | 仍可查到的前缀数 |
|---:|---:|---:|---:|
| 25 | 25,648 | 333,400 | 25 |
| 50 | 51,298 | 1,308,050 | 50 |
| 75 | 76,948 | 2,923,950 | 75 |
| 100 | 102,598 | 5,181,100 | 100 |

该输入下，第 k 个前缀长 1,026 × k − 2，每新增一段都会产生一个更长的缓存键。第 100 段时累计解析输入为最新前缀的 **50.5 倍**。这是每段恰好发布一次时的工作量。真实流可能合并更新。Android 帧时、堆占用和节省比例需真机测量。

## 开源实现的适用范围

- Telegram 的 [MessageObject.generateLayout](https://github.com/DrKLO/Telegram/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/src/main/java/org/telegram/messenger/MessageObject.java#L9137-L9195) 根据内容和平台决定布局块。[ChatMessageCell.setVisiblePart](https://github.com/DrKLO/Telegram/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/src/main/java/org/telegram/ui/Cells/ChatMessageCell.java#L5329-L5360) 计算可见块范围，[drawMessageText](https://github.com/DrKLO/Telegram/blob/4a0740dc2a41e53bbb563eee9dafdcf3999bb8d7/TMessagesProj/src/main/java/org/telegram/ui/Cells/ChatMessageCell.java#L13970-L13988) 在部分绘制路径使用它。长消息可以有比消息本身更细的处理单元。Compose 端先拆解析工作，保留原生文本选择与语义树。
- Element X 的 [TimelineItemsFactory.replaceWith](https://github.com/element-hq/element-x-android/blob/ecec98d33b7786b41c9bba420da893f431036f67/features/messages/impl/src/main/kotlin/io/element/android/features/messages/impl/timeline/factories/TimelineItemsFactory.kt) 在计算线程内串行更新差异缓存，按 uniqueId 匹配，关闭移动检测，随后遍历并分组。Riffet 已有行身份和顺序，优先利用上游已知变更，避免额外计算一遍通用列表差异。
- [JetBrains LazyListState](https://github.com/JetBrains/compose-multiplatform-core/blob/cf4cda7fe7778898c582a05a385b452f300ad3f6/compose/foundation/foundation/src/commonMain/kotlin/androidx/compose/foundation/lazy/LazyListState.kt) 的 `requestScrollToItem` 会取消当前滚动，并在下一次测量覆盖按键保位。[AndroidX 默认预取](https://github.com/androidx/androidx/blob/ce91ce1c3dd85c79c8d399471d0d5c9e7ecb6d9b/compose/foundation/foundation/src/commonMain/kotlin/androidx/compose/foundation/lazy/LazyListPrefetchStrategy.kt) 随方向调整并取消过时请求。框架预取负责预组合与测量，应用预热只准备文档。本地核对 Foundation Android 1.12.1 的 classes.jar，`rememberLazyListState` 有预取策略、缓存窗口重载。上游分支与锁定版本有差异，先维持默认预取。

## 目标接口和迁移次序

### 1. 让每种变化只触发必要的工作

- 按[宿主生命周期](../android-architecture.md#4-生命周期和唯一写入者)装配唯一的主 Presenter。保留 `presentation` 对 Swift 的行为。在 Presenter 内从同一份带会话身份的状态拆分正文、活动、速率。正文输入包含车道窗口、排队项、回合状态、影响文案的语言等。指标与速率只改相应显示值。`activeTurnId` 仍参与分组。Android 的 WorkingFooter 单独读速率。SessionScreen 改订阅不含速率的状态后，再删除现有的 derivedStateOf 过滤。
- 先以现有 `patchable` 为准。若完整扫描仍占主要开销，才给内部窗口快照附加基准版本、本次版本和变更键。`RowWindow.drain()` 已由 `LaneRows.capture` 为落盘消费，显示路径不能再取一次。以同一次 apply 的结果派生只读变更提示。合并跳过了基准版本、分页、重排、折叠边界变化或来源不明时，走现有完整算法。只允许合并可重建的展示快照。
- 例如末条回答追加文字，更新正文及引用该回答的已结束过程或工具页脚。新增交互工具可能改变分组。审批、失败、停止回执和用户定位继续通过现有优先刷新机制。切换会话时，即便 ID 相同也要校验装载和打开代次。

### 2. 让解析结果按内容复用

- 由 `:shared` 持有解析状态，`:client` 只提供分组与行身份。按当前装载、会话、车道、行键匹配结果，用正文版本拒绝晚到的任务。将 `splitStreamingMarkdown` 的结果随预处理传给行，去掉组合中的第二次完整扫描。每条活跃回答只保留当前有效前缀和未完成尾部，旧版本不再逐个进入公共缓存。
- 先为可证明独立的普通段落复用已解析块，记录原文区间。追加时重看交界处，查找高亮和复制仍使用消息内偏移。未闭合围栏、跨段引用、嵌套列表、表格、公式、图片及非追加改写沿用原解析路径。仅凭空行不能保证 Markdown 语义独立。结束时用完整正文校准，检查引用解析、查找、跨段选择和首尾间距。
- 过渡期保留旧解析器作为复杂输入的唯一实现。用相同输入离线比较分段与整文结果，生产不双跑。普通段落不能保证等价时，撤回块复用，保留旧前缀淘汰和速率隔离。

### 3. 按可见范围安排预热

现有回调只有 `prepare(TimelineGrouping)`，主会话和子会话共享这个函数，参数里缺少来源。先给内部调用补充来源信息，传递会话、打开代次、车道和分组，子车道按父路径和 toolCallId 区分。Compose 按同一个来源提供可见键和实际折叠结果。后台读取不可变需求快照，不持有 LazyListState。UI 只在来源、正文版本均匹配时读取结果。保留 Apple 调用方的公开签名。

- 首帧还没有视口时沿用尾部准备，有查找目标时优先目标附近。布局后由 [Timeline](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/Timeline.kt) 通过 `snapshotFlow` 提交可见键范围及滚动方向。只在范围、方向或折叠变化时更新。可见内容先于相邻内容，反向、隐藏、弹栈、切服时取消对应预热。删除全局 `history`。主会话与子车道分别持有需求，同一文档只解析一次。同步解析结束后仍要检查取消与版本。
- 对未准备好的内容沿用稳定占位或上一份仍匹配的前缀。首次贴底继续用现有请求，阅读历史用稳定键保位。速率、预热完成和普通增量都不强制滚回底部。
- 按[文本总预算](../../../packages/contracts/src/budgets.ts)统一核算源码、解析树、高亮、测量及渲染页，向 `CacheRegistry` 登记。现有 256 条解析缓存缺少字节限制，[RendererShells](../../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/ServerContentPreview.kt) 单个超大页也会保留。超额条目只供当前显示。先用堆快照校准权重，再检验合计占用。清理时使在途任务失效，避免刚清完又写回。

## 交付证据

| 输入 | 通过条件 |
|---|---|
| 只改变速率，正文和回合固定 | 首次发布后 `updateTimelineGrouping`、Markdown 准备和 `layoutTimeline` 调用增量均为 0，速率继续更新。 |
| 上述 100 段合成输入 | 新方案累计解析字符数目标 ≤ 最终正文的 3 倍，含一次完整校准。旧版完整前缀缓存残留 0。该值只验收普通段落实验。 |
| 一边翻历史一边追加，切到子车道再返回 | 回到原锚点，结束的行无意外高度变化，停止滚动后立即取最新。等待交互从收到到可见 < 1 秒。 |
| [真机回归](../android-performance.md#4-场景回归清单) | 同设备、同数据和编译模式，开关无障碍各测。260 轮会话打开单帧 ≤ 50 ms，滑动按刷新周期、掉帧 ≤ 5%。对比 `riffet.sync.build`、`client.present`、`riffet.markdown.prepare`、`riffet.timeline.layout` 与整帧。单独确认计时已启用。 |

每一步独立比较并可单独撤回。若剩余瓶颈集中在单条超长正文的组合与测量，再试验按顶层块展开列表。跨块选择、搜索偏移、读屏顺序或阅读锚点任一退化就保留单条消息布局。
