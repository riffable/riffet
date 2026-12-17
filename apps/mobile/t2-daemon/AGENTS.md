---
module: mobile.t2-daemon
verify:
  - node scripts/build-t2-dex.mjs
---

## 职责

纯 Java 8 无第三方依赖的 R4 / T2 shell 后台虚拟屏守护进程（编译产出 `bin/t2/riffet-t2.dex`），经 `adb push` 与 `app_process / riffet.t2.T2Daemon` 以 UID 2000 拉起，在隐藏 `VirtualDisplay` 上完成独立 App 启动、帧捕获与跨屏触控注入，不抢占机主主屏。

## 入口

- 进程主入口与 NDJSON 协议调度 → `src/riffet/t2/T2Daemon.java`。
- Android 14+ 隐藏 `VirtualDisplay` 建屏、标志协商与 `ImageReader` 帧缓存 → `src/riffet/t2/VirtualScreen.java`。
- 跨 `displayId` 触控、弧线拖拽与按键注入 → `src/riffet/t2/InputInjector.java`。
- 轻量 JSON 解析与序列化 → `src/riffet/t2/MiniJson.java`。

## 不变量

- 零外部依赖，仅面向 `android.jar` 编译为最小 dex；所有反射均做优雅降级并在 `RIFFET_T2_READY` 回报真实能力（`displayId`、`trusted`、`ownFocus`）。
- 仅监听 `127.0.0.1` 随机端口，首条消息强制通过 `--token` 常量时间鉴权，未鉴权即断连。
- 本守护进程为无策略执行器，所有权限审批、金融黑名单与急停守卫留在服务端 `T2Bridge` 与设备宿主安全内核。

## 外部行为

- 启动后向 stdout 打印 `RIFFET_T2_READY <json>`，之后按行处理 `auth`/`ping`/`launch`/`capture`/`tap`/`drag`/`key`/`shutdown`。

## 排障

- `createVirtualDisplay failed`：部分低版本或定制 ROM 限制 shell 建屏标志，查看 `RIFFET_T2_READY` 的 `trusted`/`ownFocus` 或退回主屏 T1。
- `NO_FRAME`：隐藏屏尚未绘制首帧，先执行一次 `launch` 再 `capture`。
