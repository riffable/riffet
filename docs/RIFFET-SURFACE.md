# `riffet-surface`：终端语义平面与受控人机交互引擎（v2）

日期：2026-12-15（承接 2026-12-13 P0–P4 底座，完成 S1–S4 架构升级与全仓收口）。关联 [RIFFET-MUX.md](RIFFET-MUX.md)、[RIFFET-PROCESS.md](RIFFET-PROCESS.md)、[RIFFET-INDEX.md](RIFFET-INDEX.md)、[RIFFET-PROSE.md](RIFFET-PROSE.md)、[RIFFET-TERMINAL.md](RIFFET-TERMINAL.md)、[TUI-SURFACE.md](TUI-SURFACE.md)、[CLAUDE-GLASSPANE.md](CLAUDE-GLASSPANE.md) 与 [cli-compat.md](guide/cli-compat.md)。

## 0. 在 Riffet 五大底座中的角色与硬边界

Riffet 的每块基础设施都独占一类事实的唯一权威并向全栈多个消费者同源供给：`riffet-process` 负责进程实例真值，`riffet-mux` 负责物理终端与 VT 真值，`riffet-index` 负责工作区结构与变更真值，`riffet-prose` 负责富文本语义与可见坐标真值。**`riffet-surface` 是紧贴 `riffet-mux` 之上的「终端语义与受控人机交互面（Semantic Terminal Plane）」**：把 `libghostty-vt` 的物理单元格网格实时投影为当下可证明的界面结构、控件、焦点与稳态，并向上同时服务四类消费者：

1. **内置与插件 TUI Agent 驱动**（Claude Code、Cursor、Antigravity、Grok Build 与仓外插件）；
2. **`agent-host` 共享前台交互层**（[interactions.ts](../apps/server/src/agent-host/interactions.ts) 与 [terminal-dialogs.ts](../apps/server/src/backends/shared/terminal-dialogs.ts)）；
3. **`riffet-mcp` 受控终端协作工具**（[terminal-tools.ts](../apps/server/src/riffet-mcp/terminal-tools.ts)，与 [BROWSER.md](BROWSER.md) 形成对称双翼）；
4. **`cli-compat` TCK 录制回放与漂移闭环**（[surface-trace-capture.ts](../scripts/cli-compat/surface-trace-capture.ts) 与 `riffet-mux replay`）。

| 决策项 | 定稿方案 | 依据与边界 |
| --- | --- | --- |
| 原生与 TS 边界 | **物理传感、原子写守卫与无头 VT 重放放 `crates/riffet-mux`（Rust）；语义模型、控件积木与事务引擎放 `packages/plugin-api/src/kit/`（TS）** | CLI UI 规则周级演进且由内置/仓外 TS 插件声明；只有 `riffet-mux` 拥有零 TOCTOU 的实时模式位（`?2004`/`stty -echo`）、`?2026` 帧闭合、原子写回执与逐格确定性 VT 重放。 |
| 进程与包模型 | **零新增 daemon、零新开 workspace 包** | 复用每终端单 `riffet-mux` 宿主与单 Unix socket；TS 语义引擎在 `@riffet/plugin-api/kit` 原位模块化演进，遵循 `scripts/check-plugin-boundaries.mjs` 与 `released-compat.ts` 向后兼容守卫。 |
| Glasspane 契约 | **水平触发（GP-2）+ 未知即明示（GP-3）+ 分租约短锁（GP-4）+ 具名结算（GP-5）+ 写 ≠ 送达（P3）** | 严禁外部累加影子状态机；每次写入均基于当下新鲜物理帧做前置证明，Surface 止步于物理/UI 提交证明，回合历史与 Run 结算仍唯一归属 Journal 与 `SessionActor`。 |
| 架构分层纯洁性 | **驱动层声明语义，内核层零厂商名（P2）** | `agent-host/interactions.ts` 使用中性选项（`approvalDialogScrolls`、`dismissFeedbackPrompt`）并优先消费 `overscanAboveRows` 与物理守卫，不向非滚动后端泄漏厂商特判。 |

---

## 1. 五层闭环架构

```text
  [Agent 驱动 & 仓外插件]       [agent-host (rank 2)]       [riffet-mcp/terminal-tools]    [cli-compat TCK]
   声明 Profile / Widgets       加盐 ID / Revision 复核      同项目权限 / 密码移交           失败自动留证与
   DraftCodec / NavGraph        与防重放回执（中性契约）      通用语义快照 / terminal_act     离线确定性回放
              │                          │                              │                         │
              └──────────────────────────┴──────────────┬───────────────┴─────────────────────────┘
                                                        ▼
  Riffet Surface（packages/plugin-api/src/kit/surface*.ts）
  ├── 4. 统一 Trace & Replay：.cast (o/r/k/p/m) + 脱敏决策轨 'd' + 无损 SGR 序列化
  ├── 3. 声明式场景事务器：stageAndSubmitComposer<TState> + confirmSubmittedComposer
  │                       + navigateSurface（写回执锚定）+ runInterruptTransaction
  ├── 2. 两层语义 IR：GenericSurfaceScene（CLI 无关）→ TuiSurfaceProfile / Widget Locators
  └── 1. 动作与单主观测：SurfaceActuator（actKeys / actPaste）+ SurfaceSession（observePushed / watchResolved）
                                                        │
  Server 终端接缝（apps/server/src/terminal/ + plugin-backend.ts）
  └── TerminalWriteReceipt 贯通 + overscanAboveRows/overscanBelowRows + SurfaceWatchHub ROI 聚合
                                                        │
  Riffet Mux（crates/riffet-mux，Rust + libghostty-vt）
  └── SurfaceFrame（rowId / dirty / softWrapped / modes / cursorVisualStyle / passwordInput）
      + 原子守卫 paste/send_keys + watch_surface + .cast 录制 + headless replay
```

---

## 2. 核心设计规格（S1–S4）

### 2.1 S1 · 物理接缝贯通与推帧直消费
- **写回执全链路贯通**：`TerminalWriteReceipt { bytesWritten?, outputRevision?, surfaceEpoch? }` 定义在 `packages/plugin-api/src/kit/surface-grid.ts`，经 `MuxTerminalHost` → `TerminalService.withInteraction`（新增可选 `writeKeys` / `writePaste`，保留 `keys` / `paste` 返回 `Promise<void>` 100% 兼容）→ `PluginBackendDriver` → `AgentTerminalControl` 透传；顶级 `TerminalService.paste` / `sendKeys` 同步支持可选 `MuxPasteOptions` / `MuxSendKeysOptions`。
- **完整超扫保留**：`apps/server/src/terminal/mux-surface.ts#partitionMuxRows` 同时保留视口上方 `overscanAboveRows` 与视口下方 `overscanBelowRows`（按 `viewportY` 升序），`surface-frame.ts` 计入缓存内存预算。
- **单主推送直消费与 ROI 节流**：
  - `SurfaceSession`（`surface-session.ts`）新增 `observePushed(frame, binding, options?)`、`watchResolved(...)` 与 `afterReceipt?: TerminalWriteReceipt`，并自动继承 `TuiSurfaceProfile.watchRowsFromBottom` / `overscanAbove` 默认值。
  - Claude（`screen-watch.ts`）、Cursor（`service.ts` / `pane-status.ts`）、Antigravity（`poll.ts`）与 Grok（`runtime.ts`）四个稳态观察器均改为**直接消费 `watchSurface` 推送帧**，消除“推帧后扔掉再发一次 `fresh: true` RPC”的双重开销；四家驱动的交互/等待窗口统一启用 `watchRowsFromBottom: 18` 隔离高频日志滚屏（Claude 稳态保留全视口以保障 `output_growth` 观测，Grok 启动阶段保留全视口以识别全屏信任弹窗、就绪后切入 ROI）。
  - 修复 Grok `txControl`（`plugins/riffet/grok/send.ts`）与 Cursor `strictInputHandle`（`plugins/riffet/cursor/native/strict-input-handle.ts`）静默丢弃写守卫选项的缺陷。

### 2.2 S2a · 两层语义 IR、控件积木与统一动作管线
- **Layer 1 通用语义表面 IR（`packages/plugin-api/src/kit/surface-scene.ts` + `surface-widgets.ts`）**：
  - `extractSurfaceScene(frame, prev?)` 在零厂商规则下提取 `GenericSurfaceScene`：模式位、安全状态（`passwordInput` / `syncActive` / `paneDead`）、`focus`（硬件光标与 `cursorVisualStyle` / 单格反显软件光标 / 高亮选中行）、`boxes`（Unicode 4 族框线与 `findBackgroundBands` 色带容器）、`choiceLists`（复选/编号/光标前缀/反显样式菜单）、`motion`（基于 `frame.dirty` / `row.dirty` / `rowId` 的增量运动归因）及 `busyHint`。
  - `formatSurfaceSceneForAgent(scene, frame, options?)` 产出脱敏、受字符预算约束的语义快照；`passwordInput === true` 时故障关闭（`handoffRequired: true`，剥离全部视口与控件正文）。
  - 可复用积木：`locateBoxedPrompt`（支持滚动条排除与 `SurfaceAnchor` 防正文劫持）与 `serializeGridRowsWithSgr`（无损增量 SGR 序列化，供录制脚本在 `riffet-mux` 下完整保真样式）。
- **Layer 2 物理感知优化（`packages/plugin-api/src/kit/surface.ts`）**：
  - `TuiSurfaceProfile` 新增可选 `watchRowsFromBottom?` 与 `overscanAbove?` 声明；
  - `SurfaceTracker` 消费 `frame.dirty === 'none'` 与显式 `row.dirty === false` 跳过未变状态区哈希并防止伪动态误判，`block_hollow` 光标在无软件光标时作为非聚焦线索。
- **统一动作执行器与打断事务器（`packages/plugin-api/src/kit/surface-actuator.ts`）**：
  - `actKeys` / `actPaste` 强制执行 `Precheck(!passwordInput, !paneDead, !syncActive, expectSurfaceEpoch, verifiedVersions, requireBracketedPaste, canAct)` → `FencedWrite(writeKeys/writePaste => receipt)` → `AnchoredWait(isAfterWriteReceipt, !syncActive, stableMs)` → 具名结果 `SurfaceActionResult<T>`。
  - `runInterruptTransaction` 统一封装 TUI 打断：每轮写入前复核 `verifyTarget`、支持 `minRepeatGapMs` 防二次 `Ctrl+C` 杀进程冷却（冷却期内仍监听事件提早结算）、`expectSurfaceEpoch` 守卫与写回执锚定。
- **泛型分租约输入事务器与守卫走屏（`surface-composer.ts` / `surface-navigation.ts`）**：
  - `stageAndSubmitComposer<TState>` 支持 `read` 返回强类型 `state?: TState` 透传至全部钩子与结果、优先走 `writePaste`/`writeKeys` 并以 `isAfterWriteReceipt` 锚定确认、新增 `stageRetries`（冷恢复丢字自动安全擦除+退避重贴）与 `PasteStep.zone` 区域限定；
  - 新增锁外晚确认器 `confirmSubmittedComposer<TState>` 显式支持 GP-4 分租约模式；
  - `navigateSurface` 新增 `writeKeys` / `writePaste`，自动下发 `expectSurfaceEpoch` 与 `requireBracketedPaste` 并用写回执锚定重绘。

### 2.3 S2b · 四大 TUI 驱动与共享对话层全面收口
- **Grok Build（`plugins/riffet/grok/`）**：`send.ts` 迁入 `stageAndSubmitComposer<GrokSurface>`（移除闭包 `lastSurface` 侧信道与 `interruptedBeforeEnter` 异常 hack，补通原子守卫与写回执）；`control.ts` 迁入 `runInterruptTransaction` 接通事件唤醒与 1.5 s 防退出冷却。
- **Antigravity（`plugins/riffet/antigravity/`）**：复活并对齐 `AGY_DRAFT_CODEC: DraftCodec<AgySurface>`，新增限定输入框区域的 `composerImageMarks`，将 `send.ts` 多步图片+正文粘贴、Enter 前擦除撤回与 180 ms 审批弹窗守卫的 `guarded_retry` 全量迁入 `stageAndSubmitComposer<AgySurface>`。
- **Cursor（`plugins/riffet/cursor/`）**：统一 `SurfaceSession` 与 `SurfaceTracker`；导出 `CURSOR_DRAFT_CODEC`；将 `input-delivery.ts` 迁入 `stageAndSubmitComposer<CursorSurface>`（含 `stageRetries` 冷 `--resume` 重试、50 ms 分块防合并与 2 s Enter 冷却），将 3 套手写草稿清理收口为单套 `wipeOwnedComposer`；`interrupt.ts`、`terminal-steer.ts` 与 `task-stop.ts` 全部接入 `watchSurface` 唤醒与 `writeKeys`/`expectSurfaceEpoch`。
- **Claude Code（`apps/server/src/backends/claude/`）**：导出 `CLAUDE_DRAFT_CODEC`；全链路接入 `writePaste`/`writeKeys`（`requireBracketedPaste`、`expectSurfaceEpoch`、写回执锚定，含 `SURFACE_EPOCH_MISMATCH` 零字节安全重验）；`sends.ts#submitLate` 与 `screen-watch.ts#respondScreenDialog` 用事件化 `waitFor` 替换手写 `waitNext`；`stops.ts` 接入 `watchSurface` + `statusWaiters` 合并唤醒与 `expectSurfaceEpoch`。
- **共享对话层（`apps/server/src/agent-host/interactions.ts` & `backends/shared/terminal-dialogs.ts`）**：保留实时 `TerminalSurfaceFrame`，遇 `passwordInput` 故障关闭；支持中性选项 `approvalDialogScrolls` / `dismissFeedbackPrompt`（保留旧名兼容别名），优先从 `frame.overscanAboveRows` 恢复长审批历史再回退 `screen({ scrollback })`；所有按键与「Other」粘贴走 `writeKeys`/`writePaste` + `expectSurfaceEpoch`/`requireBracketedPaste` + 回执锚定；`TerminalDialogObserver` 活跃推流期仅做内存态授权核验，不再重复拉帧。

### 2.4 S3 · 统一 `.cast + Decision` Trace 与确定性回放
- **事件契约对齐**：`packages/plugin-api/src/kit/surface-trace.ts` 对齐 Rust `riffet-mux` 的 `'m'` 脱敏鼠标轨，新增 `'d'` 脱敏决策/断言轨（`SurfaceDecisionRecord`、`formatDecisionEvent`、`parseDecisionEvent`、`replaySurfaceTrace`）。
- **彻底清退 `tmux` 与有损纯文本录制**：
  - `scripts/record-claude-frame-io.ts` 在 `frame.grid.styleAvailable` 时改用 `serializeGridRowsWithSgr(frame.grid)` 无损保留 SGR 样式与原生帧元数据；
  - `scripts/record-cursor-frames.ts` 彻底移除 `tmux` 调用（0 处残留），改为直连 `riffet-mux` Unix socket `surface_frame` RPC 或通过 `--trace <file.cast>` 经 `riffet-mux replay --at-actions` 生成脱敏夹具。
- **`cli-compat` 失败留证与离线复现**：新增 [surface-trace-capture.ts](../scripts/cli-compat/surface-trace-capture.ts) 并从 [drift.ts](../scripts/cli-compat/drift.ts) 导出 `exportSurfaceFailureTrace`，输出 `0700`/`0600` 权限、受字节预算约束、零明文凭据的 `.cast + 'd'` Trace，并通过 `replayTraceWithMux` 直连 `riffet-mux replay` 100% 逐格逐决策离线复现。

### 2.5 S4 · `riffet-mcp` 通用终端语义快照与受守卫交互
- `apps/server/src/riffet-mcp/terminal-tools.ts` 在 `terminal_read` 新增 `mode: 'surface'`，直接返回 `extractSurfaceScene` + `formatSurfaceSceneForAgent` 脱敏语义快照（`passwordInput` 时故障关闭并返回 `handoffRequired: true`）。
- 新增第 5 个固定原语 **`terminal_act`**（对称于 `browser_act`）：支持 1–20 步 `keys` / `paste`（含 `submit` 独立二次帧 Enter 守卫）/ `wait_quiet` / `wait_text`，强制校验独立项目 Shell、`agentWritable === true`、`!passwordInput`、`expectSurfaceEpoch`、`requireBracketedPaste`（多行）与 `TerminalWriteReceipt`，遇首个失败或密码态立即中止并附带最新语义快照。

---

## 3. AIF 所有权五问、多服务器与插件兼容

| 对象 | 谁创建 | 谁写 | 按什么身份索引 | 谁释放 | 晚到结果处理 |
| --- | --- | --- | --- | --- | --- |
| `SurfaceWatchHub` 物理推流 | `TerminalService` 按终端懒建 | 唯一 `mux` 事件循环回调 | `terminalId` | 末位订阅者退订或终端退出 | 核对 `(epoch, outputRevision)`，乱序/旧帧丢弃 |
| `SurfaceSession` / 驱动单主观测 | 各 Agent 驱动会话运行时 | 所属单主推送回调与锁内复核 | `(terminalId, epoch, paneId, streamId)` | 换绑终端、终端退出或 `dispose()` | 绑定不符或 `frameId <= lastObservedFrameId` 丢弃 |
| `SurfaceActuator` / 事务锁内阶段 | 单次操作持 `TerminalLock` 进入 | 当前事务协程独占 | `(terminalId, epoch, writeRevision)` | 退出 `withInteraction` 立即释放 | `epoch` 变化抛 `TERMINAL_INTERACTION_STALE` |
| `confirmSubmittedComposer`（锁外晚确认） | 锁内 Enter 返回写回执后移交 | 订阅 `watchSurface` 推送 | `(runId, terminalId, epoch, writeRevision)` | 确认、取消、超时或换绑 | 绑定或 `runId` 变更即退，绝不补发 Enter |
| `SurfaceTrace` / `SurfaceDrift` 样本 | `cli-compat` 失败或本机漂移升级 | 原子脱敏落盘器（`0600`） | 布局 SHA-256 指纹 / 场景 ID | TTL 与 `budgets.ts` 预算淘汰 | 畸形或超预算条目在读写时丢弃 |

- **插件 API 兼容**：`TerminalWriteReceipt`、`overscanBelowRows`、`AgentTerminalControl.writeKeys?`/`writePaste?`、`TuiSurfaceProfile.watchRowsFromBottom?`/`overscanAbove?` 及所有新增导出均严格可加，通过 `pnpm check:plugins` 与 `pnpm gen:plugin-api:check`。
- **多服务器与 Mac 范围**：Surface 属 A 类会话与项目 Shell 的本机执行引擎，不新增跨服写路由，不改变链接策略；Mac 不新增原生页面，四端统一受益于更低交互延迟、更高投递安全性与 `terminal_act` 协作能力。

---

## 4. 分期交付状态

| 阶段 | 核心交付 | 状态 |
| --- | --- | --- |
| **P0–P4（v1 底座）** | `riffet-mux` 原生帧、`watch_surface`、原子守卫、`SurfaceSession`、`stageAndSubmitComposer`、无头 `replay` 与 `surface-sota` 基础门禁 | 已完成 |
| **S1 · 接缝与直消费** | `TerminalWriteReceipt` 全链路贯通、`overscanBelowRows` 保留、Grok/Cursor options 透传修复、四大驱动推送帧直消费与 `watchRowsFromBottom` 节流 | 已完成 |
| **S2a · v2 引擎内核** | `GenericSurfaceScene` IR、Widget Locators、`serializeGridRowsWithSgr`、`SurfaceActuator`、`runInterruptTransaction`、泛型 `stageAndSubmitComposer<TState>`（含 `stageRetries` 与锁外 `confirmSubmittedComposer`）、`navigateSurface` 回执守卫 | 已完成 |
| **S2b · 全栈收口** | Claude / Cursor / Antigravity / Grok 四大驱动与 `agent-host/interactions.ts` + `terminal-dialogs.ts` 全面接入写回执守卫、事件唤醒与 `overscanAboveRows` | 已完成 |
| **S3 · 统一 Trace 闭环** | `.cast` 对齐 `'m'` + 新增 `'d'` 决策轨、`record-cursor-frames.ts` 彻底去 `tmux`、`record-claude-frame-io.ts` 无损 SGR、`cli-compat` 失败留证与 `riffet-mux replay` 确定性回归 | 已完成 |
| **S4 · 通用终端 MCP** | `terminal_read({ mode: 'surface' })` 脱敏语义快照 + 受守卫的 `terminal_act` 交互式 TUI 动作原语 | 已完成 |
