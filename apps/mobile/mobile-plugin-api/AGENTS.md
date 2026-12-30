---
module: mobile.plugin-api
verify:
  - apps/mobile/gradlew -p apps/mobile :mobile-plugin-api:jvmTest --console=plain -q
---

## 职责

KMP `:mobile-plugin-api`：Riffet 移动端插件唯一可依赖的宿主接口契约（`MobilePlugin`、`MobilePluginHost`、`SignalBus`、`VisionPipe`、`Actuator`、`ScreenArbiter`、`SafetyKernel`），参见 `docs/MOBILE-PLUGINS.md`。

## 入口

- 插件与宿主接口定义 → `src/commonMain/kotlin/riffet/mobile/plugin/MobilePlugin.kt`、`src/commonMain/kotlin/riffet/mobile/plugin/HostSignals.kt`。
- 仲裁、视觉帧差分、手势规划与纯安全校验 → `src/commonMain/kotlin/riffet/mobile/plugin/ScreenArbiter.kt`、`src/commonMain/kotlin/riffet/mobile/plugin/SafetyKernel.kt`、`src/commonMain/kotlin/riffet/mobile/plugin/VisionPipe.kt`、`src/commonMain/kotlin/riffet/mobile/plugin/Actuator.kt`。

## 不变量

- 严禁依赖 `:androidApp`、`:shared` 或 `:client`；所有移动端插件只能依赖本模块，从编译期防止绕过宿主安全门禁与屏幕仲裁。
- 不暴露原始 `AccessibilityService` 或可回收 `AccessibilityNodeInfo` 引用。

## 外部行为

- `SignalBus.activePlace()` 提供操作前的窗口核对。Android 以当前活动根节点为准，事件里的包名和窗口都吻合时才沿用活动名称。
- `TapPoint` 和 `DragStroke` 带 `GestureFrame` 时，宿主在安全检查结束、下发手势前复核插件仍处于同一次启用、窗口未变、帧未到期。Kotlin 构造器签名有变化，宿主与内置插件随 APK 一起编译。

- `Actuator.supportsGuardedTargets` 默认关闭。宿主按 `GestureFrame` 核对目标。仅显式的 `visualRegion` 允许在没有控件的区域内验帧点按。退出仍需独立按钮，核验失败不得重放。
- `supportsWebOrigin` 按浏览器包名声明，默认关闭。宿主在提交带 `webHost` 的动作前核对 HTTPS 来源。

- 纯 KMP 接口库与算法组件，不直接触发网络或平台 IO；由 `:androidApp` 宿主实现并注入给各移动端插件。

## 排障

- 插件动作被拒：核对 `MobilePluginManifest.permissions`、`AppScope` 以及 `PluginSafetyRules` 的防氪金/黑名单判定。
