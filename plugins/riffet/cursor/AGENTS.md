---
module: plugins.cursor
verify:
  - pnpm check:plugins
  - npx vitest run plugins/riffet/cursor
co-change:
  - when: backend.ts#CursorBackend
    with:
      - packages/plugin-api/src/agent.ts#AgentBackend
      - apps/server/src/backends/plugin-backend.ts
    reason: Cursor 后端实现依赖插件 Agent 契约与服务端桥接层，修改能力或通道语义时须核对两侧
---

## 职责

Riffet 官方 Cursor Agent 后端插件：负责终端/原生会话接入、SQLite 聊天库解码、转录增量拉取、模型目录与交互同步。

## 入口

- `backend.ts#CursorBackend`：插件 `AgentBackend` 驱动入口与生命周期装配。
- `native/service.ts`：终端观测轮询与主协调器；输入提交在 `native/input-delivery.ts#writePrompt`，中断在 `native/interrupt.ts`，配置切换在 `native/config-switch.ts`，回合证据在 `native/turn-evidence.ts`，聊天归属扫描在 `native/chat-discovery.ts`。
- `native/follow-ups.ts` 读托盘逐项。`native/steer-surface.ts` 提供独立的入托盘、提升 commit 边与 dry-run。回放在 `fixtures/frames/`。
- `native/chat-store.ts`：Cursor 本地 SQLite（`store.db`）protobuf 解码与转录映射。
- `backend/transcript-source.ts`：车道级增量读取与历史回填。

## 不变量

- 严禁反向导入 `apps/server` 内部实现，只通过 `@riffet/plugin-api` 与宿主交互（`pnpm check:plugins` 强制拦截）。
- 涉及 Cursor CLI 版本、SQLite 表结构或 hook 载荷变化时，先补脱敏测试夹具复现，再改解析逻辑。
- 会话预热键（`resourceKey`）须随影响启动的会话字段同步更新，避免误复用不同配置的进程。
- 所有提供商共用内置提供商配置目录下的 chats 目录（`backend/profiles.ts#shareCursorChats`），`continuationKey` 取聊天目录的真实路径；网关目录里的 chats 是指向它的链接，不按提供商各自存一份。换提供商时插件拿到的目标在 `context.profile`，会话记录里的 `backendProfileId` 要等 `configure` 返回后才由核心写入，所以重启时读的是 `next.backendProfileId`（`backend.ts#ownLaunch`），不能读 `host.profile`。

## 外部行为

- `backend.ts#CURSOR_COMMANDS` 声明命令结果的位置。CLI 默认在终端答复，`/commit` 等需要看终端输出。只切换设置或在会话内看到结果的命令标 `result: 'conversation'`，压缩沿用 `compactCommand`。未知命令按原文交给 CLI。
- `2026.12.02-5c6ebdc` 的正文按折叠行数、完整草稿或六行可视区中的匹配后缀核对，可视区里的空白行（包括因窄屏空格折行或空行滚至首行形成的空白 `→` 行，须校验其前方确实存在对应空格或连续换行）也参与核对。`assets/live-tap.cjs` 在交给 CLI 前合并同一次 bracketed paste 的 TTY 分段，保留完整 UTF-8 字符。CLI 将 Tab 展开成两个空格，粘贴核对仍须匹配整段草稿或完整可视尾部。此外 CLI 的 `use-text-input` 会把不带 ESC 的裸 `[200~` / `[201~` 也当成 bracketed paste 边界，遇到正文含该字面量时，`cli-adapter.ts#splitCursorPasteChunks` 在 `[` 后分段、`native/input-delivery.ts#writePrompt` 逐段等待输入框回显后再贴下一段，`native/steer-surface.ts#cursorSteerTextReadable` 拒走终端 steer 回退常规投递，保证原文无损送达。
- `/clear` 的命令菜单会把带参数提示的候选项放在选中行下方。输入核对用草稿行和选中项定位菜单，然后核对草稿全文。
- 读取 Cursor 本地 `store.db` / `-wal` 与 CLI 终端输出，按 `AgentLaneWriter` 契约写入时间线日志。
- 发消息前用当前聊天和终端租约的 `TerminalSurfaceFrame` 判断能否发送。已确认的空输入栏返回 `null`。已连接的终端画面未知时暂缓投递，持续 8 秒后提示打开终端。识别恢复后自动唤醒队列。
- 停止区分实际中断、回合已经结束、撤回输入栏草稿。确认中断后立即调用 `onConfirmed`，再清理输入栏。回合已结束时只报告有证据的结局。
- Cursor `2026.12.02-5c6ebdc` 经网关提供商的双 Enter 可在长 shell 和纯文本中保持原请求。shell 可转后台，stdout 可能在后续任务通知回到模型。末尾的 `enter steer` 帧可能落后于旧回合结束，CLI 可把托盘项发成普通新请求。原生投递默认关闭。在 `<state-dir>/plugin-data/riffet.cursor/native-steer.json` 保存 `{"nativeSteer":{"<提供商 ID>":true}}` 可为该提供商开启，键使用实际提供商 ID，值必须是布尔值。结算、队列栅栏和限制见 [STEER](../../../docs/STEER.md#2026-12-08-cursor-原生-steer-分期裁定)。
- 走屏前要求空主输入框、空托盘、无审批或编辑，按键前重采帧。停止及终端绑定由调用方核对。用户直接附着 tmux 的输入不经过终端服务租约，后续投递必须根据原生结局确认，栅栏之后不能补 Enter 或改走 hook。
- 已粘贴且尚未尝试首个 Enter 时，只有精确匹配的本次空托盘草稿才能走 `clear-draft`。`2026.12.02-5c6ebdc` 的 `Ctrl+U` 一次清一行，双行必须再核对剩余的精确前缀。CLI 空闲、主输入框和托盘都空、SQLite 无候选后，服务端才把原 Run 排为下一条，并在普通写入栅栏前复核。
- 确认停止后，Cursor 有时把旧请求的 assistant 步骤留在 SQLite root。可用同请求已持久化的停止或取消结局核对它。已验证构建的空闲终端可用 Esc 撤回精确匹配的单个未提升项，重新取得空输入证据后走普通 fallback，替换消息优先。标记为 `steering` 的项上的 Esc 提示与实际行为不符，继续占住队列。实测与夹具见 [停止后撤回未提升的托盘项](../../../docs/STEER.md#停止后撤回未提升的托盘项)。

## 排障

- 零输出断流后恢复输入：`native/turn-evidence.ts#restoredBeforeOutput` 核对首步 `broken`、无 `ended`、无输出和 `native/service.ts#deliver` 留下的空输入框写入记录（Run、聊天、终端 epoch、实际文本）。恢复的全文或行数/字符数匹配的折叠占位可结成 `provider_failed`，带上原有 CLI 错误。终端被接管、输出已出现或新回合开始时保持原有结算。清理失败沿用 `NativeStatus.requiredAction: terminal` 和草稿清理原因，不直接写 `SessionControlSnapshot.blockage`。
- 2026-12-09 的 `zero-output-disconnect` 实测用 137 行合成文本，覆盖 100/80 列的首条和热会话。Cursor `2026.12.02-5c6ebdc` 在直接 TCP 断开后自动重连，15 秒内没有恢复输入框；单项延长至 45 秒及无错误体 EOF 也没有复现恢复草稿。`fixtures/frames/2026.12.02-5c6ebdc/zero-output-reconnect-*` 记录的是重连。恢复草稿的结算及清理仍只有合成核心用例，真实 CLI 场景当前失败。

- 套餐拒绝后恢复原输入草稿的清理分支，当前证据是合成帧。2026-12-09 用 2026.12.02-5c6ebdc 和假 Connect 后端发送 `400 invalid_request_error`、`Model unavailable on Free` 及夹具中的套餐说明，CLI 重试后只显示 `Server error`，主输入框仍是 `Add a follow-up`。实测覆盖回合失败及下一条继续，缺少上游套餐预检拒绝并恢复草稿的真实协议录制。

- 底栏下的错误先于聊天存储回显出现时，`native/pane-status.ts#readPane` 以完整恢复草稿核对该错误属于本条消息。回合失败后，`native/service.ts#clearFailedDraft` 在同一终端租约下清理这份草稿；存在用户控制权、草稿被编辑或已跟随新回合时会保留草稿。

- `Missed: external` 或转录漏行/乱序：先核对 `native/chat-store.ts` 解码与 `backend/transcript-source.ts` 增量位点，跑 `npx vitest run plugins/riffet/cursor`。
- 终端长期显示需要处理时，`riffet doctor` 可查看结构样本编号。日志只记录判定原因、屏幕尺寸和区域坐标。
- 插件加载或边界报错：运行 `pnpm check:plugins` 检查导出与清单声明。
- 标题旁一直转圈、侧栏却不转、排队消息发不出：看 hook 桥的当前回合（`backend/steer.ts#activeTurn`）是不是 CLI 自己发起的回合（时间线上是 `task_notification`）。它在 store 里没有 request id，只能靠协议流结束（`native/turn-evidence.ts#protocolTurn`）；会话状态按「画面阶段 + 当前回合」写（`native/service.ts#followState`），与头部和发送队列同源。
- 会话提示里的 CLI 报错末尾带着 `hideIcon: true` 之类的字样：CLI 在原因下面打出了对话框选项（v2026.12.02 的套餐外模型报错），`native/screen.ts#cliError` 在第一条 `camelCase: 值` 行前截断；新出现的同类行补进 `native/chat-store.test.ts`「reads the error a failed turn leaves under the footer」的夹具。
- 停止后（尤其「停止并发送」）下一条消息每 1.5 s 退回一次、3 分钟后报「终端未就绪」，画面却已空闲：被停的回合停在工具结果上，store 的 `awaitingReply` 一直为真，`native/turn-evidence.ts#storeAwaitsReply` 要靠 hook 桥记下的结局或 Run 的结局判定回合已结束。网关不发 stop hook 时只剩 Run：用户停止的 Run（`interrupted` / `stage: 'interrupted'`）和 CLI 中途退出的 Run（`interrupted` / `runtime_exit`）与 `provider_cancelled` 一样算结束；`turn_outcome_unknown` 和 `uncertain` 故意不算，等续接更正。仍卡住时看 `native.diagnostic` 的 `message` 是哪一条 `CLI_BUSY`。
- 被停止的回合在时间线上显示「已完成」且只有用户行：store 里只有提示、没有任何回复（停在模型首步之前或工具中途、CLI 未写 checkpoint）。`backend/transcript-source.ts` 映射消息时只要 `awaitingReply` 为真（含最后一条是用户提示）就给回合记 `owes`，下一条提示结束它时 `writeEnd` 写 `interrupted`。
- 斜杠命令报「CLI 未完整收到消息」或误判「等待终端操作」时，检查草稿与菜单选中项。`/clear` 和 `/summarize` 的草稿有时先于菜单重画出现，`native/input-delivery.ts` 等同名项选中后才按 Enter；`native/screen.ts#locateComposer` 按三层定位：有样式时先经 `findVisualComposerBox`（`findBackgroundBands`）锁实体 RGB 输入盒并把页脚/菜单/退出提示严格限定在 `sliceGrid(grid, band.bottom, grid.rows)` 内，无背景盒时优先继承 `SurfaceAnchor`（保留 `PROMPT_BAR` 且未转审批/反馈时支持菜单切换与无页脚过渡态，防旧 `rowId` 正文劫持），最后回退底部锚定纯文本（`commandMenu` 优先于 `findFooter`，窄屏状态栏收至 `statusStart`）；弹窗/反馈/登录/子视图统一走引擎 `overlayRegions` 与 `reading.overlayTag`，彻底隔离正文区。
- 拒绝（Skip & tell the agent…）或在批准打开时停止后，会话一直 attention、停止返回 `NATIVE_STOP_UNCONFIRMED`：CLI 把批准换成没有页脚的单行输入框「→ Tell the agent what to do instead」。`native/screen.ts#cursorFeedbackPrompt` 识别它，批准后（`apps/server/src/agent-host/interactions.ts` 的 Cursor 批准分支，正则是同一句的副本）和停止时（`native/interrupt.ts`）各按一次空 Enter 跳过；在这个框里按 Esc 只会退回批准。
- 网关下回合刚开始点停止报 `NATIVE_STOP_TARGET_CHANGED`：Run 由 live tap 的回执置为 observed，早于服务自己的 tap 监听发布 activeTurn；`native/service.ts#status` 在缓存状态没有 activeTurn 而 tap 显示未停止的回合时同步补上，读者看到 observed 就能看到当前回合。
- `/clear` 之后第一条消息 30 s 后报 `NATIVE_RECEIPT_TIMEOUT`：新聊天在下一条提示前只有 meta.json，Run 写入时绑到了旧聊天，服务端按聊天 ID 不同跳过回执匹配。`native/service.ts#followClearedChat` 只在本会话写过 `/clear` 后（`Watch.clearedAt`），在 `deliveryTarget` 里按 meta.json 的创建时间改绑到唯一一个没人认领的新聊天；手动在同一目录起的 CLI 不会被认成自己的。
- `/clear`、`/resume`、`/fork` 之后旧回合只剩用户行：会话换聊天时车道按新身份重建（G8），离开的聊天要在 `previousNativeSessionIds` 里才会再读进来（`native/service.ts#recordCursorChat`）。`backend/transcript-source.ts#importEarlierChats` 导入时回合 ID 保持 request id，Run 才配得上；较早的聊天跳过它与后面聊天共有的前缀（fork 复制的历史，按 blob id 逐位比较），否则同一回合会来自两个聊天。
- 换了提供商后新会话每次都冷启动（预热 skipped 或 warmHits 不增）：预热用请求的提供商自己的启动（`backend.ts#prewarm` 传 `launch`），预热键含它的 `identityKey` 和 API key 摘要（`native/runtime.ts#resourceKey`），会话取用侧用 `sessionExtras` 的 `profile`；两侧不一致就不命中。看日志 `prewarm: a new session did not match the warm one` 的 held/wanted。
- 停止后台任务（Shell 或后台子代理）返回 `CLI_BUSY` / `ACTIVITY_STOP_FAILED`，或停了别的任务：CLI 只能从它的任务列表结束后台任务（输入框为空时 ↓、Enter，选中行按 `k`，v2026.12.02；`cancel_subagent_action` 没接到任何按键）。`native/task-stop.ts#stopTask` 在一次终端互动里做这几步，浏览器占着终端、有草稿、对话框或排队跟进时拒绝；列表第一次轮询前是空的，行按描述或命令（Shell）、提示词首行（子代理）对，同名按启动顺序区分，选中行标题对上且提示里有 `k to kill` 才按。CLI 升级后先跑 `pnpm cli:compat run cursor --scenario bg-shell-stop,bg-stop-single-and-multi`，再改 `parsePager`。
- 事件循环停顿，CPU profile 里自耗时集中在 `native/chat-store.ts` 的 `new DatabaseSync` / `exec` / `close`：`store.db` 是 WAL 库，每次新开只读连接的第一条语句都要恢复 WAL 索引，Cursor 正在写时还会等忙等超时；`ChatReader` 的使用者（子会话轮询、`native/chat-discovery.ts`）每轮「取、读、关」，句柄在最后一个读者离开时就关会让每轮都重来。现在无读者的共享句柄留到 `CURSOR_CHAT_CACHE_BUDGET.idleDbCloseMs`，最多 `maxIdleDbs` 个，超出按最近最少使用关闭；读超时 `busyTimeoutMs`（同步读在主线程上），超时按「这轮没读到」处理，不关句柄，下一轮重读。不要再对这些句柄执行 `PRAGMA cache_size`：默认值已约等于 2 MiB，它只是多一条要碰 WAL 的语句。
- 运行中的前台 subagent 在结束前不出现在右侧「子 Agent」栏，跑完后才出现：前台 `Task` 结束前父库没有 `subagentResult.agentId`，只能靠 `native/chat-discovery.ts#discoverWorkingChat` 的 `openChats` + `watch.metas`/`watch.subagentByToolCallId` 提前认领。同一工作区聊天目录超过 512 条（或子聊天超过 256 条）时，按 `readdir` 原顺序插入并从头部淘汰会踢掉活跃子会话；须先按 `max(store.db mtime, store.db-wal mtime)` 升序写入，并在 `openChats` 返回后把 CLI 正打开的聊天固定到缓存尾部。
- 回合内直接键入的 Cursor `turnSteer` 消息在时间线上显示成首条旧提示、看似消息顺序错乱：CLI 把回合内追加的用户消息仍写在同一 `requestId` 下（`providerOptions.cursor.turnSteer: true`），`backend/transcript-source.ts#step` 只在真正打开回合且非 `turnSteer` 时才给首条提示打 `request:<requestId>` 别名，避免后续消息误配首条 Run 并被覆盖文本；`native/transcript.ts#historyStartSteps` 也不把 `turnSteer` 当作回合起点。
- 新会话启动即退出、报 `unexpected argument '--endpoint'`，或报 `CURSOR_CLI_REPLACED`：`cursor-agent` 已被安装器指向 Grok Build 的 `agent-host`（2026-11-30 起）。`cli-driver.ts#resolveCursorExecutable` 按真实路径识别 Grok，改用 `~/.local/share/cursor-agent/versions/` 里最新的 Cursor CLI 并强制 `--disable-auto-update`（否则它会把自己更新成 Grok）；那里也没有就报 `CURSOR_CLI_REPLACED`，不会启动 Grok。
- 终端有输出且状态栏 token 在涨，但会话视图一直空白：`cursor-agent` 对内核 `getcwd()` 返回的真实路径算 MD5 存放 `store.db`；若项目目录经软链创建（例如软链的 `$HOME` 下的团队成员目录），`native/chat-store.ts#workspaceChatsDir` 须先 `realpathSync(cwd)` 再算哈希，否则读不到实际聊天库。
- 手动在终端跑起或跑完一个含工具调用或 T7 重试的新回合后，旧的 `uncertain` 消息仍不自动释放队列：`live-tap.cjs` 之前只在首个请求带 `prompt`，重发续步无 `prompt`，且 `backend.ts#checkInputRelease` 之前只认 `idle` + `liveBefore.prompt`。现 `live-tap.cjs` 按回合保留 `prompt`，`backend/transcript-source.ts#canReleaseInput` 在缺少 `liveBefore` 或 `liveBefore.prompt` 时直接从 `store.db` 核对用户提示；若更晚且不同提示词的新回合已在运行，且终端输入框为空、托盘明确不存在（`followUpTray.kind === 'absent'`）、无浏览器占用和弹窗，也会立即放行，不必等到该回合结束。
- 冷 `--resume` 或短卡顿期间发多行消息后草稿滞留输入框并多出 `\n\n`，30 s 后报 `NATIVE_RECEIPT_TIMEOUT`：`native/input-delivery.ts#submitPaste` 之前首次 Enter 200 ms 后即补发第二个 Enter，在 CLI 尚未读走前一个 `\r` 时两个 `\r` 在 PTY 内核缓冲合并为 `\r\r`，`cursor-agent` 把多字符 `\r\r`（以及 < 35 ms 连续输入）当作插入换行而非提交，把 6 行草稿顶滚出前几行；`native/screen.ts#tailRows` 跳过末尾空行后 `barLines` 缩至不足 6 行，`submitPaste` 误把 `canSubmitDraft === false` 当成已提交直接返回。现高频 200 ms 仅只读复查、补发 Enter 冷却 2 s，跳过无页脚的瞬态重绘帧，且仅在明确观测到离 `idle`/进托盘/空输入框时结束等待；对尾换行顶滚后的后缀（含短分段与图片附件）由 `cli-adapter.ts#cursorComposerHoldsSubmittedDraft` 识别并继续补发。
- 在终端手动补按回车发出陈年或重启后遗留的 `uncertain` 消息时，时间线已画出重复气泡与 Think、底部却仍卡在「等待上条消息结束 / 强制结束」直到首个 `store.db` checkpoint 落盘：`backend/live-receipts.ts#CursorLiveReceipts` 之前靠内存 `expected` Map + 10 分钟 TTL 登记，重启后 `expectExitedReceipts` 又只认 `stage === 'runtime_exit'` 漏掉了 `confirmation`。现改为无状态数据驱动对账：`live.watch`、`open`/`send`/`observe`、`checkInputRelease` 以及 `backend/transcript-source.ts#CursorTranscriptSource.read`（先于服务车道画实时草稿）统一调用 `receipts.reconcile`，对所有未绑定 `nativeMessageId` 的非 steer 活跃/未确认 Run 按 `samePromptText` 认领回执，不限 `stage`、不过期、重启后天然生效。
