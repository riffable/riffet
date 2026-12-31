---
module: plugins.code-studio
verify:
  - pnpm check:plugins
  - pnpm typecheck
---

## 职责

工作室（`riffet.code-studio`，2026-12 前叫 Code Studio）官方插件：按 IDE 的窗口布局打开一个项目，提供面向大仓库的代码阅读与编辑、符号检索、Git（改动、Diff 标签、提交、推送、日志）、项目终端与 Agent 会话窗口。

## 入口

- `web/CodeStudio.tsx#CodeStudio`：主视图装配（新增工具窗口、检索逻辑或独立状态机应拆为独立 hook/子组件，不再堆进主文件）。
- `web/toolWindows.tsx`：工具窗口模型（区域、图标栏、窗口头）；新增窗口在 `web/CodeStudio.tsx` 的 `windows` 登记，内容写成独立组件。

## 不变量

- Web 侧仅通过 `@riffet/plugin-web` 与宿主暴露的 UIKit/视图契约工作，不直接依赖 `apps/web` 内部路径。
- 大仓库文件列表与符号结果遵循性能预算，不在渲染路径做无上限全表计算。

## 外部行为

- 通过插件主视图扩展点挂载在工作台主区域，并与宿主文件/Git 接口协作。
- 标签切换与跳转返回时，`CodeView` 在 DOM 卸载前捕获滚动偏移存入 `editorSessions` 并结合 `saved.positions` 恢复阅读位置；行内 Git 单块回滚仅在文件无未保存草稿时启用，避免以内存行号覆盖磁盘。

## 排障

- 视图边界或引用异常：运行 `pnpm check:plugins` 与 `pnpm typecheck`。
