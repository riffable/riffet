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

- `web-perf.mjs` 的应用内切换须命中目标路径和正文，流式输入须在打字期间看到新的正文行，避免测到空闲页面。滚动探针按后续移动核对手势重启，缺少可比的移动样本时报错。

- `check:modules`、`check:layers`、`check:docs`（`check-doc-paths.mjs`）及各 `gen:*:check` 在 CI 与 `pnpm verify` 中运行，退出码非 0 即拦截合入。
- `aif report` 将周报写到仓库外的 `~/.local/share/riffet/aif/`，不向公开仓库写入本地趋势数据。
- `cli-compat/` 与 `probe-*-e2e.ts` 驱动本机真实 Agent CLI，CI 中的默认检查不依赖外部凭据。
- `soak-agent.ts` 只跑隔离模拟模型。重启、排队或 CLI 强退任何一项跳过都算失败。中断时等本轮清理后写入 `interrupted`。
- `cli-compat/` 升级版本要跑全套场景。同版可以补测单项。模拟模型失败时 `--export-drift` 在清理前保存操作前读屏和末帧，见[兼容规则](../docs/guide/cli-compat.md)。

## 排障

- 斜杠命令只有活动回执时，`probe-sync-e2e-lib.ts#answerChecks` 按同一回合的命令名和参数匹配已完成的 `local_command`，再核对实时流里的行和序号。

- 打开列表详情时，`tap.ref` 指向可点父行，`item` 指向其标题。用原始窗口检查同名和父行变化。报告前只允许文字证据随转场平移，未完成复核的任务不可恢复。仅有已选数量时无法确认具体行。
- Android 自主探针先用 `auto` 看提案，`auto-step` 核对下一步，`auto-live` 独立执行。仅在返回 `canResume: true` 时用 `auto-resume` 继续。桌面入口用 `--launcher=<包名>` 单独指定，模型只能查找和启动获准应用。启动缺画面只补读，核对目标包和新快照。输入资格按原始应用窗判重，`unavailable` 限制输入或截图。只有派发前的 `review` 可以声明方法不可用，操作已发送时按真实回执处理。非活动系统栏不妨碍复用同窗观察。原按钮消失后，报告或记住前复读新页。非活动键盘仍在时，文字报告须经宿主独立确认。点击的 `after` 只等新标签，输入框提示不算。仅确认出现时才用 `--appearance-only <标签> --`，改目标即失效。公开字段的 `visibleText` 只随交还返回，不能证明对象身份。未知值用 `identity` 和 `watch`，默认点击前核对原引用、回执后复读。启用 `recheckOnDevice` 后检查手机复查凭据，报告前再读。隔离测试的 `focusForType` 仅用于唯一空输入框。条件批次失败先看 `stoppedAt`，前几步可能生效。几何变化不能单独作为重复点击的依据。丢回执后优先等触摸监视层退出再读，保留遮挡检查。报告同模型配对耗时、往返和独立验收，见[任务原型](../docs/design/android-agent-control.md#21-可替换的任务执行原型)。

- Android 探针在核对算式时，从同一次解析取得字段、单位、运算符和数字。按去空格后的指令识别算式、再从原文匹配单位，会让“分 钟数”误用百分数。

- 草稿探针的范围分类只确认写入权限，算式单独按原文核对。缺少规则时模型要给出明确的交还原因，空对象和超时按异常记录。
- 草稿探针的 `draft-shadow` 只进订单详情并复读，输出的是计划和证据。分句标签来自模型，不能授予写入权限。
- 草稿探针的保存和回读分开判断。保存后的等待失败时，只核对同一订单的记录，不能重放写入。验收再用冷启动核对内容和次数。
- Android 导航只用未截短的行，新快照复核同一对象。仅单步明确拒绝且仍在原应用时恢复 `SCREEN_CHANGED`。防循环只记成功动作。

- Android 计算器探针在减号后停止时，先核对按键标签和输入框里的实际字符。OpenCalc 键帽是“−”，算式里是“-”。两处分别精确匹配，部分执行的按键批次不能重放。

- `gen-i18n.ts#collectErrorSites` 对新增静态错误码要求中英文齐备。历史缺项补译后用 `pnpm gen:i18n` 缩减基线，不能把新码加入例外。

- `pnpm build:prose --android --check` 检查各 ABI 已放入打包目录的 JNI 库内嵌哈希。无库或存在旧库时退出码为 1。
- Windows 桌面版用 `--windows` 静态链接 C 运行库，避免缺少 Visual C++ 运行库时正文退回纯文本。切换 JNI 构建后需重新生成 DLL。
- `pnpm check:modules` 报锚点失效或文档超预算：按报错路径核对对应 `AGENTS.md` 中的反引号引用、80 行与 2500 token 上限，或确认是否漏建新模块的 `AGENTS.md`。
- `pnpm check:layers` 提示已有越层数下降：运行 `node scripts/check-layers.mjs --update` 锁定更低的 `layers-baseline.json`；排查具体越界用 `node scripts/check-layers.mjs --list`。
- `pnpm verify` 漏跑或误跑某项检查：核对 `aif.ts#GLOBAL_CHECKS`、`aif.ts#DELIVERY_CHECKS` 与 `aif.ts#generatorChecks`。
