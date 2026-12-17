---
module: mobile.t2-daemon
verify:
  - node scripts/build-t2-dex.mjs
---

## 职责

纯 Java 8 无第三方依赖的 R4 / T2 shell 后台虚拟屏守护进程（编译产出 `bin/t2/riffet-t2.dex`），经 `adb push` 与 `app_process / riffet.t2.T2Daemon` 以 UID 2000 拉起，在隐藏 `VirtualDisplay` 上完成独立 App 启动、帧捕获与跨屏触控注入，不抢占机主主屏。

## 入口

- 进程主入口与 NDJSON 协议调度 → `src/riffet/t2/T2Daemon.java`。
- Android 14+ 隐藏 `VirtualDisplay` 建屏、标志协商与 `ImageReader` 帧缓存 → `src/riffet/t2/VirtualScreen.java`；`rotate()` 实时换宽高并重建 `ImageReader`。
- 主屏（`displayId=0`）镜像采集：`FLAG_PUBLIC | FLAG_AUTO_MIRROR` 快路径 + `screencap -p` 兜底 → `src/riffet/t2/MainScreen.java`（首次 main 采集时惰性建屏）。
- 跨 `displayId` 触控、弧线拖拽、按键与 ASCII 文本注入 → `src/riffet/t2/InputInjector.java`。
- argv 数组子进程（`screencap`/`input`/`settings`/`cmd`，无 shell 注入）→ `src/riffet/t2/ShellCmd.java`。
- 轻量 JSON 解析与序列化 → `src/riffet/t2/MiniJson.java`。

## 不变量

- 零外部依赖，仅面向 `android.jar` 编译为最小 dex；所有反射均做优雅降级并在 `RIFFET_T2_READY` 回报真实能力（`displayId`、`trusted`、`ownFocus`）。
- 仅监听 `127.0.0.1` 随机端口，首条消息强制通过 `--token` 常量时间鉴权，未鉴权即断连。
- 本守护进程为无策略执行器，所有权限审批、金融黑名单与急停守卫留在服务端 `T2Bridge` 与设备宿主安全内核。
- 所有 op 接受可选 `target: "virtual"`（默认，隐藏屏）或 `"main"`（前台 `displayId=0`）；非法值返回 `INVALID_ARGUMENT`。全局硬件键（POWER/VOLUME/WAKEUP）无论 target 都注入 0。

## 外部行为

- 启动后向 stdout 打印 `RIFFET_T2_READY <json>`，之后按行处理 `auth`/`ping`/`launch`/`capture`/`tap`/`drag`/`key`/`text`/`rotate`/`action`/`shutdown`。
- `text`：ASCII 优先走 `InputInjector` 的 `KeyCharacterMap` 定向注入，再退 `input -d <id> text`（空格转 `%s`）与无 `-d` 的 `input text`；Unicode/CJK 走 `cmd clipboard set` + `KEYCODE_PASTE`，设备不支持时返回 `TEXT_INJECT_FAILED`，不写坏输入框。
- `action`：`notifications` → `cmd statusbar expand-notifications`，`quick_settings` → `cmd statusbar expand-settings`。

## 排障

- `createVirtualDisplay failed`：部分低版本或定制 ROM 限制 shell 建屏标志，查看 `RIFFET_T2_READY` 的 `trusted`/`ownFocus` 或退回主屏 T1。
- `NO_FRAME`：隐藏屏尚未绘制首帧，先执行一次 `launch` 再 `capture`。
- 主屏镜像无帧（OEM 限制 `AUTO_MIRROR`）：`MainScreen` 自动永久降级到 `screencap -p`，响应始终 `displayId:0, unchanged:false`。
