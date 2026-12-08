import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, lstat, readdir, readlink, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseSelection } from '@contracts';
import type { AgentHost, AgentProfile } from '@riffet/plugin-api/experimental/agent';
import { AppError, resolveCliExecutable } from '@riffet/plugin-api/kit';
import { tomlTable } from './toml.js';

export const GROK_TESTED_VERSION = '2.0.15';
/** The environment variable every generated `[model.*]` reads its key from. */
export const GROK_KEY_ENV = 'RIFFET_GROK_API_KEY';
/** `chat_completions` is left out: through a relay its streamed tool calls are rejected by Grok (docs/GROK.md §5). */
export const GROK_PROTOCOLS = ['anthropic-messages', 'openai-responses'] as const;
export type GrokProtocol = (typeof GROK_PROTOCOLS)[number];
/** Hook events the plugin listens to; each runs the bridge script. */
export const GROK_HOOK_EVENTS = ['UserPromptSubmit', 'Stop', 'StopCancelled', 'StopFailure', 'Notification', 'SessionStart'] as const;
const MAX_MODELS = 32;

export interface GrokProfile {
  readonly executable: string;
  /** Base URL with its version segment (`…/v1`), absent for the built-in xAI provider and for a model source. */
  readonly apiEndpoint?: string;
  readonly apiProtocol: GrokProtocol;
  readonly hasApiKey: boolean;
  readonly modelSource?: string;
  readonly defaultModel?: string;
  readonly enabledModels?: readonly string[];
}

const secrets = new WeakMap<GrokProfile, string>();

function invalid(message: string): never {
  throw new AppError('INVALID_SETTINGS', message);
}

function text(value: unknown, field: string, maximum = 8192): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > maximum || /[\r\n\0]/.test(value)) return invalid(`Grok Build ${field} is invalid`);
  return value.trim() || undefined;
}

/** The endpoint with its version segment: `https://host` and `https://host/v1` both give `https://host/v1`. */
export function grokBaseUrl(endpoint: string): string {
  const url = new URL(endpoint);
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${/\/v\d+$/.test(path) ? path : `${path}/v1`}`;
}

export function parseGrokProfile(config: Record<string, unknown>): GrokProfile {
  const command = text(config.executable ?? config.cliPath, 'executable') ?? 'grok';
  if (command.startsWith('shell:')) invalid('Grok Build requires a directly executable CLI');
  const endpoint = text(config.apiEndpoint, 'apiEndpoint');
  let apiEndpoint: string | undefined;
  if (endpoint) {
    try {
      const url = new URL(endpoint);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
      apiEndpoint = grokBaseUrl(endpoint);
    } catch {
      invalid('Grok Build apiEndpoint must be an HTTP(S) URL without credentials, query parameters, or fragments');
    }
  }
  const protocol = config.apiProtocol ?? 'anthropic-messages';
  if (!(GROK_PROTOCOLS as readonly unknown[]).includes(protocol)) invalid('Grok Build supports the anthropic-messages and openai-responses protocols');
  const key = text(config.apiKey, 'apiKey', 64 * 1024);
  if (config.apiKey !== undefined && config.apiKey !== null && (!key || /\s/.test(key))) invalid('Grok Build API key is unavailable or invalid');
  const modelSource = text(config.modelSource, 'modelSource', 256);
  if (apiEndpoint && !key && !modelSource) invalid('Grok Build custom provider requires an API key');
  const defaultModel = text(config.defaultModel, 'defaultModel', 1024);
  if (config.enabledModels !== undefined && config.enabledModels !== null
    && (!Array.isArray(config.enabledModels) || config.enabledModels.some(id => typeof id !== 'string'))) invalid('Grok Build enabledModels is invalid');
  const profile: GrokProfile = Object.freeze({
    executable: resolveCliExecutable({ command }).executable,
    ...(apiEndpoint ? { apiEndpoint } : {}),
    apiProtocol: protocol as GrokProtocol,
    hasApiKey: Boolean(key),
    ...(modelSource ? { modelSource } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(Array.isArray(config.enabledModels) ? { enabledModels: Object.freeze((config.enabledModels as string[]).map(id => id.trim()).filter(Boolean)) } : {}),
  });
  if (key) secrets.set(profile, key);
  return profile;
}

/** The built-in xAI provider: no endpoint and no model source, so the CLI's own login is used. */
export const isBuiltinProvider = (profile: GrokProfile) => !profile.apiEndpoint && !profile.modelSource;

/** The key goes into the pane's secret channel only, never a file or an argument. */
export function grokProfileEnvironment(profile: GrokProfile): { secretEnv: Record<string, string> } {
  const key = secrets.get(profile);
  if (profile.hasApiKey && !key) invalid('Grok Build API key is unavailable');
  return { secretEnv: key ? { [GROK_KEY_ENV]: key } : {} };
}

/** The profile's configuration with its model source resolved to the endpoint and key the CLI is started with. */
export async function grokLaunchConfig(host: AgentHost, profile: AgentProfile): Promise<Record<string, unknown>> {
  const config = { ...profile.config };
  if (!config.modelSource) return config;
  const protocol = typeof config.apiProtocol === 'string' ? config.apiProtocol : 'anthropic-messages';
  const endpoint = await host.modelSources.resolve(profile.id, protocol);
  if (!endpoint) throw host.error('GROK_PROVIDER_UNAVAILABLE', 'The Grok Build model source is unavailable', 409);
  if (!endpoint.credential || Object.keys(endpoint.headers ?? {}).length) {
    throw host.error('GROK_PROVIDER_UNSUPPORTED', 'Grok Build requires a model source with a static key and no custom headers', 400);
  }
  return { ...config, apiEndpoint: endpoint.baseUrl, apiKey: endpoint.credential.key, apiProtocol: protocol };
}

// ── Provider homes ───────────────────────────────────────────────────────────

const ID = /^[A-Za-z0-9_-]{1,128}$/;

/** `<state>/homes/<profileId>`: the `GROK_HOME` of one provider. A profile id that is not path-safe is hashed. */
export function grokHome(stateDir: string, profileId: string): string {
  return join(stateDir, 'homes', ID.test(profileId) ? profileId : `p-${createHash('sha256').update(profileId).digest('hex').slice(0, 24)}`);
}

/** The Grok data the provider homes share, so a conversation resumes under any provider and from a terminal. */
export function sharedGrokData(): { sessions: string; projects: string } {
  const root = join(homedir(), '.grok', 'agent-host');
  return { sessions: join(root, 'sessions'), projects: join(root, 'projects') };
}

export function sessionDir(home: string, nativeSessionId: string): string {
  return join(home, 'agent-host', 'sessions', nativeSessionId);
}

const sanitizeKey = (id: string) => id.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'model';
const digest = (id: string, length: number) => createHash('sha1').update(id).digest('hex').slice(0, length);

/**
 * The `[model.<key>]` key of each model id: the id with bare-key-unsafe characters replaced, and no key a prefix of
 * (or equal to) another's, which Grok's `/model` resolves wrongly. A key that would be one gets a short digest.
 */
export function modelKeys(ids: readonly string[]): Map<string, string> {
  const unique = [...new Set(ids)];
  const keys = new Map(unique.map(id => [id, sanitizeKey(id)]));
  for (let round = 0; round < 4; round++) {
    const entries = [...keys];
    const clashing = entries.filter(([id, key]) => entries.some(([other, otherKey]) => other !== id && otherKey.startsWith(key)));
    if (!clashing.length) return keys;
    for (const [id] of clashing) keys.set(id, `${sanitizeKey(id)}-${digest(id, 4 + round * 2)}`);
  }
  throw new AppError('INVALID_SETTINGS', 'Grok Build model ids cannot be given distinct keys');
}

/** The models a launch registers: the session's, the default, then the enabled ones, at most `MAX_MODELS`. */
export function launchModels(profile: GrokProfile, sessionModel: string | undefined, catalog: readonly string[] = []): string[] {
  const wanted = [sessionModel, profile.defaultModel, ...(profile.enabledModels ?? catalog)].flatMap(value => {
    const id = value ? parseSelection(value).model.trim() : '';
    return id ? [id] : [];
  });
  return [...new Set(wanted)].slice(0, MAX_MODELS);
}

export interface GrokConfigInput {
  profile: GrokProfile;
  /** The models to register, in order. */
  models: readonly string[];
  /** The hook command: the node binary and the bridge script it runs. */
  hook: { command: string; script: string };
}

/** The provider home's `config.toml`. It never holds the API key: models read it from `GROK_KEY_ENV`. */
export function grokConfigToml(input: GrokConfigInput): { text: string; keys: Map<string, string> } {
  const { profile } = input;
  const keys = modelKeys(input.models);
  const blocks = [
    '# Written by Riffet at every launch; edits are overwritten.',
    tomlTable(['cli'], { auto_update: false }),
    tomlTable(['features'], { telemetry: false }),
    tomlTable(['compat', 'claude'], { hooks: false }),
    tomlTable(['compat', 'cursor'], { hooks: false }),
  ];
  if (profile.apiEndpoint) {
    const messages = profile.apiProtocol === 'anthropic-messages';
    for (const [id, key] of keys) {
      blocks.push(tomlTable(['model', key], {
        model: id,
        base_url: profile.apiEndpoint,
        env_key: GROK_KEY_ENV,
        api_backend: messages ? 'messages' : 'responses',
        ...(messages ? { extra_headers: { 'anthropic-version': '2023-06-01' }, env_http_headers: { 'x-api-key': GROK_KEY_ENV } } : {}),
      }));
    }
  }
  for (const event of GROK_HOOK_EVENTS) {
    blocks.push(tomlTable(['hooks', event], {
      hooks: [{ type: 'command', command: input.hook.command, args: [input.hook.script], timeout: 5 }],
    }, true));
  }
  return { text: `${blocks.join('\n\n')}\n`, keys };
}

async function kind(path: string) {
  return await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
}

/**
 * Points `<home>/agent-host/<name>` at the shared directory. An existing link is replaced, an empty directory (Grok
 * made one before the link) too; a directory with content is Grok's own data and is reported, not replaced.
 */
async function link(path: string, target: string): Promise<'linked' | 'conflict'> {
  const found = await kind(path);
  if (found?.isSymbolicLink()) {
    if ((await readlink(path)) === target) return 'linked';
    await unlink(path);
  } else if (found) {
    if (!found.isDirectory()) return 'conflict';
    try {
      await rmdir(path);
    } catch {
      return 'conflict';
    }
  }
  await symlink(target, path, 'dir');
  return 'linked';
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Removes `daemon-<pid>.sock.lock` files whose TUI process is gone; a SIGKILL leaves them behind. */
export async function cleanDaemonLocks(home: string): Promise<void> {
  const dir = join(home, 'agent-host');
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const pid = /^daemon-(\d+)\.sock\.lock$/.exec(name)?.[1];
    if (pid && !alive(Number(pid))) await rm(join(dir, name), { force: true });
  }
}

export interface PreparedGrokHome {
  home: string;
  /** Model id → the key `-m` takes. */
  keys: Map<string, string>;
  /** Names of shared directories that Grok already filled in this home, which were left as they are. */
  unshared: string[];
}

/** Creates the provider home, links the shared session data, clears stale locks, and writes `config.toml` atomically. */
export async function prepareGrokHome(stateDir: string, profileId: string, input: GrokConfigInput): Promise<PreparedGrokHome> {
  const home = grokHome(stateDir, profileId);
  const data = join(home, 'agent-host');
  await mkdir(data, { recursive: true, mode: 0o700 });
  const shared = sharedGrokData();
  await mkdir(shared.sessions, { recursive: true, mode: 0o700 });
  await mkdir(shared.projects, { recursive: true, mode: 0o700 });
  const unshared: string[] = [];
  if (await link(join(data, 'sessions'), shared.sessions) === 'conflict') unshared.push('sessions');
  if (await link(join(data, 'projects'), shared.projects) === 'conflict') unshared.push('projects');
  await cleanDaemonLocks(home);
  const { text, keys } = grokConfigToml(input);
  const temporary = join(home, `.config.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: 'wx' });
    await rename(temporary, join(home, 'config.toml'));
  } finally {
    await rm(temporary, { force: true });
  }
  return { home, keys, unshared };
}

/** Where conversations of this provider live: the shared sessions directory, resolved. */
export function grokContinuationKey(): string {
  const { sessions } = sharedGrokData();
  try {
    return realpathSync(sessions);
  } catch {
    return sessions;
  }
}
