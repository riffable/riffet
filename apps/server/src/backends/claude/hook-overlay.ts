import { extensionsOffNames } from '../../extension-toggles.js';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_CALL_BUDGET, type Project, type Session } from '../../../../../packages/contracts/src/index.js';
import { buildHookCommandPrefix, buildStatuslineCommandPrefix } from '../shared/hook-command.js';
import { modelSourceOf } from '../shared/model-source.js';
import type { NativeBackendHost, NativeBackendProfileConfig, RiffetMcpServerSpec } from '../types.js';
import type { ClaudeHookBridge } from './hook-bridge.js';
import { shellQuote, readConfiguredTui, readStatusLineForward, readOwnerConnection, configDirOf, gatewayBearer, apiKeyHelper, providerEnv } from './launch.js';
import { CLAUDE_MEMBER_MEMORY_ENV, standingDirectories, standingLaunchArgs } from './standing.js';
import { selectedFast } from './models.js';

const moduleDir = dirname(fileURLToPath(import.meta.url));
const hookScriptPath = resolve(moduleDir, 'hook-cli.mjs');
const statuslineScriptPath = resolve(moduleDir, 'statusline-cli.mjs');

/**
 * A request that waits on a person (a permission, a question) has no deadline of its own: it stays
 * answerable for as long as the CLI keeps waiting, and ends only by an answer, the transcript showing
 * the CLI got one, the turn ending, the process exiting or the hook connection closing.
 *
 * Claude Code kills a hook command at its registered `timeout` and then draws its own native dialog,
 * which Riffet can no longer answer through the hook. These hooks are therefore registered for a day,
 * far past any realistic wait, so the connection (not a clock) decides when they end: `hook-cli.mjs`
 * exits the moment the server closes it, and the server closes it when the CLI exits or the turn ends.
 * Every other hook keeps the routine timeout: a stuck server must not stall each tool call for a day.
 * `RIFFET_CLAUDE_INTERACTION_HOOK_TIMEOUT_MS` shortens it for the end-to-end probe only.
 */
const INTERACTION_HOOK_TIMEOUT_MS = 24 * 60 * 60_000;
const HOOK_TIMEOUT_MS = 10 * 60_000;
const STANDING_TRANSCRIPT_DAYS = 3650;
/** Skills of the CLI's built-in plugins, which `disableBundledSkills` does not cover (verified on 2.1.322). */
const STANDING_OFF_SKILLS = ['plugin-authoring'];
/**
 * Off in every launch. `auto-mode-setup` is the auto-mode environment wizard: in auto mode the CLI offers it
 * after a turn as a terminal dialog, then reads this machine's shell history and other repositories and writes
 * the reader's global `autoMode.environment`. Conversations outside a project start in a fresh directory each
 * time, so the offer comes back and each run records a throwaway directory. In 2.1.332 this override both
 * withholds the offer and refuses the command.
 */
const LAUNCH_OFF_SKILLS = ['auto-mode-setup'];

function interactionHookTimeoutMs(): number {
  const override = Number(process.env.RIFFET_CLAUDE_INTERACTION_HOOK_TIMEOUT_MS);
  return Number.isFinite(override) && override >= 1000 ? Math.ceil(override) : INTERACTION_HOOK_TIMEOUT_MS;
}

export class ClaudeHookOverlay {
  private unregisterHooks?: () => void;
  private tempDir?: string;
  overlayFile?: string;
  /** This launch's `--mcp-config` file, when the conversation has Riffet tool groups. */
  mcpConfigFile?: string;
  hookUrl?: string;
  hookToken?: string;

  constructor(private readonly deps: {
    host: NativeBackendHost;
    bridge: ClaudeHookBridge;
    nativeSessionId: string;
    project: Project;
    profile(): NativeBackendProfileConfig;
    session(): Session;
    isDisposed(): boolean;
    onHook: Parameters<ClaudeHookBridge['register']>[1];
    /**
     * A launch ahead of its conversation (a warm one): there is no conversation record to read, so it is
     * launched as a new conversation from the composer is, with this Riffet MCP server. Its hooks are held by
     * whoever started it (`ClaudeHookBridge.hold`) and it names its own first id as their owner.
     */
    draft?: { riffetMcp?: RiffetMcpServerSpec };
  }) {}

  /** Whether this runtime is the destination of its conversation's hooks. */
  get registered(): boolean { return this.unregisterHooks !== undefined; }

  /** Makes this runtime the destination of its conversation's hooks, whoever launched the CLI behind them. */
  async registerHooks(): Promise<void> {
    if (this.deps.isDisposed() || this.unregisterHooks) return;
    const bridge = await this.deps.bridge.start();
    if (this.deps.isDisposed() || this.unregisterHooks) return;
    this.hookUrl = bridge.url;
    this.hookToken = bridge.token;
    // A CLI started ahead of the conversation names the id it first ran under as its owner; the conversation keeps
    // that id (current, or earlier after `/clear`), so every id it has had stands for it.
    const record = this.deps.host.getSession(this.deps.session().id);
    const ids = [record.nativeSessionId, ...record.previousNativeSessionIds ?? []].filter((id): id is string => Boolean(id));
    this.unregisterHooks = this.deps.bridge.register(this.deps.nativeSessionId, this.deps.onHook, [this.deps.session().id, ...ids]);
  }

  async ensureHookServer(model: string | undefined, maxTokens?: number): Promise<{ args: string[]; mcpConfigFiles: string[]; compactAtTokens?: number } | undefined> {
    const draft = this.deps.draft;
    if (draft) {
      const bridge = await this.deps.bridge.start();
      this.hookUrl = bridge.url;
      this.hookToken = bridge.token;
    } else await this.registerHooks();
    if (!this.tempDir) {
      this.tempDir = await mkdtemp(join(tmpdir(), 'riffet-claude-'));
      await chmod(this.tempDir, 0o700);
      this.overlayFile = join(this.tempDir, 'settings.json');
    }
    // The descriptor is how a CLI finds the server again after it restarts: it is read on every hook.
    const descriptor = this.deps.bridge.descriptorPath ? ` --descriptor ${shellQuote(this.deps.bridge.descriptorPath)}` : '';
    const hookCommand = buildHookCommandPrefix(hookScriptPath);
    const ownerArg = ` --owner ${shellQuote(draft ? this.deps.nativeSessionId : this.deps.session().id)}`;
    const hookWith = (timeoutMs: number) => ({ type: 'command', command: `${hookCommand} ${timeoutMs}${descriptor}${ownerArg}`, timeout: Math.ceil(timeoutMs / 1000) });
    const commandHook = hookWith(HOOK_TIMEOUT_MS);
    const interactionHook = hookWith(interactionHookTimeoutMs());
    /**
     * The status line is where Claude Code states the context window, and it states it nowhere else:
     * no transcript record, no config file, no API frame carries it (see `context.ts`). This launch
     * therefore installs the collector, which forwards the payload over the hook bridge; a reader's
     * own status line command is handed the same bytes so their bar keeps rendering.
     */
    const configDir = configDirOf(this.deps.profile());
    const forward = await readStatusLineForward(configDir, this.deps.project.cwd);
    const statusLineCommand = buildStatuslineCommandPrefix(statuslineScriptPath)
      + descriptor + (forward ? ` --forward ${shellQuote(forward)}` : '');
    // Claude Code composes hook registrations across managed/user/project/--settings sources.
    // This overlay only adds our hooks, so existing user and project hooks remain intact.
    const fastMode = selectedFast(model);
    const gateway = gatewayBearer(this.deps.profile());
    const helper = apiKeyHelper(this.deps.profile());
    const provider = {
      ...providerEnv(this.deps.profile()),
      ...(maxTokens !== undefined ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(maxTokens) } : {}),
      // Anthropic documents this for bearer-only gateways, whose account availability probe cannot
      // authenticate. Native model/managed-policy gates and the upstream request still decide Fast.
      ...(gateway && fastMode === true ? { CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK: '1' } : {}),
    };
    // Riffet tools (docs/DEVICES.md §2) reach this launch through a file of its own, never `~/.claude.json`.
    const riffetMcp = draft ? draft.riffetMcp : this.deps.host.riffetMcp?.server(this.deps.session().id);
    if (riffetMcp) {
      this.mcpConfigFile = join(this.tempDir!, 'mcp.json');
      const timeout = AGENT_CALL_BUDGET.mcpToolTimeoutSeconds * 1000;
      const serverEntry = riffetMcp.http
        ? { type: 'http', url: riffetMcp.http.url, headers: riffetMcp.http.headers, timeout }
        : { type: 'stdio', command: riffetMcp.command, args: riffetMcp.args, timeout };
      await writeFile(this.mcpConfigFile, `${JSON.stringify({ mcpServers: { [riffetMcp.name]: serverEntry } })}\n`, { mode: 0o600 });
    } else this.mcpConfigFile = undefined;
    // Extensions this conversation switched off (docs/EXTENSIONS.md): read from the session record, so a change applies at the next launch like its tool groups.
    const record = draft ? undefined : this.deps.host.getSession(this.deps.session().id);
    const standing = record && this.deps.host.standing?.launch(this.deps.project, record);
    // Left out with the rest of the reader's settings, their sign-in is carried here; the profile's own still wins.
    const owner = standing ? await readOwnerConnection(configDir, this.deps.project.cwd) : { settings: {} };
    // Primary-screen Ink mode leaves large blank gaps at the bottom whenever tool blocks collapse
    // or the pane widens from background size; default to fullscreen alt-screen unless settings
    // already choose a `tui` mode explicitly.
    const configuredTui = await readConfiguredTui(configDir, this.deps.project.cwd, { includeUser: !standing });
    const extensionsOff = record?.extensionsOff;
    // A standing conversation's skills are the ones in its directory. The CLI's own (code review, plugin authoring…)
    // are for coding work: `disableBundledSkills` drops them, and `plugin-authoring`, which comes with a built-in
    // plugin that switch leaves in place, is turned off by name.
    const disabledSkills = extensionsOffNames(extensionsOff, 'skill');
    const offSkills = [...LAUNCH_OFF_SKILLS, ...disabledSkills, ...(standing ? STANDING_OFF_SKILLS : [])];
    const offMcp = extensionsOffNames(extensionsOff, 'mcp');
    const additionalDirectories = standing ? standingDirectories(standing, this.deps.project.cwd) : [];
    const overlay = {
      ...owner.settings,
      ...(configuredTui ? {} : { tui: 'fullscreen' }),
      ...(standing || Object.keys(provider).length || owner.env ? {
        env: { ...owner.env, ...provider, ...(standing ? CLAUDE_MEMBER_MEMORY_ENV : {}) },
      } : {}),
      skillOverrides: Object.fromEntries(offSkills.map(name => [name, 'off'])),
      ...(standing ? { disableBundledSkills: true } : {}),
      // The member home's CLAUDE.md imports the private profile. Restricted launches receive AGENTS.md explicitly.
      ...(standing?.publicStateRoot && standing.instructionFiles[0] ? {
        claudeMdExcludes: [join(dirname(standing.instructionFiles[0]), 'CLAUDE.md')],
      } : {}),
      ...(offMcp.length ? { deniedMcpServers: offMcp.map(serverName => ({ serverName })) } : {}),
      // The workbench's own tools act only on this conversation; asking before each would make a
      // wake-up or notice wait for a reader who may be away. Permission rules merge across sources.
      ...(riffetMcp || standing ? { permissions: {
        ...(additionalDirectories.length ? { additionalDirectories } : {}),
        ...(riffetMcp || standing?.allow?.length ? { allow: [...(riffetMcp ? [`mcp__${riffetMcp.name}`] : []), ...(standing?.allow ?? [])] } : {}),
        // A deny rule holds in every permission mode. It stops the CLI's file tools, not a shell command.
        ...(standing?.protectedFiles.length || standing?.hiddenPaths?.length ? { deny: [
          ...(standing?.protectedFiles ?? []).map(file => `Edit(/${file})`),
          ...(standing?.hiddenPaths ?? []).flatMap(path => [`Read(/${path})`, `Read(/${path}/**)`, `Edit(/${path})`, `Edit(/${path}/**)`]),
        ] } : {}),
      } } : {}),
      // A flag-scoped helper takes precedence over saved Console and OAuth credentials. Native
      // client construction awaits it, keeping both auth paths on the selected profile. The
      // command reads the child's scoped environment, so it also survives server restarts that
      // detach the still-running CLI and remove its temporary settings file.
      ...(helper ? { apiKeyHelper: helper } : {}),
      // The shared transcript directory retains its existing lifetime. Member memory comes from Riffet.
      ...(standing ? { autoMemoryEnabled: false, cleanupPeriodDays: STANDING_TRANSCRIPT_DAYS } : {}),
      ...(fastMode === undefined ? {} : { fastMode }),
      // Publishing to claude.ai requires Anthropic account auth, absent from this bearer gateway.
      ...(gateway || modelSourceOf(this.deps.profile().config) ? { enableArtifact: false } : {}),
      /**
       * Bypass-permissions and auto mode each gate their first use behind a one-time TUI disclaimer.
       * Both are ordinary settings keys, and `--settings` is the `flagSettings` source the check
       * reads, so the workbench answers them here: the reader already chose the mode in the UI, and
       * a mode that can only be confirmed in a terminal is a mode the UI cannot offer. The write is
       * scoped to this launch's overlay file; the reader's own settings are untouched.
       */
      skipDangerousModePermissionPrompt: true,
      skipAutoPermissionPrompt: true,
      statusLine: { type: 'command', command: statusLineCommand },
      hooks: {
        SessionStart: [{ hooks: [commandHook] }],
        SessionEnd: [{ hooks: [commandHook] }],
        UserPromptSubmit: [{ hooks: [commandHook] }],
        PermissionRequest: [{ hooks: [interactionHook] }],
        PermissionDenied: [{ hooks: [commandHook] }],
        PreToolUse: [{ hooks: [interactionHook] }],
        PostToolUse: [{ hooks: [commandHook] }],
        PostToolUseFailure: [{ hooks: [commandHook] }],
        Stop: [{ hooks: [commandHook] }],
        StopFailure: [{ hooks: [commandHook] }],
        // In the background: a PreCompact hook's stdout becomes instructions for the summary, and this one only listens.
        PreCompact: [{ hooks: [{ ...commandHook, async: true }] }],
      },
    };
    await writeFile(this.overlayFile!, `${JSON.stringify(overlay)}\n`, { mode: 0o600 });
    await chmod(this.overlayFile!, 0o600);
    if (standing) return {
      args: await standingLaunchArgs(standing, this.deps.project.cwd, this.tempDir, disabledSkills),
      mcpConfigFiles: standing.mcpConfigFiles,
      compactAtTokens: standing.compactAtTokens,
    };
  }

  async dispose(): Promise<void> {
    this.unregisterHooks?.();
    this.unregisterHooks = undefined;
    if (this.tempDir) await rm(this.tempDir, { recursive: true, force: true }).catch(() => undefined);
    this.tempDir = undefined;
  }
}
