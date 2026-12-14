# 工作区双栏分屏（Workspace Panes）

状态：**Web 桌面端已实现**。

> Mac：W 类（工作路径），首期仅在 Web 桌面端落地与验证；Mac 原生端继续保留独立会话窗口与现有右侧面板，待 Web 模型稳定后再评估原生分屏。手机端不做分屏。

---

## 1. 背景与目标

当前 AI 编程工作台大多分化为两极：一类把代码与 Diff 隐藏在后台，用户在 Agent 运行期间难以直观感知改动范围、文件数量以及是否跑偏；另一类在传统编辑器旁挂一个窄侧边栏，把 Agent 对话压缩为次要视图，也难以同时盯多个并行会话。

Riffet 已经具备服务端全量聚合的会话净产出与单文件快照（[SESSION-OUTPUTS.md](SESSION-OUTPUTS.md)），以及宿主 `CodeView`（CodeMirror 6 + Shiki）、共享草稿池 `fileDrafts` 与乐观锁冲突合并（[CODE-STUDIO.md](CODE-STUDIO.md)）。

**Workspace Panes** 将两套能力收拢进同一个 Web 桌面工作画布：
1. **对话、文件、改动追踪平级**：Agent 会话、代码文件（内部切 `源码 / Diff`）、实时文件改动审阅处于同一层标签栏，可在左右两栏自由并排；
2. **渐进式显隐，守住克制**：单栏单会话保持原有宽阅读列与留白（默认关闭标签栏），只在进入分屏或打开文件/改动标签时自动显露轻量顶栏；
3. **面向多 Agent 并行的联动审阅**：支持同屏并排两条会话，也可右侧打开「文件改动」标签自动跟随当前聚焦会话的实时产出与正在修改的文件。

---

## 2. 三层工作台架构

| 层 | 承载对象 | 长期职责 |
|---|---|---|
| **1. Workspace Canvas（工作画布）** | `session`、`file`、`review`、`home` 四类标签，组织在 1–2 个 Pane（横屏默认左 / 右，竖屏自动翻转为上 / 下，也可手动切换）内 | 核心工作区。所有需要并排对照、编辑、批注和并发推进的工作对象都在这里 |
| **2. Utility Layer（工具浮层 / 面板）** | `PanelHost`（浏览器、Logcat、Android 构建等插件视图，以及手机的变更与文件抽屉） | 宽横屏单栏时可停靠或悬浮；**双栏分屏或窄/竖屏桌面下自动以悬浮层呈现**（竖屏默认贴底右下，不挡上方对话），也可一键全屏 |
| **3. Full-Page Views（覆盖整页）** | 任务看板、统计、插件、扩展、设置、模型协作、个人助理/团队成员、工作室 | 独立一级页面，覆盖在工作画布之上；关闭或切回会话时原封不动恢复底层的 Pane 排布 |

### 与现有设施的关系

- **`SessionAside`（右侧 248px 侧列）**：维持既有规则（会话容器宽 `≥ 1088px` 才显示）。进入分屏或窄窗口时自动退位，会话页头自动出现紧凑的实时产出胶囊（展示正在编辑的文件与净增删汇总），点击可展开文件列表或并排打开「文件改动」。胶囊和页头其他控件一样不描边、不铺底，悬停或展开时才有浅底，文字与数字同为 `text-xs`。子 Agent 并排显示时侧列只是让出位置，不出胶囊（[设计决定](design/DECISIONS.md) 2026-12-07）。
- **`FileDiffDialog` 与文件预览**：桌面单栏时，侧列和页头胶囊的产出文件共用工作台的 Diff 弹窗，正文文件链接在右侧面板预览。画布能放下两栏时，可在弹窗或预览中选「并排打开」。已分屏时，新文件在相邻栏打开，已有文件标签在原栏切到对应视图。手机沿用会话内的 Diff 弹窗。
- **Agent 调用（`agent_call`）**：桌面画布放得下两栏时，从调用方时间线、侧列或会话信息点开被调用的 Agent 会话默认在相邻窗格分屏打开（单栏自动建栏，标签栏关闭时再点另一条调用原地替换相邻栏会话；团队成员与归档调用不进工作区标签，自动回退整页导航）。调用方与被调用方并排可见时隐藏被调用会话顶部的返回条，窗口收窄折叠为单栏或关闭调用方窗格时自动恢复。
- **工作室**：与工作画布共用宿主 `CodeView`、`fileDrafts` 和 `editorSessions`，未保存草稿实时互通。

---

## 3. 状态模型与核心不变量

### 3.1 `workspaceStore`（唯一工作画布真相）

`apps/web/src/app/workspace/workspaceStore.ts` 取代原 `tabsStore`，持久化键为 `riffet.workspace.v1`（首次自动从 `riffet.sessionTabs.v1` 迁移；也兼容迁移早期 `kind: 'diff'` 缓存）。

```ts
export type WorkspaceTab =
  | { id: string; kind: 'session'; sessionId: string; preview: boolean }
  | {
      id: string;                  // `file:${projectId}:${path}`
      kind: 'file';
      projectId: string;
      path: string;
      view: 'code' | 'diff';       // 单行顶栏内 Segmented 原地切换 源码 / Diff
      diffScope?: 'session' | 'git';
      sessionId?: string;          // 关联会话净快照
      preferSession?: boolean;
      outsideProject?: boolean;
      line?: number;
      column?: number;
      preview: boolean;
    }
  | {
      id: 'review:follow';         // 全局最多 1 张：跟随当前聚焦会话的文件改动视图
      kind: 'review';
      scope: 'session' | 'git';
      path?: string;
      preview: boolean;
    }
  | { id: string; kind: 'home'; projectId: string; preview: boolean };
```

### 3.2 核心不变量（全画布强制保证）

1. **最多 2 栏（双轴自适应）**：`WORKSPACE_PANE_BUDGET.maxPanes = 2`，横排单栏最小宽 `360px`，竖排单栏最小高 `260px`。`splitOrientation` 默认 `auto`：当画布高宽比 `≥ 1.15`（如 1080×1920、1440×2560 竖屏显示器或高半屏窗口）或横向不足 `720px` 但纵向足够容纳两栏时自动切换为**上下分屏**，否则保持**左右分屏**；也可随时在副窗格顶栏、右键菜单或命令面板手动切换方向或恢复跟随窗口。空间不足时视图层自动收拢为单 Pane 顶部切换条，不丢失标签和状态，拉大后自动恢复。
2. **全画布资源唯一性**：任意 `tab.id`、任意 `sessionId` 以及 `kind === 'review'` 在所有 Pane 中最多只存在 **1 份**。普通打开直接聚焦已有标签；跨栏打开或分屏一律执行移动（绝不产生左右重复副本）。同一文件无论先从引用打开源码还是先从产出打开 Diff，都收敛为同一张 `file` 标签并原地切视图。
3. **绝不拆空单标签窗格**：底层 `moveTab` 强制拦截 `source.tabs.length <= 1` 的搬出操作；当前栏只有一个标签时，按 `⌘\` 保持原样。「并排跟随会话改动」由页头产出胶囊或命令面板打开。
4. **标签栏关闭时不积累会话标签**：`tabStyle === 'off'` 时每个 Pane 只留它正在显示的那个会话（激活的会话标签，否则 `anchorTabId`），由 `normalizeState` 在每次状态变化和加载时收敛；新建会话、⌘ 点击、「并排打开」都只替换当前显示的会话，不另留标签。关掉标签栏时其余会话标签直接清掉，不提示、不进「重新打开已关闭的标签」；文件、Diff 与审阅标签不受影响（含它们的 Pane 照常显示标签栏）。否则关着标签栏时会话标签会在看不见的地方一直积累，一分屏全部冒出来。重新打开标签栏时从每栏当前显示的那个开始。
5. **未保存草稿保护**：所有关闭或替换路径（单关、关闭其他、关闭右侧、关闭窗格、`⌥W`）对持有未保存草稿的 `file` 标签均先弹出确认；预览标签一旦编辑变脏自动转为保留标签且不被新预览替换；`Workbench` 根部常驻 `useDraftsGuard()` 作为页面刷新/关闭兜底。
6. **双焦点与跨会话隔离**：
   - `activePaneId`（键盘与标签操作焦点）与 `activeSessionPaneId`（引用、批注、文件改动跟随目标）分离，并在非会话标签激活时经 `anchorTabId` 回退到最近会话；
   - 侧栏打开新会话时使用 `activeSessionPaneId`，已打开的会话在原栏聚焦。单栏点开 Agent 调用后，切到第三个会话或新会话页会收起自动分屏，回到调用方时恢复上次查看的调用，焦点留在调用方。关闭任一栏或归档、删除任一会话会清除这组记录。已有手动分屏沿用原布局，调整分栏比例、方向或手动并排打开内容后也按手动分屏处理。调用关系随工作区保存在当前浏览器，按调用方会话 ID 记录，数量上限沿用 `WEB_NAVIGATION_BUDGET.maxVisitSnapshots`；
   - 输入框引用（`uiStore.referencesBySession`）和会话信息浮窗（`uiStore.sessionInfoSessionId`）严格按会话隔离；文件引用仅发给同项目会话，跨项目自动走 `quoteInProject`；
   - 双栏并排不同后端/服务器会话时，各自独立读取对应服务器与 Profile 的模型目录和能力。
7. **状态同步**：所有标签/窗格增删改及跨浏览器标签 `storage` 同步后，统一将当前有效活跃会话镜像回 `navStore`（无会话时清空 `nav.sessionId`）。

---

## 4. 交互与视觉规范

- **渐进式标签栏**：单栏且仅含会话/首页标签时遵守原「标签样式」设置（默认 `off` 保持经典标题行）；一旦进入双栏或打开 `file`/`review` 标签，自动显露轻量顶栏；收起回单栏单会话后自动恢复。
- **双栏聚焦区分**：仅作用于顶栏，正文区域始终保持纯白纸面（`bg-card`）。聚焦栏顶栏为 `bg-card` + 抬起白底标签；非聚焦栏顶栏退一层为 `bg-subtle` + 弱化扁平标签，不加彩色装饰线。
- **顶栏去重**：单栏不放常驻分屏图标（避免与右侧面板图标撞脸）；全局唯一的右侧面板按钮始终留在画布右上角（左右分屏在右栏，上下分屏在上栏）；`+` 新建会话按钮只在主栏显示；进入双栏后，副窗格顶栏右侧提供切换左右/上下分屏的轻量按钮。
- **统一快捷键**（集中登记于 `packages/contracts/src/shortcuts.ts`）：`⌘\`（`paneSplit`，将当前可拆分标签移到另一栏，来源栏须保留至少一个标签）、`⌥⇧[` / `⌥⇧]`（左右窗格切换焦点），`⌥1–9`、`⌥[`/`⌥]`、`⌥W`、`⌥⇧T` 作用于当前聚焦窗格。

---

## 5. 多服务器适配

按 [多服务器适配规范](guide/multi-server.md) §2 清单逐项确认：

1. **归类**：画布布局、分屏权重与标签状态为 **C 类（人的偏好）**，仅保存在当前浏览器 `localStorage`；标签指向的会话与文件为 **A 类（工作对象）**。
2. **A 类对象处理**：同一双栏画布允许混排不同互联服务器的会话与文件；请求按 `sessionId`/`projectId` 经 `server-routing.ts` 路由到所属服务器；单台对端离线时仅该对端标签进入离线可读态，不影响另一栏在线服务器。
3. **新服务端路由**：不新增路由，复用现有 Sync v3、`sessionOutputDiff`、`preview`、`FileWrites` 与 Git 路由（链接策略均为 `serve`）。
4. **客户端请求层**：全部经 `api`/`apiFor` 与 `server-routing.ts` 发起，无手拼 `/api/`。
5. **对象标识**：复用会话 UUID、项目 ID 与项目相对路径，跨服务器不冲突。
6. **插件扩展点**：不新增扩展点。
7. **助理与 Riffet MCP**：不新增工具；个人助理与团队成员主对话继续作为独立页面，不进入普通会话标签。
8. **入口缓存**：不在入口服务器新增对端缓存；客户端 `sessionLiveOutputs` 受挂载窗格数（`≤ 2`）约束并随会话卸载清理。
9. **提醒**：不适用（沿用现有收件箱与未读规则）。
10. **旧版本对端兼容**：旧端无快照或不支持写入时平滑退回工作区 Git Diff / 只读预览。
11. **对端控制权**：不触碰配置、令牌或链接管理，无越权风险。

---

## 6. 性能与资源预算

上限集中定义于 `packages/contracts/src/budgets.ts#WORKSPACE_PANE_BUDGET`（经 `pnpm gen:budgets` 同步至全端）：

- `maxPanes: 2`（同屏最多 2 条并发 Sync v3 流）
- `minPaneWidthPx: 360`
- `minPaneHeightPx: 260`
- `maxTabsPerPane: 100`
- `closedTabsKept: 30`

关键守卫：每个 Pane 仅挂载当前激活 Tab；拖拽分隔条经容器 CSS 变量 `--pane-w-*` 零 React 重渲染更新；`FileTabView` 复用 `editorSessions`（`stateKey`）与 `FILE_BUDGET.draftsKept`（20）保活撤销栈与滚动位置；所有可见文件 Pane 持续监听磁盘变更，仅快捷键受 `active` 门控。
