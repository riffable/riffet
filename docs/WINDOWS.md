# Riffet Windows 客户端

原生 Windows 桌面客户端（WinUI 3 + Windows App SDK + C#/.NET 9），面向 Windows 10 2004+ / Windows 11（当前完整构建为 x64）。它与 `apps/macos` 遵循同一套桌面产品原则：**系统能力排在最前，工作路径原生实现并与 Web/Mac 对齐，管理与分析类页面统一经 `WebHandoff` 在系统浏览器一步打开**（见 [Mac 客户端范围规范](guide/mac-scope.md)，下文「桌面范围」）。

与 macOS 最大的环境差异在于服务端运行方式：当前 `apps/server` 及 `riffet-mux`、`riffet-process`、`riffet-index`、`riffet-changes` 均为 Unix-only，本机运行通过 WSL 2 承担（[WSL 指南](guide/wsl.zh-CN.md)）。因此 Windows 客户端定位为**「多服务器远端客户端 + 本机 WSL 2 服务托管器」**，不把原生 Win32 服务端作为前置条件。

本文是 Windows 客户端的设计契约，是 [MACOS.md](MACOS.md) 与 [MOBILE.md](MOBILE.md) 的姊妹篇；界面规范见 [Windows 设计规范](design/system/windows.md)。

## 0. 结论

1. **界面用 WinUI 3（Windows App SDK + C#/.NET 9）原生实现，不复用手机版 Compose 界面，不用 Electron/Tauri 套壳 Web。**
   WinUI 3 直接提供 Windows 11 Mica/Acrylic 背景、自定义标题栏、原生中文 IME、ClearType 文字渲染、高 DPI 混合缩放，以及零胶水调用的 WinRT 系统能力（Toast 可操作通知、Windows Hello、`Windows.Graphics.Capture`、UI Automation、系统自带 WebView2）。
2. **共享核心继续复用 KMP，不在 C# 里重写协议与时间线投影。**
   `:contracts`、`:core`、`:client`、`:terminal` 的 `commonMain` 仅依赖 3 个 JetBrains 官方库（`ktor-client-core`、`kotlinx-coroutines-core`、`kotlinx-serialization-json`），全部原生支持 `mingwX64`。通过 `mingwX64` 产出共享库 `RiffetKit.dll`，对 C# 暴露极窄的 C ABI 门面（`WinHost`）。
3. **窄 C ABI 门面替代 SKIE。**
   SKIE 仅面向 Apple（Obj-C/Swift）。Windows 侧不在 C ABI 上做上百个类的 1:1 投影，而是在 `client/src/mingwX64Main/kotlin/riffet/win/` 暴露 `WinHost` 门面：命令派发与增量状态快照走 JSON 信封，终端字节流与附件走原始字节指针，宿主能力（凭据、设备操作、原始 deflate）经同步函数指针表注入。
4. **Markdown 排版复用 `crates/riffet-prose`。**
   `riffet-prose` 为纯 Rust 且已有 C 头文件 `crates/riffet-prose/include/riffet_prose.h`，构建为 `riffet_prose.dll` 后由 C# `[LibraryImport]` 直接调用，缺失时平滑退回纯文本渲染。
5. **桌面范围对齐 Mac：只做 S / W / L，M 类零冻结页。**
   不复刻 macOS 历史上遗留的 M 类冻结页面（统计、扩展、自动化、大片服务器设置页），所有管理与分析入口直接通过 `WebHandoff` 换取一次性 `#handoff=<code>` 在系统默认浏览器打开目标服务器页面。局部只读预览（Mermaid、HTML 报告）按需使用系统自带的 WebView2。
6. **本机服务托管面向 WSL 2，远端直连同等一等公民。**
   启动时探测默认 WSL 2 发行版内的 `~/.local/share/riffet/daemon.json`（经 `\\wsl.localhost\<distro>\...`），存活即接管并完成本机免配对；未安装或未启动时提供一键安装/托管启动，也可跳过 WSL 直接配对远端 Linux/Mac 服务器。
7. **终端分两期演进，预留 `ITerminalSurfaceBackend` 接口。**
   M1 先以局部 WebView2 承载与 Web 同源的 `xterm.js` 快速保证中文 IME、选区与无障碍可用；同时 `:terminal`（5,200 行纯 Kotlin VT 引擎）已纳入 `mingwX64` 目标，后续可直接替换为 Win2D 原生绘制后端。
8. **以未签名的 x64 ZIP 独立分发，后续计划接入 Velopack 自动更新、Azure Trusted Signing 和 Winget。**
   与 macOS 不进 App Store 沙盒同理，采用非打包模式（`WindowsPackageType=None`），避免 MSIX 文件系统虚拟化干扰访问任意项目目录、`wsl.exe` 托管、全局热键与唤起外部编辑器。

## 目标与非目标

**目标**

- 打开即用：远端服务器配对与切换体验和 Mac 一致；已装 WSL 2 时自动发现或托管本机服务，免扫码免手填令牌。
- 对话时间线、交互卡片、模型参数、Outbox 幂等发送与多服务器路由完全复用 `:client`/`:core`/`:contracts`。
- 具备完整的 Windows 桌面系统能力：托盘常驻与快速面板、Toast 可操作通知、Windows Hello 验证、全局快捷提问、语音输入、`riffet://` 协议、资源管理器右键菜单，以及 Windows 作为 Agent 设备（T0/T1）。
- 长转录虚拟化滚动流畅，流式输出仅更新变化行。
- 自动化 CI（`windows-latest`）与一条发布命令产出签名安装包、Velopack 更新源及 Winget 清单。

**非目标**

- 不在本项目内重写原生 Win32 服务端（`riffet-mux` ConPTY、`riffet-process`/`index`/`changes` Win32 移植属于独立服务端轨道）。
- 不做 Microsoft Store 沙盒版。
- 不支持 Windows 10 2004 以前的系统与 32 位 x86。
- 不在主窗口里用 WebView2 嵌入 Web 的管理页或整页套壳。
- 不为 Windows 发明独立服务端协议；服务端只做 `'windows'` 平台枚举等最小向后兼容增量。

## 架构

```text
┌─ Riffet.exe (Windows 10 2004+ / Windows 11, x64 & arm64) ──────────────┐
│  WinUI 3 + Windows App SDK 1.6+ (.NET 9, Unpackaged)                   │
│    ├─ 主窗口：自定义标题栏 / 侧栏 / 阅读列 / 停靠与悬浮检查器 / 终端     │
│    ├─ 系统集成：托盘面板、Toast 通知、Windows Hello、热键、riffet://     │
│    ├─ 设备能力：Windows.Graphics.Capture / UI Automation / SendInput   │
│    └─ 局部只读视图：WebView2（Mermaid / HTML 预览 / 终端一期后端）       │
│         │ [LibraryImport("RiffetKit")]     │ [LibraryImport]           │
│         ▼                                  ▼                           │
│  RiffetKit.dll (KMP mingwX64 sharedLib)   riffet_prose.dll (Rust C ABI)│
│    └─ :client ⊃ :core ⊃ :contracts ⊃ :terminal                         │
└────────────────────────────────────────────────────────────────────────┘
        │ HTTP + SSE + WebSocket, Authorization: Bearer <device token>
        ▼
┌─ riffet server（远端 Linux / Mac，或本机 WSL 2 守护进程）──────────────┐
│  Fastify + node:sqlite, tmux/PTY → 各 Agent CLI                        │
└────────────────────────────────────────────────────────────────────────┘
```

**边界规则**：C# 不解析服务端原始协议、不投影时间线、不维护会话状态机和 Outbox。这些全部留在 `:client`/`:core` 中；C# 只负责界面渲染、Windows 平台能力、凭据保管、WSL 2 进程托管和把用户交互转成 `WinHost` 命令。

## Kotlin 侧改造（`mingwX64`）

| 编号 | 位置 | 改动 |
| --- | --- | --- |
| W1 | `apps/mobile/contracts`、`core`、`terminal` | `build.gradle.kts` 增加 `mingwX64()` target；`core` 增加 `mingwX64Main` 的 `platformUiLocale()`（Win32 `GetUserDefaultLocaleName`） |
| W2 | `apps/mobile/client/build.gradle.kts` | 增加 `mingwX64 { binaries.sharedLib { baseName = "RiffetKit"; export(:contracts, :core, :terminal) } }`；`mingwX64Main` 引入 `ktor-client-winhttp`（`libs.versions.toml` 同步登记） |
| W3 | `apps/mobile/client/src/mingwX64Main/kotlin/riffet/` | 补齐 24 个 `expect` 实现：Win32 文件目录（`%LOCALAPPDATA%\Riffet` 原子替换）、`TimelineClock`（`GetSystemTimeAsFileTime` + 时区偏移）、`L10n`（系统区域）、`Platform`（`GetComputerNameW`、JSON 持久化偏好）、`Outbox`（每条原子文件）、`TranscriptIndex`（桌面 `MemoryTranscriptIndex`，与 Mac 一致）、`SyncWindow.MAC`、`DeflateRaw`（经宿主回调 .NET `DeflateStream`）、`TransportPins`（`WinHttp` 引擎 + 宿主证书固定钩子） |
| W4 | `apps/mobile/client/src/mingwX64Main/kotlin/riffet/win/` | `WinHost.kt`（装配 `RiffetConnection`、`SessionStore`、`ListsFeed`、`InboxStore`、`SessionMarks`、`PluginHub`、`TimelinePresenter`、`TerminalConnection`、`DictationController` 与 `WinDevice`）、`WinDevice.kt`（T0/T1 设备通道与两层开关策略）、`WinCAbi.kt`（`@CName` 导出的窄 C ABI） |

### WinHost C ABI 协议

所有导出符号以 `riffet_win_` 为前缀，UTF-8 编码，调用方须用 `riffet_win_free_string` 释放返回字符串：

| 函数 | 作用 |
| --- | --- |
| `int32_t riffet_win_abi_version(void)` | 返回 ABI 版本号（当前 `3`），启动时强校验 |
| `int64_t riffet_win_create(const char *config_json)` | 创建宿主实例（指定数据目录、设备名、应用版本），返回非零句柄 |
| `void riffet_win_destroy(int64_t handle)` | 取消协程作用域、关闭连接与终端会话并释放句柄 |
| `riffet_win_set_callbacks` | 注册事件、终端字节、凭据、设备操作、Windows Hello 和浏览器帧回调。参数顺序以 `RiffetKitNative.cs` 和 Kotlin 生成的头文件为准 |
| `char *riffet_win_dispatch(int64_t handle, const char *command_json)` | 执行宿主命令（`connect`、`disconnect`、`pair`、`selectSession`、`createSession`、`sendMessage`、`stopSession`、`respondInteraction`、`openTerminal`、`resizeTerminal`、`closeTerminal`、`refreshLists`、`setDeviceControl` 等），返回 `{ok, data?, error?}` JSON |
| `char *riffet_win_query(int64_t handle, const char *query_json)` | 同步读取连接与会话摘要（`summary`） |
| `int32_t riffet_win_terminal_send(int64_t handle, const char *terminal_id, const uint8_t *bytes, int32_t len)` | 终端键盘/粘贴原始字节直通发送，不经 JSON |
| `void riffet_win_free_string(char *ptr)` | 释放由 `dispatch`/`query` 返回的 C 字符串 |

异步状态更新经 `on_event(user_data, event_type_utf8, payload_json_utf8)` 从后台协程投递到 C#，C# 通过 `DispatcherQueue.TryEnqueue` 切回 UI 线程更新视图模型。高频流式转录由 Kotlin 侧 `TimelinePresenter` 先合并再推送。

会话命令携带 `baseUrl`。发送、停止和更改模型或审批方式时，共享层核对当前会话的 `sessionId`，通知回复用 `replyFor` 指定目标。新建会话随请求提交首条消息。同一项目和草稿在回执丢失后重试时复用 `submissionId`。发送以共享发件箱的接收结果为准，明确拒绝时保留输入。

`composer` 事件给出当前模型、参数、审批选项和能否停止。模型和参数选项的 `id` 是可直接传给 `setModel` 的完整值。界面按服务器和会话筛选事件，草稿随打开的标签和有限的关闭历史保留在内存中。

### 多服务器与窗口

`pair` 只签发令牌。宿主确认服务器选择仍有效后才保存，并清除旧配对缓存。WSL 只对已保存的同一发行版和地址复用令牌，换端口后清除旧地址凭据。

会话、项目文件、Git、终端、附件和浏览器属于工作对象。C# 传入入口地址及对象 ID，宿主校验后由共享请求层解析所属服务器。新会话只提交用户覆盖的选项。切服、关闭窗口或移除链接时，旧窗口的事件不能写入新窗口。

主窗口维护列表、设备通道和通知。独立窗口复用共享路由和缓存，单独订阅会话流。窗口标识随每次打开变化，关闭时释放订阅并把草稿交还主窗口。审批按会话、来源、请求 ID 和版本匹配，通知和会话卡片共用提交状态。

WSL 是本机环境，手动连接前先核验发行版和服务实例。设备控制按服务器和设备配对记录授权，重新配对需要重新确认。主题、排版、快捷键是本机偏好。听写使用入口的识别服务。

### 输入和检查器

首页有草稿时，项目列表刷新不会改变发送目标。项目不可用时保留草稿，等待用户重新选择。独立窗口有未发送内容或正在听写时，切换服务器会先回到该窗口。

- 上传和另存使用同步文件句柄。接收端只在持有当前会话附件时读取，成功后才替换目标文件。图片预览按需加载。
- 文本保存携带读取时的版本。冲突保留编辑内容，离开项目后禁止写入旧目标。编辑缓冲仅在应用运行期间保留。
- 终端只加载内存里的 xterm 页面。浏览器面板订阅会话所属的浏览器插件，JPEG 走独立二进制回调，离开面板就停止接收。
- 终端输入以共享层的准入结果为准，连接尚未就绪时不把按键计为已送达。

## 服务端与契约增量

| 编号 | 文件 | 改动 |
| --- | --- | --- |
| S1 | `packages/contracts/src/devices.ts`、`schema/devices.ts` | `DEVICE_PLATFORMS` 与 `DevicePlatformSchema` 新增 `'windows'` |
| S2 | `packages/contracts/src/service-monitor.ts`、`apps/server/src/monitor.ts` | `ClientMetricsPlatform` 新增 `'windows'` |
| S3 | `apps/server/src/riffet-mcp/devices.ts`、`window.ts` | 设备上报校验接受 `'windows'`，`isWindowDevice` 将 `'windows'` 与 `'mac'` 同等视作桌面窗口设备 |
| S4 | `scripts/build-prose.mjs` | 新增 `--windows` 选项，在 Windows 构建并暂存 `bin/prose/riffet_prose.dll` |

## 桌面范围与 WebHandoff

遵循 [Mac 客户端范围规范](guide/mac-scope.md) 的四类归类：

- **S 系统能力**：托盘常驻与快速面板、Toast 可操作通知、Windows Hello、全局快捷提问、语音听写、WSL 2 服务托管、`riffet://`、资源管理器右键菜单、Windows 作为 Agent 设备（T0/T1）。
- **W 工作路径**：侧栏（服务器范围、时间平铺/项目分组、团队、搜索）、多标签页/多窗口、新会话与设置卡片、流式转录（`riffet_prose.dll`）与审批卡片、输入框（模型/思考档位/Fast/Max/工具组/附件/引用）、右侧停靠与悬浮检查器（变更 diff/暂存/提交/审阅/历史、文件、终端、远程浏览器）、命令面板（`Ctrl+K` / `Ctrl+Shift+P`）。
- **L 本机偏好**：独立 `SettingsWindow`（`Ctrl+,`），含通用、外观与主题、侧栏与排版、快捷键、通知、终端、文件与外部编辑器、连接与 WSL 托管、更新与关于。
- **M 管理与分析**：零原生页面。所有入口（统计、扩展、插件管理、自动化、收藏夹页、模型协作、任务看板以及服务器端设置分区）由 `Services/WebHandoff.cs` 统一向当前服务器取一次性配对码，用默认浏览器打开 `<serverUrl><path>#handoff=<code>`（2 秒超时或失败则不带码打开）。

## 本机 WSL 2 托管与免配对

| 启动现场 | 客户端行为 |
| --- | --- |
| 默认/已选 WSL 发行版内 `daemon.json` 指向的服务存活且 `/health` 的 `instanceId` 一致 | 直接接管，界面标注托管方（`wsl`）；读取同目录 `access-token`（需要鉴权时）经 `/api/pairing/code` + `/api/devices/pair` 换长期设备令牌，存进 Windows Credential Manager |
| 已安装 WSL 2 且已装 `riffet`，但服务未运行 | 显示设置卡片，提供「在 WSL 中启动服务」与「改连远端服务器」 |
| 已安装 WSL 2 但未装 `riffet` | 提供一键调用 WSL 安装脚本引导，或直接配对远端服务器 |
| 未安装 WSL 2 | 不强制要求安装，直接作为多服务器远端客户端进入配对引导 |

无论哪种现场，主窗口都直接打开完整工作台，无服务器时仅在新会话页输入框位置展示 `SetupCard`（服务器 · Agent · 项目），与 [设计决定](design/DECISIONS.md) 2026-11-18 一致。

## 工程、构建、签名与分发

- **目录**：`apps/windows/`（`Riffet.sln`、`Riffet/` 主程序、`Riffet.Tests/` 核心单元测试、`scripts/` 构建与发布脚本、`packaging/winget/` 清单模板）。
- **设计变量生成**：`scripts/gen-windows-tokens.ts`（`pnpm gen:windows-tokens` / `pnpm gen:windows-tokens:check`）从 `packages/contracts/src/` 单一信源生成 `Theme/Generated/*.g.cs`（配色、间距、圆角、字号、桌面样式与 Windows 快捷键）。
- `ci-windows.yml` 和 `release.yml` 的 Windows 构建都在 `windows-latest` 上编译 `RiffetKit.dll`、`riffet_prose.dll` 和 WinUI 3 应用，打包并检查 ZIP，再运行 `Riffet.Tests`。
- [GitHub Releases](https://github.com/riffable/riffet/releases) 提供未签名的 `Riffet-<版本>-win-x64.zip`。手动解压后运行 `Riffet.exe`，Windows 可能显示 SmartScreen 提示。终端和 HTML 预览使用本机 WebView2。更新时需手动下载新版。
- 本地打包时，从仓库根执行 `pwsh -File apps/windows/scripts/release.ps1 -ZipOnly`，ZIP 写入 `build/windows/dist`。
- 需要内置 WebView2 时，用 `-WebView2RuntimePath` 指向已解压的 x64 Fixed Version 目录，解压后运行 `Start Riffet.cmd`。
- 本地省略 `-ZipOnly` 时可用 Velopack 生成安装器和 `releases.win.json`。签名还需要签名证书服务配置、签名工具和权限。这些产物和 Winget 清单尚未纳入发布流程。

## 分期与验收

| 分期 | 范围 | 验收标准 |
| --- | --- | --- |
| **M0 架构与核心打通** | 契约增量、`:contracts`/`:core`/`:client`/`:terminal` 开启 `mingwX64` 导出 `RiffetKit.dll`、`WinHost` C ABI、`riffet-prose` Windows 构建、设计变量生成器、WinUI 3 工程骨架与桥接层 | Linux 交叉编译 `mingwX64` 与 `RiffetKit.dll` 通过；服务端与生成校验全绿；Windows CI 编译通过 |
| **M1 工作路径（W + L）** | 侧栏、会话转录与审批、输入框、变更/文件/终端/浏览器检查器、命令面板、独立设置窗与 `WebHandoff` | 在 Windows 11 实机连远端服务器完成日常编码会话，长转录滚动流畅 |
| **M2 系统能力（S）与 WSL 托管** | 托盘常驻与快速面板、Toast 可操作通知、Windows Hello、全局热键快速提问、语音听写、WSL 2 托管与免配对、`riffet://` 与右键菜单 | 关窗后台审批可用，WSL 2 现场自动接管并免配对 |
| **M3 设备能力（T0/T1）** | `window.capture`、剪贴板、`open_url`、UIA 读屏、`SendInput` 操作、应用启动与两层授权开关 | 远端 Agent 通过 Riffet MCP 静默截窗与受控操作生效 |
| **M4 发布与验收** | Azure Trusted Signing、Velopack 更新验证、Winget 提交、多屏高 DPI / 中文 IME / 断网恢复实机验收 | 一条发布脚本产出可自动更新的签名安装包 |

## 实现记录

- **2026-12-30** 发布流程将未签名的 Windows x64 ZIP 列为必需产物，并将其校验和写入 `SHA256SUMS`。Windows 11 实机、签名、Velopack 安装升级和 Winget 发布仍待验收。

- **2026-12-26** 在 Windows 10 x64 上通过了 45 项核心测试，确认未签名 ZIP 可从空目录解压启动。已生成 Velopack 安装程序和更新清单，签名、安装升级和 Winget 发布待验证。
- 工作台连到隔离的 Riffet 服务端，实测配对、新建会话、收发附件、拒绝审批、会话移出和移回、文件冲突保护、Git 提交与终端回显。模型使用测试回复。浏览器用模拟画面验证通信，听写用合成音频验证传输。
- 实机验收还需覆盖 Windows 11、WSL 2、Windows Hello、麦克风、设备控制、长时间滚动、多屏高 DPI、中文输入法和断网恢复。

- **2026-12-25**：完成方案定稿、设计规范文档、契约 `'windows'` 平台增量、KMP `mingwX64` 目标与 `WinHost` C ABI、`riffet-prose` Windows 构建脚本、Windows 设计变量生成器、`apps/windows/` WinUI 3 全套源码（桥接、工作台、W+L 页面、S 系统能力、WSL 托管与 T0/T1 设备控制）以及 `ci-windows.yml` / Velopack / Winget 发布骨架。待 Windows 11 实机完成 WinUI 3 界面与系统能力验收。
