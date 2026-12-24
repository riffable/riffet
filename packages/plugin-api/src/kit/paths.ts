import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { lstat, mkdir, readlink, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { AppError } from './errors.js';

const MAX_SYMLINK_HOPS = 40;

function isMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function symlinkLoopError(target: string): NodeJS.ErrnoException {
  const error = new Error(`ELOOP: too many symbolic links encountered, '${target}'`) as NodeJS.ErrnoException;
  error.code = 'ELOOP';
  return error;
}

export interface CanonicalPathOptions {
  /** Rethrow non-ENOENT/ENOTDIR errors (such as EACCES or ELOOP) instead of returning best-effort resolution. */
  strict?: boolean;
}

/**
 * Resolve `target` to its canonical physical path even when the leaf or trailing directories do not
 * exist yet. Follows existing ancestors via `realpath` and resolves dangling symlinks relative to
 * their canonical parent directory so containment and identity checks work uniformly across
 * symlinked `$HOME`, `/var -> /private/var`, and uncreated paths.
 */
export async function canonicalPath(target: string, options: CanonicalPathOptions = {}): Promise<string> {
  const strict = options.strict === true;
  let current = path.resolve(target);
  const tail: string[] = [];
  let hops = 0;

  while (true) {
    try {
      const resolved = await realpath(current);
      return tail.length ? path.join(resolved, ...tail.reverse()) : resolved;
    } catch (error) {
      if (!isMissingError(error)) {
        if (strict) throw error;
        return tail.length ? path.join(current, ...tail.reverse()) : current;
      }
    }

    // `realpath` failed with ENOENT/ENOTDIR, which also happens for a dangling symlink.
    // Check `lstat` so a dangling symlink pointing outside a root is resolved rather than hidden.
    let linkTarget: string | undefined;
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) linkTarget = await readlink(current);
    } catch (error) {
      if (!isMissingError(error)) {
        if (strict) throw error;
        return tail.length ? path.join(current, ...tail.reverse()) : current;
      }
    }

    if (linkTarget !== undefined) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        if (strict) throw symlinkLoopError(target);
        return tail.length ? path.join(current, ...tail.reverse()) : current;
      }
      const parent = path.dirname(current);
      const linkDir = await realpath(parent).catch(() => parent);
      current = path.resolve(linkDir, linkTarget);
      continue;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return tail.length ? path.join(current, ...tail.reverse()) : current;
    }
    tail.push(path.basename(current));
    current = parent;
  }
}

/** Synchronous counterpart of {@link canonicalPath}. */
export function canonicalPathSync(target: string, options: CanonicalPathOptions = {}): string {
  const strict = options.strict === true;
  let current = path.resolve(target);
  const tail: string[] = [];
  let hops = 0;

  while (true) {
    try {
      const resolved = realpathSync(current);
      return tail.length ? path.join(resolved, ...tail.reverse()) : resolved;
    } catch (error) {
      if (!isMissingError(error)) {
        if (strict) throw error;
        return tail.length ? path.join(current, ...tail.reverse()) : current;
      }
    }

    let linkTarget: string | undefined;
    try {
      const info = lstatSync(current);
      if (info.isSymbolicLink()) linkTarget = readlinkSync(current);
    } catch (error) {
      if (!isMissingError(error)) {
        if (strict) throw error;
        return tail.length ? path.join(current, ...tail.reverse()) : current;
      }
    }

    if (linkTarget !== undefined) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        if (strict) throw symlinkLoopError(target);
        return tail.length ? path.join(current, ...tail.reverse()) : current;
      }
      const parent = path.dirname(current);
      let linkDir = parent;
      try { linkDir = realpathSync(parent); } catch { /* fall back to lexical parent */ }
      current = path.resolve(linkDir, linkTarget);
      continue;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return tail.length ? path.join(current, ...tail.reverse()) : current;
    }
    tail.push(path.basename(current));
    current = parent;
  }
}

/** Lexical segment-boundary containment check (callers must ensure comparable spellings). */
export function isWithinPath(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

/** Allow the configured root to be a link, but never redirect a managed path underneath it. */
export function checkedMemberPath(root: string, target: string): string {
  const expected = path.join(canonicalPathSync(root, { strict: true }), path.relative(root, target));
  if (!isWithinPath(root, target) || canonicalPathSync(target, { strict: true }) !== expected) {
    throw new AppError('PATH_OUTSIDE_PROJECT', 'The member directory must stay inside its storage location', 403);
  }
  return expected;
}

/** Canonical containment check: resolves existing ancestors and symlinks on both sides. */
export async function isWithinCanonical(root: string, target: string): Promise<boolean> {
  const [realRoot, realTarget] = await Promise.all([canonicalPath(root), canonicalPath(target)]);
  return isWithinPath(realRoot, realTarget);
}

/** Synchronous counterpart of {@link isWithinCanonical}. */
export function isWithinCanonicalSync(root: string, target: string): boolean {
  return isWithinPath(canonicalPathSync(root), canonicalPathSync(target));
}

export async function assertWithinCanonical(root: string, target: string, code = 'PATH_OUTSIDE_PROJECT'): Promise<void> {
  if (!await isWithinCanonical(root, target)) {
    throw new AppError(code, 'Path must stay inside the project directory', 403);
  }
}

export async function samePath(a: string, b: string): Promise<boolean> {
  const [ca, cb] = await Promise.all([canonicalPath(a), canonicalPath(b)]);
  return ca === cb;
}

export function samePathSync(a: string, b: string): boolean {
  return canonicalPathSync(a) === canonicalPathSync(b);
}

/** Stable map/hash key for a filesystem path across logical and symlinked spellings. */
export function pathKey(target: string): string {
  return canonicalPathSync(target);
}

export interface SafeDirectoryOptions {
  /** Mode for newly created subdirectories (default `0o700`). */
  mode?: number;
  /** Create missing subdirectories under `trustedRoot` (default `true`). */
  create?: boolean;
  /** Create `trustedRoot` itself if missing before resolving it (default `true` when `create !== false`). */
  createRoot?: boolean;
  /** Custom error factory when a managed segment is a symlink, non-directory, or missing (when `create: false`). */
  onUnsafe?: (at: string, reason: 'symlink' | 'not-directory' | 'missing' | 'invalid-segment') => Error;
}

function defaultUnsafeError(at: string, reason: 'symlink' | 'not-directory' | 'missing' | 'invalid-segment'): Error {
  return new AppError('UNSAFE_DIRECTORY_PATH', `Directory path is unsafe (${reason}): ${at}`, 503);
}

/**
 * Verify (and optionally create) nested directory `segments` strictly *below* `trustedRoot`,
 * rejecting symlinks or non-directories inside the managed subtree while permitting OS/host-level
 * symlinks in `trustedRoot` itself (e.g. `/home/<user> -> /data00/home/<user>` or `/var -> /private/var`).
 */
export async function ensureSafeDirectoryBelow(
  trustedRoot: string,
  segments: readonly string[],
  options: SafeDirectoryOptions = {},
): Promise<string> {
  const create = options.create ?? true;
  const createRoot = options.createRoot ?? create;
  const mode = options.mode ?? 0o700;
  const unsafe = options.onUnsafe ?? defaultUnsafeError;

  const resolvedRoot = path.resolve(trustedRoot);
  if (createRoot) await mkdir(resolvedRoot, { recursive: true });
  let current: string;
  try {
    current = await realpath(resolvedRoot);
  } catch (error) {
    if (isMissingError(error)) throw unsafe(resolvedRoot, 'missing');
    throw error;
  }
  const rootInfo = await lstat(current);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw unsafe(current, rootInfo.isSymbolicLink() ? 'symlink' : 'not-directory');

  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\') || segment.includes('\0')) {
      throw unsafe(path.join(current, segment), 'invalid-segment');
    }
    const next = path.join(current, segment);
    let info;
    try {
      info = await lstat(next);
    } catch (error) {
      if (!isMissingError(error)) throw error;
      if (!create) throw unsafe(next, 'missing');
      try {
        await mkdir(next, { mode });
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw mkdirError;
      }
      info = await lstat(next);
    }
    if (info.isSymbolicLink()) throw unsafe(next, 'symlink');
    if (!info.isDirectory()) throw unsafe(next, 'not-directory');
    current = next;
  }
  return await realpath(current);
}

/**
 * Returns `true` if `target` escapes `trustedRoot` or any path component strictly *below*
 * `trustedRoot` (up to and including `target`) is a symlink. OS/host symlinks in `trustedRoot`
 * itself are resolved first and allowed.
 */
export async function hasSymlinkBelow(trustedRoot: string, target: string): Promise<boolean> {
  const resolvedRoot = path.resolve(trustedRoot);
  const realRoot = await canonicalPath(resolvedRoot);
  const resolvedTarget = path.resolve(target);

  let rel: string;
  if (isWithinPath(realRoot, resolvedTarget)) rel = path.relative(realRoot, resolvedTarget);
  else if (isWithinPath(resolvedRoot, resolvedTarget)) rel = path.relative(resolvedRoot, resolvedTarget);
  else return true;

  let current = realRoot;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) return true;
    } catch (error) {
      if (isMissingError(error)) return false;
      throw error;
    }
  }
  return false;
}

/** Canonical home directory path, resolving symlinked `$HOME` (e.g. `/home/<user> -> /data00/home/<user>`). */
export function canonicalHome(home = homedir()): string {
  return canonicalPathSync(home);
}

/**
 * Distinct normalized spellings of the user's home directory (raw and canonical), ordered longest
 * first so a longer physical path (`/data00/home/<user>`) is always matched before a shorter
 * logical suffix (`/home/<user>`).
 */
export function homeSpellings(home = homedir()): string[] {
  const raw = path.resolve(home);
  const real = canonicalPathSync(raw);
  const unique = raw === real ? [raw] : [raw, real];
  return unique.sort((a, b) => b.length - a.length);
}

/**
 * Replace a leading home directory path (either raw `homedir()` or its `realpath`) with `~`,
 * respecting path-separator boundaries so `/Users/alice2` is never turned into `~2`. // privacy: allow illustrative placeholder home path
 */
export function abbreviateHomePath(target: string, home = homedir()): string {
  for (const spelling of homeSpellings(home)) {
    if (!spelling || spelling === path.sep) continue;
    if (target === spelling) return '~';
    if (target.startsWith(`${spelling}${path.sep}`) || (path.sep !== '/' && target.startsWith(`${spelling}/`))) {
      return `~${target.slice(spelling.length)}`;
    }
  }
  return target;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Shorten occurrences of the user's home directory (raw or canonical) inside free-form diagnostic
 * text, honoring left and right path-token boundaries so `/data00/home/<user>/x` becomes `~/x`
 * instead of `/data00~/x`.
 */
export function abbreviateHomeInText(text: string, home = homedir()): string {
  let result = text;
  for (const spelling of homeSpellings(home)) {
    if (!spelling || spelling === path.sep) continue;
    // Match only when preceded by start-of-string or a delimiter (never mid-path like `/data00` + `/home/u`) // privacy: allow illustrative placeholder home path
    // and followed by a path separator, end-of-string, or delimiter (never `/home/u2`). // privacy: allow illustrative placeholder home path
    const pattern = new RegExp(`(^|[\\s"'(\\[{=:,;])${escapeRegExp(spelling)}(?=$|[\\\\/\\s"')\\]},;:])`, 'g');
    result = result.replace(pattern, '$1~');
  }
  return result;
}
