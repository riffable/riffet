# Threat model

> Chinese version: [SECURITY.md](./SECURITY.md)

This document explains Riffet's trust boundaries, current protections, and known gaps. It describes the **current implementation**, not a target state; unimplemented capabilities are listed explicitly under Known gaps.

## Deployment modes

- **Local mode (default)**: The server listens only on `127.0.0.1`, accessed by a browser and the macOS app on the same machine. Since the local user can already read project files and run commands, the server does not expand their privileges.
- **Network mode**: Explicit `--host 0.0.0.0` with authentication enabled. The server can be any Mac or Linux host; browsers, the Mac app, and phones obtain a device token via pairing over the same LAN, VPN, or Tailscale.
- **Reverse proxy / Tailscale**: Browser encryption relies on TLS and network isolation provided by the user. Native apps (iPhone, Android) connect over TLS on the same port using a self-signed P-256 server certificate pinned by the fingerprint recorded during pairing.

## Assets and privileges

| Asset | Location | Capability if obtained |
| --- | --- | --- |
| Access token | `<stateDir>/access-token`, mode `0600` | Login credential for local browsers; equivalent to the local user's API permissions |
| Device token | Issued on pairing; stored in Keychain / platform secure storage on clients | **Currently identical** to the access token: read/write sessions, open terminals, register folders, change settings |
| Model source keys | Server settings file, mode `0600` | Call model gateways under that account |
| Session transcripts, files, terminals | Data directory and project directories | Read project contents and execute commands |
| CLI sign-in state | Each CLI's own config | Invoke the corresponding agent as the local user |

**Key takeaway: pairing a new device grants that device the local user's agent permissions.** There is currently no read-only or chat-only pairing level.

## Trust boundaries

1. **Local loopback**: Treated as trusted. Tokenless mode is permitted only when bound to loopback addresses.
2. **LAN**: Untrusted network. Requests require an access token or device token; pairing codes are single-use and short-lived; login and pairing endpoints enforce request body limits and rate limits. iPhone and Android traffic uses TLS with fingerprint verification of the server; browsers, the Mac app, and preview WebViews may still connect over plaintext HTTP.
3. **Paired devices**: Trusted devices, **not** restricted devices. Any client holding a device token can invoke all APIs, including terminal WebSockets.
4. **Browser pages**: Same-origin scripts are trusted; cross-site requests are blocked with CSRF tokens, `Origin` validation, and `SameSite` cookies.
5. **Visual previews**: Run inside an opaque-origin `iframe` with `sandbox allow-scripts`, no Riffet API, no credentials, and `connect-src 'none'`. The preview runtime uses only inline scripts; artifact content referencing remote scripts, stylesheets, or fonts remains restricted by a CSP allowlist (`unpkg`, `jsDelivr`, and similar).
6. **CLI child processes**: Run as the local user and inherit the terminal environment; Riffet neither escalates privileges nor sandboxes their file access.
7. **Reading files and folders outside projects**: Allowed by default when listening on loopback; disabled by default when listening on LAN or behind a proxy. When enabled, access is read-only by realpath and directories are listed one level at a time. Within the workbench data directory, only designated agent artifacts and member memories and files bound to the current project are permitted. Member exceptions are not exposed over server links. Common credential directories, CLI auth files, and private keys remain protected.
8. **Linked servers** (see [SERVER-LINKS.en.md](SERVER-LINKS.en.md) §8): Links are established by pairing, carrying mutual-fingerprint-verified TLS 1.3 inside the tunnel, with inbound access authorized independently by each server. Allowing a peer to operate this server grants your local user permissions to that peer and all clients paired with it; peers cannot touch link management, pairing, tokens, or device revocation, routes without a declared link policy are denied by default, and either side can disconnect unilaterally.
9. **Webhook senders** (see [WEBHOOKS.md](WEBHOOKS.md)): Unauthenticated by user login; enter `POST /api/hooks/:id` via a per-endpoint HMAC signature or Bearer token, can only start a background run for the delegation receiving that endpoint, and pass the payload as data into the run brief. Signatures are verified on the raw request body with rate limits and body size caps, and the endpoint is denied over server links. Delivered payloads may contain prompt injection; see Known gap 6.

## Existing protections

- All non-public APIs enforce unified authentication; auth checks run against the **matched route**, so percent-encoded paths and absolute-form request targets cannot bypass them.
- Device tokens can be revoked; revocation closes that device's active stream connections.
- A single port demultiplexes TLS and plaintext HTTP by inspecting the first byte of each connection (`acceptTlsOnSamePort` in `access/tls.ts`), requesting—but not requiring—a client certificate on TLS. iPhone and Android pin the server certificate using the QR fingerprint and present a device-generated P-256 certificate (Android Keystore, backed by StrongBox when available; iPhone Secure Enclave, falling back to Keychain on simulators). For devices paired over TLS, the token is valid only on TLS connections presenting the certificate used during pairing (`DEVICE_CERTIFICATE_REQUIRED` in `auth.ts`); earlier paired devices bind once via `PUT /api/devices/me/certificate` and cannot swap certificates afterward.
- Security audit log: Events including pairing, revocation, certificate binding, failed logins, link changes, setting changes, denied access, opening terminals, remote execution, revealing stored secrets, and webhook changes are appended to `<stateDir>/security-audit.jsonl` (mode `0600`, bounded entry count, `access/audit.ts`), read via `GET /api/security/events`, and shown under **Security log** in **Settings › Devices**. Records contain no session content.
- Every API route is registered with its required capability (`read`, `chat`, `exec`, `admin`) in `access/capabilities.ts`. Browsers on unencrypted non-loopback connections receive only `read`; `chat` requires the owner to enable it in **Settings › Devices**. Encryption checks trust only TLS, loopback peers (including a local HTTPS front door), Tailscale addresses, and `--trust-network` CIDRs—never self-reported forwarding headers from other sources.
- Pairing codes are single-use and short-lived; pairing request bodies are capped at 4 KB; rate-limit tables evict the oldest entries when full.
- Out-of-project file reads follow the listener address: enabled by default on loopback, disabled on LAN or proxied access; credential and private key paths are always denied.
- Settings files, access tokens, and cookie keys are written with mode `0600`; integration secret endpoints return only whether a secret is set.
- Visual previews use opaque-origin sandboxing and strict CSP without injecting Riffet APIs.
- Share artifacts are generated server-side; publishers receive only the rendered artifact and status, never local file paths.
- Outbound redaction: Message bodies on share pages, as well as thoughts, commentary, tool titles and outputs, replies, and errors in IM cards, pass through a single redaction function (`settings/outbound-redaction.ts`) before leaving the server, replacing matched credentials with `[REDACTED:<type>]`. It matches known prefix formats (GitHub, OpenAI/Anthropic, AWS, Slack, Google keys, JWTs, PEM private key blocks, Bearer tokens, and URL userinfo or token query params) and assignments whose names contain `secret`, `token`, `password`, `api_key`, and similar identifiers, without entropy guessing—so every redaction has a clear reason, while featureless credentials can be missed. Whenever redaction hits on an outbound send, the server logs one line `[outbound-redaction] channel=… session=… count=… kinds=…` without logging original values; for IM, this logs once at turn end.

## Known gaps

1. **Some connections remain plaintext**: Mac app connections to the server, preview WebViews on desktop and mobile (carrying only a 12-hour token scoped to one directory), browsers without HTTPS, and legacy app versions connect over plaintext HTTP, allowing attackers on the same network to sniff tokens and session contents. Browsers over non-loopback plaintext HTTP default to `read` only (`chat` requires enabling in **Settings › Devices**; `exec` and `admin` are denied). TLS-paired iPhone and Android device tokens are bound to their device certificates and cannot be used standalone if intercepted, whereas tokens on plaintext connections can be replayed to impersonate that device. Deployment guidance: use the Mac app and browsers only over loopback, Tailscale, an SSH tunnel, or an HTTPS reverse proxy; do not bind `0.0.0.0` on untrusted Wi-Fi. With linked servers, sniffing an entry server's token affects every peer that allows inbound access from it; opening a peer's Web UI from a browser on the entry host tunnels over the encrypted link (`TRANSPORT-SECURITY.md` §3), while connecting directly to a peer from another machine remains plaintext. Remaining work and phases are tracked in [TRANSPORT-SECURITY.md](TRANSPORT-SECURITY.md) §12.
2. **No per-device permission tiers**: All device tokens carry full permissions (`grantsFor` in `access/grants.ts` returns all capabilities for paired devices). The capability table restricts only plaintext browsers and linked servers. Planned per-device scoping is described in [TRANSPORT-SECURITY.md](TRANSPORT-SECURITY.md) §6 and is not yet implemented.
3. **Model source keys are not in the system keychain**: Keys currently reside in mode-`0600` files and can be read by other processes under the same user, backups, or accidental copies. The planned Keychain / libsecret reference model is not yet implemented, and `riffet doctor` does not flag this.
4. **Audit log does not cover session content or shell commands**: The security audit log records opening terminals and remote execution via `/api/remote/exec` (including the command), but commands run by agents inside sessions and keystrokes typed into terminals are not recorded. The audit log is not tamper-evident—any process able to write to the data directory can modify it—and `server.log` is for diagnostics only.
5. **Local user is root-equivalent for Riffet**: Processes able to read the data directory or project files do not need to bypass Riffet; the server does not defend against an attacker who already holds local user privileges.
6. **Agent prompt injection**: Session contents, repository files, and tool outputs enter the agent's context. Riffet does not guarantee preventing a model from being induced by content to run commands; permission modes (`allowlist`, approval cards) remain the primary control point.
7. **Third-party CLI security boundaries**: Sign-in state, network access, and command execution within Cursor, Codex, Claude Code, DSH, Droid, and TRAE are governed by their own implementations.

## Deployment recommendations

- Keep the default loopback listener when possible; prefer encrypted overlay networks such as Tailscale for phone access.
- Pair only devices you control, and revoke device tokens in Settings when a device is retired.
- Do not sync the data directory to cloud drives; it holds model keys and access tokens.
- Run Riffet under a dedicated OS user account on shared machines.
- Report security issues privately per [SECURITY.md](../SECURITY.md); never post tokens or session content in public issues.
