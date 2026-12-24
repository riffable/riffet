import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { canonicalPathSync, ensureSafeDirectoryBelow, isWithinPath } from '@riffet/plugin-api/kit';
import { parse, stringify, type TomlTable } from 'smol-toml';
import { AppError } from '../../errors.js';
import { atomicWritePrivateFile } from '../../settings/private-file.js';
import type { NativeBackendProfileConfig, StandingLaunch } from '../types.js';
import { traexFlavor } from './flavors.js';
import { protectedPath, standingSkills, STANDING_PROFILE } from './standing.js';

function traeStandingHomeRoot(launch: StandingLaunch): string {
  return canonicalPathSync(join(dirname(launch.systemPromptFile), 'traex'));
}

/** Each permission mode keeps the owner's files protected. TRAE reads named profiles again on
 * turn/start and settings/update. A table provided only to thread/start cannot be selected there. */
function memberProfiles(launch: StandingLaunch, ownerConfig: string, ownerState: string, skillFiles: ReadonlySet<string>, cwd: string): TomlTable {
  const shared = Boolean(launch.publicStateRoot);
  const files: Record<string, string> = Object.fromEntries(launch.protectedFiles.map(path => [protectedPath(path), shared ? 'none' : 'read']));
  files[protectedPath(traeStandingHomeRoot(launch))] = 'none';
  if (launch.publicStateRoot) {
    const memberHome = dirname(launch.instructionFiles[0] ?? launch.skillsDir);
    for (const path of [launch.publicStateRoot, memberHome, ownerConfig, ownerState, ...launch.hiddenPaths ?? []]) files[protectedPath(path)] = 'none';
    if (process.platform === 'linux') {
      // Bubblewrap cannot mask a child under an already masked directory. Mask each root once:
      // expanding large history trees into individual mounts can exceed the CLI's argument limit.
      // Only a nested workspace needs the recursive deny, since its cwd grant reopens that subtree.
      const denied = Object.keys(files);
      for (const path of denied) {
        if (denied.some(parent => parent !== path && isWithinPath(parent, path))) delete files[path];
        else if (isWithinPath(path, cwd)) {
          delete files[path];
          files[join(path, '**')] = 'none';
        }
      }
    }
    // Do not grant access to a whole checkout, pack credentials or siblings of a linked skill.
    for (const file of skillFiles) files[dirname(file)] = 'read';
  }
  const memory = protectedPath(launch.memoryDir);
  return {
    [STANDING_PROFILE]: { extends: ':workspace', filesystem: { ...files, [memory]: 'read' } },
    [STANDING_PROFILE + '_read_only']: { extends: ':read-only', filesystem: { ...files, [memory]: 'read' } },
    // TRAE refuses to extend :danger-full-access. A root write grant keeps the specific file exceptions.
    [STANDING_PROFILE + '_full']: { filesystem: { ':root': 'write', ...files, [memory]: 'read' }, network: { enabled: true } },
  };
}

async function readOptional(file: string): Promise<string | undefined> {
  try { return await readFile(file, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function traeConfigHome(profile: NativeBackendProfileConfig): string {
  return canonicalPathSync(traexFlavor.env(profile.config).TRAE_HOME || process.env.TRAE_HOME?.trim() || join(homedir(), '.trae'));
}

async function readTraeConfig(source: string): Promise<TomlTable> {
  const raw = await readOptional(join(source, 'traecli.toml'));
  try { return parse(raw ?? ''); }
  catch { throw new AppError('INVALID_BACKEND_PROFILE', 'TRAE CLI could not read the selected profile’s traecli.toml.', 400); }
}

/** Like this thread's Riffet MCP credentials, the owner's model connection is passed only over
 * the authenticated thread RPC. Provider definitions may contain tokens, headers or signed URLs. */
export async function traeStandingProvider(profile: NativeBackendProfileConfig): Promise<Record<string, unknown>> {
  const config = await readTraeConfig(traeConfigHome(profile));
  const provider = config.model_provider, definitions = config.model_providers;
  if (typeof provider !== 'string') return {};
  if (definitions && typeof definitions === 'object' && Object.hasOwn(definitions, provider)) {
    return { model_provider: provider, model_providers: { [provider]: (definitions as TomlTable)[provider] } };
  }
  return { model_provider: provider };
}

/** TRAE always loads TRAE_HOME/AGENTS.md. Keep native login and rollouts at TRAECLI_HOME.
 * The TUI and app-server share this root. Only the member's derived configuration is replaced. */
export async function prepareTraeStandingHome(launch: StandingLaunch, profile: NativeBackendProfileConfig, cwd: string): Promise<{ TRAE_HOME: string; TRAECLI_HOME: string }> {
  const source = traeConfigHome(profile);
  const state = canonicalPathSync(traexFlavor.stateHome(profile.config));
  const workspace = canonicalPathSync(cwd, { strict: true });
  const key = [source, state, profile.id, canonicalPathSync(launch.memoryDir)];
  if (launch.publicStateRoot && process.platform === 'linux') {
    // Permissions depend on whether the cwd is inside a masked root. Do not share that
    // configuration across workspaces. TRAE mounts its attribution directory on startup,
    // so it must exist before the sandbox is assembled. Leave the hooks themselves alone.
    key.push(workspace);
    await mkdir(state, { recursive: true, mode: 0o700 });
    await ensureSafeDirectoryBelow(state, ['hooks', 'commit-attribution'], { createRoot: false });
  }
  const id = createHash('sha256').update(JSON.stringify(key)).digest('hex');
  const home = join(traeStandingHomeRoot(launch), id);
  const config = await readTraeConfig(source);
  const { skillFiles } = standingSkills(launch);
  const skills = (config.skills as TomlTable | undefined)?.config;
  const disabled = Array.isArray(skills) ? skills.flatMap(entry => {
    if (!entry || typeof entry !== 'object' || !('enabled' in entry) || entry.enabled !== false || !('path' in entry) || typeof entry.path !== 'string') return [];
    const path = canonicalPathSync(entry.path);
    return skillFiles.has(path) ? [{ path, enabled: false }] : [];
  }) : [];
  const selected: TomlTable = {
    ...(disabled.length ? { skills: { config: disabled } } : {}),
    default_permissions: STANDING_PROFILE,
    permissions: memberProfiles(launch, source, state, skillFiles, workspace),
    features: { hooks: false, plugins: false, memories: false, apps: false },
  };
  // Retention and credential settings apply to the native state directory that these sessions share.
  for (const key of ['model', 'model_provider', 'model_reasoning_effort', 'cli_auth_credentials_store', 'cleanup_period_days', 'rollout_retention_max_bytes']) {
    if (config[key] !== undefined) selected[key] = config[key];
  }
  const provider = config.model_provider, definitions = config.model_providers;
  if (typeof provider === 'string' && definitions && typeof definitions === 'object' && Object.hasOwn(definitions, provider)) {
    // The remote TUI checks the provider before attaching. Register its identity without
    // an upstream route. Only a thread holding the actual provider overrides may send.
    selected.model_providers = { [provider]: { name: provider, base_url: 'http://127.0.0.1:0/v1', requires_openai_auth: false } };
  }
  const contents = stringify(selected);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const destination = join(home, 'traecli.toml');
  if (await readOptional(destination) !== contents) atomicWritePrivateFile(destination, contents);
  return { TRAE_HOME: home, TRAECLI_HOME: state };
}
