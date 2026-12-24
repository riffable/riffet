# 成员包

日期：2026-12-03。状态：已实现（服务端与 Web）。

团队成员（[TEAM.md](TEAM.md)）可以导出为一个 `.riffet-member` 文件，在另一台服务器或另一个用户那里导入。包从一开始就按「在不同用户之间分享」设计，自用迁移是其中最简单的情况，只有一种行为：配置里的已识别密钥换占位、记忆逐文件勾选、导入前列出会执行的内容、权限只当申请。

## 1. 格式

zip 文件，扩展名 `.riffet-member`，上限 `TEAM_BUDGET.packageBytes`（8 MiB，压缩与解包后各自计）、`TEAM_BUDGET.packageFiles`（400 个文件）。

| 路径 | 内容 |
| --- | --- |
| `manifest.json` | 见下 |
| `AGENTS.md` | 成员的职责与规则 |
| `.claude/skills/**` | 成员独占的技能 |
| `packs/<id>/**` | 成员自己放的能力包；插件安装的包（含 `.riffet-plugin.json` 标记）不带，列入 `requires.plugins` |
| `.mcp.json`、`.claude/settings.json` | 过密钥替换，见 §2；`settings.json` 只带 `hooks` 和 `env` |
| `avatar.png`、`avatar.webp`、`avatar.jpg` | 图片头像；emoji 头像只在清单里 |
| `memory/<名称>.md` | 导出时逐文件勾选的记忆 |

不带：`files/`、会话、运行记录、委托、git 历史、生成的 `CLAUDE.md`、全局 `USER.md`。

`manifest.json`：`format`（1）、`packageId`（同一成员再次导出沿用 `origin.packageId`，否则新 UUID）、`version`（导出时的 ISO 时间）、`exportedAt`、`riffetVersion`、`member`（名称、描述、头像、`scope.kind`、`target.backendId` 与 `model`、`capabilities`、`toolGroups`、`memory.consolidation`、`budget.dailyRuns`）、`placeholders`、`memory`（带了哪些文件及各脱敏几处）、`requires`（后端、插件 id、是否要绑定项目）。类型在 `packages/contracts/src/team.ts`。

## 2. 导出

`POST /api/team/members/:id/export/preview` 返回基础清单、清单和职责各自的字节数、单条记忆上限，以及可选项的路径、类别、文件数与原始字节数。只统计普通文件，跳过符号链接、多重硬链接和 Git 历史。技能和能力包按目录统计，预览不返回文件正文。

`POST /api/team/members/:id/export` 接受 `{ include?: string[], memory?: string[] }`，返回 zip 字节。响应头 `X-Riffet-Redactions` 是所选记忆中脱敏的总处数。

- Web 默认发两个空数组，只带 `manifest.json` 和 `AGENTS.md`。图片头像、MCP、Claude 设置、各技能和自有能力包按预览的 `path` 加入 `include`。旧调用方省略 `include` 时沿用全带这些项的行为。
- 技能和能力包按整个目录勾选，包含脚本、参考资料和素材。职责和技能文件按原文打包，分享前需自行检查。能力包只有下述配置会替换密钥。
- 文件数包含清单。预估解压大小取基础包加所选源文件，配置格式化、脱敏和清单变化会影响最终大小。服务端导出时按实际解压大小、文件数和压缩大小校验。
- 记忆：`memory` 只填文件名，默认一个不带。只列出成员可见的通用记忆，项目记忆和已忘掉的主题不进包。勾选的文件过 `redactOutbound`（[SECURITY.md](SECURITY.md) 外发脱敏），命中处换成 `[REDACTED:<类型>]`，清单里按文件记数。
- 密钥换占位：对成员级与每个 pack 的 `.mcp.json`（`mcpServers.*` 的 `env`、`headers`、`args`、`url`）和 `.claude/settings.json` 的 `env`，键名含 secret、token、password、passwd、credential、authorization、api_key、access_key、private_key（不分大小写），或值被 `redactOutbound` 命中时，换成 `${NAME}`。`NAME` 取键名大写（非字母数字变 `_`）；参数取旗标名，其余取 `<服务名>_ARG_<序号>`、`<服务名>_URL`；同名不同值加 `_2`、`_3` 后缀，同名同值共用。每处记进 `placeholders`：`{ file, path, name }`，`path` 是文件内的 JSON Pointer。普通值保留，已写成 `${VAR}` 的不动。
- Claude 设置只带 `hooks` 与 `env`：CLI 把成员目录的 `.claude/settings.json` 当项目设置读，其余键（`permissions`、`apiKeyHelper`、`statusLine` 等）会授予权限或执行清单里没列的命令；`env` 里决定 CLI 连到哪里的变量（`ANTHROPIC_*`、`CLAUDE_CODE_*`、云厂商凭据、`*_BASE_URL`、代理、`NODE_OPTIONS` 等）也不带，否则对话会发往别人的网关。导入时同样过滤，被滤掉的键列在 `dropped`（`setting`、`not-carried`）。
- 只在本机有意义的引用不带：`scope.projectIds`、`target.profileId`、`permissionMode`、`toolGroups` 里的 `server:`、`device:`。

## 3. 导入

包按「别人给的」处理。解包拒绝绝对路径、`..`、反斜杠、盘符、重复路径和符号链接（读 zip 目录里的类型位），先按目录里的数量和大小判上限再解压。清单格式不是 1 的包拒绝。格式之外的条目（`.git`、伪造的插件标记等）不写入，列在 `dropped`。

两个接口都收 JSON `{ package: <base64>, ... }`。选 JSON 而不是 multipart：团队路由一直是 JSON，请求层与测试都不用第二套解析，8 MiB 的 33% 膨胀可以接受。

- `POST /api/team/import/preview`：不落任何文件。返回 `{ manifest, executables, placeholders, requires, dropped, warnings }`。`executables` 列出会执行的内容：所有 `.mcp.json` 的 `mcpServers.*`（命令加参数，或 url），`.claude/settings.json` 的 hooks 命令，pack 里 `hooks` 目录下的 `hooks.json` 与 `.claude-plugin/plugin.json` 里的 hooks 命令。`warnings` 在本机已有同一 `packageId` 的成员时提示。
- `POST /api/team/import`：另收 `scope`（含 `projectIds`）、`profileId`、`placeholders`（名称到值）。返回 `201 { member, dropped, unresolved }`，`unresolved` 是没给值而保留 `${NAME}` 的占位。

导入的规则：

1. 走 `AgentTeamService.create()`，新 UUID，成员记 `origin: { packageId, version }`，再写其余文件，最后提交成员目录的 git。写入失败时删除这个成员。
2. 权限只当申请：`capabilities` 取包里的值与本机该 `scope` 的 `defaultMemberCapabilities` 逐项取与，`orchestrate`（调度）、`workbenchAdmin` 一律 false。`permissionMode` 丢弃，用后端默认。
3. 项目绑定、`profileId` 由导入方重选；`scope.kind` 是 `project` 且未给 `projectIds` 时拒绝。
4. 插件工具组保留，但对应插件在本机未启用时丢弃，列在 `dropped`（`plugin-disabled`）；本机不支持的后端同样丢弃后端与模型（`backend-unsupported`）。
5. 成员级 `.mcp.json`、`.claude/settings.json` 的占位用给定的值替换；pack 里的占位保持原样，pack 进 git，不写密钥。

## 4. 多服务器

按 [多服务器适配规范](guide/multi-server.md) §2 逐条：

1. 归类：包本身是文件，不属于任何服务器。导入后的成员沿用 [TEAM.md](TEAM.md) §8.3 的归类（`personal`、`global` 为 C 类，`project` 为依附项目机器），不新增类别。
2. A 类合并与离线：不适用，成员不跨服务器合并。
3. 路由：四条路由都在 `/api/team/*` 下，链接策略表里已是 `deny`；访问能力按该前缀继承（GET 为 `read`，其余为 `admin`）。
4. 客户端请求：只经按服务器选目标的请求层发往入口服务器。
5. 对象标识：导入总是新 UUID；`packageId` 只用于识别来源，不当成员标识。
6. 插件扩展点：不新增。
7. Riffet MCP 工具：不新增。
8. 入口缓存：无；包只在请求内存在，上限见 §1。
9. 提醒与推送：不适用。
10. 协议字段：`AgentMember.origin` 是可选字段，旧客户端忽略。
11. 控制权：经链接拒绝，对端不能借此向本机导入成员或导出成员的记忆与配置。

迁移到另一台自己的服务器靠文件：在两边各自的 Web 里导出、导入。

## 5. Web

- 导出：成员配置的「基础」页末尾「导出成员」，弹窗可展开清单中的成员设置与依赖，列出各组可选项、文件数和大小。单项超限时标出，合计超限时禁用导出。下载 `<名称>.riffet-member`；记忆有脱敏时提示处数。
- 导入：新建成员弹窗左下「从文件导入…」，选文件后先调预览，弹窗依次列出会运行的命令、成员级占位的输入（留空保留占位）、作用范围（`project` 时选项目）和不会导入的内容；本机已有同一 `packageId` 的成员时提示会再建一个。导入后打开新成员。

Mac：M 类。「团队」的加号打开 Web 新建成员窗口，可选择分享包导入。成员设置里的「成员分享包」打开 Web 成员设置，可选择导出的记忆。链接只打开窗口。

## 6. 未做

- 从新版本更新已导入的成员（现在每次导入都新建成员，只用 `origin` 提示重复）。
- 进插件市场分发。
- 手机端入口（Mac 为 M 类，打开 Web）。
