---
module: mobile.core.platform
verify:
  - pnpm gen:timeline-fixtures:check
---

## 职责

KMP `:core` 中各平台源集（`androidMain`、`appleMain`、`jvmMain`）对 `expect` 声明的实现。时间线投影本身在 `mobile.timeline.core`。

## 入口

- 新增需要平台实现的核心能力 → 在 commonMain 声明 `expect`，各源集提供 `actual`，现有写法见 `src/commonMain/kotlin/riffet/core/UiText.kt#UiText` 与各平台的 `UiText.*.kt`。

## 不变量

- 平台源集只放 `actual` 实现，不含业务规则；规则写在 commonMain，三端行为才一致。
- `:core` 不依赖界面框架与网络，纯数据与投影。

## 外部行为

- 由 `:client` 引用，再经 `:client` 导出给 Android、iOS 与 macOS。

## 排障

- 某一端文案或格式与其他端不同：先看该端 `UiText` 的 `actual` 是否带了分支逻辑。
