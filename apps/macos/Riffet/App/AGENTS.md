---
module: macos.workbench.state
verify:
  - pnpm check:design
  - pnpm check:perf
---

## 职责

macOS 原生客户端的工作台核心状态桥接、会话操作命令与服务连接协调（底层同步逻辑复用 KMP `:client`）。

## 入口

- `Workbench.swift#Workbench`：工作台状态快照与应用层命令入口（新增独立生命周期或管理能力应拆分协调器，不把所有写操作堆进单一类）。

## 不变量

- 遵循 `docs/guide/mac-scope.md`：M 类管理分析页面不做原生复刻，直接打开 Web 对应页；业务逻辑默认留在服务端或 KMP `:client`。
- 状态更新保持原子快照语义，禁止异步回调把已离开会话的迟到结果写回当前打开的会话。

## 外部行为

- 会话菜单保存阅读位置时核对本次访问、所属服务器和响应中的轮次。跨设备更新 readingTurn 时刷新选中会话。

- 侧栏单台范围约束列表、搜索初始范围和下一次新建，不改已开的会话与草稿。只在有兼容出站对端时显示切换行。
- 手动分栏跟随当前窗口。进入首页或把右侧会话切到主区时清除分栏，保留 Agent 调用的分栏记录。
- 单选互联服务器后，侧栏看板打开对端网页。团队成员按服务器和成员 ID 区分。右键任务操作按目标会话所属服务器判断，与当前打开的会话无关。
- 新会话按所选项目确定服务器。互联服务器的 Agent 目录、默认配置和草稿分开读取，远端选择不会写入入口设置。刷新终端时只更新所在项目。
- 插件目录随当前连接的 `PluginDirectoryStore` 更新。断开时取消订阅并清空目录，恢复前台时由 `MacHost` 刷新。
- 经 SKIE 消费 `apps/mobile/client` 提供的同步流、缓存与模型，并通过本机服务或 LaunchAgent 托管后端。

- 会话阻塞只镜像控制快照；动作与版本检查由 `SessionStore.runBlockageAction` 处理，Swift 不写入第二份阻塞状态。

## 排障

- 会话直接读自己的模型目录。临时断连时保留同一上下文的可用列表，不更新缓存时间。提供商缺失仍需提示。
- 撤回已派发的消息会收到 `RUN_ALREADY_DISPATCHED`。配置、恢复和撤回失败只交给当前会话的 `actionToast`，送达待确认仍留在消息旁。
- 互联会话能读但发不出去时，检查 `providerMissing`。入口的 `backends` 只判断本机会话，对端以项目目录返回的 `NATIVE_PROFILE_NOT_FOUND` 为准。
- 切换服务器后 Agent 列表回退时，检查 `loadBackends` 返回时的连接和请求 ID。窗口关闭或新请求开始后，旧结果不能写回共享的 `AgentDirectory`。
- 会话状态串台或切会话闪回：核对 `Workbench.swift#Workbench` 的快照应用与当前会话 ID 守卫。
