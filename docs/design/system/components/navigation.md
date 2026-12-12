# 导航

在视图和条目之间移动：`UnderlineTabs`、列表行与卡片网格（`Tile`）。画面在 `/design/components/navigation`，页签在 `apps/web/src/components/ui/controls.tsx`。

## UnderlineTabs

### 用途

页面的一级视图（变更 / 文件 / 终端）。一级视图内部的子视图用 [`Segmented`](inputs.md)，两者并存时靠样式区分层级。

### 变体与尺寸

默认保持原有布局；`scrollable` 变体用于 Agent 页和模型提供商页的 Agent 对象导航：单行横向排列、标签不收缩，超宽原生横向滚动，切换或缩放后选中项保持可见，焦点移动时只滚动本栏。选项可带 `icon`（`size-3.5`）、单项 `disabled`。高度由所在栏决定（`h-full`），常见为 36。

**可关闭**（传 `onClose`）：页签是读者打开的东西（侧边面板，[界面](../surfaces.md) §3.2）。每个页签后都有关闭按钮，未选中时用 `fg-4`，选中或悬停时 `fg-3`，各页签间距一致；触屏只有选中的有，44 见方。中键、`Delete` 或 `Backspace`（Mac 键盘的 delete 键）也关闭，焦点移到接着显示的页签。关闭按钮不在 Tab 顺序里，名称由 `closeLabel` 给出。标签过长时截断，`tooltip` 给全名；页签最宽 192。下划线画在页签加关闭按钮的整块下面。

### 状态

| 状态 | 外观 |
|---|---|
| 默认 | `fg-3` |
| 悬停 / 键盘焦点 | `fg` |
| 选中 | `fg`，下方 2 的 `primary` 下划线 |
| 禁用 | 不透明度 50% |

手机上字号升到 `text-base`、横向内边距 12。

### 选中线动效

所有自绘下划线页签（含可滚动页签、工作室文件页签和插件视图）遵循同一规则。选中项变化时，新页签的下划线从中心向两端展开，旧页签的下划线同时向中心收起。各自在原位只改变横向缩放，线高、文字和点击区保持不动。分段控件的滑块、胶囊页签和系统标签栏保留各自的交互。

- 选中值是唯一驱动。初次显示直接到位，悬停、焦点移动和重复选中不触发。快速连续切换从当前进度转向最新值，内容切换无需等动画结束。
- 使用[标准档](../foundations.md#7-动效)。Web 共用 `.ui-underline-tab`，由 `aria-selected`（可关闭页签是外层的 `data-selected`）驱动伪元素的 `scaleX(0 → 1)`，取 `--duration-base`（200 ms）和 `--ease-standard`。其他端取各端标准过渡。开启减少动态效果时直接显示终态。

### 键盘与无障碍

`role="tablist"` 内的 `role="tab"` 按钮，`aria-selected`；roving tabindex，Tab 只停在选中页签，左右方向键、Home、End 只移动焦点，Enter、Space 或点击才切换（手动激活，理由见 [输入](inputs.md) 的 Segmented）；选项带 `panelId` 时设 `aria-controls`。需要 `ariaLabel` 命名这组页签。

### 文案

视图页签用短名词，通常不超过 5 个（可关闭的页签不受此限）；Agent 页和模型提供商页的 Agent 导航保留产品名与标志，数量不受此限。

### 不要

- 做页面内的筛选（用 `Segmented`）。
- 除 Agent 页和模型提供商页的 Agent 对象导航外，不做对象切换（用 `Select appearance="heading"`）。

### 现状

- 只有插件详情的页签传了 `panelId`；收藏、扩展检查器和上下文面板的页签与内容混排，面板没有 `aria-controls` 关联。页签没有 id，面板也无法用 `aria-labelledby` 指回页签。

## 列表行

标准行是 `ListRow`（`components/ui/list-row.tsx`）：高 32（触屏 `no-hover:min-h-11`，44）、横向内边距 10、间距 8、圆角 `control`、悬停 `bg-hover`、选中 `bg-active` 且文字 `fg`、禁用按 foundations §9。依次是前置图标（`leading`，16，`fg-3`）、标题（`children`，单行截断）、`meta`（`text-xs tabular-nums fg-3`）、`trailing`（不可交互的装饰，如箭头）、`actions`（可交互的尾部操作）。

- 选中状态由调用方传对应的 ARIA：`aria-current="page"`（导航）、`aria-pressed`（开关）、`aria-selected`（列表框）。
- 带 `actions` 的行渲染成 `role="button"` 的 `div`（按钮里不能嵌按钮），Enter 与空格由行自己响应，落在内部控件上的按键不触发。不带 `actions` 的行是 `<button>`。
- `RowActions` 与 `rowReveal` 把「指针停留、键盘进入（`:focus-visible`）或菜单打开时出现，触屏常驻」写成一处；隐藏时仍占位、不拦截点击。`rowConceal` 给同格里让位的内容（如时间）。命名分组固定为 `group/row`。
- 内容放不进上述插槽的行可直接用 `listRowClass`（`SessionInfo.tsx` 的 `infoRow` 即 `listRowClass` 加 `text-fg`）。

保持独立的三种：

- `menuItem`（浮层）内边距 8（桌面）/ 12（手机），仅与标准行的高度、圆角对齐。
- `SettingsLinkRow` 最小 48，是卡片内的整宽分隔行，与 `SettingsRow`（`py-3.5`）同类；行本身不画圆角，悬停与焦点是内缩的圆角块（[模式](../patterns.md) §1.3）。
- `Disclosure` 是转录里的折叠行，高度随文字缩放，不属于列表行。

设置导航在手机上仍是 48 高的整行列表（`SettingsPage.tsx` 手机分支），那是另一种版式，不是 `ListRow`。

### 现状

- `SessionRow` 以 `ListRow` 为外壳，保留自己的「时间与操作同格」布局和 `RowMenu` 触发器（24 见方，悬停 `bg-active`），尚未换成 `Button size="icon-sm"`。
- `SessionInfo.tsx` 的 `infoRow` 仍被 `session/SessionWorkActions.tsx`、`session/marks.tsx` 以类名使用，尚未换成 `ListRow`。

## Tile（卡片网格）

一组可挑选、每项要看说明才能分辨的对象排成的卡片，比如插件。实现在 `components/ui/tile.tsx`。

### 用途

- 用于：看板档正文里的目录，每项有标志、名称、一两句说明和自己的控件（开关、安装）。
- 两种排法：`card`（默认）是带边框的卡片，两行说明，页脚放事实图标，用于读者要读说明、看能力才能分辨的条目，如服务状态；`row` 是分组卡片（`SettingsGroup`）里的整宽分隔行，一行说明，用于读者多半认得、要扫一眼找到再开关的条目，如插件页（已安装和插件源都用它）。
- 不用于：只靠名称就能分辨的条目（用 `ListRow`）；设置项（用 `SettingsRow`）；单选（用 `SettingsThumbChoice`）。

### 结构

`TileGrid` 按自己的宽度排列：一列，512 起两列，768 起三列，间距 12。卡片 `rounded-card`、`border-line`、底 `bg-elevated`、内边距 16，平面无阴影。从上到下：40 见方的标志（`rounded-container bg-muted`）与标题（`text-sm font-medium fg`，可跟一枚 `Badge`）、`meta` 一行（`text-xs fg-3`）；说明 `text-xs fg-2`，最多两行；页脚在底部对齐，左边是 `facts`（14 的图标，`fg-4`，每个带 `Tip`），右边是 `actions`。

`row`：放在 `SettingsGroup` 卡片里，组名是卡片上方的 `text-xs fg-3`，行与行之间是卡片的分隔线。行像 `SettingsLinkRow` 一样伸到卡片两边，内边距 16 × 10（窄屏 12），高约 56；悬停和焦点是内缩的圆角块，不铺满整行（[模式](../patterns.md) §1.3）。多组用 `TileColumns` 排：一列，768 起两栏，每栏按高度依次填充，组间距 24。从左到右：32 见方的标志（`rounded-control bg-muted`，图标 18）；标题（`text-sm font-medium fg`，可跟 `Badge`）与一行说明（`text-xs fg-3`，截断）；行尾 `actions`，按[列表行的尾部操作](../patterns.md)处理：常态下的控件（如已启用插件的开关）包一层 `rowReveal`（加在外层，不加在控件上：控件禁用时自己的 `opacity-50` 会盖过隐藏），悬停、键盘进入或触屏时才出现；要用户注意的控件（停用后的开关、「更新」）常驻。没有 `meta` 和 `facts`：版本、来源、权限放在详情里。要提醒的状态替换说明那一行，`warning` 或 `danger` 色。

标志用对象自己的图标（Agent 标志、视图图标）；没有时用名称的第一个字，不在同组每行重复同一个通用图标（[插件界面](../plugins.md) §5）。

### 状态

悬停时卡片边框换 `line-strong`，行画内缩的圆角高亮；标题按钮获得键盘焦点时卡片画焦点环、行画同形的内缩焦点环；禁用时标题不可点，控件各自处理禁用。对象停用（`inactive`，不是控件禁用）时标志降到 50% 不透明度、标题换 `fg-3`，控件不变。

### 键盘与无障碍

标题是 `h4` 里的 `<button>`（卡片放在 `h3` 分组标题下），它的 `::after` 铺满卡片，所以点卡片任何空白处都等于点标题；页脚里只有各个事实和控件在这一层之上，开关和按钮各自可聚焦。Tab 依次经过标题和页脚的控件。`facts` 的图标是 `role="img"`，名称写在 `aria-label`。

### 不要

- 在卡片上再放一个与标题同义的「详情」按钮。
- 把整段权限、说明放进卡片：卡片只放图标和两行说明，完整内容在详情里。
- 在文档档（768）里用 `card`：两列以下不如列表。
- 在 `row` 上再放一个打开详情或设置的图标按钮：点行就是打开。

## 可排序列表（SortableList）

用户自己定顺序的一组行：设置里的侧栏去处、会话视图、侧板视图、以及侧栏的团队成员。设置列表拖行首的把手（或聚焦把手后按方向键）；侧栏列表使用 `drag="row"` + `variant="inset"`，桌面精细指针按住整行超过阈值后浮起拖动、其余行实时让位，单击仍打开该行，行内菜单按钮标 `data-sort-ignore` 不触发拖动。

### 用途

- 用于：顺序本身就是设置、行数在一屏之内的列表。
- 不用于：会话、文件这类按数据排序的列表；要跨区域移动的场合（标签页在两个区之间拖动用 `tabs/useZoneDrag.ts`）。

### 结构

| 部分 | 必选 | 说明 |
|---|---|---|
| 行 | 是 | 调用方自己的行（`SettingsRow` 等）；列表不另加容器，每行外包一层，父级按直接子元素画的分隔线照常 |
| 把手 | 是 | `SortHandle`，放在行首、标题之前；图标 `IconGripVertical` |

### 状态

| 状态 | 外观（语义） | 触发 |
|---|---|---|
| 默认 | 把手 `fg-4` | |
| 悬停 | 把手 `bg-hover`、`fg-2`，指针为抓手 | 指针 |
| 键盘焦点 | 把手 `ring-focus` | Tab |
| 拖动中 | 被拖的行浮起：`bg-elevated`、`shadow-pop`、圆角 `md`，左右各外扩 8；其余行让位 | 按住把手 |

### 交互

| 输入 | 行为 |
|---|---|
| 指针 | 按住把手拖动，只在纵向移动，不超出首尾行；越过相邻行的中线时它让位。松开后行落到空位，再提交顺序 |
| 键盘 | 把手聚焦时 ↑ ↓ 与相邻行交换，焦点留在同一把手上；拖动中 Esc 取消，弹窗不关闭 |
| 触摸 | 把手点击区 44，`touch-action: none`，按住即拖，不必长按；行的其余部分照常滚动 |
| 屏幕阅读器 | 把手名称「调整 X 的顺序」；每次移动后由 `role="status"` 读出「X：第 n 项，共 m 项」 |

- 动效：让位与落位取 `fast`、标准曲线；减弱动效时随全局规则缩短。
- 调用方在同一次渲染里显示新顺序（保存走乐观更新），否则行会先弹回再跳到新位置；一帧内没有回来的顺序视为被拒绝，行回到原位。

### 实现

| 端 | 组件 | 位置 |
|---|---|---|
| Web | `SortableList`、`SortHandle` | `apps/web/src/components/ui/sortable-list.tsx` |
| macOS | `SortableList`、`SortHandle` | `apps/macos/Riffet/Theme/SortableList.swift` |

### 迁移

- [x] macOS 设置的「侧栏」页和「外观」里的检查器视图已迁到 `SortableList`：`DragGesture` 拖把手（行内 `offset` 让位，松手后落位再提交），聚焦把手后 ↑ ↓ 移动，VoiceOver 动作「上移」「下移」；侧栏页按乐观更新保存，不再在保存时禁用控件。macOS 不支持拖动中按 Esc 取消。
- `FolderFavorites.tsx` 的上移、下移在行的菜单里，属于菜单命令，不迁移。

### 不做

- 每行常驻上移、下移按钮：两个按钮占了行尾，保存时整组按钮一起变灰，读起来像闪了一下；方向键在把手上已经覆盖键盘操作。
- HTML5 拖放：纵向列表里拖影是整行截图，落点只能在松手后才知道。
