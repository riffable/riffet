---
module: mobile.plugin.screen-agent
verify:
  - apps/mobile/gradlew -p apps/mobile :plugins:screen-agent:jvmTest --console=plain -q
---

## 职责

KMP `:plugins:screen-agent`：把 R3 通用读屏/操控能力从 `androidApp` 单体门彻底插件化。基于 `:mobile-plugin-api` 的 `UiTreeSnapshot`/`UiNode` 维护每会话稳定 `@eN` 引用、结构签名匹配、`since` 增量 diff 与动作效果分类，提供通用 `observe` / `act` / `launch` 远程操作；并提供面向无控件画布的通用视觉/坐标操作 `capture_frame` / `wait_visual` / `act_gestures` / `status`。这些接口不含具体业务语义，也是宿主插件边界的吃狗粮验证。

## 入口

- 插件生命周期与远程 op 分发 → `src/commonMain/kotlin/riffet/mobile/plugin/screenagent/ScreenAgentPlugin.kt`。
- 引用追踪、结构签名、FNV-1a 哈希、`since` diff 与 `ScreenActionEffect` 分类 → `src/commonMain/kotlin/riffet/mobile/plugin/screenagent/ScreenRefTracker.kt`。
- 视觉 op 处理器与按会话 LRU 灰度基线 → `src/commonMain/kotlin/riffet/mobile/plugin/screenagent/ScreenAgentVisual.kt`。
- 通用 `LumaCondition` / `RectNorm` / `PointNorm` JSON 解析 → `src/commonMain/kotlin/riffet/mobile/plugin/screenagent/VisualCondition.kt`。
- 通用手势模型与编解码（`tap` / `arc_drag`(`drag`) / `multi_tap` / `wait_stable`，上限 64）→ `src/commonMain/kotlin/riffet/mobile/plugin/screenagent/VisualGesture.kt`。
- 单测与 Fake 宿主 → `src/commonTest/kotlin/riffet/mobile/plugin/screenagent/ScreenRefTrackerTest.kt`、`src/commonTest/kotlin/riffet/mobile/plugin/screenagent/ScreenAgentPluginTest.kt`、`src/commonTest/kotlin/riffet/mobile/plugin/screenagent/ScreenAgentVisualTest.kt`、`src/commonTest/kotlin/riffet/mobile/plugin/screenagent/Fakes.kt`。

## 不变量

- 仅依赖 `:mobile-plugin-api`；`appScope` 为 `AllNonBlocked`，设备级 `BLOCK` 包由宿主 `SafetyGate` 强制，插件不得自行放行。
- `observe` 先过 `SafetyGate.checkAction`：封禁时只回 `untrusted/blocked/package` 并 `withheld` 基线，绝不抓树、不传图。
- `act` 整段运行在 `ScreenArbiter.withExclusiveLease("screen-agent:<sessionId>", allowObstacleClear = true)` 内；步骤硬上限 20，每步复查急停与安全，失败即写 `stoppedAt` 短路。
- `@eN` 点击先按结构签名（`className + viewId + depth + indexInParent`）定位，再比对最近一次下发文字（可编辑节点豁免），不一致按 `REF_EXPIRED` 中止防误点。
- 清障反射在租约期间记录的 tag 经租约返回值汇总到 `intervenedBy`。
- 每次启用各自持有视觉基线，按 `ctx.sessionId` 隔离，`SessionBaselines` LRU 上限 8 个会话。关闭时同步调用 `revoke()`，即使随即重新启用，旧截图、帧 ID 和等待操作权的条件手势仍然失效。
- `capture_frame` / `wait_visual` / `act_gestures` 入口与轮询/每手势前都复查 `isStopped()` 与 `SafetyGate.checkAction`；`act_gestures` 的全部手势在单次 `withExclusiveLease` 内执行，`allowObstacleClear` 透传租约，中止即返回安全错误且不做 settle/上传。

## 外部行为

- 实时画布按主屏坐标计算亮度，自动镜像时剔除画面两侧或上下的黑边。

- `act_gestures` 和 `act_if_unchanged` 拿到独占操作权后才监听机主触摸。`multi_tap` 每个点都核对原窗口、授权和取消状态，换窗即停。断线后不补发。
- `wait_visual` 的最终截图与 `capture_frame` 共用窗口核对。窗口明确、截图和灰度均可用时，返回同会话可消费一次的 `frameId`。

- `plugin.call` 提供 `observe`（`since?` / `includeScreenshot?` / `maxNodes?`）、`act`（`steps[1..20]` / `observe?`，支持 `tap`、`long_press`、`type`、`swipe`、`back`、`home`、`recents`、`notifications`、`quick_settings`、`wait_stable`）、`launch`（`packageName`）。
- 观测回传 `snapshotId`、`nodes` 或 `diff{added,changed,removed}`、64 位 FNV-1a `contentHash`，截图以 `fileId` 上传；每步回传 `effect`（`place_changed`/`no_effect`/`small_change`/`done`）。
- `capture_frame`（`maxEdge?` 64..4096，默认 1024）：抓 JPEG+灰度、存会话基线、上传。窗口明确并有图片时同时返回一次性 `frameId`。
- `watch_frame` 比较同会话指定帧的 `roi`，检测到变化后使旧帧失效。超时不延长基线寿命。
- `act_if_unchanged` 只接受一个 tap 或 drag，在独占操作权内核对窗口与灰度差异再消费帧 ID。比对范围包含右下端点所在的灰度像素。宿主下发前再次核对窗口和帧的有效期。过期、帧差过大、读图失败都不能发手势。旧设备不识别此操作时禁止改用普通手势重放。
- `wait_visual`：二选一模式——`lumaCondition{roi,mode:above|below,threshold}` 亮度门控，或基于会话基线的 `rois` 帧差（`minChangeRatio` 等）+ 命中后 `FRAME_STABLE`；轮询内持续复查安全，回 `changed/timedOut/changeRatio/matchedRoi?/meanLuma?/fileId/...`。
- `act_gestures`（`gestures[1..64]`、`observeAfter?`、`settleMode?:frame_stable|delay|none`、`settleMs?`、`maxEdge?`、`allowObstacleClearing?`）：`Tap`→`TapPoint`，`ArcDrag`→`GesturePlanner.arcDrag`→`DragStroke`，`MultiTap`→顺序 `TapPoint`（间隔 `tapDelayMs`），`WaitStable`→`vision.waitFrameStable`；回 `executed/results[{index,type,ok}]` 及可选观察帧。
- `status`：回 `id/ops(排序)/hasBaseline/packageName/activityName`。

## 排障

- 批次中某一步之后读不到活动应用窗口，下一步引用旧控件时返回 `REF_EXPIRED`，先重新观察。

- 返回 `DEVICE_NOT_ALLOWED`：前台包在设备黑名单或被安全内核拒绝；返回 `DEVICE_HANDOFF_REQUIRED`：支付/内购面触发硬熔断，已交机主；返回 `REF_EXPIRED`：`@eN` 对应节点已消失或文字已变，需重新 `observe`；返回 `DEVICE_STOPPED`：机主急停生效。
- `wait_visual` 一直 `timedOut`：先 `capture_frame` 建立基线，或核对 `rois` 与 `lumaCondition.threshold`；`matchedRoi` 是 `rois` 数组下标。
