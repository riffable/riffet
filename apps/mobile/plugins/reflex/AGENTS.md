---
module: mobile.plugin.reflex
verify:
  - apps/mobile/gradlew -p apps/mobile :plugins:reflex:jvmTest --console=plain -q
---

## 职责

KMP `:plugins:reflex`：Apache-2.0 纯净实现的端侧反射规则引擎（Selector 解析与求值、`fastQuery` 提取、GKD 订阅 JSON/JSON5 子集导入（注释与尾逗号容错）、防死循环限频、快照抓取、一批默认关闭的通用内置模板），用于广告跳过与弹窗清障。

## 入口

- 插件生命周期与远程 op → `src/commonMain/kotlin/riffet/mobile/plugin/reflex/ReflexPlugin.kt`。
- Selector 语法与快速查询提取 → `src/commonMain/kotlin/riffet/mobile/plugin/reflex/Selector.kt`、`src/commonMain/kotlin/riffet/mobile/plugin/reflex/SelectorParser.kt`。
- 规则模型与限频状态机 → `src/commonMain/kotlin/riffet/mobile/plugin/reflex/ReflexRule.kt`、`src/commonMain/kotlin/riffet/mobile/plugin/reflex/ReflexRuleIndex.kt`、`src/commonMain/kotlin/riffet/mobile/plugin/reflex/ReflexRateLimiter.kt`。

## 不变量

- 仅依赖 `:mobile-plugin-api`；所有点击动作必须经 `ScreenArbiter.tryWithReflexSlot` 与 `SafetyGate.checkAction`。
- 远程 `rules.propose` / `rules.import_gkd` 落盘的规则强制 `approvedByOwner = false, enabled = false`；启用审批仅允许本机调用 `approveRule`。
- 严禁引入 GPL 源码，保持 Apache-2.0 干净实现。

## 外部行为

- 经宿主 `SignalBus` 订阅界面变化，经 `plugin.call` 提供 `snapshot`、`rules.*`、`stats` 远程操作。

## 排障

- 规则未触发：先通过 `stats` 或 `rules.list` 检查 `approvedByOwner`、`enabled`、`cdMs`/`actionMaximum` 限频以及前台 `(packageName, activityName)` 是否命中索引。
