---
module: plugins.antigravity
recordings: fixtures
verify:
  - pnpm check:plugins
  - npx vitest run plugins/riffet/antigravity
---

## 职责

Riffet 官方 Antigravity Agent 后端插件：接入 Antigravity CLI 运行时与转录流解析。

## 入口

- `transcript.ts#AntigravityTranscriptSource`：转录解析、subagent 关联与 checkpoint compaction 读取。

## 不变量

- 只依赖 `@riffet/plugin-api` 公开契约，不反向导入 `apps/server`。
- 处理 `CHAINED` / `EARLY_CONTINUE` 与 subagent 关联变更时必须补脱敏回归夹具，避免破坏历史回填与压缩恢复。
- `send.ts#dispatch` 提交前查原生状态、附件和选择面板；仅当宿主确认上次 Enter 入队前被拒才重新核验一次。提交后释放写权，由 `poll.ts#markSubmitted` 接管；原界面即使保留正文也可能已出现审批。
- 普通会话主动发送可替换未提交输入：仅 `request.replaceInput === true`、确认处于本会话可编辑主输入框且原生前台空闲时，`send.ts#dispatch` 才在同一次独占中重置；清空文字和附件后提交写入栅栏，再粘贴和按 Enter。
- 普通投递只检查输入框响应、附件数和按键目标；未成功提交的内容保留在输入框，投递由原生 USER_INPUT 回执确认。`composer.ts#wipeComposer` 供 MCP 面板命令清理，禁止发送 `C-c`（agy 1.5.18 连按两次会退出）。
- 只读恢复核对（`backend.ts#verifyRelease`）不能因终端抽屉开关导致 `epoch` 递增就永久拒收：改为屏读前后核对进程归属（`runtime.ts#owned`）、当前终端 `epoch` 与会话绑定；首轮未绑 `nativeSessionId` 时也可凭启动 nonce 核对放行。

## 外部行为

- 首次发送可能先打开 MCP 面板等工具加载；准备和提交共用终端独占期限，准备超时在登记正文投递前返回忙碌。
- agy 1.5.31 独立附件栏紧邻输入框上边框；两次 Escape 清空文字和附件（含折叠和光标在中间的文字），重置后复查空白和附件栏，任何残留都阻止本次粘贴。
- 首次连接和重连由宿主按启动标记、参数、工作目录核对进程，`poll.ts#connect` 只尝试该进程的回环监听端口；带凭据的 Heartbeat 成功后复查终端归属和 PID，换绑立即关闭连接。
- 1.5.25 输入框下方活动任务栏（active-items tray）除 `● [HH:MM:SS]` 后台 shell 外，还列运行中的 `Agent(<type>)` subagent 与 `Swarm(<title>)`；`composer.ts#taskBlock` 须识别这些行并与菜单/选项/问卷（`ANTIGRAVITY_SURFACE_PROFILE` 的 `overlayRegions`）互斥，否则主回合空闲但后台 subagent 在跑时会被 `locateComposer` 误判 `missing_composer`，8 秒后触发「等待终端操作」。
- 文件编辑的增删行取自已完成步骤原生 `FileEdit.diff.unifiedDiff.lines`；实时流和 SQLite 共用同一转换，历史回填写回原工具结果并保留回合结束状态。
- 命令审批带 `persistSuggestionType: PERSIST_SUGGESTION_TYPE_SUGGESTED` 与 `suggestedPersistPattern` 时给四项：允许一次、本对话允许（回包 `persistGrants.allow: ["command(<前缀>)"]`）、始终允许（同一回包，并把规则写入数据根 agy settings.json 的 `permissions.allow`，与 TUI 第 3 项一致；1.5.25 实测服务端不因 `scope` 落盘，保存由客户端做）、拒绝。其他审批（如工作区外写文件）仍只给允许、拒绝。回执比对 `allow` 与 `persistGrants`。
- 解析 Antigravity CLI 外部转录与检查点格式，经 `AgentLaneWriter` 交付服务端时间线。
- `backend.ts#dispatchHold` 同步读当前运行时和配置版本：终端交互占用返回 `attention`，启动/执行/停止/等待重启返回 `turn_running`，已连接且确认空闲返回 `null`；暂存输入不影响空闲判断。显式配置待应用时空闲重启，后台外观重启在有暂存输入时等待且不挡队列；离线或无运行时时由核心按状态决定是否派发。
- `control.ts#interrupt` 确认结果后立即调 `onConfirmed` 再刷新状态；停止前已结束的回合保留原生结果；首轮未绑定时保留暂存输入，按原生状态确认停止。
- 成员用独立配置目录时，从用户自己目录复制 agy 缓存里的引导完成记录，避免停在首次引导页；走 API Key 的 profile（无 Google 登录）在宿主无缓存或普通会话首次启动时直接预写完成标记，仅在 1.5.18 起已验证版本范围生效（`config.ts#ONBOARDING_CACHE_RANGE`），未验证版本退回原生引导页并挂起队列（`poll.ts#awaitingSetup`）。
- 启动生成的 `--settings` 覆盖层按会话 `terminalAppearance` 明暗检查用户配置的 `colorScheme`，仅深浅色冲突时映射到同系列对应方案（不改用户原文件）；深浅色切换经 `relaunchForAppearance` 等空闲重建终端。

## 排障

- CLI 版本正常但启动失败：先看 `config.ts#agyLaunchConfig` 解析出的模型源错误；可用性探测和启动都要求所选源提供 Gemini 端点。模型目录单独读取，失败交宿主保留已选模型并显示原因。
- 并行投递偶发准备阶段失败：`runtime.ts#owned` 对 OS 进程树、argv 或工作目录未查完的 `undefined` 返回 `CLI_BUSY`，由写入栅栏前的派发退避重查；完整查验后无唯一匹配进程才累计归属失败，未知归属期间不写输入。显式停止在原终端锁内也重查未知归属，避免一次 OS 查询未完成就回收健康 CLI；完整查验的归属冲突仍拒绝。取消 RPC 成功后报告原 cascade 和 execution 的 `onAccepted`，继续等原执行结束记录。空闲轮询（`poll.ts#poll`）遇瞬态 `CLI_BUSY` 或单次抓屏缺失时保留 RPC 与流、留待复查，不进 `pollFailed` 把会话翻成 `starting`。
- 常驻成员执行 `/new` 后下条消息一直排队：查 `send.ts#newTopic`，先解绑旧话题和终端再停旧 CLI；调度器收到旧终端退出才知道它已不属本次命令。
- 审批卡报「题目已更新」、回合记 `cancelled/turn_outcome_unknown`、`server.log` 每 30 秒刷 `[journal] rebuild reason: identity-changed`：在同数据根其他会话的 `agy.log` 查 `Resuming N conversation(s) interrupted by server restart`。agy 1.5.18 会接管别的进程正在跑的对话并改写轨迹，1.5.25 起不会；启动时 `launch.ts#assertSharedRootSafe` 对低于 `AGY_SHARED_ROOT_MIN_VERSION` 且同根已有活会话的启动报 `AGY_UPDATE_REQUIRED`，附实测与最低版本。
- Auto 下工作区编辑仍逐次审批：在该次启动 `agy.log` 查 `auto mode is unavailable, falling back to default`，确认 agy 回退 Agent；状态行可能省略默认模式。回退只归这次启动，保存的模式供下次用；用 `pnpm record antigravity auto-mode-fallback < agy.log` 录制两条脱敏诊断。
- 压缩或子 Agent 转录缺失：排查 `transcript.ts#AntigravityTranscriptSource` 并跑 `npx vitest run plugins/riffet/antigravity`。
- 首条消息卡 `uncertain` 且「检查状态」/停止/删除终端死锁：依次核对 `backend.ts#verifyRelease`、`control.ts#interrupt`（区分终端已退出、首轮未绑定时保留同文草稿与真实未确认提交）及 `send.ts#dispatch`。
- agy 原生状态报 `idle` 但问卷或菜单弹窗仍占终端：`poll.ts` 对这类弹窗及持续 8 秒无法判定的画面发 `phase: 'attention'` 与 `requiredAction: { reason: 'terminal', target: 'terminal' }`；`send.ts`/`control.ts` 经 `SurfaceSession.withInteraction` 屏蔽发送和中断期间的推送帧，提交后用 `pendingSubmit` 等原生状态更新。
- Linux 等环境 `$HOME` 或 `stateDir` 祖先目录为符号链接导致首发即报 `AGY_NOT_RUNNING`：构造与激活时须先把 `stateDir` 规范化为物理路径，否则 `lifecycle.ts#readSavedLaunch` 经 `bridge.ts#safeDirectory` 校验祖先软链被拒并静默返回 `undefined`。
- 空输入框无 placeholder（如 `accept-edits` 模式）时 `riffet-mux` 裁掉行尾默认样式空白，`rowText` 仅含 `">"` 而硬件光标在列 2；`composer.ts#locateComposer` 须按单元格列位（`>` 后预留一列空白）而非 `rowText` 正则长度算 `input.left`，否则 `SurfaceTracker` 因 `cursorX !== input.left` 把空输入误判有草稿而误触发重置。
- 矮窗长稿抬高输入框，首个重绘帧可能被判 `output_growth`：`send.ts#dispatch` 在独占交互内逐帧更新 `SurfaceTracker`，画面稳定后再复核提交条件。
- agy 1.5.31 落定后的 `startedAt`/`finishedGeneratingAt`/`completedAt` 三个时间戳完全相同，单靠 `startedAt` 会让 `durationMs` 归零：`transcript.ts` 在 `startedAt >= endedAt` 时回退 `createdAt`；`Runtime` 与 `AntigravityTranscriptSource` 共享同一个 `run-metrics.ts#AgyRunMetrics`，在 `poll.ts#readStream` 收到每帧时记录可见增量的 `stream` 窗口并发出节流实时估算。结算时仅当 provider `outputTokens` 与可见文本匹配且无 `toolCalls` 才沿用 `stream` 窗口；若含 `toolCalls` 或 `thinkingOutputTokens`/总输出远高于可见估算（如 `gemini-helium` 的折叠思考摘要），则回退 `createdAt → finishedGeneratingAt`（`window: 'transcript'`）以免分母偏短导致 TPS 虚高（含无 `runId` 的原生终端会话，但不调 `saveRunMetrics`）。
- 发送 `1. ...`/`[x] ...` 开头草稿或正文引用首次引导文案时误报「等待终端操作」：`composer.ts#ANTIGRAVITY_SURFACE_PROFILE` 经强制分区的 `overlayRegions` 隔离检测器——`fullscreen_absent` 仅在无输入框时检测首次引导页（`maxRows: 60`）与底部残留菜单（`maxRows: 16`），`composer_head` 结合 `context.footer` 只把无页脚复选框行判弹窗并拒绝编号草稿，`below_composer` 只扫输入框下方；`locateComposer` 要求上下边框等宽且底边下方无正文回合输出，配合 `SurfaceTracker` 的 `rowId` 锚点防跨帧正文劫持。
