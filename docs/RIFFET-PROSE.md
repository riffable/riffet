# Riffet Prose（`riffet-prose`）

状态：Rust 核心、Server、Web 与 Android 已接入并完成实测；macOS / iOS 共享 Swift 基础设施与富块视图已落地，待 macOS Xcode 环境构建 `RiffetProse.xcframework` 并接入 Transcript 主视图（2026-12-15）。本文是 Riffet 四端共用增量 Markdown 与类 Markdown 富文本底座的架构与协议规格，与 [RIFFET-MUX.md](RIFFET-MUX.md)、[RIFFET-PROCESS.md](RIFFET-PROCESS.md)、[RIFFET-INDEX.md](RIFFET-INDEX.md) 并列，作为第四块原生 Rust 基础设施。

---

## 1. 背景与目标

Riffet 四端（Web、macOS、iOS、Android）坚持「KMP 共享业务逻辑 + 各端纯原生 UI，拒绝全屏 WebView 套壳」。过去四端各自维护一套 Markdown 预处理与解析链路（Web `remark`/Shiki/KaTeX、Apple `swift-markdown`/JSC Prism/服务端 `/math` 离屏截图、Android `mikepenz`/9 族手写扫描器/独立 `WebView` 公式），带来三类系统性问题：

1. **规则漂移**：CJK 强调、货币 `$` 保护、斜杠公式 `\(...\)`/`\[...\]`、列表围栏对齐、GFM Alerts、`<kbd>`/`<sup>`/`<sub>` 与插件图表在三套实现间长期分叉。
2. **坐标系分裂**：客户端渲染纯文本与服务端索引/收藏定位（`docs/MARKS.md`）没有唯一可见文本偏移真值，原生端跨块选区断裂且流式输出会清空选区。
3. **原生端重型依赖与离线缺口**：macOS/iOS 需维持 JavaScriptCore VM 做代码高亮并强依赖服务端 `/math` 离屏截图；Android 缺失行内公式且块级公式每块起独立 `WebView`。

`riffet-prose` 以单一纯 Rust 核（`crates/riffet-prose/`）同时编译至 **Node-API `.node`（Server）**、**WebAssembly `.wasm`（Web）**、**静态 C-ABI `XCFramework`（macOS / iOS）** 与 **JNI `.so`（Android / JVM）**，产出统一的紧凑二进制扁平中间表示（Flat Binary IR `RPRS` v1），由四端薄原生渲染器各自按平台规范绘制。

---

## 2. 架构边界与五层管线

| 层级 | 位置 | 职责 |
|---|---|---|
| **输入与协议边界** | Sync v3 / `TimelineRow` | 线协议继续传输紧凑原始 Markdown 字符串，**零协议破坏**，天然支持离线缓存、多服务器兼容与旧服务端回退 |
| **Rust 核心底座** | `crates/riffet-prose/` | 8 步统一预处理、Streaming Syntax Repair、增量流式会话、扁平 `DisplayBlock[]`、双向 `PlainTextMap`、表格阻尼列宽、45+ 语言 14 角色高亮、词级 LCS Diff、离线矢量数学排版、12,000 字 4 级边界截断、跨块选区导出 |
| **二进制线协议** | `wire.rs` ↔ `wire.ts` / `ProseWireReader.swift` / `ProseWireReader.kt` | 一次 FFI/WASM/JNI 调用返回单块连续 Little-Endian 缓冲区（`RPRS`/`RPHL`/`RPMT`），零 JSON 解析开销、零细粒度对象桥接风暴 |
| **服务端与渠道** | `apps/server/src/prose/`、`timeline/find.ts`、`marks.ts`、`previews/parse-document.ts`、`channel-feishu/markdown.ts` | 统一检索与 Marks 权威可见文本骨架、文档预览与飞书卡片富块降级、`riffet doctor` 新鲜度与 `buildHash` 校验 |
| **四端薄原生 UI** | Web `ProseRenderer.tsx`/`ProseRichBlocks.tsx`、Apple `ProseRichViews.swift`/`ProseRichBlocks.swift`/`MathSceneView.swift`/`DocumentSelectionCoordinator.swift`、Android `ProseRichCompose.kt`/`ProseRichBlocks.kt` | 纯原生渲染、平台无障碍语义、动态主题色消费、视口切片、跨块选区与流式选区冻结 |

---

## 3. 核心能力规格

### 3.1 严格 8 步预处理与流式容错（`src/preprocess.rs`）
所有纯文本改写均跳过围栏与行内反引号代码，按固定顺序执行：
1. `relax_underscore_emphasis`：保护链接目标、引用定义（排除 `[^` 脚注）与裸路径/URL 内 `_`，仅对含 CJK 的 `_`/`__`/`___` 放宽为 `*`。
2. `escape_currency_dollars`：按 Pandoc 规则保留单 `$` 数学公式，转义 `$5 到 $10` 类货币符号。
3. `normalize_slash_math`：在货币转义之后将 `\(...\)` / `\[...\]` 规范化为 `$...$` / 保留容器续行前缀的 `$$...$$`，保留流式未闭合片段。
4. `align_list_fences`：4 列 tab 展开维护列表栈，自动对齐列表项内欠缩进的 Cursor 引用围栏 `^\d+:\d+:.+` 与明确续接的代码/公式围栏。
5. `protect_bare_urls`：在 CJK 标点与平衡 `()`/`[]` 处截断裸 `http(s)://` 与 `www.`，跳过代码、公式、标签与目标。
6. `protect_single_tilde`：转义严格单个未转义 `~`（保护 `~1.18 GiB`），保留 `~~` 删除线与 `~~~` 围栏。
7. `cjk_friendly_emphasis`：在 `*`/`~` 与标点间（对侧为字母且至少一侧为 CJK）插入 `\u{200B}` 并在构树后剥除，解决 `**结论：**正文` 闭合问题。
8. `repair_streaming_tail`（仅 `FLAG_STREAMING`）：保护未闭合代码围栏（置 `BLOCK_FLAG_FENCE_OPEN`）与未闭合 `$$`，仅对尾部活跃段落自动补齐未闭合的行内反引号/强调/删除线并将末尾未闭合 `[label](https://...` 静默回退为 `label`。

### 3.2 扁平化 `DisplayBlock[]` 与双坐标系 `PlainTextMap`（`src/parser.rs`、`src/directives.rs`）
- **扁平块列表**：将嵌套引用与列表展平为线性 `DisplayBlock[]`（携带 `quote_depth`、`list_depth`、`list_marker_kind`、`list_order`），容器型富块（`Callout`/`Details`/`Tabs`）递归深度硬封顶为 `PROSE_BUDGET.maxDirectiveDepth = 2`，天然满足 iOS 主线程栈深 ≤ 26 与单帧 ≤ 64 KB 约束。
- **17 种 `DisplayBlock`**：`Prose (0)`、`Heading (1)`、`Code (2)`、`Diff (3)`、`Table (4)`、`MathBlock (5)`、`Diagram (6)`、`Image (7)`、`Callout (8)`、`Details (9)`、`Tabs (10)`、`Metrics (11)`、`Steps (12)`、`Artifact (13)`、`QuoteChip (14)`、`Rule (15)`、`FootnoteSection (16)`。
- **12 种 `InlineRun`**：`Text (0)`、`Code (1)`（自动实体化本地 `file:line`）、`Link (2)`（区分 `Web`/`File`/`Text`/`Artifact`）、`MathInline (3)`、`ImageInline (4)`、`Kbd (5)`、`Sup (6)`、`Sub (7)`、`Break (8)`、`FootnoteRef (9)`、`Citation (10)`、`Mention (11)`。
- **双坐标系**：每个块与行内运行同时携带 `src_utf16` 与全局唯一 `vis_utf16`。装饰性外部来源 `Citation`（`[[^cite:id|label|url]]`）携带 `STYLE_NON_COPYABLE` 且 `vis_utf16_start == vis_utf16_end`，不污染复制、搜索与 Marks 定位。
- **块级宽度分级（`WidthClass`）**：每个块标注 `WidthClass`（`Prose` / `Wide` / `Full` 宽幅 Artifact）；Web 会话列与各容器由外层 `--content-width` 与阅读列统一决定正文阅读宽度，不再额外硬截断正文窄于用户所选列宽。
- **表格阻尼列宽**：Rust 侧统一按 `MarkdownTable.tsx` 公式（`charUnits` 全角=2/半角=1、`maxLine <= 16` 判 `isShort`、开方阻尼 `3 + 1.1*sqrt(M)` 夹在 `[7, 18]` em + 边框内边距补偿）输出 `min_em_x10`，四端表格视觉与列宽完全一致。

### 3.3 14 角色语法高亮、词级 Diff 与离线矢量数学
- **14 角色高亮（`src/highlight.rs`）**：覆盖 45+ 门语言，输出完整 14 个 `CODE_THEME_ROLES`（外加 `punctuation`、`link`、`plain`），支持多行块注释（含 Rust 嵌套注释）、模板插值 `${...}`、字符串转义与全大写常量斜体；按行建立令牌索引供四端按 `PROSE_BUDGET.codeSliceLines = 24` 可见窗增量着色，且严格保证每行 `sum(byte_len) == line.len()`。
- **词级 Diff（`src/diff.rs`）**：对统一 Diff 的相邻删除/新增行对执行有界 LCS 词级对比，产出 UTF-16 `word_spans` 驱动 `--diff-add-strong` / `--diff-del-strong`。
- **离线矢量数学（`src/math_layout.rs`）**：纯 Rust 零外部依赖 LaTeX → 矢量 `MathScene`（`em` 坐标、`ascent`/`descent` 基线、`glyphs`/`rules`/`paths`），覆盖 334 项数学符号、26 种重音装饰、分数/二项式、高次根号、大型算子上下限、伸缩定界符与常见矩阵/`cases`/`aligned` 环境；遇到未知宏或冷门环境（如 `\tikz`）时置 `supported = false`，由原生端优雅回退至 Tier-2 `/math` 路由。

### 3.4 增量流式会话（`src/stream.rs`）
当已定稿的源码前缀保持不变，且没有全局引用或脚注定义时，`StreamDoc` 只重解析尾部。原生端传入完整源码，Rust 只留定稿部分。Web 增量输入沿用同一缓冲区，另保留未定稿的尾部。句柄池最多保留 64 个会话。

Web 的 `createProseStreamWasm` 按上次成功解码的原文判断是否只追加了内容。若是，只编码和发送新增部分。首帧、原文改写、末尾有未配对的高代理项、解码失败后都重新传全文。结束、销毁或淘汰时释放对应源码。

`riffet_prose_wasm_stream_patch` 的最后一个参数为原文 UTF-8 字节数。传零时输入和输出都是全文。追加时 Rust 核对字节数，返回与 `riffet_prose_wasm_stream_delta` 相同的增量格式。若句柄已被淘汰，Web 重新申请并发送全文。旧版 WASM 或超过 `PROSE_BUDGET.maxInputBytes` 时沿用原有全文输入。

增量格式为 RPRS v1 后缀加三个小端 u32，依次为省略的定稿块数、标题数和正文 UTF-16 长度。后缀沿用全局坐标，`settled_prefix_blocks` 计入省略的块。刚定稿的块会更新标记和摘要，仍传一次。遇到新增全局定义时发完整内容，末尾三个数均为零。

### 3.5 服务端文件预览

只有 Node 扩展构建时启用 `node-preview`。预览子进程负责识别编码、设置读取上限和转义 HTML。扩展缺失或版本较旧时，子进程仍可用 TypeScript 完成预览。

- `src/preview.rs` 解析 CSV 和 TSV，按 UTF-16 长度截断单元格。TAR 只读取目录项，不解包到磁盘。
- 大型 JSON 对象数组按预览项数截取前缀，继续校验余下的 JSON。JSONL 和 NDJSON 按非空行截取，并返回总行数。Node 仍用 `JSON.parse` 读取原文字段，保留数字精度规则、键顺序和逐行报错。

---

## 4. 紧凑二进制线协议 v1

全部字段采用 **Little-Endian** 字节序；`StrRef` 为 `(off: u32, len: u32)` 指向同缓冲区内 `str_pool` 的 UTF-8 字节区间：

- **`RPRS` 文档头（52 字节）**：`magic "RPRS"`、`version u16 (1)`、`flags u16`、`settled_prefix_blocks u32`、`block_count u32`、`heading_count u32`、`footnote_count u32`、`visible_text StrRef`、`blocks_off u32`、`headings_off u32`、`footnotes_off u32`、`str_pool_off u32`、`str_pool_len u32`。
- **`DisplayBlock`（48 字节定长头 + `payload_len` 字节载荷）**：含 `id u64`、`hash u64`、`kind u8`、`width_class u8`、`quote_depth u8`、`list_depth u8`、`list_marker_kind u8`、`flags u8`、`reserved u16`、`list_order u32`、`src_utf16 (u32, u32)`、`vis_utf16 (u32, u32)`、`payload_len u32`。客户端遇到未知 `kind` 时按 `payload_len` 跳过，保证向前兼容。
- **`HeadingEntry`（40 字节）**：`level u8`、`pad[3]`、`ordinal u32`、`block_id u64`、`vis_utf16 u32`、`src_utf16 u32`、`title StrRef`、`slug StrRef`。
- **`FootnoteDef`（20 字节）**：`index u32`、`label StrRef`、`text StrRef`。
- **`RPHL` 独立高亮**：`magic "RPHL"`、`version u16 (1)`、`reserved u16`、`lang_len u32`、`line_count u32`、`lang_bytes` + 按行 `[tok_count u16, (byte_len u16, role_style u8)*]`。
- **`RPMT` 独立数学**：`magic "RPMT"`、`version u16 (1)`、`reserved u16`、`str_pool_off u32`、`str_pool_len u32`、`MathScenePayload`、`str_pool`。

---

## 5. 实测性能与体积数据

在 Linux x86_64（`rustc 1.100.1`, `--release`, `opt-level = "z"`, `lto = true`）下执行 `cargo run --release --manifest-path crates/riffet-prose/Cargo.toml --example bench_prose` 与 `node scripts/build-prose.mjs --force --jni` 的实测结果：

| 指标 | 实测值 | 门禁 / 说明 |
|---|---|---|
| `riffet_prose.wasm` 体积 | **~560 KB** raw / **~228 KB** gzip | 低于 250 KB gzip 门禁（含 45+ 语言高亮与离线数学） |
| `riffet-prose-linux-x64.node` 体积 | **1.1 MB** | 零外部运行时依赖，保留 `catch_unwind` 防护 |
| `libriffet_prose.so`（Linux / Android `arm64-v8a` JNI） | **1.1 MB** / **1,007 KB** | 16 KB 页对齐，低于 3.5 MB 含离线数学门禁 |
| 同一份 1,400 B 样本独立解析 1,000 次 | 总计 **149.3 ms**，单轮 P50 **0.146 ms** / P99 **0.162 ms** | 含高亮、数学、Diff 与二进制编码 |
| 50 KB 混合长文档冷解析 + 编码（297 块） | P50 **5.63 ms** / P99 **5.96 ms** | 含全量 14 角色高亮、词级 Diff 与数学布局 |
| 50 KB 流式累积追加（复用 297/298 块） | Parse P50 **0.404 ms**（+全量线编码 0.793 ms） | 只重解析尾部，另有前缀校验、复制与编码开销 |
| 14 角色语法高亮吞吐（115.8 KB / 3,601 行 Rust） | **2.55 ms**（**43.2 MB/s**） | 严格 UTF-8 字符边界与字节长度守恒 |
| 离线矢量数学布局（12 类典型公式 × 20 轮） | **12/12** `supported`，P50 **0.006 ms** / P99 **0.017 ms** | 较离屏 WebView 截图快 2–3 个数量级 |
| 病态输入与 O(N²) 防护 | 7 类 10k 嵌套 **0.16–2.82 ms**；`15k \[` **22 ms**；`20k *a` **3.5 ms** | 全部严格线性时间 |
| 5,000 组确定性随机模糊测试 | **0 panic**（111.5 ms） | 覆盖全部语法与流式边界 |
| Android R8 Benchmark 真机冷启动（Android 16 `arm64-v8a`） | **194 / 172 / 199 ms**（中位数 **194 ms**） | 低于 400 ms 预算，真机确认 `prose.native loaded` |

### Web 流式输入和返回量

运行 `pnpm build:prose --wasm-only` 后执行 `node --import tsx crates/riffet-prose/examples/bench_stream.mjs`。三个独立句柄逐帧比较完整文档、仅增量输出和双向增量的结果，覆盖重复标题、中文、表情、代码块、全局引用、前缀改写和最终帧。

每个前缀段落含 62 个 ASCII 字符和两个换行。定稿块已返回一次后，在 `here` 后追加 64 字节。下表是这次更新穿过 WASM 边界的字节数。Web 仍需比较原文、拼接数组和正文，表中未计这些操作和绘制的耗时。

| 前缀段数 | 全量输入 | 增量输入 | 全量输出 | 增量输出（含末尾 12 字节） |
|---:|---:|---:|---:|---:|
| 32 | 2,116 | 64 | 4,840 | 279 |
| 128 | 8,260 | 64 | 18,376 | 279 |
| 512 | 32,836 | 64 | 72,520 | 279 |
| 2,048 | 131,140 | 64 | 289,096 | 279 |

---

## 6. 构建、校验与预算

- **预算集中收口**：`packages/contracts/src/budgets.ts` 中的 `PROSE_BUDGET`（经 `pnpm gen:budgets` 同步至 Kotlin `Budgets.kt`）。
- **产物构建与防漂移**：
  - `pnpm build:prose`（`scripts/build-prose.mjs`）计算与 `crates/riffet-prose/build.rs` 逐字节同构的 SHA-256 `RIFFET_PROSE_BUILD_HASH`，支持 `--force`、`--check`、`--from-build`、`--wasm-only`、`--jni`、`--xcframework`、`--android`。
  - `scripts/build-info.mjs --build` 在 `vite build` 之前执行 `build-prose.mjs --from-build`，保证 Web 与 share 构建拿到最新 `.wasm`；`apps/server/src/static-assets.ts` 与 `shares/package.ts` 已放行 `.wasm` MIME、压缩与 `'wasm-unsafe-eval'` CSP。
  - `riffet doctor` 在 `Runtime` 分区执行 `runtimeProseCheck()` 检查 `.node` 加载、源码陈旧度与 `buildHash` 一致性。
- **跨端对拍验证**：
  - Rust 单测：`cargo test --manifest-path crates/riffet-prose/Cargo.toml`（62/62）
  - Node-API 与 WASM 逐字节对拍：`pnpm vitest run apps/server/src/prose/index.test.ts`
  - Web 会话与样式/无障碍/i18n 门禁：`pnpm vitest run apps/web/src/app/session/`、`pnpm i18n:check`
  - Android / JVM 真实 JNI 对拍与无头 Compose 渲染：`./gradlew :shared:jvmTest --tests "riffet.prose.ProseJniParityTest"`、`:androidApp:compileDebugKotlin` 与真机 Debug/Benchmark APK 实测
  - Apple 端：共享 Swift 源（`ProseWireReader`、`ProseEngine`、`DocumentSelectionCoordinator`、`MathSceneView`、`ProseRichViews`、`ProseRichBlocks`）已纳入 `apps/macos/project.yml` 与 `apps/mobile/iosApp/project.yml`；在 macOS 上执行 `node scripts/build-prose.mjs --xcframework` 并在 Xcode 构建参数传入 `RIFFET_PROSE_LDFLAGS=-lriffet_prose` 即可链接静态 `RiffetProse.xcframework` 并激活 `RiffetProseC` 原生路径（Transcript 主视图切流留作 macOS 实机验证后置步）。
