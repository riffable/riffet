# Glasspane：Claude Code TUI 驱动架构（v2）

状态：已全部完成（Phase 1–3）。Phase 1 为 `6bc82e9`，Phase 2 为 `f56741c`。本文是 [TURN-LIFECYCLE.md](TURN-LIFECYCLE.md)（T1–T10）与 [DELIVERY.md](DELIVERY.md)（S1–S3）在 Claude Code TUI 驱动上的正式落地规格。

在 Claude Code 的结构化协议尚不具备完整替代能力前，Riffet 坚持把 TUI 路线做到极致：**拆掉在 CLI 外部靠历史事件累加出来的“影子状态机”，改成按键看当下终端、历史归属查 Journal、Run 结算走具名回执。**

## 1. 为什么必须重构（2026-12-07 两次线上故障）

两起连续事故暴露的不是个别条件缺失，而是四套信源（读屏、两份独立 JSONL 解析、Hook、内存状态机）互相越权的结构性缺陷：

1. **内容在刷、状态说没跑（会话 `4c372c56`）**：服务重启后，Runtime 自己维护的第二份全量 JSONL 解析器（原 `apps/server/src/backends/claude/history.ts`）与内存状态机停在 `idle`，当时的发送逻辑等待回执 90 秒后超时；与此同时 Journal 的 `ClaudeTranscriptSource` 一直在正常读盘并持续 9 分钟输出 37 条工具调用。用户点「停止并发送」时 `stops.ts` 盲信内存 `idle` 没按 Esc 直接返回成功，上层写入伪 `meta.turn_ended`，后续消息被吸收（`absorbed_mid_turn`）又被误结单为 `run_completed`（`2ef764b` 已做局部止血）。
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
| 终端还活着吗？下一键落到哪？主前台忙不忙？重启会杀哪些后台？ | **绑定的原生终端 + 新鲜前景观测**决定键盘归属和眼下画面。**Journal 与 Hook**持有具名回合。 | 发送和重启需要画面与记录都放行。任一侧的旧否决都可以经复读收敛：具名结束使读屏重新判定不确定的尾行，持续的空闲正证据可关闭记录中仍打开的回合。 |
| 审批或提问由谁答？引导发给谁？ | **实际持有请求的 transport**（待答 Hook 优先，纯 TUI 弹层归当前表面） | 须按 session、主/子线程、`promptId`、`toolUseId`、revision 唯一匹配；严禁同一审批同时走 Hook 与终端 Enter。 |
| Riffet 消息写没写、是否被收下、归属哪一轮？ | **`SessionActor` 写入栅栏（`meta.input`）+ 具名回执** | 空输入框和未具名 `enqueue` 均不能证明执行完成。 |
| Run 最终是成功、失败、取消还是未知？ | **具名结束事实经 Journal → `DispatchFeed` 统一投影** | 读屏收敛写入具名 `interrupted`。没有具名停止请求时，Run 结算为结果未确认。具名停止请求沿用停止回执和取消投影。 |

## 3. 五条硬不变量（GP-1 – GP-5）

- **GP-1 单一摄取**：`ClaudeTranscriptSource` 是运行时摄取 Claude JSONL 的唯一入口。分享请求复用行解码器做一次性只读解析，结果随请求释放。
- **GP-2 无累加门闩**：`send`、`reconfigure`、`interrupt` 根据当下画面、具名回合、在途写入、待答交互和存活后台判定。旧通知或历史计数无需清零即可继续。
- **GP-3 未知即明示**：读屏按三轴（`keyboard`、`foreground`、`background`）输出结果，无法证明时返回 `unknown`；`unknown` 与软阻塞绝不盲按、绝不每 1.5s 死循环重派、绝不写 `Session.state = 'failed'`，而是单次暴露阻塞原因与可操作入口。
- **GP-4 写与等分离**。会话锁只登记发送，终端交互锁覆盖复核、投递栅栏、粘贴、验证和首次提交。等待回显时 Hook 和停止可继续推进。释放锁后交给 SessionActor 和 Journal 等回执。
- **GP-5 具名才结算**：`interrupt()` 必须返回具名结果（`interrupted` / `already_ended` / `input_retracted` / `target_changed` / `unconfirmed`），禁止返回 `Promise<void>` 任由上层推断；具名中断先幂等落 Journal 再经 `DispatchFeed` 结算。

## 4. 三轴前景观测模型（Surface Plane）

扩展 `inspectClaudeScreen`，每次仅读取当前可见 pane（加光标与必要 SGR 样式，禁止往滚屏历史回扫 `⏺`），输出三个正交维度及绑定元信息（`terminalId`、`epoch`、依据）：

1. **`keyboard`（键盘归属）**：`main_composer` | `subagent_composer` | `footer` | `dialog` | `terminal_blocker` | `unknown`
   - 区分输入框真实用户草稿与 CLI 灰色提示占位（如 `Resend your message to try again`），不把占位文案误判为用户输入。
2. **`foreground`（主前台活动）**：`busy` | `ready` | `unknown`
   - 实时 spinner、运行中工具行（`Running…` / `Waiting…` / `Initializing…`）、旧版中断提示、状态区前导符号动画和可见正文尾部增长均为 `busy` 证据。状态行同时更新计时或计数时也可识别动画。
   - 空白或分隔横线、`✻ … for …` 回合汇总、等待后台 agent 的提示、`⏺ API Error:`、模型警告及启动横幅是单帧 `ready` 证据。告示折行后仍按同一个文字块识别。
   - 其余尾行先返回 `unknown`。没有结束汇总的 `⏺` 回答也走这条路径。`SurfaceTracker` 在同一绑定中观测到至少 2 秒稳定画面、静默时间充足且原生回合已关闭后，才返回 `ready`。发送锁内重读时核对静默、绑定、输出修订号及画面是否仍与已确认的观测一致。
3. **`background`（可见后台工作）**：`present`（附识别到的 shell / agent 摘要）| `none` | `unknown`（如当前在弹层或子视图无法看到页脚）

全屏画面右侧有分栏时，状态区以输入框上方连续的暗色竖线为右边界。只读竖线左边的回复、工具运行提示和回合摘要。分栏内容和只有竖线的空行不参与前景判定。分栏打开时，左侧的 `/diff` 回显与 `Diff panel shown` 组合也是就绪证据。

已验证版本上，同一终端和 epoch 的主输入框连续至少 10 秒、至少 3 个新帧明确就绪，期间主转写游标与 Hook 活动未变化，且无待答交互、终端提示或在途写入，才收敛打开的具名回合。服务重启后，当前终端的开放 Journal 回合仍可参与这段检查。输入框是否有草稿不影响明确空闲的判定。落盘前追平主转写并重读画面，保留已有的具名结局。满足条件时写入 `interrupted`，保留输入框中的草稿。停止请求复用这段检查，证据已满足时返回具名的 `already_ended`。

`admission.ts#admit` 根据各操作收集的事实返回准入结果。锁和绑定校验由调用处执行。

| 操作 | 最小必要前置条件 |
|---|---|
| `send` | 当前配置满足本条消息。粘贴前要求原生回合已关闭、无冲突写入、键盘归属主输入框、输入框为空、没有阻塞弹层。只有本次主动发送授权后才可替换旧输入。写入后确认输入框有响应，按 Enter 前再核对路由和回合。前台 `unknown` 可继续，`busy` 则停止。 |
| `reconfigure` | 先保存配置意图。实际重启前复核绑定与 `configRevision`，要求启动完成、原生回合已关闭、无在途写入或交互、主输入框就绪。可见后台任务或后台台账中的活跃任务返回 `live_background_work`，页脚无法识别返回 `background_unknown`。明确选择结束后台时跳过这两项后台准入检查。 |
| `interrupt` | 先确定主回合或指定后台任务，再复核绑定、epoch 与目标。主回合 Esc 可在主输入框或受认可的主回合对话框发送，后台 Ctrl+C 要求主输入框。按键后释放写租约并等待具名结果（GP-5）。收到具名回执或观察到稳定空闲后确认停止。 |

发送期间连续独占输入，普通提交预算为 5 秒。使用[双 Esc](https://code.claude.com/docs/en/interactive-mode#general-controls) 清空已确认非空的普通主输入框，按[公共约定](TUI-SURFACE.md#清空输入)复核。前台运行时 Esc 会中断操作，空框时双 Esc 可能进入回退菜单。识别到 Vim 模式时保留输入。清空未生效时按可恢复的未发送处理。

2.1.293 的 [Ctrl+C 对照录制](../apps/server/src/backends/claude/fixtures/frames/2.1.293/composer-ctrl-c-background-agent.json) 中，后台任务入口仍可见，但转写已记录 `agents_killed`。2.1.293、2.1.332 和 2.1.346 实测双 Esc 可清理旧图片和多行输入，后台 Agent 正常完成。清空按键不再依据版本号选择。

普通发送的画面证据仅用于确认输入框状态与回车目标，正文由 Hook、Journal 或隔离模型请求核对。粘贴或 Enter 只有在宿主明确拒绝且零字节入队时才重新核验。超时或其他回合开始会终止提交，释放后只跟踪回执。

Claude 在网关提供商重试期间会画倒计时，有些 Esc 只留下空输入框和上一段正文，转录里没有中断。开放的 Journal 回合可在重启后继续收敛。已验证版本上，明确就绪需持续 10 秒且至少 3 帧。尾行无法识别时，只有主输入框明确且为空、后台页脚无任务、没有活跃工具或压缩、状态尾部和转录游标在至少 5 帧内保持不变并持续 30 秒才可结算。窗口留给延迟的转录、重绘与 Hook。Riffet 向同一回合发 Esc 且尚无输出时，只需连续 3 秒、至少 3 帧。停止和「检查状态」继续用已有观察。写入时先追平转录，再核对回合、终端和新帧。屏幕推断只写 `interrupted`，Run 由核心结算；已有的 CLI 结局优先。

宽屏的 diff 面板在分隔线右侧。80 和 100 列的尺寸提示位于输入框上方，只有完整的面板边框和尺寸提示同时出现才跳过这三个物理行，再读取下面的前景状态。状态日志按回合记录，开放回合的未知读数持续 8 秒也触发一次脱敏漂移采样。

## 5. 分阶段重构计划（每阶段做减法）

### Phase 1：统一前景观测 & 拆除 119 次死锁
- **改造**：升级 `apps/server/src/adapters/cli/claude-code.ts` 与 `apps/server/src/backends/claude/launch.ts` 的 `inspectClaudeScreen` 为三轴观测；引入 `[claude-surface]` 决策快照日志（见 §7）；分离 `send` / `reconfigure` / `interrupt` 的前置检查；在 `apps/server/src/backends/service.ts`、`watch-hub.ts`、`native/session-actor.ts` 将 `CLI_BUSY` 软阻塞与真实启动失败（`startError`）拆分，消除 1.5s 死循环重派与误标 `Session.state = 'failed'`。
- **删除**：滚屏区 `⏺` 判忙回扫、`quiet()` 中的 `cliQueue.length === 0` 硬门闩、`screen-watch.ts#convergeBackground()` 中为解锁而设的 `cliQueue` 伪清空。
- **验收**：补录 429 恢复帧与静态回答帧进 `apps/server/src/backends/claude/fixtures/screens/2.1.332/`；验证「429 + 2 条孤儿通知 + `configPending`」零次无效重试、会话不进入 `failed`，存在真实 `1 shell` 时立刻给出清晰可操作的等待/结束选项。

### Phase 2：统一单一 JSONL 摄取（拆除 `ClaudeTranscript`）
- **改造**：Journal 主车道支持**主尾优先**（不排在历史全量与子车道之后）及**无 UI 订阅保活**（终端存活、待答交互或未结算 Run 存在时持续拉取）；将 `ClaudeStepMeter` 计量、标题/目标提取、工具调用身份查询迁到同一摄取流；将 `sends.ts#send()` 拆成锁内写 + 锁外等回执，删除 `composer.ts#submitPaste` 中输入框内容不匹配仍盲按 Enter 的分支。转写后缀中的回执认领见 [ClaudeInputReceipts](../apps/server/src/backends/claude/input-receipts.ts)。
- **删除**：Runtime 持有的 `new ClaudeTranscript`、独立轮询/rescan、`applyLifecycle` / `replay`、第二份活动账本、`baselineUserIds` 与双份回执认领。
- **验收**：45 MB + 8 子 Agent 冷重启下前台判忙与停止不等待完整导入；无客户端订阅仍认领迟到回执；`/clear`、同文消息、重启后 `meta.input` 位置与 usage 准确。

### Phase 3：具名停止协议 & 彻底清场
- **落地**：`interrupt()` 返回具名停止结果。停止回执先记录确认，再幂等写 Journal，由 `DispatchFeed` 结算。落盘失败时回执保持 `pending`，同请求重试核对原回合，期间保持队列栅栏。自然完成或失败以 Journal 为准。分享由独立的 `share-read.ts` 复用只读解码器，保留前序会话和子车道。
- **删除**：`replayedTurn`、`journalTurnAtLaunch`、剩余 `session-state.ts` 影子 reducer（JSONL 规则内聚到 `LaneRead`），以及整个 `ClaudeTranscript` 类。
- **验收**：跑通 `scripts/cli-compat/tck.ts` 全场景与崩溃注入（Esc 已生效、Journal 提交前进程退出，恢复后不重贴、不提前放行替换、不篡改自然结局）。

> [TURN-LIFECYCLE.md](TURN-LIFECYCLE.md) §10.3 的 T8 与 G3 适用于主车道：上一回合有具名结束时按记录结算；缺少时下一条 prompt 以 `interrupted` 结束它，Run 记为「结果未确认」，不产生 `run_completed`。完整导入沿用 scratch 中已有的结局。

## 6. 后续 CLI 版本迭代方案

### 6.1 四级能力分级降级（取代单一 `testedThrough`）

| 等级 | 能力 | 依赖特征 | 未验证 / 漂移时的降级 |
|---|---|---|---|
| **L1** | 识别主输入框 | 框线 + `❯` + 光标区 | 返回 `keyboard: unknown`，提示在终端操作，不发键 |
| **L2** | 安全粘贴与确认 Enter | 输入框响应、焦点与控制动作回执 | 未见响应或焦点改变时终止提交 |
| **L3** | 前台忙闲、弹层与错误恢复态 | spinner 区、覆盖层、SGR 样式、连续帧 diff | 返回 `foreground: unknown`，保留状态，不锁死人工接管 |
| **L4** | 多键走屏（切回 main、关后台任务、回答终端提问） | 每条边的已验证版本范围、界面身份和焦点标记。Claude 已启用的边沿用 `CLAUDE_CLI_VERSIONS`，用 2.1.332 转移录制回放 | 只走当前 CLI 版本落入验证范围的边。缺边、界面未知或目标标签不唯一时，停在当前界面并提示在终端操作 |

### 6.2 CLI 升级标准 4 步流水线
每次 Claude CLI 发版或 `scripts/cli-compat/weekly.ts` 提示新版本时执行：
1. **录制必测夹具**。用 `pnpm record claude frames`（同 `node --import tsx scripts/probe-claude-e2e.ts --mock --capture apps/server/src/backends/claude/fixtures/frames`）录制 4 类高危帧：429、500 和断流终态，无 spinner 的流式连续帧，主空闲与后台 shell 共存，以及长工具中断与替换。`fixtures/frames/<版本>/<场景>.json` 中每帧保留解开 tmux 八进制转义的物理行、SGR、尺寸、光标、pane 状态和相对时间。有控制流证据时也保留输出修订号和静默时间。用 `surface-frames.test.ts` 回放。转写和 hook 用 `pnpm record claude <场景>` 重录。
2. **自动化契约回归**：运行 `apps/server/src/backends/claude/screen-fixtures.test.ts`、`apps/server/src/backends/claude/recordings.test.ts`、`pnpm cli:compat check-manifest` 与 `scripts/cli-compat/tck.ts`。
3. **检查漂移计数**。`apps/server/src/compat-signals.ts` 已接入三项本地计数，`riffet doctor` 按 CLI 版本显示告警。计数按 UTC 日期、后端和可用的 CLI 版本聚合，不保存提示词、屏幕或回答内容。
   - `surface-unknown` 记录 `logSurface` 新报出的 `surface_unknown` 或 `background_unknown` 阻塞。
   - `reconfigure-blocked` 记录 `logSurface` 新报出的配置阻塞。未知界面阻塞配置时，两项各计一次。相同操作和原因持续阻塞时，轮询沿用同一条决策。
   - `receipt-orphan` 记录已提交的消息遇到未能归属的具名提示 hook，或 `/clear` 排干旧转写后释放仍缺少回执的消息。同一条仍在运行时发送记录中的消息遇到两种情况，只计一次。
4. **保留通往结构化协议的接口边界**：`Glasspane` 将控制面观测/操作与 Journal/DispatchFeed 解耦，未来 Claude `stream-json` 成熟时可直接替换控制面传输实现，Journal 与四端无需改动。

## 7. 故障排查路线（Runbook）

### 7.1 决策快照日志（`[claude-surface]`）
`send`、`reconfigure`、`interrupt` 记录准入结果的拒绝原因。其他执行失败沿用错误码。日志按操作和连续相同原因去重。快照包含屏幕三轴、epoch、Journal 活跃回合 ID 和配置状态。

```json
{
  "session": "<id>", "op": "reconfigure", "decision": "blocked",
  "reason": "live_background_work",
  "surface": { "epoch": 19, "keyboard": "main_composer", "foreground": "ready", "background": "present" },
  "journal": { "openTurn": null },
  "config": { "pending": true, "rev": 3 }
}
```

### 7.2 症状分叉定界表

| 现场症状 | 首查命令 / 数据源 | 责任定界 |
|---|---|---|
| **内容在刷，状态显示空闲 / 已处理** | 查 `journal_heads.ingest_cursor`（`turn.open`）+ `riffet logs --scope claude` 最新 `[claude-surface]` | `openTurn != null` 但前端闲 → `WatchHub` / `deriveSessionState` 或前端投影；`openTurn == null` 但 JSONL 在涨 → `LaneRead` 回合开闭或伪 `meta.turn_ended`。 |
| **一直“正在发送” / 切配置失败** | 查 `[claude-surface]` 的 `decision` + `reason`，对照 `tmux capture-pane -p` | `surface.foreground == busy` 但人眼看闲 → `claude-code.ts` 读屏误判（立即保存该帧进夹具）；`surface.background == present` → 核对前端是否正常展示“结束后台并应用”；`decision == allowed` 但未发出 → `SessionActor` / `lane.ts`。 |
| **点停止没停住 / 假停止** | 查 `workbench.db` 的 `native-stops:<id>`、`journal_events` 尾部 `meta.turn_ended` 和 `[claude-surface]` | 屏幕收敛记录 `op: converge` 和具名的 `interrupted`。发键后的停止按具名回执结算。返回 `unconfirmed` 时查实时 pane 的键盘归属、分栏状态和忙碌提示。 |
| **已发出但久等回执 / 提前标完成** | 查 `runs` 的 `nativeInputBoundary` + `journal_events` 对应 seq 附近行 | JSONL 有 `enqueue` 但日志无 → Journal ingest 卡顿或被子车道阻塞；`absorbed_mid_turn` 提前变 `completed` → 查 `index.ts#queuedInputEvents` 与 `DispatchFeed` 归属。 |

### 7.3 现场固化三步
1. 画面漂移时，用 `pnpm record claude frames --scenes stream,interrupt` 等命令在隔离环境重现，写到 `fixtures/frames/<版本>/<场景>.json`。驱动探针也可用 `node --import tsx scripts/probe-claude-e2e.ts --capture <目录> --capture-frames <帧数> --capture-interval <毫秒>` 连续采样。写盘时清除 OSC 链接，按列替换路径、姓名、主机、凭据及地址。自定义项目、会话和网关名通过 `RIFFET_FIXTURE_REDACTIONS_FILE` 补充。转写漂移时抽取最小 JSONL 片段。
2. 在 `surface-frames.test.ts` 补 `readSurface` 和 `SurfaceTracker` 的回放断言，再修复读屏。
3. 更新 `apps/server/src/backends/claude/AGENTS.md` 的「外部行为」或「排障」。
