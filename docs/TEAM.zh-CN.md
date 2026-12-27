# Riffet 团队与成员

> English version: [TEAM.md](./TEAM.md)

日期：2026-11-25。状态：设计草案，演进替代 [ASSISTANT.md](ASSISTANT.md) 的单例「个人助理」。

将单例「个人助理」泛化为一组可自由创建、按需搭配能力的常驻成员（`AgentMember`）：个人领域专家（如投资理财）与项目专职岗位（如 QA、发版、SCM 打包）共用同一套底座，各自拥有独立的职责边界、经验记忆、模型与工具隔离。

## 1. 问题与定位

### 1.1 为什么演进掉单例个人助理

单例个人助理在高频、跨领域使用中会遇到三个结构性瓶颈：

1. **注意力与立场互相稀释**。在同一条主对话与同一份 `memory/` 里同时处理投资复盘、代码审阅和日常琐事，上下文噪音和思维定式会互相污染；工程里需要独立挑错的 QA 角色，也不能和追求交付的开发共享同一种「听话执行」心智。
2. **重复作业被迫依赖腐烂的长会话**。像跨环境打包（SCM / 发版）这类既要复用环境事实和踩坑经验、又需要临场判断的工作，用户往往被迫长期留着一条普通会话反复续聊——上下文越滚越脏、越跑越贵，压缩后反而丢掉关键参数。
3. **权限与记忆无法按岗位收窄**。全能助理同时持有个人记忆、所有项目视图、外部 MCP 和工作台设置能力；只要增加高风险外部工具，爆炸半径就是全局。

### 1.2 三层正交模型

团队不替代自动化，也不替代 IM 机器人。三者是正交的职责层，可自由交叉搭配：

| 层次 | 隐喻 | 职责 | 界面称呼 | 代码实体 |
| --- | --- | --- | --- | --- |
| 入口 | 谁来找 | Web、Mac、手机、飞书 / Telegram 渠道 | 端 / 机器人 | `Channel` |
| 触发 | 闹钟 | 定时（cron）、手动模板、后续、外部信号（Webhook 等） | 自动化 | `Automation` |
| 常驻角色 | 管家 | 固定职责、独立长期记忆、默认模型与能力边界 | **团队 / 成员** | `AgentMember` |

- 一个机器人（飞书 / Telegram 账号或群）可以绑定到任意项目或任意成员，不限制组合。
- 自动化（闹钟）保留其轻量价值；本期不改动自动化，远期可将自动化的执行目标扩展为唤醒指定成员（含 Webhook 等外部信号），见 §4.4。
- 原「个人助理」不再是硬编码特例：全新安装团队为空，仅在存在旧版单例个人助理数据时执行一次性迁移（写入持久化标记，不重复创建）；迁移后的成员与新建成员完全一致，可改名、调整作用范围/会话方式、归档或删除。

### 1.3 术语约定

`docs/GLOSSARY.md` 中，`Agent` 已指代 Claude Code / Codex / Cursor 等底层 CLI，`机器人 / Bot` 已指代飞书 / Telegram 通道，`档案 / Profile` 已指代后端配置档案。为避免出现「为这个 Agent 选择 Agent」的歧义：

| 位置 | 中文 | English | 说明 |
| --- | --- | --- | --- |
| 侧栏分组、移动端导航 | 团队 | Team | 替代原「个人助理」入口 |
| 单个常驻角色 | 成员 | Member | 界面不带 `Agent` 前缀 |
| 代码与协议类型 | — | `AgentMember` | 统一带 `agent` 前缀，与人类用户（`Owner`）区分 |

### 1.4 外部产品参考与取舍

| 范式 / 产品 | 取 | 不取 |
| --- | --- | --- |
| Claude Code Agent Teams | 独立上下文与独立 worktree；围绕共享任务单协作 | 任务级短命编队，结束后不沉淀项目级长期记忆 |
| OpenClaw / Hermes | 独立目录、受 git 管理的 Markdown 记忆、按身份隔离 MCP 与渠道 | 默认定时心跳空转烧 token；缺乏工程工单闭环 |
| CrewAI / Paperclip | 角色级运行预算上限与审批升级机制 | 拟人化群聊互相寒暄；人工维护冗长的静态 SOP 流水线 |
| Cursor Bugbot / Linear Agents | 极窄且独立的目标函数（挑错而非代写）；静默运行，有实锤才打扰 | 云端黑盒无状态，无法利用本机多端环境与可随时接管的实时终端 |

## 2. 核心模型

### 2.1 `AgentMember`

一个成员是一份持久化配置加一个独立目录。创建时只要求填写最小集合，其余能力在详情页按需开启：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` | UUID；由原个人助理迁移而来的保留稳定 id（如 `default`） |
| `name` | `string` | 显示名称，如「个人助理」「投资理财」「Riffet QA」「SCM 打包」 |
| `scope` | `{ kind: 'global' \| 'personal' \| 'project'; projectIds?: string[] }` | 作用范围：`global` 可跨项目；`personal` 无代码项目；`project` 绑定 1 个或多个项目 |
| `target` | `{ backendId; profileId?; model?; permissionMode? }` | 默认使用的底层 Agent（所选提供商需支持成员隔离）、Provider、模型与权限档位 |
| `capabilities` | `AgentMemberCapabilities` | 成员专属权限集合（§4.1）：`workspace`、`orchestrate`（调度）、`delegations`、`workbenchAdmin`，在常规会话底座之上叠加并受 `scope` 约束 |
| `dispatch?` | `'edits' \| 'all'` | 开始任务前（§4.1）：不设为 `edits` |
| `toolGroups?` | `ToolGroupId[]` | 成员默认继承的会话工具组（互联机器 `server:<id>`、配对设备 `device:<id>`、插件工具组、`riffet.agents`、`riffet.sessions`），对成员交互会话、被调用与后台委托统一生效 |
| `memory` | `{ consolidation: boolean }` | 是否启用后台整理，默认开 |
| `budget` | `{ dailyRuns: number }` | 任意 24 小时内后台运行次数上限（跟进、记忆整理、委托共用），受 `TEAM_BUDGET` 约束 |
| `pinned?` | `boolean` | 侧栏置顶标记 |
| `archivedAt?` | `number` | 归档时间；归档后停止后台触发并移出默认列表，记忆与历史会话保留 |
| `createdAt`、`updatedAt` | `number` | 创建与修改时间 |

成员对应的底层会话在 `Session` 上记录 `agentMemberId`；后台运行的会话沿用 `origin: { kind: 'agent-member', memberId, job, runId }`（兼容旧 `{ kind: 'assistant', ... }`）。

### 2.2 成员与普通会话的边界

- **普通项目会话**：一次性需求、临时探索、常规编码开发。用完归档，不维护独立身份和账本。
- **成员**：需要**长期积累专属记忆**、**保持独立立场**（如 QA 挑错、理财风控），或**反复复用固定配置与经验**（如发版、SCM 打包）的长期岗位。
- **零摩擦转化**：在任意本地交互式会话中，可直接让 Agent 调用 `agent_member` MCP 工具总结当前会话沉淀并创建/更新成员（§5.3），无需另起独立提炼接口或手工填表。

## 3. 目录、文件与记忆规则

不发明新的配置格式，直接复用业界与现有助理已验证的 `AGENTS.md`、`USER.md`、`memory/`、`.claude/skills/`、`packs/`、`.mcp.json`、`files/`，重点明确多成员与项目绑定后的职责划分和更新机制。

### 3.1 目录布局

```text
<stateDir>/team/
  USER.md                        # 全局极简主人档案（跨成员只读共享）
  <memberId>/                    # 独立 git 仓库，权限 0700
    AGENTS.md                    # 该成员的岗位职责、验收标准与红线
    CLAUDE.md                    # 服务端生成，引入 AGENTS.md 与全局 USER.md
    memory/
      MEMORY.md                  # 成员私有记忆索引（≤150 行）
      <主题>.md                  # 按主题细分的经验账本、踩坑记录、基准水位
    .claude/
      skills/<名称>/SKILL.md     # 成员专属 skill
      settings.json              # 成员局部设置
    packs/<packId>/              # 安装给该成员的能力包
    files/                       # 成员产出的长期文件（研报、检查报告等）
    .mcp.json                    # 成员专属 MCP 声明
```

成员会话的历史由所选 CLI 管理。Claude Code 使用 `~/.claude/projects/<成员目录>/`，Codex 使用 `~/.codex/sessions/`。Cursor 成员使用 `<stateDir>/cursor-standing/`，以隔离全局规则。TRAE CLI 成员使用单独的配置目录。登录和历史仍在所选提供商的原生状态目录。

系统提示与 Riffet 自带 skill 仍放在 `<stateDir>/team-runtime/`（成员目录之外），每次服务端启动重写，不进成员的 git 历史，成员的文件工具无法改写。

### 3.2 各文件的职责、读写权限与更新机制

| 文件 | 承担作用 | 谁可写 | 何时更新 |
| --- | --- | --- | --- |
| 全局 `USER.md` | 所有成员共知的基础背景：称呼、沟通风格、全局禁忌（硬限 ≤1000 字符） | **仅用户可写**（或成员提议、用户确认后写入） | 低频；禁止成员静默覆盖，避免跨领域记忆串味与并发冲突 |
| 成员 `AGENTS.md` | 岗位说明书：管什么、目标函数、输出约定、红线 | **仅用户可写**（沿用现有写保护；成员只能在回复里提议修改） | 创建或从会话提炼时生成；职责调整时人工修改 |
| 成员 `memory/` | 专业经验账本：环境指纹、踩过的坑、历史回归点、持仓复盘、已核查水位 | **成员可写**，用户可在界面删改 | 见 §3.4 双模式闭环；每轮结束 5 秒后自动 git commit（同 [ASSISTANT.md](ASSISTANT.md) §2） |
| `.claude/skills/`、`.mcp.json` | 成员独占技能与外部数据源 | 用户在成员配置页管理 | 按需增删，互不干扰 |
| `files/` | 面向用户的持久化交付物 | 成员可写，用户只读下载 | 运行过程中产出，不进成员 git 历史 |

### 3.3 绑定项目时的双 `AGENTS.md` 规则

当成员绑定了代码项目（`scope.kind === 'project'`，例如 `Riffet QA`、`SCM 打包`）时，CLI 的工作目录 `cwd` 必须落在**项目目录或从中切出的 worktree**，而不是 `<stateDir>/team/<memberId>/`。此时会同时存在两份 `AGENTS.md`：

1. **项目仓库的 `AGENTS.md` / `CLAUDE.md`**：由 CLI 按工作目录自然读取，负责仓库架构、编码约定、校验命令。
2. 成员规则、共享用户档案和可用的记忆索引由 Riffet 提供。详见[后端支持](guide/member-memory-backends.md)。

Claude Code 启动时通过本次 `--settings` 的 `permissions.additionalDirectories` 加入成员的 `memory/` 和 `files/`，写入仍按会话权限模式处理。群聊只加入该聊天的记忆目录。项目成员和群聊中的成员都从 `.claude/skills/` 加载自定义技能，命令列表中带 `member-skills:` 前缀。设置 `RIFFET_CLI_TRUST=0` 时由 Claude Code 询问目录授权。

成员可在 `.claude/skills/` 下为外部仓库的单个技能目录创建软链接。五个成员后端都会加载这些技能、本地技能和能力包。共享会话跳过指向 Riffet 私人数据的链接和被重定向的 `SKILL.md`。成员配置决定技能范围，模型决定何时使用。Cursor 和 Antigravity 在启动时复制技能文件，跳过隐藏文件、嵌套链接、凭据文件和超过 1 MiB 的单个文件。Linux 上的 TRAE 共享会话可向模型提供技能正文，Shell 受状态目录访问限制，可能无法读取技能的配套脚本。Codex 还会载入账号全局的 `AGENTS.md`。

冲突优先级明确写入成员系统提示：
- 涉及**代码风格、目录边界、仓库命令** → 服从项目仓库的 `AGENTS.md`；
- 涉及**岗位职责、权限红线、输出结构**（例如 QA 不得直接修改业务代码、发版必须走预检清单）→ 成员的 `AGENTS.md` 优先。
- **提交和推送分支**是项目工作的一部分，不用另外问用户：按项目仓库和成员 `AGENTS.md` 的规定做，二者禁止或要求先确认时照做。

系统提示分三层拼接（`assistant/home.ts#memberSystemPrompt`）：所有成员共用的工作方式与默认权限（`prompts/assistant-system.md`）；只描述环境、不定义身份的环境段（`prompts/member-environment.md`：成员目录与用户资料的路径、工作目录、用户资料是否可写、连续或每次新对话）；按能力追加的段落（`workbenchAdmin` 加 `prompts/workbench-admin.md`）。成员的身份和职责只来自成员 `AGENTS.md`，默认成员也一样，系统提示不给它单独的角色；它可以放宽或收紧「直接做」「先问再做」两级默认权限，「由用户决定」一级不受影响：改成员自己的 `AGENTS.md`、配置和权限，只在用户在对话里亲自要求时经 `agent_member` 做。每个成员一个系统提示文件（`assistant-runtime/system-prompt-<memberId>.md`）。

当成员为 `personal` 或 `global`（无特定项目）时，`cwd` 直接落在 `<stateDir>/team/<memberId>/`，与现有助理一致。

### 3.4 成员记忆

成员通过 `member_memory` 读取和保存主题。项目记忆限对应项目，通用资料仍归当前成员。模型保存明确结论时附上用户原话，其他推断可由用户确认。

后台整理在会话空闲、压缩前、凌晨 4 点或手动触发时检查新增内容。失败后保留待处理范围。关闭后台整理后，私人会话仍可保存记忆。来源、撤回和恢复规则见[成员记忆](ASSISTANT.md#54-记忆的规则)和[后台整理](ASSISTANT.md#74-记忆整理)。

用户原话和已有推断文字相同时，也会更新来源并改为明确表述。保存主题时会检查来源时间，晚到的旧消息不能覆盖更新的决定。恢复旧索引后再保存其他主题时，受管标题只取自内容仍与记录相符的主题。

运行 `pnpm exec vitest run apps/server/src/assistant/team.test.ts apps/server/src/assistant/consolidation.test.ts` 可复测。测试用临时数据库和合成会话，覆盖重复任务、项目隔离、纠正、遗忘、延迟写入和重启。模型是否正确理解偏好、长期减少了多少次纠正，需要另行评测。

## 4. 能力拼装、隔离与协作

### 4.1 能力超集模型（常规会话底座 + 成员专属权限）

**核心原则：成员会话的能力是常规会话能力的超集。**

- **常规会话底座（不因成员权限关闭而削减）**：
  - 所有常规基础工具（`schedule_wakeup` / `cancel_wakeup` / `list_wakeups`、`notify_user`、`read_context`、`list_devices`、`agent_member`、`agent_*`、引用范围的 `session_list` / `session_send`）对所有成员会话保留（仅系统项目仍隐藏 `schedule_task`）。
  - 常规会话可通过输入框「技能与工具」挂载的 `toolGroups`（互联机器 `server:<id>`、已配对设备 `device:<id>`、插件工具组 `<plugin>/<group>`、`riffet.agents`、`riffet.sessions`）全部可在成员的 `toolGroups` 字段中预设默认授权；成员的任何启动路径（主对话、`fresh` 每次新开、`@成员` 调用、后台委托、IM 通道）自动继承成员的 `toolGroups`，单次对话中仍可通过「技能与工具」临时调整。修改 `continuous` 成员的 `toolGroups` 时同步更新其活跃主对话。
- **成员专属权限（叠加在底座之上，并受 `scope` 收窄）**：

| 能力键 | 界面 | 包含工具与行为 | 作用域约束 | 默认 |
| --- | --- | --- | --- | --- |
| `workspace` | 读写代码目录 | 被调用时可用 `mode: "work"` 改动文件（`agent_call`） | 只对绑定项目的成员有意义，界面只在 `project` 下显示 | `project` 开 |
| `orchestrate` | 调度 | 看板工具（`task_list`、`task_get`、`task_create`、`task_start`、`task_comment`）、全量 `session_list` / `session_read`、不经 `@` 调用任意成员与 Agent（`agent_call`），并跟进自己派出的任务（§4.3） | `project` 只读写所属项目的任务与会话 | 全部开 |
| `delegations` | 后台委托 | `delegation_*`（定时、网页变化、GitHub 发版、任务状态、插件事件、Webhook） | 任务类订阅受 `scope` 限制 | `project` 以外开 |
| `workbenchAdmin` | 工作台管理 | `server_status`、`capability_read`、`setting_set`、外观与默认模型调整 | 仅限本机且仅在真实用户回合生效 | `global` 开 |

「开始任务前」（`dispatch`）只在开了调度时有意义：`edits`（改代码的先问我）只靠提示词约束，`all`（都先问我）由服务端强制，`task_create` 的 `start` 不生效、`task_start` 拒绝。

绑定项目的成员调度时只看得到、只能派它所属项目的任务与会话（`list_projects`、`session_list`、`session_read`、`task_*` 都按项目过滤）。

调度在两种会话里不生效：共享聊天里的成员会话（公开上下文），以及被 `agent_call` 调用的成员会话（它为调用方工作，不再派活，深度见 §4.3）。

2026-12-10 起 `taskBoard`、`memberCalls`、`externalTools` 三个键删除：前两个合并为 `orchestrate`，`externalTools` 早已由 `toolGroups` 取代。成员不再单独有「调用其他 Agent」（`riffet.agents`），调度包含它。

权限分级（直接做 / 先问用户 / 无此能力）沿用 [ASSISTANT.md](ASSISTANT.md) §6 的规则；后台运行统一以 `dontAsk` 启动，审批与高危发布确认只能交由用户在收件箱处理。

### 4.2 运行时隔离与不变量

服务端按提供商报告 `supportsStandingMember`。TRAE CLI 从 0.217.0 起支持成员。隔离细节见 [助理启动配置](ASSISTANT.md) 和 [TRAE CLI 成员配置](TRAEX.md#团队成员)。

- `NativeStandingHost` 从单例改为按 `agentMemberId` 解析：`launch(project, session)` 返回该成员独立的 `systemPromptFile`、`memoryDir`、`mcpConfigFiles`、`pluginDirs`、`protectedFiles`、`instructionFiles`、`skillsDir`。其中内置 `riffet:*` skill 按成员实际开启的 `orchestrate` / `delegations` 能力裁剪注入，未开启对应能力时不暴露相应技能说明。
- **预热键与工具列表不变量**（见 `apps/server/src/AGENTS.md`）：将 `agentMemberId` 纳入 `backends/shared/launch-input.ts#SessionLaunchInput`，各后端预热池按成员隔离键匹配，避免不同成员误复用彼此的 CLI 进程；同步更新 `riffet-mcp/service.ts#draftOf`，按该成员的 `capabilities` 与 `scope` 精确裁剪暴露给 CLI 的 MCP 工具集。

### 4.3 跨成员协作：围绕工件，禁止自由群聊

成员之间不提供自由多轮群聊，避免烧 token 空转与上下文漂移。Riffet 不另设一个总调度（super agent）：任何开了调度（`orchestrate`）的成员都可以派活，默认成员也只是其中之一。协作只走两条受控路径：

1. **按需点名咨询 / 委派**：扩展 [AGENT-CALLS.md](AGENT-CALLS.md)，允许用户在任意会话中 `@成员名`（排在 `@Claude` / `@Codex` 之前），用户显式 `@` 一律视为当场授权；开了调度的成员可在 `agent_list` 中看到团队成员与各 Agent 并自主发起调用。被调用方仍是一条带 `agentMemberId` 且可点开查看、可随时插话的独立真实会话（深度上限 1，不与主对话混跑并发），并列在被调用成员侧栏行展开后的会话里；消息气泡右侧标出发送者头像与名称，来信气泡克制使用低饱和度色彩与用户本人消息区分。
2. **看板任务**：有完成标准、需要跟进的工作走看板（[TASK-BOARD.zh-CN.md](TASK-BOARD.zh-CN.md)）。
   - **执行者可以是成员**（`WorkItemAssignee` 的 `{ kind: 'member', memberId }`）：开始时以这个成员的身份开会话，带它的职责、记忆、模型与工具。绑定项目的成员在任务的项目里做，只能接它所属项目的任务；全局与个人成员和被调用时一样在自己的目录里做，任务的项目是它拆给 Agent 的子任务的默认项目。用户在任务详情的执行者菜单里选，调度成员用 `task_create` 的 `member` 参数。
   - **谁派谁跟进**：任务记下 `supervisorMemberId`。调度成员派出的任务由它跟进；用户在看板上建的任务没有记督办成员，由「任务看板」设置里当前选的成员跟进，不选就不跟进（[TASK-BOARD.zh-CN.md](TASK-BOARD.zh-CN.md) §5.2）。跟进以督办成员的身份运行，用它的模型、记忆与每日上限。
   - **最多两级**：调度成员 → 带头成员 → Agent。执行者是开了调度的成员时，它在自己任务的会话里用 `task_create` 建的是这个任务的子任务：执行者只能是 Agent，项目默认同一个，由它自己跟进；同时未完成的子任务最多 `TEAM_BUDGET.leaderOpenTasks`（8）个。子任务的执行者即使被改成成员，也不能再往下拆；Agent 会话没有看板工具，派不出第三级。
   - **问题先交督办成员**：执行者用 `task_ask` 提问后，督办成员先看；它能从任务、评论和自己的职责里回答的，用 `task_continue` 回答，问题随之从收件箱撤下，这次回答和「继续」、返工一样计入连续推动的次数；只有用户能定的（审批、花钱、对外发送、删除、改需求、以用户名义做事）和推不动的交给用户。审批永远只能由用户处理。
   - QA 核查发现问题时，关联原任务则打回返工（沿用最多 2 轮上限，推不动进收件箱），发现主分支增量回归则直接在看板建单；打包 / 发版成员在门禁中发现旧测试断言过时等仓库债务时，除记录本次构建结果外，顺手在看板建单跟踪，不再让问题埋在聊天历史里。

### 4.4 与自动化（闹钟）的衔接（远期规划，本期不实现）

现有 `Automation`（[ORCHESTRATION.md](ORCHESTRATION.md) §5）保持不动。后续演进时，`Automation` 保持「触发条件 → 执行目标」的定位，只需做两项增量扩展即可与团队无缝打通：
- **执行目标**支持指向指定 `agentMemberId`（使用该成员的记忆、模型、能力与会话模式，而不只是无状态的 `projectId + target`）；
- **触发条件**扩展支持外部信号（如 Webhook、Git 分支新提交事件），作为唤醒成员的统一外部闹钟。

## 5. 界面与交互

### 5.1 侧栏入口

- 原侧栏顶部的「个人助理」行演化为可展开/收起的 **「团队 / Team」** 分组（手机底栏对应「团队」标签）。
- 初期所有未归档成员统一列在「团队」分组下，减少层级跳转；绑定了项目的成员在行尾以次级标签标出项目名，支持置顶排序。运行中、等确认、未读状态标记沿用现有会话行规则。
- 成员调用普通 Agent 时，只要有一个未归档的被调用会话在等确认，发起成员行就优先显示等待标记。调用结束后的未读状态只属于被调用会话。点击成员行打开上次看过的会话，没有时打开列表第一条。
- 分组标题行尾提供「新建」快捷操作；归档成员收在管理页中，不占日常侧栏。
- Web 和 Mac 在成员行下展开会话。置顶只在该成员内生效，最近置顶的排最前，其次为进行中的会话，其余按最近活动排序。默认显示 5 条，置顶、进行中和当前会话始终显示。展开状态存在本机，成员行只保留未列出的状态。
- Web 和 Mac 的成员会话菜单可编辑标签、置顶、转为任务或修改任务状态。置顶不改变成员顺序，也不会把会话放进普通列表或标签栏。自动创建任务见[任务看板 §4.3](TASK-BOARD.zh-CN.md#43-从哪里来)。
- *待观察*：当用户创建超过约 6–8 个成员后，再评估是否把 `project` 作用域成员同时折叠展示在各自项目树下。

### 5.2 成员主页（双模式共用骨架）

Mac 支持拖动成员排序，按入口服务器保存。成员设置集中提供职责、记忆和能力。成员后台运行和报告在会话侧栏与会话信息里查看。

Web 和 Mac 在入口服务器的新会话页按侧栏顺序把团队成员列在 Agent 下方。选中成员会打开该成员的新会话页，使用成员自己的目录、草稿和默认设置。发送首条消息后创建会话。

点开任意成员进入成员主页。页头固定显示成员名称、作用域标记（无项目时不显示）与右侧三个标准图标（成员信息、侧边面板、更多操作）：

- **`continuous` 模式（连续对话）**：直接呈现当前主对话，支持 `/new` 开启新话题，交互与原个人助理页一致；绑定项目的成员保留与项目相关的路径预览与变更侧板，无项目成员按 [ASSISTANT.md](ASSISTANT.md) §3.1 隐藏代码专属控件。
- **`fresh` 模式（按次新建）**：主区域直接是干净的新会话输入框（可附 2–3 条常用快捷提示词），每次发送创建一条属于该成员的新独立会话；下方或可切换列表展示该成员历次运行记录（时间、标题/摘要、状态），点开任意一条可查看完整转录或继续追问。

成员的设置都在成员设置弹窗里（`apps/web/src/app/team/MemberConfigDialog.tsx`），分四页：

1. **基础**：头像与名称；Agent 与模型、作用范围与绑定项目、读写代码目录（仅绑定项目时）、对话模式、每日运行上限；绑定到它的机器人；导出与删除。
2. **职责**：编辑成员的 `AGENTS.md`，下次启动生效。全局 `USER.md` 在「设置 › 团队」的「关于我」里改，所有成员只读。
3. **记忆**包含「后台整理」开关、适用范围、最近运行结果，以及「关于你」和「记下的事」。
4. **能力**：调度与开始任务前、后台委托、工作台管理；技能与工具（启动加载的 Skill 与 MCP 合计，点开扩展管理页；给其他会话发消息、插件工具组、手机、互联机器）。

入口是页头的「成员设置」，以及成员页输入框下的四张卡片（记忆、职责、能力、设置），各自打开对应的一页。会话信息只放这次会话相关的东西，成员这边只剩「文件」「委托」两行（有内容时才出现）。

关闭后台整理后，成员仍能在对话中记录记忆。记忆页显示待整理消息数、最近运行结果，以及可以立即整理或重试的时机。「整理记录」展开后可查看运行状态、处理范围、模型与报告的 token 用量。旧运行缺少记忆结果时，只显示运行状态。

展开主题或近期变更可以查看已有来源，并跳到本机成员会话中的原消息。近期变更详情包含修改前后内容。可以用「确认记忆」保留推断内容并确认它。展开会话中已记录的记忆读取工具，可以打开对应主题，查看来源或更正。更正和撤销使用页面显示的版本，遇到并发修改时需重新读取。「忘掉」移除由 Riffet 管理的主题。原会话、已加载的上下文、Git 历史、备份和 Agent 单独存储的记忆仍可能保留这些内容。

Mac：扩展的记忆管理归 M 类，在 Web 成员设置中使用。iOS 和 Android 继续通过兼容接口查看和删除成员的通用主题。

### 5.3 创建与演进

提供低成本创建与维护路径：

1. **极简新建**：表单只暴露常用项——头像、名称、职责说明（`AGENTS.md`）、工作范围（个人领域 / 绑定项目 / 全局）、底层 Agent 与会话模式；其余能力使用按作用域推导的合理默认值（例如个人领域默认开委托与浏览器、关工作区与看板；项目成员默认开工作区只读与本项目看板）。
2. **对话内通过 `agent_member` MCP 工具沉淀**：在任意本地交互式会话中，用户可以直接要求当前 Agent 基于本次对话上下文调用 `agent_member` 工具（`list` / `get` / `create` / `update`）创建新成员或迭代既有成员的 `AGENTS.md` 与配置，替代早期的菜单「提炼为成员」入口。
3. **从已有成员拆分**：在成员的记忆弹窗中，允许选中某主题文件（如 `<memberDir>/memory/investing.md`）一键迁出为独立新成员，连同相关委托一起转移，原记忆移出。

### 5.4 统一收件箱与 IM 通道

- **单收件箱**：所有成员产生的审批、提问、推不动的返工、以及需要拍板的 `ask` 报告，全部汇入同一个收件箱，条目附来源成员名称。
- **IM 通道承接**：机器人只负责入站，消息的承接方可以是 Agent 或任意成员，在机器人上设默认、按聊天覆盖（[channels.md](design/channels.md)「承接与规则」）。只有绑定身份本人的私聊是私人上下文，`continuous` 成员在这里进主对话；群聊和其他人的私聊是公开上下文，成员按聊天规则单开会话，不读写 `USER.md` 与 `memory/`，只带职责、能力与 `toolGroups`。成员的主动推送走承接方是它的机器人。

## 6. 典型场景走查

| 场景 | 名称 | 作用域 | 会话模式 | 能力搭配 | 记忆与运作方式 |
| --- | --- | --- | --- | --- | --- |
| 个人深聊专家 | 投资理财 | `personal` | `continuous` | `delegations`、`toolGroups`（行情 MCP + 浏览器），关调度 | 独立持仓逻辑、标的复盘与风控纪律；网页/定时委托盯财报与异动，完全不碰代码与工作台 |
| 高速迭代质量守门 | Riffet QA | `project: [riffet]` | `fresh` | `workspace`（只读或独立 worktree）、调度（仅 `riffet`）、`toolGroups`（浏览器） | 记账 `lastVerifiedCommit` 与历史高频回归区；独立上下文跑 `pnpm verify` 与跨端核对，发现实锤建单或打回返工，全绿静默 |
| 经验型发版 / 打包 | SCM 打包 | `project: [arch_agent]` | `fresh` | `workspace`、调度（仅 `arch_agent`） | 从旧打包长会话一键提炼；每次一句话起干净会话跑全套构建、上传与回读验收，遇过时测试顺手建单，关键发布动作进收件箱确认 |
| 跨项目总管 | 个人助理（默认） | `global` | `continuous` | 调度、委托、工作台管理 | 负责跨项目统筹、日程提醒、不知道找谁时的统一入口；把活派给专职成员或 Agent 并跟进 |

## 7. 从现有「个人助理」的迁移

升级必须无损，不丢失任何记忆、对话或通道绑定：

1. **目录与数据**：仅在未迁移且检测到旧 `<stateDir>/assistant/`、旧 `system: 'assistant'` 项目或旧 `AppSettings.assistant` 键时执行一次性幂等迁移（全新安装不自动创建成员，直接写入 `team:legacy-default-migrated` 标记）：
   - 将原 `USER.md` 复制到 `<stateDir>/team/USER.md`（若超过全局上限，保留副本并在通知中提示整理）；
   - 保留原 `<stateDir>/assistant/` 目录（完整 git 历史、`AGENTS.md`、`memory/`、`.claude/skills/`、`packs/`、`files/`、`.mcp.json`）供迁移出的成员继续使用；
   - 创建迁移成员（`id: 'default'`，`name: '个人助理'`，`scope: { kind: 'global' }`，`sessionMode: 'continuous'`，开启 `global` 的默认能力），之后与普通成员完全平权（可修改作用范围/会话方式、归档或删除，删除后不再自动重建）。
   - 2026-12-10 起 `AppSettings.assistant` 只剩 `timeZone`。服务端启动时一次性把旧的 `backendId` / `profileId` / `model`（默认成员没有 `target` 时）、`consolidation: false`、`dailyRuns`、`dispatch` 移进默认成员，`supervision: true` 变成 `workItems.supervisor = 'default'`，并从设置文件里删掉这些键（`SettingsService.readLegacyAssistant` 读、成员存好后 `clearLegacyAssistant` 删）。之后客户端再写这些键会被拒绝。
2. **数据库关联**：
   - 原系统项目 `Project.system === 'assistant'` 与 `mainSessionId` 绑定至 `default` 成员；
   - 读取 `assistant_runs` 和 `assistant_delegations` 时，缺少成员 ID 的旧记录归属 `default`。旧通知在 `assistant_pending` 增加 `member_id` 列时回填 `default`；
   - IM 通道中已绑定成员的聊天记录按 `project.agentMemberId` 映射。
3. **能力包（Packs）**：团队共享能力包存放于 `<stateDir>/team/packs/`（经 `/api/team/packs` 管理），成员也可在自身目录的 `packs/` 中安装专属包。旧目录里由插件安装的副本停止加载，启用的插件统一同步到共享目录。
4. **旧单助理路由下线**：原 `/api/assistant/*` 接口与侧栏旧 `assistant` 目的项已移除，各端统一通过 `/api/team/*` 接口操作。

## 8. 接口、预算、多服务器与客户端范围

### 8.1 HTTP 接口概览

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/team/members` | 列出全部成员（含默认与归档过滤参数）及最近状态摘要 |
| `POST /api/team/members` | 新建成员（生成独立目录与初始 `AGENTS.md`） |
| `PATCH /api/team/members/:id` / `DELETE /api/team/members/:id` | 更新配置、归档或删除成员 |
| `GET/PUT /api/team/user-profile` | 读写全局共享 `USER.md` |
| `GET/PUT /api/team/members/:id/instructions` | 读写该成员 `AGENTS.md` |
| `GET /api/team/members/:id/memory`、`DELETE .../memory/:name` | 查看与删除成员私有记忆主题文件 |
| `GET /api/team/members/:id/files`、`GET .../file` | 列出与下载成员 `files/` 产出 |
| `POST /api/team/members/:id/files/reveal` | 在服务器的 Finder 里选中一个产出；只接受本机直连，经互联拒绝 |
| `GET /api/team/members/:id/runs` | 成员历次独立运行与后台运行记录 |
| `POST /api/team/members/:id/sessions` | 为该成员发起新会话（`fresh` 模式新建；`continuous` 模式返回或初始化主对话） |

| `GET /api/team/delegations`、`POST /api/team/delegations/:id/end` | 列出团队委托、结束指定委托并同步解绑任务追踪 |
| `GET/PUT/DELETE /api/team/packs[/:id]` | 管理 `<stateDir>/team/packs/` 下的团队共享能力包 |
| `GET /api/team/runs/usage`、`GET /api/team/members/:id/runs/usage` | 查看团队汇总或单成员近 7 天后台运行用量 |

成员导出为文件、在另一台服务器或另一个用户处导入的接口（`POST /api/team/members/:id/export/preview`、`POST /api/team/members/:id/export`、`POST /api/team/import/preview`、`POST /api/team/import`）见 [MEMBER-PACKAGES.md](MEMBER-PACKAGES.md)。

### 8.2 资源预算

上限统一声明在 `packages/contracts/src/budgets.ts` 的 `TEAM_BUDGET`（替代或扩展 `ASSISTANT_BUDGET`）：
- 单台服务器活跃成员上限（如 24 个）；
- 全局 `USER.md` 字符上限（1,000 字符）；
- 成员级与全服务器级并发后台运行上限（如全局并发 3、单成员并发 1）及 24 小时总运行次数上限，避免多个成员叠加导致失控扣费；
- 每个成员的 `memory/` 读取、主题文件数量与运行历史保留策略沿用 `ASSISTANT_BUDGET` 上限，成员删除时一并回收记录与目录。

### 8.3 多服务器

按 [多服务器适配规范](guide/multi-server.md) §2 逐条核对：

1. 成员配置由所属服务器管理（B 类）。成员会话和打开会话必需的身份信息跟随工作对象（A 类）。
2. Mac 和 Web 协商 `linked-team-v1`，通过初次加载和列表流接收有序的 `linkedTeamMembers`。离线时保留已有历史，解除互联后清除。
3. 团队路由只允许协商后的头像读取。管理、授权和记忆留在对端。
4. 客户端向成员所在服务器发送 `POST /api/sessions`。对端校验项目范围并采用该成员的配置。已授权入口可续发原会话，沿用原有记忆范围和工具权限。创建来源仅用于列表筛选和区分访客身份。
5. 成员 ID（含 `default`）在单台服务器内唯一，按服务器和成员 ID 保存展开状态和历史。
6. **插件扩展点范围**：现有 `assistantEvents`、`assistantPack` 继续归为 `global`（仅作用于本机成员）；不新增 `object` 级扩展点。
7. **Riffet MCP 工具**：成员与本机常规会话一致，可通过 `toolGroups` 显式挂载互联机器（`server:<id>` → `remote_list` / `remote_exec`），并受对端入站开关实时约束；`defineRead` 类工具仍沿用 `servers` 声明（仅 `global` 作用域且工具标为 `linked` 时跨服务器查询）。
8. 成员摘要随所属服务器的列表更新，离线保留最后一次结果。头像经所属服务器的路径读取。
9. **提醒与推送**：由成员所在服务器发出，入口代推时按 `(serverId, memberId, runId)` 去重。
10. 入口团队使用 `team-members`。互联名单需要 `linked-team-v1`，旧版不会显示对端成员。
11. 互联只开放头像读取和工作所需的成员摘要。对端不能经链接读取或修改成员记忆、MCP 凭据和工作台设置。

### 8.4 客户端范围

- **Web**：完整实现（侧栏团队列表、成员双模式主页、新建与从会话提炼、成员配置与记忆管理、通道绑定）。
- **Mac**：`Mac：W 类（侧栏团队入口、成员对话与按次发起、统一收件箱），M 类（创建成员、编辑职责/能力/记忆/预算、提炼配置）`。W 类随主线做原生实现，M 类通过 `WebHandoff.open(_:in:)` 一步直达 Web 对应成员配置页，不新增原生管理表单。
- **Android / iOS**：底栏「团队」标签是成员列表（[移动端页面](design/system/mobile.md) §9.12）：连续对话的成员直接进主对话，每次新建的成员进它的会话列表；会话详情面板里看记忆、规则、能力、文件与委托；可新建（头像、名称、职责、范围、会话方式、Agent）、置顶、归档、删除成员；会话页输入框支持 `@` 成员与 Agent。能力开关、每日运行上限与其余配置在 Web 上改。

## 9. 分期规划与待定项

### 9.1 建议分期

- **Phase 1（多成员底座与迁移）**：实现 `AgentMember` 存储与 `<stateDir>/team/` 目录管理、旧个人助理无损迁移、`continuous` / `fresh` 双会话模式、侧栏可折叠「团队」列表，以及通过 `agent_member` MCP 工具在会话中创建与迭代成员。
- **Phase 2（项目绑定、能力拼装与协作）**：落地绑定项目时的双 `AGENTS.md` 注入、`6` 项能力按作用域裁剪、项目看板闭环（建单/返工）、扩展 `@成员` 调用，以及 IM 机器人绑定到指定成员。
- **Phase 3（外部闹钟与仓库共享）**：自动化（`Automation`）支持将执行目标指向成员并接入 Webhook / Git 提交信号；探索项目成员职责随仓库 `.riffet/team/` 共享（本机私有账本与凭据仍留在 `<stateDir>`）；统计页增加按成员维度的 token 用量与产出视图。

### 9.2 待定项

- **侧栏多成员收纳**：当用户创建大量绑定项目的成员后，是否在项目树下同步展示该项目成员，留待 Phase 1 实际使用后决定。
- **全局 `USER.md` 的更新体验**：是否允许 `default` 成员在对话中发起「更新全局档案」的结构化确认卡片，还是完全由用户在设置页手动编辑。
- **成员默认头像 / 视觉区分**：遵循 `DECISIONS.md`「侧栏保持克制、不堆砌花哨图标」的原则，侧栏成员行使用统一中性图标还是轻量自定义标识（如首字/Lucide 图标），实现界面前在 `/design` 页对照确认。
