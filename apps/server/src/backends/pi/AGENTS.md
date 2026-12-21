---
module: server.backends.pi
recordings: fixtures
verify:
  - npx vitest run apps/server/src/backends/pi
---

## 职责

Pi CLI 后端：经桥接扩展驱动 Pi，读取它追加式的会话树文件，把活动分支投影成 Riffet 时间线，并处理多轮、分叉回退与中断。

## 入口

- `index.ts`：后端适配器、档案与 `PI_CLI_VERSIONS`。
- `runtime.ts`、`runtime-launch.ts`：进程启动、桥接与回合协调。
- `history.ts#parsePiTranscript`：把 JSONL 会话文件解析成条目树并归约活动分支。
- `projection.ts#projectPiChain`：活动分支到工作台事件的纯投影。
- `transcript.ts#PiTranscriptSource`：增量读取、分叉重建与 journal 写入。
- `recordings.test.ts`：`fixtures/session/` 录制经解析投影与 transcript 源双路回放。

## 不变量

- 会话文件是一棵以 `parentId` 连接的追加树；只有根到叶子的活动分支进入时间线，回退改接后旧分支按墓碑处理。
- 只有 LF 结尾的行算已提交；解析器先丢弃最后一行，半行追加不会产生条目。
- 回合结局由最后一条 assistant 消息的 `stopReason` 推出：`stop`/`length` 完成，`error` 失败，`aborted` 取消，`toolUse` 等进行中状态在冷读时才推断为中断。
- 原生 id 按条目与块索引稳定生成（如 `msg:<entryId>:<index>`、`tool:<callId>`），重放不得改变。

## 外部行为

- 录制位于 `fixtures/session/<cliVersion>/<scenario>.jsonl`，覆盖 answer、tool、multi-turn、interrupt；文件必须以换行结尾。
- 主 CLI 经终端启动并由终端层注入 `RIFFET_SESSION_ID`；侧边讨论等直接子进程在插件环境构建处显式带上该变量。
- Pi 版本能力以 `PI_CLI_VERSIONS` 的已验证区间为准，未验证版本不按画面猜测。

## 排障

- 分叉或回退后时间线不符，先用 `recordings.test.ts` 回放最小树，再核对 `history.ts` 的分支归约。
- 半行或超大工具结果导致缺条时，检查换行边界与 `transcript.ts` 的字节游标、预算截断。
- fixture 一律脱敏，路径用 `/workspace/project`，不得出现真实主机目录或账号信息。
