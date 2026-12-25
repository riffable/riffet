# Windows

本文把[基础](foundations.md)、[模式](patterns.md)和组件落到 Windows 11（WinUI 3 + Windows App SDK）：每条语义在 Windows 上用哪个控件或 API、取什么值、哪里按平台习惯而与 Web/Mac 不同。Windows 与 Mac 一样只实现 Riffet 一种风格，视觉取值与 Web/Mac 同源，行为遵循 Windows Fluent 设计规范。

路径相对 `apps/windows/Riffet/`。

## 1. 分工

行为跟 Windows 11 Fluent，外观跟 Riffet 风格。桌面数值与 Web/Mac 一致（Windows 为 DIP，与 Web px、Mac pt 一一对应）。

| 跟平台（Windows Fluent） | 跟 Web / Mac（Riffet 风格） |
| --- | --- |
| 自定义标题栏保留右侧最小化/最大化/关闭系统按钮（`ExtendsContentIntoTitleBar`） | 文字、间距、圆角、阴影、动效档位（由 `pnpm gen:windows-tokens` 生成） |
| 快捷键主键用 `Ctrl` 替代 `⌘`，设置窗 `Ctrl+,`，命令面板 `Ctrl+K` / `Ctrl+Shift+P` | 弹窗外观、四档宽度、页脚主按钮居右顺序与文案规则 |
| 设置为独立 `SettingsWindow`，关闭主窗退回系统托盘而非退出 | 侧栏、页头、主区卡片、停靠/悬浮右侧面板与终端区域比例 |
| 右键菜单、系统托盘图标与 Toast 通知使用原生 WinUI/WinRT 控件 | 应用内自定义表单控件（`RiffetButton`、`RiffetSwitch`、`RiffetCard`、`NoticeBar`） |
| 窗口失焦时降低标题栏和选中项强调度；支持 Mica 背景材质 | 状态集合（悬停、按下、焦点可见、禁用、加载、空、错误）与无障碍对比度 |

- 主题色板、间距、字号、圆角和快捷键均由 `scripts/gen-windows-tokens.ts` 从 `packages/contracts/src/` 生成至 `Theme/Generated/*.g.cs`，业务代码禁止手写色值和零散数字。

## 2. 基础的 Windows 写法

| 类别 | API | 规则 |
| --- | --- | --- |
| 颜色 | `ThemeManager.Current.Palette.*`（由 `Palette.g.cs` 提供） | 业务代码不写 `#RRGGBB` 字面量；语义强调标记用 `Mark`，危险操作用 `Danger` |
| 文字 | `RiffetFont` 角色（`Body` / `Label` / `Caption` / `Footnote` / `DialogTitle` / `BarTitle` / `Code`） | 调用处不手写字号；等宽数字使用 `Typography.NumeralAlignment="Tabular"` |
| 字体族 | 界面正文用 `Segoe UI Variable` / `Microsoft YaHei UI`；代码与终端用 `Cascadia Mono` / `Consolas` | 随系统 DPI 缩放，不使用半档字号 |
| 间距 | `DesignTokens.Space`（`Xxs`=2、`Xs`=4、`Sm`=8、`Md`=12、`Lg`=16、`Xl`=24、`Xxl`=32） | 与 Web/Mac 档位一一对应 |
| 圆角 | `InterfaceStyles.Riffet.Radii`（`Control`、`Container`、`Card`、`Floating`、`Menu`） | 嵌套卡片内圆角 = 外圆角 − 内边距，最小 4 |
| 阴影与层次 | `ElevationHelper`（`ThemeShadow` + `LineStrong` 1px 描边） | 只有浮在内容之上的浮层、命令面板和悬浮检查器带阴影 |
| 动效 | `DesignTokens.MotionMs`（`Fast` / `Standard` / `Expressive`） | 响应 Windows「关闭动画」系统无障碍设置（`UISettings.AnimationsEnabled`）时自动降为 0ms |
| 图标 | `IconGlyphs`（Segoe Fluent Icons + Riffet 自定义向量路径，统一 1.25px 视觉描边） | 导航 13、按钮与页签 13、行内 12、元信息 11 |

## 3. 窗口与工作台

与 [macOS](macos.md) §3 保持同等结构与响应式断点：

- **标题栏**：使用 `ExtendsContentIntoTitleBar = true` 与 `AppWindow.TitleBar.SetDragRectangles`，在系统窗口按钮左侧保留拖拽区；顶栏不重复放置品牌名。
- **侧栏**：宽度 210–400 DIP，默认 244 DIP；窗口放不下侧栏 + 主区 420 + 面板时自动收起，双击分隔条恢复默认宽度。顶栏依次放置服务器范围选择器（硬盘/地球/单台胶囊）、全局搜索与侧栏折叠按钮；下方为「新会话」、团队分组与会话列表（支持按时间平铺和按项目分组）。底部固定当前连接状态与设置入口。
- **主区**：内缩 8 DIP 的圆角卡片，阅读列默认 760 DIP（范围 640–1600 DIP）。独立会话窗口主区满铺。
- **右侧检查器面板**：300 DIP 至窗口宽 − 420，默认 320 DIP；支持停靠、悬浮窗口和最大化三种形态，页签统一承载变更、文件、插件视图与远程浏览器。
- **底部终端区**：默认 240 DIP（最小 140，最大为详情高 × 0.6）。

## 4. 平台特有的交互与无障碍

- **高 DPI 与多显示器**：声明 Per-Monitor V2 DPI 感知（`app.manifest`），所有自定义绘制（如终端画布、分割拖拽区）按当前窗口 `XamlRoot.RasterizationScale` 换算像素。
- **键盘导航与焦点**：全工作台支持 `Tab` / 方向键遍历与 `UseSystemFocusVisuals` 一致的清晰焦点外框；`Esc` 依次关闭浮层、命令面板、悬浮检查器，不误关主窗口。
- **中文输入法（IME）**：输入框与终端仅在非组合态（Composition 结束）响应 `Enter` 发送，避免候选词确认误发消息。
- **系统托盘与关闭语义**：点主窗关闭按钮默认隐藏至系统托盘（保留偏好开关可改为直接退出），托盘图标单击唤起轻量收件箱/状态面板，双击恢复主窗。
