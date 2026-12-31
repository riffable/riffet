import { constants as fsConstants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Project } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import type { Candidates, FileIndex } from './file-index.js';
import type { WorkspaceIndexEngine } from './index-engine.js';
import { isWithin, projectRoot, resolveReadablePath, toProjectRelative, type ReadOptions } from './scope.js';

export const MAX_RESOLVE_PREVIEWABLE_PATHS = 128;

export interface ReadablePathContext {
  nativeIndex: WorkspaceIndexEngine;
  fileIndex: FileIndex;
  listingCache?: Map<string, Promise<Candidates | undefined>>;
}

/**
 * The file a read names. Agents name a file they handled by its name or the end of its path
 * (`TranscriptCell.swift`), often after reaching it through a shell the conversation records no
 * path for; a project path that does not exist then means the project's only listed file ending
 * with it. None or several such files leave it missing.
 */
export async function resolveReadableFilePath(
  ctx: ReadablePathContext,
  root: string,
  filePath: string,
  options: ReadOptions,
): Promise<string> {
  const target = await resolveReadablePath(root, filePath, options);
  if (await stat(target).then(() => true, () => false)) return target;
  const mention = filePath.replace(/^\.\//, '');
  if (!mention || path.isAbsolute(mention) || mention.startsWith('~') || mention.split('/').includes('..')) return target;
  const nativeMatch = await ctx.nativeIndex.resolveSuffix(root, mention);
  if (nativeMatch !== null) {
    return nativeMatch === undefined ? target : resolveReadablePath(root, nativeMatch, { ...options, allowOutside: false });
  }
  let listingPromise = ctx.listingCache?.get(root);
  if (!listingPromise) {
    listingPromise = ctx.fileIndex.paths(root);
    ctx.listingCache?.set(root, listingPromise);
  }
  const listing = await listingPromise;
  if (!listing) return target;
  let named: string | undefined;
  for (let index = 0; index < listing.dirStart; index++) {
    const file = listing.paths[index]!;
    if (file !== mention && !file.endsWith(`/${mention}`)) continue;
    if (named !== undefined) return target;
    named = file;
  }
  return named === undefined ? target : resolveReadablePath(root, named, { ...options, allowOutside: false });
}

/**
 * Resolves a batch of candidate file mentions against the same scoping, worktree, suffix-lookup
 * and readability rules used by `WorkspaceService.preview`. Returns each input mapped to its
 * canonical preview path, or `null` when it does not resolve to an existing readable regular file.
 */
export async function resolvePreviewablePaths(
  ctx: ReadablePathContext,
  project: Project,
  paths: readonly unknown[],
  options: ReadOptions,
  worktreeFile: (origin: Project, candidate: string, allowRoot: boolean) => Promise<{ project: Project; path: string }>,
): Promise<Record<string, string | null>> {
  if (paths.length > MAX_RESOLVE_PREVIEWABLE_PATHS) {
    throw new AppError('INVALID_INPUT', `At most ${MAX_RESOLVE_PREVIEWABLE_PATHS} paths may be resolved at once`);
  }
  const listingCache = new Map<string, Promise<Candidates | undefined>>();
  const batchCtx: ReadablePathContext = { ...ctx, listingCache };
  const rootCache = new Map<string, Promise<string>>();
  const rootOf = (targetProject: Project): Promise<string> => {
    let cached = rootCache.get(targetProject.id);
    if (!cached) {
      cached = projectRoot(targetProject);
      rootCache.set(targetProject.id, cached);
    }
    return cached;
  };
  await rootOf(project);

  const unique: string[] = [];
  const seen = new Set<string>();
  const resolved: Record<string, string | null> = {};
  for (const raw of paths) {
    if (typeof raw !== 'string' || !raw || raw.length > 8192 || raw.includes('\0')) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    unique.push(raw);
  }

  await Promise.all(unique.map(async (candidate) => {
    try {
      const file = await worktreeFile(project, candidate, false);
      const root = await rootOf(file.project);
      const target = await resolveReadableFilePath(batchCtx, root, file.path, options);
      const info = await stat(target);
      if (!info.isFile()) {
        resolved[candidate] = null;
        return;
      }
      await access(target, fsConstants.R_OK);
      const relativeOrAbsolute = isWithin(root, target) ? toProjectRelative(root, target) : target;
      resolved[candidate] = file.project.id === project.id ? relativeOrAbsolute : file.path;
    } catch {
      resolved[candidate] = null;
    }
  }));

  return resolved;
}
