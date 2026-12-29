# macOS

本文把[基础](foundations.md)、[模式](patterns.md)和组件落到 Mac：每条语义在 Mac 上用哪个组件或 API、取什么值、哪里按平台而与 Web 不同。Mac 只画一种风格：视觉规则见 [Riffet 风格](../riffet-style.md)，主张、平台行为与动效见 [macOS 设计语言](../macos-native.md)（[决定](../DECISIONS.md) 2026-11-25）。

每节末尾的「现状」是 2026-11-14 盘点时与规则不符的实现，迁移后删掉对应条目。路径相对 `apps/macos/Riffet/`。

## 1. 分工

行为跟 [HIG](https://developer.apple.com/design/human-interface-guidelines/)，外观跟 Riffet 风格。桌面的数值 Mac 与 Web 相同（Mac 为 pt，Web 为 px）。

| 跟平台 | 跟 Web |
|---|---|
| 设置是独立窗口，⌘, 打开 | 文字、间距、圆角、阴影、动效的档位 |
| 弹窗是附着在窗口上的 sheet | 弹窗（含确认与报错）的外观、四档宽度、页脚按钮的顺序与文案 |
| 右键菜单和屏幕顶部的菜单栏是系统菜单 | 应用菜单的浮层；菜单栏图标的面板；设置窗口与表单控件的外观 |
| 菜单栏快捷键与系统菜单 | 页面骨架的内容列档位与内边距；提示气泡（`.tip`） |
| 每个工具栏命令在菜单栏都有对应项，带 ⌘ 快捷键 | 选择控件的选用规则（[模式](patterns.md) §3） |
| 窗口失焦时选中态变淡（`appearsActive`） | 状态集合（[基础](foundations.md) §9） |

- 尺寸、字体与默认图标包由 `packages/contracts/src/interface-styles.ts` 定义，`pnpm gen:styles` 生成 `Theme/InterfaceStyles.swift` 的 `StyleSpec`，代码经 `DisplayPreferences.shared.style` 读取。写成 Web 变量名的取值在生成时从 Web 样式表读出。
- 主窗口的侧栏、页头和主区卡片是绘制的（`CustomWorkbench`）；单独打开的会话窗口用系统工具栏。

## 2. 基础的 Mac 写法

| 类别 | API | 规则 |
|---|---|---|
| 颜色 | `palette.*`（`pnpm gen:theme` 生成） | 业务代码不写颜色字面量。我们自己画的标记（勾选、进行中的步骤、选中的卡片）用 `palette.mark` |
| 文字 | `RiffetFont` 的角色（§2.1） | 调用处不写字号 |
| 间距 | `Space.xxs`（2）· `xs`（4）· `sm`（8）· `md`（12）· `lg`（16）· `xl`（24）· `xxl`（32） | 28 只用于 `Column.gutter` |
| 圆角 | `Radius.control` · `container` · `card` · `floating` · `menu`，取自 `style.radii` | 一律 `.continuous`；嵌套时内圆角 = 外圆角 − 内边距，最小 4 |
| 阴影 | `.elevation(.raised / .float / .floatFocus / .pop / .peek)`；AppKit 图层用 `Elevation.apply(to:dark:)` | 只有浮在内容上的东西有阴影 |
| 线 | 卡片里行与行之间一条 `line`，不出卡片；页头、面板头和浮层里的分区用 `PanelRule`（缩进的一像素 `line`）或不画；面板的页签行下不画线 | 不画满宽线；浮层外沿只有一条 0.5 的 `lineStrong` |
| 动效 | `Motion.fast` · `standard` · `expressive` | 页面与会话切换用 `ColumnCrossfade`（`CATransition`），见 [macOS 设计语言](../macos-native.md) §3.2 |
| 图标 | `Image(icon:)`：SF Symbol 名，经 `IconPack` 换成所选图标包 | 尺寸按 [基础](foundations.md) §8 的 Mac 一列：主导航 12.5、按钮与页签 13、行内 12、元信息 11 |
| 字号缩放 | `S(_:)` | 角色内部已经乘过，调用处不再乘 |

### 2.1 文字角色

角色名沿用 `RiffetFont`（`Theme/Theme.swift`），在现有的 `body`、`label`、`caption` 之外补上缺的几档。

| [基础](foundations.md) §2 的角色 | `RiffetFont` | Riffet 取值 | 来源 |
|---|---|---|---|
| 正文 | `.body` | 14 / 22 | `RiffetTextSize.base`；会话正文另按 `MarkdownStyle`：15，行高取 `style.text.readingLine`（25） |
| 界面 | `.label` | 13 / 20 | `style.text.body` |
| 次要 | `.caption` | 12 / 18 | `RiffetTextSize.xs` |
| 注脚 | `.footnote` | 11 / 16 | `RiffetTextSize.x2xs` |
| 标题 · 弹窗 | `.dialogTitle` | 16 / 24，500 | `RiffetTextSize.lg` |
| 标题 · 栏 | `.barTitle` | 13 / 20，500 | `style.text.body` |
| 代码 | `.code` | 13 / 20 | `RiffetTextSize.sm`，等宽 |

- 字重只用 `.regular` 与 `.medium`。`.semibold` 只给品牌名。
- 没有半档字号。11.5 并入 12，12.5 并入 13，10.5 并入 11；10 以下只用于图形尺寸（下拉箭头、角标），不用于文字。
- 会变化的数字加 `.monospacedDigit()`。
- 直接写 `.riffet(size:)` 只允许出现在主题层（`Theme/`）和画内容的文件（主题预览、导出图片）里，与 `check:design` 的豁免范围相同。

**现状**：

- 页面和面板的常用字号已改用文字角色。小图标、部分自绘视图和预览仍有单独的字号与内边距，剩余数量按文件记录在 `scripts/design-rules-baseline.json`。
- `packages/contracts/src/design-tokens.ts` 的 `SPACE` 缺 [基础](foundations.md) §3 列出的 20。

### 2.2 尺寸

| [基础](foundations.md) §4 | Mac |
|---|---|
| 图标按钮 28 × 28 | `IconButtonStyle(size:)` |
| 胶囊高 26 | `ChipButtonStyle` / `ChipLabel` |
| 列表行 30 | `style.layout.sidebarRow` |
| 菜单行 32 | `DrawnMenu` 的 `MenuMetric.row` |
| 分段控件 32 | `SegmentedTrack` |
| 导航栏 / 卡片头 44 | `style.layout.header` |

图标按钮默认 28 pt，紧凑图标保留原尺寸，外层至少占 24 × 24 pt。相邻按钮各自占位，页签关闭按钮的槽位在悬停前后等宽。开关和复选框保留图形尺寸，标签隐藏时也留足 24 pt 高的点击区。

开启的开关用 `primary` 作底，滑块用 `primaryFg`。禁用控件不显示按下和悬停反馈。分段选择统一使用 `SegmentedTrack`，工具栏按内容取宽，导出图片的选项均分可用宽度。减弱动态效果时选中底色直接切换。

## 3. 窗口与页面

### 3.1 工作台

| 区域 | Mac | 来源 |
|---|---|---|
| 侧栏 | 210–400，默认 `style.layout.sidebarWidth`（244）；窗口放不下侧栏 + 主区 420 + 面板时自动收起，宽度够了再展开；双击边缘恢复默认宽度。顶部只有红绿灯和侧栏开关；团队、列表头和会话在同一个滚动区。生效的筛选条件由标签表示，筛选按钮不常亮。团队、成员和筛选框展开时顶部固定，只有折叠箭头转动；头像与设置是列表下方的一行（[决定](../DECISIONS.md) 2026-12-12） | `Features/Workbench/WorkbenchView.swift`、`CustomWorkbench.swift`、`Features/Sidebar/CustomSidebar.swift` |
| 主区 | 内缩 8 的卡片；会话窗口满铺 | `Features/Workbench/CustomWorkbench.swift` 的 `CustomCard` |
| 右侧面板 | 300 到窗口宽 − 420，默认 `style.layout.rightPanel`（Riffet 320）；停靠、悬浮、全屏由用户切换 | `WorkbenchView.swift`、`InspectorFloat` |
| 终端 | 140 到 min(详情高 × 0.6，详情高 − 240)，默认 240 | `WorkbenchView.swift` |
| 阅读列 | 640–1600，默认 760（[决定](../DECISIONS.md) 2026-11-13） | `Column.width`、`Preferences.swift` |

侧栏的「团队」「会话」「项目」共用 `CustomSectionTitle`。标题为 13 pt Medium、`fg3`，文字、箭头和尾部按钮在 30 pt 行内垂直居中。悬停只改变操作控件。团队收起时两个栏目紧邻，展开时在最后一个成员和下一栏目之间留 8 pt。

「进行中」「今天」等分组用 12 pt Medium、`fg4`。两级标题共用距左边 16 pt 的文字起点（外侧 8、行内 8）。SwiftUI 和 AppKit 按同一对齐范围排字。首个日期分组上留 4 pt，后续分组上留 12 pt。会话行另按[侧栏导航](patterns.md)保留图标列。

已完成任务在图标列用 `success` 色的实心圆勾（`checkmark.circle.fill`）。任务已完成、会话仍在运行时，旋转外圈包住单个对勾。任务状态与未读、待确认等标记的优先级不变。

行内代码的浅底左右各留 4 pt，段首和自动换行后也保留。底色与正文左缘对齐，排版留白不进入复制内容。

会话过程组和工具行共用 16 pt 图标列，文字距图标列 8 pt，展开箭头紧跟标题。过程组用 3 × 3 点阵，点心相距 5 pt，中心、边中、四角直径分别为 3.6、2.7、1.7 pt。处理中一条宽亮带从左上向右下扫过，相邻斜排同时变亮，后缘逐渐淡出，每轮 1.6 秒。完成、停止或开启「减弱动态效果」时显示静态点阵。

标题、思考和工具行按 24 pt 行高连续排列。旁白和单行之间，按相邻两行文字的中心计算，目标为正文行高加 4 pt。同回合的过程组与独立回答之间再加 4 pt。行高跟随字号，额外间距跟随会话密度。正文之间仍按段距排版。

左侧章节目录的文字行高 24 pt。紧凑时圆点直径 4 pt，当前项 6 pt，中心距 12 pt，整行宽 12–24 pt。高度以当前形态的行高计算。切换形态或缩短窗口后，保持键盘焦点所在章或当前章可见。

侧边面板的当前页签用选中线标记，指针停在页签上时才显示浅底。悬浮时，把手和正文共用一层底色。整个头部高 44 pt，把手区占顶部 12 pt，剩余 32 pt 居中放 28 pt 的页签。页签距面板上沿 14 pt。边缘缩放区向内外各占 3 pt。拖动时面板跟随指针，松手后按[侧边面板](surfaces.md#31-形态与尺寸)的距离吸附。

悬浮面板覆盖窗口标题栏时，拖面板只移动面板。面板外的标题栏仍可拖动窗口。

输入框的命令和引用菜单沿输入框左缘对齐，向上或向下展开时都留 `Space.sm` 间距。菜单和输入框在同一轮布局中定位。

会话信息展示会话属性、关联任务、侧边聊天、收藏和运行情况。任务行在所有状态下都只显示编号和状态，打开任务详情后再处理交付。空分组连同分隔线一起隐藏。浮层按内容定高，超过可用高度时内部滚动。末行悬停底色与卡片底边留 `Space.sm`。

成员设置从团队成员菜单打开。工作流与互联服务器设置从命令面板打开。面板的新标签页统一提供变更、文件、插件视图和终端入口，变更统计跟随变更卡片。

会话中的提问卡沿用[审批与交互](surfaces.md#16-审批与交互)的浅底和圆角。标题获得键盘焦点时显示快捷键，编辑回答时只给输入框画焦点边线。

**现状**：Web 的右侧面板是 320–720、默认 380，终端 160–560、默认 280，这两处与 Mac 不同，也没有决定说明原因。宽度归入 `interface-styles.ts` 的 `layout` 后，两端读同一个值；Web 目前还没有接入。

文件和附件中的音视频用系统 `AVPlayerView`。视频按原比例放进文件标题下方的整个内容区，控件贴底，保留进度、音量和全屏。加载时居中显示进度指示，失败时显示原因和重试，下载入口保留在原处。打开可见的视频预览时自动播放，音频由用户启动。切走页签时暂停，切回或调整窗口大小时保持暂停。

### 3.2 页面骨架

非会话的页面（自动化、收藏、插件、统计、扩展、并行尝试）都用 `PageScaffold`（`Features/Workbench/PageScaffold.swift`）。它与 Web 的 `PageScaffold` 对应：

```swift
PageScaffold(page: .tasks, workbench: workbench, column: .document, search: search) {
    // 页面内容：只放内容，不再自己写宽度、内边距和 ScrollView
} actions: {
    PageActionButton(…)
}
```

- **页头**交给现有的 `pageChrome`，画成 `CustomPageBar`，高 `style.layout.header`，页面搜索框与筛选相邻，常用图标按钮集中排列。每个页头最多一个图文主操作，放在最右侧。已有「更多」菜单时，插件源管理、在 Web 中打开等低频操作放进菜单。
- 活动页和统计页共用居中的看板内容列。活动页的八张概览卡片按可用宽度排为四列、两列或单列，图表和进程列表与概览两侧对齐。
- **内容列**的档位与 Web 相同：`.document` 768，`.board` 1200，`.none` 由页面自己排。
- **内边距**左右 32，顶部 40，底部 64（底部给最后一项留出滚动余量）；内容列宽度不含内边距。
- 首次加载的转圈和失败后的重试用 `PageLoadState`，在内容列内居中，上下留 32 pt。已有数据时保留内容，在上方提示刷新失败。
- 一页只有一个 `ScrollView`。表单页用 `.riffetForm(embedded: true)`，只排分组卡片，滚动和内边距交给骨架。
- 已有页头的位置（并行尝试在窗口页头下）不传 `page`，骨架只排内容列。
- **一级视图**（2–5 个）：胶囊页签（`PillTab`），放在内容列顶部。视图内的筛选用 `SegmentedTrack`。
- **例外**与 Web 相同：扩展管理是目录加检查器的双栏页，只用 `pageChrome`，宽度上限 1080；新会话主页的输入框居中，宽度跟输入框走。

**现状**：并行尝试不是 `WorkbenchPage`，没有自己的页头条，标题仍由窗口的 `CustomHeader` 画。

### 3.3 设置窗口

- 设置是独立窗口（`Settings` 场景），⌘, 打开。
- 结构由应用自己画（[决定](../DECISIONS.md) 2026-12-12）：标题栏不写字，红绿灯同一行是页名（与主窗口页头同高 52）；左侧分类 220，底色 `bgSidebar`，行与主窗口侧栏行是同一个 `CustomNavRow`，顶部的搜索按分类和设置项筛选，↑ ↓ 换分类；右侧正文底色 `bgGrouped`（深色同 `bg`，浅色 `bgSubtle`），两栏之间不画竖线。窗口最小 820 × 600、默认 1000 × 820，不透出壁纸。分类保持原样（[决定](../DECISIONS.md) 2026-11-12）。打开窗口不聚焦任何控件。
- 表单用 `.riffetForm()`（`Theme/FormStyle.swift`）：列宽 720（编辑器类 sheet 传 `column: .infinity` 占满），每个 `Section` 是一张 `bgElevated` 卡片，标题在卡片上方、脚注在下方，行至少 48 高，行与行之间一条 `line`。行用 `Features/Settings/SettingsComponents.swift` 里的 `SettingsRow`、`SettingsFieldRow`、`SettingsStatusRow`，空状态用 `SettingsEmptyState`，保存反馈用 `SettingsFeedback`。
- 控件只有一套，设置窗口、表单和工作台相同：开关 `.riffetSwitch`（开为 `primary`）；选择 `FormPicker`，关着是值加下拉箭头、无边框，打开是绘制菜单样子的列表（行 32、当前项在尾部打勾，↑ ↓ 与回车可用）；分段 `FormSegmented`；滑块 `RiffetSlider`（无刻度）；输入框 `RiffetFieldStyle`。不用系统的 ⇕ 弹出框、带刻度的滑块和 `.roundedBorder`。

## 4. 浮层

### 4.1 选哪一种

| 需要（[模式](patterns.md) §2.1） | Mac |
|---|---|
| 纯图标按钮的名称和快捷键 | `.tip("名称 (⌘K)")`，同时写 `accessibilityLabel` |
| 从一个触发点执行操作，或在一组命令里选一个 | 工作台里的控件（工具栏、胶囊、行尾按钮）弹出的菜单经 `NSMenu.popUpStyled(at:in:)`，画成应用的浮层（`DrawnMenu`）。SwiftUI 里用 `ChoiceMenu`、`PageMenuButton`；会话窗口的系统工具栏里用 `ToolbarMenuButton` |
| 右键菜单 | `.contextMenu`，用系统菜单 |
| 锚定在触发点旁、改动即时生效的小块内容 | `StylePopover`（`Theme/AnchoredPopup.swift`） |
| 需要集中处理、有提交和取消的任务 | `.sheet` 加 `SheetScaffold`（§4.2） |
| 确认一次不可逆的操作 | `.confirmSheet`（`Theme/DrawnDialog.swift`，`SheetScaffold` 的确认档）；需要等待请求结果、在弹窗里显示错误的确认直接用 `SheetScaffold` 的确认档。报错用 `.noticeSheet`，要一行输入用 `.promptSheet` |
| 报告一次操作的结果 | `Toast`（§4.4） |
| 一个持续存在的状态 | `NoticeBar`（[决定](../DECISIONS.md) 2026-11-13） |
| 列表或页面没有内容 | `ContentUnavailableView`；设置里用 `SettingsEmptyState` |

- 一次操作只出现一个浮层：菜单里的命令需要更多输入时，先关菜单再开 sheet。
- 不用系统的 `.confirmationDialog`、`.alert` 和 `NSAlert`。没有 SwiftUI 视图可附着的 AppKit 流程用 `DrawnDialog`（`confirm`、`choose`、`notice`、`prompt`），像 `runModal` 一样同步返回。
- 菜单栏图标的面板是应用的浮层（`Features/MenuBar/MenuBarController.swift`），不用 `MenuBarExtra`。屏幕顶部菜单栏的每一项配 SF Symbol，开关类的项按将要做的事命名（「隐藏侧栏」「显示侧栏」）。

菜单栏面板宽 360，使用菜单圆角、单条细边和 `.pop` 阴影。磨砂和玻璃偏好下，窗口后方用一层菜单材质，覆盖 25% 的 `bgPopover`。不透明或系统降低透明度时保留实底。标题区是应用图标、名称和连接状态，点名称回到主窗口。设置与退出在右侧。

列表按待处理、运行中、通知和折叠的已完成分组，空组不占位。会话行首是 20pt Agent 标志，下行写项目和 Agent，行尾写时间或状态。待验收留在任务看板与收件箱。底部保留新建任务和快速对话。

### 4.2 弹窗（sheet）

`SheetScaffold`（`Theme/SheetScaffold.swift`）统一给出标题、正文、页脚和键盘操作，调用处只填内容和按钮。

- **宽度**与 Web 四档相同：确认 420，表单 512（默认），内容 768，工作区 1080。高度随内容，不超过窗口高减 64，超出时正文滚动。
- **结构**：
  - 标题用 `RiffetFont.dialogTitle`，可以带一句说明，用 `.caption` 和 `fg3`；
  - 左右内边距 20；页头上 20、下 12；页脚上 16、下 20。
- **页脚**：按钮靠右，主操作在最右，取消紧挨在它左边，两者同高。主操作的文字是动词加对象，标题陈述要发生的事，与 Web 相同。
- **键盘**：
  - 主操作是 `.keyboardShortcut(.defaultAction)`；
  - Esc 由 `SheetScaffold` 关闭（隐藏的 `.cancelAction` 键，没有输入框聚焦时也生效），所以取消按钮不必占用 `.cancelAction`；
  - 不可逆的确认里，危险按钮不响应 Return，Return 落在取消上（HIG：破坏性操作不做默认按钮）；
  - 打开时焦点落在第一个输入框，没有输入框时落在默认按钮。
- 点 sheet 外部不关闭。浏览类的 sheet 可以用 `SheetOutsideClick` 例外，比如插件和扩展的详情。
- **正文的底**三种：`.plain` 是 sheet 自己的底，正文过高时滚动；`.grouped` 放 `.riffetForm()`，底是 `bgGrouped`，页头页脚左右 24，与表单卡片对齐；`.flush` 给自己排版的工作区（列表加详情、编辑器加预览），正文贴边、不滚动。
- **进行中**（`busy`）：保存、删除、导出进行时，取消置灰，Esc 不响应，结束后恢复。
- 只剩关闭一个动作的 sheet（安装完成、诊断输出），关闭作为主操作，不再放取消。

**现状**：

- `ExtensionsInspector` 的页头有实时图标、未保存标记和逐项操作，放不进标题加页脚，只对齐了标题字号和内边距。迁移后从本条删除。
- `SheetScaffold` 没有页头图标位，插件详情和市场详情迁移后不再显示图标。
- `ChannelAddSheet` 的各步骤自带按钮，用无页脚的写法（`primary: nil, cancelTitle: nil`）；步骤状态上移后改用统一页脚。
- `SheetScaffold` 的 `autoFocus` 已能在打开时聚焦第一个输入框（无输入框时不空抢焦点），发布、合并与 `TagEditor` 已启用；其余表单弹窗还没逐个打开。

### 4.3 菜单与弹出层

- 工作台的菜单就是 `DrawnMenu`，取值与 Web 的菜单浮层一致：
  - 内边距 4、行高 32（带副标题的行 44，服务器状态行按[新会话](surfaces.md)两行文字的行高取 36）、分组标题 28；
  - 圆角 `style.radii.menu`，行圆角按嵌套规则取；
  - 宽 176–360，阴影 `.pop`，子菜单延迟 0.2 秒。
- 服务器菜单的范围选项、服务器名称和「管理互联…」共用同一文字起点。状态点与服务器名称行垂直居中，图标和状态点共用一列。
- 菜单项的规则同 Web：命令以动词开头；选项用名词，当前项打勾；危险项放在最后，前面加分隔线，文字用 `danger`。
- 表单里的选择用 `FormPicker`（§3.3），打开的列表与 `DrawnMenu` 同取值。

**现状**：

- `DrawnMenu` 的行内图标是 14，按 [基础](foundations.md) §8 应为 13。

### 4.4 提示与通知

- 会话底部严格拆为两层（[决定](../DECISIONS.md) 2026-12-20）：**常驻底座**（`ComposerView` 与 `ComposerDocks` 中的排队、稍后发送、目标、待办，以及 `WorkflowRunCard`、`RoomLiveTurnsStrip` 的收起态单行摘要）计入 `bottomInset`；**上方覆盖浮层**（`ComposerMenuView`、`SessionBlockageNotice`、模型列表重试提示、协作卡展开详情或侧栏/弹层，以及 `BackToBottomView` 与离屏待确认胶囊）盖在内容上，**不计入 `bottomInset`**。`SessionBlockageNotice` 沿用 `NoticeBar` 的 `stackedActions` 模式，原因与操作文字左边对齐，操作用现有 `FlowLayout` 换行。
- 会话、连接与后端级告警（连接断开/冲突、`sessionError`、提供商缺失、`RequiredAction`、启动较慢、历史告警、原生运行通知）统一归口到消息区**顶部浮层**，不再堆在 `composerDock` 中改变 `bottomInset`。原生审批与提问卡片（`InteractionCardView`）放入转录消息流末尾，滚离视野时由底部的离屏悬浮胶囊召回。

- 提示气泡统一用 `.tip`（`Theme/Tooltip.swift`），与 Web 的 `Tip` 同样子：`toast` 底、白字 12、最宽 288，在元素下方 6；停 0.6 秒出现，移到相邻元素时立即出现；按下、按键、滚动时消失，不取焦点。文字末尾括号里的快捷键画成小块。只有图标的按钮必须带 `.tip`，文字按钮不写。不用系统的 `.help`（`pnpm check:design` 拦截）。AppKit 视图用 `setTip(_:)` 代替 `toolTip`；会话正文的片段由列表的指针跟踪统一出气泡（`FragmentView.help`）。只有菜单项保留系统提示。
- `Toast` 的浮层用 `PopoverSurface`，与菜单相同（[决定](../DECISIONS.md) 2026-11-13：提示条跟随主题）。成功和失败只体现在图标颜色上。停留时间与 Web 相同：成功 2.8 秒、信息 3.5 秒、错误 6.5 秒，悬停时暂停。
- 配置、恢复会话、工具或工作流操作失败且没有持久结果时，用当前会话或所在弹窗顶部的 `.riffetToast`。诊断信息脱敏后放在「查看详情」里。悬停、查看详情、切到后台或会话被覆盖时暂停计时。切换会话时清掉旧提示。
- 顶部优先显示提供商缺失和需要操作的问题，然后是连接或启动失败、历史读取失败、运行通知。当前问题解决后显示仍需处理的下一项。输入框上方优先保留阻塞操作，模型列表暂时读不到时，有可用缓存就沿用缓存。
- 离线保留草稿编辑。入口断线时在头像菜单的服务器子菜单中重试，侧栏收起或仅对端离线时用会话头部的重连按钮。发送、停止、上传和依赖服务器的选择器在连接恢复后可用。
- 草稿的命令参数和附件校验提示用输入框上方的 `NoticeBar`，随修改清除。消息送达状态和恢复操作留在对应消息旁。
- `Toast` 出现时向 VoiceOver 播报消息，行内反馈用 `FeedbackRegion` 保证最短可见时间。

## 5. 选择控件

选用规则与 [模式](patterns.md) §3 相同，Mac 的对应如下：

| Web | 工作台 | 设置窗口与表单 |
|---|---|---|
| `Segmented` | `SegmentedTrack` | `FormSegmented`（`SegmentedTrack` 加行标题） |
| `Select` | `ChoiceMenu`，经 `popUpStyled` | `FormPicker` |
| 标题式 `Select` | `ChoiceMenu` 的标题外观（新增参数）：对象名用 `.barTitle`，无边框，后跟下拉箭头 | 同左 |
| `Switch` | `Toggle` 加 `.riffetSwitch`，开为 `primary` | 同左 |
| `UnderlineTabs` | `UnderlineTab` | 首页和 Agent 设置等页签遵循[选中线动效](components/navigation.md#选中线动效)，使用 `Motion.standard`，`accessibilityReduceMotion` 开启时直接到位 |

- 系统的 `.pickerStyle(.segmented)` 只用在工具栏里（[macOS 设计语言](../macos-native.md) §2.1）。
- 不用 `.radioGroup`。选项需要看描述或预览才能选时，用带缩略图的单选卡片。

Agent 页与模型提供商页复用同一个横向 Agent 栏；上方「默认 Agent」用 `FormPicker`，分别表达配置对象与默认值。

## 6. 组件对照

| Web（`components/ui/`） | Mac（`Theme/`） | 现状 |
|---|---|---|
| `Button` `primary` | `SolidButtonStyle(kind: .primary)` | |
| `Button` `secondary` | `SolidButtonStyle(kind: .secondary)` | |
| `Button` `ghost` / `quiet` | `SolidButtonStyle(kind: .quiet)`；行内用 `HoverRowStyle` | 弹窗的取消按钮现在用 `.secondary` |
| `Button` `danger` | `SolidButtonStyle(kind: .danger)` | |
| `SearchField` | `RiffetSearchField` | 最小高度 28，复用输入框的焦点环。浮层里的组合框保留自己的键盘操作 |
| 图标按钮 | `IconButtonStyle` | 默认 28，最小点击区 24 |
| 胶囊 | `ChipButtonStyle`、`ChipLabel` | |
| `Input` / `Textarea` | `RiffetFieldStyle` 的 `TextField`；多行 `TextEditor` 加 `.riffetEditor()` | |
| `Input` `type="date"` | `RiffetDateField`（`Theme/DateField.swift`） | |
| `Checkbox` | `.toggleStyle(.riffetCheckbox)` | |
| `Button` `link` | `.buttonStyle(.riffetLink)` | |
| `Collapse` | `DisclosureGroup`，场景根与 `.riffetForm()` 设了 `RiffetDisclosureStyle` | |
| `Progress` | `ProgressBar` | |
| `Switch` | `Toggle` 加 `.riffetSwitch` | |
| `Segmented` | `SegmentedTrack` | |
| `Select` | `ChoiceMenu` | 缺标题外观 |
| `DropdownMenu` | `popUpStyled` / `DrawnMenu` | 见 §4.3 |
| `Popover` | `StylePopover` | |
| `Dialog` | `SheetScaffold` | 新增 |
| `confirmDialog` | `.confirmSheet`、`.noticeSheet`、`.promptSheet`；AppKit 里 `DrawnDialog` | |
| `Tip` | `.tip` | |
| `toast` | `RiffetToast` / `.riffetToast` | |
| `Notice` | `NoticeBar` | |
| `Spinner` | `Spinner` | |
| `PageScaffold` | `PageScaffold` | |
| `SettingsGroup` / `SettingsRow` | `.riffetForm()`、`SettingsRow` | 卡片、行和控件都是应用画的（§3.3） |
| `EmptyState`（需要连接服务器） | `NeedsServerView`（`Features/Onboarding/`），页面与设置窗格共用 | |
| 引导页（[模式](patterns.md) §1.5） | `OnboardingColumn`、`OnboardingPrimaryButton`、`ChoiceCard`、`AgentInstallList` | 只在首次启动用；设计规范页还没有样张。`ChoiceCard` 的规则见[输入](components/inputs.md)「ChoiceCards」，Web 同名组件已有样张 |
| 设置卡片 | `SetupCard`（输入框的外形，`Radius.floating` 与 `.float` 阴影） | 设计规范页还没有样张 |

**现状**：主题编辑器的取色仍是系统 `ColorPicker`（打开系统取色面板）；分享弹窗左右两栏之间的竖线是手画的，`PanelRule` 只有横向。

新组件按 [架构](architecture.md)「改动的顺序」：先写规范，再实现，再迁移调用点，最后删掉旧写法。

## 7. 键盘、窗口与无障碍

- 快捷键：⌘, 打开设置；⌘K 打开搜索；⌘W 关闭标签或窗口。Esc 关闭最上层的浮层，焦点回到打开它的控件。Return 触发默认按钮。
- 菜单栏：工具栏和 ⋯ 菜单里的每个命令在菜单栏都有对应项，快捷键写在菜单项上，定义在 `Features/Workbench/WorkbenchView.swift` 的 `RiffetCommands`。
- 窗口失焦时，侧栏选中态退到悬停色，状态胶囊褪色，呼吸标记停住（[macOS 设计语言](../macos-native.md) §2.1）。
- 只有图标的按钮必须有 `accessibilityLabel`；装饰性的图形加 `accessibilityHidden`。
- 系统「减弱动态效果」开启时，循环动画停下，位移和缩放换成淡入淡出。

**现状**：图标按钮的名称已覆盖搜索、附件、页签和面板常用操作，尚未用 VoiceOver 逐一核对所有窗口。

## 8. 设计规范页

Mac 的规范分两处看，内容不重复：

- **Web 设计规范页的 macOS 部分**（`/design?platform=macos`，代码在 `apps/web/src/app/design/mac/`）讲规范：平台分工、数值、文字角色、组件对照、窗口与页面、浮层。数值直接读 `DESKTOP_STYLE`，并用网页画一个窗口缩样。
- **Mac 原生的设计规范页**在 Debug 版的「设置 → 外观 → 主题 → 设计规范」。独立窗口复用工作台组件，用本地示例数据。明暗只改这个窗口，字号和间距只改会话样张。窗口关闭时释放样张。当前覆盖侧栏栏目与日期标题、悬浮面板头部、搜索框和开关、章节圆点、过程组与回答。

交付前用原生样张对照真实工作台，检查以下组合。

| 场景 | 核对 |
|---|---|
| 日期分组 | 在同一侧栏展开、收起「团队」，对照相邻的「会话」或「项目」和下方分组。核对文字起点、行距、按钮中心与任务图标 |
| 悬浮面板 | 单页签和多页签下核对顶部总高。拖把手、页签、空白处并调整面板大小，检查点击和拖动是否冲突 |
| 章节目录 | 对照三章和超过窗口高度的长目录。改变窗口宽度，检查圆点、文字和键盘焦点的位置 |
| 会话过程 | 在「处理中」和「已处理」之间切换，对照点阵的明暗和位置。比较折叠和展开时的标题、思考、旁白、工具与回答。切换明暗、字号和三档间距，核对换行和段落 |

**现状**：引导页、设置卡片和其余组件状态随迁移补充。面板样张只展示头部，拖动、缩放和真实窗口内的操作在工作台验收。

改一项数值：改 `packages/contracts/src/interface-styles.ts`，运行 `pnpm gen:styles`，Web 页面跟着更新。

## 9. 落地顺序

按影响面从大到小排。每一步完成后，运行 `node scripts/check-design-rules.mjs --update` 降低基线，再删掉本文对应的「现状」条目。

1. **字号与字重**：在 `RiffetFont` 补上缺的角色；按文件把 `.riffet(size:)` 换成角色，同时收掉半档字号和 `.semibold`。先改调用最多的文件：`ConversationView`、`PublishSection`、`ExtensionsCatalog`、`ExtensionsSettingsComponents`、`FilesPanel`。
2. **按钮**：四种文字按钮与默认 28 pt 的图标按钮已统一。
3. **弹窗**：`SheetScaffold` 已建，除 §4.2「现状」所列，其余 sheet 都已迁移。
4. **页面**：已完成，六个页面都在 `PageScaffold` 上。
5. **菜单**：已完成，SwiftUI `Menu` 只剩屏幕顶部菜单栏里的子菜单，其余走 `popUpStyled`；表单里的选择是 `FormPicker`。
6. **通知**：分享和会话操作结果复用 `Theme/Toast.swift`，输入框校验复用 `NoticeBar`。
7. **设计规范页**：Mac 原生页随第 1–6 步逐节加入（§8）。
8. **尺寸归入 `layout`**：右侧面板与终端的宽高归入 `interface-styles.ts` 的 `layout`，Web 改读它。
