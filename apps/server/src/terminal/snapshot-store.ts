import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TERMINAL_BUDGET, type TerminalInfo, type TerminalSnapshotInfo } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import type { MuxHost } from './mux-host.js';

export const TERMINAL_FILE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function privateTerminalDirectory(path: string, create = false): boolean {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (!stats) return false;
  if (!stats.isDirectory()) throw new AppError('INVALID_TERMINAL_STORAGE', 'Terminal storage must be a private directory', 503);
  if ((stats.mode & 0o777) !== 0o700) chmodSync(path, 0o700);
  return true;
}

type SnapshotSource = Pick<TerminalInfo, 'id' | 'kind' | 'passwordInput' | 'cwd'> & { lastCommand?: string };
type SnapshotExport = (path: string) => Promise<{ cols: number; rows: number; bytes: number } | undefined>;

export class TerminalSnapshotStore {
  private readonly directory: string;

  constructor(stateDir: string) { this.directory = join(stateDir, 'terminal-snapshots'); }

  async capture(info: TerminalInfo, mux: MuxHost, isCurrent: () => boolean, deadline?: number): Promise<TerminalSnapshotInfo | undefined> {
    if (info.kind !== 'shell' || info.state === 'exited' || info.passwordInput || !isCurrent()) return undefined;
    const remaining = () => deadline === undefined ? undefined : deadline - Date.now();
    const status = await mux.status(info.id, remaining());
    if (!status?.alive || status.snapshotPasswordGuard !== true || status.passwordInput !== false ||
      (remaining() ?? Infinity) <= 0 || !isCurrent()) return undefined;

    return this.save({ ...info, cwd: status.cwd || info.cwd, passwordInput: status.passwordInput }, async path => {
      const timeout = remaining();
      if (timeout !== undefined && timeout <= 0) return undefined;
      const result = await mux.exportSnapshot(info.id, path, timeout).catch(error => {
        if (error instanceof AppError && error.code === 'PASSWORD_INPUT_ACTIVE') return undefined;
        throw error;
      });
      return (remaining() ?? Infinity) > 0 && isCurrent() ? result : undefined;
    });
  }

  async save(info: SnapshotSource, exportFn: SnapshotExport): Promise<TerminalSnapshotInfo | undefined> {
    if (info.passwordInput || info.kind !== 'shell' || !TERMINAL_FILE_ID.test(info.id)) return undefined;
    privateTerminalDirectory(this.directory, true);
    const temporary = join(this.directory, `.${info.id}-${randomUUID()}`);
    const data = `${temporary}.snap`, meta = `${temporary}.json`;
    writeFileSync(data, '', { flag: 'wx', mode: 0o600 });
    try {
      const result = await exportFn(data);
      if (!result) return undefined;
      const stats = lstatSync(data);
      if (!stats.isFile() || stats.size !== result.bytes || stats.size > TERMINAL_BUDGET.snapshotMaxTotalBytes) return undefined;
      chmodSync(data, 0o600);
      const record: TerminalSnapshotInfo = {
        terminalId: info.id, savedAt: new Date().toISOString(), cwd: info.cwd,
        cols: result.cols, rows: result.rows, bytes: stats.size, lastCommand: info.lastCommand,
      };
      writeFileSync(meta, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      renameSync(data, join(this.directory, `${info.id}.snap`));
      renameSync(meta, join(this.directory, `${info.id}.meta.json`));
      this.prune();
      return this.get(info.id);
    } finally {
      rmSync(data, { force: true });
      rmSync(meta, { force: true });
    }
  }

  get(id: string): TerminalSnapshotInfo | undefined {
    if (!TERMINAL_FILE_ID.test(id) || !privateTerminalDirectory(this.directory)) return undefined;
    const data = join(this.directory, `${id}.snap`);
    const meta = join(this.directory, `${id}.meta.json`);
    try {
      const stats = lstatSync(data, { throwIfNoEntry: false });
      if (!stats?.isFile() || !lstatSync(meta, { throwIfNoEntry: false })?.isFile()) return undefined;
      const record = JSON.parse(readFileSync(meta, 'utf8')) as TerminalSnapshotInfo;
      if (record.terminalId === id && record.bytes === stats.size && Number.isFinite(Date.parse(record.savedAt))) return record;
    } catch { /* A missing or incomplete pair is unavailable. */ }
    return undefined;
  }

  list(): TerminalSnapshotInfo[] {
    if (!privateTerminalDirectory(this.directory)) return [];
    const entries: TerminalSnapshotInfo[] = [];
    for (const name of readdirSync(this.directory)) {
      if (!name.endsWith('.meta.json')) continue;
      const entry = this.get(name.slice(0, -'.meta.json'.length));
      if (entry) entries.push(entry);
    }
    return entries.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  }

  delete(id: string): void {
    if (!TERMINAL_FILE_ID.test(id) || !privateTerminalDirectory(this.directory)) return;
    rmSync(join(this.directory, `${id}.meta.json`), { force: true });
    rmSync(join(this.directory, `${id}.snap`), { force: true });
  }

  private prune(): void {
    let bytes = 0;
    for (const [index, entry] of this.list().entries()) {
      bytes += entry.bytes;
      if (index >= TERMINAL_BUDGET.snapshotMaxCount || bytes > TERMINAL_BUDGET.snapshotMaxTotalBytes) this.delete(entry.terminalId);
    }
  }
}
