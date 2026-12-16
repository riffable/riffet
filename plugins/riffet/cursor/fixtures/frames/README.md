# Cursor 终端帧

`2026.10.01-e373342/after-summarize` 来自 mux。保留长摘要的末几行边框、空行和输入框样式，替换摘要正文、模型和路径。用于验证被裁切的摘要框不会阻止下一次发送。

## Steer

实录来自隔离 tmux、网关提供商 HTTP/1 和 Cursor CLI `2026.12.02-5c6ebdc`。去掉了无关转录，保留行位置、边框、SGR、光标和与动作有关的样本。样本是 `detached` 采集，连续流 revision 未记录。

| 夹具 | 覆盖 |
|---|---|
| `transitions/long-tool` | 空主输入框、自己的多行显示草稿、提交后唯一且完整的托盘项、提升后托盘清空 |
| `transitions/occupied-tray` | 旧项在前、主输入框有草稿、编辑提示、两条托盘项和顺序 |
| `interrupt` | 项上有 `steering`，底部为 `enter interrupt and send` |
| `send-now` | steering 关闭时的 `enter send now` |
| `transitions/editing` | `↑` 进入编辑，`›` 标记焦点，编辑框的续行没有右边框 |
| `transitions/turn-ended` | 文本回合末尾，第二帧仍提示 `enter steer`，实际旧流已经结束，下一帧来自新的普通请求 |
| `transitions/steer-clear-busy` | 运行工具时粘贴一行，单个 `Ctrl+U` 恢复空主输入框 |
| `transitions/steer-clear-wrapped` | 双行草稿的两个独立 `Ctrl+U`。第一键后只有精确前缀，第二键后为空 |
| `transitions/steer-withdraw`、`transitions/steer-withdraw-wrapped` | 确认停止后的单个未提升项，Esc 后托盘消失，主输入框仍为空 |
| `transitions/steer-promoted-noop` | 停止后 `steering` 项仍提示 `esc cancel`，按 Esc 后保持原样。这条录制不登记为可走边 |
| `transitions/steer-edit-empty` | ↑ 打开编辑器，`Ctrl+U` 清空内容，编辑器 Enter 保存空行，托盘仍在 |
| `transitions/steer-idle-send`、`transitions/steer-idle-send-now` | 空闲时分别显示 `enter steer` 与 `enter send now`，Enter 后开新请求。这两条录制不登记为可走边 |

回放测试还从实录派生截断、未知动作、危险动作新帧、复制模式和审批样本。它们验证失败时的按键数，实录中没有把这些派生帧当作新捕获。

录制入口见 [STEER](../../../../../docs/STEER.md#2026-12-08-cursor-原生-steer-分期裁定)。
