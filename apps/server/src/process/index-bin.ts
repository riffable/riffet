import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as versionModule from '../version.js';

export type IndexBinaryOrigin = 'env' | 'bundled' | 'prebuilt' | 'source' | 'local-build';

function isExecutableFile(candidate: string | undefined): candidate is string {
  if (!candidate || !existsSync(candidate)) return false;
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function packageRoots(): string[] {
  const roots: string[] = [];
  if (versionModule.SOURCE_ROOT) roots.push(versionModule.SOURCE_ROOT);
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const rel of ['..', '../..', '../../../..']) {
      const candidate = resolve(here, rel);
      if (!roots.includes(candidate)) roots.push(candidate);
    }
  } catch { /* ignore */ }
  return roots;
}

export function readStagedMeta(binPath: string): { origin?: string; sourceHash?: string } | undefined {
  try {
    return JSON.parse(readFileSync(`${binPath}.meta.json`, 'utf8')) as { origin?: string; sourceHash?: string };
  } catch {
    return undefined;
  }
}

export function resolveIndexBinary(env: NodeJS.ProcessEnv = process.env): { path: string; origin: IndexBinaryOrigin } | undefined {
  const fromEnv = env.RIFFET_INDEX?.trim();
  if (fromEnv) return isExecutableFile(fromEnv) ? { path: fromEnv, origin: 'env' } : undefined;
  const bundled = env.RIFFET_BUNDLED_INDEX?.trim() || (versionModule as { BUNDLED_INDEX?: string }).BUNDLED_INDEX?.trim();
  if (bundled && isExecutableFile(bundled)) return { path: bundled, origin: 'bundled' };

  const platformName = `riffet-index-${process.platform}-${process.arch}`;
  for (const root of packageRoots()) {
    for (const candidate of [join(root, 'bin', 'index', platformName), join(root, 'bin', platformName), join(root, 'bin', 'riffet-index')]) {
      if (!isExecutableFile(candidate)) continue;
      const meta = readStagedMeta(candidate);
      const origin: IndexBinaryOrigin = meta?.origin === 'source'
        ? 'source'
        : meta?.origin === 'prebuilt'
          ? 'prebuilt'
          : 'bundled';
      return { path: candidate, origin };
    }
  }
  for (const root of packageRoots()) {
    const local = join(root, 'crates', 'riffet-index', 'target', 'release', 'riffet-index');
    if (isExecutableFile(local)) return { path: local, origin: 'local-build' };
  }
  return undefined;
}

export function indexExecutable(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return resolveIndexBinary(env)?.path;
}

export function preferredIndexBackend(env: NodeJS.ProcessEnv = process.env): 'native' | 'legacy' {
  const override = env.RIFFET_INDEX_BACKEND?.trim().toLowerCase();
  if (override === 'legacy') return 'legacy';
  if (override === 'native') return 'native';
  return indexExecutable(env) ? 'native' : 'legacy';
}
