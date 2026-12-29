---
module: server.backends.shared
verify:
  - npx vitest run apps/server/src/backends/shared
---

## 职责

各 Agent 驱动共用的零件：子进程与 App Server 连接、hook 端点、条件等待、预热键、模型源、工作区观察、终端对话框。

## 入口

- `launch-input.ts#SessionLaunchInput`：影响启动或工具列表的会话字段，只在这里列一次。
- `wait-for.ts#waitFor`：等另一个进程做完某件事的统一原语，约定见 docs/DELIVERY.md。
- `codex-app-server.ts#CodexAppServer`：App Server 的 socket 与 JSON-RPC。启动和按实例停止由 `child-process.ts#spawnAppServer`、`stopAppServerChild` 和 `stopVerifiedGroup` 负责。
- `workspace-observer.ts#WorkspaceObserver`：shell 命令改了哪些文件（重叠命令共用固定的 Git 索引）。
- `file-snapshots.ts#SessionFileSnapshots`：编辑工具与观测命令的单文件前后快照账本，正文复用 `journal` 的 `session_blobs` 并受 `OUTPUT_BUDGET` 约束（docs/SESSION-OUTPUTS.md）。
- `command-actions.ts#commandActions`：只读的 shell 命令读了、搜了什么，形状同 Codex 的 `commandActions`；词法在 `shell-words.ts#shellSegments`，与 `readsOnly` 共用。
- `model-source.ts#prepareSource`：把已存的模型源名称加上配置覆盖解析成启动所需的事实。
- `trace-requests.ts#TraceRequestsBuilder`：各驱动读请求内容（docs/TRACE.md §2.1）的公共部分：按内容去重、按预算截断、流式只解析含关键字的行。
- [插件 kit 的 transcriptBatch](../../../../../packages/plugin-api/src/kit/transcript-batch.ts)：先完成一批 JSONL 的文件身份校验，再供 journal 使用。投影跳过用不到的载荷，保留行号、容量和结构都受预算约束。
- `hook-server.ts`、`turn-tracker.ts`、`deferred-steer.ts`、`wait-for.ts` 只是对 `packages/plugin-api/src/kit/` 的再导出，改行为到那里改。

## 不变量

- `launch-input.ts#LaunchKeyParts` 对 `SessionLaunchInput` 的每个字段都要求写出用法或 `notKeyed(原因)`，新增字段先让各后端的预热键编译不过；预热的进程只交给键完全一致的新会话。
- `wait-for.ts#waitFor` 在期限之后再探测一次，并按轮询迟到的时间顺延期限（上限 `maxStallAllowanceMs`）；事件循环停顿后 Node 先跑到期的定时器再读 I/O，没有这两条会输掉停顿决定的每次竞争。
- `workspace-observer.ts#WorkspaceObserver` 的差异是整个工作树的，可能含其他进程的写入；并行命令按区间归属：只有一个窗口覆盖就归它（失败命令除外，失败命令要求命令行匹配目标路径/文件名/父目录），否则归命令行里点名该文件的窗口，只读命令不开窗口（`readsOnly`）；编辑工具通过 `beginEdit`/`endEdit` 维护进行中区间（加 500ms 完成余量），防止并发 Shell 抢走编辑工具正在写入的文件。
- `app-server-daemons.ts` 只认本工作台自己起的 App Server（`cw-cx-*` 临时目录里的 Unix socket，或凭据目录里有 token 文件的回环监听），用户自己运行的永远不匹配。回收前核对同一快照里的持有者和远端引用，查验不全时保留进程和文件。
- 外部 Claude 的 `procStart` 经 `process-identity.ts#formatStart` 转 UTC 比较。内部进程用原始启动标识。探测失败按未知处理，不能释放写入权或向未核实的 PID 发信号。
- `cli-trust.ts#ensureClaudeWorkspaceTrust` 写的是 CLI 自己的配置，键用内核解析过的 cwd（`canonicalCwd`），对已验证版本且经 `apiKeyHelper` 鉴权的全新 `configDir` 同时补写 `hasCompletedOnboarding: true`；`RIFFET_CLI_TRUST=0` 关闭。`cli-trust.ts#codexTrustArgs` 用内联 TOML 表 `-c projects={"<cwd>"={trust_level="trusted"}}`，避免 Codex 0.177+ 的 `-c` 键校验按 `.` 拆分含点号的路径（如 `.worktrees`、`.cache`）导致 TUI 退出。hook 信任始终由 CLI 自己决定。
- `command-actions.ts#commandActions` 要么整条命令都认得，要么返回 undefined：有一段不是读取、搜索或列目录（写文件、未知程序、替换、heredoc），整条按原样显示，不把写操作标成「读取」。
- `installed-env.ts` 拒绝能改变 shell 启动方式的环境变量（`SHELLOPTS`、`BASHOPTS`、`PS4`），它们会在命令之前执行代码。
- `terminal-dialogs.ts#TerminalDialogObserver.select` 统一决定状态推送、主动查询和提交使用哪张卡。默认保留驱动请求，只有驱动通过 `screenDialogHandoff` 核对为同一请求时才交给完整的终端菜单。只在有订阅时轮询，驱动可在发布前主动刷新。

## 外部行为

- `context-transcript.ts` 只把块内完整、字段固定的 JSONL 行交给 Rust 批量投影。跨块、超预算、复杂行和缺少原生模块时走插件 SDK 的流式解析，行号、预算和报错沿用同一份逻辑。

- `terminal-dialogs.ts#TerminalDialogObserver` 按终端的 epoch 和帧号过滤迟到画面。换代后不再复用旧交互，同一代中短暂读屏失败仍保留有效确认。

- 服务关闭时按原回调身份解绑模型源和文件快照写入，保留后启动实例的注册。

- 额度查询由 `sourceUsageCacheKey` 按实际连接区分。只有同一插件、无地址和密钥覆盖且 `usageKey()` 相同的来源能跨来源合并。

- `model-source.ts#usageRoute` 同时决定是否展示额度查询和向谁查询。按需激活的模型源可在清单中声明额度能力，读能力时保持未激活。找不到已保存的模型源时跳过额度读取。

- 请求追踪以候选记录字节与整个读取的时限限制扫描，按条数和保留字节限制结果。跳过超长行或淘汰记录后，结果标记截断。
- 启动器退出后保留可用连接。退出回调与重连共用 `codex-app-server.ts#confirmProcessExit`，确认整个进程组退出才报告。PGID 只用于查找和检查，停止遗留子进程逐个核对 `RIFFET_APP_SERVER_LAUNCH`。
- 回环监听者身份查验失败时返回 `WS_UNVERIFIED`，保留原有写入者。重新连接已验证的 Unix App Server 只借用 socket。`processGroup` 用于巡检，`processId` 仍表示 `dispose()` 会停止的进程。
- Claude 和 DSH 的版本、帮助探测经 `cli-check.ts#runCliProbe` 执行。到期后先向进程组发 SIGTERM，500 ms 后仍未退出就发 SIGKILL；启动器退出也要回收仍占着输出管道的子进程。
- 提供商的模型目录和额度使用当前表单或已保存档案的连接配置，允许公网、内网和回环网关。宿主代发请求只连接本次调用授权的网关根路径，按校验后的 IP 拨号，拒绝 Riffet 自身的监听地址。模型目录的重定向逐跳校验网关根路径，额度查询拒绝重定向。不同档案并发读取时各用各的授权，结束即撤销。普通插件代理可以连接插件文本设置里已保存的服务主机和端口，其余目标走公网出口。

- 终端屏幕（启动信任、hook 审核、计划审批等对话框）由 `terminal-dialogs.ts#TerminalDialogObserver` 读 `tmux capture-pane`；Claude 的对话框录制见 `apps/server/src/backends/claude/fixtures/screens/`，其余尚无录制。
- Claude 的 `PermissionRequest` 在状态描述文件暂不可用或回环端口拒绝连接时，最多等 8 秒重读文件。连上后按原 hook 时限等它的回应，连接中断就把决定交回 CLI。日常 hook 只尝试当前可用的地址。
- App Server JSON-RPC 的录制在 `apps/server/src/backends/codex/fixtures/app-server/`。
- 档案存的网关适配器（`role: "adapter"`）没有插件提供时（停用或卸载），`model-source.ts#modelSourceOf` 让档案按自己的 `apiEndpoint`/`apiKey` 当普通 API 连接用，额度不显示；声明为连接来源的源仍然报不可用。卸载后读不到声明的类型，未知类型按适配器处理。驱动一律经 `modelSourceOf` 判断，只有额度读 `savedModelSourceOf`。
- Claude 的全局配置与 Codex 的 `trust_level`：见 `cli-trust.ts` 顶部说明，格式随 CLI 版本可能变，尚无录制。

## 排障

- `riffet-changes version` 缺 `commandSnapshots` 时才用影子 Git。原生采集的临时文件在最后一个窗口关闭时清理。
- 未跟踪文件从 Git 列表消失时，先核对路径是否仍在，避免把忽略规则变化记成删除。差异正文超限时只保留统计，避免只显示一侧。
- Agent 被标记为未安装：`packages/plugin-api/src/kit/cli-resolve.ts#isCliMissing` 会逐个核对已搜索的路径，文件权限或损坏的符号链接会保留为运行故障。
- 预热命中率低，服务日志持续出现 `prewarm: a new session did not match`：比较两侧的键，看 `launch-input.ts#sessionLaunchInput` 与各后端的 `warmKey` 派生。
- 等待在服务繁忙时偶发超时：先确认调用走的是 `wait-for.ts#waitFor` 而不是裸 `setTimeout`。
- 残留的 App Server 进程：`app-server-daemons.ts` 列出的就是本工作台的，用它而不是 `ps | grep` 判断归属。
- 并行命令的文件改动归错会话：`workspace-observer.ts` 的 `attribute`、`beginEdit`/`endEdit` 与失败命令的 `failed` 匹配约束（Cursor 驱动需确认 steer 逻辑读取了 `file_path`/`path`/`target_file`）。
