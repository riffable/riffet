<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/lockup-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/brand/lockup.svg">
  <img alt="Riffet" src="docs/brand/lockup.svg" height="52">
</picture>

### Keep the riff going.

A self-hosted workbench for native agent CLIs. Deeply built for Claude Code and Codex, preserving full terminal capabilities and extending them to the browser, Mac, mobile, and IM.

[![CI](https://github.com/riffable/riffet/actions/workflows/ci.yml/badge.svg)](https://github.com/riffable/riffet/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/riffable/riffet)](https://github.com/riffable/riffet/releases)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

English · [简体中文](README.zh-CN.md) · [Homepage](https://riffable.github.io/riffet/) · [Plugins](https://riffable.github.io/riffet/plugins/) · [Releases](https://github.com/riffable/riffet/releases) · [Changelog](CHANGELOG.md)

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.png">
    <img alt="The Riffet web workbench showing an agent’s answer about per-key rate limiting, with the sidebar of sessions, next to the same session in the Android app" src="docs/assets/hero-light.png" width="100%">
  </picture>
</p>

Riffet is a self-hosted agent workbench with deep native integration for **Claude Code** and **Codex**. It drives the official CLIs installed on your host directly, keeping each CLI's own sign-in, rules, skills, MCP configuration, and subscription, and extends them with multi-view sessions, side chats, code review, multi-agent collaboration, standing team members, deep customization, and multi-device sync.

Riffet aims to preserve everything a native terminal session can do while building structured interaction, orchestration, and cross-device workflows directly on top of real CLI sessions. Code, credentials, and history stay on your host; agents run independently of the server process so restarts never interrupt running turns, and clients recover sync automatically after a disconnect without gaps or duplicates. Riffet is open source under the Apache-2.0 license.

---

## Why drive native CLIs directly

There are three common ways to integrate an agent CLI: wrapping headless print/SDK modes, connecting through a cross-vendor protocol such as ACP, or driving each CLI's own first-class native interface. The first two make adding new agents cheaper, but tend to stop at a lowest common denominator where native interactions, mid-turn steering, terminal round-trips, or newly shipped features lag behind or disappear.

Riffet connects to each CLI through its fullest native interface: **Codex** talks directly over its native `app-server` protocol, while **Claude Code** runs as a native TUI inside an isolated terminal host observed through transcripts and hooks.

| Dimension | First-class native interface (Riffet) | Shared subset protocol (e.g. ACP) or headless print wrapper |
| :--- | :--- | :--- |
| Native capabilities & subscription | Keeps sign-in, rules, skills, MCP, approval flows, and subagents intact | Bounded by bridge or protocol coverage; upstream features often lag |
| Unadapted interactions | Switch to the live TUI of the same session at any time without interruption | Out-of-protocol prompts, re-auth flows, or new wizards easily stall |
| Terminal round-trip | Import existing terminal sessions and hand them back with `riffet resume` | Typically spawns a separate process disconnected from local terminals |
| Server restart resilience | Agents run in an isolated terminal host or `app-server`; restarts keep turns alive | Child processes often share the host lifecycle and exit on restart |
| Engineering trade-off | Requires per-CLI adaptation and regression suites for upstream changes | Lower marginal cost per agent with a uniform protocol boundary |

Three practical differences follow from this choice:

- **Lossless native capability with live terminal fallback**: Use structured views for timelines, approvals, and code review day to day; switch into the live TUI of the same running process whenever an interactive prompt or native slash command calls for it.
- **Seamless terminal and multi-device round-trips**: Keep starting Claude Code or Codex in your terminal as usual. Import a running session into Riffet to follow and steer it from the browser or phone, then take it back in the terminal with `riffet resume`.
- **Reliable delivery and consistent sync**: Command writes and observed receipts follow separate paths so each message is written at most once and unconfirmed inputs are never resent on crash or network loss. The server folds timelines once so browser, Mac, iPhone, and Android render the same session state.

---

## Quick start

**Windows** · Connect to an existing server in your browser, or [set up Ubuntu on WSL 2](docs/guide/wsl.md#english) to run locally with an optional Start menu shortcut.

Requires macOS or Linux, Node.js 22.21+, and **Claude Code** or **Codex** installed and signed in on the host (terminals run on the bundled `riffet-mux` host built on `libghostty-vt`; the npm package ships binaries for every platform, and source builds compile or download it automatically. If `riffet-mux` is unavailable, terminals cannot start and `riffet doctor` gives the fix: reinstall the npm package, run `pnpm build:mux`, or set `RIFFET_MUX`).

```bash
npm install -g riffet
riffet doctor                  # check Node, native components, port, terminal host, databases, and installed CLIs
riffet start --workspace .     # start the background daemon and register the current repository
riffet                         # open http://127.0.0.1:4337/ in a browser
```

Upgrade with `riffet update`. Hooks and MCP depend on a fixed install path, so install globally rather than running through `npx`. Remote device pairing, linked servers, source builds, and the full CLI reference are under [Advanced usage](#advanced-usage).

### Clients

| Component | Channel | Notes |
| :--- | :--- | :--- |
| Server and web workbench | `npm install -g riffet` | Default listener `127.0.0.1:4337`; installable as a PWA |
| macOS app | [`Riffet.dmg` on Releases](https://github.com/riffable/riffet/releases) *(upcoming)* | macOS 15+, Apple Silicon; bundles the server runtime |
| Android app | [`APK` on Releases](https://github.com/riffable/riffet/releases) | Pairs by QR code, or by address and one-time code |
| iPhone & iPad app | [TestFlight](https://testflight.apple.com/join/36v3hkpB) | iOS 18+; or build from source ([guide](apps/mobile/iosApp/README.md)) |

<details>
<summary>Scan QR code on iPhone or iPad (TestFlight)</summary>

<p>
  <img alt="QR code for Riffet on TestFlight (https://testflight.apple.com/join/36v3hkpB)" src="docs/assets/testflight-qr.svg" width="160" height="160">
</p>

</details>

---

## Features

### 01 · Single-session depth

Built around a single native CLI session to add multi-view reading, side discussions, and code review that a bare terminal cannot comfortably carry.

- **Multiple views**: Switch one session between structured conversation, live TUI terminal, canvas, and trace. Canvas lays out outputs as cards by artifact type; trace lists every model request with token usage and tool calls.
- **Side chats**: Select any span from an answer (including while it is still streaming) to open an independent side discussion next to the main session. It carries a frozen snapshot of the main context without interrupting running turns or cluttering the main transcript, and conclusions can be sent back into the main composer draft.
- **Mid-turn steering and terminal round-trip**: Send follow-up instructions mid-turn (steer) or queue them for the next turn; import local Claude Code and Codex terminal sessions into Riffet and hand them back with `riffet resume`.
- **Waiting on you**: When an agent asks for permission or waits on something in its terminal, every client shows why and the ways out.
- **File previews and Git checkpoints**: Preview Markdown, PDF, notebooks, tables, SQLite, audio, video, and more, edit files, compare files and diffs side by side in two panes, and stage or commit line by line. Every turn saves a checkpoint for rollback or forking, and diffs can be annotated and sent back to the agent.
- **Studio and built-in browser**: Open a project in an IDE layout with go to definition, find references, line-by-line blame, side-by-side Git diff review, and embedded terminals; the built-in browser lets people and agents work on the same web page together.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/reel-views-dark.gif">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/reel-views-light.gif">
    <img alt="One session as the conversation streaming in, the live terminal, the canvas filling in card by card, and the trace of model requests arriving" src="docs/assets/reel-views-light.gif" width="100%">
  </picture>
</p>

### 02 · Standing team members

Turn recurring work — such as project QA verification, release packaging, or personal tasks — into standing team members with fixed roles and long-term memory so you do not have to repeat background every time.

- **Create from a conversation**: Ask the agent in any session to distill the current workflow into a new member — generating its role, learned lessons, owned projects, agent choice, and permissions in one step, then refine it through chat or the team page.
- **Role, memory, and scope**: Each member maintains its own `AGENTS.md` and memory files, consolidated and deduplicated nightly; scope can be restricted to personal matters, specific repositories, or cross-project work.
- **Fine-grained permissions and background triggers**: Enable code edits, dispatching, background runs, browser access, and MCP tools per member; trigger runs on schedules, web page changes, GitHub releases, task status changes, or incoming webhooks with a daily run cap.
- **Dispatching**: A member allowed to dispatch breaks work into tasks on the board, hands them to other members or agents, and follows them through to acceptance; a member bound to a project dispatches only that project's work.
- **@ mentions and unified inbox**: Mention `@member` in any session to ask a question or delegate work, with results returned to the current thread; actions awaiting approval, questions awaiting your answer, and key updates from members and sessions gather in the inbox with notifications.
- **Sharing members**: Export a member to a file and import it on another server or share it with someone else; secrets stay out of the file, memories are picked one by one, and the import lists everything in it that will run.

Members run on native backends such as Claude Code and Codex. Every job a member performs is a real CLI session that you can inspect, interject in, or take over in the terminal at any time. See [Team and members](docs/TEAM.md).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/reel-team-dark.gif">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/reel-team-light.gif">
    <img alt="In a pocket-android release session, the agent is asked to turn the work into a member that owns releases, and Release appears in the team list; its rules written from the conversation and its permissions open; then @QA in atlas-api is asked to verify the limiter change before merging, and QA's reply comes back to the session" src="docs/assets/reel-team-light.gif" width="100%">
  </picture>
</p>

### 03 · Multi-agent collaboration

- **Parallel attempts**: Assign the same task to multiple agents simultaneously, each working in its own Git worktree, then compare diffs and verification results before adopting the best one.
- **In-session @ calls**: Mention another agent inside a session for read-only consultation or code edits; it runs in its own session, which opens in a split pane beside yours and takes new instructions while it runs.
- **Multi-model collaboration**: Run structured debates, roundtables, cross-examinations, or document reviews across several models and synthesize a verdict.
- **Task board and automations**: Link tasks with dependencies so accepting one automatically starts the next, and assign another agent to verify deliverables; configure scheduled or recurring runs, and let agents schedule wake-ups to return to the current session later.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/reel-agents-dark.gif">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/reel-agents-light.gif">
    <img alt="Mentioning Codex in a prompt, Claude calling it inside the turn, a one-on-one debate between two models with a verdict, and accepting a review that starts the next task on the board" src="docs/assets/reel-agents-light.gif" width="100%">
  </picture>
</p>

### 04 · Native clients and linked servers

- **Live sync across four platforms**: Browser (PWA), macOS, iPhone, and Android stay synchronized on the same session, and on iPad, Android tablets, and foldables the layout switches to a sidebar and split panes by window width; pair mobile apps by QR code, and connect one client to multiple servers simultaneously.
- **IM bots**: Chat with agents or team members and answer permission prompts through Feishu and Telegram bots; each bot and group chat can be assigned the agent or member that answers it and the project it works in, and Feishu answers carry the images and files they mention.
- **Peer-to-peer linked servers**: Link your local machine, devboxes, and remote hosts directly or over SSH with `riffet link`, managing sessions across all of them from one web workbench and authorizing cross-host commands while each host keeps its own data locally.
- **End-to-end transport and identity security**: Mobile clients connect over TLS with device credentials bound to secure hardware; linked servers display matching verification codes on both ends, and existing devices are notified when a new device pairs. Credentials are masked in share pages and bot messages.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/reel-link-dark.gif">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/reel-link-light.gif">
    <img alt="A terminal runs riffet link ssh devbox; on the web, devbox is picked as the server on the new-task page and the session runs there; then a pairing code on the web is scanned by the Android app, which opens on the task list" src="docs/assets/reel-link-light.gif" width="100%">
  </picture>
</p>

### 05 · Customization and plugins

From visual styling and model routing to workbench capabilities, Riffet can be configured and extended to match your own workflow.

- **Appearance and interaction customization**: Choose from multiple interface styles and 6 light/dark-independent built-in themes, or build custom themes with the built-in editor (53 semantic color roles and 16 terminal ANSI slots, synced across devices). Fonts, wallpapers, icon packs, logos, avatars, pinned sidebar items, session UI controls, keyboard shortcuts, and mid-turn Enter behavior (queue or steer) are all customizable.
- **Custom LLM providers, auxiliary models, and rules**: Configure multiple custom LLM providers/gateways and dynamic model sources (such as LiteLLM) per agent; route side tasks like **session title generation**, **cross-agent handoff summaries**, and translation to cheaper or faster **auxiliary models** reusing existing gateway credentials; define custom title rules, cross-agent **conversation rules** (injected by condition and re-injected after compaction), terminal profiles, and idle-process memory budgets.
- **Full-stack sandboxed plugin system**: One SDK (`@riffet/plugin-api` and `@riffet/plugin-web`) exposes extension points for agent backends, model sources, session views, side panels, full pages, message/selection commands, project tasks, MCP tools, IM channels, share publishers, speech recognizers, and appearance packs. Built-in capabilities and third-party plugins use the same interfaces; installed third-party packages run in OS-sandboxed isolated processes and isolated web views by default. Plugins show on the web, macOS, iPhone, and Android according to what each client can draw. See the [plugin guide](docs/PLUGINS.md), browse optional official plugins in [riffable/riffet-plugins](https://github.com/riffable/riffet-plugins), or explore the [plugin marketplace](https://riffable.github.io/riffet/plugins/).

```bash
riffet plugin dev ./my-plugin
riffet plugin pack ./my-plugin --out my-plugin.tgz
riffet plugin install my-plugin.tgz
```

| Extension point | Built in | [Official](https://github.com/riffable/riffet-plugins) and examples |
| :--- | :--- | :--- |
| Agent backend *(experimental)* | `cursor`, `antigravity`, `grok`, `droid`¹ | `example.echo` |
| Model source | — | `riffet.litellm`, `example.gateway-models` |
| Session view | `canvas`¹, `trace`¹ | — |
| Side panel | `browser`¹ | `riffet.android`, `example.session-stats` |
| Page | `code-studio` | `example.workbench-sample` |
| Command | `translate` | — |
| Appearance | `avatars` | `riffet.appearance-paper`, `riffet.avatars-dicebear`, `riffet.icon-packs`, `example.tux-theme`, `example.graphite-theme`, `example.mono-icons` |
| Diagrams | — | `riffet.diagrams` (D2, PlantUML, Graphviz, Vega) |
| IM channel, sharing, speech | `channel-feishu` | `riffet.channel-telegram`, `riffet.share-s3`, `riffet.speech-local` |

¹ Off by default; turn it on under Plugins.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/reel-plugins-dark.gif">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/reel-plugins-light.gif">
    <img alt="The plugin page and a source’s catalog, the Android build panel beside a session running its log up close, and Studio opening a definition from a search" src="docs/assets/reel-plugins-light.gif" width="100%">
  </picture>
</p>

---

## Primary backend capabilities

Riffet focuses its deepest native integration on **Claude Code** and **Codex**, where every core workflow above is supported end to end:

| Agent | Integration | Structured Chat | Live TUI | Mid-Turn Steer | Subagent View | Riffet MCP & Wakeups | Per-Chat Extension Toggle | @ Mention & Callable | Terminal Import / Resume | Team Member |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Claude Code (`claude`) | Native TUI + transcript + hooks | ✓ | ✓ | ✓ | ✓ | ✓ | MCP + Skills | consult, work | ✓ | ✓ |
| Codex (`codex`) | Native `app-server` | ✓ | ✓ (`--remote`) | ✓ | ✓ | ✓ | MCP | consult, work | ✓ | ✓ |

**Callable as @ Agent**: `consult` is read-only; `work` runs in a dedicated Git worktree and can edit files. Any agent with Riffet MCP can make the call.

Beyond these two flagship backends, Riffet also supports Cursor, Antigravity, TRAE CLI, DeepSeek Harness, Factory Droid, pi, and Grok via built-in drivers or official plugins — see [Advanced usage](#advanced-usage) for the extended matrix and CLI path environment variables, or plug in custom backends through [`@riffet/plugin-api`](docs/PLUGINS.md).

---

## Reliability and boundaries

| Capability | Implementation | Reference |
| :--- | :--- | :--- |
| Process isolation | Terminals are hosted by the bundled single-binary Rust host `riffet-mux` (`libghostty-vt`, one detached process per terminal; the npm package ships per-platform binaries and source builds compile or fetch it automatically). If `riffet-mux` is unavailable, terminals cannot start and `riffet doctor` gives the fix (reinstall / `pnpm build:mux` / `RIFFET_MUX`); Codex runs in a separate `app-server`, so server restarts do not interrupt running turns | [riffet-mux](docs/RIFFET-MUX.md), [Delivery](docs/DELIVERY.md) |
| At-most-once delivery | Inputs per session are queued serially behind a dispatch fence and confirmed by a transcript or hook receipt; crashes or timeouts enter `uncertain` without resending unconfirmed messages | `apps/server/src/native/dispatch.property.test.ts` |
| Transactional resumable sync | Session events and sync progress commit in one transaction; clients resume from where they left off after a disconnect with no gaps or duplicates | [Sync v3](docs/SYNC-V3.md) |
| Upstream CLI regression detection | Records and replays real CLI sessions (`pnpm record <cli> all --check`) alongside a deterministic mock-LLM compatibility suite covering 5 wire protocols (`pnpm cli:compat`) | `scripts/record.ts`, [CLI compat](docs/guide/cli-compat.md) |
| Data integrity and restore | Event logs are append-only; startup runs SQLite integrity checks, `riffet doctor` audits missing or orphaned records, and checksummed backups restore with `riffet restore` | [Operations](docs/guide/operations.md) |
| Unified resource budgets | Cache, storage, and CLI process limits are defined centrally and shared across clients; idle CLIs are reclaimed by last use and memory budget | [Performance](docs/guide/performance.md) |

Scope and known trade-offs:

- **Single node, single user**: Built for self-hosted personal machines and devboxes rather than multi-tenant cloud hosting; linked servers stay peer-to-peer and never share databases.
- **Relies on local official CLIs**: Model calls, credentials, and host environment remain owned by each official CLI; Riffet does not bundle a cloud model proxy.
- **Upstream adaptation cost**: Driving native CLIs requires keeping pace with breaking upstream releases; if any structured parser lags behind a new CLI release, the live TUI of the same session remains available as a fallback.

---

## Client scope and differences

The web client carries the full feature set and installs as a PWA; standing team members are available on web, iPhone, and Android; linked servers, agent calls, multi-model collaboration, the task board, trace, and Studio are currently web-only.

- **macOS**: Native SwiftUI + AppKit app with a bundled server runtime, focused on system capabilities and daily session workflows (menu bar approvals, global quick prompt, Shortcuts, widgets, Spotlight, and authorized window capture, clipboard, and notifications); bulk server settings and analytics hand off directly to web instead of duplicating screens ([macOS scope](docs/guide/mac-scope.md)).
- **iPhone & iPad**: Native SwiftUI app sharing the Kotlin Multiplatform client core, supporting permission approvals and replies from push notifications (bring your own APNs key), widgets, and a terminal; available on [TestFlight](https://testflight.apple.com/join/36v3hkpB) or as a source build.
- **Android**: Kotlin Multiplatform + Compose app with a touch terminal; with per-session authorization and biometric confirmation, agents can operate the phone (preview).

---

## Architecture

Riffet is a single-node server sitting between its clients and the native agent CLIs on the same host. Commands travel down the write path to the agent; agent outputs return along the read path into an append-only journal folded by the server into one consistent timeline for every client.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture/system-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture/system-light.svg">
    <img alt="Riffet system architecture: clients, the server's Access, Session core (Delivery, Journal, Timeline, Sync) and Agent integration subsystems with Automation, Workspace, Derived views, Extension and Platform around them, and the agent CLI below; commands flow down, events and rows flow up" src="docs/assets/architecture/system-light.svg" width="100%">
  </picture>
</p>

Core architecture and design principles:

1. **Unified driver contract with native integration**: Each driver uses its CLI's fullest first-class interface without reimplementing the agent loop or dropping to a lowest-common-denominator subset. `NativeBackendDriver` isolates backend differences behind declarative traits and optional capability groups so core and feature layers never branch on backend IDs.
2. **Separate command and observation paths**: Writes flow serially through a per-session actor and dispatch fence to the CLI; reads flow from `TranscriptIngest` into the append-only `Journal`. A message is delivered only when its receipt is observed, never when bytes are written.
3. **Journal as the single source of truth**: Session events are append-only; timeline rows, session status, usage ledgers, and full-text search are projections fed from the journal via `JournalFeed`.
4. **Server folds, clients render**: Timeline folding runs on the server; Web (TypeScript) and macOS / iOS / Android (sharing the Kotlin Multiplatform core `RiffetKit`) resume incrementally and render the same rows.
5. **Single-node three-tier embedded storage**: One process, one user, and zero external services, backed by embedded SQLite — `workbench.db` (control plane), `journal.db` + content-addressed `blobs/` (event log), and `derived.db` (rebuildable timeline and FTS5 index). Linked servers remain peers and share no database.
6. **Inward layering and isolated extensions**: Server modules follow an 8-rank inward dependency hierarchy enforced by `pnpm check:layers` in CI; optional capabilities arrive through plugins, with installed third-party packages isolated in OS sandboxes and sandboxed web views.

Subsystem diagrams, import layering, and runtime process topology are detailed in [docs/guide/architecture.md](docs/guide/architecture.md).

---

## Advanced usage

### Connect other devices

The server listens only on loopback by default. To reach it over a LAN, Tailscale, or an HTTPS proxy, restart it with authentication and generate a pairing code:

```bash
riffet restart --host 0.0.0.0 --auth
riffet pair                    # prints reachable URLs, a five-minute single-use code, and a QR code
```

The mobile apps pair by scanning the QR code; browsers and the Mac app enter the code. Pages opened from other devices over plain HTTP are read-only; Tailscale and HTTPS addresses are not restricted. Tunnels and reverse proxies are covered in [Remote Access](docs/guide/remote-access.md).

### Link servers

```bash
riffet link invite             # on one server: print a link string
riffet link join <string>      # on the other: join (or paste it in Settings › Server links)
riffet link ssh devbox         # link over SSH when the ports are not reachable
```

Each server sets whether the other may operate it (off by default); removing the link on either side removes it for both. See [Server Links](docs/SERVER-LINKS.md).

<details>
<summary><strong>Additional supported backends and CLI path variables</strong></summary>

| Agent | CLI | Structured Chat | Live TUI | Mid-Turn Steer | Subagent View | Riffet MCP & Wakeups | Per-Chat Extension Toggle | @ Mention & Callable | Terminal Import / Resume | Team Member |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Cursor | `cursor-agent` | ✓ | ✓ | ✓ | ✓ | ✓ | — | work | — | ✓ |
| Antigravity | `agy` (`1.5.6+`) | ✓ | ✓ | — | ✓ | ✓ | — | work | — | ✓ |
| TRAE CLI | `traex` | ✓ | ✓ (native) | ✓ | ✓ | ✓ | MCP | consult, work | — | — |
| DeepSeek Harness | `dsh` (`0.2.0-rc.2+`) | ✓ | — | — | ✓ | — | — | work | — | — |
| Factory Droid | `droid` | ✓ | — | — | ✓ | ✓ | — | work | — | — |
| pi | `pi` (`1.4.0+`) | ✓ | ✓ | — | — | ✓ | — | work | — | — |

CLI executable paths can be set under **Settings → Models** (including `agy`) or via `CLAUDE_CLI`, `CODEX_CLI`, `RIFFET_CLI` (Cursor), `TRAEX_CLI`, `DSH_CLI`, `DROID_CLI`, and `PI_CLI`.

</details>

<details>
<summary><strong>Build from source</strong></summary>

Requires `pnpm` in addition to Node.js `>= 22.21.0`:

```bash
git clone https://github.com/riffable/riffet.git ~/.local/src/riffet
cd ~/.local/src/riffet
pnpm install && pnpm build

mkdir -p "$HOME/.local/bin"
ln -s "$HOME/.local/src/riffet/scripts/riffet.mjs" "$HOME/.local/bin/riffet"
```

`pnpm build` also prepares the native `riffet-mux` terminal host automatically (reusing an up-to-date binary, downloading the verified release binary when it was built from the same `crates/riffet-mux/` sources, or building them locally when Rust/Cargo is installed; without Rust it uses the release binary and says it is older than the sources; if none of those work it states clearly that terminals need `riffet-mux` and points to reinstalling the npm package or running `pnpm build:mux`). Run `pnpm build:mux` to manage it directly (`--source`, `--download`, `--check`), or set `RIFFET_MUX_BUILD=skip` to skip it during `pnpm build`.

Source builds on Linux and macOS also build [Riffet Process](docs/RIFFET-PROCESS.md) with Rust, a C compiler and Node development headers. Run `pnpm build:process` to rebuild it on its own. The published npm package includes the native binaries.

</details>

<details>
<summary><strong>CLI commands, completions, and defaults</strong></summary>

```bash
riffet                 # start the background server (if stopped) and open a browser
riffet start [--workspace .] # start in the background and register this directory (alias up)
riffet status          # show daemon status, listen address, state directory, and available updates
riffet pair            # generate a five-minute single-use pairing code and QR code (--url for tunnels)
riffet link            # link with another server: invite, join, ssh, list, rename, remove
riffet ssh <server>    # open a shell or run a command on a linked server
riffet stop            # stop the web server; live agent terminals keep running
riffet restart         # restart with the saved listener and auth settings
riffet logs -f         # tail server logs; tokens are redacted (--since, --scope)
riffet token           # print the access token to stdout (e.g. riffet token | pbcopy)
riffet url --login     # print a one-step browser login URL
riffet ls              # list conversations, this directory's project first (-a for all)
riffet resume          # continue a conversation in this terminal (searchable picker)
riffet doctor          # inspect the environment (--json for report, --compact to compact all databases and dedupe checkpoints; stop Riffet first)
riffet service install # start at login (launchd / systemd); also status, uninstall
riffet completion zsh  # tab completion for zsh, bash, or fish
riffet update --check  # check for a newer stable release
riffet update          # update an npm install or a clean source release checkout and restore the daemon
riffet restore         # restore a verified backup into an empty state directory (--backup)
riffet plugin --help   # develop, pack, install, manage sources, and diagnose plugins
```

Defaults: `http://127.0.0.1:4337/`, Cursor executable `cursor-agent`, private state directory `~/.local/share/riffet` (`0700` directory, `0600` secrets), no token on loopback. Overrides: `--port`, `--host`, `--cli`, `--state-dir`, `--workspace`, `--allow-host`; `--port`, `--host`, `--cli`, and `--state-dir` also read `RIFFET_PORT`, `RIFFET_HOST`, `RIFFET_CLI`, and `RIFFET_STATE_DIR`.

</details>

---

## Development

```bash
pnpm dev               # API server on :4317
pnpm dev:web           # Vite web workbench on :5173
pnpm typecheck
pnpm test
pnpm check:plugins
pnpm build
```

Native clients live in `apps/macos` and `apps/mobile`:

```bash
# Shared Kotlin Multiplatform & Android JVM tests (JDK 21+ and Android SDK)
cd apps/mobile
./gradlew :contracts:jvmTest :core:jvmTest :terminal:jvmTest :client:jvmTest :shared:jvmTest

# Native macOS app (macOS 15+, Xcode 26, JDK 17+, XcodeGen)
cd apps/macos
./scripts/build.sh dev        # build, install to build/Release, and relaunch
./scripts/release.sh          # build signed & notarized DMG
```

The checks to run before opening a pull request, and the npm packaging steps, are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

Design and operations documents under `docs/` are written mainly in Chinese:

- **Guides**: [Conversations, Models & Sessions](docs/guide/conversation.md) · [Cursor CLI & Custom Gateways](docs/guide/cursor.md) · [Workspace, Previews & Git](docs/guide/workspace.md) · [Remote Access](docs/guide/remote-access.md) · [Operations & Deployment](docs/guide/operations.md) · [Architecture](docs/guide/architecture.md) · [CLI Compat](docs/guide/cli-compat.md) · [Release & Distribution](docs/RELEASE.md)
- **Workflows**: [Team & Members](docs/TEAM.md) · [Member Packages](docs/MEMBER-PACKAGES.md) · [Webhooks](docs/WEBHOOKS.md) · [Task Board](docs/TASK-BOARD.md) · [Review & Orchestration](docs/ORCHESTRATION.md) · [Agent Calls](docs/AGENT-CALLS.md) · [Mid-Turn Steering](docs/STEER.md) · [Terminal Import & Handback](docs/TERMINAL-SESSIONS.md) · [Side Chats](docs/DISCUSSIONS.md) · [Model Chat](docs/QUICK-CHAT.md) · [Bookmarks & Highlights](docs/MARKS.md) · [Session Sharing & PDF](docs/SHARES.md) · [Usage & Throughput Stats](docs/STATS.md)
- **Surfaces & Channels**: [Design System](docs/design/system/README.md) · [Web](docs/WEB.md) · [macOS](docs/MACOS.md) · [Android & Mobile](docs/MOBILE.md) · [iPhone](docs/IOS.md) · [Mobile Terminal](docs/MOBILE-TERMINAL.md) · [IM Channels](docs/design/channels.md) · [Riffet Browser](docs/BROWSER.md) · [Studio](docs/CODE-STUDIO.md) · [Trace](docs/TRACE.md) · [Voice Input](docs/VOICE.md) · [Devices & Riffet MCP](docs/DEVICES.md) · [Server Links](docs/SERVER-LINKS.md) · [Themes](docs/THEMES.md)
- **Extensibility & Ops**: [Extensions](docs/EXTENSIONS.md) · [Plugin Guide](docs/PLUGINS.md) · [Plugin Architecture](docs/PLUGIN_ARCHITECTURE.md) · [riffet-mux](docs/RIFFET-MUX.md) · [Antigravity CLI](docs/ANTIGRAVITY.md) · [TRAE CLI](docs/TRAEX.md) · [Pi terminal](docs/PI.md) · [Updates](docs/UPDATE.md) · [Delivery](docs/DELIVERY.md) · [Sync](docs/SYNC-V3.md) · [Security Model](docs/SECURITY.md) · [Transport & Identity Security](docs/TRANSPORT-SECURITY.md)

## Acknowledgements and license

Visual design draws inspiration from [ZCode](https://github.com/zai-org/ZCode) and [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness); the DSH backend bridge adapts portions of DeepSeek Harness's MIT-licensed native interfaces with upstream notices preserved alongside the code.

Licensed under [Apache-2.0](LICENSE). Third-party notices are listed in [NOTICE](NOTICE); security vulnerabilities are reported privately as described in [SECURITY.md](SECURITY.md).
