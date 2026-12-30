---
module: packages.contracts
verify:
  - pnpm gen:contracts:check
  - pnpm gen:budgets:check
  - pnpm typecheck
---

## 职责

各端（Server、Web、macOS、Mobile）共享的领域类型、协议契约、预算常量与 Zod 兼容校验定义。

## 入口

- `index.ts`：统一导出入口（只做 re-export，不放类型实现）。
- `session.ts`、`run.ts`、`native.ts`、`sync.ts`、`backends.ts`：新增类型一律落到所属领域文件，不新建杂项文件。
- `budgets.ts`：全仓统一资源与帧预算常量（业务代码禁止手写数字，豁免单文件行数上限）。
- `shortcuts.ts`：全仓快捷键唯一声明表。
- `schema/parity.ts`：把进入兼容性快照的 Zod schema 与同名 TS interface 在类型层绑定。

## 不变量

- `packages/` 禁止反向导入 `apps/` 下任何代码（`pnpm check:layers` 强制拦截）。
- 新增或修改进入线上协议的字段必须同步更新 `schema/` 并跑 `pnpm gen:contracts` 与 `pnpm gen:timeline-fixtures`；预算变更同步跑 `pnpm gen:budgets`。
- 不在 `index.ts` 中写实现逻辑，保持领域文件单一归属。

## 外部行为

- 插件页最大深度取 PLUGIN_PAGE_BUDGET.subpageDepth。webMainViews 只供跳转，执行入口取协商后的 declared.views。
- `app.open` 是指定 Android 包的独立能力，旧手机不得忽略目标网址。设备审计的 `reportedRound` 是上报轮号，执行与回读看动作回执。
- 线上协议兼容性快照与 Kotlin/Swift 契约测试夹具由此处单一源生成（`scripts/gen-contracts.ts`、`scripts/gen-timeline-fixtures.ts`）。

## 排障

- 插件视图未出现时，先对照 `plugin-capabilities.ts` 的位置、渲染器与桥方法。漏报能力会让服务端过滤视图，修改后运行 `pnpm gen:plugin-capabilities`。
- `pnpm typecheck` 在 `schema/parity.ts` 报错：说明 TS interface 与 Zod schema 字段或可选性不一致，先对齐两边定义。
- `pnpm gen:contracts:check` 或 `pnpm gen:budgets:check` 失败：运行对应的 `pnpm gen:contracts` / `pnpm gen:budgets` 并核对跨端 diff。
