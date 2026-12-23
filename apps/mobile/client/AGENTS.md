---
module: mobile.client
verify:
  - apps/mobile/gradlew -p apps/mobile :client:jvmTest
  - pnpm check:perf
  - pnpm check:compose
  - pnpm gen:timeline-fixtures:check
---

## 职责

KMP `:client` 中除会话同步状态（`mobile.sync`）和时间线投影（`mobile.timeline.core`）之外的部分：HTTP/SSE 客户端与 API 方法、连接与配对、传输信任、本地缓存、本地化文案、统计与各平台宿主适配。Android、iOS 与 macOS 共用。

## 入口

- 新增服务端接口方法 → `src/commonMain/kotlin/riffet/shared/RiffetApi.kt` 同目录下按领域分文件的 `RiffetApi*.kt`，路径登记在 `src/commonMain/kotlin/riffet/shared/ServerRoutes.kt#ServerRoutes`。
- 新增连接或重连行为 → `src/commonMain/kotlin/riffet/shared/RiffetConnection.kt#RiffetConnection`。
- 新增 SSE 同步帧 → `src/commonMain/kotlin/riffet/shared/SyncStream.kt#decodeSyncFrame`。
- 新增本地缓存 → `src/commonMain/kotlin/riffet/cache/ListCache.kt#ListCache` 或 `src/commonMain/kotlin/riffet/cache/TimelineCache.kt#TimelineCache` 的同类写法，大小受 `:contracts` 的预算约束。
- 新增平台差异 → `src/commonMain/kotlin/riffet/shared/Platform.kt` 声明接口，各源集（`androidMain`、`appleMain`、`iosMain`、`macosMain`、`jvmMain`）提供实现。
- 新增面向原生 UI 的展示模型 → `src/commonMain/kotlin/riffet/ui/` 下对应子目录。

## 不变量

- 传输信任由 `src/commonMain/kotlin/riffet/shared/TransportPins.kt#TransportPins` 统一判定。设备令牌只发给签发它的源，入口拒绝设备后停止订阅与轮询。HTTP 与会话 SSE 的 401 依据实际请求路径标记是否经过链接，转发状态码无法判定哪端拒绝了请求。
- 请求失败的文案经 `src/commonMain/kotlin/riffet/i18n/ErrorText.kt`，不把服务端原文或异常类名直接给用户。
- 明确拒绝的待发消息保留服务端错误码和参数，已存在的失败记录负责显示该次错误。恢复权限取 `RunStanding`，错误目录只提供可用的导航建议。
- 缓存按服务器、项目与会话隔离，每份缓存有容量上限与释放时机，上限来自 `:contracts` 的预算常量。
- 本模块不依赖任何 UI 框架；Compose 与 SwiftUI 只消费这里的状态。
- `SessionListPresentation` 在后台流预计算默认会话列表分组、时间带、摘要与排序后的团队成员行状态，界面组合期只读结果。
- `tempoBackgroundDispatcher` 在 Android 上以独立 `THREAD_PRIORITY_BACKGROUND` 线程池隔离 `TempoWork` 后台切片；从 `TempoWork` 调用的读取须走线程安全快照（如 `SessionLists.peerSnapshot`），不在共享调度器线程上修改优先级。
- 新增数据结构放 `:contracts`，不在这里重复定义线上格式。

## 外部行为

- 成员编辑以打开时的快照为准，只提交改动的字段。切换模型时需要清除的旧配置用 JSON `null` 表示。
- 压缩命令取自当前提供商的 `compactCommand`。同名技能优先，能力未加载时不按默认策略自动打开终端。
- 需要在进程退出前写出日志时用 `AppLog.flush()`。只有导出时才用 `AppLog.export()` 合并两份日志。

- 普通前台唤醒只提前结束当前 SSE 退避。正在连接的请求沿用原队列，换网时才替换旧网络上的连接。发布连接状态后再通知可达性，避免恢复回调重复重拨。
- Android 时间线随可见订阅执行分组和 Markdown 准备。恢复时同一窗口沿用上一帧，重新打开同一会话按 epoch 隔离。Apple 宿主保持持续投影，供原生界面同步读取。

- 模型选择器只缓存基础额度和模型状态。摘要和详情路径随用量读取，停用或切服后不恢复。带单位的补充余额单列，摘要不重复显示。
- 终端正文与提交回车一起准入。单次输入按服务端的 UTF-16 长度上限检查，待发队列另按 UTF-8 字节和条数计费。
- 按互联服务器读取终端列表时，记录返回终端的服务器归属，供终端页面后续请求使用。

- `src/commonMain/kotlin/riffet/ui/timeline/ToolPresentation.kt#groupAdjacentToolRunEntries` 与 Web 同步，执行中的相邻同目标调用也参与合并。回合结束后仍缺结果的调用单独显示。
- 打开会话只读对应通道的元数据。首次容量淘汰或索引维护才需要完整目录，扫描时保留本次进程读过的访问时间。
- 前台打开完整的满窗口快照时最多分两段解码，仍按日志顺序回放，遇到损坏行就停下并放弃续传游标。调整 user、assistant 或 tool 行字段时，用 TimelineCacheTest 核对嵌套字段和未知结构与协议解码一致。
- Android 启动预读只使用已校验的活动配对。ListCache 在原有缓存锁内交接读取任务，在锁外等待。新写入、清理或取消都要释放尚未使用的结果。调用方在配对锁内只能派发预读，不能等待列表。
- 通知与离屏预取可能同时读取一份转录。两者都经 TimelineCache.readForPrefetch 记录读取时的版本，写入时在原锁内核对。只更新游标也属于新版本，读取时没有副本则还要排除期间发生的清理。
- 时间线日志与元数据的 logId 或长度不匹配时放弃续传游标。离线搜索按正文版本核对索引，iOS 在截取结果前限定会话范围。排查断线重发时同时核对命令 ID、入口和目标服务器，写入待发送记录失败时停止提交。

- HTTP 与 SSE 契约跟随 `packages/contracts`。Apple 端嵌入 `RiffetKit.framework`，Android 走 Gradle。

## 排障

- `parseCallJsonPrefix` 和 `safeErrorDiagnostic` 逐字符扫描引号和转义，避免长文本正则递归。
- 插件查询用 `queryPluginJson` 避免跨语言字典转换。市场与已装分类都用 `placement`。
- `RiffetConnection.pair(payload)` 用独立客户端核对二维码的 `fp`，多地址复用 `firstProven`。只向选中的地址兑换一次，凭据写入成功后才更新共享的 `TransportPins`。

- `RunStandingParityTest` 的差异表按中文收录投递标签。英文环境出现未登记的标签差异时，先检查比对期间的 `L10n.locale` 和测试结束后的恢复。

- 切换网络或服务器后停在旧连接：看 `RiffetConnection` 的重连与 `TransportPins` 的主机比对。
- 日志里反复出现 `Failed to connect to <名字>.local/[IPv6]`：mDNS 有时只给 IPv6，而服务端多半只监听 IPv4。`RiffetConnection.reach` 在只有 `.local` 名字能证明时，会再比一轮本网络发现的地址，把线路换到具体 IP；仍停在 `.local` 上时，看发现结果是否为空（iOS 传入的候选为空）。
- 扫码配对成功、随后一直连不上，保存的源是 Mac 在别的网络上的旧地址：配对探测（`RiffetConnection.probe`）必须直连，不能经 `ServerRoutes`。旧配对给该源存过线路时，经线路的探测会替一个本网络不可达的地址应答，新凭据却不带线路。应用日志 `[pair]` 记有二维码里的地址和最终选中的地址。
- 换网络后 `reach` 一直报 `no address answered`，`[reach] discovered` 里却有 Mac 的地址：Mac 在 mDNS 上通告所有网卡的地址（VPN、代理的虚拟网卡），本网络往往只能连通其中一个，所以发现结果要带上 `DiscoveredServer.hosts` 的每个地址，不能只取第一个。
- 服务端升级后客户端同步被拒：`src/commonMain/kotlin/riffet/shared/SyncStream.kt#SyncServerTooOldException` 与 `SyncRejectedException` 区分过旧与被拒绝。
- 协议字段新增后旧客户端崩溃：先跑 `pnpm gen:contracts:check`，字段必须可缺省。
- 接入多台互联服务器后 REST 请求频繁 `Socket timeout has expired`：多条长连接 SSE（入口及各对端 `lists/stream`、`device/stream`、会话 `sync`）共用同一入口主机，Apple `NSURLSession` 默认每主机仅 6 连接（iOS 4 连接）、OkHttp 默认 `maxRequestsPerHost` 为 5；在 `src/appleMain/kotlin/riffet/shared/TransportPins.apple.kt` 与 `src/androidMain/kotlin/riffet/shared/TransportPins.android.kt` 中显式调高每主机并发上限（64）。
