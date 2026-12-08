import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AgentProfile } from '@riffet/plugin-api/experimental/agent';

/*
 * Cursor profiles beyond the built-in one (docs: plugins/riffet/cursor/README.md「提供商」).
 *
 * `CURSOR_CONFIG_DIR` holds what belongs to one account: `cli-config.json` (`authInfo`, `privacyCache`,
 * `serverConfigCache`, the selected model, `network.useHttp1ForAgent`), `chats/` and `statsig-cache.json`.
 * The CLI has no flag or variable for any of these, so two accounts sharing a directory overwrite each
 * other. A profile that connects through its own gateway therefore gets a directory of its own under the
 * state directory, unless it names one. A profile on the CLI's own login keeps the login's directory
 * (`~/.cursor`), the one a terminal `cursor-agent` uses. Rules, skills, hooks and MCP servers come from
 * `CURSOR_DATA_DIR` and the home directory, which every profile keeps sharing.
 *
 * Conversations are not account state: a chat written through one account resumes through another (CLI
 * 2026.12.02, login ↔ gateway both ways). Every profile's `chats/` is therefore the built-in profile's,
 * linked in (`shareCursorChats`), and a conversation moves between profiles in place.
 */

/** The profile `cursor-cli.json` stores (`apps/server/src/settings/cursor-compat.ts`). */
export const CURSOR_DEFAULT_PROFILE_ID = 'default';

/** Private plugin opt-in by profile ID. Missing or invalid settings leave every profile on the hook path. */
export function cursorNativeSteerEnabled(pluginDir: string, profileId: string): boolean {
  try {
    const settings: unknown = JSON.parse(readFileSync(join(pluginDir, 'native-steer.json'), 'utf8'));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false;
    const { nativeSteer } = settings as Record<string, unknown>;
    if (!nativeSteer || typeof nativeSteer !== 'object' || Array.isArray(nativeSteer)) return false;
    const profiles = Object.entries(nativeSteer);
    return profiles.every(([id, enabled]) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(id) && typeof enabled === 'boolean')
      && profiles.some(([id, enabled]) => id === profileId && enabled === true);
  } catch { return false; }
}

/** `cli-config.json` keys that are the user's preferences rather than an account's state, copied into a new directory. */
const SHARED_PREFERENCES = ['version', 'permissions', 'approvalMode', 'sandbox', 'attribution', 'autoAcceptWebSearch', 'display', 'editor', 'notifications', 'rewind', 'steering', 'exploreSubagentModel'] as const;

/** Where a gateway profile without a directory of its own keeps its CLI state. Profile ids are path-safe (`[A-Za-z0-9][A-Za-z0-9._-]*`). */
export function cursorProfileDir(stateDir: string, profileId: string): string {
  return join(stateDir, 'cursor-profiles', profileId);
}

const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined;

/**
 * The launch config of `profile`. The built-in profile is used as stored. Another profile takes the CLI
 * management the built-in one holds (executable, auto-update: one CLI per machine) unless it sets its own,
 * sends agent traffic to its gateway unless it names another endpoint, and runs a gateway in its own directory.
 */
export function cursorProfileConfig(profile: AgentProfile, builtin: Record<string, unknown> | undefined, stateDir: string): Record<string, unknown> {
  if (profile.id === CURSOR_DEFAULT_PROFILE_ID) return profile.config;
  const config: Record<string, unknown> = { ...profile.config };
  for (const key of ['executable', 'cliPath', 'disableAutoUpdate'] as const) {
    if (config[key] === undefined && builtin?.[key] !== undefined) config[key] = builtin[key];
  }
  const endpoint = text(config.apiEndpoint);
  if (endpoint && !text(config.agentEndpoint)) config.agentEndpoint = endpoint;
  if (!text(config.configDir) && (endpoint || text(config.apiKey))) config.configDir = cursorProfileDir(stateDir, profile.id);
  return config;
}

/**
 * Creates a gateway profile's directory on first use, with the preferences of the login's `cli-config.json`
 * (`sourceDir`) and none of its account state. Agent traffic goes over HTTP/1: a gateway that does not carry
 * HTTP/2 streams end to end fails every turn with `Server error`, and HTTP/1 is the transport the CLI itself
 * falls back to. An existing `cli-config.json` is left alone, so a later `/config` change stays; a failure
 * leaves the CLI to write its own defaults.
 */
export function prepareCursorProfileDir(dir: string, sourceDir: string): void {
  const target = join(dir, 'cli-config.json');
  if (existsSync(target)) return;
  let temporary: string | undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let source: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(sourceDir, 'cli-config.json'), 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) source = parsed as Record<string, unknown>;
    } catch { /* no login configuration to copy from */ }
    const seeded = { ...Object.fromEntries(SHARED_PREFERENCES.flatMap(key => source[key] === undefined ? [] : [[key, source[key]]])), network: { useHttp1ForAgent: true } };
    temporary = `${target}.${randomBytes(8).toString('hex')}.tmp`;
    writeFileSync(temporary, JSON.stringify(seeded, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temporary, target);
    temporary = undefined;
  } catch { /* the CLI creates the file itself */ }
  finally {
    if (temporary) try { unlinkSync(temporary); } catch { /* already gone */ }
  }
}

/** Where `configDir` keeps its conversations, links resolved: the same for profiles that share them (`continuationKey`). */
export function cursorChatsKey(configDir: string): string {
  const chats = join(configDir, 'chats');
  try { return realpathSync(chats); } catch { return resolve(chats); }
}

const present = (path: string): boolean => { try { lstatSync(path); return true; } catch { return false; } };

/**
 * Makes `dir/chats` a link to `sharedDir/chats`, moving the conversations already there into it first. Each
 * conversation (`chats/<md5(cwd)>/<chatId>/`) moves with one rename, so a CLI holding its `store.db` open keeps
 * writing the same file and finds it again through the link that replaces the emptied directory. A chat id on
 * both sides, a failed move (another volume) or a chat created meanwhile leaves the directory in place: the
 * profile keeps its own conversations and its continuation key stays its own until Riffet next starts and tries again.
 * A `chats` that is already a link is left alone.
 */
export function shareCursorChats(dir: string, sharedDir: string): void {
  const shared = join(sharedDir, 'chats');
  const own = join(dir, 'chats');
  if (resolve(own) === resolve(shared)) return;
  try {
    mkdirSync(shared, { recursive: true, mode: 0o700 });
    if (!present(own)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      symlinkSync(shared, own, 'dir');
      return;
    }
    if (!lstatSync(own).isDirectory() || realpathSync(own) === realpathSync(shared)) return;
    let kept = false;
    for (const workspace of readdirSync(own)) {
      const from = join(own, workspace);
      if (!lstatSync(from).isDirectory()) { kept = true; continue; }
      const to = join(shared, workspace);
      mkdirSync(to, { recursive: true, mode: 0o700 });
      let left = false;
      for (const chat of readdirSync(from)) {
        const target = join(to, chat);
        if (present(target)) { left = true; continue; }
        try { renameSync(join(from, chat), target); } catch { left = true; }
      }
      if (!left) try { rmdirSync(from); } catch { left = true; }
      kept ||= left;
    }
    if (kept) return;
    rmdirSync(own);
    symlinkSync(shared, own, 'dir');
  } catch { /* the profile keeps its own conversations */ }
}
