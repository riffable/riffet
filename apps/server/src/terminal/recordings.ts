import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { redactSensitiveText } from '@riffet/plugin-api/kit';
import { TERMINAL_BUDGET, type TerminalInfo, type TerminalRecordingStatus } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { muxTargetMissing } from './mux-client.js';
import { type MuxHost } from './mux-host.js';
import { privateTerminalDirectory, TERMINAL_FILE_ID } from './snapshot-store.js';

export class TerminalRecordings {
  private readonly directory: string;
  private pending = Promise.resolve();

  constructor(stateDir: string, private readonly mux: MuxHost, private readonly findTerminal: (id: string) => TerminalInfo | undefined) {
    this.directory = join(stateDir, 'terminal-recordings');
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  async start(info: TerminalInfo): Promise<TerminalRecordingStatus> {
    const current = await this.mux.recordingStatus(info.id);
    if (current.active) return this.describe(info, current.path, true, current);
    if (!TERMINAL_FILE_ID.test(info.id)) throw new AppError('INVALID_TERMINAL_ID', 'Invalid terminal ID', 400);
    privateTerminalDirectory(this.directory, true);
    await this.makeRoom();
    let time = Date.now();
    let filePath = join(this.directory, `${info.id}-${time}.cast`);
    while (lstatSync(filePath, { throwIfNoEntry: false })) filePath = join(this.directory, `${info.id}-${++time}.cast`);
    const result = await this.mux.startRecording(info.id, filePath, {
      maxBytes: TERMINAL_BUDGET.recordingMaxBytes,
      includeInitialSeed: false,
      protectPasswordInput: true,
      title: info.customTitle ?? info.title,
    });
    return this.describe(info, result.path, true, result);
  }

  async stop(info: TerminalInfo): Promise<TerminalRecordingStatus> {
    const current = await this.mux.recordingStatus(info.id);
    if (!current.active) return this.describe(info, this.filePath(info.id), false);
    const result = await this.mux.stopRecording(info.id);
    return this.describe(info, result.path, false, result);
  }

  async status(info: TerminalInfo): Promise<TerminalRecordingStatus> {
    const result = info.state === 'exited' ? undefined : await this.mux.recordingStatus(info.id);
    if (result?.active) return this.describe(info, result.path, true, result);
    return this.describe(info, this.filePath(info.id), false);
  }

  filePath(id: string): string | undefined {
    if (!TERMINAL_FILE_ID.test(id)) return undefined;
    return this.files().find(file => file.id === id)?.path;
  }

  private file(fileName: string) {
    const id = fileName.slice(0, 36);
    const timestamp = /^-(\d{13})\.cast$/.exec(fileName.slice(36));
    if (!TERMINAL_FILE_ID.test(id) || !timestamp) return undefined;
    const path = join(this.directory, fileName);
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (!stats?.isFile() || stats.nlink !== 1 || (stats.mode & 0o777) !== 0o600) return undefined;
    return { id, path, fileName, startedAtMs: Number(timestamp[1]), size: stats.size };
  }

  private files() {
    if (!privateTerminalDirectory(this.directory)) return [];
    return readdirSync(this.directory).flatMap(name => this.file(name) ?? []).sort((a, b) => b.startedAtMs - a.startedAtMs);
  }

  private async makeRoom(): Promise<void> {
    const files = this.files();
    let count = files.length;
    for (const file of files.reverse()) {
      if (count < TERMINAL_BUDGET.recordingMaxFiles) return;
      const info = this.findTerminal(file.id);
      if (info && info.state !== 'exited') {
        const status = await this.mux.recordingStatus(file.id).catch(error => muxTargetMissing(error) ? { active: false as const } : undefined);
        if (!status || (status.active && status.path === file.path)) continue;
      }
      unlinkSync(file.path);
      count -= 1;
    }
    if (count >= TERMINAL_BUDGET.recordingMaxFiles) throw new AppError('TERMINAL_RECORDING_LIMIT', 'Terminal recording storage is full', 409);
  }

  private async describe(info: TerminalInfo, path: string | undefined, active: boolean, stats?: Pick<TerminalRecordingStatus, 'bytesWritten' | 'eventsWritten' | 'truncated'>): Promise<TerminalRecordingStatus> {
    if (!path || !privateTerminalDirectory(this.directory)) return { active };
    const file = this.file(basename(path));
    if (file?.path !== path || file.id !== info.id) return { active };
    const blocks = info.state === 'exited' || info.passwordInput ? [] : await this.mux.commandBlocks(info.id).catch(() => []);
    const chapters = blocks.filter(block => block.startedAtMs >= file.startedAtMs &&
      (block.status === 'running' || block.status === 'completed' || block.status === 'failed')).map(block => ({
        ...block, command: block.command === undefined ? undefined : redactSensitiveText(block.command),
      }));
    return { active, fileName: file.fileName, startedAtMs: file.startedAtMs, bytesWritten: file.size,
      eventsWritten: stats?.eventsWritten, truncated: stats?.truncated, chapters };
  }
}
