# 工作室（Studio）

工作室（2026-12 前叫 Code Studio；插件 ID 仍是 `riffet.code-studio`）是一个工作台页面，按 IDE 的窗口布局打开一个项目：中间是标签页和打开的文件或 Diff，四周是工具窗口——左区 Project、Changes，右区 Agent、Structure 与别的插件给项目的视图，下区 Find、Git、Terminal。布局的取舍见 [CODE-STUDIO-LAYOUT.md](CODE-STUDIO-LAYOUT.md)。它面向在 Android Studio 里只用来看代码的场景：大仓库（大型 Android 单体仓：38.6 万个文件、2249 个 Gradle 模块）在 Studio 里同步和索引都很重，这里不需要 Gradle 同步，也不编译。

状态：**服务端与 Web 已实现（第一版）**；Mac 与手机不做（见「各端」）。

## 1. 组成

| 部分 | 位置 | 职责 |
| --- | --- | --- |
| 路径、全文与声明索引 | `crates/riffet-index`、`apps/server/src/workspace/index-engine.ts`（遗留回退：`apps/server/src/workspace/symbols/`） | 原生独立 Rust 守护进程 `riffet-index`（见 [RIFFET-INDEX.md](RIFFET-INDEX.md)）承接路径模糊搜索、全语言不可变 `mmap` Trigram 全文/正则索引，以及 8 门语言（Kotlin、Java、TypeScript/TSX、JavaScript/JSX、Rust、Python、Go）原生 Tree-sitter 声明索引、单文件大纲与 Android 资源索引；缺失二进制或 `RIFFET_INDEX_BACKEND=legacy` 时回退至 `symbols/` 的 SQLite + WASM 子进程（仅 Kotlin/Java） |
| 跳转与引用 | `apps/server/src/workspace/code-nav.ts` | 原有的基于搜索的导航；原生索引就绪时先查声明索引并经跨语言 `word_files`（Trigram 倒排）收窄引用候选文件 |
| 接口 | `apps/server/src/routes/workspace.ts` | `/api/projects/:id/code/{symbols,outline,index,modules,definition,references}` |
| 契约 | `packages/contracts/src/workspace.ts` | `CodeSymbol`、`CodeOutline`、`CodeIndexStatus`、`CodeModules` |
| 宿主组件与写服务 | `apps/web/src/plugins/CodeFile.tsx`、`apps/web/src/plugins/host.ts` | `UiKit.CodeFile`、`UiKit.FileIcon` 与 `PluginHost.workspace`：复用文件面板的 CodeMirror 6 + Shiki、共享草稿池（`fileDrafts`）、乐观锁保存与 `unifiedMergeView` 冲突合并、按文件 LRU 保活的 `EditorState`（切标签保留撤销栈、折叠与选区），以及文件增删改名与回收站撤销 |
| 页面 | `plugins/riffet/code-studio`（内置插件 `riffet.code-studio`） | `main` 位置的单实例视图 |

数据与读文件由核心提供，页面放在内置插件里，可以整体关掉。插件经 `WebPlugin.access.requests` 只声明项目的 `files`、`file`、`find`、`search`、`code/` 与 `git/` 路由；声明了 `git/status` 的插件另得到 `PluginHost.git`（应用的 Git 状态流，与会话的 Git 面板共用一份）。

## 2. 页面

- 页面读的是哪台服务器上的哪个项目，写在页头标题之后（`ViewProps.header`）：`工作室 › 服务器 ▾ › 项目 ▾ › 分支 ▾`，只有一台服务器时不显示服务器，不是 Git 仓库时不显示分支。两个菜单分开选（项目多时不用在一张合并的长列表里找；每台服务器记住自己上次打开的项目）。服务器用链接的名称（设置里填的那个，如 `Devbox xxx`），不用别名（短代号）；离线的列出但不可选。项目菜单末尾是 Open Folder…，打开那台服务器上任意目录：与新会话的「选择其他目录」同一套（本机屏幕上用系统选择器，否则是应用内的目录浏览器，可换服务器），目录还不是项目时登记为项目（`SessionService.openDirectory`）。选一台还没有项目的服务器时直接打开目录浏览器。旧宿主没有页头位置时，两个选择框退回到树的上方。
- 工具窗口（`web/toolWindows.tsx`）：编辑区左、右、下各一个区域，一个区域一次显示一个窗口。入口是两条 32 宽的图标栏：左栏上半组开左区，下半组（贴底）开下区；右栏开右区。点图标打开，再点收起；当前显示的托底，Changes 带改动数、Terminal 带正在跑命令的终端数。图标与窗口头的「…」菜单（右键图标也是）有 Move to ▸ Left / Right / Bottom 与 Hide；换过区域的窗口，图标随之换到那一侧。下区只占编辑区那一列，左右区拉到底。
- 打开过的窗口在页面里保持挂载、隐藏，换窗口或收起区域后回来，勾选、提交信息、日志的筛选、终端和会话都还在；换区域会重新挂载。查找类动作打开 Find，作者标注里点提交打开 Git，二者不互相顶替。
- 窗口头高 36，与标签行对齐：窗口名（Agent 是会话选择器）、窗口自己的工具、「…」与收起。标签行行首是后退、前进，中间是标签，行尾是搜索。
- 区域尺寸都能拖边缘调整（`UiKit.ResizeHandle`，双击复原）。每个区域显示哪个窗口、每个窗口在哪个区域、尺寸，对所有项目共用，记在本浏览器（`riffet.code-studio.layout.v1` 的 `open`、`placement`）；没有记录时沿用改版前左栏、右栏的开合。
- 窄屏（< 768）没有图标栏：标签行行首的按钮列出全部窗口，选中的那个盖住整页，从里面打开文件后收起。
- 模块与目录树：左栏采用侧栏底色（`bg-sidebar`）与中间代码画布拉开层次；构建文件（`build.gradle`、`package.json` 等）所在的目录按路径嵌套，只通向一个东西的目录并成一行。展开模块后依次是 `manifests`、源码根（`java`、`kotlin`，只含一个目录的包并成 `com.example.app` 一行；非 `main` 的源码集标在名字后）、`res`、`assets`、嵌套模块、其他目录和构建脚本。目录在展开时才读，列表只画看得见的行。目录树与标签采用统一 16×16 双色精工图标（`fileIcons.tsx`，JetBrains New UI / Zed 风格：区分展开/收起文件夹、模块右下角实心角标、源码/资源/包/清单及主流语言与 Gradle/XML/JSON/YAML 等语义色微标，全部绑定主题语义变量）；非活跃行文字退至 `fg-2`、低优先级目录（`build`、`log`、点文件等）弱化至 `fg-3`，缩进线在悬停时显现并高亮当前文件所在父目录的活跃链路，行尾显示未保存圆点与目录悬停快捷新建入口。
- 树的键盘：↑↓ 移动，→ 展开或进入，← 收起或回到上一级，Enter 打开并保留标签，空格预览，Home/End、PageUp/PageDown 跳转。右键：文件是打开、复制路径、引用到会话；目录是在此目录内搜索（Find in Folder，搜索弹窗的范围多一个该目录）、复制路径。
- 标签：当前标签下划线（`UnderlineTabs` 的样式）。单击树或查找结果打开的是预览标签（名字斜体），下一次这样打开会替换它；双击标签或树、Enter、或从它里面跳走后保留。新标签开在当前标签右边；关闭当前标签时左边的接上。中键关闭，右键：关闭、关闭其他、关闭右侧、关闭全部、保留、在树中定位、复制路径、引用到会话。回到一个标签时停在上次看到的位置。
- 搜索：一个弹窗（`UiKit.QuickPanel`，与 ⌘P、⌘K 同一种），连按两次 Shift 或标签栏的搜索按钮打开。页签 All、Classes、Files、Symbols、Text、Actions，Tab / ⇧Tab 切换，查询在页签之间保留，再打开时选中上次的查询。
  - All 列出类、文件、符号与命令各前几条；查询为空时 All 与 Files 列出最近打开的文件。
  - 类名按整名、前缀、驼峰首字母（`FF`）和名字里后面的词（`Fragment` 找到 `FeedFragment`）匹配，符号只按前三种。`Name:120`（或 `Name:120:8`）打开到该行，`:120` 跳到当前文件的那一行。
  - Text 是 Find in Files：区分大小写（⌥C）、整词（⌥W）、正则（⌥X）、文件类型（`*.kt, *.java`，遵守 `.gitignore`）、项目或当前文件所在模块；下方预览选中的那一处。⌘/Ctrl+↵ 把全部结果放进底部面板。
  - 不把「没搜完」写成「没有」：索引没建好时类与符号给出提示；文本搜索到了时间或大小上限、有文件读不了、或还有更多结果时，列表末尾写明；搜索失败显示原因。
  - Actions：定位、引用到会话、作者标注、跳到行、后退、前进、最近文件、每个工具窗口的 Show …、切换视图、折叠树、重建索引、关闭全部标签；有快捷键的在行尾写出。
- 编辑与读文件：服务端支持 `file-write-v1` 时，桌面端打开项目内 UTF-8 文本文件默认可编辑（触屏设备默认只读，状态栏可随时切换只读锁）；与侧栏文件面板共享未保存草稿池与离开页面守卫。支持多光标（`⌘/Ctrl+D` 逐个选中下一个词、Alt 拖拽列选）、括号与引号自动闭合/包裹选区、智能换行缩进、按语言切换行注释（`⌘/Ctrl+/`）、行上下移（`Alt+↑/↓`）、复制行（`Shift+Alt+↑/↓`）、删除行（`⌘/Ctrl+⇧+K`）、撤销/重做与软换行（`⌥/Alt+Z`）。切换标签时按 `FILE_BUDGET.draftsKept` 上限缓存 `EditorState`，切回保留撤销栈、折叠和选区。保存（`⌘/Ctrl+S`）与全部保存（`⌘/Ctrl+⇧+S`）均携带打开时的内容哈希；外部改动（如 Agent 写入）在无草稿时静默跟随磁盘，有草稿时在编辑器顶部给出警告条，支持 `unifiedMergeView` 逐块比较合并、采纳磁盘版本或覆盖保存。编辑态点击行号选中整行（`Alt+Click` 或右键仍可引用到会话）。预览标签一旦修改立即转为保留标签，关闭未保存标签先确认。
- 路径栏：文件路径后接光标所在的声明（类 › 方法），点击声明项直接弹出当前类成员或同级符号下拉菜单（零宽度占用即可快速跳转）；行尾是保存（有未保存修改时）与引用到会话。
- 分屏编辑：按 `⌘/Ctrl+\`、在文件/标签右键菜单选 `Open to the Side` 或从 Actions 面板打开右侧并排编辑窗，可独立切换文件并共享同一份草稿池，两处修改实时同步。
- 右区默认收起，把完整宽度留给代码；从右栏图标打开 Agent、Structure（柔和圆角符号微标，属性弱化降噪）或别的插件给这个项目的视图（Android 构建、Logcat 等）。
- 文件树操作：服务端支持写入时，项目树顶栏 `+` 菜单与右键菜单提供 `New File…`、`New Folder…`、`Rename…`、`Delete`；重命名同步更新已打开的标签、分屏、草稿与编辑器状态缓存，删除走 24 小时回收站并在 toast 提供撤销。
- 跳转：⌘/Ctrl 点击标识符或 F12 跳到声明；有多处时在底部列出；在声明本身上列出引用。⌥F7（或 ⇧F12）查引用，结果可在模块与项目之间切换。右键标识符：跳到声明、查引用、在文件中搜索这个词、引用这一行到会话、作者标注。
- 后退与前进：每次跳转（声明、查找结果、搜索、换标签、树里打开）记下离开的位置，⌘[ / ⌘]（Mac 另有 ⌃- / ⌃⇧-；其他系统 Alt+← / Alt+→）或标签行行首的箭头往返；同一文件里相距不到 10 行的不重复记。换项目时清空。
- 路径栏：文件路径后接光标所在的声明（类 › 方法），点一级跳到它；行尾是引用到会话。在树里定位在树的标题行（两种读法都展开到该文件）。点行号引用那一行。Agent 窗口选着一个会话时，引用写进那个会话的输入框并打开 Agent 窗口（`NavigationService.quote` 的 `sessionId`），页面不动；否则转到该项目的新会话页并加进输入框。
- 工具窗口与页头任务栏：
  - 页头最右侧是宿主的「管理插件」图标按钮；其左侧通过 `ViewProps.headerActions` 放置通用的 `UiKit.ProjectTaskBar`（桌面端），按 IDE 顶栏方式展示当前项目主任务提供方的共享参数选择、顶层图标动作（如 Run、Build APK、Gradle Sync 等，含接管插件增改的顶层动作）、运行中停止按钮与分组动作菜单，以及其余工具视图（如 Logcat、Configs）的快捷图标。与右区的视图共享同一份参数选择与任务确认弹窗；点击启动或运行中图标时打开对应的窗口并定位到该任务日志。
  - 别的插件给这个项目的视图各是一个右区窗口——Android 构建插件（`riffet.android`）的 Android、Logcat、Configs，以及接管它的定制构建插件改过的同一套动作。列哪些与会话侧栏一样判断（项目类型、在侧栏里隐藏的不列，只取按项目的视图），图标按插件声明的顺序排在右栏。视图的实例与侧栏的是同一个，任务属于服务端，换窗口或离开页面只停它的轮询。显示 Agent 或插件视图时右区至少 340 宽（这些视图按侧栏的 320 起做）。视图里打开的文件（构建错误的文件与行）在这里的标签里打开（`ProjectView.onOpenFile`）：绝对路径在项目根下的换成项目内路径，在项目外的提示打不开。Actions 里每个视图有一条「Show …」。接口是 `useProjectViews(projectId)`、`UiKit.ProjectView` 与 `UiKit.ProjectTaskBar`（[插件界面](design/system/plugins.md) §4）。
- 结构：当前文件的声明成树，类型可收起，每层有缩进线，种类字母按代码里同类名字的颜色着色。光标（没有光标时是首个可见行）落在哪个声明里就标出并滚到哪个：服务端给类型与函数带结束行（`CodeOutlineItem.endLine`），所以落在两个方法之间时不会误标前一个。
- 查找结果（Find 窗口）：按文件分组、可收起，行里标出匹配处；↑↓ 逐条打开（文件行跳过），←→ 收起展开，Esc 收起窗口。收起后从图标栏回到上一次的结果；还没有结果时窗口里是全文搜索与 Search Everywhere 两个入口。
- 状态栏：左侧为索引状态与未保存文件计数（点击全部保存），右侧为光标行列与多选区/字符计数（点击跳到行）、缩进风格切换（`Spaces: 2/4`、`Tabs: 2/4`）、行尾（`LF`/`CRLF`）、软换行开关与只读/可编辑锁。
  - 索引：建库或核对时转圈并写百分比，平时写符号数。点开是详情（`UiKit.Popover`）：进行到哪一步（列文件、解析、压缩库，服务端的 `CodeIndexStatus.phase`）、文件进度条与已做/总数、符号数、上次建好的时间、按最近一分钟的速度估算的剩余时间、失败原因，以及「只在页面可见时运行」和重建按钮。详情开着时每秒取一次状态，关上后回到每 5 秒。
  - 分支（页头，`BranchWidget.tsx`）：点开列出 Git 命令（见 §3.2）与本地分支（当前的打勾在最前，签出在别的工作树里的不可选），选一个即签出（`POST .../git/switch`，与 Git 面板同一个接口：会话正在改这个项目时、或未提交的改动会被覆盖时服务端拒绝并说明原因），下面是复制分支名与提交哈希。HEAD 一变（在这里签出，或别处提交、签出后回到页面），打开的文件、结构和树都重读，位置不变；模块列表变了才换。
- 没有打开文件时，编辑区列出几个入口与它们的快捷键。
- 双击标签：预览标签变成保留的标签；其他标签最大化编辑区（收起全部区域），再双击或 Esc 复原。打开任一窗口（含新的查找结果）时自动复原。双击查找结果的一行，在保留的标签里打开。
- Esc 在页面里归读代码的人（关查找、退出最大化），不会关掉整个页面（页面层只在 Esc 没被处理时关闭）。
- 右键菜单（`menus.ts`，用 `UiKit.ContextMenu`，子菜单是 `MenuEntry` 的 `submenu`）：每处显示文件、行或符号的地方给同样的分组、同样的顺序——先导航与查找，再复制，再 Git 与折叠子菜单，最后引用到会话。浏览器自带的右键菜单在页面里不出现（代码区经 `CodeFile.onMenu`）。
  - 代码（任意位置，含行号）：Go to Declaration、Find Usages（在标识符上时）；在文件中搜索选中文字或光标处的词、Find in File（⌘F）；Copy（有选区时）、Copy Path/Reference ▸（项目内路径、绝对路径、文件名、带行号的路径；在声明自身上时加限定名 `包.类.成员`）、Select All；Folding ▸（光标处折叠、展开，全部折叠、展开）；Git ▸（作者标注、Compare with HEAD）；引用这一行到会话。
  - 文件（树、标签、路径栏的文件名、查找结果的文件行）：打开；Kotlin / Java 文件按文件名查类的引用；在所在目录内搜索；在树中定位；Copy Path/Reference ▸；Git ▸；引用到会话。标签另有关闭、关闭其他、关闭右侧、关闭全部、保留、最大化、重新打开刚关闭的标签（记最近 20 个）。
  - 目录、模块、包（树、路径栏的目录段）：在此目录内搜索；Open in Terminal（在这个目录开一个 shell，见 §2.1）；Copy Path/Reference ▸。树的空白处：定位当前文件、全部折叠、View ▸（Modules / Files）、整个项目的搜索与复制。
  - 结构和路径栏里的声明：跳过去、查引用、在文件中搜索名字、复制限定名或带行号的路径、引用到会话。
  - 查找结果的一行：打开、在新标签打开、复制这一行、Copy Path/Reference ▸、引用到会话；空白处：全部展开、全部收起、关闭。
  - 作者标注那一栏：Show Commit、复制提交哈希、Close Annotations。
  - 状态栏：索引处重建索引；行列处跳到行、复制带行号的路径。
  - 图标：菜单的每一项都带图标，与应用其余菜单一致；子菜单里的项不带（它们是打开它那一行的变体，同一个图标排一列没有信息）。
- Git ▸ Show Diff 打开这个文件的 Diff 标签（HEAD 对磁盘，见 §3.1）。
- 没有做的：强推、合并与变基（交给终端）、提交前的代码检查、按行勾选提交（用会话 Git 面板的按行暂存）、Refactor（引用已能写进 Agent 窗口的会话，还缺把「重命名某符号」之类写成一句话的入口）、Open In（外部编辑器、访达只对本机项目有意义）。单个文件的历史在 Git Log 里有（§3.2），大仓库上要十几秒。
- 快捷键只在页面内生效：⇧⇧ 打开搜索（All），⌘/Ctrl+O 找类，⌘/Ctrl+⇧+O 找文件，⌘/Ctrl+⌥+O 找符号，⌘/Ctrl+⇧+F 全文搜索，⌘/Ctrl+E 最近文件，⌘/Ctrl+L 跳到行，⌘[ / ⌘] 后退前进，⌥0 开关 Changes；光标在文件里时 F12、⌥F7、折叠键。工作台的切换终端（⌃`）在页面可见时开关 Terminal 窗口，而不是工作台的终端区（`PluginHost.commands`）。⌘B 留给工作台的侧栏开关。
- 页面文字整块英文，与 Git 面板、Trace 相同；只有页面名（导航与页头）随应用语言：中文「工作室」，英文 Studio。

打开的标签、预览标签、当前文件、最近打开的文件、文本搜索的选项、树的读法和 Agent 窗口显示的会话按服务器与项目记在这个浏览器里（`localStorage` 的 `riffet.code-studio.v1`），不同步。

## 2.1 Terminal 与 Agent 窗口

- Terminal（下区）：这个项目的 shell 终端，宿主的 `UiKit.ProjectTerminals`（`apps/web/src/plugins/ProjectTerminals.tsx`）。和工作台终端区是同一批（`lists.terminals`，`POST /api/terminals` 的 `kind: 'shell'`），在这里开的在终端区也看得到；新建、关闭的规则与终端区相同（`use-terminal-actions.ts` 的 `embedded` 模式不动终端区的开合与选中）。目录右键 Open in Terminal 在那个目录开一个（项目相对路径由宿主接成绝对路径）。窗口收起或页面隐藏时只停画面订阅，shell 按终端服务的回收规则处理。
- Agent（右区）：这个项目的一个会话，宿主的 `UiKit.Conversation`（`apps/web/src/plugins/Conversation.tsx`）。有会话时画的是工作台窗格同一套会话视图（`renderWorkspaceSession`，页头换成窄行，只留提示与对话/终端切换），没有时是新会话的输入框（目录固定为这个项目，Agent 与模型照常选）；发出第一条后窗口切到新会话。窗口头列出这个项目最近 30 个未归档的会话与「New conversation」，旁边的按钮在工作台打开它。显示哪个会话记在本浏览器（C 类）；会话本身属于服务端，Agent 是唯一写入方。窗口隐藏时会话视图卸载，与工作台不在屏幕上的会话相同；工作室盖在工作画布上时画布不挂载，同一会话不会同时有两份视图。会话里打开的文件在工作室的标签里打开。

## 3. 索引

- 位置：数据目录下 `code-index/<项目根路径的哈希>.db`，可随时删除，下次查询时重建。
- 何时建：只在工作室可见时建。页面每 `CODE_INDEX_BUDGET.watchMs / 3` 续一次「观察」（`POST .../code/index/watch`），索引没有或距上次核对超过 `recheckMs` 时开始建或增量核对；离开页面（切到别的页面、浏览器标签进后台、关闭）时页面撤销观察，或 `watchMs`（15 秒）内没有续约，服务端立即中止建库并杀掉解析子进程，已写完的批次保留，下次接着做。查询（页面的搜索、Files 面板的跳转与引用、Agent 的 `code_*` 工具）只读现有索引，不会开始建或核对。
- 离开页面时页面上进行中的请求都中止：引用与文本搜索（服务端随之杀掉 ripgrep，回到页面重跑）、blame 与提交版本读取（杀掉 git，回到页面接着读）、搜索弹窗；模块列表读过后不重读。
- 新鲜度：索引是上次核对时的内容；用它回答时再加上自上次核对以来变过的文件（与核对时的 git HEAD 比较的差异、核对时就未提交的文件、未跟踪文件），这些文件直接读。取不到这份清单（非 git 仓库、git 超时、超过 `changedFiles`、服务刚重启还没做完第一次核对）时索引不回答「没有」，退回扫描。刚创建且没 `git add` 的文件最长 20 秒看不到。
- 释放：`CODE_INDEX_BUDGET.idleCloseMs` 无人查询就关库；同时打开的库至多 `openIndexes` 个；解析子进程建完即退出，内存全部还给系统。
- 范围：文件清单里的 `.kt`、`.kts`、`.java`，以及 `res/<目录>/<文件>` 形式的 Android 资源文件；超过 `fileBytes` 的源文件不解析，但会作为每次成员引用查找的候选。除声明外还存每个源文件出现的标识符（倒排）和资源定义位置。其他语言的结构面板为空，跳转仍走原来的搜索。
- 整词文本搜索走倒排（大型单体仓，索引就绪后，2026-11-23）：`mFollowType`（2 个文件）限 `*.kt,*.java` 整词 39 ms–1 秒（首次含变动文件清单约 1 秒），原先全仓扫描 20 秒仍不完整；`getContext` 读满 50 条 0.2–0.4 秒；事件循环最长卡顿 20–50 ms。`include` 含其他类型或不是整词标识符时仍全仓。文件名搜索（`rankPaths`）改分片后事件循环卡顿由 130–200 ms 降到 8–15 ms，耗时不变（100–250 ms）。
- 文件名候选与未跟踪清单（大型单体仓，51.6 万条路径，2026-11-23）：构建文件名候选原先一次同步算完约 0.75 秒，整个服务停住；现分片让出事件循环，总耗时约 0.45 秒，事件循环最长卡顿 12–18 ms。未跟踪清单改用 `git status -unormal` 加新目录展开，约 2–5 秒（`ls-files -o` 约 15 秒），刷新间隔由 60 秒缩短到 20 秒。内容搜索（限 `*.kt,*.java`、整词、区分大小写）首页 7–11 秒（冷盘），常见词 0.1 秒；找不到的罕见词扫完全仓会撞 20 秒上限，响应标 `incomplete: 'time'`。
- 实测（大型 Android 单体仓，34.1 万个文件：27.6 万个源文件加 6.6 万个资源文件，2026-11-23）：全量建索引约 5 分钟（不含倒排与资源时约 3.5 分钟），库 1.43 GB（其中倒排 157 MB、939 万行；声明 412 万个、资源 32 万行）；服务进程常驻内存建库前后都在 250–350 MB，事件循环最长卡顿不到 1 秒；无变化的核对约 7 秒；类名搜索 1–30 ms；类的引用按 import 收窄时 14 ms（全仓扫描 13 秒以上；之后改为按倒排读，见下）；跳转到库里的类 73 ms。成员引用：罕见方法名 6 ms（ripgrep 16 秒），`onViewCreated`、`getContext` 这类常见名读满 1000 条约 110–140 ms（ripgrep 1.5–2.3 秒，倒排查询本身 13–20 ms）；`R.layout`、`R.string`、`R.id` 与 xml 里的 `@+id` 跳转 0–10 ms。变动文件清单（`changedSince`）：暂存区没变时约 100 ms，2 秒内重复调用走缓存；加上它之后，罕见名引用冷启动约 100–270 ms、常见名读满 1000 条 240–280 ms；库里的类（`Bundle`）定义跳转 105 ms（取不到清单时要扫描全仓，18 秒）。解析子进程的内存主要是 tree-sitter 的 wasm 堆，随解析的文件数增长（1 万个文件约 770 MB，取词与资源解析只多约 13 MB），所以每个子进程解析 `workerRecycleFiles`（1 万）个文件后换掉，建库时四个子进程合计约 3 GB。
- 上限都在 `packages/contracts/src/budgets.ts#CODE_INDEX_BUDGET`。

## 3.1 Git

供行号旁的作者标注、Diff 标签、Changes 窗口、Git 窗口、推送与分支操作用；路由在 `apps/server/src/routes/git.ts`，实现在 `apps/server/src/git/{index,read}.ts`，契约 `GitHead`、`GitFileAtRev`、`GitBlame`，上限 `GIT_READ_BUDGET`。提交详情（`GET .../git/commits/:hash`，`GitCommitDetail`）、分支列表（`GET .../git/refs`）与签出（`POST .../git/switch`）是 Git 面板已有的接口。

- `GET /api/projects/:id/git/head` 返回 `{ branch?, head, short }`（游离 HEAD 没有 `branch`）。不是仓库时 `NOT_A_GIT_REPOSITORY`（422），没有提交时 `GIT_NO_COMMITS`（409）。
- `GET .../git/file?path=&rev=HEAD`：`rev` 只能是 `HEAD` 或 7–64 位十六进制哈希，其他表达式 `INVALID_REV`。一次 `cat-file --batch`；文本超过 `FILE_BUDGET.previewTextBytes` 时截断并带 `truncated`，二进制只带 `binary`，该提交里没有这个文件带 `missing`。
- `GET .../git/blame?path=&start=&end=`：对工作区文件执行 `git blame --porcelain -L`，未提交的行哈希全零（不在 `commits` 里）；范围超过 `blameMaxLines` 时从 `start` 起截断，超过文件行数时截到文件末尾，返回的 `end` 是实际范围。超过 `blameMs` 杀掉子进程，返回 `GIT_TIMEOUT`（504）；大型单体仓上整文件 blame 超过一分钟，120 行的窗口冷缓存 4–21 秒，同一窗口再读约 4 秒。
- 同一仓库的 blame 一次只跑一个，后来的排队（至多 `blameWaiting` 个，再多返回 `GIT_BUSY` 429）；请求断开时排队的退出、运行中的子进程被杀。结果按（仓库、HEAD、路径、文件修改时间与大小、范围）缓存在一个按条数、字节和空闲时间限制的 LRU 里，滚回去不再调用 git。
- 不联网：读取都带 `--no-optional-locks` 与 `GIT_NO_LAZY_FETCH=1`（git 2.44 起），部分克隆里缺的对象返回 `GIT_OBJECT_UNAVAILABLE`，不去远端拉。

页面上：
- 状态栏显示分支（游离时显示短哈希）；窗口回到前台或页面重新可见时再读一次。不是仓库或 git 答不上来时不显示任何 git 内容。
- 行号右侧的改动标记：打开文件时读它在 HEAD 的版本（`UiKit.CodeFile` 的 `baseline`），新增的行绿条、改过的行强调色条、删掉的地方一道红线，在浏览器里比对，不再调 git。新文件整篇算新增；二进制或被截断的不标。最近 20 个文件的 HEAD 版本留在页面里。
- 作者标注（Annotate with Git Blame）：右键菜单的 Git ▸ 或 Actions 打开（同一处变成 Close Annotations），只对当前文件，换文件即关。按看得见的行每 200 行一块去读，滚到哪读到哪，同时只有一个在读；未提交的行留空。日期与作者分两段，日期用等宽数字对齐，作者过长时截断作者而不截日期。失败先静默重试一次（被超时打断的那次已经把 git 的缓存焐热），再失败才提示并关掉。
- 点标注的一行，在底部面板打开那个提交（与查找结果同一处）：标题、作者、时间、正文、改动的文件（状态字母、行数），右边是选中文件在这个提交里的改动（父提交与该提交两个版本，用 `DiffView` 画）；来自的那个文件先选中。双击文件打开它现在的版本。二进制或超过预览上限的不画。
- 分支比较用会话的 Git 面板，这里不重做。

### 3.2 提交、Diff 与日志

按 Android Studio 的形态（DECISIONS 2026-12-03）。代码在 `plugins/riffet/code-studio/web/`：`useVcs.ts`（命令与状态）、`CommitPane.tsx`、`DiffTab.tsx`、`GitLogPanel.tsx`、`PushPanel.tsx`、`BranchWidget.tsx`。

- 状态：经 `PluginHost.git`（`useGitStatus`）读应用的 Git 状态流，页面可见时订阅，离开即退订；改动随工作区实时更新。每条命令做完都强制重读状态、HEAD 和分支的 ↑↓。
- Changes 窗口（IDE 的 Commit 窗口，默认在左区，`⌥0` 开关）：Changes（已跟踪的改动，默认勾选）与 Unversioned Files（默认不勾）两组，组头的勾选框管整组；行是状态字母（颜色同 Git 面板）、文件名、目录、行数。单击在预览标签开 Diff，双击或 Enter 保留，F4 打开文件，空格切换勾选，↑↓ 逐个预览。右键：Show Diff、Jump to Source、Show History、Copy Path/Reference、引用到会话、Rollback（行在勾选中且勾了多个时作用于全部勾选的文件）。每组最多画 500 行，多出的写明数量。
- 提交：`POST .../git/commit` 带 `paths`（勾选的文件，改名带上旧名）提交它们在磁盘上的内容，未跟踪的先加入，其余已暂存的内容原样留着（`git commit --only`）；`amend` 改写 HEAD，打开 Amend 时提交信息为空就带出上一条。提交信息按项目存在本标签页（`sessionStorage`），⌘↵ 提交。Commit and Push 提交后直接推送。勾选状态在页面里保留，不存。
- Rollback：先确认（宿主的 `PluginHost.dialogs`），再 `POST .../git/discard` 带 `head: true`：暂存的改动一起撤回到 HEAD，只暂存过的新文件被删除；服务端动手前存检查点。
- Diff 标签：标签键是一个不可能是路径的串（`diffTabs.ts`），与文件标签共用预览、保留、关闭、重开；在 Diff 标签上时「当前文件」为空（路径栏、结构、作者标注不显示）。本地 Diff 读 `GET .../git/diff?base=HEAD`，状态流一变就重读；提交的 Diff 读 `?commit=&from=`。宿主的 `UiKit.CodeDiff`（`apps/web/src/app/panels/CodeDiff.tsx`，CodeMirror 的 `MergeView` 与 `unifiedMergeView`，Shiki 着色）画左右对照或单栏（选择记在布局里），未改的段落收起；F7 / ⇧F7 跳差异，F4 或双击右侧一行打开文件到那一行。本地 Diff 每块有回滚控件（左右对照时是两栏之间的 »，单栏时是删除行上的 Rollback），经 `POST .../git/lines`（`action: discard`、`base: HEAD`，带 Diff 的 `version`）只改这一块；文件在读 Diff 之后变过，服务端拒绝（`GIT_DIFF_STALE`），Diff 重读。只读锁打开时不给回滚。
- Git 窗口（默认在下区，标题 `Git  Log`）：左边是本地分支与远端分支（双击签出，远端分支签出为跟踪它的本地分支；右键另有从这里新建分支、复制名字），中间是提交列表（每页 100 条，滚到底读下一页），未过滤时左侧画提交图（宿主的 `UiKit.GitGraph`，与 Git 面板同一套泳道），过滤框按标题、作者、哈希在已读到的提交里筛；HEAD / All 切换只看 HEAD 还是所有本地分支及其上游；文件的 Show History 打开只含这个路径的日志（`GET .../git/log?path=`），标签可清除。右边是选中提交的标题、正文、哈希、作者、时间和改动的文件，文件单击在预览标签开这个提交的 Diff，双击保留。窗口窄时（放到左右区）分支列表隐藏，提交详情排到列表下方。作者标注里点一个提交（Show Commit）打开 Git 窗口并选中它，读到的页里没有这个提交时把它单独显示在列表顶上，来源文件在改动列表里标出。HEAD、上游或 ↑↓ 变了就重读。
- 页头的分支显示 ↑（待推送）↓（待拉取）。菜单：Update Project（`POST .../git/pull`，只快进，分叉时服务端拒绝并说明）、Commit…、Push…（`⌘⇧K`）、Fetch、New Branch…（宿主的输入框，从 HEAD 新建并签出）、Show Git Log，然后是本地分支（选中即签出）、远端分支（前 20 个）、复制分支名与哈希。
- Push…：Changes 窗口头的 ↑ 按钮（带待推送数）弹出，列出 `GET .../git/log?outgoing=true` 的提交（至多 100 条）与目标（上游，或远端同名的新分支），Push 不强制，首次推送设上游。

## 4. 多服务器

项目文件属于 A 类工作对象；Terminal 窗口的 shell 与 Agent 窗口的会话也是 A 类，建在项目所在的服务器上，沿用 `/api/terminals` 与会话路由已有的链接登记。页面列出所有互联服务器的项目（按服务器分开选，见「页面」），请求经按对象选服务器的请求层发到项目所在的服务器，原生 `riffet-index` 路径/Trigram/8 语言声明索引建在那台服务器上，Agent 的 `code_find`、`code_grep` 及全部 `code_*` 工具也在项目所在服务器上执行；链接策略沿用 `/api/projects` 前缀的 `serve`。打开的标签等记录属于 C 类，只在本浏览器。

## 5. Agent 工具

内置插件 `riffet.code-studio` 声明工具组 `riffet.code-studio/code`（前缀 `code_`），把同一份索引给 Agent，与 `riffet.browser/browser` 一样在输入框「技能与工具」里按会话选择，选了才出现在这条会话的 Riffet MCP 里。实现在 `plugins/riffet/code-studio/tools.ts`，经 `host.code`（`PluginHost.code`，核心的只读代码导航，见 [PLUGINS.md](PLUGINS.md)）取数，不自己读文件。

| 工具 | 参数 | 回答 |
|---|---|---|
| `code_find` | `query`、`path?`、`limit?`（至多 40，默认 20） | 路径模糊匹配：`file`/`dir` + 项目相对路径（遵守 `.gitignore` 与读取边界） |
| `code_grep` | `query`、`path?`、`caseSensitive?`、`word?`、`regex?`、`include?`、`exclude?`、`limit?`（至多 60，默认 30） | 全语言 Trigram 索引全文/正则搜索：`path:line  行文本`，附 `complete`、`more`、`incomplete?` |
| `code_search` | `query`、`types?`、`limit?`（至多 40，默认 20） | 声明：`kind 名称 path:line (包名)`，好的在前 |
| `code_definition` | `path`、`line`、`word`、`column?` | `path:line  行文本`；`column` 缺省取该行第一个 `word`，同行出现两次时再传 |
| `code_references` | `path`、`word`、`scope?`（`module` 缺省、`project`）、`limit?`（至多 100，默认 40） | `path:line  行文本`，附总数 |
| `code_outline` | `path` | 一个文件的声明及行号，不要索引 |
| `code_index_status` | 无 | 索引状态与规模 |

- 只作用于这条会话所属的项目：没有项目参数，`projectId` 取自会话，经 `host.code` 走与项目路由相同的路径检查（`resolveScopedPath`），读不到项目外的文件。没有项目的会话得到 `NO_PROJECT`。
- 路径是项目相对路径，行列从 1 起；输出是单行 JSON，行文本截到 160 字符，列表有上限并写明还有多少没列出。
- 不把「没答出来」写成「没有」：每条声明/跳转结果带 `indexReady`（索引就绪且覆盖全部文件）与 `index`（`ready`、`building 35%`、`failed`、`partial` …），引用与 `code_grep` 另带 `complete`（`code_grep` 附 `more`/`incomplete`）；`code_search` 在索引没好、失败或被截断时附 `note`（如「Index building 35%; results may be missing, fall back to rg」）；跳转与引用在索引没好时由核心扫描项目作答，所以只在跳转为空（「confirm with rg」）或引用超出预算（`complete: false`）时附 `note`。Agent 的调用不会开始建索引：没建过时 `note` 说明索引只在工作室打开时建，让它退回 rg。
- 描述里写明：大型仓库优先用 `code_find`、`code_grep` 与 `code_*` 替代 `find`/`grep`/`rg`；原生 `riffet-index` 覆盖 8 门语言（Kotlin、Java、TypeScript/TSX、JavaScript/JSX、Rust、Python、Go）的声明与大纲、Android 资源以及全语言 Trigram 检索；回退至遗留模式时声明与大纲仅覆盖 Kotlin、Java 与 Android。
- 多服务器（[规范](guide/multi-server.md) §2）：属于 A 类工作对象。工具在会话运行的服务器上执行，查那台服务器上的项目与它的索引；没有跨服务器的参数，也不查别的项目（§3.6：普通会话的 Riffet MCP 不提供经链接的工具）。工具组的作用范围随 `agentTools` 的登记（对象）；对端离线时会话本身不可用，工具随之不可用。

## 6. 各端

- Web：已实现。
- Mac：W 类（会话中会读到的代码），暂不做原生页面；视图只声明 `web`。
- 手机：不做。手机上读代码用文件面板。

## 7. 不做

调试器、布局预览、实时编译诊断、重型跨文件 AST 重构、LSP（kotlin-lsp 要导入 Gradle 模型，2800 个模块的仓库不可行）、借 Android Studio 的索引（要 Studio 开着）、自动保存/静默覆盖（并发 Agent 修改场景下不安全）。
