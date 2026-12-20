---
module: mobile.netcap-api
verify:
  - apps/mobile/gradlew -p apps/mobile :features:netcap-api:jvmTest
---

## 职责

网络通道（VPN / 零信任 / 安全隧道）的中性 SPI。Riffet 主端只依赖本模块的接口；具体 WireGuard 等实现由外部扩展模块经 `META-INF/services/riffet.netcap.NetworkChannel` 注册，不进开源核心。

## 入口

- `NetworkChannel`：通道接口与状态模型，commonMain 定义。
- `NetworkChannels`：各平台的默认通道发现与工厂，分别在 androidMain / iosMain / jvmMain。
- `WgProxy`、`SplitRouteMatcher`：Android 侧 WireGuard 代理与分流路由匹配。

## 不变量

- 只放接口与平台接线，不内置具体厂商或内部地址；私有提供方走外部扩展。
- 公共 API 保持可空、可演进，新增字段带默认值，旧实现不破坏。

## 外部行为

- 经 ServiceLoader 发现扩展注册的 `NetworkChannel`；无可用实现时返回空，主端据此隐藏网络通道入口。

## 排障

- 通道不出现：先确认扩展是否注册 `riffet.netcap.NetworkChannel`，以及当前平台的 `NetworkChannels` 实现是否收录。
