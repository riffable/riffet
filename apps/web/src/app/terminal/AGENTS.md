---
module: web.terminal
verify:
  - pnpm typecheck
  - pnpm check:design
  - npx vitest run apps/web/src/app/session apps/web/src/app/terminal
co-change:
  - when: NativeSession.tsx#NativeSession
    with:
      - apps/web/src/app/session/nativeRunCommands.ts
      - apps/web/src/app/session/AGENTS.md
    reason: NativeSession 组合会话同步与运行命令，修改会话控制或转发逻辑须同步核对 web.session 不变量
---

## 职责

原生会话主协调器（`NativeSession`）与浏览器端 xterm 终端视图（WebSocket 传输、lease 控制权与移动端按键）。

## 入口

- `NativeSession.tsx#NativeSession`：单会话顶层协调器；新增纯展示行去 `apps/web/src/app/session/Timeline*.tsx`，滚动与折叠不变量见 `apps/web/src/app/session/AGENTS.md`。
- `nativeSessionHeader.tsx#useNativeSessionHeader`：会话头部状态、运行时提示、信息面板与菜单。
- `useNativeSendCommands.ts#useNativeSendCommands`：发送、插话、压缩、停止、交互回复与重试。
- `useNativeSessionActions.ts#useNativeLifecycle`：重开、重启应用配置、fork 与 rewind 生命周期动作。
- `useNativeConfigSwitch.ts`：权限、模式与模型切换及 CLI 重启静默窗口。
- `TerminalView.tsx#TerminalView`：xterm 终端渲染、二进制帧传输与 lease 握手（新增传输或租约状态机须独立拆文件）。

## 不变量

- `NativeSession.tsx` 中 `TranscriptView`、`Composer`、抽屉与侧边栏保持稳定树位置与 key，不因配置切换或重渲染重建挂载。
- 控制面瞬态状态（`switchingModel`、`switchingConfig`、`reconfigure` 阻塞、CLI 重启静默期）与转录行结构资格分层（`nativeSessionState.ts#findRetryableFailedRunId`、`nativeSessionState.ts#resolveTranscriptTerminalAccess`），不得在切换模型/配置期间卸载失败行内按钮或抖动 `rowContext`。
- `TerminalView.tsx` 的 binary 协议探测、心跳与 lease epoch 校验必须保持协议一致；shell 终端是侧边面板的页签（`TerminalPane.tsx`），随面板在收起动画结束后卸载，避免空跑 WebSocket。
- 涉及 `NativeSession` 文案的拆分文件留在 `apps/web/src/app/terminal/` 内以保持 Lingui `terminal` 区域归属。

## 外部行为

- 仅本地普通会话及其 fork、handoff、attempt 可委派所选 Android 主屏，排除成员会话。`ToolsPicker` 委派主屏后可单独授权打开指定应用和链接，取消设备或主屏即撤销。子会话只能移除首轮权限。均不写入新会话偏好。

- 分享和 PDF 弹窗在打开时固定会话所属服务器，关闭时取消读取。切换会话后重新建立弹窗。

- 已有成员会话可从有权访问的入口续发。启动参数由所属服务器决定，不读取入口同名成员的设置和后台任务。

- `useConversationCommands.ts` 只在当前 Web 会话执行工作台操作。菜单、提交和定时发送共用 `../session/slashRouting.ts`，同名 Skill 和命令文件优先。无参查询由 `ConversationQueries.tsx` 复用会话读数和目录，保留同名原生命令入口。带参调用仍按驱动目录和透传策略处理。命令分发只读能力和目录声明，禁止按 Agent 名称分支（`pnpm check:layers`）。命令走队列，切换模式后发送任务用切换响应的配置版本。

- `useNativeSendCommands.ts` 的发送结果只决定草稿交接。排队、待核对或失败都可能返回 true。`../session/slashRouting.ts` 决定结果位置，`useTerminalDrawer.ts` 按 commandId 收到对应回执才打开抽屉。
- 终端流经 WebSocket 与服务端 `apps/server/src/terminal/` 通信；会话流经 `apps/web/src/app/session/useSessionSync.ts` 消费同步协议 v3。
- Shell 调整大小时按距底行数恢复阅读位置。上一条命令输出使用实时 OSC 133 边界配对命令块，服务端回看只读滚出屏幕的整行。缺少边界时提示无可用输出。
- 普通查找在本地没有匹配时按宿主行号只读回看。宿主优先返回最近的匹配，位置不全时按总数补查一次。保留折行处的空格，显示前复核关键词。回看内容只在查找条内显示，禁止写入 xterm。切换查询或终端、关闭查找时取消在途读取。
- `BlockageNotice.tsx` 从 `SessionControlSnapshot.blockage` 展示配置、停止和交还输入权。过期动作刷新会话流；提示带结束会话进程时，未知结果的检查并入提示（核对可继续时在提示内直接切为「继续发送 / 继续对话」，不可继续时弹提示），否则留在消息下方并由 `useNativeQueue.tsx` 保留队列里的「等待上一条消息确认」跳转。配置延后时关闭选择器，`ComposerDock` 按阻塞的 Run 说明排队原因。
- Web 首次认领带可见网格尺寸，控制权和 epoch 以当前连接的 state 为准。首帧在历史解析并绘制后显示。普通滚动保留行内像素，底部补画下一行，鼠标接管和备用屏幕仍由程序处理。

## 排障

- 会话转录跳动或折叠异常：先读 `apps/web/src/app/session/AGENTS.md` 并跑 `pnpm replay:transcript`。
- 终端断连或控制权争抢：检查 `TerminalView.tsx` 的 lease epoch 与服务端 `terminal` 日志。
- 输入框模型弹窗 provider 列表重复（如切换后出现两个同名且均带勾的 provider）：`apps/web/src/app/state/catalogStore.ts` 会话级目录缓存键须带 `backendId` 与 `profileId`（不能仅用 `session:<id>`），否则同会话切 provider 后会命中旧的 `continuations` 并导致 `nativeComposerControls.tsx#NativeModelPicker` 生成重复 `key` 触发 React 残留 DOM 节点；`NativeModelPicker` 构造 `providers` 时也须过滤掉与当前 `profileId` 相同的项并按 `profile.id` 去重。
