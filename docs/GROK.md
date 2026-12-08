# Grok Build 接入方案

日期：2026-12-08。状态：方案，未实现。依据是 Grok Build `2.0.15 (public 1.0.106) [unified]` 的本机实测（隔离 `GROK_HOME`、私有 tmux、临时仓库，未改用户的 `~/.grok`、`~/.cursor`）和它自带的文档 `~/.grok/docs/user-guide/`。未验证版本需要重新验收。

## 1 背景与决定

Cursor 在 2026-11-30 更名为 Grok Build。新安装器把 `~/.local/bin/{grok,agent,cursor-agent}` 都指向 `~/.grok/bin/agent-host`（原生 Rust 二进制），旧版 Cursor CLI 留在 `~/.local/share/cursor-agent/versions/<版本>/`。Grok 的 TUI、启动参数、配置目录、登录与 Cursor CLI 都不同；它内部仍运行 Cursor 的 agent harness（会话库表名 `cursorDiskKV`、子命令 `generate-rule` 生成 Cursor rule）。

| 决定 | 依据 |
| --- | --- |
| Grok Build 是一个新 Agent，ID `riffet.grok`（插件 Agent ID），不在 Cursor 后端里按版本分支 | 启动参数、画面、配置、登录、hooks 全部不同，混在一个后端里每个环节都要两套；插件 Agent ID 不需要改核心枚举，四端经 `plugin-agents` 已能显示 |
| Cursor 后端只修缺陷，固定在旧版 CLI 上 | `cursor-agent` 指向 Grok 时改用 versions 目录里最新的 Cursor CLI，并强制 `--disable-auto-update`；没有旧版时报 `CURSOR_CLI_REPLACED`，不启动 Grok（`plugins/riffet/cursor/cli-driver.ts#resolveCursorExecutable`，已实现） |
| 终端优先，不走 ACP | 与现有原则一致（Grok 的 `--output-format streaming-json` 是 ACP 更新流，只用于探针）；会话是 tmux 里的 Grok TUI |
| 回合边界以 hooks 为准 | Grok 的 `Stop` / `StopCancelled` 带 `promptId`，比 Cursor 网关下没有 Stop hook 可靠 |

Mac：W 类（会话中用到），随插件 Agent 在 Mac 显示，不单独做原生页；提供商设置走 Web。

## 2 已验证事实

「实测」指本次隔离探针；「文档」指只见于 Grok 自带文档。

| 项目 | 结论 | 来源 |
| --- | --- | --- |
| 自定义提供商 | `$GROK_HOME/config.toml` 的 `[model.<key>]` 可用，不需要 `grok login`；`env_key` 指向放密钥的环境变量 | 实测 |
| 兼容中转 | 经一个同时提供 Anthropic 与 OpenAI 协议的中转，`api_backend = "messages"` 与 `"responses"` 带工具调用都能跑通；`chat_completions` 在工具调用时失败（见 §5） | 实测 |
| 按启动选提供商 | 没有 `--config` / `--settings`；`GROK_CONFIG` 叠加层会丢掉 `api_key`/`env_key`。只能每个提供商一个 `GROK_HOME`、生成自己的 `config.toml` | 实测 |
| 会话存储 | 不是文档写的 `sessions/<cwd>/<id>/updates.jsonl`。[unified] 构建写 `$GROK_HOME/agent-host/sessions/<id>/session.sqlite`（WAL），旁边有 `meta.json`、`usage.json`、`grok-session-model`、`grok-session-effort` | 实测 |
| 会话库格式 | 消息层与 Cursor `store.db` 相同：Cursor 插件的 `decodeRoot`、`userQuery`、`mapTranscript` 直接读通 Grok 会话（含工具、子 Agent、被中断的回合）。容器不同：表是 `ItemTable` + `cursorDiskKV`，blob 键 `agentKv:blob:<id>`；最新根在 `ItemTable['agentHost:sessionManifest'].latestRootBlobIdHex`（`meta.json` 有同一字段），标题在 `meta.json.title`，模型在 `agentHost:turnModel.modelId` | 实测 |
| 逐步写入 | 每一步换一次根并写进 WAL，主文件 mtime 回合中不变，要看 `-wal`；单个长工具执行期间根不变，进行中的一步只在根的字段 4（pending） | 实测 |
| 工具结果 | `highLevelToolCallResult` 对 Write、Shell、Task 用 `outputDigest`（Read 仍是 `output`）；中断的工具结果是 `outputDigest.spawnError{error:"Aborted"}`、`isError: true`，之后没有助手消息 | 实测 |
| 子 Agent | `Task` 的工具结果带 `agentId`，子会话是独立的 `sessions/<agentId>/`，自己的 meta 不指回父会话；`grok sessions list` 里显示为未命名会话 | 实测 |
| 转录 JSONL | `$GROK_HOME/agent-host/projects/<cwd-slug>/agent-transcripts/<id>/<id>.jsonl`，Cursor 格式，TUI 下逐步追加；没有工具结果、没有回合结束标记，headless 下不完整。hooks 的 `transcriptPath` 指向它 | 实测 |
| hooks | `config.toml` 的 `[[hooks.<Event>]]` 或 `$GROK_HOME/hooks/*.json`；文件夹信任后才执行。TUI 实测触发 SessionStart、UserPromptSubmit、Pre/PostToolUse、Stop、StopCancelled、Notification(permission_prompt)。载荷同时有驼峰和下划线键；会话 ID 只在 stdin 里。退出时另有一次 `Stop(reason:"shutdown")`，不带 `promptId` | 实测 |
| 回合身份 | 用户消息的 `providerOptions.cursor.requestId` = hook 的 `promptId` = `Stop.promptId`（4/4，含被中断的回合和子 Agent 的提示）；headless 结果里的 `request_id` 是另一个值 | 实测 |
| 关掉兼容来源 | `[compat.claude]` / `[compat.cursor]` 的 `hooks`、`mcps`、`rules`、`skills`、`agents` = false，或 `GROK_CLAUDE_HOOKS_ENABLED` / `GROK_CURSOR_HOOKS_ENABLED` | 实测 |
| 每次启动注入 | `--plugin-dir` 只在 `grok agent stdio|serve` 下有；顶层没有注入 hooks 或 MCP 的参数 | 实测 |
| TUI | 空闲是带框输入栏 `│ ❯ │`，底框写模型 key 与权限模式（`default` 模式不写模式）；忙时 `⠧ Responding… 1.2s … [stop]`、工具执行时 `◆ Running <工具> …`，页脚有 `Ctrl+c:cancel`；结束后输入框上方 `Worked for 19s`。Ctrl+C 中断（Esc 不中断），中断后 `StopCancelled`；忙时 Enter 进入队列 `▾ Queued n`，回合结束自动发送。从启动到出现输入框 0.2–0.8 s | 实测 |
| 粘贴 | 括号粘贴的多行长文本折叠成 `[Pasted: n lines]`，一次 Enter 作为一条提交，`UserPromptSubmit.prompt` 与原文逐字节相同；短文本不折叠 | 实测 |
| 退出 | `/exit` 可靠；空输入栏 Ctrl+D 不退出，Ctrl+C 要 1 s 内按两次 | 实测 |
| 审批 | 默认模式是 auto-review，不弹审批；`--permission-mode default` 下 Write 弹选项卡 `┃  ›  Allow Edit to <path>?`，选项按数字选择，同时 `Notification(permission_prompt)`；并非每条 Shell 都弹 | 实测 |
| 出错 | 鉴权失败（401）先后触发 `Notification(agent_error)` 与 `StopFailure`（`error`、`errorDetails`、`lastAssistantMessage`）；端点不通时无限重试（`Connection failed \| Retrying (attempt n)`），不触发 `StopFailure`，只能 Ctrl+C。回合结束 60 s 后有 `Notification(idle_prompt)` | 实测 |
| 信任 | 首次进入目录有信任确认，`--trust` 跳过（headless 与 TUI） | 实测 |
| 会话 ID | `--session-id <uuid>` 新建、`--resume <id>` 保持、`--fork-session` 换新 ID；`/clear` 换新 ID 并触发 `SessionStart(source:new)` | 实测 |
| 模型 | 启动用 `-m <key>`、`--reasoning-effort`；`/model <key> [effort]` 会改写 `config.toml` 的默认模型；模型 key 互为前缀时 `/model` 解析错 | 实测 |
| 后台进程 | 每个 TUI → `sh` 监管进程 → Node `host-server`（`--stop-on-stdin-close`），socket `$GROK_HOME/agent-host/daemon-<TUI pid>.sock`；同一 `GROK_HOME` 的两个 TUI 各有一个，不共享。关 pane、`/exit`、SIGTERM、SIGKILL 后 0.5 s 内全部退出；残留空的 `.sock.lock`，SIGKILL 时 `active_sessions.json` 留一条旧记录。常驻内存约 TUI 130 MB + host-server 280 MB | 实测 |
| 注入 | `NODE_OPTIONS` 到不了 host-server（只传给 hook 子进程）；未写入文档的 `GROK_AGENT_HOST_NODE_ARGS` 会插进 host-server 的 node 参数，`--require` 可用，但它替换默认的 `--max-semi-space-size=8 --heap-growing-percent=50`，要自己补上 | 实测 |
| 模型请求 | 自定义提供商时 host-server 主线程用 `globalThis.fetch` 发 `POST <base_url>/messages`（SSE），无 http2、无 Connect RPC；每回合两次请求（一次生成会话标题、一次正式回合）；启动时对每个 `[model.*]` 请求一次 `/models`。内置 xAI 提供商的传输未测 | 实测 |
| 首次启动 | 把 `claude-plugins-official` 插件市场 `git clone` 到 `$GROK_HOME/marketplace-cache`，需要网络 | 实测 |
| 用户插件 | 隔离的 `GROK_HOME` 且 `[compat.*] hooks = false` 时，用户 Claude 插件的 hook 仍会执行：Grok 也扫描 `~/.claude/plugins/`（`09-plugins.md` 插件位置表），`compat.claude.hooks` 只管 `settings.json`。用户自己装的插件在 Riffet 会话里照常生效，与 Cursor 一致，不做隔离 | 实测 + 文档 |
| 自动更新、遥测 | `[cli] auto_update = false` 或 `GROK_DISABLE_AUTOUPDATER=1`；`[features] telemetry = false` 或 `DISABLE_TELEMETRY=1` | 实测（流量未测） |
| 旧 Cursor 会话 | `grok -r <Cursor 会话 ID>` 从 `CURSOR_CONFIG_DIR`（否则 `~/.cursor`）的 `chats/<md5(cwd)>/<id>/store.db` 复制一份到自己的会话库后续聊，原库不动，`sessions list` 不列出它 | 实测（合成的 store.db；真实库的压缩和子 Agent 未测） |
| 跨 `GROK_HOME` 续聊 | 把 B 的 `agent-host/sessions`、`agent-host/projects` 链接到 A：两边互相列出、续聊（headless 与 TUI），换模型照常；续聊会把 `turnModel` 改成当前模型 | 实测 |

## 3 结构

```mermaid
flowchart LR
    chat[对话视图] --> commands[SessionCommands 与 Dispatcher]
    commands --> backend[GrokBackend riffet.grok]
    backend -->|受保护的终端操作| pane[tmux pane]
    pane <--> tui[grok TUI]
    tui --> daemon[grok host-server]
    daemon -->|hooks| bridge[会话绑定的 hook 桥]
    daemon -->|session.sqlite| source[GrokTranscriptSource]
    bridge --> source
    source --> journal[Journal 与 Timeline]
```

### 3.1 提供商与 `GROK_HOME`

- 所有提供商（包括内置）都用 Riffet 所有的 `GROK_HOME`，不往用户的 `~/.grok` 写配置。往 `~/.grok/hooks/` 写文件被否决：用户目录里只要有 hook，用户自己用 grok 时除家目录外每个目录都会弹信任确认（`10-hooks.md` 信任一段）。
- 内置提供商在 Riffet 的目录里单独登录一次（提供商页给登录入口，与 Cursor 的登录流程相同），凭据只在该目录；同一账号两处登录、各自刷新令牌是否互不影响，以及内置 xAI 提供商的模型传输，都要有 Grok 账号才能实测；目前没有账号，内置提供商暂缓，P1–P2 只做自定义提供商。用户 `~/.grok/config.toml` 里的 MCP、自定义模型等由插件只读合并进生成的配置。
- 自定义提供商（中转、网关等）：每个提供商一个 Riffet 所有的目录 `<state>/plugin-data/riffet.grok/homes/<profileId>/`，插件生成 `config.toml`（`[model.*]`、`[cli] auto_update = false`、`[compat.*] hooks = false`、hooks），密钥只经 `env_key` 指向的环境变量进 pane，不落盘。
- 会话共享：参照 Cursor 的 `shareCursorChats`，各提供商目录的 `agent-host/sessions` 和 `agent-host/projects` 链接到用户 `~/.grok/agent-host/` 下的同名目录，用户在终端里 `grok --resume <id>` 也能接着聊，`continuationKey` 取真实路径，换提供商续聊不丢历史（P0 已验证，`data.sqlite` 各自一份不影响）。
- 换模型和强度用重启 `-m` / `--reasoning-effort`，不用 `/model`，避免改写用户的默认模型。

所有权（AIF §5.1.1）：提供商目录由插件在保存提供商时创建、`config.toml` 只由插件写、按 profileId 索引、删除提供商时回收；会话库由 Grok 写，插件只读。

### 3.2 启动

`grok --session-id <uuid> --trust -m <model> [--reasoning-effort <e>] [--permission-mode <mode>]`，续聊 `--resume <id>`。环境：`GROK_HOME`（自定义提供商）、`GROK_DISABLE_AUTOUPDATER=1`、`DISABLE_TELEMETRY=1`、密钥变量、Riffet 会话令牌。审批模式映射：`allowlist` → `default`，`auto-review` → `auto`，`unrestricted` → `bypassPermissions`。

### 3.3 转录

主来源是 `session.sqlite`。从 Cursor 插件复制、此后各自维护的部分：`protoFields`、`decodeRoot`（含 pending 一步）、消息解析、`userQuery`、转录映射与工具描述、压缩归档。需要另写或改的：

- 读取器：只读打开 `session.sqlite`，根取 `agentHost:sessionManifest.latestRootBlobIdHex`，blob 取 `cursorDiskKV['agentKv:blob:'+id]`；会话元数据由 sessionManifest、`meta.json`、`turnModel` 组成。
- 工具结果同时读 `outputDigest` 与 `output`，否则 Shell 的退出码、Task 的 `agentId`、Write 的差异会丢。
- 子 Agent 只能经父会话 Task 结果里的 `agentId` 认领。
- 变化监听看 `session.sqlite-wal` 并轮询，不看主文件 mtime。

回合 ID 用用户消息的 `requestId`，与 hooks 的 `promptId` 相同，Run 与时间线按它对齐。
`agent-transcripts/*.jsonl` 只作用户行的快速回执；回合开始与结束来自 hooks（`UserPromptSubmit` → `Stop` / `StopCancelled` / `StopFailure`，按 `promptId` 配对），`Stop.lastAssistantMessage` 用作末条回复的兜底。

### 3.4 流式文本

Cursor 的 `live-tap.cjs` 不能直接用：它按 Cursor CLI 的进程名启用，只拦 Connect RPC。Grok 版的 tap 用 `GROK_AGENT_HOST_NODE_ARGS="--max-semi-space-size=8 --heap-growing-percent=50 --require <tap>"` 载入 host-server，包装 `fetch`，对响应 `clone()` 后只读解析 SSE（`text_delta`、`thinking_delta`、`input_json_delta`），不改请求和响应。原型实测一回合收到 67 个文本增量，早于回合结束。

- 这个变量没写进文档，随时可能变：tap 载入失败或版本不在验证范围时退回读屏（TUI 本身逐字显示），每步写进 sqlite 后再以库为准。
- 每回合有一次生成标题的请求，tap 按请求体区分，不当作回答。
- 内置 xAI 提供商走的传输未测，P2 单独探针；在那之前内置提供商只读屏。

### 3.5 交互

| 动作 | 做法 |
| --- | --- |
| 发送 | 空闲时括号粘贴 + Enter；回执靠 `UserPromptSubmit` 的 `promptId` |
| 忙时发送 | 进入 Grok 自己的队列（`▾ Queued`），与核心的排队互斥，P2 决定用哪一个 |
| 停止 | Ctrl+C，以 `StopCancelled` 确认；无限重试中也可用 Ctrl+C 停 |
| 审批 | `Notification(permission_prompt)` + 画面上的选项卡，按数字选择；选项文字随工具不同，按画面逐项读，不写死编号 |
| `/clear` | 跟随 `SessionStart(source:new)` 换绑新会话 ID，旧 ID 记入 `previousNativeSessionIds` |
| MCP 与 Riffet 工具 | 写进提供商目录的 `config.toml` 的 `[mcp_servers.*]`；内置提供商写 `~/.grok` 前需用户同意，或只在自定义提供商下提供 |

## 4 Cursor 会话的去向

- 已有 Cursor 会话继续由 `riffet.cursor` 用旧版 CLI 打开。
- 旧版 CLI 不在了（用户删了或从没装过）时，Cursor 会话只读；提供「在 Grok Build 中继续」：用 Grok 按 Cursor 会话 ID 续接，新建一个 `riffet.grok` 会话并引用原会话。这是跨 Agent 续接，排在 P3；Grok 续接时复制原库、不改原库（§2「旧 Cursor 会话」），真实库的压缩和子 Agent 要在 P3 补测。

## 5 兼容中转的验证

- 经同时提供 Anthropic 与 OpenAI 协议的中转时，`messages` 与 `responses` 两种 `api_backend` 的工具调用、流式输出、多轮都正常。
- `chat_completions` 失败在中转一侧：流式工具调用块的 `tool_calls[].type` 写成 `"function_call"`，OpenAI 规范是 `"function"`，Grok 校验拒收后一直重试。中转修正前，提供商配置优先选 `responses` / `messages`。
- P1 落地后：`pnpm cli:compat run grok` 跑 mock 场景（不需要凭据），另加一条可选的 live 场景，按 §3.1 生成配置，密钥从 Riffet 的提供商读取。

## 6 资源

每个 Grok 会话 = TUI（约 130 MB）+ 监管 `sh` + Node `host-server`（约 280 MB）。按 [性能与资源规范](guide/performance.md)：进程所有者是会话的 pane；host-server 随 TUI 退出（P0 已验证四种退出方式），插件不另做回收。插件在启动前清理 `agent-host/` 下 TUI pid 已不存在的 `daemon-*.sock.lock`。预热最多一个，与 Cursor 共用预算项。退出用 `/exit`，不用 Ctrl+D。

## 7 代码位置（2026-12-08 定）

单独的包，目录 plugins/riffet/grok（模块 `plugins.grok`，P1 新建），在 `plugins/index.ts` 与 `plugins/web.ts` 登记。不与 Cursor 插件共用代码，也不为此新建共享包：

- 两者相同的只有会话库的底层格式（blob、protobuf 根、消息 JSON），画面、启动、配置、流式、回合判定都不同。
- Cursor 插件已冻结、终将删除，Grok 还在快速变化；共用代码会让 Grok 的格式变化连带改动冻结的 Cursor。
- 需要的解码部分在 P0 确认格式后复制进 grok 包，此后各自演进；出现第三个使用者时再抽共享。
- 通用能力用 `@riffet/plugin-api/kit`（终端画面、hook 服务、CLI 解析、外部会话）。

## 8 待定问题

1. 忙时发送用 Grok 自己的队列还是核心的排队。

## 9 分期

| 期 | 内容 | 验收 |
| --- | --- | --- |
| P0 探针 | 已完成（2026-12-08），结论见 §2、§3.3、§3.4、§6 | — |
| P1 最小可用 | 插件骨架、提供商目录、启动与续聊、hooks 桥、转录、发送、停止 | 2026-12-08 隔离实例经兼容中转验收通过：两轮带工具的对话（建文件、Shell、改文件）Run 完成且回执与时间线用户行同一 ID；终端里直接输入的提示进时间线并正常结束；停止 0.3 s 确认、Run 记为中断。遗留：子 Agent 会话不跟进、`/clear` 只记诊断、Stop hook 丢失时回合要靠下一条提示或终端里停止结束 |
| P2 交互 | 审批、模型与强度切换、权限模式、流式文本、`/clear` 换绑、子 Agent | `cli:compat` mock 场景全绿 |
| P3 迁移 | Cursor 会话在 Grok 中继续、外部会话导入与交还、手机端核对；有账号后补内置提供商（登录、流式传输） | 旧 Cursor 会话续接后历史完整 |
