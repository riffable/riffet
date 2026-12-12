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

- 打开时先在窗口锁外读缓存。恢复和构建共用一次加锁，回到原调度器后再核对订阅和窗口身份，一起发布正文与缓存时间。
- 缓存未命中时，当前订阅可在后台先拨流。网络帧仍进同一个有界队列，原调度器发布本地首条消息和发件箱后才消费。切换、失败或溢出时取消生产者并丢弃积压，重拨只用窗口已应用的游标。

- 可选预取和索引按会话或文档让出执行权。等待放在缓存锁和索引锁外，恢复后核对原会话、epoch 和对端身份。通知摘要和当前会话读取绕过后台额度，避免后台唤醒等待窗口。

- Android 只延后首次索引修复。增量订阅独立启动，键盘打开或后台无窗口时，保存的转录仍能进入增量索引。

- 对端移除后立即关闭对应的同步流和访问，草稿与待确认命令保留。Android 取回被拒消息时先保存合并后的草稿，写入失败仍能从原命令恢复。

- 对端解绑后再绑定同一 ID 会产生新的 PeerList。请求发出前记录归属，返回后比较实例。列表增量在后台合并，发布前再核对输入，防止覆盖并发修改。

- 会话阻塞只取同步流的控制快照。动作按当前阻塞 ID、token 和目标 Run 校验并去重；409 重开该会话同步流，晚到结果按会话 epoch、阻塞观察版本和请求 key 结算。

- 消费服务端同步协议 v3（`docs/SYNC-V3.md`）并向三端原生界面输出统一状态流。

- 停止请求的 HTTP 202 只表示受理。已打开会话的控制帧和重连 hello 按会话 ID 与请求 ID 结算，快照缺少回执时由 Outbox 保留原请求。
- 未确认停止的回执已有匹配请求、Run 或回合的阻塞提示时，由该提示承载；缺少阻塞或目标不匹配时，保留原停止错误。

## 排障

- 原生端时间线停更或分页错位：先核对 `SessionSync.kt#RowWindow` 与服务端 `timeline_heads` 的 `generation`/`epoch`。
