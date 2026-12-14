---
module: server.room
verify:
  - npx vitest run apps/server/src/room
  - pnpm check:layers
---

## 职责

普通会话内的多参与者聊天室：把句首 `@Agent` / `@成员` 路由到对应参与者的真实底层会话，按 `heard` 集合向各方增量同步公共对话与改动文件摘要，并将客座发言以事件流推送回主会话。

## 入口

- `service.ts#RoomService`：发送路由、客座会话创建/复用、运行与流式草稿追踪、主会话 `prepareContextInput` 增量注入、取消与清理。
- `prompt.ts#composeGuestPrompt`、`prompt.ts#composeMainUpdates`：纯函数组装首次房间规则、预算内历史快照、增量 `<room_updates>` 与文件改动提醒。
- `store.ts#RoomStore`：`room_participants`、`room_turns` 两张表的唯一读写者。

## 不变量

- 客座会话使用 `origin: { kind: 'room', sessionId: <主会话 id> }`，默认不进入主会话列表、跨会话搜索与自动标题，且不暴露 `agent_call` / `session_send` 以防成环。
- 同步只搬运公共频道（用户消息、各参与者最终回答与改动文件路径），绝不把他人私有工具调用和思考过程写入对方上下文；同步以已读事件集合 `heard` 追踪，不靠单调序号，避免并发发言漏同步。
- 主 Agent 未参与过聊天室的普通会话，`renderForMain` O(1) 返回原输入，不引入额外开销与行为变化。
- 删除主会话时由 `SessionDeletion` 连带清理所有 `origin.kind === 'room'` 的客座会话及 `room_*` 表记录，并释放活跃订阅。

## 外部行为

- 路由在 `apps/server/src/routes/room.ts`：`/api/sessions/:id/room`（查询）、`/api/sessions/:id/room/send`（发送）、`/api/sessions/:id/room/turns/:turnId/cancel`（停止）、`/api/sessions/:id/room/stream`（SSE）。
- 首次加入采用总预算优先的分层保真策略（最新轮次优先头尾截断，更早轮次零等待复用 `turn_summaries` 缓存或降级为首行目录），并通过只读 MCP 工具 `room_read`（`service.ts#readRoom`）允许房间内参与者按轮次号分页回查任意轮次原文。
- 预算上限取自 `packages/contracts/src/budgets.ts#ROOM_BUDGET`。

## 排障

- 客座回答为空或未同步给主 Agent：检查客座会话的 `timeline.turnText` 折叠是否滞后于 `runs` 表，以及 `room_participants.heard_json` 是否已提前推进。
- 同一客座重复开新会话：检查 `participantKey`（`member:<id>` 或 `agent:<backendId>:<profileId>:<model>`）以及底层 `seatSessionId` 是否被归档或删除触发重开。
