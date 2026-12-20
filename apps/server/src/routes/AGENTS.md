---
module: server.routes
verify:
  - npx vitest run apps/server/src/routes
---

## 职责

HTTP 与 WebSocket 接口：把请求翻译成对内核服务的调用。只做协议转换、参数校验和按客户端能力过滤，不放业务规则。

## 入口

- `deps.ts#RouteDeps`：每组路由的服务与共用请求辅助；新路由从这里取依赖，不自行构造。
- `native.ts`、`sessions.ts`：会话创建、消息、预热与停止。
- `sync.ts`：同步协议 v3 的 SSE 与按位置、seq、回合读取（docs/SYNC-V3.md）。
- `trace.ts`：会话追踪只读接口，按车道读日志原样的行与用量（docs/TRACE.md）。
- `terminals.ts`：终端 WebSocket 与终端附件。
- 契约在 `packages/contracts/src/`，类型与校验不在这里重写。

## 不变量

- 兼容性靠请求头 `CLIENT_FEATURES_HEADER` 的能力声明，不靠版本号。带会话/项目的请求由 `apps/server/src/native/client-features.ts#registerSessionVisibilityHook` 与 `registerProjectVisibilityHook` 统一拦截；新增按 id 取资源的路由必须落在这两个前缀下，否则旧客户端能读到不可见会话。唯一例外 `/api/file-sites/*`（`apps/server/src/auth.ts#FILE_SITE_ROUTE`）：按路径令牌取文件，令牌只能经 `/api/projects/:id/file/raw?render=site` 签发（已过可见性检查）；预览请求带不了能力声明和 Cookie，来源检查对该只读路由放行跨站与 `Origin: null`。
- 返回客户端的枚举按能力过滤：Android 与 iOS 把 Agent id 当严格枚举解码，一个插件 Agent 会让整页解码失败（`apps/server/src/native/client-features.ts#hidesPluginAgents`，监控接口与 bootstrap 都要过滤）。
- 新建会话所有路径经 `apps/server/src/native/session-input.ts#resolveNativeSessionInput`；预热路由与创建路由必须用同一函数，否则默认值不同使预热键对不上、预热进程静默冷启动。
- 免令牌模式下反代或 `tailscale serve` 也从回环连入，所以还要求无转发头且 Host 是回环名（`apps/server/src/auth.ts#proxiedRequest`）；判断「是否被转发」只用这一个函数。
- 终端 WS 积压上限仅 protocol 3 放宽到 `terminals.ts#TERMINAL_SOCKET_BUFFER_LIMIT`；超限关 1013，客户端重连后重种状态。`ack` 在路由内同步生效，不排在 claim/paste/resize 之后。
- 预热路由按内存压力放行；压力读数最多 5 s 取一次（每个打开页面每 30 s 请求，`native.ts#prewarmPressure`）。
- 停止是一个请求：活动先变 `stopping`，只有驱动证据到达才变 `stopped`（`native.ts` 的 stop 路由）；不要在路由里直接写 `stopped`。
- 重启前的暂停派发由调用方各自持有租约（`service.ts#registerServiceRoutes`），解除只撤销自己的。
- 新路由要在 `apps/server/src/access/capabilities.ts` 登记能力（`read`/`chat`/`exec`/`admin`），未登记要求 `admin`，`apps/server/src/app.test.ts` 对漏登记报错。只改调用方自己视图的写操作（已读、置顶、客户端日志）记 `read`；经 `/api/servers/:serverId/*` 转发的请求按对端到达路由判断。

## 外部行为

- `watch-delegation` 限本机，任务与触发源都须在成员范围内。
- 会话首条消息、主动发送和打断后发送由服务端授予 `replaceInput`，受理时随 Run 保存；请求体和重复请求都不能给已存在 Run 追加权限。
- 终端进程、录制和快照路由继承 `/api/terminals` 的链接转发策略：读取需 `read`，修改及发送信号需 `exec`。
- 附件两个 POST 入口同时接受旧 JSON 与二进制分块；仅这两个路由作用域解析 `application/octet-stream`，上限 `FILE_BUDGET.attachmentChunkBytes`；头与响应见[上传协议](../../../../docs/guide/workspace.md#上传协议)。
- `GET /api/remote/shell` 由目标服务器 `riffet-mux pty-stdio` 提供登录终端；断线或授权撤销时关控制管道，由宿主收回 Shell。
- `GET /api/backends/:id/loaded-extensions` 带 `sessionId` 时核对会话可见性、Agent、项目和配置；响应含 `runtimeMcp` 用该会话实测清单（空数组有效），否则 `mcp` 只是项目启动清单。
- 插件会话 `PATCH listed: false` 原样保留；其他来源仍按原规则清除显式列表标志。
- `/api/terminals` 与 `/api/bootstrap` 终端字段共用 `terminal.listSnapshot()`：只列活跃终端、排除预热；已退出记录仍可按 id 读。
- 外部输入是 Web、Mac、iOS、Android 的 HTTP/SSE/WS 请求，以及带 `?features=` 的 EventSource（不能设头）。
- `POST /api/sessions/:id/native/runtime-control` 遇 `discard-pending-config` 时在会话锁内校验配置 revision，恢复存下的原设置并返回会话记录；其他动作交驱动。
- 契约来源 `packages/contracts/src/`：`pnpm gen:contracts` 生成 Schema 快照到 `packages/contracts/schema/released/<版本>.json`，`gen:contracts:check` 要求只增不破；破坏性变更需 `pnpm version:bump` 后重生成。
- 服务端忽略未知输入字段，新增可选字段对旧客户端安全；删字段或改类型不是。
- 调用列表 ETag 取自实际响应、含进行中最新进展；先校验调用方会话可见性再处理条件请求。
- 终端 WS 的 `error` 带 `request` 指明回应哪条客户端消息（`terminals.ts`），开流失败不带；客户端只对自己的输入、粘贴、释放和主动认领报错，连接时认领和 resize 失败只改状态（docs/design/system/patterns.md §5.1）。
- 没有 HTTP 层录制；用 `apps/server/src/app.test.ts` 与本目录 `*.test.ts` 经 `app.inject` 验证。
- 图片 OCR 的项目文件和会话媒体与原图共用读取函数；OCR 用 `POST` 携带来源、权限仍 `read`，断连取消识别；只有入口服务器接收未上传草稿图。
- 文件读取、代码导航和单文件 Git 查询经 `WorkspaceService.worktreeFile` 识别当前服务器登记的后代 worktree，跨项目读取返回绝对路径；写入和 Git 修改仍用请求路径中的项目。

## 排障

- WSL 项目目录在目标服务器经 `wslHostPath` 转换再取真实路径；仅添加/浏览/收藏宿主目录时转换，项目内相对路径仍走原边界检查。
- 旧客户端整页报错或看不到会话：确认 `CLIENT_FEATURES_HEADER`，再看 `apps/server/src/native/client-features.ts#sessionVisibleToClient`；多半是新 Agent 没进过滤。
- 反代登录失败查 `../auth.ts#proxiedRequest`、Host 校验及响应 `code`。
- 手机换地址查 `auth.ts` 的 `/api/devices/prove` 和二维码 `hosts`。有 `linkWebOfRequest` 标记时用服务监听地址，跳过浏览器的 `*.localhost` 转发端口。
- 文件面板 HTML 预览样式/脚本/链接 401：令牌过期（约 13 小时，导航时自动换新）或签发登录已退出，重开文件即重签（`apps/server/src/auth.ts#issueFileSite`）；404 先看路径是否以 `.` 开头或跳出页面文件夹（`apps/server/src/workspace/index.ts#siteFile`）。
- 改了「技能与工具」Agent 仍说没有：工具列表只在 CLI 启动时读一次（Riffet MCP 声明 `listChanged: false`）。`sessions.ts#patchSession` 与 `assistant/team.ts#syncMemberToolGroups` 统一按 `nativeBackends.hasLiveRuntime(session)` 判断活跃运行时（含终端、app-server 与无头子进程）：带 `relaunchesForPendingConfig` 的后端经 `store.bumpConfig` 递增 `configRevision`、置 `configPending` 并通知驱动，其余调 `restartWhenRested` 等空闲停运行时；查 CLI 是否真重启，Codex/TRAE 看 rollout 最近 `additional_tools`。
- 自动化页「最近运行」出现无名记录：`/api/automation-runs` 与 `/api/automations` 共用 `orchestration.ts` 的 `listedAutomations` 过滤；已执行唤醒和稍后发送不入列表，其运行记录也不返回。
- 浏览器崩溃报告：服务日志 `[riffet] browser crash report received`（`browser-diagnostics.ts`）。
- 终端交互归因：日志 `[riffet] native interaction` / `native interaction failed` 记录会话、交互 id、动作、来源与设备（`native.ts`）。
- 列表滞后：`sessions.ts` 的 SSE 与 WS 发同一组 revision，先确认客户端协商哪条。
- `/api/bootstrap` 或 `/api/terminals` 报 `404 PROJECT_NOT_FOUND`：能力过滤（`visibleProjectItemsForClient`、`visibleSessionsForClient`）须传非抛出查表（`projectsById.get` / `store.findProject`），缺失项目的孤立记录直接跳过，勿让单条残留打挂整页。
