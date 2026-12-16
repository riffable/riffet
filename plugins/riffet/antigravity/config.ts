import { randomUUID } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ANTIGRAVITY_BUDGET, parseColor, parseSelection, relativeLuminance, type TerminalAppearance } from '@contracts';
import type { AgentHost, AgentProfile } from '@riffet/plugin-api/experimental/agent';
import {
  AppError,
  canonicalPath,
  canonicalPathSync,
  ensureSafeDirectoryBelow,
  isVerifiedCliVersion,
  isWithinPath,
  resolveCliExecutable,
  runProcess,
  samePath,
} from '@riffet/plugin-api/kit';
import { AGY_TESTED_VERSION, agyRecord } from './protocol.js';

export interface AgyProfile {
  readonly executable: string;
  readonly sourceDir: string;
  readonly apiEndpoint?: string;
  readonly apiProtocol?: 'google-generative-ai';
  readonly disableAutoUpdate: boolean;
  readonly hasApiKey: boolean;
}
const secrets = new WeakMap<AgyProfile, string>();
const MAX_FILE = ANTIGRAVITY_BUDGET.configFileBytes;
const SETTINGS_KEYS = new Set([
  'agentMode',
  'colorScheme',
  'altScreenMode',
  'toolPermission',
  'artifactReviewPolicy',
  'notifications',
  'showTips',
  'showFeedbackSurvey',
  'editor',
  'editorMode',
  'vimInsertFirst',
  'allowNonWorkspaceAccess',
  'enableTerminalSandbox',
  'useG1Credits',
  'verbosity',
  'runningLightSpeed',
  'copyOnSelect',
  'hideActiveItems',
  'pickerGrouping',
  'queuedMessages',
  'clearScrollbackOnResize',
  'historySize',
  'model',
  'modelProvider',
  'customModelsConfig',
  'trustedWorkspaces',
  'useTerminalCursor',
  'permissions',
  'statusLine',
  'title',
]);
// perf-rules: allow in-flight session preparation coalesced by session/directory key; the entry is deleted in finally when the preparation settles
const preparing = new Map<string, Promise<PreparedAgySession>>();
function invalid(message: string): never {
  throw new AppError('INVALID_SETTINGS', message);
}
function text(value: unknown, field: string, maximum = 8192): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > maximum || /[\r\n\0]/.test(value)) return invalid(`Antigravity ${field} is invalid`);
  return value.trim() || undefined;
}
function absolute(value: string, field: string): string {
  if (!isAbsolute(value)) return invalid(`Antigravity ${field} must be an absolute path`);
  return resolve(value);
}
export function parseAgyProfile(config: Record<string, unknown>): AgyProfile {
  const command = text(config.executable ?? config.cliPath, 'executable') ?? 'agy';
  if (command.startsWith('shell:')) invalid('Antigravity requires a directly executable CLI');
  const sourceDir = canonicalPathSync(absolute(text(config.sourceDir, 'sourceDir') ?? join(homedir(), '.gemini'), 'sourceDir'));
  const endpoint = text(config.apiEndpoint, 'apiEndpoint');
  let apiEndpoint: string | undefined;
  if (endpoint) {
    try {
      const url = new URL(endpoint);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
      apiEndpoint = url.toString().replace(/\/$/, '');
    } catch {
      invalid('Antigravity apiEndpoint must be an HTTP(S) URL without credentials, query parameters, or fragments');
    }
  }
  if (config.apiProtocol !== undefined && config.apiProtocol !== 'google-generative-ai')
    invalid('Antigravity requires the google-generative-ai protocol');
  const key = text(config.apiKey, 'apiKey', 64 * 1024);
  if (config.apiKey !== undefined && (!key || /\s/.test(key))) invalid('Antigravity API key is unavailable or invalid');
  if ((apiEndpoint || config.apiProtocol) && !key) invalid('Antigravity Gemini API profile requires an API key');
  if (config.disableAutoUpdate !== undefined && typeof config.disableAutoUpdate !== 'boolean')
    invalid('Antigravity disableAutoUpdate must be a boolean');
  const profile: AgyProfile = Object.freeze({
    executable: resolveCliExecutable({ command }).executable,
    sourceDir,
    ...(apiEndpoint ? { apiEndpoint } : {}),
    ...(key ? { apiProtocol: 'google-generative-ai' as const } : {}),
    disableAutoUpdate: typeof config.disableAutoUpdate === 'boolean' ? config.disableAutoUpdate : true,
    hasApiKey: Boolean(key),
  });
  if (key) secrets.set(profile, key);
  return profile;
}
/** Separate maps let the host put credentials into the pane's secret channel only. */
export function agyProfileEnvironment(profile: AgyProfile): { env: Record<string, string>; secretEnv: Record<string, string> } {
  const key = secrets.get(profile);
  if (profile.hasApiKey && !key) invalid('Antigravity API key is unavailable');
  return {
    env: {
      ...(profile.apiEndpoint ? { GOOGLE_GEMINI_BASE_URL: profile.apiEndpoint } : {}),
      ...(profile.disableAutoUpdate ? { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : {}),
    },
    secretEnv: key ? { GEMINI_API_KEY: key } : {},
  };
}
/** What `agy --effort` takes. */
export const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export interface AgySelection {
  model: string;
  effort?: string;
}
/** A saved selection (`model` or `model[effort=…]`); `default` leaves the effort to agy. */
export function agySelection(value: string | undefined): AgySelection | undefined {
  const selection = text(value, 'model', 1024);
  if (!selection) return undefined;
  const { model, params } = parseSelection(selection);
  if (Object.keys(params).some(key => key !== 'effort')) invalid('Antigravity model parameter is unsupported');
  if (params.effort === undefined || params.effort === 'default') return { model };
  if (!AGY_EFFORTS.includes(params.effort)) invalid('Antigravity model effort is unsupported');
  return { model, effort: params.effort };
}
/** The profile's configuration with its model source resolved to the endpoint and key agy is started with. */
export async function agyLaunchConfig(host: AgentHost, profile: AgentProfile): Promise<Record<string, unknown>> {
  const config = { ...profile.config };
  if (!config.modelSource) return config;
  const endpoint = await host.modelSources.resolve(profile.id, 'google-generative-ai', { required: true });
  if (!endpoint) throw host.error('AGY_PROVIDER_UNAVAILABLE', 'The Antigravity model source is unavailable', 409);
  if (!endpoint.credential || Object.keys(endpoint.headers ?? {}).some(key => !['x-goog-api-key'].includes(key.toLowerCase()))) {
    throw host.error('AGY_PROVIDER_UNSUPPORTED', 'Antigravity requires a static Gemini API key without custom headers', 400);
  }
  return { ...config, apiEndpoint: endpoint.baseUrl, apiKey: endpoint.credential.key, apiProtocol: 'google-generative-ai' };
}
export function agyMode(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value === '' || value === 'default' || value === 'agent') return '';
  if (['accept-edits', 'auto', 'plan'].includes(value)) return value;
  return invalid('Antigravity mode is unsupported');
}
export function agyToolPermission(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value === 'allowlist') return 'request-review';
  if (value === 'auto-review') return 'proceed-in-sandbox';
  if (value === 'unrestricted' || value === 'dontAsk') return 'always-proceed';
  if (['request-review', 'proceed-in-sandbox', 'always-proceed', 'strict'].includes(value)) return value;
  return invalid('Antigravity approval mode is unsupported');
}
const COLOR_SCHEME_PAIRS: Readonly<Record<string, { dark: string; light: string }>> = {
  light: { dark: 'dark', light: 'light' },
  dark: { dark: 'dark', light: 'light' },
  'solarized light': { dark: 'solarized dark', light: 'solarized light' },
  'solarized dark': { dark: 'solarized dark', light: 'solarized light' },
  'colorblind-friendly light': { dark: 'colorblind-friendly dark', light: 'colorblind-friendly light' },
  'colorblind-friendly dark': { dark: 'colorblind-friendly dark', light: 'colorblind-friendly light' },
  'tokyo night': { dark: 'tokyo night', light: 'light' },
};
/** Matches the luminance threshold in `packages/contracts/src/vscode-code-theme.ts`. */
export function agyAppearanceTone(appearance?: TerminalAppearance): 'dark' | 'light' | undefined {
  const bg = appearance ? parseColor(appearance.background) : null;
  if (!bg) return undefined;
  return relativeLuminance(bg) < 0.25 ? 'dark' : 'light';
}
/** Maps a user's saved agy colorScheme to the pane's dark/light tone only when the two conflict. */
export function agyColorSchemeForAppearance(saved: unknown, appearance?: TerminalAppearance): string | undefined {
  const tone = agyAppearanceTone(appearance);
  if (!tone || typeof saved !== 'string') return undefined;
  const raw = saved.trim().toLowerCase();
  if (!raw || raw === 'terminal') return undefined;
  const paired = COLOR_SCHEME_PAIRS[raw];
  const wanted = paired
    ? paired[tone]
    : tone === 'dark' && /\blight\b/.test(raw)
      ? 'dark'
      : tone === 'light' && /\bdark\b/.test(raw)
        ? 'light'
        : undefined;
  return wanted && wanted !== raw ? wanted : undefined;
}
async function stat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
async function privateDirectory(path: string, trustedRoot: string): Promise<string> {
  const realRoot = await canonicalPath(trustedRoot);
  const resolvedTarget = resolve(path);
  let rel: string;
  if (isWithinPath(realRoot, resolvedTarget)) {
    rel = relative(realRoot, resolvedTarget);
  } else if (isWithinPath(resolve(trustedRoot), resolvedTarget)) {
    rel = relative(resolve(trustedRoot), resolvedTarget);
  } else {
    throw new Error('Antigravity private state path is unsafe');
  }
  const segments = rel ? rel.split(sep).filter(Boolean) : [];
  const dir = await ensureSafeDirectoryBelow(realRoot, segments, {
    create: true,
    createRoot: true,
    mode: 0o700,
    onUnsafe: () => new Error('Antigravity private state path is unsafe'),
  });
  let current = realRoot;
  for (const segment of segments) {
    current = join(current, segment);
    await chmod(current, 0o700);
  }
  return dir;
}
async function fileBytes(path: string): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_FILE) throw new Error('Antigravity configuration file is unsafe or exceeds its limit');
    const bytes = Buffer.alloc(Math.min(info.size + 1, MAX_FILE + 1));
    let length = 0;
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, null);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    if (length > info.size || length > MAX_FILE) throw new Error('Antigravity configuration changed while being copied');
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}
async function json(path: string): Promise<Record<string, unknown> | undefined> {
  if (!(await stat(path))) return undefined;
  try {
    const value: unknown = JSON.parse((await fileBytes(path)).toString('utf8'));
    if (agyRecord(value)) return value;
  } catch {
    throw new Error('Antigravity configuration JSON is unavailable or invalid');
  }
  throw new Error('Antigravity configuration JSON must be an object');
}
async function write(path: string, value: unknown, trustedRoot: string): Promise<void> {
  const safeDir = await privateDirectory(dirname(path), trustedRoot);
  const target = join(safeDir, basename(path));
  if ((await stat(target))?.isSymbolicLink()) throw new Error('Antigravity private configuration path is unsafe');
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      await handle.writeFile(JSON.stringify(value, null, 2) + '\n');
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * What agy's own "Persist to settings.json" choice saves: the grant under `permissions.allow` in the data root's
 * settings, which every later conversation reads. A managed dotfile link stays a link; the file it points to is
 * replaced. Settings that cannot be read or hold another shape are not overwritten.
 */
export async function rememberPermission(geminiDir: string, grant: string): Promise<void> {
  const link = join(geminiDir, 'antigravity-cli', 'settings.json');
  const path = await canonicalPath(link);
  const info = await stat(path);
  let saved: Record<string, unknown> = {};
  if (info) {
    let value: unknown;
    try {
      value = JSON.parse((await fileBytes(path)).toString('utf8'));
    } catch {
      throw new Error('Antigravity settings are unreadable');
    }
    if (!agyRecord(value)) throw new Error('Antigravity settings are unreadable');
    saved = value;
  }
  const permissions = saved.permissions === undefined ? {} : saved.permissions;
  if (!agyRecord(permissions) || (permissions.allow !== undefined && !Array.isArray(permissions.allow)))
    throw new Error('Antigravity permission settings have an unsupported shape');
  const allow: unknown[] = permissions.allow ?? [];
  if (allow.includes(grant)) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, info ? info.mode & 0o777 : 0o600);
    try {
      await handle.writeFile(JSON.stringify({ ...saved, permissions: { ...permissions, allow: [...allow, grant] } }, null, 2) + '\n');
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

const ONBOARDING_FIELDS = ['onboardingComplete', 'consumerOnboardingComplete', 'enterpriseOnboardingComplete'] as const;
// agy records onboarding in this cache from 1.5.18. Copying or seeding it is inferred setup state, so it runs only on
// versions the compatibility suite verified (`cliCapabilityMode`); an untested agy keeps its own onboarding screens.
const ONBOARDING_CACHE_RANGE = { minimum: '1.5.18', testedThrough: AGY_TESTED_VERSION };
const API_KEY_ONBOARDING: Readonly<Record<(typeof ONBOARDING_FIELDS)[number], boolean>> = {
  onboardingComplete: true,
  consumerOnboardingComplete: true,
  enterpriseOnboardingComplete: false,
};

function knownOnboarding(value: Record<string, unknown> | undefined): value is Record<(typeof ONBOARDING_FIELDS)[number], boolean> {
  return Boolean(value && Object.keys(value).length === ONBOARDING_FIELDS.length
    && ONBOARDING_FIELDS.every(key => typeof value[key] === 'boolean'));
}

async function usesLocalKeyring(geminiDir: string): Promise<boolean> {
  const settings = await json(join(geminiDir, 'antigravity-cli', 'settings.json'));
  const config = await json(join(geminiDir, 'config', 'config.json'));
  return settings?.modelProvider !== 'gemini' && settings?.gcp === undefined
    && (!agyRecord(config?.userSettings) || config.userSettings.enableAdc !== true);
}

/**
 * The cache records completion. For Google sign-in, standing members inherit only a completed owner cache whose
 * account uses the local keyring; for API-key profiles (no Google account sign-in), a missing or untouched cache
 * is seeded directly so agy does not stop on its first-run color-scheme/terms wizard.
 */
async function ensureOnboarding(
  profile: AgyProfile,
  geminiDir: string,
  cwd: string,
  canInherit?: () => boolean,
): Promise<void> {
  const sourceDir = await canonicalPath(profile.sourceDir);
  const targetDir = await canonicalPath(geminiDir);
  const file = join('antigravity-cli', 'cache', 'onboarding.json');
  for (const dir of [join(targetDir, 'antigravity-cli'), join(targetDir, 'antigravity-cli', 'cache')]) {
    const state = await stat(dir);
    if (state && !state.isDirectory()) return;
  }
  const target = join(targetDir, file);
  const initial = await json(target);
  if (initial && (!knownOnboarding(initial) || ONBOARDING_FIELDS.some(key => initial[key]))) return;
  let desired: Readonly<Record<(typeof ONBOARDING_FIELDS)[number], boolean>> | undefined;
  if (targetDir !== sourceDir) {
    const source = join(sourceDir, file);
    const sourceCache = await realpath(dirname(source)).catch(() => undefined);
    if (sourceCache === dirname(source)) {
      const owner = await json(source);
      if (knownOnboarding(owner) && owner.onboardingComplete
        && owner.consumerOnboardingComplete !== owner.enterpriseOnboardingComplete) {
        // Google sign-in is shared only through the native keyring. A profile key is passed explicitly and has no account session.
        if (profile.hasApiKey || (
          process.env.AGY_ADC_AUTH !== 'true' && await usesLocalKeyring(profile.sourceDir) && await usesLocalKeyring(targetDir)
        )) {
          desired = owner;
        }
      }
    }
  }
  if (!desired && profile.hasApiKey) desired = API_KEY_ONBOARDING;
  if (!desired) return;
  const result = await runProcess(profile.executable, ['--version'], { cwd, timeoutMs: 5000, maxOutputBytes: 4096 });
  if (result.code !== 0 || !isVerifiedCliVersion(ONBOARDING_CACHE_RANGE, result.stdout)) return;
  // Another launch or agy itself can have finished setup while the version check was running.
  const current = await json(target);
  if (current && (!knownOnboarding(current) || ONBOARDING_FIELDS.some(key => current[key]))) return;
  if (canInherit && !canInherit()) return;
  await write(target, desired, targetDir);
}
/** The reader's own custom models stay; the launch's model is added under its id unless they already define it. */
function withCustomModel(value: unknown, id: string): Record<string, unknown> {
  const config = agyRecord(value) ? value : {};
  const models = agyRecord(config.customModels) ? config.customModels : {};
  return { ...config, customModels: { ...models, [id]: agyRecord(models[id]) ? models[id] : { modelName: id } } };
}
/** Only model settings are inherited in a side chat. Session hooks, tools and project files are private to the main conversation. */
export async function discussionModelSettings(profile: AgyProfile, customModel?: string): Promise<Record<string, unknown>> {
  const saved = await json(join(profile.sourceDir, 'antigravity-cli', 'settings.json'));
  const settings = nativeSettings(Object.fromEntries(['model', 'modelProvider', 'customModelsConfig', 'useG1Credits']
    .flatMap(key => saved?.[key] === undefined ? [] : [[key, saved[key]]])));
  if (profile.hasApiKey) settings.modelProvider = 'gemini';
  if (customModel) settings.customModelsConfig = withCustomModel(settings.customModelsConfig, customModel);
  return settings;
}
function nativeSettings(value: Record<string, unknown> | undefined): Record<string, unknown> {
  const settings = Object.fromEntries(Object.entries(value ?? {}).filter(([key]) => SETTINGS_KEYS.has(key)));
  const check = (current: unknown): void => {
    if (Array.isArray(current)) {
      for (const child of current) check(child);
    } else if (agyRecord(current))
      for (const [key, child] of Object.entries(current)) {
        if (/^(api_?key|access_?token|refresh_?token|password|credential|secret)$/i.test(key))
          throw new Error('Antigravity native settings contain credentials');
        check(child);
      }
  };
  check(settings);
  return settings;
}
export interface PreparedAgySession {
  root: string;
  /**
   * agy's data root (`--gemini_dir`): the provider's own `sourceDir` for sessions started since native history
   * (layout 2), the session's private copy under `root/native` for older ones, which resume where they were.
   */
  geminiDir: string;
  bridgeDir: string;
  settingsPath: string;
  logPath: string;
}
export interface PrepareAgySessionInput {
  stateDir: string;
  sessionId: string;
  projectCwd: string;
  profile: AgyProfile;
  /** Isolated `--gemini_dir` override (used for standing team members). */
  geminiDirOverride?: string;
  /** Check that the member's existing launches use the same profile and none can be editing the cache. */
  canInheritMemberOnboarding?: () => boolean;
  model?: string;
  /** A gateway model id agy does not know by itself, registered for this launch only. */
  customModel?: string;
  mode?: string;
  approval?: string;
  appearance?: TerminalAppearance;
}
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** Restore launch-specific paths from the saved launch record; current is only the conventional inspection path. */
export function agySessionPaths(stateDir: string, sessionId: string, launchId = 'current'): PreparedAgySession {
  if (!SESSION_ID.test(sessionId) || !SESSION_ID.test(launchId)) throw new Error('Invalid Antigravity session or launch identity');
  const root = join(absolute(stateDir, 'stateDir'), 'sessions', sessionId);
  const launch = join(root, 'launches', launchId);
  return {
    root,
    geminiDir: join(root, 'native'),
    bridgeDir: join(root, 'workspace'),
    settingsPath: join(launch, 'settings.json'),
    logPath: join(launch, 'agy.log'),
  };
}
/**
 * Where a session's native conversation lives, read from its `initialized.json`: the provider's data root for
 * layout 2, the private `native/` copy for layout 1. A session that never launched has neither.
 */
export function agySessionLayout(stateDir: string, sessionId: string): { geminiDir: string; sourceDir?: string } | undefined {
  if (!SESSION_ID.test(sessionId)) throw new Error('Invalid Antigravity session identity');
  const root = join(absolute(stateDir, 'stateDir'), 'sessions', sessionId);
  let marker: unknown;
  try {
    marker = JSON.parse(readFileSync(join(root, 'initialized.json'), 'utf8'));
  } catch {
    return undefined;
  }
  if (!agyRecord(marker)) return undefined;
  const geminiDir = marker.version === 1 ? join(root, 'native')
    : marker.version === 2 && typeof marker.geminiDir === 'string' && isAbsolute(marker.geminiDir) ? marker.geminiDir : undefined;
  if (geminiDir) return { geminiDir, ...(typeof marker.sourceDir === 'string' ? { sourceDir: marker.sourceDir } : {}) };
}

export function agySessionGeminiDir(stateDir: string, sessionId: string): string | undefined {
  return agySessionLayout(stateDir, sessionId)?.geminiDir;
}
/** The user's own agy settings, which may be a managed dotfile link; unreadable ones are agy's to report, not ours. */
async function userSettings(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    return agyRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
const MAX_KEPT_LAUNCHES = 8;

async function pruneOldLaunches(launchesDir: string, keepLaunchId: string): Promise<void> {
  const entries = await readdir(launchesDir, { withFileTypes: true }).catch(() => []);
  const others: Array<{ name: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (entry.name === keepLaunchId || !entry.isDirectory()) continue;
    const info = await stat(join(launchesDir, entry.name)).catch(() => undefined);
    others.push({ name: entry.name, mtimeMs: info?.mtimeMs ?? 0 });
  }
  others.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const stale of others.slice(MAX_KEPT_LAUNCHES - 1)) {
    await rm(join(launchesDir, stale.name), { recursive: true, force: true }).catch(() => undefined);
  }
}

const trustedList = (value: unknown) => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);
async function prepare(input: PrepareAgySessionInput): Promise<PreparedAgySession> {
  const state = await canonicalPath(absolute(input.stateDir, 'stateDir'));
  if (!SESSION_ID.test(input.sessionId)) throw new Error('Invalid Antigravity session identity');
  const project = await realpath(absolute(input.projectCwd, 'projectCwd'));
  if (!(await lstat(project)).isDirectory()) throw new Error('Antigravity project is not a directory');
  const mode = agyMode(input.mode);
  const permission = agyToolPermission(input.approval);
  agySelection(input.model);
  // Resolve the trusted host-provided state root; session-owned descendants must never be links.
  await mkdir(state, { recursive: true, mode: 0o700 });
  await chmod(state, 0o700);
  const stateRoot = await realpath(state);
  const stateInfo = await lstat(stateRoot);
  if (stateInfo.isSymbolicLink() || !stateInfo.isDirectory()) throw new Error('Antigravity private state path is unsafe');
  const launchId = randomUUID();
  const base = agySessionPaths(stateRoot, input.sessionId, launchId);
  const { root } = base;
  if (isWithinPath(project, root)) throw new Error('Antigravity private state must be outside the project workspace');
  await privateDirectory(dirname(root), stateRoot);
  await privateDirectory(root, stateRoot);
  const marker = join(root, 'initialized.json');
  const initialized = await json(marker);
  const sourceDir = input.profile.sourceDir;
  const targetGeminiDir = input.geminiDirOverride
    ? await canonicalPath(absolute(input.geminiDirOverride, 'geminiDirOverride'))
    : sourceDir;
  if (
    initialized &&
    (
      typeof initialized.projectCwd !== 'string' ||
      typeof initialized.sourceDir !== 'string' ||
      !(await samePath(initialized.projectCwd, project)) ||
      !(await samePath(initialized.sourceDir, sourceDir))
    )
  )
    throw new Error('Antigravity session state belongs to another launch profile or workspace');
  const legacy = initialized?.version === 1;
  if (
    initialized &&
    !legacy &&
    (initialized.version !== 2 || typeof initialized.geminiDir !== 'string' || !(await samePath(initialized.geminiDir, targetGeminiDir)))
  )
    throw new Error('Antigravity session state is unsupported');
  const paths = legacy ? base : { ...base, geminiDir: targetGeminiDir };
  const { geminiDir, bridgeDir, settingsPath, logPath } = paths;
  if (legacy) {
    if (!(await stat(geminiDir))?.isDirectory() || (await stat(geminiDir))?.isSymbolicLink())
      throw new Error('Antigravity private native root is unavailable');
  } else if (!initialized) {
    if (await stat(join(root, 'native'))) throw new Error('Antigravity private state initialization is incomplete');
    // History goes where the CLI keeps it (or the standing member's isolated root when overridden).
    await write(marker, { version: 2, projectCwd: project, sourceDir, geminiDir: targetGeminiDir }, stateRoot);
  }
  if (!legacy && input.geminiDirOverride && input.canInheritMemberOnboarding
    && dirname(geminiDir) === join(stateRoot, 'standing')) {
    // Unavailable or unknown cache data is left to the native setup flow.
    await ensureOnboarding(input.profile, geminiDir, project, input.canInheritMemberOnboarding).catch(() => undefined);
  } else if (!legacy && !input.geminiDirOverride && input.profile.hasApiKey) {
    await ensureOnboarding(input.profile, geminiDir, project).catch(() => undefined);
  }
  await privateDirectory(bridgeDir, stateRoot);
  const launchesDir = join(root, 'launches');
  await privateDirectory(launchesDir, stateRoot);
  await privateDirectory(dirname(settingsPath), stateRoot);
  const nativeSettingsPath = join(geminiDir, 'antigravity-cli', 'settings.json');
  // Layout 1 starts from the whole private copy; layout 2 overlays only what Riffet decides on the user's own
  // settings (or the standing member's own settings when isolated), which agy keeps reading.
  // Custom models are read only when this launch adds one, so a user's own model credentials never stop a launch.
  let saved: Record<string, unknown> | undefined;
  let savedColorScheme: unknown;
  let settings: Record<string, unknown>;
  if (legacy) {
    saved = await json(nativeSettingsPath);
    savedColorScheme = saved?.colorScheme;
    settings = nativeSettings(saved);
  } else if (input.geminiDirOverride) {
    const memberSaved = await userSettings(nativeSettingsPath);
    savedColorScheme = memberSaved?.colorScheme;
    const ownerSaved = await userSettings(join(sourceDir, 'antigravity-cli', 'settings.json'));
    const picked: Record<string, unknown> = {};
    for (const key of ['trustedWorkspaces', 'statusLine', 'useG1Credits', ...(input.customModel ? ['customModelsConfig'] : [])]) {
      if (memberSaved?.[key] !== undefined) picked[key] = memberSaved[key];
    }
    if (picked.useG1Credits === undefined && typeof ownerSaved?.useG1Credits === 'boolean') {
      picked.useG1Credits = ownerSaved.useG1Credits;
    }
    if (input.customModel && picked.customModelsConfig === undefined && ownerSaved?.customModelsConfig !== undefined) {
      try {
        picked.customModelsConfig = nativeSettings({ customModelsConfig: ownerSaved.customModelsConfig }).customModelsConfig;
      } catch {
        /* ignore credential-bearing owner customModelsConfig for isolated members */
      }
    }
    settings = nativeSettings(picked);
  } else {
    saved = await userSettings(nativeSettingsPath);
    savedColorScheme = saved?.colorScheme;
    const extended = ['trustedWorkspaces', 'statusLine', ...(input.customModel ? ['customModelsConfig'] : [])];
    settings = nativeSettings(Object.fromEntries(extended.flatMap(key => (saved?.[key] === undefined ? [] : [[key, saved[key]]]))));
  }
  const alignedColorScheme = agyColorSchemeForAppearance(savedColorScheme, input.appearance);
  // Picking the project for this conversation is the trust decision agy's first-run dialog asks for (as for
  // Claude Code). It goes into this launch's settings only; a legacy private root also keeps it in its own file.
  const trusted = trustedList(settings.trustedWorkspaces);
  const trustedWorkspaces = [...new Set([...trusted, resolve(input.projectCwd), project])];
  if (legacy && !trusted.includes(project)) await write(nativeSettingsPath, { ...saved, trustedWorkspaces }, root);
  // Model selection is a native --model argument; labels saved by /model remain untouched. A custom model goes into
  // this launch's own settings, never a native file, so it lasts exactly as long as the selection.
  Object.assign(
    settings,
    { queuedMessages: 'queue', altScreenMode: 'always', showFeedbackSurvey: false, trustedWorkspaces },
    alignedColorScheme ? { colorScheme: alignedColorScheme } : {},
    input.profile.hasApiKey ? { modelProvider: 'gemini' } : {},
    input.customModel ? { customModelsConfig: withCustomModel(settings.customModelsConfig, input.customModel) } : {},
    mode !== undefined ? { agentMode: mode } : {},
    permission !== undefined ? { toolPermission: permission } : {},
    // agy requires both the approval policy and the terminal sandbox setting to let sandboxed commands proceed.
    permission === 'proceed-in-sandbox' ? { enableTerminalSandbox: true } : {},
  );
  await write(settingsPath, settings, stateRoot);
  await pruneOldLaunches(launchesDir, launchId);
  return { root, geminiDir, bridgeDir, settingsPath, logPath };
}
export async function prepareAgySession(input: PrepareAgySessionInput): Promise<PreparedAgySession> {
  // Standing conversations share one native cache. Finish seeding it before another topic
  // can start agy against that directory.
  const key = input.geminiDirOverride
    ? await canonicalPath(input.geminiDirOverride)
    : join(await canonicalPath(input.stateDir), 'sessions', input.sessionId);
  const existing = preparing.get(key);
  const result = existing ? existing.catch(() => undefined).then(() => prepare(input)) : prepare(input);
  preparing.set(key, result);
  try {
    return await result;
  } finally {
    if (preparing.get(key) === result) preparing.delete(key);
  }
}
