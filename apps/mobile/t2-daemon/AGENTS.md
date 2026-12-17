---
module: mobile.t2-daemon
verify:
  - node scripts/build-t2-dex.mjs
---

## 职责

纯 Java 8 无第三方依赖的 R4 / T2 shell 后台虚拟屏守护进程（编译产出 `bin/t2/riffet-t2.dex`），经 `adb push` 与 `app_process / riffet.t2.T2Daemon` 以 UID 2000 拉起，在隐藏 `VirtualDisplay` 上完成独立 App 启动、帧捕获、跨屏触控注入，并新增硬件 H.264 推流（VS2 二进制）与实时触控输入车道，不抢占机主主屏。

## 入口

- 进程主入口、每连接一线程与 `auth`/`media`/`input` 握手分流、NDJSON op 调度 → `src/riffet/t2/T2Daemon.java`。
- 24 字节大端 VS2 头与 Annex-B 帧写入（纯 Java，可 JVM 单测）→ `src/riffet/t2/Vs2Frame.java`。
- `MediaCodec` H.264 编码、InputSurface、drain 线程发 `CONFIG/KEY/DELTA/DISCONTINUITY`、IDR/动态码率 → `src/riffet/t2/ScreenEncoder.java`。
- 单条媒体流生命周期：几何对齐、挂/卸编码面、JSON 握手、`idr/adapt/stop` 控制读线程 → `src/riffet/t2/MediaSession.java`。
- Android 14+ 隐藏 `VirtualDisplay`、标志协商与 `ImageReader` 帧缓存；编码面挂载期间 `capture()` 回退缓存帧或短暂借面 → `src/riffet/t2/VirtualScreen.java`；`rotate()` 重建 `ImageReader`。
- 主屏（`displayId=0`）：`FLAG_PUBLIC | FLAG_AUTO_MIRROR` 的 JPEG 镜像 + `screencap -p` 兜底，另有独立 `RiffetMainStream` 编码镜像 → `src/riffet/t2/MainScreen.java`。
- 跨 `displayId` 触控：`pointerDown/Move/Up/Cancel` 维护每屏 `downTime`，另有弧线拖拽、按键与 ASCII 文本 → `src/riffet/t2/InputInjector.java`。
- argv 数组子进程（`screencap`/`input`/`settings`/`cmd`，无 shell 注入）→ `src/riffet/t2/ShellCmd.java`；轻量 JSON → `src/riffet/t2/MiniJson.java`。

## 不变量

- 零外部依赖，仅面向 `android.jar` 编译为最小 dex；反射优雅降级，`RIFFET_T2_READY` 回报真实能力（`displayId`、`trusted`、`ownFocus`、`vstreamV2`）。
- 仅监听 `127.0.0.1` 随机端口；三种角色首行都必须是带 `token` 的 JSON 并常量时间校验，失败即回 `UNAUTHORIZED` 断连。
- 每个 accepted socket 独立线程，control/media/input 并发不互堵；媒体与输入 socket 设 `TCP_NODELAY`。
- 全局仅一条活动媒体流：新 `media` 连接先干净关闭旧流（停 codec、卸面、关 socket），再启动新流。
- 媒体结束或 `stop` 必须释放 `MediaCodec` 与 `InputSurface`，并把 `VirtualScreen` 面还原到 `ImageReader.getSurface()`（主屏释放编码镜像），保证 `device_virtual_observe`/JPEG 立刻可用。
- 本守护进程为无策略执行器，权限审批、金融黑名单与急停守卫留在服务端 `T2Bridge` 与设备宿主安全内核。
- 所有 op 接受可选 `target: "virtual"`（默认）或 `"main"`（`displayId=0`）；非法值返回 `INVALID_ARGUMENT`。全局硬件键无论 target 都注入 0。

## 外部行为

- 启动打印 `RIFFET_T2_READY <json>`（含 `"vstreamV2":true`），之后按行处理 `auth`/`ping`/`launch`/`capture`/`tap`/`drag`/`key`/`text`/`rotate`/`action`/`shutdown`。
- `media` 首行 `{"op":"media","token","target","maxEdge":720,"fps":30,"bitrate":1500000}`：回一行 `{"ok":true,"streamId","target","codec":"avc","width","height","fps","bitrate"}`，随后是 VS2 二进制帧；同一连接收 `{"t":"idr"}`/`{"t":"adapt","bitrate"}`/`{"t":"stop"}`。
- `input` 首行 `{"op":"input","token"}`：回 `{"ok":true,"role":"input"}`，随后每行一个 `pointer`（`phase=down/move/up/cancel`，`x/y` 为 0..999）或 `tap/drag/key`；无 `id` 不回包，move 不等 ACK。
- VS2 头 24 字节：magic `RVS2`、version 2、flags、u16 `streamId`（每次编码启动递增）、u32 `seq`、u64 `ptsUs`、u32 `payloadLen`，后接 Annex-B。
- `text`：ASCII 优先定向 `KeyCharacterMap`，再退 `input -d <id> text` 与无 `-d`；Unicode/CJK 走 `cmd clipboard set` + `KEYCODE_PASTE`，失败返回 `TEXT_INJECT_FAILED`。

## 排障

- `createVirtualDisplay failed`：低版本/定制 ROM 限制 shell 建屏，看 READY 的 `trusted`/`ownFocus` 或退回主屏 T1。
- 编码器 `configure` 失败或花屏：尺寸已按 16 对齐（短边取 `maxEdge` 并夹 360..1280）；OEM 拒绝 Baseline/`KEY_LATENCY` 时已 try/catch 降级，仍失败会回 `ENCODER_FAILED`。
- `NO_FRAME`：隐藏屏尚未首帧，先 `launch` 再 `capture`；推流中 `capture` 会返回最近缓存帧或短暂借 `ImageReader` 抓一帧。
- 主屏镜像无帧（OEM 限制 `AUTO_MIRROR`）：JPEG 采集自动降级 `screencap -p`；编码镜像独立，不影响该兜底。
- 旋转后画面尺寸不匹配：虚拟屏 `rotate` 会先停掉该 target 的媒体流，relay/viewer 凭新 `streamId`+CONFIG 重连。
