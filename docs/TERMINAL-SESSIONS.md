# 终端会话：导入与交还

Riffet 能列出这台机器上 provider CLI（Claude Code、Codex、Cursor、Antigravity、TRAE CLI、pi、Droid）存下的会话，导入后在 Riffet 里继续；也能把 Riffet 的会话交给终端继续。两个方向共用一条规则：**同一会话同一时刻只有一个写入方**。Claude Code 两个进程同时 `--resume` 同一会话会把消息交错写进一个 transcript，官方也没有锁。

## 模型

一个 Riffet 会话绑定 provider 的一个会话：`(backendId, continuationKey(profile), nativeSessionId)`。store 保证一个未归档的绑定只属于一个会话（`NATIVE_SESSION_ID_IN_USE`）。导入就是带着 `nativeSessionId` 建会话，不新增实体。

已有会话的模型菜单按绑定的提供商读取最新模型列表、上下文窗口和输入类型。如果提供商改了服务地址，仍连着旧地址的会话沿用旧连接的模型设置。移除正在使用的模型时，菜单仍保留当前选择。Web 可搜索 `continuations` 中所有提供商的模型。切换后，下次请求会把会话上下文发给新提供商，目标网关仍可能拒绝部分历史内容。

Claude Code 的提供商共享配置目录时，可以跨模型家族切换。空闲后用目标配置和 `--resume` 继续原会话。

Codex 的提供商共享会话目录、CLI 和原生 `model_provider` 时，可以跨模型家族切换。配置了凭据的自定义 Responses 网关共用 `riffet`，与原生登录使用的提供商分开。Codex 0.177.3 在两个本机模拟网关间往返时保留了同一线程和文本历史，显式改原生 provider ID 时 `thread/resume` 返回 `-32600`。

`Session.backendProfileId` 保存用户选择，`nativeRuntime.profileId` 保存实际 writer，`configPending` 表示等待应用。当前轮次、交互、子任务、后台活动和活跃 Goal 保留在原进程；空闲后先准备目标连接，再核验并释放旧 writer，通过 `thread/resume` 恢复原 `nativeSessionId`。目标绑定与清除 pending 同时保存，journal generation 和消息身份保持不变。目标失败时恢复原 provider，并保留选择供重试；归档或关闭会取消尚未执行的切换。整个过程不创建 fork，不改写原生历史。

Cursor 的对话记录不属于账号：同一个聊天可以由 CLI 登录和网关轮流续接（CLI 2026.12.02 双向实测）。所以各提供商共用内置提供商的 `chats/`：网关目录里的 `chats` 是指向它的链接，`continuationKey` 取聊天目录的真实路径；网关目录原有的聊天按 `<md5(cwd)>/<chatId>` 逐个 rename 过去，遇到同一聊天 ID 两边都有或跨卷时保留原目录，该提供商不参与切换。成员会话本来就把所有提供商的聊天放在 `cursor-standing/`。切换时插件的 `configure` 拿到目标 profile，空闲就带 `--resume` 用目标 profile 重启 CLI，忙时记为 `configPending`，等空闲再重启；`backendProfileId` 仍由核心在 `configure` 返回后写入。

## 多服务器

会话属于 A 类，提供商配置属于 B 类。目录查询和切换请求都发到会话所在服务器。可选范围限于该服务器上的同一 Agent，修改提供商配置也在该服务器上进行。

Mac：W，沿用原生会话的模型菜单和服务端返回的 `continuations`。

## 发现（driver）

`listExternalSessions` 只读 provider 自己的文件或索引，不启动会话、不发模型请求、不跑 hook。

| | Claude Code | Codex / TRAE CLI | Cursor | Antigravity | pi | Droid |
|---|---|---|---|---|---|---|
| 来源 | `<configDir>/projects/*/<uuid>.jsonl`，跳过 `subagents/`、`tool-results/` | app-server `thread/list`（短命管理连接） | `<configDir>/chats/<md5(cwd)>/<chatId>/store.db` | `<sourceDir>/antigravity-cli/conversations/<uuid>.db` | `<agentDir>/sessions/*/*.jsonl` | `~/.factory/sessions/*/*.jsonl` |
| 读取 | 头尾各 256KB，按 `(ino,size,mtime)` 缓存 | 分页 cursor，结果缓存 15 秒 | 只读 SQLite `meta['0']` 与首个 root/消息 blob，按 `(ino,size,mtime,wal)` 缓存 | 只读 SQLite `trajectory_meta` / `trajectory_metadata_blob` / 首个用户 step，按 `(ino,size,mtime,wal)` 缓存 | 头尾各 64KB，按 `(ino,size,mtime)` 缓存 | 头部 64KB，按 `(ino,size,mtime)` 缓存 |
| 路径 | 行内 `cwd` 字段（目录名编码不可逆） | thread `cwd` | 已知项目目录反查，或从 blob 的 `Workspace Path` 提取并校验 `md5(cwd)` | `trajectory_metadata_blob` 工作区 URI（跳过 Riffet 桥接目录） | 首行 header `cwd` | `session_start.cwd` |
| 标题 | 最后一个 `custom-title` > `ai-title` > 首条用户消息 | `name` > `preview` | `meta.name`（非占位名）> 首条用户消息 | 首条用户消息 | 最新 `session_info.name` > 首条用户消息 | `session_start.title`（非占位名）> 首条用户消息 |
| 过滤 | 空会话；`sdk-*` 入口默认隐藏 | 子代理；默认只列 `cli`、`vscode` | 子代理（`subagentInfo`）、空/预热会话 | 子代理（`parentConversationId` / `subagentSpec`）、空会话 | 空会话 | 空/占位会话 |
| 运行中 | `<configDir>/sessions/<pid>.json` + `kill(pid,0)` | `ps` 里带该线程 id 的进程 | `ps` 里带 `--resume <chatId>` 的 cursor-agent 进程 | `ps` 里带 `--conversation`/`--resume`/`-r <id>` 的 agy 进程 | `ps` 里带 `--session`/`--session-id` 的 pi 进程 | `ps` 里带 `--resume`/`-r`/`resume`/`--session-id` 的 droid 进程 |

`externalHolder` 判断“有没有 Riffet 之外的进程正持有这个会话”。Claude 的登记文件按 `procStart` 核对进程，崩溃留下的旧文件不会因 pid 复用而误报。Codex、Cursor、Antigravity、pi、Droid 只能看到 argv 里带会话 id（或文件路径）的进程：由 IDE、桌面 App 或无参恢复打开的会话查不到持有者。会话没有 Riffet 自己的存活终端时，每次启动 CLI 前都会问一次（`NativeBackendService.ensure`），持有则拒绝：`NATIVE_SESSION_HELD_EXTERNALLY`。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/external-sessions` | `scope=project\|directory\|all`、`projectId`、`cwd`、`backendId`、`q`、`cursor`、`limit`、`nonInteractive`、`refresh`；返回 `ExternalSessionPage`（含当前服务端支持且对客户端可见的 `backends`） |
| GET | `/api/external-sessions/directories` | 每个目录的会话数、最近时间、对应项目；返回 `{ directories, backends }` |
| POST | `/api/external-sessions/import` | `{ backendId, backendProfileId?, nativeSessionId }` → `{ session, created }`；已绑定则返回那个会话 |
| GET | `/api/sessions/:id/resume-command` | provider 会话 ID 与 `cd <目录> && <cli> --resume <id>`；不含凭据，`credentialsOmitted` 标明 Riffet 配置的接口与密钥未带上 |
| POST | `/api/sessions/:id/release-cli` | 停掉 Riffet 自己的 CLI（须空闲），让读者在终端起的 CLI 成为唯一写入方 |
| POST | `/api/sessions/:id/terminal-hold` | 仅本机：停掉 Riffet 自己的 CLI，记下 hold，返回终端启动命令 |
| PATCH | `/api/sessions/:id/terminal-hold` | 仅本机：`{ pid }`，终端 CLI 的进程 |
| DELETE | `/api/sessions/:id/terminal-hold` | 收回；终端 CLI 仍在运行时 409 `TERMINAL_STILL_RUNNING`，`?force=1` 先 SIGTERM 它 |

导入时，cwd 与某个项目目录完全一致就用它，否则用该目录新建项目：Claude Code 按启动目录找 transcript，目录不同 `--resume` 就找不到。导入不启动 CLI；打开会话只读历史，首次发送才启动。

## 在终端继续

`riffet resume [id|provider id|标题片段] [--all]`，不带参数时列出当前目录的会话。

1. 会话须处于空闲（`idle`/`interrupted`/`failed`）且没有未结束的 run。
2. 服务端拿到 driver 的 `terminalLaunch`，停掉 Riffet 自己的 CLI，写 `session.terminalHold`。
   - Claude：终端运行 `claude --resume <id>`，带 profile 的 `CLAUDE_CONFIG_DIR` 与凭据；Riffet 每秒看一次 transcript，有变化就唤醒 journal（`followExternal`）。
   - Cursor：终端运行 `cursor-agent --resume <id>`，带 profile 的 `CURSOR_CONFIG_DIR`、gateway 参数与凭据；Riffet 每秒检查一次 `store.db` / `store.db-wal`，有变化就唤醒 journal（`follow`）。
   - Antigravity：终端运行 `agy --conversation <id>`，带 profile 的 `--gemini_dir` 与凭据；Riffet 每秒检查 `<id>.db` / `-wal` 唤醒 journal。
   - pi：终端运行 `pi --session <file>`，带 profile 的 `PI_CODING_AGENT_DIR` 与自定义 provider 扩展/凭据；Riffet 每秒检查会话 JSONL 唤醒 journal。
   - Droid：终端运行 `droid --resume <id>`，带 `FACTORY_API_KEY`；Riffet 每秒检查会话 JSONL 唤醒 journal。
   - Codex：终端以 `--remote` 接入 Riffet 保持的 app-server，Riffet 的时间线照常实时。
3. hold 期间：`SessionCommands.admit` 拒绝发送（`SESSION_IN_TERMINAL`），`ensure` 拒绝启动，回收跳过它，Codex 不重拉 Riffet 的 TUI。
4. hold 以 pid 加进程启动时间认人：POST 返回一次性 token，`riffet resume` 用它报 pid；报上来之前 hold 视为启动中，不可收回或再交出；报 pid 失败时 `riffet resume` 结束自己启动的 CLI。终端 CLI 退出时 `riffet resume` 释放 hold；进程被直接关掉时，服务端每 5 秒检查 pid，已退出即释放；两分钟内没报 pid 的 hold 视为放弃。

启动命令带凭据，所以 POST/PATCH 只接受本机直连请求。服务端在远程时：`ssh host -t riffet resume <id>`。

## 客户端

- 导入：新建会话页「Shell 终端」「并行尝试」旁的「继续终端会话」卡片，是唯一入口。选择器与 @ 会话选择器同一范式：范围（当前项目 / 按目录 / 全部）、agent 筛选、搜索、“含非交互”。已在 Riffet 里继续的会话不列出（服务端过滤，分页与目录计数一致）；`live: 'terminal'` 的条目可以导入，但发送前需对方退出。
- 导出：会话更多菜单「在终端恢复…」打开弹窗，给出 provider 会话 ID 和恢复命令。复制命令时先 `release-cli`；之后 Riffet 再要启动 CLI 会因终端进程在跑而被拒（`NATIVE_SESSION_HELD_EXTERNALLY`）。
- `riffet resume` 走 hold：`terminalHold` 存在时输入框换成“在终端中”与“收回”。

## 跟随与接管（方案，未实现）

2026-12-03 定的方向：终端里正在跑的会话，在 Riffet 里能实时看到进度；需要时由用户显式接管。规则不变：同一时刻只有一个写入方，确认不了持有者就只读。

**现状**：导入 `live: 'terminal'` 的会话只建绑定，不跟随。`followExternal` 只在 `terminalHold` 存在时启动（`native/terminal-hold.ts`），所以从终端起、后导入的会话要等终端退出、Riffet 首次读历史时才更新。

**跟随以导入为入口**。导入不启动 CLI，代价只是一条会话记录，所以不另做「不落库的只读查看」（Claude 没有 `stored.readOnly`，要新建一条读取路径）。导入时 driver 的 `externalHolder` 给出 pid，就为它记一个外部 hold：

- 与 `riffet resume` 的 hold 同一个状态机，区别是没有 token、pid 直接取自 holder，进程身份按 pid 加启动时间核对（`TerminalHolds.running`），防 pid 复用。
- hold 期间复用现有约束：`admit` 拒绝发送、`ensure` 拒绝启动、回收跳过；driver 的 `external.follow` 唤醒 journal。
- `sweep` 发现进程已退出就释放 hold，之后 Riffet 正常写入。
- holder 没有 pid（IDE、桌面 App 或无参恢复打开的会话，argv 里看不到 id）：不记 hold、不跟随，保持现在的行为。

**接管**：hold 期间输入框显示「在终端中」和「接管」。接管等同于收回：进程仍在时先确认，确认后 SIGTERM 并等待退出，退出后释放 hold；等不到退出就报错，hold 保留。终端里未发出的输入会丢，确认文案要说明这一点。

**风险**：

- holder 判定除 Claude（pid 文件加 `procStart`）外都只能看 argv，覆盖不全；看不到的一律当作无法确认，不提供接管。
- `/clear` 或 fork 会换 provider 会话 id，跟随要每次重新取 `nativeSessionId`（Claude 的 follow 已这样做）。
- 轮询只看文件的 size 和 mtime；transcript 在回合中批量落盘，跟随的进度会滞后。
- 判定和启动之间要在会话锁里完成（`runtime.withSession`），否则会和用户的发送竞争。

| 后端 | 列出 | 持有者判定 | 跟随 |
|---|---|---|---|
| Claude | 有 | pid 文件 + `procStart` | 有（每秒 stat transcript） |
| Codex / TRAE | 有 | `ps` 里的线程 id | 不需要：Riffet 持有 app-server，终端以 `--remote` 接入 |
| Cursor、Antigravity、pi、Droid | 有 | `ps` 里的 argv | 有 |
| DSH | 无 | 无 | 无（自己的 journal 读取） |
| 插件 Agent | 可选（`AgentExternal`） | 可选 | 可选 |
