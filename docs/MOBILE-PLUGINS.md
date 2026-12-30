# Riffet 移动端插件与设备操控架构

日期：2026-12-16（2026-12-17 修订）。本文定义 Riffet Android 端 **「端侧通用内核（Official APK） + 插件市场按需分发（Riffet Plugin Marketplace）」** 架构，明确哪些能力留在官方 APK、哪些具体场景必须做成可独立分发的 Riffet Plugin 放到插件市场，避免垂直业务污染对外 APK 和官方设置页。

---

## 1. 诉求光谱：六类操控形态

手机操作按「控制回路时间尺度」与「感知/作用面」抽象为六类：

| 类别 | 代表场景 | 延迟预算 | 感知源 | 执行方式 | 决策分工 |
|---|---|---|---|---|---|
| 1. 端侧反射 | 广告跳过、弹窗关闭、登录微确认 | 10–100 ms | 无障碍事件、`activityId`、`fastQuery` | 控件点击 / 单点手势 | 端侧通用规则引擎（市场插件/Agent 下发规则数据，本机审批） |
| 2. 语义代办 | 发消息、填表、查单、跨 App 搬运 | 1–10 s/步 | 控件树 + 截图/SoM | 离散 UI 动作、输入、DeepLink | 服务端 Agent 大脑 |
| 3. 连续视觉 / 画布操控 | 无无障碍树应用（Unity/Flutter/Canvas、地图、绘图、回合制卡牌/策略游戏） | 回合制 0.5–3 s；实时 30–150 ms | 像素帧流 + ROI 帧差分 / 亮度门控 | 坐标点按、贝塞尔弧线拖拽、多点连击、`FRAME_STABLE` | 端侧视觉等待与手势接口 + 市场插件/服务端大脑编排 |
| 4. 无屏捷径 | 通知读取与 `RemoteInput` 直回、剪贴板、传感、定位 | 毫秒–秒级 | `NotificationListener`、剪贴板、传感 | `RemoteInput`、Intent、系统 API | 端侧过滤脱敏 + 服务端按需响应 |
| 5. 事件触发与无人值守 | 定时打卡、告警触发、后台 `VirtualDisplay`（无线调试 T2） | 事件/定时 | 闹钟、通知、系统事件 | 前台保活 + 副屏隔离执行 | 端侧初筛 → 唤醒服务端会话 |
| 6. 人机协同 | 悬浮快捷球、Web 画面流远控、示教录制 | 实时 | 画面流、触摸流 | Overlay、推流、回放 | 端侧轻交互 + 服务端协同 |

---

## 2. 边界铁律：端侧通用内核 vs 插件市场分发

### 2.0 三条不可逾越的产品与分发红线

1. **官方对外 APK 零垂直业务**：
   - 官方 `release` APK 只打包**手机端通用底层能力**，不编译任何垂直场景模块（如特定游戏、特定 App 流程、写死的规则包），不在官方「手机控制」设置页硬编码具体业务名词或专属白名单。
   - 若未来确有需要端侧原生代码的内部实验/Benchmark 模块，必须经 Gradle 构建开关隔离，默认对外 `release` APK 零依赖、零打包、零 UI 露出。
2. **手机端绝不动态加载外部代码**：
   - 受 Android 安全模型与商店合规约束，手机端不从网络下载或执行 `.dex` / 原生脚本。
   - 市场插件扩展手机能力的合法途径只有两种：**调用端侧暴露的通用能力接口**（`host.devices.invokePlugin` / `host.devices.virtualDisplay`），或**向端侧通用引擎投递声明式数据**（如 Reflex 规则草稿 JSON）。
3. **统一安全与授权内核归属手机本机**：
   - 无论用户从插件市场安装多少个手机相关插件，触碰任意 App 均统一受手机本机 `SafetyKernel` 约束（统一的 `允许 / 询问 / 禁止` 应用权限、金融/支付包名硬阻断、游戏内购/支付词防氪金硬熔断、触摸即急停）。任何市场插件不得私设独立白名单或绕过本机审批。

```text
           插件市场（riffable/riffet-plugins / 第三方 / 可选内置）
  ┌─────────────────────────────────────────────────────────────────┐
  │  riffet.mobile-turn-game   riffet.mobile-reflex   其他垂类插件   │
  │  (agentTools / Skill / Profile / Web 视图 / 规则订阅与管理)      │
  └───────────────────────────────┬─────────────────────────────────┘
                                  │ host.devices (DeviceChannel)
                                  ▼
  ┌─────────────────────────────────────────────────────────────────┐
  │                 官方 Android APK（通用设备内核）                  │
  │  :plugins:screen-agent    :plugins:reflex    :plugins:notifications │
  │  (读屏操控 + 视觉/画布接口)   (通用规则引擎)     (通知监听与直回)   │
  │  VirtualScreenPlugin (后台副屏 / 无线调试 T2)                     │
  │  ───────────────────► :mobile-plugin-api ◄───────────────────   │
  │    SignalBus · VisionPipe · Actuator · ScreenArbiter · Safety   │
  └─────────────────────────────────────────────────────────────────┘
```

### 2.1 宿主六大正交内核面

所有端侧内置模块**只能依赖 `:mobile-plugin-api`**，编译期阻断绕过宿主直接访问 `RiffetAccessibilityService`。

1. **`SignalBus`（统一事件总线）**
   - 托管唯一无障碍事件回调，经 `CONFLATED`/防抖协程流分发 `ActivityChanged(packageName, activityName, windowId)`、`ContentChanged`、`ScreenLockChanged`、`UserTouch`。
   - 无活跃订阅者时短路，零遍历开销。
2. **`VisionPipe`（按需视觉帧管道）**
   - 引用计数按需抓帧（默认 API 30+ `AccessibilityService.takeScreenshot` 零弹窗采样；接口兼容 T2 后台 `VirtualDisplay` `ImageReader`）。
   - 内置轻量灰度降采样、ROI 帧差分与平均亮度计算，支撑 `waitForFrameStable`、`waitForRoiChange` 与 `LumaCondition`（零 Token 本地等待）。
3. **`Actuator`（离散 + 连续动作执行）**
   - 离散 UI：控件点击、长按、文本输入（剪贴板粘贴前保存并在结束后恢复用户原剪贴板）、全量全局动作（`BACK`/`HOME`/`RECENTS`/`NOTIFICATIONS`/`QUICK_SETTINGS`）、App 启动与 DeepLink。
   - 连续手势：原始坐标点击、**贝塞尔弧线拖拽**（`GesturePlanner.arcDrag`）、多点连续点选、多指手势。
   - 统一 `SettleMode`：`NONE`、`DELAY`、`A11Y_QUIET`（常规 App）、`FRAME_STABLE`（画布/动画落定）。
4. **`ScreenArbiter`（按 `displayId` 优先级仲裁）**
   - 替代旧 `ScreenActionGate` 跨人工确认的全局 `Mutex`：人工确认弹窗期间绝不持有屏幕执行锁。
   - 优先级：`CRITICAL`（急停/确认页） > `FOREGROUND_EXCLUSIVE`（远程操控/画布手势序列） > `BACKGROUND_REFLEX`（清障/反射规则）。
   - 远程操控期间可配置是否放行清障类反射规则（`allowObstacleClearing`），并在结果中标记 `intervenedBy`。
5. **`SafetyKernel`（不可绕过的安全边界）**
   - 每个端侧模块声明 `permissions: Set<HostPermission>` 与 `appScope`（`ALL_NON_BLOCKED` 或 `ALLOWLIST(packages)`）。
   - `DeviceAppPolicies.BLOCK`（银行/支付类 App 及机主手动禁止的 App）强制阻断所有通道与操作。
   - **防氪金/防支付硬熔断**：即使在允许的 App 内，一旦检测到支付/内购/账单窗口或高危支付词，立即中止并触发 `HANDOFF_REQUIRED`。
   - **规则本机审批**：远端仅可下发声明式规则草稿（`propose`），启用必须经机主在手机本机确认。
6. **`PluginBridge`（端云双向桥）**
   - 复用现有 `DeviceChannel`，通过 `plugin.call({ pluginId, op, args })` 与 `DeviceReport.mobilePlugins` 向上报通用能力清单（含 `ops`），供市场插件做能力协商（Capability Negotiation）。

### 2.2 官方 APK 允许内置的四块通用端侧能力

| 模块 / ID | 职责 | 对外暴露的操作 | 为什么必须在手机原生端 |
|---|---|---|---|
| **屏幕操控（主屏）** `riffet.mobile.screen-agent` | 主屏无障碍读屏 + **通用视觉/画布操控** | 结构化：`observe`、`act`、`launch`；视觉/画布：`capture_frame`、`watch_frame`、`act_if_unchanged`、`act_and_observe`、`wait_visual`、`act_gestures`、`status` | 需访问无障碍树、本地零 Token 帧差轮询、低延迟手势注入与急停检查 |
| **屏幕操控（后台副屏）** `riffet.mobile.virtual-screen` | 无线调试 T2 隐藏 `VirtualDisplay` 中继 | `status`、`launch`、`capture`、`tap`、`drag`、`key`、`stop`（后续对齐视觉等待/弧线手势） | 需本机 SPAKE25519 无线配对、loopback `T2Daemon` 管理与零 USB 副屏流 |
| **系统通知桥** `riffet.mobile.notifications` | 系统通知监听、过滤脱敏与 `RemoteInput` 快速回复 | `list`、`reply`、`dismiss`、`rules.*` | 依赖 Android 原生 `NotificationListenerService` |
| **端侧规则引擎** `riffet.mobile.reflex` | 声明式选择器规则的毫秒级本地执行器 | `snapshot`、`rules.list`、`rules.propose`、`rules.import_gkd`、`stats` | 10–100 ms 级界面响应无法走端云往返 |

#### 通用视觉 / 画布接口契约（`riffet.mobile.screen-agent` 新增）

面向一切缺少完整无障碍树的界面（Unity/Flutter/Canvas/WebGL/地图/绘图/游戏等），完全不含业务语义：

1. **`capture_frame`**
   - 入参：`{ maxEdge?: Int (64..4096, default 1024) }`
   - 行为：经 `SafetyKernel` 校验前台 → `VisionPipe.capture(includeJpeg=true, includeLuma=true)` → 更新按 `sessionId` 隔离的灰度基线帧 → 上传 JPEG。
   - 返回 `{ fileId, frameId?, width, height, packageName, activityName, timestampMs }`。前台窗口可确认且有可用图像时，`frameId` 绑定本会话灰度基线，最多有效 30 秒。经 MCP 调用时，`fileId` 和 `screenshotFileId` 只附上本次调用上传的对应文件。
2. **`wait_visual`**
   - 入参：`{ rois?: RectNorm[], minChangeRatio?: Double (0..1, default 0.05), pollIntervalMs?: Long (default 500), stableAfterChangeMs?: Long (default 500), timeoutMs?: Long (default 30000), lumaCondition?: { roi: RectNorm, mode: "above"|"below", threshold: Double (0..255) }, maxEdge?: Int (default 1024) }`
   - 行为：在端侧零 Token 轮询画面。给出 `lumaCondition` 时等待目标区域平均亮度越过阈值；否则基于会话基线帧检测 `rois` 像素变化率达到 `minChangeRatio` 后等待 `FRAME_STABLE`。每轮重检急停与 `SafetyKernel`。完成后更新基线并上传最新帧。
   - 返回：`{ changed, timedOut, changeRatio, matchedRoi?, meanLuma?, fileId, width, height, packageName, activityName, timestampMs }`。
3. **`act_gestures`**
   - 入参：`{ gestures: GestureOp[1..64], observeAfter?: Boolean (default true), settleMode?: "frame_stable"|"delay"|"none" (default "frame_stable"), settleMs?: Long (default 2000), maxEdge?: Int (default 1024), allowObstacleClearing?: Boolean (default false) }`
   - 支持的通用 `GestureOp`（坐标均归一化到 `0..999`）：
     - `tap`：`{ type: "tap", point: {x,y}, holdMs?: Long, label?: String }`
     - `arc_drag`（别名 `drag`）：`{ type: "arc_drag", from: {x,y}, to: {x,y}, arcHeight?: Int (default -80), durationMs?: Long (default 380), label?: String }`
     - `multi_tap`：`{ type: "multi_tap", points: [{x,y}...], tapDelayMs?: Long (default 120), holdMs?: Long (default 50), label?: String }`
     - `wait_stable`：`{ type: "wait_stable", roi?: RectNorm, timeoutMs?: Long (default 5000) }`
   - 行为：在单次独占 `ScreenArbiter` 租约中顺序执行全部手势，每步前重检急停与 `SafetyKernel`；结束后按 `settleMode` 落定并可选抓帧更新基线。
   - 返回：`{ executed, results[], fileId?, width?, height?, packageName, activityName, timestampMs? }`。
4. **`status`**
   - 入参：`{}`
   - 返回：`{ id, ops, hasBaseline, packageName, activityName }`，供市场插件做能力检测与前台读取。
5. **`watch_frame`** 接收 `{frameId, roi?, timeoutMs?}`。立即比对一次，之后每次间隔 500 ms，最多等 30 秒。灰度差至少 14 的像素占到区域的 5% 时返回 `changed: true`，当前帧失效。窗口变化或无法核实画面也按变化处理。超时返回 `timedOut: true`，没有操作授权含义。默认只返回变化标记。

   手机返回 `supportsDecisionWatch` 时，服务端可传 `decisionWatch: true` 和最多八个 `rois`，省略则看全屏。只有同窗同尺寸的有效变化才上传图片，返回新的帧号、采样次数、首末采样耗时和命中的区域下标。空样本跳过，换窗或撤权停止。
6. **`act_if_unchanged`** 接收 `{frameId, roi?, gestures}`。只接受一个 `tap` 或 `drag`。点击位置和拖动路径都必须在观察区域内。可传 `label` 给手机的风险判断。手机取得独占操作权后再次比较，核对前台窗口，消费帧 ID，再执行手势。成功返回 `executed: 1`。出现 `FRAME_CHANGED` 或 `FRAME_EXPIRED` 时重新观察并判断。

7. **`act_and_observe`** 在上项基础上接收 `maxFrameAgeMs`、`changeRoi` 和 `timeoutMs`。帧龄从手机开始取图算起，包含上传和决策。手机在同一次独占操作中复查并执行，再按 `changeRoi` 等待变化、返回新图。动作成功但回读失败时可返回 `executed:1` 和 `observationError`。超时或中断先读取当前页。

8. `entry_if_unchanged`、`round_if_unchanged` 和 `exit_if_unchanged` 复用单击和回读，默认按无障碍树复核入口、页面与编号、退出按钮。出口只能用经核实的节点点击。
   当帧返回 `supportsVisualRegion: true` 时，入口和局内操作可同时指定 `visualPackage`、`visualRegion` 和全屏 `roi`。仅当区域内无控件时，允许模型按截图判断。应用、窗口、范围、遮挡和触点仍由手机核对。已有控件核验失败时交接本人。视觉点按后，若触点在 `changeRoi` 内，手机还核对其中的触点邻域。回读的 `matchedRoi` 为 0 时命中原区域，为 1 时命中触点邻域。

`supportsFrameWait` 允许 `wait_visual` 消费当前会话的 `frameId`，直接上传命中帧，超时返回最近可用帧，换窗或出现更新帧则停止。原有无帧号请求仍等待画面稳定。带回读的点按可传 `refreshOnChange`，仅在提交前像素变化时尝试补拍同一窗口，返回 `actionError` 和 `executed: 0`。

`supportsReturnWait` 允许 `act_and_observe` 或 `round_if_unchanged` 的单击指定包含触点的 `waitForReturn` 区域。以点按前为基准，`departed` 表示区域曾变化，`returned` 表示随后恢复相似。结果仍须另行判断。

新的帧引用为 16 字符，调用方按不透明字符串使用。`FRAME_UNKNOWN` 表示引用无法识别，`FRAME_CONSUMED` 表示刚用过，`FRAME_CHANGED` 表示画面或基线变化，`FRAME_EXPIRED` 表示超时。只保留最近一次失效原因，更早的引用可能返回未知。

监测和操作默认核对全屏。可传 `[left, top, right, bottom]`，坐标为 0–999。区域要包含决定依据和操作目标。灰度采样可能漏掉小字、等亮度颜色和两次采样间一闪而过的变化。只用于可撤销的低风险操作。付款、授权与账号操作留给本人。

#### 在独立决策期间监测画面

帧监测和条件手势都绑定发起调用时的设备连接。断线后重新截帧，设备端不会重放该调用。停用主屏插件立即作废本次启用期间的帧，重新启用后也不能沿用。若手势回执丢失，先检查实际结果。灰度差异检查包含选区右、下边界。Android 在安全检查结束后、下发触摸前还会复查窗口和帧有效期。

先从 `mobilePlugins` 确认手机提供以上操作。进程内插件可用 [actOnScreenFrame](../packages/plugin-api/src/kit/screen-frame.ts) 执行一次决定。传入已选的会话、设备和预期包名。`decide` 只返回候选手势或 `null`，不自行触摸屏幕。将它收到的 `signal` 传给本次独立模型调用。

```ts
import { actOnScreenFrame } from '@riffet/plugin-api/kit';

const result = await actOnScreenFrame(devices, {
  sessionId, deviceId, packageName, roi, signal,
  decide: (image, decisionSignal) => chooseGesture(image.path, decisionSignal),
});
```

监测先返回时取消本次决定，迟到的选择被丢弃。决定先返回时取消监测，手势仍由手机端复查。主会话的取消信号只向子任务传播。没有帧 ID 或设备不支持时停止，不能降级成无条件触摸。

---

### 实时画布

手机本地启用 `riffet.mobile.realtime-canvas`，将目标应用设为允许，开启无障碍并完成 T2 无线调试配对。实时画布只用主屏，和普通主屏操作互斥。应用必须在前台。

1. `device_realtime_start({packageName})` 取得主屏操作权。T2 输入与帧流的显示器、方向和尺寸匹配，收到有效首帧后才返回成功。
2. `device_realtime_summary` 返回实际帧序号 `frame_seq`、采集帧率、平均亮度、按住的触点数和决策序号 `seq`。帧流留在手机。帧号变化不会让决策过期。
3. `device_realtime_intent` 用最近的 `seq` 作为 `based_on_seq`，传新的 `intent_id` 和 `ttl_ms`。接受后旧观察全部失效。过期时先取新摘要。
4. `mode: "control"` 允许在 0–999 坐标系传 `hold_point` 按住或移动，传 `tap_point` 单击一次。可同时传 `roi` 和 `min_luma`，区域平均亮度达到阈值才点。省略两个点即松开。其他模式只传战术信息。
5. 接受意图只表示手机收到指令。用后续画面或应用结果确认效果。意图过期会抬指。任务完成调用 `device_realtime_stop`，控制方超过 `idle_timeout_ms` 未更新也会结束。

切窗、断线、用户接管或停用后释放操作权。会话按执行服务器和直接配对的设备选定，重连后需重新启动。权限由手机本地管理。

## 3. 三层扩展形态与插件市场分发

| 层级 | 形态 | 承载内容 | 分发与更新方式 |
|---|---|---|---|
| **Tier 1 · 端侧通用内核** | 官方 Android APK 内置模块（依赖 `:mobile-plugin-api`） | 主屏/副屏操控、视觉等待与坐标手势、通知监听桥、通用 Reflex 规则引擎、统一 `SafetyKernel` | 随官方 APK 发布；协议向后兼容、带 `ops` 能力声明 |
| **Tier 2 · 声明式数据包** | JSON 规则、GKD 订阅子集、界面坐标/ROI Profile | 弹窗跳过规则、通知过滤规则、各类 App/游戏布局模板 | 服务端/市场插件热下发，免发 APK；涉及端侧自动执行的规则须本机审批 |
| **Tier 3 · 插件市场 Riffet Plugin** | 标准 Riffet 插件包（`plugins/riffet/*` 或 `riffable/riffet-plugins` / 第三方包） | 垂类玩法与场景编排：可自由组合 `agentTools`、`assistantPack`（Skill/Prompt）、`views`、`page`、`settings`、`stateDir` 数据持久化 | 插件中心 / 公共插件市场按需安装与启停，零污染手机 APK |

---

## 4. 设置页边界与参考市场插件

### 4.1 Android 官方「手机控制」设置页信息架构

面向机主视角，**完全隐藏“插件”和垂直业务概念**，仅呈现设备自身通道、系统能力与权限：

1. **总开关**：允许 Agent 调用
2. **屏幕操控**：
   - 后台副屏（开关 + 开启后进入「无线调试」全页）
   - 主屏操控（无障碍状态/开启引导 + 读屏操控开关 + 悬浮快捷球开关）
3. **系统能力**：通知、剪贴板、定位、拍照、打开链接、闹钟、精确定时、**读取与回复通知**（开启且缺系统监听权限时显示权限入口）
4. **自动规则**：本地规则开关 + 仅当开启或存在待审批规则时显示规则审批列表
5. **应用权限**：统一管理已触碰 App 的 `允许 / 询问 / 禁止`（所有市场插件共享同一套权限）

### 4.2 市场插件：`riffet.mobile-turn-game`（纯服务端 / 已迁入官方插件仓）

`riffet.mobile-turn-game` 已从主仓内置插件迁出，现位于官方可选插件仓 [`riffable/riffet-plugins`](https://github.com/riffable/riffet-plugins) 的 <!-- doc-paths:off -->`plugins/mobile-turn-game/`<!-- doc-paths:on -->，在该仓独立定版本、打 tag、发 Release；主仓只保留市场索引记录 [`site/plugins/registry/riffet.mobile-turn-game.json`](../site/plugins/registry/riffet.mobile-turn-game.json)（`releases.repository` / `tag: mobile-turn-game`）。它不再出现在 `plugins/index.ts#builtinPlugins` 中，与主仓内置的 `riffet.mobile-reflex`、`riffet.mobile-virtual-screen` 分开维护。

- **零 Android 端垂直代码**：移除原 Android `:plugins:turn-game` 模块与官方设置页中的「卡牌游戏 / 允许的游戏」入口。
- **插件自治**：
  - `GameProfile`（内置炉石传说、斗地主、麻将、通用四套模板）与用户自定义校准 Profile 全部在插件自身维护，并持久化于 `host.stateDir()`（`profiles.json`），不再写入手机存储。
  - 坐标网格叠加（`grid-overlay.ts`）、手牌/棋盘高清 ROI 裁切（`crop-rois.ts`）与玩法指引（`game_help`）全由插件提供。
  - 插件在市场中按需安装，清单 `defaultEnabled: true` 表示安装后即启用（市场安装本身就是显式选择）；`requiresTrustedHost: true`，以可信宿主插件身份运行。
  - 插件仓固定的 `@riffet/plugin-api` 早于 `host.devices`，`bridge.ts` 内用最小结构接口（`PluginDeviceCallResult` / `PluginDevicesHost` / `HostWithDevices`）兼容旧 SDK 类型；在 Riffet ≥ 0.15 上直接运行真实的 `host.devices`。
  - `sharp` 不作为插件依赖：`load-sharp.ts` 用运行时非字面量规格符加载，先 `await import('sharp')`，再用锚定 `process.argv[1]` 的 `createRequire` 回退到 Riffet 服务端自带的 `sharp`；`riffet plugin pack` 的 esbuild 因此不会尝试打包这个原生模块。
**与 Android Control 协作**

普通导航和弹窗用 Control。核对场景后，插件增加棋盘视图、校准与动作语义。可选 `host.devices.currentFrame(sessionId, deviceId?)` 取得同会话、同设备、当前连接上的帧引用和尺寸，既不抓图也不扩大授权。普通插件不继承子会话的临时画布权限。

新宿主的 `invokePlugin` 在画布调用后返回独立的 `receipt`。兼容插件可从等待建议取 `control.until.changed` 交给 Control，或直接复用按帧等待与单次动作回读。手势与输入只由手机执行，旧设备不支持的条件不能静默丢弃。

**底层接口映射**（通过 `host.devices.invokePlugin` 调用手机通用 `riffet.mobile.screen-agent`）
  - `game_observe_board` → `screen-agent.capture_frame` + 服务端匹配 Profile + 叠加坐标网格与 ROI 高清裁切；
  - `game_wait_turn` → `screen-agent.wait_visual`（传入 Profile 的 `turnWatchRois` / `lumaCondition` / `minChangeRatio`）+ 网格叠加与 ROI 裁切；
  - `game_play` 带 `frameId` 时仅接受一次点按或拖动，新手机用 `act_and_observe` 核验并回读，旧接口用 `act_if_unchanged`。结果不明先观察。其余批次 → 将 `tap` / `drag_card` / `select_and_play` / `wait_stable` 翻译为通用 `screen-agent.act_gestures`（`tap` / `arc_drag` / `multi_tap` / `wait_stable`）；
  - `game_profiles` → 纯服务端读写内置与 `stateDir` 持久化 Profile；
  - `game_status` → 调用 `screen-agent.status` 获取前台与基线状态 + 服务端 Profile 列表。

### 4.3 主仓内置的其他参考插件

以下两个插件仍随主仓发布、保持内置，不迁入插件市场：

- **`riffet.mobile-reflex`**（`plugins/riffet/mobile-reflex/`）：服务端规则辅助编写、GKD 订阅导入与草稿投递工具；底层调用端侧通用 `riffet.mobile.reflex` 规则引擎，草稿仍须机主在手机「自动规则」确认启用。
- **`riffet.mobile-virtual-screen`**（`plugins/riffet/mobile-virtual-screen/`）：Web 右侧栏实时副屏流与接管面板；底层调用 `host.devices.virtualDisplay`，面向任意非金融 App，属于通用交互视图插件。

---

## 5. 重构迁移拆解

1. **Track A（Mobile 通用能力下沉）**：在 `:plugins:screen-agent` 实现 `capture_frame`、`wait_visual`、`act_gestures`、`status` 与通用 `LumaCondition`（零业务词），补全 `commonTest` 单测。
2. **Track B（Android Host & UI 收敛）**：移除 `:plugins:turn-game` 模块及所有引用（`settings.gradle.kts`、`:androidApp`、`MobilePluginManager`、`RiffetDevice`、`DeviceChannel`、`DevicesSection`、双语 strings）；按 §4.1 重组 `DevicesSection`（通知读取归回系统能力、去掉“场景能力”与“卡牌游戏”）。
3. **Track C（Server 插件纯化为市场形态并迁出主仓）**：`mobile-turn-game` 改为调用 `riffet.mobile.screen-agent` 通用接口，内置/自定义 `GameProfile` 存储到服务端 `host.stateDir()`，单测与说明同步更新；随后整体迁入 `riffable/riffet-plugins` 的 <!-- doc-paths:off -->`plugins/mobile-turn-game`<!-- doc-paths:on -->（独立版本与 Release），从 `plugins/index.ts#builtinPlugins` 删除，并在主仓新增 `site/plugins/registry/riffet.mobile-turn-game.json` 市场索引。`riffet.mobile-reflex` 与 `riffet.mobile-virtual-screen` 仍作为内置插件留在主仓。
