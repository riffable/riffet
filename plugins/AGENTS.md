---
module: plugins
verify:
  - pnpm check:plugins
  - npx vitest run plugins/riffet/avatars plugins/riffet/channel-feishu plugins/riffet/translate
---

## 职责

内置插件的注册清单与未单独成模块的内置插件：avatars、canvas、codex-account、trace、translate、channel-feishu；browser 在 `plugins.browser`，cursor、antigravity、grok、code-studio 各有模块文档。

## 入口

- 新增内置插件的服务端部分 → `plugins/index.ts#builtinPlugins`（数组顺序即优先级），包放在 `plugins/<vendor>/<name>/`，`index.ts` 导出带 `manifest` 与 `activate` 的 `Plugin`。
- 新增客户端视图 → `plugins/web.ts#builtinWebPlugins`，`id` 与服务端清单一致，入口是各包 web 子目录 index.ts 的默认导出。
- 新增 IM 渠道实现 → `plugins/riffet/channel-feishu/index.ts#channelFeishu` 是参考；平台长连接在 `plugins/riffet/channel-feishu/connection.ts`，卡片在 `plugins/riffet/channel-feishu/cards.ts`，提供方在 `plugins/riffet/channel-feishu/provider.ts#feishuProvider`。
- 新增消息菜单命令 → `plugins/riffet/translate/index.ts#translate`；译文生成在 `plugins/riffet/translate/translator.ts`。
- 新增头像风格 → `plugins/riffet/avatars/index.ts#avatars`，绘制在 `plugins/riffet/avatars/seal.ts`。
- 新增只有视图的插件 → `plugins/riffet/canvas/index.ts#canvas`、`plugins/riffet/trace/index.ts#trace`，绘制代码在各自包的 web 子目录。

## 不变量

- 核心只经 `apps/server/src/plugins/registry.ts` 读 `plugins/index.ts`，只经 `apps/web/src/plugins/registry.ts` 读 `plugins/web.ts`；其他位置不得导入（`pnpm check:plugins`）。
- 服务端文件只导入 `@riffet/plugin-api`、`@contracts`、Node 内置模块、npm 依赖和本包文件，不导入 `apps/` 或同厂商的其他包；web 子目录只导入 `@riffet/plugin-web`、`@contracts`、npm 依赖和本包文件，不用 Node 与服务端模块。
- 重依赖在 `activate` 里动态导入（如 `plugins/riffet/channel-feishu/index.ts#channelFeishu` 的 provider），关闭插件时不付出加载成本；视图同理放在 `plugins/web.ts` 的动态导入之后。
- 状态所有者是核心：账号、绑定与会话归渠道层，模型选择归辅助模型设置，已保存的头像在关闭插件后保留。插件只持有 `activate` 返回对象的生命周期，释放放在 `dispose`（如 `plugins/riffet/translate/index.ts#translate`）。
- 声明 ID 带插件 ID 前缀（`riffet.<name>/<part>`）；同一个 ID 在服务端清单、web 子目录与 macOS 原生实现里必须一致。
- `trace` 只读核心的 `/api/sessions/:id/trace`，不存原始 HTTP，且只面向 Web（`clients: ['web']`）；`canvas` 的布局同时被 `apps/macos/scripts/canvas-layout/` 引用，改 `plugins/riffet/canvas/web/flow.ts` 要核对 Mac 画布。

## 外部行为

- `channel-feishu` 依赖飞书/Lark 开放平台的长连接事件、卡片与消息接口（`plugins/riffet/channel-feishu/openapi.ts`）；平台字段变化先在 `plugins/riffet/channel-feishu/normalize.test.ts` 补样例。
- `channel-feishu` 读回消息时（`plugins/riffet/channel-feishu/read.ts`）：合并转发的子消息（嵌套的转发也在内）只随 `GET /messages/{转发 id}` 铺平返回、不能单独读，其中的文件只能用最外层转发的 id 下载；卡片要带 `card_msg_content_type=user_card_content` 才是原样内容；话题按 `container_id_type=thread` 读，不支持时间范围。
- `channel-feishu` 的卡片（JSON 2.0，`plugins/riffet/channel-feishu/markdown.ts`）：图片元素只认预设尺寸，自定义的 `"宽px 高px"` 会被静默丢掉，`stretch` 直接报错，不写尺寸时铺满宽度；Markdown 里的 `![](image_key)` 也铺满宽度。`**负担。**后面` 这类加粗紧贴中文标点时不显示为加粗；列表后紧跟的段落会被并进最后一项。
- 飞书终态卡片降级后仍发送失败时，插件在原话题回复纯文本。审核拦截后只发固定说明和状态。纯文本也发送失败时由宿主保留卡片状态以便恢复。结果未确认时，部分答复保留在首卡，迟到的结果可编辑原卡。
- 飞书回合和交互卡片的 @ 只用结构化的 `open_id`。首次交互卡或答复末卡页脚显示 @。正文只在成功答复中按原始 Markdown 查找 `@[姓名](mention:引用)`，与本轮候选人逐项核对，跨卡片和页脚去重。纯文本降级使用消息的 `user_id` 标签。同一回合已在卡片里 @ 时，降级和恢复均不重复 @。群名与群成员姓名只用应用已有的权限读取，缺少权限时返回空值。
- `speech-output` 的音色按注册插件、提供方和音色 ID 寻址。停用注册插件时撤销其活动朗读。默认使用设备音色。只有内置插件的管理员页能选择模型、部署或授权。互联查询核对当前配对和入站授权，只能访问本机模型。播放编号和来源绑定，取消或撤权后丢弃迟到的音频。
- 只有入口与提供方确认整轮模式才共享合成会话。互联要等对端确认。整轮超时只由音频续期，空读不能延长合成期限。
- 语音输出部署时，下载条只统计模型清单中的文件，跨文件累计已接收字节。安装依赖和试合成时显示阶段与部署用时。
- `translate` 经 `host.models` 调用辅助模型，不持有密钥。
- `codex-account` 从 `host.accountUsage` 读取选中提供商的官方额度。重置卡总数以官方总数为准，明细可以只返回一部分。仅在卡片可核对时启用「使用」，保留宿主确认。读取和刷新不得触发兑换。

## 排障

- 插件没出现在列表或视图缺失：先核对 `plugins/index.ts` 与 `plugins/web.ts` 两处是否都登记，再跑 `pnpm check:plugins`。
- 飞书机器人断线或不回复：看 `plugins/riffet/channel-feishu/connection.ts` 的连接状态与 `plugins/riffet/channel-feishu/onboarding.ts` 的凭据状态。同一应用只能有一个 Riffet 实例持有长连接，第二个实例表现为丢消息；关闭插件会断开机器人但保留账号。
- 翻译卡片停在加载或失败：`plugins/riffet/translate/translator.ts` 的中止与重试路径，`npx vitest run plugins/riffet/translate`。
