# Riffet SSH 2.0 与 Link 隧道系统升级方案

日期：2026-12-30。状态：并行落地中（Track 1–4）。前置文档见 [SERVER-LINKS.md](SERVER-LINKS.md)、[REMOTE-EXEC.md](REMOTE-EXEC.md)、[TRANSPORT-SECURITY.md](TRANSPORT-SECURITY.md)。

## 1. 体验不倒退硬门禁

1. **操作步数不增加**：配对、`riffet ssh <alias>` 与日常命令执行绝不引入强制弹窗或额外确认步骤。
2. **延迟与吞吐不劣化**：交互按键 0ms 直发不攒批；仅做定长分桶填充（Padding），不损跟手度。
3. **零开发工作流破坏**：不限制目标机上的 `git`、`ssh`、`docker`、`xcodebuild`、环境变量与代理，仅精准隔离 Riffet 自身 `<stateDir>` 密钥文件。
4. **新旧版本平滑兼容**：所有新能力通过 `ProtocolFeature` 协商，既有 `inbound: true` 链接自动映射为 `inboundLevel: 'full'`，无需重配对。
5. **网络受限自动回退**：UDP 被拦截自动回退 TCP/WS；旧节点不支持持久化 shell 时自动回退 `/api/remote/shell`。

## 2. 四条并行轨道

### Track 1：安全止血与入站能力分级
- **Loopback 防自环与边界加固**（`apps/server/src/links/loopback-guard.ts`）：`openLoopback` 补齐 `compatible()` 与 `exec` 能力校验，硬性拒绝连接目标机 Riffet 自身监听端口及显式黑名单敏感端口；正常开发端口默认放行。
- **接收端入站能力分级**（`apps/server/src/access/grants.ts`、`apps/server/src/app.ts`、`apps/server/src/links/store.ts`、`service.ts`）：`LinkInboundLevel = 'off' | 'read' | 'chat' | 'full'`，接入 `capabilities.ts` 在接收端真实拦截越权请求（始终禁止 `admin`）。
- **心跳抖动（Jitter）**：HTTP/2 隧道保活引入随机抖动，消除固定周期 PING 指纹。

### Track 2：`riffet ssh 2.0` 体验跃迁
- **持久化可恢复交互终端**（`apps/server/src/links/remote-shell-sessions.ts`、`apps/server/src/routes/remote-ssh.ts`）：host-scoped 复用 `riffet-mux serve`（无 `projectId` 绑定），提供 `POST/GET/DELETE /api/remote/shells` 与 `GET /api/remote/shells/:id/ws`，断网不杀进程、重连自动 seed 重放、支持 `Ctrl-]` detach 与跨端接管。
- **CLI 生态补齐**（`apps/server/src/cli/{main,ssh,remote-transfer,remote-forward}.ts`）：
  - `riffet ssh` 启用 `enablePositionalOptions().passThroughOptions()`，远程命令免 `--`；
  - 支持 `-L [bind:]localPort:remotePort` 本地端口转发与 `-D [bind:]socksPort` SOCKS5 代理；
  - 新增 `riffet cp <src> <dst>`（流式 zstd）与 `riffet sync <src> <dst>`（2-RTT `tar+zstd` 增量同步）；
  - 支持 `--attach [id]`、`--detach`、`--ephemeral`、`--list-shells`、无延迟按键分桶填充（`shell-padding.ts`）。

### Track 3：Rust 认证前隐蔽网关（`crates/riffet-gate`）
- **Noise_IKpsk2 加密与身份隐蔽**（`crates/riffet-gate/src/noise.rs`）：复用仓内已有 Curve25519 + ChaCha20-Poly1305 + BLAKE2s 原语，由配对 32B 秘密派生长期抗量子 PSK，握手阶段全程加密双方静态公钥与身份，带单调时间戳防重放。
- **UDP 静默丢弃（Silent Drop）**（`crates/riffet-gate/src/udp.rs`）：未认证数据包零响应直接丢弃，对主动扫描器完全不可见。
- **443/TCP 拟态回退（`--stealth-fallback`）**（`crates/riffet-gate/src/stealth.rs`）：命中基于时间窗 HMAC 的隐藏敲门头时切入隧道，否则原样透明转发到普通上游 HTTP/静态站。
- **零公网端口盲中转**（`crates/riffet-gate/src/relay.rs`）：两端纯出站对接，中转仅拼接密文、零私钥、零明文。
- **Node 透明适配**（`apps/server/src/links/transport-gate.ts`、`scripts/build-gate.mjs`）：按能力协商透明接入，不可用时自动降级。

### Track 4：密钥保护、轮换与精准隔离
- **密钥轮换与去指纹化**（`apps/server/src/links/identity-rotation.ts`、`identity.ts`）：支持旧钥签新钥的签名轮换声明与验签；去掉自签名证书中的可读机器名 CN 与固定模板特征。
- **极窄 `<stateDir>` 执行保护**（`apps/server/src/links/exec-sandbox.ts`）：仅保护 Riffet 私钥/凭据文件不被远端命令意外或恶意读取，绝不触碰用户开发工具链。
