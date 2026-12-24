import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { TEAM_BUDGET, type Project } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { atomicWritePrivateFile, readPrivateSettingsFile } from '../settings/private-file.js';
import type { Store } from '../store.js';
import { commitAssistantHome } from './home.js';

export const digest = (text: string) => createHash('sha256').update(text).digest('hex');
export const stale = () => new AppError('CONFIG_CONFLICT', 'Memory changed. Read the current version before saving.', 409);
export const missing = () => new AppError('MEMORY_NOT_FOUND', 'No such memory', 404);
export const invalid = (message: string) => new AppError('INVALID_ARGUMENT', message);
export const indexName = 'MEMORY.md';
export const topicKey = (name: string, projectId?: string) => JSON.stringify([projectId ?? '', name]);

export function checkName(name: unknown): asserts name is string {
  if (
    typeof name !== 'string' ||
    !name.endsWith('.md') ||
    name.startsWith('.') ||
    name.toLowerCase() === 'memory.md' ||
    /[/\\\x00-\x1f\x7f]/.test(name) ||
    Buffer.byteLength(name) > 200
  ) {
    throw invalid('Use a single Markdown topic filename.');
  }
}

function syncDirectory(path: string) {
  if (process.platform === 'win32') return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function directory(path: string, create = false) {
  if (create && !lstatSync(path, { throwIfNoEntry: false })) {
    mkdirSync(path, { mode: 0o700 });
    syncDirectory(dirname(path));
  }
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) throw missing();
  return Boolean(entry);
}

export const projectMemoryRoot = (memoryDir: string) => join(memoryDir, 'projects');

export function memoryFolder(home: string, projectId?: string, create = false): string {
  if (!directory(home)) throw missing();
  const root = join(home, 'memory');
  directory(root, create);
  if (!projectId) return root;
  directory(projectMemoryRoot(root), create);
  const folder = join(projectMemoryRoot(root), digest(projectId));
  directory(folder, create);
  return folder;
}

export function projectMemoryIndex(memoryDir: string, project: Project): string[] {
  if (project.system) return [];
  try {
    const path = join(memoryFolder(dirname(memoryDir), project.id), indexName);
    const file = lstatSync(path, { throwIfNoEntry: false });
    return file?.isFile() && file.nlink === 1 ? [path] : [];
  } catch {
    return [];
  }
}

export function readTopic(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1) throw missing();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1) throw missing();
    if (file.size > TEAM_BUDGET.memoryEditChars * 4) throw new AppError('FILE_TOO_LARGE', 'Memory file is too large to change', 413);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

const indexKey = (id: string) => 'member-memory-index:' + id;

// A checkout may put an old index back after an owner correction. Exclude that snapshot from startup.
export function currentIndex(store: Store, id: string, path: string, projectId?: string) {
  const expected = store.getSetting<Record<string, string>>(indexKey(id), {})[digest(projectId ?? '')];
  if (!expected) return true;
  try {
    return expected === digest(readTopic(path) ?? '');
  } catch {
    return false;
  }
}

export interface FileChange {
  name: string;
  projectId?: string;
  before?: string;
  after?: string;
}
interface Intent {
  id: string;
  files: FileChange[];
}

// Intent files are private and outside the directories exposed by member exports. Paths are
// reconstructed from the member id, a hashed project id and a checked basename on recovery.
export class MemoryFiles {
  constructor(
    private readonly store: Store,
    private readonly root: string
  ) {}

  private intentPath(id: string) {
    return join(this.root, 'memory-intent-' + digest(id) + '.json');
  }
  private receiptKey(id: string) {
    return 'member-memory-receipt:' + id;
  }
  clear(id: string) {
    this.store.deleteSetting(this.receiptKey(id));
    this.store.deleteSetting(indexKey(id));
    const path = this.intentPath(id);
    if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path);
  }

  private apply(home: string, change: FileChange, rollback = false) {
    if (change.projectId !== undefined && typeof change.projectId !== 'string') throw stale();
    if (change.name !== indexName) checkName(change.name);
    const path = join(memoryFolder(home, change.projectId, true), change.name);
    const current = readTopic(path);
    const [expected, desired] = rollback ? [change.after, change.before] : [change.before, change.after];
    if (rollback && current !== expected) return;
    if (current !== expected) throw stale();
    if (current === desired) return;
    if (desired === undefined) unlinkSync(path);
    else atomicWritePrivateFile(path, desired);
    syncDirectory(dirname(path));
    if (readTopic(path) !== desired) throw stale();
  }

  recover(id: string, home: string) {
    const path = this.intentPath(id);
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    const raw = readPrivateSettingsFile(path, TEAM_BUDGET.memoryChangeBatch * TEAM_BUDGET.memoryEditChars * 32);
    if (!raw) throw stale();
    const intent: Intent = JSON.parse(raw);
    if (this.store.getSetting(this.receiptKey(id), '') !== intent.id) {
      // An interrupted transaction leaves no SQL receipt. Restore only the exact bytes we wrote.
      for (const change of intent.files.reverse()) this.apply(home, change, true);
    }
    unlinkSync(path);
  }

  /** Called in the same synchronous Store transaction as the history, progress and run receipt. */
  write(id: string, home: string, files: FileChange[]) {
    const intent: Intent = { id: randomUUID(), files };
    const path = this.intentPath(id);
    if (lstatSync(path, { throwIfNoEntry: false })) throw stale();
    atomicWritePrivateFile(path, JSON.stringify(intent));
    this.store.afterTransaction((committed) => {
      if (committed) {
        unlinkSync(path);
        void commitAssistantHome(home);
      } else this.recover(id, home);
    });
    syncDirectory(this.root);
    const indexes = this.store.getSetting<Record<string, string>>(indexKey(id), {});
    for (const file of files) {
      this.apply(home, file);
      if (file.name === indexName) indexes[digest(file.projectId ?? '')] = digest(file.after ?? '');
    }
    this.store.setSetting(indexKey(id), indexes);
    this.store.setSetting(this.receiptKey(id), intent.id);
  }
}
