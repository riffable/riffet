# Server links

> 中文版：[SERVER-LINKS.zh-CN.md](./SERVER-LINKS.zh-CN.md)

Date: 2026-11-19. Status: L1 (linking and forwarding, including local loopback peer web forwarding `link-web-v1`), L2 (Web merged lists), and L4 native clients (Android, iOS, and macOS declare `server-links-v1`) are implemented; L3 (browser and Mac app authorization, proxied push notifications) is not yet implemented.

Once two Riffet servers (for example, a Mac and a devbox) are linked, opening either server's Web workbench shows sessions from both without switching servers, and lets you start new sessions on either machine. The Mac app, iPhone, and Android see all of them when connected to either server.

This document lays out the design options and trade-offs and marks what belongs in the first release. Each phase is built only when a real use case exists, without violating the single-node principle ([architecture.md](guide/architecture.md) P6), and accounting for long-term maintenance cost.

## 1. Goals and boundaries

**Goals**

- One workbench: the sidebar merges sessions from all linked servers; when starting a new session, you choose which server runs it.
- Symmetric: either server can act as the entry server, and once linked both directions are available (each direction authorized independently; see §8).
- Sessions stay running on their host server; if the entry server goes down, local use of the peer is unaffected.
- Peer settings are changed in the peer's own Web UI rather than building a second remote settings UI locally (§10 "Managing peers").
- New features are classified and adapted according to the [Multi-server guide](guide/multi-server.md).

**Non-goals**

- Clustering, shared databases, leader election, or consensus protocols. Each server remains an independent single node; a link is just a connection between two servers.
- Automatic mesh networking or NAT traversal (§9 recommends existing solutions).
- Session migration across servers in v1 (§13 future capabilities).

## 2. Terminology

| Term | Meaning |
| --- | --- |
| Link | A long-lived trust relationship established between two servers via pairing, plus the tunnel carrying it. Shown in the UI as **Server links**, and the other server on a link as a **Linked server** ([GLOSSARY.md](GLOSSARY.md)). Do not call this "connect": Mac's **Settings › Connections** refers to which servers the app has saved, which is client-side |
| Entry server | The server the client is currently connected to. It merges lists and forwards requests |
| Host server | The server where a session, project, or terminal actually resides |
| Peer | The server at the other end of a link |
| Initiator / Acceptor | Which side dials the tunnel. Determined solely by network reachability, independent of authorization |

## 3. Model

### Separating connection direction from authorization direction

If a Mac can reach a devbox, and the devbox cannot reach the Mac, the Mac initiates the tunnel. Once established, requests travel both ways over it: the devbox's Web UI can open sessions on the Mac, and the Mac's Web UI can open sessions on the devbox. Each server independently controls whether the peer may operate it; see §8.

### What lives where

| Stays on the host server | Handled by the entry server |
| --- | --- |
| Session journal, CLI, tmux, terminals, attachments | Merged session, terminal, and project lists |
| Projects, files, Git, worktrees | Merged search and ⌘K |
| Agent profiles, model sources, model catalogs, CLI logins, extensions and plugins | Notifications and pushes for pending approvals or completions (§11) |
| In-session sync ([SYNC-V3.md](SYNC-V3.md)) and terminal connections, tunneled directly | Client login, cookies, and device tokens |

The journal must reside on the same machine as the CLI (P4): transcripts, hooks, and the MCP shim all depend on the local filesystem. Therefore the entry server cannot treat a peer as a remote executor and can only forward requests.

### No chaining

Requests arriving over a link return only data local to the host server: a peer's lists exclude sessions it merged from elsewhere, and requests forwarded over a link cannot be forwarded onward to a third server (except for the relay in §9, which forwards ciphertext only). Merging happens only at the entry server.

### Feature ownership

Classify every feature first by who owns it, across four categories. Detailed rules and the new-feature checklist live in the [Multi-server guide](guide/multi-server.md).

| Category | What it is | Handling |
| --- | --- | --- |
| A · Work objects | Things stored on a server that the user looks for while working | Merge in lists with a server badge and route actions to the host server. Anything visible must be searchable, openable, and actionable |
| B · Environment and config | A machine's capabilities and settings | Do not merge. Surface per target server only when used; change settings in that server's own Web UI (§10 "Managing peers") |
| C · Personal preferences and local tools | Belongs to the user personally, independent of any machine | Use only the entry server's local copy |
| D · Entry-provided services | Channels the entry server exposes to clients | Use the entry server's local service, which may act on merged objects |

| Feature | Category | Decision |
| --- | --- | --- |
| Sessions, terminals, projects | A | Merged (§5) |
| Task board | A | Merged; tasks record `dispatchedBy`, and only the dispatching assistant follows up (see "Assistant" below) |
| Automations | A | Merged; select the server at creation time, runs on that server even when the entry server is offline |
| Marks and favorites | A | Stored on the session's host server so every entry point sees the same state; folder favorites store paths and stay per-server |
| Share | A | Generated by the host server using its publishing plugins; if it has none, hide the share entry |
| Side chats | A | Follow their parent session |
| `@session` references | A | v1 references sessions on the same server only; cross-server requires fetching snapshots from peers later |
| Search, ⌘K, assistant `history_search` | A | Entry sends the query concurrently to each server; each searches its own index and visibility scope and returns results tagged with `serverId` for merging. Servers that time out or are offline are noted in the results. Entry caches no copy of peer content |
| Pending counts and alerts | A, D | Counts are merged. In v1 each server pushes only its own sessions to directly paired devices; entry proxying and deduplication land in L3 (§11) |
| Web browser tab unread count | A | Title counts only finished unread sessions visible in **Unread only** within the sidebar's selected scope, defaulting to local sessions plus peer sessions started from this server. See [Session tabs](SESSION_TABS.md#浏览器标签标题) |
| Plugins, extensions, model sources, agents, CLI logins | B | Settings show local only; when a new session selects a peer, agents, models, skills, and tools load from that peer |
| Updates, diagnostics, `riffet doctor` | B | **Settings › Server links** displays the peer's version, online state, and whether an update is available; actions run in the peer's Web UI |
| Assistant | C | Shows the entry server's own assistant only (see below) |
| Quick chat | C | Local only; a peer's quick chats do not enter merged lists |
| Appearance, themes, owner profile | C | Uses the entry server's settings; opening a peer session renders under the entry server's theme |
| Voice input | D | Transcribes on the entry server and sends text to the session's host server |
| IM channels (such as Feishu) | D | v1 dispatches messages to local projects only |
| Devices (phones) | D | v1 is available to local sessions only; letting peer sessions call entry-paired devices comes later |
| Stats | TBD | §13 |

**Plugins split into two layers**. Plugin management is category B and does not show peer plugins. However, plugin extensions attached to work objects follow the object's host server:

| Where a plugin extends | Examples | Provided by |
| --- | --- | --- |
| Object | Plugin-provided agents (Cursor is a plugin), `session-view`, `taskProviders`, `runtimeControl`, commands run inside views | The object's host server. Opening a Cursor session on a devbox parses and renders using the devbox's Cursor plugin, fetching the view bundle over the link |
| Global | `sidebar` views, plugin pages, settings actions, `avatarStyles`, `imChannels` | Local only. Project-related views from local plugins do not appear on peer projects because local plugins cannot read that machine's projects |

As a result, even if Cursor is not installed on your Mac, you can still open a Cursor session running on your devbox; when selecting the Mac on the new session page, Cursor simply will not appear as an option.

### Assistant

Each server runs its own assistant ([ASSISTANT.md](ASSISTANT.md)). Whichever server's Web UI you open, you talk to that server's assistant; assistants are not merged and are not opened across links.

- **Mutually invisible**: Merged lists exclude sessions inside a peer's assistant system project; `session_list` and `history_search` cannot see a peer assistant's conversations either.
- **Knows who it is linked to**: Adds the read-only capability `workbench.servers` listing linked servers, online status, and both direction switches; each turn's model context (ASSISTANT.md §5.1) includes a compact server list.
- **Where it can reach**: Only peers this server is authorized to operate (`outbound`), within link limits. Query tools (`list_projects`, `session_list`, `task_list`, `history_search`, `server_status`) tag results with their server and accept server filters; each tool executes on the server holding the data, which enforces visibility and truncation rules.
- **Dispatching**: `task_create` can target a project on a peer. The task lives in the peer's task board and, when started, opens a session using the peer's agent, model, and sign-in state; `task_submit` and `task_ask` are injected locally by the peer. Plan cards display the server badge. If the same repository exists on both servers, check memory preferences first and ask if unset.
- **Follow-up stays with the dispatcher**: Tasks record `dispatchedBy: {serverId}`. Only the dispatching assistant follows up; the peer's assistant sees the task on the board without supervising it, and its plan cards list only tasks it dispatched itself. Session states and task events that trigger follow-up are pushed over the link to the dispatcher; `task_continue` and `task_rework` travel back over the link to the peer session; delegations can subscribe to tasks on peers.
- **Offline handling**: Dispatching to an offline target server fails immediately and the assistant reports it honestly rather than queuing elsewhere. If the dispatcher goes offline (for example, the Mac sleeps), tasks on the peer keep running and follow-up catches up upon recovery per ASSISTANT.md §7.2. To keep overnight supervision active, assign tasks from an always-online host.
- **Permissions**: Follows the three tiers in ASSISTANT.md §6. Code-modifying tasks emit a plan card first, and `dispatch = 'all'` also constrains cross-server tasks. Settings tools (`setting_set`, `agent_defaults_set`) apply locally only. Audit entries on the peer record `<server name>'s assistant`.
- **Separate memories**: Each assistant maintains its own memory. If needed later, `USER.md` can be synced over the link while memories remain independent.

## 4. Addressing and forwarding

### Identifiers

- Server: `serverId` (`apps/server/src/server-id.ts`, a persisted UUID preserved across restarts).
- Session, project, and terminal IDs are UUIDs and do not collide across servers, so merging adds `serverId` to list entries without rewriting IDs.
- Clients key data by `(serverId, id)`; session routes and deep links include `serverId`. When a route has only an ID, look up its host server in the merged list.

### Server list

`GET /api/servers` → `{servers: ServerInfo[]}`, with the local server first:

```ts
interface ServerInfo {
  id: string;                 // serverId
  name: string;               // Self-reported by peer; display name editable locally
  alias?: string;             // Short alias (unique locally on peer; optionally derived locally)
  note?: string;              // Local single-line note
  platform?: ServerPlatform;  // { os, arch }, reported during handshake
  self?: true;
  online: boolean;
  version?: string; protocol?: ProtocolInfo;
  compatible: boolean;        // Protocol version falls within locally accepted range
  inbound: boolean;           // Peer may operate this server (decided locally)
  outbound: boolean;          // This server may operate the peer (decided by peer, reported at handshake)
  lastConnectedAt?: string;
}
```

`bootstrap` includes the same list for initial render.

### Forwarding

- `/api/servers/<serverId>/<path>` is forwarded verbatim over the tunnel by the entry server to `<path>` under `/api/` on that server—covering HTTP, SSE, WebSockets, and uploads. When `<serverId>` is the local server, it is equivalent to `/api/<path>`, allowing clients to use server-scoped paths uniformly.
- Peers handle forwarded requests with their existing routes instead of maintaining a separate remote API.
- The entry server attaches `x-riffet-link-origin: <deviceId>` to forwarded requests to identify which client on the entry server initiated them for peer auditing (§8). Any client-supplied header with that name is stripped first.
- Forwarded requests do not come from a browser, so peers skip CSRF, `Origin`, and `Host` checks and authenticate via tunnel TLS (§6).
- The entry server forwards the originating client's `x-riffet-features`. The peer uses it to hide sessions and projects the client cannot render (`registerProjectVisibilityHook`, `registerSessionVisibilityHook`), matching direct connections.
- The entry server skips its own `projectId` and `sessionId` existence checks on forwarded routes: those IDs belong to the peer and do not exist in the entry server's store, so checking them locally would reject requests with 404.
- The entry server **does not** serve a peer's Web UI under the entry server's origin. If peer page code ran on the entry server's origin, it could use the entry server's cookies and CSRF tokens to call entry APIs and bypass per-direction authorization. See §10 "Managing peers" for how peer Web UIs are opened.

### Peer identity

Requests arriving over a link carry identity `link:<serverId>` on the peer. When inbound access is disabled locally (`inbound: false`), all requests over that link are rejected—including read-only lists—so the peer sees nothing on this server. When inbound is enabled, permissions match the local user except for endpoints that would weaken local control, which are always denied (`403 LINK_FORBIDDEN`):

- Link management: adding, removing, or changing directions, or generating invites;
- Pairing, access tokens, device tokens, and device revocation;
- `/api/servers/*` (no further forwarding; see §3).

Raw secret values are never returned over a link: APNs keys have no read endpoint, the secret reveal endpoint for model sources and plugins (`/api/settings/secrets/reveal`) is denied over links, and masked tails (`secretHint`) are stripped from read responses. Update and service management endpoints (`/api/update`, `/api/service`) are likewise explicitly denied over links (`deny` in `apps/server/src/links/policy.ts`): peer configuration, updates, and restarts happen in the peer's own Web UI (§10), including updates when versions are incompatible.

Every route must declare its link policy (serve normally, serve local-only slice, or deny) in a route-pattern policy table; undeclared routes are denied by default, as detailed in the [Multi-server guide](guide/multi-server.md) §3.1.

Sessions created over a link record `{kind: 'link', serverId}` in `Session.origin`. The session list uses it to badge peer sessions initiated from this server.

Sign in to the server hosting the conversation to add or remove linked machines under **Skills & tools**. Changes to other tools forwarded over a link preserve existing machine grants. The host rejects attempts to add machines or restore revoked access over a link. Grants apply to the conversation, including follow-up messages sent through other servers. See [Remote execution](REMOTE-EXEC.md).

Requests arriving over a link are always treated as proxied remote requests (the entry adds `x-riffet-link`, checked by `proxiedRequest` in `auth.ts`), so out-of-project file reads are off by default, matching [SECURITY.md](SECURITY.md) trust boundary 7. Verified in L1 (`links/links.test.ts`): browsing folders and registering new projects on a peer (`/api/browse`, `/api/projects`) remain unaffected and work normally.

### Versioning

Handshake exchanges `ProtocolInfo` and adds the `server-links-v1` feature. When a peer's version falls outside the accepted range, `compatible: false`: it still appears in lists, but its sessions cannot be opened and new sessions cannot be started there, prompting the user to open that server's Web UI to update.

## 5. List merging

- **Merging happens on the client**. Through the entry server, the client reads each peer's list separately—`/api/servers/<id>/bootstrap`, `/api/servers/<id>/sessions?since=`, and `/api/servers/<id>/lists/stream` following [LIST-SYNC.md](LIST-SYNC.md) incrementally, tracking each server's revision independently. The entry server only adds `serverId` and `servers` to its own `bootstrap` and emits `servers` events (link added/removed, online/offline, direction changes) on its own lists stream so clients know which peers to subscribe to. Clients subscribe only to peers that are compatible and allow `outbound`.
- **Why not merge on the entry server** (the original design): Entry-side merging would require caching every peer's list in entry memory, tracking per-server revisions, adding `serverId` to `changed` and `SessionListDelta`, and changing both the lists stream protocol and every client. Client-side merging reuses the existing single-server list protocol untouched, leaves clients without `server-links-v1` unaffected, and avoids peer-list eviction issues because the entry server caches no peer data. The trade-off is one additional tunneled lists stream per peer.
- **Additive-only contract changes**: `ServerInfo`, `serverId` and `servers` on `bootstrap`, and the `servers` event on the lists stream. Wire objects themselves do not carry `serverId`; the client records which server each object was read from (§11).
- A peer's system projects (Assistant, Quick chat, task workspaces) and their sessions and terminals are not merged and appear only in that peer's own workbench (§3 "Assistant").
- Entry-only state: owner profile, favorites, task board (not yet merged; follows after L2), plugins, devices, channels, and plugin approvals. When a server is selected on the new session page, its agent list, providers, read-only defaults, `/` commands, and model catalog load from that server (the model menu header notes `From <server name>`), and choices made for a peer do not overwrite local default settings.
- In-session sync streams and terminals are not merged; clients connect directly to the host server via `/api/servers/<id>/…`.
- Pinned tab order is tracked per server: reordering pinned tabs splits the new order by server and sends each slice to its host server; **Mark all as seen** also fans out to each server.
- **Offline peers**: Clients cache the last fetched list per server locally (`riffet.lists.<serverId>`) and keep displaying it marked offline; the entry server stores no peer lists. Deleting a link clears its local cache.
- **Search**: Title search runs against the merged list. Content search queries the entry server and each online peer in parallel, rendering results as they arrive and merging by timestamp; peers that do not respond within `LINK_BUDGET.searchWaitMs` are skipped.

## 6. Tunnel

### Layering

```
Transport (direct: WebSocket; ssh: stdio; or plugin-provided transports)
  └─ TLS 1.3: mutual self-signed Ed25519 certificates verified by pinned fingerprints
       └─ HTTP/2: multiplexing and flow control
            └─ One CONNECT byte stream per forwarded connection, carrying raw HTTP/1.1 (including SSE, WebSocket upgrades, and uploads)
```

- **TLS belongs to the link itself, independent of the underlying transport**: It is equally secure over plaintext HTTP, HTTPS, or a reverse proxy. Built on Node's `tls`: `tls.connect({socket})` on the initiator and `new tls.TLSSocket(duplex, {isServer: true})` on the acceptor, with both sides presenting certificates verified by fingerprint rather than CA. No extra crypto dependencies are introduced.
- **One HTTP/2 session per direction**: Because HTTP/2 requests can be initiated only by the client, the initiator opens two tunnels—acting as HTTP/2 client on one and HTTP/2 server (with the peer as client) on the other. HTTP/2 roles are independent of who opened the underlying transport.
- **Handling incoming requests on the peer**: The peer hands each CONNECT stream to its existing HTTP server as a connection (`server.emit('connection', stream)`) and tags the connection object with the originating link. Routing, middleware, and WebSocket upgrades behave identically to direct requests, except the identity becomes `link:<serverId>`. Because the tag lives on the connection object rather than in request headers, tunneled payloads cannot spoof it. Standard CONNECT already carries WebSocket upgrades without needing RFC 8441 extended CONNECT or special WebSocket handling on the peer.
- **Certificates**: Since Node can parse certificates but cannot generate them, `links/identity.ts` DER-encodes a minimal self-signed certificate signed with Node Ed25519 without adding dependencies.

### Measurements (L0, 2026-11-21)

`node --import tsx scripts/probe-link-tunnel.ts` on Node 24.19, Apple Silicon, in-process loopback. All 11 checks passed: mismatched fingerprint rejected; TLS 1.3; JSON, SSE, WebSocket upgrade, 20 MB upload, 32 MB download, and 20 concurrent requests delivered to standard Fastify routes with the link tag; reverse direction (acceptor calling initiator); immediate failure of new requests after tunnel close.

| Metric | Tunnel | Direct loopback |
| --- | --- | --- |
| WebSocket round-trip p50 / p95 | 0.27 / 0.56 ms | 0.06 / 0.10 ms |
| 32 MB download | 184 ms | 29 ms |
| Small request p50 (new CONNECT stream + HTTP/1.1 request each) | 4.2 ms | — |

Three implementation rules required for stability:

- **Insert a memory pipe between layers**: Running Node HTTP/2 directly over a `TLSSocket` backed by a JS stream takes over the TLS handle and reads raw ciphertext underneath TLS; likewise, handing an `Http2Stream` directly to an HTTP server takes over its native handle and corrupts writes. In both places, pass one side of `stream.duplexPair()` and pipe the real stream to the other, at the cost of one extra copy.
- **Destroy `TLSSocket` explicitly when the underlying stream closes**: When backed by a JS stream, `TLSSocket` misses close notifications and handshakes can hang; enforce a separate handshake timeout.
- **Increase HTTP/2 session memory**: The default 10 MB `maxSessionMemory` resets streams mid-way through large uploads. Configure the value in `LINK_BUDGET`.

### Transport extension point

```ts
interface LinkTransport {
  id: string;                                       // 'direct' | 'ssh' | plugin-declared id
  dial(target: LinkTarget, signal: AbortSignal): Promise<Duplex>;
}
```

- `direct`: Initiator connects to `GET /api/links/tunnel` (WebSocket upgrade) on the peer to obtain a stream.
- `ssh`: Initiator runs `ssh <host> riffet link stdio`; on the remote host, that command connects to its local server over loopback and bridges stdin/stdout. The peer can listen on `127.0.0.1` only, without `--auth` or exposed ports.
- Plugins can supply custom transports (such as corporate intranet channels) feeding into the same acceptor entry point. Core handles identity, encryption, authorization, and routing.

### Lifecycle

- Initiator reconnects with exponential backoff on disconnect (cap defined in `budgets.ts`), retrying immediately on Mac wake or network changes.
- Heartbeats run every 15 seconds inside the tunnel; 3 consecutive missed replies trigger disconnect and reconnect.
- On disconnect, all in-flight requests abort; client sync, list streams, and terminals resume through their normal reconnect paths.
- Each link enforces caps on concurrent open streams, per-request body size, and request rate via `budgets.ts`; excess traffic is rejected without impacting local use.

### Storage

- `<stateDir>/link-key.pem`, `link-cert.pem`: Long-lived local private key and self-signed certificate, mode `0600`. When managed by the Mac app, these can live in Keychain.
- `<stateDir>/links.json`, mode `0600`: `{ serverId, name, customName?, alias?, note?, platform?, transport, address, remoteCommand?, dialer, peerFingerprint, inbound, outbound, createdAt, lastConnectedAt?, removedByPeer?, version?, protocol?, webPort? }[]` (defined in `apps/server/src/links/store.ts`). Alongside it sit `<stateDir>/link-self.json` (mode `0600`, local custom name) and `<stateDir>/link-audit.json` (mode `0600`, per-peer action log).
- Key rotation: Send a rotation message signed by the old key over the existing link so the peer updates the pinned fingerprint without re-pairing.

## 7. Pairing

Principle: introduce no new trust anchor—borrow a channel the user already uses. Pairing security matches the channel used to exchange the invite.

### Link strings

```
riffet-link:v1:<base64url({url, serverId, name, fingerprint, inviteId, key, expiresAt})>
```

- Generated by one side, valid for 5 minutes, single-use.
- `fingerprint` lets the joining side verify the peer on first connect without trust-on-first-use.
- `key` is used only locally to compute an HMAC and is never sent over the network: upon connecting, the joining server submits `HMAC(key, inviteId ‖ both fingerprints)` and its own certificate fingerprint; the generator verifies it, records the peer fingerprint, and invalidates the invite.
- Generated and accepted only over encrypted connections (localhost, HTTPS, CLI, SSH): plaintext link strings could be intercepted and redeemed first, so the server returns `LINK_INSECURE_TRANSPORT`.
- After pairing, both sides display a verification code (the first 4 bytes of `sha256("riffet-link-sas\n" ‖ sorted fingerprints)` modulo 10⁶, `LinkInfo.verificationCode`). If an attacker intercepts and redeems a link string first, their certificate differs from the real peer's and the two codes will not match.
- The existing 6-digit pairing code is not used here because it is too short: an intermediary seeing one HMAC could brute-force it offline in milliseconds.

### Four entry flows

| Flow | How it works | Security equivalent to | Phase |
| --- | --- | --- | --- |
| SSH | On Mac, run `riffet link ssh devbox`: runs `riffet link invite --json` over SSH on devbox, joins locally, and uses SSH for the tunnel afterward | SSH keys | L1 |
| Link string | One side runs `riffet link invite` or generates one in **Settings › Server links**; the other runs `riffet link join <string>` or pastes it in Web | Copy-paste channel | L1 |
| Browser authorization | In the Mac's local Web UI, click **Connect server** and enter the devbox URL → redirects to the devbox Web UI (already signed in) to confirm requester and direction → redirects back to Mac to finish | Browser connection to devbox | L3 |
| Mac app | When devbox is already saved in the Mac app's **Settings › Connections**, open **Link with this Mac** on that row; the app fetches an invite with its existing devbox device token and hands it to the local server | App connection to devbox | L3 |

Browser authorization details:

- The Mac server generates `state` and its own fingerprint, redirecting the browser to `<devbox>/link/authorize?name=…&fingerprint=…&state=…&return=…`.
- `return` allows loopback URLs only, preventing crafted links from exfiltrating invites elsewhere; when the Mac's Web UI is not on loopback, fall back to a link string.
- Both the authorization page and the Mac page show a 6-digit verification code derived from both fingerprints so the user confirms they match before approving, blocking social-engineered link approvals.
- When initiated from the devbox Web UI, which cannot reach the Mac directly, it produces a link to `http://127.0.0.1:4337/link#invite=<string>`. Since the browser runs on the Mac, opening it lands in the Mac's local Web UI, with the invite in the URL fragment (`#`) so it stays out of request logs and `Referer` headers.

SSH notes:

- Non-interactive remote shells may omit `riffet` from `PATH`; pass `--remote-command` to specify the binary path.
- Automatic reconnect requires non-interactive SSH login and an `ssh-agent` accessible to `LaunchAgent`. In environments with daily expiring certificates, expired credentials mark the link offline and prompt re-authentication in the UI.

### Directions confirmed at pairing time

Each server controls only its own inbound permission ("Allow this peer to open sessions here"), toggled explicitly during pairing with the security cost stated beside it (§8). Directions can be changed or disconnected anytime in **Settings › Server links** on either side.

## 8. Security

| Threat | Mitigation |
| --- | --- |
| Network eavesdropping and impersonation | TLS 1.3 inside the tunnel with mutual fingerprint verification; no bearer tokens sent inside the tunnel |
| Hijacked pairing | Link-string key never crosses the network and peer fingerprint is pinned inside the string; browser authorization restricts `return` to loopback and verifies matching SAS codes |
| Relay snooping or tampering | Relays forward ciphertext only; acceptors trust only directly paired peers, never a relay's vouching |
| Peer trying to weaken local control | Link management, pairing, token, and device revocation routes deny `link:*` unconditionally; undeclared routes default to deny (§4) |
| Unable to revoke access | Either side can disconnect unilaterally: tunnel closes immediately, fingerprint is invalidated, in-flight requests abort, and cached peer lists are cleared. Mac menu bar offers **Disconnect all links** |
| Lack of visibility into peer actions | Peer-initiated session creations, terminals, approval responses, and file writes are logged locally under **Settings › Server links › \<server\>** (with the originating client, bounded count); session lists badge peer-initiated sessions |
| Resource exhaustion | Per-link caps on streams, request size, and request rate (§6) |
| Prompt-injected agent pivoting over links | Regular sessions receive no link tools by default. To let a local agent operate a linked server, the user must explicitly enable that machine under **Skills & tools** (`server:<serverId>`; new conversations in the same project inherit its last selection, while switching projects does not carry it over—see [DECISIONS](design/DECISIONS.md) 2026-12-05). The server enforces the per-session allowlist hard, taking effect immediately when unchecked or when the peer disables inbound access; the CLI provides `riffet ssh <alias>` over the same controlled tunnel. The assistant retains §3's three permission tiers and shows a plan card before code-modifying tasks |

**What cannot be guaranteed**

Allowing a devbox to operate your Mac means root on the devbox compromises your user privileges on the Mac. The devbox holds the link private key needed to use the link, and agents can execute commands, so directory restrictions cannot isolate it. Likewise, every client paired with the devbox indirectly inherits access to the Mac.

Evaluate trust independently for each direction:

| Goal | Direction to enable | Trade-off |
| --- | --- | --- |
| Start Mac sessions from devbox Web UI | Mac allows devbox | Compromising devbox compromises Mac |
| Manage both machines from Mac Web UI only | Devbox allows Mac | Compromising Mac compromises devbox; devbox cannot reach Mac |

On shared multi-user devboxes, enable only "Devbox allows Mac".

The leg between the browser and the entry server still lacks TLS ([SECURITY.md](SECURITY.md) Known gap 1), which links do not cover. Continue using Tailscale, an SSH tunnel, or an HTTPS reverse proxy for that leg; planned client encryption and inbound scoping are documented in [TRANSPORT-SECURITY.md](TRANSPORT-SECURITY.md).

**Open web UI** in **Settings › Server links**: when the browser is on the entry server host, it opens a forwarded loopback port on the entry server (`http://<alias>.localhost:<port>`) over the encrypted tunnel, where the peer still requires sign-in; when the browser is remote, the peer is on an older version, or the peer disallows outbound operation, it falls back to the peer's direct URL, which is plaintext ([TRANSPORT-SECURITY.md](TRANSPORT-SECURITY.md) §3).

## 9. When servers cannot reach each other

| Situation | Approach | Status |
| --- | --- | --- |
| One side can reach the other's port directly | `direct` | L1 |
| Ports blocked, SSH works | `ssh` | L1 |
| Only the reverse direction can connect | Reachable side dials; everything else identical | L1 |
| Neither accepts inbound, both can dial out | Overlay network like Tailscale: once in the same tailnet, direct reachability works with no Riffet changes | Recommended in docs |
| Same as above | Third Riffet server acting as relay (e.g., a public VPS): both connect to it, relay forwards end-to-end ciphertext only | Build if a third-host use case arises |
| Same as above | Lightweight relay service (`riffet relay`) forwarding ciphertext with no storage | Build as a plugin if needed without full Riffet |
| Same as above | Custom NAT traversal | Won't build: existing overlays work well and custom NAT traversal is high-cost |
| Same as above | Public relay operated by the Riffet project | Won't build: violates P6 and creates ongoing ops and trust burden |
| No network path between the two sides | — | Cannot link |

When a devbox sits on a corporate intranet, dialing out to a personal VPS or relay may violate network policy; prefer corporate VPN in those environments.

## 10. UI

Follow the design spec and surface only information the user cannot infer. Final UI details align with the [Design system](design/system/README.md) before implementation.

| Action | Scope | What stays in place |
| --- | --- | --- |
| Switch connections in Mac Settings or open another server's Web app | The new entry supplies its team, settings and links | Sessions remain on their original hosts |
| Select a single server in the sidebar | Its team, projects, sessions, pending actions, Mark all as read, default search and next new session. The board, automations and plugins open on the peer’s Web | Open tabs, drafts and connection settings stay in place |
| Choose a server in search | Title and content searches in this dialog only | Sidebar scope and creation target |
| Choose a server for a new session | Directory, agent, model, tools and draft for this session | Sidebar scope and entry model defaults |
| Reply, preview an attachment or change a task's status | The server that owns the session, project or task handles the request | Changing the list filter or new-session target never redirects an existing object |

Mac and Web identify members by server and member ID. With `linked-team-v1` the owner supplies ordered summaries. Older peers show no team. All servers combines rosters. The default adds only peers’ members with sessions initiated here. Offline peers retain cached history. Removing a link drops its lists.

An authorized entry can continue an existing member conversation just like an ordinary one. The host retains its memory scope and tool grants. New member conversations created over a link use guest privileges. Member administration, changes to grants and permission approvals stay on the host.

- **Sidebar**: The picker sits to the left of Search in the sidebar header on Web and Mac. It offers local and initiated here, all servers, local, and individual peers. It appears when a compatible outbound peer exists. Offline peers remain selectable. Mixed lists mark peer rows with a link icon or short alias. Single-server lists omit repeated labels.
- **Session header, session info, and tabs**: When viewing a peer session, the header (before the project name), Session info, and tabs (including hover preview cards and the full tab list) indicate the host server and offline status so identically named projects across machines are hard to confuse.
- **New session page and search**: When linked servers exist, a server pill sits to the left of the folder pill, sorted `Local → Online & usable → Offline / incompatible / unauthorized`, with secondary text showing note or short alias and platform, and unavailable entries disabled with their reason. The folder menu lists projects only for the selected server. Switching servers lands on that server's most recent project and switches the agent list, providers, read-only defaults, model catalog, and `/` commands to the target server (model menu header shows `From <server name>`, and peer choices are remembered locally per server without overwriting local defaults); if no project exists there yet, it prompts to open that server's folder browser. Search (`⌘K`) adds a server filter when linked servers exist.
- **Offline**: Sessions on offline servers remain listed, marked offline, and cannot accept new messages or start new sessions.
- **Settings › Server links**: Starts with this server's name (sent during handshake; clear to fall back to hostname), followed by one card per linked server, and **Add server** at the bottom. Each card header shows the server name on the left and **Open web UI** plus an overflow menu (edit name/alias/note, activity log, disconnect) on the right. Inside the card are three rows: status (online state, short `alias`, platform, version, note, address, with the verification code on the right); **This server operates \<name\>** (read-only, controlled by the peer, with a link to enable it on the peer when off); and **\<name\> operates this server** (the local inbound toggle). **Add server** has three rows: **Link over SSH** (generates command), **Create link string** (when reachable directly), and **Paste link string**, warning when an address resolves to loopback.
- **Managing peers**: Settings manage only the local server; existing settings sections remain unchanged with no server switcher added. To change a peer's plugins, model sources, or agents, or to update or restart it, open the peer's own Web UI rather than duplicating remote settings locally. Local loopback forwarding (`LinkWebPorts`, `apps/server/src/links/web-ports.ts`, protocol feature `link-web-v1`) is implemented: when the browser runs on the entry host and the peer supports `link-web-v1` with `outbound` allowed, **Open \<name\>'s web UI** opens a dedicated forwarded loopback port on the entry server in a new tab (`http://<alias>.localhost:<port>`, separate origin, tunneled over TLS), where the peer still enforces login, `Host`/`Origin`, and CSRF checks; otherwise it falls back to the peer's direct URL (or displays the address if unreachable). One-time passwordless login tokens over links are deferred because they would hand an entire peer web session to the link identity (§12 status). Peer link management, pairing, and tokens cannot be invoked over a link and require signing in directly on that server.

## 11. Clients

- **Web**: Routes requests by object ID rather than rewriting every call site. `lib/server-routing.ts` tracks which peer owns each session, project, and terminal (populated monotonically from each server's lists), and the request layer (`request`, `withClientFeatures`, and `terminalSocketUrl` in `lib/api.ts`) rewrites requests carrying an object ID in their path or `sessionId`/`projectId` query params to `/api/servers/<id>/…`. Object-free requests (creating sessions or projects, server lists, folder browsing) target a server explicitly with `apiFor(serverId)`. ID-keyed stores stay unchanged because UUIDs remain unique after merging. Lists are merged in `app/state/serverLists.ts` (§5). Plugin views already execute inside opaque-origin iframes, so peer view bundles render directly with host-bridge calls routed to the object's host server.
- **Mac app, iPhone, Android**: Each `RiffetApi` instance binds a `baseUrl` and routes requests through a few centralized helpers, so creating one instance per peer prefixed with `/api/servers/<id>` avoids per-endpoint rewrites. `SessionStore`, `ListsFeed`, and caches store entries keyed by `serverId`. Per [Mac client scope](guide/mac-scope.md): merged sidebar and server selection on new sessions are W-class and follow Web features; link management is server config (M-class), exposed via a link to Web; menu bar **Disconnect all links** and one-click linking in §7 use the menu bar and Keychain device token (S-class).
- **Push notifications**: In v1 each server continues pushing only its own sessions to directly paired devices, so the entry server neither proxies nor duplicates alerts. In L3 the entry server proxies peer session notifications by feeding merged lists, tagging payloads with host server ID so notification actions forward properly, and deduplicating by `(host serverId, sessionId, kind)`.

## 12. Phases

| Phase | Scope |
| --- | --- |
| L0 probes | On Node 24: TLS over WebSocket, HTTP/2 over TLS, WebSocket over extended CONNECT; latency and throughput of terminals and sync streams over the tunnel; `ssh` stdio transport; `LaunchAgent` access to `ssh-agent` |
| L1 links | Keys and `links.json`; invite/join endpoints; `direct` and `ssh` transports; bidirectional tunnel; `/api/servers` and forwarding; `link:*` identity, inbound toggle, and denied routes; route policy table with coverage check; activity log; `riffet link` CLI; **Settings › Server links** |
| L2 merging | Contract `serverId` and category A object inventory; `Session.origin` `link` source; per-server revisions and merged lists stream; server list in `bootstrap`; Web request layer, stores, and `check:servers`; server selector on new session page; sidebar server labels; offline handling; merged search and ⌘K (visibility implies searchability); extension-point scoping registry and object-scoped extensions following objects |
| L3 unified entry | Browser authorization and Mac app one-click linking; deciding on one-time web login codes over links; entry-proxied push notifications and deduplication |
| L4 other clients | Mac app, iPhone, and Android use merged lists and declare `server-links-v1` |
| A1 assistant: query and dispatch | `workbench.servers` and per-turn server list; cross-server query tools; creating/starting tasks on peers; `dispatchedBy`; server badges on plan cards; excluding peer assistant sessions. Requires L2 |
| A2 assistant: follow-up | Peer pushing task events over links; cross-server follow-up, `task_continue`, and `task_rework`; delegations subscribing to peer tasks. Requires A1 |
| A3 on demand | Creating projects on peers (ask user first); syncing `USER.md`; cross-server device access |

**Current status**: L2 is implemented with the following differences from the table above: lists merge on the client (§5) rather than on the entry server; wire objects omit `serverId`, so there is no contract category-A object inventory and clients track ownership by which server returned each object ([Multi-server guide](guide/multi-server.md) §3.3). Extension-point scopes are registered, while routing object-scoped extensions to peer bundles is not yet wired—plugin views on peer sessions still load from the entry server. Under L4, Android (`apps/mobile/androidApp/src/main/kotlin/riffet/android/RiffetHost.kt`, `apps/mobile/shared/src/commonMain/kotlin/riffet/ui/home/ServerPickerSheet.kt`), iOS (`apps/mobile/client/src/iosMain/kotlin/riffet/ios/IOSHost.kt`), and macOS (`apps/mobile/client/src/macosMain/kotlin/riffet/mac/MacHost.kt`) declare `server-links-v1` and support multi-server lists and selection. L3 (browser authorization, Mac app one-click linking, proxied push alerts, deduplication) is not yet implemented.

L0 and L1 are implemented, along with local loopback peer web forwarding (`LinkWebPorts`, `apps/server/src/links/web-ports.ts`, `link-web-v1`, `http://<alias>.localhost:<port>`): browsers on the entry host open the peer Web UI over the encrypted tunnel when supported and outbound is allowed (still requiring sign-in on the peer), falling back to the direct URL otherwise. Passwordless one-time login codes over links remain unimplemented because granting a full peer web session—including link and device management—to a link identity conflicts with §8 ("links cannot weaken a peer's control over itself"); this is deferred to L3 alongside browser authorization. Core tests live in `apps/server/src/links/links.test.ts`.

One known limitation: if the dialer disconnects while the peer is offline, the peer receives no notice and keeps showing the link as offline until disconnected manually there; when the peer is the dialer, it learns of the removal on its next dial attempt.

Each phase adds module documentation and verification per [AI-friendly engineering](guide/aif.md) and implements the checks required for that phase under the [Multi-server guide](guide/multi-server.md). Tunnels, link identity, route policy declarations, and denied endpoints fall under Auth and data isolation and require core tests.

## 13. Open questions and future work

**Open questions**

- L3 push deduplication: when a phone is paired with both the host server and the entry server, which one sends alerts. Leaning toward the entry server skipping devices also paired directly with the host server, which requires identifying the same physical device across both servers.
- Version incompatibility behavior: whether to block only starting new sessions or also opening existing ones. Updates themselves run in the peer's Web UI ([UPDATE.md](UPDATE.md)).
- Stats: leaning toward merged stats with a server filter, or local-only. Low priority.

**Future capabilities** (scoped separately once core goals land)

- Handing off a running session to continue on another server (reusing handoff summaries from `orchestration/handoff-summary.ts`).
- Cross-server device usage: calling a phone paired only with a devbox from a session on the Mac.
- Cross-server `@session` references.
- IM channels (such as Feishu) dispatching messages to projects on peers.
- Third-server relay and lightweight relay service (§9).
