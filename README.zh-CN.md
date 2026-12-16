<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/lockup-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/brand/lockup.svg">
  <img alt="Riffet" src="docs/brand/lockup.svg" height="52">
</picture>

### Keep the riff going.

自托管的原生 Agent CLI 工作台。深度适配 Claude Code 与 Codex，完整保留终端能力，并延伸至浏览器、Mac、手机与 IM。

[![CI](https://github.com/riffable/riffet/actions/workflows/ci.yml/badge.svg)](https://github.com/riffable/riffet/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/riffable/riffet)](https://github.com/riffable/riffet/releases)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

[English](README.md) · 简体中文 · [主页](https://riffable.github.io/riffet/) · [插件市场](https://riffable.github.io/riffet/plugins/) · [发布](https://github.com/riffable/riffet/releases) · [变更记录](CHANGELOG.zh-CN.md)

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.png">
    <img alt="Riffet 网页工作台：Agent 关于按密钥限流的回答和左侧会话列表，旁边是 Android 应用里的同一条会话" src="docs/assets/hero-light.png" width="100%">
  </picture>
</p>

Riffet 是自托管的 Agent 工作台，深度适配 **Claude Code** 与 **Codex**。它直接驱动宿主机上已安装的官方 CLI，保留原有的登录、Rules、Skills、MCP 与订阅，并在此基础上拓展出多视图阅读、侧边聊天、代码审阅、多 Agent 协作、常驻团队成员、深度自定义与多端同步等能力。

Riffet 的目标是在完整保留原生终端能力的前提下，将结构化交互、编排与跨设备体验延伸到真实的 CLI 会话之上。代码、凭证与历史记录始终留在宿主机中；Agent 独立于服务进程运行，重启服务不中断进行中的回合，客户端断线重连后自动恢复同步，不漏消息也不重复。本项目基于 Apache-2.0 许可证开源。

---

## 为什么直接驱动原生 CLI

接入 Agent CLI 常见有三种方案：调用无头 print / SDK 包装、接入跨厂商通用协议（如 ACP），或直接驱动各厂商的一等原生接口。前两种方案接入新 Agent 成本更低，但容易受限于公共能力子集，原厂交互、运行中引导、终端往返与新发特性常有缺失或滞后。

Riffet 选择直接对接各厂商最完整的一等接口：**Codex** 直连原生 `app-server` 协议，**Claude Code** 直接驱动运行于独立终端宿主中的原生 TUI，并结合转录文件与 Hook 观测运行状态。

| 维度 | 直驱原厂一等接口（Riffet） | 通用子集协议（如 ACP）或无头 print 包装 |
| :--- | :--- | :--- |
| 原厂能力与订阅 | 完整保留登录、Rules、Skills、MCP、审批流与子 Agent | 受限于桥接层或协议覆盖范围，上游新特性容易滞后 |
| 未适配交互的处理 | 随时切换至同一会话的实时终端操作，会话不中断 | 遇到协议外向导、登录续期或新交互提示时容易阻断 |
| 终端双向往返 | 支持导入本机终端会话，也可通过 `riffet resume` 交还终端 | 通常另起独立进程，难以与本机终端会话互通 |
| 服务重启后的回合 | Agent 运行于独立终端宿主或 `app-server` 中，重启服务不中断 | 子进程常绑定于宿主生命周期，重启即断开 |
| 工程代价 | 需逐款适配并跟进上游版本变更，配套录制回放与兼容测试 | 接入新 Agent 边际成本低，协议边界统一 |

由此带来的三项核心差异：

- **原厂能力无损，随时切回实时终端**：日常在结构化界面中查看时间线、处理审批与审阅代码；遇到特殊交互或原生斜杠命令时，可随时切换至同一进程的实时 TUI 直接操作。
- **终端与多端双向往返**：无需改变在终端中启动 Claude Code 或 Codex 的工作习惯。终端会话可随时导入 Riffet，在网页或手机上继续查看并发起运行中引导（Steer）；回到终端后通过 `riffet resume` 恢复接管原会话。
- **可靠控制与一致同步**：命令写入与观测回执完全分离，每条消息至多写入一次，服务崩溃或网络抖动时不重复发送未确认消息；服务端统一折叠时间线，浏览器、Mac、iPhone 与 Android 呈现同一份会话状态与记录。

---

## 快速开始

**Windows** · 已有服务器时直接用浏览器连接。本机运行请用 [WSL 2 安装指南](docs/guide/wsl.md)，在 Ubuntu 里安装，可添加 Windows 开始菜单快捷方式。

需要 macOS 或 Linux、Node.js 22.21+，并在主机上安装和登录 **Claude Code** 或 **Codex**（终端由随包内置的 `riffet-mux` 托管，基于 `libghostty-vt`；npm 包内置各平台二进制，源码构建会自动编译或拉取。`riffet-mux` 不可用时终端无法启动，`riffet doctor` 会给出修复命令：重装 npm 包、运行 `pnpm build:mux` 或设置 `RIFFET_MUX`）。

```bash
npm install -g riffet
riffet doctor                  # 检查环境、原生组件、端口、终端宿主、数据库与已安装的 CLI
riffet start --workspace .     # 启动后台服务并注册当前代码库
riffet                         # 在浏览器打开 http://127.0.0.1:4337/
```

升级使用 `riffet update`。Hook 与 MCP 依赖固定安装路径，请全局安装，避免通过 `npx` 运行。局域网与远程配对、多机互联、源码构建及完整 CLI 命令见文末[进阶用法](#进阶用法)。

### 客户端

| 组件 | 获取方式 | 说明 |
| :--- | :--- | :--- |
| 服务端与 Web 工作台 | `npm install -g riffet` | 默认监听 `127.0.0.1:4337`，可安装为 PWA |
| macOS 应用 | [GitHub Releases 下载 `Riffet.dmg`](https://github.com/riffable/riffet/releases) *（即将发布）* | macOS 15+，Apple Silicon；内置服务端运行时 |
| Android 应用 | [GitHub Releases 下载 `APK`](https://github.com/riffable/riffet/releases) | 扫描二维码，或输入地址与一次性配对码 |
| iPhone / iPad 应用 | [TestFlight](https://testflight.apple.com/join/36v3hkpB) | iOS 18+；亦可源码构建（见[构建说明](apps/mobile/iosApp/README.md)） |

<details>
<summary>在 iPhone / iPad 上扫码安装（TestFlight）</summary>

<p>
  <img alt="Riffet TestFlight 二维码（https://testflight.apple.com/join/36v3hkpB）" src="docs/assets/testflight-qr.svg" width="160" height="160">
</p>

</details>

---

## 功能

### 01 · 单会话深度体验

围绕原生 CLI 会话，拓展纯终端难以承载的多视图阅读、旁路追问与代码审阅能力。

- **多种视图**：同一会话可在结构化对话、实时 TUI 终端、画布与追踪之间切换；画布按产物类型以卡片组织输出，追踪展示每次模型请求的 token 用量与工具调用明细。
- **侧边聊天**：选中回答中（含流式生成中的正文）的任意片段，即可在主会话旁发起独立讨论；旁路会话自动携带冻结的主上下文快照，不中断运行中的任务，也不写入主会话记录，讨论结论可直接带回主输入框。
- **运行中引导与终端互通**：Agent 运行期间可追加指令（Steer）或排入下一轮；本机终端中的 Claude Code、Codex 会话可导入 Riffet，也可随时通过 `riffet resume` 交还终端。
- **等待处理**：Agent 请求权限或在终端中等待操作时，各端都会显示原因和可选的处理方式。
- **文件预览与 Git 检查点**：支持 Markdown、PDF、Notebook、表格、SQLite、音视频等格式的预览与文本编辑，文件与 Diff 可在双栏中并排打开，支持按行暂存与提交；每轮对话自动保存检查点，支持随时回退或从任一轮分叉，亦可在 Diff 上直接批注并发送给 Agent。
- **工作室与内置浏览器**：按 IDE 布局打开项目，支持跳转定义、查找引用、逐行 blame、左右对照审阅改动与内嵌终端；内置浏览器支持人与 Agent 在同一网页上协同操作。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/reel-views-dark.gif">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/reel-views-light.gif">
    <img alt="同一条会话依次显示为逐段生成的对话、实时终端、卡片逐张出现的画布，以及陆续到达的模型请求追踪" src="docs/assets/reel-views-light.gif" width="100%">
  </picture>
</p>

### 02 · 常驻团队成员

将高频重复的工作（如项目 QA 验收、打包发版或个人事务处理）沉淀为具有固定职责与长期记忆的团队成员，免去每次重新说明背景的重复成本。

- **从对话一键创建**：在任意会话中让 Agent 将当前流程整理为一位新成员，一次生成职责说明、经验总结、负责项目、所用 Agent 与权限配置；后续可通过对话继续调整，或在团队页手动新建。
- **职责、记忆与工作范围**：每位成员拥有独立的 `AGENTS.md` 与记忆文件，每晚自动整理去重；可限定仅处理个人事务、仅访问指定代码库或跨项目协作。
- **精细权限与后台触发**：代码修改、调度、后台运行、使用浏览器与 MCP 工具均可按成员单独授权；支持按定时计划、网页变更、GitHub 发版、任务状态变更或收到 Webhook 时自动触发，并可设定每日运行次数上限。
- **调度**：开启调度的成员可以在任务看板上拆分任务、派给其他成员或 Agent，并跟进到验收；绑定项目的成员只调度所属项目的工作。
- **@ 成员与统一收件箱**：在任意会话中通过 `@成员名` 提问或委派任务，成员在独立会话中处理，结果自动回传至当前对话；成员和会话需要你确认的操作、需要你选择的问题以及重要汇报汇总至收件箱并推送提醒。
- **分享成员**：成员可导出为文件，在另一台服务器上或由其他人导入；密钥不进入文件，记忆逐条选择是否带上，导入前列出其中会执行的内容。

成员可基于 Claude Code、Codex 等原生后端运行。每次执行均对应一条真实的 CLI 会话，可随时查看过程、中途介入或切换至终端接管。详见[团队与成员](docs/TEAM.md)。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/reel-team-dark.gif">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/reel-team-light.gif">
    <img alt="在 pocket-android 的发版会话里，让 Agent 把这次的流程整理成负责发版的成员，侧栏的团队列表出现 Release；打开它由对话生成的 Rules 和权限设置；随后在 atlas-api 中 @QA 请它在合并前验证限流改动，QA 的回复回到当前会话" src="docs/assets/reel-team-light.gif" width="100%">
  </picture>
</p>

### 03 · 多 Agent 协作

- **并行尝试**：将同一任务同时分配给多个 Agent，各自在独立的 Git worktree 中实现，对比改动与验证结果后择优采纳。
- **会话内 @ 互调**：在会话中 `@` 其他 Agent 发起只读咨询或委托修改代码，对方在独立会话中运行，可在旁边分栏查看，运行中也可追加指令。
- **多模型协作**：组织多个模型围绕同一问题开展辩论、圆桌讨论、交叉质询或文档审阅，并汇总结论。
- **任务看板与自动化**：支持为任务设置先后依赖，前项验收通过后自动启动后续任务，并可指派另一 Agent 核验交付；支持定时与周期自动化，Agent 亦可预约稍后回到当前会话继续执行。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/reel-agents-dark.gif">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/reel-agents-light.gif">
    <img alt="在提示词里提到 Codex，Claude 在本轮中调用它；两个模型一对一辩论并给出判定；验收一项交付后，看板上的下一个任务自动开始" src="docs/assets/reel-agents-light.gif" width="100%">
  </picture>
</p>

### 04 · 多端原生与多主机互联

- **四端实时同步**：浏览器（PWA）、macOS、iPhone 与 Android 实时同步同一会话，iPad、Android 平板和折叠屏按窗口宽度切换为侧栏与分栏布局；移动端扫码配对，单个客户端可同时连接多台服务器。
- **IM 机器人**：支持通过飞书与 Telegram 机器人与 Agent 或团队成员对话及处理权限确认，每个机器人和群聊可分别指定由哪个 Agent 或成员承接、在哪个项目中工作；飞书机器人的回答会附上其中提到的图片和文件。
- **多主机对等互联**：通过 `riffet link`（支持直连或 SSH 隧道）将本机、开发机与远端服务器对等互联，在单一 Web 工作台中统一查看和发起各主机上的会话，并按授权在远端执行命令；各机数据留存本地，不经中心节点。
- **端到端连接安全**：移动端与服务器间全程 TLS 加密，设备凭证存储于硬件安全芯片，导出至其他设备后不可用；服务器互联时两端核对同一校验码，新设备接入时向已有设备推送通知；分享页和机器人消息中的凭据会自动遮盖。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/reel-link-dark.gif">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/reel-link-light.gif">
    <img alt="终端里运行 riffet link ssh devbox；网页的新任务页把服务器选成 devbox，会话在 devbox 上运行；随后 Android 应用扫描网页上的配对码，进入任务列表" src="docs/assets/reel-link-light.gif" width="100%">
  </picture>
</p>

### 05 · 自定义与插件扩展

从界面外观、模型路由到工作台功能边界，均可按使用习惯灵活配置与扩展。

- **外观与交互自定义**：支持多种界面风格与 6 套明暗独立的内置主题，并提供自定义主题编辑器（53 个语义颜色槽与 16 个终端 ANSI 色槽，保存后自动同步至所有设备）；字体、壁纸、图标包、Logo、头像、侧栏常驻项、会话界面组件显示、快捷键以及运行中回车行为（排队或引导）均可自定义。
- **自定义 Provider、辅助模型与规则**：支持为 Agent 配置多套自定义 LLM Provider / 网关与动态模型源（如 LiteLLM）；可将**会话标题生成**、**跨 Agent 交接摘要**、翻译等旁路任务单独指定给低成本或低延迟的**辅助模型**（复用已有网关凭据）；支持自定义标题规则、跨 Agent 按条件注入并在上下文压缩后重注的**对话规则**、终端 Profile 以及空闲进程内存预算。
- **全栈沙箱插件体系**：统一 SDK（`@riffet/plugin-api` 与 `@riffet/plugin-web`）开放 Agent 后端、模型源、会话视图、侧边面板、独立页面、右键与选区命令、项目任务、MCP 工具、IM 通道、分享目标、语音识别与外观资源包等扩展点；官方内置能力与第三方插件共用同一套接口，第三方安装包默认运行于 OS 沙箱隔离进程与隔离视图中；插件在 Web、macOS、iPhone 和 Android 上按各端能显示的内容呈现。开发指南见[插件开发指南](docs/PLUGINS.md)，官方可选插件维护于 [riffable/riffet-plugins](https://github.com/riffable/riffet-plugins) 并通过[插件市场](https://riffable.github.io/riffet/plugins/)分发。

```bash
riffet plugin dev ./my-plugin
riffet plugin pack ./my-plugin --out my-plugin.tgz
riffet plugin install my-plugin.tgz
```

| 扩展点 | 内置 | [官方插件](https://github.com/riffable/riffet-plugins)与示例 |
| :--- | :--- | :--- |
| Agent 后端 *（实验性）* | `cursor`、`antigravity`、`grok`、`droid`¹ | `example.echo` |
| 模型源 | — | `riffet.litellm`、`example.gateway-models` |
| 会话视图 | `canvas`¹、`trace`¹ | — |
| 侧边面板 | `browser`¹ | `riffet.android`、`example.session-stats` |
| 页面 | `code-studio` | `example.workbench-sample` |
| 命令 | `translate` | — |
| 外观 | `avatars` | `riffet.appearance-paper`、`riffet.avatars-dicebear`、`riffet.icon-packs`、`example.tux-theme`、`example.graphite-theme`、`example.mono-icons` |
| 图表 | — | `riffet.diagrams`（D2、PlantUML、Graphviz、Vega） |
| IM 通道、分享、语音 | `channel-feishu` | `riffet.channel-telegram`、`riffet.share-s3`、`riffet.speech-local` |

¹ 默认关闭，可在插件中心开启。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/reel-plugins-dark.gif">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/reel-plugins-light.gif">
    <img alt="插件页和插件源目录，会话旁的 Android 构建面板近看日志滚动，以及在工作室中搜索并打开定义" src="docs/assets/reel-plugins-light.gif" width="100%">
  </picture>
</p>

---

## 主力后端能力

Riffet 重点聚焦 **Claude Code** 与 **Codex** 的原生适配，前述全部核心能力均在两者上完整支持：

| 后端 | 接入方式 | 结构化对话 | 实时 TUI 终端 | 运行中引导 (Steer) | 子 Agent 详情 | Riffet MCP / 自唤醒 | 按对话开关扩展 | @ 引用与被调用 | 终端导入 / 交还 | 团队成员 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Claude Code（`claude`） | 原生 TUI + 转录 + Hook | ✓ | ✓ | ✓ | ✓ | ✓ | MCP + Skills | 咨询、修改 | ✓ | ✓ |
| Codex（`codex`） | 原生 `app-server` | ✓ | ✓（`--remote`） | ✓ | ✓ | ✓ | MCP | 咨询、修改 | ✓ | ✓ |

**@ 调用说明**：「咨询」为只读会话，「修改」在独立 Git worktree 中运行并可编辑文件；凡具备 Riffet MCP 的 Agent 均可发起调用。

除上述两个主力后端外，Riffet 还通过内置或官方插件支持 Cursor、Antigravity、TRAE CLI、DeepSeek Harness、Factory Droid、pi 与 Grok，完整范围与路径配置见[进阶用法](#进阶用法)；自定义后端可通过 [`@riffet/plugin-api`](docs/PLUGINS.md) 接入。

---

## 稳定性与边界

| 能力 | 实现方式 | 参考 |
| :--- | :--- | :--- |
| 进程隔离 | 终端由随包内置的单二进制 Rust 宿主 `riffet-mux`（基于 `libghostty-vt`，单终端独立进程；npm 包内置各平台二进制，源码构建自动编译或拉取）托管，`riffet-mux` 不可用时终端无法启动并由 `riffet doctor` 给出修复命令（重装 / `pnpm build:mux` / `RIFFET_MUX`），Codex 等运行于独立 `app-server` 进程中；重启服务不中断进行中的回合 | [riffet-mux](docs/RIFFET-MUX.md)、[消息投递](docs/DELIVERY.md) |
| 至多一次投递 | 每条会话输入串行排队并设置写入栅栏，以转录或 Hook 回执确认送达；崩溃或超时进入 `uncertain` 态，不自动重发未确认消息 | `apps/server/src/native/dispatch.property.test.ts` |
| 事务级断点续传 | 事件内容与同步进度在同一事务中落盘，客户端断线后从中断位置继续同步，不漏不重 | [同步协议 v3](docs/SYNC-V3.md) |
| 上游版本回归验证 | 支持录制真实 CLI 会话回放（`pnpm record <cli> all --check`），并内置覆盖 5 种线协议的可控模拟 LLM 兼容测试套件（`pnpm cli:compat`） | `scripts/record.ts`、[CLI 兼容测试](docs/guide/cli-compat.md) |
| 数据校验与恢复 | 事件日志只追加写入；启动时校验 SQLite 完整性，`riffet doctor` 排查缺失与孤儿记录，带校验备份可通过 `riffet restore` 还原 | [运行与维护](docs/guide/operations.md) |
| 统一资源预算 | 缓存、存储与 CLI 进程上限集中定义并跨端共享；空闲 CLI 按最近使用时间与内存预算自动回收 | [性能规范](docs/guide/performance.md) |

适用边界与已知取舍：

- **单节点单用户**：面向个人与自托管开发机设计，不提供多租户云端托管；多台主机通过 `riffet link` 对等互联，各自独立保管数据。
- **依赖宿主机官方 CLI**：模型调用、凭据与本地环境由各官方 CLI 自身管理，Riffet 不内置云端模型代理。
- **上游版本适配成本**：上游发布破坏性改版时，原生驱动需要跟进适配；若某项结构化解析暂时受影响，可随时切换至同一会话的实时终端继续工作。

---

## 各端完成度与分工

Web 端是完整功能主工作台，可安装为 PWA；团队成员已在 Web、iPhone 与 Android 端提供；服务器互联、Agent 互调、多模型协作、任务看板、追踪与工作室目前集中在 Web 端提供。

- **macOS**：SwiftUI + AppKit 原生应用，内置服务端运行时，侧重系统级能力与日常会话工作流（菜单栏权限确认、全局快速提问、快捷指令、小组件与聚焦搜索；经授权后 Agent 可截取窗口、读写剪贴板与发送通知）；服务端批量配置与统计页直接跳转 Web 处理，不在原生端重复实现（分工见 [Mac 范围规范](docs/guide/mac-scope.md)）。
- **iPhone / iPad**：SwiftUI 原生应用，共用 Kotlin Multiplatform 客户端核心，支持在推送通知中直接审批或回复（自备 APNs 密钥）、小组件与终端；可通过 [TestFlight](https://testflight.apple.com/join/36v3hkpB) 安装或自行源码构建。
- **Android**：Kotlin Multiplatform + Compose 原生应用，提供触控终端；经逐会话授权与生物识别确认后，支持 Agent 操作本机（预览）。

---

## 架构

Riffet 是单节点服务，位于多端客户端与同一主机上的原生 Agent CLI 之间。命令沿写路径下发至 Agent；Agent 的产出沿读路径写入事实日志，经服务端折叠为各客户端一致的时间线。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture/system-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture/system-light.svg">
    <img alt="Riffet system architecture: clients, the server's Access, Session core (Delivery, Journal, Timeline, Sync) and Agent integration subsystems with Automation, Workspace, Derived views, Extension and Platform around them, and the agent CLI below; commands flow down, events and rows flow up" src="docs/assets/architecture/system-light.svg" width="100%">
  </picture>
</p>

核心架构与设计原则：

1. **统一驱动契约与原生接入**：在驱动层按各 CLI 最完整的一等接口接入，不重新实现 Agent 循环，也不退回至功能缩水的公共子集；`NativeBackendDriver` 通过声明式能力标志与可选能力分组隔离后端差异，核心层与上层功能不包含具体后端分支。
2. **命令与观测分离**：写路径经每会话串行 Actor 与写入栅栏下发至 CLI，读路径由 `TranscriptIngest` 拉取并原子追加至 `Journal`；以观测到回执为送达，写入本身不计为送达。
3. **Journal 唯一事实源**：会话事件日志只追加写入，时间线、会话状态、用量统计与全文检索均由其投影生成，经 `JournalFeed` 分发给下游消费者。
4. **服务端折叠，客户端渲染**：时间线折叠在服务端完成，Web（TypeScript）与 macOS / iOS / Android（共用 Kotlin Multiplatform 核心 `RiffetKit`）仅负责增量续传与原生渲染，保证多端看到一致的行数据。
5. **单节点三层嵌入式存储**：单进程、单用户、无外部服务依赖，本地内嵌 `workbench.db`（控制面）、`journal.db` + 内容寻址 `blobs/`（事实日志）与 `derived.db`（可重建的时间线与 FTS5 索引）；多机互联保持对等，不共享数据库。
6. **单向分层与隔离扩展**：服务端按 8 级单向依赖分层，由 `pnpm check:layers` 在 CI 持续校验，接入层与驱动依赖核心、反向禁止；可选能力以插件注入，第三方插件运行于 OS 沙箱隔离进程与隔离前端视图中。

各子系统图、导入分层与运行时进程拓扑见 [docs/guide/architecture.md](docs/guide/architecture.md)。

---

## 进阶用法

### 连接其他设备

服务端默认仅监听本机回环地址。如需从局域网、Tailscale 或 HTTPS 反向代理访问，请以认证模式重启并生成配对码：

```bash
riffet restart --host 0.0.0.0 --auth
riffet pair                    # 打印可达地址、5 分钟有效的一次性配对码与二维码
```

手机端扫码完成配对，浏览器与 Mac 应用输入配对码。其他设备经明文 HTTP 打开的网页默认只读，Tailscale 直连与 HTTPS 不受此限。隧道与反向代理配置见[远程访问](docs/guide/remote-access.md)。

### 服务器互联

```bash
riffet link invite             # 在一台服务器上生成链接串
riffet link join <链接串>       # 在另一台上加入，也可粘贴至「设置 › 互联」
riffet link ssh devbox         # 端口不可达时经 SSH 互联
```

每台服务器可独立控制是否允许对端操作本机，默认关闭；任一方解除链接即双向解除。详见[服务器链接](docs/SERVER-LINKS.md)。

<details>
<summary><strong>其他已支持后端的能力范围与环境变量</strong></summary>

| 后端 | CLI | 结构化对话 | 实时 TUI 终端 | 运行中引导 (Steer) | 子 Agent 详情 | Riffet MCP / 自唤醒 | 按对话开关扩展 | @ 引用与被调用 | 终端导入 / 交还 | 团队成员 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Cursor | `cursor-agent` | ✓ | ✓ | ✓ | ✓ | ✓ | — | 修改 | — | ✓ |
| Antigravity | `agy`（`1.5.6+`） | ✓ | ✓ | — | ✓ | ✓ | — | 修改 | — | ✓ |
| TRAE CLI | `traex` | ✓ | ✓（原生） | ✓ | ✓ | ✓ | MCP | 咨询、修改 | — | — |
| DeepSeek Harness | `dsh`（`0.2.0-rc.2+`） | ✓ | — | — | ✓ | — | — | 修改 | — | — |
| Factory Droid | `droid` | ✓ | — | — | ✓ | ✓ | — | 修改 | — | — |
| pi | `pi`（`1.4.0+`） | ✓ | ✓ | — | — | ✓ | — | 修改 | — | — |

各 CLI 可执行路径均可通过「设置 → 模型」指定（包括 `agy`），或通过环境变量 `CLAUDE_CLI`、`CODEX_CLI`、`RIFFET_CLI`（Cursor）、`TRAEX_CLI`、`DSH_CLI`、`DROID_CLI`、`PI_CLI` 覆盖。

</details>

<details>
<summary><strong>从源码构建</strong></summary>

除 Node.js `>= 22.21.0` 外还需 `pnpm`：

```bash
git clone https://github.com/riffable/riffet.git ~/.local/src/riffet
cd ~/.local/src/riffet
pnpm install && pnpm build

mkdir -p "$HOME/.local/bin"
ln -s "$HOME/.local/src/riffet/scripts/riffet.mjs" "$HOME/.local/bin/riffet"
```

`pnpm build` 会自动准备内置终端宿主 `riffet-mux`（优先复用最新产物；Release 二进制由同一份 `crates/riffet-mux/` 源码编出时按校验和拉取，否则在本机安装了 Rust / Cargo 时自动编译；没有 Rust 时仍使用 Release 二进制并提示它比源码旧；都不可用时明确提示终端需要 `riffet-mux`，并给出重装 npm 包或 `pnpm build:mux` 的修复指引）。可单独运行 `pnpm build:mux`（支持 `--source`、`--download`、`--check`），或设置 `RIFFET_MUX_BUILD=skip` 跳过。

在 Linux 和 macOS 上从源码构建 [Riffet Process](docs/RIFFET-PROCESS.md) 需要 Rust、C 编译器和 Node 开发头文件。可单独运行 `pnpm build:process`。发布的 npm 包已包含原生组件。

</details>

<details>
<summary><strong>CLI 命令、补全与默认值</strong></summary>

```bash
riffet                 # 启动后台服务（若未运行）并打开浏览器
riffet start [--workspace .] # 后台启动并注册当前目录（别名 up）
riffet status          # 查看运行状态、监听地址、数据目录与可用更新
riffet pair            # 生成 5 分钟有效的一次性配对码与二维码（隧道可加 --url）
riffet link            # 与另一台服务器互联：invite、join、ssh、list、rename、remove
riffet ssh <服务器>     # 在互联的服务器上打开 shell 或执行命令
riffet stop            # 关闭 Web 服务；独立宿主中的 Agent 终端继续运行
riffet restart         # 按已保存的监听与认证参数重启
riffet logs -f         # 持续查看服务日志，令牌已脱敏（支持 --since、--scope）
riffet token           # 向标准输出打印访问令牌（如 riffet token | pbcopy）
riffet url --login     # 输出一步登录链接
riffet ls              # 列出会话，当前目录所属项目在前（-a 列出全部）
riffet resume          # 在当前终端继续一个会话（可搜索的选择器）
riffet doctor          # 检查运行环境（--json 输出报告，--compact 压缩三个数据库并去重检查点，需先 riffet stop）
riffet service install # 登录时自动启动（launchd / systemd），另有 status、uninstall
riffet completion zsh  # zsh、bash、fish 的命令补全
riffet update --check  # 检查是否有更新的稳定版本
riffet update          # 升级 npm 安装或更新干净的发布 tag 源码目录并恢复服务
riffet restore         # 将已校验的备份恢复到空数据目录（--backup）
riffet plugin --help   # 开发、打包、安装、管理插件源与诊断插件
```

默认值：地址 `http://127.0.0.1:4337/`，Cursor 可执行文件 `cursor-agent`，私有数据目录 `~/.local/share/riffet`（目录权限 `0700`，密钥文件 `0600`），回环地址无需令牌。覆盖项：`--port`、`--host`、`--cli`、`--state-dir`、`--workspace`、`--allow-host`；前四项同时读取 `RIFFET_PORT`、`RIFFET_HOST`、`RIFFET_CLI`、`RIFFET_STATE_DIR`。

</details>

---

## 开发

```bash
pnpm dev               # API 服务（:4317）
pnpm dev:web           # Vite Web 工作台（:5173）
pnpm typecheck
pnpm test
pnpm check:plugins
pnpm build
```

原生客户端位于 `apps/macos` 与 `apps/mobile`：

```bash
# 共享 Kotlin Multiplatform 与 Android JVM 测试（需 JDK 21+ 与 Android SDK）
cd apps/mobile
./gradlew :contracts:jvmTest :core:jvmTest :terminal:jvmTest :client:jvmTest :shared:jvmTest

# macOS 原生客户端（需 macOS 15+、Xcode 26、JDK 17+ 与 XcodeGen）
cd apps/macos
./scripts/build.sh dev        # 构建、安装到 build/Release 并重启应用
./scripts/release.sh          # 构建签名与公证后的 DMG
```

提交 PR 前的检查和 npm 打包步骤见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 文档索引

- **使用指南**：[对话、模型与会话](docs/guide/conversation.md) · [Cursor 原生会话与自定义网关](docs/guide/cursor.md) · [工作区、多格式预览与 Git](docs/guide/workspace.md) · [远程访问](docs/guide/remote-access.md) · [运行、部署与维护](docs/guide/operations.md) · [代码结构与前端约定](docs/guide/architecture.md) · [CLI 兼容测试](docs/guide/cli-compat.md) · [版本、发布与分发](docs/RELEASE.md)
- **核心工作流**：[团队与成员](docs/TEAM.md) · [成员包](docs/MEMBER-PACKAGES.md) · [Webhook](docs/WEBHOOKS.md) · [任务看板](docs/TASK-BOARD.md) · [审阅发布与会话编排](docs/ORCHESTRATION.md) · [调用其他 Agent](docs/AGENT-CALLS.md) · [运行中会话引导](docs/STEER.md) · [终端会话导入与交还](docs/TERMINAL-SESSIONS.md) · [侧边聊天](docs/DISCUSSIONS.md) · [模型对话](docs/QUICK-CHAT.md) · [高亮与收藏](docs/MARKS.md) · [会话分享与 PDF 导出](docs/SHARES.md) · [用量与吞吐统计](docs/STATS.md)
- **多端与通道**：[设计体系](docs/design/system/README.md) · [Web 设计契约](docs/WEB.md) · [macOS 客户端](docs/MACOS.md) · [Android 与移动端](docs/MOBILE.md) · [iPhone 客户端](docs/IOS.md) · [移动端终端](docs/MOBILE-TERMINAL.md) · [IM 通道](docs/design/channels.md) · [Riffet 浏览器](docs/BROWSER.md) · [工作室](docs/CODE-STUDIO.md) · [会话追踪](docs/TRACE.md) · [语音输入](docs/VOICE.md) · [设备操控与 Riffet MCP](docs/DEVICES.md) · [服务器链接](docs/SERVER-LINKS.md) · [主题系统](docs/THEMES.md)
- **扩展与运维**：[扩展管理](docs/EXTENSIONS.md) · [插件开发指南](docs/PLUGINS.md) · [插件架构](docs/PLUGIN_ARCHITECTURE.md) · [riffet-mux 终端宿主](docs/RIFFET-MUX.md) · [Antigravity CLI](docs/ANTIGRAVITY.md) · [TRAE CLI](docs/TRAEX.md) · [Pi 终端](docs/PI.md) · [更新机制](docs/UPDATE.md) · [消息投递](docs/DELIVERY.md) · [同步](docs/SYNC-V3.md) · [安全模型](docs/SECURITY.md) · [传输与身份安全](docs/TRANSPORT-SECURITY.md)

## 致谢与许可证

前端视觉参考了 [ZCode](https://github.com/zai-org/ZCode) 与 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)；DSH 后端桥接复用了 DeepSeek Harness 以 MIT 许可发布的原生接口，上游声明随桥接代码保留。

本项目基于 [Apache-2.0](LICENSE) 许可证开源，第三方归属声明见 [NOTICE](NOTICE)，安全漏洞请按 [SECURITY.md](SECURITY.md) 私密上报。
