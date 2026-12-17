---
module: plugins.mobile-virtual-screen
verify:
  - pnpm check:plugins
  - pnpm check:modules
  - pnpm typecheck
  - npx vitest run plugins/riffet/mobile-virtual-screen
---

## 职责

Web 右侧栏的 Android 后台副屏：把会话绑定手机的 R4/T2 隐藏虚拟显示（服务端桥接在 `apps/server/src/riffet-mcp/t2-bridge.ts`，宿主接口 `PluginVirtualDisplayHost`）以约 3 FPS 的 JPEG 帧推到浏览器，并把鼠标/触摸手势、返回/桌面键、启动与停止操作回传给同一显示。本插件只做通道与面板，不实现 adb、dex 守护或坐标换算。

## 入口

- 清单与 `Plugin` → `index.ts#mobileVirtualScreen`（id `riffet.mobile-virtual-screen`，`defaultEnabled: true`，视图 `riffet.mobile-virtual-screen/panel`，通道 `riffet.mobile-virtual-screen/live`）。
- 装配 → `activate.ts#activate`，只注册通道处理器。
- 协议常量、消息类型与入站白名单 → `protocol.ts#parseClientMessage`；服务端泵与动作分发 → `channel.ts#virtualScreenChannel`。
- Web 面板 → `web/VirtualScreenPanel.tsx`（`web/index.ts` 懒加载注册），文案在 `web/messages.ts`。

## 不变量

- 只导入 `@riffet/plugin-api`、`@riffet/contracts`、React/npm 依赖与本包文件；不得导入 `apps/`、其他插件包或 Node 模块到 `web/`（`pnpm check:plugins`）。
- 坐标统一为守护进程的 0..999 归一化网格，不是像素；入站消息必须先过 `protocol.ts#parseClientMessage` 白名单（坐标整数 0..999、keyCode 0..1000、Java 包名、drag 点数/时长上限），非法消息回 `error` 且不触达宿主。
- 每条连接一个自适应泵：运行中 330ms 一帧，`socket.bufferedAmount > 512 KiB` 跳帧；未运行 2000ms 探一次状态；运行中每 6 帧补探一次状态以发现外部停止。
- 任何宿主/捕获异常都转成 `{"type":"error",...}`，不抛出连接；动作按连接内 Promise 链顺序执行，单个失败不阻塞后续消息。
- 定时器只在连接 `context.signal` abort（socket 关闭或插件停用）时清理；`launch`/`stop` 后立即强制刷新一次状态。

## 外部行为

- 通道首条消息必为 `status`（透传 `PluginVirtualDisplayStatus`；宿主无 `virtualDisplay` 时合成 `adbState: 'no-adb'` 的未运行状态），其后为 `frame` / `error`。
- `tap`/`drag`/`key`/`launch`/`stop` 分别映射到 `host.devices.virtualDisplay` 的同名方法，固定带当前 `sessionId`；设备解析、`allowControl`、金融包黑名单等授权与安全判定在核心宿主，本包不重复。
- Web 端 pointer 手势：位移小于阈值按 `tap`（按压点），否则按采样路径发一条 `drag`（含 `durationMs`）；返回键 keyCode 4、桌面键 keyCode 3。
- 面板仅 `clients: ['web']`、`instances: 'per-session'`、`when.hasSession`；Mac 端不消费此通道。

## 排障

- 一直停在启动框且 ADB 状态异常：按 `adbState`（`no-adb`/`absent`/`unauthorized`）排查本机 adb、连接与 USB 调试授权；`dexReady=false` 表示 T2 dex 守护未就绪。
- 有状态无画面：看 `CAPTURE_FAILED` 错误帧与 `t2-bridge` 日志；高负载下跳帧是背压保护，缓冲回落后自动恢复。
- 操作返回 `DEVICE_NOT_ALLOWED`/`DEVICE_REQUIRED`：会话未绑定 Android 设备、未开控制或绑定多台未指定；由核心 `apps/server/src/riffet-mcp/plugin-devices-host.ts` 判定。
- 测试：`channel.test.ts` 用 fake socket/host + fake timers 覆盖帧推送、背压、五类消息、错误隔离、顺序与 abort 清理。
