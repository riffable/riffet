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

## 外部行为

- 解析 Antigravity CLI 外部转录与检查点格式，经 `AgentLaneWriter` 交付服务端时间线。

## 排障

- 压缩或子 Agent 转录缺失：排查 `transcript.ts#AntigravityTranscriptSource` 并运行 `npx vitest run plugins/riffet/antigravity`。
