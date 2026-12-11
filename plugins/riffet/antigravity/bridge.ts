import { text as streamText } from 'node:stream/consumers';
import { randomUUID } from 'node:crypto';
import { constants, existsSync, readFileSync } from 'node:fs';
import { chmod, lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FILE_BUDGET } from '@contracts';
import { AGY_ID, agyRecord, type AgyRecord } from './protocol.js';
import type { PreparedAgySession } from './config.js';
import type { StandingGuardPolicy } from './standing.js';

const MAX_JSON = 4 * 1024 * 1024;
async function info(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}
/** Reject linked owned descendants; macOS's system aliases are outside plugin-owned state. */
async function safeDirectory(path: string, create: boolean): Promise<void> {
  if (!isAbsolute(path)) throw new Error('Antigravity bridge path must be absolute');
  const parent = dirname(path);
  if (parent !== path) await safeDirectory(parent, create);
  const current = await info(path);
  if (current?.isSymbolicLink()) {
    if (process.platform === 'darwin' && ['/tmp', '/var', '/etc'].includes(path) && (await realpath(path)) === `/private${path}`) return;
    throw new Error('Antigravity bridge directory is linked');
  }
  if (current && !current.isDirectory()) throw new Error('Antigravity bridge directory is invalid');
  if (!current) {
    if (!create) throw new Error('Antigravity bridge directory is unavailable');
    await mkdir(path, { mode: 0o700 });
  }
}
async function safeFile(path: string, createParents: boolean): Promise<void> {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error('Antigravity bridge file path is invalid');
  await safeDirectory(dirname(path), createParents);
  const current = await info(path);
  if (current && !current.isFile()) throw new Error('Antigravity bridge file is not regular');
}
export async function readJson(path: string): Promise<AgyRecord | undefined> {
  try {
    await safeFile(path, false);
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_JSON) return;
      const raw = Buffer.alloc(Math.min(MAX_JSON + 1, stat.size + 1));
      let length = 0;
      while (length < raw.length) {
        const read = await handle.read(raw, length, raw.length - length, null);
        if (!read.bytesRead) break;
        length += read.bytesRead;
      }
      if (length !== stat.size || length > MAX_JSON) return;
      const value: unknown = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(raw.subarray(0, length)));
      return agyRecord(value) ? value : undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}
/** agy 1.5.18 omits the default cycle_mode from its status line, but records an explicit Auto refusal at startup. */
export async function launchRejectedAuto({ root, logPath }: Pick<PreparedAgySession, 'root' | 'logPath'>): Promise<boolean> {
  if (!logPath) return false;
  const launchId = basename(dirname(logPath));
  if (!AGY_ID.test(launchId) || logPath !== join(root, 'launches', launchId, 'agy.log')) return false;
  try {
    await safeFile(logPath, false);
    const handle = await open(logPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    // The stream owns the descriptor and closes it on EOF or error.
    const log = await streamText(handle.createReadStream({ start: 0, end: FILE_BUDGET.previewTextBytes - 1 }));
    return /^I\d{4} [\d:.]+ +\d+ manager\.go:\d+\] auto mode is unavailable, falling back to default\r?$/m.test(log);
  } catch {
    return false;
  }
}
async function writeBytes(path: string, bytes: string): Promise<void> {
  if (Buffer.byteLength(bytes) > MAX_JSON) throw new Error('Antigravity bridge file exceeds its limit');
  await safeFile(path, true);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
    await safeFile(path, false);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
export async function writeJson(path: string, value: unknown): Promise<void> {
  await writeBytes(path, JSON.stringify(value) + '\n');
}
const here = dirname(fileURLToPath(import.meta.url));
/** A checkout runs from `plugins/riffet/antigravity/`; a build runs from `dist/`, where each plugin's `assets/` are copied whole. */
const CAPTURE_ASSET = [
  resolve(here, 'assets/capture.cjs'),
  resolve(here, '../assets/capture.cjs'),
  resolve(here, 'plugins/riffet/antigravity/assets/capture.cjs'),
].find(existsSync);
let captureTemplate: string | undefined;

function loadCaptureTemplate(): string {
  if (captureTemplate === undefined) {
    if (!CAPTURE_ASSET) throw new Error('Antigravity capture asset is unavailable');
    captureTemplate = readFileSync(CAPTURE_ASSET, 'utf8');
  }
  return captureTemplate;
}

/** The per-session agy plugin loaded through `--add-dir`; agy names its MCP servers `<plugin>_<server>`. */
export const BRIDGE_PLUGIN = 'riffet-antigravity';
export const bridgePluginDir = (paths: Pick<PreparedAgySession, 'bridgeDir'>) => join(paths.bridgeDir, '.agents', 'plugins', BRIDGE_PLUGIN);
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
/** The stable hook path also lets an already-running agy use the current bridge on its next invocation. */
export async function installCapture(paths: Pick<PreparedAgySession, 'root' | 'settingsPath'>, nonce: string, upgrade = false): Promise<void> {
  const bridgeState = join(paths.root, 'bridge');
  const script = join(bridgeState, 'capture.cjs');
  const endpoint = join(dirname(paths.settingsPath), 'steer-hook.json');
  if (upgrade) {
    await safeFile(script, false);
    const handle = await open(script, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      // The path is stable across upgrades. Check the launch nonce before replacing its old implementation.
      const header = Buffer.alloc(16 * 1024);
      const { bytesRead } = await handle.read(header);
      const previous = header.toString('utf8', 0, bytesRead);
      if (!previous.includes(`nonce=${JSON.stringify(nonce)}`)) throw new Error('Antigravity hook launch changed');
    } finally {
      await handle.close();
    }
  }
  const header = [
    "'use strict';",
    `const root=${JSON.stringify(await realpath(bridgeState))},nonce=${JSON.stringify(nonce)},endpointPath=${JSON.stringify(endpoint)};`,
    '',
  ].join('\n');
  await writeBytes(script, `${header}${loadCaptureTemplate()}`);
}
/** The bridge records only identity/status, never prompts, tool arguments or model credentials. It grants no permissions. */
export async function prepareBridge(paths: PreparedAgySession, nonce: string, standingGuard?: StandingGuardPolicy): Promise<void> {
  if (!/^[a-f0-9]{48}$/.test(nonce)) throw new Error('Invalid Antigravity bridge launch identity');
  const bridgeState = join(paths.root, 'bridge');
  await safeDirectory(bridgeState, true);
  await chmod(bridgeState, 0o700);
  const guardPath = join(bridgeState, 'standing-guard.json');
  if (standingGuard) await writeJson(guardPath, standingGuard);
  else await rm(guardPath, { force: true });
  const script = join(bridgeState, 'capture.cjs');
  const settings = await readJson(paths.settingsPath);
  if (!settings) throw new Error('Antigravity launch settings are unavailable');
  const previous = agyRecord(settings.statusLine) ? settings.statusLine : {};
  const ownCommand = typeof previous.command === 'string' && previous.command.includes(script);
  const stored = ownCommand ? await readJson(join(bridgeState, 'statusline.json')) : undefined;
  const original = stored?.original ?? previous;
  await writeJson(join(bridgeState, 'statusline.json'), { original });
  await installCapture(paths, nonce);
  const command = (kind: string) => `${quote(process.execPath)} ${quote(script)} ${kind}`;
  settings.statusLine = {
    type: 'command',
    command: command('status'),
    ...(typeof original.padding === 'number' ? { padding: original.padding } : {}),
    stack_with_default:
      original.enabled === false || typeof original.command !== 'string' || !original.command || original.stack_with_default === true,
  };
  await writeJson(paths.settingsPath, settings);
  const plugin = bridgePluginDir(paths);
  await safeDirectory(plugin, true);
  await chmod(plugin, 0o700);
  await writeJson(join(plugin, 'plugin.json'), { name: BRIDGE_PLUGIN, version: '0.1.0' });
  const hooks: Record<string, unknown> = Object.fromEntries(
    ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop'].map(event => [event, [{ type: 'command', command: command('hook') }]]),
  );
  if (standingGuard) {
    hooks.PreToolUse = [{ matcher: '*', hooks: [{ type: 'command', command: command('pretool') }] }];
  }
  await writeJson(join(plugin, 'hooks.json'), { [BRIDGE_PLUGIN]: hooks });
}
