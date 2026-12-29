# 输入

取得一个值的控件：`Input` `Textarea` `Field` `Select` `Switch` `Segmented`（`apps/web/src/components/ui/controls.tsx`），以及 `SearchField` `SecretInput` `Checkbox` `RadioGroup` `Slider` `ColorPicker`（同目录各自的文件）。画面在 `/design/components/inputs`。选用规则（值、视图、对象各用哪个）在 [patterns.md](../patterns.md) 的选择一节。

字段共用 `fieldClass`（`controls.tsx:9`）：`rounded-control`、`border-line-strong`、`bg-elevated`；悬停边框加深；聚焦时边框 `accent`，外加 `ring-3 accent/15`；禁用不透明度 50%。

## Input

### 用途

单行文本。

### 变体与尺寸

| 写法 | 用于 |
|---|---|
| 默认 | 标题、名称 |
| `className="pl-8"` 加定位的图标 | 搜索、路径；图标 `size-3.5 text-fg-4` 绝对定位在 `left-2.5` |
| `className="font-mono text-xs"` | 路径、命令、标识符 |

高 32；`no-hover` 下最小高 44。

### 状态

默认、悬停、聚焦、禁用。没有错误样式：校验失败给 `Field` 的 `error`（字段下方的 `role="alert"` 文字，并给控件 `aria-invalid` 与 `aria-describedby`）。

### 键盘与无障碍

原生 `<input>`。没有可见标签时必须有 `aria-label`；有标签用 `Field`。

### 文案

占位符是示例或动作（「搜索会话」），不重复标签。

### 不要

- 用占位符当标签。
- 自己拼搜索图标与清除按钮：用 `SearchField`；其他前缀结构（输入框内的标签）没有对应组件，先补组件。

## Textarea

### 用途

多行文本。`fieldClass` 加 `min-h-20 resize-y py-2 leading-5`。

### 状态与无障碍

同 `Input`。输入框（Composer）的草稿区是另一个实现，不是 `Textarea`（`app/session/Composer.tsx`）。

### 不要

用 `Textarea` 做自动增高的聊天输入；那是 Composer 的职责。

## Field

### 用途

给控件加标签与说明。`<label>` 包住控件，点击标签聚焦控件；`label` 为 `text-sm font-medium`，`hint` 为 `text-xs text-fg-3`。

### 文案

`label` 是名词（「工作目录」）；`hint` 只写用户推断不出的信息（保存位置、格式限制），一句。

### 现状

- 设置页不用 `Field`，用 `SettingsRow`（标题在左、控件在右，`app/settings/SettingsLayout.tsx:6`）；`Field` 用在对话框与编辑页的表单里（`AddProjectDialog.tsx`、`automations/AutomationEditor.tsx`）。
- 没有必填参数；`error` 已在成员、插件源、链接、模型参数与辅助预览等表单使用。

## Select

### 用途

从 5 个以上、或数量随数据变化的选项里选一个值；对象切换用 `heading` 外观。

### 变体与尺寸

| `appearance` | 画法 | 用于 |
|---|---|---|
| `field`（默认） | 字段外观，右侧 `IconChevronDown` | 表单值 |
| `inline` | 无边框、`text-xs`、`fg-3`，24 高，触屏 44。悬停和打开时显示底色 | 列表标题或工具栏里切换范围。可用 `triggerLabel` 缩短当前值，菜单保留完整选项 |
| `heading` | 无边框、`text-base font-medium`，`-mx-2` 抵消内边距 | 标题位置的对象切换（见 patterns） |

选项可带 `icon`、`detail`（右侧弱化短值）、`description`（选项名下方的多行说明，此时选项行自动转为顶对齐多行布局）、`tone="warning"`（警示色标签，用于高风险档位）、`disabled`；`placeholder` 在值不匹配任何选项时显示；`name` 渲染隐藏的 `<input>` 以进入 `FormData`。

### 状态

默认、悬停、打开（`data-[state=open]` 边框与光晕同聚焦）、禁用。

### 键盘与无障碍

基于 `DropdownMenu` 的 `RadioGroup`：触发器是按钮，`aria-label` 是 `label`，`aria-describedby` 指向当前值；方向键移动、Enter 选定、Esc 关闭，字母键跳转。手机上选项列表是底部面板（`mobileSheet` 默认开），触发器高 44。

### 文案

`label` 是被选的东西（「Agent」），不写「请选择」。

### 现状

- 不是原生 `<select>`，浏览器的表单自动填充与 `<label for>` 不可用；`id` 传给触发器按钮。

## Switch

### 用途

一个即时生效的开关。需要「保存」才生效的布尔值用复选框（见下）。

### 状态

关：轨道 `fg/16%`；开：轨道 `primary`、滑钮 `primary-fg`；禁用不透明度 50%；聚焦 `ring-2 ring-focus`；触屏上命中区为 44 × 44，含支持悬停的设备。

### 键盘与无障碍

Radix `role="switch"`，`aria-checked`；Space 切换。名称来自 `aria-label` 或包住它的 `<label>`。

### 文案

名称写被控制的东西（「显示行号」），不写「启用」「是否」。

## Segmented

### 用途

2 至 4 个固定、标签简短的值；一级视图内部的子视图。总宽超过所在行一半时换 `Select`。

### 变体与尺寸

| `size` | 段高 | 用于 |
|---|---|---|
| `sm`（默认） | 28 | 独立一行 |
| `xs` | 24 | 设置行右侧、浮层里 |

触屏上每段的点击区至少 44 × 44，底槽在点击区内垂直居中（`xs` 高 32，`sm` 高 36），滑块上下各内收 2。Web 和手机插件沿用同一组件。

选项可带 `icon`、单项 `disabled`；窄容器内横向滚动，标签不被压缩。`fill` 让各段等宽，并铺满给它的宽度：标签在上方的表单字段里铺满整行，和上下的输入框对齐；放在设置行右侧、父级按内容收缩时，是按最长标签等宽的一组。宽度不够每段都取最长标签的宽时，长标签保持自己的宽度、其余各段平分剩下的宽度；连各自的标签宽都放不下时横向滚动。不带 `fill` 时每段按自己的标签宽。

### 状态

底槽填 `bg-muted`，不描边。选中块是抬起的滑块：`bg-elevated` 底、0.5px `line-strong` 描边、`shadow-soft`（[基础](../foundations.md)「抬起」），深色模式下取 `fg` 12% 的亮底，在 `--duration-base` 内滑到新的一段，首次显示与尺寸变化时不动画。选中靠滑块的高度表达，不着主题色：`accent-soft` 是半透明淡底，叠在灰色底槽上会混成发灰的淡紫；不要底槽时，只描边的底槽像输入框，和无边的淡底块又不是一套做法。文字：未选中 `fg-2` 400，悬停 `fg`，选中 `fg` 500；每段按 500 的宽度预留，选中时相邻的段不移动。单项禁用不透明度 50%。

### 键盘与无障碍

渲染为 `role="radiogroup"` / `role="radio"` + `aria-checked`（它选的是值，不是视图）；roving tabindex，Tab 只停在选中段；左右方向键、Home、End 只移动焦点，Enter、Space 或点击才选中（APG 的手动激活）。很多调用处在改值时保存或跳转，选中跟着焦点走会让方向键逐项提交；忙时禁用选项也会让焦点丢失。

## SearchField

### 用途

列表与页面顶部的过滤输入：`Input` 加左侧 `IconSearch`（16，`fg-4`，`left-2.5`），`pl-8 pr-8`。`components/ui/search-field.tsx`。

### 变体与尺寸

`size="md"`（32，默认）、`size="lg"`（36，页面顶部的主搜索）；`no-hover` 下最小高 44。`hint` 放右侧，空时显示（如聚焦键 `Kbd`），有内容时换成清除按钮（`Button size="icon-xs" variant="quiet"`，名称「清除搜索」）。

Mac 的列表与页头使用 `RiffetSearchField`，最小高度 28 pt，清除按钮的点击区为 24 pt。搜索范围用作无障碍名称。清除后焦点留在输入框，提交和退出由所在页面处理。

### 状态

同 `Input`。

### 键盘与无障碍

有内容时 Escape 清空并阻止默认；已空时失焦，事件继续交给所在界面。输入法组词期间不响应。必须传 `aria-label`。

### 文案

占位符写范围（「搜索扩展」「搜索收藏的内容、备注或会话」）。

### 不要

- 在浮层的组合框查询行里用它：`QuickInput` 是 `role="combobox"` 的无边框大行，Escape 关闭浮层，见现状。

### 现状

- `CommandPalette.tsx`、`SessionSearchDialog.tsx`、`ImportSessionDialog.tsx` 用 `QuickInput`（`SessionSearchDialog.tsx:29`）：组合框与列表框键盘模型、无边框的整行外观、Escape 属于浮层，不并入 `SearchField`。
- `Sidebar.tsx:445` 是打开搜索浮层的按钮，不是输入框。

## SecretInput

### 用途

API Key、Token、App Secret 等保存在服务器上的凭据。`Input` 加右侧的「显示」「复制」两个图标按钮（`Button size="icon-xs" variant="quiet"`），`font-mono`。`components/ui/secret-input.tsx`。

### 变体与尺寸

同 `Input`。有按钮时 `pr-14`，`no-hover` 下按钮 32、`pr-18`。

### 状态

| 状态 | 表现 |
|---|---|
| 未保存、未输入 | 占位符由调用方给；没有按钮 |
| 已保存、未输入 | 占位符是脱敏尾号（`sk-••••a1b2`，服务端 `secretHint`；24 个字符以上才带厂商前缀）；不足 16 个字符没有尾号，用调用方的占位符 |
| 输入中 | 值是新的草稿，保存后替换已存的值；按钮作用于草稿 |
| 已显示 | 读取已存的值显示为明文，30 秒后或已存的值变化时收起；在明文上改动即成为草稿 |
| 读取中 | 点下的按钮 `busy`，另一个禁用 |
| 读取失败 | `toast.error`；未加密的远程连接、经互联的请求会被服务端拒绝 |

复制成功时复制图标换成对勾。

### 键盘与无障碍

两个按钮可 Tab 到达，名称「显示」/「隐藏」「复制」，显示按钮带 `aria-pressed`。必须传 `aria-label`。

### 文案

不在行说明里写「不会回显」。已保存与否由占位符表达，不另加「已设置」文字。

### 不要

- 业务代码里写 `type="password"` 的 `Input`：用它。
- 把读到的值存进页面状态或缓存：每次显示、复制都经 `POST /api/settings/secrets/reveal` 读取，服务端记入安全记录。
- 首次添加（没有已存的值）时传 `reveal`。

## ShortcutRecorder

### 用途

设置里改一个快捷键：显示当前键帽，激活后录入下一组按键。`components/ui/shortcut-recorder.tsx`。它只管录入状态与键盘处理，组合的含义（冲突、保存）由调用方判断。不用于输入文字，也不用于只读的快捷键列表（那里直接用 `Kbd`）。

### 状态

| 状态 | 外观 | 触发 |
|---|---|---|
| 默认 | 右对齐的 `Kbd` 键帽，高 28，无边框；悬停 `bg-hover` | |
| 录入中 | 强调色边框加 3px 15% 光晕（同 `Input` 聚焦），显示「按下组合键」 | 点击或 Enter、Space |
| 已停用 | `fg-4` 的「未设置」 | 键位为空 |
| 键盘焦点 | 焦点环 | Tab |

### 键盘与无障碍

- 录入中，按键只属于它：阻止默认并不再向上传递，工作台与插件的快捷键在这段时间暂停（`suspendShortcuts`）。只按修饰键时继续等待；组合必须含 Ctrl、Alt 或 ⌘（Mac 的 ⌘、其他平台的 Ctrl 记作 `Mod`）。
- Esc 取消；Tab 离开（失焦即结束录入）；按下可用的组合即结束。
- `aria-label` 是快捷键的名称，`aria-pressed` 表示录入中。触屏 `no-hover` 下最小高 44。

### 文案

只有两句：「按下组合键」「未设置」。冲突、重置、停用由所在的设置行处理：与另一个快捷键相同时在行下显示「键帽 已用于「名称」」与「取消」「替换」（对方失去该组合；整组只读的键没有「替换」），浏览器占用的组合显示「这个组合归浏览器所有」与「取消」。行右侧有「恢复默认」（仅已改动时）与「停用」两个 `icon-xs` 静默按钮；列表头的「全部恢复默认」仅在有改动时出现。

### 不要

- 在业务代码里自己监听按键来录入；也不在这里写键位，键位只在快捷键表（patterns §10）。

## Checkbox

### 用途

随表单确认才生效的布尔值，或多选、批量选择。即时生效的用 `Switch`。`components/ui/checkbox.tsx`（Radix Checkbox）。

### 变体与尺寸

16 见方，圆角 `rounded-xs`；触屏上命中区为 44 × 44，含支持悬停的设备。选中与半选为 `primary` 实心加 `primary-fg` 的勾或横线（主题色，与 `Switch` 一致）。

### 状态

未选、选中、半选（`checked="indeterminate"`，用于覆盖部分选中的全选）、悬停、聚焦（`ring-2 ring-focus`）、禁用（不透明度 45%）。

### 键盘与无障碍

Radix `role="checkbox"`；Space 切换。用 `<label>` 包住复选框与文字，点文字即切换；没有文字时给 `aria-label`。表单里的必填用 `required`。

### 文案

名称写被选中的东西或同意的事（「显示隐藏文件」「信任此插件」），不写「是否」。

### 不要

- 即时生效的开关用复选框。
- 用 `accent-accent` 的原生 `<input type="checkbox">`。Markdown 渲染出的任务列表是内容，不在此列。

## RadioGroup

### 用途

3 个以上、每项需要读一读（带说明）的单选。2 到 4 个短选项用 `Segmented`，更多或随数据变化用 `Select`。`components/ui/radio-group.tsx`（Radix RadioGroup）。

### 变体与尺寸

纵向列表，每行最小高 36（`no-hover` 44）；圆点 16，选中为 `primary` 实心加 `primary-fg` 圆点。选项有 `label`，可选 `description`（一行 `text-xs fg-3`）、`trailing`（行尾的值或操作按钮，不属于可选的标签）、`disabled`。

### 状态

未选、选中、悬停、聚焦、禁用（整组或单项，不透明度 50%）。

### 键盘与无障碍

`role="radiogroup"` + `role="radio"`；Tab 进入当前项，方向键移动并选中（Radix 的行为）。改值会保存的调用处在保存期间传 `busy`、忽略改动，不禁用整组，否则第一步之后焦点就丢了。必须传 `ariaLabel`。

### 文案

选项写名称，说明写差别，不重复名称。

### 不要

- 手写 `role="radio"` 的按钮组。菜单里的单选项（`session/ModelPicker.tsx:51`）是菜单项语义，保持现状，不属于这个组件。

## ChoiceCards

### 用途

一整页只做这一个决定、选项带标志值得看的单选，例如首次引导的「默认用哪个 Agent」（[模式](../patterns.md) §1.5）。设置里的单选用 `RadioGroup`，需要看缩略图的用 `SettingsThumbChoice`。Web `components/ui/choice-card.tsx`（Radix RadioGroup）；Mac `Features/Onboarding/OnboardingComponents.swift` 的 `ChoiceCard`。

### 变体与尺寸

纵向排列，间距 8；每张卡片最小高 64、取 `card` 圆角，1px `line` 描边。左侧可选 40 的方块（`bg-subtle`、`container` 圆角）放标志，中间是名称（`text-sm` medium）和一行说明（`text-xs fg-3`，单行截断），右侧单选圆点 16。

### 状态

未选、选中（描边 1.5px `fg`，圆点实心 `fg`）、悬停（`bg-hover`）、聚焦（`focus` 环）、禁用（不透明度 50%，不可选）。

### 键盘与无障碍

`role="radiogroup"` + `role="radio"`；Tab 进入当前项，方向键移动并选中。必须传 `ariaLabel`。在引导页里回车运行页面的主按钮。

### 文案

名称写选项本身；说明只写读者要知道的状态或差别（「未登录」），不重复名称，所有选项都一样的话（「可用」）不写。

### 不要

- 用在设置或表单里：那里一屏有多项设置，卡片太占地方，用 `RadioGroup`。

## Slider

### 用途

一个数值在连续或步进范围内取值。`components/ui/slider.tsx`（Radix Slider）。

### 变体与尺寸

轨道高 4、`fg/16%`，已选段 `primary`，滑块 16 圆形；控件高 20，`no-hover` 下 44。默认撑满父宽，宽度由父元素定。

### 状态

默认、悬停（滑块阴影）、聚焦（`ring-2 ring-focus`）、禁用（不透明度 45%）。

### 键盘与无障碍

`role="slider"`；方向键按 `step` 调整，Home/End 到端点。必须传 `aria-label`。

### 文案

当前值写在滑块旁的文字里（`tabular-nums text-fg-3`，带单位，如「12 px」），滑块自己不带数字。可恢复默认的用旁边的 `quiet` 图标按钮。

### 不要

- 用原生 `<input type="range">`。
- 需要精确输入的数值用 `Input`，不用滑块。

## ColorPicker

### 用途与结构

为图片和标注选择不透明的 sRGB 颜色。触发器打开 `Popover`，依次放明度与饱和度平面、色相条、HEX 或 RGB 输入框、可用时的屏幕取色按钮和常用色。

### 变体与尺寸

标准触发器显示色样、色值和展开箭头。工具栏用 `compact`，只显示色样。两种形态都显示实际颜色，色样用内描边区分接近背景的颜色。

### 状态与交互

拖动即时预览，松手结束一次调整。移动到无彩色区域时保留色相。常用色选中后加外圈。输入时允许不完整的值，失焦或回车时只接受有效色值，否则恢复当前颜色。关闭弹层时结束屏幕取色。

### 键盘与无障碍

Tab 进入平面后，左右调整饱和度，上下调整明度，Shift 加快调整。色相条沿用滑块的键盘行为。焦点用 `focus` 环标记。读屏可获取当前色值和各轴取值，Esc 关闭弹层。触屏可以直接拖动平面和色相条。

### 文案

无障碍名称使用颜色的用途。常用色显示色样，读屏读出色值。

### 风格取值与实现

Web 各风格共用 `components/ui/color-picker.tsx`。标准触发器高 32，紧凑触发器 28，触屏命中区至少 44。面板宽 256，窄屏使用底部面板。色相条使用 Radix Slider，色域、色样及其指示点按实际 sRGB 颜色绘制。Mac 的标注颜色沿用系统 ColorPicker。Android 与 iOS 原生端尚无图片编辑器。

### 迁移与边界

图片分享的背景、强调色和标注共用此控件。主题编辑器保留可输入透明度的颜色字段。
