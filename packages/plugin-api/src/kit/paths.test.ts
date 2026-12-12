import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  abbreviateHomeInText,
  abbreviateHomePath,
  assertWithinCanonical,
  canonicalPath,
  canonicalPathSync,
  ensureSafeDirectoryBelow,
  hasSymlinkBelow,
  homeSpellings,
  isWithinCanonical,
  isWithinCanonicalSync,
  samePath,
  samePathSync,
} from './paths.js';
import { resolveScopedPath } from './workspace.js';

let scratch: string;
let physicalHome: string;
let logicalHome: string;

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(path.join(tmpdir(), 'riffet-paths-')));
  // Mirror Linux devbox layout: `/home/<user>` -> `/data00/home/<user>`.
  physicalHome = path.join(scratch, 'data00', 'home', 'alice');
  await mkdir(physicalHome, { recursive: true });
  await mkdir(path.join(scratch, 'home'), { recursive: true });
  logicalHome = path.join(scratch, 'home', 'alice');
  await symlink(physicalHome, logicalHome, 'dir');
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe('canonicalPath / canonicalPathSync', () => {
  it('resolves existing and uncreated paths through a symlinked home directory', async () => {
    const existing = path.join(physicalHome, 'existing.txt');
    await writeFile(existing, 'ok');
    expect(await canonicalPath(path.join(logicalHome, 'existing.txt'))).toBe(existing);
    expect(canonicalPathSync(path.join(logicalHome, 'existing.txt'))).toBe(existing);

    const missing = path.join(logicalHome, '.ssh', 'authorized_keys');
    const expected = path.join(physicalHome, '.ssh', 'authorized_keys');
    expect(await canonicalPath(missing)).toBe(expected);
    expect(canonicalPathSync(missing)).toBe(expected);
  });

  it('follows dangling symlinks relative to their canonical parent directory', async () => {
    const project = path.join(physicalHome, 'project');
    const outside = path.join(scratch, 'outside');
    await mkdir(project, { recursive: true });
    await symlink(path.join(outside, 'missing-dir'), path.join(project, 'dangling'), 'dir');
    await symlink('../outside-rel/new.txt', path.join(project, 'rel-dangling'), 'file');

    expect(await canonicalPath(path.join(logicalHome, 'project', 'dangling', 'child.txt'))).toBe(path.join(outside, 'missing-dir', 'child.txt'));
    expect(canonicalPathSync(path.join(logicalHome, 'project', 'dangling', 'child.txt'))).toBe(path.join(outside, 'missing-dir', 'child.txt'));
    expect(await canonicalPath(path.join(logicalHome, 'project', 'rel-dangling'))).toBe(path.join(physicalHome, 'outside-rel', 'new.txt'));
    expect(canonicalPathSync(path.join(logicalHome, 'project', 'rel-dangling'))).toBe(path.join(physicalHome, 'outside-rel', 'new.txt'));
  });

  it('throws on symlink loops in strict mode and degrades safely in non-strict mode', async () => {
    const a = path.join(physicalHome, 'loop-a');
    const b = path.join(physicalHome, 'loop-b');
    await symlink(b, a, 'file');
    await symlink(a, b, 'file');

    await expect(canonicalPath(a, { strict: true })).rejects.toThrow();
    expect(() => canonicalPathSync(a, { strict: true })).toThrow();
    expect(await canonicalPath(a)).toBe(a);
    expect(canonicalPathSync(a)).toBe(a);
  });
});

describe('isWithinCanonical / samePath', () => {
  it('treats logical and physical spellings as equivalent for existing and uncreated paths', async () => {
    const logicalFile = path.join(logicalHome, '.npmrc');
    const physicalFile = path.join(physicalHome, '.npmrc');
    expect(await samePath(logicalFile, physicalFile)).toBe(true);
    expect(samePathSync(logicalFile, physicalFile)).toBe(true);
    expect(await isWithinCanonical(logicalHome, path.join(physicalHome, '.ssh', 'id_rsa'))).toBe(true);
    expect(isWithinCanonicalSync(physicalHome, path.join(logicalHome, '.ssh', 'id_rsa'))).toBe(true);
    await expect(assertWithinCanonical(logicalHome, path.join(scratch, 'other', 'x'))).rejects.toMatchObject({ code: 'PATH_OUTSIDE_PROJECT' });
  });
});

describe('ensureSafeDirectoryBelow & hasSymlinkBelow', () => {
  it('allows host symlinks in trustedRoot while rejecting symlinks inside managed segments', async () => {
    const cacheRoot = path.join(logicalHome, '.cache');
    const safeDir = await ensureSafeDirectoryBelow(cacheRoot, ['riffet', 'queries', 'abc123']);
    expect(safeDir).toBe(path.join(physicalHome, '.cache', 'riffet', 'queries', 'abc123'));
    expect(await hasSymlinkBelow(cacheRoot, safeDir)).toBe(false);

    const elsewhere = path.join(scratch, 'elsewhere');
    await mkdir(elsewhere);
    await rm(safeDir, { recursive: true });
    await symlink(elsewhere, safeDir, 'dir');

    await expect(ensureSafeDirectoryBelow(cacheRoot, ['riffet', 'queries', 'abc123'])).rejects.toMatchObject({ code: 'UNSAFE_DIRECTORY_PATH' });
    expect(await hasSymlinkBelow(cacheRoot, path.join(cacheRoot, 'riffet', 'queries', 'abc123', 'file.txt'))).toBe(true);
  });

  it('rejects traversal segments', async () => {
    const cacheRoot = path.join(logicalHome, '.cache');
    await expect(ensureSafeDirectoryBelow(cacheRoot, ['riffet', '..', 'escape'])).rejects.toMatchObject({ code: 'UNSAFE_DIRECTORY_PATH' });
  });
});

describe('home abbreviation helpers', () => {
  it('orders canonical spelling before shorter logical spelling and respects path boundaries', () => {
    const spellings = homeSpellings(logicalHome);
    expect(spellings).toEqual([physicalHome, logicalHome]);

    expect(abbreviateHomePath(physicalHome, logicalHome)).toBe('~');
    expect(abbreviateHomePath(logicalHome, logicalHome)).toBe('~');
    expect(abbreviateHomePath(path.join(physicalHome, 'workspace', 'riffet'), logicalHome)).toBe(path.join('~', 'workspace', 'riffet'));
    expect(abbreviateHomePath(`${physicalHome}2/file`, logicalHome)).toBe(`${physicalHome}2/file`);
    expect(abbreviateHomePath(`${logicalHome}2/file`, logicalHome)).toBe(`${logicalHome}2/file`);

    const line = `server at ${physicalHome}/workspace/riffet and ${logicalHome}/.codex (not ${logicalHome}2 or /other${logicalHome}/x)`;
    expect(abbreviateHomeInText(line, logicalHome)).toBe(`server at ~/workspace/riffet and ~/.codex (not ${logicalHome}2 or /other${logicalHome}/x)`);
  });
});

describe('resolveScopedPath (hardened)', () => {
  it('accepts non-canonical symlinked roots and blocks dangling symlinks escaping the root', async () => {
    const projectReal = path.join(physicalHome, 'repo');
    const projectLogical = path.join(logicalHome, 'repo');
    await mkdir(path.join(projectReal, 'src'), { recursive: true });
    await writeFile(path.join(projectReal, 'src', 'index.ts'), 'export {};\n');

    expect(await resolveScopedPath(projectLogical, 'src/index.ts')).toBe(path.join(projectLogical, 'src', 'index.ts'));
    expect(await resolveScopedPath(projectLogical, path.join(projectReal, 'src', 'index.ts'))).toBe(path.join(projectLogical, 'src', 'index.ts'));
    expect(await resolveScopedPath(projectLogical, 'src/future.ts')).toBe(path.join(projectLogical, 'src', 'future.ts'));

    const outside = path.join(scratch, 'outside-dir');
    await symlink(path.join(outside, 'nonexistent.txt'), path.join(projectReal, 'dangling-escape'), 'file');
    await symlink(outside, path.join(projectReal, 'dangling-dir-escape'), 'dir');

    await expect(resolveScopedPath(projectLogical, 'dangling-escape')).rejects.toMatchObject({ code: 'PATH_OUTSIDE_PROJECT' });
    await expect(resolveScopedPath(projectLogical, 'dangling-dir-escape/secret.txt')).rejects.toMatchObject({ code: 'PATH_OUTSIDE_PROJECT' });
  });
});
