# Extension management

> 中文版：[EXTENSIONS.zh-CN.md](./EXTENSIONS.zh-CN.md)

## Goals and boundaries

View, edit, and manage each Agent's Skills, MCP, Plugins, Hooks, and existing Rules / Commands in the context of the current Riffet server, backend profile, and project. Native configuration is the source of truth; directory scanning never launches an Agent, MCP server, or hook. On-disk configuration state and runtime state are shown separately, and unknown state must never be displayed as loaded.

The server reuses backend profile resolution and config file protection; clients share the HTTP contract. Plugin caches, built-in components, managed configs, and Riffet's own bridge components remain read-only. All writes target discovered resource IDs or bounded creation targets, never arbitrary file paths or CLI arguments.

## Implementation order

1. **Unified catalog and file service**: six backend config roots, resource origins, and diagnostics; shared contracts; file details, creation, and editing; preserving conflict detection, redaction, and backups. Verifies cross-profile isolation, path traversal and symlinks, secret backfill, and side-effect-free discovery.
2. **Web editing loop**: Agent/profile, category, and scope selection; details, origin, and read-only reasons; edit diffs, creation, conflict reload, and unsaved protection; refreshing the extension catalog and slash cache after edits.
3. **Native management integration**: expose actions based on actual CLI/RPC capabilities using a server-side action allowlist; state action outcomes and when they take effect. Codex/TRAE Skill toggles, MCP reload/auth, and runtime state reuse App Server seams; plugin actions use probed CLIs, avoiding unstable in-development plugin RPCs.
4. **DSH config persistence**: bind user extensions to stable profile identities; keep Riffet-managed bridge and model patches separate; preserve user bundles and config across restarts and model/gateway changes.
5. **Native clients**: integrate macOS and mobile against the same contract, resource details, and edit flows, reusing existing APIs and controls.
6. **End-to-end verification**: server boundary and route tests, frontend typecheck and build, Kotlin and Swift checks; document actual coverage and environment limits.

## Data and operations

Catalog item IDs include the native origin rather than deduplicating by name alone. `scope` expresses configuration scope, while `ownerPluginId` independently tracks plugin ownership. Catalog items record `enabled` and `runtimeState` separately. File reads return `hash`, and saves require `expectedHash` (or native revision when available).

The new API lives at `/api/backends/:id/extensions`, with query parameters binding `profileId`, `projectId`, or `sessionId`. Subroutes expose resource details, document reads/writes/creation, and explicit actions. Legacy `/api/projects/:id/configs` remains compatible.

The editor modifies server files only. Two profiles pointing to the same native directory share configuration; save receipts explain when changes take effect. Discovery failures return visible diagnostics rather than masquerading as empty catalogs. JSON configs validate syntax; native formats and special fields are handled by their adapters.

## Acceptance scenarios

- Same-named extensions from different scopes or plugins remain individually addressable, and disabled items remain visible.
- User directories, project directories, and install caches restrict operations by true origin; no resource ID, path, or symlink can escape bounds.
- Concurrent edits between CLI/IDE and Riffet return a conflict; unmodified redacted credentials keep their original values.
- Catalogs refresh after saving config; running sessions that have not reloaded clearly show effective-timing limits.
- User extensions persist and the bridge keeps working after DSH restarts or model/gateway changes.
- All clients operate against the same backend/profile/project context without writing to the wrong target after page switches or late responses.

## Per-session MCP and Skill toggles (2026-11-10)

Extension management edits global configuration affecting all sessions; per-session toggles affect only a single session and live under **Skills & tools** in the composer, sharing the entry point with phone selection ([DEVICES.md](DEVICES.md) §2).

- **Data**: session field `extensionsOff` with elements `mcp:<name>` or `skill:<name>`, empty by default (everything installed by the user is on). Writable on session creation and `PATCH /api/sessions/:id`; like `toolGroups`, it is a session snapshot that takes effect on the next CLI launch. New sessions do not inherit prior off-items—use Extensions to disable items for all sessions. Riffet's own `riffet` MCP is neither listed nor toggleable.
- **Listing**: `GET /api/backends/:id/loaded-extensions?profileId&projectId` returns the MCPs and Skills that this backend will actually load on startup in this project, rather than using the static catalog (which includes uninstalled marketplace entries and cannot prove load status). Member tool pickers include `sessionId` and `view=launch` to show the selected member’s launch configuration, including disabled entries that can be enabled again. A session query without `view=launch` prefers live MCP status.
  - Claude Code: runs a dry `claude -p --output-format stream-json --verbose` in the project directory with that profile's environment, `ANTHROPIC_BASE_URL` pointed to an unreachable local port, and `--settings` containing `disableAllHooks: true`; reads `mcp_servers` and `skills` from `system/init` and terminates the process without sending model requests or running user hooks.
  - Codex / TRAE: App Server `mcpServerStatus/list` (without a thread) and `skills/list {cwds}`.
  - Cached for 5 minutes per `(profile, project)` and invalidated after extension management writes.
- **Startup enforcement**:
  - Claude Code: startup override file (`--settings`) adds `skillOverrides: {"<name>": "off"}` and `deniedMcpServers: [{"serverName": "<name>"}]`.
  - Codex / TRAE: `thread/start` / `thread/resume` `config` adds `"mcp_servers.<name>.enabled": false` for names that appeared in the listing. Thread-level `skills.config` for Skills is unverified and remains closed for now.
- **Capabilities**: backend capability `extensionToggles: {mcp, skills}` indicates which kinds can be toggled; when neither is supported, **Skills & tools** shows only phones.
- **UI**: groups "Phone", "MCP", and "Skills", where checked MCP and Skill items are on and names are shown verbatim.

Local verification (2026-11-10): on Claude Code 2.1.302, both `skillOverrides` (including built-in Skills) and `deniedMcpServers` via `--settings` work, whereas `disabledMcpjsonServers` only affects project `.mcp.json`; with `disableAllHooks`, the dry run triggers no hooks. On Codex 0.166.0, thread-level `mcp_servers.<name>.enabled=false` works (0 tools in that thread); `skills/list` is not thread-scoped, so thread-level Skill disabling cannot be verified through it.

## Standalone Web page (2026-10-18)

The sidebar places **Extensions** under **Automation**, with command palette and `/extensions` direct access. The previous Extensions section in Settings was migrated here. The page splits into Overview and Management, opening on Overview by default. Overview reuses the Stats page's card and chart components to display catalog entries, Skills, plugins, disabled count, and distributions by Agent and type; clicking charts, legends, or counts opens the corresponding Management filter. Counts reflect the currently scanned catalog per Agent/profile—shared files may be counted multiple times and do not represent usage frequency or installed package counts; entries without declared enablement state are counted separately.

Management hides long descriptions by default while keeping search, type selection, filter trigger, and creation. Agent, configuration, scope, origin, status, and sorting move into a filter popover, with active filters shown as removable chips. The list uses virtualized viewport rendering. Details display read-only, built-in, and plugin origin badges while collapsing raw descriptions; management impact warnings stay in action confirmation dialogs. Detail content and the file editor scroll independently, the CodeMirror container has bounded height, and long paths render on a single line. Layout switches by the actual width of the extensions workspace, using an overlay detail view on narrow workspaces so the sidebar does not crush the list.

Catalog items are keyed jointly by `backend/profile/project` and native ID; same-named resources preserve distinct origins. Catalog reads run up to 3 concurrent requests with per-source error reporting; returning to the page reuses the in-memory catalog within the signed-in Workbench, refreshes in the background if older than 30 seconds, and supports manual refresh. Signing out clears the cache when the Workbench unmounts. The list renders only visible rows plus buffer, builds search text with the catalog, and loads details, files, and CodeMirror on demand.

Runtime state requires explicitly inspecting existing sessions rather than inferring from static discovery or enabled state. Details display state and tools per session, labeling entries that cannot be mapped one-to-one against TOML files as session reports for the current config. Capability probes run on demand; batch enable/disable processes only applicable items sequentially without auto-retrying writes, reporting partial failures and effective-timing notes. Catalogs refresh and slash caches invalidate after saves, creations, and native actions.

File saves preserve native target confinement, `editable` restrictions, diff preview, `expectedHash` conflict checks, and server backups. On conflict, drafts are kept and the latest file can be loaded as a diff base for merging. Switching resources, projects, or pages checks for unsaved changes, and navigation is blocked while save or management requests are in flight. Unmounting the page cancels pending catalog reads so late responses never write into a new context.

Skill management capabilities are returned per item by the server, so read-only source files no longer imply toggle inability. Codex/TRAE read back config switches via native `skills/list`, matching discovered items by path; reads for the same `profile/project` are coalesced and cached for 30 seconds, invalidated on change. Plugin Skills confirmed by the native catalog can also write native toggles, though deleting plugin files remains disallowed. `.system` built-in Skills remain read-only.

Claude Code uses `skillOverrides` starting in 2.1.129, and Droid uses `disabledSkills` starting in 0.173.0; the server verifies the local version before acting, writes the matching user or project settings, and preserves unrelated fields. Reads follow setting precedence and do not report enabled if another scope or Skill metadata still disables the Skill. Cursor and versions without verified native config support toggle between `SKILL.md` and `SKILL.md.riffet-disabled`, keeping supporting files and item IDs intact so disabled items can still be viewed, edited, and restored. File toggling affects any Agent sharing the same source directory.

"Delete Skill" on Web moves the Skill's own directory to `stateDir/skill-backups/<id>/skill`, records original path metadata, and returns the backup path in the result. Deletion requires `expectedHash` of the main file and shares the file lock with the editor; target collisions, shared symlinks, nested Skills, invalid directory boundaries, and cross-filesystem moves fail explicitly rather than widening deletion scope. Plugin-bundled and built-in directories cannot be deleted independently. Content already loaded into a session context is not retracted when files are deleted.

## Web per-Agent and per-type management (2026-10-23 revision)

Pagination and source revision: Web displays 20 items per page, showing only Previous, `page/total`, and Next when multiple pages exist, removing the separate footer total. Filter and context changes reset to page 1, and shrinking catalogs clamp the page number to the last page; select-all applies to the current page only and clears on page turn. LLM Provider selection and visible labels were removed: each Agent scans its local `local` profile, falling back to the default or first available profile when absent, without following the active session provider or merging catalogs across providers.

Follow-up adjustments: Agent switched to an explicit dropdown paired with configuration scope and search at the same content width; type tabs and list actions merged into one row, showing item count only for the active type and moving bulk selection into the list menu. Initial entry defaults to "User configuration", removing initialization and reactivation sync from the current session project while preserving explicit project selection. "Managed" no longer appears in the list; details and filters use "Externally maintained", preserving `readOnlyReason` details (plugin caches, shared symlinks, Agent/Riffet-maintained items, and native install policy limits—distinct from enterprise admin policies and not blocking native Skill toggles).

Web uses "single Agent → single config → single extension type" navigation, defaulting to Skills on an active Agent. Agent and extension type (Skill / MCP / Plugin, etc.) form two persistent navigation tiers with no cross-Agent or cross-type mixed listing. Search, scope, origin, and status filters act only within the current context, and resetting filters keeps Agent, config, and type. Switching context checks unsaved changes first and clears stale details and bulk selection.

The catalog uses a 76px two-line list—name on line 1, summary on line 2—without repeating Agent, type, or long paths in rows. Status shows only items needing attention, and checkboxes plus select-all appear only in bulk mode. Creation binds to the current Agent / config / type, and plugin installation binds to the current Agent / config.

Clicking an item opens a 600px right detail drawer (full-screen on small viewports) while keeping the background list width and scroll position intact. The drawer reuses Dialog focus and dismiss behavior, offering content view, files, runtime state, and editing; toggle and edit are primary actions, while update and delete live in the More menu. Action feedback and authorization links appear inline inside the drawer. Closing and switching preserve unsaved protection, and files keep hash conflict checks.

Origin, read-only file, and deletable badges after a Skill's name render as distinct pills with distinct icons and colors; deletability reflects actual action capability. Diagnostics open in a dedicated modal showing scrollable logs directly without collapsing.

Verification for the revision: `pnpm typecheck`, `pnpm build`, and `git diff --check` passed; source review completed for context isolation, modal feedback, and draft protection. No new UI tests were added, and browser visual/interactive acceptance was not run.

## macOS per-Agent and per-type management (2026-10-23 revision)

macOS mirrors single-Agent, single-type, default-user-configuration navigation with the same source selection as Web and no LLM Provider selector. Agent, configuration scope, and search sit across the top, followed by type tabs and list actions; rows use two lines (name and summary), with separate pills for Skill origin, read-only, and delete capability. Bulk mode toggles on demand with 20 items per page, page-scoped select-all, cleared selection on page change, and pagination controls shown only when multi-page.

Details use a standalone native sheet keeping content, files, runtime state, and edit flows; edit and toggle sit directly in view, with update and delete in the More menu. Closing, switching, and changing creation targets retain unsaved protection. Diagnostics also use a standalone sheet displaying logs directly with scrolling, copy, and refresh. Refreshing the catalog re-fetches management capabilities.

Clicking the window background outside a sheet dismisses the topmost sheet while reusing the close button's unsaved and in-flight guards; closing preview returns to editing, and background clicks neither trigger underlying list actions nor affect other Riffet windows.

Filters use a popover to pick scope, origin, and status directly; only active filters appear above the catalog, and sorting sits separately in the toolbar. Details specify a `960×760pt` reading size bounded by available screen space so layout does not fall back to the 520pt minimum width. Title and actions share one row, tabs and document controls share one row, and Markdown renders directly as content while origin and read-only details remain in the Files tab. Editing, creation, and save preview use a content-first layout with actions at the bottom.

Verification for the revision: macOS Debug build and source checks passed; no new UI tests were added, and live client visual/interactive acceptance was not run.

## macOS / Web reading and management layout (2026-10-23 initial version, superseded by the revisions above)

Opened on Management by default with Overview as a secondary entry. The catalog showed name, purpose, status, and Agent / config / origin, with checkboxes dedicated to bulk selection and row clicks opening details. Search occupied its own row; active filters stayed visible when collapsed. Plugin installation sat in the page toolbar.

When selected, wide workspaces allocated roughly 340–380pt / px to the catalog and the remainder to reading details; below 840pt on macOS or 1040px on Web, the catalog hid to show full details. Switching widths kept the same Inspector instance and preserved edit drafts. Web kept virtualized rendering at a fixed 124px row height synchronized with CSS. Available edit, toggle, update, and uninstall actions appeared at the top of details, reusing server action allowlists, native config capabilities, unsaved protection, and hash conflict checks.

Details had three tabs: Content, Files, and Runtime state. Initial open read the main file by `item.documentId`; Markdown reused the existing prose renderer and other files reused read-only code views (`CodeTextView` on macOS, `CodeMirror` on Web). Markdown could toggle raw source; editing kept the save-preview flow with Web line diffs. Only recognized front matter in Skill main files was omitted in reading mode while kept intact in raw source. Items without a main file displayed description, origin, and file links rather than substituting arbitrary supporting files. Owning plugins present in the catalog linked directly.

Successful management actions re-read the current file and followed new document IDs if the main file was renamed; failed reads kept the requested file ID so retries did not jump to another file. Runtime state remained an explicit query (static enabled never meant loaded), with query failures shown inside the detail view. Local links in Web Markdown could open only discovered associated files of that extension rather than requesting undiscovered local resources as URLs or widening file access. Relative resources in Mac Markdown remained limited by the existing reader.

Design references: [VS Code's list and README / Contributions details](https://code.visualstudio.com/docs/configure/extensions/extension-marketplace), [JetBrains plugin details and management actions](https://www.jetbrains.com/help/idea/managing-plugins.html), and [Raycast's extension details and standalone configuration](https://developers.raycast.com/basics/install-an-extension). Riffet manages discovered entries by real Agent / config / origin without adding unbacked marketplace rankings, ratings, or featured categories.

Verification for that pass: `pnpm typecheck`, `pnpm build`, macOS Debug build, `perf-lint`, and `git diff --check` passed; 23 tests across the extension routes, Skill files, and Skill settings suites passed. No new dependencies or UI tests were added; live plugin mutation and full cross-client interactive acceptance were not run.

## Prior cross-client coverage (2026-10-13)

Mobile extension settings reuse `SettingsGroup` / `SettingsRow`, and macOS uses grouped `Form`. Lists use full content width; selecting an item opens details and files, and macOS drills into a separate edit page. Full paths, load diagnostics, and runtime state sit in details or collapsible sections.

The older Web catalog grouped and batched by own files versus owning plugins, merging some same-named resources for per-origin selection. The standalone page replaced this with a flat catalog preserving distinct origins and virtualized rendering without inferring the effective version. Dropdowns continue reusing the unified `Select` with a 44px tap target on narrow viewports.

UI revisions were verified with off-screen PNG snapshots of actual macOS components against Settings (`SettingsComponents`) and Appearance swatches, covering light list, dark list, details, and edit across a `664×640pt` content area with fixed fixture data (not a substitute for end-to-end live client acceptance). `ExtensionSettingsSnapshotTests` passed; Web typecheck/build, Kotlin `shared` compilation, and 35 theme contract/contrast tests passed.

All six backends share catalog, detail, document read/write, and creation APIs; clients query by Agent/profile and current project. Catalogs include Skill supporting files, plugin ownership, read-only reasons, and origins. All clients preview before saving: Web uses CodeMirror line diffs, mobile shows before/after full text, and macOS shows pending full-text preview. Context switches and edit exits preserve unsaved guards. macOS retains in-process drafts plus original file hashes after closing Settings, clearing unsaved drafts when Riffet quits.

| Agent | File-layer coverage | Native management integration |
| --- | --- | --- |
| Cursor | Skills, MCP, Hooks, Rules, Commands, plugin manifests | Managed via config files; does not claim unverified plugin CLI support |
| Codex | Skills, `AGENTS.md` / Rules, Prompts, `hooks.json`, `config.toml`, plugin cache and native installed manifest | Skill toggles, online MCP reload/auth, and catalog queries; plugin add/remove probed from local `--help` |
| Claude Code | Skills, Rules, Commands, project MCP, settings hooks, plugin manifests | Plugin install/uninstall/enable/disable/update probed from local `--help` |
| DSH | profile bundles, user patches, plugin files | Native `pluginManager` install/enable/disable/uninstall, online bundle status |
| Droid | Skills, Commands, MCP, standalone/legacy hooks configs, plugin manifests | Plugin install/uninstall/update probed from local `--help` |
| TRAE CLI | Skills, native TOML, plugin manifests | Reuses supported App Server seams; plugin actions probed from local `--help` |

Adapter capabilities are upper bounds; visible buttons depend on item actions, installed version, and `--help` probing. When a CLI lacks project flags, project-scoped actions are rejected rather than silently widened to user scope. Installation accepts native plugin names only, never arbitrary shell commands or arbitrary URLs. Built-in items, managed items, plugin caches, and shared symlinks cannot be edited directly; self-authored plugin sources are editable, uninstalling plugin-bundled components goes through plugin management, and natively supported Skill toggles are exposed individually.

Codex enriches native plugin identities from `installed` records in `plugin list --json`, exposing management actions only for entries whose install policy is `AVAILABLE`. Cache directories are always read-only and never used to infer uninstall targets. Other Agents expose actions for existing plugins only when a reliable identifier is available in native config; when TRAE/Droid CLIs lack a JSON list protocol, terminal display output is not parsed—they still support install, while existing plugins without a reliable identity mapping must be managed through the native CLI.

Static TOML files for Codex/TRAE are edited as raw text without introducing a TOML parser dependency, and per-entry MCP/Hook status is not fabricated. JSON validates syntax before save; TOML/YAML editors explicitly note that syntax is not validated. Multi-line credentials that cannot be reliably redacted and backfilled refuse display and save, prompting the user to use the native editor. Claude's global `.claude.json` exposes only the `mcpServers` projection while preserving all other fields on save. Skill toggles write to user config and may affect other projects referencing the same Skill.

Droid currently provides no verified custom `configDir` mapping at runtime, so the extensions API rejects non-default directory overrides to prevent the editor and native commands from writing to different directories. Other profile roots stay aligned with native launch configuration.

Runtime state reads only active online connections; Codex/TRAE Skill toggles additionally query via short-lived management App Server processes without creating conversations. Native Skill/Hook directory listings prove discoverability only, not execution; only native MCP connection state indicates loaded status. DSH management actions may explicitly start a management connection. OAuth returns an authorization URL for the user to complete rather than auto-opening a browser; when server and client are on different machines, complete the callback on the machine running the Agent.

DSH user extensions switched to stable profile identities while keeping bridge and model config in a separate overlay. Upgrades migrate the profile matching the legacy identity and keep the original directory without auto-merging other historical config-hash directories. Default sessions, storage, and attachments reside in the shared `DSH_HOME`, while custom user data paths continue following the original patch. When modifying config for the same profile, active tasks block a second writer process from starting, and idle old processes shut down first.

Writes share a 1 MB size limit, redacted field backfill, SHA-256 conflict checks, serialized saves per path, atomic replacement, and backups. Successful edits invalidate server and Web slash command caches so the next menu refresh reads the updated catalog. Editors target only discovered native paths, with bounded scan depth and file counts.

## Built-in Riffet Skills

Riffet ships its own Skills with the server (`apps/server/src/prompts/`), stored outside any Agent directory and attached at launch. The extension catalog lists them as an independent origin: `scope: 'riffet'`, labeled "Riffet" in the UI, and filterable by scope.

- When listed: backend is `claude` and the project is an Assistant project (`Project.system === 'assistant'`). Catalogs for other backends or projects are unchanged. Which scenario applies is decided solely in `riffetSkillScenario` inside `extensions/riffet-skills.ts`; add mappings there for future scenarios.
- Entries: one item per Skill, `kind: 'skill'`, named `riffet:<name>` (the name seen by the model), description taken from the Skill's front matter, `enabled: true`, `actions: []`, and `readOnlyReason` set to `"Provided by Riffet. Updated with the server."`.
- Documents: `GET …/extensions/documents/:docId` returns the full `SKILL.md` from server memory without reading disk or workspace file routes (`editable: false`). Document IDs hash backend, profile, scenario, and Skill name into the same 40-hex-character format as regular documents. Writes such as save, disable, and delete return `EXTENSION_READ_ONLY` just like other read-only items.
- Updates: track server releases and cannot be edited here; counted under Skills in summaries alongside other origins.
- Isolated launch catalog scope: Assistant launches Claude Code without reading the user config directory ([ASSISTANT.md](ASSISTANT.md) §4). In this context, the catalog keeps only `riffet`-scoped items and items inside the project directory (Skills symlinked into the project directory carry `scope: 'managed'` and are kept), and creation targets are restricted to project scope. Entries, details, and documents apply the same filter so hidden item IDs cannot be read, written, or acted on in this context; installed plugins reported by native commands are filtered the same way. Filtering lives in `scopeInEffect` in `extensions/riffet-skills.ts` and at the end of `discovery.ts`. Plugins enabled in the Assistant directory's `.claude/settings.json` are not currently listed as catalog items, though Skills they provide still count toward Assistant's "Capabilities" count.

## Built-in Riffet capabilities and configuration overview (2026-11-22)

The source selector in the Extensions top bar orders Agents in standard order (`claude`, `codex`, `antigravity`, `cursor`, `pi`, `traex`, `droid`, `dsh`, followed by plugin Agents) and appends a standalone **Riffet** source (persisted locally per last visit) for read-only inspection of all built-in capabilities and non-sensitive runtime configuration on the local server. Each item carries a pill showing how it activates (automatic, per-session toggle, Assistant only, task session only, requires capability pack, live read-only):

- **Endpoints**: `GET /api/extensions/riffet`, `GET /api/extensions/riffet/:itemId`, and `GET /api/extensions/riffet/documents/:documentId` (`apps/server/src/extensions/riffet-catalog.ts`), reusing `ExtensionItem` / `ExtensionDetail` / `ExtensionDocument` contracts with all items read-only (`scope: 'riffet'`, `editable: false`, `actions: []`).
- **Categories**:
  - `MCP`: lists all tool groups of Riffet's built-in MCP (`riffet`) by injection condition (`riffet:core`, `riffet:agents`, `riffet:remote`, `riffet:devices`, `riffet:task`, `riffet:assistant` including the Workbench read-only capability catalog) plus declared plugin tool groups with current enablement, tool descriptions, and parameter schemas.
  - `Skills`: lists all server-bundled built-in Skills (Assistant and built-in capability pack templates), with click-to-preview read-only full text and linked memory templates.
  - `Rules`: lists default Assistant rules, system prompts, Model Chat prompts, task verification specs, and the four phone screen operation specs.
  - `Config`: live summary of non-sensitive runtime settings (version, default session and Assistant background config, Agent extension compatibility matrix, plugin extension points, linked servers, and paired device status); must never include credentials or secrets.
- **Multi-server**: Type B (local server configuration and docs); `/api/extensions/*` is registered as `deny` in the link policy table and viewed on each server's own Web UI.
- **Mac**: Type M (management and overview pages; legacy Mac extensions page is frozen), accessed via Web.

## Verification and limitations

Server tests cover profile/session isolation, path traversal and symlinks, secrets and Claude projections, concurrent same-hash saves, plugin ownership, native templates, command arguments and scopes, MCP pagination, native client cleanup, DSH migration, and single-profile run locks. Kotlin client tests cover query and `expectedHash` protocols plus extended field compatibility. Build checks cover TypeScript, Web/server, Kotlin JVM, and macOS.

That verification pass did not install/uninstall plugins, execute hooks, or complete OAuth flows in a real user environment; management commands were verified with isolated fixtures/mocks, and browser automation was not used. Marketplace search, automatic cross-Agent conversion, remote organization management policies, and structured TOML/YAML editing were out of scope.

2026-10-13 verification results:

- `pnpm test`: 133 files, 1,333 tests passed; final native hook template adjustments were further verified by 11 extension service tests.
- `pnpm typecheck` and `pnpm build`: passed.
- `:contracts:jvmTest :client:jvmTest :shared:compileKotlinJvm`: passed.
- macOS `build.sh test`: final source compilation passed; 14 unit tests passed and 1 failed (`LayoutTests.swift:22` width assertion on the session composer: actual 505 vs max 420, unrelated to the extension settings page, left unmodified).
- Local read-only discovery covered all six backends; Codex native JSON listing returned 19 installed plugins, 14 of which had install policies allowing management. No live plugin mutation commands were executed.

## References

- Local Codex 0.160.0 and TRAE CLI 0.209.1 App Server schemas: `skills/list`, `skills/config/write`, `hooks/list`, `mcpServerStatus/list`, `config/mcpServer/reload`, `mcpServer/oauth/login`; `--help` probing gates plugin operations.
- [Codex Hooks](https://learn.chatgpt.com/docs/hooks), [Codex Skills](https://developers.openai.com/codex/skills/), [Codex MCP](https://developers.openai.com/codex/mcp/).
- [Claude Code Plugins](https://code.claude.com/docs/en/plugins), [MCP](https://code.claude.com/docs/en/mcp), [Hooks](https://code.claude.com/docs/en/hooks).
- [Claude Code Skill visibility](https://code.claude.com/docs/en/skills#override-skill-visibility-from-settings), [official changelog](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21129); [Cursor staff explanation on entrypoint-file disabling](https://forum.cursor.com/t/how-to-toggle-all-skills-at-once-instead-of-disabling-them-one-by-one/161306/6).
- [Factory Plugins](https://docs.factory.com/harness/plugins), [Skills](https://docs.factory.com/harness/skills), [Hooks](https://docs.factory.com/harness/hooks), [MCP](https://docs.factory.com/harness/mcp).
- Local `@deepseek-ai/dsh@0.2.0-rc.2` plugin-manager types, profile/bundle loading implementation, and default `DSH_HOME` path definitions.
