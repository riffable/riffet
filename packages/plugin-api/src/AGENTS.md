---
module: packages.plugin-api
verify:
  - pnpm check:plugins
  - pnpm gen:plugin-api:check
  - pnpm typecheck
co-change:
  - when: agent.ts#AgentBackend
    with:
      - apps/server/src/backends/plugin-backend.ts
      - apps/server/src/backends/types.ts
    reason: 插件 Agent 驱动契约与服务端宿主桥接层同步演进，变更能力分组或通道签名时须核对两侧适配
---

## 职责

定义外部与内置插件可依赖的公开宿主契约、清单格式、Agent 驱动扩展接口与发布兼容性表面。

## 入口

- `kit/screen-frame.ts#actOnScreenFrame` 将单步决定与配对手机的局部画面监测并行执行，只取消本次决定。旧帧不重放。

- `index.ts`：稳定对外公开 API 入口（面向所有插件与 SDK）。
- `kit/wait-for.ts#waitFor`：核心与插件共用的条件等待原语，含事件循环卡顿宽限与期限后末次探测。
- `kit/surface-session.ts#SurfaceSession`：事件驱动终端表面观测器，封装 `watchSurface` 推帧直消费（`observePushed`/`watchResolved`）、ROI 默认透传、绑定校验与写回执锚定等待。
- `kit/surface-scene.ts#extractSurfaceScene` 与 `kit/surface-widgets.ts`：CLI 无关的通用语义表面 IR（焦点、框线、选项列表、脏行运动）、Agent 脱敏快照（`formatSurfaceSceneForAgent`）、可复用控件定位器（`locateBoxedPrompt`）与无损 SGR 序列化器（`serializeGridRowsWithSgr`）。
- `kit/surface-actuator.ts#actKeys`：统一动作前置守卫、写回执（`TerminalWriteReceipt`）锚定等待原语与 `runInterruptTransaction` 统一打断事务器。
- `kit/surface-geometry.ts#findBackgroundBands`：`GridSlice` 引擎级强制分区视图、`findBackgroundBands` 背景色块视觉定位与 `rowStartsDim` 样式断言；`kit/surface.ts#readSurface` 通过 `overlayRegions` 与 `SurfaceAnchor` 在引擎层强制分区隔离与跨帧锚定（历史行须 `rowId` 与非空文本均未变才拦截，允许原生 VT 原地覆写扩展）。
- `kit/surface-composer.ts#stageAndSubmitComposer` 的 `exclusive` 在同一输入权内只提交一次，只有宿主确认入队前拒绝才能重新核验。锁外用 `confirmSubmittedComposer` 只读观察。
- `kit/surface-navigation.ts#navigateSurface`：在终端交互锁内按每条边的已验证 CLI 版本范围选路，支持事件唤醒、写回执与 `expectSurfaceEpoch` 守卫及文本编辑。
- `agent.ts#AgentBackend`：实验性 Agent 驱动与 `AgentLaneWriter` / `AgentHost` 协议契约（豁免单文件行数上限）。
- `manifest.ts`：插件清单结构与权限声明校验。
- `released-compat.ts`：与已发布版本声明面的向后兼容守卫。

## 不变量

- 对外接口只能向后兼容演进：给已有宿主或 UiKit 扩展新成员时设为可选，避免破坏旧宿主或仓库外插件。
- 严禁反向导入 `apps/`；所有公开声明变更必须同步更新生成物（`pnpm gen:plugin-api`）。
- 内部专用能力不进入公开契约，只暴露通用扩展点。

## 外部行为

- `devices.currentFrame` 只读当前会话的有效主屏引用。插件用 `receipt` 区分输入和等待结果。

- `speech.ts#SpeechProvider` 的整轮接口可选。写入边界只用于传输，提供方在本次播放内选择推理边界。

- `kit/context-transcript.ts#projectTranscript` 接受递归字段投影，无法编码成 JSON 时按行读取。

- `kit/surface.ts#surfaceNeedsTerminalAction` 判断当前画面是否要求用户操作。`escalationReady` 只说明画面持续无法识别，可用于报告诊断和提示受阻的操作。

- `actKeys` 和 `actPaste` 按调用方传入的 `expectOutputRevision` 核对输出版本并交由宿主写入时再次核对。普通输出可能只改变该版本，画面 epoch 保持不变。

- 成员自定义技能用 `kit/skill-files.ts#memberSkillDirectories` 获取，菜单用 `scanSkillDirectories` 读取同一批目录。群聊传入 `publicStateRoot` 隔离私人资料。

- 只有声明式页面的插件也能用 `view` 激活。模型源 `status` 和 `usageKey` 只读本地状态，隔离进程经独立 RPC 调用。

- `kit/surface-submit.ts#submitExclusive` 在独占内确认空白后写正文。清空、逐段粘贴和提交仅在宿主明确拒绝入队且画面版本推进时复核该步。已确认草稿消失或改变优先于重绘等待。`writeComplete: false` 立即停止。旧插件的非独占调用保留原契约。

- `PluginHost.error` 和 `AgentHost.error` 的第四个参数可提供用于文案插值的字符串和数字。隔离插件只可为自己的错码提供参数。诊断消息和参数中的凭据会在宿主侧脱敏。
- 进程组控制传入以 detached 启动的直属 ChildProcess。组长回收后只允许观察组是否消失。runProcess 收到显式中止时立即强停仍持有的组，超时和输出超限先发 TERM，宽限期结束后重新检查组长。

- `AgentTerminals.loopbackPorts` 接收与 `inspect` 相同的启动记录，只有唯一匹配时才返回该进程的 PID 和 127.0.0.1 监听端口。读取不完整时返回 `undefined`。

- `AgentBackend.sessionMcp` 只读指定会话已有连接。返回空数组表示读到了空清单，离线或缺少读数时返回 `undefined`。宿主只传会话、项目、档案和原生会话的标识，返回给客户端的字段限名称、状态、启用标记和工具数。
- 发布态类型与面向插件仓库 Agent 的说明由 `scripts/gen-plugin-api-released.ts` 同源生成。

## 排障

- 宿主构建时打包 SDK，`riffet plugin init` 使用本机归档。检查独立安装时运行 `pnpm check:plugin-sdk`，确认项目移走后依然能解析本地开发依赖。
- 跨仓联调先在主仓运行 `pnpm build:plugin-sdk`。构建选项 `--sdk` 只解析构建产物的公开入口，不改插件项目依赖或类型检查配置。

- `kit/surface-trace.ts#replaySurfaceTrace` 的 `matched` 为假且差异为空时，检查目标帧和读屏断言。动作与结果标签只作说明。

- `pnpm gen:plugin-api:check` 失败：确认是否为预期公开面变化，若是则运行 `pnpm gen:plugin-api` 并审查 `packages/plugin-api/released/` 差异。
- `pnpm check:plugins` 失败：核对插件边界或清单引用是否引用了未导出符号。
