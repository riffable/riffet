import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { runtimeSettings as dshRuntimeSettings } from '../../../apps/server/src/backends/dsh/settings.js';
import { resolveCliExecutable } from '../../../packages/plugin-api/src/kit/cli-resolve.js';
import { resolveCursorExecutable } from '../../../plugins/riffet/cursor/cli-driver.js';
import type { BackendTier, BuiltinCliBackendId } from '../manifest.js';
import {
  DEFAULT_CLAUDE_TOOLS,
  DEFAULT_GENERIC_TOOLS,
  DEFAULT_TRAEX_TOOLS,
  type MockLlmHub,
  type TckToolMap,
  type ToolArgProfile,
} from '../mock-llm/index.js';
import type { CompatSandbox } from '../sandbox.js';
import { prepareTraexMock, traexMockEnv, traexMockExecutable } from './traex.js';

export type BackendProtocol =
  | 'anthropic-messages'
  | 'openai-responses'
  | 'openai-chat'
  | 'google-generative-ai'
  | 'proprietary';

export type BackendToolArgProfile = ToolArgProfile;

export type BackendToolMap = TckToolMap & {
  readonly argProfile?: BackendToolArgProfile;
};

export interface BuildProfileInput {
  mockHub: MockLlmHub;
  sandbox: CompatSandbox;
  executable?: string;
  model?: string;
  profileId?: string;
  live?: boolean;
}

export interface BuiltProfileSpec {
  profileId: string;
  payload: Record<string, unknown>;
  model?: string;
  liveOnly?: boolean;
  note?: string;
}

export interface BackendCompatSpec {
  readonly id: BuiltinCliBackendId | string;
  readonly label: string;
  readonly tier: BackendTier;
  readonly protocol: BackendProtocol;
  readonly defaultCommand: string;
  readonly executableEnvVar?: string;
  readonly defaultModel: string;
  readonly toolMap: BackendToolMap;
  /** Changes made by this CLI when pasting into its terminal composer. HTTP trim happens first. */
  readonly pasteNormalization?: {
    readonly tabs?: { readonly spaces: number; readonly onlyUnfolded?: boolean };
    readonly trimTrailingNewlines?: boolean;
  };
  readonly skillFixture?: { directory: string; slashKind: 'skill' | 'command'; slashName: string };
  /** /new needs the main conversation of a continuous member. Regular sessions use /clear. */
  readonly newTopicCommand?: '/new' | '/clear';

  /** Built-in plugin ID that must be enabled when booting the in-process server. */
  readonly requiresPlugin?: 'riffet.cursor' | 'riffet.antigravity' | string;
  /** External development plugin directory loaded via `RIFFET_DEV_PLUGINS`. */
  readonly pluginDir?: string;
  /** Matches the driver's `traits.survivesRestart` declaration. */
  readonly supportsRestartTakeover: boolean;
  /** Whether the backend supports Riffet background tasks + stopActivity lifecycle. */
  readonly supportsBackgroundTasks: boolean;
  /** Whether the backend supports subagent invocation / child lanes. */
  readonly supportsSubagents: boolean;
  /** Whether the CLI opens a turn of its own when a background task ends (`subagent-bg-unblocked` then checks that turn settles). */
  readonly completionStartsTurn?: boolean;
  /** Scenarios the offline mode cannot express for this backend, with the reason; they are reported `not-applicable`. */
  readonly mockNotApplicable?: Readonly<Record<string, string>>;
  /** Error text exposed by the persisted outcome of a model-rejected turn. */
  readonly turnErrorEvidence?: 'reason-only';
  /** Backend-specific approval mode identifiers for approval vs auto-run scenarios. */
  readonly approvalModes?: {
    readonly ask?: string;
    readonly auto?: string;
  };
  /** Optional isolated CLI home initialization (e.g. Claude onboarding, Codex config.toml, Droid BYOK). */
  prepareCliHome?(input: { sandbox: CompatSandbox; mockHub: MockLlmHub; model: string; executable?: string; prevExecutable?: string }): Promise<void>;
  /** Extra process env vars applied while running TCK for this backend. */
  extraEnv?(input: { sandbox: CompatSandbox; mockHub: MockLlmHub; live: boolean }): Record<string, string>;
  /** Builds the `POST /api/backends/:id/profiles` payload for isolated TCK runs. */
  buildProfilePayload(input: BuildProfileInput): BuiltProfileSpec;
}

export interface ExternalPluginBackendOptions {
  pluginDir?: string;
  label?: string;
  tier?: BackendTier;
  protocol?: BackendProtocol;
  command?: string;
  model?: string;
  toolMap?: Partial<BackendToolMap>;
  supportsRestartTakeover?: boolean;
  supportsBackgroundTasks?: boolean;
  supportsSubagents?: boolean;
  requiresPlugin?: string;
}

const CLAUDE_TCK_TOOLS: BackendToolMap = {
  ...DEFAULT_CLAUDE_TOOLS,
  argProfile: 'claude',
};

const CODEX_TCK_TOOLS: BackendToolMap = {
  read: 'read_file',
  write: 'apply_patch',
  bash: 'exec_command',
  subagent: 'collaboration.spawn_agent',
  askUser: 'request_user_input',
  argProfile: 'codex',
};

const PI_TCK_TOOLS: BackendToolMap = {
  read: 'read',
  write: 'write',
  bash: 'bash',
  subagent: 'subagent',
  askUser: undefined,
  argProfile: 'pi',
};

const DSH_TCK_TOOLS: BackendToolMap = {
  read: 'read',
  write: 'write',
  bash: 'bash',
  subagent: 'subagent',
  askUser: 'ask_user_question',
  argProfile: 'dsh',
};

const DROID_TCK_TOOLS: BackendToolMap = {
  read: 'Read',
  write: 'Create',
  bash: 'Execute',
  subagent: 'Task',
  askUser: 'AskUser',
  argProfile: 'droid',
};

const ANTIGRAVITY_TCK_TOOLS: BackendToolMap = {
  read: 'read_file',
  write: 'write_file',
  bash: 'run_command',
  subagent: 'invoke_subagent',
  askUser: 'ask_question',
  argProfile: 'antigravity',
};

const CURSOR_TCK_TOOLS: BackendToolMap = {
  read: 'Read',
  write: 'Write',
  bash: 'Shell',
  subagent: 'Task',
  askUser: 'AskQuestion',
  argProfile: 'cursor',
};

function resolvedExecutable(spec: { defaultCommand: string; executableEnvVar?: string }, override?: string): string {
  if (override?.trim()) return override.trim();
  if (spec.executableEnvVar) {
    const fromEnv = process.env[spec.executableEnvVar]?.trim();
    if (fromEnv) return fromEnv;
  }
  return spec.defaultCommand;
}

const CURSOR_EXECUTABLE = { defaultCommand: 'cursor-agent', executableEnvVar: 'CURSOR_AGENT_CLI' };

/** A launcher that now runs Grok Build stands for the Cursor CLI left beside it, as in the plugin. */
function cursorExecutable(override?: string): string {
  return resolveCursorExecutable(resolvedExecutable(CURSOR_EXECUTABLE, override)).executable;
}

/** The CLI a run of this backend would start, or nothing when this machine has none. */
export function installedExecutable(spec: Pick<BackendCompatSpec, 'id' | 'defaultCommand' | 'executableEnvVar'>, override?: string): string | undefined {
  const command = resolvedExecutable(spec, override);
  if (spec.id === 'cursor') {
    const cursor = resolveCursorExecutable(command);
    return cursor.replacedByGrok || !resolveCliExecutable({ command: cursor.executable }).resolved ? undefined : cursor.executable;
  }
  const found = resolveCliExecutable({ command });
  return found.resolved ? found.executable : undefined;
}

const CLAUDE_MOCK_API_KEY = 'tck-mock-anthropic-key';

export const BUILTIN_BACKEND_SPECS: Record<BuiltinCliBackendId, BackendCompatSpec> = {
  claude: {
    id: 'claude',
    label: 'Claude Code',
    tier: 'A',
    protocol: 'anthropic-messages',
    defaultCommand: 'claude',
    executableEnvVar: 'CLAUDE_CLI',
    defaultModel: 'claude-mock-4',
    pasteNormalization: { tabs: { spaces: 4 }, trimTrailingNewlines: true },
    toolMap: CLAUDE_TCK_TOOLS,
    skillFixture: { directory: '.claude/skills', slashKind: 'skill', slashName: 'compat-skill' },
    supportsRestartTakeover: true,
    supportsBackgroundTasks: true,
    supportsSubagents: true,
    approvalModes: { ask: 'manual', auto: 'bypassPermissions' },
    async prepareCliHome({ sandbox }) {
      const claudeDir = join(sandbox.cliHome, 'claude');
      await mkdir(claudeDir, { recursive: true, mode: 0o700 });
      const claudeJson = {
        hasCompletedOnboarding: true,
        numStartups: 1,
        projects: {
          [sandbox.projectDir]: {
            hasTrustDialogAccepted: true,
            allowedTools: [],
          },
        },
        customApiKeyResponses: {
          approved: [CLAUDE_MOCK_API_KEY.slice(-20)],
          rejected: [],
        },
      };
      const settingsJson = {
        skipDangerousModePermissionPrompt: true,
      };
      await Promise.all([
        writeFile(join(claudeDir, '.claude.json'), `${JSON.stringify(claudeJson, null, 2)}\n`, { mode: 0o600 }),
        writeFile(join(claudeDir, 'settings.json'), `${JSON.stringify(settingsJson, null, 2)}\n`, { mode: 0o600 }),
      ]);
    },
    buildProfilePayload({ mockHub, sandbox, executable, model, profileId, live }) {
      const id = profileId ?? 'compat-claude';
      const chosenModel = model ?? 'claude-mock-4';
      const execPath = resolvedExecutable({ defaultCommand: 'claude', executableEnvVar: 'CLAUDE_CLI' }, executable);
      if (live) {
        return {
          profileId: id,
          model: model,
          payload: {
            id,
            name: 'Compat Claude (live)',
            executable: execPath,
            disableAutoUpdate: true,
          },
        };
      }
      return {
        profileId: id,
        model: chosenModel,
        payload: {
          id,
          name: 'Compat Claude (mock)',
          executable: execPath,
          configDir: join(sandbox.cliHome, 'claude'),
          apiEndpoint: mockHub.url,
          apiKey: CLAUDE_MOCK_API_KEY,
          defaultModel: chosenModel,
          enabledModels: [chosenModel],
          disableAutoUpdate: true,
        },
      };
    },
  },

  codex: {
    id: 'codex',
    label: 'Codex',
    tier: 'A',
    protocol: 'openai-responses',
    defaultCommand: 'codex',
    executableEnvVar: 'CODEX_CLI',
    defaultModel: 'gpt-5-mock',
    toolMap: CODEX_TCK_TOOLS,
    newTopicCommand: '/new',
    supportsRestartTakeover: true,
    supportsBackgroundTasks: true,
    supportsSubagents: true,
    // `read-only` forces approval for workspace writes (matching codex/recording.ts), while `danger-full-access` runs non-interactively.
    approvalModes: { ask: 'read-only', auto: 'danger-full-access' },
    async prepareCliHome({ sandbox, mockHub, model }) {
      const codexDir = join(sandbox.cliHome, 'codex');
      await mkdir(codexDir, { recursive: true, mode: 0o700 });
      const configToml = [
        `model = ${JSON.stringify(model)}`,
        'model_provider = "riffet"',
        '',
        '[features]',
        'multi_agent_v2 = true',
        'default_mode_request_user_input = true',
        '',
        '[model_providers.riffet]',
        'name = "Riffet"',
        `base_url = ${JSON.stringify(`${mockHub.url}/v1`)}`,
        'wire_api = "responses"',
        'env_key = "RIFFET_CODEX_API_KEY"',
        'requires_openai_auth = false',
        'supports_websockets = false',
        '',
      ].join('\n');
      await writeFile(join(codexDir, 'config.toml'), configToml, { mode: 0o600 });
    },
    buildProfilePayload({ mockHub, sandbox, executable, model, profileId, live }) {
      const id = profileId ?? 'compat-codex';
      const chosenModel = model ?? 'gpt-5-mock';
      const execPath = resolvedExecutable({ defaultCommand: 'codex', executableEnvVar: 'CODEX_CLI' }, executable);
      if (live) {
        return {
          profileId: id,
          model,
          payload: {
            id,
            name: 'Compat Codex (live)',
            executable: execPath,
          },
        };
      }
      // Note: Codex rejects `sourceDir` and `disableAutoUpdate: true` in profile validation.
      return {
        profileId: id,
        model: chosenModel,
        payload: {
          id,
          name: 'Compat Codex (mock)',
          executable: execPath,
          configDir: join(sandbox.cliHome, 'codex'),
          apiEndpoint: `${mockHub.url}/v1`,
          apiKey: 'tck-mock-openai-key',
          defaultModel: chosenModel,
          enabledModels: [...new Set([chosenModel, 'gpt-4o-mock'])],
        },
      };
    },
  },

  traex: {
    id: 'traex',
    label: 'TRAE CLI',
    tier: 'A',
    protocol: 'openai-responses',
    defaultCommand: 'traex',
    executableEnvVar: 'TRAEX_CLI',
    defaultModel: 'gpt-5-mock',
    toolMap: DEFAULT_TRAEX_TOOLS,
    newTopicCommand: '/new',
    supportsRestartTakeover: true,
    supportsBackgroundTasks: true,
    supportsSubagents: true,
    // `read-only` forces approval for workspace writes (matching codex/recording.ts), while `danger-full-access` runs non-interactively.
    approvalModes: { ask: 'read-only', auto: 'danger-full-access' },
    prepareCliHome: prepareTraexMock,
    extraEnv({ sandbox, live }) {
      return live ? {} : traexMockEnv(sandbox);
    },
    buildProfilePayload({ sandbox, executable, model, profileId, live }) {
      const id = profileId ?? 'compat-traex';
      if (live) {
        return {
          profileId: id,
          model,
          payload: {
            id,
            name: 'Compat TRAE CLI (live)',
            executable: resolvedExecutable({ defaultCommand: 'traex', executableEnvVar: 'TRAEX_CLI' }, executable),
          },
        };
      }
      return {
        profileId: id,
        model,
        payload: {
          id,
          name: 'Compat TRAE CLI (mock)',
          executable: traexMockExecutable(sandbox, executable),
          configDir: join(sandbox.cliHome, 'traex'),
          defaultModel: model,
        },
      };
    },
  },

  pi: {
    id: 'pi',
    label: 'pi',
    tier: 'A',
    protocol: 'anthropic-messages',
    defaultCommand: 'pi',
    executableEnvVar: 'PI_CLI',
    defaultModel: 'claude-mock-4',
    toolMap: PI_TCK_TOOLS,
    skillFixture: { directory: '.agents/skills', slashKind: 'command', slashName: 'skill:compat-skill' },
    supportsRestartTakeover: false,
    supportsBackgroundTasks: false,
    supportsSubagents: false,
    async prepareCliHome({ sandbox }) {
      const dir = join(sandbox.cliHome, 'pi');
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(join(dir, 'trust.json'), JSON.stringify({ [await realpath(sandbox.projectDir)]: true }), { mode: 0o600 });
    },
    buildProfilePayload({ mockHub, sandbox, executable, model, profileId, live }) {
      const id = profileId ?? 'compat-pi';
      const chosenModel = model ?? 'claude-mock-4';
      const execPath = resolvedExecutable({ defaultCommand: 'pi', executableEnvVar: 'PI_CLI' }, executable);
      if (live) {
        return {
          profileId: id,
          model,
          payload: {
            id,
            name: 'Compat pi (live)',
            executable: execPath,
          },
        };
      }
      return {
        profileId: id,
        model: chosenModel,
        payload: {
          id,
          name: 'Compat pi (mock)',
          executable: execPath,
          configDir: join(sandbox.cliHome, 'pi'),
          apiEndpoint: mockHub.url,
          apiProtocol: 'anthropic-messages',
          apiKey: 'tck-mock-pi-key',
          defaultModel: chosenModel,
          enabledModels: [chosenModel, `${chosenModel}-alt`],
          modelInputModalities: { [chosenModel]: ['text', 'image'] },
        },
      };
    },
  },

  dsh: {
    id: 'dsh',
    label: 'DeepSeek Harness',
    tier: 'A',
    protocol: 'openai-chat',
    defaultCommand: 'dsh',
    executableEnvVar: 'DSH_CLI',
    defaultModel: 'gpt-4o-mock',
    toolMap: DSH_TCK_TOOLS,
    supportsRestartTakeover: false,
    supportsBackgroundTasks: false,
    supportsSubagents: true,
    approvalModes: { ask: 'read-only', auto: 'danger-full-access' },
    async prepareCliHome({ sandbox }) {
      const { profileDir } = dshRuntimeSettings({
        backendId: 'dsh', id: 'compat-dsh', name: 'Compat DSH', config: { configDir: join(sandbox.cliHome, 'dsh') },
      });
      await mkdir(profileDir, { recursive: true, mode: 0o700 });
      await writeFile(join(profileDir, 'cordis.patch.yml'), "- insert:\n    - id: tool-ask-user\n      name: '@deepseek-ai/dsh-tool-ask-user'\n", { mode: 0o600 });
    },
    buildProfilePayload({ mockHub, sandbox, executable, model, profileId, live }) {
      const id = profileId ?? 'compat-dsh';
      const chosenModel = model ?? 'gpt-4o-mock';
      const execPath = resolvedExecutable({ defaultCommand: 'dsh', executableEnvVar: 'DSH_CLI' }, executable);
      if (live) {
        return {
          profileId: id,
          model,
          payload: {
            id,
            name: 'Compat DSH (live)',
            executable: execPath,
          },
        };
      }
      return {
        profileId: id,
        model: chosenModel,
        payload: {
          id,
          name: 'Compat DSH (mock)',
          executable: execPath,
          configDir: join(sandbox.cliHome, 'dsh'),
          apiEndpoint: `${mockHub.url}/v1`,
          apiKey: 'tck-mock-dsh-key',
          defaultModel: chosenModel,
          enabledModels: [chosenModel],
          modelInputModalities: { [chosenModel]: ['text', 'image'] },
        },
      };
    },
  },

  droid: {
    id: 'droid',
    label: 'Factory Droid',
    requiresPlugin: 'riffet.droid',
    tier: 'A',
    protocol: 'anthropic-messages',
    turnErrorEvidence: 'reason-only',
    defaultCommand: 'droid',
    executableEnvVar: 'DROID_CLI',
    defaultModel: 'custom:claude-mock-4',
    toolMap: DROID_TCK_TOOLS,
    supportsRestartTakeover: false,
    supportsBackgroundTasks: false,
    supportsSubagents: true,
    approvalModes: { ask: 'off', auto: 'high' },
    extraEnv({ sandbox, mockHub, live }): Record<string, string> {
      const home = join(sandbox.cliHome, 'factory');
      if (live) return { FACTORY_HOME_OVERRIDE: home };
      return {
        // The transcript reader uses HOME, while Droid also honors FACTORY_HOME_OVERRIDE.
        HOME: home,
        FACTORY_HOME_OVERRIDE: home,
        FACTORY_DISABLE_KEYRING: '1',
        FACTORY_DROID_AUTO_UPDATE_ENABLED: 'false',
        FACTORY_API_BASE_URL: mockHub.url,
        FACTORY_TELEMETRY_INGEST_BASE_URL: mockHub.url,
        // The hub never forwards proxy requests. Keep provider traffic direct on loopback.
        HTTP_PROXY: mockHub.url, HTTPS_PROXY: mockHub.url, ALL_PROXY: mockHub.url,
        http_proxy: mockHub.url, https_proxy: mockHub.url, all_proxy: mockHub.url,
        NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1',
      };
    },
    async prepareCliHome({ sandbox, mockHub, model }) {
      const factoryDir = join(sandbox.cliHome, 'factory', '.factory');
      await mkdir(factoryDir, { recursive: true, mode: 0o700 });
      const bareModel = model.replace(/^custom:/, '');
      const settings = {
        customModels: [
          {
            id: `custom:${bareModel}`,
            displayName: bareModel,
            model: bareModel,
            baseUrl: mockHub.url,
            apiKey: 'tck-mock-factory-byok-key',
            provider: 'anthropic',
            maxOutputTokens: 4096,
          },
        ],
        sessionDefaultSettings: { model: `custom:${bareModel}`, specModeModel: `custom:${bareModel}` },
        cloudSessionSync: false,
        ideAutoConnect: false,
      };
      await writeFile(join(factoryDir, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    },
    buildProfilePayload({ executable, model, profileId, live }) {
      const id = profileId ?? 'compat-droid';
      const chosenModel = `custom:${(model ?? 'claude-mock-4').replace(/^custom:/, '')}`;
      const execPath = resolvedExecutable({ defaultCommand: 'droid', executableEnvVar: 'DROID_CLI' }, executable);
      if (live) {
        return {
          profileId: id,
          model,
          payload: {
            id,
            name: 'Compat Droid (live)',
            executable: execPath,
          },
        };
      }
      return {
        profileId: id,
        model: chosenModel,
        payload: {
          id,
          name: 'Compat Droid (mock BYOK)',
          executable: execPath,
          apiKey: 'tck-mock-factory-key',
          defaultModel: chosenModel,
        },
      };
    },
  },

  antigravity: {
    id: 'antigravity',
    label: 'Antigravity',
    tier: 'A',
    protocol: 'google-generative-ai',
    defaultCommand: 'agy',
    executableEnvVar: 'ANTIGRAVITY_CLI',
    defaultModel: 'gemini-2.5-mock',
    pasteNormalization: { tabs: { spaces: 4, onlyUnfolded: true }, trimTrailingNewlines: true },
    toolMap: ANTIGRAVITY_TCK_TOOLS,
    newTopicCommand: '/new',
    requiresPlugin: 'riffet.antigravity',
    supportsRestartTakeover: true,
    supportsBackgroundTasks: false,
    supportsSubagents: true,
    approvalModes: { ask: 'request-review', auto: 'always-proceed' },
    async prepareCliHome({ sandbox }) {
      const cache = join(sandbox.cliHome, 'antigravity', 'antigravity-cli', 'cache');
      await mkdir(cache, { recursive: true, mode: 0o700 });
      await writeFile(join(cache, 'onboarding.json'), JSON.stringify({
        onboardingComplete: true, consumerOnboardingComplete: true, enterpriseOnboardingComplete: false,
      }), { mode: 0o600 });
    },
    buildProfilePayload({ mockHub, sandbox, executable, model, profileId, live }) {
      const id = profileId ?? 'compat-antigravity';
      const chosenModel = model ?? 'gemini-2.5-mock';
      const execPath = resolvedExecutable({ defaultCommand: 'agy', executableEnvVar: 'ANTIGRAVITY_CLI' }, executable);
      if (live) {
        return {
          profileId: id,
          model,
          payload: {
            id,
            name: 'Compat Antigravity (live)',
            executable: execPath,
            disableAutoUpdate: true,
          },
        };
      }
      return {
        profileId: id,
        model: chosenModel,
        payload: {
          id,
          name: 'Compat Antigravity (mock)',
          executable: execPath,
          sourceDir: join(sandbox.cliHome, 'antigravity'),
          apiEndpoint: mockHub.url,
          apiProtocol: 'google-generative-ai',
          apiKey: 'tck-mock-gemini-key',
          defaultModel: chosenModel,
          disableAutoUpdate: true,
        },
      };
    },
  },

  cursor: {
    id: 'cursor',
    label: 'Cursor Agent',
    tier: 'C',
    protocol: 'proprietary',
    defaultCommand: 'cursor-agent',
    executableEnvVar: 'CURSOR_AGENT_CLI',
    // The first model the mock hub lists; Cursor's own `auto` is not one of them.
    defaultModel: 'claude-mock-4',
    pasteNormalization: { tabs: { spaces: 2 } },
    toolMap: CURSOR_TCK_TOOLS,
    requiresPlugin: 'riffet.cursor',
    supportsRestartTakeover: true,
    supportsBackgroundTasks: true,
    supportsSubagents: true,
    completionStartsTurn: true,
    approvalModes: { ask: 'allowlist', auto: 'unrestricted' },
    async prepareCliHome({ sandbox, executable }) {
      const configDir = join(sandbox.cliHome, 'cursor');
      await mkdir(configDir, { recursive: true, mode: 0o700 });
      // The CLI reads its HTTP/1 switch here; Riffet itself writes it only for Byte Relay keys.
      await writeFile(join(configDir, 'cli-config.json'), JSON.stringify({ network: { useHttp1ForAgent: true } }), { mode: 0o600 });
      await prepareCursorOfflineLauncher(sandbox, cursorExecutable(executable));
    },
    buildProfilePayload({ mockHub, sandbox, executable, model, profileId, live }) {
      const id = profileId ?? 'compat-cursor';
      const execPath = cursorExecutable(executable);
      if (live) {
        return {
          profileId: id,
          model,
          liveOnly: true,
          payload: { id, name: 'Compat Cursor (live)', executable: execPath, disableAutoUpdate: true },
        };
      }
      // The endpoints are non-Cursor hosts, so Riffet puts its own startup-query front between the CLI and the hub.
      return {
        profileId: id,
        model: model ?? 'claude-mock-4',
        payload: {
          id,
          name: 'Compat Cursor (mock)',
          executable: cursorOfflineLauncherPath(sandbox),
          configDir: join(sandbox.cliHome, 'cursor'),
          apiEndpoint: mockHub.url,
          agentEndpoint: mockHub.url,
          apiKey: 'tck-mock-cursor-key',
          disableAutoUpdate: true,
        },
      };
    },
  },
};

/**
 * The CLI dials api2.cursor.sh and the npm registry at startup and a login shell snapshot costs 7-10 s
 * before the first command, so the launcher gives it an empty HOME, `/bin/sh`, and a preload that refuses
 * every non-loopback socket. It appends to NODE_OPTIONS because Riffet's live tap arrives the same way.
 */
const CURSOR_NET_GUARD = `'use strict';
const net = require('node:net');
const original = net.Socket.prototype.connect;
const local = (host) => !host || host === 'localhost' || host === '127.0.0.1' || host === '::1';
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof options === 'object' && options ? options.host : typeof args[1] === 'string' ? args[1] : undefined;
  const path = typeof options === 'object' && options ? options.path : typeof options === 'string' ? options : undefined;
  if (!path && !local(host)) { process.nextTick(() => this.destroy(new Error('offline: ' + host))); return this; }
  return original.apply(this, args);
};
`;

function cursorOfflineLauncherPath(sandbox: CompatSandbox): string {
  return join(sandbox.stubsDir, 'cursor-agent-offline');
}

async function prepareCursorOfflineLauncher(sandbox: CompatSandbox, command: string): Promise<void> {
  // The pane's PATH is not the shell's, so a bare name is resolved here.
  const cli = command.includes('/') ? command : execFileSync('which', [command], { encoding: 'utf8' }).trim();
  await mkdir(sandbox.stubsDir, { recursive: true, mode: 0o700 });
  const home = join(sandbox.stubsDir, 'cursor-home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  const guard = join(sandbox.stubsDir, 'cursor-net-guard.cjs');
  await writeFile(guard, CURSOR_NET_GUARD, { mode: 0o600 });
  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  const launcher = cursorOfflineLauncherPath(sandbox);
  await writeFile(launcher, [
    '#!/bin/sh',
    `export HOME=${quote(home)}`,
    'export SHELL=/bin/sh',
    'export CURSOR_DATA_DIR="${CURSOR_DATA_DIR:-$CURSOR_CONFIG_DIR}"',
    `export NODE_OPTIONS="\${NODE_OPTIONS:+\$NODE_OPTIONS }--require \\"${guard}\\""`,
    `exec ${quote(cli)} "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
}

function defaultModelForProtocol(protocol: BackendProtocol): string {
  switch (protocol) {
    case 'anthropic-messages':
      return 'claude-mock-4';
    case 'openai-responses':
      return 'gpt-5-mock';
    case 'openai-chat':
      return 'gpt-4o-mock';
    case 'google-generative-ai':
      return 'gemini-2.5-mock';
    case 'proprietary':
      return 'default';
  }
}

function apiProtocolForProfile(protocol: BackendProtocol): string | undefined {
  switch (protocol) {
    case 'anthropic-messages':
      return 'anthropic-messages';
    case 'openai-responses':
      return 'openai-responses';
    case 'openai-chat':
      return 'openai-completions';
    case 'google-generative-ai':
      return 'google-generative-ai';
    case 'proprietary':
      return undefined;
  }
}

/**
 * Creates a `BackendCompatSpec` for any out-of-tree plugin agent backend loaded via `--plugin-dir`,
 * allowing external plugins to run the exact same MockLlmHub + TCK suite without modifying Riffet core.
 */
export function createExternalPluginBackendSpec(
  backendId: string,
  options: ExternalPluginBackendOptions,
): BackendCompatSpec {
  const protocol: BackendProtocol = options.protocol ?? 'openai-chat';
  const tier: BackendTier = options.tier ?? (protocol === 'proprietary' ? 'C' : 'A');
  const defaultModel = options.model ?? defaultModelForProtocol(protocol);
  const command = options.command ?? backendId;
  const toolMap: BackendToolMap = {
    ...DEFAULT_GENERIC_TOOLS,
    argProfile: 'generic',
    ...options.toolMap,
  };
  const safeDirName = backendId.replace(/[^a-z0-9._-]+/gi, '_');

  return {
    id: backendId,
    label: options.label ?? backendId,
    tier,
    protocol,
    defaultCommand: command,
    defaultModel,
    toolMap,
    pluginDir: options.pluginDir,
    ...(options.requiresPlugin ? { requiresPlugin: options.requiresPlugin } : {}),
    supportsRestartTakeover: options.supportsRestartTakeover ?? false,
    supportsBackgroundTasks: options.supportsBackgroundTasks ?? false,
    supportsSubagents: options.supportsSubagents ?? false,
    async prepareCliHome({ sandbox }) {
      await mkdir(join(sandbox.cliHome, safeDirName), { recursive: true, mode: 0o700 });
    },
    buildProfilePayload({ mockHub, sandbox, executable, model, profileId, live }) {
      const id = profileId ?? `compat-${backendId.replace(/[^a-z0-9._-]+/gi, '-')}`;
      const chosenModel = model ?? defaultModel;
      const execPath = executable?.trim() || command;
      const liveOnly = !live && protocol === 'proprietary';
      if (live || protocol === 'proprietary') {
        return {
          profileId: id,
          model,
          liveOnly,
          ...(liveOnly ? { note: 'Proprietary plugin backend requires --live for conversation scenarios.' } : {}),
          payload: {
            id,
            name: `Compat ${backendId} (${live ? 'live' : 'offline'})`,
            executable: execPath,
            ...(live ? {} : { configDir: join(sandbox.cliHome, safeDirName) }),
          },
        };
      }
      const apiProtocol = apiProtocolForProfile(protocol);
      const endpoint =
        protocol === 'openai-responses' || protocol === 'openai-chat'
          ? `${mockHub.url}/v1`
          : mockHub.url;
      return {
        profileId: id,
        model: chosenModel,
        payload: {
          id,
          name: `Compat ${backendId} (mock)`,
          executable: execPath,
          configDir: join(sandbox.cliHome, safeDirName),
          apiEndpoint: endpoint,
          ...(apiProtocol ? { apiProtocol } : {}),
          apiKey: 'tck-mock-plugin-key',
          defaultModel: chosenModel,
          enabledModels: [chosenModel],
        },
      };
    },
  };
}
