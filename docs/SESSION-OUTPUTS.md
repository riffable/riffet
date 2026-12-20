# 会话产出（Session Outputs）

「产出」汇总会话记录到的文件变更。列表与详情使用同一组连续快照。中间有其它写入或先后无法确认时，详情可逐段查看。

> Mac：W 类，原生读取 Sync v3 的 `outputs` 与会话快照 Diff。iOS 和 Android 通过同一套 Kotlin 客户端读取。

## 1. 口径定义

「产出」回答的问题是：这场会话整体上最终改变了哪些文件、净增删多少行、具体改动是什么。

- 会话范围覆盖主车道和可读的子 Agent 车道。按回合查询时，返回该回合与它启动的子车道。Shell 修改依据命令期间观测到的写入。
- 生效的工具结果提供文件证据。失败命令有落盘观测时，保留文件变化与失败结果。
- 状态分类：
  - `created`：会话首次触碰前文件不存在，末次触碰后存在。
  - `modified`：前后均存在且内容发生变化。
  - `deleted`：首次触碰前存在，末次触碰后不存在。
  - `binary: true`：二进制文件，不报告虚假行数。
- 净变更按段内抵消。文件在同一段内新建后删除，或还原到该段起点时，移除该段。所有段都抵消的文件计入 `netZeroFiles`，方便客户端区分没有编辑和编辑后还原。
- 详情按段展示快照，即使会话内已提交。需要核对磁盘时可切换到当前工作区 Git 改动。

## 2. 两级口径与平滑降级

| 等级 | `accuracy` | 数据来源 | 行为 |
| --- | --- | --- | --- |
| 快照统计 | `exact` | 工具前后单文件快照，含 `WorkspaceObserver` 观测，正文存于 Journal CAS | 每段按起止快照统计。命令窗口观测另标 `observed` |
| 估算统计 | `estimated` | 旧记录、超出正文预算的结果和冷清理留下的汇总 | 缺少可还原的正文时保留统计。详情可另选当前 Git 改动 |

## 3. 服务端架构与数据流

```text
drivers (claude / codex / cursor / dsh / plugin)
  │  编辑工具前后单文件快照 + 补齐 MultiEdit / NotebookEdit / Delete / structuredPatch
  │  Shell 命令经 WorkspaceObserver (--raw -z + --numstat -z)
  ▼
kit (backends/shared/file-snapshots.ts, workspace-observer.ts)
  │  正文写入 journal CAS session_blobs（SHA-256 去重、Zstd、>=128KB Tier-2 外置）
  │  轻量元数据 FileSnapshotRecord 附在 tool_call_update.data.fileSnapshots 入 journal
  ▼
kernel-fact (journal.db + session_blobs)
  ▼
kernel-engine (timeline/outputs.ts, timeline/fold.ts, timeline/tables.ts, timeline/service.ts)
  │  LaneFold.write 在 fitRow 截断前提取未截断变更写入 derived.db.timeline_row_outputs
  │  递归汇总子 Agent 产出（冷清理时随 timeline_heads.summary 持久化）
  │  按项目 root 统一规范化路径，按连续段合并净变更
  │  显式查询可通过 riffet-changes 计算快照的行数
  ▼
surfaces (Sync v3 hello.outputs + outputs 帧；GET /api/v3/sessions/:id/outputs/diff)
  ▼
Web / Mac / Mobile 客户端（O(1) 渲染，不再扫时间线跑 LCS）
```

### 3.1 单文件快照与分段防串味（`backends/shared/file-snapshots.ts`）

- 内存按 `(sessionId, canonicalPath)` 维护 `{ lastPostHash: string | null | undefined }` 与该会话已消耗的快照字节计数。
- 工具前（`captureBefore`）：读取目标路径（异步 `fs/promises`），超过 `OUTPUT_BUDGET.snapshotMaxFileBytes` 不读全文。若 `preHash === lastPostHash`，直接复用哈希、零重复落盘；否则写入 `session_blobs`。
- 工具后（`captureAfter`）：读取最新文件算 `postHash`（被删为 `null`），落 `session_blobs`；若被拒绝或失败（非 `observed`），丢弃未生效的待决快照。
- 同一路径只在先后可确认、两端哈希已知且相等时延伸当前段。确定不存在用 `null` 表示。未知快照会截断连续段。
- Agent 增加一行，用户增加一行，Agent 再增加一行。列表显示 +2，详情给出两段各 +1。用户的一行只出现在第二段的上下文。
- 不同段可以恰好回到同一份内容。每个有实际差异的段都保留。

### 3.2 `WorkspaceObserver` 解耦统计与 Patch

- `diff-tree -r -z --raw --no-renames` 与 `--numstat -z`（NUL 分隔）替代正则切 `diff --git` header：
  - 彻底修复含非 ASCII / 特殊字符引号转义路径被跳过的问题；
  - 保留二进制文件（`-\t-\tpath`）、删除文件（`D`）与超 64KB 文件的精确状态和行数；
  - 从 `--raw` 的 `A`/`M`/`D` 直接得到 `status`，不再靠 `!oldText` 猜测新建；
  - 从 shadow repo 读取变更文件的前后 OID 内容（受 `OUTPUT_BUDGET` 限制）生成 `FileSnapshotRecord`，不再把大段 patch 文本重复灌入日志。

### 3.3 各后端补齐

- Claude：补齐 `MultiEdit`（遍历 `edits[]`）、`NotebookEdit`（`notebook_path` + `new_source`）；结果映射读取 `toolUseResult.structuredPatch` 与 `toolUseResult.type`（区分 `create` 与 `update` 覆写）；编辑工具 `PreToolUse` / `PostToolUse` 接入 `SessionFileSnapshots`。
- Codex：`changeHunks` 携带显式 `status`（`created`/`modified`/`deleted`），消除多 hunk 纯插入误判新建；`commandExecution` 透传 `WorkspaceObserver` 生成的 `fileSnapshots`。
- Cursor：补齐 `Delete` 工具 diff 块；结果超 `FILE_LIMIT` 且含 `diffString` 时解析 unified diff，避免降级成纯文本丢失信息；根据 `beforeFullFileContent` 是否为 `undefined` 精确区分新建与修改。

### 3.4 Sync v3 与 HTTP 契约

- `SyncFrame`:
  - `hello` 新增可选字段 `outputs?: SessionOutputsSummary`（主车道下发）。
  - 新增控制帧 `{ type: 'outputs'; outputs: SessionOutputsSummary }`，仅在产出集合或计数真实变化时推送。
- `GET /api/v3/sessions/:id/outputs` 可用 `lane` 与大纲的 `turn` 键限定范围。指定回合时返回对应的 `scope`。Web 会话侧栏允许先选回合再选文件，即使两轮修改互相抵消也能单独查看。
- `GET /api/v3/sessions/:id/outputs/diff?path=<规范路径>` 接受同样的范围参数。多段返回 `segments`。每段保留状态、行数、可读的起止正文和命令观测来源。
- `incomplete` 表示返回内容有缺口。缺少可读快照时返回 404（`OUTPUT_SNAPSHOT_UNAVAILABLE`）。
- 旧客户端继续使用顶层 `before` 和 `after`。顶层 `externalEdits` 表明这些端点之间隔着多段或证据缺口。

### 3.5 看板交付

`task_submit` 和时间线从相同的生效工具结果取证。看板按来源项目和工作树分组，并保留命令结果。每次提交固定 Journal 车道的代次和序号，范围从上一次提交的下一个位置开始。旧任务缺少游标或日志重建时，界面收到证据缺口。

正文可读取时，Changes 按交付事件保存版本引用。提交先写入 `pending`，随后保存版本或标记缺少的内容，再启动核验。核验可通过 `changes_list` 与 `changes_diff` 读到分配给自己的版本，来源会话删除或交付被替换时访问失效。

## 4. 性能与资源预算

所有上限集中定义在 `packages/contracts/src/budgets.ts#OUTPUT_BUDGET`（并通过 `pnpm gen:budgets` 同步到各端）：

| 项 | 取值 | 说明 |
| --- | --- | --- |
| `snapshotMaxFileBytes` | 2 MiB | 单文件超过此大小不存全文 blob，仅记状态与行数统计 |
| `sessionSnapshotTotalBytes` | 32 MiB（`lite`: 8 MiB） | 单会话快照 blob 总配额，超限后停存新全文但继续保留统计 |
| `maxOutputs` | 500 | Sync v3 下发产出条数上限，超出携带 `total` |
| `diffCacheEntries` | 256（`lite`: 64） | 服务端 `(preHash, postHash)` 净行数 LRU 缓存 |
| `maxObservedFiles` | 200 | 单条 Shell 命令观测文件上限 |

**生命周期与回收**：
- 快照正文复用 `journal` 的 `session_blobs`：删除会话时随 `journal.deleteSession` 自动清理；在线备份受 `holdBlobGc()` 保护。
- `timeline_row_outputs` 存放在 `derived.db`，随行删除、重建和冷清理同步清理；子 Agent 车道冷清理时将汇总后的产出持久化进 `timeline_heads.summary.changes`。
- 客户端不再对全窗口时间线逐行跑 LCS，右侧栏渲染成本降为 O(1)。

**多会话共享工作区防串台**：
- `WorkspaceObserver` 通过 `beginEdit(path, key)` / `endEdit(path, key)` 追踪进行中的编辑工具区间（含完成后的 500ms 投递余量与 5 分钟超时回收），Claude、Codex、Cursor 分别在编辑开始与结束时配对调用；即使并行编辑工具早于并发 Shell 启动、晚于并发 Shell 结束，Shell 窗口也不会抢走该文件。
- 以失败状态结束的命令（`PostToolUseFailure` / `postToolUseFailure` / 非零退出 `commandExecution`）取消「单窗口无条件全收」，仅归属命令行中明确匹配路径、文件名或父目录的变更，避免 `SyntaxError` 等失败命令吸收隔壁会话的改动。
- Web 与 Mac 端在「产出」分组标题旁提供信息图标提示，明确说明口径包含编辑工具与命令观测，同工作区并行改动可能影响准确度，完整变更请看工作区 Git。

## 5. 多服务器

按 [多服务器适配规范](guide/multi-server.md) §2 清单逐项确认：

1. 归类：A 类（工作对象），依附于单个会话存在。
2. A 类路由与展示：产出数据随会话所在的 Sync v3 流返回，不跨服务器合并；点击拉取 Diff 发往该会话所在的服务器。对端离线时按会话离线状态展示最后缓存或离线提示。
3. 链接策略表：新路由 `GET /api/v3/sessions/:id/outputs/diff` 落在 `/api/v3/sessions` 前缀下，继承 `apps/server/src/links/policy.ts` 的 `serve` 与 `apps/server/src/access/capabilities.ts` 的 `read`。
4. 客户端请求层：Web 经 `api.sessionOutputDiff(sessionId, path)`（走 `server-routing.ts` 按 `sessionId` 选服务器），不在业务代码里直拼 `/api/`。
5. 对象标识：复用会话的全局唯一 UUID，无服务器内递增编号。
6. 插件扩展点：不新增扩展点；复用现有 `host.workspaceChanges`（`object` 作用域）。
7. 助理与 Riffet MCP：不新增工具；个人助理页按既有规则隐藏产出区。
8. 入口缓存：入口服务器不持久保存对端产出副本；Web 客户端仅在当前打开会话的内存状态中持有最多 `OUTPUT_BUDGET.maxOutputs` 条，切换或关闭会话时释放。
9. 提醒：不适用（不发通知）。
10. 旧版本对端兼容：`hello.outputs` 与 `outputs` 帧均为可选；对端为旧版本时不带该字段，客户端平滑回退到本地计算，点开 Diff 回退到项目 Git Diff。
11. 对端控制权：只读会话产出，不触碰任何配置、令牌或链接管理，无越权风险。

## 6. 工作树交付

会话记录说明哪些编辑已观测到。独立工作树的固定交付另行覆盖创建提交到交付文件树的净变化，见 [Riffet Changes](RIFFET-CHANGES.md)。
