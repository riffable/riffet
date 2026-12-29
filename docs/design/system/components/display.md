# 展示

只呈现信息、不接受操作的元素。画面在 `/design/components/display`，实现在 `apps/web/src/components/ui/controls.tsx`、`components/AgentLogo.tsx`、`components/agent-marks.tsx`、`components/OwnerAvatar.tsx`。颜色只在表示状态时使用，且文字总要说出状态。

## Badge

### 用途

给一个对象附一个短状态（已完成、失败、新）。有补救操作用 [`StatusPill`](actions.md)。

### 变体与尺寸

`tone`：`neutral`（`bg-muted`）、`accent`、`success`、`warning`、`danger`（各自 `*-soft` 底，同色字）。高 20，`rounded-piece`，`text-2xs font-medium`，图标 `size-3`。`title` 放细节。

### 状态

无交互状态。

### 键盘与无障碍

`<span>`，不可聚焦；状态靠文字读出，颜色不承载信息。

### 文案

1–4 个字的状态名，名词或过去分词（「已归档」「等待确认」）。

### 不要

- 只靠颜色区分状态。
- 把 Badge 做成可点：用 `StatusPill` 或按钮。

## StatusDot

### 用途

极小的状态指示：在线、运行、需要注意。

### 变体与尺寸

`tone`：`idle`（`fg-4`）、`accent`、`success`、`warning`、`danger`；`shape`：`dot` 实心、`ring` 空心；`pulse` 呼吸，用于仍在进行的状态（录制、重连）和等待用户处理的会话（空心环）；其余状态不呼吸。会话运行中不用圆点，用强调色 `Spinner`。尺寸固定 6。

### 状态

三个维度互相独立；同色的两种状态用实心 / 空心区分。减少动态时 `pulse` 由全局规则改为缓慢淡入淡出。

会话行和标签页上的失败标记与完成未读一样，只标读者还没看过的失败（`isDoneUnseen`）；看过以后由会话里的失败提示负责，行上不再常驻（[设计决定](../../DECISIONS.md) 2026-11-17「失败点看过即消失」）。各端一致：Web 与 Mac 的失败点和「出错」，手机会话行的「失败」状态词、失败原因和头像上的失败标记。等待处理仍常驻，它要读者去做事。

### 键盘与无障碍

传 `label` 时是 `role="img"` 加 `aria-label` 与 `title`；不传则 `aria-hidden`，意味着旁边必须有文字。

### 不要

- 做动态标志或会话运行指示以外的装饰（见 DECISIONS 2026-11-11「动态标志只做氛围」）。
- 用呼吸的强调色圆点表示会话运行中：和完成未读的强调色实心点只差动画，扫一眼分不出。

## ObjectHeader

### 用途

关于一个对象的页面的头：插件的全屏页；之后是成员、提供商这类页面。让读者一眼知道这页是谁、能不能用。不用于设置分区、列表页和弹窗（弹窗有自己的标题）。

### 结构

标志（可选，与该对象在列表里的标志相同，如 `PluginMark`）、名称（页面标题档，[基础](../foundations.md) §2.2）、一句介绍（`fg-3`，可选）、状态行（`StatusDot` 加一句话，可选）、操作（至多一个，靠右）。不写导语，不加卡片和底色。

### 状态

在屏幕上时，`PageScaffold` 的页头栏隐藏标题、不画底边线；名称滚到页头栏下面后两者恢复，标题淡入（`duration-fast`）。

### 键盘与无障碍

名称是 `h2`，页头栏的 `h1` 一直在，隐藏时只是透明。

### 不要

- 给标志套彩色底板、外圈或加阴影（[决定](../../DECISIONS.md) 2026-11-19、2026-11-21）。
- 一页放两个。
- 用它给设置分区加标题：分区标题在页头栏。

### 现状

- 只有插件的全屏页用了（`plugins/PluginPageMainView.tsx`）。成员页、提供商编辑还没有。

## Kbd

### 用途

快捷键。一个键一枚；组合键并排多枚。高 20，`rounded-piece`，`bg-muted`，`text-2xs`，`fg-3`。

### 文案

按平台符号（⌘ ⇧ ⌥ Esc）；Tip 内的快捷键用 `Tip kbd`，不嵌 `Kbd`。键位读自快捷键表（`shortcutCaps`、`shortcutHint`），不手写。

### 现状

- `Kbd` 本身不拆分组合键，调用方传入 `shortcutCaps` 给出的键帽数组；`lib/platform.ts` 的 `shortcutLabel` 只用于不在快捷键表里的固定键（⌘S、缩放滚轮）。

## AgentLogo

### 用途

标识一个后端（Claude Code、Codex、Cursor、DeepSeek、Droid、pi、TRAE CLI、Antigravity）。Web 界面统一使用 `AgentLogo`。内置 Agent 用 `AgentMark` 绘制，插件 Agent 用 `<img>` 显示声明的 SVG，缺少 SVG 时用 `IconBot`。

### 变体与尺寸

`size` 为像素，常用 11（侧栏行）、14（默认）、20、28。`AgentLogo` 统一应用新建会话输入框的配色，Codex 保留渐变，pi 与 Antigravity 保留图形自带的颜色。

### 键盘与无障碍

装饰性图形，`aria-hidden`；名称由旁边的文字或所在元素的 `aria-label` 给出（`SessionRow` 的包裹 `<span role="img" aria-label>`）。

### 不要

- 在调用处给 Agent 标志设色。配色由 `AgentLogo` 应用。
- 手改 `agent-marks.tsx`：由 `pnpm gen:marks` 从 `scripts/agent-marks/*.svg` 生成。

## OwnerAvatar

### 用途

所有者头像：图片，其次名字首字，其次通用人形，依次回落（`docs/OWNER.md`）。圆形，`bg-active`，`size` 为像素，字号为尺寸的 42%。

### 现状

- 渠道机器人头像是另一个实现 `BotAvatar`（`app/settings/channels/shared.tsx:15`，`size-8` / `size-10`，`bg-muted`），没有共用圆形头像组件。

## CodeBlock 与 Markdown 代码围栏

### 用途

展示代码或命令输出。两处共用 `session/codeSurface.ts` 的内边距（14 / 12）与字号（`--text-code` / `--leading-code`）：

| | `CodeBlock` | 围栏 `.md-code` |
|---|---|---|
| 位置 | `app/session/TimelineBlocks.tsx:135` | `app/session/Markdown.tsx:236` |
| 用于 | 工具输出、命令结果 | Agent 回答里的代码围栏 |
| 外观 | `bg-subtle`、`rounded-container`，无头部 | `bg-subtle`、`rounded-container`、头部 32 高 `bg-muted` |
| 操作 | 右上角复制（悬停出现，触屏常显）；过长输出省略中段并可展开 | 头部：语言名、预览（markdown / mermaid / html）、自动换行、复制 |
| 高亮 | 无 | refractor，按需加载 |

### 状态

围栏的换行与预览开关按「围栏在转录里的位置」记忆，行被窗口化卸载后保留（`rememberedState`）；`CodeBlock` 的展开状态同理，用 `remember` 命名。

### 键盘与无障碍

复制按钮 `aria-label="复制"`；围栏的开关用 `aria-pressed`；触屏上头部与按钮升到 44。

### 现状

- `CodeBlock` 与围栏仍是两个组件（头部有无、复制按钮位置不同），只共享尺寸；`CopyButton` 已移到 `components/ui/copy-button.tsx`。
- `DiffView`（`TimelineBlocks.tsx:173`）是第三种代码表面（`bg-subtle`、`rounded-container`、头部最小 32、`--diff-*` 颜色）。

## 标记（Token 式 chip）

### 现状

没有 `Chip` / `Token` 组件。样张（`DisplayChapter.tsx:79`）里的示例标记是手写的 `<span>`：`rounded-small bg-accent/10 text-xs text-accent`，`min-h-6`（触屏 44）；输入框里 `@` 引用改为 textarea 下一层按正文排版高亮（`agentMentions.tsx:143`，`rounded-piece bg-accent-soft`）。其他类似物：`DropdownMenu` 里的当前值文字、Markdown 的 `.md-file-mention`（`Markdown.tsx:367`）。建议：出现第二处需求时抽成 `Chip`（可移除），底色取 `Badge accent` 的 `accent-soft`。

## MediaPreview

### 用途

Web 文件面板、文件页签和消息附件播放音视频。使用当前资源的原文件地址，保留所属服务器的访问权限和按范围读取能力。静态分享沿用分享包内的预览。

### 变体与尺寸

视频等比放入可用空间，保留整幅画面。音频使用浏览器原生控制条。加载和失败时保留预览区域。

### 状态

新打开的可见视频尝试自动播放。浏览器拒绝时保留手动播放入口。音频由用户启动。切走后暂停，返回时保持暂停。读取或解码失败时提供重试和下载。

### 键盘与无障碍

保留浏览器原生控件和文件名。播放、重试和下载操作可聚焦，有明确的无障碍名称。
