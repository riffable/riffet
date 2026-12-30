# 插件开发指南

> English version: [PLUGINS.md](./PLUGINS.md)

写一个 Riffet 插件包：声明它提供什么，决定它以什么信任级别运行，把它打包安装。内置插件的接口和机制见 [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md)，设计取舍见 [plugin-system.md](design/plugin-system.md)。本文只写已经存在的功能；Agent 协议是实验性的，见最后一节。

SDK 的源码命名已统一为 `@riffet/plugin-api`；旧开发包的导入迁移和保持不变的协议名称见 [命名与兼容](PLUGIN_ARCHITECTURE.md#命名与兼容)。

## 快速开始

创建一个播放本机测试音的语音合成插件。省略 `--template speech` 时使用默认的 `basic` 模板。

```sh
riffet plugin init my-voice --template speech
cd my-voice
riffet plugin check
riffet plugin pack
riffet plugin dev
```

`check` 从源码构建并校验包，不执行插件代码。`dev` 把受信任的开发代码关联到本机宿主，构建成功后重载。`pack` 生成可安装的归档。仅对自己信任的代码运行 `dev`。

`init` 将当前 Riffet 随附的 `@riffet/plugin-api` 和 `@riffet/contracts` 归档复制到 `vendor/`，并在开发依赖中写入相对 `file:` 路径。这两个模板可直接离线检查、打包和调试。要导入 SDK 的运行时代码、获取编辑器类型提示，或脱离宿主独立打包时，运行 `npm install`。第三方依赖可能需要联网。把 `vendor/` 和锁文件一起提交，供 CI 使用。

`riffet plugin sdk <目录>` 可把内置的服务端 SDK、contracts 和 Web SDK 归档导出到空目录。`riffet-plugin init` 由 Riffet CLI 执行。

要用本地 Riffet 主仓测试 SDK 改动，先在主仓运行 `pnpm build:plugin-sdk`，再在插件目录给 `riffet plugin check`、`dev` 或 `pack` 加上 `--sdk <Riffet 主仓目录>`。该参数让当次命令用主仓已构建的 SDK 打包，不改锁文件。`tsc` 单独运行，使用插件自己安装的 SDK。

运行 `riffet plugin init ./my-plugin` 创建本地插件；语音提供方可加 `--template speech`。然后在插件目录构建、关联和打包：

```sh
riffet plugin dev ./my-plugin
riffet plugin pack ./my-plugin --out /tmp/my-plugin.tgz
riffet plugin install /tmp/my-plugin.tgz
```

`dev` 会监听修改并重新构建；用 `riffet plugin unlink <id>` 删除持久开发关联。安装有能力的包时加 `--yes` 或 `--grant <能力,...>`。开发代码在服务进程内执行，拥有 Riffet 的权限；服务停止时 `dev` 只登记目录，下次启动生效，不另起服务。

最小的包是一个目录：`riffet-plugin.json` 加它引用的文件。

### 参考实现

每个扩展点和静态声明在下表都有一行。内置插件在 `plugins/riffet/`，随应用提供；官方可选插件维护在独立的 [riffable/riffet-plugins](https://github.com/riffable/riffet-plugins) 仓库。`pnpm check:plugins` 核对 `Contributions` 与 `PluginDeclarations` 的每个键、`COMMAND_MENUS` 的每个值都有对应行。本地参考目录必须存在且确实用到该项；外部官方链接和说明暂无实现的行不做源码检查。

| 扩展点或静态声明 | 参考 | 先读 |
| --- | --- | --- |
| `agentBackends` | `plugins/riffet/cursor`、`plugins/riffet/antigravity` | 完整的 CLI 驱动，包含会话、流式输出、中断与历史 |
| `accountSummary` | `plugins/riffet/codex-account` | 内置账号插件从宿主绑定的只读快照生成额度摘要，详情复用 `page`。见[账号插件](design/codex-account-plugin.md) |
| `modelSources` | [riffet.litellm](https://github.com/riffable/riffet-plugins/tree/main/plugins/litellm) | 网关适配器（`role: 'adapter'`）、异步模型目录与额度（`usage`） |
| `views` | `plugins/riffet/canvas`、`plugins/riffet/trace`、`plugins/riffet/code-studio`、`plugins/riffet/browser` | 会话视图、调用链、顶层页面与侧栏实现 |
| `queries` | `plugins/riffet/speech-output`、[riffet.github](https://github.com/riffable/riffet-plugins/tree/main/plugins/github) | 语音合成与仓库数据的结构化查询处理 |
| `assistantEvents` | 暂无（核心仓库没有发事件的插件；外部的理财插件是第一个使用者） | 清单声明主题，进程内的运行时调用 `host.assistant?.emit` |
| `approvals`（运行时，无清单声明） | 暂无（核心仓库没有请求审批的插件） | 进程内的运行时用 `host.approvals?.request` 把待执行的写操作放进收件箱，`contributes` 之外在 `Contributions.approvals.decide(id, actionId, context)` 里执行用户的选择，见 [插件架构](PLUGIN_ARCHITECTURE.md)「收件箱审批」 |
| `assistantPack` | 暂无（同上） | 包内 `assets/` 下放一个 Claude Code 插件文件夹，见 [助理](ASSISTANT.md) §8.2 |
| `commands` | `plugins/riffet/canvas` | 命令面板与插件视图里的命令 |
| `commands.menus: message` | `plugins/riffet/translate` | `translator.ts`：读 `context.message`，返回 `text` |
| `commands.menus: selection` | `plugins/riffet/translate` | `translator.ts`：读 `context.selection`，返回 `text` |
| `modelUses` | `plugins/riffet/translate` | `index.ts` 的声明与 `translator.ts` 里带 `use` 的调用 |
| `tasks`、`taskProviders` | [riffet.android](https://github.com/riffable/riffet-plugins/tree/main/plugins/android) | Gradle、Logcat 与运行配置任务提供方 |
| `appearance` | [riffet.appearance-paper](https://github.com/riffable/riffet-plugins/tree/main/plugins/appearance-paper)、[riffet.icon-packs](https://github.com/riffable/riffet-plugins/tree/main/plugins/icon-packs) | 配色、字体、背景、预设与图标包 |
| `diagrams` | 暂无（可选图表插件在独立插件仓库维护） | 纯静态浏览器脚本，见[离线图表](#离线图表) |
| `avatarStyles` | `plugins/riffet/avatars` | `seal.ts`；DiceBear 风格包见 [riffet-plugins / avatars-dicebear](https://github.com/riffable/riffet-plugins/tree/main/plugins/avatars-dicebear) |
| `agentTools`、`channels`、`page` | `plugins/riffet/browser` | `activate.ts`、`page.ts` |
| `actions` | `plugins/riffet/browser` | `run` 类操作；`device-flow` 暂无公开参考：没有不绑定某家服务的真实场景 |
| `status`、`doctorChecks`、`services` | `plugins/riffet/cursor` | `index.ts`；`services` 只有提供方 |
| `imChannels` | `plugins/riffet/channel-feishu` | `index.ts` 的声明；`provider.ts`：连接、回合渲染、交互与接入配置；Telegram 插件见 [riffet-plugins / channel-telegram](https://github.com/riffable/riffet-plugins/tree/main/plugins/channel-telegram)。门禁、绑定与会话由核心通道层负责（[通道方案](design/channels.md)「插件化」） |
| `mailProviders` | 暂无（首个实现位于独立内部插件仓库的 `feishu-mail`，公开参考待第二个提供商接入时补齐） | `packages/plugin-api/src/mail-provider.ts`；核心在 `apps/server/src/mail/` 托管状态、HTML 消毒、收件箱审批与 `riffet.mail` 工具组，Web 页面在 `apps/web/src/app/mail/` |
| `codeHostingProviders` | 暂无（默认 GitHub 适配内置于核心，首个外部插件实现位于独立内部插件仓库的 `codebase`） | `packages/plugin-api/src/code-hosting-provider.ts`；核心在 `apps/server/src/code-hosting/` 托管远端仓库匹配、MR/CI、收件箱审批与 `riffet.code_hosting` 工具组，Web 页面在 `apps/web/src/app/code/` |
| `speechRecognizer` | [riffet.speech-local](https://github.com/riffable/riffet-plugins/tree/main/plugins/speech-local) | 本机 `sherpa-onnx` 识别器，包含模型安装与生命周期处理（[VOICE.md](VOICE.md) §5） |
| `speechOutput` | `plugins/riffet/speech-output` | 启用后可从回答的「更多」菜单朗读。默认使用设备音色，内置插件也可选用当前服务器或授权互联机器上的模型。 |
| `sharePublisher` | [riffet.share-s3](https://github.com/riffable/riffet-plugins/tree/main/plugins/share-s3) | S3 兼容存储发布器，覆盖部署、查找、删除、校验与公开 URL；需要显式信任 |
| `runtimeHooks` | 暂无（[riffet-plugins / request-recorder](https://github.com/riffable/riffet-plugins/tree/main/plugins/request-recorder) 已写好但未上架：核心目前只在 Codex 系运行时调用运行时钩子，Claude 驱动尚未接入，钩子也拿不到模型源解析后的地址） | — |

```
my-plugin/
  riffet-plugin.json
  server/index.mjs        可选，服务端入口
  assets/…                可选，图标、配色、字体
```

## 管理入口

从工作台侧栏进入「插件中心」。Web 左侧选已安装、有更新、异常或插件源。正文按插件出现的[九个位置](design/system/plugins.md#13-插件列表)切换分类。搜索覆盖当前范围的所有分类。停用后卡片留在原分类。

卡片显示插件标志、名称、来源、版本和简介，可直接启停、安装或更新。打开已安装的卡片进入插件自己的页面，没有时进入介绍。从视图的「管理插件」进入管理，从模型设置直接进入对应的配置页。

多服务器按 B 类处理，目录、安装记录和操作均属于当前入口服务器。Mac：M，原生插件管理页保留原布局。

详情分为三个页签（与 [插件架构](PLUGIN_ARCHITECTURE.md#插件详情) 及 Web/macOS 实际界面一致）：「介绍」展示 README/简介、静态声明和使用入口；可选的「设置」（或插件自定义页签名，声明了插件页、`settings` 字段或 `settings` 视图时显示，否则不显示此页签）承载宿主状态与扩展区块、插件字段、登录和专属配置子页；「管理」承载发布者、版本、来源、插件 ID、权限、启用策略、版本切换、卸载和删除数据，**下方直接包含诊断**（状态、兼容性、依赖、日志、运行诊断、重载及等待任务结束时的立即处理）。Cursor 的提供商和 CLI 管理都是插件提供的配置子页，区别于 Riffet 对插件包的管理。停用后仍能查看静态声明，切换页签和配置子页时保护未保存的字段。

管理页顶部的「卸载插件」适用于安装包和开发包，内置插件不可卸载。卸载开发包保留源目录、设置和数据，并在当前服务中持久排除该目录的自动发现；显式重新关联同一目录后恢复。安装包卸载保留设置和数据。

暂停或恢复所有外部插件属于服务级操作，位于列表工具栏。安装与启停作用于当前连接的服务，外观选择和视图排列属于客户端偏好。

保存配置使用 configRevision 防止覆盖其他客户端的修改；冲突后重新读取再编辑。恢复模式暂停外部插件并保留原启用策略，重启后仍生效。服务无法正常启动时先运行 riffet plugin recovery on，再启动排查；recovery off 恢复原策略。riffet plugin diagnostics <id> 与 reload <id> 操作正在运行的服务。

除本地包外，可以从插件市场（公共源和自己添加的源）按 ID 安装，见「插件市场」；签名来源验证和远程更新未开放。

## 语音合成提供方

从[最小示例](../packages/plugin-api/templates/speech/README.zh-CN.md)开始。启用「语音输出」，安装并启用提供方，在「音色与模型」中选择音色。示例只合成一个短测试音，无需密钥或下载。要连接兼容服务，安装 [OpenAI 兼容语音合成](https://github.com/riffable/riffet-plugins/tree/main/plugins/speech-openai)，填写 HTTPS 地址、API 密钥、模型和音色。外部服务会收到朗读文字，可能计费。

服务端插件在清单中声明 `"requires": [{"id":"riffet.speech-output"}]` 和 `"activation":["startup"]`。保持 `apiVersion: 1`。使用 SDK 1.1.0 和同一宿主发布的 contracts 0.7.0。只注册音色，无需额外的回答菜单或 `speechOutput` 声明。

```ts
import type { Plugin, SpeechProvider, SpeechProviderService } from '@riffet/plugin-api';

export function activateWith(provider: SpeechProvider): Plugin['activate'] {
  return async (host, scope) => {
    const service = host.services?.get<SpeechProviderService>('riffet.speech-output', 'providers', '^1');
    if (!service) throw Error('Speech output service unavailable');
    scope.onDispose(await service.register(provider));
    return {};
  };
}
```

[提供方接口](../packages/plugin-api/src/speech.ts)要求 ID 在插件内稳定。地址或模型改变且需要重新确认数据去向时，给音色新的 ID。密钥只放在 `secret` 字段。普通隔离包声明 `processing: 'external'`、`input: 'segment'`，需要发请求时再声明 `network`。本机模型、增量输入和安装管理仅供受信任的进程内提供方。隔离插件不能经互联转发。

`createSession` 处理一段。进程内提供方可另实现 `createReplySession`（服务 1.1），让同一轮回答共用一个会话。多次 `write` 合计不超过 `SPEECH_OUTPUT_BUDGET.maxSpokenChars`。提供方决定何时推理、如何沿用声学上下文，关闭时释放本轮状态。旧宿主仍使用 `createSession`。

整轮模式下，段落和标题之间用双换行，硬换行和紧凑列表项之间用单换行。两次写入可能把双换行拆开。提供方按拼接后的文字安排停顿，并计入音频里已有的静音。

宿主并行消费 `audio` 和写入文本，写完调用一次 `flush()`。音频为 24 kHz 单声道有符号 16 位小端 PCM，不含 WAV 头。块长须为正偶数且不超过 `SPEECH_OUTPUT_BUDGET.maxChunkBytes`。取消时停止上游请求，`close()` 可在取消后调用。停用或设置变更会撤销注册和旧播放。

用下面的 SDK 工具在开发环境检查一条真实输入。它会调用提供方，可能计费。它不保存或播放音频。返回首包毫秒数、实时率和避免断流所需的额外缓冲毫秒数。分别测试冷启动与调用 `warm` 后的状态。小于 1 的实时率表示生成快于播放。

```ts
import { checkSpeechProvider } from '@riffet/plugin-api/tooling';

const metrics = await checkSpeechProvider(provider, {
  voice: provider.voices[0].id, text: 'Hello, world.',
});
console.log(metrics.firstAudioMs, metrics.rtf, metrics.bufferMs);
```

## Manifest

`riffet-plugin.json` 是一个 JSON 对象。打包与安装共用 manifest 校验定义和包资源检查；不合格的包两边都被拒绝并写明原因。

| 字段 | 说明 |
| --- | --- |
| `id`、`vendor`、`name` | 必需。`id` 是 `<vendor>.<name>`，小写字母、数字、`-`、`.`，至多 64 字符；默认隔离安装不能用 `riffet.` 命名空间；本机显式可信安装可以保留官方外部包身份，但任何安装都不能与内置或开发包同 ID |
| `apiVersion` | 必需整数，落在宿主支持的区间 [`PLUGIN_API_MIN_VERSION`, `PLUGIN_API_VERSION`]（当前均为 1）内；区间之外不加载，原因写明两端 |
| `defaultEnabled` | 必需，`true`、`false` 或 `"auto"`（交给服务端入口的 `detect()`） |
| `requiresTrustedHost` | 可选布尔值，要求显式可信安装以使用宿主 CLI、进程或其他同进程接口；声明本身不会授予信任 |
| `activation` | 可选事件数组：`startup`、`command`、`model-source`、`task`、`view`。缺省按启动激活；其余事件须有对应的静态声明，模型源须声明协议。启用与正在运行分别由 `enabled`、`active` 表达 |
| `version` | 独立包必需，semver；同一版本不能换内容 |
| `title`、`description` | `LocalizedText`：BCP-47 标签到文本，如 `{ "zh-Hans": "…", "en": "…" }`；缺失时用 `name` |
| `icon` | 可选，如 `{ "svg": "assets/icon.svg" }`。插件中心使用的品牌图标，可带颜色。文件须为包内的 UTF-8 SVG，至多 64 KiB。已安装时从 `GET /api/plugin-icons/<插件 ID>` 读取，停用后仍可用。 |
| `settings` | `[{ key, label, kind: "text" \| "secret" }]`。文本值在插件管理页可见，密钥的原文不随设置返回，只给是否已设置和脱敏尾号，用户可在插件管理页按需显示 |
| `requires` | `[{ id, optional? }]`：必需的依赖未启用时本插件保持关闭；循环依赖被拒绝；可选依赖上线或下线时本插件先关再开。同进程的内置、开发包与可信安装包可以在运行时提供 `services: { [名称]: { version, ...方法 } }`，依赖方用 `host.services.get(提供方 id, 名称, semver 范围)` 取得对象：提供方没开、版本不符、没有这个服务或可选依赖缺席时是 `undefined`，提供方没有列在 `requires` 里则抛错；调用不带额外权限。隔离安装包不提供也拿不到服务，`host.services` 不存在 |
| `hostApi` | `{ server?, web?, agent? }`，semver 范围，对照宿主的 `PLUGIN_API_VERSION`、`PLUGIN_WEB_API_VERSION`、`AGENT_PROTOCOL_VERSION`。入口不兼容时不使用，原因显示在插件管理页 |
| `dataVersion` | 包在状态目录里保存的数据格式版本，见「版本、回滚与数据」 |
| `capabilities` | 包要求的能力，见「能力与授权」 |
| `executables` | `string[]`，至多 8 个、不重复的命令名，每个匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`（不含路径、斜杠、空格）。与 `process.exec` 互为前提：列了命令必须要求该能力，要求该能力必须列命令，否则包不合格。授权时向用户显示这些名字；见「能力与授权」 |
| `entries` | `{ server?, web? }`，包内相对路径。`server` 是 `.js/.mjs/.cjs/.ts` 模块，默认导出 `{ detect?, activate(host, scope) }`；`web` 是打包好的单文件脚本，在隔离框架里运行（见 PLUGIN_ARCHITECTURE.md「自定义视图」；页面自带统一的基础样式 `--riffet-*`，同见该节） |
| `contributes` | 静态声明，见下。不执行包代码即可读取，所以插件关闭时仍然列出 |

服务端入口返回的 `Contributions`（`modelSources`、`taskProviders`、`actions`、`status`、`doctorChecks`、`agentBackends` 等）是各扩展点的运行时实现，接口在 `packages/plugin-api/src/index.ts`。manifest 的 `contributes.modelSources` 可以声明协议、覆盖项与登录入口；`contributes.actions` 声明操作标签和类型，首次登录不需要先失败一次。运行时实现和静态声明是两件事：声明让客户端知道有什么，实现才真正提供它。

`riffet.cursor` 提供 `usage` 服务（`1.0.0`）：`read(): Promise<{ records: RecordedUsageObservation[] }>` 返回已持久化的回合计量，`subscribe(listener: () => void): () => void` 提示读取方重新读取。类型从 `@riffet/plugin-api/kit` 导出；每条记录的 ID 由 backend、原生会话和原生回合决定，`coverage` 是 `complete`、`partial` 或 `conflict`。只将 `complete` 用于准确统计；缺字段不是零，冲突记录不可相加。`inputTokens` 不含两个缓存计数，`outputTokens` 包含 `reasoningTokens`；`requestedModel` 与实际 `model` 分开。服务只含计量元数据，不含提示词、消息正文或连接凭据。

Cursor 的流计量在 CLI 报告回合结束后写入状态目录的 `cursor-usage/`，写入统计账本成功才删除队列文件；启动时和后台定期补收，不依赖打开会话界面。没有结束计数的中断保持未知，旧 CLI 或未加载流采集器的进程不保证覆盖。主 Agent 和子 Agent 独立计量；回合总量覆盖同一执行归属的文本估算，不作为单次响应的速度样本。

模型源的 ID 存在档案里，档案带 API Key，所以隔离安装的包只能提供 `<插件 id>.<名称>`（名称为小写字母、数字、连字符，全长至多 64 个字符），否则激活失败；不能是内置源的 ID，也不会与别的包重名。样例 `gateway-models` 用 `` `${host.id}.gateway` ``。内置包、开发包和可信安装包只需不与已有的重名，迁出的官方模型源保留旧 ID。

模型源可提供 `usage(overrides): Promise<NativeBackendUsage>`，读取与该 profile 地址、凭据对应的账号额度和模型状态。宿主先激活并准备模型源，再传入与 `resolve`、`catalog` 相同的 `apiEndpoint` / `apiKey` 覆盖；插件自行实现网关的只读接口，网络请求需要 `network`。返回值复用 `@riffet/contracts` 的 `NativeBackendUsage`：账号窗口用 `account.windows`，模型专属额度按目录 ID 写入 `models`，`usedPercent` 为 0–100。已选择模型源的 profile 不回退读取 CLI 登录账号的额度；源未提供 `usage` 时不显示额度。宿主合并同时到达的读取并缓存 30 秒，插件设置、凭据或启停变化时清除缓存。隔离安装包通过同一 RPC 读取并校验返回字段；旧插件无需实现此方法。

已激活的模型源可以实现轻量的 `status()`，返回 `{ state, message? }`。状态可选 `configured`、`unconfigured`、`signed-in`、`sign-in-required`、`unavailable`。只读本地状态，不启动 CLI 或访问网络。消息里不要包含凭据。仅提供声明式插件页时也可使用 `view` 按需激活。

额度窗口可提供 `amount: { remaining, limit, unit }`，前两项用非负十进制字符串，单位使用币种代码或计量单位。和窗口同时返回的独立余额要指定 `credits.unit`。模型目录和 `usage.models` 都可返回非负的 `costMultiplier`，动态值优先。

同一插件的多个来源若共用整份额度数据，可用 `usageKey()` 返回不含凭据的相同账号标识。身份不明返回 `undefined`，宿主跳过缓存。手填地址或密钥时仍按连接隔离。

为兼容各端，百分比、`windowMinutes`、`quota.remaining/limit` 必须是非负 Int32 整数，`windowMinutes` 必须大于零；`dailyQuota.remaining/limit` 可为非负有限小数，余额可为有限小数。时间须为 UTC ISO 8601（`Z`），隔离宿主也接受带时区偏移的时间并转为 UTC；不兼容的数值会使读取失败，不会静默取整。

## 声明

`contributes` 里的每个声明 ID 是 `<插件 id>/<名称>`（名称小写字母、数字、`.`、`-`，至多 64 字符），在所有插件间唯一；不合格的包不加载，原因写在插件管理页和 `riffet doctor`。已知成员写错（类型、ID、命名空间、重复、版本号等）与未知的 `capabilities` 名称使包不合格；宿主不认识的其他值（视图的位置、客户端、渲染器、`when` 条件键，`activation` 事件）只让那一项被跳过，原因同样写在这两处，其余照常加载。`pack` 与 `check` 对这些值严格报错。Agent 的 ID 是例外，见下。

| 种类 | 字段 | 说明 |
| --- | --- | --- |
| `views` | `id`、`title`、`icon?`（`{ svg?, sfSymbol? }`：`svg` 是包内 24×24 的 Lucide 式线稿，至多 64 KB，由 `GET /api/view-icons/<视图 ID>`（`VIEW_ICON_ROUTE`）提供，Web 只取其中的图形、用宿主的描边和文字颜色重画，带 `transform` 或别的 `viewBox` 时退回通用图标；`sfSymbol` 给 Mac）、`locations`、`defaultLocation?`、`clients`（`web`、`macos`）、`instances`（`single`、`per-session`、`per-project`）、`when?`、`renderer?`、`files?`（`{ extensions }`，小写、不带点，至多 32 个） | 工作台视图。位置取自 `session-view`、`sidebar`、`panel`、`main`、`navigation`、`settings`、`file`。`file` 是文件视图里打开的项目文件的另一种看法，必须声明 `files.extensions`，只对这些扩展名的文件出现在「更多操作」菜单里，每个文件一个实例，`ViewContext.path` 是该文件。`main`（且 `instances: 'single'`）作为顶层工作台页面出现在侧栏「更多」里，用户可在「设置 › 侧栏」中固定并排序。`renderer` 可为 `tasks`、`list`、`form`、`detail`；由 Web/Mac 宿主绘制，操作复用本包声明的命令，不需要自定义 Web 入口。`requires` 声明客户端能力。客户端发送能力集时，缺少所需能力的视图由服务端去掉；没有发送能力集的旧客户端显示不可用原因（见[多端适配](#多端适配)）。非内置包的自定义视图位置只能是 `session-view`、`sidebar`、`file` 或单实例 `main` |
| `queries` | `[{ id, title? }]` | 供本包视图读取结构化数据的只读查询。代码在运行时提供 `queries: { [id]: { run(context) } }`，经 `POST /api/integrations/:id/queries/:name` 和消息桥 `plugin.query` 调用，响应上限 1 MB、超时 30 秒。服务端数据变化时调用 `host.views.invalidate(topic?)` 通知已挂载视图按需刷新 |
| `assistantEvents` | `[{ id, title, description }]`（至多 16 项，`title`、`description` 是本地化文字） | 插件可以对个人助理发出的事件，`id` 是 `<插件 id>/<名称>`。助理经能力 `workbench.assistant_events` 读到已启用插件声明的主题，把它作为委托的触发 `{ kind: 'plugin-event', topic }`。运行时 `host.assistant?.emit(topic, payload?, { key? })`：未声明的主题、别的插件的主题抛 403 `PLUGIN_ASSISTANT_EVENT_UNDECLARED`；`payload` 是 JSON，序列化后至多 `ASSISTANT_BUDGET.pluginEventBytes`（16 KB），超过抛 413；`key`（至多 128 字符）相同的事件对每条委托只起一次运行，缺省时取主题与内容的哈希。服务器启动完成前 emit 抛 503，关机期间发生的事件不补发。只有进程内的包（内置、开发包、显式信任的安装包）有 `host.assistant`；隔离安装的包没有。作用范围 `global`：事件只送本机的委托。见 [助理](ASSISTANT.md) §7.3 |
| `assistantPack` | `{ path }`（包内 `assets/` 下的文件夹，含 `.claude-plugin/plugin.json`） | 随插件提供的能力包，见 [助理](ASSISTANT.md) §8.2。载入包时检查文件夹和 `name`（小写字母、数字、连字符，至多 40 字符）。只装进程内的包（内置、开发、受信任安装）的能力包，隔离安装的包声明了也不装。插件启用时装进助理的 `packs/<name>/`，版本或内容变化时替换，停用或卸载时删除；与自带包、用户自己的包或别的插件的包重名时不安装，原因写在插件诊断里。作用范围 `global` |
| `commands` | `id`、`title`、`when?`、`keybinding?`、`scope?`（`global`、`project`、`session`，缺省 `project`）、`params?`（与任务操作相同的字段列表）、`menus?`（`message`、`selection`）、`icon?`（`COMMAND_ICONS` 里的名字） | 命令面板与快捷键引用它；声明了 `menus` 的只出现在那些菜单里，`message` 菜单的命令收到 `context.message`、`selection` 菜单的命令收到 `context.selection`（选中的文字），都带 `context.locale`，可以返回 `{ kind: 'text', text, title? }`，显示在那条回答下方，见 [插件架构](PLUGIN_ARCHITECTURE.md)「消息菜单」。代码在运行时提供 `commands: { [id]: { run(context) } }`，`context` 是 `{ projectId?, sessionId?, args, confirm?, signal }`，返回 `{ kind: 'done', message? }`、`{ kind: 'open', view?, sessionId?, path? }` 或 `{ kind: 'task', taskId }`（客户端画不了时由服务端改写为 `{ kind: 'open', pluginPage: true }`，见[多端适配](#多端适配)）；要启动任务用 `host.tasks.start(projectId, actionId, params?, { providerId? })`，只能是自己的任务提供方。执行路径是 `POST /api/integrations/:id/commands/:name`，服务端按插件开启、声明与处理函数、作用域和项目会话归属、`when`、`params` 的顺序重新检查，同一 `requestId` 十分钟内只执行一次。隔离安装的包也能提供命令：处理函数在它自己的进程里运行，宿主逐字段检查返回的结果（不合格是协议错误），调用期限 60 秒，`signal` 在期限前 5 秒与插件关闭时中止；持有 `tasks.run` 的包可以用 `host.tasks.start` 启动自己的任务提供方的任务，每条新计划仍先经用户确认。包的视图经消息桥的 `commands.execute` 执行本包声明的命令，结果原样交给视图 |
| `appearance` | `palettes`、`fonts`、`backgrounds`、`presets`、`iconPacks` | 配色是与自定义主题同结构的 JSON（53 个角色 × 明暗 + 各 16 个 ANSI）；字体是 woff2；背景是 PNG、JPEG 或 WebP；预设引用它们的声明 ID；图标包为 Android 使用的单色矢量 JSON。细节和限制见 [THEMES.zh-CN.md](THEMES.zh-CN.md) §7 |
| `diagrams` | `[{ id, title?, languages, extensions?, fileSuffixes?, script, wasm? }]`（至多 16 项） | 离线渲染 Markdown 围栏和图表文件。参见[离线图表](#离线图表) |
| `tasks` | `[{ id, title, projectType? }]` | 项目任务提供方的声明，代码在运行时提供 `taskProviders`，见 [TASKS.md](TASKS.md) |
| modelSources | [{ id, title, hosts? }] | 模型源的静态元数据；id 与运行时模型源相同，停用时也能列出。声明不授予 models.provide 能力。`hosts` 至多 16 项，每项是小写主机名，可带前导 `*.`（匹配任意子域，不含域名本身）和 `:端口`（缺省不限端口），格式不合法时清单被拒绝。隔离安装的包声明了 `hosts` 后，该源解析出的所有地址必须落在这些主机内，或是用户自己输入的地址：档案的 `apiEndpoint`，以及本包 `text` 类设置中可解析为 http(s) 的值；不符的解析结果返回 `reason`，不交给驱动。没有声明 `hosts` 的源不受此限（兼容已安装的包）。授权确认里显示这些主机 |
| sharePublisher | { title } | 分享发布方的静态元数据；由内置、可信开发包与可信安装包提供运行时实现 |
| `agentBackends` | `[{ id, title, icon? }]` | 插件提供的 Agent。`id` 是 `<插件 id>` 或 `<插件 id>.<名称>`（至多 64 字符）；内置 ID 只有官方 `riffet` 插件能声明 |
| `modelUses` | `[{ id, title, fallback? }]` | 插件要在模型上做的事，「设置 › 辅助模型」按它多画一行，用户为它选模型；代码调用 `host.models.complete({ use: id, … })`。`fallback: 'chat'` 表示没选时用「快速对话」的默认模型。见 [插件架构](PLUGIN_ARCHITECTURE.md)「模型用途」 |
| `avatarStyles` | `[{ id, title, credit?, needsName? }]` | 个人资料的随机头像风格，`id` 是 `<插件 id>/<名称>`，`credit`（至多 300 字）是署名。代码提供 `avatarStyles: { [id]: { generate({ seed, size, ink, paper, name? }) } }`，返回 SVG；核心校验后栅格化，见 [OWNER.md](OWNER.md)「随机头像」。隔离安装的包也能提供 |

`when` 是结构化条件，不是表达式：`hasProject`、`hasSession`、`projectType`、`projectSystem`（`'assistant'`）、`capability`。它只决定可见性，不授予任何权限。

### 离线图表

只声明 `contributes.diagrams` 的包可以省略 `entries`。每项的 `script` 是包内的预构建浏览器 IIFE，文件名以 `.js` 结尾，内容为非空 UTF-8，单个脚本至多 16 MiB。相关依赖和 WebAssembly 一同打进 IIFE，渲染时可以读取 `data:` 和 `blob:`。只有使用 WebAssembly 的引擎需要写 `"wasm": true`。

- `languages` 是 1 至 16 个小写围栏别名。每项以字母或数字开头，共 1 至 32 字符，可包含连字符。`mermaid` 和 `mmd` 为内置别名。
- `extensions` 是最多 16 个小写文件扩展名，例如 `["d2"]`。每项为 1 至 16 个字母或数字，省去前导点。
- `fileSuffixes` 是最多 16 个小写文件名后缀，例如 `[".vega.json", ".vl.json"]`。前导点后以字母或数字开头，其余可含字母、数字、点和连字符，后缀总长为 3 至 33 字符。最具体的后缀优先于普通扩展名。

脚本遵循 [Mermaid iframe 协议](PLUGIN_ARCHITECTURE.md#离线图表)。启用后，Web 会话、服务端文件预览及 Markdown 和 Notebook 中的对应代码围栏都可显示图表。停用后围栏恢复显示源码，文件恢复原有格式的预览。

### 多服务器

插件版本检查属于 B 类。Web 通过入口服务器的请求层读取本机更新摘要。链接策略对 `/api/integrations/updates` 沿用管理路由的 `deny`，各服务器独立检查。旧服务器缺少该接口时，插件中心仍可通过市场目录查询更新。

Mac：M，沿用插件中心的 Web 入口，原生市场手动刷新跳过短缓存。

插件属于 B 类。Web 的顶层 `main` 页只列入口服务器启用的插件，视图使用包内的贡献 ID。查询在提供插件与数据的服务器执行；当前 Web 的插件目录取自入口，因而对端对象上的视图不能使用入口插件查询。链接策略允许查询请求（`serve`），引导页 `/plugin-view` 由入口提供（`deny`）。宿主按插件分发刷新事件，断线重连后通知视图重读。查询结果由视图消费，宿主不做持久缓存。旧宿主可以通过视图的 `requires` 和 `host.info.methods` 判定能力。

声明式插件设置属于 B 类。Web 通过现有请求层读写当前服务器的插件页，插件页路由拒绝经链接访问（`deny`）。`text` 条目缺少 `multiline` 时按单行显示，旧客户端也按单行显示。

Mac：W 类工作路径。当前 SDK 的顶层页面和 `plugin.query` 由 Web 承载；Mac 侧栏插件可用的方法见[自定义视图](PLUGIN_ARCHITECTURE.md#自定义视图)。

Mac：插件设置属于 M 类，原生插件页按单行显示文本字段，可在对应服务器的 Web 页面上展开编辑多行文本。

## 多端适配

同一个插件会被 Web、Mac、Android、iPhone 打开。各端版本不同步，插件不按客户端的名字或版本写分支。每个客户端声明自己能画什么，服务端按声明过滤和降级。规则见 [插件多端适配](design/plugin-clients.md)。

**按需要选最低的一层。**

| 层 | 写法 | 哪些客户端能画 |
| --- | --- | --- |
| 声明 | `agentBackends`、`modelSources`、`sharePublisher`、`agentTools`、`modelUses`、`commands`、审批（`host.approvals.request`）等 | 全部，由宿主在自己的位置绘制 |
| 插件页 | `contributes.page` 加运行时 `PluginPageProvider` | 全部。客户端不认识的条目种类由服务端降级成 `row` |
| 声明式视图 | 带 `renderer` 的 `views` | 能力集里有对应 `renderer.*` 和 `location.*` 的客户端 |
| 代码视图 | 网页入口（`entries.web`） | Web，以及 Mac 的侧栏。手机目前不画 |

**能力集。**
- 客户端在请求头 `X-Riffet-Plugin-Capabilities` 里列出自己能画的东西，GET 请求也可以用 `?pluginCapabilities=`。
- 名字有这几类：`renderer.<种类>`、`location.<位置>`、`page.<条目种类>`、`page.subpage`、`command.menu.<菜单>`、`command.result.<种类>`、`approval`、`icon.paths`、`client.<客户端>`、`bridge.*`。
- 各端当前的能力集只写在 `packages/contracts/src/plugin-capabilities.ts`，由 `gen:plugin-capabilities` 生成到 Kotlin。
- 请求里没有这个头时，服务端什么都不过滤，这是给旧客户端的兼容。

**服务端按能力集做的事。**
- 声明式视图：`renderer.<kind>`、至少一个 `location.<位置>` 和全部 `requires` 都在能力集里才列出，它的 `clients` 不起作用。
- 代码视图：要求 `clients` 里至少有一个客户端的 `client.<名字>` 在能力集里，位置和 `requires` 的条件同上。
- 插件页：客户端没列出的扩展条目种类降级成 `row`。打开子页的 `link` 另外需要 `page.subpage`。
- 命令：`menus` 里客户端不支持的菜单被去掉，全部去掉时整条命令不列出。
- 命令结果：`open` 指向客户端画不了的视图、或客户端不支持 `task` 结果时，改为 `{ kind: 'open', pluginPage: true }`，客户端会打开插件页。

**作者自查。**
- 每个代码视图在插件页里都有一行汇总，例如待处理的数量、上次同步的时间。画不了代码视图的客户端靠这一行回答「能不能用、有没有要处理的事」。
- 要在手机上日常使用的工作页，用 `renderer: { kind: 'page', root }` 的 `main` 视图，不用网页入口。
- 图标只用一份 `svg`，24×24 线稿，`currentColor`，不带 `transform`、`style`、`class`、蒙版、滤镜或固定颜色。服务端把它规范化成路径数据（`?format=paths`），原生客户端直接画；不能规范化的图标在原生客户端上显示为通用图标。`sfSymbol` 是给 Apple 平台的可选提示。
- 审批的按钮只在详情里出现，不会出现在通知上，所以 `title` 和 `body` 要足够用户判断后果。

`riffet-plugin check` 和 `pack` 对以下情况给出警告，不阻止加载：
- 有代码视图但没有 `contributes.page`；
- 图标不能规范化为路径；
- 只写了 `sfSymbol`，没有 `svg`；
- 声明式视图的 `clients` 没有列全。

## 指定模型生成文本（`host.models`）

进程内插件可以用 `await host.models.listTargets()` 读取本机辅助模型目录中的 HTTP 目标。每项有 `id`、`label`、`backendId`、`model` 和协议可用的 `efforts`。向使用者显示模型和提供商，在发送前说明哪些内容会发给该服务。旧宿主可能只有 `complete` 和 `stream`，隔离安装的包拿不到此接口。

`await host.models.generate({ targetId, system, content, maxOutputTokens, effort?, timeoutMs?, signal? })` 在当前目录重新核对目标，发送一轮纯文本请求。它不创建会话、不带工具、不回退到其他提供商。目标失效时重新读取目录。省略 `effort` 用提供商默认值，模型可能只接受部分协议档位。输出上限 16,000 token，默认超时 60 秒，最长 120 秒。

结果含 `text`。提供商上报时附带 `model` 和 `usage`，后者按未命中缓存的输入 `input`、输出 `output`、缓存读 `cacheRead`、缓存写 `cacheWrite` 分列。缺测字段留空。输出到达上限时 `cutOff: true`，保留部分文本和用量。

## 工作流（`host.workflows`）

内置、开发包或明确受信任的安装包通过可选的 `host.workflows` 访问本机工作流。用户在定义中配置 `allowedPlugins`，默认列表为空。只有最新版本授权的插件可以发起该版本。移除授权后，旧运行的查询也关闭。

```ts
const workflows = host.workflows;
const selected = workflows?.list(projectId).find(item => item.id === definitionId);
if (workflows && selected) {
  const run = workflows.start({ projectId, definitionId, version: selected.version, input, requestId });
  const current = workflows.get(run.id);
}
```

插件只传本次输入与稳定的请求 ID。工作流引擎按插件区分请求，保留期内相同请求返回同一次运行。查询仅限本插件发起的运行。整组完成、定义版本仍一致且没有追加或替换步骤时，才返回 Agent 产出。其他情况只返回状态。

读取文件需额外授权。协作编辑页的「允许读取交付文件」只列已经获准启动的插件。保存时 `deliveryPlugins` 必须是 `allowedPlugins` 的子集。只有完整的自动交付会在步骤输出上提供 `deliveryVersionId`，人工另存的版本不会自动授权。

```ts
const output = workflows?.get(runId).outputs.find(step => step.deliveryVersionId);
if (output?.deliveryVersionId && workflows?.deliveryFiles && workflows.deliveryDiff) {
  const version = output.deliveryVersionId;
  const page = await workflows.deliveryFiles(current.id, version, 0);
  const file = page.files[0];
  if (file) await workflows.deliveryDiff(current.id, version, file.path);
}
```

文件列表按偏移量分页。读取前和返回前都会核对原运行、当前定义、版本授权与来源。定义更新、返工、来源删除或停用插件后，等待中的读取也会失效。

宿主沿用插件激活周期的 `AbortSignal`，停用插件会收回旧句柄。授权与运行状态分别由工作流定义、运行记录提供，插件没有额外的授权副本。验证覆盖跨插件查询、重复请求、收回授权和停用后的访问。

## 运行 Agent（`host.agents`）

进程内插件可调用 `host.agents.run({ target, prompt, onProgress })`。每次回调给出本轮的 `sessionId`、`runId`、`status` 和截至当前的回答正文 `answer`。插件显示流式回答时用新的 `answer` 替换旧值。可选的 `activeTool` 和 `stepCount` 分别表示当前活动和已出现的工具或思考步骤数。`onProgress` 可以省略，`run()` 的 Promise 仍返回本轮结果。

插件用自己的页面展示批量任务时，新会话给 `host.agents.run` 传 `listed: false`。后台会话保留原记录，不进日常会话列表和完成推送。按 ID 仍可查看，置顶或把 `listed` 改为 `true` 可以显示。续写已有会话不改变它的可见性。

`listBackends()` 只列 Agent 摘要。选中 Agent 后再调用 `host.agents.listModels?.(backendId, projectId)` 读取默认档案的模型和参数，这一步可能启动 CLI。

`listBackends()` 的 `consultPermission` 是默认档案用于只读咨询的权限值，可传给新会话的 `target.approval`。缺失时不提供只读咨询。权限由 Agent 执行，仍可读取其可访问的项目内容。运行结果可附上已解析的 `model` 和结算时统计账本中的 `usage`，口径同上。计量尚未入账或含估算输出时用量留空。

`signal` 中止或 `timeoutMs` 到期默认只结束插件的等待和进度订阅。对 `supportsStopOnAbort` 为真的后端，新会话可指定 `stopOnAbort: true`，宿主按本轮的命令 ID 停止。收到 `PLUGIN_AGENT_STOP_UNCONFIRMED` 时先核对原会话。续聊不接受这一选项。

## 代码导航（`host.code`）

运行时服务，不是扩展点：进程内且声明了 `agentTools` 的插件可用，隔离安装的包没有。

- 方法：`status(projectId)`、`search(projectId, q, { types?, limit? })`、`definition(projectId, { path, line, column?, word })`、`references(projectId, { path, word, scope })`、`outline(projectId, path)`、`findFiles?(projectId, q, { path?, limit? })`、`grep?(projectId, { q, path?, caseSensitive?, word?, regex?, include?, exclude?, limit? }, signal?)`；类型取自 `@riffet/contracts`。
- 只读。`projectId` 是本服务器的项目（工具取自 `AgentToolContext.projectId`），路径与项目路由同样限在项目内，项目相对路径、行列从 1 起；`column` 缺省取该行第一个 `word`。
- 索引没好时 `search` 返回空 `items` 加索引状态，`references` 的 `complete: false` 表示没查全：调用方必须把它们告诉 Agent，不能当作「没有」。
- 在会话所在的服务器上执行；参考实现 `plugins/riffet/code-studio/tools.ts`，见 [工作室](CODE-STUDIO.md) §5。

## 能力与授权

包在 manifest 的 `capabilities` 里列出它需要的能力。取值只有这些，不认识的名字使安装被拒绝：

| 能力 | 允许 | 由谁约束 |
| --- | --- | --- |
| `models.provide` | 提供模型源，刷新模型目录 | 宿主按扩展点检查；缺少则激活失败 |
| `tasks.run` | 提供项目任务提供方；它的计划是在项目里以用户身份运行的命令，所以每条新计划先经用户确认，环境变量受名单限制（[TASKS.md](TASKS.md)「已安装包的计划」） | 宿主按扩展点检查，并在每条新计划运行前向用户确认 |
| `projects.read` | 在一次任务调用内，经宿主发的句柄读该项目的文件（`exists`、`readText`、`list`）；Web 的隔离视图还能经消息桥 `files.read` 按字节读项目里的任意文件，包括 `.env` 这类项目内的配置（`file` 位置的视图读它自己打开的文件不需要这项） | 宿主：句柄绑定那次调用，路径限定在项目内（不接受绝对路径、`..` 和 `~`），包看不到绝对路径 |
| `sessions.read` | 自定义视图经消息桥读它所属项目里的会话：大纲和时间线行（含工具输入输出） | 宿主：桥的身份绑在端口上，每个请求检查 |
| `network` | 隔离进程的 HTTP(S) 代理与 `gateway.fetchModels` | macOS 与 Linux 沙箱只放行该插件的代理，宿主按主机、端口与解析地址检查 |
| `process.exec` | 经 `host.runProcess` 运行 `executables` 里的命令，并把其中之一作为模型源的命令凭据 | 用户授权与宿主按名单检查；命令本身在沙箱外运行 |

`process.exec` 的语义：`executables` 里的命令在沙箱之外、以运行 Riffet 的用户的身份运行，参数由包决定。这是同意的边界，不是隔离：声明 `python3`、`node` 之类的解释器，等于允许包执行任意代码，用户在授权前看到的就是这些名字。宿主在每次调用时检查：

- `host.runProcess(file, args, options)` 的 `file` 必须与某个声明的名字逐字相等（路径、未声明的名字得 `unsupported` 或 403 `PLUGIN_EXEC_UNDECLARED`）；宿主用与进程内插件相同的 `resolveCli` 解析为绝对路径，未安装得 404，解析结果在包目录或包的状态目录之内（包自带或自己写出的文件）得 403。包拿不到宿主路径：`host.resolveCli(name)` 只在该命令当前已安装时返回 `name` 本身。
- `args` 至多 64 项、每项至多 8192 字符、不含 NUL。工作目录固定为包的状态目录，`options.cwd` 被接受但忽略。没有标准输入。
- 环境是服务的环境加上 `options.env` 里的项；`env` 的名字须通过任务计划使用的同一个判定（[TASKS.md](TASKS.md)「已安装包的计划」，实现在 `backends/shared/installed-env.ts`），否则 403 `PLUGIN_EXEC_ENV_REFUSED` 并写出变量名。
- 限制：超时默认 30 秒、至多 120 秒；输出默认 256 KB、至多 1 MB；同一个包同时至多 4 个，超出得 429。结果是 `ProcessResult`（`code`、`stdout`、`stderr`、`timedOut`、`truncated`）。
- 插件日志每次运行记一行：命令名、参数个数、耗时、退出码；参数不写入日志（可能含密钥）。
- 模型源的 `resolve()` 可返回 `credential: { kind: 'command', command, args }`，`command` 须是声明的名字，`args` 同上限；宿主把它解析为绝对路径后交给驱动。该命令之后由 Agent CLI 自己运行（Claude Code 的 `apiKeyHelper`、Codex 的 `auth.command`），同样在沙箱外。其他写法仍然被拒，源返回 `reason`。
- 同步成员的答案由宿主随加载与状态更新送入：`host.resolveCli` 用「各声明命令当前是否已安装」，`host.modelSourceInUse(id)` 用「本包自己 `contributes.modelSources` 里被某个已保存档案使用的 id」，设置或密钥变化、下一次调用前会再送。
- 持有 `tasks.run` 的隔离包有 `host.tasks.start(projectId, actionId, params?, { providerId?, confirm? })`，与进程内的实现相同：只能启动自己的任务提供方，每条新计划仍由任务服务向用户确认，`confirm` 原样传入。

授权按版本记录，必须等于包要求的集合：多一个或少一个都得 409 `PLUGIN_GRANT_REQUIRED`，`details` 带包要求的列表，以及声明的模型源（`modelSources: [{ id, hosts? }]`）；市场的 offer 带同样的字段。新版本增加能力就需要新的授权，旧授权不沿用。Web 与 macOS 插件管理页弹出确认，命令行用 `--yes`（接受包要求的全部）或 `--grant a,b`。授权只是用户的同意，能不能做到取决于上面的「由谁约束」：能力声明只有经宿主或操作系统边界执行，才是权限保证。

## 信任级别

执行位置由宿主根据安装记录决定，包不能自称受信；`vendor`、插件 ID 和完整性摘要都不会自动赋予信任。

| 来源与方式 | 服务端执行 | 可提供的扩展点 | 版本管理 |
| --- | --- | --- | --- |
| 内置 Cursor、Canvas | 服务进程 | 公共接口内全部能力 | 随应用发布 |
| `riffet plugin dev` 或 `RIFFET_DEV_PLUGINS` | 服务进程，与 Riffet 同权限 | 公共接口内全部能力 | 修改后自动重建与重载 |
| 默认安装 | 独立 Node 进程，按平台能力隔离；持有 `process.exec` 时可在沙箱外运行声明的命令 | 模型源（含声明命令的命令凭据）、任务、命令、操作、诊断与静态声明 | 固定版本、切换、失败回退、卸载 |
| 本机 CLI `install --trusted` | 服务进程，与 Riffet 同权限 | 包括 CLI、命令凭据、分享发布器、运行时钩子、Agent 后端与服务 | 同默认安装；信任按版本保存 |

可信安装要求请求拥有加密通道上的管理员权限（`admin`，含本机回环、HTTPS 反代、Tailscale 与经服务器互联转发的网页会话；未加密的非回环 HTTP 与跨机链接转发仍被拒绝）；Web/Mac 默认使用隔离安装，按需请求信任。`--trusted` 是管理员对代码的信任选择，不是能力沙箱。能力集合仍需准确授权，可信代码实际可以访问服务的文件、网络、凭据与进程。升级不能从 manifest 继承信任，安装每个新版本都必须再次显式传入 `--trusted`；切回旧版本使用旧版本已有的记录。同版本不能改变信任模式，需先卸载。可信包有独立的数据和版本管理，但仍受 Node 模块缓存影响：同一服务进程已导入过某版本后，不能用不同内容替换该路径；应增加版本号或重启。

所有非内置包的自定义界面继续走隔离消息桥，服务端可信不会获得应用内 React/原生界面入口。可信安装包的项目任务仍由宿主管理，并保留安装包的计划确认和环境变量限制。

## 打包与安装

`riffet plugin pack [目录] [--out 文件] [--format tgz|tar|zip]` 每次从当前源码构建，校验成功后归档；默认目录为当前目录，输出 `dist/<插件ID>-<版本>.tgz`。无需先运行 build/check，不读取旧的 `dist/package` 来替代源码。显式传入 `dist/package` 时则校验并打包已有产物，供高级工作流使用。

构建在插件自己的临时目录完成，成功后替换 `dist/package/`；归档也先写临时文件再原子替换。编译或校验失败保留上次成功产物。`--out` 可指定文件，未指定格式时按 `.zip` / `.tar` 后缀推断；`tar.gz` 是 `tgz` 的别名。安装器按文件内容识别归档。

| 格式 | 安装 | 打包 |
| --- | --- | --- |
| `.tgz`、`.tar.gz` | 支持 gzip 压缩的 tar | `--format tgz` |
| `.tar` | 支持未压缩 tar | `--format tar` |
| `.zip` | 支持 Store、DEFLATE，保留执行位 | `--format zip` |
| RAR、7z、XZ、加密/分卷/ZIP64 | 当前不支持 | 当前不支持 |

条目按路径排序、固定修改时间和文件权限；同样的文件产生同样的归档字节。安装和打包都不运行包脚本，不执行 `npm install/prepack`，运行依赖必须随包分发。限制保持为归档 32 MB、解包 96 MB、4000 个文件，禁止路径穿越、链接、设备与重复文件；ZIP 另校验目录、文件头、CRC 和真实解压大小。配色、字体和图片继续各自校验。

```sh
riffet plugin pack ./my-plugin --out /tmp/my-plugin.zip
riffet plugin install /tmp/my-plugin.zip

cd <外部插件仓库>/android-project-build
pnpm install --frozen-lockfile
riffet plugin pack . --out dist/android.tgz
riffet plugin install "$PWD/dist/android.tgz" --trusted --yes
```

安装入口：

- `riffet plugin uninstall <id> [version]`：省略版本时卸载全部安装版本；保留设置、密钥和数据，运行中的相关任务会阻止整插件卸载。Web/Mac 插件详情直接提供“卸载插件”；内置包不提供卸载。
- 开发包在详情的“管理”中使用“卸载插件”，保留源目录、设置和数据，并持久排除该目录的自动发现；显式重新关联后恢复。`unlink` 仍用于仅解除保存的开发关联。监听中的 dev 不会重新建立已移除的关联。
- `riffet plugin install <路径> [--yes | --grant a,b] [--trusted]`：接受目录或上述归档（`<id>[@版本] [--from <源>]` 见「插件市场」）；服务运行时经接口生效，停止时直接记录，下次启动生效。无能力包无需 `--yes`，有能力包需精确授权。
- `POST /api/integrations/install`：`multipart/form-data` 上传归档，`grant` 为能力名数组或 JSON，`trusted` 是显式确认的布尔字符串；或本机 JSON `{ path, grant, trusted? }`。路径安装拒绝非本机和代理请求；上传可带 `trusted=true`，只允许直接来自服务所在设备的请求（回环对端、无代理头、`Host` 为回环名）。
- 安装先在临时目录校验声明、入口、资源与兼容性，再计算内容完整性摘要。不同归档格式包含同样的路径、文件字节和执行位时得到同一摘要；摘要只证明内容未变，不认证发布者。

其余插件位于独立的外部插件仓库，每个目录单独持有 manifest、源码和资源。它们保留原插件/模型源/声明 ID，因此已有配置、档案、分享和外观引用保持有效；应用不再内置这些包，需要单独安装。构建产物包含运行依赖（含插件自带的附属进程），不依赖 Riffet 的 dist 目录。

Riffet 自带构建与打包工具和带版本的 SDK 归档。代码插件可将这些归档作为本地开发依赖。插件安装包省略 SDK 归档和 Node 工程文件。纯资源插件无需 SDK。

## 插件市场

插件索引是一份静态的 `index.json`：每个包的 manifest、说明，以及每个版本的归档地址、内容完整性摘要、要求的能力和是否需要显式信任。服务读一个内置源和任意个用户添加的源；包的安装、更新都以某一个源为单位。[公共市场](https://riffable.github.io/riffet/plugins/)是内置源，`site/plugins/` 的静态页面和它旁边的 `index.json` 由 `pnpm build:site` 生成、随 Pages 发布。

**索引格式**：顶层 `schemaVersion`（目前为 1）、可选 `name`（源的显示名）、可选 `page`（浏览页地址，相对索引）和 `plugins`。条目的 `page` 只在索引声明了 `page` 时给出（`<page>#/<id>`）；公共站点写 `"page": "./"`，没有浏览页的索引不写。归档地址必须是 https，或与索引同协议；下载手动处理重定向（至多 5 跳），每一跳在请求前按同一规则检查。

`riffet plugin index build` 将插件声明的图标写进索引条目的可选字段 `iconSvg`。它是 SVG 原文，客户端只作为图片显示。浏览插件源时无需下载插件包或向第三方请求图标。

**源**：保存在 `<stateDir>/plugins.json` 的 `sources`，所有客户端看到同一份。

- 内置源的 ID 是 `riffet`，地址是默认的 `https://riffable.github.io/riffet/plugins/index.json`，或环境变量 `RIFFET_PLUGIN_INDEX`（https、回环 http 或 file 地址；设置后该源标为 `fixed`）。它只能关闭，不能删除；关闭记为 `{ "id": "riffet", "enabled": false }`。`--dev` 启动的服务在未设置该变量且存在 `dist/site/plugins/index.json` 时读这份本地构建：`pnpm build:site && pnpm dev`，再 `pnpm dev:web`。
- 添加的源：`{ id, url, enabled?, addedAt? }`。ID 由规范化后的地址推出：主机名第一段加 `-` 加地址 SHA-256 的前 16 位十六进制，如 `plugins-1a2b3c4d5e6f7a8b`，同一地址得到同一个 ID，按 ID 固定的安装因此在重新添加后仍能找到它；位数足够长，别的地址凑不出同一个 ID，接手不了已固定的安装。地址必须是 https，或回环地址上的 http；不接受 file、带凭据的地址，也不接受本服务自己的端口（与 `host.gateway.fetchModels` 同理）。同一地址再加得 409 `PLUGIN_SOURCE_EXISTS`，超过 `PLUGIN_MARKET_BUDGET.maxSources`（16）得 409 `PLUGIN_SOURCE_LIMIT`。添加时先读一次索引，读不到返回 422 `PLUGIN_SOURCE_UNREADABLE` 并写明原因，什么也不保存。
- 添加源只决定能找到什么，不决定能运行什么：每次安装仍要确认授权，显式信任仍只限服务所在设备。任何已登录的客户端都可以管理源。
- 读取：每个源各自缓存（预算见 `PLUGIN_MARKET_BUDGET`：缓存一分钟、索引不超过 16 MB、同时最多读 4 个、单次读取 10 秒），各自失败：读不到的源带 `error`，其余照常列出。读取失败也缓存一分钟，挂起的源不会让每次列出都等它；整次列出最多 15 秒，到时还没读到的源报未读到。索引里类型不对的版本和条目被跳过，不影响同一源的其他插件。源被删除或关闭时释放它的缓存。

**安装与固定**

- `riffet plugin install <id>[@版本] [--from <源 ID>]`。参数不是已存在的路径时按 ID 查索引；不写版本时取该源里本机能运行（`hostApi`）的最新版本。授权与信任规则和本地包相同（`--yes`、`--grant`、`--trusted`）。
- 没有指定源时：已从某个源装过的包用它固定的源；否则取唯一列出该 ID 的已启用源；有多个得 409 `PLUGIN_MARKET_AMBIGUOUS`，消息列出这些源。
- 校验：服务端（或服务未运行时的 CLI）下载归档，按安装时的方式解包，内容完整性必须等于索引所列，否则得 422 `PLUGIN_MARKET_MISMATCH`，什么也不安装。摘要与归档格式无关，同 `riffet plugin pack` 输出的那个。摘要只证明内容是索引发布时的那份，不证明发布者。
- 来源记录：市场安装记为 `market:<源 ID>/<插件 ID>@<版本>`；旧的 `market:<插件 ID>@<版本>` 视为内置源。
- 固定：已安装的包，其选中版本的来源记录不是 `market:<同一个源 ID>/…`（来自另一个源、上传或路径）时，再从市场安装得 409 `PLUGIN_SOURCE_CONFLICT`，需先卸载（设置和数据保留）。服务和离线 CLI 走同一处检查。删除或关闭源不影响已装的包，它们保留记录，但不再有更新。

**检查更新**

Web 工作台首次加载插件列表后异步检查，侧栏插件中心显示可更新数量。每个源从上次检查起满 24 小时后，下一次打开工作台才会再查。工作台持续打开时不轮询，服务启动时也不检查。打开插件中心浏览市场仍沿用一分钟缓存。工具栏的「检查更新」立即刷新市场并重新计算 24 小时。「更多操作」里的「重新检测」单独检测插件。

自动检查只读取当前选中安装版本所属且已启用的市场源。来自本地文件、上传、开发目录或内置的插件不参与。服务端只请求索引，在本机比对兼容版本，不发送安装清单，不下载插件包或执行插件代码。多个客户端共享进行中的读取。每个源独立记录尝试时间，失败时保留上次已知的版本，仍可手动刷新。停用或删除来源会清除对应提示。

`<stateDir>/plugins/update-check.json` 只保存源地址和宿主协议版本的摘要、检查时间及已安装插件可用的版本，大小受 `PLUGIN_MARKET_BUDGET.updateCheckBytes` 限制。更新操作仍从当前市场目录读取授权要求并按原安装流程校验。

**更新**：`riffet plugin update [id...]` 对每个从某个源安装、且该源里有更新的包，安装该源里本机能运行的最新版本，授权与信任确认同 `install`（`--yes`、`--grant`、`--trusted`）。更新只看固定的源：另一个源的更高版本不算。列表里每一项带 `installed`（已装的选中版本，及是否来自这个源；同 ID 的内置插件和开发包也算已安装，不来自任何源）和 `update`（同源、更新、且能在本机运行）。

**接口**（前缀 `/api/integrations`）

- `GET /updates` 返回 `{ updates: [{ id, sourceId, installedVersion, version }] }`，只用于更新提示。
- `GET /market[?refresh=1]`：`PluginMarketList`，每个启用的源里可安装的包（内置插件除外）各取本服务能运行的最新版本，同一个 ID 在每个源里各一项；`sources` 列出全部源（含关闭的），内置源在前。`refresh=1` 跳过缓存。
- `GET /market/:id?version=&source=`：形如授权请求的 `PluginMarketOffer`，带 `sourceId`。
- `POST /install`：`{ market: { source?, id, version? }, grant, trusted? }`；授权不符的 409 里带 `sourceId`。
- `POST /sources` `{ url }`、`PATCH /sources/:id` `{ enabled }`、`DELETE /sources/:id`：都返回 `PluginMarketList`。删除内置源得 409 `PLUGIN_SOURCE_BUILTIN`，已装的包不受影响；`DELETE`、`PATCH` 找不到源得 404 `PLUGIN_SOURCE_NOT_FOUND`。

**命令行**：`riffet plugin source list`、`source add <url>`、`source remove <id|url>`、`source enable <id>`、`source disable <id>`。服务运行时经接口，停止时在状态目录锁下直接改 `plugins.json`，与 `install` 相同。

**客户端**：Web 插件页左侧目录列出每个源，可添加、停用、移除，Mac 插件页是「浏览」页签；两端都经服务端读同一批源，安装前先显示版本与能力，确认后才安装。公共页面只做展示：给出安装命令，以及在 Mac 上打开的 `riffet://plugins/install?id=&version=`（同样先确认，链接本身不会安装任何东西）。

**自建索引**：`riffet plugin index build <registry-dir> --out <dir> [--name <文本>] [--published <索引地址>|none]` 从一个记录目录生成 `<dir>/index.json`、`packages/` 和 `assets/`，放到任何静态主机上即可作为源添加。输出没有 HTML 页面，也没有 `readmeHtml`。记录和下面的公共站点相同：`{ "path": "<包目录>" }`（相对记录目录；构建并打包，归档由索引托管在 `packages/` 下）或外部包的记录；外部记录的 `archive`、`readme` 还可以写相对记录目录的路径，归档会复制进 `packages/`。

- `--published` 是已发布的同一份索引地址。给出时，已发布索引里列出的版本内容不能再变；`{ "path" }` 记录比当前版本更旧、且已发布索引列出的版本会保留：下载归档、核对完整性、重新托管在 `packages/` 下，排在当前版本之后（新的在前）。部署会整体替换站点，不保留旧版本就会丢失它们。已发布的索引读不到时构建失败（HTTP 404 视为尚无已发布版本）；`none` 跳过这些，默认也是 `none`。
- 当前版本的发布日期取记录的 `date`，没有则取构建当天；已发布索引里同版本同摘要的版本沿用它原来的日期。

发布到公共市场：`riffet plugin pack` 输出归档路径和它的完整性摘要。把归档放到可公开下载的 https 地址（如 GitHub Release），再提交 `site/plugins/registry/<id>.json`：

```json
{
  "id": "acme.thing",
  "source": "https://github.com/acme/thing",
  "readme": "https://raw.githubusercontent.com/acme/thing/main/README.md",
  "license": "MIT",
  "versions": [{ "version": "1.2.0", "date": "2026-11-12", "archive": "https://github.com/acme/thing/releases/download/v1.2.0/acme.thing-1.2.0.tgz", "integrity": "sha256-…" }]
}
```

`riffable` 组织内的仓库可以不列版本，改写 `releases`，站点构建时读取该仓库打了 `<tag>/vX.Y.Z` 标签的正式 Release（草稿和预发布不算），归档取 `<id>-<版本>.tgz`，摘要取 Release 说明里的 ``Integrity: `sha256-…` `` 一行，之后的核对与固定版本记录相同：

```json
{
  "id": "riffet.android",
  "source": "https://github.com/riffable/riffet-plugins/tree/main/plugins/android",
  "license": "Apache-2.0",
  "releases": { "repository": "riffable/riffet-plugins", "tag": "android", "readme": "plugins/android/README.md" }
}
```

`versions` 新版本在前，顺序不对则构建失败。构建会下载每个归档、核对 ID、版本与摘要，不符则失败；已在公共索引里的版本内容不能再变（本仓库的包改了文件就要升版本），`--published none` 跳过这项检查。说明的相对链接改为指向源码；索引同时带 Markdown 原文（客户端用自己的渲染器）和页面用的 HTML（原始 HTML 与不安全的链接协议被去掉）。本地包可以只写 `{ "path": "path/to/plugin" }`（相对仓库根目录），构建时打包并由站点托管。内置插件自动列出，标为随 Riffet 提供。构建逻辑与 `riffet plugin index build` 共用（`apps/server/src/plugins-host/index-builder.ts`），站点另加内置插件、页面用的 HTML 和 `page`。

## 版本、回滚与数据

- 版本：`<stateDir>/plugins/<id>/<版本>/` 存文件。同一版本同样内容再装是幂等的，同一版本不同内容得 409 `PLUGIN_VERSION_CONFLICT`。
- 升级：新版本装入后自动选中，先关闭旧版本、换版本、再激活。新版本没有启动，就回到之前的版本，失败原因留在该行（`attention`），请求得 409 `PLUGIN_ACTIVATION_FAILED`；新版本仍是已安装、可再选。`select` 在版本间切换，同样会在失败时回到原版本。
- 资产：升级前的版本只要还装着，它的内容寻址资产地址（`/api/appearance/assets/:pluginId/:sha256`）就继续可用，持有旧目录的客户端不会 404；卸载那个版本后才失效。仍被未结束的任务使用的版本，文件等任务结束才清理。
- 数据：状态目录 `<stateDir>/plugin-data/<id>/` 与版本分开，升级、回滚、卸载都不动它。manifest 声明 `dataVersion` 后，宿主在激活前核对目录里的 `.riffet-data-version`：声明的版本更高时先把整个目录复制为 `<id>.backup-v<旧版本>`（最多两份）再写新版本号；更低时拒绝激活，错误里写出应当恢复的备份。恢复旧代码不等于数据可以回滚，所以要回到格式更旧的版本，先把备份移回数据目录。新版本自己没能启动时不用这样：宿主在重新启动上一个版本前，已把这次升级做的备份放回数据目录。
- 删除：卸载包、清除缓存、删除数据是分开的。`DELETE /api/integrations/:id/data` 是唯一删除数据（连同备份）的操作。

## 隔离的限制

默认隔离安装的服务端代码在独立 Node 进程里运行。macOS 使用 Seatbelt，Linux 需要可运行的 bubblewrap 和用户命名空间。第一次激活前会在沙箱里运行 Node 自检。纯资源包无需启动进程。

| 范围 | 隔离安装的服务端代码 |
| --- | --- |
| 文件、进程 | Node 只读运行时、包与自己的状态目录，只写状态目录。子进程、Worker、原生扩展、WASI 与 Inspector 均无授权。macOS 限制进程只能给自己发信号，Linux 使用独立 PID 命名空间。 |
| 网络 | 持有 `network` 才有宿主 HTTP(S) 代理。可用 Node 内置 `fetch` 或遵循代理环境变量的客户端。在该插件的文本设置中保存 HTTP(S) 服务地址后，代理可连接这个主机和端口，包括内网和本机服务。其他目标继续按公网规则检查。读取提供商目录或额度时，宿主可代为连接用户配置的公网、内网或本机网关。授权只在这次调用期间生效。 |
| 资源 | V8 老生代堆上限 256 MiB。Linux 用户级 systemd scope 可用时另限 512 MiB 内存和一个 CPU 的时间。 |
| 沙箱不可用 | 激活返回 `PLUGIN_ISOLATION_UNAVAILABLE`。管理员显式设置 `RIFFET_UNSAFE_PLUGIN_PROCESS=1` 可只用 Node 权限模型运行，插件状态和 doctor 持续显示警告。此模式允许原生网络连接绕开代理。 |

`process.exec` 是例外：它声明的命令不在上表的约束内，以运行 Riffet 的用户的身份在沙箱外运行，参数由包决定；被约束的只是命令名（逐字相等、解析到包之外的文件）、环境变量名单、工作目录、超时、输出大小和并发数。声明解释器（`python3`、`node`、`sh`）的包等于获得任意代码执行，用户在授权时只看得到名字。

插件可把获授权读取的项目文件、模型源档案与密钥发送到允许的目标。状态目录的磁盘用量取决于宿主的配额。Web 自定义视图的网络与数据访问规则见 [插件架构](PLUGIN_ARCHITECTURE.md#自定义视图)。

## 实验性：Agent 协议

`AgentBackend`（`packages/plugin-api/src/agent.ts`，`AGENT_PROTOCOL_VERSION` 为 1）还会变，只做可加性变更。内置、开发包与显式可信安装包可以提供 Agent；隔离安装包声明 `contributes.agentBackends` 仍被拒绝，目前没有跨进程 Agent 实现。

从 `plugins/riffet/` 下的 Cursor 或 Antigravity 驱动开始读，重点看以下实现点：

1. `profiles`、`capabilities`、`available`：描述 Agent；没有声明的能力不会被开放。
2. `open`：打开或恢复原生会话，返回的 ID 由核心保存。
3. `send`：在第一次不可逆写入之前调用 `host.commitDispatchFence`；之后上报三步，每一步只在成立时才说：已提交（写入完成）、已接受（Agent 自己产生的证据，如带 `commandId` 的回显）、完成（回合结束）。输出通过 `host.transcript.ingest` 推给核心，回合的起止用 `turns` 边表达。
4. `interrupt`：没有它，核心拒绝停止这个 Agent 的会话。

核心保存的是 commandId、排队、投递记录、journal 和会话归属，所以插件不会拿到 store、路由或终端服务。不需要改核心枚举、Web 选择器或 Mac 的显示代码：客户端从 `GET /api/backends` 取名称，声明 `X-Riffet-Features: plugin-agents` 的客户端才会收到带插件 Agent ID 的会话（Web、macOS、iOS 与 Android 目前均已声明 `plugin-agents`，未声明的旧客户端看到的与以前一样）。需要终端、审批、历史导入的 Agent 要实现更多可选成员，见 PLUGIN_ARCHITECTURE.md「Agent 协议」。


## 开发、配置与 SDK

日常开发使用 `riffet plugin dev [目录]`，分发使用 `riffet plugin pack [目录]`。集合根目录不持有脚本、依赖或产物，每个插件自己的 `dist/` 承接构建目录和归档。

- 纯资源插件（如 `appearance-paper`）只需 manifest、资源和许可文件；不需要 package.json、锁文件、SDK、TypeScript 或测试配置。
- 代码插件使用 `index.ts` 作为默认服务端源码、`web/index.ts` 作为默认 Web 源码，也可提供 JS 或 manifest 已指向的现成模块。构建使用 Riffet 自带的 esbuild；运行依赖打入入口，SDK 与编译工具放在 devDependencies。
- 只收集运行入口、资源、声明引用的图标/外观文件和许可证；不会把测试、vendor、node_modules 和构建配置塞进运行包。打包不执行插件生命周期脚本。
- TRAE 这类额外入口在 package.json 中声明一次，`dev` 与 `pack` 共用：

```json
{
  "riffetPlugin": {
    "build": { "entries": { "route-daemon": "route-daemon.ts" } }
  }
}
```

额外入口输出到 `entries.server` 同一目录并使用相同扩展名。`--entry 名称=源码` 可用于临时覆盖；代码检查和测试仍可单独执行，无需作为每次打包的手动前置步骤。

`dev` 首次成功构建后，通过带认证与 CSRF 的本机接口注册构建目录，后续成功构建自动重载。服务停止时取得状态目录锁，只持久登记目录；后续构建会重新探测服务是否已启动。开发关联保存在 `<stateDir>/plugins.json`，退出监听仍保留，下次服务启动可继续加载；`riffet plugin unlink <id>` 解除关联并保留设置和数据。操作非默认服务时给 `dev` / `unlink` 加 `--state-dir <目录>`。同 ID 内置、已安装或其他目录的开发包会报冲突，先解除原关联或卸载已安装版本。开发包保持原启用策略，恢复模式仍能暂停它。

源码编译失败保留上次构建和正在使用的模块。重载成功时宿主以内容快照导入新代码及依赖，避免 Node 缓存复用旧实现。首次构建或关联失败退出，监听过程中的错误会报告并继续等待修改。

固定版本 `@riffet/plugin-api` 提供编译后的 ESM、类型、manifest Schema 和兼容的 `riffet-plugin` CLI。后者的 pack 使用同一实现，dev 默认委托 Riffet；独立 `riffet-plugin check [目录]` 校验已有构建目录，默认是 `dist/package`。加 `--source` 时先构建源码。独立 `build` 和 `dev --build-only` 可用于调试。`scripts/pack-plugin.ts` 只是源码仓库兼容包装，不是独立插件的前置依赖。

宿主仓库的 `pnpm build:plugin-sdk -- --out <目录>` 生成 contracts、服务端 SDK 和 Web SDK 的归档。稳定接口使用包根；Agent 协议在 `@riffet/plugin-api/experimental/agent`，与核心共用的工具包在 `@riffet/plugin-api/kit`（供内部使用，不承诺兼容）。编辑器 Schema 为 `@riffet/plugin-api/riffet-plugin.schema.json`；未安装 SDK 的纯资源包可省略 `$schema`。运行时校验、打包校验和 Schema 共用公共定义，命名空间等关联规则在同一校验器中补充。

## 按需激活、诊断与执行位置

懒插件启用后先进入 idle，读取目录不运行入口或探测。首次模型目录/模型调用、命令/登录操作、项目任务发现或视图挂载触发对应事件；依赖先激活，同一插件并发触发只启动一次。停用和恢复模式仍拒绝触发。缺省 `activation` 的既有包维持启动行为。运行中升级立即验证新版本；空闲升级第一次使用失败时，宿主从持久安装记录恢复最近成功激活的版本及升级前数据。

描述符的 `execution` 给出服务端位置、实际执行模式与服务平台；连接的服务地址由现有客户端连接上下文显示。外部视图通过 `host.info` 协商当前客户端的 Web API、桥版本、renderer 和方法，客户端自己验证 `hostApi.web`。`projects.list`、`sessions.list` 和 `sessions.runs` 限当前项目并分页；单请求可以取消，数据变动发送不含正文的失效事件，视图再按自身授权读取。

```sh
riffet plugin logs acme.example-provider --limit 100
riffet plugin diagnostics acme.example-provider
riffet plugin reload acme.example-provider
```

日志位于宿主状态目录的 `plugin-logs/`，按 ID、版本和激活代次记录阶段、耗时与失败，提供 `GET /api/integrations/:id/logs`；读取不会激活插件，停止服务后 CLI 仍可读取。每个插件最多保留两份约 128 KiB 文件，查询最多 256 条；已知配置密钥与常见认证字段脱敏。插件可通过 `host.logger` 写有限日志，隔离进程的 stderr 也归属到对应插件，插件无权读取其他插件日志。

## 页面导入与卸载

页面导入默认走隔离安装。包声明 `requiresTrustedHost: true`，或旧包保留官方命名空间、历史模型源 ID、声明了 Agent 或分享发布器时，服务返回 `PLUGIN_TRUST_REQUIRED` 及包 ID、版本、能力和本次请求是否允许信任安装；Web/Mac 显示默认未勾选的“信任此插件”，确认后重新上传。可信选择属于版本安装记录，manifest、vendor 或 `trusted` 自称都不能授信。未加密的非回环连接或缺少 `admin` 权限的会话不能提交可信安装。

保留历史模型源 ID 的插件若需要宿主 CLI 与命令凭据，改成命名空间 ID 后，要在 `executables` 里声明这些命令并要求 `process.exec`，才能在隔离模式运行。若此前通过 dev 建立了同 ID 开发关联，应先在插件详情的“管理”中卸载开发包，再导入正式归档。

`DELETE /api/integrations/:id?source=installed` 一次卸载该插件的全部安装版本；已有按版本 DELETE 路径保留。开发包使用 `source=development&path=<目录>`，目录来自描述符的 `developmentPath`，以区分同 ID 的不同来源和目录。省略来源但目标存在歧义时拒绝卸载。卸载先检查相关运行任务、原子保存移除记录，再停用匹配目标的作用域和依赖方；保存失败时保留运行状态，仍被引用的文件沿用延迟回收。设置、密钥、数据和备份均保留，“删除数据”仍是独立操作。损坏而被拒绝加载的安装包同样可以卸载。

详情正在编辑或运行操作时，目录更新不会被动关闭页面；插件被其他客户端移除后保留草稿，禁止对失效目标发起新的保存或管理写入，并由用户确认关闭。重复打开同一配置链接会重新定位到指定子页。管理操作以来源和开发目录精确定位，损坏或校验失败的包仍可移除；同 ID 的健康插件不受影响。
