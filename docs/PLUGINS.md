# Plugin developer guide

> 中文版：[PLUGINS.zh-CN.md](./PLUGINS.zh-CN.md)

Write a Riffet plugin package: declare what it provides, decide the trust level it runs at, and pack and install it. For built-in plugin interfaces and mechanics, see [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md). For design trade-offs, see [plugin-system.md](design/plugin-system.md). This guide documents implemented features only; the Agent protocol is experimental and covered in the final section.

The SDK package name is unified as `@riffet/plugin-api`. For legacy package import migration and unchanged protocol names, see [Naming and compatibility](PLUGIN_ARCHITECTURE.md#命名与兼容).

## Quick start

Create a speech provider that plays a short local test tone. Omit `--template speech` to use the default `basic` template.

```sh
riffet plugin init my-voice --template speech
cd my-voice
riffet plugin check
riffet plugin pack
riffet plugin dev
```

`check` builds from source and validates the package without executing plugin code. `dev` links trusted code to the local Riffet host and reloads it after successful builds. `pack` creates an installable archive. Use `dev` only with code you trust.

`init` copies the Riffet installation’s `@riffet/plugin-api` and `@riffet/contracts` tarballs into `vendor/` and adds relative `file:` development dependencies. The quick start works offline without `npm install`. Run `npm install` for SDK runtime imports, editor types or standalone TypeScript checks and packaging. Third-party dependencies may require network access. Commit `vendor/` and the lockfile for CI.

Use `riffet plugin sdk <directory>` to export the bundled server SDK, contracts, and Web SDK tarballs into an empty directory. `riffet-plugin init` delegates to the Riffet CLI.

To build against SDK changes in a local Riffet checkout, first run `pnpm build:plugin-sdk` there. Then pass `--sdk <path-to-riffet-checkout>` to `riffet plugin check`, `dev`, or `pack`. The flag uses that checkout's built SDK for bundling for the current command only. It leaves the lockfile untouched. Run `tsc` separately against the SDK installed in your plugin.

Create a local plugin with `riffet plugin init ./my-plugin`. Add `--template speech` for a speech provider. Then build, link, and pack it from its directory:

```sh
riffet plugin dev ./my-plugin
riffet plugin pack ./my-plugin --out /tmp/my-plugin.tgz
riffet plugin install /tmp/my-plugin.tgz
```

`dev` watches and rebuilds the package; remove its persistent development link with `riffet plugin unlink <id>`. Add `--yes` or `--grant <capability,...>` when installing packages that request capabilities. Development code executes inside the server process with Riffet's permissions; when the server is stopped, `dev` only registers the directory so it takes effect on the next start without launching a separate server.

The smallest package is a directory containing `riffet-plugin.json` plus the files it references.

### Reference implementations

Each extension point and static declaration has a row below. Built-in plugins live in `plugins/riffet/` and ship with the app; optional official plugins are maintained in the separate [riffable/riffet-plugins](https://github.com/riffable/riffet-plugins) repository. `pnpm check:plugins` checks every key in `Contributions` and `PluginDeclarations`, and every value in `COMMAND_MENUS`, against this table. Local reference directories must exist and use the item; external official links and rows explaining why no implementation exists are not source-checked.

| Extension point or static declaration | Reference | Start reading |
| --- | --- | --- |
| `agentBackends` | `plugins/riffet/cursor`, `plugins/riffet/antigravity` | Complete CLI drivers with sessions, streaming, interrupts, and history |
| `accountSummary` | `plugins/riffet/codex-account` | Built-in account plugin generates a quota summary from host-bound read-only snapshots, reusing `page` for details. See [codex-account-plugin.md](design/codex-account-plugin.md) |
| `modelSources` | [riffet.litellm](https://github.com/riffable/riffet-plugins/tree/main/plugins/litellm) | Gateway adapter (`role: 'adapter'`), asynchronous model discovery, and quota (`usage`) |
| `views` | `plugins/riffet/canvas`, `plugins/riffet/trace`, `plugins/riffet/code-studio`, `plugins/riffet/browser` | Session view, trace, top-level page, and sidebar implementations |
| `queries` | `plugins/riffet/speech-output`, [riffet.github](https://github.com/riffable/riffet-plugins/tree/main/plugins/github) | Structured query handlers for synthesis and repository data |
| `assistantEvents` | None yet (no plugin in the core repository emits events; an external finance plugin is the first consumer) | Manifest declares topics; in-process runtime calls `host.assistant?.emit` |
| `approvals` (runtime, no manifest declaration) | None yet (no plugin in the core repository requests approvals) | In-process runtime uses `host.approvals?.request` to place pending write operations into Inbox, and implements `Contributions.approvals.decide(id, actionId, context)` outside `contributes` to execute the user's choice. See [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md) |
| `assistantPack` | None yet (same as above) | Place a Claude Code plugin folder under `assets/` in the package. See [ASSISTANT.md](ASSISTANT.md) §8.2 |
| `commands` | `plugins/riffet/canvas` | Commands in the command palette and plugin views |
| `commands.menus: message` | `plugins/riffet/translate` | `translator.ts`: reads `context.message`, returns `text` |
| `commands.menus: selection` | `plugins/riffet/translate` | `translator.ts`: reads `context.selection`, returns `text` |
| `modelUses` | `plugins/riffet/translate` | Declaration in `index.ts` and call with `use` in `translator.ts` |
| `tasks`, `taskProviders` | [riffet.android](https://github.com/riffable/riffet-plugins/tree/main/plugins/android) | Gradle, Logcat, and configuration task providers |
| `appearance` | [riffet.appearance-paper](https://github.com/riffable/riffet-plugins/tree/main/plugins/appearance-paper), [riffet.icon-packs](https://github.com/riffable/riffet-plugins/tree/main/plugins/icon-packs) | Palettes, fonts, backgrounds, presets, and icon packs |
| `diagrams` | None yet (optional diagram plugins are maintained in a separate plugin repository) | Pure static browser script; see [Offline diagrams](#offline-diagrams) |
| `avatarStyles` | `plugins/riffet/avatars` | `seal.ts`; for the DiceBear style pack, see [riffet-plugins / avatars-dicebear](https://github.com/riffable/riffet-plugins/tree/main/plugins/avatars-dicebear) |
| `agentTools`, `channels`, `page` | `plugins/riffet/browser` | `activate.ts`, `page.ts` |
| `actions` | `plugins/riffet/browser` | `run` actions; `device-flow` has no public reference yet because there is no real scenario independent of a specific service |
| `status`, `doctorChecks`, `services` | `plugins/riffet/cursor` | `index.ts`; `services` only has a provider so far |
| `imChannels` | `plugins/riffet/channel-feishu` | Declarations in `index.ts`; `provider.ts`: connection, turn rendering, interactions, and setup configuration; for the Telegram plugin, see [riffet-plugins / channel-telegram](https://github.com/riffable/riffet-plugins/tree/main/plugins/channel-telegram). Gating, binding, and sessions are handled by the core channel layer ([channels.md](design/channels.md)) |
| `mailProviders` | None yet (the first implementation is `feishu-mail` in a separate internal plugin repository; a public reference will be added once a second provider lands) | `packages/plugin-api/src/mail-provider.ts`; core manages state, HTML sanitization, inbox approvals, and the `riffet.mail` tool group in `apps/server/src/mail/`, with the Web UI in `apps/web/src/app/mail/` |
| `codeHostingProviders` | None yet (the default GitHub adapter is built into core; the first external plugin implementation is `codebase` in a separate internal plugin repository) | `packages/plugin-api/src/code-hosting-provider.ts`; core manages remote repository matching, MR/CI, inbox approvals, and the `riffet.code_hosting` tool group in `apps/server/src/code-hosting/`, with the Web UI in `apps/web/src/app/code/` |
| `speechRecognizer` | [riffet.speech-local](https://github.com/riffable/riffet-plugins/tree/main/plugins/speech-local) | Local `sherpa-onnx` recognizer with model installation and lifecycle handling ([VOICE.md](VOICE.md) §5) |
| `speechOutput` | `plugins/riffet/speech-output` | The answer menu reads aloud using a device voice by default. The built-in plugin also supports opt-in synthesis on this server or an authorized peer. |
| `sharePublisher` | [riffet.share-s3](https://github.com/riffable/riffet-plugins/tree/main/plugins/share-s3) | S3-compatible publisher with deploy, find, remove, verify, and public URL handling; requires explicit trust |
| `runtimeHooks` | None yet ([riffet-plugins / request-recorder](https://github.com/riffable/riffet-plugins/tree/main/plugins/request-recorder) is written but not yet listed: core currently only invokes runtime hooks in Codex-family runtimes, the Claude driver is not wired up yet, and hooks do not receive the resolved model source address) | — |

```
my-plugin/
  riffet-plugin.json
  server/index.mjs        Optional, server entry
  assets/…                Optional, icons, palettes, fonts
```

## Management entry points

Open **Plugins** from the Workbench sidebar. On Web, the left side selects Installed, Updates, Attention, or Marketplace sources. The main pane switches categories by the [nine locations](design/system/plugins.md#13-插件列表) where plugins appear. Search covers all categories within the current scope. Disabled plugin cards remain in their original category.

Each card shows the plugin logo, name, source, version, and summary, with direct actions to enable, disable, install, or update. Opening an installed card navigates to the plugin's own page, or to its Overview when it has no page. "Manage plugins" inside a view opens management directly, and model settings link directly to the corresponding configuration page.

Multi-server classification is Type B: catalogs, install records, and actions belong to the current entry server. On Mac (Type M), the native plugin management page retains its existing layout.

Details are organized into three tabs (matching [plugin details](PLUGIN_ARCHITECTURE.md#插件详情) and the Web/macOS UI): **Overview** shows the README/summary, static declarations, and entry points; an optional **Settings** tab (or a plugin-defined tab title, shown when the plugin declares a page, `settings` fields, or a `settings` view, and omitted otherwise) hosts host status and extension sections, plugin fields, sign-in, and dedicated configuration subpages; **Management** hosts publisher, version, source, plugin ID, permissions, enablement policy, version switching, uninstall, and data deletion, with **diagnostics directly below** (status, compatibility, dependencies, logs, run diagnostics, reload, and immediate handling while waiting for running tasks to finish). Cursor's provider and CLI management are configuration subpages provided by the plugin, separate from Riffet's package management. Static declarations remain visible after a plugin is disabled, and unsaved fields are protected when switching tabs or configuration subpages.

"Uninstall plugin" at the top of Management applies to installed packages and development packages; built-in plugins cannot be uninstalled. Uninstalling a development package keeps its source directory, settings, and data, and persistently excludes that directory from auto-discovery on the current server; explicitly re-linking the same directory restores it. Uninstalling an installed package keeps its settings and data.

Pausing or resuming all external plugins is a server-level action in the list toolbar. Installation and enablement apply to the currently connected server; appearance selection and view ordering are client preferences.

Saving settings uses `configRevision` to avoid overwriting changes from another client; on conflict, re-read before editing. Recovery mode pauses external plugins while preserving their original enablement policies and persists across restarts. When the server cannot start normally, run `riffet plugin recovery on`, investigate, and run `riffet plugin recovery off` to restore prior policies. `riffet plugin diagnostics <id>` and `riffet plugin reload <id>` operate on the running server.

Besides local packages, plugins can be installed by ID from plugin marketplaces (the public source and user-added sources); see [Plugin marketplace](#plugin-marketplace). Signed publisher verification and remote auto-updates are not enabled yet.

## Speech synthesis providers

Start with the [minimal example](../packages/plugin-api/templates/speech/README.md). Enable Speech output, install and enable the provider, then select the voice under Voices and models. The example produces a short test tone without credentials or downloads. For an existing service, configure [OpenAI-compatible speech](https://github.com/riffable/riffet-plugins/tree/main/plugins/speech-openai) with an HTTPS URL, API key, model and voice. The service receives the text and may charge for synthesis.

Declare `"requires": [{"id":"riffet.speech-output"}]` and `"activation":["startup"]` in the server plugin manifest. Keep `apiVersion: 1`. Use SDK 1.1.0 and contracts 0.7.0 from the same host release. Providers register voices without adding a message menu or declaring `speechOutput`.

```ts
import type { Plugin, SpeechProvider, SpeechProviderService } from '@riffet/plugin-api';

export function activateWith(provider: SpeechProvider): Plugin['activate'] {
  return async (host, scope) => {
    const service = host.services?.get<SpeechProviderService>('riffet.speech-output', 'providers', '^1');
    if (!service) throw Error('Speech output service unavailable');
    scope.onDispose(await service.register(provider));
    return {};
  };
}
```

Use stable [provider and voice IDs](../packages/plugin-api/src/speech.ts). Assign a new voice ID when changing destinations requires renewed consent. Store credentials in secret fields. An isolated plugin uses `processing: 'external'` and `input: 'segment'`, with the `network` capability if needed. Local inference, incremental input and model installation require a trusted in-process provider. External voices cannot be shared with linked servers.

`createSession` handles a segment. In-process providers can also implement `createReplySession` (service 1.1) for a single session across the reply. Writes may split words and total at most `SPEECH_OUTPUT_BUDGET.maxSpokenChars` UTF-16 units. The provider chooses inference boundaries and may retain acoustic context until close. Older hosts continue using `createSession`.

In reply mode, two newlines separate paragraphs or headings. A single newline marks a hard line break or the next item in a compact list. A write can split a separator. Choose pauses after joining the text, accounting for silence already in the audio.

The host drains `audio` concurrently with writes and calls `flush()` once. Return raw 24 kHz mono PCM16LE without a WAV header, in positive even-sized blocks up to `SPEECH_OUTPUT_BUDGET.maxChunkBytes`. Abort upstream work on cancellation and support `close()` after cancellation. Disabling the plugin or changing its settings revokes its registrations and active playback.

The SDK check runs one real sample, which may incur charges. It neither saves nor plays audio. It reports first packet latency in milliseconds, synthesis time divided by audio duration, and the extra startup buffer in milliseconds needed to avoid underruns. Compare a cold start with a run after `warm`. A ratio below 1 means generation outpaces playback.

```ts
import { checkSpeechProvider } from '@riffet/plugin-api/tooling';

const metrics = await checkSpeechProvider(provider, {
  voice: provider.voices[0].id, text: 'Hello, world.',
});
console.log(metrics.firstAudioMs, metrics.rtf, metrics.bufferMs);
```

## Manifest

`riffet-plugin.json` is a JSON object. Packing and installation share manifest schema validation and package resource checks; invalid packages are rejected on both paths with explicit reasons.

| Field | Description |
| --- | --- |
| `id`, `vendor`, `name` | Required. `id` is `<vendor>.<name>`, using lowercase letters, digits, `-`, and `.`, up to 64 characters. Default sandboxed installs cannot use the `riffet.` namespace; local explicit trusted installs may keep an official external package identity, but no install may share an ID with a built-in or development package. |
| `apiVersion` | Required integer within the host-supported range [`PLUGIN_API_MIN_VERSION`, `PLUGIN_API_VERSION`] (currently both `1`). Packages outside the range are not loaded, with both bounds reported in the reason. |
| `defaultEnabled` | Required: `true`, `false`, or `"auto"` (delegated to `detect()` on the server entry). |
| `requiresTrustedHost` | Optional boolean requiring explicit trusted installation to use host CLIs, processes, or other in-process interfaces; declaring it does not grant trust by itself. |
| `activation` | Optional array of events: `startup`, `command`, `model-source`, `task`, `view`. Defaults to activating on startup; other events require matching static declarations, and model sources must declare protocols. Enablement and running state are represented separately by `enabled` and `active`. |
| `version` | Required for standalone packages, semver; the same version must not change contents. |
| `title`, `description` | `LocalizedText`: BCP-47 tags mapped to strings, such as `{ "zh-Hans": "…", "en": "…" }`; falls back to `name` when missing. |
| `icon` | Optional, e.g., `{ "svg": "assets/icon.svg" }`. Brand icon shown in Plugins; may include color. Must be a UTF-8 SVG inside the package, up to 64 KiB. Served from `GET /api/plugin-icons/<plugin-id>` when installed and remains available when disabled. |
| `settings` | `[{ key, label, kind: "text" \| "secret" }]`. Text values are visible on the plugin management page; plaintext secret values are never returned with settings—only whether a value is set and a masked suffix, with on-demand reveal in plugin management. |
| `requires` | `[{ id, optional? }]`: the plugin stays disabled while a required dependency is disabled; circular dependencies are rejected; when an optional dependency comes online or goes offline, this plugin stops and restarts. In-process built-in, development, and trusted installed packages may provide runtime `services: { [name]: { version, ...methods } }`. Dependents fetch the object with `host.services.get(providerId, name, semverRange)`: returns `undefined` if the provider is off, version mismatches, service is absent, or an optional dependency is missing; throws if the provider is not listed in `requires`; calls carry no extra permissions. Sandboxed installed packages neither provide nor read services, and `host.services` is absent. |
| `hostApi` | `{ server?, web?, agent? }`, semver ranges checked against the host's `PLUGIN_API_VERSION`, `PLUGIN_WEB_API_VERSION`, and `AGENT_PROTOCOL_VERSION`. Incompatible entries are skipped, with the reason shown in plugin management. |
| `dataVersion` | Data format version stored by the package in its state directory; see [Versions, rollback, and data](#versions-rollback-and-data). |
| `capabilities` | Capabilities requested by the package; see [Capabilities and authorization](#capabilities-and-authorization). |
| `executables` | `string[]`, up to 8 unique command names, each matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` (no paths, slashes, or spaces). Coupled bidirectionally with `process.exec`: listing commands requires requesting `process.exec`, and requesting `process.exec` requires listing commands; otherwise the package is invalid. These names are displayed to the user during authorization; see [Capabilities and authorization](#capabilities-and-authorization). |
| `entries` | `{ server?, web? }`, package-relative paths. `server` is a `.js/.mjs/.cjs/.ts` module default-exporting `{ detect?, activate(host, scope) }`. `web` is a bundled single-file script running in an isolated frame (see [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md#自定义视图); the page includes the shared `--riffet-*` base stylesheet tokens). |
| `contributes` | Static declarations, detailed below. Read without executing package code, so they remain listed while the plugin is disabled. |

The `Contributions` object returned by the server entry (`modelSources`, `taskProviders`, `actions`, `status`, `doctorChecks`, `agentBackends`, etc.) provides the runtime implementations for extension points; interfaces are defined in `packages/plugin-api/src/index.ts`. `contributes.modelSources` in the manifest declares protocols, overrides, and sign-in entry points, and `contributes.actions` declares action labels and kinds so first sign-in does not require failing once first. Runtime implementation and static declaration are distinct: declarations tell clients what exists, while implementations actually provide it.

`riffet.cursor` provides a `usage` service (`1.0.0`): `read(): Promise<{ records: RecordedUsageObservation[] }>` returns persisted turn metering, and `subscribe(listener: () => void): () => void` notifies readers to re-read. Types are exported from `@riffet/plugin-api/kit`. Each record ID is determined by backend, native session, and native turn, with `coverage` set to `complete`, `partial`, or `conflict`. Use only `complete` records for exact stats; missing fields are not zero, and conflict records must not be summed. `inputTokens` excludes both cache counts, `outputTokens` includes `reasoningTokens`, and `requestedModel` is tracked separately from actual `model`. The service contains metering metadata only, never prompts, message bodies, or connection credentials.

Cursor stream metering is written to `cursor-usage/` in the state directory after the CLI reports turn completion, and queue files are deleted only after writing to the stats ledger succeeds. Backfill runs at startup and periodically in the background without requiring a session UI to be open. Interruptions without final counts remain unknown, and older CLIs or processes without the stream collector loaded do not guarantee coverage. Main Agent and subagents are metered independently; turn totals override text-based estimates for the same execution attribution and are not used as per-response speed samples.

Because model source IDs are stored in profiles alongside API keys, sandboxed packages may only provide `<plugin-id>.<name>` (lowercase letters, digits, hyphens, up to 64 characters total); otherwise activation fails. It cannot collide with built-in source IDs or other packages. The `gateway-models` sample uses `` `${host.id}.gateway` ``. Built-in, development, and trusted installed packages only need to avoid colliding with existing IDs, so migrated official model sources retain their legacy IDs.

Model sources may implement `usage(overrides): Promise<NativeBackendUsage>` to read account quota and model status matching the profile's endpoint and credentials. The host activates and prepares the model source first, then passes the same `apiEndpoint` / `apiKey` overrides as `resolve` and `catalog`; the plugin implements read-only gateway calls, requiring `network` for network access. Return values reuse `NativeBackendUsage` from `@riffet/contracts`: account windows go under `account.windows`, model-specific quotas go under `models` keyed by catalog ID, and `usedPercent` is 0–100. Profiles with a selected model source do not fall back to reading CLI sign-in account quotas; when a source does not implement `usage`, no quota is shown. The host coalesces concurrent reads and caches them for 30 seconds, invalidating the cache when plugin settings, credentials, or enablement change. Sandboxed packages read through the same RPC with field validation; existing plugins do not need to implement this method.

An active source can implement a local `status()` returning `{ state, message? }`. Use `configured`, `unconfigured`, `signed-in`, `sign-in-required`, or `unavailable`. Keep credentials out of messages. Avoid network calls and process launches. A declarative page alone qualifies for on-demand `view` activation.

A usage window may include `amount: { remaining, limit, unit }`. Use nonnegative decimal strings and a currency code or provider unit. Set `credits.unit` for a separate balance alongside windows. A nonnegative `costMultiplier` in `usage.models` takes precedence over the catalog rate.

Sources sharing an entire usage report within one plugin may return the same non-secret account identifier from `usageKey()`. Return `undefined` to skip caching when identity is unknown. Explicit endpoint or key overrides remain isolated by connection.

For cross-client compatibility, percentages, `windowMinutes`, and `quota.remaining/limit` must be non-negative Int32 integers, with `windowMinutes` strictly positive; `dailyQuota.remaining/limit` may be non-negative finite decimals, and balances may be finite decimals. Timestamps must be UTC ISO 8601 (`Z`), though the isolated host also accepts offset timestamps and normalizes them to UTC. Incompatible values fail the read rather than being silently rounded.

## Declarations

Every declaration ID in `contributes` is `<plugin-id>/<name>` (lowercase letters, digits, `.`, `-`, up to 64 characters) and must be unique across all plugins. Invalid packages are not loaded, with reasons shown in plugin management and `riffet doctor`. Invalid known members (types, IDs, namespaces, duplicates, versions, etc.) and unknown `capabilities` names reject the package; other values unrecognized by the host (view locations, clients, renderers, `when` condition keys, `activation` events) only skip that individual item—with reasons recorded in both places—while loading the rest. `pack` and `check` fail strictly on all of these values. Agent IDs are an exception; see below.

| Kind | Fields | Description |
| --- | --- | --- |
| `views` | `id`, `title`, `icon?` (`{ svg?, sfSymbol? }`: `svg` is a 24×24 Lucide-style stroke SVG inside the package up to 64 KB, served at `GET /api/view-icons/<view-id>` (`VIEW_ICON_ROUTE`), where Web extracts shapes and redraws them with host stroke and text colors, falling back to a generic icon if `transform` or a different `viewBox` is present; `sfSymbol` is for Mac), `locations`, `defaultLocation?`, `clients` (`web`, `macos`), `instances` (`single`, `per-session`, `per-project`), `when?`, `renderer?`, `files?` (`{ extensions }`, lowercase without leading dot, up to 32) | Workbench views. Locations come from `session-view`, `sidebar`, `panel`, `main`, `navigation`, `settings`, `file`. `file` is an alternate view for an open project file in the file viewer: it must declare `files.extensions`, appears in "More actions" only for matching extensions, creates one instance per file, and receives the file in `ViewContext.path`. `main` (with `instances: 'single'`) appears as a top-level Workbench page under sidebar "More", where users can pin and reorder it in Settings › Sidebar. `renderer` may be `tasks`, `list`, `form`, or `detail`, rendered by the Web/Mac host and reusing the package's declared commands without a custom Web entry. `requires` declares client capabilities; when a client sends its capability set, the server drops views missing required capabilities, while older clients that do not send capabilities show why the view is unavailable (see [Cross-client adaptation](#cross-client-adaptation)). Custom views in non-built-in packages are limited to `session-view`, `sidebar`, `file`, or single-instance `main`. |
| `queries` | `[{ id, title? }]` | Read-only queries for the package's views to fetch structured data. Runtime code provides `queries: { [id]: { run(context) } }`, invoked via `POST /api/integrations/:id/queries/:name` and the `plugin.query` bridge call, with a 1 MB response limit and 30-second timeout. When server data changes, call `host.views.invalidate(topic?)` to notify mounted views to refresh on demand. |
| `assistantEvents` | `[{ id, title, description }]` (up to 16 items; `title` and `description` are `LocalizedText`) | Events a plugin can emit to Assistant, with `id` formatted as `<plugin-id>/<name>`. Assistant reads topics declared by enabled plugins via the `workbench.assistant_events` capability and uses them as `{ kind: 'plugin-event', topic }` delegation triggers. At runtime `host.assistant?.emit(topic, payload?, { key? })` throws 403 `PLUGIN_ASSISTANT_EVENT_UNDECLARED` for undeclared or foreign topics; `payload` is JSON up to `ASSISTANT_BUDGET.pluginEventBytes` (16 KB) serialized, throwing 413 if exceeded; events sharing the same `key` (up to 128 chars) trigger at most one run per delegation, defaulting to a hash of topic and payload. Emitting before server startup completes throws 503, and events occurring while the server is down are not replayed. Only in-process packages (built-in, development, explicitly trusted installs) receive `host.assistant`; sandboxed installs do not. Scope is `global`: events only target delegations on the local server. See [ASSISTANT.md](ASSISTANT.md) §7.3. |
| `assistantPack` | `{ path }` (a folder under `assets/` containing `.claude-plugin/plugin.json`) | Capability pack shipped with a plugin; see [ASSISTANT.md](ASSISTANT.md) §8.2. On load, validates the folder and `name` (lowercase letters, digits, hyphens, up to 40 characters). Installed only for in-process packages (built-in, development, trusted installs); ignored if declared by a sandboxed package. Installed into Assistant's `packs/<name>/` when enabled, replaced when version or content changes, and removed on disable or uninstall; skipped with a reason in plugin diagnostics if `name` collides with a built-in pack, a user pack, or another plugin's pack. Scope is `global`. |
| `commands` | `id`, `title`, `when?`, `keybinding?`, `scope?` (`global`, `project`, `session`, default `project`), `params?` (same field list as task actions), `menus?` (`message`, `selection`), `icon?` (name from `COMMAND_ICONS`) | Referenced by the command palette and shortcuts. Commands declaring `menus` appear only in those menus: `message` menu commands receive `context.message`, and `selection` menu commands receive `context.selection` (selected text), both with `context.locale`, and may return `{ kind: 'text', text, title? }` displayed below that reply (see [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md)). Runtime code provides `commands: { [id]: { run(context) } }`, where `context` is `{ projectId?, sessionId?, args, confirm?, signal }`, returning `{ kind: 'done', message? }`, `{ kind: 'open', view?, sessionId?, path? }`, or `{ kind: 'task', taskId }` (rewritten by the server to `{ kind: 'open', pluginPage: true }` when the client cannot draw it; see [Cross-client adaptation](#cross-client-adaptation)). To start a task, call `host.tasks.start(projectId, actionId, params?, { providerId? })`, restricted to the plugin's own task providers. Execution goes through `POST /api/integrations/:id/commands/:name`, where the server re-checks plugin enablement, declaration and handler presence, scope and project/session ownership, `when`, and `params` in order; the same `requestId` executes at most once within 10 minutes. Sandboxed installs can also provide commands: the handler runs in its own process, the host validates every returned field (invalid output is a protocol error), calls time out at 60 seconds with `signal` aborted 5 seconds before timeout or on plugin shutdown, and packages holding `tasks.run` can call `host.tasks.start` for their own task providers with every new plan still confirmed by the user. Package views execute declared commands through `commands.execute` on the message bridge and receive the result verbatim. |
| `appearance` | `palettes`, `fonts`, `backgrounds`, `presets`, `iconPacks` | Palettes use the same JSON structure as custom themes (53 roles × light/dark + 16 ANSI colors each); fonts are woff2; backgrounds are PNG, JPEG, or WebP; presets reference their declaration IDs; icon packs are monochrome vector JSON for Android. For details and limits, see [THEMES.md](THEMES.md) §7. |
| `diagrams` | `[{ id, title?, languages, extensions?, fileSuffixes?, script, wasm? }]` (up to 16 items) | Offline rendering for Markdown fences and diagram files. See [Offline diagrams](#offline-diagrams). |
| `tasks` | `[{ id, title, projectType? }]` | Static declaration for project task providers; runtime code provides `taskProviders`. See [TASKS.md](TASKS.md). |
| `modelSources` | `[{ id, title, hosts? }]` | Static metadata for model sources; `id` matches the runtime model source and stays listed when disabled. Declaring it does not grant `models.provide`. `hosts` accepts up to 16 lowercase hostnames, optionally with a leading `*.` (matching subdomains, excluding the apex domain) and `:port` (unrestricted port if omitted); invalid formats reject the manifest. Once a sandboxed package declares `hosts`, all resolved endpoints for that source must fall within those hosts or match user-entered addresses (profile `apiEndpoint` or `http(s)` values in the package's `text` settings); mismatches return `reason` and are never passed to drivers. Sources without `hosts` are exempt for backward compatibility. Declared hosts are displayed in the authorization prompt. |
| `sharePublisher` | `{ title }` | Static metadata for a share publisher; runtime implementation is provided by built-in, trusted development, or trusted installed packages. |
| `agentBackends` | `[{ id, title, icon? }]` | Agents provided by the plugin. `id` is `<plugin-id>` or `<plugin-id>.<name>` (up to 64 characters); built-in IDs may only be declared by official `riffet` plugins. |
| `modelUses` | `[{ id, title, fallback? }]` | Model tasks used by the plugin; **Settings › Auxiliary Models** renders an extra row per entry for the user to pick a model, and code calls `host.models.complete({ use: id, … })`. `fallback: 'chat'` falls back to the Model Chat default model when unset. See [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md). |
| `avatarStyles` | `[{ id, title, credit?, needsName? }]` | Random avatar styles for profiles, with `id` formatted as `<plugin-id>/<name>` and `credit` (up to 300 characters) for attribution. Runtime code provides `avatarStyles: { [id]: { generate({ seed, size, ink, paper, name? }) } }` returning SVG; core validates and rasterizes it. See [OWNER.md](OWNER.md). Supported by sandboxed installs as well. |

`when` is a structured condition rather than an expression: `hasProject`, `hasSession`, `projectType`, `projectSystem` (`'assistant'`), and `capability`. It controls visibility only and grants no permissions.

### Offline diagrams

Packages declaring only `contributes.diagrams` may omit `entries`. Each `script` is a pre-built browser IIFE inside the package ending in `.js`, non-empty UTF-8, up to 16 MiB per script. Dependencies and WebAssembly are bundled into the IIFE, and rendering may read `data:` and `blob:` URLs. Only engines using WebAssembly need `"wasm": true`.

- `languages`: 1 to 16 lowercase fence aliases. Each starts with a letter or digit, 1 to 32 characters total, and may contain hyphens. `mermaid` and `mmd` are built-in aliases.
- `extensions`: up to 16 lowercase file extensions without a leading dot, e.g. `["d2"]`, each 1 to 16 alphanumeric characters.
- `fileSuffixes`: up to 16 lowercase filename suffixes, e.g. `[".vega.json", ".vl.json"]`. After the leading dot, starts with a letter or digit and may contain letters, digits, dots, and hyphens, 3 to 33 characters total. More specific suffixes take precedence over plain extensions.

Scripts follow the [Mermaid iframe protocol](PLUGIN_ARCHITECTURE.md#离线图表). When enabled, matching code fences render in Web sessions, server file previews, Markdown, and notebooks. When disabled, fences revert to source text and files fall back to their regular format preview.

### Multi-server

Plugin version checks are Type B. Web reads the local update summary through the entry server's request layer. Link policies apply `deny` to `/api/integrations/updates` as an admin route, so each server checks independently. When an older server lacks that endpoint, Plugins can still query updates via the marketplace catalog.

Mac (Type M) reuses the Web Plugins entry point, and manual refresh in the native marketplace bypasses the short cache.

Plugins are Type B. Top-level `main` pages on Web list only plugins enabled on the entry server, and views use contribution IDs from the package. Queries execute on the server providing the plugin and data; because the current Web plugin catalog comes from the entry server, views on linked-server objects cannot call entry-server plugin queries. Link policy permits query requests (`serve`), while the `/plugin-view` bootstrap page is served only by the entry server (`deny`). The host dispatches invalidation events per plugin and notifies views to re-read after reconnect. Query results are consumed by views without persistent host caching. Older hosts can be detected via view `requires` and `host.info.methods`.

Declarative plugin settings are Type B. Web reads and writes the current server's plugin page through the existing request layer; plugin page routes deny access over server links (`deny`). `text` entries without `multiline` render as single-line inputs, including on older clients.

Mac follows Type W for top-level pages and `plugin.query`, which are hosted via Web; methods available to Mac sidebar plugins are listed under [custom views](PLUGIN_ARCHITECTURE.md#自定义视图).

Mac plugin settings are Type M: native plugin pages render text fields as single-line inputs, with multi-line editing available on the corresponding server's Web page.

## Cross-client adaptation

The same plugin is opened on Web, Mac, Android, and iPhone. Because client versions ship on different schedules, plugins do not branch on client name or version. Each client declares what it can draw, and the server filters and downgrades accordingly. See [plugin-clients.md](design/plugin-clients.md).

**Pick the lowest layer that fits.**

| Layer | How it is written | Which clients can draw it |
| --- | --- | --- |
| Declarations | `agentBackends`, `modelSources`, `sharePublisher`, `agentTools`, `modelUses`, `commands`, approvals (`host.approvals.request`), etc. | All clients, drawn natively by each host in its own slot |
| Plugin page | `contributes.page` plus runtime `PluginPageProvider` | All clients. Item kinds unknown to a client are downgraded by the server to `row` |
| Declarative views | `views` with `renderer` | Clients whose capability set includes the matching `renderer.*` and `location.*` |
| Code views | Web entry (`entries.web`) | Web, and the Mac sidebar. Mobile does not render them |

**Capability sets.**
- Clients advertise what they can draw in the `X-Riffet-Plugin-Capabilities` header, or `?pluginCapabilities=` on GET requests.
- Capability names fall into these families: `renderer.<kind>`, `location.<location>`, `page.<item-kind>`, `page.subpage`, `command.menu.<menu>`, `command.result.<kind>`, `approval`, `icon.paths`, `client.<client>`, and `bridge.*`.
- Current per-client capability sets live solely in `packages/contracts/src/plugin-capabilities.ts` and are generated to Kotlin by `gen:plugin-capabilities`.
- Requests without this header receive unfiltered responses for compatibility with older clients.

**What the server does with capability sets.**
- Declarative views: listed only when `renderer.<kind>`, at least one `location.<location>`, and all `requires` entries are in the capability set; `clients` is ignored.
- Code views: require at least one `client.<name>` from `clients` in the capability set, along with the same location and `requires` checks.
- Plugin pages: extended item kinds absent from the client's capability set are downgraded to `row`. A `link` that opens a subpage also requires `page.subpage`.
- Commands: unsupported entries in `menus` are stripped; if none remain, the command is omitted.
- Command results: when `open` targets a view the client cannot draw, or the client does not support `task` results, it is rewritten to `{ kind: 'open', pluginPage: true }`, which opens the plugin page.

**Author checklist.**
- Provide a summary row on the plugin page for every code view—such as pending item count or last sync time—so clients that cannot draw code views can still show availability and pending work.
- For pages meant for daily mobile use, use a `main` view with `renderer: { kind: 'page', root }` instead of a Web entry.
- Supply one `svg` icon: 24×24 stroke outline using `currentColor`, without `transform`, `style`, `class`, masks, filters, or fixed colors. The server normalizes it to path data (`?format=paths`) for native clients; non-normalizable icons fall back to a generic icon natively. `sfSymbol` is an optional hint for Apple platforms.
- Approval action buttons appear only inside details, never on notifications, so `title` and `body` must give enough context to judge consequences.

`riffet-plugin check` and `pack` emit warnings (without blocking load) when:
- a plugin has code views but no `contributes.page`;
- an icon cannot be normalized into paths;
- only `sfSymbol` is provided without `svg`;
- a declarative view omits supported entries from `clients`.

## Generating text with a specific model (`host.models`)

In-process plugins can call `await host.models.listTargets()` to read HTTP targets from the local Auxiliary Models catalog. Each item includes `id`, `label`, `backendId`, `model`, and protocol-supported `efforts`. Show the model and provider to the user and state what data will be sent before dispatching. Older hosts may only expose `complete` and `stream`; sandboxed packages do not receive this API.

`await host.models.generate({ targetId, system, content, maxOutputTokens, effort?, timeoutMs?, signal? })` re-validates the target against the current catalog and sends a single plain-text turn. It creates no session, attaches no tools, and does not fall back to another provider. Re-read the catalog if a target becomes stale. Omitting `effort` uses the provider default, and models may accept only a subset of protocol effort levels. Output is capped at 16,000 tokens; timeout defaults to 60 seconds and caps at 120 seconds.

The result contains `text`. When reported by the provider, `model` and `usage` are attached, with `usage` broken down into uncached `input`, `output`, `cacheRead`, and `cacheWrite` (unreported fields are omitted). When output hits the cap, `cutOff: true` is set while preserving partial text and usage.

## Workflows (`host.workflows`)

Built-in, development, and explicitly trusted installed packages access local workflows through optional `host.workflows`. Users configure `allowedPlugins` on a workflow definition (empty by default). Only plugins authorized on the latest version may start that version; revoking authorization also blocks queries for earlier runs.

```ts
const workflows = host.workflows;
const selected = workflows?.list(projectId).find(item => item.id === definitionId);
if (workflows && selected) {
  const run = workflows.start({ projectId, definitionId, version: selected.version, input, requestId });
  const current = workflows.get(run.id);
}
```

The plugin supplies only the run input and a stable request ID. The workflow engine scopes requests per plugin and returns the same run for repeated requests within the retention window. Queries are restricted to runs started by the calling plugin. Agent outputs are returned only when the entire run finishes on the same definition version without appended or replaced steps; otherwise only status is returned.

Reading delivery files requires additional authorization. Under "Allow reading delivery files" in the workflow editor, only plugins already permitted to start the workflow are listed. On save, `deliveryPlugins` must be a subset of `allowedPlugins`. Only a complete automatic delivery attaches `deliveryVersionId` on step outputs; manually saved versions are not automatically authorized.

```ts
const output = workflows?.get(runId).outputs.find(step => step.deliveryVersionId);
if (output?.deliveryVersionId && workflows?.deliveryFiles && workflows.deliveryDiff) {
  const version = output.deliveryVersionId;
  const page = await workflows.deliveryFiles(current.id, version, 0);
  const file = page.files[0];
  if (file) await workflows.deliveryDiff(current.id, version, file.path);
}
```

File lists are paginated by offset. Both before reading and before returning, the host verifies the original run, current definition, version authorization, and source. Pending reads are also invalidated when the definition is updated, reworked, its source is deleted, or the plugin is disabled.

The host links an `AbortSignal` to the plugin activation lifecycle and revokes stale handles on disable. Authorization and run state come directly from workflow definitions and run records—plugins hold no separate authorization copy. Verification covers cross-plugin queries, duplicate requests, revoked authorization, and post-disable access.

## Running Agents (`host.agents`)

In-process plugins can call `host.agents.run({ target, prompt, onProgress })`. Each callback delivers the turn's `sessionId`, `runId`, `status`, and the answer text accumulated so far in `answer`—replace the previous displayed value with each new `answer` when streaming. Optional `activeTool` and `stepCount` report current activity and observed tool or reasoning steps. `onProgress` may be omitted; the Promise returned by `run()` still resolves with the turn result.

When a plugin displays batch runs on its own page, pass `listed: false` to `host.agents.run` for new sessions. Background sessions keep their records without entering the regular Session list or completion notifications. They remain accessible by ID and can be shown by pinning or setting `listed` to `true`. Continuing an existing session does not change its visibility.

`listBackends()` lists Agent summaries only. After selecting an Agent, call `host.agents.listModels?.(backendId, projectId)` to read the default profile's models and options; this step may launch the CLI.

`consultPermission` from `listBackends()` is the default profile's permission value for read-only consultation and may be passed as `target.approval` for new sessions. When absent, read-only consultation is unavailable. Permissions are enforced by the Agent, which can still read project contents it has access to. Run results may attach the resolved `model` and settled `usage` from the stats ledger with the same breakdown as above; usage is omitted while metering has not settled or contains estimated output.

Aborting `signal` or hitting `timeoutMs` stops only the plugin's wait and progress subscription by default. For backends with `supportsStopOnAbort: true`, new sessions may pass `stopOnAbort: true` so the host stops the turn by its command ID. On receiving `PLUGIN_AGENT_STOP_UNCONFIRMED`, check the session first. Continuing an existing session does not accept this option.

## Code navigation (`host.code`)

A runtime service, not an extension point: available to in-process plugins that declare `agentTools`, and absent in sandboxed packages.

- Methods: `status(projectId)`, `search(projectId, q, { types?, limit? })`, `definition(projectId, { path, line, column?, word })`, `references(projectId, { path, word, scope })`, `outline(projectId, path)`, `findFiles?(projectId, q, { path?, limit? })`, `grep?(projectId, { q, path?, caseSensitive?, word?, regex?, include?, exclude?, limit? }, signal?)`; types are from `@riffet/contracts`.
- Read-only. `projectId` is a project on this server (taken from `AgentToolContext.projectId`); paths are confined to the project like project routes, using project-relative paths and 1-based lines/columns; `column` defaults to the first occurrence of `word` on that line.
- When the index is not ready, `search` returns empty `items` with index status, and `references` sets `complete: false` when incomplete: callers must report these to the Agent instead of treating them as empty results.
- Executes on the session's server. Reference implementation: `plugins/riffet/code-studio/tools.ts`; see [CODE-STUDIO.md](CODE-STUDIO.md) §5.

## Capabilities and authorization

Packages declare required capabilities under `capabilities` in the manifest. Only these values are valid; unknown names reject installation:

| Capability | Allows | Enforced by |
| --- | --- | --- |
| `models.provide` | Provide model sources and refresh the model catalog | Checked by the host per extension point; activation fails if missing |
| `tasks.run` | Provide project task providers; because plans execute as commands in the project under the user's identity, each new plan requires user confirmation and environment variables are allowlisted ([TASKS.md](TASKS.md)) | Checked by the host per extension point, with user confirmation before running each new plan |
| `projects.read` | Within a task call, read files of that project (`exists`, `readText`, `list`) via a host-issued handle; isolated Web views can also read any file in the project as bytes via the `files.read` bridge call, including project configs such as `.env` (`file`-location views do not need this capability to read the file they opened) | Host: the handle is bound to that invocation, paths are confined inside the project (no absolute paths, `..`, or `~`), and packages never see absolute paths |
| `sessions.read` | Allow custom views to read sessions in their owning project through the message bridge: outline and timeline rows (including tool inputs and outputs) | Host: bridge identity is bound to the port and checked on every request |
| `network` | Isolated-process HTTP(S) proxy and `gateway.fetchModels` | macOS and Linux sandboxes allow only the plugin's proxy; the host checks target host, port, and resolved IP addresses |
| `process.exec` | Run commands listed in `executables` via `host.runProcess`, and use one of them as a model source's command credential | User authorization and host allowlist checks; the command itself runs outside the sandbox |

`process.exec` semantics: commands in `executables` run outside the sandbox under the OS user running Riffet, with arguments chosen by the package. This is a consent boundary rather than isolation: declaring an interpreter such as `python3` or `node` effectively allows arbitrary code execution, and these command names are what the user sees before granting consent. On every call, the host checks:

- `host.runProcess(file, args, options)` requires `file` to match one of the declared names verbatim (paths or undeclared names fail with `unsupported` or 403 `PLUGIN_EXEC_UNDECLARED`). The host resolves it to an absolute path using the same `resolveCli` logic as in-process plugins, returning 404 if not installed and 403 if it resolves inside the package directory or package state directory (files shipped or written by the package). Packages never receive host paths: `host.resolveCli(name)` returns `name` itself only when the command is currently installed.
- `args` has at most 64 items, up to 8,192 characters each, with no NUL bytes. Working directory is fixed to the package state directory (`options.cwd` is accepted but ignored), with no stdin.
- Environment combines the server environment with `options.env`; every variable name in `env` must pass the same allowlist check used for task plans ([TASKS.md](TASKS.md), implemented in `backends/shared/installed-env.ts`), or fail with 403 `PLUGIN_EXEC_ENV_REFUSED` naming the variable.
- Limits: timeout defaults to 30 seconds (max 120 seconds); output defaults to 256 KB (max 1 MB); up to 4 concurrent runs per package (429 if exceeded). Returns `ProcessResult` (`code`, `stdout`, `stderr`, `timedOut`, `truncated`).
- Plugin logs record one line per run: command name, argument count, duration, and exit code; arguments are never logged (they may contain secrets).
- `resolve()` on a model source may return `credential: { kind: 'command', command, args }`, where `command` is a declared name and `args` follows the same limits; the host resolves it to an absolute path before handing it to the driver. The command is later executed by the Agent CLI itself (`apiKeyHelper` in Claude Code, `auth.command` in Codex), also outside the sandbox. Other shapes are rejected with the source returning `reason`.
- Answers for synchronous host members are pushed by the host on load and status updates: `host.resolveCli` uses whether each declared command is currently installed, and `host.modelSourceInUse(id)` uses which IDs in the package's own `contributes.modelSources` are referenced by saved profiles; updates are re-sent on settings/secret changes and before subsequent calls.
- Sandboxed packages holding `tasks.run` receive `host.tasks.start(projectId, actionId, params?, { providerId?, confirm? })`, matching the in-process API: only their own task providers may be started, each new plan is still confirmed by the tasks service, and `confirm` is forwarded unchanged.

Grants are recorded per version and must match the exact set requested by the package: any extra or missing capability returns 409 `PLUGIN_GRANT_REQUIRED` with `details` listing the requested capabilities and declared model sources (`modelSources: [{ id, hosts? }]`); marketplace offers include the same fields. Adding a capability in a new version requires a new grant; prior grants do not carry over. Web and macOS plugin management pages prompt for confirmation, and the CLI uses `--yes` (accept all requested capabilities) or `--grant a,b`. Grants represent user consent; actual enforcement depends on the host and OS boundaries listed in the table above.

## Trust levels

Execution placement is determined by the host from install records; packages cannot claim trust, and `vendor`, plugin ID, and integrity digests never grant trust automatically.

| Origin and install method | Server execution | Allowed extension points | Version management |
| --- | --- | --- | --- |
| Built-in Cursor, Canvas | Server process | All public interfaces | Ships with the app |
| `riffet plugin dev` or `RIFFET_DEV_PLUGINS` | Server process, same permissions as Riffet | All public interfaces | Auto-rebuilds and reloads on edits |
| Default install | Separate Node process, isolated by platform sandbox; with `process.exec`, declared commands run outside the sandbox | Model sources (including command credentials for declared commands), tasks, commands, actions, diagnostics, and static declarations | Pinned version, switching, rollback on failure, uninstall |
| Local CLI `install --trusted` | Server process, same permissions as Riffet | Adds CLI access, command credentials, share publishers, runtime hooks, Agent backends, and services | Same as default install; trust stored per version |

Trusted installs require the request to carry `admin` permission over an encrypted transport (including loopback, an HTTPS reverse proxy, Tailscale, and a Web session forwarded via server link; unencrypted non-loopback HTTP and cross-machine link forwarding remain rejected). Web and Mac default to sandboxed installs and prompt for trust only when needed. `--trusted` is an administrator's decision to trust the code rather than a capability sandbox: capabilities must still be granted accurately, and trusted code can access the server's files, network, credentials, and processes. Upgrades do not inherit trust from the manifest; every new version must pass `--trusted` explicitly, while switching back to a previously installed version reuses that version's existing record. Trust mode cannot be changed in place for an already-installed version—uninstall first. Trusted packages retain independent data and version management, though they remain subject to Node's module cache: once a server process has imported a version from a path, that path cannot be replaced with different content without bumping the version or restarting.

Custom UIs in all non-built-in packages continue to run over the isolated message bridge; server-side trust never grants access to in-app React or native UI entry points. Project tasks in trusted installed packages remain host-managed with plan confirmation and environment variable restrictions intact.

## Packing and installation

`riffet plugin pack [dir] [--out file] [--format tgz|tar|zip]` always builds from current source, validates, and archives; defaults to the current directory and writes `dist/<plugin-id>-<version>.tgz`. No prior build/check step is needed, and it does not substitute stale `dist/package` output for source. Passing `dist/package` explicitly validates and packs existing build output for advanced workflows.

Builds run in a plugin-local temporary directory and atomically replace `dist/package/` on success; archives are likewise written to a temporary file before replacing the target. Failed builds or checks preserve the previous successful output. `--out` specifies the output path; when `--format` is omitted, format is inferred from `.zip` or `.tar`, with `tar.gz` aliased to `tgz`. The installer detects archive format by file contents.

| Format | Install | Pack |
| --- | --- | --- |
| `.tgz`, `.tar.gz` | Supported (gzip-compressed tar) | `--format tgz` |
| `.tar` | Supported (uncompressed tar) | `--format tar` |
| `.zip` | Supported (Store, DEFLATE, preserves executable bits) | `--format zip` |
| RAR, 7z, XZ, encrypted, split, ZIP64 | Not supported | Not supported |

Archive entries are sorted by path with fixed modification times and permissions, so identical files produce identical archive bytes. Neither packing nor installation runs package scripts or `npm install/prepack`; runtime dependencies must be bundled into the package. Limits are 32 MB compressed archive, 96 MB unpacked, and 4,000 files, rejecting path traversal, links, device nodes, and duplicate files; ZIP archives additionally verify directory entries, headers, CRCs, and actual uncompressed sizes. Palettes, fonts, and images run their own validation.

```sh
riffet plugin pack ./my-plugin --out /tmp/my-plugin.zip
riffet plugin install /tmp/my-plugin.zip

cd <external-plugin-repo>/android-project-build
pnpm install --frozen-lockfile
riffet plugin pack . --out dist/android.tgz
riffet plugin install "$PWD/dist/android.tgz" --trusted --yes
```

Installation entry points:

- `riffet plugin uninstall <id> [version]`: omitting `version` uninstalls all installed versions; preserves settings, secrets, and data; active tasks block full-plugin uninstall. Web and Mac plugin details expose "Uninstall plugin" directly; built-in packages cannot be uninstalled.
- Development packages use "Uninstall plugin" under Management in details to preserve the source directory, settings, and data while persistently excluding that directory from auto-discovery; explicitly re-linking restores it. `unlink` remains for removing only the saved development link. Watching `dev` does not re-create a removed link.
- `riffet plugin install <path> [--yes | --grant a,b] [--trusted]`: accepts a directory or any supported archive (`<id>[@version] [--from <source>]` is covered under [Plugin marketplace](#plugin-marketplace)). Takes effect via API when the server is running, or records directly to apply on next startup when stopped. Packages with no capabilities need no `--yes`; packages requesting capabilities require an exact grant.
- `POST /api/integrations/install`: `multipart/form-data` archive upload with `grant` as an array or JSON and `trusted` as an explicitly confirmed boolean string, or local JSON `{ path, grant, trusted? }`. Path installs reject non-local and proxied requests; uploads with `trusted=true` are allowed only directly from the server's host (loopback peer, no proxy headers, loopback `Host`).
- Installation validates declarations, entries, assets, and compatibility in a temporary directory first, then computes a content integrity digest. Identical paths, file bytes, and executable bits produce the same digest across archive formats; the digest proves content integrity only and does not authenticate a publisher.

Other plugins live in external plugin repositories, each directory holding its own manifest, source, and assets. They preserve their original plugin, model source, and declaration IDs so existing settings, profiles, shares, and appearance references remain valid; the app no longer bundles these packages and they must be installed separately. Built artifacts bundle runtime dependencies (including any helper processes shipped by the plugin) with no dependency on Riffet's `dist` directory.

Riffet bundles the build and pack tools and versioned SDK tarballs. Code plugins can pin those tarballs as local development dependencies. Installable plugin archives omit SDK archives and Node project metadata. Asset-only plugins need no SDK.

## Plugin marketplace

A plugin index is a static `index.json`: each package's manifest and description, plus per-version archive URLs, content integrity digests, requested capabilities, and whether explicit trust is required. The server reads one built-in source and any number of user-added sources; package installation and updates are scoped to a single source. The [public marketplace](https://riffable.github.io/riffet/plugins/) is the built-in source; the static pages under `site/plugins/` and the adjacent `index.json` are generated by `pnpm build:site` and published via Pages.

**Index format**: top-level `schemaVersion` (currently `1`), optional `name` (source display name), optional `page` (browsing page URL relative to the index), and `plugins`. Per-entry `page` links (`<page>#/<id>`) are included only when the index declares `page`; the public site uses `"page": "./"`, while indices without a web page omit it. Archive URLs must use `https` or match the index's protocol; downloads handle redirects manually (up to 5 hops), checking each hop under the same rules before requesting it.

`riffet plugin index build` embeds each plugin's declared icon into the optional `iconSvg` field on index entries. Clients render it strictly as an image so browsing sources requires neither downloading packages nor making third-party icon requests.

**Sources**: stored under `sources` in `<stateDir>/plugins.json` and shared by all clients.

- The built-in source has ID `riffet` and defaults to `https://riffable.github.io/riffet/plugins/index.json`, or `RIFFET_PLUGIN_INDEX` (`https`, loopback `http`, or `file` URL; marks the source `fixed`). It can be disabled (`{ "id": "riffet", "enabled": false }`) but not deleted. When `RIFFET_PLUGIN_INDEX` is unset and `dist/site/plugins/index.json` exists, servers started with `--dev` read that local build (`pnpm build:site && pnpm dev`, then `pnpm dev:web`).
- Added sources: `{ id, url, enabled?, addedAt? }`. The ID is derived from the normalized URL as `<first-hostname-label>-<first-16-hex-chars-of-sha256>`, e.g., `plugins-1a2b3c4d5e6f7a8b`. The same URL yields the same ID so source-pinned installs locate it again if re-added, while the hash length prevents another URL from colliding and hijacking pinned installs. URLs must be `https` or loopback `http`; `file:` URLs, URLs with credentials, and the server's own port (same rule as `host.gateway.fetchModels`) are rejected. Adding a duplicate URL returns 409 `PLUGIN_SOURCE_EXISTS`; exceeding `PLUGIN_MARKET_BUDGET.maxSources` (16) returns 409 `PLUGIN_SOURCE_LIMIT`. Adding a source fetches and validates the index first, returning 422 `PLUGIN_SOURCE_UNREADABLE` with the reason without saving if unreadable.
- Adding a source controls only what can be discovered, not what can run: every install still requires capability consent, and explicit trust remains restricted to the server host. Any signed-in client can manage sources.
- Fetching: each source is cached and fails independently (`PLUGIN_MARKET_BUDGET`: 1-minute cache, 16 MB max index, up to 4 concurrent fetches, 10-second per-fetch timeout). Unreachable sources report `error` while other sources still list normally. Failed fetches are also cached for 1 minute so a hanging source does not stall repeated listings; an overall listing caps at 15 seconds, marking still-pending sources as unreadable. Malformed version or plugin entries are skipped without affecting other entries in the same source. Disabling or deleting a source clears its cache.

**Installation and source pinning**

- `riffet plugin install <id>[@version] [--from <source-id>]`: when the argument is not an existing filesystem path, resolves by ID from the index; omitting `version` picks the latest version in that source compatible with the host's `hostApi`. Consent and trust flags match local packages (`--yes`, `--grant`, `--trusted`).
- When `--from` is omitted: packages already installed from a source use their pinned source; otherwise the sole enabled source listing that ID is used, returning 409 `PLUGIN_MARKET_AMBIGUOUS` listing matching sources if multiple sources carry it.
- Verification: the server (or CLI when the server is stopped) downloads the archive, unpacks it using the install pipeline, and requires the content integrity digest to match the index entry; mismatches fail with 422 `PLUGIN_MARKET_MISMATCH` without installing anything. Digests are format-independent and match `riffet plugin pack` output; they verify that contents match what the index published, not publisher identity.
- Origin records: marketplace installs record `market:<source-id>/<plugin-id>@<version>`; legacy `market:<plugin-id>@<version>` records are treated as the built-in source.
- Pinning: installing from a marketplace when the active installed version's origin is not `market:<same-source-id>/…` (e.g., another source, upload, or local path) returns 409 `PLUGIN_SOURCE_CONFLICT`; uninstall first (settings and data are preserved). Server and offline CLI share the same check. Disabling or deleting a source leaves installed packages intact with their origin records, though they stop receiving updates.

**Update checks**

The Web Workbench runs an asynchronous check once after initially loading the plugin list and shows the available update count next to Plugins in the sidebar. Each source is re-checked on the next Workbench open once 24 hours have passed since its last check; no polling occurs while the Workbench stays open or at server startup. Opening Plugins to browse the marketplace still uses the 1-minute cache. "Check for updates" in the toolbar refreshes marketplace sources immediately and resets the 24-hour clock; "Check again" under More actions re-probes the individual plugin.

Automatic checks only query enabled marketplace sources that own the currently selected installed version; local file, uploaded, development, and built-in plugins do not participate. The server fetches indices only and matches compatible versions locally without sending an inventory of installed plugins, downloading archives, or executing plugin code. Concurrent clients share in-flight fetches. Each source records its own attempt timestamp, retaining the last known version on failure while still allowing manual refresh. Disabling or deleting a source clears its update badges.

`<stateDir>/plugins/update-check.json` stores only hashes of source URLs and host protocol versions, check timestamps, and available versions for installed plugins, bounded by `PLUGIN_MARKET_BUDGET.updateCheckBytes`. Performing an update still reads grant requirements from the live catalog and runs full install validation.

**Updates**: `riffet plugin update [id...]` installs the latest host-compatible version from the pinned source for each marketplace-installed package that has a newer version in that source, using the same grant and trust confirmation as `install` (`--yes`, `--grant`, `--trusted`). Updates inspect only the pinned source; newer versions in other sources are ignored. Each listing entry carries `installed` (the active installed version and whether it came from this source; same-ID built-in and development packages also count as installed from no source) and `update` (same-source, newer, and compatible with this host).

**Endpoints** (prefixed with `/api/integrations`)

- `GET /updates`: returns `{ updates: [{ id, sourceId, installedVersion, version }] }` for update badges only.
- `GET /market[?refresh=1]`: `PluginMarketList`, picking the latest server-compatible version per installable package (excluding built-in plugins) in each enabled source, returning one entry per `(source, id)`; `sources` lists all sources (including disabled ones) with the built-in source first. `refresh=1` bypasses the cache.
- `GET /market/:id?version=&source=`: `PluginMarketOffer` shaped like an authorization prompt, including `sourceId`.
- `POST /install`: `{ market: { source?, id, version? }, grant, trusted? }`; grant-mismatch 409 responses include `sourceId`.
- `POST /sources` `{ url }`, `PATCH /sources/:id` `{ enabled }`, `DELETE /sources/:id`: all return `PluginMarketList`. Deleting the built-in source returns 409 `PLUGIN_SOURCE_BUILTIN` while leaving installed packages untouched; missing sources return 404 `PLUGIN_SOURCE_NOT_FOUND` on `DELETE` and `PATCH`.

**CLI**: `riffet plugin source list`, `source add <url>`, `source remove <id|url>`, `source enable <id>`, and `source disable <id>`. Calls the server API when running, or edits `plugins.json` directly under the state directory lock when stopped, matching `install`.

**Clients**: the Web Plugins page lists sources in its left navigation where users can add, disable, or remove them, while Mac Plugins uses a Browse tab; both read the same server-managed sources and display version and capabilities for confirmation before installing. Public marketplace web pages are informational only, showing install commands and a `riffet://plugins/install?id=&version=` link for Mac (which still confirms before installing; opening the link installs nothing automatically).

**Self-hosted indices**: `riffet plugin index build <registry-dir> --out <dir> [--name <text>] [--published <index-url>|none]` builds `<dir>/index.json`, `packages/`, and `assets/` from a registry directory for hosting on any static file server. Its output omits HTML pages and `readmeHtml`. Records follow the same schema as the public site: `{ "path": "<package-dir>" }` (relative to `<registry-dir>`, built and packed into `packages/`) or external package records (where `archive` and `readme` may also be paths relative to `<registry-dir>`, with archives copied into `packages/`).

- `--published` points to the previously published copy of the same index. When supplied, versions already listed in the published index cannot change contents, and `{ "path" }` records preserve older versions present in the published index by downloading their archives, verifying integrity, and re-hosting them under `packages/` ordered after the current version (newest first)—preventing static site redeploys from dropping older versions. Build fails if `--published` cannot be read (HTTP 404 is treated as no prior published versions); `none` (also the default) skips this check.
- Release date for the current version comes from `date` on the record or defaults to the build date; unchanged versions matching a published digest keep their original date.

Publishing to the public marketplace: `riffet plugin pack` prints the archive path and integrity digest. Host the archive at a public `https` URL (such as a GitHub Release) and submit `site/plugins/registry/<id>.json`:

```json
{
  "id": "acme.thing",
  "source": "https://github.com/acme/thing",
  "readme": "https://raw.githubusercontent.com/acme/thing/main/README.md",
  "license": "MIT",
  "versions": [{ "version": "1.2.0", "date": "2026-11-12", "archive": "https://github.com/acme/thing/releases/download/v1.2.0/acme.thing-1.2.0.tgz", "integrity": "sha256-…" }]
}
```

Repositories under the `riffable` organization may omit `versions` and use `releases` instead; site builds read published GitHub Releases tagged `<tag>/vX.Y.Z` (excluding drafts and pre-releases), take `<id>-<version>.tgz` as the archive, and read ``Integrity: `sha256-…` `` from the release body, followed by the same verification as pinned-version records:

```json
{
  "id": "riffet.android",
  "source": "https://github.com/riffable/riffet-plugins/tree/main/plugins/android",
  "license": "Apache-2.0",
  "releases": { "repository": "riffable/riffet-plugins", "tag": "android", "readme": "plugins/android/README.md" }
}
```

`versions` must be ordered newest-first; incorrect ordering fails the build. The build downloads every archive and verifies ID, version, and digest. Versions already published in the public index cannot change contents (packages in this repo must bump their version when modified); `--published none` skips that check. Relative links in READMEs are rewritten to point to source; the index carries both raw Markdown (for client renderers) and sanitized HTML for the site (stripping raw HTML and unsafe link protocols). A local package can be listed with `{ "path": "path/to/plugin" }` (relative to the repository root) and is packed and hosted by the site build. Built-in plugins are listed automatically and marked as shipped with Riffet. Build logic is shared with `riffet plugin index build` (`apps/server/src/plugins-host/index-builder.ts`), with the site build adding built-in plugins, site HTML, and `page`.

## Versions, rollback, and data

- Versions: files live under `<stateDir>/plugins/<id>/<version>/`. Re-installing the same version with identical contents is idempotent; different contents return 409 `PLUGIN_VERSION_CONFLICT`.
- Upgrades: installing a new version selects it automatically—deactivating the old version, switching versions, and activating the new one. If the new version fails to start, the host reverts to the previous version, records the failure reason on that row (`attention`), and returns 409 `PLUGIN_ACTIVATION_FAILED`; the new version stays installed and selectable. `select` switches between versions with the same rollback-on-failure behavior.
- Assets: while a pre-upgrade version remains installed, its content-addressed asset URLs (`/api/appearance/assets/:pluginId/:sha256`) continue serving so clients holding an older catalog do not hit 404; they stop working only when that version is uninstalled. Files still referenced by active tasks are retained until those tasks finish.
- Data: `<stateDir>/plugin-data/<id>/` is separate from versions and untouched by upgrades, rollbacks, or uninstalls. When `dataVersion` is declared in the manifest, the host checks `.riffet-data-version` inside the directory before activation: if the declared version is higher, it copies the directory to `<id>.backup-v<old-version>` (keeping up to two backups) before writing the new version; if lower, it refuses activation and names the backup to restore in the error. Restoring older code does not automatically downgrade data, so returning to an older data format requires restoring the backup directory first—except when an upgrade fails to start on the first attempt, in which case the host restores the upgrade backup before restarting the previous version.
- Deletion: uninstalling a package, clearing caches, and deleting data are separate operations. `DELETE /api/integrations/:id/data` is the only operation that deletes plugin data along with its backups.

## Sandbox boundaries

Server code in default sandboxed installs runs in a separate Node process. macOS uses Seatbelt; Linux requires working `bubblewrap` and user namespaces. Before first activation, a Node self-check runs inside the sandbox. Asset-only packages launch no process.

| Surface | Server code in sandboxed installs |
| --- | --- |
| Files and processes | Node has read-only access to the runtime, package, and its state directory, and write access only to its state directory. Child processes, workers, native addons, WASI, and Inspector are disallowed. macOS restricts signaling to self; Linux uses an isolated PID namespace. |
| Network | Available only with `network`, via the host HTTP(S) proxy. Use Node's built-in `fetch` or a client honoring proxy environment variables. Saving an HTTP(S) endpoint in the plugin's text settings allows the proxy to reach that host and port, including LAN and loopback services; all other targets follow public-network checks. When fetching provider catalogs or quotas, the host may connect on the plugin's behalf to user-configured public, LAN, or loopback gateways for the duration of that call only. |
| Resources | V8 old-space heap capped at 256 MiB. When a Linux user systemd scope is available, memory is additionally capped at 512 MiB and CPU at 1 core equivalent. |
| Sandbox unavailable | Activation returns `PLUGIN_ISOLATION_UNAVAILABLE`. Administrators may explicitly set `RIFFET_UNSAFE_PLUGIN_PROCESS=1` to run under the Node permission model alone, with continuous warnings in plugin status and `riffet doctor`. This mode allows native network sockets bypassing the proxy. |

`process.exec` is an explicit exception: its declared commands run outside the constraints above, under the OS user running Riffet with arguments supplied by the package. Only the command name (exact match, resolving outside the package), environment variable allowlist, working directory, timeout, output size, and concurrency are bounded. Declaring an interpreter (`python3`, `node`, `sh`) grants arbitrary code execution, and the user sees only the command names at authorization time.

A plugin can send authorized project files, model source profiles, and secrets to allowed network destinations. State directory disk usage is governed by host quotas. For network and data rules in custom Web views, see [custom views](PLUGIN_ARCHITECTURE.md#自定义视图).

## Experimental: Agent protocol

`AgentBackend` (`packages/plugin-api/src/agent.ts`, `AGENT_PROTOCOL_VERSION = 1`) will continue to evolve via additive changes. Built-in, development, and explicitly trusted installed packages may provide Agents; sandboxed installs declaring `contributes.agentBackends` are rejected because there is no cross-process Agent runtime yet.

Start with the Cursor or Antigravity driver in `plugins/riffet/`. The main implementation points are:

1. `profiles`, `capabilities`, `available`: describe the Agent; undeclared capabilities are not exposed.
2. `open`: open or resume a native session; core stores the returned ID.
3. `send`: call `host.commitDispatchFence` before the first irreversible write; then report three phases only as each holds true: committed (write finished), accepted (Agent-produced evidence such as an echoed `commandId`), and done (turn finished). Output is pushed to core via `host.transcript.ingest`, with turn boundaries marked by `turns` edges.
4. `interrupt`: without it, core refuses to stop sessions for this Agent.

Core owns `commandId`, queuing, delivery records, journals, and session ownership, so plugins never receive stores, routes, or terminal services. No core enum, Web picker, or Mac display code needs changes: clients read names from `GET /api/backends`, and clients advertising `X-Riffet-Features: plugin-agents` receive sessions carrying plugin Agent IDs (Web, macOS, iOS, and Android all send `plugin-agents`, while older clients without it see the same behavior as before). Agents needing terminals, approvals, or history import implement additional optional members; see [PLUGIN_ARCHITECTURE.md](PLUGIN_ARCHITECTURE.md).

## Development, configuration, and SDK

Daily development uses `riffet plugin dev [dir]`, and distribution uses `riffet plugin pack [dir]`. Collection roots hold no scripts, dependencies, or build artifacts; each plugin's own `dist/` holds its build directory and archive.

- Asset-only plugins (such as `appearance-paper`) need only the manifest, assets, and license file—no `package.json`, lockfile, SDK, TypeScript, or test config.
- Code plugins default to `index.ts` for server source and `web/index.ts` for Web source, or may supply plain JS or pre-built modules pointed to by the manifest. Builds use Riffet's bundled esbuild, bundling runtime dependencies into the entries while keeping the SDK and build tools in `devDependencies`.
- Packing collects only runtime entries, assets, icons/appearance files referenced by declarations, and licenses; tests, `vendor`, `node_modules`, and build configs are excluded, and no package lifecycle scripts are executed.
- Extra entries such as TRAE are declared once in `package.json` and shared by `dev` and `pack`:

```json
{
  "riffetPlugin": {
    "build": { "entries": { "route-daemon": "route-daemon.ts" } }
  }
}
```

Extra entries emit into the same directory as `entries.server` with the same file extension. `--entry name=source` overrides entries temporarily; typecheck and tests still run standalone without needing to be a manual pre-step on every pack.

After the first successful build, `dev` registers the build directory via an authenticated, CSRF-protected local endpoint and reloads automatically on subsequent successful builds. When the server is stopped, it acquires the state directory lock and persists the directory registration; later builds re-probe whether the server has started. Development links live in `<stateDir>/plugins.json` and persist after stopping the watch so the next server start loads them; `riffet plugin unlink <id>` removes the link while keeping settings and data. Pass `--state-dir <dir>` to `dev` or `unlink` when targeting a non-default server. Same-ID built-in, installed, or other-directory development packages report a conflict—unlink or uninstall the existing entry first. Development packages keep their enablement policies and can still be paused by recovery mode.

Failed source builds retain the previous build output and running module. On a successful reload, the host imports the new code and dependencies via a content snapshot to bypass Node's module cache. Initial build or link failures exit immediately; errors during watching are reported while continuing to watch for edits.

The pinned `@riffet/plugin-api` package ships compiled ESM, TypeScript types, the manifest JSON Schema, and a compatible `riffet-plugin` CLI. Its `pack` uses the same implementation and `dev` delegates to Riffet by default; standalone `riffet-plugin check [directory]` validates an already built directory (default `dist/package`). Use `riffet-plugin check --source` to rebuild first. Standalone `build` and `dev --build-only` are available for debugging. `scripts/pack-plugin.ts` is only a source-repository compatibility wrapper and not a prerequisite for standalone plugins.

In the host repository, `pnpm build:plugin-sdk -- --out <dir>` generates tarballs for contracts, the server SDK, and the Web SDK. Stable APIs use the package root; the Agent protocol lives at `@riffet/plugin-api/experimental/agent`, and shared core utilities live at `@riffet/plugin-api/kit` (for internal use, with no stability guarantee). The editor JSON Schema is `@riffet/plugin-api/riffet-plugin.schema.json`; asset-only packages without the SDK may omit `$schema`. Runtime validation, pack validation, and the JSON Schema share common definitions, with cross-field rules such as namespaces checked in the shared validator.

## On-demand activation, diagnostics, and execution placement

Lazy plugins start idle when enabled, and reading the catalog neither runs their entry nor runs `detect()`. The first model catalog/call, command/sign-in action, project task discovery, or view mount triggers its corresponding activation event; dependencies activate first, and concurrent triggers for the same plugin start it only once. Disabled plugins and recovery mode still reject triggers. Legacy packages omitting `activation` preserve startup activation. Live upgrades validate the new version immediately; if a lazy upgrade fails on first use, the host restores the last successfully activated version and pre-upgrade data from persistent install records.

The descriptor's `execution` reports server location, effective execution mode, and server platform; the connected server address comes from the client's connection context. External views negotiate the client's Web API, bridge version, renderers, and methods via `host.info`, and clients check `hostApi.web` themselves. `projects.list`, `sessions.list`, and `sessions.runs` are scoped to the current project and paginated; individual requests can be canceled, and data changes emit bodyless invalidation events so views re-read under their own authorization.

```sh
riffet plugin logs acme.example-provider --limit 100
riffet plugin diagnostics acme.example-provider
riffet plugin reload acme.example-provider
```

Logs live under `plugin-logs/` in the host state directory, recording phase, duration, and failures by ID, version, and activation generation, exposed via `GET /api/integrations/:id/logs`. Reading logs does not activate the plugin, and the CLI can read them when the server is stopped. Up to two files of roughly 128 KiB are retained per plugin, returning up to 256 entries per query; known setting secrets and common auth fields are redacted. Plugins write bounded logs through `host.logger`, sandboxed stderr is attributed to the owning plugin, and plugins cannot read other plugins' logs.

## Web import and uninstall

Web/Mac archive imports default to sandboxed installation. When a package declares `requiresTrustedHost: true`, or a legacy package uses an official namespace, legacy model source ID, Agent backend, or share publisher, the server returns `PLUGIN_TRUST_REQUIRED` with the package ID, version, capabilities, and whether trusted installation is allowed on this request; Web and Mac show an unchecked "Trust this plugin" checkbox and re-upload once confirmed. Trust is stored on the version install record; manifest flags, `vendor`, and self-asserted `trusted` fields never confer trust. Unencrypted non-loopback connections or sessions without `admin` permission cannot submit trusted installs.

Plugins keeping legacy model source IDs that need host CLIs or command credentials should switch to a namespaced ID, declare those commands in `executables`, and request `process.exec` to run sandboxed. If a same-ID development link was previously created via `dev`, uninstall the development package under Management in plugin details before importing a release archive.

`DELETE /api/integrations/:id?source=installed` uninstalls all installed versions of that plugin at once, while the per-version `DELETE` route remains available. Development packages use `source=development&path=<dir>`, taking the directory from the descriptor's `developmentPath` to distinguish different origins and directories with the same ID. Ambiguous deletes that omit `source` are rejected. Uninstall first checks for active related tasks, atomically removes the install record, and then stops matching scopes and dependents; if saving fails, running state is preserved, and files still in use are cleaned up asynchronously. Settings, secrets, data, and backups are always preserved; data deletion remains a separate operation. Corrupted installed packages that failed to load can still be uninstalled.

Catalog updates never close the details view while edits or actions are in flight; if the plugin is removed by another client, drafts are preserved, further saves or management writes against the missing target are blocked, and the user confirms closing. Opening the same settings link again refocuses the target subpage. Management operations address targets precisely by origin and development path so broken or invalid packages can still be removed without affecting healthy plugins sharing the same ID.
