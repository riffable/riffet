---
module: mobile.t2-daemon
verify:
  - node scripts/build-t2-dex.mjs
---

## 职责

纯 Java 8 无第三方依赖的 R4 / T2 shell 后台虚拟屏守护进程（编译产出 `bin/t2/riffet-t2.dex`），经 `adb push` 与 `app_process / riffet.t2.T2Daemon` 以 UID 2000 拉起，在隐藏 `VirtualDisplay` 上完成独立 App 启动、帧捕获、跨屏触控注入，并新增硬件 H.264 推流（VS2 二进制）与实时触控输入车道，不抢占机主主屏。

## 入口

- 进程主入口、每连接一线程与 `auth`/`media`/`input`/`rawframe`/`mt_input` 握手分流、NDJSON op 调度 → `src/riffet/t2/T2Daemon.java`。
- 24 字节大端 VS2 头与 Annex-B 帧写入（纯 Java）→ `src/riffet/t2/Vs2Frame.java`；28 字节大端 RFR1 原始帧头编解码（纯 Java，零 Android 依赖）→ `src/riffet/t2/Rfr1Frame.java`。
- `MediaCodec` H.264 编码与单条媒体流生命周期 → `src/riffet/t2/ScreenEncoder.java`、`src/riffet/t2/MediaSession.java`。
- 低分辨率 `ImageReader` 三缓冲 Latest-Frame-Wins RFR1 直推（`rgb24`/`rgba8888`/`gray8`/`jpeg`，与 VS2 H.264 互不排斥）与 `AUTO_MIRROR`→`SurfaceControl`/`DisplayControl` 二级镜像兜底 → `src/riffet/t2/RawFrameSession.java`、`src/riffet/t2/SurfaceControlMirror.java`。
- Android 14+ 隐藏 `VirtualDisplay` → `src/riffet/t2/VirtualScreen.java`；主屏（`displayId=0`）`AUTO_MIRROR`→`SurfaceControl`→`screencap` 三级采集、`DisplayListener` 旋转热同步 → `src/riffet/t2/MainScreen.java`。
- 跨 `displayId` 触控：纯 Java 10-Slot 多指状态机（`BATCH` 合并、500 ms 租约看门狗）与零 GC `PointerProperties`/`PointerCoords` 池，单指 `pointerDown/Move/Up/Cancel` 映射 `slot 0` 保持兼容 → `src/riffet/t2/MultiTouchStateMachine.java`、`src/riffet/t2/InputInjector.java`。
- argv 数组子进程（无 shell 注入）→ `src/riffet/t2/ShellCmd.java`；轻量 JSON → `src/riffet/t2/MiniJson.java`。

## 不变量

- 零外部依赖，仅面向 `android.jar` 编译为最小 dex；反射优雅降级，`RIFFET_T2_READY` 回报真实能力（`displayId`、`trusted`、`ownFocus`、`vstreamV2`、`rfr1V1`、`mtInputV1`、`rotation`）。
- 仅监听 `127.0.0.1` 随机端口；五种角色首行都必须是带 `token` 的 JSON 并常量时间校验，失败即回 `UNAUTHORIZED` 断连。
- 每个 accepted socket 独立线程，control/media/input/rawframe/mt_input 并发不互堵；媒体、原始帧与输入 socket 设 `TCP_NODELAY`。
- 全局仅一条活动 `media` 流与一条独立活动 `rawframe` 流（两者互不排斥）；新连接先干净关闭同槽旧流，再启动新流。
- 媒体结束或 `stop` 必须释放 `MediaCodec` 与 `InputSurface`，并把 `VirtualScreen` 面还原到 `ImageReader.getSurface()`（主屏释放编码镜像），保证 `device_virtual_observe`/JPEG 立刻可用。
- 同屏的旧单指操作和 `mt_input` 互斥。断连只取消本连接的触点。主屏旋转或实时输入租约过期时发 `CANCEL`，主动 `UP` 仍正常抬指。
- 本守护进程为无策略执行器，权限审批、金融黑名单与急停守卫留在服务端 `T2Bridge` 与设备宿主安全内核。
- 所有 op 接受可选 `target: "virtual"`（默认）或 `"main"`（`displayId=0`）；非法值返回 `INVALID_ARGUMENT`。全局硬件键无论 target 都注入 0。

## 外部行为

- 启动打印 `RIFFET_T2_READY <json>`（含 `"vstreamV2":true,"rfr1V1":true,"mtInputV1":true`），之后按行处理 `auth`/`ping`（含 `displayWidth`/`displayHeight`/`rotation`）/`launch`/`capture`/`tap`/`drag`/`key`/`text`/`rotate`/`action`/`shutdown`。
- `media` 首行 `{"op":"media","token","target","maxEdge":720,"fps":30,"bitrate":1500000}`：回一行元数据，随后是 VS2 二进制帧；同连接收 `{"t":"idr"}`/`{"t":"adapt","bitrate"}`/`{"t":"stop"}`。
- `rawframe` 首行 `{"op":"rawframe","token","target","width":480,"height":270,"fps":30,"fmt":"rgb24","quality":75}`：回一行几何与 `mirrorTier` 元数据，随后是 28 字节大端 `RFR1` 头 + 原始/JPEG 载荷。
- `input` 首行 `{"op":"input","token"}`：回 `{"ok":true,"role":"input"}`，随后每行单指 `pointer`（0..999）或 `tap/drag/key`。
- `mt_input` 首行 `{"op":"mt_input","token","target","leaseMs":500,"coordScale":0}`：回一行几何/槽位元数据，支持紧凑文本（`DOWN`/`MOVE`/`UP`/`BATCH`/`RELEASE_ALL`/`PING`/`HB`/`STATS`/`QUIT`）与 NDJSON 双线格式。
- 握手声明 `finishAckV1` 时，`FINISH CANCEL` 取消手势，`FINISH UP` 正常抬指。系统接受释放且连接交还操作权后回 `RELEASED n`，拒绝时回 `ERR RELEASE_FAILED`。晚到的旧连接清理不能影响新连接。
- `text`：ASCII 优先定向 `KeyCharacterMap`，再退 `input -d <id> text` 与无 `-d`；Unicode/CJK 走 `cmd clipboard set` + `KEYCODE_PASTE`，失败返回 `TEXT_INJECT_FAILED`。

## 排障

- 主屏连续按住时收到外部点击，系统可能结束触摸却不给浮层发事件。多指 MOVE 等系统派发结果，被拒时清空触点并停止本批。用应用收到的事件和 STATS 一起核验。

- `createVirtualDisplay failed`：低版本/定制 ROM 限制 shell 建屏，看 READY 的 `trusted`/`ownFocus` 或退回主屏 T1。
- 编码器 `configure` 失败或花屏：尺寸已按 16 对齐（短边取 `maxEdge` 并夹 360..1280）；OEM 拒绝 Baseline/`KEY_LATENCY` 时已 try/catch 降级，仍失败会回 `ENCODER_FAILED`。
- `NO_FRAME`：隐藏屏尚未首帧，先 `launch` 再 `capture`；推流中 `capture` 会返回最近缓存帧或短暂借 `ImageReader` 抓一帧。
- 主屏镜像无帧（OEM 限制 `AUTO_MIRROR`）：JPEG 采集自动降级 `screencap -p`；编码镜像独立，不影响该兜底。
- 旋转后画面尺寸不匹配：虚拟屏 `rotate` 会先停掉该 target 的媒体流，relay/viewer 凭新 `streamId`+CONFIG 重连。
