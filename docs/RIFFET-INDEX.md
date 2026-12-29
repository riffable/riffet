# `riffet-index`：工作区搜索与增量索引架构方案

日期：2026-12-14。状态：P0–P4 核心能力已落地验证（本机 Linux x64 实测数据见 §7，四平台静态构建 CI `.github/workflows/build-index.yml` 与 macOS 载荷脚本已就位；待 4 平台预编译产物随发布周期稳定后移除 `web-tree-sitter` 遗留回退）。承接 [工作室（Studio）](CODE-STUDIO.md)、[工作区、变更与配置](guide/workspace.md) 与 [性能与资源规范](guide/performance.md)，参照 [Riffet Mux](RIFFET-MUX.md) 与 [Riffet Process](RIFFET-PROCESS.md) 的工程门禁标准。

## 0. 目标与四项硬决策

目标是用 Riffet 自有的原生 Rust 工作区引擎 `riffet-index` 统一当前分散在 `file-index.ts`（`git` / `rg` + JS 回退）、`code-nav.ts`、`symbols/`（Tree-sitter WASM + SQLite）与各端轮询中的路径清单、模糊搜索、全文检索与增量感知能力：**消除对系统 `rg` 的硬依赖与结果语义漂移，把数十万路径和全文索引移出 Node V8 堆与事件循环，并在 50 万文件级大仓上提供毫秒级检索与跨重启新鲜度。**

| 决策项 | 定稿方案 | 依据与门禁 |
| --- | --- | --- |
| 进程与交付形态 | **独立静态单二进制 `riffet-index`（Unix Socket 9 字节二进制帧协议，按 `stateDir` 共享调度 daemon）** | 隔离 `mmap` `SIGBUS` 与未来 C 语法解析崩溃（不连坐 `riffet serve`）；退出或空闲时 100% 归还 OS 内存；跨服务重启保留热状态；npm 仅需 4 平台静态分发（无需 `.node` 的 6 平台 glibc/musl 矩阵）。临时测试目录随 `WorkspaceService.close()` 退出。 |
| 路径与模糊匹配 | **紧凑扁平字节 Arena（`Vec<u8>` + `PathEntry`）+ `ignore` 并行 `.gitignore` 遍历 + Rust 并行 `scoreName` 排序** | 50 万路径移出 Node 堆（约 30–45 MiB）；与既有 `file-index.ts#scoreName` 排序规则逐级对齐；全 MIT / Apache-2.0 / Unlicense 依赖（规避 `nucleo` 的 MPL-2.0 弱传染义务）。 |
| 全文索引与核验 | **不可变 `mmap` Trigram 分段索引（`RoaringBitmap` 倒排）+ 内存 `DeltaOverlay` + `Tombstone` 位图 + 进程内 `grep-searcher` / `regex-syntax` HIR 核验** | 通过 `regex-syntax` 从字面量与正则抽取必需字面量布尔树；修改/删除不原地改写已映射文件（写新临时文件原子 `rename` 防 `SIGBUS`），彻底消除只增不减假阳性；不可收窄或未建好时无缝退回同一套进程内并行扫描。 |
| 变更监听与新鲜度 | **分层自适应：Linux `.gitignore` 剪枝受限 `inotify`（硬上限 `maxWatchesPerWorkspace`）+ `ENOSPC`/`IN_Q_OVERFLOW` 优雅降级 + 工作台 `notify_dirty` 直推 + 持久化检查点** | 避免大仓撞 `fs.inotify.max_user_watches` 崩溃或死循环重扫；不依赖 root/`fanotify`；不引入 CC0-1.0 `notify` 主包；重启后直接复用磁盘 `base.tidx` 检查点，消除 `entry.checked` 内存丢失窗口。 |

## 1. 现状痛点与历史基线

既有实测数据（大型 Android 单体仓，38.6 万–51.6 万路径、2,249 个 Gradle 模块、34.1 万个已索引文件，见 `docs/CODE-STUDIO.md` §3）：

- **WASM 堆只增不缩**：`web-tree-sitter` 每 1 万文件涨至 ~770 MiB，迫使 4 个解析子进程每万文件回收一次（峰值合占 ~3 GB），全量建库 ~5 分钟、库 1.43 GB。
- **倒排覆盖过窄**：SQLite `postings(chunk, word, bits)` 仅覆盖 `.kt`/`.kts`/`.java` 整词标识符，不支持子串、正则与其他语言，迫使 Studio 前端做两路拆查（`plugins/riffet/code-studio/web/data.ts`）；只增不减导致编辑后假阳性持续累积。
- **新鲜度与重启断档**：未跟踪文件靠 `git status -unormal`（2–5 s）每 20 s 轮询；`SymbolIndexes.checked` 仅存内存，服务重启后所有索引收窄失效直至重新核对。
- **环境语义漂移**：无 `rg` 时 JS 遍历不遵守 `.gitignore`、截断于 2 万条目 / 64 MiB、正则语法漂移为 JS（限 200 字符）。
- **前置止血已落地**：已移除 `symbols/` 无查询方的 `imports` 表及双索引（`SCHEMA_VERSION` 8→9），为 `FileIndex.listings` 增加 LRU 上限并统一接入 `ServerCacheRegistry`，并在 `StorageInspector.maintain()` 清理 24 小时以上已删除项目的 `code-index/` 与 `workspace-index/` 孤儿缓存。

## 2. 协议、进程模型与生命周期

### 2.1 二进制帧与权限
沿用 `crates/riffet-mux/src/protocol.rs` 的 9 字节帧头：`[payloadLen: u32le][kind: u8][reqId: u32le][payload]`（`MAX_FRAME_PAYLOAD = WORKSPACE_INDEX_BUDGET.maxFrameBytes = 32 MiB`）：

- `0x01 REQ_JSON`：UTF-8 JSON 请求 `{ "op": "...", ... }`
- `0x02 RES_JSON`：UTF-8 JSON 响应 `{ "ok": true, ... }` 或 `{ "ok": false, "code": "...", "error": "..." }`
- `0x06 EVT_JSON`：服务端异步事件推送（已用于 `workspace_changed` 变更流）

寻址与鉴权：
- 监听 `<stateDir>/riffet-index.sock`；超过 100 字节时自动切至 `<tmpdir>/riffet-idx-<uid>/<sha256(stateDir)[0..16]>.sock`。
- 绑定前独占 `<socket>.lock` 文件锁，socket 权限 `0600`，每次 `accept()` 通过 `SO_PEERCRED`（Linux）/ `getpeereid`（macOS）核验对端 UID 与自身一致。
- 启动就绪后在 stdout 打印 `READY <pid>\n` 并立即刷新，Node 侧据此建连并完成 `hello(protocolVersion=1)` 握手。

### 2.2 RPC 操作集
| `op` | 用途 | 关键语义 |
| --- | --- | --- |
| `hello` | 版本与能力协商 | 校验 `protocolVersion === 1`，返回内嵌 64 位源码 `buildHash` |
| `status` | 守护进程诊断 | 返回 `pid`、`uptimeMs`、`workspaces`、`rssBytes`、`estimatedMemoryBytes`、`watchCount` |
| `find_paths` | 文件名模糊搜索 | `scoreName` 对齐排序 + `/` 多段目录匹配 + `within` 范围过滤 |
| `modules` | 构建模块枚举 | 从路径表零磁盘遍历提取 `MODULE_MARKERS` |
| `resolve_suffix` | 唯一路径后缀解析 | FNV-1a 桶查 + 精确 basename 核对，取代 `WorkspaceService.readablePath` 全表扫描 |
| `search` | 全文搜索 | 优先走 Trigram + Delta/Tombstone 缩窄并由 `grep-searcher` 精确核验，不可收窄时无缝退回并行扫描；无效正则返回 `INVALID_QUERY` |
| `outline` | 单文件语法大纲 | 原生 `tree-sitter` 按需直解析（Kotlin/Java/TS/TSX/JS/Rust/Python/Go），不依赖建库，亚毫秒返回嵌套树与 `endLine` |
| `symbol_search` / `declarations` / `resources` | 符号与资源检索 | 基于 `symbols.sidx` v3（含 SHA-256 校验）去重文件表 + 三路排序索引（`by_lower`/`by_initials`/`type_words`）O(log N) 零拷贝 4 级排序与 Android `res/` 查找 |
| `definition_lines` | 定义候选核对 | 按请求顺序读取含名称的行或索引指定行，不触发建库。Node 复用各语言声明规则，超出候选行数或响应大小上限时按文件读取 |
| `word_files` | 跨语言引用查找 | 核对 Trigram 索引的新鲜度后返回候选文件。带 `references` 时按语言和路径距离扫描候选，返回位置与完整性。Node 先读当前文件，再校验命中路径 |
| `ensure_index` / `index_status` / `rebuild_index` | 索引构建与查询 | 支持 `trigram` 与 `symbols` 开关；Git 仓库按 `git-<sha256(common_dir)[0..16]>/` 共享 Base（`base.tidx`、`symbols.sidx`），非 Git 或独立覆盖工作树落盘于 `wt-<sha256(canonical_root)[0..16]>/`，linked worktree 零额外写盘叠加 `DeltaOverlay` |
| `notify_dirty` | 外部写入即时通知 | 由 `FileWrites.noteWrite` 触发，立即更新路径表、Trigram Delta 与 Symbol Overlay 并向订阅方推送 `workspace_changed` |
| `subscribe_changes` / `unsubscribe_changes` | 统一工作区变更流 | 经有界通道（512 帧）推送 `KIND_EVT_JSON` `workspace_changed`（单帧至多 256 路径 + `truncated` 标记），供 `GitService` 替代 Linux 短周期轮询，慢消费者自动丢弃防阻塞 |
| `cancel` | 取消在途查询 | 按 `(conn_id, targetReqId)` 置位 `AtomicBool`，完成后自动清理防泄漏 |
| `trim` / `evict` / `shutdown` | 内存治理与退出 | 对接 `ServerCacheRegistry`（`idle` 全释放 / `pressure` 仅保 MRU）与临时测试实例回收 |

### 2.3 目录订阅与历史正文

[Changes](RIFFET-CHANGES.md) 与搜索共用 Index 的监听。Linux 使用 inotify，macOS 使用 FSEvents。Linux 上忽略规则变化、目录移动或事件队列溢出时，原监听线程重新注册可见目录，再通知订阅者全量核对，后续继续发送增量。系统流启动失败时报告降级。目录订阅独立于搜索热缓存，最后一个订阅者离开后释放监听。

`subscribe_changes` 给出代次和序号。推送唤醒后，`changes_since` 补取有界区间。代次变化、队列溢出或监听覆盖不完整时返回 `rescan`。历史符号查询用 `outline_text`，只解析请求中的正文。

## 3. 安全不变量（与 `scope.ts` 对拍）

`riffet-index` 只执行只读遍历与索引，且必须维持与 `apps/server/src/workspace/scope.ts` 同等边界：
1. 遍历禁用 `follow_links`。搜索期间只打开一次项目目录。Linux 通过 [openat2](https://man7.org/linux/man-pages/man2/openat2.2.html) 的 `RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS` 限制路径。系统不支持或路径过长时，与 macOS 一样逐级 `openat(O_NOFOLLOW)`。文件打开后检查类型和大小，读取时仍有字节上限。
2. **拒绝 `.git` 元数据**：任意路径段去尾点与尾空格后不分大小写等于 `.git` 的一律跳过。
3. **拒绝凭证文件**：匹配 `SECRET_NAME`（`.env`、`.env.*`、`id_{rsa,dsa,ecdsa,ed25519}[_sk]`、`*.{pem,key,p12,pfx,keystore,jks}`）的文件不进入路径搜索、全文搜索或 Trigram 索引。
4. **状态目录边界**：当 `stateDir` 位于项目内时自动排除（项目根本身为托管 worktree `<stateDir>/worktrees/...` 或成员目录时按正常项目处理）。
5. **服务端二次校验**：`WorkspaceService.rankedFind` 等出口继续经过 `resolveScopedPath` 核验。

## 4. 持久化分段 Trigram 索引与 `SIGBUS` 防护

- **落盘布局**：Git 仓库共享基线落盘于 `<stateDir>/workspace-index/git-<sha256(common_dir)[0..16]>/{base.tidx,symbols.sidx}`，非 Git 项目或差异超过共享阈值的独立工作树落盘于 `<stateDir>/workspace-index/wt-<sha256(canonical_root)[0..16]>/{base.tidx,symbols.sidx}`（加载时优先读取 `wt-*`，否则挂载共享 `git-*`）。`base.tidx` 魔数 `RFTX`，版本 `u32`，含文件表、排序 3 字节 ASCII 小写 trigram 字典、序列化 `RoaringBitmap` 倒排区及 Git HEAD / index mtime 检查点。
- **不可变与原子切换**：绝不原地修改或 `ftruncate` 已 `mmap` 的 `base.tidx` 或 `symbols.sidx`。构建与压缩一律写入同目录 `base.tidx.<pid>.<gen>.tmp` / `symbols.sidx.<pid>.<gen>.tmp`，调用 `sync_all()` 后原子 `rename` 覆盖；在途查询持有的 `Arc<BaseSegment>` 绑定旧 inode 直至引用释放，杜绝 `SIGBUS`。
- **增量覆盖层与压缩**：文件编辑/新建/删除先更新内存 `Tombstone`（使 Base 中旧 `doc_id` 失效）与 `DeltaOverlay`（重算变更文件 trigram）；`tombstone + delta > 2,000`（`COMPACTION_THRESHOLD`，对齐 `WORKSPACE_INDEX_BUDGET.compactDeltaFiles`）时在状态中标记 `needsCompaction: true`，由 `trim(mode="compact")` 执行段压缩（尚未接入守护进程内后台自动压缩调度）。
- **损坏自愈**：打开 `base.tidx` 时校验魔数、版本与全部偏移边界；损坏或截断的文件自动删除并触发重建，不崩溃。

## 5. 依赖许可证与多平台分发

严格遵守 `docs/guide/dependencies.md` §4，全部直接与间接运行时核心依赖限定在免审批许可（`MIT / Apache-2.0 / Unlicense / ISC / BSD / Zlib / 0BSD`，零 `wasmtime`、零 GPL/AGPL/LGPL、零 MPL-2.0、零 CC0-1.0）：
- `ignore`、`grep-searcher`、`grep-regex`、`grep-matcher`、`regex-syntax`、`regex`、`memchr`（`Unlicense OR MIT` / `MIT OR Apache-2.0`）
- `encoding_rs`（经 `grep-searcher` 间接引入，`(Apache-2.0 OR MIT) AND BSD-3-Clause`）：其 WHATWG BSD-3-Clause 版权与许可声明已收录于 `scripts/third-party-notices.ts` 与 `apps/macos/Riffet/Resources/Acknowledgements.md`
- `rayon`、`roaring`、`memmap2`、`serde`、`serde_json`、`libc`、`sha2`、`miniz_oxide`（`MIT OR Apache-2.0` / `MIT OR Zlib OR Apache-2.0`）
- `tree-sitter`（关闭 `wasm` 特性）+ 8 门原生 MIT 语法：`tree-sitter-kotlin-ng`、`tree-sitter-java`、`tree-sitter-typescript`（含 TSX）、`tree-sitter-javascript`、`tree-sitter-rust`、`tree-sitter-python`、`tree-sitter-go`；完整裁剪二进制约 `11.1 MiB`，**`gzip` 压缩后仅 `~1.95 MiB`**（满足主包 4 平台静态分发体积门禁）。
- 许可证审计备注：`Cargo.lock` 中的 `unicode-ident`（`MIT OR Apache-2.0 OR Unicode-3.0`）仅为 `proc-macro2` / `syn` 在构建期过程宏阶段使用，不链接进最终 `riffet-index` 二进制。

构建与打包（复用 `scripts/native-build-lib.mjs`）：
- 本地开发：`pnpm build:index`（`scripts/build-index.mjs`）产出 `bin/index/riffet-index-<platform>-<arch>` 及 `.meta.json` 源码哈希（与 `build.rs` 内嵌 `RIFFET_INDEX_BUILD_HASH` 逐字节一致）。
- CI 与发布：`.github/workflows/build-index.yml` 构建 4 平台静态二进制（`darwin-{arm64,x64}`、`linux-{x64,arm64}` musl 静态），验收零非系统动态库、macOS 签名与 Debian/Alpine 干净容器启动；`scripts/pack-npm.mjs` 随主包打入 `bin/index/`；`RIFFET_INDEX_BACKEND=legacy` 可随时切回旧实现，`riffet-index` 缺失时自动透明回退。

## 6. 所有权五问与多服务器清单

### 所有权五问（AIF §5.1.1）
| 对象 | 谁创建 | 谁写 | 按什么身份索引 | 谁释放 | 晚到结果写给谁 |
| --- | --- | --- | --- | --- | --- |
| `riffet-index` 守护进程与 socket | `IndexDaemonClient.ensureConnected` | 守护进程独占锁与 socket | `stateDir` | 生产态按 `daemonIdleExitMs` 自退；临时态随 `WorkspaceService.close()` `shutdown` | 连接关闭即清空 `pending` 映射并拒绝全部在途 Promise |
| `BaseSegment`（`base.tidx`）与 `SymbolBase`（`symbols.sidx`） | `riffet-index` 构建/压缩任务 | 独占写 `*.<pid>.<gen>.tmp` 后原子 `rename` | `git-<sha256(common_dir)[0..16]>/`（共享）或 `wt-<sha256(canonical_root)[0..16]>/`（独立） | 替换后旧 `Arc<Mmap>` 随读请求结束释放；删项目超 24 h 由 `StorageInspector.maintain()` 清理 | 查询全程持有快照 `Arc`，不跨代混拼 |
| `PathTable` 与 `DeltaOverlay` | `WorkspaceManager` 首次访问该 `root` | 单项目状态锁独占更新 | `canonicalRoot` | 超过 `maxWorkspaces` LRU 淘汰、`trim(idle/pressure)` 主动回收或守护进程 `daemonIdleExitMs` 整体退出（`WORKSPACE_INDEX_BUDGET.workspaceIdleMs` 尚未在守护进程内按单工作区定时驱逐） | 已淘汰工作区的迟到 watcher 事件按根路径核对后丢弃 |

### 多服务器与 Mac 范围
- 项目文件与搜索结果属 **A 类工作对象**，索引建在项目所在服务器；`riffet-index` 二进制与本机诊断属 **B 类本机环境**。
- 不新增外部 `/api/*` 路由或跨机链接策略，沿用既有 `/api/projects/:id/{find,search,code/*}` 的 `serve` 策略；Unix socket 仅限本机同 UID。
- Mac / iOS / Android 经既有 `/find`、`/search`、`/code/*` 接口自动受益，不新增 M 类管理页面。

## 7. 实测数据与 P0–P4 门禁（2026-12-14 本机实测）

测试环境：Linux x86_64（5.15，64 核，Node v24.20.0，`rustc 1.100.1`，`riffet-index` 内置 8 门原生 Tree-sitter 语法的发布构建 `11.2 MiB` / `gzip ~1.96 MiB`，运行 `pnpm bench:workspace`）。两组工作负载均在热文件页缓存下同机对拍旧路径（`FileIndex` + 系统 `rg`）与新引擎（`riffet-index` 守护进程 + `base.tidx` v2 + `symbols.sidx` v3）：

### 7.1 真实仓库（`riffet`，5,744 条路径，4,871 个文件，74.0 MB 索引源码，71,261 个符号 + 208 条资源，6 门语言）

| 指标 | 旧实现（`FileIndex` + `rg`） | `riffet-index`（已建索引） | 倍率 / 结论 |
| --- | ---: | ---: | --- |
| 文件名模糊搜索 P50 / P95 | 1.36 / 1.58 ms | **0.82 / 1.08 ms** | **1.7×** |
| 未建索引全仓扫描（`scanRare`）P50 / P95 | 15.13 / 17.23 ms（`rg`） | **89.08 / 89.99 ms**（逐段 `openat(O_NOFOLLOW)` 防软链逃逸） | 建库前安全兜底 |
| 罕见字面量搜索 P50 / P95 | 15.13 / 17.23 ms | **3.60 / 4.15 ms** | **4.2×** |
| 常见字面量搜索 P50 / P95 | 3.86 / 4.05 ms | **6.30 / 7.06 ms** | 含单跳 IPC + 安全逐段打开 |
| 正则搜索（HIR 抽取）P50 / P95 | 15.16 / 16.78 ms | **3.69 / 3.97 ms** | **4.1×** |
| 原生多语言符号搜索（71,261 符号）P50 / P95 | —（旧版仅 JVM） | **0.15 / 0.30 ms** | 亚毫秒 |
| Trigram + 符号全量建库 / 磁盘体积 / 稳态 RSS | — | **2.78 s / 25.1 MB（符号仅 1.03 MB）/ 94.2 MiB** | 紧凑低内存 |
| 守护进程真实冷重启恢复并查中（等待旧 PID 退出，确认 `restartPidChanged: true`） | — | **85.76 ms**（拉起进程 + 校验加载持久化 `base.tidx` + 命中） | 零冷窗 |

### 7.2 50 万文件合成大仓（504,402 条路径，500,401 个 Kotlin/Java 文件，90.0 MB 源码，1,900,002 个符号）

| 指标 | 旧实现（`FileIndex` + `rg` / WASM） | `riffet-index`（P2.5 + P3） | 倍率 / 结论 |
| --- | ---: | ---: | --- |
| 文件名模糊搜索 P50 / P95（事件循环峰值） | 301.78 / 305.49 ms（16.05 ms） | **3.35 / 4.09 ms**（1.55 ms） | **75×**（达标 `< 20 ms`） |
| 未建索引全仓扫描（`scanRare`）P50 / P95 | 741.64 / 793.51 ms（`rg`） | **1,345 / 1,392 ms**（较初版 2.35 s 降 41%） | 待进一步流式优化 |
| 罕见字面量搜索（2 命中）P50 / P95 | 741.64 / 793.51 ms | **1.18 / 1.27 ms** | **625×** |
| 常见字面量搜索（全仓命中，50 条首页）P50 / P95 | 5.01 / 5.58 ms | **3.11 / 3.22 ms** | **1.7×**（零拷贝流式分块） |
| 正则搜索（HIR 抽取，2 命中）P50 / P95 | 763.78 / 825.58 ms | **1.35 / 1.44 ms** | **573×** |
| 190 万符号搜索（4 级排序）P50 / P95 | —（旧版 SQLite 仅 JVM） | **0.20 / 5.27 ms** | 达标 `< 10 ms` |
| 单文件原生 AST 大纲（`outline`）P50 / P95 | 启动 WASM 子进程（~80 MB） | **0.39 / 1.66 ms** | 亚毫秒零子进程 |
| 50 万文件 Trigram + 190 万符号联合建库 | ~5 min（4 WASM 进程 ~3 GB） | **39.5 s**（盘占 `74.9 + 16.1 = 90.9 MB`，**1.01× 源码**） | 建库提速一个量级 |
| 50 万文件 Linked Git Worktree 共享索引 | 重复全量建库（+1.43 GB） | **`sharedBase: true`，增量写盘 `0 B`**（含首次 50 万路径扫描与 `git status` 共 11.1 s） | 零重复盘占、共享 `Arc` |
| `notify_dirty` 写入 → 可检索 | 最长 20 s（未跟踪轮询） | **2.36 ms** | 达标 `< 50 ms` |
| 守护进程同时承载 2 个 50 万文件工作区稳态 RSS | 4 WASM worker ~3 GB + V8 堆 | **1,262 MiB**（主仓 + linked worktree 共享 `Arc<BaseSegment>`/`Arc<SymbolBase>`） | — |

### 7.3 实测验证的边界与后续优化项

1. **Linux `inotify` 实例耗尽降级**：当宿主机 `fs.inotify.max_user_instances` 被大量终端占满返回 `EMFILE` 时，监听自动降级为 `.git/index` & `.git/HEAD` mtime 兜底并启用查询前新鲜度核对（小仓并行 `lstat`、Git 仓短 TTL `git status -unormal`，不可达时退回并行扫描），已通过 `symbols.test.ts` 验证零假阴性。
2. **空闲自退重连**：`IndexDaemonClient.rpc()` 对守护进程空闲退出引发的 `EPIPE`/`ECONNRESET` 自动执行一次透明重连与重试。
3. **后续可继续压榨项**：(a) 50 万文件未建索引全仓扫描（`1.39 s` vs 热盘 `rg 0.79 s`）可通过直接并行 `WalkParallel` 无中间分块进一步追平；(b) 50 万文件双工作区同时在内存时，可将 `SymbolBase` 的字符串 Arena 进一步迁往 `mmap` 文件段，使单工作区稳态 RSS 进一步下探至 200 MiB 以内。

### 7.4 搜索批次与目录复用对照（2026-12-27）

固定在 `8de801cf1` 工作树，7,193 条路径，6,063 个文件，93.75 MB 索引源码。两个发布构建分别运行 `RIFFET_INDEX_THREADS=8 pnpm bench:workspace --root <工作树> --iterations 30 --json`。Linux x86_64，内核 5.15，文件页缓存已预热。

| 操作 | 旧版 P50 / P95（ms） | 新版 P50 / P95（ms） |
| --- | ---: | ---: |
| 未建索引，全仓扫描 `WORKSPACE_INDEX_BUDGET` | 46.08 / 47.31 | 15.82 / 16.64 |
| 已建索引，`export` 首页 50 条 | 3.02 / 3.22 | 0.97 / 1.15 |
| 已建索引，罕见词 37 条命中 | 2.98 / 3.32 | 2.56 / 2.95 |
| 已建索引，正则 37 条命中 | 3.22 / 3.40 | 2.84 / 3.09 |

未建索引项取 10 次，已建索引项各取 30 次。计时从服务端请求本机守护进程开始，到收到结果为止。搜索首批按分页所需行数加一取候选文件，最多 256 个。未凑满时扩批扫描，按路径和行号保留命中顺序。

同机以 8 个线程运行 `pnpm bench:workspace --files 50000 --iterations 15 --json`。合成项目的未建索引扫描 P50 从 524.37 ms 降到 88.40 ms，常见词首页从 3.59 ms 降到 1.00 ms。这组文件平均约 176 字节，主要衡量大量小文件的打开成本。

## 8. 分期路线与后续阶段

| 阶段 | 范围 | 状态 |
| --- | --- | --- |
| 前置止血 | 移除 `symbols/` 死表 `imports`、为 `FileIndex` 补 LRU 并接入 `ServerCacheRegistry`、`StorageInspector` 清理孤儿索引 | 已完成 |
| P0–P2 | `crates/riffet-index` 路径表、并行 `scoreName` 模糊匹配、进程内 `grep-searcher`、不可变 `mmap` Trigram + `DeltaOverlay` + `Tombstone` + 受限 `inotify` + 服务端接缝 | 已完成 |
| P2.5 | `PathTable` 单扁平 Arena、`BaseSegment` 零拷贝 `mmap` 路径切片、`O_NOFOLLOW` + 动态分块、空闲重连与孤儿退出防护 | 已完成 |
| P3 | `build.rs` 源码哈希、原生 `tree-sitter` 8 门语言大纲/符号/Android 资源索引（`symbols.sidx` v3 含 SHA-256 校验 + O(log N) 排序索引）、跨语言 `word_files` 引用缩窄、`git-common-dir` 多 Worktree 共享基线与进程内 `Weak<Arc>` 复用、4 平台 CI 工作流 | 已完成 |
| P4 | 统一变更流（`subscribe_changes` → `GitService`）、原生主切（激活时零 `web-tree-sitter` WASM 子进程）、Agent MCP 通用工具（`code_find` / `code_grep` + 8 语言声明/大纲）、macOS `RIFFET_BUNDLED_INDEX` 载荷集成 | 已完成（多平台预编译发布稳定后清理遗留 WASM/JS 回退代码） |
