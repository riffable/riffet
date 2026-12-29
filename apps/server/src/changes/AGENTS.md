---
module: server.changes
verify:
  - npx vitest run apps/server/src/changes
  - pnpm check:layers
---

## 职责

连接本机 Rust 版本库，读取固定版本，准备撤销预览。版本、目录和引用由同一个宿主写入。项目、工作流、看板分别管理自己的读取权限和保留期。

## 入口

- `client.ts#ChangesClient` 保存和读取版本。跨进程重试先按请求 ID 查回执。
- `undo.ts#planUndo` 从固定版本重新计算结果。写入前还要经过项目写锁、Git 状态与当前文件校验。
- `symbols.ts#changedSymbols` 只把历史正文交给 Index 解析。

## 不变量

- 通过来源对象核对工作区与版本。任务和工作流返回正文前复核来源、当前尝试与核验会话。
- 文件缺失、采集缺口和空文件分别处理。稀疏交付只在共同起点可核实时允许跨工作树比较。
- Index 的事件仅用于唤醒。连续性由代次、序号和重放区间判断。

## 外部行为

看板和工作流用 `client.ts#hasChangeEvidence` 判断版本读取。超出文件范围的空页不计入，只有已知没有文件的交付可用空清单确认。

按回合和任务撤销时只取明确生效的连续编辑，整组先复核再写。中断后按原项目的检查点和已写入摘要恢复，保留后续用户修改。来源见 `../routes/changes-sources.ts#undoCandidates`。

路径筛选只缩小版本列表。`headId` 始终指向项目最新版本，撤销预演用它保留之后的编辑。

自动记录由 `../workspace/recording.ts` 按服务器设置分配，默认为关闭。停用后保留已保存的版本。观察到用户在另一处修改时，撤销只应用预演过的反向改动。

## 排障

- `command.ts` 单次调用 Changes 采集命令和检查点，独立于文件历史。旧宿主的命令快照和检查点暂存区仍经 `git-blobs.ts` 按完整对象 ID 读取。

用 `riffet doctor` 查看安装状态。原生联调前先运行 `pnpm build:changes` 和 `pnpm build:index`，再运行本模块验证。资源限制、备份和平台差异见 [Riffet Changes](../../../../docs/RIFFET-CHANGES.md)。
