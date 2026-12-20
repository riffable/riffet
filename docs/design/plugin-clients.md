# 插件多端适配

状态：2026-12-07 确认（DECISIONS「插件多端适配：一份描述，各端按能力绘制」），按 §11 分期实施中。

本文规定一个插件在 Web、Mac、Android、iPhone 上各显示什么，客户端怎样声明自己能画什么，服务端怎样过滤和降级，以及插件作者怎样写出在所有客户端上都可用的插件。插件系统的协议与权限见 [plugin-system.md](plugin-system.md) 和 [PLUGIN_ARCHITECTURE.md](../PLUGIN_ARCHITECTURE.md)，插件界面的写法见[插件界面](system/plugins.md)。

## 1. 现状与问题

### 1.1 各端现状

| 扩展点 | Web | Mac | Android | iPhone |
|---|---|---|---|---|
| Agent（`agentBackends`） | 完整 | 完整 | 不声明 `plugin-agents`，服务端隐藏插件 Agent | 同 Android |
| 外观资源（`appearance`） | 完整 | 字体、背景 | 配色、字体、背景、图标包 | 部分 |
| 辅助模型（`modelUses`）、工具组（`agentTools`） | 完整 | 完整 | 完整 | 完整 |
| 插件审批（`/api/plugin-approvals`） | 收件箱 | 收件箱与菜单栏 | 无 | 只有推送 |
| 插件页（`page`） | 全部条目种类与子页 | 6 种基础条目、额度条、链接与子页 | 全部条目种类与子页 | 同 Android |
| 声明式视图（`renderer`） | `list` `form` `detail` `tasks` `page` | `list` `form` `detail` `tasks`，在 `sidebar` 和 `file` | 无 | 无 |
| 命令（`commands`） | 命令面板、快捷键、`message`、`selection` | 命令面板、快捷键、`message` | 无 | 无 |
| 代码视图（网页入口） | iframe 隔离视图与内置应用内模块 | 侧栏和文件预览的隔离视图（`WKWebView`） | 无 | 无 |

三个原生客户端共用 Kotlin 的 `client` 模块（网络、数据结构、状态）。Android 的界面是 Compose（`apps/mobile/shared`），iPhone 是 SwiftUI（`apps/mobile/iosApp`），Mac 是 SwiftUI 与 AppKit（`apps/macos`）。

### 1.2 插件作者遇到的问题

1. **按客户端名单适配。** 视图用 `clients: ['web','macos']` 声明给谁看。Web 随服务端更新，Mac 和手机各自发版，同一时间会有多个版本在用。作者无法从客户端名字知道某个版本能不能画他的视图。
2. **协商机制分散。** 插件 Agent 用请求头特性 `plugin-agents`，插件页条目用 `?kinds=`，视图用 `requires`，另有 `clients`。服务端只降级插件页，`declared.views` 不过滤，由各客户端自己判断，结果不一致：Mac 不画 `renderer: page`，也不画 `session-view`。
3. **位置在手机上没有定义。** `VIEW_LOCATIONS` 是语义位置，但只定义了 Web 和 Mac 的承载方式，手机上 `sidebar`、`panel`、`main` 各对应什么没有规定。
4. **图标只有 Apple 能画。** 视图和 Agent 的 `icon.svg` 只有 Web 画，`icon.sfSymbol` 只有 Apple 平台能用，Android 上插件对象没有图标。
5. **没有兜底规则。** 只有代码视图的插件（理财、研发工作台）在手机上什么都没有，manifest 校验也不提示。
6. **看不到降级结果。** 作者要知道某个客户端上的样子，只能装上那个客户端实测。

## 2. 原则

1. **一份描述，各端按能力绘制。** 作者不为某个客户端写分支，不判断客户端名字和版本。
2. **按能力协商，不按客户端名字。** 客户端声明自己能画什么，服务端统一过滤和降级。没有声明能力的旧客户端保持现在的行为。
3. **画不了就降级，降级规则由契约定义。** 每一种可移植的元素都有确定的降级结果，不由各客户端自行决定。
4. **能力写在服务端，客户端只画。** 插件的执行、校验、权限、审批的后果都在服务端。客户端不运行插件的服务端代码，也不重复做服务端的校验。
5. **管理留在 Web。** 安装、市场、版本、日志、诊断是管理功能。Mac 按 [Mac 客户端范围](../guide/mac-scope.md) 的 M 类转到 Web；手机不做这些功能的原生页面。

## 3. 四层可移植性

插件的每一项界面都属于下面四层之一。作者选能满足需求的最低一层。

| 层 | 内容 | 绘制方 | 客户端 |
|---|---|---|---|
| **L0 声明** | Agent、模型源、分享目标、头像风格、语音识别、工具组、辅助模型、外观、命令、审批 | 宿主在已有的位置绘制这些对象 | 全部 |
| **L1 插件页** | `PluginPage`：状态、设置、汇总、对象列表、子页 | 宿主用原生控件绘制；客户端不认识的条目种类由服务端降级为 `row` | 全部（Mac 冻结在 6 种基础条目） |
| **L2 声明式视图** | `renderer` 为 `list`、`detail`、`form`、`tasks`、`page` 的视图 | 宿主绘制 | 声明了对应能力的客户端 |
| **L3 代码视图** | 网页入口：Web 的 iframe 隔离视图、内置插件的应用内模块、Mac 的 `WKWebView` | 插件自己的代码 | Web；Mac 在侧栏和文件预览中。手机目前不画，前提见 §10 |

选择顺序沿用[插件界面](system/plugins.md) §1，补两条：

- 用 L3 的插件必须在 L1 留一行汇总（如「3 条待处理」「上次同步 10:20」），让画不了代码视图的客户端也能回答「能不能用、有没有要处理的事」。这条规则把 DECISIONS 2026-12-03 中「详情里仍要有一行汇总」推广到所有代码视图。
- 需要在手机上日常使用的工作页，用 `renderer: { kind: 'page' }` 的 `main` 视图（L2）。图表、编辑器、画布这类交互用 L3，手机上看到的是汇总行。

## 4. 契约

### 4.1 客户端能力集

客户端在请求头 `X-Riffet-Plugin-Capabilities` 里列出自己能画的东西。EventSource 和原生资源加载没法加请求头，改用同名查询参数 `pluginCapabilities`，做法与 `?features=` 相同。能力名沿用 `ViewDeclaration.requires` 已有的命名空间：

| 能力 | 含义 |
|---|---|
| `renderer.list` `renderer.detail` `renderer.form` `renderer.tasks` `renderer.page` | 能画对应的声明式视图 |
| `location.<位置>` | 能承载这个位置的视图，位置取自 `VIEW_LOCATIONS` |
| `page.<种类>` | 插件页能画的扩展条目种类（`PLUGIN_PAGE_EXTRA_KINDS`）。6 种基础条目所有客户端都能画，不列出 |
| `page.subpage` | 能画 `link` 打开的子页 |
| `command.menu.<菜单>` `command.result.<种类>` | 命令能出现在哪个菜单、能显示哪种结果 |
| `approval` | 能列出并处理插件审批 |
| `icon.paths` | 能画规范化后的图标路径（§4.3） |
| `ui.progress` | Web 隔离视图可用工作台的进度条和状态点 |
| `ui.modelPicker` | Web 隔离页可用工作台的模型菜单，目录由插件传入 |
| `ui.controls` | Web 在隔离页内提供[工作台组件](system/plugins.md#4-组件) |
| `bridge.*` | 能承载代码视图的桥接方法，只有承载 L3 的客户端声明 |

服务端的处理：

- `GET /api/integrations` 按能力集过滤 `declared.views`。一个视图能显示的条件是：它的 `renderer` 种类和至少一个 `locations` 在能力集里，并且 `requires` 全部满足。代码视图另要客户端声明了 `bridge.*`，并且在 `clients` 里。
- 插件页的 GET 和 POST 从 `page.*` 推出可画的条目种类。`?kinds=` 继续接受，两者都给时取并集。
- 命令的 `menus` 按 `command.menu.*` 过滤。返回 `open` 结果时，如果目标视图在这个客户端上画不了，服务端把它改成打开插件页（§4.4）。
- 请求里没有这个头时，服务端保持现在的行为：不过滤 `declared.views`，插件页只看 `?kinds=`。这是给旧客户端的兼容。

`plugin-agents` 仍然作为 `X-Riffet-Features` 的一项单独存在，不并入能力集。原因：它决定的是客户端能否解码插件 Agent 的 id，影响会话、运行记录、统计、搜索等所有接口，而不只是插件界面。

能力名的全集写在契约包新增的能力集模块里（`packages/contracts/src/` 下）。四个客户端各自的能力集也写在这个文件里，作为唯一出处：

- 由生成脚本输出到 Kotlin（`client` 模块）和 Swift，客户端发送的就是生成的常量。
- 作者文档里的各端能力表由同一份数据生成。
- `gen:*:check` 拦住生成物过期。

客户端每补一种渲染能力，就在同一次改动里把这项加进自己的能力集。

### 4.2 位置在各端的承载

位置仍是语义位置，名字不变。每个客户端负责把位置映射到自己的布局：

| 位置 | Web | Mac | 手机 |
|---|---|---|---|
| `main` | 文档栏里的全屏页 | 不承载（M 类转 Web） | 从插件列表推入的整页 |
| `navigation` | 侧栏导航项 | 不承载 | 不承载。底栏标签固定不变 |
| `session-view` | 与对话、终端并列 | 不承载 | 会话详情里的一行，点开推入整页 |
| `sidebar` | 辅助侧栏页签 | 辅助侧栏页签 | 按实例：`per-session` 进会话详情，`per-project` 进项目页，`single` 进插件列表 |
| `panel` | 保留 | 保留 | 不承载 |
| `file` | 文件视图的「更多操作」 | 文件预览的「更多操作」 | 文件查看的「更多」，在 L2 之后 |
| `settings` | 插件详情的页签 | 已注册的原生渲染器 | 只承载内置入口，同 Web |

客户端不承载某个位置时，就不在能力集里声明这个 `location.*`。只在这个位置出现的视图由服务端过滤掉。

### 4.3 图标

作者只提供一份 SVG，写法沿用[插件界面](system/plugins.md) §5：24×24 线性图标，使用 `currentColor`。`sfSymbol` 改为可选提示，只有 Apple 平台会用。

- 服务端把 `icon.svg` 规范化为路径数据：`{ viewBox, paths: [{ d, paint: 'stroke' | 'fill' }] }`。圆、矩形、直线、折线都转换成 `d`；包含其他元素或固定色值的图标视为不可用。转换代码复用 `gen:marks` 已有的 SVG 转换，移到服务端与生成脚本共用的模块里。
- 接口：`/api/view-icons/:id` 和 `/api/agent-icons/:id` 增加 `?format=paths`。响应带内容摘要，客户端按摘要缓存，缓存条目数上限写在 `budgets.ts`。
- 客户端用自己的描边规则画路径，规则见[基础](system/foundations.md) §8。没有图标或图标不可用时，画各端统一的通用图标。
- 声明了 `icon.paths` 的客户端（三个原生客户端）不再需要每个插件都提供 `sfSymbol`。

### 4.4 命令结果的降级

| 结果 | 客户端能画 | 客户端画不了 |
|---|---|---|
| `done` | 提示条 | 提示条（所有客户端必须支持） |
| `text` | 回答下方的结果块 | 提示条只显示标题，正文可以复制 |
| `open` 视图 | 打开视图 | 打开插件页 |
| `open` 会话 | 打开会话 | 所有客户端必须支持 |
| `task` | 打开任务 | 打开插件页 |

### 4.5 审批

审批是 L0 声明：插件给出 `title`、`body`（Markdown）、`actions`（带 `tone`）、`expiresAt` 和 `sessionId`，各客户端决定在哪里、以什么方式呈现。

- 客户端订阅已有的 `plugin-approvals` 事件，按 `revision` 判断是否需要重新取列表，不轮询。
- 宿主不知道插件按钮的后果，所以插件审批的按钮只在详情里出现，不放在通知或锁屏的快捷按钮上。手机上点开推送后，先看到完整正文，再决定。
- 审批不提供编辑正文的功能。可编辑的正文作为一个通用字段，等至少两个插件需要时再加，按[插件界面](system/plugins.md) §6.4 新增条目种类的同一条门槛处理。

### 4.6 `clients` 收窄

`clients` 只对代码视图有意义，表示这个视图有哪些客户端的入口。声明式视图的 `clients` 改为忽略，是否显示由 §4.1 的能力集决定。

迁移影响：现在声明了 `clients: ['web']` 的声明式视图（飞书替身的全屏页）会开始出现在能画它的客户端上。这正是预期的结果。`PLUGIN_CLIENTS` 的取值保持不变，manifest 校验对声明式视图上的 `clients` 给出提示（§8.2）。

## 5. 客户端实现

### 5.1 共用数据层（`apps/mobile/client`）

以下只写一次，Mac、Android、iPhone 三端共用：

- **Agent 目录**：把 `/api/backends` 和 `declared.agentBackends` 的名称、图标合在一起，按服务器分开。`AgentWire` 不再丢弃插件 Agent 的目录项。`backendProfiles`、`commandObservation` 等接口补上接受字符串 id 的版本。默认 Agent 按字符串保存。团队助理的 Agent 列表（`ASSISTANT_BACKENDS`）从目录取。
- **插件目录**：按服务器保存插件描述，在已有的 `plugin-data` 事件到达时更新。
- **审批**：列表、决定、订阅 `plugin-approvals` 事件。
- **插件页状态**：读取、提交、子页路径、服务端返回的待处理和错误，以及登录流程（`flows/:flowId/poll`）。
- **命令执行**：执行命令，结果按 §4.4 归一化后交给界面层。
- **声明式视图数据**：`list`、`detail`、`form`、`tasks`、`page` 的读取与提交。
- **图标路径缓存**。
- **能力集常量**：由生成脚本输出。

### 5.2 手机

Android（Compose）和 iPhone（SwiftUI）各画一次，组件取自各端已有的设计系统。具体页面在动手前按[移动端页面](system/mobile.md) 定页面类型。

| 功能 | 承载 |
|---|---|
| 插件 Agent | 新会话的 Agent 选择、会话列表、会话页头部与详情、统计、团队成员。读原始 Agent id，不再只认内置枚举，约 170 处（Android）和 170 处（iPhone） |
| 审批 | 与会话的待确认并列，计入同一个角标；推送点开后是详情 |
| 插件列表 | 设置里的「插件」：每个插件一行，显示状态。点开有 `main` 视图的插件进入它的全屏页，页头可以进详情；没有的进详情（插件页） |
| 插件页 | 三层（状态、扩展点区块、插件区块），全部条目种类，两层子页。登录流程能在手机上完成的就在手机上完成，只能扫码的显示状态 |
| 声明式视图 | 按 §4.2 的承载位置 |
| 命令 | 长按回答的菜单（`message`）；结果按 §4.4 |

手机不提供安装、升级、卸载、启停、市场、日志和诊断。

### 5.3 Mac

- 发送能力集，对应它已经实现的能力。声明式视图按位置和渲染器筛选，代码视图另查 `clients`。侧栏与文件预览按插件声明接收数据更新，视图关闭后停止订阅。
- 插件 Agent、审批共用 §5.1 的数据层。审批属于 Mac 的系统能力（通知与审批），补齐原生实现。
- 插件页按 M 类冻结：只靠服务端降级获得新内容，不新增条目种类。
- `renderer: page`、`session-view` 不补。

### 5.4 Web

- 发送能力集。
- 在插件管理页上，对开发关联的插件提供「按客户端预览」：用选定客户端的能力集请求插件页和视图，显示降级后的结果（§8.3）。

## 6. 现有插件的结果

| 插件 | 手机上可用的部分 | 作者可以做的 |
|---|---|---|
| 豆包、Cursor、antigravity | 作为 Agent 选用；Cursor 在兼容接口退役前仍走旧接口 | — |
| 定制模型源 ×5（litellm 及外部中继提供商） | 出现在模型选择里；提供商的编辑在 Web | — |
| 分享 ×2（s3 及定制静态托管） | 作为分享目标；s3 的插件页 | — |
| 头像风格、语音识别、外观 | 已可用 | — |
| IM 通道（飞书机器人、Telegram） | 状态 | — |
| 翻译 | 长按回答的菜单；辅助模型 | — |
| 飞书替身 | 审批；插件页；全屏页（视图的 `clients` 被忽略后） | — |
| 外部业务与路由调试插件（request-recorder 等） | 插件页 | — |
| Android 构建 | 插件页；任务视图（`tasks` 进项目页） | — |
| 理财 | 审批（助理事件）；插件页 | 加一个 `renderer: page` 的 `main` 视图作为手机上的工作页 |
| 研发工作台 | 插件页；工具组 | 同上 |
| 浏览器 | 工具组；插件页。实时画面是代码视图 | — |
| 工作室、画布、Trace | 汇总行（作者补上后） | 在插件页留汇总行 |

## 7. 多服务器、安全与性能

**多服务器。** 插件属于某一台服务器。Agent 目录和对象级声明（`DECLARATION_SCOPES` 为 `object`）都向这个对象所在的服务器取。全局声明向入口服务器取。

`/api/plugin-approvals` 现在的链接策略是 `deny`，经链接看不到对端的插件审批。审批是对端的工作对象（A 类），本文建议改为：

- 列表和决定都 `serve`；
- 决定由对端重新校验；
- 经链接的请求只能处理审批，不能削弱对端对插件的控制（安装、启停、配置仍然 `deny`）。

按[多服务器适配规范](../guide/multi-server.md)，审批是 A 类工作对象。

**能力集请求头的三句核对：**

- 请求头由客户端的生成常量产生，服务端每次请求只读取它，不保存，也不缓存到连接以外的地方。
- 经链接转发时，请求层要原样带上这个头，对端按发起方客户端的能力过滤。实现前要核对 `links/` 的转发会保留哪些请求头。
- 没有这个头的请求保持现有行为，所以旧客户端、内部调用和互联的旧版本服务器都不受影响。

**安全。**
- 客户端不执行插件的服务端代码。插件页的提交、命令、登录流程、审批决定都由服务端重新校验，现有校验不变。
- 手机上的密钥字段（`kind: secret`）只能填写和清除，不显示原文。
- 对外的审批不出现在锁屏快捷按钮上（§4.5）。

**性能。** 规则按[性能与资源规范](../guide/performance.md)：
- 插件目录、审批、插件页都在事件到达或页面打开时读取，不常驻轮询。
- 页面不可见时停止刷新插件页。
- 图标缓存的上限、审批列表的上限取自 `budgets.ts`。
- Android 的帧预算按 [Android 性能](../guide/android-performance.md)，新增页面不能让已有读数变差。

## 8. 给插件作者

### 8.1 文档

在 [PLUGINS.md](../PLUGINS.md) 加「多端适配」一节，内容包括：
- §3 的分层与选择顺序；
- 各端能力表（由 §4.1 的数据生成）；
- §4.2 的位置承载；
- §4.4 的降级规则；
- 一份自查清单：
  - 每个代码视图在插件页有没有汇总行；
  - 手机上需要日常使用的内容是否用了 L2；
  - 图标是否只用 `currentColor`；
  - 有没有判断客户端名字的分支。

### 8.2 manifest 校验

由 `plugin-api` 的 manifest 校验和 `check:plugins` 给出提示，不阻断加载：

- 有代码视图但没有 `page`。
- 声明式视图写了 `clients`。
- 图标不能规范化为路径（含不支持的元素或固定色值）。
- 只提供了 `sfSymbol`，没有 `svg`。

### 8.3 预览

开发关联的插件，在 Web 的插件管理里可以按 Web、Mac、Android、iPhone 的能力集预览插件页和视图。预览只模拟降级的结果，最终样子以模拟器为准。外部插件仓库的开发流程里加一步：在 Android 模拟器和 iPhone 模拟器上看一次。

## 9. 新增插件页条目种类的候选

沿用已有门槛：至少两个插件需要；手机能画；能降级成 `row`。

目前符合的候选是「时间序列」（一组数值点，画成走势线，降级为显示最新值的行）。理财、研发工作台与监控类插件都需要。不在本方案的分期内，等这些插件的手机工作页开始做时再定。

## 10. 代码视图在手机上的前提

手机目前不画代码视图。以后要做，需要同时满足：

1. 有一个插件的核心价值无法用 L1、L2 表达，而用户确实需要在手机上使用它。
2. 隔离与桥接达到 Mac 的同等程度：非持久化的 WebView、按 `network` 能力拦截网络、拒绝导航、桥接方法和请求校验与 Web 一致，并有测试覆盖。
3. 在真机上量过 WebView 的启动和内存，满足各端性能规范。

为了不把这条路堵死，本方案保留以下几点：
- 桥接协议与传输方式无关；
- `bridge.*` 是能力集的一部分；
- `PLUGIN_CLIENTS` 可以增加 `android` 和 `ios`。

## 11. 分期

| 期 | 内容 | 验收 |
|---|---|---|
| 0 文档 | §12 的文档改动与决定 | 文档与本文一致 |
| 1 契约与服务端 | 能力集与生成；服务端过滤与降级；图标路径；命令 `open` 降级；`clients` 收窄；manifest 提示；Web 与 Mac 发送能力集；Web 的按客户端预览 | 服务端测试覆盖按能力过滤、降级、无请求头时的兼容；Web 与 Mac 行为不变 |
| 2 数据层 | §5.1 全部；Android 与 iPhone 声明 `plugin-agents` | 三端编译；`client` 的已有测试通过 |
| 3 手机：Agent 与审批 | 插件 Agent 在两端完整可用；审批进入待确认、推送、详情 | 在隔离服务上开发关联一个插件 Agent 和一个发起审批的插件，在两个模拟器上新建会话、发消息、看列表和统计、处理审批 |
| 4 手机：插件列表与插件页 | 插件列表、插件页全部条目种类与子页、登录流程、`main` 全屏页 | 飞书替身、share-s3、语音识别的插件页在两个模拟器上逐项对照 Web |
| 5 手机：视图与命令 | 声明式视图按 §4.2 承载；长按回答的菜单 | 翻译、Android 构建的任务视图在两端可用 |
| 6 清理 | 手机改用通用接口后，按 [plugin-system.md](plugin-system.md) §12 退役 Cursor 兼容项、内置主题迁出为资源包 | 在旧版本客户端淘汰之后 |

第 3 期起，Android 和 iPhone 的界面可以并行开发，两边写入的目录不重叠。真机验收由用户完成。

实施状态（2026-12-08，未提交）：第 0–4 期已实现。

- 能力集在 `packages/contracts/src/plugin-capabilities.ts`，由 `gen:plugin-capabilities` 生成到 Kotlin。服务端的过滤与降级在 `apps/server/src/plugins/client-capabilities.ts`。
- 服务端在过滤之前，按完整的声明算出 `PluginDescriptor.group`，手机的插件列表按它分组。
- 共用数据层在 `apps/mobile/client`：`AgentRoster`、`PluginHub`、`PluginPageController`、`PluginApprovalStore`、`IconPathSegments`、`PluginGroups`。第 5 期要用的 `DeclarativeViewController` 和 `PluginCommandOutcome` 也已写好。
- 界面层：Android 在 `apps/mobile/shared/.../ui/plugins/` 与 `ui/agents/`，iPhone 在 `iosApp/Riffet/Features/Plugins/`、`App/PluginState.swift` 与 `Design/AgentGlyph.swift`。Web 的「按客户端预览」在 `apps/web/src/app/plugins/PluginClientPreview.tsx`。
- 验证：
  - 在隔离服务上用开发关联的测试插件和豆包插件验收，Android 用模拟器，iPhone 用模拟器；真机未验收。
  - Mac 只改了下载请求带能力集，App 没有重新编译。
- 缺口：
  - 插件页的扩展点区块只画了 Agent。
  - `agent` 条目不支持成员。
  - 插件页没有超过 12 行的筛选。
  - 登录流程不画二维码。
  - iPhone 的 `ConversationTimeline.swift` 仍按类型化的 `backendId` 取 Agent 名称（另一会话在改这个文件）。

## 12. 文档改动

第 0 期已完成，`PLUGINS.md` 的一节随第 1 期补。

- `DECISIONS.md` 追加一条：

  > 插件多端适配：一份描述，各端按能力绘制；客户端声明能力集，服务端统一过滤与降级；手机承接 L0–L2，代码视图暂不承接；管理留在 Web。
  >
  > 否决：
  > - 按客户端名单适配，因为各端版本不同步；
  > - 为每个插件写手机原生页面；
  > - 把 `plugin-agents` 并入能力集，因为它影响所有接口的解码。

- [plugin-system.md](plugin-system.md)：第 11 行和第 193 行「本阶段不承接移动端」改为指向本文。
- [PLUGIN_ARCHITECTURE.md](../PLUGIN_ARCHITECTURE.md)：位置表加手机一列；`plugin-agents` 一节写明手机也声明。
- [插件界面](system/plugins.md)：
  - §1 的选择顺序补 §3 的两条；
  - §2 的位置表加手机一列；
  - §5 的图标按 §4.3 改写；
  - §6.9 的「现状」按分期删减。
- [MOBILE.md](../MOBILE.md) 第 226 行：改为指向本文。
- [PLUGINS.md](../PLUGINS.md)：加 §8.1 的「多端适配」一节。

## 13. 已定的细节

1. 插件审批经链接改为 `serve`，只开放列表和决定（§7）。
2. 手机上的插件列表先只放在设置里。底栏和新会话页不加入口。
3. 第 3 期的 Agent 与审批同时进行。
