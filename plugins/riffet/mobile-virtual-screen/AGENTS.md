---
module: plugins.mobile-virtual-screen
verify:
  - pnpm check:plugins
  - pnpm check:modules
  - pnpm typecheck
  - npx vitest run plugins/riffet/mobile-virtual-screen
---

## 职责

Web 右侧栏的统一「手机屏幕」面板（清单标题 `手机屏幕` / `Phone Screen`）：把会话绑定 Android 手机的画面以自适应帧率（活跃 ~11 FPS、静止回退 ~2 FPS）的二进制 JPEG 帧推到浏览器 `<canvas>`，并把鼠标/触摸手势、经典三键导航、图标工具栏动作与文本回传。面板在 `主屏(main)` 与 `副屏(virtual)` 间切换：副屏走 R4/T2 隐藏虚拟显示；主屏优先走同一 T2/ADB（含无线插件中继，`adbState==='ready'`），未配对无线调试时回退到 `riffet.mobile.screen-agent` 无障碍插件（`capture_frame`/`act_gestures`/`act`/`launch`，约 350ms 平缓帧率，帧文件经 `node:fs/promises` 读回后用同一二进制帧格式下发）。本插件只做通道与面板，不实现 adb、dex 守护或坐标换算。

## 入口

- 清单与 `Plugin` → `index.ts#mobileVirtualScreen`（id `riffet.mobile-virtual-screen`，`defaultEnabled: true`，视图 `riffet.mobile-virtual-screen/panel`，通道 `riffet.mobile-virtual-screen/live`）。
- 装配 → `activate.ts#activate`，只注册通道处理器。
- 协议常量、消息类型与入站白名单 → `protocol.ts#parseClientMessage`；服务端泵与动作分发 → `channel.ts#virtualScreenChannel`。
- Web 面板 → `web/VirtualScreenPanel.tsx`（`web/index.ts` 懒加载注册），文案在 `web/messages.ts`。

## 不变量

- 只导入 `@riffet/plugin-api`、`@riffet/contracts`、React/npm 依赖与本包文件；不得导入 `apps/`、其他插件包或 Node 模块到 `web/`（`pnpm check:plugins`）。
- 坐标统一为守护进程的 0..999 归一化网格，不是像素；入站消息必须先过 `protocol.ts#parseClientMessage` 白名单（坐标整数 0..999、keyCode 0..1000、Java 包名、drag 点数/时长上限、`mode`/`text`(≤2000)/`rotate`/`action`），非法消息回 `error` 且不触达宿主。
- 每条连接持有 `target: 'main'|'virtual'`：首次探测时若虚拟显示 `running===true` 默认 `virtual`，否则在 `mainTransport!=='none'` 时默认 `main`，都不可用回退 `virtual` 待机；客户端 `{type:'mode',target}` 同步生效（重置 `lastTimestampMs`/`unchangedStreak` 并立即补帧），且始终优先于默认值。`mainTransport` 由 `status.adbState==='ready'`（daemon，含无线插件配对）或 `listForSession` 中在线且启用 `riffet.mobile.screen-agent` 的 Android 设备（accessibility）决定，否则 `none`；`status` 帧回带 `target` 与 `mainTransport`。
- 双传输路由：`virtual` 与 main 的 daemon 档都调 `host.devices.virtualDisplay.*` 并带 `target`；main 的 accessibility 档改走 `host.devices.invokePlugin({pluginId:'riffet.mobile.screen-agent'})`——capture 用 `capture_frame({maxEdge})` 后读 `files[0].path` 字节走 `encodeBinaryFrame`，tap/drag 用 `act_gestures`（drag 只取首尾点的 `arc_drag`、`arcHeight:0`），4/3/187 与 notifications/quick_settings/text 用 `act({steps,observe:false})`，launch 用 `launch`。
- 每条连接一个自适应泵：活跃期按目标 90ms 周期扣减本帧耗时（~11 FPS），连续 5 次 `unchanged` 后回退到 450ms 省电，画面变化或收到交互动作后立刻切回活跃并在 40ms 后补帧；`socket.bufferedAmount > 512 KiB` 跳帧；未运行 2000ms 探一次状态；运行期不再周期性阻塞探状态，仅在抓帧失败或 `launch`/`stop` 时重探。
- 抓帧透传 `sinceTimestampMs`，端侧回 `unchanged: true` 时跳过发送；新帧以 20 字节定长头（magic `'RF'` v1）+ 原始 JPEG 二进制帧下发，Web 端用 `createImageBitmap` 绘制到 `<canvas>`（兼容旧 JSON `frame` 消息），并经 `ResizeObserver` 发送 `viewport` 调整分辨率。
- 任何宿主/捕获异常都转成 `{"type":"error",...}`，不抛出连接；动作按连接内 Promise 链顺序执行，单个失败不阻塞后续消息。
- 定时器只在连接 `context.signal` abort（socket 关闭或插件停用）时清理；`launch`/`stop` 后立即强制刷新一次状态。

## 外部行为

- 通道首条消息必为 `status`（透传 `PluginVirtualDisplayStatus` 并回带 `target`/`mainTransport`；宿主无 `virtualDisplay` 时合成 `adbState: 'no-adb'` 的未运行状态），其后为 `frame` / `error`。
- 客户端消息：`tap`/`drag`/`key`/`launch`/`stop`/`viewport` 之外，新增 `mode{target}`、`text{text}`、`rotate`、`action{name:'notifications'|'quick_settings'}`。`tap`/`drag`/`key`/`launch`/`text`/`rotate`/`action` 按当前 `target` 与传输档路由到 `virtualDisplay` 或 screen-agent；设备解析、`allowControl`、金融包黑名单等授权与安全判定在核心宿主，本包不重复。
- Web 端 pointer 手势：位移小于阈值按 `tap`（按压点），否则按采样路径发一条 `drag`（含 `durationMs`）；画布聚焦后支持键盘快捷键（Esc→4、Enter→66、Backspace→67、方向键→19..22，在输入框内不触发）；电源/音量/旋转/通知/截图/文本/应用为纯图标轨道，底部为返回/桌面/最近任务三键。
- 面板仅 `clients: ['web']`、`instances: 'per-session'`、`when.hasSession`；Mac 端不消费此通道。

## 排障

- 一直停在启动框且 ADB 状态异常：按 `adbState`（`no-adb`/`absent`/`unauthorized`）排查本机 adb、连接与 USB 调试授权；`dexReady=false` 表示 T2 dex 守护未就绪。
- 有状态无画面：看 `CAPTURE_FAILED` 错误帧与 `t2-bridge` 日志；高负载下跳帧是背压保护，缓冲回落后自动恢复。
- 操作返回 `DEVICE_NOT_ALLOWED`/`DEVICE_REQUIRED`：会话未绑定 Android 设备、未开控制或绑定多台未指定；由核心 `apps/server/src/riffet-mcp/plugin-devices-host.ts` 判定。
- 测试：`channel.test.ts` 与 `protocol.test.ts` 覆盖二进制帧编解码、`sinceTimestampMs` 静帧跳过、自适应帧率、操作后立即补帧、背压、`viewport`/动作消息、错误隔离与 abort 清理，以及 `mode` 默认选择/切换重置、main daemon 档 `target:'main'` 路由、main 无障碍 screen-agent 档（capture 文件字节回读与手势/键/动作/文本/launch 映射、350ms 节奏）、`text`/`rotate`/`action` 分发；`apps/server/src/riffet-mcp/t2-bridge.test.ts` 覆盖 `target:'main'` 转发与三个新 op 的 NDJSON/插件中继。
