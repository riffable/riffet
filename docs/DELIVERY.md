# 消息投递：主流程契约与可靠性设计

日期：2026-11-12。状态：核心机制已落地——`RunLifecycle` 双状态机（`IngressState` + `TurnExecution`，`packages/contracts/src/run-lifecycle.ts`）、`SessionActor` / `apps/server/src/native/session-machine.ts` 调度核心，以及 `SessionControlSnapshot` / `SessionBlockage`（含独立 `config_pending` 与 `DISCARD_PENDING_CONFIG_ACTION`）均已上线。

一条消息从输入框到 CLI 的完整路径：排队、准备、写入终端、确认送达、回合运行、回合结束。本文为这条路径定义状态、推进方、时间预算和失败去向，作为服务端、各后端和客户端共同遵守的契约。具体后端的协议细节见 [STEER.md](STEER.md)、[TERMINAL.md](TERMINAL.md)、[SESSION-JOURNAL.md](SESSION-JOURNAL.md)。

## 1. 问题

现有实现只保证安全，没有保证活性。

- **安全**：不重发、不在 CLI 忙时插入、不向未确认的界面按键。投递状态机（`Run.native.delivery`）、放行规则（`native/lane.ts`）和写入栅栏（`commitDispatchFence`）共同保证这一点。2026-11-11 的故障中没有一次重复发送或误投，这部分有效。
- **活性**：系统没有任何机制保证状态在有限时间内前进。Riffet 从三个有损渠道推断 CLI 状态：转录文件、hook、终端画面。任一渠道漏报或晚到，推断就停在"没看到"，系统再把"没看到"当成"没发生"。各处实现给出的去向不一致，有的立即放弃且不再追踪，有的无限阻塞且不提示原因，有的静默重试几十次。

此外，主流程依赖 0.25～2.5 s 的固定判定窗口，而服务端事件循环在 2026-11-11 有 49 次超过 1 s 的阻塞，8 次超过 3 s。固定窗口在这种负载下必然误判。

## 2. 不变量

安全约束

- **S1 至多一次**：一条消息写入 CLI 至多一次。超时、重启、收敛（第 6 节）都不触发重写。
- **S2 按键前置条件**：提交时仍独占原终端，旧输入已排除，写入完成且主输入框已响应，回车目标仍是本次消息的输入框。协议驱动直接向绑定的会话提交。
- **S3 回合隔离**：CLI 仍在运行上一条执行时，不放行下一条。

活性（新增）：

- **L1 有界前进**：每个非终态都有推进方、前进信号和时间预算。预算耗尽时进入确定的下一状态，不停留在原状态。
- **L2 阻塞可见**：队列被阻塞时，客户端拿到的阻塞原因与真实原因一致，并附带用户可执行的操作。调度器不对已知会失败的条件做重试。
- **L3 推断收敛**：派生状态（转录、hook 推断）与观测状态（终端画面、进程）持续不一致时，按第 6 节的优先级收敛，并记录一条诊断。
- **L4 等待抗阻塞**：等待外部进程的条件时，截止后必做一次终检；超时只改变显示和下一步，不丢弃追踪状态。

## 3. 投递状态机

| 状态 | 推进方 | 前进信号 | 时间预算 | 预算耗尽后 | 界面 |
| --- | --- | --- | --- | --- | --- |
| `queued` | 调度器 | 放行规则无阻塞 | 阻塞期间不计时，阻塞原因必须可见（第 4 节） | — | 排队中，附阻塞原因 |
| `preparing` | 调度器 + 后端 | 运行时就绪，写入栅栏提交 | CLI 拒收（`CLI_BUSY`）累计 3 min；等后台任务结束不计入 | `failed`：终端未就绪 | 发送中 |
| `dispatching` / `input_sent` | 后端 | 转录回显，或 hook 带上命令 ID | 分别等待提交和回执。Claude 粘贴后约 5 s 内确认可按 Enter；调度器默认回执确认窗口 `INPUT_CONFIRMATION_MS` 为 30 s（`apps/server/src/native/actor-observations.ts`），普通发送在 CLI `busy`/`attention` 时不因到期超时，但未获确认的 hook steer 即使宿主回合忙碌也会按窗口超时（`apps/server/src/native/lane.ts`）；Claude 内部回执/重绑等待上限 `RECEIPT_TIMEOUT_MS` 为 90 s（`apps/server/src/backends/claude/sends.ts`） | `uncertain`，后端继续匹配迟到回执 | 发送中 |
| `observed` | 后端 | 回合结束记录 | 无。空闲状态持续单档 60 s（`IDLE_RECONCILE_MS = 60_000`，`apps/server/src/native/session-machine.ts`）后由空闲收敛关闭 | 关闭为结果未知 | 运行中 |
| `uncertain` | 后端、调度器、用户 | 迟到回执、后端提供的放行证据，或用户执行“检查状态”/“继续” | 无固定复查档位：迟到回执随转录、hook 与画面更新持续匹配；后续独立回合的自动放行探测按 `SERVER_BUDGET.deliveryReleaseRetryMs`（2 s）最多重试 `deliveryReleaseMaxRetries`（2 次） | 缺少证据时保留队列阻塞和人工恢复入口 | 暂时无法确认是否已发送，附操作 |
| `failed` / `cancelled` | — | 终态 | — | — | 发送失败 / 已取消 |

规则：

1. **提交与回执分开确认**。Claude 在同一份输入权内完成粘贴与 Enter，普通提交上限 5 秒。释放后只读原生回执，不补按。详见第 11 节。
2. **提交或回执窗口耗尽、写入过程中 CLI 退出时进入 `uncertain`**。后端仍可认领迟到回执并转为 `observed`。可能已提交的请求按原回执恢复。单独出现的终端文字不构成投递证据。
3. **停止与发送的竞争**：用户在本条消息结果未定时停止，停止意图要保留到这次发送有结果为止。回执到达且回合已经开始，就中断这个回合，不让停止被静默吞掉。
4. **让出队列与确认送达分别记录**。若后端能确认后续独立回合已经结束且终端已空闲，调度器可写入 `queueReleasedAt`。Claude 收到主线程的 `SessionStart(source=clear)` 时，先读取旧会话回执，再放行旧 ID 下尚未认领的 `uncertain` 消息。两条路径都保留原投递状态和结果，只派发后续消息。

### 3.1 错误与恢复

服务端记录操作结果，Agent 提供具体原因，客户端根据当前会话决定哪些操作可用。发送与任务执行分别判定。错误码约定见[界面语言](guide/architecture.md#界面语言)。

| 结果 | 在哪里说明 | 可以做什么 |
|---|---|---|
| 启动、自动重试 | 原工作状态行 | 等待下一份状态，恢复后收起 |
| 等待用户处理 | 交互卡片或输入框上方的常驻提示 | 根据 `requiredAction` 或 `SessionBlockage.actions` 提供入口 |
| 新建会话被明确拒绝 | 原始草稿旁 | 保留或恢复内容。请求是否被接受仍不明确时，保留原 ID 核对 |
| 发送失败 | 失败的消息下方 | `RunStanding.actions` 允许时恢复草稿 |
| 送达、停止或执行结果未知 | 对应消息或持有该次操作的阻塞提示 | 核对状态。协议允许重试原请求时仍使用原始命令 ID |
| 任务失败 | 该回合的失败记录 | 只有确定任务失败且当前仍允许时，才可重新执行任务 |

1. 失败卡片显示操作结果和原因。用 `native.diagnostic.code` 查找具体原因，缺少对应文字时用 `errorRef`，参数只用于同一错误码。未知错误保留脱敏摘要和可复制的诊断。首发与后续消息共用这套规则。
2. 同一失败的显示位置按会话、命令、Run 或原生回合身份关联。加载了对应失败记录时由它展示原因，原消息保留适用的恢复动作。分页移走记录后消息重新负责显示。Web 发件箱中的拒绝记录保留原内容、错误码和参数，恢复为草稿并保存后删除。发送请求不带本地错误字段。
3. 新 Agent 通过 `host.error(code, message, statusCode, params)` 给出原因。版本、模型等会变化的值用参数，旧记录缺参数时用 ICU `select` 的 `other` 分支。例如 agy 启动保护使用 `AGY_UPDATE_REQUIRED`，参数是 `currentVersion`、`minimumVersion` 和 `versionKnown`。版本判定由插件负责。
4. 错误目录的 `target` 只建议去哪里处理。客户端按当前会话的终端、设置权限和服务器归属决定是否展示入口。发送、停止或修改配置仍走各自原有的授权与并发检查。插件只提供数据，客户端不执行诊断文本中的命令。

**多服务器**。A 类会话沿用所属服务器的会话和命令 ID。只在该会话上核对和恢复。B 类 Agent 与提供商设置在所属服务器修改。旧服务器缺少结构化原因时仍显示已有诊断，缺少恢复授权就不提供相应操作。沿用现有请求、发件箱、同步窗口和回收规则，无新增路由、索引、通知或常驻缓存。

Mac：W，会话内原生显示失败与恢复操作。M 类设置沿用 Web 入口。

## 4. 队列阻塞原因

Agent 在启动或重连时需要用户操作，由适配器根据协议事件或所属终端的当前画面报告 `phase: attention` 和 `requiredAction`。队列保留未发送的原消息，暂停投递。客户端展示原因和当前客户端可用的入口。只有真正恢复到可接收输入的状态才继续投递；从配色页进入下一步条款页仍然等待。发送结果不确定的消息沿用原有核对流程。旧版适配器只报 `attention` 时继续显示通用等待状态。

多服务器：会话状态、队列和终端都属于会话所在服务器。提供商和 Agent 的配置按该服务器的设置入口处理。

Mac：W，在会话里显示待操作状态，配置类入口遵循现有设置页分工。

`NativeStatus.queue.held.reason` 与控制快照 `SessionControlSnapshot`（`held` / `blockage: SessionBlockage`，见 `packages/contracts/src/control.ts`）是客户端与调度器共用的阻塞判定与动作来源：前者表达队列门控原因，后者承载结构化阻塞对象（含 `config_pending`、`send_waiting_for_config`、`input_unconfirmed` 等）与服务端签发的可执行操作。

| 原因 | 解除条件 | 上限 | 用户操作 |
| --- | --- | --- | --- |
| `unconfirmed` | 迟到回执，或用户处理 | 无（需要人判断） | 检查状态 / 继续 |
| `turn_running` | 回合结束且无后台任务 | 无（等待是正常行为） | 停止 / 引导 |
| `attention` | Agent 确认向导已完成，或交互已处理 | 无 | 完成设置、回答或取消待发消息 |
| `sending` / `steering` | 前一条有结果 | 回执窗口 | — |
| `stopping` / `recovering` / `workspace` | 对应操作完成 | 各自操作的预算 | — |
| `retrying` | 重试时间到 | `CLI_BUSY` 累计 3 min | — |

待生效配置切换（`configPending` / `profilePending`，需要重启 CLI）：当 CLI 仍在运行回合或后台任务时，队列门控按 `turn_running` 暂停派发，不再进入“放行、拒收、退回”的重试循环；同时 `SessionActor` 通过 `SessionControlSnapshot.blockage`（`apps/server/src/native/actor-blockage.ts#buildConfigBlockage`）暴露独立的 `config_pending` / `send_waiting_for_config` 阻塞原因及动作（`apply-config`、`restart-backend`、`DISCARD_PENDING_CONFIG_ACTION` 取消切换、`open-terminal`）。

## 5. 等待原语

`packages/plugin-api/src/kit/wait-for.ts`（服务端经 `apps/server/src/backends/shared/wait-for.ts` 重导出）提供 `waitFor(probe, options)`，所有等待外部进程的条件判断都用它：

- **终检**：截止后再执行一次探测。事件循环阻塞期间到达的 I/O，会在到期计时器之后才被处理；没有终检的等待会把"已经发生"误判成"超时"。
- **阻塞补偿**：一次轮询比预定间隔晚醒的部分计入补偿，截止时间相应后移，默认补偿上限等于窗口本身。
- **唤醒**：可以注册唤醒回调（hook 到达、状态变化），探测立即执行，不等下一个轮询点。
- **超时不等于失败**：返回 `undefined` 只表示窗口用完，下一步由调用方按第 3 节决定。

禁止的写法：`while (Date.now() < deadline)` 之后不做终检；`Promise.race(reply, timer)` 超时后删除用于匹配迟到回执的记录；超时后直接抛错而没有交接给下一阶段。阶段 1 加入静态检查，在 `apps/server/src/backends/**` 中拦截这些写法。

## 6. 状态收敛

派生状态来自转录和 hook 的推断。观测状态来自终端画面和进程，是 CLI 此刻实际显示和运行的样子。

| 事实 | 首选来源 | 收敛来源 | 收敛条件 |
| --- | --- | --- | --- |
| 进程存活 | 进程与终端宿主（默认 `riffet-mux`，兼容 `tmux`） | — | 不推断 |
| 回合进行中 | hook、转录的开始和结束记录 | 画面：空闲输入框、无忙碌指示 | 已有空闲收敛（`IDLE_RECONCILE_MS`） |
| 后台任务 | 转录的启动和结束报告、子 agent 元数据 | 画面：底部无任务入口、无 agent 列表 | 回合空闲、无发送和交互进行中、CLI 版本已验证，且连续 ≥ 5 s、≥ 2 次读屏一致 |
| CLI 自身队列 | 转录的 `queue-operation` 行 | 画面：空闲输入框、无忙碌指示 | 同上。空闲的 CLI 会立即处理队列，空闲且队列非空不是有效状态 |
| 消息已提交 | 原生回执或转录回显 | 输入框变化 | 只用于确定按键目标和观测进度，不确认送达 |

规则：

1. 收敛只在派生状态声称"有事在做"、观测状态显示"空闲"时生效，方向永远是解除阻塞。反方向（画面显示忙）沿用现有判断，不由收敛改写。
2. 每次收敛输出一行结构化日志（会话、事实、派生值、观测值）。一次收敛说明有一个推断漏洞：修漏洞的同时保留收敛规则，二者都要有。
3. 未验证的 CLI 版本不做画面收敛，避免误读未采集过的界面。
4. 画面否定匹配（未命中忙碌规则）只说明「未识别出忙碌」，不得作为跳过控制动作或伪造终态的依据。实时开启的回合执行停止时，必须按回合状态发出中断信号（如 `C-c`），不因画面看似空闲而跳过；只有冷重启回放且确认非忙碌的回合才可跳过。

### 状态正交分层与因果单调性

会话状态由四条正交轴组成，分别回答不同问题，互不覆盖：

1. **进程与连接（Runtime）**：`offline | starting | ready | conflict | failed`（CLI 或 app-server 是否存活并已建立控制连接）。
2. **消息投递（Delivery，按 `Run`）**：`queued → preparing → dispatching → input_sent → observed | uncertain | failed | cancelled`（`NativeDeliveryState`，用户消息是否已送达 CLI；服务端另以 `RunLifecycle` 的 `IngressState` + `TurnExecution` 表达完整双状态机）。
3. **前台主回合（Foreground Turn）**：`NativeStatus.phase` 为 `offline | starting | busy | idle | attention`（`packages/contracts/src/native.ts`），控制快照 `SessionControlSnapshot.activeTurn` 在存在活跃回合时以 `ActiveTurnState.phase` 细分为 `starting | running | stopping | attention`（`null` 表示空闲，`packages/contracts/src/control.ts`）；上下文压缩 `compacting` 归属 `activity`（`{ compacting, background }`），不作为独立 `phase`。
4. **后台委派（Background）**：主回合结束后仍在运行的子 Agent、工作流与后台 shell，独立于前台回合结算。

为避免跨通道（`status`、`run`、`rows`）异步到达时出现「Agent 输出已上屏但状态仍为空闲/已处理」或「气泡仍显示发送中而回答已流式输出」的逆序现象，服务端与四端共同遵守三条**因果单调性（Causal Monotonicity）**不变量：

- **C1（投递与处理的阶段交接）**：真正排队等待前序回合的消息只出现在输入框上方的 `ComposerDock`；已进入正文的 `queued / preparing / dispatching / input_sent`（未收件且无输出）消息处于投递阶段，气泡下方显示「发送中」（或「恢复中」）。一旦收件确认（`observed` / `run.state === 'running'`）或本轮产生输出，气泡下方切回时间戳，同帧由底部 `WorkingIndicator`（「正在处理」）与 `TurnProcess`（「处理中」）接管。
- **C2（状态先于或随同转写发出）**：
  - 新建会话在 `setNativeSessionId` 绑定原生会话 ID 时立即挂载驱动的实时控制订阅，不留首连空窗；
  - 各后端运行时（Claude `readTranscript`、Codex `onNotification`、Cursor `refreshParentTranscript` 与 `updateStatus`）在观测到新回合开始或未完结输出时，先推进并广播 `phase: 'busy'`，再唤醒转写拉取；Cursor TUI 尚未绘出底栏（`booting`）但已有流式步骤或未回答提示时，按 `busy` 报告而不被 `starting` 遮蔽。
- **C3（输出隐含收件与运行）**：
  - 同一回合内只要已有非用户输出行（`thought`、`tool`、`assistant`）跟随在用户消息之后，即视为 CLI 已收件，气泡下不再显示「发送中」；
  - 在 `analyzeTimelineTurns` 与客户端 `working` 判定中，已跨过派发边界（`dispatching / input_sent / observed`）或已有同轮输出的未完结 `Run`（含尚未收到 `run_updated` 微任务的 `queued` 状态）直接归入 `activeTurns` 并激活会话工作态，保证 `TurnProcess` 首帧即为「处理中」。

### 回合结束与更正

- 工具失败、可重试的响应断流、线程级错误和静默时长本身都不证明回合结束。Claude 的 `isApiErrorMessage` 携带 `stop_reason: tool_use` 时仍属于运行中的回合；子 agent 静默时保留运行状态，直到明确结束、停止或宿主退出。
- 停止必须由正向信号确认（hook `Stop`、转录中断记录、进程退出，或发出中断信号后画面稳定回到可输入态）；未获确认时保持运行态、恢复已撤下的活跃回合记录并返回未确认错误，不写入合成 `cancelled`。
- Claude 实时状态与 journal 共用结束规则：未被阻止的 Stop 汇总可以结束回合，不必再等 `turn_duration`；Stop hook 反馈或追加上下文让原回合继续。子 agent 的终止 API 错误记为失败。
- 结束通知只清理它所对应的回合。Droid 的旧结束通知不能清掉已经回显的新回合；Codex / Traex 的线程 idle 或 systemError 不能替代仍未结束回合自己的结果。
- 同一 native session、同一 turn 的明确撤回可以更正之前的 provider failure / completion。撤回和新结果持久化后，重启仍能补齐 Run 状态；普通迟到输出、旧版本结果、用户停止和已释放的跟踪不触发恢复，消息不重发。
- 旧 Claude cursor 首次读取时校验已读记录，只修正能与原始错误时间、内容和后续回合对应的误判；修正、内容归属和 cursor 一起提交，保留日志 generation。停止过的续接回合不自动合并。

## 7. 运行时健康

时间判断依赖事件循环及时运行。现状（2026-11-11）：71 次阻塞，49 次 ≥ 1 s，8 次 ≥ 3 s。profile 中主要是同步原生调用和子进程创建；数据库 5.3 GB，其中 `journal_events` 2.3 GB、`timeline_rows` 1.3 GB。

目标：p99 阻塞 < 250 ms，单次阻塞 < 1 s。手段：大事务分批执行；进程表扫描（`ps`、`lsof`、`pgrep`）去重并缓存；大文件解析分片让出主线程；数据库按保留策略压缩。`loop-health.ts` 的阻塞计数作为验收指标。

2026-11-12 的三份阻塞 profile（各 30 s）按主线程自耗时排序：

| 来源 | 每 30 s 自耗时 | 说明 |
| --- | --- | --- |
| `execFile` 超时后的 `kill` | 最高 7.6 s，单次最长 2.2 s | 循环一旦被堵，到期的超时定时器逐个执行 `kill`，越堵越久 |
| 创建子进程（`spawn`） | 0.8～3.5 s，200～430 次 | 几乎全部来自终端服务：读屏、`inspectPane` 的 `tmux`、`pgrep`、`ps`、`lsof` |
| SQLite 提交 | 一次 1.0 s | 时间线折叠的提交越过 WAL 页数上限，在提交内做检查点 |
| 停止 CPU profile | 0.8 s | 诊断自身；每小时至多一次 |
| SQLite 读、转录解析 | 各 0.4～0.9 s | 分散，单次不长 |

已处理：

- 一次性命令经 `exec.ts` 在 worker 线程里执行，创建和杀进程不再占用事件循环。终端服务的 `tmux`、`pgrep`、`ps`、`lsof` 都走这里；新增这类调用时不要直接用 `execFile`。
- WAL 检查点由 `wal-checkpoint.ts` 的 worker 线程用自己的连接做（PASSIVE，不等待读写方）；服务连接的自动检查点上限调到 20000 页作为兜底，worker 退出时恢复默认值。
- 阻塞 profile 的采样间隔改为 4 ms。
- `store.listSessions()` 已加内存缓存 `Store.sessionCache`（`apps/server/src/store.ts`），写入时失效，不再每次全量解析会话 JSON。

未处理：折叠与转录解析仍在主线程。以 `loop-health` 的数字决定是否需要把它们移出主线程。

## 8. 重启

服务重启只结束随服务一起退出的进程。Claude、Cursor、`riffet.grok`、Antigravity 与 Pi 跑在 Riffet 管理的脱离服务终端宿主里（默认 `riffet-mux`，兼容私有 `tmux`），Codex、Traex 跑在脱离服务的 app-server 守护进程里，重启后回合照常进行（后端特征 `survivesRestart: true`）；Droid、DSH（子进程、桥接）和 chat（进程内）随服务结束。停服不是会话的结束：服务只调用各驱动的 `close`，插件驱动先对每个会话 `detach`，从不 `dispose` 或调用插件的 `stop`（后者结束原生进程，只用于归档、删除、关闭终端）。

- **能否重启**：`GET /api/service/restartable` 返回能否重启及阻塞的会话（会话、标题、后端、原因）。有消息处于 `preparing`、`dispatching`、`input_sent` 时不能重启，否则重启后这些消息会变成 `uncertain`。不随服务存活的后端有回合在跑、会话处于运行或等待状态、或有后台任务时，也不能重启。存活后端的 `observed` 回合不阻塞重启。
- **暂停派发**：`POST /api/service/drain {on, holder}`（`holder` 是调用方每次重启尝试自生成的 ID，各持各的租约，解除只撤销自己的；缺省为共用的旧持有者，服务只要还有未过期的租约就保持暂停）。暂停期间新消息照常接收并以 `queued` 持久化，但不派发，所以等待一定会结束；重启后自动发出。引导同样保持排队：解除暂停而没有重启时，照常投给它的回合；重启后转为下一条消息（与重启前未写入的引导相同）。这样引导在工具边界上的等待不会拖住重启。暂停只存在内存里，是一份 30 s 的租约，等待方每次轮询都会续期：重启会清除它，等待方中途退出时它也会在 30 s 内自行失效。
- **重启后收回**（`store.recoverInterruptedRuns`，按 `apps/server/src/session-identity.ts#restartObservation` 冻结的后端清单）：`queued`/`preparing` 保持排队；`dispatching`/`input_sent` 记为 `uncertain`，不重发（S1）。`hook` 类（Claude、Cursor、`riffet.grok`）等待回合结束 hook 的 `observed` 回合继续观察：hook 在停机期间丢失时，Claude 由转录里的结束记录（`stop_hook_summary`、`turn_duration`）补上，否则空闲后关闭为结果未知。`daemon` 类（Codex、Traex、Antigravity、Pi）带回合 ID 的 `observed` 回合继续观察：调度器为每个未结束的回合打开观察，读回线程或扩展状态即得到停机期间结束的回合；读不到结果的同样按空闲收敛关闭。Cursor 正在流式输出的那一步草稿不保留，这一步写完后照常出现。
- **调用方**：`scripts/riffet-restart.sh`、`riffet restart` 与 `riffet update`（CLI、launchd、systemd 托管）先暂停派发，等到可以重启再停服；超时则解除暂停，列出阻塞的会话并按原样退出（脚本退出码 4）。脚本、`riffet restart` 与 `riffet update` 的 `--force`、`--wait-idle 0` 不等待直接重启；Mac App 的重启（设置与版本提示）每 2 s 轮询一次，列出阻塞的会话并可「仍然重启」或「取消」（解除暂停），3 分钟仍未就绪则解除暂停并报出这些会话。不支持这两个接口的旧服务退回原来的检查（`riffet update` 在有会话运行时拒绝更新）。

## 9. 故障模型与验证

按 [AGENTS.md](../AGENTS.md#测试与验证)，只为故障恢复和并发一致性补测试，每类故障一个代表用例，放在最接近行为边界的一层：

| 故障 | 期望 |
| --- | --- |
| 粘贴后输入框 > 2 s 才显示 | 预算内同次提交一次，收到具名回执转为 `observed`。超时后不再按键 |
| 等待期间事件循环阻塞超过窗口 | 终检读到已满足的条件 |
| 后台子 agent 被 `TaskStop` 停止，报告挂在恢复它的 `SendMessage` 调用上 | 后台任务清空，配置切换生效 |
| 结束报告完全丢失 | 画面收敛在设定时间后解除阻塞，并记录诊断 |
| `dequeue` 取出的不是最早一项（消息优先于任务报告） | 按优先级记账；仍有残留时由画面收敛清空 |
| 停止与刚提交的消息竞争 | 回合被中断，或回合从未开始 |
| RPC 回执超时后回显迟到 | 迟到回显仍能确认这条消息 |

## 10. 实施阶段

**阶段 0：止血。**

- 等待原语。
- Claude 后端：粘贴显示迟到交接给回执阶段；停止意图保留到发送有结果；`waitUntil` 终检；子 agent 结束报告识别（含 `SendMessage` 恢复）；CLI 队列按优先级记账；后台任务和 CLI 队列的画面收敛。
- 调度器：配置切换等后台任务时阻塞，不再重试。
- Cursor 提交前终检，提交后交给原生观察。终端扫描保留已完成的结果。Droid 回执超时后保留命令对应关系。Pi 回执超时不杀进程（安全允许时）。

**阶段 1：契约落地。** 独立的配置切换阻塞原因及客户端操作；等待写法的静态检查；Codex `/compact` 回执与终端端点检查改用等待原语（与进行中的 Codex 改动错开）；客户端提示去抖，同一原因不重复弹出。

**阶段 2：收敛全覆盖。** 回合状态、输入框、交互对话框的收敛规则扩展到 Codex 和 Cursor；第 9 节的故障注入用例。

**阶段 3：运行时健康。** 第 7 节的目标与数据库保留策略。

**指标**：`uncertain` 占比；各阻塞原因的时长分布；收敛次数（按事实分类）；事件循环阻塞次数。指标汇总在运行时统计中，回归时对比。

## 11. 原生 TUI 消息投递

**设计决定（2026-12-15）**　用户从会话发送时，目标是把本条消息完整交给指定会话一次。终端未提交的文字和附件可被这次发送替换。查看终端、切换焦点、排队、取消、后台观测都不执行清空。自动任务不能借用用户主动发送的授权。已提交但结果未知的消息仍按第 3 节处理。

**优先复用同一会话的原生协议。** 调度只调用已有的驱动发送入口。能向同一原生会话提交并关联回执的驱动直接发送，终端只负责显示和人工操作。协议超时不能改走终端再次提交。新开进程、复制会话、向运行中工具注入上下文都无法替代同一会话的普通发送。

**TUI 驱动在一次发送内连续独占终端输入。** 终端按键权从粘贴前复核一直保持到提交或中止。交还后本次尝试只等回执，绝不重新获取终端补按。第 2 节 S1–S3 继续生效。

| 可用通道 | 发送与恢复 |
| --- | --- |
| Codex、TRAE App Server | `CodexDispatch` 用绑定的连接和 thread，协议请求前不查伴随终端。原生回执先核对会话再写回合 ID。模型准备期间换连接或换线程须重新准备。 |
| Pi、DSH、Droid | 复用各自的会话协议。即使后端随 TUI 启动，普通请求仍走原生接口。 |
| Claude、Cursor、Antigravity、Grok | 当前共享交互进程通过 TUI 投递。Claude 的 print 输入模式不能替换正在操作的交互进程。Antigravity 的同会话 RPC 仍需验证当前权限及完整配置，见[实测记录](ANTIGRAVITY.md#253-rpc-发送与一次投递)。 |

同一命令的具名回执只处理一次，其他线程的同名命令不能绑定本次 Run。仅无标记的驱动允许在提交边界后核对唯一的原生正文回显。没有终端的会话也能凭驱动提供的同一会话后续回合证据释放队列。旧投递仍可接收迟到回执。

### 11.1 谁负责哪一步

| 阶段 | 负责人和证据 |
| --- | --- |
| 准备 | `SessionActor` 按原队列选出 Run 和尝试。附件、启动和配置在粘贴前完成。已有原生输入协议的驱动继续使用原协议。 |
| 独占 | `TerminalLock` 把同一终端的调用串行化。支持 `input_lease` 的 [Mux](RIFFET-MUX.md) 在同一连接执行独占，覆盖直连客户端。旧宿主只有服务端本地锁。 |
| 粘贴 | 锁内复核绑定、主输入框和前台。有旧输入时由驱动重置并确认空白，含附件。只在确定目标可编辑时操作。提交 `commitDispatchFence` 后写入正文。 |
| 提交 | `stageAndSubmitComposer` 核对写入后的输入框响应和按键目标，提交一次。明确出现审批或绑定失效时停止。CLI 自身仍能改变状态，独占无法保证 CLI 已把所有字节处理为预期正文。 |
| 确认 | 释放输入权后由 Hook、Journal 或原生协议认领原 Run。Grok 在锁外等首次响应，防止紧随其后的停止读到旧空闲画面。 |

清空属于一次主动发送的准备步骤。驱动优先使用只编辑输入的操作，清空与停止各自授权。具体约束见[清空输入](TUI-SURFACE.md#清空输入)。

服务端在普通发送、首条会话消息、打断后发送的受理点登记 `Run.native.replaceInput`。幂等重试复用第一次受理的权限。自动任务、引导和旧记录缺省无权限。重置仅在独占内执行一次，未确认清空则以可恢复的未发送结果结束本次请求，避免重放清空快捷键。

查看输出、切换页面、设备离线都不改变提交授权。聊天消息进入已有队列。终端控制权申请等当前交互退出，实时按键在忙碌时明确拒绝，禁止延后回放。Web 首次打开也可能请求 `takeover`，这类申请不等同于停止。显式停止走原中断路径。最后一个查看者离开后，后台恢复尺寸要等交互结束再核对绑定及查看者。

### 11.2 写入与恢复

- Claude 只在会话锁内登记发送。粘贴、等回显和 Enter 共用一次终端交互，等待期间 Hook 和 Stop 可以推进。普通提交受 `TERMINAL_BUDGET.composerSubmitMs` 限制。Mux 对异常占用另设 `muxInputLeaseMs` 上限，断线和到期都会撤销授权。
- `bytesWritten` 记录编码长度。只有 `writeComplete` 表示本次操作已完整写入 PTY。部分写入后失去连接时，宿主隔离后续输入，避免把下一位操作者的按键拼到旧输入后面。
- 独占提交先等主输入框可编辑、输出趋稳及所需粘贴模式开启，再登记写入意图。清空、逐段粘贴和 Enter 共用同一写入流程。仅在宿主明确于入队前拒绝（`SURFACE_EPOCH_MISMATCH` 或粘贴时的 `PASTE_MODE_INACTIVE`）时，才在当前步骤和租约剩余时间内复核被拒的操作。画面版本须推进，终端绑定、输入目标和授权须仍然有效。已完成的步骤不重放，部分写入和结果未知立即停止写入。
- 已确认的草稿在复核时消失或可见内容改变，立即停止，即使同一帧还在加载历史。这里只比较同一输入框的两次读数，折叠、换行等显示形式无需匹配原始消息。提交后仍由原生回执确认。
- Claude 在同一个 Run 上记录 `input`（写入意图）、`pasted`（粘贴调用已返回）、`submitting`（即将写 Enter）。按尝试号和绑定拒绝过时结果。正常失败查 `diagnostic.stage`，重启查保留的 `native.stage`。进入提交阶段即按可能已执行处理。只有确定零写入或安全撤回才允许恢复原消息。已留下的未提交草稿可由人处理，迟到回执仍能认领原 Run。
- 主动发送的替换权限与旧文字的内容、来源、行数均无关。Claude 的 Hook 只匹配原文、已知回显及明确的包装。未知改写留给转录证据。多服务器下由会话所属服务器发起操作并持久化，客户端只展示结果。

### 11.3 画面校验的边界

画面只回答可否编辑、是否已经清空、写入后输入框是否响应、回车会落在哪里。普通消息发送不比对显示正文、折行、缩进、粘贴折叠行数或可见尾部。无法清除旧附件或无法确认输入目标时停止，避免拼入旧内容或误答审批。停止、引导、审批分别验证目标，不能复用普通发送的替换权限。

Mux 只能确认 PTY 收到字节。CLI 内部处理导致的丢字需要用真实 CLI 和模拟模型核对请求正文、附件、次数。Claude 2.1.293 隔离实验覆盖光标在中间、多行和折叠旧输入，177 与 202 列双空格、长文本及带缩进的新消息均只出现一条完整的主请求。回归还要覆盖写入途中切换回合、写后回执丢失和审批弹出。

**实现核对**

1. 复用 `service-dispatch.ts` 的 `driver.send` 与 `surface-composer.ts` 的 `stageAndSubmitComposer`，原生驱动直接用自身协议。
2. `SessionActor` 拥有 Run，投递尝试和终端绑定限定写入权。驱动只在交互内操作，结束释放，迟到回执仍归原尝试。
3. 用现有原生协议测试、CLI 兼容场景和本地模型请求验证正确会话、正文、附件与副作用次数。
4. 删除普通发送对草稿归属、屏幕全文还原和补交的依赖。已有插件接口保留兼容。协议接入须先证实同一会话可寻址且能认领回执。

## 附：2026-11-11 故障

| 时间 | 现象 | 原因 | 对应 |
| --- | --- | --- | --- |
| 22:42、23:24、23:43 | 带 2～4 张图的消息显示"暂时无法确认是否已发送"，用户在终端手动按回车 | 输入框 2 s 内未显示，放弃且不再追踪 | 第 3 节规则 1，第 5 节 |
| 23:50 起 | 停止后发送的消息排队，重试 65 次，提示反复出现 | Claude 的 `dequeue` 先取了后入队的子 agent 消息，Riffet 按先进先出记账，留下一条永不移除的队列项，`quiet()` 始终为假；配置切换又不在阻塞原因中，于是循环重试。同一会话里，被 `SendMessage` 恢复后又被 `TaskStop` 停止的子 agent 也未被识别为结束 | 第 4、6 节 |
