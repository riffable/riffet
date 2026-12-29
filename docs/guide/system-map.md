# Riffet 分层架构与五端现状

Riffet 把会话和工作文件留在运行 Agent 的机器上。五个客户端通过同一套服务端接口读写。团队、看板和工作流可以发起会话，文件、终端和设备也有各自的操作通道。多机互联时，每台服务器仍独立管理自己的对象和权限。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/architecture/map-dark.svg">
  <img src="../assets/architecture/map-light.svg" alt="六层架构。Web 和四个原生端经接入层使用工作台，工作台分六组对照各端入口。会话核心负责投递与同步，执行层接入 Agent、工具和插件，数据与运行层保存状态并托管进程。详见下表。" width="100%">
</picture>

[客户端](#1-客户端) · [接入与路由](#2-接入与路由) · [工作台](#3-工作台) · [会话核心](#4-会话核心) · [执行与扩展](#5-执行与扩展) · [数据与运行](#6-数据与运行) · [新需求放哪里](#新需求放哪里)

图按职责分层。一次操作只经过需要的模块。追一条消息看[会话读写图](architecture.md#2-session-core)，查代码能否互相导入看[服务端八级依赖](architecture.md#服务端分层)，定位进程看[运行时图](architecture.md#7-运行时)。

## 1 客户端

| 端 | 界面 | 共享边界与本机能力 |
| --- | --- | --- |
| [Web](../WEB.md) | React · PWA | [工作台](../../apps/web/src/app)负责页面、标签与分栏。[同步引擎](../../apps/web/src/sync)维护行与 IndexedDB 缓存。管理页、完整编辑器和独立分享页在这里。 |
| [Mac](../MACOS.md) | SwiftUI · AppKit | [原生界面](../../apps/macos/Riffet/Features)经 SKIE 调用 RiffetKit。可接管或托管本机服务，有菜单栏审批、全局提问、Spotlight、快捷指令和小组件。 |
| [iOS](../IOS.md) | SwiftUI · UIKit | [iPhone 与 iPad](../../apps/mobile/iosApp/Riffet/Features)经 RiffetKit 读写。APNs 可直接处理审批，另有实时活动、小组件、快捷指令和分享扩展。 |
| [Android](android-architecture.md) | Compose | [shared](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui) 负责界面，[androidApp](../../apps/mobile/androidApp) 负责前台同步、通知、设备执行和插件装配。支持平板与折叠屏。 |
| [Windows](../WINDOWS.md) | WinUI 3 · .NET | [WinHostClient](../../apps/windows/Riffet.Core/Bridge/WinHostClient.cs) 经 C ABI 调用 RiffetKit.dll。[原生界面](../../apps/windows/Riffet/Features)可连远端或托管 WSL 2 服务。托盘、全局提问、Hello 等系统能力的实测范围见 Windows 文档。 |

四个原生端共用 Kotlin Multiplatform 的 [contracts](../../apps/mobile/contracts)、[core](../../apps/mobile/core) 和 [client](../../apps/mobile/client)。SessionStore 管理会话状态，SessionComposer 管理输入，SessionSync 管理增量。Web 与服务端共用 [timeline](../../packages/timeline) 的行规则，Kotlin 用同一批样本核对自己的实现。

## 2 接入与路由

| 模块 | 机制 | 负责什么、边界在哪里 |
| --- | --- | --- |
| [身份与配对](../TRANSPORT-SECURITY.md) | 发现 · TLS · 凭据 | `discovery.ts`、`pairing.ts`、`auth.ts` 和 `access` 管 mDNS、一次性配对、浏览器会话、设备令牌和撤销。客户端本机密钥由系统保管。 |
| [接口与契约](../../packages/contracts/src) | HTTP · SSE · WS | [routes](../../apps/server/src/routes) 翻译请求。TypeScript 定义数据，进入 schema 的部分生成快照和兼容样本。终端字节、会话增量、列表通知各用自己的协议。 |
| [服务器互联](../SERVER-LINKS.zh-CN.md) | 直连 · 隧道 · 转发 | [links](../../apps/server/src/links) 管邀请、对端身份、SSH 隧道、路由策略、端口与[远程作业和传文件](../REMOTE-EXEC.md)。客户端也可分别直连多台服务器。 |
| [其他入口](../../apps/server/src/cli) | CLI · IM · Webhook | CLI 管服务、配对、链接和会话。[channels](../../apps/server/src/channels) 将机器人消息绑定到会话，回传答复与审批。[Webhook](../WEBHOOKS.md) 触发成员运行。Agent 调用工具见第 5 层。 |

按[多服务器规范](multi-server.md)选目标。A 类会话、项目、任务等工作对象带服务器身份，操作回到对象所在机器。B 类环境配置在目标机器管理。C 类个人偏好和助理、D 类推送和听写等入口服务取自入口服务器。经链接的请求由 [policy.ts](../../apps/server/src/links/policy.ts) 决定是否受理，禁止再次转发。

## 3 工作台

按 2026-12-29 工作树核对。每行比较用户能直接进入的功能。**已有**表示查到主要操作入口，**部分**表示只覆盖其中一段，**网页**表示该端交给 Web 处理，**待补**取自[待同步表](../PARITY.md)，**未见**表示尚未定位到专用入口，**无关**表示明确不适用。表中按源码判断，实机验收和发布情况见各端文档。

服务端短路径相对 [apps/server/src](../../apps/server/src)。同一行的辅助操作可能有差异。桌面管理功能按[桌面分工](mac-scope.md)走 Web，Mac 既有原生管理页只修缺陷。网页分工和直接跳转分开核对。

### 会话与输入

| 模块 | Web | Mac | iOS | Android | Windows | 实现位置与差异 |
| --- | --- | --- | --- | --- | --- | --- |
| [项目与新会话](../PROJECTLESS-TASKS.md) | 已有 | 已有 | 已有 | 已有 | 已有 | `routes/projects.ts` 管项目，`task-workspaces` 为无项目任务分配目录。手机和 Windows 也有无项目入口。 |
| [列表与搜索](../LIST-SYNC.md) | 已有 | 已有 | 已有 | 已有 | 部分 | `routes/sessions.ts` 管列表、归档和删除，`search` 管全文检索。Windows 有侧栏与命令面板。 |
| [草稿与发送](../COMPOSER.md) | 已有 | 已有 | 已有 | 已有 | 已有 | 客户端管草稿、附件和待发记录，服务端管队列、回执及[引导](../STEER.md)。运行中能否引导取决于驱动。 |
| [上下文引用](../SESSION-REFERENCES.md) | 已有 | 已有 | 已有 | 已有 | 未见 | `context-references` 保存引用快照。文件候选取自项目，引用其他会话与给它发消息各有入口。 |
| [模型与命令](conversation.md) | 已有 | 已有 | 部分 | 部分 | 部分 | `backends/catalog.ts` 提供模型、档案、模式与参数。手机的跨提供商切换、命令结果卡片和压缩设置仍有待办。Windows 有模型选择。 |
| [时间线与审批](../TURN-LIFECYCLE.md) | 已有 | 已有 | 已有 | 已有 | 已有 | 正文、工具行、交互卡片和审批由各端呈现。子 Agent 详情依赖驱动。图片 OCR 入口已核到 Web 和 Mac。 |
| [导入与交还](../TERMINAL-SESSIONS.md) | 已有 | 已有 | 已有 | 已有 | 未见 | `routes/external-sessions.ts` 通过驱动接管已有原生会话，或交回外部终端。受[绑定关系](../NATIVE-BINDING.md)约束。 |
| [模型对话](../QUICK-CHAT.md) | 已有 | 部分 | 部分 | 部分 | 未见 | `chat` 和 `backends/chat` 直连模型。Web 有消息树、参数、上下文、网络请求和并排对照，原生端可读线性会话。 |

### 团队与任务

| 模块 | Web | Mac | iOS | Android | Windows | 实现位置与差异 |
| --- | --- | --- | --- | --- | --- | --- |
| [个人助理](../ASSISTANT.md) | 已有 | 已有 | 已有 | 已有 | 已有 | `assistant` 管主对话、换段、后台运行和[能力包](../ASSISTANT-CAPABILITIES.md)。[主人资料](../OWNER.md)由 `owner` 提供。 |
| [团队成员](../TEAM.zh-CN.md) | 已有 | 已有 | 部分 | 部分 | 部分 | `assistant/team.ts` 管职责、项目范围和能力。手机有团队页，跨服务器选择与部分成员菜单待补。Windows 可转网页建成员。 |
| [记忆与成员包](../MEMBER-PACKAGES.md) | 已有 | 网页 | 待补 | 待补 | 未见 | `assistant` 管记忆整理、来源、更正、撤销和选择性导出。此行比较完整管理操作。 |
| [成员后台运行](../../apps/server/src/assistant/runs.ts) | 已有 | 已有 | 部分 | 部分 | 未见 | `assistant/delegations.ts` 管定时、事件、Webhook 触发与预算。手机可见成员会话，侧栏运行列表与完成报告待补。 |
| [收件箱](../TASK-BOARD.zh-CN.md) | 已有 | 已有 | 已有 | 已有 | 部分 | 汇集审批、提问、验收和跟进提醒。Windows 侧栏有摘要和网页入口。提醒由 `push` 和设备通知通道送达。 |
| [任务看板](../../apps/server/src/work-items) | 已有 | 网页 | 部分 | 部分 | 网页 | `work-items` 管负责人、依赖、督办、核验与验收。Mac 能从会话转任务。手机有状态与交付，依赖等待和核验详情待补。 |
| [自动化与唤醒](../../apps/server/src/orchestration) | 已有 | 部分 | 部分 | 部分 | 未见 | `orchestration` 管模板、周期、稍后发送和唤醒。Mac 有旧管理页，手机可管理会话定时消息。Windows 有路由定义。 |
| [项目任务](../TASKS.md) | 已有 | 已有 | 未见 | 未见 | 未见 | `tasks` 执行插件发现的构建、运行等项目命令，独立宿主管进程与日志。看板只负责工作项。 |

### 多方协作

| 模块 | Web | Mac | iOS | Android | Windows | 实现位置与差异 |
| --- | --- | --- | --- | --- | --- | --- |
| [分叉与交接](../ORCHESTRATION.md) | 已有 | 已有 | 已有 | 已有 | 未见 | `orchestration` 从原会话派生新会话，交接摘要可使用辅助模型。 |
| [并行尝试](../../apps/server/src/orchestration/attempts.ts) | 已有 | 已有 | 未见 | 未见 | 未见 | 同一任务在独立工作树中并行运行，比较改动后采纳。 |
| [Agent 互调](../AGENT-CALLS.md) | 已有 | 已有 | 部分 | 部分 | 未见 | `agent-calls` 管咨询、委托修改、继续、停止与答案回传。iOS 有调用卡片，Android 有调用列表。 |
| [跨会话消息](../SESSION-MESSAGES.md) | 已有 | 已有 | 待补 | 待补 | 未见 | `session-messages` 给已有会话投递。此行比较来信气泡和来源跳转。 |
| [多人聊天室](../../apps/server/src/room) | 已有 | 已有 | 待补 | 待补 | 未见 | `room` 保留公开轮次与各参与者的独立上下文。Kotlin 有协议与折叠代码，手机完整入口待核。 |
| [模型协作](../../apps/server/src/council) | 已有 | 网页 | 未见 | 未见 | 网页 | `council` 管席位、讨论、辩论、交叉质询和审阅汇总。 |
| [工作流](../WORKFLOW-EXECUTION.md) | 已有 | 部分 | 部分 | 部分 | 网页 | `workflows` 管画布、版本、依赖、条件、重试与交付。[Web](../../apps/web/src/app/automations/workflows) 有完整编辑器，[Mac](../../apps/macos/Riffet/Features/Orchestration/SessionWorkflows.swift) 和手机有会话内运行视图。 |
| [侧边聊天](../DISCUSSIONS.md) | 已有 | 未见 | 未见 | 未见 | 未见 | `chat/discussions.ts` 让用户围绕选中文本追问，讨论历史与主会话草稿分开。 |

### 项目与工作区

| 模块 | Web | Mac | iOS | Android | Windows | 实现位置与差异 |
| --- | --- | --- | --- | --- | --- | --- |
| [标签与分栏](../WORKSPACE-PANES.md) | 已有 | 部分 | 部分 | 部分 | 部分 | Web 管[标签](../SESSION_TABS.md)和可拆分工作区。桌面有原生窗口，Windows 有会话标签，手机按窗口宽度适配。 |
| [文件与预览](workspace.md) | 已有 | 已有 | 部分 | 部分 | 部分 | `workspace` 管目录、附件、读写和下载，`previews` 管预览。手机能编辑，项目外只读目录仍列待办。Windows 有文件面板。 |
| [Git 与审阅](../../apps/server/src/git) | 已有 | 已有 | 已有 | 已有 | 部分 | Git 状态、Diff、历史、检查点、工作树、合并与 PR 审阅。[Windows](../../apps/windows/Riffet/Features/Changes/ChangesPanel.xaml.cs) 已核到状态、差异与提交历史。 |
| [产出与撤销](../RIFFET-CHANGES.md) | 已有 | 已有 | 部分 | 部分 | 未见 | `changes` 管版本历史和撤销，[会话产出](../SESSION-OUTPUTS.md)按文件或回合读快照。[iOS](../../apps/mobile/iosApp/Riffet/Features/Inspector/ProjectFileHistoryView.swift)和 [Android](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/git/GitFileHistory.kt) 能看文件历史，局部撤销和按回合筛选仍有待办。 |
| [终端](../RIFFET-TERMINAL.md) | 已有 | 已有 | 已有 | 已有 | 已有 | `terminal` 管 Agent 终端、独立 Shell、控制权和重连。Web 用 xterm.js，Windows 经 WebView2，Apple 用 SwiftTerm，Android 用[触控终端](../MOBILE-TERMINAL.md)。 |
| [工作室](../CODE-STUDIO.md) | 已有 | 待补 | 无关 | 无关 | 未见 | `code-studio` 插件提供代码编辑、查找和工作区布局。此行比较专用原生界面，通用插件视图另计。 |
| [托管浏览器](../BROWSER.md) | 已有 | 已有 | 部分 | 部分 | 已有 | `browser` 插件在服务器运行 Chromium。桌面有实时面板，手机能选择工具组。 |
| [统一代码托管](../../apps/web/src/app/code) | 已有 | 网页 | 待补 | 待补 | 未见 | `code-hosting` 聚合进程内插件提供的仓库和协作数据。手机单项目 Git 面板另计。 |

### 内容与外部服务

| 模块 | Web | Mac | iOS | Android | Windows | 实现位置与差异 |
| --- | --- | --- | --- | --- | --- | --- |
| [收藏与高亮](../MARKS.md) | 已有 | 已有 | 部分 | 部分 | 网页 | `marks.ts` 管回复、片段、文件和备注。Web 与 Mac 可导出排版图片。[iOS](../../apps/mobile/iosApp/Riffet/Features/Conversation/ConversationTimeline.swift)和 [Android](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/session/SessionDetailsPane.kt) 有会话内收藏，排版图片待补。 |
| [会话分享](../SHARES.md) | 已有 | 已有 | 部分 | 部分 | 未见 | `shares` 裁剪历史、冻结主题、生成静态包，由发布插件发布。手机有分享面板，按次选发布插件待补。 |
| [画布](../../plugins/riffet/canvas) | 已有 | 已有 | 未见 | 未见 | 未见 | `canvas` 提供会话内容视图，Mac 用原生渲染。工作流画布负责编辑步骤，归多方协作。 |
| [追踪](../TRACE.md) | 已有 | 无关 | 无关 | 无关 | 未见 | `routes/trace.ts` 供数，`trace` 插件绘制。Android 也读取车道数据来查更早的子 Agent。 |
| [语音输入](../VOICE.md) | 已有 | 已有 | 已有 | 已有 | 已有 | 各端采音，`dictation` 连接语音识别插件，客户端合入草稿。识别服务可用性取决于入口服务器。 |
| [统一邮箱](../../apps/server/src/mail) | 已有 | 网页 | 待补 | 已有 | 未见 | `mail` 协调进程内邮箱提供方与工具调用。Android 从[插件列表](../../apps/mobile/shared/src/commonMain/kotlin/riffet/ui/plugins/PluginListPage.kt)进入。 |
| [机器人规则](../../apps/web/src/app/settings/channels) | 已有 | 网页 | 待补 | 待补 | 网页 | `channels` 按机器人和会话规则选 Agent、成员与项目。此行比较配置入口，机器人在外部 IM 收发消息。 |
| [设备执行](../DEVICES.md) | 无关 | 已有 | 未见 | 已有 | 已有 | 此行比较被调用的设备。桌面提供窗口、剪贴板等操作，iOS 核到通知审批，Android 另有屏幕与自动化能力。授权以各设备实际声明为准。 |

### 配置与管理

| 模块 | Web | Mac | iOS | Android | Windows | 实现位置与差异 |
| --- | --- | --- | --- | --- | --- | --- |
| [提供商与档案](../../apps/server/src/settings) | 已有 | 部分 | 部分 | 部分 | 网页 | `settings`、`backends/admin.ts` 管模型源、档案、凭据和 CLI 登录。手机有提供商页面，密钥揭示与复制仍列待办。 |
| [规则与辅助模型](../SESSION-TITLES.md) | 已有 | 网页 | 部分 | 部分 | 网页 | `conversation-rules` 管跨 Agent 规则和重新注入。`auxiliary` 为标题、摘要和翻译提供模型。手机的规则编辑待补。 |
| [Agent 扩展](../EXTENSIONS.zh-CN.md) | 已有 | 部分 | 已有 | 已有 | 网页 | `extensions` 发现、安装和管理 Agent 自己的技能、MCP 与插件。按会话开关取决于驱动。 |
| [Riffet 插件](../PLUGIN_ARCHITECTURE.md) | 已有 | 部分 | 部分 | 部分 | 网页 | `plugins` 管安装、启停、设置与审批。Mac 有原生渲染器和旧管理页，手机有目录、表单和 Web 视图。 |
| [外观与操作](../THEMES.zh-CN.md) | 已有 | 已有 | 已有 | 已有 | 已有 | `appearance`、`themes` 管主题、字体、头像和图标。界面风格、壁纸、快捷键、侧栏、通知与语言按端适配。 |
| [统计与用量](../STATS.md) | 已有 | 部分 | 已有 | 已有 | 网页 | `stats` 与 `metrics` 处理用量、成本、速度和回合指标。Mac 有旧统计页，新增分析走 Web。 |
| [设备与连接](../SERVER-LINKS.md) | 已有 | 已有 | 已有 | 已有 | 已有 | 比较客户端配对和连接服务器。手机另有应用内网络通道，服务器互联和客户端切换服务器分别管理。 |
| [服务与维护](operations.zh-CN.md) | 已有 | 部分 | 部分 | 部分 | 部分 | Web 管诊断、存储、备份和更新。桌面可托管本机服务，手机有服务状态页。各端安装与升级渠道独立。 |

**核对差异。** [待同步表](../PARITY.md)只跟踪 Web、Mac、iOS、Android 中未完成的细项。比如 iOS 的[项目筛选](../../apps/mobile/iosApp/Riffet/Features/Sessions/ProjectScopeSheet.swift)和[任务角标](../../apps/mobile/iosApp/Riffet/Features/Sessions/SessionRows.swift)已有代码，登记的组合需求仍需逐项验收。Windows 单独查[实现记录](../WINDOWS.md)。

[Mac](../../apps/macos/Riffet/Services/WebHandoff.swift) 与 [Windows](../../apps/windows/Riffet.Core/State/WebHandoffRoutes.cs) 的工作流入口都打开 [Web 协作页](../../apps/web/src/app/state/page-url.ts) `/collaborations`，有对应项目时带上项目 ID。Mac 邮箱和代码托管按分工标网页，尚未在这份路由表中找到直达目标。

## 4 会话核心

| 模块 | 机制 | 写入者与读者 |
| --- | --- | --- |
| [命令](../DISPATCH-ARCHITECTURE.md) | commandId · Run | [会话命令](../../apps/server/src/orchestration/session-commands.ts)按会话和命令身份去重，Store 接受请求并记录 Run。客户端待发记录只负责恢复本次请求。 |
| [投递](../DELIVERY.md) | 排队 · 写入栅栏 | `native` 按会话串行调度，放行后交驱动。写入前记栅栏，回执来自观测。结果不明时核对原请求，避免重复写入。 |
| [观测](../SESSION-JOURNAL.md) | Ingest · Journal | 驱动暴露转录源，`sync/ingest.ts` 拉取，`journal` 一起提交事件和读取进度。JournalFeed 供回执、搜索与用量消费。 |
| [时间线](../../apps/server/src/timeline) | 事件与运行记录 | TimelineService 合并日志与运行记录，生成有顺序的行、子车道和分页窗口。标题、摘要、搜索等各自读取需要的资料。 |
| [增量同步](../SYNC-V3.md) | 游标 · 断线续传 | `sync` 通过 SSE 或 WebSocket 发送行与控制状态。列表另用变化通知和条件读取，终端另走字节流。 |

**一次发送。** 客户端提交命令 → 服务端记录 Run → 调度器调用驱动。驱动观测到的转录 → Journal → 时间线 → 各端缓存与界面。回执另从 JournalFeed 回到调度器，所以消息已入队和 Agent 已收到可以分开判断。

## 5 执行与扩展

| 模块 | 机制 | 接入点与现状 |
| --- | --- | --- |
| [Agent 驱动](../../apps/server/src/backends/types.ts) | TUI · RPC · 进程内 | [注册表装配](../../apps/server/src/app.ts)接入 Claude、Codex、TRAE CLI（复用 Codex）、DSH、Pi 和模型对话。Cursor、Antigravity、Droid、Grok 经[随附插件](../../plugins/riffet)注册。能力由驱动声明。 |
| [终端交互](../RIFFET-SURFACE.md) | 屏幕 · 输入 · 审批 | `terminal` 从 mux 读屏幕与语义快照，`agent-host` 管会话锁、识别交互和回应。驱动、人工接管与终端工具共用终端状态。 |
| [Agent 工具](../../apps/server/src/riffet-mcp) | MCP · 设备 · 远端 | 按会话授权暴露引用、唤醒、协作、终端、浏览器、邮箱、代码托管、设备和远程工具。[Android 插件](../MOBILE-PLUGINS.md)另有通知、Reflex、屏幕与虚拟屏，T2 经无线调试和设备守护进程执行。 |
| [插件宿主](../PLUGINS.zh-CN.md) | SDK · 进程隔离 | `plugins-host` 与 `plugins` 加载[服务端 API](../../packages/plugin-api)及 [Web SDK](../../packages/plugin-web) 的贡献。包按信任来源选择进程内或隔离执行。驱动、模型源、命令、视图、任务提供方和外部服务各有扩展点。 |

[随附插件](../../plugins/riffet)还包括账号用量、头像、翻译、飞书、浏览器、工作室、画布、追踪及移动端协作。外部插件按实际安装和授权生效。移动端用 [mobile-plugin-api](../../apps/mobile/mobile-plugin-api) 对接随应用编译的设备能力，平台界面按声明选择渲染方式。

## 6 数据与运行

| 模块 | 机制 | 谁持有、如何恢复 |
| --- | --- | --- |
| [工作台状态](../../apps/server/src/store.ts) | L0 · workbench.db | 项目、会话、Run、任务与统计等由 Store 和领域存储维护。设置、设备凭据、成员目录等另有文件，备份须覆盖对应目录。 |
| [事件与派生数据](../../apps/server/src/sqlite-storage.ts) | L1 日志 · L2 索引 | L1 的 journal.db 和 blobs 保存转录与大块内容。L2 的 derived.db 存时间线和全文索引，可从源数据重建。 |
| [文件与版本](../RIFFET-INDEX.md) | Index · Changes | 项目文件留在工作目录。Index 观测结构与变化，Changes 按需记录独立版本。服务端负责授权和最终写入，Git 另管提交与工作树。 |
| [进程与终端](../RIFFET-PROCESS.md) | Process · Mux · Task | riffet-process 复用 riffet-proc-core 观测进程实例。[riffet-mux](../RIFFET-MUX.md) 独立托管各终端，riffet-task 托管项目命令。 |
| [端侧运行库](../RIFFET-PROSE.md) | Prose · 网络通道 | riffet-prose 处理正文语义与坐标。[riffet-wg](../../crates/riffet-wg) 提供应用内网络通道。客户端缓存和系统凭据分别由各端管理。 |
| [运维与分发](../UPDATE.md) | 诊断 · 备份 · 更新 | `cli`、`storage`、`update` 管启动、日志、体检、压缩、备份恢复和升级。资源上限见[预算](../../packages/contracts/src/budgets.ts)，分发流程见[发布指南](../RELEASE.md)。 |

## 新需求放哪里

先在第 3 层找到用户要完成的操作，再看谁掌握判断依据。只改显示就留在第 1 层。改变数据含义时，先改持有数据的模块，沿第 2 层契约检查 Web 和 Kotlin 两条消费路径。领域之间需要协作时，由 [app.ts](../../apps/server/src/app.ts) 和 [app-wiring.ts](../../apps/server/src/app-wiring.ts) 传入所需能力。

| 需求示例 | 首先改哪里 | 沿途核对 |
| --- | --- | --- |
| 手机按回合筛选会话产出 | 项目与工作区 → 产出与撤销 | 先查 Sync v3 的 outputs 和 Kotlin 读取接口。已有回合范围就只补手机入口。核对主会话、子 Agent 和切换回合后的结果归属。 |
| 看板增加一种验收条件 | 团队与任务 → 任务看板 | `work-items` 决定是否通过，契约表达结果，收件箱与看板展示。工作流只在依赖该结论时接入。检查重复提交和重启恢复。 |
| 新增代码托管服务 | 项目与工作区 → 统一代码托管 | 先用 `codeHostingProviders` 接入，沿用现有授权、页面和 MCP 工具。只有缺少通用能力时才扩展 SDK。 |
| 新 Agent 可在运行中追加消息 | 会话与输入 → 草稿与发送 | 驱动声明能力并提供回执，投递层核对回合身份。验证中断、晚到回执与重连。用[驱动兼容测试](cli-compat.md)核对上游行为。 |

**维护。** 模块边界或端上入口变化时更新本页对应行。第 3 层按操作记当前入口，具体待办留在 [PARITY.md](../PARITY.md)。完成细项后可删除待办，保留本页的模块。按[多服务器分工](multi-server.md)、[桌面范围](mac-scope.md)和[设计体系](../design/system/README.md)核对受影响的端。

总图从上面六节的表格生成。运行 `node scripts/gen-architecture.mjs --preview artifacts` 更新深浅两版图，并在本机生成可按端和状态筛选的 `Riffet-architecture.html`。图表和说明可离线阅读，源码与专题文档链接指向 GitHub 主分支。

修改文档后运行 `pnpm check:docs` 和 `pnpm parity`。改代码前按实际路径运行 `pnpm aif context`，交付前用 `pnpm verify` 检查受影响的模块。
