# 远程执行与隧道传输（Remote Exec 2.0）

日期：2026-12-14。状态：M1（异步作业、帧日志、能力发现、完成回投）、M2（纯隧道流式文件传输与 2-RTT `tar+zstd` 增量目录同步）与 M3（`riffet-mux pty-stdio` 交互式 PTY 作业与 `remote_input`）均已实现并经双机真实隧道集成测试验证。前置架构见 [服务器链接](SERVER-LINKS.md) 与 [多服务器适配规范](guide/multi-server.md)。

本文定义经 Riffet 服务器链接（mTLS 1.3 + HTTP/2 隧道）驱动远端机器的命令执行、作业托管、日志检索、文件传输与目录增量同步协议。以「Linux 改代码 → MacBook 编译并验证 Riffet iOS 应用」为首个端到端验收场景，目标是在不依赖反向 SSH 密钥的前提下，让 Agent 操作远端机器与操作本机同样直接、可控且高效。

## 1. 目标与边界

**目标**

- **长短命令统一**：单入口 `remote_exec` 默认同步等待；在 `waitSeconds` 内结束的短命令一步返回，超时的长构建不杀进程、平滑转为后台 `jobId` 托管。
- **零轮询完成唤醒**：后台作业结束时，入口服务端经事件流收到终态并自动把紧凑摘要回投给原会话；调用方主动 `remote_wait` 时获取前台租约并抑制重复通知。
- **上下文友好与不丢报错**：输出全量落盘至有界帧日志；inline 返回默认保留头尾（保住末尾编译报错），长日志在远端侧执行 `tail` / `offset` / `grep` 过滤与 ANSI 清洗，只传输命中结果。
- **纯 Link 隧道文件传输与增量同步**：直接复用 `LinkService.open()` 原始 HTTP/2 CONNECT 流传输单文件与 2-RTT `tar+zstd` 目录差异，二进制不进 LLM 上下文，不再依赖反向 SSH。
- **能力自知与向后兼容**：`remote_list` 返回远端环境、默认 shell、工具链摘要与协议特性位；未升级的旧版对端自动降级回既有 `POST /api/remote/exec`。

**不做**

- 跨跳路由、多机集群调度或跨重启持久化作业数据库（严守单节点对等与 `SERVER-LINKS.md` 禁止链式转发原则）。
- 在 MCP 传输层强行改造 SSE `notifications/progress`（沿用仓内 `agent_call` / `agent_wait` / `agent_read` / `agent_stop` 的异步句柄与回投范式）。
- 把大文件或二进制产物塞入 MCP JSON 文本。
- 本文不涉及 macOS ScreenCaptureKit / Accessibility 桌面操控（留待后续远端屏幕操控设计文档，复用本文的特性协商、流式通道与撤销回收底座）。

## 2. 现状问题与根治清单

1. **超时口径冲突**：`LINK_BUDGET.execTimeoutMaxMs` 与工具文档宣称支持 `600s`，但 `apps/server/src/riffet-mcp/riffet-mcp.mjs` 硬编码 `CALL_TIMEOUT_MS = 330_000`（未配置 CLI 甚至为 `60s`）。新方案拆分 `waitSeconds`（本次工具调用阻塞上限，动态钳位至 `min(270, callerMcpTimeout - 30)`）与 `timeoutSeconds`（远端进程生命周期上限，最大 `3600s`）。
2. **256 KiB 头部截断**：`apps/server/src/links/remote-exec.ts` 仅在内存保留前 `256 KiB`，编译错误常位于末尾而被丢弃。改为落盘帧日志 + 默认头尾预览 + 远端侧切片与 `grep`。
3. **JSON 转义超帽暗坑**：`apps/server/src/links/wire.ts` 中 `requestJsonOver` 的响应上限为 `execOutputBytes * 2 + 65_536`；含大量 ANSI/控制字符的输出经 JSON 转义最多膨胀 6 倍，静默截断后报 `invalid JSON`。改为独立 `controlResponseBytes` 上限并显式报错，同时提供原始二进制流 `requestStreamOver`。
4. **Shell 与环境盲探**：固定 `$SHELL -lc` 在 macOS 上走 `zsh`（`=cmd` 误展开、`.zshrc` 污染 stdout），且 `remote_list` 缺少 shell / 工具链信息。新增 `shell` / `argv` / `env` / `stdin` 与缓存的 `GET /api/remote/info`。
5. **无隔离全局并发与无观测**：单一 `activeExecs = 8` 全局池无归属隔离也查不到运行中任务。改为按 link 隔离并发配额、按 `(linkServerId, origin)` 校验作业归属，并补齐 Web/Mobile 时间线工具行展示。

## 3. 总体架构与分层归属

遵循 `scripts/check-layers.mjs` 服务端分层：

- **`packages/contracts`**：扩展 `LINK_BUDGET`（`budgets.ts`）与远端作业/信息/文件/同步契约类型（`servers.ts`）。
- **`apps/server/src/links/`（`base` 层）**：只依赖同层（`process/`、`memory/`、`errors.ts`、`auth.ts`）与 `packages/`，不反向导入 `features`：
  - `wire.ts`：修复 `requestJsonOver` 上限报错，新增 `requestStreamOver` 原始 HTTP/1.1-over-CONNECT 流式通道。
  - `remote-jobs.ts`：`RemoteJobManager`（子进程托管、帧日志落盘、头尾预览、远端 `tail`/`offset`/`grep`、SSE 状态流、link 撤销即杀与磁盘回收）。
  - `remote-info.ts`：`RemoteInfoService`（OS、shell、磁盘、TTL 缓存的常见工具链探测、协议特性位与活跃作业计数）。
  - `remote-files.ts`：单文件流式读写、SHA-256 校验、路径 containment 与原子落盘。
  - `remote-sync.ts`：2-RTT Manifest Diff + 流式 `tar+zstd`（Node 22 原生 `node:zlib`）打包/安全解包。
- **`apps/server/src/riffet-mcp/`（`features` 层）**：
  - `remote.ts`：7 个正交 MCP 工具定义、白名单校验、动态 `waitSeconds` 钳位、特性协商与旧版对端降级。
  - `remote-delivery.ts`：`RemoteJobDelivery`（入口侧 SSE 监听、前台租约防重与异步完成消息回投；由 `app.ts` 注入会话投递回调）。
- **`apps/server/src/routes/links.ts`（`surfaces` 层）**：注册 `/api/remote/*` 路由，绑定 `auth.onRevoke` 与安全审计事件。
- **`apps/server/src/app.ts`（`root` 层）**：组装 `RemoteJobManager`、`RemoteInfoService`、`RemoteJobDelivery`，并在 `links.onRevoke` 与服务关闭时联动回收。

## 4. 远端 HTTP 协议

全部经既有 `/api/servers/:serverId/remote/*` 隧道或 `LinkService` 内部调用到达对端，全部在 `apps/server/src/links/policy.ts` 登记为 `serve`，在 `apps/server/src/access/capabilities.ts` 归为 `exec`（只读信息 `/api/remote/info` 为 `read` 或 `exec`；本文统一登记在 `/api/remote` 下由显式规则覆盖）。

| 路由 | 方法 | 请求/响应 | 说明 |
|---|---|---|---|
| `/api/remote/info` | `GET` | JSON | 返回平台、shell 列表、主目录、剩余磁盘、缓存工具链、`capabilities`、活跃作业数 |
| `/api/remote/jobs` | `POST` | JSON | 创建并启动作业，可选阻塞 `waitMs`；终态直接返回结果，未完返回 `running` + `jobId` |
| `/api/remote/jobs` | `GET` | JSON | 列出当前 link（可按 `origin` 过滤）的活跃与近期已结束作业 |
| `/api/remote/jobs/:jobId/wait` | `POST` | JSON | 等待至终态、有新字节（`fromOffset`）或 `waitMs` 到期 |
| `/api/remote/jobs/:jobId/events` | `GET` | `text/event-stream` | 推送 `progress`（周期字节水位）、`exit`（终态摘要）与心跳，供入口零轮询监听 |
| `/api/remote/jobs/:jobId/log` | `GET` | JSON | 远端读取日志：`stream`、`mode`（`offset`/`tail`/`grep`）、`offset`、`limit`、`tailLines`、`pattern`、`contextLines`、`maxMatches`、`stripAnsi` |
| `/api/remote/jobs/:jobId/stop` | `POST` | JSON | 发送 `SIGINT`/`SIGTERM`/`SIGKILL` 并整组升级清理 |
| `/api/remote/files` | `GET` / `PUT` | `application/octet-stream` | 单文件流式拉取/推送；头部携带路径/编码/模式/SHA-256，支持 `x-riffet-compression: zstd` |
| `/api/remote/sync/plan` | `POST` | JSON | 第 1 RTT：对比源端 manifest 与目标目录，返回 `send`、`hashCheck`、`delete` 计划 |
| `/api/remote/sync/apply` | `POST` | `application/x-tar+zstd` | 第 2 RTT（push）：接收增量流原子落盘并执行计划内删除 |
| `/api/remote/sync/pack` | `POST` | `application/x-tar+zstd` | 第 2 RTT（pull）：按路径清单把远端差异文件流式打包回传 |
| `/api/remote/exec` | `POST` | JSON | 保留既有同步接口，供 `riffet ssh` 与旧版客户端/对端降级使用 |

协议特性位（由 `/api/remote/info` 的 `capabilities` 返回）：
- `exec-jobs-v1`：支持 `/api/remote/jobs*` 异步作业与远端日志读取。
- `file-transfer-v1`：支持 `/api/remote/files` 流式文件传输。
- `dir-sync-v1`：支持 `/api/remote/sync/*` 2-RTT 增量目录同步。
- `pty-jobs-v1`（M3）：支持 `tty` 交互作业与 `/api/remote/jobs/:jobId/input`。

当入口向旧版对端发起请求收到 `404`（或未声明对应特性位）时：`remote_exec` 自动降级回既有 `POST /api/remote/exec`（钳位超时并提示对端未升级）；`remote_transfer` / `remote_sync` 返回明确错误码 `REMOTE_CAPABILITY_UNSUPPORTED`。

## 5. MCP 工具面（7 个正交原语）

命名与行为对齐 `agent_list` / `agent_call` / `agent_wait` / `agent_read` / `agent_stop`。会话的 `toolGroups` 中至少有一台仍在互联列表里的机器时，Agent 才能看到远程工具。

用户登录会话所属服务器后，可以给已有会话添加互联机器，包括从其他服务器发起的会话。经互联转发的创建和修改请求不能新增机器。后续消息共用会话授权，每次调用都按当前授权和目标服务器的入站权限检查。

1. **`remote_list({ server?, refresh? })`**
   - 返回授权服务器列表、项目目录、环境摘要（`defaultShell`、`shells`、`homeDir`、`cpus`、`memoryGiB`、`diskFreeGiB`）、工具链摘要、`capabilities` 及当前会话活跃作业概要。
2. **`remote_exec({ server?, command?, argv?, cwd?, env?, shell?, stdin?, waitSeconds?, timeoutSeconds?, notifyOnExit?, label? })`**
   - `command` 与 `argv` 二选一；`shell` 支持 `'bash' | 'sh' | 'zsh' | 'login'`（默认在 Unix 上优先 `bash -lc` 避开 zsh `=cmd` 展开，无 bash 回退 `sh -lc`；传 `argv` 时直接 `execFile` 零 shell 解析）。
   - `waitSeconds`：默认 `45`，范围 `0..min(270, callerMcpTimeout - 30)`；`0` 立即后台启动返回。
   - `timeoutSeconds`：远端进程寿命上限，默认 `600`，范围 `1..3600`。
   - 返回：
     - 终态（`exited` / `timed_out` / `stopped`）：短输出直接给完整 `stdout` + `stderr`；超 `execInlinePreviewBytes` 时返回保留头尾的预览 + `omittedBytes` + `jobId` + `logBytes`。
     - 运行中（`running`）：返回 `jobId`、`pid`、`elapsedMs`、`logBytes`、`tail`、`nextOffset`、`notifyOnExit`；若 `notifyOnExit !== false`，入口启动 SSE 监听并在结束时自动唤醒本会话。
3. **`remote_wait({ server?, jobId, waitSeconds?, fromOffset? })`**
   - 有界阻塞等待终态或新输出；调用即领取该 `jobId` 的前台租约，自动抑制重复的异步完成通知。
4. **`remote_read({ server?, jobId, stream?, mode?, offset?, limitBytes?, tailLines?, pattern?, contextLines?, maxMatches?, stripAnsi? })`**
   - 在目标机上直接切片或正则检索日志：`stream` 取 `'merged' | 'stdout' | 'stderr'`（默认 `'merged'`），`mode` 取 `'offset' | 'tail' | 'grep'`，`stripAnsi` 默认 `true`。
5. **`remote_stop({ server?, jobId, signal? })`**
   - 发送 `SIGINT` / `SIGTERM` / `SIGKILL`（默认 `SIGTERM` → `killGraceMs` → `SIGKILL` 整组强杀），返回终态与最新尾部输出；停止后在保留期内仍可 `remote_read`。
6. **`remote_transfer({ server?, direction, localPath, remotePath, overwrite? })`**
   - `direction`: `'push' | 'pull'`。由入口服务端直接读写本机磁盘并经原始 HTTP/2 流与对端收发，SHA-256 校验后原子重命名落盘；文件内容绝不进入模型上下文。
7. **`remote_sync({ server?, direction, localDir, remoteDir, exclude?, useGitignore?, delete?, dryRun? })`**
   - 2-RTT Manifest Diff + 流式 `tar+zstd` 增量目录同步；默认 `useGitignore: true`、`delete: false`，内置默认排除 `.git`、`node_modules`、`build`、`.gradle`、`DerivedData`、`dist`、`.DS_Store`。

## 6. 关键工程设计

### 6.1 零重复帧日志与头尾预览（`RemoteJobManager`）

- 落盘目录：`<stateDir>/remote-jobs/<jobId>/`（`0700`），主文件 `stream.bin`。
- 帧格式：每块 `[1B stream: 1=stdout|2=stderr][4B uint32LE byteLen][payload]`，顺序追加；另记 `stdoutBytes`、`stderrBytes`、`mergedBytes` 与最后增量时间戳。
- 每写满 `execReadMaxBytes` 后，在下一帧记录文件位置和三个输出流的字节偏移。按偏移或末尾读取时，从对应流最近的定位点开始读。定位点随作业释放。
- `grep` 先由 JavaScript 校验正则。日志达到 `execReadMaxBytes` 且表达式可等价转换时，`riffet-mux log-grep` 读取本次查询开始前的完整帧，按流拼行，匹配时按需去掉 ANSI 控制序列，合并重叠的上下文。旧版 mux、短日志及含回溯引用等表达式沿用 JavaScript。
- `stream.bin` 达到 `execJobMaxLogBytes` 时停止落盘，继续消费子进程输出。此后合并流的 `tail` 读取内存中的最新 64 KiB，单独查询 stdout 或 stderr 只能读到已落盘的内容。
- **整组清理与防 PID 复用**：启动时 `detached: true` 并用 `apps/server/src/process/index.ts` 的 `probe(pid)` 记录 `(pid, start)` 指纹；终止时经 `signalOwnedGroup` 按组发信号并升级 `SIGKILL`。服务启动时清理遗留目录。

### 6.2 流式传输和目录同步

[`requestStreamOver`](../apps/server/src/links/wire.ts) 通过 `LinkService.open(serverId)` 建立双工流，用 HTTP/1.1 分块收发。取消请求或撤销权限时，`signal` 中止传输。单文件传输在入口服务器上按会话工作区和临时目录校验本地路径。相对路径要求有当前项目。

两端分别使用本机的 [`riffet-index sync`](../crates/riffet-index/src/sync.rs) 扫描目录、计算 SHA-256、比较清单和打包。每次请求结束后进程退出。同步不启动索引守护进程，也不把文件名、正文或摘要写入搜索索引。

源端按同步参数应用默认排除项、自定义规则和各级 `.gitignore`。目标端比较时保留同一组排除项，忽略目标自己的 `.gitignore`。只对同大小、同权限且修改时间相差超过一秒的普通文件核对摘要。并发数受 `LINK_BUDGET.syncHashConcurrency` 限制，发送顺序按源清单确定。

[Node](../apps/server/src/links/remote-sync.ts) 负责 zstd 或 gzip 压缩和解压。[原生解包](../crates/riffet-index/src/sync/unpack.rs)校验 PAX、USTAR 头、正文长度和结束块，按文件把元数据和正文送回 Node。两端各自选用本机可用版本，线上仍为 `dir-sync-v1`。

未安装二进制、显式设置 `RIFFET_INDEX_BACKEND=legacy` 或本机版本缺少对应命令时，沿用 Node 实现。解包进程确认支持后才开始接收归档。归档已开始传输或写入后，失败直接报错，避免重复写文件。

- 收到的相对路径拒绝绝对路径、`..`、NUL 和控制字符。写入前逐级检查父目录，删除前检查父目录真实路径。
- 指向根目录外的符号链接记入 `skippedSymlinks`。写入拒绝经过符号链接的父目录。
- 打包时源文件缩短导致正文不足，发送端中止传输。原生和 Node 解包都校验头部校验和、PAX 记录和两个全零结束块，归档截断时跳过删除列表。
- 每个文件写入同目录的 `.riffet-sync-tmp-<uuid>` 临时文件，设置权限和修改时间后再原子替换。中断时清理在写文件，保留已完成的替换。带归档的请求等解压、解包、文件写入全部成功后才执行删除列表。

### 6.3 异步完成回投（`RemoteJobDelivery`）

- 与 `apps/server/src/agent-calls/delivery.ts` 保持同一并发与投递不变量：**一个 `(sessionId, jobId)` 同一时刻只能由前台 `remote_wait` / `remote_stop` / `remote_read` 或后台 SSE 回投二者之一交付**，且**不向运行中会话的用户排队队列堆积工具完成通知**。
- 当 `remote_exec` 转入后台且 `notifyOnExit: true`：登记追踪条目，向目标机打开 `GET /api/remote/jobs/:jobId/events`（断线按指数退避重连，最多重试有限次，重连后先查终态）。
- `remote_wait`、`remote_stop`、`remote_read` 调用时均持有前台租约；若调用拿到终态（或对端返回 `REMOTE_JOB_NOT_FOUND`），立即 `consume()` 抑制后台回投，并撤回同一 `jobId` 尚未派发的 `queued` Run（如 `steer_fallback` 产生的队列项）。
- 收到 SSE `exit` 后立即关闭事件流，并按所属会话当前投递资格分流：
  - **运行中且支持引导（`steerable`）**：经 `orchestration.steer` 以 `remote-job:<jobId>-steer` 实时注入当前回合（内联尾部预览受 `LINK_BUDGET.execSteerPreviewChars` 约束，截断处提示用 `remote_read` 读取），不进入用户排队区。
  - **运行中但暂不可引导（`busy`，含后端不支持 steer、等待用户审批或存在未确认投递）**：先挂起在 `RemoteJobDelivery` 内存中，不提前写入 `runs` 队列；监听会话状态变化，一旦变为可引导或空闲再投递；挂起期间被前台消费或用户手动停止会话（`user_stop`）时直接丢弃，避免停止后立即被历史作业重新唤醒。
  - **空闲（`idle`）**：经 `orchestration.message` 唤醒会话；若挂起期间积压了多条未消费完成事件，合并为一条汇总通知（`remote-job-batch:<digest>`）单次唤醒，避免连续开多轮。
- 会话删除、归档、移除 `server:<id>` 授权或 link 撤销时，立即关闭对应 SSE 流并丢弃追踪条目。

### 6.4 所有权五问与四句核对（AIF §5.1.1–§5.1.2）

**所有权五问**

1. **谁创建**：目标端 `RemoteJobManager` 创建 job 与 spool 目录；入口端 `RemoteJobDelivery` 创建后台完成订阅。
2. **谁写**：目标端仅 `RemoteJobManager` 写 `stream.bin` 与 job 状态；入口端仅 `RemoteJobDelivery` 维护租约与执行完成回投。
3. **按什么身份索引**：目标端按 `jobId`（UUID）主索引并绑定 `(linkServerId, origin)` 强制归属校验；入口端按 `(sessionId, serverId, jobId)` 索引。
4. **谁释放**：目标端在终态满 `execJobRetentionMs`、总 spool 超 `execJobTotalSpoolBytes` 按最老已结束 LRU、link 撤销或服务关闭时释放；入口端在交付完成、`remote_wait` / `remote_stop` / `remote_read` 终态消费、用户手动停止会话丢弃挂起通知、会话删除/归档、撤权或关闭时释放，且单会话挂起退出上限受 `execMaxJobsTracked` 约束。
5. **晚到的结果写给谁**：终态确立后晚到的管道数据直接丢弃；会话已删除或已撤权时晚到的 SSE 退出事件直接丢弃。

**四句核对**

- **为何新建 `RemoteJobManager` 而非复用 `TaskService`**：`TaskService` 强耦合插件 `TaskProvider`、SQLite 任务表与单合并流；`RemoteJobManager` 面向跨机临时作业、需 `(linkServerId, origin)` 隔离、分离/合并双视图与远端 `grep`，并直接复用上游 `probe` 与 `signalOwnedGroup`。
- **减法**：不做远程作业 SQLite 持久化表、不引入第三方压缩或 rsync 依赖（用 Node 22 原生 zstd + 精简 tar 流）、不做 MCP SSE 改造。
- **上游单一源**：所有预算写入 `packages/contracts/src/budgets.ts` 的 `LINK_BUDGET` 并由 `pnpm gen:budgets` 同步 Kotlin。
- **向后兼容**：入口按 `/api/remote/info` 特性位协商，旧版对端无缝降级旧 `POST /api/remote/exec`。

## 7. 预算与多服务器清单

### 7.1 `LINK_BUDGET` 扩展（`packages/contracts/src/budgets.ts`）

| 键 | 数值 | 说明 |
|---|---|---|
| `controlResponseBytes` | `2 * 1024 * 1024` | `requestJsonOver` JSON 响应上限（超限显式报错） |
| `execWaitDefaultMs` | `45_000` | `remote_exec` / `remote_wait` 默认前台等待 |
| `execWaitMaxMs` | `270_000` | 单次工具调用前台等待硬上限（低于 330s MCP shim 上限） |
| `execTimeoutMaxMs` | `60 * 60_000` | 远端后台作业最大生命周期（1 小时） |
| `execInlinePreviewBytes` | `16 * 1024` | inline 预览上限（4 KiB 头 + 12 KiB 尾） |
| `execDeliveryPreviewChars` | `4_000` | 空闲唤醒完成消息内联尾部预览上限 |
| `execSteerPreviewChars` | `2_000` | 运行中 `steer` 注入完成消息内联尾部预览上限（超出提示用 `remote_read`） |
| `execReadMaxBytes` | `128 * 1024` | `remote_read` 单次读取上限 |
| `execJobMaxLogBytes` | `64 * 1024 * 1024` | 单作业落盘日志上限 |
| `execJobTotalSpoolBytes` | `512 * 1024 * 1024` | 单机全部远程作业磁盘总上限 |
| `execJobRetentionMs` | `30 * 60_000` | 已结束作业保留时长 |
| `execConcurrent` | `16` | 单机全局活跃远程作业 + shell 上限 |
| `execConcurrentPerLink` | `6` | 单条 link 同时活跃远程作业上限 |
| `execMaxJobsTracked` | `64` | 内存中追踪的活跃 + 近期作业上限 |
| `fileTransferMaxBytes` | `512 * 1024 * 1024` | `remote_transfer` 单文件上限 |
| `syncMaxFiles` | `50_000` | `remote_sync` 单次扫描文件数上限 |
| `syncMaxTransferBytes` | `1024 * 1024 * 1024` | `remote_sync` 单次流式差异包上限 |
| `infoCacheTtlMs` | `5 * 60_000` | 目标端工具链探测缓存时长 |

### 7.2 多服务器清单（`docs/guide/multi-server.md` §2）

1. **归类**：B 类（目标机器的执行能力与临时运行态），不进入跨服务器合并工作对象列表。
2. **A 类合并**：不适用（不跨机合并列表；活跃作业仅在授权会话内可见）。
3. **策略表登记**：`/api/remote/info`、`/api/remote/jobs`（前缀）、`/api/remote/files`、`/api/remote/sync`（前缀）均在 `apps/server/src/links/policy.ts` 显式登记为 `serve`，并在 `apps/server/src/access/capabilities.ts` 登记为 `exec`（`/api/remote/info` 为 `read`）。
4. **客户端请求**：MCP 工具内部经 `LinkService.requestJson` / `LinkService.open` 按显式白名单 `serverId` 路由，不拼接业务侧 `/api/` 路径。
5. **ID 唯一性**：`jobId` 使用 UUID，全局唯一。
6. **插件扩展点**：不适用（核心 MCP 能力，不新增插件扩展点）。
7. Riffet MCP 只允许操作本会话已授权的 `server:<id>`，撤销后立即生效。创建来源不参与机器授权。
8. **入口缓存**：`RemoteInfo` 在目标端按 `infoCacheTtlMs` 缓存，入口仅持有限数量活跃 SSE 追踪条目，随完成/撤权/关服释放。
9. **提醒去重**：后台完成回投归属发起会话，经前台租约避免与 `remote_wait` 重复。
10. **旧版兼容**：未提供 `/api/remote/info` 或新路由返回 404 时，`remote_exec` 降级回旧 `POST /api/remote/exec`。
11. **控制权边界**：所有路由不碰链接管理、配对、令牌、设备撤销与本机设置，且不削弱对端 `inbound: false` 一键急停权。

Mac：不涉及新增原生设置页（M 类不变）；时间线工具行展示随 `packages/timeline/src/toolPresentation.ts` 与 `apps/mobile/core/.../ToolRowPresentation.kt` 补齐。

## 8. 分期里程碑与 iOS 编译验收

- **M1（Remote Exec 2.0 核心）**：`budgets.ts` + `servers.ts` 契约、`wire.ts` 修复与流式基础、`remote-jobs.ts`、`remote-info.ts`、`remote-delivery.ts`、路由与策略表、`remote_list` / `remote_exec` / `remote_wait` / `remote_read` / `remote_stop`、Web + Mobile 时间线展示、核心测试（归属隔离、头尾保留、`grep`/分页、取消整组清理、link 撤销即杀、旧版降级）。
- **M2（纯隧道文件传输与增量同步）**：`remote-files.ts`、`remote-sync.ts`、`remote_transfer`、`remote_sync`、路径/符号链接防逃逸测试；用**零反向 SSH** 跑通「Linux 改代码 → `remote_sync` 推到 MacBook → `remote_exec` 后台跑 Riffet iOS 模拟器构建并唤醒 → `xcrun simctl` 截图 → `remote_transfer` 拉回 Linux 本地查看」。
- **M3（交互 PTY 作业与 Mac App 衔接）**：在同套 `jobId` 模型上接入 `tty` + `remote_input`（复用 `crates/riffet-mux`），并启动远端屏幕操控设计与 Mac App 联动。
