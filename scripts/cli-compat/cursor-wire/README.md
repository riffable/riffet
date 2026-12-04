# cursor-wire

检查 Cursor CLI 私有线协议的开发工具。`scripts/cli-compat/mock-llm/` 里的离线 mock 按这套协议实现，CLI 升级后协议可能已变。

## 何时用

- Cursor CLI 升级后，确认 mock 是否还要改。
- mock 下 CLI 行为异常，对照真实服务器的消息排查。

## 流程

```bash
# 1. 代理接在 CLI 和真实服务器之间；控制面和 agent 面可共用一个代理
pnpm cli:compat cursor-wire record --listen 47101 --upstream <服务器 URL> --out /tmp/new.jsonl
#    CLI 指向代理：--endpoint http://127.0.0.1:47101 --agent-endpoint http://127.0.0.1:47101
#    环境：CURSOR_CONFIG_DIR / CURSOR_DATA_DIR 用临时目录，AGENT_CLI_CREDENTIAL_STORE=memory，
#    cli-config.json 里 network.useHttp1ForAgent 为 true；跑一个带工具调用的会话，再 Ctrl-C 停代理

# 2. 提取无数据的形状
pnpm cli:compat cursor-wire shape /tmp/new.jsonl --out /tmp/new.shape.json

# 3. 与基线比较；字段或消息种类有增删时退出码为 1
pnpm cli:compat cursor-wire diff scripts/cli-compat/cursor-wire/baseline.shape.json /tmp/new.shape.json
```

有差异时再看具体消息：

```bash
pnpm cli:compat cursor-wire decode /tmp/new.jsonl [--shapes] [--rid <x-request-id>] [--control]
```

`decode` 按时间交错输出客户端（`C>`）和服务端（`S<`）消息，每条是字段树。`--control` 追加控制面的一元请求。没有 `t0` 的旧录制（原型格式）按交换序号排序，交错顺序只是近似。

## 形状文件

只含字段编号、消息种类（顶层字段编号集合）、各 RPC 路径、HTTP 状态和 CLI 版本号。同一种类的多条消息取字段并集。JSON 体只取顶层键名。消息数量和顺序写进文件，但 `diff` 只报告顺序变化，不据此失败。基线 `baseline.shape.json` 来自 CLI 2026.12.02 的一次真实会话。

## 脱敏

- 请求和响应头里名称含 authorization、cookie、api-key、token、secret、session 等的值写成 `<redacted>`。
- `/auth/*` 的请求体和响应体不记录；URL 查询串不记录。
- 代理不打印任何头或正文。
- 上游地址只来自 `--upstream`，不写死主机名。
- 录制文件含会话内容、提示词和账号数据，不要提交，用完删除。形状文件不含这些，可以提交。
