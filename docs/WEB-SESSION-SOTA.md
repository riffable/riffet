# Web 流式会话页 SOTA 架构规格

状态：已落地（2026-12-16）。承接 [SYNC-V3.md](SYNC-V3.md)、[WEB.md](WEB.md) 与 [性能预算](guide/performance.md)，定义 Web 端流式会话页在长会话截断、快速切换、高频流式输出与回归验证中的架构不变量与资源预算。

## 1. 目标与五条不变量

Web 会话页的核心约束是：长会话窗口截断不丢上下文状态、热切换不丢已测几何与阅读上下文、高频流式输出不产生全量重算或布局抖动、所有回归都能在真实浏览器中自动拦截。围绕这一目标收敛为五条不变量：

### 1.1 窗口无关真值（`toolSummaries` + `TurnOutlineV3.at`）

- 服务端 `apps/server/src/timeline/service.ts#TimelineService` 维护车道级工具摘要，经 `apps/server/src/sync/service.ts#SyncService` 在 `hello.toolSummaries` 与 `reset` 后的 `{ type: 'toolSummaries', summaries }` 控制帧下发 `LaneToolSummary`（覆盖子 Agent、后台作业、关联活动与可选 `brief`）。
- 实时流期间，`apps/web/src/sync/session.ts#SessionSync` 通过 `mergeDecoratedToolUpserts` 合并已接受但可能落在当前窗口之外的装饰工具行 upsert，再由 `apps/web/src/app/session/sessionViewCache.ts` 的 `writeLaneToolSummaries` / `writeToolSummaries` 按每行单调 `seq` 水位线写入状态。
- `linkedActivities` 经 `apps/web/src/app/session/useSessionSync.ts` 与 `apps/web/src/app/session/transcriptRows.ts#analyzeTranscriptTimeline` 参与活动去重：即使发起工具行已移出 `LaneWindow`，仍不会重复渲染独立活动行。
- 进行中回合的起始时间不依赖窗口内是否仍保留首条用户行，`apps/web/src/app/session/useSessionTranscript.ts` 从 `TurnOutlineV3.at` 构造 `authoritativeTurnStarts` 交给 `apps/web/src/app/session/timelineTurns.ts#activeTurnState`，与 `metricsByRun` 共同提供稳定的计时与输出指标。

### 1.2 热会话驻留池与 HTTP/1.1 并发护栏（`SessionRuntimePool` + `WarmSessionView`）

- 在 IndexedDB 首次读取结束前切回会话，`SessionSync` 复用这次读取并保留一个连接名额。读到游标后直接续传，超过原有读取时限就请求快照。
- `apps/web/src/sync/pool.ts#SessionRuntimePool`（浏览器单例位于 `apps/web/src/sync/browser.ts#browserRuntimePool`）在会话切换时保留最近访问的 `SessionSync` 实例及其完整内存窗口与 `seq` 游标。
- 非活跃会话在 `idleSuspendMs` 内保持 SSE 连接以支持零延迟切回，但总活跃流数量受 `maxLiveStreams` 严格限制，防止在 HTTP/1.1 下挤占浏览器同源 6 连接上限；超限时调用 `SessionSync.suspend()` 仅关流、不丢窗口，再次进入时由 `SessionSync.resume()` 走增量续传。
- `apps/web/src/app/session/sessionViewCache.ts#WarmSessionView` 与运行时池按同容量配对，跨切换保留 `subagents`、`jobs`、`linkedActivities`、`summaryBriefs`、实测虚拟行高 `heights` 与披露选择 `remembered`，使热切首帧直接以实测几何与已知展开状态渲染。

### 1.3 不可变 `ToolRun` 切片与零弹跳合并

- `apps/web/src/app/session/TranscriptRowView.tsx` 按首项键缓存过程块内的 `ToolRunSlice`，经 `sameSlice` 对比条目引用；未变更切片保持原 `entries`/`tools` 引用，跳过 `ToolRunBlock` 重渲染与 `apps/web/src/app/session/toolView.ts#groupAdjacentToolRunEntries` 重算。
- 当中间分隔项消失导致已折叠的 `ToolRun` 吸收实时尾部时，`ToolRun` 通过 `absorbedTail`（`prevFollowed.current && !followedByContent`）在同一 commit 传 `still` 给 `apps/web/src/components/ui/collapse.tsx#Collapse` 同步展开，避免先归零高度再回弹。

### 1.4 零抖动流式热路径

- `useSessionSync` 只在大纲、用户行或关联运行变化时重建回合导航。旧消息缺少回合键时保留完整时间线，供 `timelineTurnKeys` 推断归属。
- `useTimelineDigest` 只从工具事件读取调用 ID、描述和提示词，按事件对象复用摘要。切回会话仍可复用同一事件的摘要，事件回收后释放。
- **窗口原地更新与零分配计量**：`apps/web/src/sync/window.ts#LaneWindow` 在同位增量更新（`pos` 与 pending 归属不变）时执行原地替换，并用无分配的 `estimateJsonBytes` 计算 UTF-8 JSON 字节数，避免每帧 `JSON.stringify` 与 `TextEncoder` 分配。
- **Prose 前缀块复用与流式节流**：`packages/timeline/src/prose/wire.ts#decodeProseDocument` 按 `settledPrefixBlocks` 复用上一帧已落定的 `DisplayBlock` 引用；`apps/web/src/app/session/Markdown.tsx` 的 `useLiveText` 在流式末块超过 2000 字符后按文本长度在 100ms–1000ms 间自适应节流重解析，且在读者选中文本时冻结子树替换。
- **内容感知行高估算**：`apps/web/src/app/session/virtualRows.ts#estimateRowHeight` 按行类型与有界扫描估算未测高行的初始像素高度，减小虚拟列表滚动与回合跳转时的偏移跳变。

### 1.5 闭环回放与生产级位移门禁

- `apps/web/src/lib/layout-shift-monitor.ts#installLayoutShiftMonitor` 提供可选 `force: true`，允许回放与基准测试在生产构建中同样采集非动画布局位移（`unanimated`），普通生产会话保持零运行开销。
- `apps/web/src/replay/ReplayView.tsx` 与 `apps/web/src/app/terminal/NativeSession.tsx` 保持一致的 `busy`/`working`/`turnProgress` 推导，包裹于 `apps/web/src/app/session/sessionFrame.tsx#SessionFrame`，并透传 `catchingUp`、`linkedActivities`、`persistedHeights`、`persistedRemembered` 与 `WorkingIndicator` 的 `metrics`/`progress`；`apps/web/src/replay/transport.ts#replayTransport` 支持可选 `pages`/`onGet`，可确定性回放截断窗口翻页与大纲请求。

## 2. 预算与生命周期

所有运行时上限统一收口在 `packages/contracts/src/budgets.ts` 与 `packages/contracts/src/sync.ts`（并由 `pnpm gen:budgets` 同步至 Kotlin 契约）：

| 预算项 | 定义位置 | 上限与默认值 | 说明 |
| --- | --- | --- | --- |
| 热会话运行时池 | `SESSION_RUNTIME_POOL` | `maxEntries: 6`、`maxLiveStreams: 3`、`idleSuspendMs: 30_000`、`maxBytes: 24 MiB` | 控制内存总占用与 HTTP/1.1 活跃流上限 |
| 客户端车道窗口 | `LANE_WINDOW.web` | `rows: 2_000`、`bytes: 8 MiB` | 超限时优先裁掉远离读者的一端 |
| 同步帧与快照 | `SYNC_BUDGET` | 快照 `512 KiB / 300 行`（上限 `2 MiB / 1000 行`）；翻页 `256 KiB / 100 行`（上限 `1 MiB / 500 行`）；单帧 `256 KiB`；`outlineTurns: 50`、`liveActivities: 200` | 模型输出行免于单行 `64 KiB` 截断 |
| Prose 流式解析 | `PROSE_BUDGET` | `streamingThrottleMinMs: 100`、`streamingThrottleMaxMs: 1_000`、`blockCacheEntries: 512`、`blockCacheBytes: 1 MiB` | 约束流式重解析频次与已解码块缓存 |
| 本地持久缓存 | `apps/web/src/sync/cache.ts` | 尾部 `500 行 / 1 MiB`，`CACHE_SESSIONS = 8`；后台关流 `HIDDEN_CLOSE_MS = 60_000` | 冷打开首屏渲染与断流续传基线 |

生命周期与清理规则：

- **租借与所有权**：普通会话页经 `useSessionSync` 向 `browserRuntimePool().acquire(sessionId)` 租借句柄，卸载或切换时调用 `release()`。`refCount === 0` 时启动 `idleSuspendMs` 宽限计时器；回放页与单测通过 `source` 注入隔离传输，使用独立 `createWarmSessionView`，不污染全局池。
- **LRU 淘汰与流槽抢占**：新会话入池或体积增长超过 `maxEntries`/`maxBytes` 时，仅淘汰 `refCount === 0` 的最久未用非活跃实例并执行 `close()`；活跃流达到 `maxLiveStreams` 时，仅挂起最久未用的非活跃流，绝不中断已挂载会话。
- **后台、登出与删会话清理**：标签页隐藏满 `HIDDEN_CLOSE_MS` 后由 `SessionSync` 自动关流，恢复可见或重连网络时续传；`apps/web/src/lib/cache-registry.ts` 触发内存裁剪时调用 `trimInactive()`；登出或清空转写（`onTranscriptsCleared`）清空 `SessionRuntimePool` 与 `WarmSessionView`；删除会话（`onSessionsDeleted` / `SyncCache.onForget`）立即 `drop(sessionId)` 与 `dropWarmSessionView(sessionId)`。

## 3. 多服务器与 Mac 归类

- **多服务器**（见 [多服务器规范](guide/multi-server.md)）：会话、同步车道、`toolSummaries`、翻页与大纲均属 **A 类（工作对象）**，按会话归属经 `apps/web/src/lib/api.ts` 路由到对应服务器，组件与同步层不硬编码本地 `/api/`。热会话驻留池、`WarmSessionView` 与本地 IndexedDB 缓存为当前浏览器的派生运行态，按会话 ID 隔离。
- **Mac 客户端**（见 [Mac 范围规范](guide/mac-scope.md)）：会话流式阅读与实时控制属 **W 类（工作路径）**。协议层已通过 `apps/mobile/contracts/src/commonMain/kotlin/riffet/contracts/Sync.kt` 的 `LaneToolSummary` 与 `SyncFrame.Hello.toolSummaries` 完成增量对齐；Mac 侧沿用 `LANE_WINDOW.mac`（`1_500 行 / 6 MiB`）与自身原生视口池，不共享 Web DOM 虚拟化状态。

## 4. 验证与门禁命令

改动会话同步、虚拟化、Markdown 流式渲染或回放基建时，按需执行以下验证并确保全绿：

```bash
# 单元与契约测试
npx vitest run apps/web/src/sync apps/web/src/app/session apps/server/src/sync packages/timeline

# 类型、模块、分层、性能、设计、文档与隐私门禁
pnpm typecheck
pnpm check:modules
pnpm check:layers
pnpm check:perf
pnpm check:design
pnpm check:docs
pnpm check:privacy

# 跨端生成物一致性
pnpm gen:budgets:check
pnpm gen:timeline-fixtures:check
pnpm gen:contracts:check

# 真实浏览器回放与 Web 性能门禁
pnpm replay:transcript run <recording.jsonl>
pnpm perf:web
```
