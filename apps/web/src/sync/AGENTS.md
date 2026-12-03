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

Web 端同步协议 v3 客户端：管理 SSE 连接、游标续传、快照/增量应用、回合大纲与本地缓存。

## 入口

- `session.ts`：单会话同步引擎核心，负责连接、重连退避与时间线行状态推进。

## 不变量

- `apps/web/src/sync/` 严禁导入 `apps/web/src/app/` 下的任何 UI 或页面模块（`pnpm check:layers` 拦截）。
- `generation`、`epoch` 与 `seq` 必须单调校验，迟到或过期帧不得回写覆盖当前视图状态。
- 重连使用统一退避，且被取代的请求通过 `AbortSignal` 立即中止。

## 外部行为

- 与服务端 `apps/server/src/sync/` 遵循同一同步协议 v3（`docs/SYNC-V3.md`）。

## 排障

- 会话反复全量重载或丢增量：对比服务端 `timeline_heads` 与 `session.ts` 持有的 `generation`/`epoch`/`seq`，运行 `npx vitest run apps/web/src/sync`。
