---
module: plugins.antigravity
verify:
  - pnpm check:plugins
  - npx vitest run plugins/riffet/antigravity
---

## 职责

Riffet 官方 Antigravity Agent 后端插件：接入 Antigravity CLI 运行时与转录流解析。

## 入口

- `transcript.ts#AntigravityTranscriptSource`：转录解析、subagent 关联与 checkpoint compaction 读取。

## 不变量

- 只依赖 `@riffet/plugin-api` 公开契约，不反向导入 `apps/server`。
- 处理 `CHAINED` / `EARLY_CONTINUE` 与 subagent 关联变更时，必须补脱敏回归夹具，避免破坏历史回填与压缩恢复。
- 提交输入后补按回车，只在原生证据（实时轨迹多出用户步骤或离开空闲、状态行报告忙碌或待确认）都显示 agy 还没收下、且最后一条边框线下没有编号选项（`send.ts#choiceOpen`）时才按；画面上「输入框还留着这条」不够（`send.ts#inputTaken`）。agy 收下输入后会把这条回显在两条边框线之间，读起来像输入框里还有；模型回得快时，工具确认在第一次回车后约 180 ms 弹在下面，原生状态比画面晚到 200 ms 以上，补按的回车会选中「1. Yes」（1.5.22、1.5.23）。

## 外部行为

- 解析 Antigravity CLI 外部转录与检查点格式，经 `AgentLaneWriter` 交付服务端时间线。
- 成员用独立的配置目录时，从用户自己的目录复制 agy 缓存里的引导完成记录，免得 agy 停在首次引导页。只在 1.5.18 起、已验证范围内的版本复制（`config.ts#ONBOARDING_CACHE_RANGE`）；原先只认 1.5.18 一个版本，agy 升级后成员会话都停在引导页。

## 排障

- 压缩或子 Agent 转录缺失：排查 `transcript.ts#AntigravityTranscriptSource` 并运行 `npx vitest run plugins/riffet/antigravity`。
