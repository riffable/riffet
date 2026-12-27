# Agent CLI 升级适配与确定性验证架构

返回 [中文 README](../../README.zh-CN.md) · 关联：[AI 友好工程机制](aif.md) · [插件架构](../PLUGIN_ARCHITECTURE.md)。

本文定义 Riffet 如何持续保障对多个异构 Agent CLI（含仓外插件后端）的升级兼容性：在**不碰用户日常环境、不消耗线上模型额度、不按版本盲目膨胀录制文件**的前提下，用可控假 LLM + 统一契约测试套件对候选版本做确定性全流程验证，并把实测结果绑定到 `testedThrough` 与运行时安全降级门控。

## 1. 背景与核心矛盾

Riffet 接入的 Agent CLI 跨越四类完全不同的脆弱面：

1. **结构化协议型**（Codex、TRAE CLI、Pi、DSH、Droid）：容易随版本改变握手冷启动耗时、新增通知或队列归属字段、改变能力探测输出。
2. **TUI 屏幕 + Hook / 转写混合型**（Claude Code、Antigravity）：最容易静默退化，审批按钮文案、单/多后台任务界面跳转、按键语义（如 `Esc` 与 `C-c`）、扩展发现目录随小版本即可能变化。
3. **本地数据库 + 预加载型**（Cursor Agent）：依赖启动参数、预加载钩子与 SQLite 表结构，后端通信走私有协议。
4. **仓外插件型**：核心只提供通用扩展点（`packages/plugin-api/src/agent.ts`），不能在主仓写死专用逻辑，验证体系必须能被仓外插件平等复用。

单靠两类常见手段都不够：

- **仅靠离线录制回放**（`apps/server/src/backends/codex/recordings.test.ts`、`apps/server/src/backends/claude/recordings.test.ts`）只能证明今天的代码没有改坏昨天已录过的版本，无法预知上游新版 CLI 实际发出了什么；
- **仅靠真实线上模型跑 E2E** 成本高且高度不可控：真模型不保证按要求触发特定工具或审批、无法精确卡在“首字前 / 流式输出一半 / 工具执行中”测试 `steer` 与 `interrupt`，也无法按需复现流中途 TCP 断连、429 限流或畸形工具 JSON。

## 2. 社区实践借鉴与本方案定位

调研开源社区现有实践后，提炼了以下可借鉴设计与空白点：

| 方向 | 借鉴的设计 | 社区方案的空白（本方案补齐之处） |
|---|---|---|
| 多协议假 LLM 服务（如 `mock-llm-server`、`llmposter`、`tokenless`、`LLMSim`、`mockagents`） | 统一剧本翻译到多套线协议；状态机剧本与真 TCP 断流；异常/畸形工具参数注入；完整请求审计日志 | 缺少与外部宿主双向同步的 **Barrier/Gate 栅栏原语**，无法确定性测试 `steer`、运行中打断与运行中重启 |
| 单一 CLI 自测桩（如 Codex `responses.rs` / WebSocket 桩、Goose `acp_fixtures`） | 同时覆盖 HTTP SSE 与 WebSocket 传输；未命中剧本时返回各协议原生 **417 错配错误** 而非静默兜底 | 绑定单一 CLI 内部实现，无法跨 CLI 驱动工作台 HTTP、Sync v3 与 TUI 终端 |
| 协议兼容套件（如 ACP TCK） | 基于能力声明输出 **四态判定**（`pass` / `fail` / `not-applicable` / `not-exercised`），同时覆盖正常路径与负向错误路径 | 仅覆盖单一协议，不含跨版本续聊、选择性录制与运行时能力降级 |

Riffet 仓库已自带 Node.js 与 `ws`，本架构在 `scripts/cli-compat/` 下以零新增依赖实现核心引擎，避免引入外部语言二进制分发成本。

## 3. 五大支柱架构

```text
上游新版本（npm / GitHub / 官方清单 / 候选二进制）
        │
        ▼
┌─────────────────────────────────────────────────────────────┐
│  1. 隔离沙盒 (scripts/cli-compat/sandbox.ts)                 │
│     独立临时二进制 + 独立 CLI Home + 独立 Riffet stateDir    │
│     独立 riffet-mux socket + 临时 Git 项目（绝不碰生产数据与配置）  │
└──────────────┬───────────────────────────┬──────────────────┘
               │ HTTP + Sync v3            │ 5 线协议 (HTTP SSE / WS)
               ▼                           ▼
┌──────────────────────────────┐ ┌────────────────────────────┐
│  2. 统一 TCK 套件 (tck.ts)    │◄┼►│ 3. 可控假 LLM (MockLlmHub) │
│  按能力声明跑全流程契约场景    │ │   同步栅栏 Barrier/Gate    │
│  验状态 / 磁盘 / Sync v3 / 进程│ │   语义路由 + 417 严错配    │
└──────────────┬───────────────┘ └────────────────────────────┘
               │
       ┌───────┴────────┐
       ▼                ▼
┌─────────────┐  ┌────────────────────────────────────────────┐
│ 4. 漂移与录制│  │ 5. 兼容凭据 + 运行时安全降级                │
│ 无变化→不重录│  │ 产出 version × scenario 四态清单绑定至      │
│ 有变化→只录  │  │ testedThrough；未测版本 L1 放行、L2 保守降级 │
│ 失败场景入库 │  │                                            │
└─────────────┘  └────────────────────────────────────────────┘
```

### 3.1 可控假 LLM 引擎（`scripts/cli-compat/mock-llm/`）

拆成 **1 个协议无关的剧本核心 + 4 个协议模块（覆盖 5 种传输）**，监听单个本地回环端口 `127.0.0.1:0`：

| 协议模块 | 端点与传输 | 覆盖的 Agent |
|---|---|---|
| `scripts/cli-compat/mock-llm/protocols/anthropic.ts` | `POST /v1/messages`（SSE / JSON）、`POST /v1/messages/count_tokens`、`GET /v1/models` | Claude Code、Pi（Anthropic）、Droid（BYOK） |
| `scripts/cli-compat/mock-llm/protocols/openai-responses.ts` | `POST /v1/responses`（SSE / JSON）、`WS /v1/responses`（WebSocket）、`GET /v1/models` | Codex、Pi（Responses）、隔离配置下的 TRAE CLI |
| `scripts/cli-compat/mock-llm/protocols/openai-chat.ts` | `POST /v1/chat/completions`（SSE / JSON）、`GET /v1/models` | DSH、Pi（Chat）、Droid（BYOK）、兼容 OpenAI 的仓外插件 |
| `scripts/cli-compat/mock-llm/protocols/gemini.ts` | `POST /v1beta/models/:model:streamGenerateContent` / `:generateContent`、`GET /v1beta/models` | Antigravity、Pi（Gemini） |

核心引擎（`scripts/cli-compat/mock-llm/hub.ts`、`scripts/cli-compat/mock-llm/gates.ts`）提供 6 个控制原语：

1. **双向同步栅栏（Barrier / Gate）**：剧本在 `beforeFirstToken`、`afterChunk(n)`、`beforeToolUse`、`afterToolResult` 处暂停并触发 `gate.reached`；TCK 确认 Riffet 进入目标状态并执行 `steer`、`cancel` 或重启服务端后，再调用 `gate.release()` 放行。
2. **语义路由与并发隔离**：将各协议请求归一化为 `NormalizedRequest`，按 `system` 特征、工具集、最新用户消息标签和 `toolResults` 路由，避免并发的标题生成、Subagent、`/compact` 摘要与主回合互相抢占序号。
3. **严格 417 错配**：未命中任何路由的意外请求返回对应协议原生格式的 HTTP `417` 与差异说明，防止 CLI 请求形态变化被默认回复掩盖。
4. **Tool-Result 感知**：自动读取上一轮工具执行结果（含批准、拒绝、报错或 `AskUserQuestion` 回答），将其结构化回显到最终答复，验证闭环。
5. **故障与富内容注入**：支持真 TCP 断流（`socket.destroy()` 模拟 `truncatedAfterOutput`）、SSE 异常帧、原生 `401`/`429`/`500`/`503`、畸形工具 JSON 参数、普通 `thinking` 与带 `narration` 签名的旁白、宽 Markdown 表格与精确 `usage`。
6. **请求审计（Request Journal）**：保留每次请求的归一化摘要与原始载荷，支持断言图片未静默降级、MCP 工具按权限裁剪、`/clear` 无旧上下文泄漏。

### 3.2 统一契约测试套件（`scripts/cli-compat/tck.ts`）

所有场景通过进程内真实 Riffet 服务（`apps/server/src/app.ts`）的 HTTP API 与 Sync v3 订阅驱动（复用 `scripts/probe-sync-e2e-lib.ts`），根据后端在 `/api/backends/:id/catalog` 公布的 `capabilities` 与 `traits` 自动计算四态结果：

- `pass`：执行并通过全部断言与全局不变量；
- `fail`：执行失败或违背全局不变量；
- `not-applicable`：该后端未声明依赖能力（如不支持 `supportsSteer` 或无交互式审批）；
- `not-exercised`：该后端具备能力，但当前运行模式未覆盖（如封闭协议后端跳过离线模式、缺少旧版二进制跳过跨版本续聊）。

预热返回 `preparing` 或 `ready` 都算受理，命中与冷启动的回合仍须完成。两个工具场景逐项检查 CLI 回传给 mock 的文件内容和命令输出。并发场景在首回合同步后开始计数，避免把首次绑定原生会话的 reset 算到工具执行上。运行中重启从已确认送达的回合开始，接管后须正常完成，并在时间线读到末段回答。含重启场景的套件把 stateDir 建在操作系统账号的 `~/.cache/riffet-cli-compat/` 下，即使测试把 HOME 指到临时目录，停服也会保留 `riffet-mux` 宿主（终端跨服务重启存活，重启后重新接管）。默认在套件结束时删除沙箱。

排队与崩溃恢复按时间线中已投递、正文精确匹配的用户行计数。Codex 的 SIGKILL 发给会话绑定的 app-server 进程组，确认退出后才放开模型流。清除上下文后，新问题只带场景标记，断言检查该问题的模型请求是否还包含旧话题。Codex 和 Antigravity 在常驻成员的主会话测试 `/new`。

隔离 Codex 启用 `multi_agent_v2` 和 `default_mode_request_user_input`。DSH 的测试 profile 加载 CLI 随附的 `dsh-tool-ask-user`，审批写入请求使用 `workspace-write`。Pi 的内置工具表没有提问工具，`question-answer` 记为 `not-applicable`。

投递回归包含 `question-answer`。离线场景先选预设选项，交互声明 `allowOther` 时再答一次自由文本。然后在同一会话发两行消息，核对模型完整收到一次。DSH 的模拟提问场景使用隔离环境的自动批准配置，避免审核模型再次处理提问指令。

`cli-sigkill-recovery` 在流式回答期间杀掉 CLI。若投递已确认，检查后继回合只执行一次。若投递仍是 `uncertain`，检查原消息没有重发、后继消息留在队列。状态检查允许继续时，按已核对的队列确认并等待完成。仍无法安全继续时，检查服务拒绝放行，且用户可撤回排队消息。

`turn-error-settles` 注入模型错误，核对同一 Run 的结算、错误文本和后续输入。Cursor 同时发送图片并记录 101×40 的报错画面。`stop-always-releases` 在已失败的回合核对停止回执，再挂起另一会话所属的 CLI，检查强制停止、队列顺序、恢复后的原生会话 ID，以及模型没有再次执行旧回合。

`healthy-stop` 保持真实 CLI 可运行，分别停止流式文字、已写就绪标记的长工具调用、活动子 Agent 或后台任务期间的前台回合。结束证据取驱动具名确认或 Journal 回合结束，取消 RPC 受理单独记录。任何 `NATIVE_STOP_FORCED` 都使场景失败。默认每种状态一次；`RIFFET_TCK_STOP_SAMPLES=5` 做五次采样，逐次耗时写入报告。原生工具表提供 Task 时也验证子调用，Grok 使用录制帧中的 `generalPurpose` 类型。未提供子调用工具的状态单列。此场景和冻结 CLI 场景一起进入 `DELIVERY_SCENARIOS`。

`long-paste` 在 80 和 101 列验证折行、折叠、约 32 KB 和 100 KB 的多行输入、Tab 缩进、混合字符及长文带图片。在有 TUI 的驱动上，`ascii-600` 先向终端放入两行旧文字，随后从会话发送，检查主请求只有一次且不夹带旧输入。预期文本先按 HTTP 入口裁掉首尾空白，再应用后端 spec 中的 `pasteNormalization`。假 LLM 请求的 UTF-8 字节逐一比对。报告记录长度、哈希、首尾匹配、第一处差异、时间线用户行、终端草稿和受理到 `input_sent` 的耗时。

DSH 可将用户正文和运行时上下文分成不同的文本块。模拟模型核对原始请求里的正文块，保留实际换行。Grok 的 `session_title` 只生成会话标题，计数时单独识别。

`paste-boundaries` 在 Claude、Cursor 和 Antigravity 上扫描 80/101 列、24/40 行的折行、折叠和可视区边界。改投递、停止、读屏代码后，`pnpm verify` 会在本机已安装的真实 CLI 上重跑这组场景。Cursor 的 `restart-idle` 会新开同一会话的 `--resume` 进程，通过延迟 PTY 写入验证空框轮询期间没有按 Enter。

`bg-send-after-prose` 在 Claude Code 的默认和全屏渲染下分别验证 173×42、80×42。沙盒关闭 `showTurnDuration`，让普通正文直接留在空输入框上方。两个后台 Agent 和两个后台命令保持运行，检查主回合已结束且任务行仍在重画。下一条消息须在受理后 10 秒内写入，期间不能提示打开终端，完成后时间线须只有一条对应用户行。全屏 173×42 还验证两种顺序。一是已有前台回合时，门控释放前不粘贴。二是在投递栅栏和粘贴之间启动终端回合。旧尝试必须停下，释放输入权后也不能补按 Enter。检查被打断的尝试没有模型请求和已送达用户行。

**场景矩阵（8 大类 + 4 条全局不变量）**：

| 类别 | 场景 ID | 验证内容与关键断言 |
|---|---|---|
| 1. 探测与生命周期 | `probe-basic`、`probe-timeout-recovery`、`prewarm-hit-miss` | `--version` 与目录可用；忽略 `SIGTERM` 的假启动器在时限内回收子进程组并重试一次；预热命中与参数变更冷启动 |
| 2. 基础与富对话 | `basic-turn`、`multi-turn`、`multiline-boundary`、`prompt-triggers`、`long-paste`、`paste-boundaries`、`image-attachment`、`rich-stream` | `commandId` 认领、用户消息精确一次、含 `───` 横线多行粘贴不误判边界、无 `[TCK:...]` 前缀且以路径 `/...` 结尾的普通消息不被行内补全菜单阻塞、长输入完整送达、假 LLM 审计图片以真实 image block 发出、草稿转正不重复、宽表格与 thinking/narration 分流 |
| 3. 工具与审批闭环 | `tool-read-bash`、`tool-parallel-ooo`、`tool-malformed-recovery`、`approval-deny`、`approval-allow`、`approval-cancel`、`question-answer`、`mode-switch` | 实时输出与 `runId` 一致；后发先至多工具不误触发 lane rebuild；畸形工具参数可恢复；**磁盘真实校验**（拒绝与审批中取消均不创建文件，允许后文件落盘）；提问选项与自由文本回传模型 |
| 4. Steer、排队与打断 | `steer-valid`、`steer-stale`、`busy-queue`、`shared-root-no-takeover`、`interrupt-before-first-token`、`interrupt-mid-stream`、`interrupt-during-tool`、`interrupt-and-send` | Barrier 精确卡点；排队消息准确派发一次；Antigravity 一个会话回合进行中时，同一数据根上启动的第二个会话不接管它（不出现 `Resuming N conversation(s) interrupted by server restart`，原回合正常结束）；首字前打断不留孤立占位回复；停止实际发出控制键/RPC 且后续可续聊；区分 `supportsTargetedStop` 真/假契约 |
| 5. Subagent 与后台任务 | `subagent-sync`、`subagent-bg-unblocked`、`bg-send-after-prose`、`bg-stop-single-and-multi`、`bg-shell-stop` | 子车道独立可读且测速不串算；后台运行期间主会话回 `idle` 且前台发送立即派发；同时覆盖 **1 个 vs 2 个并行后台任务** 的停止路径 |
| 6. 斜杠、压缩与动态配置 | `slash-compact`、`slash-clear`、`configure-idle`、`configure-while-bg` | `/compact` 保留指令。普通会话的 `/clear` 或常驻成员主会话的 `/new` 隔离旧话题。后台运行时切配置触发 `configPending` 与 `runtimeControl` 并可应用。 |
| 7. 重启、故障与跨版本 | `restart-idle`、`restart-mid-turn`、`cli-sigkill-recovery`、`stream-disconnect`、`http-error-recovery`、`cross-version-resume` | 持久目录停服保留终端并接管；运行中重启不丢结局且 Sync v3 `seq`/`generation` 不变；真 TCP 断流后草稿保留/转正；**旧版建会话 → 新版续聊** 保留 `nativeSessionId` 与历史条目 ID |
| 8. 扩展、MCP 与辅助对话 | `skills-discovery`、`mcp-tools-audit`、`side-chat` | 项目技能同时出现在扩展页与斜杠菜单。Claude 项目夹具放在 `.claude/skills`，Pi 菜单项为 command 类型的 `skill:compat-skill`；假 LLM 审计 MCP 工具挂载与裁剪；`streamDiscussion` 流式问答与取消 |

**全局自动不变量（每个执行到的场景自动校验）**：

1. Sync v3 主车道与子车道 `seq` 严格连续唯一、每轮最终答案到达实时流；
2. 结束后无孤儿 CLI 进程、无残留隔离 `riffet-mux` socket 或宿主。Codex app-server 以独立进程组运行（为了在服务重启后存活），`riffet-mux` 的终止只覆盖终端进程组、结束不到它，清理时结束命令行里出现沙盒路径的所有进程组，再删除沙盒目录；
3. 沙盒守卫拒绝任何指向 `~/.local/share/riffet` 的读写；
4. 记录当次运行观察到的协议/事件词汇表，供漂移检查使用。

### 3.3 后端三档分层与仓外插件复用

| 档位 | 后端 | 接入策略 |
|---|---|---|
| **A 档（全量假 LLM）** | Claude Code、Codex、TRAE CLI、Pi、DSH、Antigravity、Droid（BYOK）、标准协议仓外插件 | 100% 离线假 LLM 跑全套适用场景与跨版本续聊；不做真实网关抽检（§6 2026-12-03） |
| **B 档（混合模式）** | 当前无内置后端 | 本地验证探测与握手，真实回合需账号抽检 |
| **C 档（私有协议）** | Cursor Agent（假后端已可跑全部场景，A 档待失败项清零，见 §5.5） | `pnpm cli:compat run cursor` 默认连 MockLlmHub 的 Cursor 协议模块离线运行；`--live` 仍跑真实账号 |

仓外插件无需在主仓注册任何代码：运行 `pnpm cli:compat run <plugin.agentId> --plugin-dir <插件目录>` 即可复用同一套 `MockLlmHub` 与 TCK 场景集。

### 3.4 零膨胀录制与漂移闭环（每版全跑，有变才录）

- **PR CI（纯离线）**：继续只跑 `apps/server/src/backends/conformance.test.ts` 与既有 `fixtures/` 回放测试，守住已验证历史版本不退化。
- **新版预检（`scripts/cli-compat/drift.ts`）**：跑完 TCK 后，比对本次运行采集的输入词汇表（JSON-RPC method / item type、hook event、transcript row type）与清单里该后端的 `vocabulary`。`vocabulary` 是此前前移 `testedThrough` 的各次运行看到的词汇的并集，由 `--write-manifest` 在前移时并入；只有本次出现、基线里没有的词汇算漂移，少了的不算。清单里还没有 `vocabulary` 的后端，退回比对 `apps/server/src/backends/*/fixtures/` 中最新录制，那些录制来自别的场景，即使 CLI 没变也会报出差异：
  - **满足 §3.5 且无新增未知签名**：不写入重复录制，直接更新兼容清单与 `testedThrough`；
  - **出现未知签名或场景失败**：只针对漂移/失败场景调用 `pnpm record` 或导出脱敏样本入库，修复适配并通过回放测试后再合入。

### 3.5 兼容凭据与运行时安全降级

1. `--write-manifest` 和 `record` 按下列规则更新 [兼容清单](../../apps/server/src/backends/compat-manifest.json)。
   - 新版本须有全部场景的结果，`probe-basic` 和 `basic-turn` 均通过，其他适用场景通过。曾通过的场景变为不适用时要核对原因。缺旧版二进制时只允许 `cross-version-resume` 报未执行。
   - 同版本可只更新部分场景。每项新结果记录实际的 `testedVersion`。保留的历史结果可能来自旧版，缺少该字段时版本未知。存在失败、宿主残留或候选版本证据不足时保留原清单，命令返回非零。
   - `pnpm cli:compat check-manifest` 校验源码与清单的 `testedThrough` 一致且不含失败项。
2. **能力分级门控（`packages/plugin-api/src/kit/cli-version.ts#cliCapabilityMode`）**：
   - `blocked`：低于 `minimum`，按适配器规则拒绝启动；
   - `full`：处于 `[minimum, testedThrough]` 区间，启用全部能力；
   - `conservative`：高于 `testedThrough` 或版本不可读——**L1 基础通路**（发消息、收回复、读历史）照常放行并提示 `untested`；**L2 脆弱自动化**（多步 TUI 走屏、屏幕版面推断）自动退回保守模式，避免在未验证的新界面上误操作。
   - `pnpm cli:compat` 在自身进程里设置 `RIFFET_CLI_COMPAT_VERIFYING=1`，被测的新版按 `full` 运行：套件要验证的正是完整自动化在新版上是否可用。低于 `minimum` 仍为 `blocked`。
3. **上游哨兵（`scripts/cli-compat/upstream.ts`）**：查询各仓内 CLI 官方渠道的最新版本，对照本机安装版与 `testedThrough` 输出差异表，供「AIF 每周检查」定期调用；只产出报告，不自动改代码或覆盖本机 CLI。

## 4. 目录布局与命令

```text
scripts/cli-compat/
├── cli.ts                    # 统一命令行入口（pnpm cli:compat）
├── sandbox.ts                # 隔离目录、候选二进制、持久重启目录与进程清理
├── tck.ts                    # 统一 HTTP + Sync v3 场景执行器与全局不变量
├── drift.ts                  # 词汇表漂移对比与候选样本导出
├── manifest.ts               # compat-manifest.json 读写与一致性校验
├── upstream.ts               # 上游发布渠道最新版本检查
├── backends/                 # 各仓内后端及仓外插件的薄接入配置
└── mock-llm/
    ├── types.ts              # 归一化请求/剧本/故障/审计类型
    ├── gates.ts              # Barrier/Gate 双向同步栅栏
    ├── hub.ts                # HTTP + WebSocket 假 LLM 引擎与语义路由
    ├── scripts.ts            # 标准 TCK 场景剧本库
    └── protocols/            # anthropic / openai-responses(+ws) / openai-chat / gemini
```

常用命令：

```bash
pnpm cli:compat list                                        # 列出全部场景与后端接入档位
pnpm cli:compat check-manifest                              # 校验源码 testedThrough 与 compat-manifest.json 一致
pnpm cli:compat upstream [backend|all]                      # 检查官方渠道最新 CLI 版本（只读）
pnpm cli:compat run <backend|all> [--scenario id1,id2]      # 沙盒 + 假 LLM 跑 TCK
pnpm cli:compat run claude --bin /tmp/claude-new --prev-bin /usr/local/bin/claude --scenario cross-version-resume
pnpm cli:compat run <backend> --write-manifest              # 将本次实测结果写回 compat-manifest.json
```

运行 `pnpm cli:compat run traex` 时，TCK 在临时 `$TRAE_HOME/traecli.toml` 配置 Responses provider，服务地址指向本次运行的 `127.0.0.1` 端口。CLI 的配置、会话、WS 令牌和 `riffet-mux` socket 都存放在本次运行目录。TCK 关闭服务器的全机终端宿主扫描，结束时按本次运行的 socket 和令牌目录回收进程。macOS 上探测、主进程、TUI 和工具子进程受同一份 Seatbelt 策略约束，出站 IP 仅限本机；Linux 上与 Droid 等 A 档后端一致，通过干净环境（`env -i`）、独立沙盒 `HOME`/`TRAE_HOME` 与指向回环 `MockLlmHub` 的 `TRAE_API_BASE_URL` / `HTTP_PROXY` / `HTTPS_PROXY` 隔离。生产 profile 仍由 TRAE 自己管理认证和模型源。

0.217.0 在这份自定义 provider 配置下的原生 `model/list` 返回空列表。测试按配置中的模型 ID 发起回合，配置切换用原生权限档位。模型请求声明 `parallel_tool_calls: false` 时，`tool-parallel-ooo` 记为 `not-applicable`，其他工具场景按次发出 `Read`、`Bash` 或 `Agent` 调用。审批覆盖 `read-only` 下的 Bash 提权与允许、拒绝、取消；普通工具回合使用 `danger-full-access`，CLI 外层的 Seatbelt 始终生效。跨版本续聊另需传入 `--prev-bin <旧版 traex>`，两个版本各有独立启动器，共用同一份沙盒会话数据。

Droid 的 mock 配置把 BYOK、Factory API、遥测和 HTTP 代理指向回环地址。需要从操作系统限制所有子进程的出站 IP 时，macOS 上可这样复测。系统的 `/bin/ps` 用于只读核对进程归属。

```bash
sandbox-exec -p '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))(allow network-outbound (remote ip "localhost:*"))(allow process-exec* (with no-sandbox) (literal "/bin/ps"))' \
  pnpm cli:compat run droid --scenario probe-basic,basic-turn
```

### 4.1 反复重启与异常退出

`scripts/soak-agent.ts` 用已安装的 CLI 和本地模拟模型重复跑三项 TCK 场景。要求后端支持离线模拟和运行中重启接管。默认选 Claude Code，也可以用 `--backend codex`。每轮使用独立的项目、CLI 配置和数据库。

```bash
pnpm exec tsx scripts/soak-agent.ts --seconds 120 --interval 30 --report /tmp/riffet-agent.json
```

| 场景 | 每轮核对 |
|---|---|
| `busy-queue` | 忙时发送第二条消息。第一回合结束后队列继续推进，时间线上只出现一条对应输入。 |
| `restart-mid-turn` | 模型暂停输出，在已确认投递后重开同一数据库和服务。原回合完成，时间线代次不变，回答末段可见。 |
| `cli-sigkill-recovery` | 强制退出本轮 CLI，确认原消息只到达模型一次。后续消息可以安全继续或保持阻塞。 |

默认至少跑一轮。七天取 `--seconds 604800`，间隔按每轮开始时间算。到时只完成已开始的轮次，等待期间到时则直接结束。报告原子替换，只有 `state=passed`、`elapsedSeconds` 达标、三项次数都等于 `rounds` 才算通过。中断、缺样和版本变化都不能通过。

每轮清理后查看验证进程的文件描述符和 RSS。mux 需要强制回收或文件描述符比首轮多两个以上时判失败。RSS 只记录首轮、当前值和峰值，包含验证工具开销。CLI 的独立辅助进程由 TCK 回收。

这项实测覆盖同一 Node 进程中反复创建服务和恢复会话。整机断电、单会话持续运行七天、真实模型的任务完成率需要另测。

## 5. 兼容闭环

上游发布新版后，按「发现 → 隔离验证 → 结果入库 → 运行时降级与信号」闭环处理。确定性的部分由 CI 执行，需要判断的修复由人或团队成员（[TEAM.md](../TEAM.md)）在 CI 报告失败后处理，不做定时空转。

| 阶段 | 内容 | 状态 |
|---|---|---|
| P0 | 版本声明与清单一致 | 已落地 |
| P1 | 发现与定时验证 | `upstream`、`fetch`、`record`、`weekly` 与 CI 工作流已落地；定时触发等 Linux 首跑 |
| P2 | 统一的版本档位与 L2 降级 | Claude、Antigravity 已落地；Cursor 推迟到 P4 |
| P3 | 运行时兼容信号 | 已落地（`riffet doctor`） |
| P4 | Cursor 离线假后端 | C1–C3 已落地；两种钩子变体各跑 40 个场景，失败项见 §5.5 |

### 5.1 P0：版本声明与清单一致

- CI 的 `verify.yml` 运行 `pnpm cli:compat check-manifest`；`pnpm verify` 在后端目录、Cursor 与 Antigravity 插件或 `scripts/cli-compat/` 变动时也会运行它。
- `--write-manifest` 前移 `testedThrough` 时，同时改写源码里的版本声明（定位方式与 `readDeclaredCliVersions` 相同，跟随标识符与相对导入找到字符串字面量）。清单与源码由同一条命令更新，不手改。
- 源码不直接读取清单：插件不能导入核心目录的文件，仓外插件也要自己声明版本范围。

### 5.2 P1：发现与定时验证

- `pnpm cli:compat upstream --json` 输出 `UpstreamCheckResult[]`。退出码：`10` 有后端上游领先（其他渠道查询失败时也是 10，先验证能验证的），`1` 有渠道查询失败，`0` 全部在已验证范围内。没有公开发布渠道的后端（Droid、Cursor）以本机已安装的版本作为上游版本。
- `.github/workflows/cli-compat.yml` 每周在 Linux 运行，也可手动指定后端与版本。
  - `detect`：运行 `upstream --json`，挑出上游领先且能在 CI 安装的后端（npm 与公开清单渠道；Droid、Cursor 没有可安装的发布）。
  - `verify`（矩阵）：`cli:compat fetch <后端> <版本> --into <目录>` 装候选版本（npm 不跑安装脚本；TRAE CLI 与 Antigravity 只发布最新版，按清单里的摘要校验），再运行 `cli:compat run <后端> --bin <候选> --out <报告> --export-drift <目录>`，上传报告。这个 job 执行第三方二进制，只有 `contents: read`，不读取任何 secret，全部可安装后端均在 Linux runner 上运行。
  - 失败场景的 `trace` 记录模拟模型操作前和失败时的[脱敏读屏回放结果](../RIFFET-SURFACE.md#24-s3--统一-cast--decision-trace-与确定性回放)。`trace.actions` 是保留的操作前画面数。真实账号运行跳过画面采集。
  - `report`：不执行候选版本，只读报告。`cli:compat record <报告> --summary <文件>` 把通过的运行合入清单并前移版本声明；有失败场景或泄漏 `riffet-mux` 宿主的运行不合入，按「后端 + 版本」打开或追加一条 `cli-compat` 标签的 issue，内容只有版本号、场景判定、脱敏后的说明与词表差异。有合入时推一个分支并开 PR，正文列出各版本的判定与词表差异，由人审核合入；词表有新增但场景全部通过的，也走 PR，在审核时判断。这个 job 要推分支，所以有 `contents: write`，另有 `issues: write` 与 `pull-requests: write`。用 `GITHUB_TOKEN` 开的 PR 不会触发其他工作流，合入前要手动跑一次 CI；仓库设置里要允许 Actions 创建 PR。
- 发版前（[RELEASE.md](../RELEASE.md)），`upstream` 领先且未验证的后端给出警告，不阻断。
- `pnpm cli:compat weekly [--run] [--state-dir <目录>]` 覆盖 CI 做不到的部分：列出本机已安装且高于 `testedThrough` 的版本，`--run` 时对 A 档后端跑 TCK（每个后端要几分钟）；汇总本机兼容信号（§5.4）。只保留最新一份报告，写在数据目录下 diagnostics 目录的 cli-compat-weekly 子目录，不进仓库，也不改清单：通过的版本在仓库里用 `record <报告>` 记录。退出码同 `upstream`，另在有 TCK 失败时返回 `1`。Cursor 的录制刷新等 P4（§5.5）。

### 5.3 P2：统一的版本档位与 L2 降级

- 档位由各后端用自己已读到的版本算：`@riffet/plugin-api/kit` 的 `cliCapabilityMode` / `isVerifiedCliVersion` 配后端声明的 `cliVersions`。Claude 的探测在 `runtime.ts#untestedVersion`，Cursor 的版本在能力报告里，Antigravity 在启动前跑 `--version`。不给 `AgentContext` 加字段：各后端本来就读版本，宿主再算一遍只多一份要同步的状态。
- 每个后端的 L2 动作在 `conservative` 下的去向：

| 后端 | L2 动作 | `conservative` 下 | 状态 |
|---|---|---|---|
| Claude Code | 切回主输入框、停后台 shell、按屏幕收敛状态 | 拒绝并交给终端 | 已有 |
| Claude Code | 读屏流式草稿 | 本进程第一次报告漂移后不再读屏起草，回答按块从转录到达（`transcript-source.ts#stopLive`） | 已落地 |
| Antigravity | 给成员独立配置目录复制引导完成记录 | 不复制，agy 显示自己的引导页，队列报告待操作（`config.ts#ONBOARDING_CACHE_RANGE`） | 已落地 |
| Antigravity | 读屏判断输入框为空 | 发送前置条件（[DELIVERY.md](../DELIVERY.md) S2），不降级 | — |
| Cursor | 输入框写坏后清空重写（`input-delivery.ts`）、读屏答复对话框（`turnControls`） | 不清空重写，交给回执阶段；对话框报告 `attention` | 可用 `pnpm cli:compat run cursor` 验证；是否改动待 §5.5 的失败项清零 |
| Codex、TRAE CLI、Pi、DSH、Droid | 无，走协议 | 只显示未验证；引导仍按协议握手与 `minimum` 门控 | — |

- 新增的读屏推断或多步按键要按版本档位写明降级去向（`apps/server/src/backends/AGENTS.md`）。

### 5.4 P3：运行时兼容信号

| 信号 | 来源 |
|---|---|
| `untested-version` | 可用性探测读到高于 `testedThrough` 的版本（`backends/catalog.ts`），每个版本每个进程一次 |
| `screen-drift` | Claude 读屏草稿与转录不一致 |
| `conservative-hold` | §5.3 的降级把一次操作交给终端 |
| `delivery-uncertain` | 投递进入 `uncertain`（`store/runs.ts#applyRunEvent`），每条消息只在进入时记一次 |

- 每条信号只记 `(日期, backendId, cliVersion, kind)` 的次数与最后时间，不含正文。实现在 `apps/server/src/compat-signals.ts`：内存计数，延迟写入数据目录下 diagnostics 目录的 compat-signals.json（与崩溃诊断同处），保留天数、条数和写入间隔放在 `SERVER_BUDGET`。数据丢失不影响任何功能。
- 插件后端不经新接口上报：`untested-version` 与 `delivery-uncertain` 在宿主的探测和投递状态里已经记到；插件自己的读屏漂移暂不计。
- `riffet doctor` 的 Agents 一节为有信号的后端各加一行警告（未验证版本本身已显示在该 CLI 的行里，不重复）。`riffet doctor` 是独立进程，所以信号落盘而不是只留在服务内存；不改 `/api/doctor`，不新增路由与界面，不上传遥测。
- 读屏「连续无法识别状态」暂不计：各后端还没有统一的判定点，先由 `screen-drift` 与 `conservative-hold` 覆盖。
- 多服务器：B 类，每台服务器只显示自己的信号。Mac：M，入口打开 Web。

### 5.5 P4：Cursor 离线假后端

Cursor 的后端协议是 Connect + protobuf（`/agent.v1.AgentService/Run`；开启 `network.useHttp1ForAgent` 后为 `RunSSE` 加 `/aiserver.v1.BidiService/BidiAppend`），CLI 的 `--endpoint` 与 `--agent-endpoint` 可以指向本地服务，`backend/api-cache.ts`、`native/model-tap.ts` 已是这种前置服务。在 `mock-llm/protocols/` 增加 Cursor 协议模块，共用剧本、栅栏与 TCK；未知 RPC 或字段返回 Connect `unimplemented`，作用同 417。

| 步骤 | 内容 | 状态 |
|---|---|---|
| C1 前置验证 | 真实 cursor-agent 指向本地端点并使用假 key，不登录启动 | 已完成 |
| C2 文本场景 | 启动、对话、多行、思考、打断、重启接管、排队 | 已落地 |
| C3 工具场景 | 读、写、改、Shell、AskQuestion、Task（子代理）、读图、后台 Shell 与后台子代理（含 CLI 自起的完成回合） | 已落地；MCP、HTTP/2 `Run` 未建模 |

运行方式：

```bash
pnpm cli:compat run cursor --hooks server    # 默认：像官方服务器那样要求 CLI 执行 beforeSubmitPrompt / afterAgentResponse / stop 钩子
pnpm cli:compat run cursor --hooks none      # 像网关那样从不请求钩子，回合结束只能靠聊天库与实时抓取
pnpm cli:compat run cursor --live            # 真实账号，沿用原行为
```

- Riffet 自己拉起 CLI（`riffet-mux` 宿主、TUI），profile 带 `apiEndpoint`、`agentEndpoint`、`apiKey`，所以 `backend/api-cache.ts` 的前置服务照常插在 CLI 与 hub 之间。CLI 经沙箱内的启动脚本运行：空 HOME、`SHELL=/bin/sh`（否则登录 shell 快照在首次执行前要 7–10 s），并追加一个拒绝非回环连接的预加载，追加在 `NODE_OPTIONS` 末尾，不影响 Riffet 的实时抓取预加载。
- 钩子请求来自 CLI 随附的 schema：`ExecServerMessage.execute_hook_args`（27）里的 `ExecuteHookRequest`。顺序（提示钩子在首次模型调用前、回复钩子在每段文本后、stop 在回合结束后）是假设，没有官方服务器的录制可对照；用户停止时 mock 不发 stop。
- 离线模式无法表达的场景在适配器的 `mockNotApplicable` 里写明原因，报告为 `not-applicable`：Cursor 目前没有；`cross-version-resume` 需要 `--prev-bin`。
- 后台任务：`Shell` 带 `block_until_ms: 0` 时 mock 发 `is_background` 的 `ShellArgs`，CLI 回 `ShellStream.backgrounded`（shell id、pid），日志写在 terminals 目录；`Task` 带 `run_in_background` 时 `SubagentArgs.run_in_background` 置位，CLI 立即回 `SubagentSuccess` 并另起子运行。任务结束后 CLI 自己开一个以 `background_task_completion_action` 为动作的运行，mock 把它存成 `<system_notification>` 消息并按剧本回答（`TCK_BG_TASK_REPORTED`）。后台 Shell 和后台子代理都是带 `stop` 的车道活动，`bg-shell-stop`、`bg-stop-single-and-multi` 在离线下走 CLI 自己的任务列表（空输入框时 ↓、Enter，选中行按 `k`），完成回合报告 `aborted`；`completionStartsTurn: true` 让 `subagent-bg-unblocked` 在放行子代理后检查完成回合被记为任务通知、会话回到 idle、下一条消息照常派发。完成通知的文本是对转录读取器所解析格式的重建，没有官方服务器的录制可对照。
- `record` 只合入没有失败场景的报告。Cursor 的报告带 `notes: Offline mock hub …, hooks=<变体>`，两个变体都通过后各记一次。

- 仓库公开：夹具只存字段结构与合成值，不存真实响应；账号信息类 RPC（如 GetMe）一律合成。
- 录制需要真实账号，由账号持有人发起。之后的版本升级只在出现未知字段时补录。

`zero-output-disconnect` 用 137 行合成输入，在 100/80 列各跑首条和热会话，假模型在首个内容块前直接断开 TCP。场景要求请求发出后 15 秒内失败、回到 idle、清空草稿、下一条完成，并核对旧请求未重发。Cursor 的帧观测写在隔离目录，可用 `pnpm record cursor frames <名称> --from <观测.json>` 脱敏录入。2026-12-09 的 Cursor 实测仍在自动重连，恢复草稿分支缺少真实协议复现，场景当前失败，因此没有接入 `pnpm verify` 的投递场景集，只能按名称单独运行；不要据合成核心用例把它记为通过。

## 6. 决定记录

| 日期 | 决定 | 原因 |
|---|---|---|
| 2026-11-28 | 假 LLM 引擎在仓库内基于 Node `http` + `ws` 零新增依赖实现，不引入外部 Go/Rust 二进制 | 开源 mock 工具缺少与宿主同步的 Barrier 原语，且跨平台二进制分发增加维护成本；Node 24 与 `ws` 已在仓库内 |
| 2026-11-28 | 未命中剧本的请求返回协议原生 417 错误，不做静默文本兜底 | 静默兜底会掩盖 CLI 升级后新增或改形的请求（借鉴 Goose `acp_fixtures`） |
| 2026-11-28 | 每版必跑 TCK、仅发生词汇表/行为漂移时落盘新录制 | 避免每个上游小版本复制整套 fixture 导致仓库膨胀与评审失焦 |
| 2026-11-28 | 未验证新版默认 L1 放行、L2 保守降级（`cliCapabilityMode`） | 不阻断用户升级 CLI，同时阻止多步按键或脆弱屏幕解析在未知版本上误操作 |
| 2026-11-28 | Cursor 与 TRAE 封闭路径不硬逆向伪造，采用 B/C 档混合验证 | 维护私有协议逆向 mock 的脆弱度高于适配本身，保留最小真实抽检更可靠 |
| 2026-12-03 | 推翻上一条中关于 Cursor 的部分：为 Cursor 做离线假 Connect 后端（§5.5） | CLI 端点可配置，仓库里已有本地前置服务与 Run 流的编解码；只靠真实账号抽检时 Cursor 只有 5 个场景有证据，风险高于维护假后端的成本 |
| 2026-12-03 | A 档后端不做真实网关抽检，以 MockLlmHub 结果为准 | 真实网关需要凭据与额度，且结果不可复现；协议形态的变化已由 417 严格错配与词汇表漂移检测覆盖 |
| 2026-12-03 | 新版的发现与验证由 CI 定时执行，失败开 issue、通过开 PR；修复由人或团队成员在 issue 出现后处理 | 确定性的部分不需要模型；成员只在有失败时被唤醒，避免定时空转 |
| 2026-12-05 | Cursor 的 TCK 默认走假后端，两种钩子变体（`server`、`none`）各跑一遍 | 官方服务器会要求 CLI 执行 stop 等钩子，网关不会；Riffet 两种环境都要工作，只测一种会漏掉另一种的回合结束判定 |
