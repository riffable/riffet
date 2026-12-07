---
module: plugins.antigravity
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
- 提交输入后补按回车，只在原生证据（实时轨迹多出用户步骤或离开空闲、状态行报告忙碌或待确认）都显示 agy 还没收下、且最后一条边框线下没有编号选项（`send.ts#choiceOpen`）时才按；画面上「输入框还留着这条」不够（`send.ts#inputTaken`）。agy 收下输入后会把这条回显在两条边框线之间，读起来像输入框里还有；模型回得快时，工具确认在第一次回车后约 180 ms 弹在下面，原生状态比画面晚到 200 ms 以上，补按的回车会选中「1. Yes」（1.5.22、1.5.23）。
- 输入撤回（`send.ts#withdrawBeforeSubmit`）只允许在首次按下 Enter **之前**（图片/文本粘贴未确认，且确认前台空闲、无额外附件残留、未产生对话且 composer 为空或经清空后静止无变动）退回 `NATIVE_INPUT_NOT_TAKEN`；一旦按过 Enter 绝不撤回。
- 清空 Antigravity composer（`composer.ts#wipeComposer`）严禁发送 `C-c`（`agy 1.5.18` 连按两次 `C-c` 会直接退出），须在交互锁下先校验 `composer.ts#editableComposer`，再逐轮发送 `C-u`、`C-k`、`BSpace`。
- 只读恢复核对（`backend.ts#checkInputRelease`）不能因终端抽屉开关导致的 `epoch` 递增而永久拒收；改为在屏读前后核对进程归属（`runtime.ts#owned`）、当前终端 `epoch` 与会话绑定，且首轮未绑定 `nativeSessionId` 时同样可基于启动 nonce 核对放行。

## 外部行为

- 文件编辑的增删行取自已完成步骤的原生 `FileEdit.diff.unifiedDiff.lines`。实时流和 SQLite 共用同一套转换；历史回填写回原工具结果，保留回合的结束状态。
- 命令审批带 `persistSuggestionType: PERSIST_SUGGESTION_TYPE_SUGGESTED` 与 `suggestedPersistPattern` 时，卡片与 TUI 一样给四项：允许一次、本对话允许（回包 `persistGrants.allow: ["command(<前缀>)"]`）、始终允许（同一回包，另把该规则写进数据根下 agy 的 settings.json（`permissions.allow`），与 TUI 第 3 项一致；1.5.25 实测服务端不因 `scope` 落盘，保存由客户端做）、拒绝。其他审批（如工作区外写文件）的额外选项请求里看不出来，仍只给允许、拒绝。回执比对 `allow` 与 `persistGrants`。

- 解析 Antigravity CLI 外部转录与检查点格式，经 `AgentLaneWriter` 交付服务端时间线。
- `backend.ts#dispatchHold` 同步读取当前运行时和配置版本。终端交互占用时返回 `attention`，启动、执行、停止或等待重启时返回 `turn_running`，已连接且确认空闲时返回 `null`。离线或没有运行时时由核心按状态决定是否派发。
- `control.ts#interrupt` 确认结果后立即调用 `onConfirmed`，再刷新状态。停止前已经结束的回合保留原生结果。首轮未绑定且清空了未提交的草稿时返回 `input_retracted`。
- 成员用独立的配置目录时，从用户自己的目录复制 agy 缓存里的引导完成记录，免得 agy 停在首次引导页。只在 1.5.18 起、已验证范围内的版本复制（`config.ts#ONBOARDING_CACHE_RANGE`）；原先只认 1.5.18 一个版本，agy 升级后成员会话都停在引导页。
- 启动生成的 `--settings` 覆盖层按会话 `terminalAppearance` 明暗检查用户配置里的 `colorScheme`，仅在深浅色冲突时映射到同系列对应方案（不改用户原文件）；深浅色切换经 `relaunchForAppearance` 等空闲重建终端。

## 排障

- 审批卡提交报「题目已更新」、回合被记成 `cancelled/turn_outcome_unknown`、`server.log` 每 30 秒刷 `[journal] rebuild reason: identity-changed`：在同一数据根其他会话的 `agy.log` 里查 `Resuming N conversation(s) interrupted by server restart`。agy 1.5.18 会接管别的进程正在跑的对话并改写其轨迹；1.5.25 起不会。启动时 `launch.ts#assertSharedRootSafe` 对低于 `AGY_SHARED_ROOT_MIN_VERSION` 且同根已有活会话的启动报 `AGY_UPDATE_REQUIRED`。
- Auto 下工作区编辑仍逐次审批时，在该次启动的 `agy.log` 查 `auto mode is unavailable, falling back to default`。它确认 agy 已回退到 Agent；状态行可能省略默认模式。工作模式回退只归这次启动，保存的模式供下次启动使用。用 `pnpm record antigravity auto-mode-fallback < agy.log` 录制这两条脱敏诊断。

- 压缩或子 Agent 转录缺失：排查 `transcript.ts#AntigravityTranscriptSource` 并运行 `npx vitest run plugins/riffet/antigravity`。
- 首条消息卡在 `uncertain` 且「检查状态」/停止/删除终端死锁：依次核对 `backend.ts#checkInputRelease`、`control.ts#interrupt`（区分终端已退出、首轮未绑定原生会话且空闲可清空与真实未确认提交）及 `send.ts#withdrawBeforeSubmit`。
- 终端已报错回到空闲却一直卡在「发送中」循环重试：多为 agy 在终端弹出体验反馈提示（`How's the CLI experience so far? … [0] Skip`）、菜单或草稿占住输入框，`runtime.ts#nativeStatus` 仍报 `idle` 而 `send.ts` 反复因 `!emptyComposer(screen)` 抛 `CLI_INTERACTION_REQUIRED`。现启动配置默认写入 `showFeedbackSurvey: false`（`config.ts#prepare`），且 `send.ts` 遇空闲终端输入框被占时经 `poll.ts#blockOnTerminal` 发布 `phase: 'attention'` 与 `requiredAction: { reason: 'terminal', target: 'terminal' }`，待终端恢复空输入框后自动继续派发。
