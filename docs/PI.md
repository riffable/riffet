# Pi 原生终端

一个受管会话只运行一个 Pi 交互进程。Riffet 在项目目录的 tmux pane 里启动 Pi，终端视图显示这个 pane，聊天视图通过加载到同一进程中的扩展收发消息。兼容基线为 Pi 1.4.0，当前验证到 1.7.0。旧版适配器通过子进程的标准输入和输出驱动 `pi --mode rpc`。现在标准输入和输出都属于 TUI，控制命令和事件改走回环 TCP 连接。原生会话 ID、Pi 的 JSONL 历史和 Riffet 已保存的消息关联继续使用。

## 启动和接管

| 时机 | 行为 |
| --- | --- |
| 检测 CLI | 对 profile 选定的 executable 执行 `--version`、`--help`，检查扩展和会话参数。帮助列出 `--tui-mode regular` 时传入该模式，其他兼容版本使用 Pi 默认的交互界面。 |
| 打开终端或首次发送 | `PiRuntime` 分配稳定的 Pi ID。新会话先创建含 Pi 原生 header 的 JSONL，再保存 ID。新建和恢复均传入核对过 ID、项目目录和根目录的 `--session <file>`。已绑定的历史若找不到，打开失败并保留原绑定。终端创建后即可打开，包括 Pi 正在询问项目信任时。 |
| 建立连接 | `PiTerminalBinding` 通过 `launchPty` 加载 `-e bridge-extension.mjs`。扩展从私有端点文件读取本次服务的端口。每次启动单独生成 token，经 `secretEnv` 注入。双方用随机挑战和 HMAC 验证身份，随后在 socket 上传输按行分隔的 JSON。 |
| Riffet 停服 | `close` 释放监听器、连接和定时器。停服先停止接单、取消等待握手或读状态的工作，再等待调度器退出。已写发送围栏的 Run 按原生回执恢复。正常安装的服务器保留 tmux pane。扩展等待服务再次上线，期间仍可在终端使用 Pi。临时实例的进程清理规则见性能规范。 |
| 服务重启或 Bridge 断线 | 已有订阅在断线后重连。服务重启时，未完成的 Run 会重新订阅；空闲会话在下次观察或打开时接管。接管前核对会话、项目、终端类型和启动标记。认证后读取 `get_state`，核对原生会话 ID，再按序应用晚于快照的事件。当前工作、模型、终端提示和可核对的回执一并恢复。 |
| 关闭终端、归档、删除或 Pi 自行退出 | 停止对应的受管终端或处理它的退出，清理观察者和启动凭据。下一次显式打开或发送时，使用原生 ID 恢复已有记录。 |
| 空闲 | Pi 后端没有单独的空闲退出计时。全局进程回收按运行状态、未答提示、终端查看者、会话订阅及最近使用时间决定是否保留。 |

服务端 `scripts/build.ts` 将扩展复制到发布目录，与服务端入口一起分发。Pi 使用自己的扩展加载器及其提供的模块解析环境执行该文件。Riffet 的 Node 服务无需安装 Pi SDK。详见[进程回收规则](guide/performance.md)。

## 输入、归属与结束

聊天发送通过 `get_entry_boundary` 读取当前 leaf，无需把整份历史和图片传过 socket。Riffet 将终端 ID、epoch、模型和边界与 Run 一起持久化，再写入带 `commandId` 的 Bridge 命令。扩展通过 Pi 的 `sendUserMessage` 发送，扩展给本次提交生成一次性标识，在 Pi 开始处理该条输入时还原原文和附件。即使上一轮的结束钩子仍在运行、Pi 延后处理这条消息，也能把它关联到原命令。附件中的可内联图片交给 Pi 的图片输入，其他附件作为文件路径传入。

同一终端也可以直接打字。Pi 的普通消息事件只有原生身份。扩展在受管输入的异步调用范围内核对 Pi 实际追加的 user entry，将 `commandId` 和 entry ID 记入原生 `riffet-native-input` 自定义记录，并发回执。终端里输入相同文本也有自己的 entry。仅凭文本、到达顺序或时间相近都无法关联到 Riffet Run。服务断线后使用已持久化的关联恢复。仍缺回执的命令按 ID 查询 `get_receipts`。归属不明的投递保持未确认，避免重复发送。旧 RPC 会话已确认的 Run 保留原关联。异步输入钩子或鉴权可持续超过 30 秒。等待超时只结束当次等待，Pi 进程内保留提交身份，`/reload` 可继续处理。第三方输入钩子若消费消息后始终没有返回可核实的结果，可用聊天中的停止操作撤销对应的待处理提交。Pi 在退出输入钩子时仍可能写下本地取消记录，该记录不作为受管发送回执，也不会产生模型请求。

聊天视图根据 `message_update` 展示流式内容。Pi 会话文件中的最终 entry 提供稳定消息 ID，`/tree` 切换分支时使用 Pi 报告的 leaf，切回根节点也会刷新时间线。Pi 仍在运行时，重连可读回它的当前分支；单纯从存档导出只能看到文件记录的分支。工具步骤的 `turn_end` 与整体工作结束分开处理。收到 `agent_settled` 后先同步最后的记录，再按原生结束原因完成、取消或标记失败。如果 Bridge 断开后 pane 退出，先读取最终 assistant entry 的结局，仍未结束的回合才记为中断。终端中的 Esc 由 Pi 处理。Riffet 发出的停止请求在写入前核对目标，在 Pi 进程内再核对当前工作，避免停止已接替的回合。

## 终端操作与多端

- 后端声明 `supportsTerminal: true` 和 `interactionTransport: 'terminal'`。扩展通过 `ui_prompt_start` / `ui_prompt_end` 报告标准弹窗；启动时的项目信任请求也由 Pi 决定。Riffet 暴露 `attention`，回答直接送入真实终端，沿用 Pi 的选项、超时和取消行为。
- Web 和 Mac 使用现有终端抽屉。Android 和 iPhone 在等待操作时提供终端入口。会话入口只打开该会话自己的终端；尚无绑定时可重新打开 Agent。已注册的扩展斜杠命令在终端执行。Pi 公开的消息发送接口没有提供这类命令的完成通知，聊天中提交会收到终端操作提示。Mac：W，会话内原生终端。
- Pi 报告的模型、思考档位和会话名同步到 Riffet。聊天界面选择模型时，后端等待 Pi 可以切换；首次打开 pane 时将已选 provider、模型和思考档位传给 CLI。聊天提交在输入和供应商请求阶段复核原选择；若有人在准备期间切换模型，终止该次提交。终端内发送和 Riffet 队列可以共用该进程，Riffet 的 steer 能力保持关闭。
- 受管终端绑定一个原生会话。新建、切换会话和 fork 经 Riffet 的会话入口执行。外部终端的历史发现、导入和交接另有[终端会话规则](TERMINAL-SESSIONS.md)。
- 多服务器：会话、运行和终端属于该会话所在服务器。Pi、tmux、profile、端点文件和凭据都在该服务器本机。客户端沿用按会话服务器选路的终端和会话接口，旧客户端沿用 `pi-agent` 特性协商。

## 模型、配置与只读访问

默认 profile 使用 PATH 上的 `pi` 及其 agent 配置目录。可用可信 profile 的 executable、`PI_CLI` 或 `PI_CODING_AGENT_DIR` 指定安装或配置位置。会话目录覆盖值 `PI_CODING_AGENT_SESSION_DIR` 参与启动配置核对。Pi 所需的提供商凭据通过 `secretEnv` 交给目标 pane。tmux 冷启动配置使用剥离这些凭据的环境。模型选择沿用 `provider/modelId[effort=high]`。Riffet 的自定义 provider 支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 和 Google Gemini。启动时生成扩展，用 `registerProvider` 注册到 profile 独立的命名空间。API Key 只经进程环境传入。变更启动配置后，下一次发送在安全的空闲点重新启动同一个原生会话。

| 操作 | 数据或进程 |
| --- | --- |
| 模型和命令目录 | 活跃连接可报告已加载的模型。冷态读取 Pi 配置、缓存、skills、模板或已配置 provider 的模型目录。 |
| 聊天历史、分享、会话引用、搜索、用量回填 | 从 Pi 的 JSONL 文件和已保存的 Run 关联投影。文件不存在时按该接口的历史缺失规则返回。 |
| 历史订阅 | 可观察和接回已存在的受管终端。单纯阅读历史不会创建终端。 |
| 侧边讨论 | `streamPiDiscussion` 在临时目录运行独立的 `pi --print --mode json --no-session`，禁用工具及 MCP，结束后删除临时目录。 |
| 安装检查与进程探测 | 仅读 CLI 版本、帮助或进程信息。 |

原生历史保留工具调用、结果、模型用量与分支。统计按 entry 去重，读到的累积 token 与当前上下文占用分别记录。提供商目录请求仅跟随同源重定向；自定义 provider 的输出上限同时受模型目录、上下文窗口和输出预算约束。

读取已保存的 JSONL 时逐行解析完整记录。运行时恢复只保留消息身份、用量、用户输入和回合状态。阅读分享保留正文以及划分最终回答所需的工具标记。分叉先定位活动分支，再复制选中的原生记录，按实际复制量限制磁盘写入。重放分支保留受预算约束的记录。

## 客户端协商与兼容性

`pi-agent` 使用协议版本 3 的特性协商。后端目录、bootstrap、会话响应、v3 同步、编排、搜索和统计共用该能力判断。搜索和统计在分页前过滤。旧客户端看不到 Pi 默认后端、profile 或引用它的辅助模型，保存其他设置时保留这些原值。

### 自定义 provider

- 通过 HTTP 设置接口保存四种协议的 provider 后，下一条消息切换生效，原生会话 identity 保持，Key 不回显、不写入生成的扩展，原 pi 配置不变。
- 多端模型目录在协议、地址或 Key 变化后失效，已发出的旧探测结果不能覆盖当前选择。
- 网关模型目录优先使用 Bearer 认证，仅在 401 后用同一 Key、同一服务重试原生 Anthropic 的 x-api-key；跨域跳转不触发凭证回退。
- 目录没有声明某模型的 reasoning ladder 时，缺省目录可补 off/low/medium/high 四档；目录已有声明时以声明为准，不为未知模型补能力。provider 使用 pi 官方 `compat.forceAdaptiveThinking` 将档位传成 `output_config.effort`，同一会话切换档位通过 Bridge 生效并保持原生 ID。
- 生成 registerProvider 定义时，maxTokens 同时受目录声明的输出上限、现有输出预算和上下文窗口约束，避免超出服务端上限而收到 400。
- 目录请求显式处理重定向：只跟随同 origin 地址、最多 5 次，沿用同一超时信号并取消跳转或失败响应的 body。默认 fetch 会在跨 origin 跳转时保留 x-goog-api-key 等自定义认证头，仅检查最终 response.url 无法保护已转发的凭证。

### Web 订阅

浏览器 `EventSource` 不能携带 `X-Riffet-Features`，会话 SSE 路由曾被兼容门控返回 404，表现为页面空白。Web 现在使用统一 `CLIENT_FEATURES` 常量，在订阅 URL 显式声明 `features=quick-chat,pi-agent`。服务端仅在已通过鉴权的两个 GET SSE 路由、且没有 features header 时接受该 query 声明；普通 API 和 header 优先级保持原契约。首条已接受的提交回执沿用现有 seed 和 `withLocalOutbox` 放在时间线中，原生 `user:<commandId>` 到达后合并；后续排队仍在 composer dock，失败首条保留错误。


### HTTP 超时与重试排查

Pi 的 provider 请求由 Pi 进程管理。`httpIdleTimeoutMs` 度量连续两个数据块之间的空闲时间。旧版 1.4.0 的 RPC 验证中，默认值为 300000 ms。undici 的 `terminated` 可能由超时、上游或代理断开产生，原生记录有时只保存外层消息。排查时需要底层 cause 或上一个 SSE 数据块的到达时间。

## 验证环境与边界

在隔离目录中，以 Pi 1.7.0、tmux 3.6b 和本地流式模型服务验证了启动信任、终端内外发送与停止、模型与思考档位、改名、扩展提问、重启接管和 Pi `/reload`。通过 Riffet HTTP 发起的 Run 可以在停服期间完成，重启后根据原生记录结算。关闭终端后验证了分享、会话引用、用量、模型目录以及独立侧边讨论。另用 Pi 1.4.0 验证了发送、停止与重连。

扩展可自行消费输入、启动另一轮工作或绘制自定义界面。只有能关联到原生 user entry 的输入才有受管 Run 回执。Pi 发出的标准等待事件能触发客户端引导；只绘制界面且没有发出等待事件的扩展，需要用户主动打开终端。模型供应商的线上鉴权及流量限制取决于 profile 的实际配置。

## 实现入口

- `index.ts` 声明能力、生命周期及只读入口。`models.ts` 探测 CLI、读取目录。`provider.ts` 生成 provider 和 Riffet MCP 扩展。
- `binding.ts` 核对并观察 tmux 终端。`bridge.ts` 管理私有端点、启动凭据和连接。`bridge-extension.mjs` 运行在 Pi 进程内。`transport.ts` 提供 JSONL 请求、背压和超时处理。
- `runtime.ts` 负责打开、发送、配置、停止和接管，`runtime-events.ts` 将扩展事件映射到运行状态。`runtime-reconcile.ts` 核对输入回执。`history.ts`、`transcript.ts`、`projection.ts` 读取和投影原生历史，`metering.ts` 记录运行用量。
