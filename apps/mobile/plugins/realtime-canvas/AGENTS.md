---
module: mobile.plugin.realtime-canvas
verify:
  - apps/mobile/gradlew -p apps/mobile :plugins:realtime-canvas:jvmTest --console=plain -q
---

## 职责

KMP `:plugins:realtime-canvas`：面向高频连续画布与游戏交互的实时画布模式插件（`riffet.mobile.realtime-canvas`）。严格复用宿主 `SafetyGate`、`AppScope.Allowlist` 与 `ScreenArbiter` 主屏互斥租约，向服务端异步暴露紧凑 `L0StateSummary v1` 摘要与 `L1TacticalIntent v1` 意图热更新通道，绝不向云端塞入逐帧原始图像。

## 入口

- 插件生命周期与 5 个远程 op（`start`/`summary`/`intent`/`stop`/`status`）→ `src/commonMain/kotlin/riffet/mobile/plugin/realtimecanvas/RealtimeCanvasPlugin.kt`。
- `L0StateSummary v1`、`L1TacticalIntent v1` 校验与会话配置模型 → `src/commonMain/kotlin/riffet/mobile/plugin/realtimecanvas/RealtimeCanvasModels.kt`。
- 会话状态机、陈旧 `based_on_seq` 拒收、TTL 过期自动降级与触控槽释放 → `src/commonMain/kotlin/riffet/mobile/plugin/realtimecanvas/RealtimeCanvasState.kt`。
- 离线单元测试 → `src/commonTest/kotlin/riffet/mobile/plugin/realtimecanvas/RealtimeCanvasPluginTest.kt`。

## 不变量

- 仅依赖 `:mobile-plugin-api`；`defaultEnabled = false`，`appScope` 默认 `AppScope.Allowlist(emptySet())`，绝不对未白名单化或被设备 `BLOCK` 的前台包启动或维持会话。
- 每次 op 与 tick 前必复查 `SafetyGate.isStopped()` 与 `SafetyGate.checkAction(...)`；命中支付/IAP 覆盖层或机主急停时立即释放全部触控槽、中止会话并归还 `ScreenArbiter` 租约。
- `start` 经 `ScreenArbiter.tryAcquireLease` 获取主屏长租约（`allowObstacleClear = false`），与 `screen-agent` 审计模式严格互斥，争用立即返回 `DEVICE_BUSY`。
- `summary` 仅输出受 `REALTIME_CANVAS_BUDGET_MAX_SUMMARY_BYTES` 约束的紧凑 JSON，禁止包含高帧率原始帧或 base64 图像。
- `intent` 校验 `based_on_seq` 滞后不超过 `REALTIME_CANVAS_BUDGET_MAX_INTENT_SEQ_LAG`、`ttl_ms` 在 `[1500, 15000]`；到期自动切回安全降级策略（`fallback.on_expire`）。

## 外部行为

- `plugin.call` 提供 `start`、`summary`、`intent`、`stop`、`status`。
- 只有机主允许的前台主屏应用能启动。传输层确认首帧和输入通道就绪后，`start` 才成功。换窗、触摸接管、断线、撤权或 `stop` 均释放触控和租约。
- 只有发起会话的成功 `start`、`summary`、`intent` 续期。每帧核对 `idle_timeout_ms`（意图最长有效期加一个心跳间隔），本地帧流不续期。
- `summary` 返回 `L0StateSummary v1`；`intent` 原子热替换 `L1TacticalIntent v1`；`status` 返回运行态、租约持有者与白名单概览。
- 用 `start` 或 `summary` 返回的 `seq` 提交意图。只保留近期观察，超过意图最长有效期或已有意图被接受时作废。帧回调只更新 `frame_seq`、实测帧率、亮度和触控状态，不推进 `seq`。旧会话帧和失败回调不能影响新会话。
- `mode=control` 按 0–999 坐标设置槽 0 的 `hold_point` 和槽 1 的单次 `tap_point`。可同时提供 `roi` 和 `min_luma`，只在亮度达标时点按。空控制或到期会抬指。其他模式只更新战术信息。

- 接管浮层安装后才能启动。帧宽高必须为偶数，触控租期必须长于帧间隔。指令替换和手势提交共用会话锁。
- 停止时以 T2 的 `FINISH` 回执确认抬指数量。缺回执时，同一会话重复 `stop` 仍返回失败，`status` 保留原因，直到下次成功启动。

## 排障

- `DEVICE_NOT_ALLOWED`：包名不在机主白名单或命中设备封禁列表；`DEVICE_HANDOFF_REQUIRED`：支付/IAP 硬熔断已释放触控并交还机主；`DEVICE_STOPPED`：机主急停已中止会话；`DEVICE_BUSY`：主屏被审计模式或其他实时会话占用；`STALE_INTENT`：`based_on_seq` 落后当前 `seq` 超限，需先拉最新 `summary`。
