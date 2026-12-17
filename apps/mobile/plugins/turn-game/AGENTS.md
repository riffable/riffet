---
module: mobile.plugin.turn-game
verify:
  - apps/mobile/gradlew -p apps/mobile :plugins:turn-game:jvmTest --console=plain -q
---

## 职责

KMP `:plugins:turn-game`：面向炉石传说、麻将、斗地主等回合制卡牌手游的移动端插件（低频视觉帧采样、端侧 ROI 回合变化检测、卡牌弧线拖拽与连选出牌手势编排、防氪金硬熔断）。

## 入口

- 插件生命周期与远程 op → `src/commonMain/kotlin/riffet/mobile/plugin/turngame/TurnGamePlugin.kt`。
- 游戏区域配置与内置模板 → `src/commonMain/kotlin/riffet/mobile/plugin/turngame/GameProfile.kt`。
- 卡牌语义动作与手势编排 → `src/commonMain/kotlin/riffet/mobile/plugin/turngame/CardAction.kt`。

## 不变量

- 仅依赖 `:mobile-plugin-api`；`appScope` 为本机机主审批的包名白名单（默认空集），远程 op 不得自行放行包名。
- `observe_board` / `wait_turn` / `play` 每次执行前复查 `SafetyGate` 与急停状态；遇内购/支付页面立即熔断返回 `DEVICE_HANDOFF_REQUIRED`。
- `play` 整段运行在 `ScreenArbiter` 独占租约内（`allowObstacleClear = false`），默认以 `SettleMode.FRAME_STABLE` 等待动画落定。

## 外部行为

- 经 `plugin.call` 提供 `profiles.*`、`observe_board`、`wait_turn`、`play`、`status` 远程操作，棋盘帧以 JPEG 附件上传。

## 排障

- 返回 `DEVICE_NOT_ALLOWED`：确认已在手机本机白名单批准该游戏包名；返回 `DEVICE_HANDOFF_REQUIRED`：检测到支付或内购界面触发了防氪金熔断。
