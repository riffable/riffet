# Riffet 移动端插件与设备操控架构

日期：2026-12-16。本文定义 Riffet Android 端从单体 R3（`ScreenActionGate`）演进到**「宿主微内核 + 移动端插件 + 端云配对」**的理想架构，覆盖从毫秒级端侧反射（类 GKD 广告跳过）到回合制卡牌手游（炉石传说、麻将、斗地主等）以及常规跨 App 语义代办的统一诉求。

---

## 1. 诉求光谱：六类操控形态

手机操作按「控制回路时间尺度」与「感知/作用面」抽象为六类：

| 类别 | 代表场景 | 延迟预算 | 感知源 | 执行原语 | 决策分工 |
|---|---|---|---|---|---|
| 1. 端侧反射 | 广告跳过、弹窗关闭、登录微确认 | 10–100 ms | 无障碍事件、`activityId`、`fastQuery` | 控件点击 / 单点手势 | 纯端侧确定性规则（服务端编译/修复规则） |
| 2. 语义代办 | 发消息、填表、查单、跨 App 搬运 | 1–10 s/步 | 控件树 + 截图/SoM | 离散 UI 动作、输入、DeepLink | 服务端 Agent 大脑 |
| 3. 连续视觉 / 博弈 | 炉石/麻将/斗地主等回合制卡牌、挂机/动作手游 | 回合制 0.5–3 s；实时 30–150 ms | 像素帧流 + ROI 帧差分 | 非阻塞拖拽弧线、多指触控、`FRAME_STABLE` | 端侧帧采样与变化检测 + 服务端策略大脑（远期可扩展本地 CV） |
| 4. 无屏捷径 | 通知读取与 `RemoteInput` 直回、剪贴板、传感、定位 | 毫秒–秒级 | `NotificationListener`、剪贴板、传感 | `RemoteInput`、Intent、系统 API | 端侧过滤脱敏 + 服务端按需响应 |
| 5. 事件触发与无人值守 | 定时打卡、告警触发、后台 `VirtualDisplay` | 事件/定时 | 闹钟、通知、系统事件 | 前台保活 + 副屏隔离执行 | 端侧初筛 → 唤醒服务端会话 |
| 6. 人机协同 | 悬浮胶囊、Web 画面流远控、示教录制 | 实时 | 画面流、触摸流 | Overlay、推流、回放 | 端侧轻交互 + 服务端协同 |

---

## 2. 宿主微内核 vs 移动端插件

**核心铁律**：宿主垄断稀缺系统服务、不可绕过的安全内核与屏幕仲裁；所有垂类业务、规则引擎与场景智能做成独立插件，**只能依赖 `:mobile-plugin-api`**，编译期阻断绕过宿主直接访问 `RiffetAccessibilityService`。

```text
:plugins:screen-agent   :plugins:reflex (类 GKD)   :plugins:turn-game (卡牌手游)
          \                        |                         /
           ──────────────► :mobile-plugin-api ◄─────────────
                                   ▲
                 :androidApp (Host Microkernel 宿主实现)
    SignalBus · VisionPipe · Actuator · ScreenArbiter · SafetyKernel · PluginBridge
```

### 2.1 宿主六大正交内核面

1. **`SignalBus`（统一事件总线）**
   - 托管唯一无障碍事件回调，经 `CONFLATED`/防抖协程流分发 `ActivityChanged(packageName, activityName, windowId)`、`ContentChanged`、`ScreenLockChanged`、`UserTouch`。
   - 无活跃订阅者时短路，零遍历开销。
2. **`VisionPipe`（按需视觉帧管道）**
   - 引用计数按需抓帧（默认 API 30+ `AccessibilityService.takeScreenshot` 提供 1–2 FPS 零弹窗采样，满足回合制手游；接口预留升级至 `MediaProjection` / T2 `Surface`）。
   - 内置轻量灰度降采样与 ROI 帧差分，支撑 `waitForFrameStable` 与 `waitForRoiChange`（省 90%+ 空等 Token）。
3. **`Actuator`（离散 + 连续动作原语）**
   - 离散 UI：控件点击、长按、文本输入（剪贴板粘贴前保存并在结束后恢复用户原剪贴板）、全量全局动作（`BACK`/`HOME`/`RECENTS`/`NOTIFICATIONS`/`QUICK_SETTINGS`）、App 启动与 DeepLink。
   - 连续手势：原始坐标点击、**贝塞尔弧线拖拽**（卡牌从手牌拖到战场/目标）、多指并行手势。
   - 统一 `SettleMode`：`NONE`、`DELAY`、`A11Y_QUIET`（常规 App）、`FRAME_STABLE`（手游出牌动画）。
4. **`ScreenArbiter`（按 `displayId` 优先级仲裁）**
   - 替代旧 `ScreenActionGate` 跨人工确认的全局 `Mutex`：人工确认弹窗期间绝不持有屏幕执行锁。
   - 优先级：`CRITICAL`（急停/确认页） > `FOREGROUND_EXCLUSIVE`（远程操控/游戏回合） > `BACKGROUND_REFLEX`（广告跳过/弹窗清障）。
   - 远程操控或游戏出牌期间，可配置是否放行清障类反射规则并在结果中标记 `intervenedBy`。
5. **`SafetyKernel`（不可绕过的安全边界）**
   - 每个插件声明 `permissions: Set<HostPermission>` 与 `appScope`（`ALL_NON_BLOCKED` 或 `ALLOWLIST(packages)`）。
   - `DeviceAppPolicies.BLOCK`（银行/支付类 App）强制阻断所有插件。
   - **游戏内防氪金硬熔断**：即使在允许的游戏包名内，一旦检测到支付/内购/账单窗口或高危支付词，立即中止并触发 `HANDOFF_REQUIRED`。
   - **规则本机审批**：服务端 Agent 仅可下发规则/配置草稿（`propose`），启用必须经机主在手机本机确认。
6. **`PluginBridge`（端云双向桥）**
   - 复用现有 `DeviceChannel`，新增通用能力 `plugin.call({ pluginId, op, args })` 与 `DeviceReport.mobilePlugins`。
   - 移动端插件与服务端 `plugins/riffet/*` 按同一 `pluginId` 成对协作，新增玩法无需改核心设备通道。

---

## 3. 三层移动端插件运行时

| 层级 | 形态 | 适用范围 | 更新方式 |
|---|---|---|---|
| **Tier 1 · 声明式数据包** | JSON 规则包、GKD 订阅子集、Flow 定义、卡牌游戏区域配置文件 | 广告跳过规则、通知过滤、游戏 ROI/坐标方案 | 服务端/订阅热更新，免发 APK |
| **Tier 2 · 模块化原生插件** | 独立 Gradle 模块，仅依赖 `:mobile-plugin-api`，编译期注册、运行时按需启停 | `:plugins:reflex`、`:plugins:turn-game`、`:plugins:screen-agent`、通知/胶囊插件 | 随应用模块化构建，编译期强制安全边界 |
| **Tier 3 · 受限脚本/本地模型**（远期按需） | 端侧受限脚本沙箱或轻量 ONNX/LiteRT 模型 | 实时动作手游微操、自定义 CV 策略 | 热下发、沙箱隔离 + 宿主安全兜底 |

---

## 4. 两大标杆插件设计

### 4.1 `:plugins:reflex`（Apache-2.0 纯净实现，兼容 GKD 订阅子集）
- 纯 Kotlin（`commonMain`）实现：Selector 语法解析与求值、属性匹配（`text`/`desc`/`id`/`name`/`clickable`/`depth` 等与 `=`/`*=`/`^=`/`$=`/`~=`/`!=`）、关系组合（`>`、`<`、`+`、`-`、`<<`）、冷却与频控状态机（`cd`、`actionDelay`、`matchTime`、`actionMaximum`）、GKD 规则 JSON 子集导入器。
- Android 绑定：订阅 `SignalBus` → `(packageName, activityName)` O(1) 哈希索引 → 优先 `fastQuery` 定向节点查询 → 经 `SafetyKernel` 检查后执行。
- 端云闭环：一键抓 Snapshot（`packageName + activityName + 精简控件树 + 截图`）→ 服务端 Agent 编写/修复跳过规则 → `rules.propose` 推回草稿 → 本机确认启用。

### 4.2 `:plugins:turn-game`（回合制卡牌手游：炉石 / 麻将 / 斗地主）
- **作用域严格隔离**：仅作用于机主显式允许的游戏包名白名单；任何非白名单前台或支付/内购覆盖立即熔断。
- **回合检测（`wait_turn`）**：端侧 `VisionPipe` 低频采样 + 区域（ROI）帧差分与稳定检测（`FRAME_STABLE`），只在画面变化并稳定（轮到出牌/状态变化）时唤醒并返回关键帧给服务端 Agent，空等阶段零 Token。
- **卡牌动作原语（`play`）**：
  - `tap`：点选按钮、英雄技能、结束回合、碰/杠/胡；
  - `drag_card`：从手牌到目标位置的二次贝塞尔弧线拖拽；
  - `select_and_play`：斗地主/麻将多选连牌后点出牌按钮；
  - 每次组合动作后按 `FRAME_STABLE` 等出牌动画落定再回传新棋盘帧。
- **服务端视觉辅助**：配对服务端插件在棋盘帧上叠加 0–999 坐标参考网格供 VLM 精确定位。
