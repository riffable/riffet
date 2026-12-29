# Riffet Terminal 演进方案：`mux × process × Agent` 终端工作面（RFC）

日期：2026-12-14。状态：B1–B3 已落地并通过联合验证；B4 平台原生渲染待专用真机验证。承接 [RIFFET-MUX.md](RIFFET-MUX.md)、[RIFFET-PROCESS.md](RIFFET-PROCESS.md)、[RIFFET-SURFACE.md](RIFFET-SURFACE.md)、[TERMINAL.md](TERMINAL.md) 与 [TERMINAL-SOTA.md](TERMINAL-SOTA.md)。

## 0. 结论与硬边界

`riffet-mux`（每终端单宿主 + 内嵌 `libghostty-vt`）与 `riffet-process`（`riffet-proc-core` `v1:` 规范身份 + `pidfd`/`audittoken` 句柄绑定信号 + 内核级同 UID 回环端口监听探测 + 进程树/RSS/cgroup v2）均已完成底层建设，但面向用户的 Terminal 仍主要把 `riffet-mux` 当作原始字节管道消费，大量已建能力处于空转，Terminal、Process 与 Agent 会话彼此孤立。

本方案将终端推进为进程可见、人机共用、跨重启可恢复、多端低负担的 Agent-Native 终端工作面，同时严格守住四条边界：

| 边界项 | 决定 | 依据 |
|---|---|---|
| 终端语义完整 | **保留 100% 原生 PTY/VT**，不做 Warp 式接管命令行输入框 | 保证 `vim`、`ssh`、复杂 TUI 与原生光标行为零破坏；语义命令块、引用与端口均作为无侵入叠层 |
| 工作台界面克制 | **遵守 [surfaces.md](design/system/surfaces.md) §3.5 与 [DECISIONS.md](design/DECISIONS.md)（2026-11-24、2026-12-12）** | Shell 终端不恢复独立工具条，Web 侧边面板不做终端分屏；进度、退出码与端口以页签微状态和标题栏 `headerSlot` 轻量动作承载 |
| 进程与写入安全 | **句柄绑定信号 + `TerminalLock` 单写锁 + `passwordInput` 物理阻断** | 信号绝不退回裸 PID；Agent 仅在同项目 Shell 且 `agentWritable === true` 时经 `TerminalLock` 写入；密码输入态一律拒读拒写并移交用户 |
| 数据落盘与脱敏 | **快照与录制严格 `0700`/`0600` + `passwordInput` 跳过/脱敏 + 预算淘汰** | 所有上限统一收口 `packages/contracts/src/budgets.ts`，严禁无界增长或落盘明文密码 |

---

## 1. 现状空转能力与目标收敛

1. 已建成但全端尚未消费的 `mux` 能力：
   - 服务端已实现 `GET /api/terminals/:id/search`、`/scrollback`、`/commands` 与 WS `streamMode=sync_paced` / `maxScrollbackRows`，但全端调用为 0；
   - WS 推送的 `commandBlock` 与 `clipboard` 未被 Web/移动端消费，Kotlin `TerminalServerMessageSerializer`（`apps/mobile/contracts/src/commonMain/kotlin/riffet/contracts/Stream.kt`）甚至因未登记而丢弃消息；Kotlin `TerminalInfo` 缺少 `progress`/`passwordInput`/`lastExitCode`；
   - Rust 宿主已实现 `export_snapshot` / `restore_snapshot` 与脱敏 asciicast v2 `start_recording` / `stop_recording` / `recording_status`，但 Node 服务端尚未接入。
2. 已建成但尚未接入用户终端的 `process` 能力：
   - `apps/server/src/process/index.ts` 已具备共享 `snapshot()`、`details()`、`loopbackPorts()`、`waitExit()` 与 `ProcessControls` 句柄信号，目前只用于监控页、孤儿清理、内存回收与 app-server 校验；用户 Shell 的进程树运行态、防误关详情、精准信号、cgroup OOM 提示与零配置端口发现均未接入。
3. 体验与协作缺口：
   - 缺少手动重命名（`PATCH /api/terminals/:id`）、`bash -l` 非侵入集成、归档 worktree 时清理残留 Shell、OSC 52 三态一致策略、Web `smooth-scroll.ts` 半行露白修复与 resize 回看位置锚定；
   - 用户 Shell 与 Agent 会话之间没有双向语义通路（无终端选区/命令块引用到会话，无受控 Agent Terminal MCP）。

---

## 2. 分期设计（B1–B4）

### B1 · 协议契约与全端空转资产收口

#### 2.1 增量契约（向后兼容，全可选字段）
在 `packages/contracts/src/terminal.ts` 中新增（不破坏旧端解码）：
- `TerminalListeningPort`：`{ port: number; pid: number; processName: string }`
- `TerminalProcessNode`：`{ pid: number; ppid: number; pgid: number; start: string; name: string; command?: string; rssBytes: number; elapsedSec: number; isForeground?: boolean }`
- `TerminalProcessSummary`：`{ terminalId: string; alive: boolean; rootPid?: number; foregroundCommand?: string; commandRunning?: boolean; totalRssBytes: number; processCount: number; processes: TerminalProcessNode[]; listeningPorts: TerminalListeningPort[]; cgroupMemoryBytes?: number; cgroupOomKills?: number; complete: boolean; sampledAt: number }`
- `TerminalRecordingStatus`：`{ active: boolean; fileName?: string; startedAtMs?: number; bytesWritten?: number; eventsWritten?: number; truncated?: boolean; chapters?: TerminalCommandBlock[] }`
- `TerminalSnapshotInfo`：`{ terminalId: string; savedAt: string; cwd?: string; cols: number; rows: number; lastCommand?: string; bytes: number }`
- `TerminalInfo` 增量可选字段：`customTitle?: string`、`listeningPorts?: TerminalListeningPort[]`、`cgroupOomKills?: number`、`agentWritable?: boolean`、`recording?: boolean`。

#### 2.2 服务端收口
- `PATCH /api/terminals/:id`：支持 `{ title?: string | null; agentWritable?: boolean }`（仅 Shell 终端支持修改 `customTitle` 与 `agentWritable`；清空 `title` 时恢复目录名显示），更新入库并广播 `state` 与列表修订号。
- `apps/server/src/terminal/shell-integration.ts`：支持 `bash -l` / `--login` 非侵入式注入（移除 `-l`/`--login` 改走 `--rcfile <login-bashrc.sh> -i`，脚本内先按登录 Shell 顺序加载 `/etc/profile` 及 `~/.bash_profile` / `~/.bash_login` / `~/.profile` 再挂 OSC 133/7 钩子，不改 `$HOME`）。
- `apps/server/src/terminal/stream.ts`：
  - 实时同步 `foregroundCommand` 变化至查看者（修复历史「仅连接时读一次」的过时假设）；
  - 保持 WS 零打扰不变量（`mux-sota.test.ts`：绝不通过终端 WS 转发原始 `notification`/`bell` 帧），改为通过可选回调 `onTerminalNotice` 将长耗时命令完成（`durationMs >= TERMINAL_BUDGET.longCommandNoticeMs`）与 OSC 9/777 通知转入服务端 `NoticeLog`（带防刷屏冷却）。
- `apps/server/src/routes/git.ts`：worktree 合并并删除目录后（`result.removedWorktree`），尽力停止该 worktree 项目下所有仍在运行的 Shell 终端（`terminal.stopProjectShells(worktree.id)`）。

#### 2.3 移动端与 Mac 契约对齐
- Kotlin `apps/mobile/contracts/src/commonMain/kotlin/riffet/contracts/Models.kt` 与 `Stream.kt`：补齐 `TerminalProgress`、`TerminalListeningPort`、`TerminalCommandBlock`、`TerminalClipboardWrite`、`TerminalInfo` 全部新增字段，并在 `TerminalServerMessageSerializer` 登记 `commandBlock` 与 `clipboard`，消除反序列化异常与静默丢包。
- Kotlin `apps/mobile/client/src/commonMain/kotlin/riffet/shared/RiffetApiTerminals.kt`：WS 连接启用 `streamMode=sync_paced` 并下发 `maxScrollbackRows`（手机端取 `TERMINAL_KEPT_ROWS.phone`），补齐 `searchTerminal` / `readTerminalScrollback` / `listTerminalCommands` / `getTerminalProcesses` / `patchTerminal` 封装。
- Android `apps/mobile/shared/src/commonMain/kotlin/riffet/ui/terminal/TerminalCanvas.kt`：`rowCache` 从 64 提升至 512（对齐 `TERMINAL-SOTA.md` 预算）。
- 全端统一 OSC 52 三态安全策略（`ask` / `allow` / `deny`，默认 `ask`，C 类本地偏好），对齐 Web、macOS（`TerminalPanel.swift`）、iOS（`TerminalPage.swift`）与 Android（`TerminalScreen.kt`）。

---

### B2 · `mux × process` 底层融合

#### 2.4 进程树感知、精准信号与端口发现（`apps/server/src/terminal/process-inspector.ts`）
- 复用 `riffet-mux` 宿主 `status()`（`childPid` / `childStart` / `fgCommand` / `cgroupMemoryBytes` / `cgroupOomKills`）与 `apps/server/src/process/index.ts`（共享 `snapshot()`、`details()`、`loopbackPorts()`、`ProcessControls`）：
  - `GET /api/terminals/:id/processes`：按需采集单终端完整子进程树、总 RSS、前台标记、`127.0.0.1` TCP `LISTEN` 端口列表及 cgroup 统计，无常驻后台轮询。
  - `POST /api/terminals/:id/signal`：`{ signal: 'SIGINT' | 'SIGTERM' | 'SIGKILL', target: 'foreground' | 'tree' }`。先通过 `ProcessControls.pin()` 绑定已核验 `(pid, start, pgid)` 实例句柄再发信号，绝不退回裸 PID，且绝不对 `mux` 宿主自身或 shell 根进程越权发 `SIGKILL`。
  - 事件边沿端口探测（零空闲唤醒）：在 Shell `attach`、`command_block`（`C`/`D`）与 `meta`（`fgCommand` 变化）边沿触发防抖（`TERMINAL_BUDGET.portProbeDebounceMs`）的 `loopbackPorts` 与 `cgroupOomKills` 刷新；仅当 `listeningPorts` 或 `cgroupOomKills` 变化时向查看者广播 `state`。

#### 2.5 跨重启二进制 VT 快照与脱敏录制
- 二进制快照（`apps/server/src/terminal/snapshot-store.ts`）：
  - 在 `mux-host.ts` 接入 `export_snapshot` / `restore_snapshot` RPC，落盘 `<stateDir>/terminal-snapshots/<id>.snap`（`0700`/`0600`），配合元数据索引受 `TERMINAL_BUDGET.snapshotMaxCount` 与 `snapshotMaxTotalBytes` 淘汰保护；
  - `passwordInput === true` 时强制跳过导出，避免任何密文态落盘；
  - 服务端优雅关闭（`TerminalService.closeAll()`）时尽力为存活 Shell 导出快照；新增 `POST /api/terminals/:id/snapshot` 与 `GET /api/terminals/:id/snapshot` 供按需保存与查验。
- 脱敏 asciicast v2 录制：
  - 在 `mux-host.ts` / `service.ts` 接入 `start_recording` / `stop_recording` / `recording_status`，落盘 `<stateDir>/terminal-recordings/<terminalId>-<ts>.cast`（`0600`，单文件上限受 `TERMINAL_BUDGET.recordingMaxBytes` 约束，自动遵守 `riffet-mux` 的密码与按键脱敏）；
  - 新增 `GET /api/terminals/:id/recording`、`POST /api/terminals/:id/recording`、`DELETE /api/terminals/:id/recording` 与 `GET /api/terminals/:id/recording/download`，状态同时附带关联 `commandBlocks` 作为回放章节。

---

### B3 · `Terminal × Agent` 双向协作与 Web 交互升级

#### 2.6 受控 Riffet MCP 终端协作工具（`apps/server/src/riffet-mcp/terminal-tools.ts`）
遵循 `apps/server/src/riffet-mcp/tool-catalog.ts` 「工具清单固定、不触发 `list_changed`、不破坏 prompt cache」原则，为每个绑定了代码项目的会话稳定提供 5 个极简原语（严格限定 `terminal.projectId === session.projectId && terminal.kind === 'shell' && !terminal.sessionId`）：

| 工具 | 职责与硬守卫 |
|---|---|
| `terminal_list` | 列出当前项目存活 Shell 终端（含 `id`、`title`/`customTitle`、`cwd`、`foregroundCommand`、`commandRunning`、`lastExitCode`、`listeningPorts`、`passwordInput`、`agentWritable`、`recording`）；绝不暴露 Agent CLI 终端与其他项目终端 |
| `terminal_read` | 按 `mode: 'screen' \| 'surface' \| 'scrollback' \| 'commands' \| 'search'` 读取去软换行（`unwrap: true`）输出、通用语义表面快照（`extractSurfaceScene` 焦点/框线/选项列表/模式位/脏行运动）、结构化命令块或 `libghostty-vt` 全量搜索命中，结果按字符预算截断；`passwordInput === true` 时拒读原文并返回 `handoffRequired: true` |
| `terminal_wait` | 事件驱动等待 `condition: 'command_done' \| 'port_ready' \| 'text' \| 'quiet'`，复用 `watchSurface` + 命令块/端口事件钩子，超时上限受 `callerMcpTimeoutSeconds` 与 120s 双重裁剪；检测到 `passwordInput === true` 立即返回 `reason: 'password_handoff'` |
| `terminal_run` | 向 Shell 发送命令或中断（`interrupt: true`）；强制校验 `agentWritable === true`（未显式授权返回 `TERMINAL_NOT_WRITABLE`）、`!passwordInput`（物理拒绝 `PASSWORD_INPUT_ACTIVE`）与 `TerminalLock` 单写锁；可选 `waitSeconds` 等待本条命令块完成并返回退出码与去折行尾输出 |
| `terminal_act` | 在已授权写入的交互式 TUI 终端中按步执行受守卫的 `keys` / `paste` / `wait_quiet` / `wait_text`（经 `actKeys`/`actPaste` 强制校验 `agentWritable`、`!passwordInput`、`expectSurfaceEpoch`、`requireBracketedPaste` 与 `TerminalWriteReceipt`），遇首个失败或密码态立即停止并可选返回脱敏语义快照 |

按画面做决定时，把 `terminal_read` 的 `screen` 或 `surface` 结果中的 `expected` 原样传给 `terminal_act`。首个写入步骤在交互锁内核对终端、控制权、画面和输出版本。变化时整批停止，默认返回最新画面。后续步骤使用各自写入前的读数。旧调用可省略该字段，仅保护本次调用内的写入。

#### 2.7 Web 终端体验升级（零工具条、严守设计规范）
- 传输与渲染修复：Web WS 默认传 `streamMode=sync_paced`；修复 `apps/web/src/app/terminal/smooth-scroll.ts` 半行静止底边空隙；非贴底状态下 resize reseed 按距底偏移锚定并恢复可见回看区。
- 服务端全量搜索与 OSC 52 三态：`TerminalSearchBar.tsx` 同步查询 `GET /api/terminals/:id/search` 展示服务端全量 10,000 行命中计数并配合本地 xterm 高亮跳转；`TerminalView.tsx` 消费 WS `commandBlock` 与 `clipboard`，按本地偏好 `terminalOsc52Policy`（`ask` / `allow` / `deny`，默认 `ask`，在 `TerminalSettingsSection.tsx` 可配）执行剪贴板写入。
- 页签微反馈与 `headerSlot` 轻量动作：
  - 维持 `toolbar={false}`；在 `ContextPanel.tsx` 页签上呈现自定义名/目录名、OSC 9;4 细进度底线、非零 `lastExitCode` 微弱指示及端口监听提示；
  - 有 `listeningPorts` 时在 `headerSlot` 出现紧凑端口预览入口（优先切到/打开项目预览或本机地址）；
  - `headerSlot` 聚合轻量 Shell 动作菜单：重命名页签（`promptDialog`）、复制最近命令输出（去软换行）、引用最近命令到会话、进程与信号查看弹窗（树/RSS/端口/精准 `SIGINT`/`SIGTERM`/`SIGKILL`）、切换「允许 Agent 写入」、开始/停止脱敏录制与下载 `.cast`、以及已有预设启动项。
- 终端到对话的引用流程：`ContextPanel.tsx` 将已有 `onReference` 传入 `TerminalPane` / `TerminalView`；选中文本时复用 [surfaces.md](design/system/surfaces.md) §3.4 的选区浮钮形态呈现「引用」，连同菜单「引用最近命令」一键把去折行后的结构化终端输出送入当前会话输入框。
- Web 和 Mac 关闭 Shell 前用 `GET /api/terminals/:id/processes` 核对命令、子进程和监听端口。Mac：W，原生同步。
- Bash 启动文件执行 `exec zsh -l` 时可能跳过 OSC 133。缺少命令标记时，只有完整采样确认前台仅剩 Bash、zsh 或 fish，无监听端口、无密码输入，且主屏开启括号粘贴模式，才推断 Shell 正在等输入。结果只用于本次进程摘要，不更新 `TerminalInfo`。

---

### B4 · 后续平台原生渲染与生态验证（待专用真机环境）

- macOS `GhosttyKit` Metal 渲染后端：复用 `TerminalSurfaceBackend` 协议，通过预编译 `GhosttyKit.xcframework` 与 `riffet-mux` 同核（`libghostty-vt`），满足 [TERMINAL-SOTA.md](TERMINAL-SOTA.md) §1.2 验收标准后启用 `capabilityProfile: 'rich'`（VT420 + Kitty 图形）。
- 移动端深度交互补齐：Android 长按选区复制与链接跳转；iOS 去除 2 MiB `originalOutput` 副本、补齐搜索与整行输入；移动端基于 `CommandBlock` + `softWrapped` 的只读逻辑行重排视图（Reader Mode）。
- 外部终端跟随/接管与 Windows ConPTY：承接 [TERMINAL-SESSIONS.md](TERMINAL-SESSIONS.md) 未实现节与 `crates/riffet-mux/src/pty.rs#PtyBackend` 接口边界。

---

## 3. AIF 设计核对与所有权五问（AIF §5.1.1–§5.1.2）

### 四句核对
1. 复用：进程与端口直接复用 `apps/server/src/process/index.ts`（`snapshot`、`details`、`loopbackPorts`、`ProcessControls`）与 `crates/riffet-mux` 既有的 `export_snapshot`/`restore_snapshot`/`start_recording`/`stop_recording`/`search`/`read_scrollback_range`/`watch_surface`；Web 选区引用复用 `ContextPanel#onReference` 与 `surfaces.md` §3.4 浮钮模式；远端端口预览复用既有链接策略与 `openLoopback` 体系。
2. 所有权：`TerminalService` 独占每终端的 `TerminalRuntime`、端口刷新防抖定时器、快照索引与录制状态；`TerminalProcessInspector` 无状态按需采集并瞬时释放 `ProcessControls` 句柄；`TerminalMcpTools` 仅作为 `RiffetMcpService` 的薄适配层，绝不绕过 `TerminalService` 或 `TerminalLock`。
3. 减法：消除移动端 `Stream.kt` 的静默异常丢包；用单一服务端 `/search` 与事件边沿端口探测替代各端重复搜索/后台轮询；将 `TerminalPane` 预设按钮与新轻量菜单合入同一 `headerSlot`，不新增工具条或第二套布局；清理残余 tmux 过时注释。
4. 验证：全量执行 `pnpm typecheck`、`pnpm gen:contracts:check`、`pnpm gen:budgets:check`、`pnpm check:layers`、`pnpm check:servers`、`pnpm check:design`、`pnpm check:a11y`、`pnpm check:docs`、`pnpm check:modules`、`pnpm i18n:check`，以及 `apps/server/src/terminal`、`apps/server/src/routes`、`apps/server/src/riffet-mcp`、`apps/server/src/links`、`apps/web/src/app/terminal` 定向 vitest 用例。

### 所有权五问

| 对象 | 谁创建 | 谁写 | 按什么身份索引 | 谁释放 | 晚到结果写给谁 |
|---|---|---|---|---|---|
| 端口探测防抖器 & `listeningPorts` 缓存 | `TerminalStream`（attach/命令边沿） | `TerminalStream` 独占 | `terminalId` + `runtime` 实例引用 | `onAttachExit` / `finishExit` / `closeAll` | 核对 `runtime === deps.runtime.get(id)` 且未退出，过期结果直接丢弃 |
| `ProcessControls` 信号句柄 | `signalTerminalProcesses` 单次调用 | 当前请求独占 | `(pid, start, pgid)` | `try/finally` 立即 `release()` | 句柄释放或实例变更时返回 `PROCESS_CHANGED`，绝不回退裸 PID |
| 二进制快照文件（`<stateDir>/terminal-snapshots/`） | `TerminalSnapshotStore` | `TerminalSnapshotStore` 原子写入（`0600`） | `terminalId` | 按 `TERMINAL_BUDGET` 数量/总字节上限与退出清理淘汰 | `passwordInput` 为真或终端已销毁时跳过写入 |
| asciicast 录制句柄与文件 | `MuxHost` / `TerminalService` | `riffet-mux` 宿主独占写入（`0600`） | `(terminalId, fileName)` | `stopRecording` / 终端退出 / 容量淘汰 | 终端退出后宿主自动关闭录制文件，只读下载校验目录归属 |
| `terminal_wait` 订阅者 | 单次 `RiffetMcpService` MCP 调用 | 调用协程独占 | `(sessionId, terminalId, abortSignal)` | 满足条件、超时或 `AbortSignal` 取消时 `finally` 立即解绑 | 已结算后忽略晚到帧/事件 |

---

## 4. 多服务器适配清单（[multi-server.md](guide/multi-server.md) §2）

1. **归类**：终端、进程摘要、快照与录制为 **A 类（工作对象）**；OSC 52 策略为 **C 类（本机偏好）**；服务端默认 Shell/Profiles/Shell Integration 维持 **B 类**。
2. **A 类路由与离线**：终端 ID 为全局 UUID，经既有合并列表和 `server-routing.ts` 路由到所属服务器；对端离线时沿用既有离线不可操作态。
3. **路由策略表**：所有新接口均挂在 `/api/terminals/:id/*` 下，自动继承 `apps/server/src/links/policy.ts` 中 `{ path: '/api/terminals', prefix: true, policy: 'serve' }`，且均仅操作单个工作对象，不触碰宿主机配置。
4. **客户端请求层**：Web 与 Kotlin 客户端全部经 `api`/`apiFor`/`serverPath` 与 `RiffetApiTerminals` 发起，绝不手拼 `/api/`。
5. **对象标识**：均以终端 UUID 索引，录制文件名内嵌终端 UUID，跨服务器不冲突。
6. **插件扩展点**：不新增插件扩展点。
7. **Riffet MCP 工具**：普通会话的 `terminal_*` MCP 工具**仅查询和操作本机、同项目**的 Shell 终端，不经链接跨服务器（符合 §3.6）。
8. **入口缓存**：不在入口服务器新增对端终端缓存；端口/进程摘要仅存在于持有终端的本机运行时，随终端退出释放。
9. **提醒**：长命令与 OSC 9/777 通知由持有终端的本机通过既有 `NoticeLog` 发出，遵循 §3.7 规则。
10. **旧版本对端兼容**：全部新增字段与端点均向后兼容；对端返回 404/缺字段时前端平滑降级（隐藏端口/进程增强，不影响终端基础读写）。
11. **对端控制权**：不触碰链接、配对、令牌、设备或 B 类配置写接口，无越权风险。

---

## 5. Mac 客户端范围（[mac-scope.md](guide/mac-scope.md)）

- **Mac：W 类（工作路径）**。本次先在共享 Kotlin 契约/连接层（`:contracts`、`:client`）和 Mac `TerminalPanel.swift` 的 OSC 52 三态安全策略完成对齐；Mac 原生进程弹窗、端口预览入口与 `GhosttyKit` Metal 渲染记入后续 W/S 对齐批次。
