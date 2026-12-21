---
module: server.backends.dsh
recordings: fixtures
verify:
  - npx vitest run apps/server/src/backends/dsh
---

## 职责

DeepSeek Harness（`dsh`）后端：驱动 DSH CLI、把它落盘的会话日志投影成 Riffet 时间线，并处理审批、取消、后台任务与子代理。

## 入口

- `index.ts`：后端适配器与档案、能力声明。
- `runtime.ts#DshProfileRuntime`：进程、RPC、审批与回合协调。
- `journal-source.ts#DshTranscriptSource`：读取 DSH 持久化会话日志并入 journal。
- `events.ts#projectDshEvent`：单条记录到工作台事件的纯投影。
- `log-store.ts`：DSH 自身 JSONL 持久化读取器的挂载与降级。
- `recordings.test.ts`：`fixtures/journal/` 录制经事件投影与 journal 驱动双路回放。

## 不变量

- 存储日志是唯一读源；记录按 `seq` 顺序投影，`seq` 即事件窗口编号，不就地改写历史。
- 回合结局只由 `turn/end` 的 `reason.kind` 推出：`completed`/`max-tokens` 完成，`error`/`blocked` 失败，`aborted` 取消，其余按中断处理。
- `subagent` 调用的结果文本里的子会话 id 才建立子 lane；形如 `started subagent <id>`，一次性 job 与失败结果不链接。
- 只有超过宽限期仍存活的 `job/registered` 才投影为后台任务，普通命令不占后台卡片。

## 外部行为

- 录制位于 `fixtures/journal/<cliVersion>/<scenario>.json`，每个文件含一个或多个脱敏会话及其 `records`；覆盖 answer、tool-command、subagent、error、interrupt。
- 新建或继续会话报后端不可用时，检查 DSH 安装与 `DSH_CLI` 可执行路径；协议字段以 `DSH_CLI_VERSIONS` 标注的已验证版本为准。
- 侧边讨论与主会话共用同一套记录投影，讨论进程不写主 lane。

## 排障

- 历史缺失先看 `log-store.ts` 能否挂载 DSH 自带的 persistence 包；zstd 与明文 JSONL 按会话目录嗅探。
- 投影不符时先用 `recordings.test.ts` 回放最小录制，再按 `events.ts` 的记录形状对照真实日志；新增记录形状须补对应 fixture。
- 隐私：fixture 不得含真实主机路径、邮箱、用户名或内部地址，统一用 `/workspace/project` 与合成 id。
