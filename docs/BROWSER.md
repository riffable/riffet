# 浏览器

2026-12-30 更新。已实现浏览器工具、人工交接、诊断和互联执行。审计缩略图和移动端只读画面待做。

Agent 在对话里操作一个由 Riffet 托管的浏览器：打开网页、读页面、点击输入、截图、看控制台。用户在 Riffet 里实时看到这个浏览器，也可以随时直接操作；需要用户处理的事（登录、验证码）由 Agent 提出，用户做完点「完成」。典型场景有两类：验证自己正在开发的 Web 应用（localhost），以及替用户在网站上查资料或办事。

它是内置插件 `riffet.browser`，可以关闭。工具经 Riffet MCP 注入，和设备工具走同一条路（[DEVICES.md](DEVICES.md) §2）。

## 1. 结论

```
Agent CLI ─stdio─▶ riffet MCP shim ─HTTP─▶ 服务端 riffet-mcp：按会话工具组放行
                                              │ 插件工具组 riffet.browser/browser
                                              ▼
                               riffet.browser（服务进程内）：playwright-core
                               ├─ Chromium（无头 `--headless=new`，CDP 走管道，不开端口）
                               ├─ 单一全局持久资料（跨会话复用登录）+ 按需会话无痕上下文，按会话隔离标签页
                               └─ 画面帧 / 输入回灌 ─WebSocket─▶ Web 右侧区 · Mac 原生面板
```

- **引擎**：Chromium，由服务端的插件经 `playwright-core`（1.65.1）驱动。WKWebView 不作引擎，App 内嵌的是「画面加输入」的视图，不是浏览器内核。
- 默认在会话所属服务器运行。Web 和 Mac 可以在浏览器工具栏切换到会话获准操作的互联电脑，详见 §12。
- **页面表示**：AI 模式的无障碍快照加 ref（`ariaSnapshotJSON({ mode: 'ai' })` 和 `getByRef`）为主，支持增量 `diff`、正文 `readable` 提取、视口滚动元数据与原生 `dialog` 状态；`browser_screenshot` 可选 `annotate: true`（Set-of-Mark）叠加编号框，并配受控坐标回退 `clickAt` 覆盖 Canvas/无语义元素。
- **入口**：输入框「技能与工具」里的「Riffet 浏览器」（与 Agent 自带的其他浏览器工具区分开），按对话选择（DECISIONS 2026-11-10）。不勾选就没有浏览器工具，也不占上下文。

## 2. 插件形态

`plugins/riffet/browser/`，`defaultEnabled: false`（默认关闭，按需在插件中心启用），形态同画布：manifest 声明，服务端实现，Web 和 Mac 各自绘制。关闭插件后，「技能与工具」里不再有这一项，已选它的会话调用时得 `TOOL_NOT_AVAILABLE`（原因写明插件已关闭），面板也从各端消失。浏览器进程随停用一起关掉。资料目录保留，重新开启后登录状态还在。

```
plugins/riffet/browser/
  index.ts        manifest、activate：提供 agentTools、channels、actions、status、doctorChecks
  engine.ts       浏览器进程、按项目的资料、按会话的标签页、空闲回收
  tools.ts        工具定义（稳定）与参数白名单
  act.ts          批量步骤、风险判定、确认与交接
  live.ts         画面帧、输入回灌、「完成」
  web/            右侧面板（canvas 画面、标签条、地址栏、请求条）
apps/macos/Riffet/Features/Browser/   Mac 原生面板（按插件启用与否显示，同画布）
```

### 需要新增的插件扩展点

现在的插件不能提供 MCP 工具（工具表写死在 `apps/server/src/riffet-mcp/service.ts`），也没有长连接。浏览器需要两个可加性扩展点，`PLUGIN_API_VERSION` 不变：

| 扩展点 | 声明 | 作用 |
| --- | --- | --- |
| `agentTools` | `contributes.agentTools: [{ id: 'riffet.browser/browser', title, description }]` | 一个工具组：稳定的工具定义加 `call(ctx, name, args, signal)`。`ctx` 带会话、项目、`callId`、截止时间。结果是文本或图片内容块，可以标 `untrusted`。组 ID 就是声明 ID，作为 `ToolGroupId` 写进会话的 `toolGroups` |
| `channels` | `contributes.channels: [{ id: 'riffet.browser/live', scope: 'session' }]` | 挂在 `/api/integrations/:id/channels/:name` 的 WebSocket。只认用户登录（Web cookie 或设备令牌），不认 MCP 凭据。宿主核对会话归属后才交给插件 |

`PluginHost.sessions`（只给声明了 `agentTools` 或 `channels` 的进程内插件）：`get`（会话、项目目录，只读）、`wake`（往会话发一轮，同一次性唤醒）、`notify`（同 `notify_user`）。截图直接作为图片内容块返回，不经文件通道；需要本人回答的确认在插件自己的面板里完成（§5），核心不新增交互类型。

核心侧的改动：

- `packages/contracts`：`ToolGroupId` 增加插件的声明 ID（带 `/`，与 `device:` 不冲突）；`PluginDeclarations.agentTools`、`channels`；跑 `pnpm gen:contracts`。
- `riffet-mcp/service.ts`：`tools()` 合并会话选中、且此刻已注册的插件组；`handle()` 每次复核，规则同设备组。各组的工具名不能重复，插件工具名必须以它声明的前缀开头（`browser_`），加载时校验；Riffet 自己的前缀（`device_`、`read_`、`schedule_`…）不能声明。插件组来自 `app.ts` 传入的 `PluginToolSource`（riffet-mcp 与 plugins 同层，不互相导入）。核心测试：`riffet-mcp/plugin-tools.test.ts`（只有选了组的会话看得到、调得到，插件关闭后立即 `TOOL_NOT_AVAILABLE`）。
- `PATCH /api/sessions/:id`：接受格式合法的插件组 ID。插件关闭时原样保留、只是不注入，插件回来后恢复，做法同会话视图偏好。
- 「技能与工具」（Web、Mac、iOS、Android）：列出已启用插件声明的工具组，放在设备之前。
- 依赖：`playwright-core` 进 `dependencies` 和 `runtime-package.json`，不随包附带浏览器。

插件工具先只对进程内的包开放（内置、开发包、显式可信的安装包），隔离安装包以后经 IPC 再说。

## 3. 引擎与资料

- **浏览器来源**：默认下载完整 Chromium（`playwright-core install chromium`，以 `--headless=new` 运行），放在 `<stateDir>/plugin-data/riffet.browser/browsers/`，同时兼容旧版已下载的 `chromium-headless-shell`。不碰用户日常的 Chrome，也不受它自动更新的影响。没有下载时，状态显示「需要下载浏览器」。插件页「设置」里的浏览器单选给出每个来源的检测结果，支持一键下载与进度条，以及 Chrome / Edge / 系统 Chromium / 自定义路径。设置键是 `browser`（`bundled`、`chrome`、`msedge`、`chromium`、`custom`）和 `executablePath`，资料目录始终独立。首次调用工具时如果没有可用的浏览器，返回 `BROWSER_NOT_INSTALLED` 并指向这个页面，不在后台静默下载。
- **`PLAYWRIGHT_BROWSERS_PATH`**：Playwright 只在注册表初始化时读一次。插件在首次加载 Playwright 的那一刻设置它，随即恢复，所以服务之后启动的 Agent 和终端不会继承 Riffet 的浏览器目录。
- **自动化标记**：登录页（Google 等）会拒绝声明了自动化的浏览器。启动时去掉 `--enable-automation`、关闭 `AutomationControlled`（`navigator.webdriver` 为 false），并把用户代理里的 `HeadlessChrome` 换成 `Chrome`，客户端提示（`Sec-CH-UA`）保持浏览器自己的值。探测到的用户代理按浏览器类型持久化缓存在 `<stateDir>/user-agents.json`，后续服务重启无需重复冷启两次。
- **进程与资料模型（类似独立 Chrome）**：
  - **单一全局默认持久资料**（`profiles/default`）：首次调用时启动一个 Chromium 进程，空闲 15 分钟且无观看者/等待者时关闭。CDP 走管道（Playwright 默认），不开 TCP 端口。所有项目和快速对话（无需 `projectId`）共享同一份登录态，用户登录一次即可跨所有会话复用，无需手动管理同步或按项目反复登录。
  - **会话级运行隔离**：每个会话只看得到、只操作得到本会话的标签页（`owners` 映射）；视口尺寸、深浅色/移动端/时区/离线仿真、Console/Network/Dialog/Download、画面流与输入全部是 Page / CDP Target 级隔离，多会话并行操作互不冲突。
  - `isolated: true` 使用本会话的无痕环境。传 `profile` 指定临时账号名，自动启用无痕，同名标签共享登录，不同名相互隔离。每个会话最多 8 份临时资料，关闭同名最后一个标签或空闲回收时销毁。
- **视口**：每个标签页固定视口，默认 1280×800，`browser_open` 可指定 `viewport` 与 `emulate`（深浅色、移动端、DPR、语言/时区、离线）。面板按比例缩放显示，不跟面板尺寸重排页面。
- **下载与上传**：下载落在 `plugin-data/riffet.browser/downloads/<sessionId>/`，同名自动追加序号防覆盖，步骤结束前短暂等待落盘并在结果返回路径；上传只接受项目目录内的文件，自动兼容原生 `<input type="file">` 与按钮触发的 `filechooser`。
- **数据**：插件页展示默认浏览资料及旧版遗留的项目资料与下载大小，均可单独确认后清除。

### 网络

「设置 → 网络 → 并行尝试 IPv4 和 IPv6」默认关闭，沿用浏览器的连接策略。某条线路经常超时时可开启。它会增加连接尝试次数，因此按服务器选择是否启用。

开启后，Chromium 在建立连接时可并行尝试不同地址，优先使用就绪的连接。每个域名都由浏览器正常解析，登录跳转和页面资源同样适用。Riffet 不重发网页请求。已收到的 HTTP 错误和登录失败仍由网站处理。

该选项使用 Chromium 的 Happy Eyeballs v3 实验参数，将备用连接等待时间设为零。实际行为取决于浏览器版本和代理配置。普通和无痕标签页共享设置，下次启动托管浏览器时生效。关闭并重新启用插件会关闭所有会话的浏览器标签页，保留默认浏览资料。

### 起始页

Web 和 Mac 在没有活动标签页或普通标签页为 `about:blank` 时绘制起始页。打开空面板无需启动 Chromium。收藏按手动顺序排列，可从地址栏或起始页添加，在「编辑」中改名、排序和移除。最近访问按网址去重，展示最新 5 项。「全部」按日期分组，可搜索标题、网址和来源会话，或恢复最近关闭的页面。

地址栏平时显示域名，聚焦时选中完整网址。最多显示 5 条去重的建议，优先匹配本会话已打开的普通标签页，再匹配收藏与历史。选择已打开的标签页会直接切换。关键词没有匹配项时留在地址栏。`localhost` 直接打开，其他单段主机名可加上 `https://` 或 `http://`。恢复关闭的页面会在当前会话新建标签页并重新访问网址。页面状态及表单输入不会恢复。

用户和 Agent 的普通标签页共用记录。无痕标签页不读写起始页。只收录 HTTP 和 HTTPS 主页面，跳过常见登录路径、带账号密码和已知临时凭据参数的地址。已有 Chromium 资料里的历史不导入。

图标来自托管 Chromium 的默认资料。启动时和图标库写入后，按完整网址匹配已有访问与收藏，读取 Chromium 为网页选定的位图。跨域、SVG 和加载后更换的图标可能在浏览器写入缓存后才出现。网页内嵌图标和同源缓存也可直接使用。Riffet 不向图标服务发送网址。

缓存读取使用私有临时副本，写入中、过大或不兼容的数据库跳过，读取结束删除副本。图标重新编码成最大 32×32 的 PNG，单张最多 4 KiB。缺失时，收藏和历史显示首字母，地址栏和网页标签保留默认图标。

记录保存在 `plugin-data/riffet.browser/library.sqlite`。保留最近 500 个网址和 20 个关闭记录，收藏最多 100 项，满时需先移除。删除一条历史会同时移除该网址的关闭记录。清空历史或清除默认浏览资料保留收藏。起始页历史与 Chromium 自身的浏览资料分开管理。

### 多服务器

浏览器网络设置属于 B 类，保存在运行浏览器的服务器上。客户端沿用插件设置页和已有请求层，互联服务器各自配置，不能跨服务器修改。旧版服务沿用默认解析。没有新增工作对象、路由、扩展点、工具、入口缓存、提醒或协议字段。

起始页随托管浏览器资料归属运行它的服务器（B 类）。所有会话共用一份记录，互联时面板经会话所属服务器的 `live` 通道读写。离线时断开通道并停止接收，重连重新获取快照。没有新增路由、全局对象编号、入口缓存、提醒或 MCP 工具。

具备 `chat` 权限的客户端收到 `library` 快照，普通访问增量推送 `visit`，图标变化用 `icons` 更新已有记录，保留原顺序和来源。只有当前客户端可打开的会话才附带来源标题与链接。旧客户端忽略新消息，旧服务未发送快照时沿用原空白页。网站脚本和浏览器 MCP 工具无法从页面读取起始页。

Mac：起始页属 W 类，原生实现。网络设置属 M 类，沿用插件设置页的开关控件。

## 4. 工具

保持稳定、数量少（7 个）；详细用法写进工具描述，配一个内置 skill（`skill.assistant.browser.md`）。所有读到的页面内容都标 `untrusted: true`，并用定界符包起来。

| 工具 | 参数 | 结果 |
| --- | --- | --- |
| `browser_open` | `url`、`tab?`（`new` / 标签 ID）、`isolated?`、`profile?`、`viewport?`、`emulate?`、`waitUntil?` | 标签 ID、标题、URL、视口/滚动指标、可交互元素快照（默认 `domcontentloaded` + 短暂 SPA 首屏等待） |
| `browser_snapshot` | `mode` 可选 interactive、full、readable、extract。可传 `tab`、`ref`、`query`、`offset`、`limit` | 默认返回视口内控件及表格上下文，`scope: "page"` 扫描整页。文本支持 `diff`，无障碍树支持 `depth` |
| `browser_act` | `steps` 或 `flow`，可选 `saveAs`、`inputs`、`tab`、`snapshot`、`diff` | 逐步返回结果。失败处用 `stoppedAt` 标明。弹出标签后返回 `openedTabs` 和活跃页快照 |
| `browser_screenshot` | `tab`、`ref`、`fullPage`、`clip`、`annotate`、`diff` | JPEG 长边最多 1024 像素，视口内的区域截图按 CSS 原尺寸输出，长边最多 2048。标注框来自快照的可见节点，差异比较上一次同范围、同尺寸、未加标注的截图 |
| `browser_tabs` | list、new、select、close | 列出或切换本会话的标签，new 可以指定 `isolated` 或 `profile` |
| `browser_inspect` | console、errors、network、waterfall、storage、metrics、trace、memory、throttle | 请求详情按 `requestId` 获取，包含脱敏的请求头和可用的小型文本响应预览。Storage 只返回键名 |
| `browser_handoff` | `reason`、`tab?` | 请用户亲自处理（登录、验证码、付款），见 §5 |

不提供执行任意 JS 的工具。Agent 有 shell，真需要脚本可以自己写 Playwright 脚本；浏览器工具只负责常见的、可审计的动作。

### 4.1 快照和操作

`query` 默认搜索已加载的整页。文本模式按字符分页，提取模式按记录分页，都用 `nextOffset` 续读。虚拟列表需要滚动加载。提取格式包括 table、list、links、form、article。表格可按表头选列，单元格中有链接时保留文字和网址。

```json
{"mode":"extract","format":"table","columns":["Build","Status"],"query":"Failed","limit":50}
```

动作接受最新快照的 `ref` 或精确定位的 `target`。按角色和名称、表单标签、文本或测试 ID 定位。`normalize` 把 ref 转换成稳定定位方式。`ifVisible` 和 `unlessVisible` 控制单步执行。`each` 给批量读取、点击、悬停和勾选指定次数上限，展开后共计最多 30 步。

```json
{"saveAs":"search","inputs":{"q":"Alpha"},"steps":[
  {"action":"fill","target":{"label":"Search"},"input":"q"},
  {"action":"press","target":{"label":"Search"},"key":"Enter"},
  {"action":"wait","target":{"role":"table"}},
  {"action":"read","target":{"role":"row"},"each":10}
]}
```

同一会话、站点来源和资料下，可用 `{"flow":"search","inputs":{"q":"Beta"}}` 重放。只保存成功的步骤模板，输入值每次重新传。会话内存最多保留 16 项，回收后失效。风险动作在每次执行时重新判断。

### 4.2 开发诊断

先调用 `{"kind":"trace","action":"start"}`，完成操作再传 `action: "stop"`。最长采集 60 秒。结果含当前标签的 CPU 时间线、热点、长任务、内存变化和请求瀑布。页面指标含 LCP、CLS 和由缓冲事件估算的 INP。错误和采样结果可传项目目录内的 `sourceMap` 文件映射回源码。

`{"kind":"throttle","cpuRate":2,"latencyMs":100,"downloadKbps":1500}` 限制当前标签。只传 `kind: "throttle"` 清除限速，保留离线设定。连续调用 `kind: "memory"` 查看增量。

## 5. 画面与共同操作

- **画面**：`page.screencast.start({ onFrame })` 推 JPEG 帧，经 `riffet.browser/live` 频道发给正在看的客户端。没有人看就不推帧；有多个人看时共用一路帧。开着 `screencast.showActions({ cursor: 'pointer' })`，Agent 点了哪里、输入了什么，画面上能直接看到；用户自己输入时这些标注暂时隐藏（停手 1.5 秒后恢复），因为它们描述的是 Agent 的动作。
- **面板**：视图位置 `sidebar`（Web 右侧上下文面板的页签，Mac 详情栏，`InspectorViewRegistry.pluginRenderers` 里的原生渲染器）。面板标题栏保留工作台的页签和加号。地址栏右侧在空起始页直接新建网页，已有网页时显示标签数量菜单。打开更多网页时保持正文位置。面板打开时连接频道。
- **历史与交接**：历史记录在面板内覆盖当前网页，返回时保留网页状态。Agent 请求确认或交接时，面板显示网页和请求条。确认可选「拒绝」或「允许」，交接用「完成」。
- 默认可以共同操作。用户从标签菜单接管后，服务端取消当前工具调用，暂停所有浏览器工具和日志采集，清空诊断、截图和快照缓存。交接期间仍可从面板操作。用户点「完成」后恢复。已发出的操作无法撤销。
- **输入回灌**：Web 用 canvas 加一个隐藏的 textarea，Mac 用 `NSView` 实现 `NSTextInputClient`。指针、滚轮、按键经 Playwright 的 `mouse`、`keyboard` 发给页面，按会话依次执行；排队中还没执行的指针移动只留最后一个、滚轮增量累加，触控板的连续事件不会积压成滚动滞后；输入法上屏和粘贴用 `insertText`。坐标按视口缩放换算。
- **`browser_handoff`**：面板里显示原因，同时发通知（复用 `notify_user`），然后最多等 300 秒（MCP 调用上限 330 秒）。用户在这段时间内点「完成」，就直接返回；超时返回 `BROWSER_HANDOFF_PENDING`，等用户点「完成」时，Riffet 往这个会话发一条消息让它继续（复用一次性唤醒的投递）。付款永远走这一步，不会由 Agent 代点。
- **Mac 原生**：画面用 CALayer 显示解码后的帧，不用 WKWebView 套一层 Web 面板（遵循 Mac 先原生）。按插件是否启用决定显示，同 `Workbench.canvasAvailable`。
- **移动端**：先不做；B3 做会话内只读画面。

## 6. 安全

前提：Agent 和浏览器在同一台机器上，Agent 有 shell，完全可以绕开插件，自己启动浏览器。所以这里的规则是防误操作和防 prompt injection 的安全带，不是隔离边界。真正限制影响范围的，是资料目录与用户日常的 Chrome 分开：默认情况下，Agent 碰不到用户自己的登录状态和标签页。

- **页面内容不可信**：所有快照、文本、控制台输出都标 `untrusted: true`，工具描述里写明不要执行页面里出现的指令。
- **风险判定**（`plugins/riffet/browser/risk.ts`）：根据点击、`clickAt`、回车或焦点按钮上按空格的目标可访问名称、文字、`id`/`name` 和所在表单的提交控件分类：`send`、`submit`、`delete`、`order`、`pay`（英文采用词边界匹配并排除只读词组；域名匹配区分精确域名与 `*.` 通配子域）。
  - `pay`：拒绝执行（`BROWSER_HANDOFF_REQUIRED`），要求 Agent 调 `browser_handoff`。
  - `order`：每次都要本人确认。
  - 其余类别：`localhost`、`127.0.0.1`、`*.localhost` 和插件页「无需确认」里的站点（设置 `allowSites`）直接放行，否则请本人确认。
  - 确认：面板顶部显示类别和目标文字，带「允许 / 拒绝」，同时发一条通知；120 秒无人回答为 `BROWSER_CONFIRM_TIMEOUT`，拒绝为 `BROWSER_DENIED`。嵌入页和顶层页都符合免确认条件时，才沿用站点放行。允许后复核原节点、地址、操作名称和提交目标，坐标和键盘动作同时核对命中元素或焦点。
- `blockSites` 使用精确域名或 `*.example.com`（含主域）。Playwright 的上下文路由检查初始请求，已接管的标签通过 CDP Fetch 检查重定向，启用时绕过 Service Worker。新弹窗附加前的跳转、独立 Worker 和其他 CDP 目标不保证逐跳覆盖。网络隔离须在系统层实施。
- **审计**：每个改变页面的动作写一条记录（目标、类别、放行依据），格式同 `device-actions`；B3 补前后缩略图，进会话时间线。
- **不开放的能力**：不连接用户日常的浏览器、不导入它的 cookie、不开 CDP 端口、不执行任意 JS、不读其他会话的标签页。

## 7. 各端分工

| 端 | 选择 | 画面 | 操作 |
| --- | --- | --- | --- |
| Web | 「技能与工具」 | 右侧区 | 是 |
| Mac | 「技能与工具」 | 详情栏，原生 | 是 |
| iOS / Android | 「技能与工具」（`ToolGroups.picks`、`pluginGroups`，共享在 `apps/mobile/client`） | B3 只读 | 否（收到交接通知后跳到 Web 或 Mac） |

支持的后端就是支持 Riffet MCP 按次注入的那些：Claude、Codex、Cursor、Droid、Pi。DSH 显示该能力不可用。

## 8. 分期

- **B1 工具**：`agentTools` 扩展点、`riffet.browser` 插件、引擎与资料、7 个工具、风险判定与确认、「技能与工具」各端条目、设置页（下载、资料、站点策略）、doctor（浏览器是否可用；Linux 上缺系统库时给出提示）。这一期还没有画面，Agent 靠截图工作。
- **B2 画面与共同操作**：`channels` 扩展点、Web 面板、Mac 原生面板、用户输入、`browser_handoff` 与「完成」后续投。
- B3 已实现互联电脑执行和开发诊断。待做审计缩略图、时间线回放和移动端只读画面。

## 9. 否决的做法

- **WKWebView 作引擎**：没有 CDP；safaridriver 驱动不了 App 内的 WKWebView；`evaluateJavaScript` 合成的点击不是可信事件，有时静默失效；只有 Mac 能用，远程服务器场景还要多绕一层。
- **在 Mac 里内嵌 CEF**：包体增加 200 MB 以上，签名与公证成本高，Web 端仍然要另一套方案。
- **默认连接用户日常的 Chrome**（扩展或 `--autoConnect`）：Agent 能碰到全部标签页和登录状态；扩展守护进程只听 localhost，远程服务器连不上。
- **另外注入一个 playwright-mcp**：绕过会话工具组、风险判定、`untrusted` 标注和审计；工具名和生命周期不受 Riffet 控制；和画面不是同一个浏览器实例时，用户看到的不是 Agent 在操作的页面。
- **agent-browser 作底层**：多一个 Rust 守护进程要分发和监管；它的快照加 ref 方案 Playwright 1.64 已经公开提供。
- **单独的「浏览器开关」或按端配置**：违背 DECISIONS 2026-11-10，统一放进「技能与工具」。
- **面板跟随尺寸重排视口**：Agent 的快照、截图和用户看到的布局会对不上。

## 10. 待定与风险

- 资料目录默认全局共享（类似独立 Chrome，登录一次跨项目和快速对话复用），需要干净环境或同站点多账号并测时走会话级无痕上下文（`isolated: true`）。
- 无头 Chromium 不支持 passkey 和浏览器扩展，碰到这类网站只能交接给用户，在用户自己的浏览器里完成。
- `page.screencast` 是 1.59 起的公开 API，帧率与延迟要实测；不够时再退回 CDP 的 `Page.startScreencast`（只限 Chromium）。
- Droid、Pi 的 MCP 调用超时未确认（DEVICES §2 同样待确认），影响 `browser_handoff` 的等待时长。
- Linux 服务器缺少 Chromium 依赖的系统库和字体，靠 doctor 提示，不替用户安装。

## 11. 参考

| 项目 | 许可 | 借鉴点 |
| --- | --- | --- |
| [microsoft/playwright](https://playwright.dev/docs/api/class-locator) | Apache-2.0 | `ariaSnapshotJSON({ mode: 'ai' })`、`getByRef`（1.64）、`page.screencast` 的 `onFrame` 与 `showActions` |
| [microsoft/playwright-mcp](https://github.com/microsoft/playwright-mcp) | Apache-2.0 | 工具划分、快照模式、`--allowed-origins` 不是安全边界 |
| [vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser) | Apache-2.0 | 只保留可交互元素的快照、按会话隔离、实时预览 |
| [ChromeDevTools/chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp) | Apache-2.0 | 控制台、网络、性能诊断 |
| [dsh-browser](https://github.com/Noext/dsh-browser)、[glassbox](https://github.com/nikolasss4/glassbox) | — | 交接工具、接手期间禁止 Agent 读写、画面回放 |
| [Sunalamye/MCPWebKit](https://github.com/Sunalamye/MCPWebKit) | — | WKWebView 加 JS 注入的上限（作为否决依据） |

## 12. 浏览器任务与执行位置

长列表中的同名按钮需要保留所在行。用户输入验证码时，Agent 继续读写会干扰登录。远程开发时，只有 Mac 才能访问的站点需要在 Mac 上打开。

- 复用 Playwright 的 `ariaSnapshotJSON`、`getByRef` 和页面级 CDP，继续由 `StepRunner` 判断每次操作的风险。复用服务器链接和插件通道，让用户选择已经授权给会话的机器。
- 标签持有快照、截图和诊断。会话持有当前调用、交接、流程和执行位置。断线取消在途调用，关闭标签、回收会话或停用插件时释放对应状态。晚到结果不能覆盖下一次调用。
- 用列表删除、换序、同名控件、接管中的并发操作、跨机授权撤销和断线场景验收。
- 去掉逐个元素读坐标、重复的文本裁剪和由 Agent 自行遵守的接管提示。状态以 Playwright、用户的交接动作和服务器当前授权为准。跨机复用同一套浏览器工具和画面，不另起浏览器守护进程。

### 多服务器

浏览器资料和站点设置属于 B 类，留在执行机。标签页属于会话（A 类），随会话打开，不另建全局列表和搜索。Mac 属于 W 类，原生面板与 Web 共用协议。

会话所属服务器按当前授权选择目标。使用现有插件通道（链接策略 serve），只允许直接相连的目标处理请求。对端按来源服务器与会话区分标签页，不能再次转发。默认关闭来自互联服务器的浏览器调用，需要在执行机开启。跨机调用不传本机工程路径，不能上传或读取对端项目文件。通知由会话所属服务器发出。离线或版本不支持时报告失败，不重发动作，不自动换机器。


切换执行机后，Agent 须重新打开页面、取快照或截图，才能继续操作。互联恢复后重新连接画面，不重放之前的输入。

执行机在插件设置中开启「允许互联服务器使用此浏览器」。会话选中这台服务器的工具权限后，在浏览器工具栏选择机器。选择保存在会话服务器的 `library.sqlite`。执行机复用自己的默认登录资料，互联会话不读写执行机的起始页记录。切换机器不会迁移标签、流程或下载文件。

## 13. 本地评测

`pnpm exec tsx scripts/bench-browser.ts` 在临时目录启动系统 Chromium 和本地测试页。可用 `CHROMIUM_PATH` 指定浏览器。每项报告成功与否、耗时、插件调用数和返回字节数。追加 `--serve` 可让其他工具访问同一测试站，任务清单在 `/tasks`。脚本直接调用插件，模型耗时和 Token 用量需要单独记录。
