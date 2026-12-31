---
module: mobile.client
verify:
  - apps/mobile/gradlew -p apps/mobile :client:jvmTest
  - pnpm check:perf
  - pnpm check:compose
  - pnpm gen:timeline-fixtures:check
---

## 职责

原生端共用网络、配对、缓存与宿主适配。会话同步归 `mobile.sync`，时间线归 `mobile.timeline.core`。

## 入口

- 接口按领域放在 `src/commonMain/kotlin/riffet/shared/RiffetApi.kt` 同目录的 `RiffetApi*.kt`，路径登记在 `src/commonMain/kotlin/riffet/shared/ServerRoutes.kt#ServerRoutes`。
- 连接与重连 → `src/commonMain/kotlin/riffet/shared/RiffetConnection.kt#RiffetConnection`。
- SSE 同步帧 → `src/commonMain/kotlin/riffet/shared/SyncStream.kt#decodeSyncFrame`。
- 本地缓存参照 `src/commonMain/kotlin/riffet/cache/ListCache.kt#ListCache` 或 `src/commonMain/kotlin/riffet/cache/TimelineCache.kt#TimelineCache`。
- 平台接口在 `src/commonMain/kotlin/riffet/shared/Platform.kt` 声明，各源集（`androidMain`、`appleMain`、`iosMain`、`macosMain`、`jvmMain`）实现。
- 原生展示模型 → `src/commonMain/kotlin/riffet/ui/` 对应子目录。

## 不变量

- iOS 通知操作按 `server` 找配对入口，再按 `targetServer` 找会话所在服务器（`src/iosMain/kotlin/riffet/ios/IOSPush.kt`）。
- 传输信任由 `src/commonMain/kotlin/riffet/shared/TransportPins.kt#TransportPins` 统一判定。设备令牌只发给签发它的源，入口拒绝设备后停止订阅与轮询。HTTP 与会话 SSE 的 401 依据实际请求路径标记是否经过链接，转发状态码无法判定哪端拒绝了请求。
- 请求失败的文案经 `src/commonMain/kotlin/riffet/i18n/ErrorText.kt`，不把服务端原文或异常类名直接给用户。
- 明确拒绝的待发消息保留服务端错误码和参数，已存在的失败记录负责显示该次错误。恢复权限取 `RunStanding`，错误目录只提供可用的导航建议。
- 缓存按服务器、项目与会话隔离，明确释放时机，容量上限取自 `:contracts`。
- 保持 UI 无关，Compose 与 SwiftUI 只读状态。
- `SessionListPresentation` 在后台流预计算默认会话列表分组、时间带、摘要与排序后的团队成员行状态，界面组合期只读结果。
- `tempoBackgroundDispatcher` 在 Android 上以独立 `THREAD_PRIORITY_BACKGROUND` 线程池隔离 `TempoWork` 后台切片；从 `TempoWork` 调用的读取须走线程安全快照（如 `SessionLists.peerSnapshot`），不在共享调度器线程上修改优先级。
- 线上格式只在 `:contracts` 定义。

## 外部行为

- `decisionWatch` 按调用取消，不持久化。
- Windows 按服务器和会话发送，拒收保留草稿，设备授权按配对隔离。工具摘要取 `ToolPresentation.row`。
- 插件入口用 phoneEntry，普通字段带版本保存。Agent 原始 SVG 和插件包图标共用限额，按服务器和各自的 ID 缓存。
- 听写首帧才连接。取消还原，失败留末次预览。`ready` 后插件停用可手动重试，重发仅用终稿替换草稿。
- 多文件撤销在预览端核对整组，只确认一次，缺回执查历史。
- Ktor、握手和 Mac 共用 httpFailure。仅无错误码的网关故障提示连接失败。
- 设备调用和取消按流顺序登记。读屏保留空遮罩，隐藏标题和包名。断线取消屏幕批次、预授权、启动应用、定向打开、验帧、入口、轮内与退出手势、虚拟屏和实时画布。虚拟屏截图只发给本次调用。旧服务端重发已中断的写操作时，返回结果未知。
- 窗口完整性变更发全量。仅标记输出字段裁切。Android 差量含换行位置。
- 成员编辑只提交相对打开时快照的改动。切换模型用 JSON `null` 清除旧配置。
- 压缩命令取自当前提供商的 `compactCommand`。同名技能优先，能力未加载时不按默认策略自动打开终端。
- 退出前用 `AppLog.flush()` 写日志。仅导出时用 `AppLog.export()` 合并。

- 普通前台唤醒只提前结束当前 SSE 退避。正在连接的请求沿用原队列。Android 换网或 iOS 从断网恢复时，主会话和已打开的子 Agent 都重拨。发布连接状态后再通知可达性，避免恢复回调重复重拨。
- Android 时间线可见才投影，恢复复用上帧，重开按 epoch 隔离。Apple 持续投影。
- 普通工具连续追加时复用前面的分组，展开才排差异行。

- 模型选择器只缓存基础额度和模型状态。摘要和详情路径随用量读取，停用或切服后不恢复。带单位的补充余额单列，摘要不重复显示。
- 终端正文与回车一起准入，返回结果。单次限 UTF-16 长度，队列限 UTF-8 字节与条数。
- 成员 ID 可跨服重复，按 SessionListState 解析成员和话题。终端、尝试组和任务按 ID 记录归属。Mac 批量已读只提交筛选内的会话。

- `src/commonMain/kotlin/riffet/ui/timeline/ToolPresentation.kt#groupAdjacentToolRunEntries` 与 Web 同步，执行中的相邻同目标调用也参与合并。回合结束后仍缺结果的调用单独显示。
- 打开会话只读对应通道的元数据。首次容量淘汰或索引维护才需要完整目录，扫描时保留本次进程读过的访问时间。
- 前台打开完整的满窗口快照时最多分两段解码，仍按日志顺序回放，遇到损坏行就停下并放弃续传游标。调整 user、assistant 或 tool 行字段时，用 TimelineCacheTest 核对嵌套字段和未知结构与协议解码一致。
- 群聊用户消息的 `senderName` 在实时解码和离线重放中都传给气泡元信息。
- Android 启动预读只使用已校验的活动配对。ListCache 在原有缓存锁内交接读取任务，在锁外等待。新写入、清理或取消都要释放尚未使用的结果。调用方在配对锁内只能派发预读，不能等待列表。
- 通知和离屏预取共用 TimelineCache.readForPrefetch 记录转录版本，写前在原锁内核对。仅改游标也算新版，读时无副本还须排除期间清理。
- 日志与元数据的 logId 或长度不符就弃用游标。离线搜索核对正文版本，iOS 先限定会话再截取。断线重发核对命令 ID、入口与目标服务器。待发记录写入失败就停止提交。

- HTTP 与 SSE 契约跟随 `packages/contracts`。Apple 端嵌入 `RiffetKit.framework`，Android 走 Gradle。

## 排障

- `parseCallJsonPrefix` 和 `safeErrorDiagnostic` 逐字符扫描引号和转义，避免长文本正则递归。
- 查询用 `queryPluginJson`，分类用 `placement`。
- `RiffetConnection.pair(payload)` 用独立客户端核对二维码的 `fp`，多地址复用 `firstProven`。只向选中的地址兑换一次，凭据写入成功后才更新共享的 `TransportPins`。

- `RunStandingParityTest` 的差异表按中文收录投递标签。英文环境出现未登记的标签差异时，先检查比对期间的 `L10n.locale` 和测试结束后的恢复。

- 切换网络或服务器后停在旧连接：看 `RiffetConnection` 的重连与 `TransportPins` 的主机比对。
- iOS 网络通道重建 store 后，`onConnectionRebuilt` 必须把新 `SessionStore` 交回 Swift；只有旧 store 的 `sync open`、没有 restore/dial，说明界面仍绑着已取消的 Workbench。旧 `TimelineCache.close()` 也不能占住 `cacheFinalizer` 的写入门，否则新 store 的会话打开会一直等 `previousWrites`。
- `Failed to connect to <名字>.local/[IPv6]` 可能是 mDNS 只给 IPv6、服务端只监听 IPv4。仅能确认 `.local` 名时，`RiffetConnection.reach` 会比对本网络发现的地址，改用具体 IP。仍用 `.local` 时查 iOS 传入的候选是否为空。
- 扫码后连不上 Mac 时，查 `[pair]` 的候选与选中地址。`RiffetConnection.probe` 必须直连，旧 `ServerRoutes` 可能替不可达地址应答，新凭据不带旧线路。
- 换网后 `reach` 报 `no address answered` 但 `[reach] discovered` 有 Mac，查 `DiscoveredServer.hosts` 是否保留全部地址。mDNS 也通告 VPN、代理等虚拟网卡，首个地址可能不可达。
- 服务端升级后客户端同步被拒：`src/commonMain/kotlin/riffet/shared/SyncStream.kt#SyncServerTooOldException` 与 `SyncRejectedException` 区分过旧与被拒绝。
- 新协议字段可缺省，跑 `pnpm gen:contracts:check`。
- 互联时 REST 超时，检查同一入口上的 SSE 连接数。Apple 和 Android 的 TransportPins 将每主机并发上限调至 64，避免列表、设备和会话占满默认连接。
