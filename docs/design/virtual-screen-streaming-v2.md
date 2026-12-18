# Riffet 后台虚拟屏 H.264 推流技术设计（Phase 2）

日期：2026-12-17。状态：设计稿，尚未实现。范围：`apps/mobile/t2-daemon`、`apps/mobile/androidApp` 的 `VirtualScreenPlugin` 与 `WirelessAdbBootstrap`、`apps/mobile/t2-wireless` 的 `T2LocalClient`、`apps/server` 的 `t2-bridge.ts` 与设备路由、内置插件 `plugins/riffet/mobile-virtual-screen`（`channel.ts` / `protocol.ts` / `web/VirtualScreenPanel.tsx`）。关联文档：[DEVICES.md](../DEVICES.md) §3/§5（DeviceChannel 与 T2）、[MOBILE-PLUGINS.md](../MOBILE-PLUGINS.md) §2（端侧内核与插件边界）、[channels.md](channels.md)（插件通道生命周期）。

本文设计「画面从 Android 设备到浏览器 canvas」这一段，覆盖两个目标：**副屏**（后台 `VirtualDisplay`，`target: 'virtual'`，displayId 为守护进程分配的 N）与**主屏**（`displayId = 0`，`target: 'main'`）。Web 右侧栏面板从单一的「后台副屏」升级为统一的 **「手机屏幕」** 实时预览与操控面，顶部用分段切换在主屏/副屏之间切换，两条目标共用同一套 VS2 管线、canvas 渲染器与触摸/按键路径。Agent 的 `device_virtual_observe` 截图、`device_virtual_act` 批操作继续走现有 Pull 通道，不被推流替换；副屏两者如何共用同一个 `VirtualDisplay` 是 §3.1 的重点，主屏的两条运输层（shell 镜像 / 无障碍兜底）见 §3.6。

## 0. 决策摘要

| 问题 | 决定 |
| --- | --- |
| P2 画面格式 | 设备侧硬件 H.264（`video/avc`）Push，默认 720p、30 fps、1–2 Mbps；JPEG Pull 保留为降级与 Agent 截图路径 |
| 编码位置 | `T2Daemon`（shell `app_process`）内新增 `ScreenEncoder`，`MediaCodec.createInputSurface()` 直接作为 `VirtualDisplay.setSurface(...)` 的输出面，推流时无 `ImageReader`、无 `Bitmap`、无 CPU 读回 |
| 传输形态 | 新增统一二进制帧格式 VS2（24 字节头 + NAL 载荷）。USB/LAN 走 `adb forward` 的第二条 TCP 连接；无线/5G 走设备主动拨出的 `WS /api/devices/me/media` |
| 观看者侧 | 复用现有插件通道 `/api/integrations/riffet.mobile-virtual-screen/channels/live`，新增二进制 WS 消息；浏览器用 `WebCodecs VideoDecoder` + `<canvas>` 渲染，不支持时按 MSE fMP4 → P1 JPEG 降级 |
| 控制面 | 与媒体面分离：高频触摸走独立的输入通道（守护进程 `input` 连接 / `WS /api/devices/me/input`，无逐事件回执）；`launch`/`stop`/`key` 等需要结果的离散操作仍走 NDJSON RPC 与 `DeviceChannel` 调用 |
| 背压 | 服务端按观看者丢 P 帧、请求 IDR、向设备下发降档（30 fps/1.5 Mbps → 15 fps/900 kbps → 8 fps/500 kbps），不靠排队吸收抖动 |
| 多观看者 | 服务端 `MediaHub` 按 `deviceId + target` 单源扇出，载荷 `Buffer` 共享、不解码不转码不落盘；0 观看者 2 s 后停编码并把显示面切回 `ImageReader`，`VirtualDisplay` 不销毁 |
| 统一面板 | Web 侧改名为「手机屏幕」，顶部分段切换 `主屏 (displayId=0)` / `副屏 (VirtualDisplay)`；线协议与控制消息统一带 `target: 'main' \| 'virtual'`，同一时刻每设备只推一个目标 |
| 主屏运输 | Tier A：T2Daemon 以 shell 权限镜像 display 0 到 `MediaCodec` InputSurface（无 MediaProjection 弹窗），输入注入 display 0；Tier B：仅有 accessibility 时回退 `screen-agent` 的 `capture_frame`/`act_gestures`，约 3 fps JPEG |
| 安全 | 金融/支付包在 launch 前与前台切换时双重拦截（主屏与副屏都生效）；`FLAG_SECURE` 由合成层黑帧兜底并保留近黑检测；`allowControl=false` 或吊销立即拆编码器与全部流套接字 |
| 上线方式 | 服务端开关 `RIFFET_VSTREAM_V2` + 设备能力协商，默认关闭、灰度打开；任一环节失败自动回退现有 JPEG 通道 |

## 1. 背景与瓶颈拆解

### 1.1 P0 现状：每帧一次 Pull-JPEG 往返

当前链路（代码事实）：

- 守护进程 `riffet.t2.VirtualScreen` 用 `ImageReader.newInstance(w, h, RGBA_8888, 2)` 接收 `VirtualDisplay` 画面，在 `riffet-t2-reader` 线程里 `acquireLatestImage()`，把 `RGBA_8888` 像素经 `Bitmap.createBitmap` + `copyPixelsFromBuffer`（处理 `rowStride` 对齐）拷贝成 `Bitmap` 缓存。
- `capture(maxEdge, quality, includeLuma)` 同步再拷一份 `Bitmap`，缩放到长边 ≤ `maxEdge`（守护进程内夹到 256..1600），`Bitmap.compress(JPEG, quality)` 后 Base64（`NO_WRAP`）输出。
- 节拍在插件通道 `channel.ts`：`FRAME_INTERVAL_MS = 330`（名义 3 fps），且 `setTimeout` 是在一次 `pump()` **完成之后**才排下一次，实际周期 = 采集耗时 + 330 ms。`CAPTURE_MAX_EDGE = 960`、`CAPTURE_QUALITY = 72`、`BACKPRESSURE_BYTES = 512 KiB`。
- 两条设备传输：
  - **Path B（USB / 服务端 LAN adb）**：`T2Bridge` spawn `adb shell app_process`，解析 `RIFFET_T2_READY`，`adb forward tcp:0 tcp:<daemonPort>`，Node 侧连回环端口说 NDJSON；一个会话一个 socket，`session.queue` 把所有请求串行化，同一时刻只有一个在途请求。
  - **Path A（无线 / 5G / NAT）**：手机内 `VirtualScreenPlugin` 经 `T2LocalClient` 连本机守护进程（同样 NDJSON、`Mutex` 串行、逐请求等响应），再把 `capture` 包成 `plugin.call` 经 `DeviceChannel`（`/api/devices/me/stream` 下行 Call 事件）发给服务端；设备执行完用 **HTTP POST receipt**（`postDeviceCallResult`，带重试）回传结果。
- Web 面板收到 `{type:'frame', jpegBase64}` 后 `JSON.parse`、Base64 解码、拼成 `data:image/jpeg;base64,...` 赋给 `<img>`。手势只在 `pointerup` 时把整段路径打成一个 `drag` 发出（`VirtualScreenPanel.tsx:134-154`），按下到抬起期间画面没有任何控制反馈。

### 1.2 单帧延迟与带宽账（P0）

下表是结构分解；耗时区间是按主流云机/中端 Android 与公网 5G 的工程估算，M1 埋点上线后用实测 P50/P95 替换。

| 阶段 | LAN / USB | 5G 无线插件中继 | 说明 |
| --- | --- | --- | --- |
| 合成 → `ImageReader` 回调 | 16–66 ms | 16–66 ms | 1–4 个 vsync；静态画面没有新帧时回调不触发 |
| RGBA 读回 + `Bitmap` 拷贝/裁剪 | 6–15 ms | 6–15 ms | 1080×2400×4 ≈ 10.4 MB/帧 |
| 缩放 + JPEG q72 + Base64 | 20–45 ms | 20–45 ms | 软件编码，Skia/libjpeg 路径 |
| 守护进程 → App 回环 NDJSON | <1 ms | <1 ms | |
| `plugin.call` 下行 + receipt HTTP 上行 | — | 40–140 ms | 两次独立传输；receipt 失败还有重试 |
| adb forward NDJSON 往返 | 2–10 ms | — | 且被 `session.queue` 串行化 |
| 服务端 → 浏览器 WS + JSON/Base64 + `<img>` 解码 | 15–40 ms | 15–40 ms | data URL 路径无法增量渲染 |
| 330 ms 节拍 + 串行等待 | 均值 ≈165 ms，最坏 ≈330 ms | 同左 | 下一拍在上一拍完成后才计时 |
| **玻璃到玻璃典型合计** | **约 250–450 ms** | **约 400–800 ms** | 实测口径见 §7 |
| **实际帧率** | **2.5–3.5 fps** | **2–3 fps** | 节拍与采集耗时共同决定 |

带宽侧的关键事实：960 长边（约 432×960）q72 的 UI 类 JPEG 约 45–80 KB，复杂画面 120–200 KB；Base64 + JSON 信封再膨胀约 37%。按 3 fps 计，平均已达 **1.5–2.6 Mbps**，复杂帧峰值超过 5 Mbps。也就是说现在用 3 fps 消耗的带宽，已经接近 P2 在 720p30 H.264 下的预算——问题不在带宽总量，而在「每帧一次请求-应答 + 帧内全量压缩 + 串行排队」把延迟和帧率锁死。

### 1.3 P1（优化 JPEG）与 P2（Push H.264）目标对比

P1 不换编码，只修传输与节拍，作为 P2 的过渡版本和永久降级档：

| 维度 | P0 现状 | P1 优化 JPEG | P2 Push H.264（本文） |
| --- | --- | --- | --- |
| 帧率 | 2.5–3.5 fps | LAN/adb 10–15 fps；5G 中继 8–12 fps | 默认 30 fps，高动态场景可切 60 fps |
| 延迟 | LAN 250–450 ms / 5G 400–800 ms | LAN 120–220 ms / 5G 250–450 ms | LAN P50 <100 ms / 5G P50 <180 ms |
| 帧交付模型 | 每帧一次 RPC，服务端轮询触发 | 节拍缩短 + 采集/发送流水线重叠；服务端→Web 改二进制 JPEG（去 Base64） | 设备主动 Push 编码后的 NALU，无请求往返 |
| 压缩 | 逐帧 JPEG | 逐帧 JPEG，质量/长边自适应 | 硬件 H.264 帧间压缩，GOP 2 s + 按需 IDR |
| 720p 码率 | 无 720p 档（960 长边） | 约 2–4 Mbps @10–15 fps | **1–2 Mbps @30 fps**（VBR 均值） |
| 手机 CPU | 读回 + 软件 JPEG，约一个核的 30–60%（随帧率线性涨） | 同路径，10–15 fps 时持续占用高 | 硬件编码器，推流相关进程合计 **<15% 整机 CPU** |
| 交互 | 松手才发整条 drag | 指针事件批量发送 | `down/move/up` 实时流，move 合并 |
| 弱网 | 512 KiB 缓冲超了丢一帧，延迟仍在队列里累积 | 同左 + 自适应降质 | 丢 P 帧、请求 IDR、降帧率/码率，延迟有硬上限 |
| Agent 截图 | `capture` | 不变 | 不变（`ImageReader` 单帧路径保留） |

P2 的量化验收门槛统一列在 §7.3。

### 1.4 延迟预算（P2 设计值）

按 30 fps（帧间隔 33 ms）、720p、低延迟编码配置分解：

| 阶段 | LAN 预算 | 5G 预算 |
| --- | --- | --- |
| 合成 → InputSurface → 编码器输出（低延迟模式，1–2 帧） | 16–33 ms | 16–33 ms |
| 设备 → Riffet Server（WS/TCP，单向上行，无往返） | 1–5 ms | 20–60 ms |
| 服务端解析头 + 扇出 | <1 ms | <1 ms |
| Server → 浏览器 | 1–5 ms | 20–60 ms |
| WebCodecs 解码 + rAF 上屏（1–2 帧） | 16–50 ms | 16–50 ms |
| **合计 P50** | **约 50–95 ms（目标 <100 ms）** | **约 75–175 ms（目标 <180 ms）** |

预算成立的前提是全链路不堆积：任何一段出现排队，都必须按 §4.5 丢帧或降档，而不是让队列把延迟越攒越大。

## 2. 总体架构：从每帧 Pull 升级为持久 Push 视频流

### 2.1 两条传输路径

```text
路径 A：无线 / 5G / NAT（手机主动外连，无需服务器能直连手机）

  VirtualDisplay("RiffetVirtual", 1080x2400, dpi=420)
        │  setSurface(encoderInputSurface)   ← 推流模式；零 CPU 拷贝
        ▼
  MediaCodec video/avc（ScreenEncoder，硬件）
        │  VS2 帧（CONFIG/IDR/P，Annex-B NALU + ptsUs + seq）
        ▼
  T2Daemon 本地媒体套接字 127.0.0.1:<mediaPort>（VS2 over TCP，仅 loopback）
        │  T2MediaClient（App 内，t2-wireless 模块）
        ▼
  VirtualStreamRelay（VirtualScreenPlugin 同进程）
        │  WS /api/devices/me/media  (Authorization: Bearer <deviceToken>)
        │  二进制 WS message = 一个完整 VS2 帧；文本帧 = start/pause/adapt/idr/stats
        ▼
  Riffet Server：devices-media 路由 → MediaHub（按 deviceId:target 单源）
        │  同一 Buffer 零拷贝扇出（不解码、不转码、不落盘）
        ▼
  插件通道 /api/integrations/riffet.mobile-virtual-screen/channels/live
        │  二进制 WS：VS2 帧原样转发；文本帧：media-info / fallback / error
        ▼
  Browser：WebCodecs VideoDecoder → VideoFrame → <canvas>（rAF 取最新帧）


路径 B：USB / 服务端 LAN adb（服务器能直接 adb 到手机）

  VirtualDisplay → MediaCodec → T2Daemon 媒体套接字 127.0.0.1:<mediaPort>
        ▲ adb forward tcp:<localPort> tcp:<mediaPort>
        │
  T2Bridge（apps/server/src/riffet-mcp/t2-bridge.ts）
        │  Node net.Socket 直连，读 VS2，写入 MediaHub 作为该 deviceId 的 source
        ▼
  MediaHub → 插件通道二进制 WS → Browser WebCodecs <canvas>
```

两条路径在服务端汇合成同一个 `MediaHub`，观看者侧完全不感知设备走的是 A 还是 B。路径选择沿用 `T2Bridge` 现有判定：有 installation-id 匹配的 ready adb serial 走 B，否则在有 sessionId 且设备上报 `riffet.mobile.virtual-screen` 插件时走 A。

### 2.2 控制面与媒体面显式分离

```text
                     控制面（Control Lane）                 媒体面（Media Lane）
  高频触摸  down/move/up  ──► input 连接（独立 TCP/WS）      VS2 H.264 NALU ──► media 连接
           无回执、可合并、允许丢中间 move                   有序、可按观看者丢 P 帧
  离散操作  launch/stop/key ──► NDJSON RPC / DeviceChannel  编码控制 idr/bitrate/adapt
           要结果、走 DeviceGate 授权/journal/超时            走 media 连接上的文本帧
  Agent     device_virtual_* ──► 现有 MCP → T2Bridge 不变
```

分离的理由是 TCP 与 WS 都是有序字节流：如果触摸事件和视频帧共用一条连接，一个大 IDR 或一段拥塞的媒体发送缓冲会排在触摸前面，控制延迟随码率和丢包波动。拆成两条连接后：

- 媒体连接被打满时，输入连接的小报文仍能优先发出（两条 TCP 各自的发送队列互不阻塞；移动网络上还可由服务端/设备给输入报文打更高的调度优先级）。
- 输入通道不需要 `plugin.call` 的 Call/Receipt 两段往返，也不进 `DeviceCallJournal`，避免高频 move 污染调用日志。
- `launch`、`stop`、`key`、Agent 批操作仍走有授权、有回执、有超时的既有路径，语义不变。

### 2.3 进程与组件边界

| 组件 | 进程 / 位置 | 新增职责 |
| --- | --- | --- |
| `VirtualScreen` | `app_process`（shell uid） | 拥有 `VirtualDisplay`；管理 `ImageReader` 面与编码器 `InputSurface` 面的归属切换；新增新鲜帧等待 |
| `ScreenEncoder`（新） | 同上 | `MediaCodec` 配置、启动、drain、动态码率/IDR、旋转重建 |
| `MainScreenMirror`（新） | 同上 | shell 权限镜像 display 0（AUTO_MIRROR VD 或 SurfaceControl 反射），输出到同一个 `ScreenEncoder` |
| `Vs2Frame`（新） | 同上 | 24 字节头编解码、TCP 长度分帧 |
| `ForegroundGuard`（新） | 同上 | 轮询虚拟屏前台包名，命中拦截名单立即 force-stop 并上报 |
| `T2Daemon` | 同上 | READY 增加 `mediaPort`/`inputPort`；新增 `stream.start/stop`、`pointer.down/move/up` 与 `input` 握手 |
| `T2MediaClient` / `T2InputClient`（新） | 官方 APK 内 `:t2-wireless` | 连守护进程的媒体/输入套接字 |
| `VirtualStreamRelay` / `VirtualInputRelay`（新） | `:androidApp` | 设备侧两条出站 WS 的生命周期、背压与重连 |
| `devices-media` 路由（新） | `apps/server` | `/api/devices/me/media`、`/api/devices/me/input`，设备 bearer 鉴权 |
| `MediaHub`（新） | `apps/server/src/riffet-mcp/` | 按设备管理 source/viewer、配置缓存、扇出与每观看者丢帧 |
| `virtual-screen` 插件 | 内置插件 | `live` 通道升级为文本控制 + 二进制媒体；触摸指针消息；协商与降级 |
| `VirtualScreenPanel` | 插件 Web | WebCodecs 画布、实时指针、降级提示 |

守护进程仍通过无线调试的 shell 通道由 `WirelessAdbBootstrap` 拉起，不新增任何手机端动态代码加载；编码器是 Android 系统 `MediaCodec`，不属于下载的 `.dex`/原生脚本，符合 [MOBILE-PLUGINS.md](../MOBILE-PLUGINS.md) §2.0 的红线。

### 2.4 统一目标模型：`target: 'main' | 'virtual'`

「手机屏幕」面板的两个分段对应两个采集目标，但传输与渲染只有一套：

| | 副屏 `virtual` | 主屏 `main` |
| --- | --- | --- |
| displayId | `VirtualScreen.displayId`（守护进程 READY 上报，通常 > 0） | 固定 `0` |
| 采集源 | `VirtualDisplay` 直接输出到编码器面（§3.1） | shell 镜像 display 0（§3.6 Tier A）或 `screen-agent` 截图（Tier B） |
| 输入注入 | `InputInjector` 绑定该 displayId | 同一 `InputInjector` 绑定 `0`；Tier B 走无障碍手势 |
| 生命周期 | 守护进程常驻期间保持 VD；0 观看者停编码、保留 VD | 镜像会话随观看者建立/拆除，不创建常驻虚拟屏；Tier B 无长连接 |
| 能力位 | `virtual.stream/v2`（插件已上报 ops） | `main.mirror/shell`（T2 就绪）或 `main.accessibility`（screen-agent 可用） |

线协议中所有与画面/输入相关的消息都带 `target` 字段；`MediaHub` 的键是 `${deviceId}:${target}`，两个目标的 viewer 集合互不串流。为控制硬件编码器实例数（低端机通常只允许 1–2 路），**同一设备同一时刻只允许一个目标处于推流态**：分段切换时服务端先对旧 target 发 `pause`/`stop`、收到 source 确认或超时（500 ms）后再启动新 target；面板在切换期间显示同一画布上的加载态，不做整页重挂（避免解码上下文和手势状态销毁重建）。`VirtualDisplay` 本身不随主屏切换销毁，Agent 的 `device_virtual_*` 在用户看主屏时仍可独立工作。

## 3. Android `T2Daemon` 硬件视频编码设计（`MediaCodec`）

### 3.1 输出面归属：直接绑定 vs 双路并存

`VirtualDisplay` 同一时刻只有一个输出 `Surface`（`VirtualDisplay.setSurface(Surface)` 可在运行时切换）。有三种共存方案：

**方案 1：推流时直接把编码器 `InputSurface` 绑给 VirtualDisplay（P2 采用，M2 实现）。**

```text
推流模式：VirtualDisplay ──setSurface──► codec.createInputSurface()
快照模式：VirtualDisplay ──setSurface──► ImageReader.surface（现有路径不变）
```

- 推流期间没有 `ImageReader` 回调、没有 RGBA 读回、没有 `Bitmap`/JPEG，GPU/SurfaceFlinger → 编码器全程在媒体栈内。
- Agent `device_virtual_observe` 在「无观看者」时本就走快照面，零影响：0 观看者 2 s 后编码器已释放、面已切回 `ImageReader`。
- 「有观看者且 Agent 同时 observe」是唯一需要处理的交叉场景。M2 的处理是一次**快照插入（snapshot interleave）**，由 `SurfaceOwner` 锁串行化：
  1. `stream.beginSnapshot()`：停 drain，`virtualDisplay.setSurface(reader.getSurface())`；
  2. 在 reader 线程上等一个**新**帧（新增 `awaitFreshFrame(timeoutMs=500)`，用序号 + `CountDownLatch`，不能复用 `latestBitmap`——那是切面前的旧帧）；
  3. 走现有缩放/JPEG/luma/近黑检测；
  4. 切回编码器面，`PARAMETER_KEY_REQUEST_SYNC_FRAME` 请求 IDR，恢复 drain。
  5. 编码器面重连在个别 OEM 上不稳定时，退化为「释放旧 codec → 新建 codec + 新 InputSurface → 重绑 → IDR」，代价约 200–500 ms，结果正确优先。
- 代价：一次 observe 让观看者看到一次最多约 0.5 s 的停顿和一个 IDR。Agent 工具调用间隔是秒级，这个频率可接受；observe 本身的截止时间是 30 s，切换预算占比很小。

**方案 2：GL 双路（M3 评估）。** VirtualDisplay → `SurfaceTexture` → GL 线程把纹理同时画到编码器 `InputSurface` 和按需 `ImageReader`。推流仍无 CPU 读回，快照随时可取，还能以 1 Hz 低分辨率回读做 `FLAG_SECURE` 检测。成本是 EGL/`SurfaceTexture` 生命周期、纹理变换矩阵和更多 OEM 变量（shell `app_process` 无 Activity，需自行建 EGLContext）。M2 先用方案 1 拿到性能目标，M3 在真机矩阵上若「observe 打断观看」投诉成立再上方案 2。

**方案 3：两个 VirtualDisplay。** 不可行：App 由 `am start --display <id>` 固定在一个 displayId 上，第二个 VD 拿不到同一任务；`AUTO_MIRROR` 只镜像默认主屏，不能镜像另一个虚拟屏。

`VirtualScreen` 因此新增一个 `SurfaceOwner`（单线程 `HandlerThread` 或 `synchronized` 状态机），所有 `setSurface`、`capture`、编码启停都经过它，避免「capture 正在拷贝 Bitmap 时面被切走」的竞态。

### 3.2 编码参数

新增 `riffet.t2.ScreenEncoder`，默认 profile（可被 `stream.start` 参数覆盖）：

| 参数 | 值 | 理由 |
| --- | --- | --- |
| MIME | `video/avc` | WebCodecs / MSE 全平台支持最好；不用 HEVC，避免 WebCodecs 与许可碎片化 |
| 分辨率 | 720 短边档：源 1080×2400 → 720×1600；源 1080×2340 → 720×1560（均按 §3.4 对齐） | 720p 级清晰度，码率预算内；坐标仍是 0..999 归一化，缩放不影响映射 |
| `COLOR_FormatSurface` | 必设 | 输入是 Surface，不做颜色格式协商 |
| `KEY_FRAME_RATE` | 30（可 60） | 与 `stream.start.fps` 一致 |
| `KEY_BIT_RATE` / `KEY_BITRATE_MODE` | 1_500_000 bps；`BITRATE_MODE_VBR`（不支持则 CBR） | 1–2 Mbps 均值目标；VBR 让静态 UI 省码率、文字/动画给峰值 |
| `KEY_I_FRAME_INTERVAL` | 2 秒 | 常规周期 IDR，限制丢包后的最坏恢复时间 |
| `KEY_REPEAT_PREVIOUS_FRAME_AFTER` | 500_000 µs（2 fps） | 静态界面持续产生极小 P 帧，保证解码器不饿死、观看者加入时有连续时间线 |
| 低延迟 | API 30+ 设 `KEY_LOW_LATENCY=1`；有 `KEY_PRIORITY`（0 realtime）时设实时 | 关掉编码器内部缓冲；低版本反射失败就跳过 |
| Profile/Level | 优先 `AVCProfileConstrainedBaseline`/Baseline，其次 Main；实际以 SPS 为准 | Baseline 无 B 帧、解码器延迟最低；`avc1.42E01E` 是 Web 侧最低能力探针 |
| 码率动态调整 | `setParameters(Bundle{PARAMETER_KEY_VIDEO_BITRATE})` | 降档不重建 codec |
| 即时 IDR | `setParameters(Bundle{PARAMETER_KEY_REQUEST_SYNC_FRAME})` | 新观看者加入、丢包恢复、面切换后调用 |

输出在专用 drain 线程：`dequeueOutputBuffer(timeoutUs=10_000)`，处理三类 buffer：

- `BUFFER_FLAG_CODEC_CONFIG`：CSD（SPS/PPS），封装成 `FLAG_CONFIG` 的 VS2 帧，缓存最新一份发给后加入的观看者；
- `BUFFER_FLAG_KEY_FRAME`（兼容旧名 `BUFFER_FLAG_SYNC_FRAME`）：`FLAG_KEY`；
- 其余：`FLAG_DELTA`。

`presentationTimeUs` 直接用 `buffer.presentationTimeUs` 写入 VS2 的 `ptsUs`；`seq` 由编码器单调递增。编码异常（`MediaCodec.CodecException`）按 §3.5 处理。

### 3.3 守护进程协议扩展

`T2Daemon` 现在只有一个 `ServerSocket` 且 `handleClient` 占住 accept 循环（同一时刻只服务一个 NDJSON 客户端）。P2 扩展为同一 loopback 端口上的**首行握手分流**，避免多开端口和改动 READY 字段语义过大：

- 首行 `{"op":"auth","token":"..."}`：现有 NDJSON RPC，行为不变。新增 op：
  - `stream.start {target:'virtual'|'main', width?,height?,fps?,bitrate?}`：创建/重建 `ScreenEncoder`；`virtual` 把 VD 面切到编码器面，`main` 启动 `MainScreenMirror` 镜像 display 0；开始往媒体连接推帧；返回 `{mediaStreamId, codec, width, height, transport}`。
  - `stream.stop`：停 drain、release codec、面切回 `ImageReader`。
  - `stream.idr`、`stream.bitrate {bitrate}`、`stream.fps {fps}`：运行时控制。
  - `pointer.down/move/up {x,y,id?}`：离散化的实时触摸（经输入连接使用，见下）。
- 首行 `media <token>`：认证后进入 VS2 二进制输出模式。守护进程把 `ScreenEncoder` 的帧按 VS2 分帧写该连接；TCP 层用 `payloadLen` 定界。只接受一个媒体连接（单一 App 或单一 adb forward 消费方），新连接替换旧连接。
- 首行 `input <token>`：认证后进入单向输入模式，每行一个 JSON 事件（`pointer` / `key`），**不回响应**；事件投到单线程 `InputInjector` 队列顺序执行，避免与 RPC 的 tap/drag 互相插队。

READY JSON 增加 `"media": true` 与协议版本 `"vstream": 2`（不新增端口号，沿用 `port`；adb forward 同一本地端口可建多条连接）。`T2Bridge` 与 `T2LocalClient` 都按「同一端口、三种首行」使用。

`InputInjector` 增加三个方法，复用现有 `obtainTouch(...)` 的 `MotionEvent` 构造（`setDisplayId` 反射注入不变）：

- `pointerDown(displayId, x, y)`：`ACTION_DOWN`，记录 `downTime`；
- `pointerMove(displayId, x, y, downTime)`：`ACTION_MOVE`，`eventTime` 取 `SystemClock.uptimeMillis()`；
- `pointerUp(displayId, x, y, downTime)`：`ACTION_UP`。

现有 `tap`/`drag`（守护进程内按 duration 合成路径）保留给 Agent 与降级通道；实时手势走新的 down/move/up，路径采样和时序由 Web 端掌握。

### 3.4 旋转与分辨率变化

`VirtualScreen` 已带 `FLAG_ROTATES_WITH_CONTENT`，内容旋转会改变 `Display.getRotation()` 与实际方向。处理：

- 在守护进程注册 `DisplayManager.DisplayListener`（或编码线程每 500 ms 比对 `screen.width/height` 与 rotation），检测到宽高交换或尺寸变化；
- 旋转跨 90°/270° 时**重建 codec**（`stop/release` → 按新方向对齐尺寸 `configure` → 新 `InputSurface` → `setSurface` → `start`），`streamId` 加 1 并在帧头置 `FLAG_DISCONTINUITY`（复用 flags 保留位），随后立即发 CONFIG + IDR；
- Web 端收到新 `streamId`/CONFIG 后 `decoder.reset()` 再喂新 SPS/PPS，避免旧 SPS 与新尺寸不匹配的花屏；
- 旋转过程中允许丢帧，不做旋转帧缓存。

**16 像素对齐**：硬件 AVC 编码器普遍要求宽高为 16 的倍数，部分高通/MTK 编码器要求 64 对齐。1080 不能被 16 整除（1080 = 16×67+8），直接配置 1080 宽在 ColorOS/One UI/HyperOS 上可能 `configure` 失败或输出花屏。规则：

1. 先从 `MediaCodecInfo.VideoCapabilities` 读 `getWidthAlignment()`/`getHeightAlignment()`（API 21+），按设备声明对齐，拿不到就按 16；
2. 编码尺寸取目标短边（720）按源宽高比算长边，再**向下/向上取整到对齐值**，两端误差控制在 1 个对齐单位内；
3. 不修改 `VirtualDisplay` 本身尺寸（`resize` 会触发 App 配置变更/重建），由 SurfaceFlinger 把显示内容缩放到编码缓冲；归一化坐标 0..999 不受影响。

### 3.5 Android 14/15/16 与厂商 ROM 兼容、失败回退

真机矩阵至少覆盖：AOSP/Pixel（Android 14/15/16）、ColorOS（OPPO/一加）、One UI（三星）、MIUI/HyperOS（小米）、MagicOS（荣耀）。已知风险与对策：

| 风险 | 对策 |
| --- | --- |
| 编码器只接受 16/64 对齐尺寸 | §3.4 对齐 + 尺寸白名单（720×1280、720×1568、720×1600 等） |
| 选错软编码器（`c2.android.avc.encoder`）占 CPU | `MediaCodecList(REGULAR_CODECS)` 枚举，优先 `isHardwareAccelerated()`（API 29+）且名字不在 `google`/`sw` 名单；记录选中的 codec 名到 READY/stats |
| 编码器实例数耗尽（低端机常见 1–2 路上限，被其他 App 占用） | `configure/start` 抛 `CodecException` 时区分 `isRecoverable()`/`isTransient()`：退避 500 ms 重试一次；仍失败则发 `STREAM_UNAVAILABLE` 状态，整条链路回退 P1/P0 JPEG |
| Android 14+ 后台限制 / 厂商省电杀 `app_process` | 守护进程由无线调试 shell 拉起，本就处于 shell 域；引导页保留现有「省电白名单/后台运行」说明；`stream.start` 前探活，断连由 `WirelessAdbBootstrap` 现有自愈逻辑重启 |
| ColorOS/One UI/MIUI 编码器低延迟参数被拒 | 每个 optional key 单独 `containsKey` 判断后再设，异常不致命；`KEY_LOW_LATENCY` 失败就用默认配置 |
| 旋转后编码器报错 | §3.4 重建；连续两次重建失败则 JPEG 降级 |
| `setSurface` 切换在某 ROM 上丢帧/黑屏 | 快照插入优先用「切面 + 等新帧」，失败走 codec 重建；M2 真机逐条记录 ROM 行为 |

回退是**分级**的：硬件编码不可用 → P1 二进制/优化 JPEG；JPEG 通道也失败（守护进程未运行）→ 现有「启动虚拟屏」引导与错误码，不在文档里承诺无限重试。

### 3.6 主屏（displayId = 0）：Tier A shell 镜像与 Tier B 无障碍兜底

主屏与副屏的关键差异：主屏是用户真实屏幕，不能为了推流再建一个承载 App 的虚拟屏，只能**镜像**；且主屏受锁屏、无障碍开关、厂商投屏限制影响更大。设计两级自动选择，面板上只显示当前档位，不让用户理解运输层。

**Tier A：T2Daemon shell 镜像（快路径，H.264，30 fps 目标）。**

守护进程以 shell uid（2000）运行，具备 `adb shell screenrecord` 同等的 Surface 采集能力，不需要 `MediaProjection` 弹窗（`MediaProjection` 的授权对话框属于普通 App 进程；shell 域走 SurfaceFlinger 权限）。实现按机型可用性二选一，统一包在 `MainScreenMirror`：

1. 首选 `DisplayManager.createVirtualDisplay("RiffetMainMirror", w, h, dpi, encoderSurface, VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR | ...)`：`AUTO_MIRROR` 让该 VD 镜像默认 display，输出面直接是编码器 `InputSurface`，与副屏共用同一个 `ScreenEncoder`、VS2 帧和背压逻辑。尺寸取主屏真实分辨率并按 §3.4 对齐；flag 组合同样走现有的分层降级（先带 trusted/own 相关位，失败退到 `AUTO_MIRROR` 基础位）。
2. `AUTO_MIRROR` 被某 ROM 拒绝或镜像出来是黑帧时，用 SurfaceControl 隐藏 API 反射（scrcpy 同类路径）：`SurfaceControl.createDisplay(name, secure)` → `setDisplaySurface(token, encoderSurface)` → 设置 layerStack/镜像 display 0，停止时 release/destroyDisplay。反射方法名按 Android 14/15/16 与厂商差异做能力探测，全部失败则该机型 Tier A 不可用。

输入侧把 `InputInjector` 的 displayId 参数从固定 `screen.displayId` 改为按 target 传入 `0`；`pointer.down/move/up`、`key`、`text`、导航动作都能注入主屏。主屏关闭/锁定时镜像为黑或停在锁屏：Power/Wake 按钮发 `KEYCODE_WAKEUP`（224）唤醒；检测到 `Display.STATE_OFF` 或锁屏时，面板提示「请在手机上解锁」，不实现 PIN 解锁（与 [DEVICES.md](../DEVICES.md) §4「锁屏解锁可选、默认关闭」一致）。

**Tier B：仅无障碍时的零设置兜底（低帧率 JPEG）。**

设备没有配对无线调试、T2 守护进程起不来，但 `riffet.mobile.screen-agent` 无障碍能力可用时（`DeviceCapability.SCREEN_OBSERVE`/`SCREEN_ACT`），主屏模式自动落到现有视觉通道：

- 画面：服务端按约 333 ms 最小间隔（`AccessibilityService.takeScreenshot` 的平台限制，见 [DEVICES.md](../DEVICES.md) §2）调用 `screen-agent.capture_frame`（maxEdge 默认 1024、JPEG），经 `plugin.call`/`DeviceChannel` 回来，走 §5.2 的 JPEG 渲染档；实测目标 3–5 fps，不承诺 H.264 延迟。
- 输入：`pointer` 事件在服务端翻译成 `act_gestures` 的离散手势（down/move/up 按采样合并成一条路径，或直接用 `tap`/`arc_drag`）；Back/Home/Recents/通知栏走 `screen-agent` 的全局动作（`GLOBAL_ACTION_BACK/HOME/RECENTS/NOTIFICATIONS`）。实时性明显低于 Tier A，面板显示「基础模式（无障碍）」档位标记。
- 该档不新增 Android 代码，只在服务端 `MediaHub` 之外加一个 `AccessibilityScreenPump`（复用 `T2Bridge.relayPluginOp` 同款 `DeviceChannel.call`），通道消息仍带 `target:'main'`，Web 控件布局完全相同。

**选择与切换规则**：打开主屏分段时，若设备状态里 T2 READY 且 `mainMirrorSupported !== false` → Tier A；否则若 `screen.observe`/`screen.act` 能力在位 → Tier B；两者都没有 → 面板显示设置引导（开启无线调试配对，或开启无障碍服务），复用设备设置页现有跳转，不在面板内重复教程。运行中 Tier A 编码器失败（§3.5）自动降 Tier B，并在 `media-info` 里带 `transport:'accessibility-jpeg'`。

## 4. 端云推流传输与背压策略

### 4.1 为什么现有 `DeviceChannel` 承载不了 30–60 fps

- 每次 `capture` 是一次完整调用：服务端经 `/api/devices/me/stream` 下行一个 `DeviceCall`，设备 `DeviceGate` 排队、授权、执行，再用 **HTTP POST receipt** 回传；`DeviceChannel.answer` 还有失败重试。每帧至少两段网络传输与一次队列调度。
- `T2Bridge` 的 NDJSON socket 用 `session.queue` 保证「同一时刻只有一个在途请求」；`T2LocalClient` 用 `Mutex` 同样串行。帧是请求-应答，不能在编码线程产出后立刻 push。
- 载荷是 Base64 文本，膨胀 33%，且要过 `DeviceCallJournal`/JSON 序列化；高频帧会污染调用日志与回执存储。
- 节拍由 `setTimeout(330)` + `await capture()` 构成，帧率上限被轮询周期和采集耗时锁死；背压只有「浏览器 `bufferedAmount > 512 KiB` 就跳过本次 capture」一档，跳过发生在采集**之前**，但在途请求和服务端队列仍会堆积，延迟没有上界。

结论：媒体必须走独立的、长连接的、单向 push 的二进制通道；控制调用保持现状。

### 4.2 新端点与鉴权

**设备侧媒体上行（Path A）**

```text
GET /api/devices/me/media          (Upgrade: websocket)
Authorization: Bearer <deviceToken>
Query: v=2&target=virtual|main&codec=avc&w=720&h=1600&fps=30&bitrate=1500000
```

- 与 `/api/devices/me/stream` 一样只认配对设备 bearer（`routes/devices.ts` 现有鉴权中间件），浏览器 cookie 不能冒充设备；若实现显式 id 路径 `/api/devices/:id/media`，服务端校验 `:id` 等于 token 解析出的 deviceId。
- `target` 必填且只接受 `main`/`virtual`；同一设备的第二条 media 连接携带不同 target 时，服务端按 §2.4 的单目标互斥规则要求旧源先停。
- 连接建立时校验设备存在、`allowControl === true`、未被吊销；复用 `auth.onDeviceRevoked`，吊销即 `terminate()`。
- 该连接**仅在存在观看者时由 App 建立**：服务端 `MediaHub` 出现第一个 viewer 时，经现有 DeviceChannel 下行一个轻量 `media.start` 事件（契约 `DeviceStreamEvent` 增加一种类型，载荷含 `target`），App 收到后确保守护进程与对应采集源（副屏 VD 或主屏镜像）就绪再拨 media WS；最后一个 viewer 离开 2 s 后服务端下发 `pause`/设备自行 `stream.stop`。
- WS 二进制消息 = 一个 VS2 帧；文本消息为 JSON 控制（见 §4.3）。

**设备侧输入下行（Path A）**

```text
GET /api/devices/me/input          (Upgrade: websocket)
Authorization: Bearer <deviceToken>
```

服务端只向该连接写文本 JSON 事件（`pointer`/`key`），App 桥到守护进程 `input` 连接；连接不带媒体流量。

**观看者侧（不变路由，扩展消息）**

沿用 `GET /api/integrations/riffet.mobile-virtual-screen/channels/live?sessionId=<id>`（`apps/server/src/plugins/routes.ts:186`）：会话存在且未归档、插件已启用、登录态校验照旧。服务端在该 socket 上：

- 文本帧：现有 `status`/`error` + 新增 `media-info`、`fallback`；入站新增 `watch {target, modes}`、`pointer {target, phase, x, y}`、`key {target, keyCode}`、`nav {target, action}`、`text {target, text}`、`rotate {target}`、`idr`、`quality`；
- 二进制帧：VS2 媒体帧（`socket.send(buffer)`，`ws` 库接受 `Buffer`）；
- 关闭码沿用 4404（会话不存在）/4503（插件关闭），新增 4403 表示设备控制被关闭/吊销。

Path B 不需要设备 WS：`T2Bridge` 直接把 `adb forward` 出来的 TCP 媒体套接字接入同一个 `MediaHub` source。

### 4.3 VS2 线格式

所有路径（守护进程 TCP、设备 WS、插件 WS）使用同一个帧格式，服务端因此可以原样转发字节，不需要重组/重封装：

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
| magic 'R' 'V' 'S' '2' (0x52 56 53 32)                        |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
| version=2     | flags         | streamId (u16 BE)             |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
| seq (u32 BE)                                                  |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
| ptsUs (u64 BE, 高 32 位)                                      |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
| ptsUs (u64 BE, 低 32 位)                                      |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
| payloadLen (u32 BE)                                           |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
| payload: H.264 NALU（Annex-B，00 00 00 01 起始码）            |
```

固定头 24 字节。`flags`：

| bit | 名称 | 含义 |
| --- | --- | --- |
| 0 | `CONFIG` | payload 为 SPS/PPS（来自 `BUFFER_FLAG_CODEC_CONFIG`）；服务端缓存最新一份 |
| 1 | `KEY` | IDR/关键帧 |
| 2 | `DELTA` | P 帧 |
| 3 | `DISCONTINUITY` | `streamId` 变化后的首帧序列，解码器需重置 |

TCP（守护进程媒体口、adb forward）按 `payloadLen` 定界读取；WS 每条 message 恰好一帧，头部仍保留以便 Web 与 TCP 共用解析器。`streamId` 在每次 codec 重建（旋转、降级恢复）时加 1。`seq` 每帧 +1，用于丢包/乱序统计与丢帧判定。

负载约定为 Annex-B；Web 端从 CONFIG 的 SPS/PPS 构造 `AVCDecoderConfigurationRecord`（avcC）作为 `VideoDecoderConfig.description`，并按浏览器要求把 Annex-B 转成 4 字节长度前缀的 AVCC chunk（纯函数转换，配单测；Chromium 也接受部分 Annex-B 输入，但显式转换跨版本最稳）。

媒体控制文本帧（媒体连接，双向 JSON）：

```json
{ "t": "start", "w": 720, "h": 1600, "fps": 30, "bitrate": 1500000 }
{ "t": "adapt", "fps": 15, "bitrate": 900000 }
{ "t": "idr" }
{ "t": "pause" }
{ "t": "resume" }
{ "t": "stats", "fps": 29.4, "kbps": 1320, "dropped": 12, "encMs": 6.2, "queueMs": 4 }
```

`stats` 由设备 1 Hz 上报（编码器实际帧率、码率、drain 耗时、本地写队列），服务端记录到既有 doctor/指标体系，不存帧内容。

### 4.4 `MediaHub`：单源多观看者与空闲回收

```text
MediaHub（apps/server/src/riffet-mcp/media-hub.ts）
  sources: Map<streamKey, Source>      // streamKey = `${deviceId}:${target}`；单目标互斥，同一设备至多一个活动 source
  viewers: Map<streamKey, Set<Viewer>> // 每个插件通道 socket 在当前 target 下一个 Viewer
  configCache: Map<streamKey, Buffer>  // 最新 CONFIG 帧
```

- source 收到一帧：校验长度/魔数 → 更新统计 → 对每个 viewer 调用 `offer(frame)`。`frame` 是同一块 `Buffer`，各 viewer 的 WS 独立发送队列由 `ws` 管理；服务端不复制 payload（各 socket 写时的内部缓冲除外）。
- 新 viewer 加入：立即发缓存的 CONFIG，再向 source 发一次 `idr`（合并 200 ms 内的重复请求），保证新观看者在一个 IDR 周期内出画。
- viewer 慢：按 §4.5 只对该 viewer 丢 P；其他 viewer 不受影响。
- viewer 数归零：启动 2 s 宽限定时器（吸收刷新/重连）；宽限内重新有人则取消。超时后向 source 发 `pause`/`stream.stop`（Path B 直接关媒体 socket 与 forward）：副屏把显示面切回 `ImageReader`，`VirtualDisplay` 与守护进程保留，Agent 截图立刻可用；主屏释放镜像会话，不影响手机正常使用。
- 设备 source 断开：向该 streamKey 的所有 viewer 发 `{type:'error', code:'STREAM_SOURCE_LOST'}`，插件通道按既有退避重连；守护进程由 `WirelessAdbBootstrap`/`T2Bridge` 自愈。
- 设备被吊销或 `allowControl=false`：`hub.teardown(deviceId)` 关闭该设备两个 target 的 source 与全部 viewer 二进制流（close 4403），不等待宽限。

### 4.5 拥塞控制与背压

原则：**延迟优先于完整度**。宁可丢帧花一下，也不让队列积压。

每 viewer 两级阈值（按 30 fps 帧间隔标定，可配置）：

- 帧队列深度 > 2 帧，或 WS `bufferedAmount` > 48 KiB（约 1.5 Mbps 下 250 ms 媒体量）：进入丢帧状态；
- 丢帧状态下只放行 `CONFIG`/`KEY`，丢弃所有 `DELTA`，并把该 viewer 标记 `awaitingIdr`；
- 向 source 请求一次 IDR（全局合并：200 ms 内多个 viewer 的请求只发一个 `idr`）；收到下一个 `KEY` 后恢复放行；
- viewer 自己也在 `decodeQueueSize > 3` 时上报 `{type:'idr'}`，形成客户端侧的第二道防线。

源侧降档（设备上行或多数 viewer 持续拥塞时，由服务端每 500 ms 评估一次）：

| 档位 | fps | 码率 | 触发 |
| --- | --- | --- | --- |
| L0 | 30 | 1500 kbps | 默认 |
| L1 | 15 | 900 kbps | 连续 2 个评估周期出现上行写阻塞或 viewer 丢帧 |
| L2 | 8 | 500 kbps | L1 下仍拥塞 |

恢复用迟滞：降档后至少停留 2 s，之后每 3 s 探测升一档，且要求期间无丢帧；避免在阈值附近反复跳变。码率通过 `PARAMETER_KEY_VIDEO_BITRATE` 即时生效，帧率通过 `KEY_REPEAT_PREVIOUS_FRAME_AFTER`/编码参数与 `stream.fps` 调整（必要时重建 codec）。分辨率 M2 保持 720p 不动（重建面代价大），540p 档列入 M3。

输入通道的背压不同：`pointer.move` 允许合并——发送侧在 rAF 节拍内只保留最新坐标，服务端/设备侧输入队列超过 16 个事件时丢弃中间 move，但 `down`/`up`/`key` 永远不丢、不合并。

## 5. Web 端解码、统一面板与交互（`WebCodecs` + 降级）

### 5.1 解码渲染管线

新增 `web/vstream/VideoStage.ts`（纯逻辑可单测的部分）与面板内的 canvas 阶段：

1. 插件 WS 收到二进制帧 → `Vs2Reader` 解析 24 字节头；CONFIG 帧到达时用 SPS/PPS 生成 `description`（avcC），按 SPS 里的 `profile_idc/constraint_flags/level_idc` 拼 codec 字符串（如 `avc1.42C01F`；能力探针用题目指定的 `avc1.42E01E` Baseline 3.0），调用 `VideoDecoder.isConfigSupported` 校验。
2. `decoder.configure({ codec, description, hardwarePreference: 'prefer-hardware', optimizeForLatency: true })`（不支持的键先特性检测）。
3. 每个 KEY/DELTA 帧转成 `EncodedVideoChunk`：`type: key` 仅给 KEY 帧，`timestamp = ptsUs`（微秒直接作为 chunk 时间戳），`data` 为 AVCC 重封装后的 payload；`decoder.decode(chunk)`。
4. `VideoDecoder` 输出 `VideoFrame`：回调里不直接 `drawImage`，而是 `latestFrame = frame`（若已有未绘制帧，先 `close()` 旧帧）；一个 `requestAnimationFrame` 循环每帧最多绘制一次最新帧：`ctx.drawImage(frame, 0, 0, canvas.width, canvas.height); frame.close()`。canvas 宽高在 CONFIG/`media-info` 时按 coded size 设置，CSS 用 `max-width/max-height` 保持比例。
5. 队列与错误：`decoder.decodeQueueSize > 3` 时丢弃等待策略并请求 IDR；`decoder` 触发 fatal error（`state === 'closed'` 或 `error` 回调）→ 走降级。收到 `DISCONTINUITY`/新 `streamId` → `decoder.reset()` 后等新 CONFIG。

这样渲染侧最多持有一帧待绘，加上解码器内部 1–2 帧，端到端排队不超过约 2–3 个帧间隔。

### 5.2 能力协商与降级层级

面板建立通道后先发 `{type:'watch', modes:['webcodecs','mse','jpeg']}`；服务端结合设备能力与开关选择模式，并通过 `media-info`/`fallback` 告知。

| 优先级 | 模式 | 触发条件 | 实现 |
| --- | --- | --- | --- |
| 1 | WebCodecs H.264 | `window.VideoDecoder` 存在、安全上下文（HTTPS 或 localhost）、`isConfigSupported` 通过 | §5.1 |
| 2 | MSE fMP4 | 无 WebCodecs 但有 `MediaSource` 且支持 `video/mp4; codecs="avc1..."`（含部分 iOS Safari） | Web 侧把 Annex-B 实时封装为 fMP4（初始化段 + 分片），喂 `SourceBuffer`；需要处理时间戳与 append 缓冲清理。M2 可先只做协商占位，M3 补齐 |
| 3 | P1/P0 JPEG | WebCodecs 不存在、非安全上下文（如 `http://<lan-ip>:port` 直连）、配置不支持、解码器 fatal、设备无硬件编码器 | 服务端 `fallback` 后恢复现有 `frame` JSON/二进制 JPEG 泵；面板把 `<canvas>` 切回 `<img>`，同一套手势坐标映射不变 |

注意非安全上下文：`VideoDecoder` 仅在 secure context 可用，局域网 `http://192.0.2.x` 这类访问会直接落到 JPEG 档；文档与设置页应说明本地直连 HTTP 下降级是预期行为，HTTPS/localhost 下才有 H.264。

降级必须是单向自动的：WebCodecs 运行中 fatal → 通知服务端 `{type:'watch', mode:'jpeg'}` → 服务端停 media source（若没有其他观看者）并启动 JPEG 泵；不需要刷新面板。反向（JPEG → H.264）只在重新打开面板或手动重试时进行，避免抖动。

### 5.3 触摸交互延迟优化

把现有「按下记路径、抬手发整条 drag」改为实时事件流，坐标换算仍复用 `toNorm`（0..999）：

- `pointerdown`：立即发 `{type:'pointer', phase:'down', x, y}`，`setPointerCapture`，记录 `downTime`；
- `pointermove`：用 `event.getCoalescedEvents()` 取浏览器合并的采样点，按 rAF 节拍（约 60 Hz）批量/取最新点发送 `move`；发送前检查 WS `bufferedAmount`，拥塞时只保留最新坐标；
- `pointerup`/`pointercancel`：发 `up`；短按未超过 `TAP_SLOP` 时仍由设备侧解释为点击（down+up 间隔即 tap），不再单独发 `tap` 消息，减少一条路径；
- 原有 `tap`/`drag` JSON 消息保留给旧服务端与 Agent 路径，`parseClientMessage` 白名单不变，新增 `pointer` 走同一校验（坐标整数 0..999、phase 枚举、单条点数上限）。

服务端收到 `pointer` 后：Path A 写入 `/api/devices/me/input` WS；Path B 写入守护进程 `input` 连接。守护进程的 `InputInjector` 把事件直接注入 `displayId`，不再有 `drag()` 里 `Thread.sleep(stepDelay)` 的整段阻塞——这是实时跟手与旧 drag 语义的本质区别。`key`（Back/Home）仍是离散 RPC，保证有回执和错误可见。

### 5.4 统一「手机屏幕」面板与模拟器式控件布局

`VirtualScreenPanel` 从单一副屏视图重构为统一面板（插件 id 与 `live` 通道名不变，协议向后兼容；面板显示名改为「手机屏幕」，插件清单 `name` 与中英文案在 M2 同步）。布局对齐现有右侧栏的间距、字号、圆角与 `ui.Button`/`ui.Input`/`ui.StatusDot` 组件，不引入第二套视觉语言；控件以图标为主，靠 `title`/tooltip 说明名称。

```text
┌──────────────────────────────────────────────┐
│  [ 主屏 ] [ 副屏 ]            ● 1080×2400 30fps │  顶部分段切换 + 状态（档位/码率/安全）
├──────────┬───────────────────────────────────┤
│ 电源/唤醒 │                                   │
│ 音量+     │                                   │
│ 音量-     │         <canvas / img>            │  画面区：同一 VideoStage
│ 旋转      │      （触摸/鼠标坐标映射 0..999）   │  指针事件带当前 target
│ 通知栏    │                                   │
│ 截图      │                                   │
│ 输入文字  │                                   │
│ 启动应用  │                                   │
│ 停止副屏* │                                   │
├──────────┴───────────────────────────────────┤
│        ◁ Back      ○ Home      □ Recents      │  底部三键 Android 导航条
└──────────────────────────────────────────────┘
   * 「停止副屏」仅在 target=virtual 时出现
```

**顶部段控**：`主屏` / `副屏` 两个分段按钮（复用现有分段控件样式，不新造）。切换走 §2.4 的单目标互斥流程；段控右侧只放推断不出的状态：档位（H.264 / 基础模式）、分辨率与实时帧率、安全画面标记。不放置解释性副标题。

**右侧（或画面左侧，按窄栏宽度自适应）图标竖轨**，每个按钮一个图标 + tooltip，行为与线消息如下：

| 控件 | 行为 | 线消息 / 守护进程 op |
| --- | --- | --- |
| 电源/唤醒 | 亮屏（`KEYCODE_WAKEUP`=224）；长按可发电源键（26） | `key {keyCode:224}` / `26` |
| 音量 + / − | `KEYCODE_VOLUME_UP`=24 / `VOLUME_DOWN`=25，可长按连发 | `key` |
| 旋转 | 请求旋转当前目标：主屏走 `settings put system accelerometer_rotation 0` + `user_rotation`；副屏走隐藏的按 displayId 旋转反射，失败时仅前端旋转显示并提示 | `rotate` |
| 通知栏 | 展开/收起通知 shade：`cmd statusbar expand-notifications` / `collapse`；Tier B 用 `GLOBAL_ACTION_NOTIFICATIONS` | `nav {action:'notifications'}` |
| 截图 | 取一张完整分辨率 JPEG 并下载到本地（服务端 `capture` 快照，不落服务端磁盘）；H.264 档不直接截 canvas（避免只有编码分辨率） | 现有 `capture` RPC |
| 输入文字 | 弹出小型输入框，提交后剪贴板粘贴路径注入（保存并恢复原剪贴板，沿用 `Actuator` 既有做法）；ASCII 可回退 `input text` | `text {text}` |
| 启动应用 | 现有包名输入改为 popover（含历史包名，仅存本机/插件 stateDir）；主屏不带 `--display`，副屏带 displayId | `launch {packageName, target}` |
| 停止副屏 | 仅副屏模式显示：走现有 `stop`，拆编码器与 VD；主屏模式该位置替换为「断开画面」（只停流、不动手机） | `stop` / `watch` 取消 |

**底部三键导航条**固定在画面下方，尺寸对齐 Android 导航栏的视觉习惯但复用现有按钮样式：Back = 4、Home = 3、Recents = `KEYCODE_APP_SWITCH` = 187。三键对主屏 Tier A、副屏、Tier B 都可用（Tier B 映射到 `GLOBAL_ACTION_BACK/HOME/RECENTS`）。现有顶栏的 Back/Home/Stop 按钮迁入这条导航条与竖轨，顶栏只留段控和状态。

**键盘快捷键**（焦点不在输入框/contenteditable 时生效，避免和文字输入冲突）：

| 按键 | 动作 |
| --- | --- |
| `Esc` / `Backspace` | Back（4） |
| `Enter` | `KEYCODE_ENTER`（66）；需要确认焦点项时可改发 `DPAD_CENTER`（23） |
| `↑ ↓ ← →` | DPAD_UP/DOWN/LEFT/RIGHT（19/20/21/22），按下即发、不长按重复 |
| `Home` 键 | Home（3） |

快捷键同样按当前 target 发送；面板不可见（`visible=false`）或通道未开时不监听，避免在聊天输入框里劫持 Backspace。

文案遵守既有界面规约：图标按钮不写操作说明长句，tooltip 只给名称；状态文案只保留用户推断不出的信息（如「基础模式（无障碍），帧率较低」「仅保存在本机」类存储提示出现在截图/文字输入处）。

## 6. 安全边界与不可违背约束

### 6.1 金融/支付包：launch 前 + 前台切换双重拦截

- **launch 前（已有，保留并对齐）**：`T2Bridge.T2_BLOCKED_PACKAGES`（服务端硬编码名单，含支付宝、云闪付、主流银行、京东金融、PayPal、`com.android.vending`）、`VirtualScreenPlugin.EXTRA_BLOCKED` + `DeviceControl.apps.policy(pkg) == AppPolicy.BLOCK`（端侧 `DeviceAppPolicies`）、MCP 工具层校验。三处名单注释互相要求同步；P2 不新增绕过入口：`stream.start` 不接受包名，所有启动仍只经过 `launch` op。
- **前台切换（新增 `ForegroundGuard`）**：支付链路常通过跳转/重定向进入名单包，launch 时的一次检查不够。守护进程内新增轮询器（间隔 300–500 ms），用 shell 权限执行 `dumpsys window`/`dumpsys activity activities`，解析当前焦点窗口包名；副屏按本 `displayId` 过滤，主屏直接取 display 0。解析器做成纯函数并用多厂商真实输出做夹具单测。命中 `BLOCK` 策略：
  1. 副屏：立即 `am force-stop <pkg>`（限定在虚拟屏场景；该包本就不允许经 Riffet 启动）；主屏：不直接 force-stop 用户正在用的真实界面，而是立即拒绝该 target 的一切注入并通知面板，由机主决定（主屏上的 App 可能是机主手动打开的，强杀真实前台 App 超出远程操控授权）；
  2. 向服务端发 `security.blocked {target, package, at}` 事件，插件通道推 `{type:'security', target, code:'BLOCKED_PACKAGE', package}`；
  3. 面板显示拦截状态并停止继续注入；副屏媒体流可按策略暂停，主屏 Tier A 镜像继续但输入被拒。
- 轮询只做包名读取与（副屏）force-stop，不读取控件、不读取输入内容；解析失败时保守处理：连续 3 次无法判定则按「未知前台」上报状态，不放宽拦截。主屏 Tier B 路径还受 `screen-agent` 与端侧 `SafetyKernel` 的应用策略约束，`DeviceAppPolicies.BLOCK` 同样拦截。

### 6.2 `FLAG_SECURE` 与受保护表面

- 副屏虚拟屏与主屏镜像都不是安全输出，`FLAG_SECURE` 窗口与 DRM 保护图层由 SurfaceFlinger 合成为黑帧，不进入编码器（与现有 `isNearlyBlack` 检测到的现象一致）；编码器侧不需要、也不应该尝试绕过。shell 镜像路径同样受合成层安全策略约束，具体 ROM 若对 shell 镜像放行安全层，以真机矩阵的近黑检测与人工验收为准，发现放行则在该机型禁用 Tier A 并回退 Tier B/拒绝画面。
- 快照路径保留现有 8×8 采样近黑判定（`VirtualScreen.isNearlyBlack`），`capture` 返回 `secure:true`，Agent 收到安全帧时不附图（现有 MCP 行为）。
- 推流路径 M2 增加 Web 侧低成本探测：每秒把最新 `VideoFrame` 缩到 16×16 画进离屏 canvas 读亮度，连续 2 次近黑则在面板显示「安全画面已隐藏」占位并通知服务端标记 `secure`；M3 的 GL 双路可把该检测移到设备端，避免每个观看者各自计算。
- 黑帧占位不等于断流：CONFIG/IDR 照常，解除安全窗口后自动恢复画面。

### 6.3 机主急停与控制关闭

- 既有 `DeviceControl.allowed`（机主「允许 Agent 调用」开关）、`DeviceStop`（一分钟急停）、`auth.onDeviceRevoked` 是最高优先级。P2 补齐媒体面的即时收口：
  - 设备 report 中 `allowControl` 变 false（`reportIfChanged`）→ 服务端 `MediaHub.teardown(deviceId)`：关闭 media/input WS、关闭 adb 媒体 socket 与 forward、向观看者发 4403；
  - App 侧观察 `DeviceControl.allowed` StateFlow，变 false 时 `VirtualStreamRelay`/`VirtualInputRelay` 主动关闭连接并调用 `stream.stop`；
  - 面板「停止副屏」走现有 `stop` RPC → `T2Bridge.stop`/`VirtualScreenPlugin.stop` → 守护进程 `shutdown`，`ScreenEncoder.release()`、媒体/输入套接字关闭、`VirtualDisplay.release()`、`adb forward --remove`，顺序与现有 `closeSession` 一致并保证幂等；主屏模式的「断开画面」只停镜像会话与 media/input 连接，不触碰手机当前界面。
  - 目标：从开关翻转到设备侧编码器释放 < 1 s（含一次 report/事件往返）。
- 输入通道只接受来自已鉴权会话的事件；`pointer` 坐标仍夹在 0..999，不接受任意像素或任意 displayId（永远注入 `screen.displayId`）。

### 6.4 数据留存与传输安全

- 服务端 `MediaHub` 只在内存持有最新 CONFIG 与正在扇出的帧 `Buffer`；**不写帧、不写 NALU、不录屏、不落盘**，不经过 `attachments/`；进程重启即消失。
- 日志只记帧序号、码率、丢帧数、编解码器名与错误码，不记 payload；`stats` 中的包名只在安全事件里出现。
- 守护进程媒体/输入套接字只绑 `127.0.0.1`，首行 `media <token>`/`input <token>` 复用 128-bit 随机 token，常量时间比较（现有 `constantTimeEquals`）；token 不进日志。
- 生产部署浏览器侧必须 WSS/HTTPS；设备 WS 走服务端既有 TLS 终止。局域网 adb 路径的 loopback 端口不对外暴露，`adb forward` 仅绑本机。
- 多租户隔离沿用现状：Agent 路径校验会话 `device:*` 分组，观看者路径校验会话归属；`MediaHub` 按 deviceId 隔离，A 会话的 viewer 拿不到 B 会话设备的帧。

## 7. 分阶段实施计划与验收指标

### 7.1 M1：度量基线 + P1 优化 JPEG（不引入硬件编码）

目标：把「现在到底多慢、慢在哪」变成埋点数据，并把无编码方案推到 10–15 fps 档；P1 同时是 P2 的永久降级路径。

主要改动：

- `plugins/riffet/mobile-virtual-screen/protocol.ts`：增加服务端→Web 的二进制 JPEG 帧布局（小头：`streamId/seq/ptsMs/width/height/flags` + JPEG 字节），文本 JSON 保留给 status/error；新旧帧型可按 WS binary/text 区分。
- `plugins/riffet/mobile-virtual-screen/channel.ts`：泵改为「定时触发 + 在途单帧」流水线（采集在途时到点只标记不并发，避免请求堆叠），间隔默认降到 80 ms（约 12 fps），`bufferedAmount` 阈值按字节/帧双重判断；支持服务端下发 `quality/maxEdge` 自适应。
- `web/VirtualScreenPanel.tsx`：二进制 JPEG 走 `createImageBitmap(new Blob([bytes], {type:'image/jpeg'}))` 再 draw 到 canvas 或维持 `<img>` 但去掉 Base64/data URL；先做 rAF 最新帧替换。
- `apps/server/src/riffet-mcp/t2-bridge.ts` 与 `VirtualScreenPlugin.kt`：capture 结果增加分段时间戳（守护进程采集完成时间、App 收到时间），随 receipt 回传；服务端记录 capture/relay/fanout 耗时直方图。
- 新增基准脚本（如 <!-- doc-paths:off -->`scripts/bench-virtual-screen.mjs`<!-- doc-paths:on -->，设计稿规划、尚未实现）：对一台 adb 设备连续采集 N 帧，输出 FPS、各段 P50/P95、码率；5G 路径用网络损伤工具（tc/netem 或等价手段）模拟。
- 开关：`RIFFET_VIRTUAL_SCREEN_PUMP_INTERVAL_MS` 等环境变量可回退旧节拍；不改变任何鉴权与安全逻辑。

验收：adb/LAN 实测稳定 10–15 fps；5G 中继 8–12 fps；给出 P0/P1 同机对比的延迟分解报告；`pnpm check:modules`、插件 vitest、t2-daemon 单测全绿。

### 7.2 M2：H.264 Push 主干（本文主体）

按依赖顺序拆四个可独立验证的 PR：

1. **守护进程编码面**：`Vs2Frame.java`、`ScreenEncoder.java`、`VirtualScreen` 面归属与 `awaitFreshFrame`、T2Daemon `media/input` 握手与 `stream.*`/`pointer.*`/`nav`/`text`/`rotate` op、`InputInjector` down/move/up、`ForegroundGuard`（双 display）、`MainScreenMirror`（AUTO_MIRROR + SurfaceControl 反射）。配 JVM 单测（帧头编解码、对齐计算、dumpsys 解析）与真机编码验证。
2. **设备中继与服务端媒体网关**：`T2MediaClient`/`T2InputClient`、`VirtualStreamRelay`/`VirtualInputRelay`、`apps/server/src/routes/devices-media.ts`（两个 WS，带 target）、`MediaHub`（streamKey 含 target、单目标互斥）、`vstream-wire.ts`、DeviceChannel 增加 `media.start/stop` 事件契约（`packages/contracts`）、`T2Bridge` 的 adb 媒体/输入连接与 forward 生命周期、`AccessibilityScreenPump`（Tier B）。
3. **插件通道与 Web 渲染**：`protocol.ts` 增 `watch/pointer/nav/text/rotate/media-info/fallback` 与 `target` 字段；`channel.ts` 接 `MediaHub` 与 Tier B pump、协商与降级；`web/vstream/VideoStage.ts`（WebCodecs + avcC 构造 + rAF 最新帧）；`VirtualScreenPanel.tsx` 重构为「手机屏幕」统一面板（段控、canvas、实时指针、图标竖轨、三键导航、快捷键）；JPEG 降级档接通 M1 二进制帧。
4. **背压、安全与开关**：每 viewer 丢帧/IDR 合并、三档 adapt、空闲 2 s 回收、双目标切换、`ForegroundGuard` 联动、`allowControl`/吊销即时拆除、`RIFFET_VSTREAM_V2` 开关与能力上报。
5. **主屏真机验证**：在无 MediaProjection 弹窗的前提下验证 Tier A 镜像与输入 display 0；验证熄屏唤醒、旋转、通知 shade；在仅开无障碍的设备上验证 Tier B 自动选择与三键映射。

文件 touched 概览（新增为新文件，其余为修改）：

```text
apps/mobile/t2-daemon/src/riffet/t2/
  VirtualScreen.java        修改：面归属、新鲜帧等待、安全状态
  T2Daemon.java             修改：握手分流、stream/pointer op、READY 字段
  InputInjector.java        修改：pointerDown/Move/Up
  ScreenEncoder.java        新增
  Vs2Frame.java             新增
  ForegroundGuard.java      新增
  MainScreenMirror.java     新增（主屏 AUTO_MIRROR / SurfaceControl 反射）
apps/mobile/t2-wireless/src/jvmAndAndroidMain/kotlin/riffet/mobile/t2/wireless/
  T2LocalClient.kt          修改：握手参数化（auth/media/input）
  T2MediaClient.kt          新增
  T2InputClient.kt          新增
apps/mobile/androidApp/src/main/kotlin/riffet/android/
  VirtualScreenPlugin.kt    修改：能力上报、media.start 事件、启停中继
  VirtualStreamRelay.kt     新增
  VirtualInputRelay.kt      新增
apps/server/src/
  routes/devices.ts         修改或新增 devices-media.ts：两个设备 WS
  riffet-mcp/media-hub.ts   新增
  riffet-mcp/vstream-wire.ts 新增（与插件 protocol 共享 VS2 常量）
  riffet-mcp/accessibility-screen-pump.ts 新增（主屏 Tier B）
  riffet-mcp/t2-bridge.ts  修改：adb 媒体/输入连接接入 hub、nav/text/rotate
  app.ts                    修改：注册新路由
packages/contracts/src/    修改：DeviceStreamEvent 媒体事件、能力常量
plugins/riffet/mobile-virtual-screen/
  protocol.ts              修改：watch/pointer/二进制帧类型
  channel.ts               修改：MediaHub 接入、协商、降级
  web/VirtualScreenPanel.tsx 修改：统一「手机屏幕」面板、段控、实时指针、降级
  web/vstream/VideoStage.ts 新增（WebCodecs/MSE/JPEG 渲染）
  web/vstream/ControlRail.tsx 新增（图标竖轨 + 三键导航 + 快捷键）
```

灰度与回滚：服务端 `RIFFET_VSTREAM_V2` 默认关闭；打开后仍需设备上报 `video.stream/v2` 能力且 Web 协商成功才走 H.264。开关关闭或协商失败时逐档回退 M1/P0；守护进程新协议对旧服务端保持兼容（旧服务端只发 `auth`，不会触发 `stream.start`）。出问题时可单独关 WebCodecs（服务端强制 `mode:'jpeg'`），不影响 Agent 与旧面板。

### 7.3 M3：硬化、MSE 与双路快照

- <!-- doc-paths:off -->`web/vstream/MseStage.ts`<!-- doc-paths:on -->（设计稿规划路径，尚未实现）：fMP4 封装与 MSE 降级档（含 iOS Safari 验证）。
- GL 双路 `GlSurfaceRouter`：推流与快照同时进行，设备端 1 Hz 安全亮度探测，消除 observe 插入停顿。
- 540p 降档与多分辨率阶梯；60 fps 档按机型热/功耗开放。
- 多观看者 QoE 调度（按 viewer 链路独立丢帧策略的实测调参）。
- 真机矩阵自动化：ColorOS/One UI/MIUI/HyperOS/Android 14/15/16 各至少一台，纳入 riffet-android-dora 云机巡检或本地 benchmark。

### 7.4 验收指标

**性能（在 M1 埋点上统一测量，区分 P50/P95）**

| 指标 | LAN / USB | 5G（模拟或真实网络） |
| --- | --- | --- |
| 有效帧率（浏览器实际绘制） | 720p30 档 P50 ≥ 28 fps；60 档 ≥ 50 | P50 ≥ 24 fps |
| 玻璃到玻璃延迟 | P50 < 100 ms，P95 < 160 ms | P50 < 180 ms，P95 < 280 ms |
| 输入到注入延迟（pointerdown → `injectInputEvent` 返回） | P50 < 20 ms | P50 < 60 ms |
| 码率（720p，30 fps，典型 UI/滑动混合） | 均值 1–2 Mbps，峰值 ≤ 3 Mbps | 同左，降档后 ≤ 900/500 kbps |
| 推流相关 CPU（t2-daemon + App 中继） | 整机均值 < 15%，峰值 < 25% | 同左 |
| 电量/温度 | 连续 30 min 推流额外耗电 ≤ 10%，无降频导致的帧率跌破 20 | 同左 |
| 丢包恢复 | 注入 2% 丢包或 200 ms 突发延迟：恢复出画 ≤ 1 s，冻结 P95 < 500 ms，无解码器 fatal | 同左 |
| 背压有效性 | 人为把浏览器/服务端链路限速到 500 kbps：端到端延迟不超过 300 ms，自动降到 L2 | 同左 |

玻璃到玻璃口径：设备端用编码器 `ptsUs` 与守护进程 emit 时间戳、服务端 recv/fanout 时间戳、浏览器 decode/draw 时间戳分段对齐；跨设备时钟不一致时，服务器内部各段用同一时钟，端到端用帧内时间码图案（虚拟屏上绘制设备时钟毫秒数）配合高速摄像或截图比对校准。

**安全与正确性**

- 名单内包名在 launch 时 100% 被拒（服务端与端侧各一组用例）；运行中跳转到名单包，`ForegroundGuard` 在 1 s 内 force-stop 并产生 `security.blocked`。
- `FLAG_SECURE` 测试页在浏览器只显示黑帧/占位，抓包与服务端日志中无可读画面；Agent observe 返回 `secure:true` 且无图片块。
- 关闭「允许 Agent 调用」或吊销设备后，media/input 连接与编码器在 1 s 内拆除；`ss`/连接检查无残留到服务器的媒体连接。
- 服务端数据目录与内存抓取检查：推流期间 `stateDir` 无新增视频/帧文件。
- 0 观看者 2 s 后编码器停止、面切回 `ImageReader`，随后 `device_virtual_observe` 成功且不需要重启守护进程。
- 故障注入：杀掉 media WS、杀掉编码器、`adb forward` 断开、浏览器解码器报错，分别能自动重连或降级到 JPEG，面板不白屏。
- 主屏 Tier A：首次打开主屏分段**不出现** MediaProjection/录屏授权弹窗；`screenrecord` 类 shell 镜像路径在真机矩阵出画；触摸/三键注入到 display 0 且手机主屏幕实际响应。
- 主屏 Tier B：关闭无线调试、只保留无障碍时，主屏自动以 3–5 fps JPEG 出画，Back/Home/Recents 与指针手势可用；状态标记为基础模式。
- 目标切换：主屏 ↔ 副屏连续切换 20 次，无残留编码器实例、无串流（A 目标收到 B 目标帧）、无 canvas 重建导致的手势失效；切换后首个画面在 1 s 内出现。
- 控件与快捷键：竖轨 8 个动作（电源、音量±、旋转、通知栏、截图、文字、启动应用、停止副屏）在两种 target 下行为正确；快捷键在输入框聚焦时不触发、面板隐藏时不监听；截图下载文件可打开且为当前画面。

**门禁**

- `pnpm check:modules` 必须通过（新模块依赖方向符合 `:mobile-plugin-api`/插件边界，文档-only 改动不影响）；
- `pnpm vitest run` 相关插件与 server 测试全绿；新增 VS2/avcC/丢帧策略/前台解析单测；
- Android 侧 `:t2-daemon`（JVM 单测）、`:t2-wireless`、`:androidApp` 相关测试通过；`mobile-jvmTest` 若涉及 prose 原生库等既有环境坑按记忆中的方式准备产物；
- 真机 benchmark 结果归档到设计文档附录或 CI artifact，数字必须来自实测而非估算。

## 8. 主要风险与未定项

1. **OEM 编码器行为差异是最大不确定性**。16/64 对齐、低延迟参数、编码器实例数、`setSurface` 重连都可能在具体 ROM 上出问题；§3.5 的回退保证功能可用，但「<15% CPU / <100 ms」需要真机矩阵验证，若某机型硬件编码器不达标，该机型自动落到 P1 JPEG 并在状态里标明。
2. **5G 真实上行带宽与 NAT 超时**。部分运营商对长连接有空闲回收；媒体流本身持续有帧（含 repeat 帧），空闲场景靠 2 s 回收而非保活；input WS 与 media WS 需要在 App 侧实现指数退避重连，重连后重新 `watch`/`start` 并等 CONFIG+IDR。
3. **MSE 档的 iOS 覆盖面**。iOS Safari 对 MSE 支持长期不完整，WebCodecs 在 iOS 16.4+ 才可用；旧 iOS 大概率停在 JPEG，这是可接受的降级，不在 M2 强行做第三方 WASM 解码（体积与 CPU 都不划算）。
4. **多观看者异构链路**。单编码器无法同时匹配慢观看者的码率；M2 用「慢观看者丢 P + IDR」保证不拖垮源，M3 再评估服务端转码或 Simulcast（不在本期范围）。
5. **时间戳与音视频同步**。本期无音频，`ptsUs` 只用于抖动统计与渲染节奏；若未来加声音，需要重新设计时钟基准与音画同步。
6. **前台轮询的可靠性**。`dumpsys` 解析在新 Android 版本可能变化；解析器以夹具测试兜底，且 launch 名单 + 端侧 `SafetyKernel` 仍是主防线，轮询是补跳转场景的第二道。
7. **主屏镜像的 ROM 差异与安全边界**。`AUTO_MIRROR` 与 SurfaceControl 反射在不同 ROM/Android 版本上的可用性、安全层是否被黑帧化都需要真机确认；Tier A 不达标时自动落 Tier B，不为了主帧率绕过任何安全检查。主屏是机主真实屏幕，强杀前台 App、强制旋转等动作必须保守（§6.1、§5.4），默认不做 PIN 解锁。
8. **统一面板的信息架构回归**。段控与竖轨改变了现有插件面板的布局，需要保证窄侧栏（约 320–360 px）下竖轨不挤压画面、既有 Agent/插件入口不受影响；UI 改动按 [riffet-style.md](riffet-style.md) 与现有组件验收，不靠新增文案解释控件。
