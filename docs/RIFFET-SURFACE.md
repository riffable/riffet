# `riffet-surface`：Agent TUI 自动化引擎架构方案（RFC）

日期：2026-12-13。状态：P0–P4 已全部落地并完成实测验证。承接 [RIFFET-MUX.md](RIFFET-MUX.md)、[TUI-SURFACE.md](TUI-SURFACE.md) 与 [CLAUDE-GLASSPANE.md](CLAUDE-GLASSPANE.md)，面向 `crates/riffet-mux/`、`apps/server/src/terminal/`、`packages/plugin-api/src/kit/`、`apps/server/src/agent-host/` 以及内置与插件 TUI Agent 驱动（Claude Code、Cursor、Antigravity、Grok Build）。

> **落地验收摘要（Linux x64，`riffet-mux 0.1.0` + `libghostty-vt 1.0.2`）**：`crates/riffet-mux` 65 项 Rust 单元/集成/模糊测试全通并完成 release 二进制上架；`packages/plugin-api`（含 `surface-sota.test.ts` 故障注入与确定性回放）、`apps/server/src/terminal/mux-sota.test.ts`（含真机 `?2004` 守卫、`?2026` 同步帧驱动 `SurfaceSession + stageAndSubmitComposer` 与无头 `riffet-mux replay --at-actions` 逐字节一致回放）、`agent-host`、共享对话框及 Claude / Cursor / Antigravity / Grok 四大驱动全量通过。

## 0. 结论与四项硬决策

`riffet-mux` 已经解决了“终端画面如何以零外部依赖、逐格一致的方式准确获取”的问题。**Riffet Surface** 是它的直接上层：把原本分散在四个 TUI 驱动与共享对话框服务中的盲轮询、采帧包装、草稿核对、粘贴/提交/擦除状态机与多步走屏收拢为一套**事件驱动、强前置守卫、可确定性回放的 TUI 自动化引擎**（面向 CLI 的 Playwright）。

| 决策项 | 定稿方案 | 依据与边界 |
| --- | --- | --- |
| 原生与 TS 边界 | **物理感知与原子守卫放 `crates/riffet-mux`（Rust）；语义引擎放 `packages/plugin-api/src/kit/`（TypeScript）** | CLI 的 UI 规则周级演进且由内置/外部插件声明，放 TS 才能保证插件可扩展、低迭代成本；只有 VT 宿主拥有零 TOCTOU 的实时模式位（`?2004`/`stty -echo`）、`?2026` 帧闭合与原子写入修订号。 |
| 进程模型 | **不新增常驻进程或额外 daemon** | 直接复用现有每终端单 `riffet-mux` 宿主与单 Unix socket；TS 引擎在服务端进程内运行，保持零额外 RSS 与零跨进程新故障域。 |
| 包归属 | **直接在 `packages/plugin-api/src/kit/` 下模块化演进，不新开 workspace 包** | `scripts/check-plugin-boundaries.mjs` 规定插件只允许导入 `@riffet/plugin-api/*` 与 `@contracts`；现有 `surface.ts`、`surface-grid.ts`、`surface-draft.ts`、`surface-drift.ts`、`surface-navigation.ts` 已落位此处，复用同一入口避免双套导出与额外实体。 |
| 权威边界 | **严格遵守 Glasspane 三平面隔离** | Surface 只回答“当下终端结构、键盘归属、草稿内容、安全写入与重绘确认”，绝不拥有会话历史、回合归属或 Run 结算（仍归 Journal / Hook / SessionActor）。 |

## 1. 现状诊断：底层能力空转与上层重复

### 1.1 `riffet-mux` 已具备但上层未消费的能力
- `watch_surface`（`DECSET 2026` 同步帧闭合 + 静默收敛 + `deltaOnly` 脏行推送）已在 `crates/riffet-mux/src/server.rs` 与 `apps/server/src/terminal/service.ts` 落地，但 Agent 驱动侧生产调用为 **0**，`packages/plugin-api/src/agent.ts` 尚未向插件暴露 `watchSurface`。
- `softWrapped`（物理软换行）仅在 `apps/server/src/backends/claude/composer.ts` 使用一处，`surface-draft.ts` 及 Cursor / Antigravity / Grok 未消费。
- `overscanAboveRows`（视口上方物理历史行）生产调用为 **0**，各驱动仍靠 `↑ N more` 文案反推隐藏行或额外请求 `screen({ scrollback })`。
- `row_id` 与逐行 `dirty` 已由 `crates/riffet-mux/src/surface.rs` 产出，但 `apps/server/src/terminal/mux-surface.ts` 未透出到 `CellGridRow`；`SurfaceTracker` 每帧对状态区全量算 SHA-256。
- `passwordInput`（PTY `stty -echo`）与 `cursorVisualStyle` 未进入 `readSurface` 的安全与焦点判定；`bracketedPaste`（`?2004`）未进入 `SurfaceFrame` 也无写前原子校验。

### 1.2 上层 5 类结构性重复与隐患
1. **高频盲轮询**：Claude `screen-watch.ts`（750 ms）、`composer.ts`（60 ms）、`sends.ts`（500 ms）；Cursor `input-delivery.ts`（60/200/300 ms）、`task-stop.ts`（100 ms）；Antigravity `poll.ts`（750/3000 ms）、`send.ts`（80/200/1500 ms）；Grok `send.ts`（100/250 ms）；`backends/shared/terminal-dialogs.ts`（1500 ms 独立轮询）；`surface-navigation.ts`（40 ms 轮询）。
2. **五份同构采帧包装**：Claude / Cursor / Antigravity / Grok 与 `NativeInteractions` 各自重复实现 `surfaceFrame` → `screen({ styled: true })` 降级、`fallbackFrameId` 和 `terminalId/epoch` 核对。
3. **四套手写粘贴/提交/擦除状态机**：Tab 展开、折叠占位芯片校验、长草稿滚动尾部反推、防 Enter 合并冷却（Cursor `\r\r` 2 s、Antigravity 180 ms 弹窗防误选）以及失败后擦除循环在四个驱动里各自维护。
4. **三套分裂走屏与双主对话框**：`navigateSurface`、`agent-host/interactions.ts`（110 步手写循环 + 40 ms sleep）、`cursor/native/task-stop.ts`（裸键轮询）互不共用；`TerminalDialogObserver` 与驱动自身读屏双主轮询。
5. **漂移诊断静默丢弃与录制割裂**：`packages/plugin-api/src/kit/surface-drift.ts` 硬编码 `z.enum(['claude', 'cursor', 'antigravity'])`，导致 Grok Build（`riffet.grok`）与任何外部插件的漂移上报被静默丢弃；且缺少统一的脱敏多轨录制与无头确定性回放。

## 2. `riffet-mux` 物理传感器与原子执行器增强

### 2.1 `SurfaceFrame v2` 物理真值扩展
在 `crates/riffet-mux/src/surface.rs` 与 `packages/plugin-api/src/kit/surface-grid.ts` 中向后兼容地新增可选字段：
- `CellGridRow` 透出 `rowId?: string`（`GhosttyRenderStateRowId`）与 `dirty?: boolean`。
- `TerminalSurfaceFrame` 透出 `surfaceEpoch?: number`、`syncActive?: boolean` 及 `modes?: TerminalSurfaceModes`：
  - `bracketedPaste: boolean`（`DECSET ?2004`）
  - `applicationCursor: boolean`（`DECCKM ?1`）
  - `focusReporting: boolean`（`DECSET ?1004`）
  - `kittyKeyboardFlags: number`

### 2.2 写入返回修订号与原子前置守卫
- `paste` 与 `send_keys` 成功响应统一附带写入时刻的 `outputRevision` 与 `surfaceEpoch`，使上层等待重绘严格锚定 `frame.outputRevision > writeRevision || frame.surfaceEpoch > writeEpoch`，消除“按键已发但读到按键前旧帧”的竞态。
- `paste` 新增可选原子守卫参数：
  - `requireBracketedPaste?: boolean`：宿主在写 PTY 前一刻核对 `GHOSTTY_MODE_BRACKETED_PASTE`；未开启时直接拒绝并返回错误码 `PASTE_MODE_INACTIVE`，物理杜绝多行文本在冷启动或退回 shell 时被逐行执行。
  - `expectSurfaceEpoch?: number`（`paste` 与 `send_keys` 均支持）：宿主核对 `surface_epoch` 不一致时拒绝并返回 `SURFACE_EPOCH_MISMATCH`。

### 2.3 `watch_surface` ROI 过滤与多轨无头重放
- `watch_surface` 支持可选 `watchRowsFromBottom?: number`：当仅关注底部输入与状态区且本轮增量脏行全部位于 `rows - watchRowsFromBottom` 之上、同时光标/模式/备用屏未变时，跳过向该订阅者推送高频日志滚动帧，降低 Node 主线程唤醒负载。
- `AsciicastRecorder` 保持 asciicast v2 JSONL 兼容，在既有 `o`（输出）与 `r`（尺寸）事件外同步记录脱敏动作轨：`k`（`send_keys` 键名数组）、`p`（`paste` 字节数/行数/是否 bracketed，绝不落原始正文或凭据）。
- `riffet-mux` 新增离线无头子命令 `riffet-mux replay --trace <path> [--cols N] [--rows M] [--at-actions]`：直接用同版本 `libghostty-vt` 重放录制流，在每个动作断点与流尾输出逐格一致的 `SurfaceFrame` JSONL，供跨平台确定性回归与故障注入测试。

## 3. 事件驱动感知与单主观测

### 3.1 `SurfaceSession`（`packages/plugin-api/src/kit/surface-session.ts`）
替代各驱动手写的 5 套 `SurfaceReader`：
- 统一 `capture(binding, options)`：优先原子 `surfaceFrame`（支持 `overscanAbove`），核对 `terminalId / epoch / paneId / streamId`，在旧宿主缺少原子接口时透明降级 `screen({ styled: true })`。
- 统一 `subscribe(terminalId, listener, options)`：优先接入 `watchSurface`（`sync_or_quiet` + `deltaOnly`）；`riffet-mux` 是唯一终端宿主且原生支持 `watchSurface`，仅单测桩或不支持该接口的旧宿主才退回有界轮询（tmux 回退分支已随 P4 删除）。
- 统一事件等待原语 `waitForFrame(binding, predicate, options)`：订阅 `watchSurface` 作为低延迟唤醒源，在 `withInteraction` 锁内收到唤醒后经 `control.surfaceFrame()` 复核锁与 epoch 后再评估谓词；兼顾 sub-50 ms 响应与零锁语义破坏。

### 3.2 `SurfaceTracker` 物理信号升级（`packages/plugin-api/src/kit/surface.ts`）
- **密码输入物理阻断**：`frame.passwordInput === true` 时，`readSurface` 立即返回 `keyboard: 'terminal_blocker'`、`reason: 'password_input'`，任何自动粘贴与按键一律禁止。
- **行身份（`rowId`）运动归因**：当帧携带 `rowId` 时，区分“同一 `rowId` 原地重绘（spinner/计时动画 → `status_activity`）”与“新 `rowId` 推入视口尾部（真实新增输出 → `output_growth`）”，避免文本前缀启发式误判；无 `rowId` 时无缝沿用既有哈希与文本对比路径。

### 3.3 收编共享对话框观测（`TerminalDialogObserver` 与 `NativeInteractions`）
- `apps/server/src/backends/shared/terminal-dialogs.ts#TerminalDialogObserver` 优先订阅 `terminal.watchSurface` 并在帧推送时按 `surfaceFrame` 判定对话框，取代独立 1500 ms 定时轮询（仅在 `watchSurface` 不可用时保留定时兜底）。
- `apps/server/src/agent-host/interactions.ts#NativeInteractions` 接入 `watchSurface` 唤醒，替换 `changed()` 与提交后确认的 40 ms 忙等循环。

## 4. 声明式输入事务引擎

### 4.1 `DraftCodec`（`packages/plugin-api/src/kit/surface-draft.ts` 与 `surface-composer.ts`）
将各家 CLI 输入框呈现规则抽象为纯函数契约：
- `normalize(raw, frame, composer)`：规范化渲染文本（Tab 展开 2/4 格、裁尾换行、Claude `!` bash mode）。
- `chunk?(raw)`：写入前分段策略（如 Cursor 规避裸 `[200~` 分段粘贴、Antigravity 图片与文本分步粘贴）。
- `matchChip?(shown, expected, raw)`：折叠占位芯片校验（`[Pasted text #N +M lines]`、`[Pasted: N KB]`、`[Image #N]`）。
- `matchDraft?(frame, reading, expected, raw)`：可选定制尾部/边距匹配；默认引擎按统一证据阶梯验证：**`ownedDraft` → `matchChip` → `CellGridRow.softWrapped` 原生折行拼接 → `matchWrappedRows` → 末行光标 + `matchScrolledTailOffset`**。

### 4.2 事务器 `stageAndSubmitComposer`（`packages/plugin-api/src/kit/surface-composer.ts`）
在单次终端交互锁内统一执行 5 步事务：
1. **Precheck**：核对绑定、`!passwordInput`、主输入框空/占位、可选 `bracketedPaste` 检查。
2. **Fence**：调用方执行 `commitDispatchFence`；栅栏之前失败可安全重试，之后绝不自动重投。
3. **Stage**：逐段粘贴并经事件唤醒验证 `DraftCodec` 完整匹配，支持附件增量标记核对。
4. **Safe Withdraw（仅 Enter 之前）**：粘贴残缺/超时/被打断时调用升级版 `wipeOwnedComposer`（事件唤醒替代固定 sleep，强制禁止 `C-c`，每键前重验己方前缀与前台空闲），返回 `withdrawn_clean` / `left_dirty` / `turned_busy`。
5. **Commit**：
   - `mode: 'single'`（Claude / Grok）：校验后只发一次 Enter；Claude 未在首租约内落定时释放锁并由事件驱动 `submitLate` 续等。
   - `mode: 'guarded_retry'`（Cursor / Antigravity）：带 `minResendGapMs` 防 PTY 合并冷却（Cursor 2000 ms 防 `\r\r`）、瞬态空页脚跳过、以及每轮补发前的 `isTaken()` 与 `abortOverlay(frame)` 守卫（Antigravity `choiceOpen` 防 180 ms 弹窗误选）。

## 5. 统一闭环走屏引擎（`packages/plugin-api/src/kit/surface-navigation.ts`）

- `SurfaceNavigationOptions` 新增可选事件唤醒器 `watch` 与粘贴器 `paste`，`observeRedraw` 在收到新帧推送后立即复核节点与修订号，消除 40 ms 固定轮询。
- `SurfaceNavigationEdge` 支持复合文本编辑步骤（如自由文本回答与对话框 `Other` 编辑），保证先核对焦点、再粘贴并验真、最后单次提交。
- `plugins/riffet/cursor/native/task-stop.ts` 的后台任务停止流程迁入声明式 `SurfaceNavigationGraph`（`Down → Enter → k → Escape`），补齐已验证版本门禁与每步验帧回退。

## 6. 漂移闭环 v2 与确定性 Trace 回放

### 6.1 `SurfaceDrift v2`（`packages/plugin-api/src/kit/surface-drift.ts`）
- 移除 `z.enum(['claude', 'cursor', 'antigravity'])` 硬编码，改用 `@contracts` 既有 `isNativeBackendId` 校验（同时接受全部内置后端与 `riffet.grok` 等插件 Agent ID，继续拒绝非法或疑似凭据字符串）。
- 增补可选动作上下文：`op`（`observe | paste | enter | wipe | navigate`）、`stage`、`modes`（仅布尔位 `bracketedPaste` / `passwordInput`），保留原有 SHA-256 布局指纹、12 KiB/样本、64 KiB/文件、0600 权限与零业务正文脱敏不变量。

### 6.2 `SurfaceTrace` 与 SOTA 故障注入门禁（`packages/plugin-api/src/kit/surface-trace.ts`）
- 统一脱敏 Trace 格式（asciicast v2 兼容 JSONL），支持经无头 `riffet-mux replay` 或纯帧序列进行跨平台确定性回放。
- 建立 `surface-sota.test.ts` 与 `mux-sota.test.ts` 故障注入门禁，强制验收：
  1. `passwordInput=true` / `bracketedPaste=false` / `surfaceEpoch` 变更下**误写入 = 0**；
  2. 非己方草稿、焦点偏移、半帧未闭合下**误擦除 = 0**、**盲按 Enter = 0**；
  3. 180 ms 审批弹窗与冷恢复延迟下**不误选、不重复提交**；
  4. 同一 Trace 在跨运行回放中逐格、逐决策 100% 一致。

## 7. 多服务器、Mac 客户端范围与插件兼容

- **插件 API 兼容**：`AgentTerminals.watchSurface?`、`AgentTerminalControl.surfaceFrame?(options?)` 以及 `CellGridRow` / `TerminalSurfaceFrame` / `SurfaceDriftSample` 的所有新增成员全部可选，100% 满足 `packages/plugin-api/src/released-compat.ts` 向后兼容守卫。
- **Mac 客户端范围**：Mac：不新增原生页面（Surface 属服务端执行面，Web/Mac/Mobile 共享其状态输出与更低的交互延迟）。
- **多服务器清单**（按 [多服务器适配规范](guide/multi-server.md) §2）：
  1. 归类：终端与自动化事务运行在持有终端的本机服务端，属于 A 类工作对象的本地执行引擎；本机漂移样本属于 B 类诊断数据。
  2. 路由与控制权：不新增 `/api/*` 路由或跨服务器写操作，不改变链接策略，不新增入口缓存或 MCP 工具。

## 8. AIF 设计前置核对与所有权五问（AIF §5.1.1–§5.1.2）

**四句核对**
1. **复用**：底层复用 `crates/riffet-mux` 既有 `watch_surface` / `ghostty_render_state` / `AsciicastRecorder` 与 `TerminalService.watchSurface`、`SurfaceFrameCache`、`TerminalLock`、`AwakeClock`；上层在 `packages/plugin-api/src/kit/` 原位演进 `SurfaceTracker` / `navigateSurface` / `wipeOwnedComposer` / `SurfaceDrift`，经 `@riffet/plugin-api/kit` 同源供给核心与插件。
2. **所有权**：`TerminalService` 独占每终端底层 `watch_surface` 引用计数与热缓存；各驱动的 `SurfaceSession` 独占该会话的 `SurfaceTracker` 与监听句柄；`ComposerTx` 与 `navigateSurface` 仅在单次 `withInteraction` 锁内无状态运行并随锁释放。
3. **减法**：收敛 5 份重复 `SurfaceReader`、拆除 `TerminalDialogObserver` 独立 1500 ms 盲轮询、以 `watchSurface` 事件唤醒替代四大驱动 60/80/100/200/500/750 ms 轮询等待、将 `Cursor task-stop.ts` 裸按键循环迁入 `navigateSurface`、将 `Claude wipeComposer` 收口进 `wipeOwnedComposer`。
4. **验证**：全量跑通 `crates/riffet-mux` 集成测试、`apps/server/src/terminal/mux-sota.test.ts`、`packages/plugin-api` Surface SOTA 故障注入测试、`agent-host` / `claude` / `cursor` / `antigravity` / `grok` 全部单测与回放、以及 `pnpm typecheck` / `check:plugins` / `check:layers` / `check:modules` / `check:docs`。

**所有权五问**

| 对象 | 谁创建 | 谁写 | 按什么身份索引 | 谁释放 | 晚到结果写给谁 |
| --- | --- | --- | --- | --- | --- |
| `SurfaceSession` | 各 Agent 驱动会话运行时 | 所属驱动的观察回调与锁内采帧 | `(sessionId, terminalId, epoch)` | 换绑终端、终端退出或运行时 `dispose` / `detach` | 核对 `(terminalId, epoch, paneId, streamId)` 且 `frameId > lastFrameId`，旧帧丢弃 |
| `ComposerTx` / `navigateSurface` 事务 | 单次 `send` / `respond` / `stopTask` 持锁进入 | 当前事务协程独占 | `(terminalId, epoch, writeRevision)` | `withInteraction` 退出即释放 | 锁失效或 `epoch` 变化即抛 `TERMINAL_INTERACTION_STALE` |
| `SurfaceDrift v2` 本地样本 | 驱动未知超时或提交阻塞时 | `apps/server/src/surface-drift.ts` 原子落盘 | 布局 SHA-256 指纹 `id` | `compactSurfaceDrift` 按 TTL 与 16 条/64 KiB 预算淘汰 | 过期或畸形条目在读取/压缩时丢弃 |

## 9. 分期落地与验收跟踪

| 阶段 | 核心交付 | 状态 |
| --- | --- | --- |
| **P0 · 原生传感与契约接缝** | `riffet-mux` 透出 `modes`/`surfaceEpoch`/`rowId`/`dirty`、写入返回 `outputRevision`、原子 `requireBracketedPaste`/`expectSurfaceEpoch`、`watchRowsFromBottom`、多轨录制与 `replay`；`AgentTerminals.watchSurface?` 桥接；`SurfaceDrift v2` 解除三后端硬编码 | 已完成 |
| **P1 · 事件感知与单主观测** | `SurfaceSession` + `SurfaceTracker` 消费 `passwordInput`/`rowId`/`dirty`；`TerminalDialogObserver` 与 `NativeInteractions` 接入事件唤醒 | 已完成 |
| **P2 · 声明式输入事务器** | `DraftCodec` + `stageAndSubmitComposer` + 事件化 `wipeOwnedComposer` 接入 Claude / Grok / Antigravity / Cursor | 已完成 |
| **P3 · 统一闭环走屏器** | `navigateSurface` 事件化唤醒 + 文本编辑支持；`Cursor task-stop.ts` 迁入声明式导航图 | 已完成 |
| **P4 · 确定性 Trace 与 SOTA 门禁** | `surface-sota.test.ts` + `mux-sota.test.ts` 故障注入与无头 `riffet-mux replay` 确定性验证，全量检查通过 | 已完成 |
