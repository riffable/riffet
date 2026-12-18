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
- 新增 Agent 工具 → `tools.ts#toolGroup`；点击、输入等步骤在 `act.ts#ACTIONS`，页面文本快照在 `snapshot.ts`。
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

- 依赖 Playwright 的 AI 模式 aria 快照（`[ref=eN]`）；Playwright 升级后核对 `snapshot.ts` 的角色过滤与 `act.ts` 的 ref 定位。

## 排障

- 登录页拒绝浏览器、标签页关不掉、滚动跟不上：历史修复集中在 `act.ts` 与 `browsers.ts`，先复现再改。
- 时间线里截图缺失：看 `tools.ts#toolGroup` 返回的图片内容是否被带出。
- 浏览器启动失败：`page.ts` 里的浏览器状态与 `engine.ts#browserChoice` 的选择结果。
- 面板空白且地址栏禁用（如 Antigravity、`pi`、插件 Agent 或互联服务器会话）：Web 面板须经 `PluginHost.request.channelUrl`（`apps/web/src/lib/api.ts#pluginChannelSocketUrl`）构造 `live` 频道地址，携带 `?features=` 与多服务器路由前缀，避免握手被会话可见性钩子以 404 拒绝。
