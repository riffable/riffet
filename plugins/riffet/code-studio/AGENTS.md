---
module: plugins.code-studio
verify:
  - pnpm check:plugins
  - pnpm typecheck
---

## 职责

Code Studio 官方插件：提供面向大仓库的 IDE 风格代码阅读、符号检索、Git 与多标签浏览视图。

## 入口

- `web/CodeStudio.tsx#CodeStudio`：主视图装配（新增工具窗口、检索逻辑或独立状态机应拆为独立 hook/子组件，不再堆进主文件）。

## 不变量

- Web 侧仅通过 `@riffet/plugin-web` 与宿主暴露的 UIKit/视图契约工作，不直接依赖 `apps/web` 内部路径。
- 大仓库文件列表与符号结果遵循性能预算，不在渲染路径做无上限全表计算。

## 外部行为

- 通过插件主视图扩展点挂载在工作台主区域，并与宿主文件/Git 接口协作。

## 排障

- 视图边界或引用异常：运行 `pnpm check:plugins` 与 `pnpm typecheck`。
