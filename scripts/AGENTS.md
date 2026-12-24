---
module: scripts
verify:
  - npx vitest run tests/aif.test.ts
---

## 职责

仓库工程基础设施、代码与契约生成器、静态护栏检查、CLI 录制与兼容回归脚本。

## 入口

- `aif.ts`：AIF CLI 主入口（`modules`、`context`、`verify`、`check`、`commits`、`hooks`、`coupling`、`sizes`、`report`），并转发导出纯函数供 `../tests/aif.test.ts` 使用。
- `aif-context.ts#packModuleContext`：`aif context` 的分段解析、空节省略、锚点保真截断与按改动范围优先级排序。
- `aif-signals.ts#evaluateFileSizes`、`aif-signals.ts#evaluateDocTokens`：有效代码行与模块文档 token 阶梯棘轮，以及复杂度/重复信号推导。
- `aif-runtime.ts#readSessionEditedFiles`、`aif-runtime.ts#readWorkbenchToolMetrics`、`aif-runtime.ts#recordUsage`：从本机 `workbench.db` 读取会话级编辑范围与首次编辑前调用指标，维护 §5.3 锚点复核与 §5.7 本地触发/退役计数。
- `check-layers.mjs#LAYERS`：服务端分层与 Web/公共包依赖禁边（`SEAMS`）的唯一声明，基线存放在 `layers-baseline.json`。
- `parity.ts`：校验 `../docs/PARITY.md` 跨端待同步表、按端筛选待办并扫描近期单端 UI 提交查漏。
- `record.ts` 与 `cli-compat/cli.ts`：后端录制回放与真实 CLI + 假 LLM 兼容测试套件（`cli-compat/tck.ts`）。

## 不变量

- 推导优先于声明：`aif.ts#generatorChecks` 从根 package.json 的 `gen:*:check` 自动推导监听路径，`aif.ts#serverLayers` 直接读取 `check-layers.mjs#LAYERS`，不在多处重复维护映射。
- 棘轮只减不增：`aif-baseline.json` 与 `layers-baseline.json` 的 `--update` 只降低或删除回到阈值内的项；历史超限文件超过基线 `+100` 有效行、模块文档超过基线 `+500` token 或未入基线超过 `2500` token 均直接报错。
- 排除噪音不掩盖手写代码：`aif-signals.ts#isGeneratedSource` 只排除 `.generated.` 后缀或文件头声明的生成物；`aif-signals.ts#TEST` 覆盖 JS/TS、Swift、Kotlin 及 KMP `*Test/` 测试集。
- `aif-signals.ts#scanScaffoldingInventory` 自身排除 `scripts/aif.ts` 与 `scripts/aif-signals.ts`，避免检测模式字面量误报自己。

## 外部行为

- `check:modules`、`check:layers`、`check:docs`（`check-doc-paths.mjs`）及各 `gen:*:check` 在 CI 与 `pnpm verify` 中运行，退出码非 0 即拦截合入。
- `aif report` 将周报写到仓库外的 `~/.local/share/riffet/aif/`，不向公开仓库写入本地趋势数据。
- `cli-compat/` 与 `probe-*-e2e.ts` 驱动本机真实 Agent CLI，CI 中的默认检查不依赖外部凭据。

## 排障

- 斜杠命令只有活动回执时，`probe-sync-e2e-lib.ts#answerChecks` 按同一回合的命令名和参数匹配已完成的 `local_command`，再核对实时流里的行和序号。

- Android 探针在核对算式时，从同一次解析取得字段、单位、运算符和数字。按去空格后的指令识别算式、再从原文匹配单位，会让“分 钟数”误用百分数。

- 草稿探针的保存和回读分开判断。保存后的等待失败时，只核对同一订单的记录，不能重放写入。验收再用冷启动核对内容和次数。
- Android 导航探针遇到 `SCREEN_CHANGED` 时，只有单步明确拒绝且回包仍在同一应用才重新观察。防循环记录只保留执行成功的动作，拒绝过的滚动要用新快照重新决策。

- Android 计算器探针在减号后停止时，先核对按键标签和输入框里的实际字符。OpenCalc 键帽是“−”，算式里是“-”。两处分别精确匹配，部分执行的按键批次不能重放。

- `gen-i18n.ts#collectErrorSites` 对新增静态错误码要求中英文齐备。历史缺项补译后用 `pnpm gen:i18n` 缩减基线，不能把新码加入例外。

- `pnpm build:prose --android --check` 检查各 ABI 已放入打包目录的 JNI 库内嵌哈希。无库或存在旧库时退出码为 1。
- `pnpm check:modules` 报锚点失效或文档超预算：按报错路径核对对应 `AGENTS.md` 中的反引号引用、80 行与 2500 token 上限，或确认是否漏建新模块的 `AGENTS.md`。
- `pnpm check:layers` 提示已有越层数下降：运行 `node scripts/check-layers.mjs --update` 锁定更低的 `layers-baseline.json`；排查具体越界用 `node scripts/check-layers.mjs --list`。
- `pnpm verify` 漏跑或误跑某项检查：核对 `aif.ts#GLOBAL_CHECKS`、`aif.ts#DELIVERY_CHECKS` 与 `aif.ts#generatorChecks`。
