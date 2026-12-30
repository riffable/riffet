---
module: mobile.t2-wireless
verify:
  - apps/mobile/gradlew -p apps/mobile :t2-wireless:jvmTest --console=plain -q
---

## 职责

KMP `:t2-wireless`：Apache-2.0 纯净实现的 ADB 线协议编解码（`CNXN`/`AUTH`/`OPEN`/`OKAY`/`WRTE`/`CLSE`）、无线调试发现与配对状态机，以及无数据线本地拉起 `riffet-t2.dex`（`app_process / riffet.t2.T2Daemon`）的命令构建与解析逻辑。

## 入口

- ADB 24 字节消息帧编解码与校验和 → `src/commonMain/kotlin/riffet/mobile/t2/wireless/AdbWireProtocol.kt`。
- 无线调试 mDNS 端点模型、配对状态机与 T2 自举命令生成 → `src/commonMain/kotlin/riffet/mobile/t2/wireless/WirelessAdbSession.kt`。
- BoringSSL 兼容 SPAKE25519、RSA-2048/X.509 mTLS 证书、AOSP 无线配对协议与本地 T2 客户端（control / VS2 `media` / 单指 `input` / RFR1 `rawframe` / 10-Slot `mt_input`）→ `src/jvmAndAndroidMain/kotlin/riffet/mobile/t2/wireless/Spake25519.kt`、`src/jvmAndAndroidMain/kotlin/riffet/mobile/t2/wireless/AdbCrypto.kt`、`src/jvmAndAndroidMain/kotlin/riffet/mobile/t2/wireless/AdbPairingProtocol.kt`、`src/jvmAndAndroidMain/kotlin/riffet/mobile/t2/wireless/T2LocalClient.kt`、`src/jvmAndAndroidMain/kotlin/riffet/mobile/t2/wireless/T2MediaClient.kt`、`src/jvmAndAndroidMain/kotlin/riffet/mobile/t2/wireless/T2InputClient.kt`、`src/jvmAndAndroidMain/kotlin/riffet/mobile/t2/wireless/T2RawFrameClient.kt`、`src/jvmAndAndroidMain/kotlin/riffet/mobile/t2/wireless/T2MtInputClient.kt`。

## 不变量

- 纯 KMP（零 Android / GPL 依赖），所有字节序（little-endian）与 `magic = cmd xor 0xFFFFFFFF` 严格对齐 AOSP ADB 协议规范。
- 生成的 T2 自举令牌至少 128 bit，严禁写入日志；只允许在 `127.0.0.1` 或本机无线调试端点执行固定 `riffet-t2.dex` 拉起命令。

## 外部行为

- `T2LocalClient.request` 遇到读写失败、超时或连接结束就关闭该连接。守护进程返回的业务错误保留连接。已发出的输入不会重发。
- 供 `:androidApp` 的 `WirelessAdbBootstrap`（结合 Android `NsdManager` 发现 `_adb-tls-pairing._tcp` / `_adb-tls-connect._tcp`）消费，实现手机脱离电脑后的本地 T2 后台副屏自举。

## 排障

- `T2MtInputClient.finish()` 等待守护进程确认释放触点。缺少 `finishAckV1` 时需重启新版守护进程。超时、断线或拒绝后释放结果未知，`close()` 只关闭连接。

- 无线调试连接被拒：确认已在开发者选项开启「无线调试」并完成 6 位配对码配对，且端口来自最新的 `_adb-tls-connect._tcp` 广播。
