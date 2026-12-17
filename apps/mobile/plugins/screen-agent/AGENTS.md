---
module: mobile.plugin.screen-agent
verify:
  - apps/mobile/gradlew -p apps/mobile :plugins:screen-agent:jvmTest --console=plain -q
---

## 职责

KMP `:plugins:screen-agent`：把 R3 通用读屏/操控能力从 `androidApp` 单体门彻底插件化。基于 `:mobile-plugin-api` 的 `UiTreeSnapshot`/`UiNode` 维护每会话稳定 `@eN` 引用、结构签名匹配、`since` 增量 diff 与动作效果分类，提供通用 `observe` / `act` / `launch` 远程操作，是宿主插件边界的吃狗粮验证。

## 入口

- 插件生命周期与远程 op 分发 → `src/commonMain/kotlin/riffet/mobile/plugin/screenagent/ScreenAgentPlugin.kt`。
- 引用追踪、结构签名、FNV-1a 哈希、`since` diff 与 `ScreenActionEffect` 分类 → `src/commonMain/kotlin/riffet/mobile/plugin/screenagent/ScreenRefTracker.kt`。
- 单测与 Fake 宿主 → `src/commonTest/kotlin/riffet/mobile/plugin/screenagent/ScreenRefTrackerTest.kt`、`src/commonTest/kotlin/riffet/mobile/plugin/screenagent/ScreenAgentPluginTest.kt`。

## 不变量

- 仅依赖 `:mobile-plugin-api`；`appScope` 为 `AllNonBlocked`，设备级 `BLOCK` 包由宿主 `SafetyGate` 强制，插件不得自行放行。
- `observe` 先过 `SafetyGate.checkAction`：封禁时只回 `untrusted/blocked/package` 并 `withheld` 基线，绝不抓树、不传图。
- `act` 整段运行在 `ScreenArbiter.withExclusiveLease("screen-agent:<sessionId>", allowObstacleClear = true)` 内；步骤硬上限 20，每步复查急停与安全，失败即写 `stoppedAt` 短路。
- `@eN` 点击先按结构签名（`className + viewId + depth + indexInParent`）定位，再比对最近一次下发文字（可编辑节点豁免），不一致按 `REF_EXPIRED` 中止防误点。
- 清障反射在租约期间记录的 tag 经租约返回值汇总到 `intervenedBy`。

## 外部行为

- `plugin.call` 提供 `observe`（`since?` / `includeScreenshot?` / `maxNodes?`）、`act`（`steps[1..20]` / `observe?`，支持 `tap`、`long_press`、`type`、`swipe`、`back`、`home`、`recents`、`notifications`、`quick_settings`、`wait_stable`）、`launch`（`packageName`）。
- 观测回传 `snapshotId`、`nodes` 或 `diff{added,changed,removed}`、64 位 FNV-1a `contentHash`，截图以 `fileId` 上传；每步回传 `effect`（`place_changed`/`no_effect`/`small_change`/`done`）。

## 排障

- 返回 `DEVICE_NOT_ALLOWED`：前台包在设备黑名单或被安全内核拒绝；返回 `REF_EXPIRED`：`@eN` 对应节点已消失或文字已变，需重新 `observe`；返回 `DEVICE_STOPPED`：机主急停生效。
