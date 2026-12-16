import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { delimiter, resolve, sep } from 'node:path';
import type { PluginManifest } from '@riffet/plugin-api';
import { ASSISTANT_PACK_NAME } from '../../../../packages/contracts/src/index.js';
import { isPackagePath } from './declarations.js';

// Stateless, read-only inspection of a plugin package directory: the manifest, its entry paths and
// the files they name. Shared by development packages (plugins/development.ts) and installed
// packages (plugins-host/packages.ts, remote.ts), so neither the registry nor the installer re-implements
// the validation. Nothing here imports a plugin entry or keeps module-level state.

export const MANIFEST_FILE = 'riffet-plugin.json';
const MAX_MANIFEST_BYTES = 256 * 1024;
const SERVER_ENTRY = /\.(?:[cm]?js|[cm]?ts)$/;

export interface DevelopmentFailure { id: string; vendor: string; name: string; reason: string }
export interface PackageManifest { root: string; manifest: PluginManifest; entries: { server?: string; web?: string } }

export function developmentDirectories(value = process.env.RIFFET_DEV_PLUGINS): string[] {
  return [...new Set((value ?? '').split(delimiter).map(item => item.trim()).filter(Boolean).map(item => resolve(item)))];
}

/** The real path of `relative` under `root` when it is a file there, following links only where they stay inside. */
export async function confined(root: string, relative: string): Promise<string | undefined> {
  const path = resolve(root, relative);
  if (!path.startsWith(root + sep)) return undefined;
  const file = await realpath(path).catch(() => undefined);
  if (!file || !file.startsWith(root + sep) || !(await stat(file).catch(() => undefined))?.isFile()) return undefined;
  return file;
}

/** `sha256-<hex>` of one file of a package, for a client that checks what it was served. */
export async function fileIntegrity(root: string, relative: string): Promise<string> {
  const file = await confined(root, relative);
  if (!file) throw new Error(`${relative} is not a file in the package`);
  return `sha256-${createHash('sha256').update(await readFile(file)).digest('hex')}`;
}

export function failure(directory: string, manifest: Record<string, unknown> | undefined, reason: string): DevelopmentFailure {
  const text = (value: unknown, fallback: string) => typeof value === 'string' && value ? value : fallback;
  const name = directory.split(sep).filter(Boolean).at(-1) ?? directory;
  return { id: text(manifest?.id, name), vendor: text(manifest?.vendor, ''), name: text(manifest?.name, name), reason };
}

/** Why a capability pack folder of the package cannot be installed into the 助理, if it cannot: it needs `.claude-plugin/plugin.json` with a usable `name`. */
export async function assistantPackProblem(root: string, path: unknown): Promise<string | undefined> {
  if (!isPackagePath(path) || !path.startsWith('assets/')) return 'contributes.assistantPack.path must be a folder under assets/';
  const file = await confined(root, `${path}/.claude-plugin/plugin.json`);
  if (!file) return `${path}/.claude-plugin/plugin.json is not a file in the package`;
  try {
    const name = (JSON.parse(await readFile(file, 'utf8')) as { name?: unknown }).name;
    return typeof name === 'string' && ASSISTANT_PACK_NAME.test(name) ? undefined : `${path}/.claude-plugin/plugin.json needs a "name" of lowercase letters, digits and hyphens (at most 40 characters)`;
  } catch { return `${path}/.claude-plugin/plugin.json is not valid JSON`; }
}

/** Reads and validates a package directory's `riffet-plugin.json` and its entry paths without running anything: what a development package and an installed one share. */
export async function readPackage(directory: string): Promise<PackageManifest | DevelopmentFailure> {
  let root: string;
  try { root = await realpath(directory); if (!(await stat(root)).isDirectory()) throw new Error('not a directory'); }
  catch { return failure(directory, undefined, 'the directory does not exist'); }
  let manifest: Record<string, unknown> | undefined;
  const file = await confined(root, MANIFEST_FILE);
  if (!file) return failure(root, undefined, `${MANIFEST_FILE} is missing`);
  try {
    const text = await readFile(file, 'utf8');
    if (text.length > MAX_MANIFEST_BYTES) throw new Error('too large');
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    manifest = parsed as Record<string, unknown>;
  } catch (error) { return failure(root, undefined, `${MANIFEST_FILE} is unreadable: ${error instanceof Error ? error.message : String(error)}`); }
  const fail = (reason: string) => failure(root, manifest, reason);

  for (const key of ['id', 'vendor', 'name'] as const) if (typeof manifest[key] !== 'string' || !manifest[key]) return fail(`${key} must be text`);
  if (manifest.defaultEnabled !== 'auto' && typeof manifest.defaultEnabled !== 'boolean') return fail('defaultEnabled must be auto, true or false');
  const { entries: declared, ...rest } = manifest;
  if (declared !== undefined && (!declared || typeof declared !== 'object' || Array.isArray(declared))) return fail('entries must be an object');
  const entries: PackageManifest['entries'] = {};
  for (const key of ['server', 'web'] as const) {
    const path = (declared as Record<string, unknown> | undefined)?.[key];
    if (path === undefined) continue;
    if (!isPackagePath(path)) return fail(`entries.${key} must be a path inside the package`);
    if (!await confined(root, path)) return fail(`entries.${key} is not a file inside the package`);
    if (key === 'server' && !SERVER_ENTRY.test(path)) return fail('entries.server must be a JavaScript or TypeScript module');
    entries[key] = path;
  }
  const pack = (rest as { contributes?: { assistantPack?: { path?: unknown } } }).contributes?.assistantPack;
  if (pack) { const problem = await assistantPackProblem(root, pack.path); if (problem) return fail(problem); }
  return { root, manifest: rest as unknown as PluginManifest, entries };
}
