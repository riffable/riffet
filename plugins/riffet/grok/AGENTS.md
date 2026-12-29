---
module: plugins.grok
recordings: fixtures
verify:
  - pnpm check:plugins
  - npx vitest run plugins/riffet/grok
---

## 职责

Riffet 官方 Grok Build Agent 后端插件（`riffet.grok`）：在 tmux 里运行 Grok Build TUI，经 hooks 判定回合边界，读它的会话库显示对话。方案与实测事实见 [docs/GROK.md](../../../docs/GROK.md)。P1 只支持自定义提供商（兼容中转、网关）。

## 入口

- `index.ts#grok`：清单、`detect`、`activate`（写 hook 脚本）、doctor 检查。
- `backend.ts#GrokBackend`：后端成员；`launch.ts#open` 启动与续聊；`send.ts#send` 发送；`control.ts#interrupt` 停止。
- `config.ts`：提供商目录 `<state>/homes/<profileId>/` 与生成的 `config.toml`（`toml.ts` 是序列化）。
- `bridge.ts`：hook 脚本 `HOOK_SCRIPT`、投递目录读取、`TurnLog`（回合开始与结局的持久记录，实现 `GrokTurnOutcomes`）。
- `runtime.ts`：每会话的轮询、状态推导、回执与输入释放检查（`checkInputRelease`）；`screen.ts`：`GROK_SURFACE_PROFILE` 与 `GrokSurfaceReader` 原子读屏。
- `turns.ts`、`transcript.ts`、`store/`：回合契约与会话库读取，由转录侧维护。
- `assets/grok.svg`：Agent 图标。xAI 的 Grok 标志，取自 npm 包 @lobehub/icons-static-svg 1.107.0 里的 grok 图标（2026-12-08），去掉了尺寸、样式和标题，只用来标明是哪个 Agent，规则同 `scripts/agent-marks/README.md`。

## 不变量

- 密钥只经 `secretEnv` 的 `RIFFET_GROK_API_KEY` 进 pane，`config.toml` 里只有 `env_key`；不写文件、不进命令行、不进日志（`config.test.ts`）。
- 每次启动整份重写 `config.toml`，用户手改不保留；`~/.grok` 不写配置，只共享 `agent-host/sessions` 与 `projects`（链接）。目录里已有 Grok 自己的内容时不替换，启动报 `GROK_SHARED_DIR_CONFLICT`。
- `[model.*]` 的键互不为前缀（`config.ts#modelKeys`）：Grok 的 `/model` 对前缀键解析错。
- hook 脚本不带环境变量 `RIFFET_GROK_BRIDGE` 时立即退出，用户自己用 grok 不受影响；有变量时只写投递文件、不输出（`Stop` hook 的输出会阻塞回合）。投递文件带启动 nonce，nonce 不符或 `sessionId` 不是绑定的会话（子 Agent）的丢弃。
- `Stop(reason:"shutdown")` 不带 `promptId`，不是回合结局。回合结局按 `promptId` 记入 `turns.jsonl`，转录侧据此判定。
- 停止只按一次 `C-c`：Esc 不中断，1 秒内第二次 `C-c` 会退出 CLI（`control.ts`、`GROK_RUNTIME_BUDGET.interruptGapMs`）。退出 CLI 用 `/exit`，Ctrl+D 无效。
- 状态在提交输入后、`UserPromptSubmit` 到达前按忙碌处理，不报空闲。
- `close` 不结束 tmux 里的 Grok；`stop` 才结束。

## 外部行为

- `send.ts#send` 锁内首帧核对已有观测，后续新帧推进 tracker，避免重绘结束后仍误判忙碌。Enter 写入后释放写权，锁外等原生提示或后续画面。过早返回会让紧随其后的停止读到旧的空闲画面，误报已结束。

- 可用性探测和启动都经 `config.ts#grokLaunchConfig` 解析所选模型源。目录读取失败时，宿主显示原因并保留已选模型。
- 启动命令：`grok --session-id <uuid> | --resume <id> --trust -m <键> --permission-mode <default|auto|bypassPermissions>`。新会话的 UUID 在启动前写入会话；`agent-host/sessions/<id>/session.sqlite` 已存在才用 `--resume`。
- 关闭终端后结算该次启动留下的开放回合，再允许新输入续聊。强停时即使轮询没有看到 pane 退出，也用同一退出处理补齐 hook 日志。
- 无 `apiEndpoint` 的提供商是内置 xAI，P1 不支持：`available` 返回 `needsLogin`，除非该目录里有 Grok 的登录文件 auth.json。
- 发送：在同一次终端独占内检查可编辑的主输入框、回合、审批和信任状态。Grok 2.0.15 在非空主输入框上按一次 Ctrl+C 清空输入，仅 `request.replaceInput === true` 可执行。清空后复核输入框，再提交写入栅栏、粘贴、核对写后响应并按一次 Enter。回执按 `UserPromptSubmit.promptId` 对齐 `turns.ts#userRowNativeId`。
- 不支持（P2 起）：审批作答、回合中改模型、流式文本、子 Agent、`/clear` 换绑（只记警告）、预热、图片与媒体附件。

## 排障

- 2.0.15 宽屏底栏可能显示 `Ctrl+.:shortcuts` 或 `Ctrl+x:shortcuts`。输入框识别见 `screen.ts#GROK_SURFACE_PROFILE`，窄屏另认 `Enter:send`。

- 启动后持续认不出输入框时，`runtime.ts#dispatchHold` 暂停派发，超过 8 秒记录诊断并为排队的消息提供终端入口。会话阶段根据回合和当前交互判断，`watchSurface` 继续读屏，恢复后唤醒队列。
- 窄屏判定输入区异常时，检查 `screen.ts#readGrokScreen` 的边框及滚动条分区。提交确认读 Hook，锁外的空闲或忙碌画面只证明 CLI 已响应。
- Tab 消息已被 CLI 执行却超时未确认：2.0.15 在折叠和展开的粘贴中都把 Tab 变成四个空格；`runtime.ts#normalizePrompt` 只按该原生规则匹配回执，原消息和幂等指纹保持原输入。

- 回合一直显示进行中：看 `<state>/sessions/<id>/turns.jsonl` 是否有该 `promptId` 的 `end`，再看 `<state>/sessions/<id>/hooks/` 是否堆积文件（nonce 不符或 hook 脚本未执行）；`Stop` 未触发时只能在终端 Ctrl+C。
- 启动后 hook 无反应：确认 `homes/<profileId>/config.toml` 有 `[[hooks.*]]`，且用 `--trust` 启动（未信任的文件夹不执行 hook）。
- 端点不通时 Grok 无限重试且不触发 `StopFailure`，状态保持忙碌并附重试告警，点停止中断；`requestInterrupt` 会立刻打断等待就绪中的发送，避免与停止争会话锁。
- 换提供商后续聊失败：核对 `~/.grok/agent-host/sessions` 与各提供商目录下 `agent-host/sessions` 是否为同一链接。
- 正文引用 `Do you trust the contents of this directory?` 或 `┃  ›` 导致误锁审批/信任卡：`screen.ts#GROK_SURFACE_PROFILE` 经引擎 `overlayRegions` 强制分区（有输入框走 `above_composer_card` 仅限贴紧 `composer.top` 且间隔不超过 2 空行的连续 `┃` 卡，无输入框走 `fullscreen_absent` 底部 16 行），`buildGrokSurface` 直接消费 `reading.overlayTag` 作为唯一真相源；`locateComposer` 要求底栏位于最末非空行且与输入框间无正文穿插。
