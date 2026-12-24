import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { open, readdir, stat, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { NativeSlashItem } from '@riffet/contracts';
import { canonicalPathSync, checkedMemberPath, isWithinPath } from './paths.js';
import { AppError } from './errors.js';

/**
 * A member installs one skill per folder. A folder may point to a shared checkout. Only that
 * skill is selected, never its parent or siblings. Do not follow a manifest into private data.
 * Keep the configured name for the command even when the checkout has a different basename.
 */
export function memberSkillDirectories(skillsDir: string, publicStateRoot?: string): Array<{ name: string; path: string }> {
  const state = publicStateRoot && canonicalPathSync(publicStateRoot, { strict: true });
  const root = publicStateRoot ? checkedMemberPath(publicStateRoot, skillsDir) : canonicalPathSync(skillsDir, { strict: true });
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  const skills: Array<{ name: string; path: string }> = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
    try {
      const path = realpathSync(join(root, entry.name));
      if (isWithinPath(path, root) || (state && isWithinPath(state, path) && !isWithinPath(root, path))) continue;
      const manifest = lstatSync(join(path, 'SKILL.md'));
      if (!manifest.isFile() || (state && manifest.nlink !== 1)) continue;
      skills.push({ name: entry.name, path });
    } catch { /* A missing or broken skill must not hide the other skills. */ }
  }
  return skills;
}

const SECRET_FILE_PATTERN = /^(?:.*\.(?:pem|key|p12|pfx)|credentials\.json|secrets?\.json)$/i;
export const MAX_SKILL_FILE_BYTES = 1024 * 1024;
const MAX_DEPTH = 4;
const MAX_FILES_PER_ROOT = 200;
const MAX_HEADER_BYTES = 16 * 1024;

/**
 * Packs may group skills in subfolders. Stop at the first manifest in each branch so examples
 * and nested checkouts never become extra skills. Only member-owned top-level aliases may link out.
 */
export function packSkillDirectories(plugins: readonly string[]): Array<{ name: string; path: string }> {
  const skills: Array<{ name: string; path: string }> = [];
  function visit(dir: string, depth: number): void {
    if (depth > MAX_DEPTH || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    const file = lstatSync(join(dir, 'SKILL.md'), { throwIfNoEntry: false });
    if (file) {
      if (file.isFile() && file.nlink === 1) skills.push({ name: basename(dir), path: realpathSync(dir) });
      return;
    }
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) visit(join(dir, entry.name), depth + 1);
    }
  }
  for (const plugin of plugins) visit(join(plugin, 'skills'), 0);
  return skills;
}

/** Make a real directory even when a previous launch used a symlink here. */
function ensureOutputDirectory(path: string): void {
  const old = lstatSync(path, { throwIfNoEntry: false });
  if (old?.isDirectory()) return;
  if (old) rmSync(path, { force: true });
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

/** Cursor and Antigravity discover regular files. A relaunch may share these files with an active chat. */
function syncSkillTree(source: string, dest: string, depth: number): void {
  ensureOutputDirectory(dest);
  const stale = new Set(readdirSync(dest));
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SECRET_FILE_PATTERN.test(entry.name)) continue;
    const from = join(source, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory() && depth < MAX_DEPTH) {
      syncSkillTree(from, to, depth + 1);
    } else if (entry.isFile()) {
      const info = lstatSync(from);
      if (!info.isFile() || info.size > MAX_SKILL_FILE_BYTES || info.nlink !== 1) continue;
      const old = lstatSync(to, { throwIfNoEntry: false });
      const bytes = readFileSync(from);
      const mode = info.mode & 0o100 ? 0o700 : 0o600;
      if (!old?.isFile() || old.nlink !== 1 || (old.mode & 0o777) !== mode || old.size !== info.size || !readFileSync(to).equals(bytes)) {
        if (old?.isDirectory()) rmSync(to, { recursive: true, force: true });
        const temp = join(dest, '.' + randomUUID());
        try {
          writeFileSync(temp, bytes, { mode, flag: 'wx' });
          renameSync(temp, to);
        } finally { rmSync(temp, { force: true }); }
      }
    } else continue;
    stale.delete(entry.name);
  }
  for (const name of stale) rmSync(join(dest, name), { recursive: true, force: true });
}

/** Mirror only into a dedicated generated skills directory. Never recurse through nested links. */
export function syncSkillDirectories(targetRoot: string, dirs: readonly { name: string; path: string }[]): void {
  const root = canonicalPathSync(targetRoot, { strict: true });
  for (const { name, path } of dirs) {
    if (!name || name.startsWith('.') || basename(name) !== name || isWithinPath(root, path) || isWithinPath(path, root)) {
      throw new AppError('PATH_OUTSIDE_PROJECT', 'Invalid member skill destination', 403);
    }
  }
  ensureOutputDirectory(targetRoot);
  const stale = new Set(readdirSync(targetRoot));
  for (const { name, path } of dirs) {
    syncSkillTree(path, join(targetRoot, name), 0);
    stale.delete(name);
  }
  for (const name of stale) rmSync(join(targetRoot, name), { recursive: true, force: true });
}

/**
 * The YAML front matter's scalar keys. Only the flat `key: value` lines skills use are read; a
 * folded value (`>` / `|`) takes its indented continuation lines, which is how long descriptions
 * are usually written.
 */
export function frontMatter(source: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source);
  if (!match) return {};
  const values: Record<string, string> = {};
  const lines = match[1]!.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const pair = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[index]!);
    if (!pair) continue;
    let value = pair[2]!.trim();
    if (value === '>' || value === '|' || value === '>-' || value === '|-') {
      const continued: string[] = [];
      while (index + 1 < lines.length && /^\s+\S/.test(lines[index + 1]!)) continued.push(lines[++index]!.trim());
      value = continued.join(value.startsWith('|') ? '\n' : ' ');
    }
    values[pair[1]!] = value.replace(/^(['"])([\s\S]*)\1$/, '$2');
  }
  return values;
}

/** The first `MAX_HEADER_BYTES` of a regular file; the front matter is all that is needed. */
async function readHeader(file: string): Promise<string | undefined> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(file, 'r');
    if (!(await handle.stat()).isFile()) return undefined;
    const buffer = Buffer.alloc(MAX_HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MAX_HEADER_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch { return undefined; }
  finally { await handle?.close().catch(() => undefined); }
}

async function findFiles(root: string, matches: (name: string) => boolean, maxDepth = MAX_DEPTH): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || found.length >= MAX_FILES_PER_ROOT) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((left, right) => left.name.localeCompare(right.name, 'en'));
    for (const entry of entries) {
      if (found.length >= MAX_FILES_PER_ROOT || entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      // Skill directories are commonly symlinked in from a shared checkout.
      const isDirectory = entry.isDirectory() || (entry.isSymbolicLink() && await stat(full).then(info => info.isDirectory(), () => false));
      if (isDirectory) await walk(full, depth + 1);
      else if (matches(entry.name)) found.push(full);
    }
  };
  await walk(root, 0);
  return found;
}

/**
 * `SKILL.md` skills under each root, in root order, one per name: the first root that defines a
 * name wins, so callers list project roots before user roots. A skill without a front-matter name
 * is named after its directory. `user-invocable: false` hides it from the menu.
 */
export async function scanSkillRoots(roots: string[]): Promise<NativeSlashItem[]> {
  const dirs = [];
  for (const root of roots) {
    for (const file of await findFiles(root, name => name === 'SKILL.md')) {
      dirs.push({ name: basename(dirname(file)), path: dirname(file) });
    }
  }
  return scanSkillDirectories(dirs);
}

/** Read only selected manifests. Keep a linked folder's configured name when no name is declared. */
export async function scanSkillDirectories(dirs: readonly { name: string; path: string }[]): Promise<NativeSlashItem[]> {
  const items: NativeSlashItem[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const file = join(dir.path, 'SKILL.md');
    const header = await readHeader(file);
    if (header === undefined) continue;
    const meta = frontMatter(header);
    const name = (meta.name || dir.name).trim();
    if (!name || seen.has(name) || meta['user-invocable'] === 'false') continue;
    seen.add(name);
    items.push({ name, kind: 'skill', path: file, ...(meta.description ? { description: meta.description } : {}) });
  }
  return items;
}

/** Markdown custom commands directly in each root, named by their file name; first root wins. */
export async function scanCommandRoots(roots: string[]): Promise<NativeSlashItem[]> {
  const items: NativeSlashItem[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    for (const file of await findFiles(root, name => /\.md$/i.test(name), 0)) {
      const name = basename(file).replace(/\.md$/i, '');
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const header = await readHeader(file);
      const meta = header === undefined ? {} : frontMatter(header);
      const hint = meta['argument-hint'];
      items.push({ name, kind: 'command', path: file, ...(meta.description ? { description: meta.description } : {}), ...(hint ? { hint } : {}) });
    }
  }
  return items;
}
