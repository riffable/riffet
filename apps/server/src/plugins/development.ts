import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { extname, join, posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Plugin } from '@riffet/plugin-api';
import { PLUGIN_PACKAGE_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { confined, readPackage, type DevelopmentFailure, type PackageManifest } from '../plugins-host/package-inspect.js';

// Stateless package inspection (manifest, paths, integrity) lives in plugins-host/package-inspect.ts and is
// re-exported here so existing `plugins/development.js` importers keep working. This module owns the stateful
// development runtime: the module-level import pin and the loader that imports plugin entry code.
export {
  MANIFEST_FILE, confined, fileIntegrity, failure, assistantPackProblem, developmentDirectories, readPackage,
} from '../plugins-host/package-inspect.js';
export type { PackageManifest, DevelopmentFailure } from '../plugins-host/package-inspect.js';

// Trusted local development packages (docs/PLUGIN_ARCHITECTURE.md): a directory named in
// `RIFFET_DEV_PLUGINS` holding `riffet-plugin.json`. The server imports its entry as application
// code when the plugin is first detected or activated, so listing a directory is the same trust decision as installing it.

// Node retains ESM modules after uninstall. Refuse replacing an imported version's bytes in the
// same process: query strings alone cannot invalidate that entry's relative module imports.
// perf-rules: allow one version pin per imported plugin package root; keys are the installed development plugins and the pin must outlive the process because Node keeps ESM modules
const importedPackages = new Map<string, string>();

/** What `GET /api/integrations/:id/files/*` may serve. */
const FILE_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
};

export interface DevelopmentPackage { plugin: Plugin; root: string; entries: { server?: string; web?: string } }

/**
 * Validates the package without running it. Its server entry is imported the first time something needs it, which is
 * detection or an activation, so a package that is off, or only listed, never runs (design §3). A package without an entry only declares.
 */
export async function loadDevelopmentPackage(directory: string, options: { cacheDir?: string } = {}): Promise<DevelopmentPackage | DevelopmentFailure> {
  const read = await readPackage(directory);
  if ('reason' in read) return read;
  const { root, manifest, entries } = read;
  return { plugin: packagePlugin(root, manifest, entries, undefined, options.cacheDir), root, entries };
}

/** Fresh content paths invalidate entry and transitive ESM imports after a rebuild. */
async function developmentSnapshot(root: string, cache: string, id: string): Promise<string> {
  const files: Array<{ path: string; bytes: Buffer; mode: number }> = [];
  let size = 0;
  const visit = async (relative: string): Promise<void> => {
    for (const name of (await readdir(resolve(root, relative))).sort()) {
      if (['node_modules', '.git', '.riffet', '.cache'].includes(name) || /\.(?:tgz|zip|tar(?:\.gz)?)$/.test(name)) continue;
      const path = relative ? `${relative}/${name}` : name;
      const info = await lstat(resolve(root, path));
      if (info.isDirectory()) await visit(path);
      else if (info.isFile()) {
        if (files.length >= 4000 || (size += info.size) > PLUGIN_PACKAGE_BUDGET.unpackedBytes) throw new Error('the development package is too large to reload');
        files.push({ path, bytes: await readFile(resolve(root, path)), mode: info.mode & 0o777 });
      } else if (!info.isSymbolicLink()) throw new Error(`development reload cannot snapshot ${path}: only regular files are supported`);
    }
  };
  await visit('');
  const hash = createHash('sha256');
  for (const file of files) hash.update(file.path).update('\0').update(String(file.mode)).update('\0').update(file.bytes);
  const parent = resolve(cache, id);
  const destination = resolve(parent, hash.digest('hex'));
  if (!(await stat(destination).catch(() => undefined))?.isDirectory()) {
    const temporary = `${destination}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    await mkdir(temporary, { recursive: true, mode: 0o700 });
    try {
      for (const file of files) {
        const target = resolve(temporary, file.path);
        await mkdir(resolve(target, '..'), { recursive: true });
        await writeFile(target, file.bytes, { mode: file.mode });
        await chmod(target, file.mode);
      }
      const modules = resolve(root, 'node_modules');
      if ((await stat(modules).catch(() => undefined))?.isDirectory()) await symlink(modules, resolve(temporary, 'node_modules'), 'junction');
      await rename(temporary, destination);
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }
  const previous = await Promise.all((await readdir(parent, { withFileTypes: true })).filter(entry => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name) && resolve(parent, entry.name) !== destination).map(async entry => ({ path: resolve(parent, entry.name), modified: (await stat(resolve(parent, entry.name))).mtimeMs })));
  for (const old of previous.sort((a, b) => b.modified - a.modified).slice(2)) await rm(old.path, { recursive: true, force: true });
  return destination;
}

/** Application code loaded only after the host has established trust in this directory/version. */
export function packagePlugin(root: string, manifest: PackageManifest['manifest'], entries: PackageManifest['entries'], integrity?: string, cacheDir?: string): Plugin {
  const plugin = { manifest, activate: () => ({}) } as Plugin;
  if (entries.server) {
    const file = resolve(root, entries.server);
    let loaded: Promise<Partial<Plugin>> | undefined;
    const entry = (): Promise<Partial<Plugin>> => loaded ??= (async () => {
      try {
        if (integrity) {
          const previous = importedPackages.get(root);
          if (previous && previous !== integrity) throw new Error('this package version was already imported with different content; use a new version or restart Riffet');
          importedPackages.set(root, integrity);
        }
        const freshRoot = cacheDir ? await developmentSnapshot(root, cacheDir, manifest.id) : undefined;
        process.setSourceMapsEnabled(true);
        const exported = ((await import(pathToFileURL(freshRoot ? resolve(freshRoot, entries.server!) : file).href)) as { default?: unknown }).default as Partial<Plugin> | undefined;
        if (!exported || typeof exported.activate !== 'function' || (exported.detect !== undefined && typeof exported.detect !== 'function')) throw new Error('the server entry must export default { detect?, activate }');
        // The manifest file is the one the registry validated; an entry that carries its own may only agree with it.
        if (exported.manifest && exported.manifest.id !== manifest.id) throw new Error('the server entry names a different id than the manifest');
        return exported;
      } catch (error) {
        loaded = undefined;
        throw new Error(error instanceof Error && error.message.startsWith('the server entry') ? error.message : `the server entry failed to load: ${error instanceof Error ? error.message : String(error)}`);
      }
    })();
    plugin.detect = async host => { const exported = await entry(); return exported.detect ? exported.detect.call(exported, host) : false; };
    plugin.activate = async (host, scope) => { const exported = await entry(); return exported.activate!.call(exported, host, scope); };
  }
  return plugin;
}

/** Directories of a package that hold what a client may be given besides what the manifest names. */
const STATIC_DIRECTORIES = ['assets/', 'web/'];

/**
 * A file of a development or installed package that a client may fetch, when it stays inside `root` and is of a type that may be
 * served: the web entry (a script bundled to run on its own, whatever its extension), the files the declarations name, and what
 * sits under `assets/` or `web/`. Server code never leaves: not the server entry, not anything else outside those places.
 */
export async function developmentFile(root: string, path: string, allow: { web?: string; server?: string; declared?: readonly string[] } = {}): Promise<{ file: string; type: string } | undefined> {
  if (path.includes('\0') || path.split('/').some(part => part === '..')) return undefined;
  const relative = posix.normalize(path);
  if (allow.server !== undefined && relative === posix.normalize(allow.server)) return undefined;
  const web = allow.web !== undefined && relative === posix.normalize(allow.web);
  if (!web && !allow.declared?.includes(relative) && !STATIC_DIRECTORIES.some(directory => relative.startsWith(directory))) return undefined;
  const type = FILE_TYPES[web && /\.m?js$/i.test(relative) ? '.js' : extname(relative).toLowerCase()];
  if (!type) return undefined;
  const file = await confined(root, join('.', relative));
  return file ? { file, type } : undefined;
}
