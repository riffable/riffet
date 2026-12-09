---
module: mobile.sync
verify:
  - pnpm check:perf
  - pnpm gen:timeline-fixtures:check
co-change:
  - when: SessionSync.kt#RowWindow
    with:
      - SessionStore.kt#loadOlder
    reason: 行窗口边界与分页语义变化直接影响历史加载与各端阅读锚定
---

## 职责

KMP `:client` 会话同步运行时、列表同步、本地缓存与窗口化状态容器（Android、iOS、macOS 三端共用）。

## 入口

- `SessionSync.kt#RowWindow`：单会话 SSE 同步引擎、窗口模型、分页与子车道同步。
- `SessionStore.kt#loadOlder`：面向原生 UI 的会话状态门面与分页加载入口。
- `SessionLists.kt`：侧栏列表 bootstrap、增量与多服务器列表同步。

## 不变量

- 同步流的 `generation`、`epoch` 与 `seq` 单调推进，不得因迟到响应倒退；切会话时原会话未完成回调不得污染新会话窗口。
- 新增同步协议字段必须经 `packages/contracts` 与 `pnpm gen:timeline-fixtures` 验证跨端解码一致。

## 外部行为

- 消费服务端同步协议 v3（`docs/SYNC-V3.md`）并向三端原生界面输出统一状态流。

- 停止请求的 HTTP 202 只表示受理。已打开会话的控制帧和重连 hello 按会话 ID 与请求 ID 结算，快照缺少回执时由 Outbox 保留原请求。

## 排障

- 原生端时间线停更或分页错位：先核对 `SessionSync.kt#RowWindow` 与服务端 `timeline_heads` 的 `generation`/`epoch`。
