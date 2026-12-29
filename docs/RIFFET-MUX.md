# `riffet-mux`：独立无头终端宿主架构方案

日期：2026-12-10（P4 退场完成：2026-12-13）。状态：P0–P4 已全部落地，包含本机与 CI 的编译、测试、签名与 RSS 校验、`riffet-mux` 单宿主、原生读屏与事件推送、全端 `protocol=5` 与监控诊断对齐，以及 P4 移除 `tmux` 运行时、旧版 `protocol=1/2`、`GET /api/terminals/:id/history` 与 `cells-v1`。

本文承接 [TERMINAL.md](TERMINAL.md)、[TERMINAL-SOTA.md](TERMINAL-SOTA.md)、[TUI-SURFACE.md](TUI-SURFACE.md) 与 [CLAUDE-GLASSPANE.md](CLAUDE-GLASSPANE.md)，面向服务端 `apps/server/src/terminal/`、内置及插件 Agent 驱动、Web/macOS/iOS/Android 客户端以及 npm 与 macOS 分发链路。

> P0 本机实测摘要（macOS arm64，`libghostty-vt 1.0.2` `ReleaseSafe` 静态链接）：单二进制 `1.63 MiB`（零非系统 dylib，ad-hoc 签名通过）；空宿主私有内存 `footprint` `1.61 MiB`，带 80×24 活 PTY + VT 宿主 `3.23 MiB`（每宿主固定 `8` FD）；50 个并发空闲宿主总 `footprint` `162.14 MiB`（均值 `3.24 MiB`、400 FD）；`yes` `138.7 MiB/s` 洪峰下另一终端 `Ctrl+C` 中位数 `0.32 ms`、本终端 `0.28 ms`；真实 `tmux 3.6b` 对比测试、Claude/Cursor/Antigravity/Grok 四个 TUI 读屏器端到端测试及本机真实 `claude 2.1.332` Mock E2E 全部通过。

## 0. 结论与四项硬决策

目标是用 Riffet 自有的静态单二进制终端宿主 `riffet-mux` 取代外部 `tmux >= 3.2` 依赖：用户侧零外部系统依赖、零安装摩擦，同时把终端层从“迁就 tmux 文本协议的胶水层”升级为面向 AI Agent 与多端查看者设计的确定性基础设施。

| 决策项 | 定稿方案 | 依据与验收标准 |
| --- | --- | --- |
| 进程模型 | **每终端一个独立宿主进程**（`setsid` 脱离，1 terminal = 1 `riffet-mux` + 1 Unix socket） | VT 解析面对不可信的程序输出，单终端隔离保证单次崩溃不连坐同机全部 CLI 与活跃回合；升级零协调（新终端用新二进制，旧终端自然跑到结束）；OS 内核隔离刷屏公平性；内存精确归属每个会话。P0 验收标准：空宿主私有内存（不含 VT 页）≤ 3 MiB 则拍板，> 8 MiB 则退回每 `stateDir` 多代共存单 daemon；3–8 MiB 看变异语料 fuzz 稳定性。 |
| 外层实现 | **Rust（单线程 `poll` 循环，不引 `tokio`）+ 静态链接 `libghostty-vt 1.0.x` 稳定 C ABI** | 单终端宿主无共享锁竞争，去掉 `tokio` 可压低固定 RSS、二进制体积和依赖树；`vt-1.0.2` 稳定 C ABI 已覆盖核心能力，仅需 1 个极薄的只读屏幕导出补丁（同步提上游 PR）；进程管理、IPC 与未来 Windows ConPTY 独立于 Ghostty 内部表示。 |
| VT 内核 | **锁定官方验签 `libghostty-vt` `vt-1.0.2` 离线源码包与依赖包**（MIT，依赖 `uucode` 含 `Unicode-3.0`，Grapheme 18.0.0） | 1.0 起 ABI 稳定；构建启用安全检查（越界时中止当前单宿主而非写坏内存）；显式设置字节+行数双回看上限（规避默认 10,000 字节上限）；从首字节启用 `CONTINUATION_MAX_BYTES`。 |
| V1 范围 | **仅实现 PTY 宿主；`pipe` 模式不进本 RFC**（协议预留扩展字段） | 结构化流式驱动尚未定稿（当前控制面与读屏边界见 [CLAUDE-GLASSPANE.md](CLAUDE-GLASSPANE.md) 与 [TUI-SURFACE.md](TUI-SURFACE.md)）；`pipe` 要求持久有序日志与阻塞背压（不可丢权限请求），与 PTY 慢查看者丢输出后 reseed 语义相反，另立 RFC；Windows ConPTY 排在 P4 之后。 |

## 1. 目标、标准化边界与对 Glasspane 的演进空间

### 1.1 能标准化的两层
1. **标准虚拟终端环境**：全球所有机器上的 CLI 运行在同一版本的 `libghostty-vt`、相同的三端能力交集档案、相同的 `100×40` 后台标准尺寸与同步帧边界下。消除因宿主 `tmux` 版本（3.2–3.6b）、环境变量泄漏、宽字符表差异和半帧捕获引入的环境噪声；同一录制流在任意机器上产出逐格一致的 `CellGrid`。
2. **版本化的传感器与执行器契约**：向上层内置驱动与插件提供与具体 CLI 无关的标准原语（执行器：`sendKeys`、`paste`、`input`、`resize`、`setAppearance`；传感器：`SurfaceFrame`、`readText`、`OSC 133/7/8/9;4` 事件）。横向隔离各家 CLI 适配；纵向支持新旧 CLI 版本并存——旧版 CLI 沿用已验证 `cliVersions` 规则照常全自动运行，新版 CLI 发生 UI 漂移时触发 L1–L4 分级降级（标 `unknown` 交由用户接管），`riffet-mux` 仍保住进程存活与完整交互终端，只需按确定性漂移帧增量更新上层 `TuiSurfaceProfile`。

### 1.2 对 Glasspane 与会话系统的具体增益与边界
- **消除半帧撕裂与盲轮询**：`riffet-mux` 原生感知 `DECSET 2026`（`?2026h/l`）同步帧闭合与 `ghostty_render_state` 脏行，可由“在完整帧落定后推送变更”逐步取代 `apps/server/src/backends/claude/screen-watch.ts` 的 750 ms 与 `composer.ts` 的 60 ms 盲轮询。
- **确定性几何与软换行**：原生单元格宽度、Grapheme 簇与软换行标志直接透出，减少 `packages/plugin-api/src/kit/surface-grid.ts` 的二次 ANSI 解码与 `composer.ts#wrappedDraftPrefix` 的启发式折行反推。
- **跨重启不断档的连续观测**：`outputRevision`、单调时钟 `quietMs` 与模式状态常驻宿主进程，`riffet serve` 重启接管后保持 `continuous` 观测窗口，不再退化为 `gap`/`detached` 并重新等待 2–30 s 静默收敛。
- **不可跨越的边界**：`riffet-mux` 改善的是物理层保真与延迟，不改变纯 TUI CLI 缺乏强类型控制协议的本质。写入栅栏（GP-4）、具名结算（GP-5）、`uncertain` 投递恢复及随厂商 UI 改版维护 `TuiSurfaceProfile` 仍不可省略；协议成熟时仍可如 [CLAUDE-GLASSPANE.md](CLAUDE-GLASSPANE.md) §6.2 第 4 条所述替换控制面，与本层互补。

## 2. 宿主进程模型与生命周期

### 2.1 拓扑、寻址与权限
- 每个终端由 Node 拉起一个独立 `riffet-mux` 子进程并 `setsid` 脱离会话与进程组，保证 `riffet serve` 重启、升级或崩溃时终端及其子进程存活（`survivesRestart`）。
- 监听 `<socketDir>/<terminalId>.sock`：
  - `<socketDir>` 权限 `0700`；沿用短路径保护逻辑（`apps/server/src/terminal/service.ts`），**计算 Unix socket 路径长度上限时必须包含 `/<terminalId>.sock` 文件名本身**（默认可用 `cw-<20 hex>.sock` 控制在 26 字节以内）。
  - 宿主在 `accept` 后经共享库 [crates/riffet-proc-core](../crates/riffet-proc-core/src/lib.rs) 的 `verify_peer_uid`（封装 `SO_PEERCRED` / `getpeereid`）校验对端 UID 与自身一致，拒绝其他用户连接。
- 宿主进程命令行显式携带 `--state-dir <dir> --terminal-id <id>`（不含任何 `secretEnv` 或启动参数），便于 `ps` 孤儿巡检与临时实例清理（替代 `apps/server/src/terminal/orphans.ts` 对 `tmux` 命令行标记的解析）；Linux 下可额外通过 `--cgroup-root <dir>`（对应服务端 `RIFFET_TERMINAL_CGROUP_ROOT`）复用 [crates/riffet-proc-core/src/cgroup.rs](../crates/riffet-proc-core/src/cgroup.rs) 的 cgroup v2 `Scope` 为终端子进程建立独占叶子范围。
- **单所有者唯一性**：每个 `terminalId` 对应唯一 socket 路径与锁文件，防止并发创建双宿主；`create` 支持按 `terminalId` 幂等重连。

### 2.2 子进程托管、退出保留与内存预算
- 宿主在单线程 `poll(2)` 循环内同步驱动四类 fd：监听 socket、活跃客户端连接、PTY master fd、信号/退出管道（`signalfd` / self-pipe）。
- **非阻塞 PTY 写队列**：所有写入 PTY master 的字节（用户输入、粘贴、按键、宿主查询应答）进入同一条有序非阻塞队列，通过 `POLLOUT` 排空；绝不在 `write(master)` 上阻塞读循环，也不丢弃大段粘贴的头部字节。
- **退出保留（等价 `remain-on-exit`）**：子进程退出时，宿主先读尽 PTY master 剩余字节（含错误输出尾部）并喂入 VT，记录 `exitCode` 与 `signal`，向已连接客户端推送最终状态与 `exit` 事件，并继续保留终态画面与退出码直至 Node 调用 `ackDestroy`（供 `detectStartupError` 读最后 500 行与最终 seed）或超过保留 TTL 后自退出。
- **彻底结束**：`kill` 请求由宿主按目标进程组 `killpg(pgid, SIGTERM)` 升级 `SIGKILL` 执行，核对子进程退出后回报结果。
- **独立环境**：子进程环境严格只由 `create` 请求传入的 `env` 与 `secretEnv` 构造，绝不继承宿主自身环境、不经由全局表共享、`secretEnv` 不落盘不进 argv 与诊断。
- **回看内存上限**：`libghostty-vt` 默认 `SCROLLBACK_MAX_BYTES` 仅为 `10_000` 字节，必须同时显式设置 `SCROLLBACK_MAX_BYTES` 与 `SCROLLBACK_MAX_LINES`，按 **Agent 终端** 与 **普通 Shell 终端** 分档收口进 `packages/contracts/src/budgets.ts`（桌面端 `TERMINAL_KEPT_ROWS` 仍为 10,000 行、移动端 3,000 行）。

### 2.3 升级、共存与单 daemon 备选线
- **每终端一进程下升级天然无阻塞**：`riffet` 升级后，新创建的终端直接拉起新版 `riffet-mux` 二进制，存量终端继续运行旧版 `riffet-mux` 直至退出；Node 通过握手 `protocolVersion` 兼容旧宿主。
- **双宿主过渡**：存量 `tmux` 会话无法热迁，在 `TerminalInfo` 中持久化宿主类型（`host?: 'tmux' | 'mux'`，缺省按 `'tmux'` 处理），通过 `TerminalService` 内部的宿主接口同时路由两类终端，直至存量 `tmux` 自然排空。
- **P0 客观决策线**：
  - 空宿主私有常驻内存（不含 VT 页）≤ 3 MiB → 确定每终端一进程；
  - 超过 8 MiB → 切换为每 `stateDir` 多代共存单 daemon（`stateDir` 锁仅选举“接收新建”的一代，每代独立 socket，旧终端路由回原代，旧代清空自退）；
  - 介于 3–8 MiB 之间 → 用录制流加变异语料 fuzz VT 内核，出现任何异常中止则坚定保留每终端一进程以隔离故障域。

## 3. VT 内核选型与上游补丁约束

- 固定引用官方发布的 `libghostty-vt` 离线源码包与依赖包（基准版本 `vt-1.0.2`），构建前以 Ghostty 官方公钥校验 `SHA256SUMS.minisig` 与 `SHA256SUMS`，离线编译，不从 Git 主干浮动拉取。
- **许可证核对**：`libghostty-vt` 为 MIT，其锁定的 `uucode` 依赖包含 `Unicode-3.0`（均符合 [外部依赖规范](guide/dependencies.md) 免审批要求）；静态链接后将版权与许可文本纳入 `dist/THIRD_PARTY_NOTICES.md`、`apps/macos/Riffet/Resources/Acknowledgements.md` 以及 `scripts/runtime-package.ts`。
- **构建安全**：以保留边界与安全断言的模式编译 `libghostty-vt`（具体优化/安全标志在 P0 实测确认性能开销），确保遇到畸形 VT 输入时只中止当前单终端宿主。
- **统一分配器与稳态 RSS 检查**：`libghostty-vt` 静态构建默认未链接 libc，其默认分配器会回落至 Zig `SmpAllocator`（在多核单线程递增扩容场景下会触发相位锁定 slab 泵导致无界匿名内存增长）。`crates/riffet-mux/src/allocator.rs` 将所有 C API 分配器参数在类型层强制绑定为 `&'static GhosttyAllocator` 转发至 Rust 全局分配器；`scripts/build-libghostty-vt.sh` 在本机与交叉编译双分支均拦截 `libghostty-vt.a` 定义任何 libc 分配器/VM 符号；`hello`/`status`/`metrics` 与 `riffet-mux version` 统一暴露 `buildHash` 与真实进程 `processRssBytes` / `vtHeapBytes`，并由集成测试与 `build-mux` CI 的稳态 RSS 压测校验守护。
- **共享进程原语（`crates/riffet-proc-core`）**：与 `crates/riffet-process` 共用仅依赖 `libc` 的零特权库 [crates/riffet-proc-core](../crates/riffet-proc-core/src/lib.rs)，统一 `start_id`（`v1:` 实例启动标识）、`memory_info`（macOS `ri_phys_footprint` / Linux `VmRSS`）、`verify_peer_uid` 与 Linux cgroup v2 `Scope`；`riffet-mux` 不链接 `riffet-process` 也不引入 Mach 审核令牌符号。
- **唯一上游补丁（alt 屏只读导出隐藏 primary）**：
  - `vt-1.0.2` 的稳定 C ABI 已直接提供 `GHOSTTY_TERMINAL_OPT_CONTINUATION_MAX_BYTES`、`GHOSTTY_TERMINAL_DATA_VT_GROUND`、`GHOSTTY_TERMINAL_OPT_WRITE_PTY`、设备属性/颜色配置、`ghostty_render_state_*` / `grid_ref_*`、`GHOSTTY_TERMINAL_DATA_CURSOR_PENDING_WRAP`、`ghostty_key_encoder_*` 与 `ghostty_terminal_paste`。
  - 唯一缺口是 `ghostty_formatter_terminal_new` 仅作用于当前活动屏，在 alternate screen 激活时无法直接格式化被隐藏的 primary 屏及其 scrollback。
  - **解法**：在验签源码包上维护一个最小补丁文件（同时向上游提交 PR），复用上游 `formatter.zig` 内部的 `ScreenFormatter`，导出一个按指定屏幕（`primary | alternate`）与行范围（`[startRow, endRow]`）输出只读 VT 字节流（明确所有权释放）的 C 接口；**禁止**在每次订阅锁内用 `snapshot_encode/decode` 整机克隆。

## 4. 二进制 RPC 协议、Seed 与半序列连续性

支持 `input_lease` 的宿主在同一连接处理 `acquire_input`、带 `leaseId` 的写入与 `release_input`。独占期间拒绝其他按键、裸输入、粘贴和鼠标。传入 `expectOutputRevision` 时，修订号不符或 PTY 仍有待读输出都在写入前拒绝。只有 `writeComplete` 能证明本次请求已完整写入 PTY。部分写入后连接失效会隔离后续输入并报告 `TERMINAL_WRITE_INCOMPLETE`。旧宿主沿用服务端本地锁，详见[投递契约](DELIVERY.md#11-原生-tui-消息投递)。

### 4.1 线协议与排障子命令
- **帧结构**：9 字节二进制帧头 `[len: u32le][kind: u8][reqId: u32le][payload]`（定义见 `crates/riffet-mux/src/protocol.rs`）。高频输入与输出帧走二进制 payload（`KIND_INPUT_BYTES` 为裸字节、`KIND_EVT_OUTPUT` 为 24 字节定长头 + 裸字节、`KIND_RES_BYTES` 为 4 字节元信息长度 + JSON 元信息 + 裸字节）；控制请求、响应与事件帧使用 UTF-8 JSON 编码（`KIND_REQ_JSON`、`KIND_RES_JSON`、`KIND_EVT_JSON`）。
- **握手**：连接后先交换 `hello(clientVersion, supportedProtocolRange, ownerPid)` → `{ daemonVersion, buildHash, protocolVersion, capabilities, terminalId, pid, daemonStart, childStart }`（`status` 与 `metrics` 同步上报 `daemonStart` / `childStart`、`buildHash` 及内存统计）。
- **请求集**（op 名采用 `snake_case`，见 `crates/riffet-mux/src/server.rs`）：
  - 生命周期：`create`、`status`、`kill(signal, graceMs)`、`ack_destroy`（兼容别名 `ackDestroy`）；
  - 数据流：`subscribe(wantSeed, maxScrollbackRows)`、`unsubscribe`、原始输入帧（`KIND_INPUT_BYTES`）、`paste(text)`、`send_keys(keys)`、`resize(cols, rows)`、`set_appearance(fg, bg, scheme)`；
  - 读屏与文本：`surface_frame`、`watch_surface` / `unwatch_surface`、`read_text(mode: 'plain_trimmed' | 'styled' | 'tail' | 'joined', scrollbackRows?)`、`read_scrollback_range`、`search`、`command_blocks`、`grid_diagnostics`；
  - 元数据：`get_meta`、`set_meta`（保存 `launchMarker`、`launchPid`、Codex 端点哈希等）；
  - 观察尾部：`read_output_tail`（返回宿主保留的最近 512 KiB 原始字节，维持 `TerminalService.observe()` 插件契约）。
- **推送事件**：二进制 `KIND_EVT_OUTPUT`（`seq`、`output_revision`、`last_output_mono_ms` + 裸字节），以及 JSON 事件 `meta`（`title`、`cwd`、`fgCommand`、`passwordInput`）、`command_mark`、`command_block`、`progress`、`surface_frame`、`exit` 等。
- 无查看者和观察者时停止推送原始输出。Node 在 `stream.ts` 按查看者统计未确认字符。加入或积压超限的查看者单独接收快照，只有宿主报告共享连接丢失输出等影响整条流的情况才全员恢复。
- `hello` 声明 `preserve_output_on_seed` 时，Node 订阅带 `preserveOutput: true`。宿主保留已排队的输出，把暂存的 `sync_paced` 字节也排到快照之前。Node 在快照响应边界同步发完已有增量，未完成的 UTF-8 字符由后续输出统一补齐。仍在运行的旧宿主会丢弃合并中的字节，继续为同一 `sync_paced` 流的查看者一起发送快照。
- **内置排障 CLI**：同一二进制提供 `riffet-mux list`、`riffet-mux attach --socket <path>`（默认只读，显式 `--write` 时遵守键盘租约校验）、`riffet-mux capture --socket <path>`，替代 `tmux -S <sock> attach` 排障逃生口。

### 4.2 Seed 生成与半序列连续性
每次 `subscribe(wantSeed: true, maxScrollbackRows)` 在宿主单线程循环的同一事件边界内完成：
1. **登记游标**：记下当前单调递增的原始字节序号 `seq`，保证之后的 `output` 事件从 `seq + 1` 严格衔接，无缺口、无重复。
2. **避免重复历史**：`vt-1.0.2` 的 formatter 无 selection 时已覆盖活动缓冲区历史，因此在 primary 屏下用**一次**范围导出精确截取 `[最近 maxScrollbackRows 行历史 .. 可见屏末尾]`，绝不额外叠加 `POINT_HISTORY`。
3. **Alternate Screen 顺序拼装**：
   - 先用薄 C 导出读取隐藏的 primary 屏（含最近 `maxScrollbackRows` 行历史）并输出至 `seed`；
   - 写入保存光标位置与实际 alt 切换序列（`?1049h` / `?1047h` / `?47h`）；
   - 再导出当前 alt 屏内容、光标、滚动区、字符集、当前画笔、非默认 DEC 模式与键盘标志。
   - **保留既有不变量**：不用 `ED2` 擦除（避免 xterm 把屏幕推进回看）；每行以 `ESC[0m\r\n` 收尾并重申跨行样式；不恢复 `?2026h`（同步输出开）；逐项选定 formatter extras，默认不导出整张 `PALETTE` 以免覆盖前端主题。
4. **半序列续传（等价原 `capture-pane -P`）**：
   - 从首字节启用有界 `CONTINUATION_MAX_BYTES`；订阅时若 `VT_GROUND` 为 `false`（解析器正处于半个 UTF-8 字符、CSI、OSC 或 DCS 中间），将自上次 ground 以来的未完成原始字节附在 `seed` 末尾，使客户端解析器状态与后续 `seq + 1` 字节完全对齐；若单条未完成序列超出上限，则等待至下一个安全边界（带硬超时截止）。
5. **外部协议兼容**：面向浏览器与移动端的 WebSocket 保留 `protocol=4/5` 二进制帧与 raw-deflate 压缩、按字符 `ack` 积压保护与 `TERMINAL_KEPT_ROWS` 预算；历史遗留的 `protocol=1/2`、`GET /api/terminals/:id/history` 与 `cells-v1` 在过渡期仍保留于 `apps/server/src/routes/terminals.ts`、`apps/server/src/terminal/stream.ts` 与 `apps/server/src/terminal/terminal-host.ts`，待 P4 统一退场。

Web 打开终端时，在 WebSocket 查询里带 `initialClaim=1`，第一条 `claim` 可以附上测得的 `cols`、`rows`。连接立即接收状态和退出通知。终端所属服务器按原有权限认领并调整网格，尺寸变化时将首帧与调整后的快照合并。已有独占操作或认领失败时先显示只读画面。旧客户端连接后立即订阅，旧服务器忽略新增字段，Web 获得控制权后仍会核对实际尺寸。

## 5. 终端查询唯一应答（`protocol=5` 与旧客户端兼容）

早期实现中，Web（`apps/web/src/app/terminal/TerminalView.tsx`）与移动端（`apps/mobile/client/src/commonMain/kotlin/riffet/shared/TerminalConnection.kt`）在持有键盘租约时会把前端终端模拟器的解析器应答当作普通 `input` 发回服务端，存在与宿主双重应答的风险。目前两端均已升至 `protocol=5`，在客户端过滤解析器查询应答，仅放行 DECSET `?1004` 焦点上报（`ESC[I` / `ESC[O`）。

定稿采用**分层唯一应答方案**：

1. **宿主作为唯一权威应答方**：
   - 通过 `GHOSTTY_TERMINAL_OPT_WRITE_PTY` 统一回答 DA1/2/3、DSR/CPR、DECRQM、DECRQSS、XTGETTCAP、OSC 4/10/11/12 `?`、窗口尺寸与键盘查询，回复字节进入同一条有序 PTY 写队列。
   - **三端能力交集档案**：宿主对外宣称的终端能力取 Web（xterm.js）、macOS/iOS（SwiftTerm）与 Android（Termux 移植引擎）三端共同支持的固定交集，防止 CLI 启用某一客户端无法解析的扩展协议；OSC 10/11 与明暗查询按终端 `appearance` 应答（同步设置 `COLORFGBG` 保持一致）。
2. **新客户端升至 `protocol=5`**：
   - 客户端仅停发**解析器查询应答**，通过 WebSocket 协议版本 `protocol=5` 声明该能力，原样接收原始输出流，零服务端过滤开销。
   - **注意保留焦点事件**：xterm.js 的 `?1004` 焦点上报（`ESC[I`、`ESC[O`）以 `wasUserInput = false` 发出，Web 端升级时不能按 `fromUser` 一刀切丢弃，必须放行焦点事件并精准拦截解析器查询回复。
3. **旧客户端（`protocol <= 4`）出口白名单剥离**：
   - 在 Node 侧 `apps/server/src/terminal/stream.ts` 按 viewer 发送处，仅对未升级到 `protocol=5` 的连接套一层跨帧、有界的 VT 序列边界状态机（每次 snapshot 重置状态；超长未闭合序列按上限原样放行），剥离白名单内会触发客户端回发应答的查询序列：
     - `DA1/2/3`、`DSR`/`CPR`、`DECRQM`、`DECREQTPARM`、`ENQ`、`XTVERSION`、kitty 键盘/图形查询、窗口报告类 `CSI … t`、`DECRQSS`、`XTGETTCAP`；
     - 参数为 `?` 的 `OSC 4/10/11/12` 与 `OSC 52` 读取查询（**特别注意**：单条 `OSC 4` 中若同时包含设色与 `?` 查询，只剥离查询段，保留设色操作）。
   - **绝不拦截**：`OSC 52` 写入、`OSC 8`、`OSC 7`、`OSC 133`、`?2026h/l` 与其余业务 DCS。
   - **验收标准**：同一含查询与分片（UTF-8、BEL/ST、DCS）的原始流在 0 个、1 个、多个新旧混连 viewer 下回放，子进程对每个受支持查询收到的应答逐字节一致且**恰好一份**。

## 6. 原生读屏与跨模块耦合迁移清单

### 6.1 `surfaceFrame()` 原生适配
- 宿主通过 `ghostty_render_state_*` 遍历活动物理行，直接序列化行文本、物理列映射、样式区间、光标坐标与可见性、alt screen 标志、存活状态、单调时钟 `quietMs`、`outputRevision` 及 `continuous/gap` 连续性。
- Node 侧按 `packages/plugin-api/src/kit/surface-grid.ts#TerminalSurfaceFrame` 构造只读 `CellGrid`：
  - Ghostty 的 `cols - 1` + `CURSOR_PENDING_WRAP` 映射为现有契约的 `cursorX == cols`；
  - `paneId` 返回稳定的非空终端标识；`paneInMode` 恒为 `false`（保留字段兼容已发布 `1.0.0` 插件类型）；
  - 保留显式尾空格、带背景的空格、宽字符后半格、`geometryUnknown` 与 `truncated` 语义，以及 `SurfaceFrameCache` 的预算上限（`TERMINAL_BUDGET.surfaceCacheBytes`）与 `fresh` 语义。

### 6.2 跨模块耦合逐项对照

| 现状耦合点 | 迁移处理 |
| --- | --- |
| `apps/server/src/backends/claude/external.ts` 按 `^cw-[0-9a-f]{20}:` 识别 `ours` | 改为用持有者 `PID + procStart` 比对本服务登记的宿主子进程树及会话绑定，消除对 `record.tmux` 字段的依赖。 |
| 无 `TMUX`/`TMUX_PANE` 环境变量后 CLI 界面与按键分支变化 | 在 `riffet-mux` 宿主下重录 Claude、Cursor、Antigravity、Grok 的帧与转移测试样本，跑通 `pnpm cli:compat` 与 `restart-mid-turn`，验证结论显式带上宿主维度。 |
| `sendKeys` 键名耦合 tmux（`routes/native.ts` 白名单及运行路径：`Enter Escape Up Down Left Right Tab BTab Space End BSpace C-c C-u C-k`，外加 `x`/`k`；`S-Tab` 别名） | 内部改为强类型键枚举，由 `ghostty_key_encoder_*` 按真实 DECCKM / Kitty 模式编码；公开接口保持 `string[]` 兼容；`interrupt` 统一走宿主有序写路径。 |
| 粘贴依赖 `load-buffer` + `paste-buffer -p`（自动 `?2004`、LF→CR、提交前等 80 ms） | 宿主通过 `ghostty_terminal_paste` 原子写入（处理 `?2004` 与剔除正文 `ESC`）；多行 prompt 与附件路径对拍验收；写 ACK 丢失走现有 `uncertain` 流程不自动重试。 |
| 多种文本读取口径（纯文本去尾空、带样式、含回看尾部 `tail`、`-J` 合并软换行） | 统一由 `readText(mode)` 提供明确定义的四种口径，保障 `apps/server/src/adapters/cli/claude-code.ts` 与 `reclaim.ts#settledScreen` 行为不变。 |
| `pane-inspection.ts#inspectPane`、启动标记与 `reclaim.ts` | `launchMarker` 与 `launchPid` 迁入宿主元数据；`inspectPane` 保留双向绑定、argv、真实 cwd 与 deadline 检查，保留“未核实（`undefined`）”与“核实后零匹配（`[]`）”的区分；`reclaim.ts` 沿用 `settledScreen` 摘要、活动时间触发复查与临时实例退出清理。 |
| 契约、界面与诊断（`MachineInfo.tmux`、`requiresTmux`、`TMUX_MIN_VERSION`、`TMUX_COMMAND_FAILED`、Cursor 插件自检 `tmux -V`） | 迁移期保留字段为可选与错误码别名（防止旧客户端与仓库外插件破坏），P3 切换默认后仅在存在存量 `tmux` 会话时展示 tmux 诊断，P4 完成退场。 |
| 运维与录制脚本（直接推导 `tmux.sock` 的脚本及 `scripts/riffet-restart.sh`） | 同步切换为枚举/查询 `riffet-mux` 宿主；Android `TmuxParityTest` 如保留为开发基准则降级为纯开发依赖。 |

## 7. 构建、多平台分发与许可证合规

- **跳过“给 npm 内置静态 tmux”的过渡期**，直接投入 P0–P4 交付 `riffet-mux`。
- **源码与工具链边界**：
  - 源码位于仓库内 `crates/riffet-mux/` 与共享零特权原语库 `crates/riffet-proc-core/`（锁定 `vt-1.0.2` 离线编译脚本）。
  - `scripts/build-mux.mjs` 与 `scripts/build-process.mjs` 共用 `scripts/native-build-lib.mjs` 计算包含 `crates/riffet-proc-core/` 的统一源码 SHA-256，与 `riffet-mux`、`riffet-process`、`riffet-task` 编译期内嵌的 64 位 `buildHash` 保持逐字节一致；`riffet doctor` 同时校验产物新鲜度与 `mux:daemons`、`process:task-hosts` 存活状态。
  - CI 中 Zig（版本随 `vt-1.0.2` 锁定）仅用于编译 `libghostty-vt` 静态库；日常 TS/Web/Mac/Mobile 开发按锁定校验和自动拉取缓存的预编译 `riffet-mux` 二进制，不要求本机安装 Rust 或 Zig。`pnpm build:mux` 只在 Release 二进制由同一份 crate 源码编出时直接采用（比对发版标签下 `crates/riffet-mux/` 与 `crates/riffet-proc-core/` 的源码指纹）；源码已在发版后改动时，本机有 Rust 就本地编译，没有就仍用 Release 二进制并提示缺少之后新增的能力。暂存的元数据记录的是二进制自己的源码指纹，`--check` 和 `riffet doctor` 据此判断是否过期。
- **首批 4 个目标平台**：`darwin-arm64`、`darwin-x64`、`linux-x64`（musl 静态编译）、`linux-arm64`（musl 静态编译）。其余未支持平台在 `riffet doctor` 中明确报告不支持，不长期维持 `tmux` 回退分支。
- **npm 分发（`scripts/pack-npm.mjs`）**：
  - 主包 `riffet` 无 scope；将 4 个平台的静态单可执行文件**直接打包进主 tarball**（不再注册 4 个易被抢注的无 scope 子包，也不再做二次打包解压，由 npm `.tgz` 统一压缩）。
  - 运行时按 `process.platform` + `process.arch` 选取对应二进制，确保用户在 `npm install --omit=optional --ignore-scripts` 环境下也能零依赖直接启动。
  - CI 校验：验证 `darwin-arm64` 产物带有合法 ad-hoc 签名（避免 Apple Silicon 拒执行）；验证 Linux 产物在干净 glibc 与 musl 容器中零缺失动态库正常启动。
- **macOS App 分发（`apps/macos/scripts/build-server-payload.sh`）**：
  - 已移除脚本中原有的 Homebrew `tmux`、`libevent`/`ncurses` 递归拷贝与 `install_name_tool` 重定位逻辑，改为直接打包单个 arm64 `riffet-mux` 二进制（校验无非系统 dylib 依赖、ad-hoc 签名并附带许可文本），随 App 签名公证。
- **合规登记**：按 [外部依赖规范](guide/dependencies.md) 更新 `scripts/third-party-notices.ts`、`apps/macos/Riffet/Resources/Acknowledgements.md`、`scripts/runtime-package.ts` 的 `RESOLVED` 列表与 `build-server-payload.sh` 的缓存指纹。

## 8. 多服务器与 Mac 客户端范围

**Mac 客户端范围**：Mac：W 类（终端工作路径由共享 `:client` 升级 `protocol=5` 与 Web 同步）+ S 类（本机服务内置二进制替换为单文件 `riffet-mux`），不新增 M 类管理页面。

**多服务器清单**（按 [多服务器适配规范](guide/multi-server.md) §2 逐条核对）：
1. 归类：终端实例（`TerminalInfo`）仍为 **A 类（工作对象）**；`riffet-mux` 二进制、宿主诊断与运行环境为 **B 类（本机环境与配置）**。
2. A 类可见性与路由：沿用现有终端 UUID 与列表合并机制，不改变 `serverId` 归属、搜索与对端离线表现；宿主机仅管理本机进程。
3. 服务端路由策略：不新增外部 `/api/*` 路由，既有 `/api/terminals/*` 与 WebSocket 沿用 `serve` / `serve-local` 链接策略；宿主 Unix socket 仅限本机同 UID 进程访问。
4. 客户端请求层：Web 与移动端继续经按服务器选目标的请求层建立终端 WebSocket（升级 `protocol=5`）。
5. 对象 ID 唯一性：沿用全局 UUID `terminalId`，跨服务器无冲突。
6. 插件扩展点：不新增插件扩展点或视图位置；既有 `AgentTerminals` 仍为 `object` 作用域。
7. 个人助理与 Riffet MCP：不新增 MCP 工具。
8. 入口缓存：沿用既有终端列表与 `SurfaceFrameCache` 预算（`packages/contracts/src/budgets.ts`），无新增入口缓存。
9. 提醒：不涉及新增提醒类型。
10. 协议版本兼容：WebSocket 经 `protocol=5` 与现有 `protocol=4` 并存协商，连接旧对端服务器时客户端自动按旧版本协议通信；对端为新服务端连接旧客户端时走 §5 的出口白名单剥离。
11. 控制权保护：宿主操作严格限制在终端自身对象，不暴露任何经链接修改对端本机二进制或系统环境的能力。

## 9. 设计前置核对与所有权五问（AIF §5.1.1）

本方案引入新的长期常驻子进程生命周期、持久化宿主字段（`TerminalInfo.host`）与本地二进制 IPC 协议，按 [AI 友好工程机制](guide/aif.md) §5.1.1 完成前置核对：

**三句核对**
1. **复用**：`TerminalService` 对外契约、租约与交互锁（`apps/server/src/terminal/service.ts`）、WebSocket `protocol=4/5` 二进制帧与 `ack` 流控（`apps/server/src/terminal/wire.ts`、`stream.ts`）、`SurfaceFrameCache`（`surface-frame.ts`）与 `AgentReclaimer`（`apps/server/src/native/reclaim.ts`）全部复用，仅在 `terminal/` 内部抽取 `TerminalHost` 接口（`apps/server/src/terminal/terminal-host.ts` 中的 `MuxTerminalHost` 与 `TmuxTerminalHost`）切换底层实现。
2. **所有权**：每个终端的宿主进程、PTY master fd、VT 状态与 socket 文件归该终端的 `riffet-mux` 进程独占写入；`TerminalInfo.host` 由 `TerminalService.create` 写入 SQLite 并由同一服务在退出或回收时终结。
3. **验证**：复用并扩展 `apps/server/src/terminal/history.test.ts`、`surface-frame.test.ts`、全套 `apps/mobile/terminal/fixtures/tmux/` 场景（补录子进程原始流）、`pnpm cli:compat` 与 `restart-mid-turn` 回归。

**所有权五问**

| 对象 | 谁创建 | 谁写 | 按什么身份索引 | 谁释放 | 晚到结果写给谁 |
| --- | --- | --- | --- | --- | --- |
| `riffet-mux` 宿主进程与 socket | `MuxHost.create`（`TerminalService` 内） | 宿主单线程事件循环独占写 PTY/VT/元数据 | `(stateDir, terminalId)` | 正常退出经 `ackDestroy` 或保留 TTL 自退；强停经 `kill`；临时实例随 `closeAll` / 孤儿巡检清理 | 按 `(terminalId, epoch, streamId, seq)` 校验，旧代次与过期连接事件丢弃 |
| `TerminalInfo.host` | `TerminalService.createTerminal` 持久化进 `terminals` 表 | 仅创建时写入，运行时只读 | `terminalId` | 随终端记录生命周期保留供排障查询 | 不存在并发覆盖；旧记录缺省按 `'tmux'` 路由 |
| 旧连接 Query Stripper 状态 | `TerminalStream.subscribe`（仅 `protocol <= 4` viewer） | 该 viewer 发送循环独占 | `(terminalId, viewer)` | `unsubscribe` 或断开连接时释放；每次 snapshot 重置 | viewer `closed` 后立即丢弃 |

## 10. 分期实施计划与退出条件

| 阶段 | 核心工作 | 退出条件（任一不满足即止损或调优） |
| --- | --- | --- |
| **P0 · 原型验证与前置清理** | 锁定 `vt-1.0.2` 离线源 + 薄 primary 只读导出补丁并提上游 PR；实现最小 Rust 单线程 `poll` 原型；补录真实子进程原始流做同源对拍（primary/alt 47·1047·1049、alt 中 resize、半控制串续传、0/1/多 viewer 唯一应答）；同期在 `apps/server/src/terminal/` 抽出 `TerminalHost` 接口（`MuxTerminalHost` / `TmuxTerminalHost`，见 `apps/server/src/terminal/terminal-host.ts`）、键名改强枚举（过渡期仍保留 `protocol=1/2`、`GET /api/terminals/:id/history` 与 `cells-v1` 于 `apps/server/src/routes/terminals.ts`、`stream.ts`、`terminal-host.ts`，未在 P0 移除，移至 P4 清理） | 空宿主私有 RSS ≤ 3 MiB（确定进程模型）；百会话总物理内存与 FD 达标；`yes` 洪峰下另一终端 `Ctrl+C` ≤ 1 s；4 平台二进制压缩体积与干净环境启动通过；对拍网格、光标与 seed 逐格一致 |
| **P1 · 双宿主灰度（Shell / Login）** | `TerminalInfo` 落盘 `host` 字段，接入 `MuxTerminalHost` 与 `TmuxTerminalHost` 双实现；默认关闭，先仅对 `shell` 与 `login` 开放灰度；四端升级 `protocol=5`（注意保留 xterm 焦点事件），Node `stream.ts` 接入旧连接白名单剥离器 | `history.test.ts`、服务重启接管、租约、退出尾屏与孤儿清理全通；新旧客户端混连下查询应答恰好一份 |
| **P2 · 原生读屏与 Agent 逐个放开** | 接入原生 `surface_frame`、`read_text` 四口径与宿主元数据；改造 `claude/external.ts` 进程归属；在无 `TMUX` 环境下重录 Claude、Cursor、Antigravity、Grok 帧与转移测试样本，跑通 `pnpm cli:compat` 与 `restart-mid-turn`，按后端逐个放开 | 四个 `TuiSurfaceProfile`、L1–L4 走屏与全量 `cli-compat` 在 `riffet-mux` 宿主下验证通过 |
| **P3 · 默认切换与存量排空** | 新建终端默认走 `riffet-mux`，存量 `tmux` 会话走 `TmuxTerminalHost` 自然排空；更新 `doctor`、backend catalog、Cursor 探测、引导与设置页（仅存量会话仍在时提示 tmux）；npm 主包与 macOS 安装包交付二进制（`build-server-payload.sh` 已移除 Homebrew `tmux`/dylib 打包逻辑） | 连续一个发布周期零回退，线上与测试环境存量 `tmux` 会话自然清空 |
| **P4 · 退场 `tmux`（已完成）** | 删除 `TmuxTerminalHost`、`control.ts`、`seed.ts`、`protocol-state.ts`、`TMUX_TOO_OLD` 路径以及过渡期保留的 `protocol=1/2`、`GET /api/terminals/:id/history` 与 `cells-v1`；补齐四端监控（`kind: 'mux'`）与诊断（`mux`/`muxInfo`）、CI Rust 与集成测试检查、macOS 安装包打包修复与 `crates/riffet-mux` 内部收尾；更新 `apps/server/src/terminal/AGENTS.md`、[TERMINAL.md](TERMINAL.md) 与 `budgets.ts` | 运行时源码无 `tmux` 依赖；`pipe` 模式与 Windows ConPTY 另行立项 |
