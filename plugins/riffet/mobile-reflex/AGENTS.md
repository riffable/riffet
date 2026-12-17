---
module: plugins.mobile-reflex
verify:
  - pnpm check:plugins
  - npx vitest run plugins/riffet/mobile-reflex
---

## 职责

服务端桥接插件 `riffet.mobile-reflex`：把手机端 Reflex 规则引擎（包 id `riffet.mobile.reflex`）的 `plugin.call` 操作暴露成 `reflex_*` Agent 工具。规则匹配、限流、安全门与机主审批都在手机端；本包不实现选择器引擎。

## 入口

- `index.ts#mobileReflex`：清单与 `agentTools` 声明（组 `riffet.mobile-reflex/reflex`，前缀 `reflex_`）。
- `tools.ts#toolGroup`：六个工具的参数校验、op 映射与结果投影；`tools.ts#slimSnapshot` 把端侧节点树裁到选择器所需字段并限量。
- `bridge.ts`：经 `host.devices.invokePlugin` 调手机、结构化失败转 `isError`、附件选图与缩略图。
- `help.ts#REFLEX_HELP`：选择器/fastQuery 语法，需与 `apps/mobile/plugins/reflex/src/commonMain/kotlin/riffet/mobile/plugin/reflex/Selector.kt` 同步。

## 不变量

- 只导入 `@riffet/plugin-api`、Node 内置、npm 依赖与本包文件；不得导入 `apps/` 或其他插件包。
- 远程只能 `rules.propose` / `rules.import_gkd` 投递草稿；永远不能替机主审批或启用，结果必须保留“需手机本机确认”的提示。
- 设备必须是会话快照绑定且 `allowControl`、具备 `plugin.call`；校验在核心 `host.devices`，本包不自行放宽。
- 截图走 `host.devices` 落盘的附件路径，用 sharp 动态导入生成预览块，不在激活时加载重依赖。

## 外部行为

- 所有工具只作用于调用会话绑定且仍配对的手机；未选设备、控制关闭或缺少 `plugin.call` 时返回对应 `DEVICE_*` 错误码。
- `reflex_propose_rule` 与 `reflex_import_gkd` 的产物在端侧固定为未审批、禁用，仅机主在 Riffet App 内可启用；本插件不提供审批入口。
- `reflex_snapshot` 的图片为 ≤1024px JPEG 预览，完整节点树以精简 JSON 返回并在超量时标注截断。

## 排障

- 工具返回 `DEVICE_NOT_ALLOWED`：会话未选该手机或手机未开控制；`DEVICE_CAPABILITY_MISSING`：端侧未上报 `plugin.call`。
- 选择器不命中：先 `reflex_snapshot` 取真实 `text/desc/viewId`，再看 `reflex_help`。
