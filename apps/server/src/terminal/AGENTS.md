---
module: server.terminal
verify:
  - npx vitest run apps/server/src/terminal
---

## 职责

Riffet 终端单宿主管理：通过自研静态单二进制宿主 `riffet-mux`（每终端一个 `setsid` 进程 + `libghostty-vt`，设计见 `docs/RIFFET-MUX.md`）创建与回收终端、经二进制 RPC 读原始字节、给每个查看者种一次完整状态再转发输出、接收输入/尺寸/外观，以及向 Agent 驱动提供原子物理屏幕帧与事件驱动 `watch_surface` 推送。P4 已完成 `tmux` 全面退场，运行时不再依赖外部 `tmux`。

## 入口

- `service.ts#TerminalService`：所有终端操作；经 `MuxTerminalHost` 委派至 `MuxHost`，并经 `TerminalLock` 统一并发互斥与画面代次，Agent CLI、shell 与预热终端共用。
- `terminal-host.ts#TerminalHost` / `MuxTerminalHost`：面向 `TerminalService` 的终端宿主契约，封装创建、尺寸、键鼠/粘贴写入、文本捕获、诊断、滚动条区间与进程元数据操作。
- `terminal-lock.ts#TerminalLock`：单终端并发锁与画面写代次管理器，收拢 `interaction` / `external` 互斥锁、等待队列及 `surfaceMutations` 计数，变更完成时自动推进 `surfaceGeneration`。
- `mux-bin.ts#muxExecutable` / `preferredTerminalHost` / `probeTerminalHostSummary`：`riffet-mux` 二进制解析（经 `apps/server/src/exec.ts` worker 探测版本、源码仓过期检测）与启动/诊断摘要。
- `mux-client.ts#MuxSessionClient` / `mux-host.ts#MuxHost`：每终端单连接二进制帧 RPC 客户端、原生零二次解析 `MuxCellGrid` 与宿主操作实现。
- `mux-surface.ts` 解析宿主的屏幕数据，`surface-watch.ts#SurfaceWatchHub` 管理引用计数化 `watch_surface` 订阅与热缓存注入，`stream-output.ts` 处理终端输出、订阅者通知和发送积压。
- `query-stripper.ts#QueryStripper`：仅对未升至 `protocol=5` 的旧客户端（`protocol=3/4`）在 `stream.ts` 出口剥离白名单终端查询序列，防止与宿主 `OPT_WRITE_PTY` 形成双重应答。
- `key-names.ts#parseTerminalKey`：强类型终端键名枚举（覆盖 `Enter`/`BTab`/`S-Tab`/`C-*`/`M-*` 等），同时兼容外部 `string[]` 接口。
- `wire.ts#encodeSnapshotFrame`：`protocol=4/5` 二进制帧编解码（输出、raw deflate 大快照压缩、原始输入、应用层心跳）。
- `shell-integration.ts#prepareShellLaunch`：zsh/bash/fish 的非侵入式 OSC 133/7 注入（脚本留在私有 `stateDir`，不改 `$HOME`）。
- `orphans.ts#listRiffetMuxDaemons` / `sweepOrphanMuxDaemons`：`riffet-mux` 孤儿宿主的归属巡检与回收，规则见 `docs/guide/performance.md` §3.10。

## 不变量

- `protocol >= 3` 的积压上限是 `service.ts#MAX_UNACKED_CHARS` 加上该 viewer 最近一次快照的长度。不加快照长度，大回看的种状态本身就会超限，下一条输出又触发重新种状态，形成循环。
- 启动命令参数按 UTF-8 字节量受 `launch-args.ts#LAUNCH_ARG_MAX_BYTES` 约束，不含 NUL 字节，换行安全（`riffet-mux` 直接 `execve`，不经由 shell）；派发器用 `launch-args.ts#launchArgAccepted` 判断能否作为参数，超限改走粘贴。
- 没有 viewer 的 CLI 按 140×40 渲染，对话框和 diff 才不会被裁剪或过度折行；有 viewer 后延迟恢复（`stream.ts#restoreBackgroundSize`）。
- 多个轮询方共享一次 120 ms 内的画面读取，任何写入或输出提前作废（`service.ts#SCREEN_CACHE_MS`）。要读最新画面传 `fresh`。
- 所有外部命令走 `apps/server/src/exec.ts` 的 worker，不在主线程 `execFile`。
- 终端的 CLI 启动失败时，在 `ack_destroy` 销毁保留的退出宿主前读它最后的行，用驱动的 `TerminalBehaviour` 判断，已显示就绪的不算失败启动（`stream.ts#finishExit`）。
- `subscribe` 必须使用 `mux-client.ts` 的同步线序回调 `onWireResolve`：在 `RES_BYTES(seq = N)` 帧边界处先排空 `<= N` 输出再发送快照解除 `seeding`，不能等异步 `Promise.then`，否则紧随其后的 `EVT_OUTPUT(seq = N + 1)` 会在 `seeding` 仍为 `true` 时被静默丢弃。
- 宿主支持 `preserve_output_on_seed` 时，加入或积压的查看者单独接收快照，其他查看者继续收增量。旧宿主会丢弃合并中的输出，`sync_paced` 仍须一起恢复。共享连接发生 `output_lagged` 时所有查看者都要恢复。
- 无 viewer 暂停字节推流（`muxSubscribed === false`）且无 `watchSurface` 订阅时，`SurfaceFrameCache` 必须跳过基于 Node 冻结计数的缓存命中并直接采用宿主返回的权威 `outputRevision` / `quietMs`，同时 `attach` 事件回调必须带 `!runtime` 守卫防止握手期间早到事件污染状态。
- 创建终端前必须清理外层继承的 `TMUX`、`TMUX_PANE` 与宿主终端外观变量（`COLORFGBG`、`TERM_PROGRAM`、`TERM_PROGRAM_VERSION`、`TERM_SESSION_ID`）；`protocol <= 4` viewer 的 `QueryStripper` 只在写入快照前 `reset()`，喂入快照后不得立即清空状态，以保留快照末尾可能跨界的半截查询序列。
- `crates/riffet-mux` 的所有 `libghostty-vt` FFI 分配接口类型签名强制要求 `&'static GhosttyAllocator`（经 `crates/riffet-mux/src/allocator.rs` 转发至 Rust 全局分配器），严禁传 `null` 回落至 Zig `SmpAllocator`；`scripts/build-libghostty-vt.sh` 对本机与交叉编译产物均强制拦截 `libghostty-vt.a` 导出任意 libc 分配器/VM 符号。

## 外部行为

- Bash 启动文件里执行 `exec zsh` 会跳过命令标记。缺少 OSC 133 时，`inspectProcesses` 结合完整进程树、前台进程组（旧宿主用前台程序名）和终端模式判断空闲，仅返回给本次查询。

- `terminal-lock.ts#TerminalLock` 持有本机交互锁期间，支持 `input_lease` 的 Mux 在同一连接独占输入，写完 PTY 才回 `writeComplete`。其他连接按键被拒绝，不缓冲。部分写入后断开会隔离该终端输入，需重启该终端。
- 画面和字节流报告同一 `outputRevision` 时只推进一次。旧连接退出探测返回后检查是否已有新连接接管。仅控制权换手也会改变 epoch，此时仍要恢复连接或结算退出。后台尺寸恢复要等独占结束再确认无人查看。
- Web 打开时先接收状态与退出通知，再按认领后的尺寸接收快照。独占操作进行中可先只读。重连沿用 clientId，换新 epoch，旧连接关闭不会释放新租约。
- Agent 终端（`isAgentTerminal`）不透传查看者的 DECSET `?1004` 失焦报告（`ESC[O`），避免无头 TUI 撤掉软件光标卡死读屏；在重新附着或释放控制权且 `?1004` 开启时由宿主补发 `ESC[I]` 归位焦点。普通 `shell`/`login` 终端照常透传焦点报告。

- Shell 的端口和 OOM 计数只在 attach、命令边界和前台命令变化后采样。信号只发给同一已核验进程树中的已绑定后代。OSC 通知和长命令提醒进入收件箱。
- 快照与录制留在终端所属服务器的私有数据目录。快照导出要求 mux 支持密码输入复查，录制屏蔽密码输入期间的输出并从录制开始时记录。
- 直接子进程由 `riffet-mux` 宿主独占回收。强停期限内未收到 waitpid 退出结果时返回 `MUX_EXIT_UNCONFIRMED`，保留 socket 等待 SIGCHLD。客户端在同一连接核实退出后发 `ack_destroy`，只有持锁的宿主能删除 socket 和锁文件；Linux 下带 `--cgroup-root` 启动的宿主在最终收尾时排空并清理 cgroup 叶子。
- `orphans.ts` 在共享进程快照里筛选孤儿候选，再核验实例的 argv 与原服务器锁持有者。孤儿回收只对能绑定到目标的实例发信号，读取不完整时保留。
- Agent 和登录终端的 `paneTitle` 去掉盲文转圈前缀后只发给这个终端的查看者。Shell 标题去重，按 `TERMINAL_BUDGET.shellTitleWriteMs` 合并入库。
- `secretEnv` 通过受 UID 校验的私有 Unix socket 在 `create` 帧内传入，宿主子进程环境仅由请求构造，绝不继承宿主机环境或写入 argv；创建前按 `appearance` 明暗设置 `COLORFGBG`（深色 `15;0`、浅色 `0;15`），与宿主提供的 OSC 10/11 应答保持一致。
- 外部输入是 `riffet-mux` 二进制 RPC 以及 WebSocket 客户端的 `protocol=3/4/5` 帧（`apps/server/src/routes/terminals.ts`，已移除旧版 `protocol=1/2`、`GET /api/terminals/:id/history` 与 `cells-v1`）。
- `pasteToTerminal` 在写入前剥离正文里真正的 `\x1b[200~` / `\x1b[201~` 控制序列，宿主通过 `ghostty_terminal_paste` 原子包装写入（支持可选 `requireBracketedPaste` 与 `expectSurfaceEpoch` 守卫）。
- `pane-inspection.ts#inspectPane` 从宿主取得存活的 pane PID 和启动标记，在共享进程快照中限定后代，按进程实例核验 argv 和项目工作目录。结果返回前再次确认会话绑定与终端 epoch，查不全返回 `undefined`。
- 各 Agent 的启动失败文案与就绪判断由驱动给出（`service.ts#TerminalBehaviourSource`），本模块不认识具体 Agent。

## 排障

- 缩窄 zsh 后提示符重复，先对照 mux 的 `capture`。ZLE 重绘时不运行 precmd，主提示符和续行提示符各用 OSC 133 A 的 `redraw=1` 标记起点。反复重画不能增加待执行命令数。
- 插件误报终端归属错误时，先查 OS 的 argv 和工作目录查验。`pane-inspection.ts#inspectPane` 对查验失败返回 `undefined`；只有完整查验后没有匹配进程才返回空数组。
- 强制结束会话时，`service.ts#TerminalService.stop` 接收停止请求核对过的终端 epoch。租约已经换手时保留当前 pane，回收进程组出现错误时将错误返回给会话调度器。
- 终端没有出现在工作台列表时，先查 `GET /api/terminals/:id` 的状态。列表只取运行和分离的终端，已退出记录仍可按 id 读取。
- 终端创建报 `MUX_UNAVAILABLE`：先跑 `riffet doctor` 核查 `riffet-mux` 二进制路径与平台匹配；源码仓开发可运行 `pnpm build:mux`。
- 重连后历史重复或错位：检查 `stream.ts#sendSnapshot` 的 `sequence`、`streamId` 与客户端 ack，再看是否触发了 `MAX_UNACKED_CHARS` 重新种状态。
- 孤儿宿主或残留终端：`orphans.ts#listRiffetMuxDaemons`，回收日志 `reaped stray terminal sessions`、`ended unreachable riffet-mux daemons`（无 scope，按文本过滤 `riffet logs`）。
- 终端状态在 `terminals` 表（`apps/server/src/store.ts`），`epoch` 在退出与被预热认领时递增。
- 已就绪的 CLI 正常退出却被标为启动失败：检查 `stream.ts#detectStartupError`，判定启动失败前必须先读保留宿主屏幕检查 `behaviour.ready`，不能单凭增量流文本命中 `startupError` 就短路跳过。
- `riffet-mux` 进程真实 RSS 显著高于 `memoryUsageBytes`（VT 页面占用）或持续上涨：先用 `riffet doctor`、`riffet-mux inspect --socket <sock>`（同时看 `processRssBytes`/`vtHeapBytes`/`buildHash`）或 `scripts/riffet-restart.sh --check` 确认是否仍有旧版持久守护进程未重建；新构建通过 `crates/riffet-mux/src/allocator.rs` 统一走 Rust 全局分配器，规避 Zig `SmpAllocator` 在多核单线程场景下的相位锁定 slab 泵泄漏，并由 `integration_steady_state_rss_and_vt_heap_stay_bounded` 门禁守护。
