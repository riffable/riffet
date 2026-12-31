# 用户输入与用户消息呈现设计规范

本文定义 Riffet「用户输入」在**输入态（Composer 草稿区）**与**已发送态（UserMessage 用户消息）**的统一设计规范，面向 Web、macOS、iOS、Android 四端，描述目标理想态；与现有实现的差距记在 §8。

- 基础取值（颜色、字阶、间距、圆角、动效、点击区）继承 [基础](system/foundations.md)；
- 发送手势、全屏编辑、拖放与粘贴摄取契约继承 [输入框体验契约](../COMPOSER.md)；
- 语音输入细节继承 [语音输入](../VOICE.md) 与 [会话界面](system/surfaces.md#18-输入框)；
- 服务端投递、排队与 Outbox 协议不在本文范围（见 [对话机制](../guide/conversation.md)）。

---

## 1. 设计原则

承接 [设计体系总览](system/README.md#2-原则) 的三条总原则，用户输入与用户消息呈现额外遵守四条规则：

1. **输入即所见（形态连续）**：草稿区与已发送消息共享同一套垂直秩序（上下文材料在上、正文指令在下）、同一套卡片语汇和行内标记风格。发送动作只做状态收敛（去掉删除钮、右对齐落位），不上下倒置、不切换组件体系。
2. **保真优先于美化（原文可复原）**：用户消息是发给 Agent 的真实输入记录。链接断行与视觉精简、长消息折叠、大段粘贴收纳、引用提取都只调节阅读密度，不篡改底层语义；复制与重新编辑永远还原完整原文。
3. **媒体分层，不混高排列**：引用上下文、图片画廊、结构化文件/粘贴文本卡片按视觉高度分层独立成行。禁止大图与矮胶囊同行混排，禁止方形缩略图与单行胶囊居中漂浮。
4. **结构同构，交互跟平台**：垂直顺序、宽度比例、断行策略、折叠阈值和附件分级四端一致；点击区、键盘手势、悬停/长按、原生预览与动效遵循各端平台惯例（[设计体系总览](system/README.md#3-平台分工行为跟平台外观跟风格)）。

---

## 2. 整体结构与垂直秩序

无论在输入态还是已发送态，始终遵循「**上下文与材料在上，文字指令在下，控制与元信息收尾**」的单一阅读流。

### 2.1 四层结构对照

| 层级 | 输入态（Composer 卡片内，左对齐） | 已发送态（UserMessage，右对齐贴阅读列右缘） |
|---|---|---|
| 1. 引用上下文层 | 选中摘录引用、会话引用、非内联文件引用胶囊行 | 消息开头的摘录引用条、会话引用胶囊（交代「针对什么提问」） |
| 2. 媒体与材料层 | 图片缩略图轨 → 非图片文件 / 粘贴文本卡片行（两层分离） | 图片画廊行 → 非图片文件 / 粘贴文本卡片行（两层分离） |
| 3. 正文层 | 文本编辑区 + 同排版 `@mention` 镜像层 | 用户消息气泡（纯附件或纯引用消息时不渲染空气泡） |
| 4. 控制 / 元信息层 | 工具行（左侧辅助动作，右侧模型、上下文与发送/停止） | 元信息行（来源、投递状态、时间、快捷操作）；发送失败卡片紧随其下 |

### 2.2 间距取值

全部取自 [基础](system/foundations.md#3-间距) 合法间距阶梯（`2 · 4 · 8 · 12 · 16 · 20 · 24 · 32`）：

| 位置 | 桌面 | 移动 |
|---|---|---|
| 上下文层内相邻项 | 8 | 8 |
| 多条摘录引用条之间 | 4 | 4 |
| 图片网格 / 画廊项间距 | 8（≥ 4 张紧凑网格取 4） | 8（≥ 4 张取 4） |
| 文件 / 粘贴文本卡片间距 | 8 | 8 |
| 各层之间（引用 ↔ 媒体 ↔ 气泡） | 8 | 8 |
| 气泡与下方元信息行之间 | 4 | 4 |
| 元信息行与失败卡片之间 | 8 | 8 |
| Composer 附件轨内部行间距 | 8 | 8 |
| Composer 附件轨与卡片边缘 | 上 12、左右 12 | 上 12、左右 12 |

---

## 3. 消息气泡几何、字阶与长消息折叠

### 3.1 尺寸、字阶与外观

| 属性 | Web / macOS（桌面） | iOS / Android / 窄屏 Web（移动） |
|---|---|---|
| 最大宽度 | 普通消息 `min(80%, 600px)`；Async Agent Call 的 Markdown 投递 `min(88%, 640px)` | `84%`，宽屏/平板封顶 `600px`（不硬编码固定 `dp` 上限） |
| 最小宽度 | 随内容收缩，不小于 `44px` | 随内容收缩，不小于 `44` |
| 字号 / 行高 | Web `14 / 23`（消费 [基础](system/foundations.md#22-取值) 正文角色，随 `--text-scale` 缩放）；Mac `15 / 24`（对齐 `MarkdownStyle`） | iOS `16 / 22`；Android `16 / 24`（消费移动端 `body` 角色） |
| 内边距 | 单行短消息 `16 / 10`；多行消息 `16 / 12`（保证大圆角不逼近首末行文字） | `14 / 10` |
| 圆角 | 语义档 `bubble`（Web 紧凑 `16` / 标准与 Mac `20`，响应五档圆角预设） | iOS `18`（`.continuous`）；Android `groupRadius`（material3 `20` / riffet `16`） |
| 底色 | 普通用户 `bg-bubble`；其他 Agent / 协作发送方 `bg-accent-soft` + `1px` 内描边 `accent/15` | 普通用户 `selected`；其他发送方同左 |

### 3.2 长消息默认折叠

用户常直接粘贴报错日志、接口响应或大段需求，不加约束会把后续回复顶出视口。

| 规则 | 取值与行为 |
|---|---|
| 折叠阈值 | 渲染高度超过 **8 行**（桌面约 `208px`，移动约 `216px`），且**被折叠的剩余内容 ≥ 2 行**（避免 9 行文本为 1 行出现折叠控件） |
| 折叠视觉 | 使用内容本身透明遮罩（Web `mask-image: linear-gradient(to bottom, #000 calc(100% - 2.75rem), transparent)`；Compose `BlendMode.DstIn`；SwiftUI `.mask`），严禁在气泡上叠加底色渐变块（会与半透明底色 `bg-accent-soft` 叠色并露出左右硬切线） |
| 展开控件 | 复用 Riffet 原生 `TruncatedMore` 控件：气泡内底部左对齐与正文同轴的 `Button xs quiet text-fg-3` + `IconChevronDown` + `显示全部` / `收起`，切换不改变气泡宽度 |
| 状态记忆 | 展开状态按 `messageKey` 在会话内记住（与工具折叠同机制） |
| 必展开例外 | ① 页内查找命中折叠区时自动展开并滚动定位；② 打印与分享导出（`PrintRenderingContext`）始终展开全文；③ 服务端已截断预览（存在 `more` 加载按钮）时只保留服务端入口，不叠两层折叠 |
| 复制保真 | 无论是否折叠，气泡下方「复制」始终复制完整原文 |

---

## 4. 文本、链接与行内标记排版

### 4.1 断行策略（消除长 URL 撕裂前一行）

纯用 `overflow-wrap: break-word` 时，浏览器和原生排版引擎会先把整条长 URL 推到下一行，导致前一行末尾出现大段空白（例如「参考」二字独自占满一行）。

| 文本类型 | 断行规则 | 目标效果 |
|---|---|---|
| 普通中英文正文 | 保持词边界折行（Web `overflow-wrap: break-word`；Mac `byWordWrapping`；Compose 默认词折行） | 英文单词不在词中拆碎；中文遵循平台避头尾禁则，行首不出现逗号、句号、顿号、右括号 |
| 裸 URL（`http://`、`https://`、`www.`） | 对链接节点单独启用**优先在语义分隔符折行 + 兜底任意处折行**：Web 在 `/`、`?`、`&`、`=`、`#`、`-`、`_` 后插入 `<wbr>` 并设 `overflow-wrap: anywhere`；原生端按同一分隔符集提供软断行机会并回退字符折行 | URL 紧跟前文自然起头，优先在路径段或参数符处换行，超长 token 才在字符间平滑折断；前一行不再出现断崖式留白 |
| 超长无空格标识符（文件路径、commit SHA、错误码） | 长度超过容器宽 50% 的无空格 ASCII 串按同 URL 规则允许在 `/`、`_`、`-`、`.` 后或字符间折断 | 防止长路径把气泡撑到最大宽却在上一行留下半行空白 |
| 紧跟 URL 的中文标点 | 不把中文标点（如 `，`、`。`、`）`）吸进链接范围（延续 `bareUrls.ts` 的 `NON_ASCII_BREAK`），且标点紧随链接末字符渲染，不孤立掉到下一行行首 | 「参考 `<URL>`，绘制…」在任何列宽下保持自然句读 |
| 剪贴板洁净 | Web 使用 `<wbr>` 标签（不进入复制文本）；原生端严禁向原始文本写入残留的 U+200B 进入剪贴板 | 选中复制或整条复制始终得到原汁原味的 URL |

### 4.2 链接两级呈现

用户消息保持纯文本解析（不跑完整 Markdown 标题/列表/斜体，避免 `# 1`、`-`、`__init__` 等用户输入被意外吞改），仅识别裸链接与行内提及。

1. **L1 · 裸链接（通用兜底，立即落地）**：
   - 样式同 [正文链接](system/surfaces.md#12-正文排版)：`text-accent` + `1px` 实线下划线 `line-strong`（偏移 `3px`），悬停时下划线变 `accent`；
   - 与相邻汉字保持轻微视觉呼吸（渐进启用 `text-autospace: normal`，不往文本插入空格）；
   - 点击新窗口/系统浏览器打开，长按/右键支持复制链接地址。
2. **L2 · 语义标题链接（面向长 URL 与已知来源）**：
   - 对**已知来源链接**（飞书文档/画板/多维表格、GitHub Issue/PR/Commit、Linear、Figma、Notion 等）或**超长裸链接（> 72 字符）**，保持纯内联文本链接形态，不套常驻背景块或边框：
     - 外观：与气泡正文同字号，前导 `12px` 来源图标（`align-[-0.14em]`），`text-accent` + `1px` 淡下划线 `line-strong`（悬停变 `accent` 并现极淡底色 `hover:bg-fg/[0.05]`）；纯内联流可随句子自然折行，绝不制造不可折行的大块留白；
     - **真实标题解析**：经服务端 `GET /api/url-title`（飞书走 `lark-cli drive +inspect`，公开网页走 SSRF 防护后的 `og:title` / `<title>` 抓取并做 LRU 缓存）异步替换为真实文档/网页标题；未拿到真实标题时，飞书链接仅显示干净的类型名（如 `飞书文档`），不拼接无意义的随机 token 尾码；
     - 悬停 `Tip` 展示完整 URL（`Tip` 内部启用 `min-w-0 [overflow-wrap:anywhere]` 自动折行，绝不溢出容器）；
     - **保真约束**：点击跳转原 `href`，整条复制及选中复制均输出完整原始 URL。
3. **禁止项**：不在用户消息下方自动展开大块 OpenGraph 网页大图预览卡（多链接提示词下会严重打断对话节奏）。

### 4.3 行内 `@mention` 与 `/command`

| 场景 | 样式规则 |
|---|---|
| 已发送气泡内的 `@member` / `@Agent` / `@file` / `@session` | 不再用与淡蓝气泡融为一体的 `bg-accent-soft`；改用**`bg-elevated/75`（深色模式 `fg/10%`）+ `1px` 内描边 `accent/20`**，前缀 `@` 或文字用 `text-accent`（正文可读性不足时文字用 `fg`、前缀 `@` 用 `accent`），圆角 `piece`，`py-0.5 px-1`，跨行使用 `box-decoration-clone` |
| 相邻提及间距 | 两个相邻提及之间保持 `4px` 视觉空隙，不粘连成一整块；汉字与提及之间留 `2px` 呼吸，不靠修改原文本插空格 |
| 消息开头 `/command` | 仅当位于正文首 token 且被识别为已执行命令时，按同规格中性弱胶囊（`font-mono text-xs`，`bg-elevated/75`，`1px` 描边 `line`）标出，不抢正文主次 |
| Composer 镜像层同步约束 | Web `ComposerMentionLayer` 必须与 `<textarea>` 逐项共享 `font`、`line-height`、`letter-spacing`、`padding`、`white-space`、`overflow-wrap`、`word-break`；调整输入区断行规则时必须双边同步，防止光标与高亮底框错位 |

---

## 5. 附件、粘贴文本与引用呈现规范

四类上下文对象在 **Composer（输入态）** 与 **UserMessage（已发送态）** 共享同一套视觉分级，强制分层排列。

### 5.1 图片画廊（独立成行）

| 数量 / 状态 | 输入态（Composer） | 已发送态（UserMessage） |
|---|---|---|
| 1 张 | `64 × 64` 方形裁切，圆角 `container` | 独立一行，保留自然比例，长边上限 `240`，宽高比夹取 `0.25–4.0`（超高取顶部、超宽取左侧 `object-position`），小图不放大 |
| 2–3 张 | `64 × 64` 横向排列，间距 `8` | 独立一行，统一 **`96 × 96`** 方形裁切，间距 `8`（相比旧 72px 更容易识别截图文字与界面） |
| 4–6 张 | `64 × 64` 单行横向滚动轨（边缘 `24px` 渐隐），不折成多行挤占编辑区 | 固定网格，每行最多 3 张，**`80 × 80`**（窄屏 `72 × 72`），间距 `4` |
| > 6 张 | 同上，横向滚动 | 最多展示 2 行共 6 格，第 6 格叠半透明暗遮罩显示 `+N`，点击从第 6 张起进画廊翻阅 |
| 边界描边 | `0.5px` / `0.5pt` / `0.5dp` 细线内描边 `line` | `0.5px` / `0.5pt` / `0.5dp` 细线内描边 `line`（防止白底截图融进浅色纸底；Android 端注意勿对半透明 `colors.line` 调用会覆盖原 alpha 的 `.copy(alpha = ...)`） |
| 尺寸预留与占位 | 上传中 `64 × 64` 虚线框 + `Spinner` | 优先使用附件元数据尺寸锁定盒子不跳版；未知尺寸暂用方形槽；到达后仅在页面稳定时平滑过渡 |
| 加载失败 | 原尺寸槽位换成图片图标 + 重试按钮，同步报一次失败原因 | 原尺寸槽位换成图片图标 + 点击重试，不坍缩为文字胶囊 |
| 移除与预览 | 点击进 `ImageViewer`；右上角 `×`（桌面可见 `20` / 热区 `24`，触屏可见 `24` / 热区 `44`），移除后焦点按顺序落相邻项或归还文本域 | 点击进 `ImageViewer`（支持多图左右切换、缩放、下载与 OCR） |

### 5.2 非图片文件卡片（独立成行，Composer 与 UserMessage 共用）

取代当前 24px 单行曲别针灰条，统一为双行结构化卡片 `AttachmentFileCard`：

| 槽位 / 属性 | 取值与规则 |
|---|---|
| 容器尺寸 | 高 **`44px`**，桌面宽 `160–220px`（按文件名自适应，单行最多 2 张，不超出气泡最大宽 `600px`）；移动宽 `min(220px, 100%)` |
| 外观 | 底色 `bg-subtle`（悬停 `bg-hover`），纯靠色阶区分不加默认边框（仅上传失败态补 `0.5px` `danger/35` 内描边），圆角 `container`（8 / 10），内边距 `8 / 10`，间距 `8` |
| 左侧类型徽标 | `28 × 28`，圆角 `small`，遵循 [Riffet 风格](riffet-style.md#4-颜色) 统一中性灰阶 `bg-muted text-fg-3`（不用状态色做装饰，仅上传失败用 `danger`），按扩展名/MIME 以 8 类图标区分：`PDF`、`文档/Markdown`、`代码/脚本`、`表格/CSV`、`压缩包`、`音频`、`视频`、`通用文件` |
| 右侧第一行（文件名） | `text-xs font-medium text-fg`，**中间截断保留扩展名**（例如 `architecture-…-v2.pdf`），禁止把扩展名截没 |
| 右侧第二行（元信息） | `text-2xs text-fg-3 tabular-nums`，格式 `扩展名大写 · 体积`（如 `PDF · 2.4 MB`）；上传中显示 `上传中 · 42%`；失败显示 `danger` 色 `上传失败 · 重试` |
| 尾槽与交互 | **输入态**：右上或行尾移除 `×` 按钮（桌面悬停/聚焦显或常显，触屏常显，热区符合平台规范）；**已发送态**：无移除钮，点击整卡按能力进入应用内预览（PDF / 代码 / Markdown / 媒体）或下载，悬停 `Tip` 显示完整文件名 |
| 溢出上限 | 输入态文件行最多占 **2 行高（约 `96px`）**，超出时附件轨内部纵向滚动，不压缩正文编辑区；已发送态超过 4 张时默认展示前 4 张 + `还有 N 个文件` 展开按钮 |

### 5.3 大段粘贴文本卡片（Pasted Text Card）

面向 AI 工作台高频粘贴日志、堆栈、JSON、代码和长文档的场景，避免大段原材料污染输入框和对话流。

| 阶段 | 规则 |
|---|---|
| 触发条件 | 在非全屏的 Composer 中，单次 `paste` 写入的纯文本满足 **≥ 12 行** 或 **≥ 600 字符**，且当前未处于全屏编辑模式时，自动收纳为一张「粘贴文本卡片」进入非图片文件行（剪贴板同时带图片与短文字时沿用图文共存规则，不误触发） |
| 全屏编辑例外 | 用户主动进入全屏编辑（`ComposerFullscreen`）就是为了直接编辑长文，全屏下粘贴默认直接写入正文，不强制折卡 |
| 卡片规格 | 复用 `AttachmentFileCard` 的 `44px` 外观：前导文本图标；第一行取首行非空摘要（无则写 `粘贴的文本`）；第二行 `文本 · N 行 · 体积`（`tabular-nums`） |
| 输入态操作 | 点击卡片打开预览/编辑浮层，支持修改文本、复制，以及一键 **`转为正文`**（写回光标位置并标记本次不再自动折卡）；支持 `×` 移除 |
| 已发送态表现 | 排在气泡上方的文件卡片行中；点击弹层只读查看完整内容（保留等宽/正文切换与一键复制）；整条用户消息复制或重新填入输入框时完整保留其原始文本 |

### 5.4 引用上下文层（摘录引用、会话引用、文件引用）

统一所有引用类对象到同一套 Token（消除 `rounded-control` / `rounded-small` / `rounded-md` 与 `bg-subtle` / `bg-muted` 混用）：

| 对象 | 输入态（Composer 上下文轨） | 已发送态（UserMessage 气泡上方最顶层） |
|---|---|---|
| 选中摘录引用（消息开头 `> …`） | 高 `28`，`rounded-control`，`bg-subtle`（无默认边框），引用图标 + 首行截断 + `×`，点击可预览全文 | 四端统一提取到气泡上方，渲染为右对齐轻量引用条：最大宽同气泡，左侧 `2px` 竖线（`line-strong`）+ `12px` 引用图标 + 最多 **2 行**预览（`text-xs fg-3`），淡底 `bg-subtle/60` 圆角 `control`（无默认边框），点击弹浮层看完整 Markdown；多条纵向叠放，间距 `4` |
| 会话引用（`SessionReference`） | 高 `28`，`rounded-control`，`bg-subtle`（无默认边框），Agent 图标 + 标题截断 + `×` | 气泡上方右对齐胶囊，同规格（无 `×`，无默认边框），点击打开快照查看弹窗 |
| 非内联文件引用（带行号等） | 高 `28`，`rounded-control`，`bg-subtle`（无默认边框），文件图标 + `文件名:行号` + `×` | 已内联写在正文里的 `@file` 不重复显示；仅未内联时按同规格胶囊置于气泡上方 |
| 未内联 Agent 提及 | 内联写在正文中，不单独成胶囊 | 仅兼容旧历史未内联消息时，按同规格胶囊置于气泡上方 |

---

## 6. 元信息行与快捷操作

### 6.1 布局与显隐

- **位置**：紧贴正文气泡（无正文时紧贴最后一行附件）下方 `4px`，右对齐紧贴阅读列右缘，不因气泡短而左偏；
- **高度**：单行最小高 `24`（触屏 `44`），不因投递状态出现与消失而跳动高度；
- **显隐**：桌面端在元信息悬停带（向上接到气泡底边、向左宽至少 `192`）停留 `150ms` 显示，键盘聚焦或菜单展开立即显示；最新一条消息、带发送者来源、进行中/异常状态、触摸端常显。

### 6.2 元素顺序（从左至右，间距 `8`）

1. **发送者与来源**（群聊、多方协作或 Agent 调用时：16px 头像/图标 + 名称 + 可选等宽 `branch`；私聊本人省略）；
2. **投递 / 补充状态**：发送中、恢复中、等待接收确认、工具完成后补充、已排队、任务/发送失败（进行中隐藏时间戳）；
3. **异常或过程动作**（仅状态允许时）：`取消`、`检查状态`、`重试发送`、`打开终端`；
4. **时间戳**：`text-2xs fg-3 tabular-nums`；
5. **快捷操作**（`icon-xs` `24 × 24`，触屏 `44 × 44`）：
   - **复制**：复制完整原始用户输入（含引用与粘贴文本原文，无排版控制符）；
   - 不在正常已发送消息下增加「填入输入框」按钮（与「复制」重叠且易误导为原地编辑；「恢复到输入框」仅保留给未成功进入发送边界的失败消息）。

---

## 7. 输入态（Composer）配套细则与四端适配

### 7.1 输入态附件轨与正文区约束

- **分层与上限**：Composer 顶部区域按「上下文胶囊行 → 图片横向轨 → 文件/粘贴文本卡片行」三层排列，整块附件区桌面高度封顶 `148px`（超出内部纵向滚动 + 上下边缘渐隐），避免多附件把正文编辑区压扁；移动端继续保持单行折叠摘要，点开展开完整分层视图。
- **字阶同源**：Composer 文本域字号与行高对齐已发送气泡（桌面 Web `14 / 23`、Mac `15 / 24`），保证输入时的断行节奏接近发送后的阅读观感。
- **滚动透传**：文本域滚到顶/底后继续滚轮将剩余 delta 交给转录滚动容器（wheel chaining，见 [输入框体验契约](../COMPOSER.md#40-先说清楚这是新增能力不是照搬)）。

### 7.2 四端平台分工

| 维度 | Web | macOS | iOS | Android |
|---|---|---|---|---|
| 垂直顺序与附件分层 | 统一 §2.1 | 统一 §2.1 | 统一 §2.1 | 统一 §2.1 |
| URL 断行与洁净复制 | `<wbr>` + `overflow-wrap: anywhere` | CoreText/TextKit 布局期按分隔符软断行，原串不插零宽符 | 同 macOS | Compose `LineBreak` / 布局期软断行，原串不插零宽符 |
| 宽度上限 | `min(80%, 600px)`（窄屏 `84%`） | `min(80%, 600px)` | `84%`（iPad 封顶 `600pt`） | `84%`（平板封顶 `600dp`） |
| 最小点击区 | 鼠标 `24` / 触屏 `44` | `24` | `44pt` | `48dp` |
| 元信息显现 | 悬停 `150ms` + 键盘聚焦 | 悬停 `150ms` + 键盘聚焦 | 常显（次要操作可进长按菜单） | 常显（次要操作可进长按菜单） |
| 文件预览 | 应用内 Preview Dialog（PDF / 代码 / 媒体） | QuickLook / 应用内预览 | 系统 QuickLook / PDFKit | 应用内预览 / 系统打开 |
| 气泡圆角曲线 | CSS `rounded-bubble`（响应五档风格） | `.continuous`（`StyleSpec`） | `.continuous`（18pt） | `RoundedCornerShape`（跟风格） |

---

## 8. 现状差距清单与分阶段落地

对照 2026-12-30 盘点的四端代码，列出当前实现与本文目标态的差距，迁移完成后逐条删除：

### 8.1 现有实现差距

| 编号 | 差距描述 | 涉及文件 |
|---|---|---|
| G1 | 裸 URL 仅依赖容器 `overflow-wrap: break-word` / 词换行，导致前一行留下大段空白 | `apps/web/src/app/session/Timeline.tsx`、`apps/web/src/app/session/agentMentions.tsx`、`apps/macos/Riffet/Features/Transcript/TextLayout.swift`、`apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/MessageRows.kt` |
| G2 | 附件与气泡垂直顺序三端不一致：Web/Mobile 附件在气泡下，macOS 附件在气泡上 | `apps/web/src/app/session/Timeline.tsx`、`apps/macos/Riffet/Features/Transcript/TranscriptLayout.swift`、`apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/MessageRows.kt` |
| G3 | 图片与非图片文件在同一 `flex-wrap` 行混排（240px 单图与 24px 灰胶囊同行；Composer 中 64px 缩略图与 24px 胶囊同行居中） | `apps/web/src/app/session/MessageAttachments.tsx`、`apps/web/src/app/session/ComposerAttachments.tsx`、`apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/Attachments.kt` |
| G4 | 非图片文件仍为 24px 单行曲别针灰胶囊，无文件类型图标区分，截尾会丢失扩展名 | `apps/web/src/app/session/MessageAttachments.tsx`、`apps/web/src/app/session/ComposerAttachments.tsx`、`apps/macos/Riffet/Features/Transcript/TranscriptLayout.swift`、`apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/Attachments.kt` |
| G5 | 气泡最大宽度三端分裂：Web `min(82%, 560px)`、macOS `width - 96`（可达 664px）、Mobile 硬编码 `300.dp` | `apps/web/src/app/session/Timeline.tsx`、`apps/macos/Riffet/Features/Transcript/TranscriptLayout.swift`、`apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/MessageRows.kt` |
| G6 | 气泡内 `@mention` 使用 `bg-accent-soft` 叠在淡蓝 `bg-bubble` 上对比度弱，且 `mx-0.5` 在中文句中切缝 | `apps/web/src/app/session/agentMentions.tsx` |
| G7 | 四类胶囊（摘录引用、附件、会话引用、未内联 Agent）圆角/底色/高度不统一；Web 摘录引用在气泡下，macOS/Mobile 仍按 `> ` 原文显示 | `apps/web/src/app/session/Timeline.tsx`、`apps/web/src/app/session/SessionReferences.tsx`、`apps/macos/Riffet/Features/Transcript/TranscriptLayout.swift`、`apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/MessageRows.kt` |
| G8 | 多图缩略图偏小（72px），且超过 6 张无 `+N` 折叠；单图无弱描边易融入浅色底；无长用户消息默认折叠 | `apps/web/src/app/session/MessageAttachments.tsx`、`apps/web/src/app/session/Timeline.tsx`、`apps/mobile/shared/src/commonMain/kotlin/riffet/ui/timeline/Attachments.kt` |
| G9 | 缺少大段粘贴文本自动收纳为卡片（Pasted Text Card）与已知站点/超长链接 L2 真实标题内联胶囊 | `apps/web/src/app/session/Composer.tsx`、`apps/web/src/app/session/ComposerAttachments.tsx`、`apps/web/src/app/session/Timeline.tsx` |
| G10 | Web 纯附件消息时仍可能渲染空气泡壳；Web 气泡行高为 `22px`（低于 `foundations.md` 正文 `23px`） | `apps/web/src/app/session/Timeline.tsx`、`apps/web/src/styles/index.css` |

### 8.2 分阶段实施路线

- **P0（基础排版与秩序统一）**：解决 G1、G2、G3、G5、G6、G10。修复四端 URL 断行留白、统一附件与引用位于气泡上方、拆开图片行与文件行、统一宽度上限与行高内边距、修复 `@mention` 在气泡底上的对比度并消除纯附件空气泡。
- **P1（结构化卡片与长内容治理）**：解决 G4、G7、G8。落地 Composer 与 UserMessage 共用的 `44px` 双行 `AttachmentFileCard`（按类型配图标 + 中间截断保扩展名）、统一引用上下文层与四端摘录引用条、升级图片画廊分级（96 / 80 / `+N` + 弱描边）、补齐 8 行长消息折叠与查找自动展开。
- **P2（高阶工作台体验）**：解决 G9。落地 Composer 长粘贴自动折卡与「转为正文」、已知域名/超长 URL 的 L2 真实标题内联链接胶囊，以及 Composer 附件轨高度封顶与滚轮透传。

---

## 9. 验收标准

任何阶段的改动合并前，对照以下条目逐项核对：

1. **链接断行**：在中文句子中间插入 60–120 字符 URL 并紧跟中文逗号（如 `参考 https://…/longToken，绘制…`），在 375px、760px、920px 三种列宽下，前一行不出现大片留白，逗号不落行首，选中复制得到完整无杂质原文。
2. **媒体分层**：发送「1 张图 + 2 个文件 + 1 条引用 + 正文」与「6 张图 + 3 个文件 + 无正文」两组用例，输入态与已发送态均按「引用 → 图片 → 文件 → 正文」分层展示，无大图与矮条同行混排、无纯附件空气泡。
3. **文件辨识**：同时上传 `.pdf`、`.ts`、`.csv`、`.zip` 四个超长文件名文件，输入态与已发送态均清晰可见文件类型图标、扩展名与体积。
4. **长内容稳定**：粘贴 50 行日志发送后，对话流不被刷屏；点击展开、页内查找命中自动展开、整条复制全文均工作正常；Composer 镜像层在多行与长链接输入下 `@mention` 高亮零偏移。
5. **明暗与圆角预设**：在浅色、深色主题以及五档圆角预设下，白底截图边缘清晰、`@mention` 与气泡底色对比度达标（≥ 4.5:1）。
