# iOS

本文把[基础](foundations.md)、[模式](patterns.md)、[移动端页面](mobile.md)和组件落到 iPhone 与 iPad：每条语义在 iOS 上用哪个系统控件或 `Design/` 里的组件、取什么值、哪里跟平台而与 Android 不同。数值在 `packages/contracts/src/mobile-styles.ts` 的 `MOBILE_IPHONE_DIMENSIONS`（iOS 自己的差异在 `IOS_NATIVE_OVERRIDES`）；页面怎么组织见 [移动端页面](mobile.md)，本文不重复。架构、协议与验收记录见 [iPhone 原生方案](../../IOS.md)。

每节末尾的「现状」是 2026-11-15 盘点时与规则不符的实现，迁移后删掉对应条目；页面、浮层与场景的现状记在 [移动端页面](mobile.md) §7.4。路径相对 `apps/mobile/iosApp/Riffet/`。

## 1. 分工

行为跟 [HIG](https://developer.apple.com/design/human-interface-guidelines/) 与系统控件，外观跟 Riffet 的颜色角色和 `MOBILE_IPHONE_DIMENSIONS` 的取值。

| 跟平台 | 跟共用的规范 |
|---|---|
| `TabView`、`NavigationStack`、边缘右滑返回、sheet 下拉关闭 | 颜色角色、文字角色、动效档位 |
| 系统控件：`Toggle`、`Picker`、`Menu`、`Slider`、`DatePicker`、`.searchable`、`.refreshable`、`.alert`、`.confirmationDialog`、`ContentUnavailableView` | 页面类型、行、顶栏、反馈（[移动端页面](mobile.md)） |
| 导航与控制层的 Liquid Glass（iOS 26），iOS 18 回退到系统材质 | 组件的种类、状态与无障碍名称 |
| 列表行的左右滑动操作、长按的 `contextMenu` | 选择控件的选用（[模式](patterns.md) §3，本文 §5） |
| 点击区至少 44pt | 确认、撤销、空状态的时机与文案（[文案](content.md)） |
| Dynamic Type、VoiceOver、减弱动态效果、降低透明度、增强对比度、系统触感开关 | |
| 硬件键盘、拖放、分享、文件与照片选择、相机与通知权限 | |

- **系统控件优先。** 系统有的（开关、菜单、分段、搜索、下拉刷新、弹窗、空状态、分享）直接用，颜色和字体由 `Design/` 统一设置；系统没有的（胶囊、提示条、短暂反馈、页签、头像、发送按钮）在 `Design/` 里画一份，业务代码不再画第二份。
- **只有一种外观。** iOS 不读 Android 的界面风格，尺寸取自 `packages/contracts/src/mobile-styles.ts` 的 `MOBILE_IPHONE_DIMENSIONS`。
- **材质只给浮在内容上的东西**（§2.3）。系统导航栏、Tab 栏不设自定义背景，否则盖掉 Liquid Glass 和软滚动边缘。

## 2. 基础的 iOS 写法

| 类别 | API | 规则 |
|---|---|---|
| 颜色 | `@Environment(\.palette)`（`Theme/Theme.swift`；角色由 `pnpm gen:theme` 生成到 `Theme/RiffetTheme.swift`） | 业务代码不写 `.red`、`.orange`、`.green`、`.blue`、`.secondary`、`.primary`、`Color.accentColor`、系统语义色。错误 `danger`，注意 `warning`，成功 `success`，次要文字 `fg2` / `fg3`，强调 `accent`，diff `diffAdd` / `diffDel`，图表 `chart1`–`chart8`。例外：二维码的白底、相机的黑底、应用图标的品牌色 |
| 表面 | `palette.bg`（页面）、`bgSubtle`（分组卡片）、`groupedRow`、`selected`、`press` | 列表与表单的底色由 `RiffetList` / `RiffetForm` 设好，页面不再单独设 `listRowBackground` |
| 文字 | `.riffetFont(_:)`（§2.1） | 业务代码不写 `.font(.caption)` 这类系统文字样式，也不写 `.font(.system(size:))`；系统控件（导航栏、Tab 栏、菜单、弹窗、`Picker`）的文字由系统画 |
| 尺寸、间距、圆角 | `RiffetMetrics`（§2.2） | `check:design` 按文件记 iPhone 的数字内边距、圆角、字号，只降不升 |
| 材质与阴影 | `riffetGlass(in:)`、`riffetComposerSurface()`、`riffetTopBar` | §2.3；阴影只来自生成的 `floatingShadow*`，`check:design` 拦截手写阴影 |
| 动效 | `RiffetMotion` 的 `spatial`、`effects`、`release`、`chevron`（弹簧由 Compose 的刚度换算，[基础](foundations.md) §7.2） | 不写 `.easeInOut(duration:)` 之类的数值曲线；减弱动效见 §7 |
| 按压 | `RiffetRowPressStyle`（自绘的行）、`RiffetDimPressStyle`（图标按钮、胶囊） | 系统 `List` 的行用系统高亮 |
| 图标 | SF Symbols；尺寸跟所在文字的角色，装饰性图标 `accessibilityHidden(true)`；Agent 用 `AgentMarkView` | 颜色跟随所在行的文字；实心只表示状态（[决定](../DECISIONS.md) 2026-11-12） |

### 2.0 主线程的栈

SwiftUI 在主线程上解析页面的视图类型、计算 body。iOS 的主线程栈只有 1 MB。2026-11-15 在 iOS 27 测试版的真机上，有三条原因各自把它用完，表现都是打开页面即崩：

- **类型太深**：页面第一次显示时，运行时递归解析整棵视图类型，每层泛型（`ModifiedContent`、`VStack<TupleView<…>>`、`some View` 的底层类型）压一次栈。
- **视图值太大**：Debug 包里 body 的每个中间值都占一份栈。视图存着大的值类型时，一个函数的栈帧能到几百 KB。当时 `Palette` 内联了整套主题的取值（约 7 KB），146 个视图各存一份，会话详情的一个函数用了 394 KB。
- **在 `viewWillAppear` 里同步布局**：`setTabBarHidden` 当场让 SwiftUI 渲染还没拿到环境的新页面，读 `@Environment(AppModel.self)` 时直接陷入断言。

规则：

- 设计层里用得多的修饰符返回具体类型（`ModifiedContent<Self, …>`），不返回 `some View`。
- `RiffetList`、`RiffetForm` 把内容放在类型边界后面。页面里其他的大块内容（输入框卡片、十几项的菜单、一整块工具区）用 `riffetTypeBoundary()` 断开。列表的行不用，那里会影响比较和刷新。
- 视图和环境里只存小的值。几 KB 的数据（主题取值、大的配置）放进引用类型，`Palette` 只有一个指针宽。
- UIKit 的出现回调（`viewWillAppear` 等）和 SwiftUI 的更新里，不调会当场布局的 UIKit 方法。随转场的改动用 `animate(alongsideTransition:)`，其余推到下一轮 run loop。根页和详情页用 SwiftUI 的 `toolbarVisibility` 声明系统 Tab 的可见性。
- 主线程的栈在链接时设为 8 MB（`project.yml` 的 `-stack_size`），和 macOS、模拟器一致。这只是余量：上面几条修完后，用 1 MB 的栈在真机上逐页打开过一遍，没有崩溃。

改了页面结构或设计层后，用 Debug 构建跑 `python3 apps/mobile/iosApp/scripts/stack-report.py <Riffet.app/Riffet>`，脚本列出最大的栈帧和最深的类型，超出限度（视图函数 64 KB，类型 26 层）时退出码为 1。2026-11-16 的结果：视图函数的栈帧最大 20 KB，类型最深 22 层。

**现状**（2026-11-15 迁移后）：

- 时间线的工具行、过程组、思考和活动行（`Features/Conversation/ConversationTool.swift`、`ConversationTimeline.swift`、`ConversationActivity.swift`、`ConversationRenderPlan.swift`、`ConversationComposer.swift`）还有 19 处 `.font(.system(size:))`：12 号的行图标、10 号的展开箭头、20 号的加号没有对应的文字角色，这些行的高度又被布局记忆依赖，等时间线的展开头（§6）一起收。

### 2.1 文字角色

角色在 `Design/RiffetDesign.swift` 的 `RiffetText`，字号与字重由 `pnpm gen:tokens` 从 `MOBILE_IOS_TEXT`（会话列表的行取 `MOBILE_OBJECT_ROW_TEXT`）生成，经 `@ScaledMetric` 随 Dynamic Type 缩放。

| [基础](foundations.md) §2 的角色 | `RiffetText` | 取值 | 跟随的系统文字样式 |
|---|---|---|---|
| 正文 | `body` | 16，400 | `.body` |
| 正文 · 强调（行标题） | `headline` | 16，500 | `.body` |
| 界面（胶囊、分段、按钮、分组标题、工具行） | `label` | 15，500 | `.subheadline` |
| 次要 | `caption` | 13，400 | `.footnote` |
| 会话列表的行 · 标题 | `rowTitle` | 16，400（未读 500） | `.body` |
| 会话列表的行 · 第二行 | `rowDetail` | 14，400 | `.subheadline` |
| 标题 · 导航栏 | `barTitle` | 17，600 | `.headline` |
| 代码 | `mono` | 14 | `.body` |
| 代码 · 小（工具行的命令与路径） | `monoSmall` | 13 | `.footnote` |

- 导航栏标题、弹窗标题、菜单、工具栏按钮由系统画，不另设字体。自己画的标题（会话页顶栏中间的标题按钮、面板头部）用 `barTitle`，与系统导航栏同为 600（`IOS_NATIVE_OVERRIDES.barTitleWeight`）。
- 设置首页沿用[个人封面](../DECISIONS.md)（`SettingsPhoneCover`）。已配对时显示头像、姓名和当前服务器，轻点分别打开个人资料和服务器与设备。上滑时封面随列表收起，进度超过 0.65 后，顶栏的「设置」和搜索键左侧的小头像淡入。搜索时隐藏封面，未配对时直接显示标题。
- 标签根页（会话）、压栈页、团队和助理都用行内标题（`toolbarTitleDisplayMode(.inline)`），居中，标题上方不留空带（[决定](../DECISIONS.md) 2026-12-10「手机会话列表补回顶栏材质……」）；会话页的标题在 principal 位里自己画，靠左；新会话页没有标题。标题的字号由系统画，不按 20 / 26 改写。会话列表的搜索框由系统放在顶栏下面，静止时露出、随列表上滑收起（`riffetSearchable(…, folded: false)`）；`RiffetSearchable` 在其他行内标题页把它先折起（[移动端页面](mobile.md) §4 的下拉露出在 iOS 上的写法）。会话列表从上到下的间距由小到大：顶栏到搜索框约 13，搜索框到胶囊约 20，胶囊到第一个分组标题约 25；标题、搜索框、胶囊、分组标题和行首标志都起于 `pageInset`。
- 会变化的数字用 `.monospacedDigit()`。
- iPhone 没有自己的「文字大小」设置，跟系统 Dynamic Type。辅助功能字号（`dynamicTypeSize.isAccessibilitySize`）下：一行放不下的胶囊和分段改成菜单，行标题可以折行，装文字的容器不写死高度。
- 终端是字形网格，字号固定，不跟 Dynamic Type。

### 2.2 尺寸

| [基础](foundations.md) §4 | iOS | 字段 |
|---|---|---|
| 点击区 44 | 图形小于 44 时外面套一层 `frame(minWidth:minHeight:)` | `hitTarget` |
| 设置行 52 | `RiffetForm` / `RiffetList` 的 `defaultMinListRowHeight`；行不自己写高度，随 Dynamic Type 长高 | `settingsRowHeight`（生成） |
| 行首图标槽 22 | `SettingsIcon` 和 `SettingsGlyphTile`，随 Dynamic Type 放大 | `RiffetSidePanes.barMark` |
| 会话行 64，行首标志 28（不带圆底，任务状态角标 18 在右下角，运行中一圈 36、描边 2 的弧围着整个标志转，转的同时伸缩（`TurningArc(breathing:)`）），文字起于 56 | 会话列表（与 Android 同一结构，[决定](../DECISIONS.md) 2026-12-05「手机会话列表」）；其余对象行 68、头像 44 | `sessionRowHeight`、`SessionMark.size`；`rowMinHeight`、`avatar` |
| 胶囊可见 34，点击区 44 | `RiffetChipBar`、`RiffetMenuChip` | `chipHeight` |
| 发送按钮可见 36，点击区 44 | `RiffetSendButton` | `sendButton`（生成） |
| 分组圆角 16，输入框圆角 24 | 比 ios 风格（12、14）圆：Liquid Glass 的形状与屏幕圆角同心。各版本的分组卡片都是 16：iOS 26 的系统列表把卡片的首末行圆成 26，一行的卡片成了胶囊，`RiffetList` / `RiffetForm` 用 `riffetCardCorners()` 把列表格子的 `cornerConfiguration` 改回 16；分组行的按下底色用同一个圆角。胶囊、搜索框和圆形图标按钮不受影响 | `groupRadius`、`composerRadius`（生成，`IOS_NATIVE_OVERRIDES`） |
| 阅读列 760 | 宽窗口里会话正文和输入框限宽居中 | `readingWidth` |
| 代码块最高 448，工具的命令与输出最高 288 | 块内上下左右滚动，长行不折行；同时不超过可见高度的 65%（[移动端页面](mobile.md) §9.1）。文件页的代码不限高，随页面滚动，只横向滚动 | `codeBlockMaxHeight`、`codeOutputMaxHeight` |
| 导航栏、Tab 栏、分段控件、开关、滑块 | 系统尺寸，不改 | — |

- 时间线里连续的无框工具行、过程组、思考是例外：可见行高 `32pt`，行间距 `0`，与 Android 相同；整行可点。任何带底色或描边的卡片行相邻间隔强制 `6–8pt`，不得 `0` 贴边。`44pt` 只约束触摸热区，不得直接写进提示条操作钮、Diff 顶栏或收起态停靠卡的可见高度把容器撑胖（[移动端页面](mobile.md) §1.2）；同时独立小图标按钮（如预览切换、Diff 复制/下载）必须通过外扩热区补足 `44pt`。
- `groupInset`、`controlRadius`、`rowRadius`、`selectionRadius`、`menuRadius`、`iconSlot`、`iconTileRadius` 由 ios 风格生成（`pnpm gen:tokens`）；`chipInset`、`floatingGap` 是 iOS 自有的。缺的档位不在调用处写数字：ios 风格有的加进 `gen-design-tokens.ts` 生成，没有的补进 `mobile-styles.ts` 或写成 iOS 自有字段。

**现状**：

- `check:design` 记下的 iPhone 存量（2026-11-15 迁移后）：内边距 29 个文件 134 处，圆角 15 个文件 33 处，字号 6 个文件 20 处。
- 卡片圆角仍有几种写死的值：配对二维码、主题与界面风格的预览、会话页里的代码块与表格。

### 2.3 材质

| 层 | 写法 |
|---|---|
| Tab 栏、工具栏按钮 | 工具栏按钮使用系统控件。iPhone 的 `RiffetHomeDock` 用一块系统玻璃，导航高 64 pt，图标 23 pt，热区高 52 pt，上下各留 6 pt。导航行居中，最宽 372 pt，选中胶囊最宽 82 pt。四个根页共用选中位置。图标和玻璃随页面一起进出，转场时始终在详情页下方。轻点时胶囊滑向目标，按住拖动时跟手，松手才切页。轻点和拖动切换都不振动。移出底栏松手取消。减弱动效时取消弹性位移。左右留 `pageInset`，底部留 `floatingGap`。列表可在玻璃背后滚动，末行能滚到底栏上方。系统提供竖栏时，四个入口在系统工具栏内各用一颗直径 48 pt 的玻璃圆钮，相隔 8 pt。选中项的图标与玻璃用主题色，角标和底栏共用 |
| 会话、会话列表、团队、设置的顶栏 | 系统导航栏，不设 `toolbarBackground`。iOS 26 由 Liquid Glass 和系统的滚动边缘效果（默认的柔和样式）处理正文滚过顶栏的部分；iOS 18 用系统默认外观。系统栏放不下的自绘顶栏（平板会话页的顶栏、平板设置的分类栏）用 `riffetTopBar`：iOS 26 交给 `safeAreaBar`，由系统给出同样的滚动边缘效果；iOS 18 在内容滚到下面时铺系统的 `.bar` 材质 |
| 会话页输入框、回到最新、查找条 | 浮动按钮使用 `riffetGlass(in:)`。iPhone 阅读栏的按钮组和展开的输入框使用实底与轻阴影，只覆盖控件本身，正文从四周滚过。团队输入区与标签共用一块玻璃。iPad 编辑器保留系统玻璃 |
| 新会话页的输入框 | iPhone 的输入框和底栏共用 `RiffetHomeDock` 的系统玻璃。编辑时收起导航行。竖栏模式下输入框独立显示。iPad 使用原有居中卡片 |
| 面板与 sheet：会话详情、成员详情、选择面板 | 系统 sheet 的材质（iOS 26 的 Liquid Glass，iOS 18 的系统默认），不印主题纸面、不铺页面色；卡片在玻璃上用 `paneCard`（浅色是卡片灰，深色是文字色 8%）。设置首页的封面是页面，不在此列（[决定](../DECISIONS.md) 2026-12-09「iOS 面板不印主题纸面」） |
| 短暂反馈（`RiffetToastCenter`） | `toast` 实底胶囊，与 Web 相同：玻璃上的一句话在花哨的背景上读不清 |
| 内容：消息、代码块、卡片、列表行 | 实底，不加玻璃 |

顶栏下面不自己铺材质，也不隐藏系统的滚动边缘效果；确有理由的页面才改用 `.hard` 样式。`riffetHideTopScrollEdge` 只给上面没有栏的滚动区（平板侧栏的会话列表、服务器与成员的锚定弹层）。平板设置的封面在静止时延伸到分类栏后面；右栏有自己的 `NavigationStack`，外面不再套一层，链接在右栏里压栈；右栏根页隐藏系统栏，标题画在 `riffetTopBar` 里，与分类栏的栏对齐。成员色不染 iOS 的顶栏（Android 见 [移动端页面](mobile.md) §1.1「成员色」）：系统栏的玻璃和滚动边缘效果按内容取色，再叠一层染色会盖掉它们。

侧栏和选择行的按下底色沿用选中态的圆角与内缩。分组列表的按下底色裁在卡片内，自绘卡片用同一个圆角裁切内容。图标按钮用变暗反馈。满宽列表可以使用矩形底色。

- 不画仿 Liquid Glass。iOS 18 回退到 `regularMaterial` 加生成的悬浮阴影（`riffetFloatingShadow()`，唯一的投影）。
- 降低透明度时系统材质自己变实；自绘的遮罩同样用系统材质，不用手调的半透明色。

## 3. 页面与导航

二级页面、浮层和面板的内容怎么组织，见 [移动端页面](mobile.md)；本节只讲 iOS 的导航结构和页面骨架。

### 3.1 结构

| 区域 | iOS | 来源 |
|---|---|---|
| 手机 Tab 栏 | 新会话、团队、会话、设置四个目的地，只显示线形图标，保留无障碍名称。团队和会话分别在图标右上方显示待处理数。系统 `TabView` 持有选中值，每个标签有独立的 `NavigationStack`，配对前后使用相同的导航行。会话列表左上角打开收件箱，右侧只放更多。新会话从底栏进入。筛选到具体项目时，更多菜单里有「在此项目新建」 | `Features/Home/HomeView.swift` |
| 页面栈 | Git、文件、终端和设置的下级页面压栈打开。手机会话、会话内钻取的关联会话（`agent_call`、详情「调用」、协作步骤、会话引用）与子 Agent 一律按 [移动端页面](mobile.md) §1.3 压入当前 Tab 的 `NavigationStack`，压栈后收起 Tab 栏，返回逐层退回发起方；目标已在栈内时应弹回既有帧防环路，被删会话仅剪枝对应帧 | `navigationDestination`、`HomeView.swift`（`sessionNavigator`） |
| 平板窗口 | 按窗口宽度排栏，四个目的地进左栏。会话详情可在右栏常驻或浮层显示。栏间省去分隔线，正文和输入区居中限宽。侧栏和窗口变化按 [移动端页面](mobile.md) §9.10 | `NavigationSplitView` 或自排分栏，尺寸取 `MOBILE_ADAPTIVE` |
| 手机会话详情 | 由顶栏右侧 `ellipsis`或点击会话标题打开的系统 sheet（`.medium` / `.large`），内容按 [移动端页面](mobile.md) §2.7（含运行时扩展操作分区、绿红产出统计与已归档快捷恢复），会话级 `⋯` 菜单统一收口在详情页顶栏右侧；面板卡片行统一走 `Design/RiffetPane.swift` 的 `RiffetPaneRow` / `RiffetPaneMoreRow`（固定 `22pt` 前导图标槽、`16pt` 行边距、右侧 `fg4` 箭头） | `Features/Conversation/ConversationDetails.swift`、`ConversationView.swift`、`Design/RiffetPane.swift` |

- 返回：系统返回按钮与边缘右滑，不隐藏返回按钮。会被未保存改动拦住的编辑页是 sheet，不在压栈页里拦返回（§3.2）。
- 滑动：列表行的 `swipeActions` 是 iOS 的约定，可以用（Android 不用）。每个滑动操作在长按菜单或详情页里也有，滑动只是捷径；危险操作 `allowsFullSwipe: false`，能撤销的除外。
- 转场用系统的压栈和 sheet。窗口尺寸触发的布局切换不加动画。
- 平板设置用 `.sheet`，较窄窗口全屏。平板快捷键用 `.keyboardShortcut` 和 `.commands`。新增界面字符串用 `bundle: .riffet`。
- 团队页上次选中的成员仍是入口。左上角叠放当前成员与排序首位其他成员的头像（至多叠 1 个，宽约 51pt），点叠放头像切换成员，点带下拉标记的标题切换话题。其他成员有待办时叠放头像左下角显示提示点。切换等系统面板关闭后生效。
- 新会话的草稿由当前服务器的 `DraftStore` 管理。选过项目后，项目之间分别保留文字、附件和选项。无项目草稿按服务器区分。创建结果待确认时保持原目标。
- 会话列表在同一页分别显示标题和本机消息，沿用当前服务器、项目、标签和状态范围。打开消息定位到对应序号，返回保留查询。状态筛选用菜单，待处理分组包含等待确认和未读失败。长按会话时用 `SessionRowPreview` 预览标题、Agent、项目和时间。
- 会话和插件审批把服务器来源放在第二行末尾，最多占这一行的一半。只有一台对端时用 `link`，多台时显示别名。离线用 `icloud.slash`，保留多台时的别名。单行侧栏只放图标。长按会话、打开审批详情或使用 VoiceOver 能读到完整服务器名。
- 会话详情没有草稿时从回复按钮开始。点回复或引用进入编辑。轻点正文、长按选字、拖动转录时，空输入框回到阅读态。文字、附件或引用让输入框保持可见，键盘单独收放。选模型、录音、上传和定时发送期间保留操作区。发送回执只清理提交时的草稿。
- 团队根页保留输入行和四个标签。审批和提问留在正文卡片里，滚出屏幕后也不在输入行追加入口。滚动、选字、展开工具、切换成员或话题都不收起导航。和新会话一样，编辑或免提录音时暂时收起标签，结束后原位恢复。对话输入区的模型名用 `fg2`，警告和上下文用量单独着色。
- 工具调用内的 Diff 顶栏高 28，短文件名可打开文件，同名时显示路径。单个文件与上方工具行的增删数相同时只显示一次。复制路径与下载在文件菜单内。
- 压栈会话详情的 `RiffetReadingBar` 左侧是目录，右侧是回复，不放停止按钮（避免与回复紧邻误触；停止留在展开后的输入框发送键位及长按菜单中）。审批或提问操作区离屏后，查看入口从回复图标左侧展开，图标的点击区固定。点击只定位到卡片。减少动态效果时直接定位。
- 会话详情保留文件产出和变更入口。权限卡片同时列出可确认的项目和服务器。

### 3.2 页面骨架

[移动端页面](mobile.md) §2 的页面类型在 iOS 上的写法：

| 页面类型 | 容器 | 顶栏 |
|---|---|---|
| 目录页 | `RiffetList`。范围条和筛选条是列表的第一行（`SettingsChipRow` 里放 `RiffetMenuChip`、`RiffetChipBar`），不进卡片 | `.riffetSearchable`（默认收起，下拉露出；只写 `.navigationBarDrawer(displayMode: .automatic)` 时，第一次布局后是收是开不一定）；`.primaryAction` 放添加（`+`，几种添加方式时是 `Menu`）；低频工具收进 ⋯ `Menu`；`.refreshable` |
| 详情页 | `RiffetForm`。头部是第一个 Section，`listRowBackground(.clear)`：图标、名称、类型 · 范围 | 进行中时顶栏放 `ProgressView()`，页面禁用 |
| 编辑页、新建页 | `RiffetEditPage`（`Design/RiffetPages.swift`）放在 sheet 里：自带 `NavigationStack`、`RiffetForm`、两侧按钮和未保存保护；字段用 `RiffetField`（§6） | `.cancellationAction` 是「取消」，`.confirmationAction` 是保存的动词（「保存」「创建」「安装」），没有改动时不可用；保存中按钮换成转圈，宽度不变 |
| 设置分类页 | `RiffetForm`，行只有四种（§3.3） | — |
| 选择面板 | 复用 `RiffetPickerSheet` 内容，手机用 `.medium` / `.large` sheet，平板用锚定控件的 `.popover`。当前值行尾用 `accent` 勾，选择后关闭，超过 8 项加搜索。设置入口用 `RiffetPickerRow`，8 项以内且没有说明行时用 `Picker(.menu)`。范围条用 `RiffetChipButton` | 不放「完成」 |
| 弹窗 | `.confirmationDialog` 或 `.alert`（§4.2） | — |
| 面板 | 会话详情的 sheet（§3.1）：`RiffetPaneActionBar`（二到四格，图标在上、一个词在下）、`RiffetSectionTitle(_:figure:)`（标题右侧写数量）、`RiffetValueRow`（事实，等宽的截断开头，长按复制） | 中间是 `RiffetBarTitle(title:status:)`，标题下一行状态 |

- **一页一个滚动区。** `List` 里不再套纵向 `ScrollView`。
- **一种页面一种容器。** `RiffetForm` 给有字段、开关、选择的页面，`RiffetList` 给对象目录；两者底色、行高相同。不用裸 `Form`、`List`。
- **未保存保护**：编辑页有改动时 `.interactiveDismissDisabled(true)`；点取消先弹 `.confirmationDialog`「放弃未保存的修改？」，答案只有「放弃」（destructive）和「继续编辑」。下拉关闭被拦下时同样弹这个确认：SwiftUI 没有对应的 API，由 `Design/` 里的修饰符经 UIKit 的 `presentationControllerDidAttemptToDismiss` 实现，各页不自己写。
- **左上角是「取消」。** 「完成」只给没有取消语义的 sheet（只读的、改动即时生效的，如任务选项）。
- 只有一个字段的编辑页，键盘的完成键（`.submitLabel(.done)`）同样保存；不靠失焦保存。

**现状**：Git 的四个视图、文件、项目选择、导入终端会话、工具选择仍用裸 `List` / `Form`（颜色和文字已换成角色），没有用 `RiffetList` / `RiffetForm`。会话列表和转录是连续的内容列表，不算在内。

### 3.3 设置

- iPhone 将服务器与设备、团队、收件箱和服务状态放在「工作环境」组，外观和通用设置紧随其后。iPad 保留原有分类。
- 行只有四种（[移动端页面](mobile.md) §2.4）：

| 行 | iOS |
|---|---|
| 导航行 | `NavigationLink(value:)` 加 `SettingsRowLabel(title:symbol:value:)`，箭头由系统画，不手画 `chevron.right` |
| 开关行 | `Toggle` |
| 选择行 | 行尾是当前值和上下箭头（`chevron.up.chevron.down`，[移动端页面](mobile.md) §2.4），与进下一页的 › 区分。8 个以内、不需要搜索和说明行：`Picker` 的 `.menu` 样式，箭头由系统画；更多、或选项要说明行：打开选择面板，上下箭头由 `RiffetPickerRow` 画在值后面，字号与 `fg4` 同手画的 ›。`RiffetPickerRow` 按这条自己选，调用处不判断 |
| 操作行 | `RiffetActionRow`，标题是 `accent` 色的动词，进行中行尾转圈；删除类 `destructive: true`，单独一个 Section 放在最底下 |

- 详情页和面板里的只读事实用 `LabeledContent`：标签在左，值在右（`fg3`）；路径、分支用等宽并截断开头，长按可复制。
- 分组标题是 `caption`、中等字重、`fg3`，不转大写（`RiffetSectionHeader` 的字样）；页面只有一组同类内容时 Section 不写标题。说明写在 Section 的 footer，只写推断不出的。
- 行图标用 `SettingsIcon`，只画 `fg2` 符号，同一组要么都有要么都没有。设置首页按分组铺底色，组内的行靠留白区分。
- 「Agent」与「模型提供商」是 Agent 的目录（`Features/Management/NativeAgentDirectory.swift`）：一行一个 Agent，标志放在 `SettingsGlyphTile` 里，压栈进该 Agent 的页（`NativeProvidersView`，标题是 Agent 名），不用 `RiffetViewTabs`。


## 4. 浮层

### 4.1 选哪一种

| 需要（[模式](patterns.md) §2.1） | iOS |
|---|---|
| 只有图标的按钮的名称 | `Button(_:systemImage:)` 配 `.labelStyle(.iconOnly)`，或 `accessibilityLabel`；不画提示气泡 |
| 对一项内容执行操作 | 长按 `contextMenu`，或 ⋯ `Menu` |
| 在一组值里选一个 | 8 个以内、不需要搜索和说明行：`Menu` / `Picker(.menu)`；更多、要搜索或预览：选择面板 |
| 在一处连选几个相关的值（模型和它的参数、新会话的 Agent） | 带固定栏的选择面板 `riffetPanelSheet`（§4.3） |
| 集中处理、有提交和取消的任务 | 编辑页（§3.2） |
| 确认一次操作 | `.confirmationDialog`；要一两个字段，或不是由某个按钮直接引起时用 `.alert`（§4.2） |
| 报告一次操作的结果 | `RiffetToastCenter`（§4.4） |
| 一个持续存在的状态 | `RiffetNotice`（§4.4） |
| 列表或页面没有内容 | `ContentUnavailableView`（§4.4） |
| 分享、预览文件、选照片和文件 | 系统的分享面板（`Platform/FilePresentation.swift` 的 `NativeShareSheet`）、QuickLook、`PhotosPicker`、`fileImporter` |

### 4.2 弹窗

- **确认用 `.confirmationDialog`**（iPhone 上从底部升起，iPad 上指向触发的控件）：`titleVisibility: .visible`；标题写动作和对象（「删除会话「x」？」「结束进程 1234？」）；`message` 只写推断不出的后果（不可恢复、连带删除什么）；确认按钮就是那个动词，危险时 `role: .destructive`；取消由系统加。
- **`.alert`** 用于要一两个字段（重命名、新分支名），或与当前操作无直接关系的打断（继续发送排队的消息）。标题同样写动作和对象，确认按钮写动词，取消 `role: .cancel`。
- **不用弹窗报告错误。** 只有一个「好」的错误弹窗，改为 `RiffetToastCenter`（操作失败）或就地的 `RiffetNotice`（加载失败、持续的状态）。
- 超过两个字段、需要滚动或有分组的内容，用编辑页。
- 拒绝一次审批不删除任何东西，不用 `.destructive`（[iPhone 原生方案](../../IOS.md) §3「审批」）。


### 4.3 菜单与 sheet

选值和操作按轻重分三档，从最轻的选起（[设计决定](../DECISIONS.md) 2026-11-24）：

| 档 | 用于 | 写法 |
|---|---|---|
| 原地菜单 | 操作；8 个以内、不需要搜索和说明行的值 | 系统 `Menu`、`Picker(.menu)`、`RiffetMenuChip` |
| sheet | 要搜索的长列表、要预览的值、几个相关的值一起选、几行的说明 | `RiffetPickerSheet`；带固定栏的 `riffetPanelSheet`；几行内容用 `RiffetFittedSheet` |
| 整页 | 多字段的表单、往下钻的对象 | 编辑页（§3.2）、压栈 |

- **菜单**只用系统 `Menu`。当前值用 `Picker` 放进 `Menu`，由系统画勾；危险项 `role: .destructive`，放在最后，前面用 `Divider` 隔开。胶囊打开的菜单用 `RiffetMenuChip`。只有一项的菜单改成那一项的按钮。
- **菜单的第一层不超过 8 行**（`RiffetMenuLimit.rows`）。最常用的两三个去处放在最上面的 `ControlGroup`（一排图标，图标在上、一个词在下，和面板的操作条同一节奏）；低频的收进末尾的「更多」子菜单；插件项超过两个时收进「插件」子菜单。状态的补救（重启并应用等）是页面提示条的操作，不进 ⋯ 菜单，菜单不随状态变长；手机与服务器的连接例外，它的「重试」在顶栏连接图标自己的菜单里（[移动端](mobile.md) §9.8）。会话页 ⋯ 是范例：查找 · 会话目录 · 终端一排，文件、变更、插件，重命名、置顶、更多，归档、删除。
- **带固定栏的选择面板**（`riffetPanelSheet`，`Design/RiffetPages.swift`）：几个相关的值一起选。从底部升起，默认占屏幕 62%（`RiffetPanelMetrics.fraction`），可拉到全高，滚动列表不改变面板高度；辅助功能字号下只给全高。面板自带 `NavigationStack`，根页用行内标题（新会话的模型面板能换 Agent，写「Agent 与模型」；会话里只换模型，写「模型」），和压栈进去的下一级共用同一条导航栏，进出时标题原地换字、不跳；不显示拖动条，面板照样能拖。面板底是系统的玻璃 sheet，不铺页面色：列表的分组卡片之间、上下两条固定栏都透出玻璃；栏和列表在一个 `VStack` 里上下排开，列表只在两栏之间滚动、不滚进栏下（透明的栏下面滚过列表行，文字叠在胶囊后面，真机上被否；系统的柔和滚动边缘盖不住）；iOS 18 没有玻璃 sheet，栏用页面色加 1px 线。按下时玻璃整块泛亮是系统行为，不去掉。决定列表内容的范围（Agent、提供商）是顶部固定的 `RiffetPanelBar(edge: .top)`，每个范围一排 `RiffetChipBar`，选中的胶囊居中可见，换了一组胶囊从头排起；动作是底部固定的 `RiffetPanelBar(edge: .bottom)`：参数胶囊在左、放不下时横向滚动，进下一级的「更多设置」是行尾的图标按钮，前面一条 1px 竖线隔开，不被胶囊挤走；中间的 `RiffetList` 只列当前范围的值，行高取点按目标（`RiffetList(rowHeight: RiffetMetrics.hitTarget)`），打开时停在当前值。面板是从小长到全尺寸的，途中设的滚动位置按旧尺寸算，所以「停在当前值」和「选中的胶囊居中」都等尺寸稳定后再做（`onSettledSize`），用户自己滚过就不再动；值还在读取时放 6 行骨架占住位置，不换成转圈，也不先显示上一个范围的值。换范围、骨架换成列表、额度行出现都原地替换，不加布局动画，滚到当前值和选中胶囊也不带动画：换 Agent 时这几步接连发生，每步都弹一下，整块面板看起来在抖（真机上被否）；稳定靠三件事：Agent 行保留当前项和可切换项，选择立即更新高亮，只有多个提供商时才显示提供商一排；读过的模型列表和额度存在本机（`ModelCatalogStore`、`ModelUsageStore`，上限 `MODEL_PICKER_BUDGET`），命中内存时同一帧画出，首次从本机读取和后续刷新都在后台进行，等待时用骨架占位；勾选的模型和输入框胶囊同一套解析（草稿、记住的选择、目录默认值依次取），不按缓存里的目录默认值先勾一个再跳。选一个值就关；开关类的参数就地改、不关。放不下的设置在面板里压栈打开，返回回到列表，不关掉面板再开第二个 sheet。不放「完成」。范例是输入框的模型胶囊（`Features/Home/ModelPanel.swift`）。这套底部 sheet 用于手机。平板的选择面板、服务器切换和成员切换用锚定控件的 `.popover`，尺寸和窗口变化规则见 [移动端页面](mobile.md) §9.10。
- **sheet**：选择面板 `.medium` / `.large`，编辑页 `.large`；只有几行内容的（在终端恢复）用 `RiffetFittedSheet`，高度等于内容，仍可拉到全高；辅助功能字号下只给 `.large`。sheet 需要标题栏就套 `NavigationStack`，不手画标题行。只有一个字段的修改用带输入框的 `.alert`（§4.2），不开编辑页。
- 同一时刻只开一个 sheet；sheet 上最多再叠一层（编辑页上的选择面板）。


### 4.4 反馈

iOS 没有系统的 Snackbar 和提示条，这两个在 `Design/` 里画；空状态、加载、骨架用系统的。

- **短暂反馈**（`RiffetToastCenter.shared.show(_:kind:actionTitle:action:)`，`Design/RiffetFeedback.swift`）：报告一次操作的结果。一句话，`toast` 底色的胶囊、白字，成功和失败的图标分别是 `toastSuccess`、`toastDanger`；从底部升起，停在 Tab 栏上方，会话页里停在输入框上方（页面用 `riffetToastClearance(_:)` 报告输入框高度）；整个应用一个队列，每个 Tab 的栈挂一个 `riffetToastHost()`；4 秒，带一个操作（「撤销」「重试」）时 6 秒，点一下即收起；出现时发 VoiceOver 公告。操作失败用 `.error(_:)`。
- **`RiffetNotice`**（`Design/RiffetFeedback.swift`）：页面或对象上的一件事（[移动端页面](mobile.md) §1.2、§5）：种类图标（信息、成功、警告、错误；图标着色，文字仍是 `fg`）、可选标题、一句话、最多一个主操作；会话阻塞的多条出路在同一条提示里排列。短句配单个短操作默认同行左右排布（视觉高 `40–48pt`），文案溢出或多操作时才折行（按钮视觉高 `28–32pt`，靠外扩热区满足 `44pt`，总高 ≤ `76pt`），并提供展开或底部面板消费完整说明与全部操作。列表里是独立的一个 Section（`RiffetNotice.section(_:_:)`），其他地方 `boxed: true` 自带卡片；整页（含顶部浮层与输入框上方浮层合算）同时严格最多一条，取最严重的，且不与详情面板重复。
- **空状态**：`ContentUnavailableView`，图标 `fg3`，标题一句话，下一步放在 `actions` 里。搜索无结果用系统的 `ContentUnavailableView.search(text:)`，它自带放大镜和固定文案，iOS 上以系统为准（与 [移动端页面](mobile.md) §5「不放图标」不同）。
- **加载**：整页是居中的 `ProgressView()`，不带文字；一行、一个值在原处用 `.controlSize(.small)`；操作进行中放在顶栏。
- **骨架**：用真实的行结构配占位内容，加 `.redacted(reason: .placeholder)`，尺寸与真实内容一致；明暗变化在减弱动效时停下。
- **下拉刷新**：目录页都有 `.refreshable`，离线时立即结束。
- 「已恢复」是 `RiffetNotice` 的成功种类，短暂显示后消失。

**现状**：

- 统计页各节没有数据时仍是一行小字（`Features/Management/NativeStatsView.swift`），没有用 `ContentUnavailableView`：一节一个空状态太重。
- 任务选项保存中的「正在保存配置…」带文字（`Features/Home/TaskOptions.swift`）。
- 没有骨架。

## 5. 选择控件

选用规则与 [模式](patterns.md) §3 相同，iOS 的对应如下：

| Web | iOS | 规则 |
|---|---|---|
| `Segmented` | `Picker` 加 `.pickerStyle(.segmented)` | 二到三个短选项：一个值（浅色、深色、跟随系统）、一个筛选（当前分支 / 全部），或两个视图（预览 / 源码，[移动端页面](mobile.md) §9.3） |
| `UnderlineTabs` | `RiffetViewTabs` | 四个以上的视图，或标签放不下（Git 的变更、历史、检查点、工作树）：顶栏下一行可横滚的文字页签，选中是 `fg` 加[从中心展开的下划线](components/navigation.md#选中线动效)，其余 `fg2`，标签永远完整 |
| `Select` | 选择面板；8 个以内、不需要搜索和说明行用 `Picker(.menu)` / `Menu` | 当前值行尾 `accent` 勾 |
| `Switch` | `Toggle`，`tint` 为 `accent` | |
| `RadioGroup` | 行尾的勾（`SettingsCheckRow`） | 不画单选圆点 |
| `Checkbox` | 多选列表：行首的 `checkmark.circle.fill` / `circle`，与系统编辑模式的多选一致；表单里的单个布尔值用 `Toggle` | iOS 没有方框勾选，不画 |
| `Slider` | `Slider` | |
| 胶囊 | `RiffetChipBar`（筛选）、`RiffetMenuChip`（打开菜单）、`RiffetChipButton`（打开选择面板）、`RiffetToggleChip`（开关） | 同高、同圆角、同字号（[移动端页面](mobile.md) §1.1） |
| 日期 | `DatePicker`，`.compact` | |

- 改动即时生效的选择不配保存按钮；属于表单的随表单保存。
- 选中只用一种标记：列表里只打勾、不填充；胶囊和分段只填充、不加勾；缩略图卡片（主题、应用图标）用 `accent` 描边。

**现状**：

- 自画的胶囊：附件与待发送胶囊（`NewTaskView.swift`、`ConversationComposer.swift`，带移除按钮，设计层没有对应的部件）、文件与会话引用胶囊（`ConversationTimeline.swift`）、Git 引用胶囊（`ProjectHistoryView.swift`）。

## 6. 组件对照

| Web（`components/ui/`） | Android（`ui/design/` 等） | iOS（`Design/` 或系统） | 现状 |
|---|---|---|---|
| `Button` `primary` / `secondary` / `danger` | `RiffetButton` | `.borderedProminent`（一屏最多一个）、`.bordered`、`role: .destructive`；列表里用操作行，不放按钮 |  |
| `Button` `ghost` / `quiet` / `link` | `RiffetTextButton`、`RiffetInlineAction` | `.borderless` 文字按钮，`accent` | |
| 图标按钮 | `RiffetIconButton` | `Button(_:systemImage:)` 加 `.labelStyle(.iconOnly)`、`RiffetDimPressStyle`，点击区 44 | |
| 胶囊 | `ChipRow`、`ChipButton`、`ToggleChip` | `RiffetChipBar`、`RiffetMenuChip`、`RiffetToggleChip`（`Design/RiffetControls.swift`） | 见 §5 |
| `Input` / `Textarea` / `Field` | `RiffetTextField`、`GroupField` | `TextField`、`TextEditor`；表单里用 `RiffetField`（`Design/RiffetGroups.swift`）：分组卡片里一行，不画边框；几个字段时标签在字段内、文字上方（`caption`、`fg3`），只有一个字段时不写标签；占位符 `fg3`；路径、命令用 `mono: true` |  |
| `SearchField` | `RiffetSearchField` | 页面里 `.riffetSearchable`；选择面板里 `.searchable(placement: .navigationBarDrawer(displayMode: .always))` | |
| `Switch` · `Checkbox` · `Slider` · `Segmented` | 见 Android §5 | 见 §5 | |
| `ListRow` · `SettingsGroup` / `SettingsRow` | `GroupRow` · `Group` | `RiffetList` / `RiffetForm` 的行：`SettingsRowLabel`、`SettingsCheckRow`、`LabeledContent` |  |
| `CopyButton` | `CopyTextButton` | `RiffetCopyButton`（`Design/RiffetFeedback.swift`）：复制后图标换成勾，`sensoryFeedback(.success)`；并排的两个用 `symbol` 区分 | 在终端恢复的命令行另有一个：复制前要先让 Riffet 交出会话，`RiffetCopyButton` 没有复制前的钩子 |
| `Skeleton` | `SkeletonBlock`、`SkeletonRows` | `.redacted(reason: .placeholder)` | 没有用 |
| `Spinner` · `Progress` | `RiffetProgressIndicator` | `ProgressView` | 带文字的整页转圈见 §4.4 |
| `Tip` | 无 | 无，用无障碍名称 | |
| `toast` | `RiffetSnackbar` | `RiffetToastCenter`（`Design/RiffetFeedback.swift`） |  |
| `Notice` | `Notice` | `RiffetNotice`（`Design/RiffetFeedback.swift`） | 见 §4.4 |
| `EmptyState` | `EmptyState` | `ContentUnavailableView` | 空状态见 §4.4 |
| `Dialog` · `confirmDialog` · `promptDialog` | `ConfirmDialog`、`AlertDialog` | `.confirmationDialog`、`.alert`（§4.2） | |
| `UnderlineTabs` | `ViewTabs` | `RiffetViewTabs`（`Design/RiffetControls.swift`） |  |
| `RadioGroup` | `OptionRow`、`SelectionMark` | 行尾勾 |  |
| `Avatar` | `OwnerAvatar`、`AgentAvatar` | `OwnerAvatarView`、`AgentAvatar` | `OwnerAvatarView` 在 `Platform/OwnerAvatar.swift`，移进 `Design/` |
| `Badge` | 不用 | 不用；Tab 栏的待处理数用系统 `.badge` | |
| `Collapse` | 无 | 表单里的「高级」用 `DisclosureGroup`；时间线的可展开行共用一个展开头（待建） | 6 份几乎一样的「图标、文字、旋转箭头」：`ConversationTool.swift`、`ConversationRenderPlan.swift`、`ConversationTimeline.swift` 4 处、`ConversationActivity.swift` |
| `DropdownMenu` | `RiffetDropdownMenu` | `Menu` | |
| `Popover` | 平板的锚定弹层 | 平板用 `.popover` | 见 §4.3 和 [移动端页面](mobile.md) §9.10 |
| `StatusDot` · `StatusPill` | `StatusDot` | `RiffetStatusDot`（`Design/RiffetFeedback.swift`）；会话的运行状态画在 `AgentAvatar` 上 |  |
| 代码块 · diff（[界面](surfaces.md) §1.5） | `timeline/DiffBlock.kt`、`timeline/TimelinePrimitives.kt` | `ConversationCode`、`ConversationToolDiff` | Inspector 另有 `UnifiedDiffView`、`PatchDiffView` 两套 diff（颜色已用 diff 角色） |
| Git 状态字母 | `git/GitPanel.kt` | `GitFileLabel`（`Features/Inspector/ProjectHistoryView.swift`），`monoSmall`、固定宽度，颜色是 `diffAddMarker`、`diffDelMarker`、`accent`、`warning` |  |
| 分隔线 | `hairline` | 系统 `List` 的分隔线；自绘处用 `Divider()` | |
| `PageScaffold` | `RiffetPageScaffold` | `RiffetList` / `RiffetForm` 加导航栏（§3.2） | |
| `Kbd` | 无 | 无 | |

新组件按 [架构](architecture.md)「改动的顺序」：先写规范，再实现，再迁移调用点，最后删掉旧写法。

## 7. 手势、触感、键盘与无障碍

- **长按**：会话行、消息（用户消息和回答）、文件、Git 条目、收藏、设备长按打开 `contextMenu`，菜单里是这一行的全部操作，危险操作在最后；单击总是打开。
- **排序**：顶栏「编辑」（`EditButton`）进入编辑模式，`.onMove` 拖动，完成后退出；不用「上移 / 下移」。
- **触感**：只用 `.sensoryFeedback`，跟系统的触感开关，应用里不另设开关（Android 默认关闭并在设置里打开）。用于发送、审批的允许与拒绝、操作成功或失败、复制、越过手势阈值；普通点击不加。
- **减弱动效**：读 `accessibilityReduceMotion`。滑动的选中块（`matchedGeometryEffect`）、弹簧位移、展开箭头的旋转改为淡入淡出或直接切换；循环动画（运行中的弧、骨架的明暗）停下，并按 `check:design` 的要求写 `motion-loop` 注释。在 `Design/` 里给一个按减弱动效换动画的辅助，业务代码不逐处判断。
- **Dynamic Type**：§2.1。自绘图形的尺寸用 `@ScaledMetric`。
- **VoiceOver**：只有图标的按钮必须有名称；装饰图标隐藏；一行合成一句（`accessibilityElement(children: .combine)`），状态写在 `accessibilityValue`，当前值加 `.isSelected`；长按菜单里的操作同时给 `accessibilityAction`。`AgentAvatar` 自己隐藏，状态由所在行说出。
- **硬件键盘**：⌘N 新会话，⌘↩ 发送，⌘F 会话内查找；sheet 的确认按钮 `.keyboardShortcut(.defaultAction)`，危险的确认不设默认。
- **软键盘**：转录 `scrollDismissesKeyboard(.interactively)`；表单里 `.submitLabel(.next)` 依次跳到下一个字段，最后一个字段 `.done`。
- **拖放**：两个输入框接收从其他 App 拖入的文件和图片，终端接收拖入的文本。

**现状**：

- 触感只在发送、等待处理与结束、复制、终端响铃；审批的允许与拒绝、长按没有。
- 回答没有长按菜单，只有脚注的 ⋯（`ConversationTimeline.swift`）。
- `check:design` 还不检查 iPhone 的数值动画曲线、颜色字面量和系统文字样式（§9 第 4 步）。

## 8. 设计规范页

- Web 设计规范页还没有 iOS 部分。按 Android 部分（[Android](android.md) §8）的结构加 `?platform=ios`：平台分工、文字角色与 Dynamic Type 的对应、尺寸与 `IOS_NATIVE_OVERRIDES`、材质分层、组件对照、页面类型的 iOS 写法、浮层。取值读 `mobile-styles.ts` 的 ios 风格加覆盖。
- 系统控件、Liquid Glass、Dynamic Type 和 VoiceOver 以模拟器和真机为准；不加 UI 展示测试（[AGENTS.md](../../../AGENTS.md)）。

## 9. 落地顺序

按影响面从大到小排。每一步完成后删掉本文与 [移动端页面](mobile.md) §7.4 对应的「现状」条目。

1. ~~**设计层**~~（2026-11-15）：`Design/RiffetPages.swift`（`RiffetEditPage`、`RiffetPickerSheet`、`RiffetPickerRow`、`RiffetBarTitle`、`RiffetPaneActionBar`、`RiffetValueRow`）、`Design/RiffetFeedback.swift`（`RiffetNotice`、`RiffetToastCenter`、`RiffetCopyButton`、`RiffetStatusDot`）、`Design/RiffetControls.swift`（`RiffetViewTabs`、`RiffetToggleChip`、`riffetUnsavedGuard`、减弱动效的 `riffetAnimation` 与 `RiffetMotion.unlessReduced`）、`Design/RiffetGroups.swift`（`RiffetForm`、`RiffetList`、设置部件、`RiffetSectionTitle`、`RiffetField`）；`RiffetMetrics` 补生成了 7 个字段。还差时间线的展开头，`OwnerAvatarView` 仍在 `Platform/`。
2. ~~**反馈**~~（2026-11-15）：提示条、只有「好」的错误弹窗、带文字的转圈、只写一行字的空状态已换掉；编辑 sheet 统一为「取消」和 `riffetUnsavedGuard`；确认的标题写明对象。余下见 §4.4 的「现状」。
3. ~~**页面**~~（2026-11-15）：[移动端页面](mobile.md) §7.4 的 3 级与 2 级页面已按页面类型重做，余下与待在真机上核对的列在那里。
4. **颜色与文字**：系统色、系统文字样式已换成角色（2026-11-15），余下见 §2 的「现状」。还要给 `check:design` 加上 iPhone 的颜色字面量、系统文字样式和数值动画曲线，按文件记基线，只降不升。
5. **交互与无障碍**：减弱动效与 44pt 点击区已在第 2 步一并改了；还剩触感、回答的长按菜单、收藏的编辑模式排序。
6. **设计规范页**：加 iOS 部分（§8）。
