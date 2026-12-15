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
- 处理 `CHAINED` / `EARLY_CONTINUE` 与 subagent 关联变更时，必须补脱敏回归夹具，避免破坏历史回填与压缩恢复。
- 提交输入后补按回车，只在原生证据（实时轨迹多出用户步骤或离开空闲、状态行报告忙碌或待确认）都显示 agy 还没收下、且最后一条边框线下没有编号选项（`composer.ts#choiceOpen`）时才按；画面上「输入框还留着这条」不够（`send.ts#inputTaken`）。agy 收下输入后会把这条回显在两条边框线之间，读起来像输入框里还有；模型回得快时，工具确认在第一次回车后约 180 ms 弹在下面，原生状态比画面晚到 200 ms 以上，补按的回车会选中「1. Yes」（1.5.22、1.5.23）。
- 输入撤回（`send.ts#dispatch`）只允许在首次按下 Enter **之前**（图片/文本粘贴未确认，且确认前台空闲、无额外附件残留、未产生对话且 composer 为空或经清空后静止无变动）。清空前核对草稿属于这次粘贴，然后才退回 `NATIVE_INPUT_NOT_TAKEN`；一旦按过 Enter 绝不撤回。
- 清空 Antigravity composer（`composer.ts#wipeComposer`）严禁发送 `C-c`（`agy 1.5.18` 连按两次 `C-c` 会直接退出），须在交互锁下先校验 `composer.ts#editableComposer`，再逐轮发送 `C-u`、`C-k`、`BSpace`。
- 只读恢复核对（`backend.ts#verifyRelease`）不能因终端抽屉开关导致的 `epoch` 递增而永久拒收；改为在屏读前后核对进程归属（`runtime.ts#owned`）、当前终端 `epoch` 与会话绑定，且首轮未绑定 `nativeSessionId` 时同样可基于启动 nonce 核对放行。

## 外部行为

- 首次连接和重连由宿主按启动标记、参数和工作目录核对进程，`poll.ts#connect` 只尝试该进程的回环监听端口。带凭据的 Heartbeat 成功后复查终端归属和 PID，换绑时立即关闭连接。

- 1.5.25 会在展开的草稿中把 Tab 变成四个空格，折叠后保留 Tab，并裁掉消息末尾的换行。输入区显示 `↑ N more lines` 时，核对约半个窗格高的可见尾部及末行的光标；禁止假设多行粘贴必然折叠，滚动校验从末尾反向对齐可见行（支持含空行或短行的多行长草稿）。
- 1.5.25 在输入框下方边框与底部横线之间的活动任务栏（active-items tray）不仅列 `● [HH:MM:SS]` 后台 shell 命令，也列运行中的 `Agent(<type>)` subagent 与 `Swarm(<title>)` 项。`composer.ts#taskBlock` 须一并识别这些行并与菜单/选项/问卷（`ANTIGRAVITY_SURFACE_PROFILE` 的 `overlayRegions`）互斥，否则主回合空闲但后台 subagent 仍在跑时会被 `locateComposer` 误判为 `missing_composer` 并在 8 秒后触发「等待终端操作」。
- 文件编辑的增删行取自已完成步骤的原生 `FileEdit.diff.unifiedDiff.lines`。实时流和 SQLite 共用同一套转换；历史回填写回原工具结果，保留回合的结束状态。
- 命令审批带 `persistSuggestionType: PERSIST_SUGGESTION_TYPE_SUGGESTED` 与 `suggestedPersistPattern` 时，卡片与 TUI 一样给四项：允许一次、本对话允许（回包 `persistGrants.allow: ["command(<前缀>)"]`）、始终允许（同一回包，另把该规则写进数据根下 agy 的 settings.json（`permissions.allow`），与 TUI 第 3 项一致；1.5.25 实测服务端不因 `scope` 落盘，保存由客户端做）、拒绝。其他审批（如工作区外写文件）的额外选项请求里看不出来，仍只给允许、拒绝。回执比对 `allow` 与 `persistGrants`。

- 解析 Antigravity CLI 外部转录与检查点格式，经 `AgentLaneWriter` 交付服务端时间线。
- `backend.ts#dispatchHold` 同步读取当前运行时和配置版本。终端交互占用时返回 `attention`，启动、执行、停止或等待重启时返回 `turn_running`，已连接且确认空闲时返回 `null`。离线或没有运行时时由核心按状态决定是否派发。
- `control.ts#interrupt` 确认结果后立即调用 `onConfirmed`，再刷新状态。停止前已经结束的回合保留原生结果。首轮未绑定且清空了未提交的草稿时返回 `input_retracted`。
- 成员用独立的配置目录时，从用户自己的目录复制 agy 缓存里的引导完成记录，免得 agy 停在首次引导页；走 API Key 的 profile（无 Google 账号登录）在宿主无缓存或普通会话首次启动时直接预写完成标记，仅在 1.5.18 起已验证版本范围内生效（`config.ts#ONBOARDING_CACHE_RANGE`），未验证版本退回原生引导页并挂起队列（`poll.ts#awaitingSetup`）。
- 启动生成的 `--settings` 覆盖层按会话 `terminalAppearance` 明暗检查用户配置里的 `colorScheme`，仅在深浅色冲突时映射到同系列对应方案（不改用户原文件）；深浅色切换经 `relaunchForAppearance` 等空闲重建终端。

## 排障

- CLI 版本正常但启动失败时，先看 `config.ts#agyLaunchConfig` 解析出的模型源错误。可用性探测和启动都要求所选源提供 Gemini 端点。模型目录单独读取，失败交给宿主保留已选模型并显示原因。
- 并行投递偶发在准备阶段失败：`runtime.ts#owned` 对 OS 进程树、argv 或工作目录未查完的 `undefined` 返回 `CLI_BUSY`，由写入栅栏前的派发退避重查；完整查验后没有唯一匹配进程才累计归属失败。未知归属期间不写输入。
  显式停止在原终端锁内也重查未知归属，避免一次 OS 查询未完成就回收健康 CLI；完整查验的归属冲突仍拒绝。取消 RPC 成功后报告原 cascade 和 execution 的 `onAccepted`，继续等待原执行的结束记录。
  空闲轮询（`poll.ts#poll`）在已连接且终端存活时遇到 `owned` 的瞬态 `CLI_BUSY` 或单次抓屏缺失，保留既有 RPC 与流并留待后续轮次复查，不进入 `pollFailed` 将会话翻成 `starting`。

- 常驻成员执行 `/new` 后下一条消息一直排队时，查看 `send.ts#newTopic`。先解绑旧话题和终端，再停止旧 CLI。调度器收到旧终端退出时，才会知道它已经不属于本次命令。

- 审批卡提交报「题目已更新」、回合被记成 `cancelled/turn_outcome_unknown`、`server.log` 每 30 秒刷 `[journal] rebuild reason: identity-changed`：在同一数据根其他会话的 `agy.log` 里查 `Resuming N conversation(s) interrupted by server restart`。agy 1.5.18 会接管别的进程正在跑的对话并改写其轨迹；1.5.25 起不会。启动时 `launch.ts#assertSharedRootSafe` 对低于 `AGY_SHARED_ROOT_MIN_VERSION` 且同根已有活会话的启动报 `AGY_UPDATE_REQUIRED`，随错误给出实测版本和最低版本。
- Auto 下工作区编辑仍逐次审批时，在该次启动的 `agy.log` 查 `auto mode is unavailable, falling back to default`。它确认 agy 已回退到 Agent；状态行可能省略默认模式。工作模式回退只归这次启动，保存的模式供下次启动使用。用 `pnpm record antigravity auto-mode-fallback < agy.log` 录制这两条脱敏诊断。

- 压缩或子 Agent 转录缺失：排查 `transcript.ts#AntigravityTranscriptSource` 并运行 `npx vitest run plugins/riffet/antigravity`。
- 首条消息卡在 `uncertain` 且「检查状态」/停止/删除终端死锁：依次核对 `backend.ts#verifyRelease`、`control.ts#interrupt`（区分终端已退出、首轮未绑定原生会话且空闲可清空与真实未确认提交）及 `send.ts#dispatch`。
- agy 的原生状态报 `idle` 时，反馈问卷或菜单弹窗仍可能占住终端，`poll.ts` 在这类弹窗及持续 8 秒无法判定的终端画面下发布 `phase: 'attention'` 与 `requiredAction: { reason: 'terminal', target: 'terminal' }`；空闲时的非己方输入框草稿（`foreignDraft`）只经 `dispatchHold` 报 `'attention'` 与 `configWait` 报 `composer_draft`，避免无排队消息时误亮「等待终端操作」；`send.ts` / `control.ts` 经 `SurfaceSession.withInteraction` 屏蔽发送/中断期推送帧并设提交后宽限窗口（`pendingSubmit`），杜绝粘贴中间帧回放导致的发送瞬间闪现「等待终端操作」。
- Linux 等环境下 `$HOME` 或 `stateDir` 祖先目录为符号链接导致首次发送即报 `AGY_NOT_RUNNING`：`AntigravityBackend` 构造与插件激活时须先将 `stateDir` 规范化为物理路径，否则 `lifecycle.ts#readSavedLaunch` 经 `bridge.ts#safeDirectory` 校验祖先软链时会被拒绝并静默返回 `undefined`。
- 空输入框无 placeholder 时（如 `accept-edits` 模式），`riffet-mux` 会裁掉行尾默认样式空白，`rowText` 仅含 `">"` 而硬件光标在列 2；`composer.ts#locateComposer` 须按单元格列位（`>` 后预留一列空白）而非 `rowText` 正则长度计算 `input.left`，否则 `SurfaceTracker` 会因 `cursorX !== input.left` 将空输入误判为 `foreignDraft` 并卡在「等待终端操作」。
- 输入框内发送 `1. ...` 或 `[x] ...` 开头草稿、或正文引用首次引导文案时误报「等待终端操作」：`composer.ts#ANTIGRAVITY_SURFACE_PROFILE` 通过引擎强制分区的 `overlayRegions` 隔离各检测器切片——`fullscreen_absent` 仅在无输入框时检测首次引导页（`maxRows: 60`）与底部残留菜单（`maxRows: 16`），`composer_head` 结合 `context.footer` 仅将无页脚的复选框行判为弹窗并拒绝编号草稿，`below_composer` 仅扫描输入框下方；`locateComposer` 要求上下边框等宽且底部边框下方不含正文回合输出，并配合 `SurfaceTracker` 的 `rowId` 锚点阻止跨帧正文劫持。
