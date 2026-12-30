---
module: server.workspace
verify:
  - npx vitest run apps/server/src/workspace
---

## 职责

项目目录内文件操作（列目录、预览、搜索、下载、编辑、增删改名、附件、代码跳转与目录选择器），行为见 `docs/guide/workspace.md`。

## 入口

- `index.ts#WorkspaceService`：对外文件操作入口。
- `scope.ts#resolveReadablePath`（唯一读边界）、`write.ts#FileWrites` 与 `write.ts#resolveWritablePath`（唯一写边界）。
- `file-index.ts#FileIndex`（git/ripgrep 文件清单）、`code-nav.ts#CodeNav`（基于搜索的定义与引用）、`download.ts#zipStream`（打包）。
- `index-bin.ts`（二进制解析与探测）、`index-client.ts`（Unix socket RPC 客户端）、`index-engine.ts#WorkspaceIndexEngine`（原生 `riffet-index` 引擎封装与自动回退）。
- `symbols/indexes.ts#SymbolIndexes`（遗留 Kotlin/Java 与 Android 资源索引，`symbols/pool.ts#WorkerPool` 管 `symbols/parse-worker.mjs` 子进程，`symbols/store.ts#SymbolStore` 仅主线程建表查询）。

## 不变量

- 所有读写必经 `scope.ts#resolveReadablePath` 与 `write.ts#resolveWritablePath`（禁直调 `readFile`/`writeFile`/`rename`/`rm`）；写边界拒项目根、`.git`（不分大小写、去 Windows 尾点/空格，对写名与真实路径各判一次）、状态目录与凭证目录。
- 保存必比对 `expectedHash`（sha256），写/移/删/撤共用项目锁 `write.ts#FileWrites.locked`；`FilePreview.editable` 须与 `save` 一致；删除先落槽位记录再移文件（防 `write.ts#FileWrites.prune` 并发误删）；写后调 `noteWrite`（接 `apps/server/src/backends/shared/workspace-observer.ts#noteEdit`）。
- `allowOutsideRead` 放行项目外常规文件和单层目录（`scope.ts#resolveExternalPath`），交互式读取与列目录不做敏感路径黑名单拦截；未开 `allowOutsideRead` 时生成图片仍走 `generatedImageHomes`。多文件 HTML 站点预览（`index.ts#siteFile` 无 `only`）、工作台写边界（`write.ts#resolveWritablePath`）、交付清单与任务根校验继续经 `scope.ts#isSecretPath`。
- 成员项目根（`scope.ts#memberProjectRoot`）与托管 worktree 根（`scope.ts#worktreeProjectRoot` / `stateProjectRoot`）在多文件 `siteFile` 沙箱内按项目判定；托管 worktree 根内可读写，`.git` 与软链逃逸仍拒。
- `~/` 先经 `scope.ts#expandHomePath` 展开；图片 MIME 看字节（`index.ts#previewImageMimeType`），读文件带上限并复核（`index.ts#readFileBounded`）；附件 base64 校验必须线性防 V8 正则栈溢出。
- 打包在 git 区只含 git 可见文件，非 git 跳软链与 `node_modules`，超限报错（`download.ts#gitArchiveEntries`）；取消选择器靠退出码/哨兵不解 stderr（`index.ts#pickerCancelled`）；插件 `host.code` 只经 `WorkspaceService` 符号接口。
- 原生工作区索引落盘于 `<stateDir>/workspace-index/`（按 `WORKSPACE_INDEX_BUDGET` 治理，共享 `git-<common>/` 与独立 `wt-<root>/`），优先承接路径、全文 Trigram 与 8 语言符号/大纲；设为 `RIFFET_INDEX_BACKEND=legacy` 或无可用二进制时回退至 `FileIndex` + `SymbolIndexes`。
- 写后除 `noteWrite` 外同步经 `index-engine.ts#WorkspaceIndexEngine.notifyDirty` 刷新增量覆盖层；Linux `GitService` 经 `index-engine.ts#WorkspaceIndexEngine.subscribeChanges`（对外经 `index.ts#WorkspaceService.subscribeChanges`）订阅统一变更流。
- 遗留代码索引库在 `<stateDir>/code-index/`，仅由 `SymbolIndexes` 按 `CODE_INDEX_BUDGET` 开关；worker 仅在建库/大纲时存在且独占写入，声明与 `size`/`mtime` 同事务落库。
- 倒排 `postings` 只增不减、`rebuild` 清空并标 `files.unread`（超 `fileBytes`/含 NUL/worker 死亦未读）；含 `$` 词连同拆段记录；变动核对只用 `git diff-files`/`git diff-index --cached` + `GIT_OPTIONAL_LOCKS=0`；`symbols/store.ts#wordHash` 与 worker 保持一致，改结构升 `SCHEMA_VERSION`。

## 外部行为

- `recording.ts` 按项目范围和活跃程度分配文件历史记录。项目归档时停止，恢复时沿用排除设置。嵌套项目的范围改变时要同时更新父项目的采集范围。

- 文件历史直接订阅 Index 的变更区间。用 `index-engine.ts#WorkspaceIndexEngine` 握手即可启动宿主，订阅不占搜索缓存。历史符号只解析指定版本的正文。

- 项目成员的 memory 和 files 目录只在文件路由核对项目绑定后按项目外设置只读放行。经服务器链接不授予成员访问权。

- 普通文件分块写入由 `attachment-uploads.ts#AttachmentUploads` 管理。大文件只通过 `readAttachmentMetadata` 取得已校验路径，下载按范围读取，交付给 CLI 时复制到带原文件名的路径。`readAttachment` 只给需要完整字节的操作，保留 24 MiB 上限。

- PDF 留 `render.kind=pdf` 走原文件地址；音视频经单文件 file-site 走单段 `Range`（`apps/server/src/routes/workspace.ts#sendFile`），不进内存；macOS 用 osascript 唤 Finder，其余退内置浏览（`index.ts#directoryPickerCommand`）。
- 文件清单随 git index mtime 重读，未跟踪按 `UNTRACKED_TTL_MS`（20 s）用 `git status -unormal` 后台刷新（新目录 > 200 退 `ls-files -o`）；`file-index.ts#candidates` 与 `rankPaths` 约 8 ms 分片让出事件循环。
- 内容搜索 `GET /api/projects/:id/search`（`file-index.ts#ripgrepSearch`、`search-options.ts`）：`detail=1` 返 `more`/`incomplete`；`include` 用 ripgrep `--type-add`（含 `/` 逐条过滤，禁 `-g` 盖 `.gitignore`），`exclude` 用 `-g '!…'`；无效正则返 400 `INVALID_QUERY`。
- 单标识符整词搜且 `include` 限 Kotlin/Java 时经 `index.ts#narrowedSearch` 走倒排分批（500/批），否则全仓；大仓库预算常量见 `index.ts`、`download.ts`、`code-nav.ts` 顶部。
- 跳到定义时，`code-nav.ts` 经 `definition_lines` 一次读取候选文件里含名称的行或索引指定行。语言规则、列号和排序共用 `matcher`。旧宿主或结果超限时回到逐文件核对。
- 查引用（`code-nav.ts#indexedWordScan`）时，当前文件由 Node 先读。原生索引经 `word_files` 的 `references` 参数按距离扫描候选，`$` 视作标识符的一部分，列号与行长按 UTF-16 计。旧宿主返回候选路径时由 Node 读取。索引未就绪或候选过多时继续用原有搜索。
- JVM 旧索引的引用与定义第 4a 步（`code-nav.ts#findDefinitions`）在索引完整且取到 `symbols/indexes.ts#SymbolIndexes.changedSince` 时用倒排并直读变动文件，取不到或超 `CODE_INDEX_BUDGET.referenceFiles`/短词/关键字时退 ripgrep。
- Android `res/<目录>/<文件>` 入 `resources` 表，定义查 `R.<类型>.`（`android.R.` 返空）或 `@`/`?attr/` 先查表、默认目录优先；建库/核对只由 `SymbolIndexes.watch` 触发（查询禁触发），超时或撤销即杀 worker；wasm 与 worker 由 `scripts/build.ts` 复制进 dist。

## 排障

- 409 `FILE_CHANGED`：确认 `hash` 来自整份预览，排查外部格式化或监听编译持续改写。
- 403 `PATH_DENIED` / `FILE_NOT_FOUND`：写操作与多文件 `siteFile` 查 `scope.ts#isSecretPath` 与 `.git` 判定；交互式读操作查 `allowOutsideRead`、`generatedImageHomes` 与托管 worktree（`WorkspaceService.worktreeFile`，只读，编辑需子项目 ID）。
- 搜索缺文件：看 `file-index.ts#FileIndex` git index 或未跟踪刷新窗口；任务工作区不可用查 `scope.ts#projectRoot` → `apps/server/src/task-workspace-identity.ts#assertTaskWorkspaceAvailable`；ZIP 缺文件对照 `git ls-files` 与 `.gitignore`。
- 符号搜索常空：查 `GET /api/projects/:id/code/index`（`building` 仅返进度；`failed` 常见无 git/ripgrep 或 dist 缺 worker/wasm）。
