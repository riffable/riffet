# 浏览器

日期：2026-11-12，2026-12-17 修订。状态：B1、B2 及核心能力升级已实现（单全局默认资料 + 无痕隔离、混合感知与复杂交互、深度开发诊断、Web 与 Mac 面板）；B3 未做。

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

- **引擎**：Chromium，由服务端的插件经 `playwright-core`（≥ 1.64）驱动。WKWebView 不作引擎，App 内嵌的是「画面加输入」的视图，不是浏览器内核。
- **位置**：浏览器跑在服务所在的机器上，也就是 Agent 所在的机器。本机 Mac 托管服务时，它就在用户的 Mac 上；连远程服务器时，它在那台服务器上，各端看到的是同一个浏览器。
- **页面表示**：AI 模式的无障碍快照加 ref（`ariaSnapshot({ mode: 'ai' })` 和 `getByRef`）为主，支持增量 `diff`、正文 `readable` 提取、视口滚动元数据与原生 `dialog` 状态；`browser_screenshot` 可选 `annotate: true`（Set-of-Mark）叠加编号框，并配受控坐标回退 `clickAt` 覆盖 Canvas/无语义元素。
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
  - **按需无痕隔离（`isolated: true`）**：当 Agent 需要干净环境测试登录/注册或同站点多账号并测（如 `localhost`）时，`browser_open` / `browser_tabs` 支持 `isolated: true`，从同一 Chromium 进程零额外进程开销派生临时无痕上下文，最后一个隔离标签页关闭或会话空闲时销毁。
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
| `browser_open` | `url`、`tab?`（`new` / 标签 ID）、`isolated?`、`viewport?`、`emulate?`、`waitUntil?` | 标签 ID、标题、URL、视口/滚动指标、可交互元素快照（默认 `domcontentloaded` + 短暂 SPA 首屏等待） |
| `browser_snapshot` | `tab?`、`ref?`、`depth?`、`mode?`（`interactive` / `full` / `readable`）、`full?`、`diff?` | 无障碍快照、增量差异或正文 Markdown，附视口/滚动指标与待处理原生 `dialog` 提示 |
| `browser_act` | `tab?`、`steps[]`（最多 30 步）、`snapshot?`、`diff?`：`click` / `clickAt {x,y}` / `fill` / `type` / `insertText` / `press` / `select` / `check` / `hover` / `scroll {ref?, deltaX?, deltaY?, scrollTo?}` / `drag` / `upload` / `dialog {accept, promptText?}` / `wait {text?, hidden?, selector?, url?, loadState?, ms?}` / `back` / `forward` / `reload` | 逐步结果。失败处停下（`stoppedAt`）；若步骤弹出新标签页，自动回报 `openedTabs` 并附新活跃页快照 |
| `browser_screenshot` | `tab?`、`ref?`、`fullPage?`、`annotate?` | JPEG（长边 1024）。`annotate=true` 临时叠加 `[eN]` Set-of-Mark 框并返回坐标映射 |
| `browser_tabs` | `action`：`list` / `new` / `select` / `close`、`tab?`、`isolated?` | 本会话的标签页（含 `isolated` 标记） |
| `browser_inspect` | `tab?`、`kind`：`console` / `errors` / `network` / `storage` / `metrics`、`since?`、`filter?`、`failedOnly?`、`requestId?` | 控制台、异常、全量网络请求摘要或单条脱敏详情（头+截断响应体）、Storage、性能与导航指标 |
| `browser_handoff` | `reason`、`tab?` | 请用户亲自处理（登录、验证码、付款），见 §5 |

不提供执行任意 JS 的工具。Agent 有 shell，真需要脚本可以自己写 Playwright 脚本；浏览器工具只负责常见的、可审计的动作。

## 5. 画面与共同操作

- **画面**：`page.screencast.start({ onFrame })` 推 JPEG 帧，经 `riffet.browser/live` 频道发给正在看的客户端。没有人看就不推帧；有多个人看时共用一路帧。开着 `screencast.showActions({ cursor: 'pointer' })`，Agent 点了哪里、输入了什么，画面上能直接看到；用户自己输入时这些标注暂时隐藏（停手 1.5 秒后恢复），因为它们描述的是 Agent 的动作。
- **面板**：视图位置 `sidebar`（Web 右侧上下文面板的页签，Mac 详情栏，`InspectorViewRegistry.pluginRenderers` 里的原生渲染器）。面板标题栏保留工作台的页签和加号。地址栏右侧在空起始页直接新建网页，已有网页时显示标签数量菜单。打开更多网页时保持正文位置。面板打开时连接频道。
- **历史与交接**：历史记录在面板内覆盖当前网页，返回时保留网页状态。Agent 请求确认或交接时，面板显示网页和请求条。确认可选「拒绝」或「允许」，交接用「完成」。
- **共同操作**：没有控制权之分，用户的输入随时送达页面，不中止 Agent 正在执行的步骤，Agent 也不必等用户。用户点击、滚动、按键或导航之后（单纯移动指针不算），Agent 的下一次调用结果会附一句「用户操作过页面，ref 可能失效，请重新取快照」。两边同时操作可能互相干扰，这里取宽松：由 Agent 根据提示重新读页面。风险操作的确认（§6）不受影响。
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
  - 确认：面板顶部显示类别和目标文字，带「允许 / 拒绝」，同时发一条通知；120 秒无人回答为 `BROWSER_CONFIRM_TIMEOUT`，拒绝为 `BROWSER_DENIED`。允许后按 ref 重新定位再执行。
- **站点策略**：插件页「禁止访问」（设置 `blockSites`，JSON 数组，也接受逗号分隔的旧值；`*.example.com` 含子域）。在网络层（`context.route`）拦截，重定向也拦得住；`browser_open` 到被禁止的站点返回 `BROWSER_BLOCKED_SITE`。路由会关闭 HTTP 缓存，所以只在列表非空时安装。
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
- **B3**：审计缩略图和时间线回放、移动端只读画面、开发诊断补强（性能、请求详情）。还有远程服务器场景下用本机 Mac 的浏览器：Mac App 用自带的 node 运行同一个引擎模块，作为 `platform: 'mac'` 的设备上报 `browser.*` 能力，工具经设备通道转发，界面上选「浏览器 · 这台 Mac」。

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
| [microsoft/playwright](https://playwright.dev/docs/api/class-locator) | Apache-2.0 | `ariaSnapshot({ mode: 'ai' })`、`getByRef`（1.64）、`page.screencast` 的 `onFrame` 与 `showActions` |
| [microsoft/playwright-mcp](https://github.com/microsoft/playwright-mcp) | Apache-2.0 | 工具划分、快照模式、`--allowed-origins` 不是安全边界 |
| [vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser) | Apache-2.0 | 只保留可交互元素的快照、按会话隔离、实时预览 |
| [ChromeDevTools/chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp) | Apache-2.0 | 控制台、网络、性能诊断 |
| [dsh-browser](https://github.com/Noext/dsh-browser)、[glassbox](https://github.com/nikolasss4/glassbox) | — | 交接工具、接手期间禁止 Agent 读写、画面回放 |
| [Sunalamye/MCPWebKit](https://github.com/Sunalamye/MCPWebKit) | — | WKWebView 加 JS 注入的上限（作为否决依据） |
