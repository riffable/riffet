---
module: web.sync
verify:
  - npx vitest run apps/web/src/sync
  - pnpm check:layers
co-change:
  - when: session.ts
    with:
      - apps/web/src/app/session/useSessionSync.ts
    reason: 同步客户端帧处理与视图 Hook 共享状态契约，修改快照/增量/控制帧须同步核对消费侧
---

## 职责

Web 端同步协议 v3 客户端：管理 WebSocket 与 SSE 连接、游标续传、快照/增量应用、回合大纲与本地缓存。

## 入口

- `session.ts`：单会话同步引擎核心，负责连接、重连退避与时间线行状态推进。

## 不变量

- `apps/web/src/sync/` 严禁导入 `apps/web/src/app/` 下的任何 UI 或页面模块（`pnpm check:layers` 拦截）。
- `generation`、`epoch` 与 `seq` 必须单调校验，迟到或过期帧不得回写覆盖当前视图状态。
- 重连使用统一退避，且被取代的请求通过 `AbortSignal` 立即中止。

## 外部行为

- 首次读取缓存期间切回会话或标签页，沿用当前读取。到达读取时限或拿到游标后，由 `SessionSync.start()` 发起首次连接。
- 与服务端 `apps/server/src/sync/` 遵循同一同步协议 v3（`docs/SYNC-V3.md`）。优先用 WebSocket，旧服务或升级失败时沿用 SSE。
- `pool.ts#SessionRuntimePool` 按 `packages/contracts/src/budgets.ts#SESSION_RUNTIME_POOL` 跨切换保活最近会话运行时，受 `maxLiveStreams` 约束防止耗尽 HTTP/1.1 连接槽；释放后在 `idleSuspendMs` 宽限期内保流，超期挂起并保留窗口与游标，重入时增量续传。
- 窗口增长触发 `pool.ts#SessionRuntimePool` 重新核对字节预算，优先淘汰最久未用的空闲会话。
- `session.ts#SessionSync` 在 `hello`/`toolSummaries` 之外经 `mergeDecoratedToolUpserts` 合并脱离当前窗口的实时工具 upsert，维持车道级 `toolSummaries` 单调更新。

## 排障

- 会话反复全量重载或丢增量：对比服务端 `timeline_heads` 与 `session.ts` 持有的 `generation`/`epoch`/`seq`，运行 `npx vitest run apps/web/src/sync`。
