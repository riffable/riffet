---
module: server.timeline
verify:
  - npx vitest run apps/server/src/timeline
  - npx vitest run packages/timeline
  - npx vitest run apps/server/src/sync/pipeline-contract.test.ts
co-change:
  - when: fold.ts#LaneFold
    with:
      - apps/server/src/journal/ingest.ts#TranscriptSource
      - apps/server/src/sync/pipeline-contract.ts#runReadPipelineContract
    reason: LaneFold 在 meta.turn_ended 丢弃活跃 draft 并靠 rebase 冻结旧回合，改写草稿或结束逻辑须同步核对写入接口与跨层读链路校验（P1–P6）
---

## 职责

按 `packages/timeline` 规则增量折叠日志、Run 和后台任务，持久化为 `timeline_rows`，供同步按 seq、位置、回合读取。

## 入口

- `service.ts#TimelineService`：折叠调度、读取（`changes`、`page`、`snapshot`、`outline`）和冷会话清理。
- `fold.ts#LaneFold`：只保留未结束回合的尾部。
- `tables.ts#TimelineTables`：`timeline_rows`、`timeline_heads`、`timeline_turns` 三张表的读写。
- `budget.ts#fitRow`：单行预算的截断，截断行带 `truncated.blobRef`；assistant、thought 行不截断。
- `outputs.ts#aggregateSessionOutputs`：截断前保存工具和子 Agent 的文件变更。列表与 Diff 共用连续快照（docs/SESSION-OUTPUTS.md）。
- `find.ts#LaneFinder`：车道内查找，按 head 计数。

## 不变量

- 折叠规则变了必须同时加大 `fold.ts#FOLD_VERSION`：它进入 `fold.ts#generationOf`，所有车道因此换 generation，客户端收到快照而不是错位的增量。
- 折叠不在调用方的栈上执行，journal 提交只排下一轮事件循环（`service.ts#TimelineService`）；读取方等 `service.ts#ready`，不要在提交回调里同步读行表。
- 车道 seq 只在行摘要变化或行被删除时加一，摘要取自截断之前的行（`tables.ts#RowState`）；改了截断规则不会让 seq 空转，但会让已发出的行与表里不一致，需要升 `FOLD_VERSION`。
- 没有回显的 Run 按 `NativeRunDetails.inputEntry` 在日志里的 seq 放置，只在它的 generation 与窗口所读日志一致时（`fold.ts#LaneFold` 传入 `TimelineSeed.log`）；不一致或没有的，走 `packages/timeline/src/buildTimeline.ts` 里按时间放置的旧规则。不要给有 `inputEntry` 的 Run 再加时间比较（docs/TURN-LIFECYCLE.md §4.2）。
- 只折叠窗口尾部。已结束回合里的实体出新版本、工具更新、迟到输出或 Run 变化，要经 `fold.ts#LaneFold` 的 `unfreeze` 退回到那个回合的开头重折叠；新增会改写旧回合的输入时，要确认它走了这条路。
- 冷会话清理（`service.ts#sweepCold`）删行但保留 head 并换 `epoch`。父工具行读取子 Agent 的整棵子树摘要。会话文件汇总读取各条冷车道自己的改动，避免重复计入孙车道。内存里的后台任务不在日志里，行上带任务的会话不会被清理。
- 迟到的旧回合记录不能覆盖子 Agent 当前轮次的状态；回合结束标记被撤销（tombstone）后，错误状态行要同步移除（`fold.ts#LaneFold`）。
- `journal.rebuild` 产生的空日志通知短暂延迟折叠（`REBUILD_SETTLE_MS`）以等待源重新导入，多步重折叠的 `reset` 推迟到 `caughtUp` 后再发出，避免客户端闪现空时间线或半截历史。

## 外部行为

- `evidence.ts#collectEvidence` 指定 Run 时只取主会话命令。回合归属缺失时核对投递回执。

- 截存 PNG 和 GIF 时补齐尺寸，重读沿用快照尺寸，避免产生新版本。

- 读 `journal.db` 的日志与 blob，写 `derived.db` 的 `timeline_*` 表（测试里与 journal 同库）。空闲超过 `SERVER_BUDGET.coldTimelineDays` 且无人打开的会话，行被丢弃，下次打开从 journal 重折叠；预算见 `packages/contracts/src/budgets.ts#SERVER_BUDGET`。
- 冷清扫分批检查工具行、统计字节和生成子 Agent 汇总。新 epoch 和汇总一同生效，旧大纲与文件输出随即停止对外返回。辅助表分批清完后再删折叠行，每批提交后释放旧截断 blob 引用。重新打开车道会取消清扫，由折叠接手剩余行。
- 折叠结果的契约是 `packages/contracts/src/sync.ts#SYNC_BUDGET` 与 `TimelineRow`；Kotlin 解码器的共享数据由 `pnpm gen:timeline-fixtures`（`scripts/gen-timeline-fixtures.ts`）生成，Web 转写的回放用 `scripts/replay-transcript.ts`。
- 产出按大纲回合及子车道取快照，抵消的文件计入 `netZeroFiles`。冷车道查询从 Journal 重建，Sync v3 摘要可先用估算值。
- 折叠规则的场景测试在 `packages/timeline/src/projectEvents.test.ts`；性能基线 `scripts/bench-timeline.ts`。
- 群聊的发信人和正文取自 Run。CLI 回显的附件按 Run 的上传 ID 配对和排序。终端直发保留原生附件。
- Claude 的历史 `/clear` 转写缺少 `commandId` 时，只有前序原生会话中已完成的 `/new` Run 可以在自己的发送时间内认领该行。切换会话后重读旧文件时，多个 `/clear` 行可能带同一个当前原生会话 ID。独立的终端 `/clear` 保留原文字。
- 工具返回的图片在进入日志时由 `tool-images.ts#captureToolImages` 存成会话自己的 blob（类型 `image/*`），行内写 `snapshot: 'blob:<sha256>'`，原路径只用于显示和打开文件。只带路径的图片在入库时读取文件，所以 Agent 之后移动或删除文件不影响显示。超出内联预算的数据也从行里移走。所有 Agent 都经 `apps/server/src/journal/ingest.ts` 打开的写入器截存；后端用 `toolImageContent(..., { capture: true })` 交出完整数据。每个会话的总量上限是 `STORAGE_BUDGET.toolImageSessionBytes`，超过后只记路径。读取走 `/api/sessions/:id/media?snapshot=`，只返回该会话拥有的 blob，不经工作区读取策略：图片字节 Agent 已经读过。入库前已经丢失的文件、此前写入的旧行不回填。

## 排障

- 强停的后台任务与子 Agent 影响说明来自 actor 保存的 Run 诊断，按原生会话和回合归属投影到时间线。CLI 已先写结束记录时保留原结局，并附上强停影响；Journal 中断说明也投影一次。Run 诊断变化会重折叠旧回合。

- 行显示不更新或某条车道停住：`riffet logs --scope timeline`，`[timeline] fold of <session> <lane> failed` 是折叠抛错（`service.ts#TimelineService`）。
- 客户端反复收到快照、不走增量：比较 `timeline_heads` 的 `generation`、`epoch` 与 `fold_version`，常见原因是 `FOLD_VERSION` 变化、日志重建或冷清理。
- 冷清理失败或磁盘不回收：`riffet logs --scope timeline`（`cold sweep failed`），`riffet doctor --compact` 在服务停止后整理数据库。
- 大纲里多出重复的提示、刷新后消失：客户端没有按 `outline` 帧里 `rows: 0` 移除回合（`fold.ts` 删除回合时这样宣告）；服务端 `GET /api/v3/sessions/:id/outline` 是准的。
- 工具行里出现一串空白的「新文件」diff 卡片：旧版本的 `budget.ts` 按字节顺序扣 diff 额度，额度用完后把其余 hunk 的文本截成空串。现在按整处改动保留或省略（`budget.ts#fittedDiffs`），仍出现说明折叠版本没更新，看 `timeline_heads.fold_version`。
- 长回答停在半句、下面出现「显示全部」：旧版本把超过 32KB 的 assistant 行也截成了 16KB 预览；现在模型输出整行下发（`budget.ts#MODEL_KINDS`），仍有截断说明折叠版本没更新，看 `timeline_heads.fold_version`。
- 补充引导（steer）跑到本回合首条输出上方：核对 `journal_events` 对应工具结果处是否已写入 `native_input_receipt`（若仍为 `cursor_tool_context` 或未命中回执，会退化到 `placeRunRows` 按时间戳插队，在 Cursor 批量落盘 `seenAt > dispatchAt` 时跳到前面）；未送达的 `queued`/`preparing` steer 由 `packages/timeline/src/buildTimeline.ts` 的 `targetTurnEndIndex` 锚定在目标回合既有输出之后。
- 同回合第二条用户消息（如历史日志里带重复 `request:<id>` 别名的 Cursor `turnSteer`）内容被替换成更早的首条提示：`packages/timeline/src/buildTimeline.ts` 通过 `claimedHumanRuns` 保证一个原生 Run 只能被首条真实 `user_message_chunk` 认领（`fold.ts#seedFromRow` 同步跨窗口传递），后续重复别名的记录保留自身原文与 `event:<nativeId>` 键；修改该规则须升 `FOLD_VERSION` 触发存量会话重折叠。
- 打开旧会话慢：首次折叠要读完整日志，看 `timeline_heads.folded_through` 与 `journal_seq` 的差距。
