---
module: plugins.cursor
recordings: fixtures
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

Riffet 官方 Cursor Agent 后端插件：负责终端/原生会话接入、SQLite 聊天库解码、增量转录、模型目录与交互同步。

## 入口

- `backend.ts#CursorBackend`：插件 `AgentBackend` 驱动入口与生命周期装配。
- `native/service.ts`：终端轮询与协调；输入在 `native/input-delivery.ts#writePrompt`，中断在 `native/interrupt.ts`，切配置在 `native/config-switch.ts`，回合证据在 `native/turn-evidence.ts`，聊天归属在 `native/chat-discovery.ts`。
- `native/follow-ups.ts`（读托盘）与 `native/steer-surface.ts`（入托盘/提升/dry-run），回放在 `fixtures/frames/`。
- `native/chat-store.ts`（`store.db` protobuf 解码）与 `backend/transcript-source.ts`（车道增量读取与历史回填）。

## 不变量

- 严禁反向导入 `apps/server`，只经 `@riffet/plugin-api` 与宿主交互（`pnpm check:plugins` 拦截）；CLI/SQLite/hook 变更先补脱敏夹具再改解析。
- 预热键（`native/runtime.ts#resourceKey`）须覆盖影响启动的全部字段（含 `identityKey` 与 API key 摘要），取用侧用 `sessionExtras` 的 `profile` 保持一致。
- 所有提供商经 `backend/profiles.ts#shareCursorChats` 共用内置 chats 目录（`continuationKey` 取真实路径）；换提供商重启读 `next.backendProfileId`（`backend.ts#ownLaunch`），不读 `host.profile`。
- 终端 steer 走屏前要求空主输入框、空托盘、无审批/编辑并重采帧；`clear-draft` 仅限未按首 Enter 且精确匹配本次空托盘草稿（`Ctrl+U` 一次清一行，双行复核前缀），栅栏后禁补 Enter 或改走 hook。

## 外部行为

- 成员按其记忆目录为 Cursor 分配独立的项目数据目录，公开会话使用各自受众目录。Cursor 跳过软链接，`backend/standing.ts` 将链接技能和工作目录外的成员技能复制到本次启动的 MCP 插件。公开会话只额外授权当前聊天的记忆目录。当前只验证本机启动路径，账号侧记忆行为待独立验证。

- `backend.ts#CURSOR_COMMANDS` 声明命令结果位置（终端输出或 `result: 'conversation'`），压缩用 `compactCommand`。`/clear` 和 `/summarize` 等同名菜单项选中后提交。
- 终端 steer 核对完整可见的输入或托盘项，遇折叠文本、图片或截断托盘项时停止。普通发送遇到裸 `[200~`/`[201~` 由 `cli-adapter.ts#splitCursorPasteChunks` 分段，`assets/live-tap.cjs` 合并分段回执。
- 会话主动发送在一次独占交互内替换未提交的终端文字和附件。仅空闲主输入框允许按一次 `Ctrl+C`，等退出提示消失并确认输入框为空，再粘贴和提交。自动任务遇到未提交输入时返回可恢复的未发送结果。普通发送只核对写入后主输入框有响应，回执由 live tap 和 store 确认。
- 原生双 Enter steer 默认关闭，须在 `<state-dir>/plugin-data/riffet.cursor/native-steer.json` 按提供商 ID 开启（[STEER](../../../docs/STEER.md#2026-12-08-cursor-原生-steer-分期裁定)）；停止后空闲终端可用 Esc 撤回精确匹配的单个未提升托盘项，`steering` 项继续占队列。
- `store.db`、`-wal` 和终端输出经 `AgentLaneWriter` 写时间线。首个请求零输出断流由 `native/turn-evidence.ts#failedBeforeOutput` 按 live tap 和已认领的回合判定。

## 排障

- 转录漏行/乱序查 `native/chat-store.ts` 与 `backend/transcript-source.ts`。终端画面持续无法识别时，`native/pane-status.ts#readPane` 暂停派发并记录诊断。有待发消息或待应用配置时，宿主提示具体受阻操作。识别到对话框、密码输入或 tmux 复制模式后，驱动可以发布终端操作提示。插件边界报错跑 `pnpm check:plugins`。
- 标题转圈但排队发不出：多为 CLI 自发回合（`task_notification`），靠 `backend/steer.ts#activeTurn`、`native/turn-evidence.ts#protocolTurn` 与 `native/service.ts#followState` 对齐。
- 底栏报错先于 store 出现查 `native/pane-status.ts#readPane`。错误归采帧时的回合，首请求零输出断流由 live tap 补齐。旧稿留在终端，下一条主动发送时替换。
- 停止后每 1.5 s 退回 `CLI_BUSY`：被停回合停在工具结果使 `awaitingReply` 为真，`native/turn-evidence.ts#storeAwaitsReply` 须认用户停止与 `runtime_exit`；仅用户行误显「已完成」查 `backend/transcript-source.ts` 的 `owes`。
- 斜杠命令误判或草稿错位：`native/input-delivery.ts` 等同名项选中再按 Enter；`native/screen.ts#locateComposer` 按视觉输入盒（`findVisualComposerBox` + 切片）→ `SurfaceAnchor` → 底部纯文本三层定位，弹窗走 `overlayRegions`。
- 拒绝/审批期停止后卡 attention 或 `NATIVE_STOP_UNCONFIRMED`：CLI 弹 `native/screen.ts#cursorFeedbackPrompt`，批准（`apps/server/src/agent-host/interactions.ts`）与 `native/interrupt.ts` 按空 Enter 跳过；网关初停报 `NATIVE_STOP_TARGET_CHANGED` 查 `native/service.ts#status` 从 tap 补 `activeTurn`。
- `/clear` 后首条超时查 `native/service.ts#followClearedChat`（按 meta.json 改绑唯一新聊天）；`/clear`/`/resume`/`/fork` 丢旧回合查 `native/service.ts#recordCursorChat` 与 `backend/transcript-source.ts#importEarlierChats`（跳过 fork 共有前缀）。
- 后台任务停止失败查 `native/task-stop.ts#stopTask`（空框 ↓/Enter/`k`，升级后跑 `pnpm cli:compat run cursor`）；`store.db` 卡事件循环查 `ChatReader` 共享空闲句柄缓存（`CURSOR_CHAT_CACHE_BUDGET`，禁 `PRAGMA cache_size`）。
- 前台 subagent 运行中不现身查 `native/chat-discovery.ts#discoverWorkingChat` 按 mtime 排序与活跃固定尾部；`turnSteer` 乱序查 `backend/transcript-source.ts#step` 与 `native/transcript.ts#historyStartSteps`。
- 启动报 `unexpected argument '--endpoint'` 或 `CURSOR_CLI_REPLACED`：`cli-driver.ts#resolveCursorExecutable` 避开 Grok 并加 `--disable-auto-update`；软链目录会话空白查 `native/chat-store.ts#workspaceChatsDir` 的 `realpathSync`。
- 终端新回合后旧 `uncertain` 不放行查 `assets/live-tap.cjs` 留 `prompt` 与 `backend/transcript-source.ts#canReleaseInput`；手动回车发出旧 `uncertain` 仍锁队列查 `backend/live-receipts.ts#CursorLiveReceipts` 无状态 `reconcile`。
- 冷 `--resume` 查 `native/input-delivery.ts#writePrompt`。历史重绘和页脚延迟在锁内等，每段回显最多等 3 s。发送时只有本会话的 `Watch.surfaceSession` 暂停被动读屏，停止仍可撤销提交。
- 空闲时持续 `CLI_BUSY`：压缩后查 `native/follow-ups.ts` 是否误认摘要框，表格底边含 `┴` 不算托盘（仅 `TRAY_BOTTOM` 且按框底边 `y` 计算距输入框行数，勿用 `above.at(-1)`）。回答 Other 后查 `assets/live-tap.cjs#keepEditorPasteMode`，内层编辑器退出时主输入框仍需要 `?2004`。
- `2026.12.10-bbb5732` 适配：`native/screen.ts#BELOW_COMPOSER` 识别 `Plan/Ask (shift+tab to cycle)`；多分段粘贴后等满 50 ms 再回车避开 CLI 的 35 ms 三连击换行判定（`native/input-delivery.ts`）；刚启动后台任务在 `native/task-stop.ts` 最多等 1.2 s 待底栏 `N tasks` 刷出。
- 含空白分隔 `/...`（如绝对路径 `/tmp/...`）或未知 `/cmd` 时，CLI 将底栏换成 `No matches` 空补全菜单（无样式帧或主题下可能不带 dim）；分页菜单带 `↑ more above` / `↓ more below`。`native/screen.ts#commandMenu` 按精确缩进与草稿含 `/...` 识别空菜单并经 `cursorIdleComposer` 放行，非空行内菜单仅定位框体、不误认 `selectedCommand`。
