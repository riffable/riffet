---
module: server.terminal
verify:
  - npx vitest run apps/server/src/terminal
---

## 职责

Riffet 终端双宿主管理：优先经自研静态单二进制宿主 `riffet-mux`（每终端一个 `setsid` 进程 + `libghostty-vt`，设计见 `docs/RIFFET-MUX.md`），并保留对存量私有 tmux 服务器的兼容路由。负责创建与回收终端、经二进制 RPC 或 `tmux -C` 读原始字节、给每个查看者种一次完整状态再转发输出、接收输入/尺寸/外观，以及向 Agent 驱动提供原子物理屏幕帧。

## 入口

- `service.ts#TerminalService`：所有终端操作；经 `TerminalHost` 适配器分发至 `MuxTerminalHost` 或 `TmuxTerminalHost`，并经 `TerminalLock` 统一并发互斥与画面代次，Agent CLI、shell 与预热终端共用。
- `terminal-host.ts#TerminalHost`：`tmux` 与 `riffet-mux` 的统一宿主边界（`TmuxTerminalHost` / `MuxTerminalHost`），封装创建、尺寸、键鼠/粘贴写入、文本捕获、诊断、历史与进程元数据操作。
- `terminal-lock.ts#TerminalLock`：单终端并发锁与画面写代次管理器，收拢 `interaction` / `external` 互斥锁、等待队列及 `surfaceMutations` 计数，变更完成时自动推进 `surfaceGeneration`。
- `mux-bin.ts#muxExecutable` / `preferredTerminalHost` / `probeTerminalHostSummary`：`riffet-mux` 二进制解析（经 `apps/server/src/exec.ts` worker 探测版本、源码仓过期检测）、默认宿主选择与启动/诊断摘要。
- `mux-client.ts#MuxSessionClient` / `mux-host.ts#MuxHost`：每终端单连接二进制帧 RPC 客户端、原生零二次解析 `MuxCellGrid` 与宿主操作实现。
- `mux-surface.ts` 解析宿主的屏幕数据，`stream-output.ts` 处理终端输出、订阅者通知和发送积压。
- `query-stripper.ts#QueryStripper`：仅对未升至 `protocol=5` 的旧客户端在 `stream.ts` 出口剥离白名单终端查询序列，防止与宿主 `OPT_WRITE_PTY` 形成双重应答。
- `key-names.ts#parseTerminalKey`：强类型终端键名枚举（覆盖 `Enter`/`BTab`/`S-Tab`/`C-*`/`M-*` 等），同时兼容外部 `string[]` 接口。
- `control.ts#ControlClient`：存量 tmux 会话的 `tmux -C` 连接，命令回复与 `%output` 严格有序。
- `seed.ts#seedCommands`：tmux 路径的快照生成与拼装；`mux` 路径由宿主原生按屏幕/行范围只读导出并附带半序列 `continuation`。
- `wire.ts#encodeSnapshotFrame`：`protocol=4/5` 二进制帧编解码（输出、raw deflate 大快照压缩、原始输入、应用层心跳）。
- `shell-integration.ts#prepareShellLaunch`：zsh/bash/fish 的非侵入式 OSC 133/7 注入（脚本留在私有 `stateDir`，不改 `$HOME`）。
- `orphans.ts#claimTmuxServerCommands` / `sweepOrphanMuxDaemons`：tmux 服务器与 `riffet-mux` 孤儿宿主的归属标记与回收，规则见 `docs/guide/performance.md` §3.10。

## 不变量

- 快照与流的边界必须精确，否则历史重复或丢行：种状态的命令与 `%output` 在同一条有序流里（`seed.ts#seedLine`），回复对齐靠带随机 token 的 `display-message`，不依赖 `%begin` 的 flags。设计取舍见 docs/TERMINAL.md §9。
- control 客户端必须持续读 stdout。它不读，tmux 就停止读 pane，CLI 会卡在自己的写上（`control.ts#ControlClient`）。
- `window-size manual` 设在窗口上，不用 `-g`：tmux 3.6b 在全局设置下创建第二个会话时服务器会直接退出（docs/TERMINAL.md §9）。最低 tmux 版本见 `control.ts#TMUX_MIN_VERSION`，没有旧的 attach 路径。
- `protocol >= 3` 的积压上限是 `service.ts#MAX_UNACKED_CHARS` 加上该 viewer 最近一次快照的长度。不加快照长度，大回看的种状态本身就会超限，下一条输出又触发重新种状态，形成循环。
- 种状态按行以 `ESC[0m` 收尾并重述延续的样式（`seed.ts#assembleSeed`）；bracketed paste 与光标形状 tmux 没有格式变量，来自原始流（`protocol-state.ts#OuterTerminalState`）。
- 启动命令的整条 `new-session` 经一条不超过 16 KiB 的 tmux 消息发送，参数按 UTF-8 字节量并留余量；换行安全，以 `;` 结尾的参数必须转义（`launch-args.ts#tmuxArgument`）。派发器用同一规则（`launch-args.ts#launchArgAccepted`）判断能否作为参数，不能的改为粘贴。
- 没有 viewer 的 CLI 按 100x40 渲染，对话框才不会被裁剪；有 viewer 后延迟恢复（`stream.ts#restoreBackgroundSize`）。
- 多个轮询方共享一次 120 ms 内的 `capture-pane`，任何写入或输出提前作废（`service.ts#SCREEN_CACHE_MS`）。要读最新画面传 `fresh`。
- 所有外部命令走 `apps/server/src/exec.ts` 的 worker，不在主线程 `execFile`；主线程 spawn 曾造成 0.8 至 3.5 s 的事件循环阻塞，使投递证据「迟到」变成「没看到」。
- 终端的 CLI 启动失败时，在销毁保留的 pane 前读它最后的行，用驱动的 `TerminalBehaviour` 判断，pane 已显示就绪的不算失败启动（`stream.ts#finishExit`）。
- `mux` 路径的 `subscribe` 必须使用 `mux-client.ts` 的同步线序回调 `onWireResolve`：在 `RES_BYTES(seq = N)` 帧边界处先排空 `<= N` 输出再发送快照解除 `seeding`，不能等异步 `Promise.then` 否则紧随其后的 `EVT_OUTPUT(seq = N + 1)` 会在 `seeding` 仍为 `true` 时被静默丢弃。
- `mux` 路径在无 viewer 暂停字节推流（`muxSubscribed === false`）时，`SurfaceFrameCache` 必须跳过基于 Node 冻结计数的缓存命中并直接采用宿主返回的权威 `outputRevision` / `quietMs`，同时 `attachMux` 事件回调必须带 `!runtime` 守卫防止握手期间早到事件污染状态。
- `mux` 创建终端前必须清理外层继承的 `TMUX` 与 `TMUX_PANE` 环境变量；`protocol <= 4` viewer 的 `QueryStripper` 只在写入快照前 `reset()`，喂入快照后不得立即清空状态，以保留快照末尾可能跨界的半截查询序列。
- `crates/riffet-mux` 的所有 `libghostty-vt` FFI 分配接口类型签名强制要求 `&'static GhosttyAllocator`（经 `crates/riffet-mux/src/allocator.rs` 转发至 Rust 全局分配器），严禁传 `null` 回落至 Zig `SmpAllocator`；`scripts/build-libghostty-vt.sh` 对本机与交叉编译产物均强制拦截 `libghostty-vt.a` 导出任意 libc 分配器/VM 符号。

## 外部行为

- Mux 的直接子进程由宿主独占回收。强停期限内未收到 waitpid 退出结果时返回 `MUX_EXIT_UNCONFIRMED`，保留 socket 等待 SIGCHLD。客户端在同一连接核实退出后发 `ack_destroy`，只有持锁的宿主能删除 socket 和锁文件。旧宿主可能在超时后报告 SIGKILL，保留重连入口直到保留期结束。
- `orphans.ts` 在共享进程快照里筛选孤儿候选，再核验实例的 argv 和原服务器持有者。强停和孤儿回收只对能绑定到目标的实例发信号，读取不完整时保留。

- Agent 和登录终端的 `paneTitle` 去掉盲文转圈前缀后只发给这个终端的查看者。Shell 标题去重，按 `TERMINAL_BUDGET.shellTitleWriteMs` 合并入库。
- `secretEnv` 从 tmux 客户端传给目标会话。目标客户端用 `-N`，只有清理过凭据的客户端能启动 tmux 服务并执行启动配置。创建会话前也清理旧 tmux 服务全局环境中的同名变量。
- 创建终端前从 tmux 全局环境清理宿主终端泄漏变量（`COLORFGBG`、`TERM_PROGRAM`、`TERM_PROGRAM_VERSION`、`TERM_SESSION_ID`），并按 `appearance` 明暗为会话写入对应的 `COLORFGBG`（深色 `15;0`、浅色 `0;15`，未指定则清除），与 `window-style` 提供的 OSC 10/11 保持一致。
- 外部输入是 `riffet-mux` 二进制 RPC、`tmux`（至少 3.2）的 control 流与 `capture-pane`/`list-panes` 输出，以及 WebSocket 客户端的 `protocol` 1 至 5 帧（`apps/server/src/routes/terminals.ts`）。
- 录制：移动端 VT 引擎的 tmux 流录制由 `scripts/record-terminal-fixtures.ts` 生成，位于 `apps/mobile/terminal/fixtures/tmux/`，与本模块用同一套 tmux 环境。服务端没有独立的录制回放，`history.test.ts` 对拍 tmux 的网格。
- `load-buffer` 超时或暂时无法创建进程时，重试一次同名私有缓冲区的写入。写入 pane 前复核交互锁，失败时清理缓冲区。`pasteToTerminal` 在写入前剥离正文里真正的 `\x1b[200~` / `\x1b[201~` 控制序列，防止 `tmux paste-buffer -p` 原样透传截断 bracketed paste。
- `pane-inspection.ts#inspectPane` 从宿主取得存活的 pane PID 和启动标记，在共享进程快照中限定后代，按进程实例核验 argv 和项目工作目录。结果返回前再次确认会话绑定与终端 epoch，查不全返回 `undefined`。
- 各 Agent 的启动失败文案与就绪判断由驱动给出（`service.ts#TerminalBehaviourSource`），本模块不认识具体 Agent。

## 排障

- 插件误报终端归属错误时，先查 OS 的 argv 和工作目录查验。`pane-inspection.ts#inspectPane` 对查验失败返回 `undefined`；只有完整查验后没有匹配进程才返回空数组。lsof 超时曾被当作没有匹配，导致忙时的 Antigravity 投递在写入前失败。

- 强制结束会话时，`service.ts#TerminalService.stop` 接收停止请求核对过的终端 epoch。租约已经换手时保留当前 pane，回收进程组出现错误时将错误返回给会话调度器。
  tmux 强停等待原进程退出或 PID 被复用，查不全时返回未确认。

- 终端没有出现在工作台列表时，先查 `GET /api/terminals/:id` 的状态。列表只取运行和分离的终端，已退出记录仍可按 id 读取。
- 终端创建报 `TMUX_COMMAND_FAILED` 或 `TMUX_TOO_OLD`：先看 `terminal-host.ts#TmuxTerminalHost`（`assertVersion`）的版本校验，缺任务目录会先报目录不存在，再看 tmux。
- 重连后历史重复或错位：检查 `stream.ts#sendSnapshot` 的 `sequence`、`streamId` 与客户端 ack，再看是否触发了 `MAX_UNACKED_CHARS` 重新种状态。
- 孤儿 tmux 服务器或残留终端：`orphans.ts#listRiffetTmuxServers`，回收日志 `reaped stray terminal sessions`、`ended unreachable tmux servers`（无 scope，按文本过滤 `riffet logs`）。
- Codex 终端被报连接冲突：端点验证先看启动记录与 `service.ts#inspectPane` 的共享 `list-panes -a`，进程扫描只是回退；未验证只读为重连，只有证明用了别的 app-server 才是冲突。
- 终端状态在 `terminals` 表（`apps/server/src/store.ts`），`epoch` 在退出与被预热认领时递增。
- 已就绪的 CLI 正常退出却被标为启动失败：检查 `stream.ts#detectStartupError`。`tmux -C` 异步附着或重连后，`source.output` 只含附着之后的增量输出，`source.agentReady` 可能仍为 `false`；判定启动失败前必须先读保留 pane 检查 `behaviour.ready`，不能单凭增量流文本命中 `startupError` 就短路跳过。
- CLI 已退出但会话一直显示启动中时，检查 `stream.ts#attach`。`pane-died` 只会分离当时已附着的客户端。控制连接就绪后要通过同一条连接再查一次 pane，补上附着前漏掉的退出。
- `riffet-mux` 进程真实 RSS 显著高于 `memoryUsageBytes`（VT 页面占用）或持续上涨：先用 `riffet doctor`、`riffet-mux inspect --socket <sock>`（同时看 `processRssBytes`/`vtHeapBytes`/`buildHash`）或 `scripts/riffet-restart.sh --check` 确认是否仍有旧版持久守护进程未重建；新构建通过 `crates/riffet-mux/src/allocator.rs` 统一走 Rust 全局分配器，规避 Zig `SmpAllocator` 在多核单线程场景下的相位锁定 slab 泵泄漏，并由 `integration_steady_state_rss_and_vt_heap_stay_bounded` 门禁守护。
