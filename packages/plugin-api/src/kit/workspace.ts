import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';
import { canonicalPath, isWithinPath } from './paths.js';

/** The project's directory, resolved: absolute, existing, a directory. */
export async function projectDirectory(project: { cwd: string } | string): Promise<string> {
  const cwd = typeof project === 'string' ? project : project.cwd;
  if (!path.isAbsolute(cwd)) throw new AppError('INVALID_PROJECT_PATH', 'Project path must be absolute');
  let root: string;
  try {
    root = await realpath(cwd);
    if (!(await stat(root)).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new AppError('PROJECT_PATH_UNAVAILABLE', 'Project directory is unavailable', 404);
  }
  return root;
}

export function isWithin(root: string, target: string): boolean {
  return isWithinPath(root, target);
}

export function assertWithin(root: string, target: string, code = 'PATH_OUTSIDE_PROJECT'): void {
  if (!isWithin(root, target)) throw new AppError(code, 'Path must stay inside the project directory', 403);
}

/** Resolve an API-supplied path while checking both lexical traversal and symlinks (including dangling ones). */
export async function resolveScopedPath(root: string, input: string, allowRoot = false): Promise<string> {
  if (typeof input !== 'string' || input.includes('\0')) throw new AppError('INVALID_PATH', 'Path is invalid');
  if (!input && !allowRoot) throw new AppError('INVALID_PATH', 'Path is required');
  const resolvedRoot = path.resolve(root);
  const realRoot = await canonicalPath(resolvedRoot);
  const rawTarget = path.resolve(resolvedRoot, input || '.');
  const target = isWithin(resolvedRoot, rawTarget)
    ? rawTarget
    : isWithin(realRoot, rawTarget)
      ? path.resolve(resolvedRoot, path.relative(realRoot, rawTarget))
      : rawTarget;
  assertWithin(resolvedRoot, target, 'INVALID_PATH');

  let resolvedTarget: string;
  try {
    resolvedTarget = await canonicalPath(target, { strict: true });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('INVALID_PATH', 'Path cannot be accessed', 400);
  }
  assertWithin(realRoot, resolvedTarget);
  return target;
}
