# Glasspane：Claude Code TUI 驱动架构（v2）

状态：已全部完成（Phase 1–3）。Phase 1 为 `6bc82e9`，Phase 2 为 `f56741c`。本文是 [TURN-LIFECYCLE.md](TURN-LIFECYCLE.md)（T1–T10）与 [DELIVERY.md](DELIVERY.md)（S1–S3）在 Claude Code TUI 驱动上的正式落地规格。

在 Claude Code 的结构化协议（[CLAUDE-STRUCTURED-DRIVER.md](CLAUDE-STRUCTURED-DRIVER.md)）尚不具备完整替代能力前，Riffet 坚持把 TUI 路线做到极致：**拆掉在 CLI 外部靠历史事件累加出来的“影子状态机”，改成按键看当下终端、历史归属查 Journal、Run 结算走具名回执。**

## 1. 为什么必须重构（2026-12-07 两次线上故障）

两起连续事故暴露的不是个别条件缺失，而是四套信源（读屏、两份独立 JSONL 解析、Hook、内存状态机）互相越权的结构性缺陷：

1. **内容在刷、状态说没跑（会话 `4c372c56`）**：服务重启后，Runtime 自己维护的第二份全量 JSONL 解析器（原 `apps/server/src/backends/claude/history.ts`）与内存状态机停在 `idle`，`sends.ts#awaitReceipt` 死等 90 秒超时；与此同时 Journal 的 `ClaudeTranscriptSource` 一直在正常读盘并持续 9 分钟输出 37 条工具调用。用户点「停止并发送」时 `stops.ts` 盲信内存 `idle` 没按 Esc 直接返回成功，上层写入伪 `meta.turn_ended`，后续消息被吸收（`absorbed_mid_turn`）又被误结单为 `run_completed`（`2ef764b` 已做局部止血）。
2. **终端空闲、切提供商却 119 次失败死锁（会话 `6109fd37`）**：429 限流导致 iOS 子 Agent 退出，它生前启动的 2 个后台任务完成后往主 JSONL 写了 2 条永远不会被消费的 `queue-operation: enqueue`（`<task-notification>`），导致边沿累加的 `state.cliQueue.length === 2` 永久残留。同时 `apps/server/src/adapters/cli/claude-code.ts#claudeScreenBusy` 向上回扫滚屏区，把 `⏺ API Error: Request rejected (429)…`（无 `✻ Worked for …` 收尾行）误判成 `busy=true`，使屏幕收敛连续 17 分钟无法清空 `cliQueue`。用户切换提供商（`configPending: true`）再发消息时，`reconfigure()` 被 `quiet()` 里的 `cliQueue.length === 0` 连续拒绝 119 次，`ensure()` 把软阻塞写成了 `Session.state = 'failed'`，3 分钟后把没发出的消息也判 `failed`。

根因只有一句：**终端本身靠当下画面（水平触发）天然自愈；Riffet 在外面硬造了一套靠历史日志累加（边沿触发）的影子状态机，又给了它一票否决权。**

## 2. 总体架构与单一权威矩阵

`Glasspane` 将 Claude TUI 驱动拆成三个互不越权的平面：

- **Surface Plane（当下终端）**：读取绑定 tmux pane 的当前可见帧、光标与 SGR 样式，回答“现在能不能按键、键会落到哪、主前台是否在忙、重启会杀哪些后台”。
- **Hook Bridge（实时协议与低延迟事件）**：负责持有并回答待决的权限/提问请求、工具边界引导注入、以及唤醒即时复读。
- **Journal Plane（唯一历史与计量）**：`ClaudeTranscriptSource` / `LaneRead` 作为进程内唯一 JSONL 读取链路，提供时间线、回合身份、标题/目标、子车道与用量计量，经 `DispatchFeed` 结算 Run。

| 要回答的问题 | 唯一权威 | 其他信号的严格边界 |
|---|---|---|
| 用户说过什么、Claude 做过什么、属于哪一轮、用了多少 token？ | **Journal 单一摄取链路**（`ClaudeTranscriptSource` → `Journal` → 用量账本），经 `servingKey` 读取 | 屏幕可提供有界流式草稿，Hook 可提供具名控制事实；禁止再维护第二份全量 `ClaudeTranscript`。 |
| 终端还活着吗？下一键落到哪？主前台忙不忙？重启会杀哪些后台？ | **绑定的原生终端 + 新鲜前景观测**（三轴结构化结果，判不准返回 `unknown`） | 新 Hook、追到文件尾后的新主车道输出只触发复读与消歧；历史未闭合回合、子车道写盘、旧通知计数**永无否决权**。 |
| 审批或提问由谁答？引导发给谁？ | **实际持有请求的 transport**（待答 Hook 优先，纯 TUI 弹层归当前表面） | 须按 session、主/子线程、`promptId`、`toolUseId`、revision 唯一匹配；严禁同一审批同时走 Hook 与终端 Enter。 |
| Riffet 消息写没写、是否被收下、归属哪一轮？ | **`SessionActor` 写入栅栏（`meta.input`）+ 具名回执** | 空输入框和未具名 `enqueue` 均不能证明执行完成。 |
| Run 最终是成功、失败、取消还是未知？ | **具名结束事实经 Journal → `DispatchFeed` 统一投影** | 画面空闲、子 Agent 退出、停止函数返回 `void` 一律不能直接给 Run 写 `completed`/`cancelled`。 |

## 3. 五条硬不变量（GP-1 – GP-5）

- **GP-1 单一摄取**：`ClaudeTranscriptSource` 是运行时摄取 Claude JSONL 的唯一入口。分享请求复用行解码器做一次性只读解析，结果随请求释放。
- **GP-2 无累加门闩**：`send`、`reconfigure`、`interrupt` 禁止以边沿累加计数器（`cliQueue`、`seen`、`endedPrompts`）作为硬阻塞条件；任何阻塞只能来自当前可观测事实（当下 pane 状态、在途写入、待答交互、存活后台）。
- **GP-3 未知即明示**：读屏按三轴（`keyboard`、`foreground`、`background`）输出结果，无法证明时返回 `unknown`；`unknown` 与软阻塞绝不盲按、绝不每 1.5s 死循环重派、绝不写 `Session.state = 'failed'`，而是单次暴露阻塞原因与可操作入口。
- **GP-4 写与等分离**：`send()` 持有会话锁与 PTY 写租约的窗口仅覆盖「复核 → 提交栅栏 → paste → 验证后 Enter」；回执等待全部放在锁外由 `SessionActor` + Journal Feed 驱动。
- **GP-5 具名才结算**：`interrupt()` 必须返回具名结果（`interrupted` / `already_ended` / `input_retracted` / `target_changed` / `unconfirmed`），禁止返回 `Promise<void>` 任由上层推断；具名中断先幂等落 Journal 再经 `DispatchFeed` 结算。

## 4. 三轴前景观测模型（Surface Plane）

扩展 `inspectClaudeScreen`，每次仅读取当前可见 pane（加光标与必要 SGR 样式，禁止往滚屏历史回扫 `⏺`），输出三个正交维度及绑定元信息（`terminalId`、`epoch`、依据）：

1. **`keyboard`（键盘归属）**：`main_composer` | `subagent_composer` | `footer` | `dialog` | `terminal_blocker` | `unknown`
   - 区分输入框真实用户草稿与 CLI 灰色提示占位（如 `Resend your message to try again`），不把占位文案误判为用户输入。
2. **`foreground`（主前台活动）**：`busy` | `ready` | `unknown`
   - 实时 spinner、运行中工具行（`Running…` / `Waiting…` / `Initializing…`）、旧版中断提示、以及同 epoch 同路由下可见正文尾部增长均为 `busy` 正证据。
   - 已核验的空闲主输入框或错误恢复输入框（如 429 后的 `Resend your message to try again`）为 `ready` 正证据；静态 `⏺` 历史文本（含 `⏺ API Error:`）不再判忙。
   - 无法区分静默停顿流与静态回答时返回 `unknown`，不瞎猜。
3. **`background`（可见后台工作）**：`present`（附识别到的 shell / agent 摘要）| `none` | `unknown`（如当前在弹层或子视图无法看到页脚）

三个操作各自独立的最小前置条件（彻底废除共用的 `quiet()`）：

| 操作 | 最小必要前置条件 |
|---|---|
| `send` | 当前配置满足本条消息；无冲突的在途写入；`keyboard === 'main_composer'`；`foreground === 'ready'`；无他人草稿或阻塞弹层。**后台 shell 不阻塞发送。** |
| `reconfigure` | 保存配置意图立即成功；真正重启前要求绑定与 `configRevision` 一致、无在途写入、`foreground === 'ready'`；若 `background === 'present'`（例如存在真实存活的 `1 shell`），立即展示“等待 / 结束后台任务并应用”，**永不因幽灵 `cliQueue` 阻塞，也永不 1.5s 循环重试直到把会话标 `failed`**。 |
| `interrupt` | 先区分目标（主回合 / 指定后台 / 未提交输入），锁内复核绑定、epoch 与当前路由；主回合按 Esc 后释放写租约等待确认，返回具名结果（GP-5）。 |

## 5. 分阶段重构计划（每阶段做减法）

### Phase 1：统一前景观测 & 拆除 119 次死锁
- **改造**：升级 `apps/server/src/adapters/cli/claude-code.ts` 与 `apps/server/src/backends/claude/launch.ts` 的 `inspectClaudeScreen` 为三轴观测；引入 `[claude-surface]` 决策快照日志（见 §7）；分离 `send` / `reconfigure` / `interrupt` 的前置检查；在 `apps/server/src/backends/service.ts`、`watch-hub.ts`、`native/session-actor.ts` 将 `CLI_BUSY` 软阻塞与真实启动失败（`startError`）拆分，消除 1.5s 死循环重派与误标 `Session.state = 'failed'`。
- **删除**：滚屏区 `⏺` 判忙回扫、`quiet()` 中的 `cliQueue.length === 0` 硬门闩、`screen-watch.ts#convergeBackground()` 中为解锁而设的 `cliQueue` 伪清空。
- **验收**：补录 429 恢复帧与静态回答帧进 `apps/server/src/backends/claude/fixtures/screens/2.1.332/`；验证「429 + 2 条孤儿通知 + `configPending`」零次无效重试、会话不进入 `failed`，存在真实 `1 shell` 时立刻给出清晰可操作的等待/结束选项。

### Phase 2：统一单一 JSONL 摄取（拆除 `ClaudeTranscript`）
- **改造**：Journal 主车道支持**主尾优先**（不排在历史全量与子车道之后）及**无 UI 订阅保活**（终端存活、待答交互或未结算 Run 存在时持续拉取）；将 `ClaudeStepMeter` 计量、标题/目标提取、工具调用身份查询迁到同一摄取流；将 `sends.ts#send()` 拆成锁内写 + 锁外等回执，删除 `composer.ts#submitPaste` 中输入框内容不匹配仍盲按 Enter 的分支。
- **删除**：Runtime 持有的 `new ClaudeTranscript`、独立轮询/rescan、`applyLifecycle` / `replay`、第二份活动账本、`baselineUserIds` 与双份回执认领。
- **验收**：45 MB + 8 子 Agent 冷重启下前台判忙与停止不等待完整导入；无客户端订阅仍认领迟到回执；`/clear`、同文消息、重启后 `meta.input` 位置与 usage 准确。

### Phase 3：具名停止协议 & 彻底清场
- **落地**：`interrupt()` 返回具名停止结果。停止回执先记录确认，再幂等写 Journal，由 `DispatchFeed` 结算。落盘失败时回执保持 `pending`，同请求重试核对原回合，期间保持队列栅栏。自然完成或失败以 Journal 为准。分享由独立的 `share-read.ts` 复用只读解码器，保留前序会话和子车道。
- **删除**：`replayedTurn`、`journalTurnAtLaunch`、剩余 `session-state.ts` 影子 reducer（JSONL 规则内聚到 `LaneRead`），以及整个 `ClaudeTranscript` 类。
- **验收**：跑通 `scripts/cli-compat/tck.ts` 全场景与崩溃注入（Esc 已生效、Journal 提交前进程退出，恢复后不重贴、不提前放行替换、不篡改自然结局）。

> 关于 [TURN-LIFECYCLE.md](TURN-LIFECYCLE.md) §10.3 的 T8 例外（转写里出现下一条真实 prompt 时由 `LaneRead.open()` 封闭上一轮为 `completed`）：以上三阶段默认维持现行 T1–T10 契约；若未来要求“无具名结束绝不标成功”，单独作为 T8 + G3 协议变更推进。

## 6. 后续 CLI 版本迭代方案

### 6.1 四级能力分级降级（取代单一 `testedThrough`）

| 等级 | 能力 | 依赖特征 | 未验证 / 漂移时的降级 |
|---|---|---|---|
| **L1** | 识别主输入框 | 框线 + `❯` + 光标区 | 返回 `keyboard: unknown`，提示在终端操作，不发键 |
| **L2** | 安全粘贴与确认 Enter | 框内内容与占位符变化 | 未见匹配内容绝不盲按 Enter，退回终端确认 |
| **L3** | 前台忙闲、弹层与错误恢复态 | spinner 区、覆盖层、SGR 样式、连续帧 diff | 返回 `foreground: unknown`，保留状态，不锁死人工接管 |
| **L4** | 多键走屏（切回 main、关后台任务） | footer 列表布局与焦点样式 | 未经本版本录制验证则禁止多键导航，提示在终端操作 |

### 6.2 CLI 升级标准 4 步流水线
每次 Claude CLI 发版或 `scripts/cli-compat/weekly.ts` 提示新版本时执行：
1. **录制必测夹具**（`scripts/probe-claude-e2e.ts --capture` + `scripts/record-claude.ts`）：强制包含 4 类高危帧——① 错误终态帧（429/500/断流恢复框）、② 无 spinner 流式连续帧、③ 主空闲 + 后台 shell 共存帧、④ 长工具中断与替换帧。
2. **自动化契约回归**：运行 `apps/server/src/backends/claude/screen-fixtures.test.ts`、`apps/server/src/backends/claude/recordings.test.ts`、`pnpm cli:compat check-manifest` 与 `scripts/cli-compat/tck.ts`。
3. **检查漂移计数**。`apps/server/src/compat-signals.ts` 已接入三项本地计数，`riffet doctor` 按 CLI 版本显示告警。计数按 UTC 日期、后端和可用的 CLI 版本聚合，不保存提示词、屏幕或回答内容。
   - `surface-unknown` 记录 `logSurface` 新报出的 `surface_unknown` 或 `background_unknown` 阻塞。
   - `reconfigure-blocked` 记录 `logSurface` 新报出的配置阻塞。未知界面阻塞配置时，两项各计一次。相同操作和原因持续阻塞时，轮询沿用同一条决策。
   - `receipt-orphan` 记录已提交的消息遇到未能归属的具名提示 hook，或 `/clear` 排干旧转写后释放仍缺少回执的消息。同一条仍在运行时发送记录中的消息遇到两种情况，只计一次。
4. **保留通往结构化协议的接口边界**：`Glasspane` 将控制面观测/操作与 Journal/DispatchFeed 解耦，未来 Claude `stream-json` 成熟时可直接替换控制面传输实现，Journal 与四端无需改动。

## 7. 故障排查路线（Runbook）

### 7.1 决策快照日志（`[claude-surface]`）
`send`、`reconfigure`、`interrupt` 被拒绝或阻塞原因变化时，记录一条脱敏 JSON（不含 prompt 正文，同原因去重）：

```json
{
  "session": "<id>", "op": "reconfigure", "decision": "blocked",
  "reason": "live_background_shell",
  "surface": { "epoch": 19, "keyboard": "main_composer", "foreground": "ready", "background": "present" },
  "journal": { "seq": 568, "openTurn": null },
  "hook": { "pendingInteraction": null },
  "config": { "pending": true, "rev": 3 }
}
```

### 7.2 症状分叉定界表

| 现场症状 | 首查命令 / 数据源 | 责任定界 |
|---|---|---|
| **内容在刷，状态显示空闲 / 已处理** | 查 `journal_heads.ingest_cursor`（`turn.open`）+ `riffet logs --scope claude` 最新 `[claude-surface]` | `openTurn != null` 但前端闲 → `WatchHub` / `deriveSessionState` 或前端投影；`openTurn == null` 但 JSONL 在涨 → `LaneRead` 回合开闭或伪 `meta.turn_ended`。 |
| **一直“正在发送” / 切配置失败** | 查 `[claude-surface]` 的 `decision` + `reason`，对照 `tmux capture-pane -p` | `surface.foreground == busy` 但人眼看闲 → `claude-code.ts` 读屏误判（立即保存该帧进夹具）；`surface.background == present` → 核对前端是否正常展示“结束后台并应用”；`decision == allowed` 但未发出 → `SessionActor` / `lane.ts`。 |
| **点停止没停住 / 假停止** | 查 `workbench.db` 的 `native-stops:<id>` + `journal_events` 尾部 `meta.turn_ended` + `[claude-surface]` | 未发 Esc 却写入 `meta.turn_ended` → 违反 GP-5（查 `stops.ts` / `actor-interrupt.ts`）；已按 Esc 未停 → 查 `surface.keyboard`（弹层/子视图占焦）；返回 `unconfirmed` → 看实时 pane 确认 CLI 状态。 |
| **已发出但久等回执 / 提前标完成** | 查 `runs` 的 `nativeInputBoundary` + `journal_events` 对应 seq 附近行 | JSONL 有 `enqueue` 但日志无 → Journal ingest 卡顿或被子车道阻塞；`absorbed_mid_turn` 提前变 `completed` → 查 `index.ts#queuedInputEvents` 与 `DispatchFeed` 归属。 |

### 7.3 现场固化三步
定位到新版本排版漂移或新 JSONL 行格式后：① 用 `tmux capture-pane -e -p` 脱敏固化到 `apps/server/src/backends/claude/fixtures/screens/<version>/`（或抽取最小 JSONL 片段）；② 先补失败回归用例再修复；③ 同步更新 `apps/server/src/backends/claude/AGENTS.md` 的「外部行为 / 排障」。
