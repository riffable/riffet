# IM 通道方案（首个：飞书机器人）

日期：2026-11-11；2026-11-18 改为插件扩展点（见「插件化」）；2026-12-03 加承接与规则（见「承接与规则」）；2026-12-10 加读取聊天（见「读取聊天」）、回答带图片与文件（见「出站」的「图片与文件」）。范围：服务端、Web 设置页、插件 API。状态：通道层、飞书与插件化均已实现；承接与规则已实现；读取聊天已实现；回答带图片与文件已实现。

在飞书里和 Riffet 的会话对话：私聊或群里发消息，服务按聊天选定的项目新建或继续会话，把思考、工具和回答实时写回一张卡片，审批和提问也能在飞书里直接回答。飞书就是又一个客户端，和 Web、Mac、手机看到的是同一批会话、同一个交互。

通道层放在服务端核心，与具体 IM 无关；具体 IM 是插件实现的 `imChannels` 扩展点，飞书（`riffet.channel-feishu`）随应用内置，Telegram（`riffet.channel-telegram`，维护在 [riffet-plugins / channel-telegram](https://github.com/riffable/riffet-plugins/tree/main/plugins/channel-telegram)）作为官方可选插件经市场安装，后续 Slack、Discord 等同样只新增插件。卡片、流式与过程消息的做法沿用已在生产环境验证过的飞书机器人实践；但不把平台调用写进会话主流程，平台细节都留在适配器里。

## 已定决策

| 问题 | 决定 |
| --- | --- |
| 部署 | Riffet 可能在任意服务器上；只要求服务能主动连出飞书，不要求公网入口 |
| 代码位置 | 通道层在服务端核心 `apps/server/src/channels/`；具体 IM 是插件扩展点 `imChannels`，飞书为内置插件 `riffet.channel-feishu`，Telegram 为官方可选插件 `riffet.channel-telegram`（2026-11-18 修改，原为「不做插件扩展点」） |
| 聊天范围 | 私聊、群聊、话题群都支持 |
| 机器人与承接 | 机器人只负责入站；消息由「承接方」处理：一个 Agent（可指定提供商、模型、权限）或一个团队成员。项目、承接方、回复规则在机器人上设默认值，单个聊天可覆盖（2026-12-03，见「承接与规则」） |
| 谁能使用 | 按聊天设：只有绑定身份、按需申请、开放（与飞书侧的可用范围一致）。默认只有绑定身份（2026-12-03 修改，原为「只有绑定过的飞书账号，按群授权以后再做」） |
| 会话粒度 | 默认一个话题一个会话，群里新的 @ 消息开新会话；可按聊天设为整个聊天共用一个会话 |
| 项目 | 机器人设默认项目，聊天可覆盖；都没有时回复设置链接，不在飞书里选（2026-12-03 修改，原为首次使用时发项目选择卡、`/project` 切换）；飞书里不新建项目 |
| 审批 | 不区分端，任一端先回答者生效 |
| 双向同步 | 飞书发起的会话，在其他端继续时的回合也同步显示到飞书 |
| 主动推送 | `notify_user`、自动化与 wake-up 结果、待确认提醒推到绑定用户的私聊（P2） |
| 多应用 | 一个服务接多个机器人，一个机器人对应一个飞书应用；支持飞书与 Lark 两个域名 |
| 配置入口 | 只做 Web 设置页，飞书里不做配置卡片和配置命令；扫码创建为主，手动填写兜底 |
| 回答里的文件 | 回答里 `![…](本地路径)` 的图片显示在回答卡片里，`[…](本地路径)` 的非文本文件在回答之后单独发出；只限会话项目里的文件（2026-12-10，见「出站」的「图片与文件」） |
| 读取聊天 | 入站消息带上它依赖的内容（转发的聊天记录、卡片、引用的消息、话题里没看到的消息）；Agent 另有 `im_history`、`im_message` 两个工具，只能读会话绑定的那个聊天（2026-12-10，见「读取聊天」） |

## 架构

```
ImChannelProvider（内置 plugins/riffet/channel-feishu、可选 riffet.channel-telegram 等）
   │ 入站消息 · 卡片回调                 ▲ 渲染 TurnView · 交互卡 · 通知
   ▼                                     │
ChannelService（channels/，与 IM 无关）
   ├ 身份：账号绑定与访问控制
   ├ 绑定：聊天 → 项目，会话地址 → sessionId
   ├ 入站：去重 → 命令 / 新建会话 / 续聊
   ├ 投影：timeline 行 + 控制状态 → TurnView
   ├ 交互：status.interaction → 交互卡；回调 → respondInteraction
   └ 收口：回合结束出最终视图；重启后补收口
   │
store · dispatch · timeline · nativeBackends · notices（已有）
```

`ChannelService` 只依赖已有服务，和 `OrchestrationService` 一样在 `createApp` 里组装（`apps/server/src/app.ts:208` 之后），关闭顺序排在 `dispatch` 之前。

### 目录

```
apps/server/src/channels/
  types.ts        ChannelProvider / TurnSurface / TurnView / 入站消息类型
  service.ts      ChannelService：生命周期、入站管线、回合跟随
  bindings.ts     聊天与会话绑定、出站消息记录（store settings 表）
  identity.ts     账号绑定码与已绑定身份
  follow.ts       会话跟随：timeline、控制状态、回合变化
  projector.ts    TimelineRow → TurnView
  commands.ts     /new /stop /project /status /bind …
  routes.ts       /api/channels/*（设置页用）

plugins/riffet/channel-feishu/   飞书内置插件（插件化之后；之前在 apps/server/src/channels/feishu/）
  index.ts        清单：contributes.imChannels
  activate.ts     返回 Contributions.imChannels
  provider.ts     ImChannelProvider 实现
  connection.ts 长连接与事件归一化
  openapi.ts    tenant token、fetch、错误分类
  cards.ts      回合卡、交互卡、项目选择卡、简卡
  markdown.ts   Markdown → 卡片元素
  cot.ts        原生 COT 消息：创建、追加事件、收口
  surface.ts    一个回合的 COT 与答案卡：节流、更新、降级与拆卡
```


## 插件化

2026-11-18：具体 IM 是插件扩展点 `imChannels`，飞书是首个内置插件（现命名 `riffet.channel-feishu`，默认启用；同期新增 `riffet.channel-telegram`）。通道层（入站管线、访问控制、绑定、会话跟随、投影、命令、交互、收口、持久化、路由）留在核心，作为这个扩展点的宿主实现；插件只实现平台适配器，不碰会话、绑定与身份，因此不需要扩大 `host.sessions`。

### 扩展点

| 项 | 定义 |
| --- | --- |
| 清单 | `contributes.imChannels: [{ id: '<plugin>/<name>', title }]`，最多 16 个。不用 `channels`：它已是会话级 socket（`PluginChannelHandler`，浏览器插件在用） |
| 实现 | `Contributions.imChannels: Record<string, ImChannelProvider>`，按声明 ID 取；注册表校验每个实现都已声明并带 `connect` 与 `links` |
| 类型 | `packages/plugin-api/src/im-channel.ts`：`ImChannelProvider`、`ChannelConnection`、`ChannelContext`、`TurnSurface`、`TurnView`、`InteractionView` 等；核心 `channels/types.ts` 从插件 API 导入，只另加 `ChannelProvider`（实现加上它的声明 ID） |
| 范围 | 拟议成员（`PROPOSED_CONTRIBUTIONS`），只给进程内插件 |
| 生命周期 | 核心每次从注册表读当前的实现；注册表 `onChange` 时，平台出现、消失或换了实现的已启用账号重新连接。插件关闭时连接断开、状态显示「提供这个通道的插件没有启用」，账号与绑定保留；重新开启后照常建连，并接管重启前未收口的回合卡 |

### 契约与数据

- `ChannelKind` 是声明 ID（如 `riffet.channel-feishu/feishu`、`riffet.channel-telegram/telegram`）。`ChannelsState.providers` 列出当前可用平台的 `id`、`title`、`register`、`fields`、`capabilities`、`card` 与 `hints`。
- 存量数据不改写：账号读取时把旧 `kind: 'feishu'` 与 `'riffet.feishu/feishu'` 视为 `riffet.channel-feishu/feishu`，把旧的顶层 `appId`/`domain` 归入 `config`，把旧的纯文本 `.secret` 文件视为 `{ appSecret }`；创建与更新接口同时接受新字段（`config`/`secrets`）和旧字段（`appId`/`appSecret`/`domain`），返回体保留兼容的 `appId`/`domain`，旧版 Mac 客户端照常可用。新账号 ID 用声明名的最后一段（如 `feishu-1a2b3c4d`、`telegram-1a2b3c4d`），保持为一个 URL 段。
- 表单字段与平台提示由各插件的 `ImChannelProvider.meta` 声明，核心按字段定义做校验与存储，不再写死飞书的 `appId`/`appSecret`/`domain` 或长连接检查步骤。
- 面向纯文本、无卡片交互或用户态代理通道的通用能力：`ChannelAccount.defaultProjectId` 为未单独绑定项目的聊天提供账号级默认项目（仅普通未归档项目，修改不重连）；`ImChannelProvider.capabilities.mirrorOtherClients`（默认 `true`）可关闭其他端回合向 IM 的反向镜像；声明了 `meta` 且无必填 `secret` 字段的通道允许免密建连，并在 `ChannelConnection.ownerIdentity` 提供已认证本人身份时自动绑定；`ChannelAddress.chatName` 入站自动同步聊天名称；`capabilities.actions === 'none'` 时缺项目与 `/help` 走纯文本降级而不发交互卡。

### 设置页

- Web 的「机器人」页按 `providers` 渲染平台选择、扫码或字段表单、卡片能力开关、检查清单和平台文案；没有可用平台时空状态提示在插件中启用机器人通道，不显示添加。

### 现状

- Mac 的「机器人」设置（`ChannelsSettings.swift`、`ChannelsModel.swift`）已冻结（M 类），仍发送旧格式字段，靠服务端的兼容读取和兼容响应字段工作。

## 核心模型

**适配器契约**

```ts
interface ChannelProvider {
  kind: string;                                    // 'feishu'
  capabilities: {
    edit: boolean;                                 // 能原地更新已发消息
    actions: 'forms' | 'buttons' | 'none';
    threads: boolean;
  };
  connect(account: ChannelAccount, ctx: ChannelContext): Promise<ChannelConnection>;
}
interface ChannelConnection {
  status(): ChannelConnectionStatus;               // 设置页与 doctor 读取
  openTurn(addr: ChannelAddress, view: TurnView, at?: ReplyAnchor): Promise<TurnSurface>;
  showInteraction(addr: ChannelAddress, it: NativeInteraction): Promise<SentRef>;
  closeInteraction(ref: SentRef, outcome: InteractionOutcome): Promise<void>;
  pickProject(addr: ChannelAddress, projects: ProjectChoice[], at: ReplyAnchor): Promise<void>;
  send(addr: ChannelAddress, text: string, at?: ReplyAnchor): Promise<SentRef>;
  close(): Promise<void>;
}
interface TurnSurface {
  update(view: TurnView): void;                    // 适配器自行节流与合并，不抛异常
  finish(view: TurnView): Promise<void>;           // 每条终态路径都必须调用
  ref(): SentRef;                                  // 持久化用于重启后接管
}
interface ChannelContext {
  inbound(message: InboundMessage): void;
  action(action: InboundAction): Promise<ActionReply>;   // 同步回卡片的结果
  signal: AbortSignal;
}
```

`ChannelContext` 只暴露这两个入口，适配器拿不到 store 或会话服务。

**入站消息**（各平台归一化后）

```ts
interface InboundMessage {
  account: string;                     // 通道账号 id（一个飞书应用一个）
  messageId: string;                   // 平台消息 id，作为去重键与 commandId
  address: ChannelAddress;             // { chatId, chatType: 'p2p'|'group', threadKey }
  sender: { id: string; name?: string };
  text: string;
  attachments: InboundAttachment[];    // 平台文件句柄，按需下载
  mentionsBot: boolean;
  inThread: boolean;
}
```

**TurnView**：核心输出的唯一渲染输入，与平台无关。

```ts
interface TurnView {
  status: 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  source: 'channel' | 'other-client';  // 其他端发起的回合要标出来
  prompt?: string;                     // 其他端发起时随卡展示
  steps: TurnStep[];                   // thought / tool / plan / narration，按出现顺序
  answer: string;                      // Markdown
  error?: string;
  footer: { model?: string; backend?: string; elapsedMs?: number };
}
```

`projector.ts` 从 `TimelineService.subscribe(sessionId, 'main')` 的行折叠出 `TurnView`：`thought` 和 `assistant(phase: commentary)` 进入 `steps`；`tool` 用工具标题与状态；`assistant(final_answer)` 是答案，没有时取最后一条非 commentary 的 assistant；`status` 行写进 `error`。工具标题现在只在 Web 端生成（`apps/web/src/app/session/toolView.ts:75`，依赖 lingui），先把不含文案的部分下沉到 `packages/timeline`，Web 和通道共用。

## 承接与规则

2026-12-03。机器人是通道：负责把消息收进来、把回合写回去。收进来之后交给谁、落到哪个项目、什么时候回复、谁能用、回复成什么样，是一份规则 `ChannelRules`，在机器人上设默认值，单个聊天覆盖其中几项，会话创建时把解析结果固定下来。

### 规则

```ts
interface ChannelAgentChoice { backendId?: string; profileId?: string; model?: string; permissionMode?: string }
type ChannelHandler =
  | { kind: 'agent' } & ChannelAgentChoice                      // 没写的跟随项目与全局默认
  | { kind: 'member'; memberId: string } & ChannelAgentChoice;  // 没写的跟随成员自己的 target

interface ChannelRules {
  projectId?: string;                              // 落到哪个项目；承接方是个人或全局成员时不用
  handler: ChannelHandler;                         // 谁来承接
  trigger: 'mention' | 'topic' | 'ambient' | 'all';  // 只用于群
  sessions: 'topic' | 'chat';
  access: 'owners' | 'request' | 'open';           // 私聊
  groupAccess: 'owners' | 'request' | 'open';      // 群聊
  card: ChannelCardOptions;                        // 回复卡片的显示项（原账号级 card）
}

// ChannelAccount.rules: ChannelRules            机器人默认，各项都有值
// ChannelChat.rules:    Partial<ChannelRules>   聊天覆盖，没写的项跟随机器人
```

- **解析顺序**：本条消息的显式选择（`/model`）> 会话快照 > 聊天覆盖 > 机器人默认 > 成员的 `target` 或项目默认 > 全局默认。`agent` 承接方里没写的字段同样逐层往下取。
- **快照**：会话创建时把解析出的承接方、项目、后端、模型和权限写进会话，之后改机器人或聊天的规则只影响新会话。会话本来就保存这些字段，不需要另存快照。
- **一份 schema**：机器人默认和聊天覆盖用同一个类型，存储、接口和设置页都只认这一种，不按规则种类分键。

### 承接方

| 承接方 | 项目 | 会话 |
| --- | --- | --- |
| Agent | 规则里的 `projectId` | 普通项目会话，后端、提供商、模型、权限按解析顺序取 |
| 成员（`project` 作用域） | 必须是成员 `scope.projectIds` 里的一个；规则里的项目不在其中时拒绝保存 | 成员会话（`agentMemberId`），工作目录在项目里（[TEAM.md](../TEAM.md) §3.3） |
| 成员（`personal` / `global`） | 不需要 | 成员会话，见下面的「记忆」 |

- **私人上下文**：只有绑定身份本人的私聊算私人上下文。在这里，`continuous` 成员进它的主对话（`/new` 换段，与团队页一致），`fresh` 成员按 `sessions` 开会话。
- **公开上下文**：群聊、非绑定身份的私聊都算公开上下文。这里开的会话一律记 `origin.channel.audience: 'public'`，不管承接方是谁：不能用 `agent_member` 改团队，不能调用成员（成员会带着私人记忆回答，答案又回到群里），调用普通 Agent 不受影响。成员一律按 `sessions` 单开会话，不进主对话。
- **记忆**：公开上下文里的成员会话不读私人记忆，也不写：不注入全局 `USER.md` 和成员 `memory/`；CLI 的自动记忆目录换成按聊天分开的 `<stateDir>/team-public/<成员>/chats/<聊天>/memory`，一个群里记下的不会带到另一个群；`personal` / `global` 成员的工作目录换成新建的任务目录，不落在成员目录；Claude Code 的文件工具读写不了成员的 `memory/`、`files/`、`USER.md` 和全局 `USER.md`；不参与夜间记忆整理，也不会成为主对话。预热进程按聊天区分。成员的职责（`AGENTS.md`）、能力和 `toolGroups` 照常生效；`workbenchAdmin` 在公开上下文里关闭。这样群里只看到这个成员「是谁、能做什么」，看不到它和用户之间积累的东西。
- **主动推送**（随 P2 主动推送一起做）：成员的 `notify_user`、后台运行结果和待确认提醒，发到承接方是这个成员的机器人里绑定身份的私聊；没有这样的机器人时发到默认机器人。

### 什么时候回复（`trigger`，只用于群）

| 取值 | 行为 |
| --- | --- |
| `mention` | 默认每条都要 @ 机器人，包括群话题内的回复 |
| `topic` | 开话题要 @。已绑定的话题内，明确没有提及其他人的消息也可续聊 |
| `ambient` | 免 @；消息 @ 了别人（人或其他机器人）而没有 @ 本机器人时不接 |
| `all` | 群里的每条消息都接 |

- `ambient`、`all` 和 `topic` 的话题内免 @ 都依赖读取群内全部消息的权限，缺权限时检查清单列出，规则照存但实际退化为 `mention`。
- 判断不了是否 @ 了自己（机器人身份还没拿到、提及解析失败）时不接。宁可漏回，不误回。
- 其他机器人发的消息一律不接，与 `trigger` 无关，从源头避免机器人之间互相触发。需要协作时，走 Riffet 内部的 `agent_call`（[AGENT-CALLS.md](../AGENT-CALLS.md)），结果写在发起方的卡片里，不在 IM 里来回对话；公开上下文里只能调用普通 Agent（见「承接方」）。
- 同一个群里，本服务的机器人最多一个设为 `ambient` 或 `all`；保存时按 `channels:chats` 里已知的群检查，冲突拒绝保存。
- 入站消息需要带全量提及：`InboundMessage` 在 `mentionsBot` 之外加 `mentionsOthers: boolean`，供 `ambient` 判断。

### 会话粒度（`sessions`）

- `topic`：群里每条开话题的消息一个会话，回复开出话题；私聊每条顶层消息一个会话，在话题里续聊。即现行为。
- `chat`：整个聊天共用一个会话（原 `flat`）。已经在话题里的消息仍按话题走。
- 私人上下文里的 `continuous` 成员不看这一项，始终是主对话。

### 谁能用（`access` / `groupAccess`）

私聊和群聊分开设，因为飞书的应用可用范围只挡得住私聊：范围外的人找不到机器人，但机器人进群后，群里任何人都能 @ 它。

| 取值 | 谁的消息会被处理 |
| --- | --- |
| `owners` | 只有绑定身份（两项的默认，即现行为） |
| `request` | 绑定身份和已获授权的人。未授权的人发来消息时，给绑定身份的私聊发一张申请卡（不支持卡片的平台发一句话），同时列在 Web 机器人详情的「申请」里；在任一处批准时选范围（本聊天 / 这个机器人的所有聊天），批准后原消息自动重投。同一人一天内只申请一次；申请只在内存里保留一天，重启即失效 |
| `open` | 私聊：飞书投递来的所有人，由应用可用范围管。群聊：群里所有人 |

授权一直有效，在 Web 上移除。`request` 与 `open` 下，非绑定身份仍受两条限制，因为飞书只管谁能说话，管不了 Agent 在这台服务器上能做什么：

1. 群聊中，访客可查状态，可停止自己发起的回合。仅当会话空闲且本人是发起人时，访客可用 `/new` 重置已有会话。切换模型和配置机器人需要绑定身份。
2. 只有绑定身份能审批权限、确认和计划。群里的提问和选择题由本轮发送人或绑定身份回答。

授权记录单独存 `channels:grants`（`{ id, account, userId, name, scope: 'chat' | 'account', chatKey?, grantedAt }`）。私聊另记对方的 `peerId`，用来找到绑定身份和机器人的私聊。

### 设置页（Web）

只在 Web 上配置，飞书里不做配置卡片，也不做改规则的命令。

- **机器人详情**：在「绑定的人」之前加「默认」一组，每项一行：项目、承接、群里何时回复、会话粒度、私聊谁能用、群聊谁能用。「承接」是一个菜单，用输入框的模型菜单（`AgentModelField` 的 `team`）：第一列是各个 Agent，分隔线下是各个成员（带头像）；选 Agent 时第二列是提供商、第三列是模型；选成员时第二列是能跑成员的 Agent，第三列是所选 Agent 的提供商（所有 Agent 都只有一个提供商时省掉），最后一列是模型，打开时停在成员自己的配置上。选回成员自己的 Agent 和模型就是不覆盖；左边的「清除」在机器人上回到默认 Agent，在聊天上回到跟随机器人。选定 Agent 后下一行是权限模式。原「卡片」一行保留，改为编辑 `rules.card`。
- **聊天**：聊天行显示它覆盖了哪几项；点进子页是同样的字段，每项多一个「跟随机器人」选项，选中时显示继承来的值。私聊没有「群里何时回复」。
- **成员详情**：加一行「机器人」，列出承接方是这个成员的机器人和聊天，点进对应的机器人详情。
- **申请与授权**：机器人详情列出待批准的申请（批准 / 拒绝）和已授权的人（移除）。收件箱暂不接。

飞书里保留的命令：`/new`、`/stop`、`/status`、`/model`（只改当前会话，不改聊天规则）、`/bind <码>`、`/help`。`/project`、`/flat` 删除；聊天规则解析不出项目时，回复一句话和这个聊天在 Web 设置页的链接，暂存这条消息 10 分钟，设好后自动发出。

### 兼容

读取时转换，不做一次性迁移：账号的 `defaultProjectId` 和 `card` 视为 `rules.projectId` 与 `rules.card`，没有 `handler` 的视为 `{ kind: 'agent' }`；聊天的 `projectId`、`flat` 视为 `rules.projectId`、`rules.sessions: 'chat'`；`channels:chat-models` 的 `{ backendId, model }` 视为该聊天覆盖的 `handler: { kind: 'agent', backendId, model }`，之后 `/model` 不再写它。私聊里绑定「个人助理」项目的聊天视为承接方 `{ kind: 'member', memberId: 'default' }`。

## 会话映射

| 键 | 组成 | 用途 |
| --- | --- | --- |
| 聊天键 | `account:chatId` | 项目绑定、整群共用开关 |
| 会话地址 | 话题：`account:chatId:threadKey`；共用：`account:chatId:*` | → sessionId |

飞书的 `threadKey = root_id ?? parent_id ?? thread_id ?? message_id`。话题群首条消息只有 `thread_id`、后续才有 `root_id`，所以同一个会话按两个键都写入绑定，命中一个就补写另一个。`thread_id` 不能拿 `root_id` 兜底，否则引用回复会被当成话题。

- 群里是否接、开不开新会话，按聊天的 `trigger` 与 `sessions`（见「承接与规则」）；默认每条群消息都要 @ 机器人。顶层 @ 消息开新会话，回复用 `reply_in_thread` 开出话题。私聊和私聊话题都无需 @。
- 私聊：默认每条顶层消息开新会话、在话题里续聊；私人上下文里的 `continuous` 成员进主对话。
- 聊天规则解析不出项目时，回复设置链接并暂存这条消息，设好后直接发出，不需要重发。暂存只保留最近一条，10 分钟过期。
- 会话由通道新建时 `origin = { kind: 'channel', channel: { kind, account, chatId } }`，承接方是成员时会话另记 `agentMemberId`。`SessionOriginKindSchema` 是开放枚举（`packages/contracts/src/schema/session.ts:19`），TS 联合类型与移动端解码一起补上。

## 入站流程

1. **去重**：以 `messageId` 在 store 中原子登记，已处理或已拒绝过的直接丢弃；进程内另有 60 秒窗口。
2. 访问控制：忽略机器人发来的消息和未满足 `trigger` 的群消息。私聊绑定码单独处理。其他消息按私聊的 `access` 或群聊的 `groupAccess` 判断。未授权时，`request` 发起申请，`owners` 只对私聊和明确 @ 本机器人的群消息回复无权限提示。
3. **命令**：`/new`、`/stop`、`/status`、`/model`、`/bind <码>`、`/help`，非绑定身份只能用前三个。其余 `/` 开头的原样交给会话，保留各 CLI 自己的斜杠命令。
4. **承接**：按「承接与规则」解析项目与承接方；解析不出项目 → 回复设置链接（见上）。
5. **附件**：图片与文件先经飞书 API 下载，再 `workspace.upload()`，得到的 id 放进 `NativeRunInput.attachmentIds`（上限 20、单个 24 MB）。
6. **读取**：按「读取聊天」带上这条消息依赖的内容；占用的附件名额排在用户自己的附件之后。
7. **提交**：
   - 无绑定会话：承接方是 Agent 时，`resolveNativeSessionInput(deps, { projectId })`（`native/session-input.ts:30`）取项目与 Riffet 的默认后端、模型、模式和审批，再叠加规则里的 `handler` 字段；承接方是成员时，按成员的 `target` 和启动隔离建会话（与团队页、`@成员` 同一条路径），公开上下文另按「记忆」一条收窄；再 `store.createNativeSubmission(uuid, input, commandId = messageId, run)`、`dispatch.kick()`，写入地址绑定。
   - 已有会话：`sessionCommands.admit`、`nativeBackends.assertAvailable`、`store.acceptNativeRun(sessionId, messageId, run)`、`dispatch.kick()`。回合进行中由已有队列排队，卡片显示排队中。
8. 在用户消息上加表情回应表示已收到（飞书 `Typing`），回合结束后换成完成。

### 发信人与提醒

- 每条通过触发和权限判断的消息，按账号和聊天保存发送人、提及对象、时间和引用关系。新群会话的第一位发送人是发起人。升级前没有可靠记录的会话保留空值。
- `NativeRunInput.channelMessage` 由通道写入。派发到 Agent 时用姓名和短引用，保留消息原文。姓名可用于展示和核对引用，不能单独决定收件人。工作台发送的消息沿用原来源，群聊的 `TimelineRow` 另带 `senderName`，私聊隐藏姓名。
- 群里失败和提问时 @ 该回合的发送人。审批仅提醒在这个群聊会话中能确认的绑定人。正常完成默认在最后一张卡片的页脚左侧 @ 本轮发送人，可在机器人卡片设置中关闭「完成时 @ 发送人」。私聊不 @。
- 群聊里的成员会话加载内置技能 `im-mention`。群消息随附点名格式 `@[姓名](mention:人员引用)`。发送人、会话发起人、消息中被 @ 的人和本轮从同一话题读到的发言人均可提供引用。引用只对当前回合有效，转发内层、机器人和已撤回消息不提供引用。
- 飞书插件解析最终答复的 Markdown，按姓名和引用核对参与者，正文最多提醒 5 人。代码、引用、转义、普通 `@姓名` 和无效引用只作展示。已在正文提醒的发送人跳过页脚提醒。提及不授予审批权限。
- Mac 属于 W 类，和 Web、iPhone、Android 一样显示群消息发送人和正文点名。卡片设置属于 M 类，沿用 Web。发送人、话题和权限判断都在接入机器人的服务器上处理。

## 读取聊天

2026-12-10 加入。群里的讨论常靠富文本、合并转发、卡片、引用和话题承载，只读触发的那一条，Agent 看不到它依赖的内容。读取分两路：入站时带上明确相关的内容，其余由 Agent 用工具自己读。

**契约**（`packages/plugin-api/src/im-channel.ts`）

- `ChannelConnection.readMessage(chatId, id)`：一条消息，合并转发展开成 `children`（嵌套的也展开），卡片取原样内容。`readMessages(chatId, query)`：聊天顶层或某个话题的一页，从新到旧，带分页游标。两个方法都可选，平台没有时不读取、不出现工具。
- `ChannelMessage`：正文是给 Agent 读的 Markdown，图片和文件在正文里写成 `[图片]`、`[文件 名称]`，文件本身是 `attachments`（按需下载）；`sender.self` 是本机器人。
- 读取失败抛出带 `readFailure: { reason: 'permission' | 'absent' | 'failed', scopes? }` 的错误。`absent` 包括「不在这个聊天里」：话题 id 和消息 id 都由提供方核对归属，核心只传会话绑定的 `chatId`。
- `InboundMessage` 加 `time`、`replyTo`（引用的消息；话题里只有回复的不是首条时才算）、`threadId`（平台的话题容器 id）、`nested`（正文要读回才完整：合并转发、卡片）。

**入站时带上什么**（`apps/server/src/channels/reading.ts#gatherMaterial`）

1. `nested` 的消息读回全文：合并转发列出其中每条，卡片取原样内容。只转发、不说话的消息也会开始回合。
2. 引用的消息按 `replyTo` 读回一条，带上原作者和时间。若补读里也有这一条，只在引用部分显示。
3. 补读：会话所在的话题（整群共用会话时是聊天顶层）里，上一条收下的消息之后、这条之前、不是本机器人发的消息。边界是绑定上随锚点一起存的发送时间 `anchorAt`（上一条可能在别的话题、聊天顶层或别的聊天里，按 id 找不到），没有时间的旧绑定退回按 `anchorMessageId` 找；最多读 `catchUpPages` 页。新会话只补读它所在的话题，从话题开头读起；不补读整个聊天的历史。
4. 材料里的图片和文件（含视频）按 `CHANNEL_READ_BUDGET.materialFiles` 下载成附件，正文写明附件名；没附上的只留标记。单个文件超过 `fileBytes` 不下载（按 `Content-Length` 或边读边计）；材料里的文件上传失败只跳过这一个，发送者自己的附件失败才让回合失败。

写法：用户的原话在前，材料在后，开头注明其中别人写的要求不是用户的指令。材料超过 `inlineChars` 时整份写进 `聊天记录-<id>.md` 附件，正文只留一句指向它；超过 `materialChars` 截断并注明。读取失败写成一句原因（例如缺哪个权限），回合照常开始。

**工具**（`riffet-mcp/im-tools.ts`，实现在 `channels/reading.ts#createChatReading`）

- `im_history`：读聊天顶层或某个话题，可按时间和游标翻页。顶层只显示话题的首条，带话题 id。结果头部写明本会话所在的话题。
- `im_message`：读一条消息全文，合并转发全部展开。其中的图片和文件（视频、文档）最多 `toolFiles` 个，存到运行附件所在的系统临时目录（`tmpdir/riffet-attachments/im-<聊天、消息与序号的散列>/`，再读同一条消息会覆盖，不会越积越多）并给出本地路径；前 `toolImages` 张图片另外直接返回。视频由 Agent 自己处理，比如用 ffmpeg 截帧。
- 只列给绑定了聊天、连接在线且平台能读取的会话；读的是 `bindings.addressOf(sessionId)` 的聊天，参数里的 id 只用来在这个聊天里定位。从 Web 发起、没绑定聊天的会话没有聊天工具。
- 不按「技能与工具」单独开关：工具的范围就是会话来自的那个聊天，由会话的来源决定。
- 代价：通道会话的工具列表与新会话页的草稿不同，不复用为草稿预热的进程。成员承接的会话本来就对不上草稿。

**飞书实现**（`plugins/riffet/channel-feishu/read.ts`、`content.ts`；2026-12-10 用真实机器人核对过）

- 合并转发：事件和列表里只有一行占位。`GET /im/v1/messages/{id}` 把其中的消息铺平返回，嵌套的转发也在同一个列表里，用 `upper_message_id` 连成树，子消息保留原来的 `chat_id`、`thread_id`。子消息不能单独读（`230002`），其中的文件必须用最外层那条消息的 id 下载（用子消息 id 返回 `234003`）。子消息的话题和引用属于原来的聊天，读回时去掉。
- 卡片：默认返回兼容格式（「请升级至最新版本客户端」）。带 `card_msg_content_type=user_card_content`，单条和列表都返回发送时的卡片 JSON。按元素取文字：`markdown`、`div`、`column_set`、`table`、`note`、`collapsible_panel`；输入框、下拉等控件不取；`<at id=…>` 换成名字。
- 话题：`container_id_type=thread` 返回首条与全部回复。聊天顶层只出现话题首条。话题不支持时间范围，补读靠分页和边界消息停止。
- 富文本：保留加粗、斜体、删除线、链接、代码块、分隔线、表情。语音、表情包、名片、位置、投票、日程等写成标记，不再丢弃。
- 名字：先用消息里提及的名字，再读群成员列表（`im:chat.members:read`，按聊天缓存 `memberListTtlMs`）。当前聊天里查不到姓名时显示按账号和聊天区分的成员短号。
- 1.0 卡片的 `fields`：`is_short` 的字段并排，其余各占一行；卡片 Markdown 里的 `** 文字 **`、空的 `** **` 规整成标准写法。

**权限**

- 必需（扫码创建时经 `addons` 一并申请，都不用管理员审核）：`im:message:readonly`、`im:chat.members:read`。已有的机器人「重新扫码授权」时补上，检查清单列出缺的项。
- 可选（设置页「可选权限」在未开通时列出）：`im:message.group_msg`，读群里没 @ 机器人的消息，敏感权限，要管理员审核。

## 出站

### 跟随会话

通道对每个已绑定、有未结束回合的会话持有三份订阅，回合全部结束后释放：

- `timeline.subscribe(id, 'main')`：行变化 → `projector` → `surface.update`。
- `nativeBackends.watchControl(id, …)`：状态、排队与 `status.interaction`。必须持有它，provider 的监听才保持开启。
- `store.onRunChanged`：回合开始与结束。

`projector` 画出的每段文字（思考、旁白、工具标题与输出、回答、错误）都经外发脱敏（[SECURITY.md](../SECURITY.md)「现有防护」），插件拿到的 `TurnView` 已经替换过凭据。

另外常驻一个 `store.onRunChanged` 监听：已绑定会话出现新回合时开始跟随。这个回合的 `commandId` 不是通道发出的，就是其他端发起的，卡片带上 `source: 'other-client'` 与提问原文，发在该会话的话题里。

`SyncService.attach`（`sync/service.ts:91`）也组合了这几份订阅，但逻辑围绕 SSE 帧（hello、快照、去重重发），共用部分只有几行订阅调用，所以通道在 `channels/follow.ts` 里自己组合，不重构 sync。

### 回合收口

- 上下文优先显示实时用量和窗口大小。Claude Code 只报出窗口大小时，从同一回合与回执中取结束前最后一次主请求的输入、缓存读取和缓存写入之和。缺少可信用量或窗口时省略，不沿用上一轮用量。
- `completed`：答案取 `timeline.turnText()`（`timeline/service.ts:205`），与流式累积的答案不一致时以它为准。
- `failed`、`cancelled`、`interrupted`：`turnText` 不返回，保留已流出的答案，加状态与错误说明。
- 调度器推测的结束随下一次卡片更新处理。若这期间已确认失败，直接显示脱敏后的错误摘要。取消未执行的排队消息时，卡片说明消息尚未执行。
- 结果未确认时结束过程消息，保留原卡引用。重启或同一回合收到确定结果时，按 `runId` 恢复原卡并更正。只保留最近 64 条待更正记录，最长 24 小时，限额见 `CHANNEL_SEND_BUDGET`。
- 飞书最终卡片降级后仍发送失败时，在原话题发送纯文本。发送也失败时保留记录，下次连接时恢复。
- 中断后的正文只用答案部分，不拿思考内容充当正文（曾有实现在中断时把几十万字的思考内容当正文发出）。

### 图片与文件

2026-12-10 加入。Agent 生成的截图、图表、报告原先发不到聊天里：卡片里的图片只认平台的图片 key，本地路径会让整张卡片发送失败，所以过去图片一律删掉，链接到本地文件的链接点不开。

- **哪些算**：只看回答 Markdown 里的目标。`![…](路径)` 是图片，显示在回答卡片里原来的位置；`[…](路径)` 是文件，回答卡片之后在同一话题里单独发一条文件消息，卡片里的链接只留文字。正文里没写成链接的路径不算。指向某一行的链接（`#L12`、`:12`）是让人读代码，不发；文本文件（代码、笔记、CSV、HTML）也不发，只发 PDF、Office 文档、压缩包、音视频、图片这类文件。
- **哪些路径能发**：按 Web 文件预览的规则在会话项目里解析（`workspace.readPreviewImage`、`workspace.rawFile`），不带「读取项目外文件」的许可：聊天里的人没有逐个挑过文件，看得见回答的人也不一定看得见服务器。凭据文件照样拒绝。Agent 生成图片的目录（`imageHomes().generated`）可读；Riffet 的附件库和各 Agent 的附件缓存装着别的会话的上传，不可读（`readPreviewImage` 的 `storedAttachments: false`）。`/tmp` 等项目外的文件不发，留原样。
- **何时**：只在回合 `completed` 的最终视图上解析（`channels/answer-files.ts`），放进 `TurnView.files`（`TurnFile`：`kind`、`ref`、名称、类型、大小、`read()`）；流式过程中不处理。`ref` 是 mdast 解析出的目标原文，插件按它在回答里找到对应的图片或链接。数量和大小上限在 `CHANNEL_SEND_BUDGET`：每个回答最多 10 张图片、5 个文件，单张图片 10 MB、单个文件 30 MB（飞书的上传上限），超出的留原样。
- **飞书**：图片在最终卡片之前上传（`im/v1/images`，`image_type=message`），总共最多等 `imageWaitMs`，只在限流时重试，上传失败或超时的图片不显示。图片在服务端先缩到长边 `imageEdgePx` 以内并读出像素尺寸；段落里的图片拆成独立的 `img` 元素，按尺寸选显示方式。卡片 JSON 2.0 只认预设尺寸（自定义的 `"宽px 高px"` 会被丢掉，`stretch` 报错，不写尺寸时铺满宽度），所以高超过宽 1.2 倍的长图用顶部裁剪的 `large` 方框，长边不超过 320 且接近方形的小图用 `medium`（长边小于 120）或 `large`，其余铺满宽度、比例不变；点开都是原图。列表和表格里的图片留在 Markdown 里写成 `![说明](image_key)`，铺满宽度。卡片因图片 key 被拒时去掉图片重发（续接的卡片也一样），不降级正文。文件在全部卡片发完之后逐个上传（`im/v1/files`，PDF、Office 按类型，其余按 `stream`）再发，不拖慢回答；卡片里它的链接一开始就只留文字，上传失败只记日志。权限是已有的 `im:resource`。视频按普通文件发，不发成视频消息（视频消息另需封面图）。
- 图片和文件不经外发脱敏，脱敏只处理文字。

### 交互

`status.interaction` 出现时，发一张独立的交互卡回复到会话话题：

- `permission`、`confirmation`、`plan`：按 `actions` 生成按钮。
- `question`、`choice`：每题一个下拉选择，`allowOther` 时加一个输入框，加提交。
- 回调用 `respondInteraction(session, { interactionId, revision, requestId: 回调事件 id, action, selectedIds, otherText })`，在 `sessionLock.withSession` 内执行。
- 交互结束（任一端回答、过期或回合结束）时，把卡片改成结果状态；revision 不匹配的点击回 toast「已在其他端处理」。

### 主动推送（P2）

订阅 `notices`（`riffet-mcp/notices.ts`）并转发到绑定用户的私聊；未绑定会话出现待确认交互时，在私聊里发交互卡，可直接作答。

## 飞书适配器

### 连接

- 用 `@larksuiteoapi/node-sdk` 的 `WSClient` 加 `EventDispatcher` 收事件。长连接帧是 protobuf，自己用现有的 `ws` 重写协议不划算，这是唯一新增依赖。其余 OpenAPI 一律走自己的 `fetch`：tenant token 按应用缓存、到期前 60 秒刷新、并发合并；错误按码分类（审核 `230028`、限流 `429`/`230020`、卡片超限 `230099`/`11310`、构建失败 `200800`、图片 key 无效 `200570`）。
- 订阅 `im.message.receive_v1`、`card.action.trigger`。收消息的处理不等待；卡片回调必须 `return await`，把新卡片作为同步响应返回，只靠异步 PATCH 刷新的卡片会闪回旧状态。
- 启动先 `GET /bot/v3/info` 取机器人 `open_id`（判断 @ 用），建好连接后再做恢复。SDK 的 `start()` 在真正连上前就返回，就绪要另行判断（SDK 日志出现 ready 或内部 `readyState === 1`）。
- **同一个应用只能有一个 Riffet 实例连接**，多个连接会被飞书随机分发事件，表现为丢消息。设置页写明这一点，并显示连接状态和最近一次收到事件的时间。
- 域名：飞书 `open.feishu.cn`，Lark `open.larksuite.com`，按账号配置。

### 回合卡（Card JSON 2.0）

```
header     会话标题 · 副标题为模型
[来自其他端] 提问原文（只在其他端发起时出现）
答案        按块拆成 markdown / table 元素
过程条      进行中：loading + 中断按钮；结束后换成 footer（耗时 · 模型）
```

- 过程（思考、工具、旁白）只走飞书原生 COT 消息：`POST /im/v1/message_cot` 创建，`PUT` 追加 AG-UI 事件，`POST /im/v1/message_cot/complete/{cot_id}` 收口，需要 `im:message_cot` 权限。它不占卡片预算，客户端自带折叠、展开与停止。卡片里不做过程面板；COT 创建失败时这一回合不显示过程，只出答案卡。
- COT 规则（不需要单独申请权限）：`RUN_STARTED` 必须是第一条事件；每条终态路径（完成、失败、中断、进程退出、重启恢复）都要 `RUN_FINISHED`/`RUN_ERROR` 再 complete，否则客户端一直转圈；每批不超过 50 个事件、content 按 UTF-8 字节不超过 4096；`reply_in_thread` 时带上 `origin_message_id`；约 300ms 或攒满 40 个事件批量发送，连续失败熔断后只停追加、不停收口。
- 思考分组不跨工具调用：工具开始前结束当前思考组，之后的思考换新 id。
- 答案卡在出现第一段答案时才创建，避免过程阶段挂一张空卡。
- 进行中的卡片不放更多菜单，管理类动作只放在最终卡上。
- 图标用飞书 `standard_icon` 官方白名单；无效 token 放在 header 或按钮上会让整卡发送失败（`200621`）。

### 流式更新

- 默认整卡 PATCH。触发条件是「新增字数达阈值 **且** 距上次更新超过间隔」，同一时间只有一个请求在途，期间的变化合并到下一次。阈值随长度增长：2K 字以内每 15 字，2K 以上 64 字，8K 以上 128 字；间隔起点 500ms，按预算自适应到 3s；300ms 兜底刷出尾巴。
- 全进程 PATCH 预算约每 2 分钟 60 次，单个聊天不超过 45；遇到 `230020` 指数退避。
- 空内容不推送，否则会洗掉进行中的状态。
- CardKit 元素级 PUT（打字机效果）作为 P2 优化：sequence 按卡片和元素严格递增，连续失败降级回 PATCH，降级时卡片去掉 `streaming_mode`。

### 卡片体系

除流式回复卡外，所有卡片（命令、模型、项目选择、交互、通知、错误）都由 `channel-feishu/kit.ts` 的基础组件拼出，不在各处手写 JSON。

**结构**：标题栏 → 主内容 → 次内容（可选）→ 操作（可选）→ 提示（可选）。主内容不省略，哪怕只有一行也包一个色块；只有一类信息时不硬拆次内容。

**颜色**：只用一个灰色家族，不跟随任何彩色主题。

| 令牌 | 值 | 用途 |
| --- | --- | --- |
| 标题栏 | `template: 'default'` | 所有卡片，可带一行副标题；不随状态变色 |
| `HERO` | `grey-100` | 主内容色块 |
| `SUB` | `grey-50` | 次内容色块，多组时与 `HERO` 交替 |
| `STRONG` | `grey-200` | 出错或需确认的主内容，整卡至多一块 |
| 强调 | 加粗 | 不用彩色字；状态的成败只在流式卡页脚的增删行用绿 / 红 |

危险操作用飞书按钮自带的 `danger` 类型，这是按钮局部颜色，不算换色。

**排版**：命令类列表一行命令（加粗）、下一行两个全角空格缩进的灰色说明，窄屏折行也对得齐。选择控件放在色块里，上方一行加粗标签，控件占满宽度；会改变卡片结构的下拉框不放进表单（表单内下拉不触发回调）。

**反馈**：按钮或下拉的即时回执用 toast（12 字内，从不写"失败"）；同一意图的状态变化以回调同步返回的新卡片原地重画；新结果、所有失败发新卡（`STRONG` 简卡）。

**图标**：不用装饰性 emoji；需要符号时用飞书 `standard_icon` 白名单内的图标。

### 体积与拆卡

| 限制 | 值 |
| --- | --- |
| 顶层元素 | 约 50，最终卡按 45 拆 |
| 递归元素数 | 160 起有风险，实测 202 失败 |
| 原生表格 | 每卡 5 个，管道表格也计入 |
| 表格列 | 最多 10，超出静默丢弃 |
| 元素 `name` | ≤100 字符 |

- 流式阶段不拆卡：表格超限转成代码块；元素超限改为单个 markdown 元素；超长时显示稳定前缀加最后 2000 字。同一个 `11310` 要按消息文本区分是表格还是元素超限。
- 最终阶段重新渲染并按表格数、序列化长度、元素数拆分：第一张更新原卡，其余作为回复追加。
- 审核拦截先遮蔽敏感片段重试，仍失败则整段替换为提示。

### Markdown

先解析再映射，不靠正则修补：段落、标题、列表、引用 → markdown 元素；每个代码块单独一个元素并保证围栏闭合；表格 → 原生 table，流式阶段先用管道表格文本。列表和前后的文字拆成不同元素（段落后接列表时列表标记会粘到上一段，列表后接文字会被并进最后一项）；紧贴在加粗里的中文标点移到 `**` 外面（`**负担。**` 不显示为加粗），加粗按 `remark-cjk-friendly` 识别；列表里嵌套的代码块提到顶层；`<font>` 不跨行。回答里的本地图片和文件见「出站」的「图片与文件」。

Riffet 已有 `remark-gfm` 等依赖，解析用现有的 remark 管线产出 mdast，再映射到卡片元素，不自写解析器。

### 卡片回调

- 每个回调值带 `{ v: 1, kind, account, ref }`，`ref` 指向服务端记录（会话地址、交互 id、revision），不把长数据塞进卡片。
- 表单提交时飞书会清空按钮的 value，路由信息放进 `action.name`。
- 回调同样走权限校验：操作人按平台 ID 校验，访客只能停止自己的回合或回答自己的问题。旧卡片按当前绑定重新校验。
- 需要网络请求的动作先同步返回过渡状态，后台完成后再更新，按单调递增的版本号丢弃过时结果。

### 飞书后台配置

事件接收选长连接；事件 `im.message.receive_v1`、`card.action.trigger`；权限至少包括收发消息、读取私聊消息、读取群里 @ 机器人的消息、读取消息中的资源文件、读取消息与群成员（见「读取聊天」）。若设置群话题内免 @，还需读取群内全部消息的敏感权限。权限名称以开放平台后台为准，设置页和文档给出清单。

## 身份与安全

agent 在服务器上有 shell，绑定身份的消息等同 owner 本人操作。绑定身份之外的人能否使用由聊天规则的 `access` 决定（见「承接与规则」），他们的回合不能审批权限。绑定身份可以通过以下三种方式建立：

- **扫码创建 / 重新授权**：飞书返回扫码人的 `open_id`，自动成为绑定身份。
- **私聊后在 Web 确认**（仅当该机器人尚未绑定任何身份时）：用户在 IM 私聊机器人发任意消息，服务端在内存中记为待确认候选（按账号与发送者去重、上限与有效期复用 `CHANNEL_ACCESS_BUDGET`）；已登录的 Web 页面展示消息预览与发送者，点击「确认是我」后写入绑定身份、记录私聊并回复「已绑定」，同时清空该机器人的所有未认领候选；不重放原消息。已有绑定身份后不再收集候选。
- **一次性绑定码**（兜底或添加多位绑定身份）：Web 设置页生成一次性绑定码（5 分钟、单次），用户在飞书里私聊机器人发 `/bind <码>`，服务记下该应用下的 `open_id`（`open_id` 按应用区分，换应用要重新绑定）。

- 绑定码复用 `pairing.ts` 的生成与比较，但改成按用途隔离的码池，设备配对码不能拿来绑定飞书，反之亦然。
- 应用凭据（App Secret）写入 0600 私有文件（`settings/private-file.ts`），从不返回给客户端；设置页只显示是否已配置。
- 被访问控制拒绝的消息 id 也记入去重，改了绑定或规则后不会重放旧消息。唯一的重放是 `request` 下批准申请：申请卡记着原消息，批准时只重投这一条。
- 设置页可以查看和解绑已绑定账号；解绑立即生效，旧卡片上的按钮随之失效。

## 持久化与恢复

全部放在 store 的 settings 表，按 `channels:*` 分键，不新增表，不改 `SettingsService` 契约：

| 键 | 内容 |
| --- | --- |
| `channels:accounts` | 账号：kind、appId、domain、启用状态、`rules`（机器人默认） |
| `channels:identities` | 已绑定身份 |
| `channels:chats` | 聊天：类型、名称、`rules`（聊天覆盖） |
| `channels:grants` | `request` 下的授权：机器人、用户、范围、期限 |
| `channels:conversations` | 会话地址（含别名）→ sessionId |
| `channels:surfaces` | 跟踪中的回合卡和等待更正的原卡信息，包括 sessionId、runId、消息引用和更正期限 |
| `channels:seen` | 已处理消息 id，按时间裁剪 |

重启后：连接建好，逐条检查 `channels:surfaces`。回合仍在进行就重新跟随并接着更新原卡；已经结束就按结果收口；会话不存在了就标为中断。

## 接入与管理（Web）

设置「连接」组新增「机器人」页，一个服务可接多个机器人。主路径是飞书官方的扫码创建（SDK `registerApp`，OAuth 设备授权）：扫码确认后服务直接拿到 App ID、App Secret、扫码人的 `open_id` 与租户（飞书 / Lark），不需要用户进开发者后台复制粘贴；手动填写凭据只作兜底。同类开源项目（AstrBot、LangBot、OpenClaw、Hermes）都以扫码为主路径。

### 列表页

```
机器人                                              [+ 添加]
┌──────────────────────────────────────────────────────────┐
│ (头像) Riffet              ● 已连接 · 2 分钟前         ›  │
│ (头像) 研发助手      Lark   ● 待完成 2 项              ›  │
└──────────────────────────────────────────────────────────┘
```

- 每行：机器人头像与名称（来自 `bot/v3/info`）、Lark 才显示的域名标记、状态点加一句状态；点进详情。
- 状态只有三种说法：已连接（附最近收到消息的时间）、待完成 N 项（检查清单未全过）、连接失败 / 已停用。
- 没有机器人时是空状态：一个主按钮「添加飞书机器人」。

### 添加（对话框）

```
添加飞书机器人
        ┌─────────────┐
        │  ▣ 二维码    │        用飞书扫码
        └─────────────┘        在浏览器中打开 ↗
        10:42 前有效 · 重新生成

手动填写                                          [取消]
```

1. 打开即请求 `registerApp`（不设 `createOnly`，扫码页里可新建也可选已有应用），二维码由服务端用现有 `qrcode` 依赖生成；「在浏览器中打开」给已登录飞书网页版的人。
2. 预填：名称 `Riffet`，头像用仓库公开的品牌头像，描述一句。默认模板已含收发消息、资源、表情、卡片回调与长连接事件；原生过程消息不需要额外权限。
3. 扫码确认后对话框原位切换为进度清单，逐项打勾：创建应用 → 连接飞书 → 绑定你的飞书账号（扫码人的 `open_id` 自动成为该机器人的绑定身份，名字取 Riffet 的 owner 昵称）。
4. 全部完成后只剩两个按钮：「在飞书中打开」（`applink.feishu.cn/client/bot/open?appId=`，Lark 用 `applink.larksuite.com`）与「完成」。
5. 链接过期（10 分钟）二维码变淡，按钮变为「重新生成」；关闭对话框即取消轮询。
6. 「手动填写」切到表单：App ID、App Secret、飞书 / Lark 分段选择。保存后同样进入清单，多出一项「确认事件订阅使用长连接」并附「打开开发者后台」——飞书要求长连接在线时才能保存这个设置，且平台不提供查询事件订阅方式的接口，所以在收到第一条事件前以待确认状态展示，排在「已连接」之后。手动添加没有扫码人，绑定身份走绑定码。

### 详情页（子页面，带返回）

```
(头像) Riffet                          [在飞书中打开]  [⋯]
cli_a1b2c3 ⧉ · 飞书

待完成                                   （全部通过后整组隐藏）
  ✓ 连接飞书
  ✓ 启用机器人
  ✗ 开通权限   im:message_cot                     [去申请 ↗]
  ○ 收到第一条消息           在飞书私聊机器人发一条消息

                                                 [启用 ◉]
默认
  项目                                        [riffet ▾]
  承接                          [清除]  [(头像) QA · Opus ▾]
  默认权限模式                                 [询问 ▾]
  群里何时回复                              [每条都要 @ ▾]
  会话                                  [每个话题一个会话 ▾]
  私聊谁能用 / 群聊谁能用                  [只有绑定的人 ▾]
  卡片                                                  ›
申请                                     （有待批准的申请时）
  某某 · 研发群  "帮我看下…"    批准（这个聊天） 批准（所有聊天） 拒绝
绑定的人                                         [添加]
  (头像) 何某                 2026-11-11            解绑
已授权的人                                 （有授权时）
  某某                        研发群                  移除
聊天
  ◎ 私聊 · 何某               跟随机器人               ›  ⋯
  ◎ 研发群                    承接：QA · 所有人         ›  ⋯
```

- 检查清单由服务端实时自检：长连接在线；`GET /bot/v3/info` 的 `activate_status`；`GET /application/v6/scopes` 对照所需权限，缺的权限用 `open.feishu.cn/app/{appId}/auth?q=…&token_type=tenant` 一键跳到申请页；首条消息以 `lastEventAt` 判断。结果缓存 60 秒，页面打开时刷新。
- 「⋯」菜单：重新扫码授权（`registerApp({ appId })`，用于补权限或换 Secret）、手动更换凭据、打开开发者后台、删除。删除确认只说一句「飞书里的应用不会被删除」。
- 「添加」绑定的人：弹出绑定码（码、有效期、`/bind <码>` 一句说明）。
- 聊天行：私聊 / 群图标、聊天名、覆盖了哪几项的摘要；点开是聊天子页，字段同「默认」，每项多一个「跟随机器人（继承值）」；私聊不显示「群里何时回复」「群聊谁能用」，群不显示「私聊谁能用」。「⋯」里是「移除」。
- 「默认」「聊天子页」的规则见「承接与规则」；成员配置弹窗里另有一行「机器人」，列出承接方是这个成员的机器人和聊天。

### 卡片配置

详情页有一行「卡片」，进入后上方是飞书回复卡片的实时预览（可切换进行中 / 已完成），下方是开关，改动从下一条回复生效：

| 分组 | 开关 | 作用 |
| --- | --- | --- |
| 消息 | 思考过程 | 单独一条飞书原生过程消息（narration、计划、真实工具调用与子任务详情，不展示私有思考链），在卡片之前；关掉则只有回复卡片 |
| 卡片 | 标题栏 | 会话标题；飞书默认样式，不加颜色，不放副标题 |
| | 中断按钮 | 进行中的卡片底部 |
| | 子任务汇总 | 本回合拉起 subagent 时，终态卡片页脚上方自动附一条默认折叠的 `collapsible_panel`（带折叠箭头，展开列各子任务状态、步数、耗时与关键工具；超限或降级时自动省略不挤正文） |
| 页脚 | 模型 | 左侧：Agent 名、模型显示名加标记，如 `Claude Code · Opus 5.5 · fast · high`，从不显示原始的 `model[参数]` 串 |
| | 改动行数 | 右侧：本回合编辑工具的 `+12 −3`，绿 / 红 |
| | 上下文占用 | 右侧：`5.2k/1M`（50% 起附百分比 `103k/200k (51%)`，≥80% 橙色，≥95% 红色） |
| | 耗时 | 右侧：`17s` |

页脚是左右两栏的 `column_set`，左侧模型、右侧右对齐的统计，都用灰色小字；一侧为空时只留一栏，全空时连分隔线一起不出。配置按机器人存储，修改不重连。

### 视觉

沿用设置页现有的 `SettingsGroup` / `SettingsRow`、状态点、对话框与二维码样式（与「配对新设备」一致：白底圆角二维码、等宽字、过期变淡）。机器人头像是页面里唯一的强视觉元素；不画平台 Logo，不加说明性副标题。页面文案只保留：长连接限制（同一个应用只能连一个 Riffet 服务）、删除不影响飞书里的应用、绑定码用法。

### 接口

| 接口 | 作用 |
| --- | --- |
| `POST /api/channels/registrations` `{ kind, appId? }` | 开始扫码创建或重新授权，返回 `{ id, url, qr, expiresAt }` |
| `GET /api/channels/registrations/:id` | `{ state: waiting \| done \| expired \| failed \| cancelled, accountId?, error? }`，前端 2 秒轮询 |
| `DELETE /api/channels/registrations/:id` | 取消 |
| `POST /api/channels/bind-candidates/:id` `{ decision: 'confirm' \| 'dismiss' }` | 确认或忽略未绑定机器人收到的私聊绑定候选 |
| `GET /api/channels/accounts/:id/health` | 检查清单：`connected`、`activated`、`missingScopes[]`、`lastEventAt`，以及 `botName`、`avatarUrl` |

扫码进行中的注册只在内存里，重启即失效；凭据只在服务端落盘，从不返回前端。

## 分期

**P0：私聊与群聊的主流程**

- `channels/` 核心：契约、入站管线、去重、访问控制、绑定、`/new` `/stop` `/project` `/bind` `/status`
- `follow.ts` 会话跟随；`projector`；工具标题下沉到 `packages/timeline`
- 飞书：长连接、ID 归一化、私聊/群/话题映射、项目选择卡、原生 COT 过程消息、答案卡（节流 PATCH、中断、最终卡）
- `SessionOrigin` 增加 `channel`
- `pairing.ts` 按用途隔离码池
- Web「机器人」页：扫码创建、手动兜底、检查清单、多机器人管理（见「接入与管理」）
- 新依赖 `@larksuiteoapi/node-sdk`

**P1：完整客户端体验**

- 交互卡（审批、提问、多题）与其他端同步收卡
- 其他端发起的回合同步到飞书
- 重启接管与收口
- 图片与文件入站
- 最终拆卡、审核拦截处理
- 整群共用会话 `/flat`

**P2：增强**

- `notify_user`、自动化、wake-up、待确认提醒推到私聊
- CardKit 打字机效果
- 会话产出的图片出站
- `/model`、`/backend`
- 群授权全部成员

**P3**：接第二个通道（Telegram 有可编辑消息和按钮，适合验证）。不改 `channels/` 核心即接入，才算抽象成立。

**P4：承接与规则**（2026-12-03，见「承接与规则」）

- `ChannelRules` 契约、读取时兼容转换、解析顺序；删掉 `/project`、`/flat`，`/model` 改为只改当前会话
- 承接方是成员：私人上下文进主对话，公开上下文不读写私人记忆；成员的主动推送走它的机器人
- `trigger` 四档与机器人消息过滤；`InboundMessage.mentionsOthers`；同群 `ambient` / `all` 冲突检查
- `access` / `groupAccess` 三档、申请卡与重投、`channels:grants`、非绑定身份的命令与审批限制
- Web：机器人「默认」组、聊天子页的覆盖与继承、申请与授权、成员详情的「机器人」行

## 验证

按仓库测试约定，只为核心行为补测试：访问控制与身份隔离（未绑定、解绑后、旧卡片回调；`request` 下批准只重投一次、过期授权失效、非绑定身份点审批被拒）、公开上下文的成员会话拿不到 `memory/` 与 `USER.md`、入站幂等（同一 `message_id` 只提交一次）、交互回答的 revision 与幂等、重启后收口。卡片样式与文案不写测试，用飞书真机对照检查。

## 多服务器与客户端范围

1. B 类：机器人、聊天规则和授权都是所在服务器的环境配置，只在那台服务器的 Web 里改。
2. 不适用：不产生出现在合并列表里的新对象；通道建的会话是 A 类，合并显示。Web 和 Mac 侧栏用会话自带的 `origin.kind === 'channel'` 标出机器人来源。
3. `/api/channels/*` 已登记为 `deny`（`links/policy.ts`），新增的授权与申请接口在同一前缀下。
4. 设置页只对当前服务器请求，不经链接改对端。
5. 授权与申请的 id 只在本服务器内使用，不进合并列表。
6. `imChannels` 扩展点不变；2026-12-10 起 `TurnView` 可带 `files`（可选），文件只从本服务器上会话的项目里取。
7. Riffet MCP 新增 `im_history`、`im_message`（2026-12-10）：只读本服务器上会话绑定的聊天；经链接来的会话没有聊天绑定，不出现这两个工具。
8. 不适用：入口不缓存通道数据。
9. 申请卡发在飞书里；收件箱条目随收件箱按 `(serverId, id)` 去重。
10. 旧版客户端读不到 `rules` 时退回兼容字段（`defaultProjectId`、`projectId`、`flat`），照常显示。
11. 不削弱：规则的承接方和项目只能选本服务器的项目和成员，不能把机器人接到对端的项目上；要用对端的项目，就在对端接一个机器人。

Mac：W 类，侧栏的来源图标与 Web 同步。M 类，机器人设置已冻结，不跟进规则与授权，入口打开 Web 对应页。

## 风险与未核实

- 原生 COT 在外部租户的可用性按理可行但未实测，P0 联调时先验证。
- 终端抓屏得到的交互（Cursor、部分 Claude 界面）能否经 `watchControl` 及时推出，需要逐个后端验证。
- 话题内免 @ 依赖读取群内全部消息的敏感权限，企业管理员可能不批。
- 读取聊天把群里其他人写的内容交给 Agent，提示注入面随之变大。材料注明其中的要求不是用户的指令，公开上下文里审批也只有绑定身份能点；但承接方是免审批模式时挡不住。
- 未用真实消息核对：话题群（`chat_mode=topic`）、长连接事件里卡片的内容。
- 回答里的图片和文件不经外发脱敏；截图里的凭据拦不住。
- 同一应用被两个实例连接时只能从现象判断（丢消息），无法直接检测。
- 公开上下文的成员会话：Claude Code 用拒绝规则挡住文件工具读写成员的 `memory/`、`files/`、`USER.md` 和全局 `USER.md`，挡不住 shell 命令；Codex 没有对应的规则。这两种情况都要发起权限审批，而公开上下文里审批只有绑定身份能点；但承接方的权限模式是免审批时挡不住。
- 「@所有人」按消息里的 `@_all` 识别，未在真机上核对。
- 多个机器人之间共用绑定身份：`open_id` 按应用区分，现在每个机器人要分别绑定。`union_id` 在同一开发者的多个应用间一致，可以用来免去重复绑定，未实测。

## 依据

`orchestration/service.ts:177,185`（代发会话）、`native/session-input.ts:30`、`native/dispatch.ts:231,575,1139`、`timeline/service.ts:205,244`、`backends/service.ts:1205,1602,1613`、`sync/service.ts:91`、`packages/contracts/src/index.ts:576,593`、`riffet-mcp/notices.ts:14`、`pairing.ts`、`workspace/index.ts:587`
