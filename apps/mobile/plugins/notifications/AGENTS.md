---
module: mobile.plugin.notifications
verify:
  - apps/mobile/gradlew -p apps/mobile :plugins:notifications:jvmTest --console=plain -q
---

## 职责

KMP `:plugins:notifications`：基于宿主 `NotificationPort` 与 `EventPushPort` 的通知中枢插件，提供通知读取过滤、验证码提取、`RemoteInput` 后台直回消息以及本机审批的事件触发器（Phone → Server 主动推送）。

## 入口

- 插件主体、验证码提取与触发器 → `src/commonMain/kotlin/riffet/mobile/plugin/notifications/NotificationsPlugin.kt`。

## 不变量

- 仅依赖 `:mobile-plugin-api`；所有通知读取、回复和转发均经 `SafetyGate` 拦截被封禁的金融/支付 App。
- `RemoteInput` 回复默认受 `replyAllowlist`（仅本机机主批准）约束；触发器草稿 `approvedByOwner = false`，远程不可自行启用。

## 外部行为

- 经 `plugin.call` 提供 `list`、`extract_otp`、`reply`、`dismiss`、`triggers.list`、`triggers.propose` 操作；命中的已批准触发器通过 `EventPushPort` 推送到服务端。

## 排障

- `list` 返回空或 `DEVICE_CAPABILITY_MISSING`：检查系统设置中是否已授予 Riffet「通知使用权」。
