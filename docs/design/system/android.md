# Android

本文把[基础](foundations.md)、[模式](patterns.md)和组件落到 Android：每条语义在 Android 上用哪个组件或取值、哪里跟平台而与桌面不同。两种界面风格的数值在 `packages/contracts/src/mobile-styles.ts`，组件配方在 `ui/design/ThemePresets.kt`；主题如何覆盖它们见 [主题契约](../../THEMES.md) §9。本文规定各风格共同遵守的结构与行为；默认的 Riffet 风格自己的规则在 §10。

每节末尾的「现状」是 2026-11-14 盘点时与规则不符的实现，迁移后删掉对应条目。路径相对 `apps/mobile/shared/src/commonMain/kotlin/riffet/`。

## 1. 分工

行为跟 [Material 3](https://m3.material.io/) 与 Android 系统，外观跟风格配方。默认风格是 riffet（§10）。数值的基准仍是 material3（[基础](foundations.md) 的「移动 · material3」一列），其余风格只写与它不同的字段。

| 跟平台 | 跟共用的规范 |
|---|---|
| 系统返回与预测式返回；页面右滑返回 | 颜色角色、文字角色、动效档位 |
| 全面屏：内容画到系统栏下，按 inset 让位 | 组件的种类、状态与无障碍名称 |
| 长按代替右键与悬停：长按打开操作菜单 | 选择控件的选用规则（[模式](patterns.md) §3） |
| 点击区至少 48dp | 确认与撤销、反馈的时机、空状态（[模式](patterns.md)） |
| 短暂反馈用 Snackbar，宿主进程外用系统 Toast | 文案（[文案](content.md)） |
| 系统字体倍率、动画时长缩放、触感 | |
| 权限、文件选择、分享用系统界面 | |

- **风格是配方，不是分支。** 两种风格（`shared/DisplaySettings.kt` 的 `InterfaceStyle`：riffet、material3；[决定](../DECISIONS.md) 2026-11-26）只在 `ThemePresets.kt` 的 `themePreset()` 里按名字分派一次；组件读 `LocalInterfaceStyle.current` 的 `metrics`（尺寸）、`components`（配方）、`variants`（外观变体）和 `motion`，不判断风格名。
- **新风格**：数值写进 `mobile-styles.ts` 的 `MOBILE_STYLE_DIMENSIONS`，运行 `pnpm gen:tokens`；配方在 `ThemePresets.kt` 加一个 preset，只改与 material3 不同的字段。需要新形态时，先在 `ComponentRecipes.kt` 加字段并在共享组件里实现，再让 preset 选用。
- **覆盖顺序**：风格默认值 → 主题的 `design.tokens` → 主题的 `design.styles.<风格>` → 系统与本机设置（字体倍率、动画缩放、安全区）。主题只改取值，不改交互、授权和业务回调。
- iOS 原生端（`apps/mobile/iosApp`）的取值是 `MOBILE_IPHONE_DIMENSIONS` 加 `IOS_NATIVE_OVERRIDES`，不在本文范围内。

## 2. 基础的 Android 写法

| 类别 | API | 规则 |
|---|---|---|
| 颜色 | `LocalRiffetColors`（`pnpm gen:theme` 从 Web 样式表生成 `theme/RiffetTheme.kt`） | 业务代码不写 `Color(0x…)` |
| 表面 | `LocalRiffetSurfaces`（`ui/design/Surfaces.kt`） | 页面、分组、卡片、浮层、输入、导航各取各的表面，不自己混色 |
| 文字 | `LocalRiffetTypography` 的角色（§2.1） | 调用处不写 `.sp` |
| 尺寸、间距、圆角 | `LocalInterfaceStyle.current.metrics`（`ui/design/DesignTokens.kt` 的 `DesignMetrics`） | 页面边距 `pageInset`，卡片内 `groupInset`，控件内 `controlInset`；圆角按层级取 `groupRadius` / `controlRadius` / `rowRadius` / `selectionRadius` |
| 阴影 | `Modifier.floatingShadow`（`ui/design/Surfaces.kt`）：阴影加一圈细边 | 只有浮在内容上的东西有：菜单、底部面板、弹窗、浮动底栏、输入框；不用 Material 的 `shadowElevation` / `tonalElevation` |
| 线 | `hairline` 色、`hairlineWidth`；焦点 `focus` 色、`focusWidth` | 按下靠背景反馈，不加框 |
| 动效 | `LocalRiffetMotion`（`ui/theme/Motion.kt`） | 系统的动画时长缩放已乘进去，调用处不再乘 |
| 按压 | `RiffetPressIndication`、`Modifier.pressScale`（`ui/design/PressIndication.kt`） | material3 用 ripple，riffet 用表面高亮 |
| 图标 | `RiffetIcons`，经图标包换图形（`pnpm gen:icons` 生成 Lucide） | 尺寸 `iconSize` / `smallIconSize` / `buttonIconSize`；描边 1.25 按渲染尺寸折算 |

### 2.1 文字角色

角色在 `ui/theme/RiffetTheme.kt` 的 `RiffetTypography`，每种风格从自己的字阶映射（`ThemePresets.kt` 的 `typographyDefaults`）。主题可以按角色覆盖。

| [基础](foundations.md) §2 的角色 | `RiffetTypography` | material3 |
|---|---|---|
| 正文 | `body` | 16 / 24 |
| 界面 | `label`、`button`、`menu` | 14 / 20，500 |
| 次要 | `caption` | 12 / 16 |
| 标题 · 导航栏 | `barTitle` | 22 / 28，500 |
| 标题 · 大标题 | `largeTitle` | 32 / 40，500 |
| 标题 · 弹窗 | `dialogTitle` | 24 / 32 |
| 代码 | `mono` | 14 / 22 |

riffet 的字阶见 §10。

- 字距一律为 0：Material 字阶的拉丁字距会把中文标签撑开。
- 设置用紧凑的导航栏标题；大标题只用于滚动时会收起的页面。
- 会变化的数字用 `fontFeatureSettings = "tnum"`。
- 用户的「文字大小」（0.9–1.2）乘进 `LocalDensity.fontScale`，与系统字体倍率叠加；终端固定为 1。

**现状**：

- 业务代码里有 7 处 `.sp`（`timeline/TimelinePrimitives.kt` 3、`terminal/TerminalCanvas.kt` 2、`timeline/MarkdownRender.kt`、`sessionlist/SessionList.kt` 各 1）。终端画布是字形网格，可以保留；其余改用角色。
- 生成的 `theme/RiffetTheme.kt` 另有一套 `RiffetText`（Web 的字阶）、`RiffetProse` 和 `RiffetRadius`，只有 `timeline/MarkdownRender.kt` 在用，与 `RiffetTypography`、`DesignMetrics` 是两套取值。

### 2.2 尺寸

| [基础](foundations.md) §4 | Android（material3） | 字段 |
|---|---|---|
| 点击区 48 | 控件把 `LocalMinimumInteractiveComponentSize` 设为 `controlHeight` | `controlHeight`，解析时不低于 48 |
| 按钮可见高 40 | `RiffetButton` | `buttonHeight`（`controlHeight` − 8） |
| 列表行 52，带副标题 64 | `GroupRow` | `rowHeight`、`rowSubtitleHeight` |
| 输入框 48 | `RiffetTextField` | `inputMinHeight` |
| 分段控件 40 | `SegmentedControl` | `segmentedHeight` |
| 菜单行 48 | `RiffetMenuItem` | `menuRowHeight` |
| 导航栏 64，底栏 64 | `PageTopBar`、`RiffetTabBar` | `barHeight`、`tabBarHeight` |
| 发送按钮可见 40，点击区 48 | 输入框 | `sendButtonSize` |

- 图形可以比点击区小（开关、细轨道、小图标），点击区不缩；反之，**`controlHeight`（48dp）只约束触摸热区，不得直接写进可见容器布局高度**把提示条操作按钮、行尾停止钮、Diff 顶栏、`PathChip`、分组头图标或收起态停靠卡撑胖（可见高 `28–40dp`，见 [移动端页面](mobile.md) §1.2）。整行可点的设置项只有一个点击目标，行里的开关和勾选不再单独接收点击。
- 时间线里连续的无框工具行、过程组、思考行是例外：可见行高 `32dp`，行间距 `0`；但任何带底色或描边的卡片行（如 `agent_call` 卡片形态）相邻间隔强制 `6–8dp`，不得 `0` 贴边（[移动端页面](mobile.md) §1.2）。

**现状**：业务代码有约 1000 个 `.dp` 字面量（不含 `ui/design/`、`ui/theme/` 与生成文件），多在 `git/GitPanel.kt`（73）、`interaction/InteractionCard.kt`（48）、`session/SessionDetailsPane.kt`（43）、`settings/ServiceStatusSection.kt`（40）、`settings/BackendsSection.kt`（38）、`composer/Composer.kt`（38）、`files/FilesPanel.kt`（37）、`stats/StatsCharts.kt`（36）。约 24 处可见尺寸 20–47dp 的按钮没有核对点击区。

## 3. 页面与导航

二级页面、浮层和面板的内容怎么组织（页面类型、行、顶栏、反馈），见 [移动端页面](mobile.md)；本节只讲 Android 的导航结构和页面骨架。

### 3.1 结构

| 区域 | Android | 来源 |
|---|---|---|
| 手机底栏 | 新会话、助理、任务、设置四个目的地，只有图标；启动时停在「设置 → 通用 → 启动时打开」选的一项（默认新会话，仅存本机）；有底栏时，tab 根页上左右滑动切到相邻 tab，只有新会话上右滑打开侧栏；助理页在 tab 里直接画主对话，没有主对话时是新会话页的输入框加 记忆 / 规则 / 能力 三张卡片。`variants.navigation` 决定平铺（贴底、表面延伸到手势区）或浮动（胶囊外壳、四周留白）。页面底部是会话输入框的 tab（助理的主对话）里，底栏收成一个圆钮，只留当前目的地的图标，停在输入框左侧同一行（`TabComposerDock`）；点圆钮展开成完整底栏，盖住输入框，选一个目的地、点别处或返回都会收回；键盘弹出后输入框恢复整行宽；被收起的目的地上的未读数画在圆钮右上角。新会话和团队（有团队成员时）的根页不收圆钮，输入框（新会话首次使用时是设置卡片）与底栏合成一块底座（[移动端页面](mobile.md) §1.1，`HomeShell(mergedTabs)`）。往后读时底栏和输入框一起滑出屏幕下沿，往回拉时回来（[移动端页面](mobile.md) §1.1「往下读时让开」，`ScrollAway`） | `ui/app/HomeTabs.kt`、`ui/design/TabBar.kt` |
| 页面栈 | 统计、下载、Git、文件、终端等压栈打开，二级页隐藏手机底栏。手机上从会话内钻取关联会话（`agent_call` / `agent_wait`、详情「调用」、协作步骤、会话引用）与子 Agent 一律按 [移动端页面](mobile.md) §1.3 **真压栈**在发起会话之上，返回与右滑手势逐层回到上一会话并保留其滚动位置，不得以单槽位覆写或清空调用来源掉回会话列表（现状：`Workbench` 仍为单槽位 `var session: Session?` 且 `openCall()` 仅在 `detailsOpen` 时生效，转录内点 `AgentCallCard` 走 `open()` 清空 `callSource`，待改为真会话栈） | `ui/page/PageStack.kt`、`PageHost`、`ui/app/RiffetNavigation.kt` |
| 手机左侧栏 | 三段（[移动端页面](mobile.md) §2.7）：顶部固定的服务器行（状态圆点、紧跟的服务器自报名字，有其他已配对服务器时名字后一个小 ⌄，整行打开切换面板）；中间独立滚动：收藏的文件夹（有收藏时），「用量」卡（各 Agent 最紧的额度窗口、近 30 天会话数，按服务器存在本机，先显示再刷新，额度行优先打开对应账号的插件详情，统计行打开统计页），「最近项目」卡（最多 7 个，行尾在跑数）；底部钉一张卡：下载、终端会话、扩展。面板底与右侧栏同为无渐变的纯色分组页底色（深色抬升一阶），与被推开的页面靠明度差与轻遮罩区分、不画分隔线；没有关闭键 | `ui/app/SideDrawers.kt`、`WorkbenchDrawer`；部件在 `ui/page/PaneParts.kt` |
| 手机右侧栏 | 会话详情：居中的身份头部（Agent 标志或成员头像、完整标题、状态 · 模型或职责，无顶部渐变，滚动后收成一行；右上只有 ⋯，没有关闭键），一排四个目的地磁贴，正在进行的子 Agent 与后台任务（行首状态，标题最多两行，长按停止；子 Agent 含已加载窗口之外的），本次变更产物、本会话收藏、事实（含上下文入口）与脚注，低频操作在 ⋯ 的底部面板；宽 `drawerWidth`（304），与屏幕边至少留 `drawerMinGap`；结构见 [移动端页面](mobile.md) §2.7 | `ui/app/SideDrawers.kt`、`session/SessionDetailsPane.kt`、`team/MemberPane.kt` |
| 平板与折叠屏 | 左栏承载四个目的地，右栏承载会话详情和能并排显示的子 Agent。布局由窗口宽高和半开铰链决定。小窗、折叠姿态和窗口变化按 [移动端页面](mobile.md) §9.10 | `FoldingFeature`、`MOBILE_ADAPTIVE` |

- 返回：系统返回、预测式返回（页面缩到 0.9 并带圆角）和页面右滑返回走同一个分发（`PageBackDispatcher`）。右滑超过屏宽 33%，或超过 5% 且速度超过 500dp/s 时返回；下层页面随之移回。设置里可以关掉右滑或只留边缘。
- 横向滑动留给侧栏和返回，列表行不做左滑操作。
- 页面转场由「动效」设置选：淡入、滑动、缩放或无；时长读 `pageEnter` / `pageExit`。从列表进入会话或从会话打开关联会话时播放入场动效，同级会话直接替换。

### 3.2 页面骨架

页面主体都放进 `RiffetPageScaffold`（`ui/page/RiffetPageScaffold.kt`），它对应 Web 的 `PageScaffold`：

- **顶栏**是 `PageTopBar`，在底栏的根页上换成 `TabTopBar`；可展开的页面用 `LargeTitleBar`。顶栏和底栏的表面按 `variants.navigation` 画，滚动后底色不变。
- **正文**包在 `PageBody` 里：转场结束后再组合，然后淡入。主会话和子 Agent 已按转场状态延后消息行，使用 `deferBody = false` 让进度指示随页面入场。其余页面由 `PageBody` 统一处理。
- **边距**：左右 `pageInset`（16），通用页面内容不超过 `contentMaxWidth`（840），标题与正文之间 `pageTitleGap`。平板转录、输入框与停靠卡片用 §9.10 的阅读宽度。
- **一页一个滚动区**。只滚动设置项的页面用 `ScrollablePage`（设置里是包了它的 `SettingsPage`）。
- **顶栏操作**：`ScrollablePage` / `SettingsPage` 的 `actions` 放最多两个 `PageBarAction`，再多的收进 `PageMoreAction`（⋯）；`search` 传 `PageSearch` 后顶栏多一个搜索图标，点开顶栏变成搜索框，返回收起；根页传 `PageSearch(drawer = true)`，搜索框在内容上方，下拉露出（[移动端页面](mobile.md) §4）；`onRefresh` 打开下拉刷新；操作进行中放 `PageBarProgress`。页面里不再放搜索框、刷新按钮和添加按钮（[移动端页面](mobile.md) §4）。
- **编辑页**：`EditPage`（`settings/SettingsScreen.kt`），顶栏左侧 ✕ 取消、右侧保存动词，没有改动时保存不可用；自带未保存保护。
- **页面下面还有页面**（目录 → 详情 → 编辑）：页面内建一个 `PageStack` 交给 `PageHost`，每一层是自己的 `SettingsPage`，不在同一页里切换状态。
- **一级视图**（2–5 个）：首页的模式切换按 `variants.homeTabs` 画成下划线页签或分段控件；页面内的筛选用 `SegmentedControl`。

**现状**：`git/GitPanel.kt` 和 `pairing/PairingScreen.kt` 自己拼 `PageTopBar` 与 `PageBody`，没有用 `RiffetPageScaffold`。

### 3.3 设置

- 首页（`settings/SettingsHome.kt` 的 `SettingsHomePage`）是封面加分组列表，分组和收起见 [移动端页面](mobile.md) §2.4「设置首页」（[决定](../DECISIONS.md) 2026-12-07「设置首页的封面」）。分组与行的顺序只在 `settings/SettingsNavigation.kt`（`SettingsGroupKey`、`SettingsSection`）；服务器上的组由 `GroupTitle(value)` 在标题右边写服务器名。没有配对服务器时（`LocalSettings.kt`）仍是普通的设置页，没有封面。二级页压栈打开并隐藏底栏。
- 分组用 `Group` / `GroupRow` / `GroupTitle` / `GroupFootnote`（`ui/design/Groups.kt`）。设置首页与设置搜索的行首图标用 `SettingsRowIcon`：裸图标时与文字同色（`fg`），彩色底板时用 `IconTile`，按 `variants.settingsIcons`。
- 行只有四种（[移动端页面](mobile.md) §2.4）：导航 `SettingsNavigationRow` / `SettingsLinkRow`，开关 `SettingsSwitchRow`，选择 `SettingsChoiceRow`（行尾当前值加上下箭头 `RiffetIcons.ChevronsUpDown`，点开菜单；不用 `SettingsChoiceRow` 的选择行给 `GroupRow` 传 `chevron = true, chevronIcon = RiffetIcons.ChevronsUpDown`；`sheet = true` 时点开选择面板，首页的新会话页就是这样），操作 `SettingsActionRow`（标题是强调色的动词，删除类用 `danger` 并单独成组放最底下）。`SettingsRow { SettingsButton }` 和 `SettingsButtonsRow` 不再新增，`pnpm check:compose` 会拦下。
- 页面的状态栏和导航栏区域属于页面（[移动端页面](mobile.md) §4）：`RiffetApp` 在页面区提供 `LocalPageCoversBars`，`SwipeBackPage` 把转场的图层扩到系统栏下面、在图层里还原内边距。淡入淡出的图层在离屏缓冲里画、按自身边界裁剪，只靠画出边界伸进状态栏的页面在转场中会被裁掉，状态栏那一条要等转场结束才换色。
- `SettingsActionRow` 没有第二行：要交代的写进组下面的 `SettingsFootnote`。Agent 与模型提供商是目录（`BackendSettingsPage`）加每个 Agent 的页（`BackendProfilesPage`，路由 `SettingsPageRoute.Backend`），不再用 `ViewTabs`。编辑器命令是值行加编辑页（`EditorCommandPage`）。
- 表单有未保存的改动时，返回（取消、系统返回、右滑）先确认「放弃未保存的修改？」，只有放弃和继续编辑两个答案；保存是页面顶栏的按钮（`settings/UnsavedSettingsGuard.kt`）。

## 4. 浮层

### 4.1 选哪一种

| 需要（[模式](patterns.md) §2.1） | Android |
|---|---|
| 只有图标的按钮的名称 | `contentDescription`；不另画提示气泡 |
| 对一项内容执行操作 | 长按打开操作面板（`PickerSheetFrame` + `SheetActionRow`，如会话行的 `SessionActionsSheet`）；顶栏或按钮上的 ⋯ 打开 `RiffetDropdownMenu` |
| 在一组值里选一个 | `PickerSheet`（底部面板）；选项少且就在触发点旁时用菜单 |
| 需要集中处理、有提交和取消的任务 | 压栈的新页面；内容不多时用 `PickerSheet` |
| 确认一次不可逆的操作 | `ConfirmDialog`（`ui/design/Dialogs.kt`） |
| 报告一次操作的结果 | `RiffetSnackbar` |
| 一个持续存在的状态 | 页面顶部的提示条（§4.4） |
| 列表或页面没有内容 | 空状态（§4.4） |

### 4.2 弹窗

- 只有一个弹窗组件：`ui/design/Dialogs.kt` 的 `AlertDialog` 和 `RiffetDialogContent`。material3 用 Material 的弹窗；riffet 用共享实现，宽度 `alertWidth`，按配方竖排或并排操作。
- 确认一律用 `ConfirmDialog(title, confirmLabel, …, danger)`：标题写动作和对象（「删除会话「x」？」），正文只写推断不出的后果，主操作写动作本身，危险操作用 `danger` 色；取消在主操作之前。超大字体时操作改为竖排。
- 弹窗只放确认和一两个字段；更长的表单压栈成页面，顶部放取消和保存。
- 软件更新确认窗用 `AlertDialog(wideContent = true)`。在当前屏幕分区的左右各留 `dialogInset`，宽度最多 `sheetMaxWidth`。标题和操作固定，更新摘要过长时单独滚动，完整日志在下一级页面阅读。

### 4.3 菜单与选择面板

- 菜单：`RiffetDropdownMenu`、`RiffetMenuItem`、`RiffetMenuLabel`、`RiffetMenuSeparator`（`ui/pickers/RiffetMenu.kt`）。行高 `menuRowHeight`，宽 `menuMinWidth`–`menuMaxWidth`，圆角 `menuRadius`；最高为屏高的 70%，超出时内容在固定的外壳里滚动。
- 选择面板：手机用 `PickerSheetFrame` / `PickerSheet`（`ui/pickers/PickerUi.kt`）。通常最高为屏高的 70%，横屏和小窗按 [移动端页面](mobile.md) §9.10。遮罩挂在窗口层，盖住顶栏和底栏。平板的选择面板锚定触发控件，复用手机面板的内容。半开时浮层限定在来源屏段。
- 手机侧栏通过返回、点遮罩或拖回关闭，读屏用面板的 `paneTitle` 和 dismiss 动作（`SideDrawers.kt` 的 `DrawerSheet`）。平板的浮层右侧栏带关闭键，常驻右侧栏由顶栏开关（[移动端页面](mobile.md) §9.10）。

**现状**：`ui/pickers/PickerUi.kt` 里还有第二个自定义 `Popup`。

### 4.4 反馈

- 视频预览（`AndroidPreviewMedia`）在黑底上用白色控件。进度条两端各留半个 `controlHeight`，下排为播放、时间、倍速和静音。两行各高 `controlHeight`（至少 48 dp），图标用 `buttonIconSize`。进度条可点按或横拖，拖动时显示目标时间，松手跳转。倍速用 §4.3 的选择面板，当前档右侧打勾，选中即生效并收起。

- **Snackbar**：`LocalRiffetSnackbar` 的 `show()`，应用外壳只显示最新一条（`ui/page/RiffetSnackbar.kt`）。左右留 `pageInset`，距安全区、键盘或当前底部控件顶边 `controlInset`。入场后显示 5 秒，按住暂停，遵循系统无障碍延时。触摸页面、编辑、打开面板时收起，原操作照常执行。带撤销的结果保留 8 秒，期间忽略普通反馈。横滑、执行操作、切页、切服均结束当前提示。Compose 之外（通知回调、安装下载）才用系统 `Toast`。
- **进行中**：`RiffetProgressIndicator`（`ui/design/Progress.kt`）。material3 与 riffet 都是弧形进度：不定进度是四分之三的开口弧，按 `ANDROID_INDICATOR_STEP_MS` 步进转动，不用 Material 每帧伸缩的不定进度圈（[流畅度规范](../../guide/android-performance.md) §2.9）；确定进度画数据比例。
- 主会话和子 Agent 在消息区居中显示一个小转圈，随页面入场。只延后消息行，正文、空状态或错误就绪时原位替换。此时顶栏省去同步转圈，离线图标和重试入口照常显示。翻页和重连保留已有消息。
- 统计页用两块卡片轮廓。列表用 `ListPlaceholder` 保留高度，中间只放一个小转圈。单项数值在原位放小转圈。
- 图片冷加载时用 `Modifier.imagePlaceholder` 在原框内画静态浅色渐变。缓存命中直接显示。同一装载和地址的不可变图片重新解码时保留旧预览。小图加载失败时在原位放重试图标，资源不可用时显示警告图标。查看原图时保留预览和下载进度。
- **下拉刷新**：会话列表，以及传了 `onRefresh` 的 `ScrollablePage` / `SettingsPage`。

**现状**：

- 没有共用的空状态和提示条：空状态散在 `HomeEmptyState`、`EmptyDownloads`、`EmptyChart`、`EmptySubagent`、`StatsEmpty`、`EmptyPane`；提示条有 `SettingsMessageBanner`、`PageBanner`、`SheetNotice` 三种，都不在 `ui/design/`。
- 直接调用 `CircularProgressIndicator` 18 处（`composer/Composer.kt`、`session/SessionScreen.kt`、`pairing/PairingScreen.kt`、`timeline/TimelineImages.kt` 等 11 个文件），`downloads/DownloadsScreen.kt` 直接用 `LinearProgressIndicator`。

## 5. 选择控件

选用规则与 [模式](patterns.md) §3 相同，Android 的对应如下：

| Web | Android | 各风格的画法 |
|---|---|---|
| `Segmented` | `SegmentedControl` | `controls.segments`：相连（material3）、滑块（riffet） |
| `Select` | `PickerSheet`；就近的少量选项用 `RiffetDropdownMenu` | 选中项在行尾打勾（`lists.selectionAtEnd`） |
| `Switch` | `RiffetSwitch` | material3 用 Material 开关，riffet 用共享实现 |
| `Checkbox` | `RiffetCheckbox` | |
| `RadioGroup` | 行尾的 `SelectionMark`；`RiffetRadioButton` 只在必须显示圆点时用 | |
| `Slider` | `RiffetSlider` | 轨道高 `sliderTrackHeight`，滑块 `sliderThumbSize` |
| `UnderlineTabs` | 首页模式切换（`variants.homeTabs`） | |

- 设置里整行可点：点行就切换或打开选择，不只点控件。
- 改动即时生效的选择不配保存按钮；属于表单的选择随表单保存。

## 6. 组件对照

| Web（`components/ui/`） | Android（`ui/design/` 等） | 现状 |
|---|---|---|
| `Button` `primary` / `secondary` / `danger` | `RiffetButton` | 次要按钮按 `variants.secondaryButtons` 画成浅底或透明 |
| `Button` `ghost` / `quiet` / `link` | `RiffetTextButton`、`RiffetInlineAction` | |
| 图标按钮 | `RiffetIconButton` | |
| 胶囊 | `ChipRow`（筛选）、`ChipButton`（菜单）、`ToggleChip`（开关），同一尺寸（[移动端页面](mobile.md) §1.1） | 输入框里的模型胶囊按 [界面](surfaces.md) §1.8 另画，高 28 |
| `Input` / `Textarea` / `Field` | `RiffetTextField`（`Inputs.kt`）；分组卡片里的字段用 `GroupField`（无边框，卡片即容器）；占位符一律 `fg3` | 输入框、终端输入、会话内查找、问答卡片里还有 5 处 `BasicTextField`，有的是有意为之，未逐个核对 |
| `SearchField` | `RiffetSearchField`；根页下拉露出的放在 `SearchReveal` 里 | — |
| `Switch` · `Checkbox` · `Slider` · `Segmented` | 见 §5 | |
| `ListRow` · `SettingsGroup` / `SettingsRow` | `GroupRow` · `Group` | 两个文件仍用 Material 的 `ListItem` |
| `CopyButton` | `CopyTextButton`（`ui/timeline/TimelinePrimitives.kt`） | 不在 `ui/design/` |
| `Skeleton` | `SkeletonBlock`、`Modifier.imagePlaceholder`（`design/Feedback.kt`） | |
| `Spinner` · `Progress` | `RiffetProgressIndicator`、`TranscriptLoading`、`ListPlaceholder` | `timeline/TimelinePrimitives.kt` 另有 `Spinner`；下载页手画进度条 |
| `Tip` | 无，用 `contentDescription` | `session/WorkingIndicator.kt` 用了 Material 的 `TooltipBox` |
| `toast` | `RiffetSnackbar`（`ui/page/RiffetSnackbar.kt`） | |
| `Notice` | `Notice`（`design/Feedback.kt`）；`PageBanner`、`SettingsMessageBanner`、`SheetNotice` 是它的薄封装 | |
| `EmptyState` | `EmptyState`（`design/Feedback.kt`） | 小窗根页没有等待处理或运行中的会话时只显示动态标志（[移动端页面](mobile.md) §9.10） |
| `Dialog` · `confirmDialog` · `promptDialog` | `ConfirmDialog`、`AlertDialog`、`RiffetDialogContent` | |
| `UnderlineTabs` | `ViewTabs`（`design/ViewTabs.kt`） | 新会话页的 `HomeModeTabs` 手写 |
| `RadioGroup` | 选择面板的 `OptionRow`、问答卡片的 `SelectionMark` | 当前值只打勾、不填充（[移动端页面](mobile.md) §1.1） |
| `Avatar` | `OwnerAvatar`、`AgentAvatar`（`design/`） | |
| `StatusIcon`（`work-items/parts.tsx`） | `TaskStatusIcon`（`design/TaskStatusIcon.kt`）：任务状态，14 单位网格同一画法；运行中外圈转弧 | |
| `Badge` | 不用：状态写成颜色和字（[移动端页面](mobile.md) §1.1）；底栏的未读数用 Material `Badge` | `session/TurnRail.kt` 的 `HistoryPill` 私有 |
| `Collapse` | 无 | 新增；「高级」折叠组（[移动端页面](mobile.md) §2.3）各页自己写 |
| `DropdownMenu` | `RiffetDropdownMenu`、`RiffetMenuItem(selected, showCheck)` | 没有勾选框项和子菜单 |
| `Popover` | 平板的选择面板及服务器、成员切换弹层。手机用菜单或底部面板 | 见 §4.3 和 [移动端页面](mobile.md) §9.10 |
| `StatusDot` · `StatusPill` | `StatusDot`（`ui/timeline/TimelinePrimitives.kt`） | 会话页的 `ConnectionPill` 是私有实现 |
| 分隔线 | `hairline` 与 `hairlineWidth` | 10 个文件直接用 Material 的 `HorizontalDivider` |
| `PageScaffold` | `RiffetPageScaffold` | 见 §3.2 |
| `Kbd` | 无（终端快捷键行除外） | |

新组件按 [架构](architecture.md)「改动的顺序」：先写规范，再实现，再迁移调用点，最后删掉旧写法。

## 7. 手势、触感与无障碍

- **长按**：会话行、消息、文件和 Git 条目长按打开操作；长按与单击做的事不同，单击总是打开。会话行长按打开底部操作面板，被长按的行在面板打开期间保持选中底色；其余条目仍是锚定菜单，按 [移动端页面](mobile.md) §1.1「菜单与操作面板」逐个迁移。
- **触感**：经 `rememberAppHaptics()`（`ui/haptics/AppHaptics.kt`），默认关闭，在设置的「手势与触觉」里打开。用于确认、拒绝、越过手势阈值和长按；不给普通点击加触感。
- **减弱动效**：系统动画时长缩放为 0 时（`rememberReducedMotion()`），循环动画停下，位移和缩放换成淡入淡出。
- **名称**：只有图标的按钮必须有 `contentDescription`；装饰性的图标设为 `null`。状态写在 `stateDescription`，合并成一句的行用 `clearAndSetSemantics`。
- **键盘**：输入框用 `Modifier.keyboardPadding()` 让出键盘高度，手指按住时保持布局；底栏不随键盘上移。

**现状**：`Icon(` 178 行，`contentDescription` 133 行，其中显式为 `null` 的 82 行；只有图标的按钮缺多少名称还没有逐个核对。

## 8. 设计规范页

- **Web 设计规范页的 Android 部分**（`/design?platform=android`，代码在 `apps/web/src/app/design/android/`）讲规范：平台分工、两种风格的数值与配方、文字角色、组件对照、页面与导航、浮层。尺寸和动效直接读 `MOBILE_BASE_DIMENSIONS` 与 `MOBILE_STYLE_DIMENSIONS`，每种风格画一张手机缩样；配方在 Kotlin 里，页面上的配方表按 `ThemePresets.kt` 誊写，改 preset 时同步改 `apps/web/src/app/design/android/values.ts`。
- Android 上验收组件用 JVM 离屏渲染生产组件（[主题契约](../../THEMES.md) §8.5），系统键盘、手势和安全区以真机为准。

## 9. 落地顺序

按影响面从大到小排。每一步完成后删掉本文对应的「现状」条目。页面的重做排在组件之前，顺序见 [移动端页面](mobile.md) §8；下面是组件与取值的部分。

1. **反馈组件**：在 `ui/design/` 建 `EmptyState` 和 `Notice`，迁移六处空状态和三种提示条；直接调用的进度指示改用 `RiffetProgressIndicator`。
2. **页面**：`GitPanel`、`PairingScreen` 改用 `RiffetPageScaffold`。
3. **间距**：从 §2.2 列出的文件开始，把 `.dp` 字面量换成 `DesignMetrics` 的字段；缺的档位先补进 `mobile-styles.ts`。之后给 `check:design` 加上 Android 的按文件基线，只降不升。
4. **线与文字**：`HorizontalDivider` 换成读 `hairline` 的分隔线；收掉业务代码里的 `.sp`；`RiffetText`、`RiffetProse`、`RiffetRadius` 并入角色或删除。
5. **浮层**：`PickerUi` 里的第二个 `Popup` 归入 `PickerSheetFrame` 和 `RiffetDropdownMenu`，做不到的在本文写明例外。
6. **无障碍**：逐个核对只有图标的按钮的 `contentDescription`，以及 20–47dp 按钮的点击区。
7. **设计规范页**：Android 部分随上面各步更新组件对照。

## 10. Riffet 风格

Android 的默认风格，与 Web、Mac 的 [Riffet 风格](../riffet-style.md)是同一套取向：值少，每一处都守着这些值。范本是 Linear 与 Things 的手机端列表，对话页看 Claude 的手机端。Material 3 是另一种可选的外观，结构与它相同。

**文字**

六档，与 iPhone 共用（[移动端页面](mobile.md) §1.1，[决定](../DECISIONS.md) 2026-12-06「手机视觉基线」）：

| 角色 | 取值 | `RiffetTypography` | 用于 |
|---|---|---|---|
| 页面标题 | 20 / 26，500 | `pageTitle` | 标签根页的顶栏（`TabTopBar`、根页的 `ScrollablePage`）；根页不用会收起的大标题（`navigation.collapsingTitle`） |
| 标题 | 17 / 22，500 | `title`、`barTitle`、`dialogTitle` | 压栈页与会话页的顶栏、团队顶栏的名字、底部面板与侧边面板的头部、弹窗标题 |
| 正文 | 16 / 24 | `body`、`input` | 只给对话正文和输入框 |
| 行 | 15 / 20，400 | `row`、`headline`、`menu`、`label`、`button`、`dialogBody` | 列表、菜单、选项和设置的行，按钮，胶囊；名字、未读的行和按钮 500 |
| 次要 | 13 / 18 | `bodySmall`、`subhead`、`footnote` | 第二行、行尾的值（`fg3`）；分组标题 13 / 500 `fg` |
| 元信息 | 12 / 16 | `caption` | 时间、计数，等宽数字 |
| 会话列表的行 | 16 / 22、14 / 20、时间 13 / 18 | `objectTitle`、`objectDetail`、`objectMeta` | 会话列表的行和列在其中的待批准，行高 64（`ObjectRowHeight`）；material3 风格仍取 `headline`、`subhead`、`caption` |

代码 14 / 22 与 13 / 20（`mono`、`monoSmall`）不变。界面文字行高约 1.33 倍，1.5 倍只给正文。界面里不用 18；14 只给会话列表行的第二行；28（`largeTitle`）只留给引导页和统计的大数字。

- 正文和界面只用 400 和 500。一屏里 500 只给标题、分组标题和需要你看的那一行，其余是 400（[决定](../DECISIONS.md) 2026-12-03「层级靠字阶」）。
- 本页写的 600 在 Android 上画成 500：代码用 `EmphasisWeight`，不写 `FontWeight.SemiBold`（`pnpm check:compose` 拦）；预设和主题令牌里落到系统字体上的 600 由 `RiffetTheme` 换成 500，用户选的字体保留自己的 600（[决定](../DECISIONS.md) 2026-12-05「Android 的 600 画成 500」）。
- 图标 22，描边 1.25；小图标 16。

**面与线**

- 分层靠明度，不靠线，按 [Riffet 风格](../riffet-style.md) §4 的三层：
  - **平铺页**（任务列表、会话、新会话页）的底是调色板的 `bg`，浅色主题里是白色。放在它上面的卡片（代码块、计划、提示、工具输出）是 `bg` 向墨色混 3.5% 的浅灰（`CardPresentation.STEPPED`）。
  - **分组页**（设置的每一页、左右侧栏、会话详情面板）的底是 `bg` 向墨色混 3%（`surfaces.groupedPageMix`），卡片是 `bgElevated` 的白色。页面套一层 `GroupedSurfaces`，里面的 `pageColor()`、`Group`、`Notice` 自动取分组页的值，业务代码不另判断。
  - **浮层**（会话输入框、新会话页的输入框、底栏、菜单、底部面板、弹窗）是 `bgElevated` 的白色加阴影。
  - 卡片和它所在的底永远差一步，不描边、不加阴影。卡片和胶囊没有外框；浮层只有 `floatingShadow` 画的那一圈细边。深色主题不变：页面是 `bg`，卡片和浮层是抬起的 `bgElevated`。
- 行与行之间不画线，分组卡片里也不画（`lists.dividers` 关），靠行高分开（2026-12-06）。会话页的顶栏下面不画线（`navigation.pageBarLine`）。线只剩项目范围面板里「全部项目」下面那一条这种别无他法的分隔，取 `lineSoft`。
- 只有浮在内容上的东西有阴影：输入框、底栏、菜单、底部面板、弹窗，一律用 `floatingShadow`：一层宽而淡、只向下的阴影（模糊 24，下移 8，不扩散；浅色不透明度 0.10，深色 0.40，`floatingShadowOpacity` / `floatingShadowDarkOpacity`），在实底与磨砂材质下加一圈 `0.5dp`（`hairlineWidth / 2`）细边（浅色墨色 6%、深色白色 8%，`surfaces.floatingEdge`），两者缺一不可：只有阴影时白浮层在白页上没有边，只有细边时像印在页上；折射玻璃 / 液态材质由 Haze 材质自身高光边承载，不再叠加第二条描边。不叠 Material 的 elevation，它在边缘画出一圈灰。
- 界面材质为实底时，底栏是实底的浮层（`surfaces.floating`），四周的内容清楚地挨着它，不加渐隐的遮罩；只有毛玻璃底栏才让下方的内容渐隐进它。
- 圆角：选中与控件 8（按钮、胶囊、分段、搜索框和输入框，与 Web、Mac 的控件档相同），行 10，菜单 14，卡片 16，输入框 24（收起时就是胶囊）。
- 颜色按 [Riffet 风格](../riffet-style.md) §4 的三档：主操作、开关、勾选、确定进度、底栏当前图标和视图页签的指示条取 `primary`（`surfaces.primaryAction`）；选中的控件（筛选胶囊、分段、底栏当前项、自己的消息气泡）取主题色的淡底（`surfaces.selected`）；链接、焦点、文本选区取 `accent`。列表行的选中与高亮是中性的 `surfaces.rowSelected`（白色向墨色混 8%，暗色 16%）。
- 对话里的行内代码用按压色做底：Markdown 也出现在分组页和卡片上，`bgSubtle` 在那里分辨不出。

**组件**

- **会话列表**：顶栏与其他页一样是磨砂（[决定](../DECISIONS.md) 2026-12-10「手机会话列表补回顶栏材质，运行中改为整圈」），在下沿截止，不画线。从上到下：顶栏、下拉搜索、筛选胶囊、分组。分组依次是待处理、正在运行、置顶，再是按项目或按时间的分组；分组标题 13 / 600 `fg`，条数在右，与时间同一边线。标志、胶囊的框、分组标题从 `pageInset + controlInset / 3` 起，时间与条数在对侧同一距离收住。行与行、组与组之间不画线，分组标题上方 28。
- **会话行**（`lists.plainObjectMarks`）：两行，最小高 64（`ObjectRowHeight`），标题 16 / 22。行首是 Agent 的标志（28），不套圆盘；正在运行时一圈 `fg3` 的开口弧围着整个标志转，弧在每一圈里从中间伸长再缩回（最短 12%，最长 72%），描边 2（直径 36，不占布局）（[决定](../DECISIONS.md) 2026-12-10「手机会话列表补回顶栏材质，运行中改为整圈」）；属于任务的会话在标志右下角加 18 的角标（页面色挖出的圆），里面是静止的 `TaskStatusIcon`（14）。第二行先写需要你的：「等待你」（`warning`）、未读的「失败」（`danger`，后面跟原因）、任务「待验收」（`warning`），都是 500；其次是任务状态词或运行时长（「运行 6 分钟」「刚开始」），`fg3`；再是项目名（项目分组下写 Agent 名），之间用 `fg4` 的「 · 」。完成、中断、已读的失败不写词。行尾是未读点（`accent`）和相对时间，同一位置不放运行圆环。
- **互联来源**。会话和插件审批的标题行不放机器名。第二行末尾用 `fg3`，只有一台对端时显示互联图标，多台时显示别名，最多占第二行的一半。离线用断开的服务器图标。平板单行侧栏只留图标。长按会话或打开审批详情能查看完整来源。

- **项目标题**：名字从标志的左边缘起，折叠箭头跟在名字后面；行尾只有「＋」，与时间一列对齐。与上一组隔 12。
- **筛选胶囊**（`controls.bareChips`）：没选中的只是文字，选中的一个有底，圆角 8。会话列表的胶囊行前只放一个「项目」范围胶囊；互联服务器的范围在 ⋯ 菜单里。
- **菜单**（`RiffetDropdownMenu`）：自己的弹窗，不用 Material 的 `DropdownMenu`，面板四周留出阴影的边距，点边距与点外面一样关闭。内容按 [移动端页面](mobile.md) §1.1「菜单与操作面板」：值的行不带图标，选中的行尾一个 `primaryAction` 的勾，所有行的文字起于同一竖线；打开下一层选择的行在行尾写当前值（`fg3`）；动作要么全带图标要么全不带，图标在行尾、`smallIconSize`、与文字同色；有值的行的菜单里动作不带图标（行尾留给勾和当前值）；删除类放在最后，前面一个 `RiffetMenuSeparator`。
- **项目范围面板**（`sessionlist/ProjectScopeSheet.kt`，规则见 [移动端页面](mobile.md) §2.5「项目范围」）：数据取会话列表自己的 `visibleGroups`，不另外请求。行是 `OptionRow(value, valueTone, match)`：一行（`OptionRow` 默认一行）、48 高，`value` 是行尾 12 / 16 `fg3` 等宽数字的值，选中时由 `primaryAction` 的勾替换，不另占一列；`valueTone` 只给「等待你」（`warning`，500）。分组标题是 `SectionLabel(strong = true)`，与会话列表的分组标题同一档（13 / 600 `fg`）。搜索框高 `buttonHeight`（40），框的边与行的文字同一竖线（面板贴边以后，框伸到文字线之外就挨着屏幕边），打开面板时不取焦点。
- **搜索框**（`RiffetSearchField`）：中性底、控件档圆角；聚焦时一圈 1.5 的 `focus` 细线（`focusWidth` 的四分之三），不是没有底的控件用的整圈焦点环。
- **底部面板**（`sheets.compactHeader`，规则见 [移动端页面](mobile.md) §2.5）：贴着屏幕左右和底边（`sheets.insetFloating` 关），只圆上面两个角，取 `composerRadius`（24）；底边留出导航条；不画 `floatingShadow`，遮罩已经分开它和页面。面板就是一张卡片（`sheets.flatRows`）：行直接落在面板上，不另涂底色，行与行之间、标题下面和底部参数栏上面都不画线（`sheets.headerLine`）。没有拖动条（`sheets.dragHandle`，2026-11-20）：头部是上面 12（圆角占的地方）加 44 的一行，标题一行、标题档，右边一个位置放这一页的一个操作（`PickerPage(actions)`，用 `SheetBarAction`），没有操作时放关闭；遮罩、返回和下滑都能关。行：一行 48、两行 60，行首图标位 28、文字起于 56（`OptionRow`、`SheetActionRow`）。行尾的值与设置行相同（13 / 18，`fg3`）。
- **按钮**：有底的按钮（主按钮、弹窗里的两个按钮、有底的次要按钮）高 40，文字左右各 20（`buttonInset`），最小宽 72（`buttonMinWidth`），两个字的「取消」「保存」也读成横向的按钮，宽高比约 2:1，不是方块。没有底的文字按钮左右 12。按钮只属于一个字段时放在字段下方右对齐，不挂在分组标题旁；一屏收尾的提交（Git 的 Commit）整行宽。
- **弹窗**：两个按钮并排靠右（`controls.filledDialogActions`），不上下叠成整行宽。确认是 `primary` 实底，取消是浅底，删除这类确认是红色浅底加红字。
- **中性底**：输入框和次要按钮的底是墨色的一档透明度（浅色 5% / 7%，深色 10% / 12%），不取调色板的 `bgMuted`：深色下它和卡片几乎同色。
- **设置里的单选组**用 `GroupRows` 排，选项之间和其他行一样不画线。
- **视图页签**（`ViewTabs`）只留选中项下面的指示条，没有横贯整页的底线。它和分段控件的下划线样式都沿用[选中线动效](components/navigation.md#选中线动效)。
- **侧边面板**：右侧栏的身份头部（`PaneIdentity`）居中，标题 17 / 22，500，完整换行，下面一行 13 / 18 `fg2`；滚过标题后收成一行，面板底色、下沿淡出不画线。目的地是四个独立的圆角磁贴（`PaneTiles`，高 62、间距 8，卡片圆角）。左侧栏与右侧栏均不加顶部渐变，浅色为分组页底色配白色卡片，深色为抬升一阶的分组底色（`groupedCard`）配 `bgMuted` 卡片；面板是直角，和页面之间不画线，靠底色明度差与页面侧轻遮罩区分，状态圆点在卡片行的标记列里。进入下一级时用 `PaneHeader`（返回、标题一行）。详情行的值与设置行同一档；位置取 `MOBILE_SIDE_PANES`。
- **设置行**（`GroupRow`）：标题一行、行档（`titleLines` 默认 1）；一行 48、两行 60；行首图标位 28，文字起于 56；行尾的值 13 / 18 `fg3`。分组标题（`GroupTitle`）13 / 500 `fg`。
- **轮次胶囊**：不常驻或长滞留压在正文与用户气泡上（[移动端页面](mobile.md) §1.2）；目录入口优先放在顶栏/详情面板，若保留滚动指示仅在快速拖动时沿边缘短闪（停下后 ≤ 800 ms 淡出）并避让正文。
- **底栏**：浮动胶囊；会话输入框所在的页面里收成圆钮（§3.1）。

**动效**

弹簧取 `MOBILE_RIFFET_MOTION`：位置和大小的变化用略带回弹的空间弹簧（阻尼 0.82），颜色和透明度用快的效果弹簧。系统动画缩放为 0 时都变成直接切换。

| 哪里 | 动什么 |
|---|---|
| 底栏 | 选中底是一块胶囊，滑到新的目的地；被选中的图标从 0.9 回到原大 |
| 底栏与输入框 | 底栏收成圆钮、展开回整条：宽、高、位置一起变，当前图标滑到圆心 |
| 筛选胶囊 | 选中底滑到新的胶囊并改变宽度 |
| 列表 | 折叠分组、切换筛选后，行沿弹簧移到新位置（`lists.movingRows`）；新出现的行淡入 |
| 项目标题 | 折叠箭头旋转 |
| 新会话页 | 纯平底色，无背景渐变光团；键盘弹起时项目名淡出、顶栏切换器淡入，马头缩小上移，都读键盘的位移 |
| 设置首页 | 只由滚动位置驱动，不起弹簧：封面以 0.5 倍视差上移并淡出（绘制阶段读滚动，`drawWithCache`），头像沿弧线缩到搜索键左边（布局阶段放置、图层缩放），过半后垫上 `rowSelected` 的底色（浅色模式下用乘法色滤乘进图片，只在过半时用效果弹簧换一次色），服务器名和名字先后淡出，「设置」在进度 0.65 后淡入；收起后顶栏淡入磨砂材质（顶栏、标题行和头像在 `RiffetPageScaffold` 的 overlay 层，材质采样列表）。减弱动效时头像不飞，只淡入淡出（[移动端页面](mobile.md) §2.4「设置首页」） |
| 输入框 | 工具行的展开只有一个驱动：键盘上升的前一段位移（`keyboardUnfoldSpan`，约 106dp）里展开并变宽，之后只随键盘平移；空草稿收起键盘时在同一段位移里折回。没有软键盘可跟（外接键盘、悬浮键盘）时才用自己的弹簧。高度随草稿缓动只作用于草稿区 |

同一次操作里的几段变化共用一个驱动，不各走各的曲线：跟着键盘动的东西在布局阶段读键盘的位移，不另起弹簧。面板在键盘开着时打开，直接落在底边，由落下的键盘把它露出来（`keyboardPadding(keyboardLeaving = true)`），不先出现在键盘上方再跟着降下来。键盘由页面自己收起，面板的窗口在键盘落完前不取焦点（`rememberKeyboardHandoff`）：取了焦点，系统会替新窗口收走键盘，页面收不到键盘动画，输入框和正文在一帧内掉下去。对话框同样先由页面收起键盘，键盘落完再出现。菜单不收键盘：键盘开着时打开的菜单不取焦点，返回先收键盘、再关菜单（`rememberKeyboardUpWhen`）。

**现状**

- 逐页审过的是任务列表与搜索、新会话页与快速对话、个人助理的对话、设置首页和全部子页、会话详情、文件面板、发送设置 / 模型 / 项目面板、菜单、重命名与删除弹窗。Git 面板只看过非仓库的空状态（演示数据里没有仓库），扩展详情、统计、下载、终端、引导流程没有逐页审过。
- 切到个人助理时会话页整页重新组合，头一帧较重，底栏收折的动画从它之后才开始。推迟正文到转场结束试过，会多出约 0.3 秒只有顶栏和输入框的空白，没有采用；要消掉这一帧得让标签页常驻。
- 会话页顶栏的模糊下会透出上一行文字。
- 业务代码里手写的 `.dp` 不随风格变，Riffet 的间距在这些地方不生效（§2.2 的现状）。
- 代码块、对话里的图片、diff、工具卡片读的是 `controlRadius`，2026-12-05 起随控件档变成 8；Web 的这些属于容器档 10，还没有对应的容器档。
- iPhone 的根页签仍叫「任务」，会话行还没有任务状态角标；会话行的长按在 iPhone 上应是系统的上下文菜单，还没有对齐。
- 项目标题的长按（置顶项目）、消息、文件和 Git 条目的长按仍是锚定菜单。
- 选目录的面板（`home/ProjectPickerSheet.kt`，新会话页、成员编辑、首次设置）每行仍带文件夹图标和所在目录（[移动端页面](mobile.md) §7.2）。
- 2026-12-06 的基线只在模拟器（Pixel 8，连正式服务的真实数据）上对照过团队根页（玻璃开与关、键盘起来）、成员面板、话题面板、会话列表、设置首页与子页、成员与会话详情面板、模型面板、会话操作面板、项目范围面板和会话列表的 ⋯ 菜单。对话里的问答卡片（`interaction/InteractionCard.kt`）的选项和动作仍是正文 16，属于转录、没有改；Git、文件、统计、下载里随行档改成 15 的行没有逐页看过；真机上还没看过，键盘起落的帧也还没在真机上量。
- iPhone 的项目范围还没有跟进。
- 设置首页的封面（2026-12-07）只在模拟器（360dp 宽）上看过浅色与深色、收起中段和收起后。减弱动效、长名字、英文界面和真机效果待核对。
- 新会话页（[移动端页面](mobile.md) §9.13）使用雾面，iPhone 没有跟进。`+` 面板没有相机，输入框的麦克风还在 `+` 旁边。雾面呼吸与漂移的帧待用 benchmark 包量。新会话页从加载中或读取失败切到有输入框（或设置卡片）时，底栏直接变成合并的底座、没有过渡，与团队页一致。

