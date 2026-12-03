---
module: packages.plugin-web
verify:
  - pnpm check:plugins
  - pnpm gen:plugin-api:check
  - pnpm gen:plugin-style:check
  - pnpm typecheck
---

## 职责

插件客户端的公开表面：应用内 React 插件（`WebPlugin`、服务与组件契约，仅供内置入口，属实验性）和隔离视图的消息桥协议与客户端、基础样式。

## 入口

- 新增应用内服务或组件契约 → `index.ts#WebPlugin` 与同文件的 `*Service`、`*Props` 接口；入口定义用 `index.ts#defineWebPlugin`。
- 新增桥方法或事件 → `bridge.ts#BridgeMethods`、`bridge.ts#BridgeEvents`；调用端在 `bridge-client.ts#connect`。
- 隔离页基础样式 → `base-style.ts#PLUGIN_BASE_STYLE`，焦点标记脚本 `base-style.ts#PLUGIN_FOCUS_SCRIPT`。
- 宿主 API 版本比较 → `compat.ts`，已发布基线比对 → `released-compat.ts`。

## 不变量

- 桥协议是公开承诺：`bridge.ts` 只含类型与常量、无运行时导入；已发布方法的参数只能放宽、结果只能收窄，不得删除方法或事件，`BRIDGE_VERSION` 变化会让 `released-compat.ts` 编译失败。应用内 React 表面不在比较范围内。
- 视图页面由宿主构建并在视图代码运行前请求通道（`bridge.ts#BRIDGE_READY`）；宿主只应答它嵌入的框架且只一次，端口由宿主持有，视图只能经 `connect()` 取得。
- `PLUGIN_BASE_STYLE` 的取值来自应用已有的设计变量；非纯新增的改动要提升 `PLUGIN_BASE_STYLE_VERSION`，并运行 `pnpm gen:plugin-style` 更新 Mac 端生成物。
- 对外字段给已有类型加新成员时设为可选，保持仓库外插件与旧宿主可用；改了已发布表面要按 `pnpm gen:plugin-api` 生成新基线。
- 不导入 `apps/`；内部专用能力不进入公开契约。

## 外部行为

- 宿主一侧由 `apps/web/src/plugins/isolated` 与 macOS WebView 实现；桥的请求与应答格式以 `bridge.ts` 为准。

## 排障

- 隔离视图 `connect()` 超时：核对宿主页是否在视图代码前发出 `BRIDGE_READY`，以及 `BRIDGE_PORT` 是否被页面读取。
- `pnpm typecheck` 在 `released-compat.ts` 报错：说明桥的公开表面不兼容已发布版本，先改回兼容形态，而不是改基线。
- `gen:plugin-style:check` 失败：运行 `pnpm gen:plugin-style`。
