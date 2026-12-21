# AI 友好工程机制（AIF）

返回 [中文 README](../../README.zh-CN.md)。

本文规定 Riffet 仓库如何降低 agent 理解、调试和修改代码的成本，并在长期迭代中保持这一水平。Riffet 的代码基本由 agent 编写，结构劣化的速度与提交速度同量级，所以本机制按反馈系统设计：持续采集信号，按信号调整规则、模块边界和机制自身，而不是一次性定好一套规则。数据截至 2026-11-19。

## 1. 现状

### 1.1 数据

| 项 | 值 | 来源 |
|---|---|---|
| 提交 | 90 天 946 个，其中 fix 369 个（39%）；fix 提交没有结构化的原因记录 | git |
| 跨端提交 | 851 个触及 `apps/`、`packages/` 的提交中，391 个（46%）跨两处及以上，77 个同时改了服务端、Web、Mac、移动端和 `packages/` | git |
| agent 回合 | 本仓库约 3200 个回合、20 万次工具调用，平均每回合约 60 次 | 本机 `workbench.db` 的 `tool_calls` |
| 编辑占比 | 修改文件的调用占全部调用：Claude 6%、Codex 8%、Cursor 19% | 同上 |
| 超过 1000 行的源文件 | 46 个：服务端 19、移动端 12、Mac 11、Web 4（不含生成的主题文件） | `wc -l` |

编辑占比说明 agent 的大部分开销在读代码、搜索和运行命令上，即理解和验证。fix 占比说明改错的代价同样高。

90 天内被 fix 提交改动最多的文件：

| 文件 | fix 提交 | 行数 |
|---|---|---|
| `apps/web/src/app/terminal/NativeSession.tsx` | 52 | 1437 |
| `apps/web/src/app/session/TranscriptView.tsx` | 42 | 1655 |
| `apps/web/src/app/session/Timeline.tsx` | 36 | 989 |
| `apps/server/src/backends/codex/runtime.ts` | 34 | 3934 |
| `apps/server/src/backends/codex/index.ts` | 30 | 1515 |
| `apps/web/src/app/session/Composer.tsx` | 29 | 1831 |
| `apps/server/src/backends/service.ts` | 29 | 1431 |
| 原 `apps/server/src/backends/claude/history.ts` | 28 | 1916 |
| `apps/server/src/native/dispatch.ts` | 21 | 1628 |

### 1.2 架构上的已知结构

- **客户端逻辑两套，界面四套**。Web 是 TypeScript；Mac、iOS 和 Android 通过 RiffetKit 共用 Kotlin 的同步、缓存与解码逻辑。时间线在服务端折叠（[同步协议 v3](../SYNC-V3.md)）。跨端成本主要在界面层，以及 TypeScript 与 Kotlin 两套逻辑之间。
- **Agent 后端八个，并且还在增加**。每个后端解析一到多条外部输入：终端屏幕、会话记录文件、App Server 协议、hook 事件、流式 JSON。外部 CLI 的行为随版本变化，是最大的隐式知识来源。
- **插件是对外平台**。插件 API 由 `gen:plugin-api` 管理发布形态，内部插件在仓库外维护。为插件编写代码的 agent 同样是这套机制的使用者。
- **多个 agent 会话同时在同一工作区的 main 上修改**。任何基于 `git diff` 的改动范围都会混入其他会话的改动。

### 1.3 已有的约束

- `AGENTS.md` 分根目录与各端两层。
- 11 个 `check:*` 脚本；`check:layers`、`check:design`、`check:perf` 带只减不增的基线。
- 14 个生成物由 `gen:*:check` 校验；`gen:contracts` 从 TypeScript 生成 Kotlin 契约；`gen:timeline-fixtures` 生成同步契约的测试数据，Kotlin 解码器用它测试。
- 录制与回放：Claude 屏幕解析有两个 CLI 版本的录制数据（`apps/server/src/backends/claude/fixtures/screens/`）；移动端终端引擎用 tmux 录制流做一致性测试（`scripts/record-terminal-fixtures.ts`）；Web 转录可录制同步流并在无头浏览器回放（`scripts/replay-transcript.ts`）。
- 排障：`riffet doctor --json`、`riffet logs --scope --json`，以及 `scripts/` 下的 `probe-*` 端到端探针。

### 1.4 问题

| 成本 | 问题 |
|---|---|
| 理解 | 知识按功能写在 `docs/` 下 47 份平铺文档里，代码按目录组织，两者之间没有索引。agent 靠搜索拼出改动范围内的规则。热点文件过大，读一次就占满有效上下文。 |
| 调试 | 只有 Claude 屏幕解析有录制数据；Codex、Cursor 等后端复现只能接真实 CLI。排障结论留在会话里，没有回到仓库。 |
| 开发 | 「改 A 必须同时改 B」的规则只写在文档里（如根 `AGENTS.md` 的预热键）。该跑哪些检查靠读 `AGENTS.md` 的对照表。同一功能的界面分布在四端，漏改要到实机才发现。 |
| 演进 | 规则只增不减，根 `AGENTS.md` 和各类文档持续变长；没有信号说明哪条规则有效、哪条已经过时；模块边界一旦划定就没有复核时机。 |

## 2. 目标与度量

agent 接到任务后：

1. 用一条命令拿到本次改动范围内的规则、同改项和验证命令，输出有长度上限；
2. 涉及外部 CLI 行为时，能用录制数据在本地确定性复现；
3. 改完用一条命令跑完该跑的检查，漏掉的同改项被检查拦下；
4. 单个模块能在一次阅读内读完入口和直接依赖。

机制本身：

5. 每次修复都能归到一类缺失的知识或检查，归类结果驱动机制调整；
6. 规则、知识条目和模块边界都有复核与退役的路径。

度量按模块统计，只看趋势，不合成总分，也不设为合入门槛（指标一旦成为门槛就会被优化成数字本身）：

| 指标 | 定义 | 数据源 |
|---|---|---|
| 首次编辑前调用数 | 回合内第一次修改文件之前的工具调用数 | `workbench.db` 的 `tool_calls`，按回合排序 |
| 验证失败数 | 回合内失败的命令调用数 | `tool_calls.failed` |
| 返工率 | 30 天内触及该模块的提交中 fix 的占比 | git |
| 修复归因分布 | fix 提交按缺失类型的分布（§5.6） | 提交尾注 |
| 跨端遗漏 | 归因为「跨端」的 fix 数 | 同上 |
| 外部行为覆盖 | 场景 × 后端 × CLI 版本矩阵中有录制数据的格数（§5.4） | 录制目录 |
| 热点 | 30 天改动次数 × 文件行数，取前 20 | git |

`tool_calls` 目前只有工具名和失败标记。按模块归因需要每次调用的目标路径，阶段 2 从 journal 的工具行取，取不到时在写入侧补字段。这些数据只在本机，外部贡献者没有；机制的拦截部分不依赖它们。

## 3. 设计原则

1. **推导优先于声明**。模块范围、依赖、同改关系、热点都能从目录、导入关系和 git 历史算出，只声明算不出的意图：层级、允许的依赖、不变量。手写的映射本身就是会过期的隐式知识。
2. **声明与代码放在一起**。模块的声明和文档放在模块目录里，随代码移动、重命名和删除；全局视图由脚本生成，不手写。
3. **知识的落点按可靠程度选择**：从结构上消除，好于从单一来源生成，好于检查拦截，好于写进模块文档，好于写进全局文档。
4. **在接口处验证一致性**。跨实现的一致性（八个后端、两套客户端逻辑）用一套共享场景在接口处验证，不在每个实现里各写一份。
5. **按反馈迭代**。每次修复记录缺了什么；规则记录触发次数；按这些信号升级、降级或删除规则，复核模块边界。
6. **机制自身有预算**。agent 上下文有限，分发给 agent 的内容有长度上限；新增一条规则时，说明它替代或淘汰了什么。
7. **只减不增**：现存超标进基线，新改动不能让基线上升，不做一次性全量改造。
8. **与具体 agent、具体仓库无关**。机制由仓库文件和命令组成，任何 agent 读到的都是同一份；引擎不写死 Riffet 的目录，插件仓库也能使用。Riffet 自身的会话能力只用来加速。

## 4. 结构

机制分三条回路，时间尺度不同：

| 回路 | 时机 | 输入 | 动作 | 输出 |
|---|---|---|---|---|
| 改动回路 | agent 修改期间，秒级 | 本会话改动的文件 | 分发模块上下文；运行受影响的检查与测试 | 上下文、检查结果 |
| 提交回路 | 提交与 CI | 提交内容与尾注 | 全量检查；校验 fix 尾注；校验录制数据 | 合入或拦截；归因记录 |
| 演进回路 | 每周，由 Riffet 自动化执行 | git 历史、`workbench.db`、最新版本 CLI 的实测结果 | 生成报告；挖掘变更耦合；检测 CLI 漂移；列出待复核的规则、条目与边界 | 改造优先级与机制调整项，由人确认后执行 |

改动回路和提交回路是确定性的，决定能否合入；演进回路只产出建议，不自动修改规则或代码。

## 5. 组成

### 5.1 模块

**范围由目录推导**。默认每个含模块文档的目录是一个模块，范围是该目录减去其中更深的模块。服务端的层级只在 `scripts/check-layers.mjs` 的 `LAYERS` 里声明一处，`aif` 读取它得出模块所在的层，模块文档不再重复声明（写了 `layer` 会被 `check:modules` 拦下）。

**声明写在模块文档的头部**。每个模块根目录放一份 `AGENTS.md`，头部是机器读取的声明，正文是给 agent 的知识。一个文件同时承担两种职责，避免声明与说明分离后不同步：

<!-- doc-paths:off -->
```markdown
---
module: server.backends.codex
recordings: fixtures
verify:
  - npx vitest run apps/server/src/backends/codex
co-change:
  - when: launch.ts#warmKey
    with: [apps/server/src/backends/claude/warm.ts#claudeWarmKey]
    reason: 影响启动的会话字段要同时进各 Agent 的预热键
---

## 职责
……
```
<!-- doc-paths:on -->

正文固定五节：

| 节 | 内容 |
|---|---|
| 职责 | 一句话 |
| 入口 | 读这个模块从哪几个文件开始 |
| 不变量 | 改动时不能破坏的约束 |
| 外部行为 | 依赖的 CLI 行为，每条对应一个录制场景（§5.4） |
| 排障 | 症状 → 先看哪里：日志 scope、数据库表、回放命令 |

正文不超过 80 行；不写目录地图和实现过程。`docs/` 下的功能文档继续记录设计和原因，并链接到相关模块。

**上级模块的约束不丢**。`aif context` 完整输出改动所在的模块，同时列出路径上的上级模块文档和目录规则，例如改 Codex 后端时会提示服务端根模块。

**全局视图按需计算，不提交生成物**。`pnpm aif modules` 扫描所有模块文档列出模块与层级，`check:modules`、`aif context` 和报告每次运行时同样现场计算。扫描只需几十毫秒，提交一份索引只会多一个需要同步的文件。

`check:modules` 检查：

- 声明合法：`module` 唯一，正文恰好是上述五节、不超过 80 行且不超过 2500 token（`scripts/aif-signals.ts#DOC_TOKEN_LIMIT`；历史超限模块文档记在 `scripts/aif-baseline.json` 的 `docTokens`，超出基线 `+500` token 以内警告、超过 `+500` 直接拦下，`--update` 只减不增），`verify` 引用的脚本和路径存在；
- 锚点存在：正文和 `co-change` 中的 `文件#符号` 指向的文件存在、符号出现在文件里；正文里反引号括起的源文件路径和以 `/` 结尾的目录也必须存在；
- 否定锚点：任意 Markdown 里，一条「未实现」「尚未实施」「待建设」的说法可以在同一行末尾带 HTML 注释 `<!-- absent: 文件#符号 -->`（`文件` 单独也可，多个引用用空格分隔，路径写法与上一条相同，要写仓库根起的路径）。引用指向实现后会出现的文件或符号；`check:modules` 发现它已存在时报错「文档称未实现，但 X 已存在，更新这条说法」，符号判断与正向锚点共用 `anchorProblem`。只在实现后必然出现某个可预期的文件或导出符号时才写，落点说不准就不写；
- 单文件行数：不在基线里的手写源文件不超过 1000 个有效代码行（`scripts/aif-signals.ts#countEffectiveLines`：排除空行、单行/块级注释与 `import`/`package` 声明，不含测试、KMP `*Test/` 测试集、录制数据与由 `gen:*` 生成的文件），超过就拦下（error）。现存超限记在 `scripts/aif-baseline.json`：历史基线文件增长在 `+100` 有效行宽限内由 `check:modules` 与 `verify` 给出警告（warning），超过基线 `+100` 有效行（`scripts/aif-signals.ts#BASELINE_GRACE`）直接拦下（error），防止核心大文件无上限膨胀；拆分按 `pnpm aif sizes` 热点排期推进，基线仍只减不增（`--update` 降低基线、删掉回到 1000 行以下的项，`--update --add <路径>` 登记存量超限文件）。有意保持较大的文件（内聚的状态机、协议定义、预算声明表）记在同一文件的 `exempt`，写明上限与原因，超过上限直接拦下（error）。生成文件由文件名前缀/后缀（`.generated.`）或文件头声明自动排除，改由对应 `gen:*:check` 校验。拆分只沿真实边界：状态归属、无状态计算、对外协议，不为凑数新建模块。1000 来自经验，`aif sizes` 按语言重算文件大小与修复比例的关系，用来复核这条线（见 §10）。Swift 与 Kotlin 目前看不出大小与修复比例的关系，1000 对它们只拦新增的大文件、不作拆分依据；某种语言的曲线若出现稳定的拐点，再给它单独的线；
- 覆盖：`scripts/aif.ts` 的 `COVERED` 列出的目录里，每个手写源文件都属于某个模块：服务端（阶段 1）、Web 与 `packages/*/src`（2026-12-02）、内置插件、Mac 的 `apps/macos/Riffet/` 与 `apps/mobile/`（2026-12-03）、`scripts/`（2026-12-13）。各端的根模块（如 `apps/server/src/AGENTS.md`、`apps/macos/Riffet/AGENTS.md`、`plugins/AGENTS.md`、`scripts/AGENTS.md`）承接没有自己文档的目录；修复集中的目录各有模块文档。`apps/macos/AGENTS.md`、`apps/mobile/AGENTS.md` 是目录规则，不是模块，`aif context` 把它们列为上级规则；
- 依赖边界：服务端六层继续由 `scripts/check-layers.mjs` 的 `LAYERS` 约束；2.0 起 `check:layers` 同时解析 Web 的 `@/` 与工作区别名，并守住首批三类边界：`packages/` 不反向引用 `apps/`；Web 底层（`components/ui`、`sync`、`lib`、`workspaceStore`）不回引页面与壳层；已开缝模块只经公开入口使用（`check-layers.mjs` 的 `SEAMS`：`lib/api/*` 只经 `lib/api.ts`，`app/terminal/` 以外只有 `app/workbenchSession.tsx#renderWorkbenchSession` 能装配 `NativeSession`）。新开一条缝时，在同一改动里把它登记进 `SEAMS`。

### 5.1.1 AIF 2.0：架构角色、落点与设计前置

1.0 解决了「拆存量」与「防回归」，但拦不住迭代时把新状态、新分支顺手堆进宿主文件。2.0 把治理前置到**落点与所有权**：

**所有权五问**。往已有文件加代码前，先核对新状态/副作用的五个问题：**谁创建、谁写、用什么身份索引、谁释放、晚到结果写给谁**。五个答案都与原所有者一致时，原地扩展最清晰；只要出现分叉，按角色边界落点，不为凑行数造只转发一次的薄壳：

| 角色 | 允许直接增加什么 | 必须另找落点或先开缝的信号 |
|---|---|---|
| 组合宿主（`Workbench.tsx`、`app.ts`、`Workbench.swift`、`RiffetApp.kt`） | 路由选择、布局组合、向已有入口传入目标和动作 | 新增独立订阅、持久化、重试或回收生命周期；同一业务动作在两种布局里各写一份 |
| 功能协调器（`NativeSession.tsx`、`TranscriptController.swift`、`SessionStore.kt`） | 同一生命周期内的状态流转与已有能力编排 | 子流程有独立身份、取消或重试语义，或可在宿主卸载后继续运行 |
| Transport / Client（`lib/api.ts`） | 复用既有鉴权、错误与服务器路由的领域端点 | 端点开始复制鉴权、持久化队列（outbox）、可达性状态机或业务合并逻辑 |
| 契约 / 规则源（`budgets.ts`、`agent.ts`、`toolPresentation.ts`） | 在原领域定义中追加字段、预算、规则 | 同一规则需要手工改多个实现，或无关模块被迫依赖整块实现 |

**行为触发式设计前置**。体量、热点与 `Missed:` 分布用于周报发现候选；日常迭代只要触发以下任一行为变化，动手前在 PR 说明或方案里完成核对（2.0 为三句：① 复用哪个 `文件#符号`；② 谁拥有状态及其生命周期；③ 用哪个已有场景/回放验证；2.1 在 §5.1.2 升级为四句并扩展触发条件）：

- 引入**第二个写入者**（改写已有核心状态）；
- 引入**第二种呈现/布局模式**（如单页与双窗格、弹层与整页）；
- 引入**跨服务器目标选择**；
- 引入**新的持久化或异步生命周期**；
- 引入**新的外部协议假设**（CLI 输出、hook、SQLite 结构）。

现有扩展点装不下时，在同一改动里先开最小扩展缝并迁入已有调用者，再接入新能力，禁止顺手塞特例。模块文档维持固定五节与 80 行上限：把「某类新增 → `文件#符号`」写进「入口」，把核心状态的所有者写进「不变量」；`aif context` 超预算压缩时优先保留「入口」与「不变量」。

**检查分级**：

| 级别 | 规则 |
|---|---|
| Error（拦截） | 已覆盖目录的手写源文件无模块归属；锚点或 `verify` 失效；`check:layers` 新增越界依赖；`gen:*:check` 失败；未登记基线的新文件超过 1000 行；`exempt` 超过声明上限 |
| Warning（提示） | 历史基线文件继续增长；`co-change` 命中；`verify` 提示基线大文件本次增长行数 |
| Review 信号（`pnpm aif report`） | 单模块最近 3 个已归因的 fix 属同一类（`logic` 除外）；基线文件增长；角色宿主在窗口内净增 ≥ 300 行；同一端的多个角色宿主在一个 feat 里一起改；§5.1.2 的复杂度与重复信号（同族重复函数候选、异步等待/轮询热点、只增不减 fix 热点、过渡脚手架留存）。两种模式新增相似 JSX、同一副作用出现两处、增长集中在转发壳要读代码判断，从宿主增长和同端多宿主 feat 入手 |

### 5.1.2 AIF 2.1：反叠补丁、反同族复制与减法核对

**先用第一性原理判断这件事是否需要存在。** 在四句核对之前先写出用户要求的结果，再把现有机制拿掉，给出一个会造成实际损失的具体场景。区分用户明确的取舍、外部协议的硬限制和实现自己引入的前提。找出能直接给出事实的上游。若问题只来自旧前提，删除前提和依赖它的阻塞、重试、提示与测试。若还有风险，在最接近风险的位置验证，写清证据和适用范围。

例如[会话发送](../DELIVERY.md#11-原生-tui-消息投递)要把这一条消息交给指定会话一次。用户主动发送允许替换终端临时输入。旧文字混入新消息会改变请求，旧文字被替换符合用户选择。因此驱动要保证输入可替换，调度器无需判断旧文字归谁。用真实接收端检查发出的内容和次数，折行后的画面无法证明原文是否完整。

2.0 守住了宿主与落点边界，但审计反复暴露另一类结构退化——**把简单问题做成复杂脆弱的补丁栈**。Riffet 里最常见的四种失效模式：

1. **同族复制分叉**：同类后端或内置插件各自实现粘贴校验、清空输入框、读屏封装、宽字符表或外部进程扫描，一处修边界条件、另一处漏改；
2. **下游硬猜上游**：底层不提供确定身份、状态或事件边界，下游被迫叠多级回退、正则反解或二次解码；
3. **补丁只增不减**：每次修缺陷只在旧逻辑外层叠新的超时梯、轮询循环或窄特判（如 `!includes('\n')`），从不删掉失效的旧层；
4. **过渡脚手架与死导出永不退场**：双写/双读/兼容桥接（如 `agree(`、`@deprecated`、`legacy` 分支）缺少退场条件，老导出无人调用仍长期滞留。

**四句核对（从三句升级）**。2.1 在 §5.1.1 的三句核对基础上新增第四句，并扩展触发条件：

- **④ 减法与上游核对**：能否在上游提供确定信号或下沉到同族共用层，而不是在下游叠兜底、定时器或特判？若是过渡层或替代旧逻辑，删掉了哪条旧路径，或明确的退场条件是什么？
- **新增触发条件**（与 §5.1.1 的五条并列）：
  - 新增**第 2 个同族实现**（多后端、多插件或多端复制相似逻辑）；
  - 新增**重试、轮询、定时器或正则兜底窗口**；
  - 新增**临时过渡桥接或双写/双读层**。

**可执行信号（趋势分类，不设综合分、不阻塞 CI）**：

- **`pnpm aif report` 新增 `## 复杂度与重复信号`**：全部由源码与 git 历史直接推导（§3.1），零新增依赖：
  - **同族重复函数候选**：扫描 `apps/server/src/backends/`（不含 `shared/`）与 `plugins/riffet/` 下的非测试 TS 文件，排除接口契约方法与常见生命周期入口名，列出跨 ≥ 2 个同族出现的非泛化多词 helper（含同族内一处独立函数、另一处同类方法的形态），按同族数与函数体行数排序；
  - **异步等待与轮询热点**：列出非测试 TS 文件中 `setTimeout`、`setInterval`、`waitFor(`、`requestAnimationFrame`、`MutationObserver` 集中 ≥ 6 处的前 10 个文件；
  - **只增不减 fix 热点**：直接复用报告窗口内的提交统计，列出被 ≥ 3 个 `fix` 改动、累计新增 ≥ 80 行且新增 ≥ 2×删除的非测试源文件；
  - **过渡脚手架留存**：统计非测试、非生成源文件里 `agree(`、`@deprecated`、`// legacy`、`TODO / FIXME` 的总数、文件数与主要文件，让临时桥接在周报里持续可见。
- **`pnpm aif context` 减法提醒**：改动范围包含高复杂度区域（`backends/`、`plugins/riffet/`、`native/`、`terminal/`、`timeline/`、`apps/web/src/app/session/`）的非测试源码时，在 `CONTEXT_TOKENS`（2000 token）预算内附一行提醒：`减法核对：先查同族共用层与上游信号；新增特判/定时器/过渡层前确认能否删旧逻辑（docs/guide/aif.md §5.1.2）`。

### 5.2 依赖与变更耦合

- **导入依赖**从代码解析，不手写。
- **变更耦合**从 git 历史挖掘：两个文件在多个提交里同时被修改，而它们之间没有导入关系，就说明存在隐式依赖。演进回路每周计算一次，结果分三种处理：
  - 同一模块内的耦合：不处理；
  - 跨模块、有明确原因的耦合（如各后端的预热键）：先尝试从结构上消除，消除不了的写成同改规则；
  - 跨模块、找不到原因的高频耦合：列为边界复核项，说明模块切分可能不对。
- **同改规则**写在模块文档头部的 `co-change`：`when` 是触发的文件或符号，`with` 是必须一起检查的文件，`reason` 是原因。`when` 带符号时，只有改动的行或所在函数涉及该符号才触发。改动命中而 `with` 都没动时，`aif context` 列出提醒，`verify` 给出警告。用警告而不拦截，是因为改到 `when` 不一定要改 `with`；规则能精确表达时，应当从结构上消除，而不是升级成拦截。规则的来源是变更耦合的挖掘结果或一次归因为「同改」的修复，不凭印象添加。

预热键是第一个从结构上消除的规则（阶段 1 已完成）：会话里影响启动的字段只在 `apps/server/src/backends/shared/launch-input.ts` 的 `SessionLaunchInput` 列一次，Codex 与 Claude 的会话预热键各自为每个字段写出用法，不用的字段写明原因（`notKeyed`），新增字段时两边都编译不过，直到各自处理。Codex 模块头部那条同改规则随之删除。Cursor 已移到仓库外的插件，它的 `resourceKey` 不在这套检查里。

### 5.3 知识条目的锚定与过期

模块文档的「不变量」「外部行为」「排障」中，每一条都锚定到具体的代码符号或录制场景，例如 `runtime.ts#settleTurn`。

- `check:modules` 校验锚点存在，与 `check:docs` 校验路径的做法一致（已实现）；
- （阶段 2）锚定的代码改动后，`aif context` 在该条目旁标出「锚点已改动，未复核」，agent 改到这里时顺带确认或更新；
- （阶段 2）180 天没有被 `aif context` 分发、锚点也没改动过的条目，列入演进回路的待删除项。

### 5.4 接口一致性测试

一致性在接口处用共享场景验证。场景只定义一次，各实现提供自己的录制数据或适配。

**Agent 驱动**。在驱动契约处定义场景目录：启动、流式输出、工具调用、权限请求、中断、恢复、子 agent、压缩、异常退出等。覆盖情况是一张「场景 × 后端 × CLI 版本」矩阵：

- **录制**：统一入口 `pnpm record <后端> <场景>`，合并现有 `probe-*-e2e` 与 `scripts/record-terminal-fixtures.ts` 的做法，保存原始输入和 CLI 版本，存放在 `apps/server/src/backends/<后端>/fixtures/<通道>/<CLI 版本>/`，沿用 Claude 屏幕录制的目录约定；
- **回放**：CI 只用录制数据，不接真实 CLI。既断言驱动输出的会话行（不绑死解析的中间状态，以便重构解析代码时测试不变），也断言关键出站控制动作已真实发出（如中断场景必须向终端发出 `C-c`，避免屏幕误判跳过按键后仍靠脚本硬喂后续事件通过测试）；高危时序（如首字或首工具到达前中断）应有对应场景或回归用例；
- **屏幕解析覆盖**：终端驱动在 `apps/server/src/adapters/cli/` 导出的屏幕判断与解析函数，都必须在真实录屏测试（如 `apps/server/src/backends/claude/screen-fixtures.test.ts`）中覆盖全部已录 CLI 版本，不以单元测试里的手写旧版假屏幕代替真实快照；
- **重录**：CLI 升级时用 `record` 重录，录制数据的差异作为代码评审的一部分；
- **漂移检测**：演进回路每周用本机最新版本的 CLI 跑一遍场景，与录制结果对比。有差异就提示重录或修改解析代码，这样在用户遇到问题之前就能发现；
- **新后端接入**：以填满矩阵为完成标准，不依赖接入者记得测什么；
- **修复规则**：修改解析逻辑的 fix 必须新增或更新录制数据。对声明了 `recordings` 的模块，fix 提交改了它的源码却没有改录制数据，且尾注缺失或为 `external` 时，CI 给出警告；尾注是其他类型时不警告，因为那类修复与 CLI 的输出无关。

按 `AGENTS.md`「测试与验证」，这类测试属于外部协议契约，在保留范围内。

**Codex 的实现**（`apps/server/src/backends/codex/recording.ts`）：

- 录制位置是 `CodexAppServerClient` 接口，不是 socket。`pnpm record codex <场景>` 用真实 CLI 驱动 `CodexBackendAdapter`，记录运行时发出的请求、收到的响应、通知、服务端请求及其答复。录制在这一层，生产代码不需要任何录制开关；
- 头信息记下 CLI 版本、`initialize` 返回的 userAgent 和 `probeAppServer` 的探测结果。回放时用同一份探测结果，使驱动走与录制时相同的启动路径；
- 回放按录制顺序送入消息：每条入站消息在它之前的那条出站消息被运行时重现之后送达，且只送达一次；响应之前到达的通知仍在响应之前送达。运行时安静超过 150 毫秒而仍有消息未送达（通常是它没有重发某个由定时器驱动的轮询），就按录制顺序放出下一批。录制里没有的请求，返回该方法最后一次的响应，没有则按未知方法报错。请求模式的变化因此体现为会话行的变化，而不是挂起；
- 服务端请求（审批）会送到运行时，但宿主还不能作答，需要审批的场景暂时无法录制，阶段 1 补上；
- 期望结果是规整后的会话行（去掉序号、摘要、时间和生成的 id），用 vitest 的文件快照存放在录制数据旁边，`-u` 更新；
- 仓库公开，录制时替换路径、用户名、主机名、URL、模型 id 和提供方名称，去掉账号、限额、服务等级、指令文件位置与提供方配置，userAgent 只保留版本号；丢弃描述本机环境的通知：用户自己的 hook、MCP 服务状态、账号、远程控制和提供方的审核元数据；账号与配置读取请求保留，答复置空，使回放走与录制相同的路径；
- CLI 只用于录制，`codex` 不在时回放照常运行。

rollout 通道：同一次录制里 CLI 写下的 rollout 文件，按解析器实际读取的记录类型白名单保留（`ROLLOUT_KEEP`），去掉 base 与 developer 指令、注入用户消息的环境与指令段落、world state 和名称含 instructions 的字段；回放测试把它交给用量、上下文、计划、压缩与分享的解析函数，比对规整后的输出。

当前覆盖：Codex 在 0.167.2 与 0.172.0 上有 App Server（含 hook 消息体）与 rollout 两个通道、8 个场景（`answer`、`command`、`two-turns`、`approval`、`interrupt`、`resume`、`reconnect`、`profile-switch`），TRAE 在 0.213.1 与 0.217.0 上另有一套；Claude Code 在 2.1.322 与 2.1.332 上有转写与 hook 录制（10 个场景：`answer`、`tool`、`approval`、`approval-stop`、`interrupt`、`subagent`、`compact`、`resume`、`clear`、`stop-failure`，回放同时校验 `interrupt` 实际发出 `C-c`），屏幕录制覆盖 2.1.302、2.1.322 与 2.1.332。Claude 首字前中断场景以及其余后端待补录。

**同步协议**。`gen:timeline-fixtures` 已为 Kotlin 解码器提供共享测试数据，扩展到 Web 的 TypeScript 消费方，使两套客户端逻辑用同一份数据测试。

**架构方向**。跨端成本与客户端里的逻辑量成正比。新的业务逻辑默认放在服务端或 `packages/`，Kotlin 共用逻辑放在 RiffetKit；四端界面层只做呈现和平台交互。时间线已在服务端折叠，是这个方向的先例。

**插件 API**。插件 SDK 随包附带面向 agent 的说明（扩展点、限制、示例），由 `gen:plugin-api` 同源生成。在插件仓库里工作的 agent 不需要读 Riffet 源码。

### 5.5 改动范围与分发

**改动范围按会话确定，不用 `git diff`**。工作区由多个会话共享，`git diff` 会混入其他会话的改动。范围的来源按优先级：

1. 显式传入的路径；
2. （阶段 2）在 Riffet 会话中运行时，由 Riffet 提供本会话写过的文件列表。前提是工具调用记录了目标路径，与 §2 的按模块归因是同一项改动；
3. 都没有时取工作区的全部改动，并在输出中提示范围可能混入其他会话的改动。

**两条命令**：

- `pnpm aif context [路径…]`：输出范围内的目录规则、模块文档正文、录制数据的覆盖（通道与 CLI 版本）、验证命令、命中的同改规则，以及未归属模块的源文件数。全部输出不超过约 2000 token（`scripts/aif-context.ts#packModuleContext`）：超出预算时省略空节标题、按改动范围命中路径优先保留相关条目、压缩条目时避开反引号边界并保留最多 2 个关键 `file#symbol` 或路径锚点，同改提醒与减法核对始终保留。未复核的条目（§5.3）与跨端位置在阶段 2、3 加入；
- `pnpm verify [路径…]`：运行范围内模块的 `verify`、命中的全局检查，以及 `vitest related` 选出的测试，`--dry-run` 只列出命令。CI 继续跑全量。全局检查的路径对应关系目前集中在 `scripts/aif.ts` 的 `GLOBAL_CHECKS`，取代了根 `AGENTS.md` 里的对照表；生成物检查不手写，从每个 `gen:*:check` 的脚本推导：脚本本身、它在 `scripts/` 里传递引用的文件、它引用的整个包，以及脚本里写明的仓库路径（输入与输出），改动命中其中之一就运行。

根 `AGENTS.md` 要求：开始修改前运行 `aif context`，提交前运行 `verify`。

**会话内注入（阶段 3，可选）**。Riffet 已经接收 Claude、Codex、Cursor 的 hook 事件，可以在 agent 第一次编辑某模块时，把该模块的 `aif context` 注入到会话里，agent 不再需要记得运行命令。这项能力对任何用户仓库都适用，按通用能力设计，不写死 Riffet 仓库。

### 5.6 修复归因

每个 fix 提交带一行尾注，说明是什么缺失导致了这个问题：

<!-- doc-paths:off -->
```
Missed: context | co-change | external | invariant | cross-platform | logic
```
<!-- doc-paths:on -->

| 值 | 含义 | 机制上的对应动作 |
|---|---|---|
| `context` | 相关知识存在于仓库某处，但没有分发给改动者 | 调整模块范围或 `aif context` 的选取 |
| `co-change` | 漏改了耦合的另一处 | 添加同改规则，或从结构上消除 |
| `external` | 外部 CLI 行为与预期不符或发生变化 | 补录制场景 |
| `invariant` | 破坏了没有写下来的约束 | 写入模块「不变量」并锚定，能检查的改成检查 |
| `cross-platform` | 某一端漏改或行为不一致 | 补共享测试数据，或把逻辑下沉 |
| `logic` | 普通的实现错误，机制无关 | 无 |

缺少尾注或取值不对的 fix 提交在两处被拒：

- 提交时：`pnpm aif hooks` 写入 `.git/hooks/commit-msg`，每个克隆运行一次。设置了 `core.hooksPath` 的机器（例如公司统一的钩子目录）上，git 只运行那个目录里的钩子，仓库的钩子要由它转调才生效；安装命令会让实际生效的钩子判一条没有尾注的 fix 消息，据此报告是否生效。
- CI：`pnpm aif commits <base>..<head>`（`.github/workflows/ci.yml` 的新提交检查）对作者日期在 `MISSED_REQUIRED_FROM`（`scripts/aif.ts`，2026-11-21）当天及之后的提交报错，更早的只给警告，因为已经推送的提交改不了消息。

演进回路按模块汇总归因分布：某一类持续偏高，就说明对应的机制环节需要加强。这是本机制判断自身是否有效的主要依据。

### 5.7 规则的生命周期

每条同改规则、检查规则和知识条目都记录触发次数（`verify` 和 `aif context` 运行时在本地累计）：

- **升级**：同一条文档规则在归因里反复出现，就改为检查；检查反复被触发，就考虑从结构上消除；
- **退役**：180 天未触发的规则列入待删除项，由人确认后删除；
- **新增**：新增规则时说明来源（一次归因或一项耦合挖掘结果）。

根 `AGENTS.md` 只保留全仓库通用的规则，长度不再增加；模块相关的规则下沉到模块文档。阶段 1 把根 `AGENTS.md` 的「服务端」一节整体移到了服务端根模块。

### 5.8 演进报告

`pnpm aif report [--days 30] [--out 目录]` 汇总按模块的返工率与修复归因、§5.1.1 的 Review 信号、角色宿主的增长与「每个 feat 改动的宿主数」、§5.1.2 的复杂度与重复信号（同族重复函数候选、异步等待/轮询热点、只增不减 fix 热点、过渡脚手架留存）、热点、变更耦合、跨端同步漏报候选（复用 `pnpm parity scan` 的只读扫描，见 `docs/PARITY.md`）、录制覆盖与豁免。输出写在 `~/.local/share/riffet/aif/`，不进仓库，因为仓库公开、会话数据属于个人。由团队成员「AIF 维护」每周运行并归类处理（见 §7 的 2.0 进展）。报告用于两件事：决定改造优先级；对比改造前后同一模块的变化。尚未包含：CLI 漂移（仍由 `pnpm record <后端> all --check` 单独运行）、验证失败数（要等 `tool_calls` 记录目标路径）。首次编辑前调用数、锚点复核与规则触发计数（§5.3、§5.7）已包含。

## 6. 优先改造的模块

按热点（改动次数 × 行数）、归因分布和外部行为覆盖排序。在归因数据积累起来之前，先用 §1.1 的 fix 热点：

| 优先级 | 模块 | 现状 | 改造方式 |
|---|---|---|---|
| 已完成 | Codex 后端 | `runtime.ts` 已按职责拆到 776 行，app-server 与 rollout 有录制 | 首个完整落地：先补录制场景、用回放测试锁定行为，再按职责拆分 |
| P0 | Web 会话链 | `NativeSession.tsx`、`TranscriptView.tsx`、`Timeline.tsx`、`Composer.tsx` 合计约 5900 行，90 天 159 次 fix | 用 `replay-transcript` 的录制流锁定行为；数据流理顺为「同步流 → 存储 → 派生行 → 视图」，滚动与折叠作为派生状态，视图不反向写入 |
| P1 | Claude 后端 | [Glasspane Phase 1–3](../CLAUDE-GLASSPANE.md) 已完成。Journal 负责转写摄取，屏幕、会话文件和 Hook 都有录制 | 随 CLI 版本更新录制 |
| P1 | 后端公共层 | `backends/service.ts` 1449 行；`native/dispatch.ts` 已拆为协调器（375 行）与 `session-actor.ts`（1514 行） | 在 P0 之后处理，P0 会暴露这里的接口边界 |
| P2 | Mac 转录与工作台、移动端首页 | `TranscriptController.swift` 2034 行、`WorkbenchView.swift` 1871 行、`ProjectHome.kt` 1761 行 | 随 Kotlin 与 Swift 接入模块检查时处理 |

每个模块的拆分方案在动手前单独评审，本文不限定拆分后的形态。

## 7. 分阶段

先用一个模块把三条回路完整跑通，验证有效后再推广，不先铺全仓库的基础设施。

| 阶段 | 内容 | 完成标准 |
|---|---|---|
| 0 首个完整落地（2026-11-19 完成） | Codex 后端的模块文档与声明；`aif modules`、`aif context`、`verify`、`check:modules` 与行数基线；Codex App Server 的录制与回放（三个场景）；fix 尾注与 CI 警告；Codex 模块返工率基线 | `aif context` 输出在上限内；回放测试稳定且能发现行为变化；基线已记录（见下） |
| 1 服务端 | 服务端热点模块接入；Codex 的 rollout 与 hook 录制（从阶段 0 顺延，见下）；Claude 的场景矩阵（审批、中断、恢复、子 agent、压缩）；其余后端在出现外部原因的修复（`Missed: external`）或返工率明显上升时，按出问题的场景补录；每周漂移检测；变更耦合挖掘；预热键派生；P0 Codex 后端拆分 | 服务端每个源文件都属于某个模块；Codex 后端所有输入通道都有录制、热点文件按真实边界拆完、超限文件不再增长；30 天返工率低于基线 |
| 2 Web 与客户端逻辑 | Web 接入；同步测试数据扩展到 TypeScript；P0 Web 会话链改造；`aif report` 与每周自动化；工具调用记录目标路径，用于按模块归因和会话范围，并按文件大小分组统计首次编辑前的调用数，用 agent 的实际成本校准行数线（§5.1）；锚点复核与规则触发计数 | 会话链的热点文件按真实边界拆完；首次编辑前调用数低于基线；归因分布按周可见 |
| 3 推广 | Kotlin 与 Swift 接入；插件 SDK 的 agent 说明；引擎可用于插件仓库；会话内注入（可选）；P1、P2 模块 | 全仓库源文件都属于某个模块；超限文件基线持续下降；有规则按 §5.7 完成过升级或退役 |

阶段 0 记录的基线：Codex 模块近 30 天 81 个提交，fix 36 个（44%）；全仓库同期 659 个提交，fix 267 个（41%）。Codex 模块超限文件 3 个：`runtime.ts` 3934 行、`index.ts` 1515 行、`transcript-source.ts` 1068 行。首次编辑前调用数要等工具调用记录了路径才能按模块统计（阶段 2）。

阶段 1 进展（2026-11-19）：
- 已完成：预热键派生；服务端覆盖（14 个模块，其中 13 份新文档，从各目录 90 天内的修复提交、代码注释和功能文档提炼，提交号与日志 scope 已逐条核对）；服务端超限文件进基线（26 个、共 3.8 万行）；Codex rollout 录制与回放；`aif context` 列出上级模块；Codex 审批与中断场景（录制与回放走同一个 `recording.ts#runScenario`，审批由宿主按主操作答复，中断在录制时发出的位置发出）；漂移检测命令 `pnpm record codex all --check`（实测 CLI 与最新录制比较方法集合、场景结果和回放结果，有漂移时退出码为 1，不写入仓库）；变更耦合 `pnpm aif coupling [--days N]`；每周一 10:00（北京时间）由 Riffet 自动化「AIF 每周检查」运行漂移检测和最近一周的耦合挖掘，只汇报不改仓库。
- 首次耦合挖掘（90 天）：Codex 的 `index.ts`、`runtime.ts` 与 `backends/service.ts` 分别同改 36 次和 29 次，Codex 与 droid、dsh 的 runtime 同改 11–12 次。按提交类型看，两项多数是穿过驱动接口、改到每个后端的新功能和改名，不是漏抽的公共机制，留给 §6 的「后端公共层」。`adapters/cli/claude-code.ts` 与 `backends/claude/index.ts` 每次都一起改，模块边界可能放错，在 Claude 拆分时复核。
- Codex 拆分方案：[codex-runtime-split.md](codex-runtime-split.md)，待评审。
- Codex hook 录制：hook 数据与 App Server 消息录在同一份录制里，`hookProblems` 在回放测试和漂移检测里检查观察依赖的约定；录制改写的 hook 信任在结束后写回。漂移检测在已录制的版本上把本次才出现的方法记为提示而不是漂移：同一版本下这只是本次运行的时序（命令输出是否流式）。
- TRAE（`traex`，与 Codex 同一套驱动）录了问答与命令场景，放在 `fixtures/traex/`。与 Codex 相比，它多发 `thread/contextUsage`、`thread/inboxStatus/updated`、`skills/changed` 和推理增量，少发 `thread/readState/changed`。
- Claude 录制：会话记录文件的增量、hook 与屏幕录在同一条时间线上（`backends/claude/fixtures/transcript-hooks/`），回放经过真实的 hook 端点与运行时，对照日志行、子 agent 车道与状态序列。场景为问答、命令、审批、打断、子 agent；`pnpm record claude <场景> [--check]`。会话记录只保留解析器读取的行类型，用户的全局指令和记忆不进仓库。
- 录制当天就发现一个缺陷：带 `turnId` 的停止全部被拒（87483f3）。回放按客户端的方式停止并检查结果，回归会直接出现在 `interrupt` 场景里。
- Claude 的恢复、压缩、StopFailure、`/clear` 场景已录制（ec38f73）。
- Codex runtime 拆分五步完成（[进展](codex-runtime-split.md#8-进展)）：`runtime.ts` 3934 → 776 行，拆为 10 个各自持有状态的类；每一步 421 个测试与 24 个回放不改断言通过。
- Claude runtime 拆分六步完成（[进展](claude-runtime-split.md#7-进展)）：`runtime.ts` 2756 → 665 行，拆出 7 个各自持有状态的类；每一步 325 个测试（含录制回放）不改断言通过。
- 未完成：Codex `index.ts`（1470 行）与 `transcript-source.ts`（1068 行）仍超限；拆分后 30 天的返工率对比；Claude `/clear` 后首条发送得不到确认的疑似问题，待另一会话提交 `index.ts` 的改动后复查。

AIF 2.0 进展（2026-12-03）：
- 已完成：§5.1.1 的角色、所有权五问与检查分级；单窗格与双窗格共用 `app/workbenchSession.tsx#renderWorkbenchSession`；`check:layers` 的三类 Web 与公共包边界，其中公开入口由 `SEAMS` 登记；覆盖扩到全部 `packages/*/src`、内置插件、Mac 与移动端（40 个模块，新纳入的 20 个超限文件进基线）；`aif context` 超预算时按「入口与不变量全文 → 全部条目缩为开头 → 只留入口与不变量开头 → 只留标题」逐级缩短，修正了 12-02 版本把 `server.native`、`server.backends.claude`、`server.workspace` 缩成只剩标题的问题；`aif report` 输出 Review 信号与宿主入口数；根 `AGENTS.md` 与 PR 模板写入三句核对。
- 首份报告（2026-12-03，近 30 天）：`server.routes`、`web.session`、`server.backends.codex` 最近 3 个 fix 都是 `invariant`；`Workbench.tsx`、`app.ts`、`RiffetApp.kt` 净增 857、613、490 行；340 个 feat 平均改动 0.99 个角色宿主，同一端改动多个宿主的 55 个。以此作为 2.0 的起点，按周看趋势。
- 每周检查交给团队成员「AIF 维护」（Riffet 本机配置，不在仓库里）：运行 `aif report`、漂移检测与耦合挖掘，归类 Review 信号，只产出建议。
- 未完成：成员的每周定时委托待设置，原自动化「AIF 每周检查」待停用；Review 信号里需要读代码的三项仍靠人工复核。

AIF 2.1 进展（2026-12-11）：
- 已完成：§5.1.2 整理四类复杂度退化模式，设计前置升级为「四句核对」并扩展触发条件；`aif report` 新增 `## 复杂度与重复信号` 四项零依赖推导信号；`aif context` 命中高复杂度区域时在 2000 token 预算内输出一行减法核对提醒；根 `AGENTS.md` 同步更新为四句核对。

AIF 2.2 进展（2026-12-13）：
- 已完成：模块文档新增只降不升的 token 预算上限（`DOC_TOKEN_LIMIT = 2500`、基线宽限 `+500`，记入 `scripts/aif-baseline.json` 的 `docTokens`），补齐 80 行上限挡不住单行长段堆砌的盲区；瘦身 Top 5 超重模块 `AGENTS.md`（`claude`、`native`、`cursor`、`codex`、`workspace` 全部压至 2400 token 以内）并为 `plugins.cursor`、`plugins.antigravity` 补挂 `recordings: fixtures`；PR 模板同步为 2.1 四句核对；`aif context` 拆分到 `scripts/aif-context.ts`，超预算时省略空节、按当前改动路径优先排序并保真保留关键锚点且不截断反引号；`evaluateFileSizes` 增加 `+100` 有效行阶梯上限（宽限内警告、超出报错）；`aif report` 同族重复函数扫描提高到 `minBodyLines: 10` 并按 `同族数 × 行数` 排序，契约白名单纳入 `packages/plugin-api/src/kit/surface.ts`，`coupling` 排除生成文件与 KMP `*Test/` 测试集；`scripts/` 纳入 `COVERED` 并补充 `scripts/AGENTS.md`，`scripts/aif.ts` 拆分为 `aif.ts`、`aif-context.ts`、`aif-signals.ts`、`aif-runtime.ts`；锁定 `scripts/layers-baseline.json` 中 5 对已下降的越层基线；下沉 4 个后端/插件重复的防 TOCTOU 终端释放校验到 `packages/plugin-api/src/kit/surface-release.ts#verifyTerminalInputRelease`。

AIF 3.0 进展（2026-12-13，运行时反馈循环）：
- 已完成：
  - **工具调用路径埋点与会话级范围**：`apps/server/src/stats/schema.ts` 为 `tool_calls` 无版本号增量加列 `kind` 与 `target_path`，`apps/server/src/stats/ledger.ts` 从 `locations`、`content` diff 与 `rawInput` 提取并在 `tool_call_update` 中保留/补全，`apps/server/src/stats/query.ts` 提供 `sessionEditedPaths` 与 `aifToolMetrics`；`scripts/aif-runtime.ts` 通过 `RIFFET_SESSION_ID` 或 `RIFFET_MCP_CREDENTIAL_FILE` 读取本会话改动文件，使 `aif context` / `verify` 不再串入多会话工作区改动，并在 `aif report` 输出本机「首次编辑前调用数」与模块明细。
  - **会话内主动注入（仅 Riffet 项目写操作）**：`apps/server/src/backends/shared/module-context.ts#ModuleContextInjector` 在服务端 `kit` 层（`apps/server/src/backends/shared/`）校验目标属于 Riffet 仓库（根目录 `package.json` 的 `name` 为 `riffet` 且存在 `scripts/aif.ts`）后，向上查找 `AGENTS.md`（含 `module:` frontmatter）、按文件相关性裁剪（≤ 500 token）、`(sessionId, agentId, module)` 去重与 mtime 缓存，已接入 `apps/server/src/backends/claude/hook-routes.ts` 的 `PreToolUse`（仅 `Write`/`Edit`/`MultiEdit`/`NotebookEdit`，不触发 `Read`；压缩 `SessionStart` 与 `SessionEnd` 自动重置，可通过 `RIFFET_DISABLE_AIF_HOOK_INJECT=1` 关闭）。
  - **锚点未复核与规则生命周期维护**：`aif context` 自动提示晚于模块文档改动的锚点文件（§5.3）；`aif context` / `verify` 在 `~/.local/share/riffet/aif/usage.json` 累计模块与同改规则触发次数，`aif report` 汇总高频同改规则与 180 天未触发退役候选（§5.7）。

AIF 3.1 进展（2026-12-21，运行时缺口补齐）：
- **注入改为仓库无关**：`ModuleContextInjector` 不再要求根 `package.json#name === 'riffet'` 且存在 `scripts/aif.ts`；任何仓库只要有带合法 `module:` frontmatter 的 `AGENTS.md` 就按原规则注入（写工具-only、`RIFFET_DISABLE_AIF_HOOK_INJECT=1` 关闭、≤500 token、mtime 缓存、`(sessionId, agentId, module)` 去重）。没有 `module:` frontmatter 的外部仓库仍完全不触发。根目录解析在给定 `workspaceRoot` 时以工作区为界，避免宿主 `/tmp` 等上层游离 `.git` 把仓库根放大。
- **会话 ID 进启动环境**：新增 base 层 `session-identity.ts#withSessionIdEnv` / `RIFFET_SESSION_ID_ENV`；终端启动统一入口 `terminal/service.ts` 为带会话的 agent 终端注入 `RIFFET_SESSION_ID`，Codex app-server 会话启动（`codex/launch.ts#conversationServerOptions`、`connection.ts`）同样注入。`scripts/aif-runtime.ts#resolveActiveSessionId` 因而直接命中本会话，不再退回整工作区 `git status`。预热进程在会话确定前启动，拿不到该变量，冷启动/被会话接管的路径已覆盖；剩余后端专属启动文件由后续波次按需接线。
- **Codex `PreToolUse` 接入**：`codex/observation.ts` 在 PreToolUse 把模块片段按 Codex 0.179 hook schema 的 `hookSpecificOutput.additionalContext` 返回（已从本机 codex-cli 0.179 二进制内嵌 JSON schema 核实该字段受支持）。matcher 从 `^Bash$` 扩到 `^(Bash|apply_patch)$`，并对 `apply_patch` 补丁头、`Write/Edit/MultiEdit/…` 的 `file_path`、Bash 的 stdout 重定向/`tee` 目标做严格写目标提取；只读命令与无法命名目标的调用不注入。
- **Antigravity 核实结论**：agy 1.6.1 的 `PreToolUse` 输出契约只有 `decision` / `reason` / `permissionOverrides` / `overwrite`，没有 `additionalContext`/`hookSpecificOutput`，未知键对用户/工作区 hook 被忽略，因此无法经 PreToolUse 注入路径相关上下文；其 `PreInvocation` 的 `injectSteps` 是每次模型调用前的非路径作用域提醒，不适合 `ModuleContextInjector` 的按文件分发，本轮不接线。
- **parity scan 进周报**：`scripts/parity.ts` 导出只读 `scanParityCandidates(days)`，`pnpm aif report` 新增 `## 跨端同步漏报候选（parity scan）`，给出窗口内候选数与前 10 个未登记 `docs/PARITY.md` 的单端 UI 提交；不阻塞 CI。
- **去重与 CI/文档卫生**：删除从未接线、仅自测引用的 `StatsQuery.sessionEditedPaths` / `aifToolMetrics`（活的查询与仓库感知逻辑在 `scripts/aif-runtime.ts`）；`check:design` / `check:perf` 已下降基线用 `--update` 只降不升锁定；`check:public-artifacts` 在无 marker 时改为干净 skip（有 marker 仍按命中失败），并在 `verify.yml` 的 Production build 后接入；`multi-server.md` §3.2/§6 改为 `servers-baseline.json` 已清零、新增即失败。

阶段 0 顺延的两项：rollout 文件里有完整的系统指令和用户自己的全局指令，入库前要按解析器实际读取的记录类型做白名单，不能只做文本替换；hook 通道由 `observation.ts` 在启动 CLI 时挂载，录制需要同时运行它的 hook 服务。两项都放到阶段 1。

## 8. 参考的开源实践

| 实践 | 借鉴 | 不借鉴 |
|---|---|---|
| 演进式架构的适应度函数（*Building Evolutionary Architectures*） | 架构约束写成可持续执行的检查；配合只减不增的基线 | — |
| Nx 模块边界与 `nx affected`、Turborepo 过滤、`vitest related` | 依赖图从代码推导；只运行受改动影响的检查与测试；直接使用 vitest 已有的 `related` | 不引入 Nx 或 Turborepo 本身，现有 pnpm 脚本够用 |
| Chromium 的目录级 `DEPS` 与 `OWNERS`、Bazel 的可见性声明 | 模块声明放在模块目录，随代码移动 | 不迁移构建系统 |
| code-maat 与 CodeScene 的热点和变更耦合 | 用「改动次数 × 体量」选改造对象；从 git 历史挖掘隐式耦合 | 不使用 CodeScene 的综合健康分作为门槛 |
| VCR、Polly.js 的录制模式 | 回放与重录两种模式；录制数据的差异进代码评审 | — |
| Pact 的契约测试、Web Platform Tests 的共享测试集 | 一致性在接口处用共享场景验证，各实现提交自己的结果 | 不引入 Pact 的代理服务 |
| AGENTS.md 规范、Cursor 规则按路径挂载、Aider 的仓库地图 | 离代码最近的说明优先；按改动路径分发上下文；分发内容有长度上限 | 不为单一 agent 写专用格式 |
| ADR（架构决策记录） | 本机制的取舍记在 §10，推翻时追加新条目 | — |

## 9. 不做的事

- **不设综合评分和等级**。权重和分档只能靠主观校准，换一个代码库就要重来；agent 修改代码时需要的是具体的越界项。
- **演进回路不自动改规则和代码**。它只产出建议，由人确认后执行。
- **不整体重写 `docs/` 下的功能文档**。只补模块文档，并让功能文档链接过去。
- **不为覆盖率补测试**。回放测试只覆盖外部协议与跨端契约，与 `AGENTS.md` 的测试原则一致。
- **不引入新的构建或静态分析依赖**。导入关系沿用 `check:layers` 的实现；TypeScript 需要更精确的分析时，用仓库已有的 `typescript` 编译器 API。
- **会话数据不进仓库**。

## 10. 决定记录

| 日期 | 决定 | 原因 |
|---|---|---|
| 2026-11-19 | 不设综合评分，拦截只靠确定性检查，指标只看趋势 | 评分需要主观校准且会被优化成数字本身；agent 需要的是具体的越界项 |
| 2026-11-19 | 模块声明写在模块 `AGENTS.md` 头部，全局视图按需计算，不提交索引 | 集中维护的映射会与代码脱节；声明与说明放在一个文件里才能同步；扫描很快，提交的索引只会多一份要同步的文件 |
| 2026-11-19 | 800 行改为关注线：CI 只拦增长，拆分按热点决定，豁免写明原因 | 800 凭经验设定。按 90 天提交统计，TypeScript 文件的修复比例随大小连续上升（< 300 行 20%，≥ 1500 行 38%），在 800 附近没有拐点；Swift 在 11–15% 之间基本持平，Kotlin 没有明显趋势。大文件同时也是核心文件，这是相关而非因果。把行数当成拆分目标，会为了凑数引入假边界（Codex 拆分第 5 步的 `command-id.ts`） |
| 2026-11-19 | Codex 录制在 `CodexAppServerClient` 接口，不在 socket | 这一层正是回放要替换的位置；不需要在生产代码里加录制开关 |
| 2026-11-19 | 同改规则只警告，不拦截 | 改到触发点不一定要改另一处；能精确表达的规则应当从结构上消除 |
| 2026-11-19 | 层级只在 `LAYERS` 声明，模块文档不重复；生成物检查从生成脚本推导 | 同一事实写两处就会分叉；推导出的对应关系随脚本变化自动更新 |
| 2026-11-19 | 改动范围按会话确定 | 多个会话共享同一工作区，`git diff` 会混入其他会话的改动 |
| 2026-11-21 | 行数线由 800 改为 1000，只拦不在基线里的文件；基线文件变大改为警告 | 基线建立两天内，基线文件的增长被事后调高了 7 次（65ed335），之后 HEAD 上又有 5 个文件超出：碰到核心大文件的功能只能当场拆或手调基线，实际都选了后者，规则只留下红的检查，也和「拆分按热点决定」相反。拦截留给能当场处理的情形：新文件越线、豁免超过上限 |
| 2026-11-19 | 先在 Codex 后端完整落地，再推广 | 机制本身需要先验证有效，避免先铺基础设施再发现方向不对 |
| 2026-12-02 | AIF 2.0：不强推 Web 五层互禁、不设宿主硬行数/5 行接线，改为「所有权五问 + 行为触发式设计前置 + 首批三类 Web/公共包禁边 + 共享装配开缝」 | Web 的 `lib/`、`app/workspace/` 与协调器 `NativeSession` 存在合法组合，硬切五层互禁会把胶水反推回 `Workbench`；低硬上限会奖励转发壳。2.0 以“同类改动修改入口数”与“跨窗格/跨服务器不串态”检验效果；同日对齐 `scripts/aif.ts` 与 2026-11-21 基线警告决定 |
| 2026-12-03 | 公开入口登记在 `check-layers.mjs` 的 `SEAMS`，首批两条；Review 信号由 `aif report` 产出，`Missed:` 聚集按「最近 3 个已归因 fix 同类」判定，多宿主只看同一端 | 与 `LAYERS` 一样，边界只声明一处；按累计次数判定时，早期大模块的每一类都会超过阈值，信号失去区分度；服务端与客户端在一个 feat 里一起改是正常的跨端功能 |
| 2026-12-11 | AIF 2.1：新增四句核对的「减法与上游核对」，同族重复/定时器堆叠/只增不减 fix/过渡脚手架落入 `aif report` 与 `aif context` 提醒，不设为 CI 拦截或综合分 | 四类退化各有合法例外（如真实终端适配与过渡期观测），设为 CI 硬拦截会带来高误报和绕过；由代码与 git 历史直接推导并在周报与开工上下文暴露，既零依赖又维持 §9「拦截靠确定性检查、趋势靠报告排查」的原则 |
| 2026-12-11 | 单文件 1000 行阈值改为统计有效代码行（`countEffectiveLines`，排除空行、注释与 `import`/`package` 声明） | 物理行数把空行、注释与多行 `import` 计入预算，容易诱使 agent 删注释或压缩排版来凑行数；按有效代码行统计只约束真实逻辑体量 |
| 2026-12-13 | AIF 2.2：基线文件增长改为 `+100` 有效行阶梯上限（宽限内警告、超出报错），并为模块 `AGENTS.md` 正文引入 `2500` token / `+500` 宽限的只降不升上限（`docTokens`） | 纯警告无法阻止历史基线文件连续膨胀超过 +200 行；仅限 80 行也拦不住把几千字压成单行长段导致 `aif context` 被撑爆。阶梯宽限既避免无关改动被迫当场大拆，又给膨胀设下明确上限 |
| 2026-12-13 | `aif context` 省略空节、按改动范围优先保留命中条目并做反引号/锚点保真截断；`aif report` 同族重复提高到 `≥ 10` 行，`coupling` 排除生成物与 KMP `*Test/` | 旧截断按 60 字符硬切会切碎 `` `file#symbol` `` 并留下空小节标题浪费预算；短 helper、生成契约文件（如 `Budgets.kt`）与 `commonTest/` 测试样本会淹没周报里的真实信号 |
| 2026-12-13 | `scripts/` 纳入 `COVERED` 并新增 `scripts/AGENTS.md`；`scripts/aif.ts` 按职责拆出 `scripts/aif-context.ts`、`scripts/aif-signals.ts` 与 `scripts/aif-runtime.ts` | 工程脚本本身也会超限和漂移，治理工具应遵守与业务代码相同的模块归属与 1000 有效行边界 |
| 2026-12-13 | AIF 3.0：在 `stats` 的 `tool_calls` 增量记录 `kind` 与 `target_path`，在 `backends/shared/` 提供 `ModuleContextInjector` 接入 Claude `PreToolUse`（仅写工具、仅 Riffet 项目生效），并在 `aif` 接入本机 `workbench.db` 指标、§5.3 锚点未复核提示与 §5.7 本地触发退役计数 | 2.x 仍依赖 agent 自觉跑命令且缺乏理解成本度量；把上下文注入与路径统计做到运行时，同时限制注入仅在 Riffet 项目编辑文件时触发，避免干扰只读排查与外部项目 |

## 11. 对现有文件的改动

| 文件 | 改动 |
|---|---|
| `AGENTS.md` | 已改：「命令」一节的对照表换成 `aif context` 与 `verify`；新增 fix 尾注要求；预热键的提醒改为指向 `SessionLaunchInput` |
| `scripts/aif.ts`、`scripts/aif-context.ts`、`scripts/aif-signals.ts`、`scripts/aif-runtime.ts`、`scripts/aif-baseline.json`、`scripts/AGENTS.md` | 已加：模块、上下文打包、信号与上限评估、运行时指标与触发计数、验证、检查、提交归因与 `scripts/` 模块文档 |
| `apps/server/src/stats/schema.ts`、`ledger.ts`、`query.ts` | 已改：`tool_calls` 增量加列 `kind` / `target_path`；会话改动文件列表与首次编辑前调用数的活查询在 `scripts/aif-runtime.ts`，`query.ts` 中从未接线的重复方法已删除 |
| `apps/server/src/backends/shared/module-context.ts`、`claude/hook-routes.ts`、`codex/observation.ts` | 已加/改：仓库无关的模块上下文发现与写工具每会话单次自动注入（Claude `PreToolUse` 与 Codex `PreToolUse`） |
| `apps/server/src/session-identity.ts`、`terminal/service.ts`、`backends/codex/launch.ts`、`connection.ts`、`packages/plugin-api/src/kit/session-env.ts` | 已加/改：向 agent 与插件子进程启动环境注入 `RIFFET_SESSION_ID` |
| `scripts/parity.ts`、`scripts/aif.ts` | 已加：导出 `scanParityCandidates` 并在 `aif report` 输出 parity scan 漏报候选 |
| `packages/plugin-api/src/kit/surface-release.ts` | 已加：跨后端/插件共用的防 TOCTOU 终端释放校验 `verifyTerminalInputRelease` |
| `scripts/record.ts`、`apps/server/src/backends/codex/recording.ts` | 已加：录制入口、录制与回放 |
| `apps/server/src/backends/codex/AGENTS.md`、`recordings.test.ts`、`fixtures/` | 已加：首个模块文档、回放测试与录制数据 |
| `.github/workflows/verify.yml` | 已加 `check:modules` |
| `.github/workflows/ci.yml` | 已加：新提交的 fix 尾注与录制数据警告 |
| `package.json` | 已加 `check:modules`、`aif`、`verify`、`record` 脚本 |
| `scripts/check-layers.mjs` | 层级只在 `LAYERS` 声明（见 §10）；2.0 起加 Web 与公共包边界和 `SEAMS` |
| `.github/pull_request_template.md` | 已改：同步为 AIF 2.1 四句核对（含减法与上游核对） |
| `docs/guide/architecture.md` | 已改：开发视图与分层一节链接到本文，同步 Web 与公共包边界 |
