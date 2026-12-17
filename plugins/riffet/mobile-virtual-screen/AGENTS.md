---
module: plugins.mobile-virtual-screen
verify:
  - pnpm check:plugins
  - pnpm check:modules
  - pnpm typecheck
  - npx vitest run plugins/riffet/mobile-virtual-screen
---

## 职责

Web 右侧栏的统一「手机屏幕」面板（清单标题 `手机屏幕` / `Phone Screen`）：把会话绑定 Android 手机的画面以自适应帧率（活跃 ~11 FPS、静止回退 ~2 FPS）的二进制 JPEG 帧推到浏览器 `<canvas>`，并把鼠标/触摸手势、经典三键导航、图标工具栏动作与文本回传。面板在 `主屏(main)` 与 `副屏(virtual)` 间切换：副屏走 R4/T2 隐藏虚拟显示；主屏优先走同一 T2/ADB（含无线插件中继，`adbState==='ready'`），未配对无线调试时回退到 `riffet.mobile.screen-agent` 无障碍插件（`capture_frame`/`act_gestures`/`act`/`launch`，约 350ms 平缓帧率，帧文件经 `node:fs/promises` 读回后用同一二进制帧格式下发）。WebCodecs 可用时改走 `virtualDisplay.stream` 的 VS2 H.264 推流（CONFIG/KEY/DELTA），解码器报错或源不可用自动回退 JPEG；H.264 模式指针经 `virtualDisplay.pointer` 快道实时下发，另有应用搜索启动器（`listApps`）。本插件只做通道与面板，不实现 adb、dex 守护或坐标换算。

## 入口

- 清单与 `Plugin` → `index.ts#mobileVirtualScreen`（id `riffet.mobile-virtual-screen`，`defaultEnabled: true`，视图 `riffet.mobile-virtual-screen/panel`，通道 `riffet.mobile-virtual-screen/live`）。
- 装配 → `activate.ts#activate`，只注册通道处理器。
- 协议常量、消息类型与入站白名单 → `protocol.ts#parseClientMessage`（含 VS2 帧编解码 `decodeVs2Frame`/`isVs2Frame`）；服务端泵与动作分发 → `channel.ts#virtualScreenChannel`。
- Web 面板 → `web/VirtualScreenPanel.tsx`（`web/index.ts` 懒加载注册），文案在 `web/messages.ts`；H.264 纯函数在 `web/vstream/h264.ts`（Annex-B 拆分/avcC/AVCC），解码生命周期在 `web/vstream/VideoStage.ts`，图标与应用搜索启动器在 `web/vstream/Icons.tsx`、`web/vstream/AppLauncher.tsx`。

## 不变量

- 只导入 `@riffet/plugin-api`、`@riffet/contracts`、React/npm 依赖与本包文件；不得导入 `apps/`、其他插件包或 Node 模块到 `web/`（`pnpm check:plugins`）。
- 坐标统一为守护进程的 0..999 归一化网格，不是像素；入站消息必须先过 `protocol.ts#parseClientMessage` 白名单（坐标整数 0..999、keyCode 0..1000、Java 包名、drag 点数/时长上限、`mode`/`text`(≤2000)/`rotate`/`action`），非法消息回 `error` 且不触达宿主。
- 每条连接持有 `target: 'main'|'virtual'`：首次探测时若虚拟显示 `running===true` 默认 `virtual`，否则在 `mainTransport!=='none'` 时默认 `main`，都不可用回退 `virtual` 待机；客户端 `{type:'mode',target}` 同步生效（重置 `lastTimestampMs`/`unchangedStreak` 并立即补帧），且始终优先于默认值。`mainTransport` 由 `status.adbState==='ready'`（daemon，含无线插件配对）或 `listForSession` 中在线且启用 `riffet.mobile.screen-agent` 的 Android 设备（accessibility）决定，否则 `none`；`status` 帧回带 `target` 与 `mainTransport`。
- 双传输路由：`virtual` 与 main 的 daemon 档都调 `host.devices.virtualDisplay.*` 并带 `target`；main 的 accessibility 档改走 `host.devices.invokePlugin({pluginId:'riffet.mobile.screen-agent'})`——capture 用 `capture_frame({maxEdge})` 后读 `files[0].path` 字节走 `encodeBinaryFrame`，tap/drag 用 `act_gestures`（drag 只取首尾点的 `arc_drag`、`arcHeight:0`），4/3/187 与 notifications/quick_settings/text 用 `act({steps,observe:false})`，launch 用 `launch`。
- 每条连接一个自适应泵：活跃期按目标 90ms 周期扣减本帧耗时（~11 FPS），连续 5 次 `unchanged` 后回退到 450ms 省电，画面变化或收到交互动作后立刻切回活跃并在 40ms 后补帧；`socket.bufferedAmount > 512 KiB` 跳帧；未运行 2000ms 探一次状态；运行期不再周期性阻塞探状态，仅在抓帧失败或 `launch`/`stop` 时重探。
- 抓帧透传 `sinceTimestampMs`，端侧回 `unchanged: true` 时跳过发送；新帧以 20 字节定长头（magic `'RF'` v1）+ 原始 JPEG 二进制帧下发，Web 端用 `createImageBitmap` 绘制到 `<canvas>`（兼容旧 JSON `frame` 消息），并经 `ResizeObserver` 发送 `viewport` 调整分辨率。
- H.264 推流：面板开连按 `isWebCodecsSupported()` 发 `watch{codec:'avc'|'jpeg'}`；通道仅在 `preferredCodec==='avc'`、宿主有 `virtualDisplay.stream` 且路由为 daemon 时按 `{target,maxEdge,fps:30,bitrate:1500000}` 挂接，VS2 字节零拷贝直发并计入 `recentFrameTimes`（pong FPS），挂接期间停车 JPEG 泵（靠 state/动作 kick 恢复）。`live` 发 `media-info{codec:'avc'}`；`unavailable`/`lost` 记 `vstreamFailedForTarget`（同 target 不重试，直到 mode 切换或 launch）、detach、发 `media-info{codec:'jpeg'}` 并回 JPEG 泵；`revoked` detach 后 `socket.close(4403)`。mode/rotate/stop/watch jpeg/abort 都 detach。`idr` 直转 `streamHandle.requestIdr()`。
- 指针快道：`pointer{phase,x,y}` 在 `handleMessage` 同步处理、不进动作链；有 `virtualDisplay.pointer` 且非 main 无障碍档时直接转发 `{target,phase,x,y}`。`list_apps` 调 `virtualDisplay.listApps`，旧 APK 报错回 `apps:[]`。
- 旧 APK 主屏兜底：JPEG 泵在 main daemon 收到全帧且 `displayId!==0`（旧端忽略 `target:'main'` 回了副屏）且存在在线 screen-agent 设备时，立即把 `mainTransport` 切到 `accessibility`、推 status、重置水印并改抓 `capture_frame`，不展示错屏。
- 任何宿主/捕获异常都转成 `{"type":"error",...}`，不抛出连接；动作按连接内 Promise 链顺序执行，单个失败不阻塞后续消息。
- 定时器只在连接 `context.signal` abort（socket 关闭或插件停用）时清理；`launch`/`stop` 后立即强制刷新一次状态。

## 外部行为

- 通道首条消息必为 `status`（透传 `PluginVirtualDisplayStatus` 并回带 `target`/`mainTransport`；宿主无 `virtualDisplay` 时合成 `adbState: 'no-adb'` 的未运行状态），其后为 `frame` / `media-info` / `apps` / `error`。
- 客户端消息：`tap`/`drag`/`key`/`launch`/`stop`/`viewport` 之外，新增 `mode{target}`、`text{text}`、`rotate`、`action{name:'notifications'|'quick_settings'}`，以及 Wave 2 的 `watch{codec}`、`pointer{phase,x,y}`、`idr`、`list_apps`。`tap`/`drag`/`key`/`launch`/`text`/`rotate`/`action` 按当前 `target` 与传输档路由到 `virtualDisplay` 或 screen-agent；`pointer`/`idr`/`list_apps` 走快道；设备解析、`allowControl`、金融包黑名单等授权与安全判定在核心宿主，本包不重复。
- Web 端 pointer 手势：JPEG/无障碍档位移小于阈值按 `tap`（按压点），否则按采样路径发一条 `drag`（含 `durationMs`）；H.264 档 down 即发 `pointer:down`、move 按 ~16ms 节流、抬起/取消发 `up`/`cancel`。画布聚焦后支持键盘快捷键（Esc→4、Enter→66、Backspace→67、方向键→19..22，在输入框内不触发）；电源/音量/旋转/通知/截图/文本/应用为纯图标轨道，底部为返回/桌面/最近任务三键。应用弹层与空副屏待机均为搜索启动器（按 label/包名过滤，回车可直接发裸包名），点击行即 launch 并关闭。
- 面板仅 `clients: ['web']`、`instances: 'per-session'`、`when.hasSession`；Mac 端不消费此通道。

## 排障

- 一直停在启动框且 ADB 状态异常：按 `adbState`（`no-adb`/`absent`/`unauthorized`）排查本机 adb、连接与 USB 调试授权；`dexReady=false` 表示 T2 dex 守护未就绪。
- 有状态无画面：看 `CAPTURE_FAILED` 错误帧与 `t2-bridge` 日志；高负载下跳帧是背压保护，缓冲回落后自动恢复。
- 操作返回 `DEVICE_NOT_ALLOWED`/`DEVICE_REQUIRED`：会话未绑定 Android 设备、未开控制或绑定多台未指定；由核心 `apps/server/src/riffet-mcp/plugin-devices-host.ts` 判定。
- 测试：`channel.test.ts`、`protocol.test.ts`、`web/vstream/h264.test.ts` 覆盖二进制/VS2 编解码、Annex-B→avcC/AVCC、新消息校验、帧率/静帧/背压/abort、mode 默认与切换、main daemon/无障碍路由，以及 H.264 挂接零拷贝与 media-info/FPS、unavailable/lost 回退不重试、revoked 4403、pointer 快道、listApps、旧 APK `displayId!==0` 切无障碍；`apps/server/src/riffet-mcp/t2-bridge.test.ts` 覆盖 main 转发与 NDJSON/插件中继。
