# Windows 客户端

补充根目录 [AGENTS.md](../../AGENTS.md)，那里的「改界面」同样适用。架构与分期契约见 [docs/WINDOWS.md](../../docs/WINDOWS.md)，设计规范见 [docs/design/system/windows.md](../../docs/design/system/windows.md)。

## 范围

- 动手前按 [Mac 客户端范围规范](../../docs/guide/mac-scope.md) §2 归类：S 系统能力 > W 工作路径 > L 本机偏好；M 管理与分析类不写原生页面，入口统一走 `Services/WebHandoffService.cs` 在系统浏览器打开对应服务器页面。
- 不在主窗口里用 WebView2 嵌入 Web 的管理页；WebView2 仅用于 Mermaid、HTML 只读预览和一期终端后端。

## 架构边界

- **C# 不解析服务端原始协议、不投影时间线、不维护会话状态机和 Outbox**。全部协议与状态逻辑留在 `apps/mobile/client`（`mingwX64` 产出 `RiffetKit.dll`），经 `Riffet.Core/Bridge/WinHostClient.cs` 订阅状态、派发命令。
- Markdown 排版复用 `crates/riffet-prose`（`riffet_prose.dll`），经 `Riffet.Core/Bridge/RiffetProseNative.cs` 调用，缺失时平滑退回纯文本渲染。
- 纯逻辑与契约模型放进 `Riffet.Core`（`net9.0`），WinUI 3 控件与 WinRT 系统能力放进 `Riffet`（`net9.0-windows10.0.19041.0`）。

## 排障

- `App/App.xaml` 在项目子目录里，必须在 `Riffet.csproj` 中从 `Page` 移除并声明为 `ApplicationDefinition`。否则应用缺少 WinUI 的 XAML 元数据，能编译但启动时加载 `XamlControlsResources` 会退出。用 `dotnet msbuild Riffet.csproj -getItem:ApplicationDefinition` 核对入口。

- 无打包模式下，`dotnet publish` 可能漏掉 `Riffet.pri` 和各子目录的 `.xbf`。从发布 ZIP 解压到空目录启动检查，保留 `PublishWinUIResources`，避免复制构建目录里的 WebView2 用户数据。

## 界面

- 行为遵循 Windows 11 Fluent（`Ctrl` 快捷键、独立设置窗、托盘常驻、自定义标题栏右侧窗口按钮），外观遵循 Riffet 单一风格。
- 颜色、字号、间距、圆角和快捷键统一读取 `Theme/Generated/*.g.cs`（由 `pnpm gen:windows-tokens` 生成），禁止在业务代码里手写色值和零散数字。
- 输入框与终端仅在中文 IME 非组合态响应 `Enter` 发送。
