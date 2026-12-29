---
module: plugins.browser
verify:
  - pnpm check:plugins
  - pnpm typecheck
---

## 职责

Agent 与用户共用的托管浏览器：服务端用 playwright-core 驱动 Chromium，经 Riffet MCP 提供 `browser_*` 工具，经 `live` 通道向 Web 与 macOS 面板推送画面并接收输入。

## 入口

- 装配与释放 → `activate.ts#activate`；插件开启时才加载（`index.ts#browser`）。
- 浏览器上下文与会话标签页、等待用户的状态、观看者 → `browsers.ts#Browsers`；浏览器选择与安装位置在 `engine.ts#browserChoice`。
- 起始页 → `library.ts#BrowserLibraryStore` 持久化和去重，`visits.ts#trackVisits` 只接普通标签页的主框架。历史和收藏只在有 chat 权限的实时连接上传输；来源会话按连接查询可见标题。清空、删除和换页后，晚到的标题、图标不能写回旧记录。
- 新增 Agent 工具 → `tools.ts#toolGroup`；点击、输入等步骤在 `action-plan.ts#ACTIONS`，页面文本快照在 `snapshot.ts`。
- 新增确认类别 → `protocol.ts#BrowserRiskCategory`，词表与站点匹配在 `risk.ts`。
- 面板消息 → `protocol.ts` 定义（服务端、Web 与 macOS 共用），服务端处理在 `live.ts#liveChannel`，Web 面板在 `web/BrowserPanel.tsx`。
- 设置页 → `page.ts#browserPage`。

## 不变量

- 全局共享一个默认持久化上下文（`profiles/default`，所有项目与快速对话复用登录态），会话需要干净环境时按需派生临时无痕上下文（`isolated: true`）；每个会话独立持有一组标签页与 Page 级仿真/日志/弹窗状态；`Browsers` 创建并回收它们，空闲超过 `IDLE_MS` 且没有观看者与等待者才关闭，关闭插件时 `activate` 注册的释放关闭全部浏览器，目录保留到下次开启。
- 用户与 Agent 可同时操作同一页面；用户的操作要告知 Agent。会发送、提交、删除、下单的步骤（含点击、`clickAt`、回车与焦点按钮上的空格）先由 `risk.ts` 判定，需要时等用户经 `live` 通道回答，站点放行与拒绝名单优先于词表（精确域名与 `*.` 通配子域区分匹配）。
- `protocol.ts` 只含类型与常量，不引入 Node 或 DOM；字段改动要同步 macOS 面板（`apps/macos/Riffet/Features/Browser`）。
- `live` 入站消息先在 `live.ts` 校验类型、范围与大小，再触达页面。
- Playwright 首次使用才加载；不在模块顶层导入。

## 外部行为

- 执行位置由面板选择，`targets.ts` 只经已授权的直连服务器转发，切换后先重新读页面，断线不重发操作。接管优先于导航队列，期间所有工具暂停，`done` 后清空旧基线再恢复。
- 快照与标注先按视口筛选，再限制数量。升级 Playwright 后用 `pnpm exec tsx scripts/bench-browser.ts` 验证长表末行、iframe 坐标、资料隔离和重定向。

- 地址栏的历史搜索在本地完成。保存网址前，`library.ts#savedUrl` 对主地址、片段和嵌套返回地址检查凭据，解析参数名后再判断。插件双向通道在入口服务器检查 `chat`，转发采用相同规则。

- 网页标签操作只放在浏览器工具栏。工作台标题栏的加号始终打开面板的新标签页，切换到浏览器时也一样。

- 「并行尝试 IPv4 和 IPv6」依赖 Chromium 的 `HappyEyeballsV3:connection_attempt_delay/0ms`。TCP 接通而 TLS 停滞时，默认延迟可能导致备用连接没发起。升级后用双栈 HTTPS 分别验证两侧握手停滞，对照 Playwright 的 `enabledFeatures()` 核对 `Engine.launch` 保留的参数（Chromium 只采用最后一个 `--enable-features`）。
- 依赖 Playwright 的 AI 模式 aria 快照（`[ref=eN]`）；Playwright 升级后核对 `snapshot.ts` 的角色过滤与 `act.ts` 的 ref 定位。

## 排障

- 跨站 iframe 的敏感动作需同时检查顶层与目标文档的域名。正文、表格、操作结果和快照中的链接沿用浏览器的凭据过滤规则。

- 网站图标缺失时，先核对默认资料的 `Default/Favicons` 是否为相同完整网址保存了位图。Chromium 会延后提交。由 `favicons.ts` 监听写入并在私有副本上只读查询，`library.ts#setIcons` 只更新已有行，按 `chat` 权限发送增量，禁止用外部服务查询访问过的网址。

- 登录页拒绝浏览器、标签页关不掉、滚动跟不上：历史修复集中在 `act.ts` 与 `browsers.ts`，先复现再改。
- 时间线里截图缺失：看 `tools.ts#toolGroup` 返回的图片内容是否被带出。
- 浏览器启动失败：`page.ts` 里的浏览器状态与 `engine.ts#browserChoice` 的选择结果。
- 面板空白且地址栏禁用（如 Antigravity、`pi`、插件 Agent 或互联服务器会话）：Web 面板须经 `PluginHost.request.channelUrl`（`apps/web/src/lib/api.ts#pluginChannelSocketUrl`）构造 `live` 频道地址，携带 `?features=` 与多服务器路由前缀，避免握手被会话可见性钩子以 404 拒绝。
