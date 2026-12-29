---
module: web.workspace
verify:
  - npx vitest run apps/web/src/app/workspace
  - pnpm check:layers
co-change:
  - when: workspaceStore.ts
    with:
      - PaneTabBar.tsx
      - apps/web/src/app/Sidebar.tsx
    reason: 分屏窗格的 pin 顺序、激活态归一化与标签栏/侧栏展示强关联
---

## 职责

桌面多窗格工作区状态机、窗格分屏布局画布与标签栏交互（支持会话、文件预览、Diff 与审阅标签）。

## 入口

- `workspaceStore.ts`：窗格、标签生命周期、分屏方向与持久化的唯一状态所有者。
- `WorkspaceCanvas.tsx#WorkspaceCanvas`：多窗格容器，通过 `renderSession` 消费宿主装配。
- `PaneTabBar.tsx`：单窗格标签栏、溢出滚动与右键菜单。

## 不变量

- `workspaceStore.ts` 不得反向导入 `Workbench`、`Sidebar`、`PaneTabBar` 或 `WorkspaceCanvas`（`pnpm check:layers` 拦截）。
- 归一化后始终保持有效的 `activeSessionPaneId` 与合法 tab 序列；关闭或切焦点时不得重建相邻窗格内的 `SessionFrame`。
- 多窗格与单窗格共享 `apps/web/src/app/workbenchSession.tsx#renderWorkbenchSession`，不得在画布侧复制第二份 `NativeSession` 装配。

## 外部行为

- 自动播放跟随打开的文件页签。恢复工作区、切换窗格或重建播放器时保持暂停。全屏面板遮住工作区时暂停，关闭文件后释放播放记录。

- 窗格状态持久化到浏览器存储并与 `navStore` 同步，支持左右/上下自动与手动分屏。
- 标签栏关闭（`tabStyle === 'off'`，默认）时，`normalizeState` 让每个窗格只留正在显示的会话标签，加载旧状态时也一样，不提示。新建会话（`newMode` 默认 `keep`）、⌘ 点击和「并排打开」都会留保留标签，以前关着标签栏也照样积累，一分屏就全部显露。文件、Diff、审阅标签不受此限。
- Agent 调用（`origin.kind === 'call'`）与 `@Agent` 客座会话（`origin.kind === 'room'`）从单栏自动展开时，`workspaceStore.ts` 按发起会话记住最后一次打开的子会话。切换到其他会话或新会话页时收起，回到发起会话时恢复；调整分栏宽度或方向仍保持自动分屏属性。关闭子会话标签时，副栏若回到同一发起会话的另一条调用/客座，则改记这条。手动并排其他会话、打开文件/审阅标签、关闭窗格或归档后清除对应记录。新会话页不作为工作区窗格标签，始终整页渲染。

## 排障

- 双窗格切换活跃窗格后操作落错目标：核对 `workspaceStore.ts#activeSessionIdOf` 与 `apps/web/src/app/workbenchSession.tsx#renderWorkbenchSession`。
- 分屏测试回归：运行 `npx vitest run apps/web/src/app/workspace`。
