---
module: mobile.plugin.screen-agent
verify:
  - apps/mobile/gradlew -p apps/mobile :plugins:screen-agent:jvmTest --console=plain -q
---

## 职责

KMP `:plugins:screen-agent` 基于 `:mobile-plugin-api` 实现控件观察与操作、启动应用、视觉采样与条件手势。按会话维护稳定 `@eN` 引用和一次性画面基线。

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

- `supportsVisualRegion` 随可操作帧返回。视觉范围须同时匹配应用包和全屏验帧，限入口与局内动作。若回读区域包含触点，同时比较触点邻域。命中仅表示像素有变化。
- 实时画布按主屏坐标计算亮度，自动镜像时剔除画面两侧或上下的黑边。

- `act_gestures`、`act_if_unchanged` 和 `act_and_observe` 拿到独占操作权后才监听机主触摸。`multi_tap` 每个点都核对原窗口、授权和取消状态，换窗即停。断线后不补发。
- 可操作帧带 `supportsFrameWait` 和 `supportsReturnWait`。`wait_visual` 传 `frameId` 时先核对同会话、窗口和有效期，再消费原帧，直接返回最先命中或期限内最后采到的画面。更新的观察会使旧等待失效。`refreshOnChange` 可在点按前像素变化或帧过期时补拍原窗口，返回零执行和原错误。
- 仅 `act_and_observe` 和 `round_if_unchanged` 单击可用 `waitForReturn`。矩形须包含触点，替代 `changeRoi` 判定。相对提交前先变化至少 5% 再低于 5% 才返回 `returned: true`。仅变化时可同时有 `departed: true` 和 `timedOut: true`。

- `plugin.call` 提供 `observe`（`since?` / `includeScreenshot?` / `maxNodes?`）、`act`（`steps[1..20]` / `observe?`，支持 `tap`、`long_press`、`type`、`swipe`、`back`、`home`、`recents`、`notifications`、`quick_settings`、`wait_stable`）、`launch`（`packageName`）。
- 观测回传 `snapshotId`、`nodes` 或 `diff{added,changed,removed}`、64 位 FNV-1a `contentHash`，截图以 `fileId` 上传；每步回传 `effect`（`place_changed`/`no_effect`/`small_change`/`done`）。
- `capture_frame`（`maxEdge?` 64..4096，默认 1024）：抓 JPEG+灰度、存会话基线、上传。窗口明确且有图时返回 16 字符一次性 `frameId`。每会话仅记上一条失效引用和原因，消费后立即丢弃灰度。
- `watch_frame` 比较同会话指定帧的 `roi`，检测到变化后使旧帧失效。超时不延长基线寿命。
- 可操作帧带 `supportsDecisionWatch`。`watch_frame` 传 `decisionWatch: true`，按 1–8 个 `rois`（省略则全屏）在推理期间取样。任一区域变化达 5% 时拒绝旧点击，返回首张命中图、新帧号和变化最大的区域下标。超时只报采样统计，原帧仍按原时限使用。
- Android 主屏视觉操作按当前活动应用窗口核对，Android 11 起还要确认窗口属于主屏。`act_if_unchanged` 用同一帧另查点击处或拖动起终点周围四格灰度范围，限制在指定区域内。局部按钮变化可能在全屏比较中被忽略。灰度检测不能确认文字或金额，仍须核对操作内容。
- `act_if_unchanged` 只接受一个 tap 或 drag，在独占操作权内核对窗口与灰度差异再消费帧 ID。比对范围包含右下端点所在的灰度像素。宿主下发前再次核对窗口和帧的有效期。过期、帧差过大、读图失败都不能发手势。旧设备不识别此操作时禁止改用普通手势重放。
- `act_and_observe` 复用单次条件手势。原帧从手机开始截图时按单调时钟计时，`maxFrameAgeMs` 默认 30000。动作前核对 `roi`，动作后在原窗口等指定的 `changeRoi` 相对提交前的画面变化。等待时间 `timeoutMs` 默认 2000。两个时间均为 1–30000 毫秒。
- 返回 `executed: 1` 和命中时或超时的截图、一次性新帧编号。超时只说明未及时看到变化。换窗或读图失败看 `observationError`，接管与权限类错误立即停止。回执不明须先重读，禁止重发手势或降级。
- `entry_if_unchanged` 核对 `entryLabel`，`round_if_unchanged` 核对页面和轮号，`exit_if_unchanged` 核对退出。三者限受约束单击。传 `webHost` 时要求该浏览器支持 `supportsWebOrigin`。无法核对则交接本人。
- `wait_visual` 不带帧号时保留原有稳定等待。支持 `lumaCondition{roi,mode:above|below,threshold}` 亮度门控，或基于会话基线的 `rois` 帧差（`minChangeRatio` 等）。轮询内持续复查安全，回 `changed/timedOut/changeRatio/matchedRoi?/meanLuma?/fileId/...`。
- `act_gestures`（`gestures[1..64]`、`observeAfter?`、`settleMode?:frame_stable|delay|none`、`settleMs?`、`maxEdge?`、`allowObstacleClearing?`）：`Tap`→`TapPoint`，`ArcDrag`→`GesturePlanner.arcDrag`→`DragStroke`，`MultiTap`→顺序 `TapPoint`（间隔 `tapDelayMs`），`WaitStable`→`vision.waitFrameStable`；回 `executed/results[{index,type,ok}]` 及可选观察帧。
- `status`：回 `id/ops(排序)/hasBaseline/packageName/activityName`。

## 排障

- `FRAME_UNKNOWN` 表示引用不在会话记录内，`FRAME_CONSUMED` 已消费，`FRAME_EXPIRED` 超时，`FRAME_CHANGED` 画面变化或被更新。先重读现场，勿重发。动作后原窗口偶尔取不到截图时，沿用当前等待期限继续采样。

- 批次中某一步之后读不到活动应用窗口，下一步引用旧控件时返回 `REF_EXPIRED`，先重新观察。

- 返回 `DEVICE_NOT_ALLOWED`：前台包在设备黑名单或被安全内核拒绝；返回 `DEVICE_HANDOFF_REQUIRED`：支付/内购面触发硬熔断，已交机主；返回 `REF_EXPIRED`：`@eN` 对应节点已消失或文字已变，需重新 `observe`；返回 `DEVICE_STOPPED`：机主急停生效。
- `wait_visual` 一直 `timedOut`：先 `capture_frame` 建立基线，或核对 `rois` 与 `lumaCondition.threshold`；`matchedRoi` 是 `rois` 数组下标。
