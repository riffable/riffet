# Operations, deployment, and maintenance

> Chinese version: [operations.md](./operations.md)

Back to [README](../../README.md). This document covers startup flags, background execution and recovery, LAN and mobile access, and backup and updates.

## Startup

Riffet requires Node.js 22.21 or later, pnpm, and at least one native CLI already signed in or configured with API credentials on the host. Terminals and Cursor / CLI terminal views are hosted by the bundled `riffet-mux` process, so no separate tmux installation is required. For Cursor installation, see the [official documentation](https://cursor.com/docs/cli/installation). Codex requires a version with Unix socket App Server and `--remote` support. The DSH bridge is built and verified against `@deepseek-ai/dsh@0.2.0-rc.2`; older `0.1.x` versions are incompatible. The workbench reuses each CLI's own authentication, and you can also configure an executable path, folder, and server-side-only API key for individual profiles under **Settings › Agents and models**.

After installing the `riffet` shortcut command (see below), you can run it from any directory:

```bash
riffet                 # Start the background service and open the browser
riffet start           # Start the background service
riffet status          # Show status, URL, and data directory (--json for machine-readable output)
riffet pair            # Print LAN URLs, one-time pairing code, and QR code
riffet pair --json     # Machine-readable output (includes short-lived pairing credentials)
riffet stop            # Stop the Web server
riffet restart         # Restart with previous startup options; --wait-idle <sec> waits for running turns, --force restarts immediately
riffet logs            # View the last 100 log lines (tokens in login URLs are redacted)
riffet logs -f         # Follow logs; Ctrl+C to exit
riffet logs -n 30      # View the last 30 log lines
riffet logs --since 10m --scope codex,claude   # Filter by time and scope; --json outputs one object per line
riffet url             # Print the workbench URL
riffet token           # Print the access token (entered on the login page)
riffet url --login     # Print the login URL with token
riffet ls              # List sessions, with current directory's project first; -a for all, -n to limit, --json for machine-readable output
riffet resume          # Resume a session in the current terminal; opens a searchable picker, or accepts an ID or title
riffet service install # Start automatically at login; also service status and service uninstall
riffet update          # Check for and install updates; --check only checks
riffet completion zsh  # Shell completion; prints the line to add to your rc file when run in a terminal
riffet -v              # Print version
riffet doctor          # Check Node, riffet-mux/riffet-process, backend CLIs, port, and data directory
riffet doctor --json   # Output full environment and capability report
riffet serve           # Run in the foreground; Ctrl+C stops the Web server
riffet --help          # Show full usage
```

Running `riffet` alone is equivalent to `riffet open`. Misspelled command names prompt `"Did you mean …"`. `riffet` and `riffet-server` share the same entry point and default to `http://127.0.0.1:4337/`, `cursor-agent`, and persistent state directory `~/.local/share/riffet`. Changing your working directory does not switch data directories or add projects automatically; to add the current directory, pass `riffet start --workspace .`. If the server is already running, running `riffet` again reuses the existing instance and opens the page. CLI output is in English; `--no-color` disables color and honors `NO_COLOR` and `FORCE_COLOR`. Exit codes: `0` success, `1` failure, `2` usage error, `130` interrupted.

You can override defaults with `--state-dir`, `--port`, `--host`, `--cli`, `--workspace`, `--allow-host`, and `--trust-network`, or with the environment variables `RIFFET_STATE_DIR`, `RIFFET_PORT`, `RIFFET_HOST`, and `RIFFET_CLI`. `--state-dir` is a global option and can appear before or after a subcommand. Once listening succeeds, startup options are atomically saved to `<stateDir>/server-config.json`, while `daemon.json` only tracks the running instance. `stop` preserves the saved config so `start` and `restart` restore it. Explicit flags and environment variables override saved values, for example `riffet restart --host 0.0.0.0 --auth`. First-time startup binds `127.0.0.1` without requiring a token; any non-loopback `--host` automatically requires a token, controllable via `--auth` / `--no-auth`, where `--no-auth` is allowed only on loopback addresses. Invalid ports, unauthenticated LAN binding, or nonexistent workspace paths are rejected before stopping a running server. `start`, `status`, and `serve` do not print tokens or login URLs; run `riffet token` (prints only the token to stdout, suitable for piping to `pbcopy`) or `riffet url --login` to obtain a login URL. When a newer version is available, `status` and startup output include a one-line notice; background checks run at most once per day and can be disabled with `RIFFET_NO_UPDATE_NOTIFIER=1`. The token is read from `<stateDir>/access-token` even when the server is stopped.

`riffet doctor` outputs a grouped checklist under `Runtime`, `Agents`, `Server`, `Storage`, and `Plugins`: `✓` healthy, `!` usable with warnings, `✗` requires action, with a fix hint after each non-`✓` item. Checks cover whether the Node version satisfies `engines` in `package.json`, the bundled terminal host `riffet-mux` and native process module `riffet-process` (including binary freshness), whether the 5 core CLIs plus agent CLIs provided by enabled plugins resolve (including executable paths configured in **Settings › Agents and models**, plus sign-in status for plugin-provided Cursor), whether the target port is free (already held by this workbench counts as healthy), and whether the data directory is accessible only to the current user. Any `✗` item exits with code `1` for scripting. `--json` outputs the full environment and capability report along with the same checks, each carrying a `group` field. `--compact` compacts the databases (`workbench.db`, `journal.db`, `derived.db`) and deduplicates stored checkpoints; Riffet must be stopped first.

CLI commands live in `apps/server/src/cli/`; `scripts/riffet.mjs` is a thin wrapper that invokes `dist/cli.js` and is installed locally via a symlink at `~/.local/bin/riffet`. Recreate the symlink if you move the repository. On another Mac, build the project and link it (ensure `~/.local/bin` is in `PATH`):

```bash
mkdir -p "$HOME/.local/bin"
ln -s /absolute/path/to/riffet/scripts/riffet.mjs "$HOME/.local/bin/riffet"
```

Without the shortcut command, invoke `dist/cli.js` directly after building (same defaults as `riffet`, port 4337):

```bash
cd /path/to/riffet
pnpm install
pnpm build
node dist/cli.js start --cli cursor-agent
```

The start command prints the workbench URL without the token. Use `riffet url --login` when you need a login link; opening it exchanges the token for an HttpOnly session cookie and strips the token from the URL. Tokens, databases, and backups are stored in `~/.local/share/riffet` with directory mode `0700` and file mode `0600`.

```bash
node dist/cli.js status
node dist/cli.js stop
node dist/cli.js restart
node dist/cli.js doctor
node dist/cli.js doctor --json
```

Use `node dist/cli.js serve` to run in the foreground. `--state-dir`, `--port`, `--host`, and `--cli` override defaults; `--workspace /absolute/project/path` registers a project. Separate instances must use separate state directories and ports.

## Background execution and recovery

`start` launches the background server, and `stop` stops the Web server without terminating `riffet-mux` terminal hosts. Native Cursor and Shell terminals are held by standalone `riffet-mux` processes (`setsid` detached from the server process group, one Unix socket per terminal) that keep running while the server is stopped and reattach over the same socket on the next startup. The Claude TUI is also held by `riffet-mux`; after server recovery, Riffet performs a read-only check of the existing terminal state and keeps treating the session as busy while it is still running or its state is uncertain. When reopening the session, the workbench confirms the terminal is idle before restarting it and resuming the same native session so hooks reconnect. Codex persists the App Server's actual Unix socket path; stopping the Web server only disconnects the client while leaving native tasks, subagents, and terminals running, and the next startup reuses the same writer instance and restores event and approval subscriptions. A replacement instance is started and resumed by thread ID only if the saved socket no longer exists or refuses connections; an error from a still-live instance never spawns a second writer. The DSH bridge stops with the Web server and resumes by native session ID. A delivery boundary is persisted before the first backend write, so browser disconnects and server restarts never automatically resend prompts with unknown outcomes; unsubmitted queued items should be reviewed before continuing.

Upgrading the database schema to v2 removes sessions, runs, and events left behind by the removed ACP backend and drops the ACP-only `interactions` table; native sessions, projects, and settings are unaffected. The migration runs once; on failure it keeps the previous schema version and retries on the next startup.

After a host reboot, `riffet-mux` host processes no longer exist. The workbench marks those terminals as exited so you can open a new terminal or resume the session through the native history picker. Machine sleep and network interruptions can affect model requests; check task status after waking.

When resuming a session through the native history picker, titles are backfilled from `"Untitled"`: `plugins/riffet/cursor/title-watcher.ts` watches only that terminal's output, infers which remote session ID you selected from markers such as `session id:`, and takes a conservative line of text as a fallback title. Manually edited titles are never overwritten, and the observation window is capped at 2 minutes. Because the CLI's session store uses a private format without titles, this title is always inferred from terminal text rather than claimed from a structured list.

Start at login (`launchd` on macOS, `systemd --user` on Linux):

```bash
riffet service install --cli cursor-agent
riffet service install --refresh-environment   # Re-snapshot environment after installing a new CLI or Node
riffet service status
riffet service uninstall
```

The login service runs the built CLI and preserves the `PATH` captured at installation. Reinstall the login service if you relocate Node or move the repository. On Linux, user services run only while logged in; run `loginctl enable-linger $USER` to keep the service running after logout.

`riffet start`, the login service, and the Mac-app-managed server all append output to `<stateDir>/server.log`, with each line prefixed by an ISO timestamp. When the log exceeds 10 MB, the server copies it to `server.log.1` and truncates the active file, keeping at most those two files with mode `0600`.

When the event loop blocks for 1 second or more in a single stall, or 3 times within one minute, the server captures a 30-second CPU profile to `<stateDir>/diagnostics/stall-<timestamp>.cpuprofile` (at most once per hour, keeping the latest 3 files, containing code locations only) and logs the file path along with the top 5 functions by self time. These files can be loaded in the Chrome DevTools Performance panel.

## Phone and another computer

For cross-network access, hostnames, reverse proxies, and client connection steps, see [Remote access](remote-access.en.md).

First-time startup listens on localhost only. To expose an existing instance to the LAN and generate pairing details:

```bash
riffet restart --host 0.0.0.0 --auth
riffet pair
```

For a first-time deployment, you can also run `riffet start --host 0.0.0.0`; the CLI enables authentication automatically. Running `start` while already running reuses the existing instance; use `restart` to change the listening address.

`riffet pair` fetches addresses from the running instance and issues a single-use pairing code valid for 5 minutes, printing a QR code in the terminal. Run it again for each new client:

| Client | Connection method | Stored identity |
| --- | --- | --- |
| Local Mac app | Reads local server info automatically and pairs | Device credentials in system Keychain |
| App on iPhone / Android / another Mac | Scans QR code or enters URL and pairing code; can save and switch multiple servers | Per-client device credentials |
| Local / LAN Web | Opens URL and enters pairing code on the login page | HttpOnly cookie; preserves CSRF, SSE, and WebSocket auth |

Web still supports the admin login flow via `riffet token` and `riffet url --login`. Browsers and native clients connected with pairing codes can be revoked from the device list; revocation immediately closes that device's active live streams and terminal connections and rejects subsequent requests and pending terminal input without affecting other devices. The master token never enters QR codes, and browsers do not store device bearer tokens in `localStorage`.

`riffet pair --json` returns `localUrl`, `urls`, `code`, `expiresAt` (Unix milliseconds), and `qrPayload` (v1 JSON string). Treat this output as sensitive and share it only with the client being paired. `riffet status` is read-only and does not generate a pairing code. When bound to loopback only, `pair` clearly instructs you to enable LAN listening first instead of printing an unusable QR code.

Local and LAN entry points on the same instance share databases, projects, native sessions, settings, device management, and live events. Address advertisement follows the active listener: a specific IP advertises only that interface, while `0.0.0.0` offers valid IPv4 and Bonjour candidates; on multi-homed hosts, choose an address reachable by both sides. Because the current Bonjour library cannot filter address records by a specific bound IP, binding to a specific IP disables mDNS advertisement, though manual connection still works. Host, Origin, Cookie/device auth, and CSRF checks remain enforced.

LAN HTTP does not encrypt traffic in transit. Across networks, use a trusted private network, SSH forwarding, or an HTTPS reverse proxy; add the hostname via `--allow-host` and configure the proxy to preserve `Host` and forward WebSocket upgrades. Pairing info generated behind an allowed HTTPS front door uses that hostname, scheme, and port rather than applying the proxy port to LAN addresses.

A normal `riffet restart` restarts only the server process. Cursor's `riffet-mux` hosts and underlying processes keep running, and messages still in flight without a receipt remain in the journal so recovery does not resend them automatically. Running Cursor sessions do not block a restart; recovery boundaries for other backends are described in the section above. The startup entry point normalizes caller agent environments and resolves the user's toolchain `PATH`.

`scripts/riffet-restart.sh` is a legacy operations helper that also waits for all running sessions, verifies LAN health, and keeps its own host/port defaults. Its waits are more conservative than the server lifecycle itself and are unnecessary for routine restarts; use `riffet restart` day to day.

## Backup and updates

**Create backup** in Settings saves an online SQLite snapshot, attachments, checkpoints, workbench settings, native backend configs, the access token, the independent cookie signing key, and config backups, generating a checksum for each file. The backup directory uses private permissions and may contain sensitive values from historical code and configs.

Backups exclude full project worktrees, each CLI's own auth and native session stores, running processes, and `riffet-mux` sockets. Projects and native history remain managed in their original locations.

Restore requires an empty state directory:

```bash
riffet restore --backup /absolute/backup/directory --state-dir /absolute/empty/state
riffet start --state-dir /absolute/empty/state --cli cursor-agent
```

Restore validates the manifest, file paths, symlinks, and checksums, and writes nothing to the target directory if corruption is detected. Create a backup before upgrading the workbench. Older workbench versions refuse to open databases created by newer versions.

Release updates compare only stable `vX.Y.Z` tags in the source clone's `origin`:

```bash
riffet update --check                 # Read-only check
riffet update --check --json          # Machine-readable output
riffet update                        # Update standalone Server / Web
riffet update --app --configuration Debug  # Update the Mac app in the clone with a specific build configuration
```

Automatic updates require a clean working tree, `HEAD` pointing to a release tag, and no other instance using the same clone. The standalone server stops first, installs dependencies and builds, restores the original config, and verifies the tag and commit from the health endpoint. Before updating the Mac app, stop its managed server inside the app and quit the app; copies installed outside the clone must be replaced manually. Any failed step and recovery commands are saved to `.riffet/update.log`, without automatic stash, reset, or rollback.

Web **Settings › About** checks for server updates; Mac **Settings › About** checks for app updates directly via local Git without requiring the server to be running. For build identity, release rules, and recovery boundaries, see [Update mechanism](../UPDATE.md).

## Versioning and releases

Server, Web, macOS, iPhone, and Android share one version number defined solely in the root `package.json`:

- `version`: `MAJOR.MINOR.PATCH` for stable, `MAJOR.MINOR.PATCH-beta.N` for beta; no leading zeros or other pre-release suffixes. Apple `MARKETING_VERSION` uses only the three-part integer version.
- `buildNumber`: formatted as `yyMMddNN` (for example `26101601` for the 1st build on 2026-10-16), also used as Android `versionCode` and Apple `CFBundleVersion`. Both platforms reject downgrades, so `buildNumber` must only increase, up to 99 builds per day.

Android builds read `package.json` directly. Because XcodeGen cannot read JSON, `MARKETING_VERSION` and `CURRENT_PROJECT_VERSION` in both `project.yml` files are synced by script—do not edit them by hand.

```bash
pnpm version:bump                # Keep version, generate the next buildNumber (for repackaging only)
pnpm version:check               # Verify all clients match package.json (run in CI)
pnpm release:notes               # List user-facing commits since the last release for changelog prep
pnpm release:prepare 0.8.0       # Run preflight checks, bump version, finalize changelog, commit, and tag (beta: 0.8.0-beta.1)
git push origin main v0.8.0      # Trigger the release workflow
```

Changelogs are split between `CHANGELOG.md` (English) and `CHANGELOG.zh-CN.md` (Chinese), updated in their Unreleased sections during development. Pushing a tag triggers `.github/workflows/release.yml`, which first runs `build-mux` to build `riffet-mux`, `riffet-task`, and `riffet-process` native binaries for all four platforms, then builds the npm package, APK, and macOS DMG, creates a draft release, runs smoke tests, and publishes (stable releases require manual approval). For version bump rules, channels, per-platform artifacts, signing materials, and rollback procedures, see [Versioning, releases, and distribution](../RELEASE.md).

Published tags remain immutable. Source fixes require bumping the version and creating a new tag. When repackaging the same version for packaging fixes only, run `pnpm version:bump` to advance the build number without moving the existing tag; repackaging does not constitute a new release on the Git source channel.

Riffet is licensed under Apache-2.0 (`LICENSE` and `NOTICE` at the repository root). Third-party notices are generated during build rather than maintained by hand: `pnpm build` writes `dist/THIRD_PARTY_NOTICES.md` (versions, licenses, and full license and NOTICE texts) from the npm packages actually bundled into Web, share pages, previews, and chart assets plus the production dependency tree in `dist/runtime-package.json`; the Mac bundle places it in `server/bin/` alongside Node's license. Swift packages and RiffetKit's Kotlin dependencies used by the native app are recorded in `apps/macos/Riffet/Resources/Acknowledgements.md`; update it when adding dependencies, as CI checks for omissions via `apps/macos/scripts/check-acknowledgements.mjs`.

## Live environment probes

Live probes run against an isolated temporary workspace:

```bash
pnpm exec tsx scripts/probe-native-startup.ts
pnpm exec tsx scripts/probe-native-store.ts <project-dir>
```

The first launches real CLIs and verifies startup arguments and readiness detection; the second performs read-only checks on CLI session-store parsing assumptions. Neither invokes real models or modifies existing projects, and output contains no keys.
