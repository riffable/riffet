---
module: plugins.droid
recordings: fixtures
verify:
  - pnpm check:plugins
  - npx vitest run plugins/riffet/droid tests/droid-transcript.test.ts
---

## 职责

Riffet 官方 Factory Droid 后端。用 `droid exec` 的 JSON-RPC 运行会话，从 Droid 的会话文件回填时间线。

## 入口

- `index.ts#droid`：插件清单、激活和 doctor 检查。
- `backend.ts#DroidBackend`：档案、Agent 能力和宿主适配。
- `runtime.ts#DroidRuntime`、`runtime-events.ts`：进程、审批、取消、设置变更与实时事件。
- `transcript.ts#DroidTranscriptSource`、`share-read.ts`：增量转录、完整历史和会话引用。
- `external.ts#DroidExternalSessions`、`discussion.ts`：终端会话发现与交还、独立的侧边讨论。

## 不变量

- 插件默认关闭。开启后注册 `droid`，沿用同名后端、`local` 档案、原生会话 ID 和日志游标。关闭后 Riffet 已保存的时间线仍可读。
- 每次插件激活拥有一套运行时。运行时按 Riffet 会话 ID 管理 RPC 进程，插件关闭时释放进程、监听与计时器。外部终端进程由终端持有。
- 发送在写入 `droid.add_user_message` 前提交派发栅栏。Droid 回显用户消息后才能确认接收。取消 RPC 以会话为目标，回包只确认已受理。
- 设置在本次进程的 `settings_updated` 通知中确认。前台回合、审批和后台子 Agent 仍占用运行时时，经 `configWait` 说明等待原因。
- 侧边讨论使用独立 RPC 会话。确认工具已禁用后才发送讨论问题。

## 外部行为

- 停止 Droid 或侧边讨论时保留原 ChildProcess。组长被回收后禁止向旧组号补发信号，即使仍有后代持有输出管道。

- Droid 同时发现 `.factory/skills`、`.agents/skills` 和 `.agent/skills`。斜杠菜单通过 `droid.list_skills` 和 `droid.list_commands` 查询。工作台的计划命令使用 Droid 的 `spec` 模式，保留原有的审批流程。
- 1.21.1 的回合结束记录可带 `reason` 或 `resultKind`。模型拒绝时，Run 显示协议原因。

## 排障

- 新建或继续会话报后端不可用时，在该服务器的插件管理中开启 Droid。
- 启动 RPC 报未授权时，有 `FACTORY_API_KEY` 就检查提供商凭据，否则先在终端登录或设置密钥。
- 历史与增量转录出错时，运行本模块验证和[跨层转录测试](../../../tests/droid-transcript.test.ts)。用 `scripts/probe-droid.ts` 录制协议，并在保存前脱敏。
- 核心协议帧的脱敏录制在 `fixtures/protocol/<cliVersion>/`（answer、tool、approval、interrupt），由 `recordings.test.ts` 经 `events.ts` 的解析与投影回放；改协议读取须同步补录制。

### 多服务器

会话与历史是 A 类，沿用现有的会话 ID、服务器归属、合并列表、搜索、路由和离线行为。插件开关及 CLI 档案是 B 类，统一在其服务器管理。没有新增路由、视图位置、工具、缓存、提醒或线上协议字段。

Mac：W，会话沿用原生工作路径。插件管理走既有入口。
