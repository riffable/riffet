---
module: web
verify:
  - pnpm typecheck
  - pnpm check:layers
  - pnpm check:design
  - pnpm check:servers
co-change:
  - when: lib/api/native-outbox.ts#nativeSteerInput
    with:
      - app/session/nativeRunCommands.ts
    reason: outbox 字段一致性校验与会话发送/恢复路径强耦合，修改一侧须核对另一侧
---

## 职责

Web 工作台根模块：承载壳层装配、多服务器请求层、全局状态与未被子模块覆盖的页面，并守住 Web 端依赖与角色边界。

## 入口

- `app/Workbench.tsx#Workbench`：顶层壳层与页面装配（严禁继续堆砌独立状态机；新自治提醒/悬浮状态效仿 `app/useInboxAlerts.ts`、`app/useModelChatHome.tsx` 独立建 hook，命令面板项加到 `app/workbenchPalette.tsx`）。
- `app/workbenchSession.tsx#renderWorkbenchSession`：单页与双窗格共用的会话装配唯一入口（改会话输入设置或公共回调只改此处）。
- `lib/api.ts`：对外请求层与多服务器路由（底层协议逻辑归 `lib/api/transport.ts`、`lib/api/reachability.ts`、`lib/api/native-outbox.ts`、`lib/api/context-references.ts`）。
- `app/Sidebar.tsx`、`app/ProjectHome.tsx`：导航侧栏与新建会话首页。
- `app/settings/PreferencesSections.tsx`：设置入口（主题/外观在 `app/settings/AppearanceSections.tsx`，终端设置在 `app/settings/TerminalSettingsSection.tsx`）。

## 不变量

- 底层目录（`components/ui/`、`sync/`、`lib/`）严禁反向导入 `app/`；`app/workspace/workspaceStore.ts` 严禁回引壳层与面板组件（`pnpm check:layers` 拦截）。
- 业务请求一律走 `lib/api.ts` 多服务器请求层，禁止在组件里手拼 `/api/`（`pnpm check:servers` 拦截）。
- `app/Workbench.tsx` 外层 `useWorkspaceCanvas` 与内层 `workspaceMultiPane` 语义独立，不得合并为单一布尔值；`SessionFrame` 组件身份与挂载生命周期保持稳定。

## 外部行为

- 看板按服务器分别维护任务列表和摘要。同一任务串行写入。会话收藏和分享操作保留原服务器，断线时不能改发入口。
- 关闭 Shell 时按所属服务器的进程摘要确认是否空闲。终端列表缺少命令标记时仍可直接关闭已确认空闲的 Shell。
- 桌面侧栏的栏目和时间分组分别使用 `SidebarSectionHeading` 与 `SidebarGroupHeading`。悬浮面板把手和页签共用 `PanelHeader`，桌面合计 44 px，触屏保留单独拖动区。
- 文件面板、独立文件页签和会话附件的音视频由 `MediaPreview` 直接读取原文件，静态分享用包内预览。切走后暂停，返回时不自动播放。

- 按时间排列时，会话选择变化后若筛选结果的对象及次序相同，复用原分组。侧栏方向键把焦点交给项目行或会话行的主按钮。带菜单的 `ListRow` 用 `[data-row-trigger]`，菜单按钮单独响应。

- `app/automations/workflows/deliveryHistory.ts` 只认步骤实际读过的输入版本。返工比较限同一步骤和起点，刷新时按版本 ID 保留两端。
- `lib/prose.ts#createProseStreamWasm` 只沿同一句柄上次成功解码的原文追加。改写或失败后重传全文。
- 单选对端时，团队、搜索和新会话都取自该服务器。成员 ID 只在一台服务器内唯一。没有远端名单时不显示本机成员。
- 从 Mac 进入成员页时只在首次打开创建或设置弹窗。导入必须由用户选文件，导出仍需确认。
- 新增提供商时，自动名称与保存值使用同一份草稿。用户主动检测才请求模型，连接变化时取消旧请求。

- 新建会话的首条消息和会话内的发送共用本地 outbox。明确拒绝时按原提交 ID 保存脱敏诊断和错误码，显示时按当前语言查文案。恢复到输入框后才释放原内容。成员新会话按成员 ID 绑定草稿和引用，恢复失败消息时同时核对项目和成员。结果未知时只核对或按原 ID 重试。
- `lib/plugins.ts#revalidatePlugins` 在登录后首次读取插件列表时异步检查更新。侧栏和插件中心按当前安装来源和版本匹配摘要。只有市场目录里的同源更新条目能提供安装操作。
- 会话信息由 `uiStore.sessionInfoSessionId` 按会话管理。窄屏的底部面板和桌面的浮层共用该状态，保证标题、快捷键和 `/status` 打开同一会话。
- Web 各处的 Agent 图标通过 `components/AgentLogo.tsx` 显示，配色与新建会话输入框一致。
- 通过 `sync/` 的 SSE 协议 v3 消费服务端折叠时间线，经 `lib/api.ts` 与本机及互联服务器通信。
- 插件页和外部链接经设置路由定位机器人账号或添加平台。添加平台只打开表单，生成二维码须由用户发起。
- `PluginPageView` 进入子页和返回时，收到响应后一起切换路径、标题和内容。读取失败保留原页，重试只读取失败的目标。原页的操作仍发到原路径。
- 插件管理、提供商设置和模型菜单经 `lib/usage-store.ts` 共用额度读数。按服务器、后端和档案订阅，项目和会话切换不重复存同一账号的读数。档案连接变化时清掉对应读数，互联服务器移除时释放该服务器的副本。
- 模型菜单、提供商设置和 `/usage` 共用账号额度补充行。本机详情打开服务端给出的插件子页，互联只读摘要。插件页刷新清掉对应提供商的旧摘要并重新读取，窗口和余额保留到新读数到达。
- `app/useInboxAlerts.ts` 对 `origin.kind === 'call'` 的通知按 `senderName` 保留调用方头像，仅在查看 `callee`（而非 `caller` 或连续成员主会话）时抑制浮层；前台可见且聚焦停留查看某会话时通过 `approvalsStore.markSessionNoticesRead` 批量消费该会话的未读留言型通知，活跃的 `kind: 'waiting'` 提醒留待确认解除后由服务端撤回。

## 排障

- 侧栏反复显示离线时，检查同一服务器的会话列表请求。后台请求的网络错误和网关错误触发复查；收到应用错误码时按该错误处理。手动重连会取消上一轮列表读取。

- 跨窗格打开文件或引用写回落错会话：核对 `app/workbenchSession.tsx#renderWorkbenchSession` 传入的 `target`（`session`/`project`/`references`/`onOpenPath`）。
- 依赖越界或 `/api/` 路径报错：分别运行 `pnpm check:layers`、`pnpm check:servers`。
