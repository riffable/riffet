import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync, rmSync, statSync, type WriteStream } from 'node:fs';
import { open, readFile, readdir, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { Writable } from 'node:stream';
import {
  LINK_BUDGET,
  type RemoteJobInputRequest,
  type RemoteJobListResult,
  type RemoteJobLogResult,
  type RemoteJobStartRequest,
  type RemoteJobStartResult,
  type RemoteJobStatus,
  type RemoteJobStopRequest,
  type RemoteJobSummary,
  type RemoteJobTtyOptions,
  type RemoteJobWaitRequest,
  type RemoteLogReadMode,
  type RemoteLogStream,
  type RemoteShellPreference,
  type RemoteStopSignal,
} from '../../../../packages/contracts/src/index.js';
import { signalOwnedGroup } from '../../../../packages/plugin-api/src/kit/child-process.js';
import { AppError } from '../errors.js';
import { sanitizeRemoteEnv } from './exec-sandbox.js';
import { spawnPtyStdio } from './pty-ctrl.js';
import { probe } from '../process/index.js';
import { exec } from '../exec.js';

/**
 * Target-side managed remote jobs (docs/REMOTE-EXEC.md §6.1): detached process groups, framed
 * spool logs on disk, bounded head/tail memory, ownership isolation per link/origin and bounded
 * retention. This module is the `base` layer: it knows nothing about routes or the MCP surface.
 */

export interface RemoteJobOwner {
  linkId: string;
  origin?: string;
}

/** Query for `RemoteJobManager#readLog`; mirrors `GET /api/remote/jobs/:id/log`. */
export interface RemoteJobLogQuery {
  stream?: RemoteLogStream;
  mode?: RemoteLogReadMode;
  offset?: number;
  limit?: number;
  tailLines?: number;
  pattern?: string;
  contextLines?: number;
  maxMatches?: number;
  stripAnsi?: boolean;
}

export type RemoteJobEvent = { type: 'progress' | 'exit'; data: Record<string, unknown> };
export type RemoteJobEventListener = (event: RemoteJobEvent) => void;

interface JobRecord {
  id: string;
  owner: RemoteJobOwner;
  label?: string;
  command: string;
  cwd: string;
  /** Interactive PTY job spawned through `riffet-mux pty-stdio`. */
  tty: boolean;
  /** fd 3 of the mux relay: 4-byte little-endian `(u16 cols, u16 rows)` resize frames; closing reaps the PTY leader. */
  controlPipe?: Writable;
  closeControlPipe?: () => void;
  pid?: number;
  startedAt: number;
  endedAt?: number;
  status: RemoteJobStatus;
  exitCode: number | null;
  signal?: string;
  timedOut: boolean;
  stopRequested: boolean;
  stdoutBytes: number;
  stderrBytes: number;
  mergedBytes: number;
  logTruncated: boolean;
  /** Actual `stream.bin` size including the 5-byte frame headers. */
  fileBytes: number;
  /** Frame boundaries in the spool and the three logical byte streams, owned by this job. */
  logIndex: { file: number; merged: number; stdout: number; stderr: number }[];
  headParts: Buffer[];
  headBytes: number;
  tailParts: Buffer[];
  tailBytes: number;
  dir: string;
  out?: WriteStream;
  writeChain: Promise<void>;
  spoolFinish: Promise<void>;
  child?: ChildProcess;
  timeoutTimer?: NodeJS.Timeout;
  graceTimer?: NodeJS.Timeout;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  waiters: Set<() => void>;
  subscribers: Set<RemoteJobEventListener>;
  lastProgressAt: number;
  lastProgressBytes: number;
  fingerprint?: { start: string; startSec: number };
  slotReleased: boolean;
  removed: boolean;
  spawnError?: string;
}

const FRAME_HEADER_BYTES = 5;
const STREAM_STDOUT = 1;
const STREAM_STDERR = 2;
/** Rolling merged tail kept in memory so `tail` stays fresh after the on-disk cap. */
const TAIL_BUFFER_BYTES = 64 * 1024;
/** SIGTERM grace before escalating to SIGKILL. */
const KILL_GRACE_MS = 2_000;
/** Retention sweep cadence; the budget caps age, not the sweep interval. */
const SWEEP_INTERVAL_MS = 60_000;
const TAIL_LINES_DEFAULT = 100;
const TAIL_LINES_MAX = 1_000;
const CONTEXT_LINES_DEFAULT = 2;
const CONTEXT_LINES_MAX = 10;
const MAX_MATCHES_DEFAULT = 50;
const MAX_MATCHES_MAX = 200;
const PATTERN_MAX_CHARS = 4_096;

// The 16 KiB inline budget splits into a 4 KiB preserved head and a 12 KiB preserved tail.
const INLINE_BYTES = LINK_BUDGET.execInlinePreviewBytes;
const HEAD_PREVIEW_BYTES = Math.floor(INLINE_BYTES / 4);
const TAIL_PREVIEW_BYTES = INLINE_BYTES - HEAD_PREVIEW_BYTES;

const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function stripAnsi(text: string): string {
  if (!text.includes('\x1b')) return text;
  return text.replace(ANSI_OSC_RE, '').replace(ANSI_CSI_RE, '');
}

/** ECMAScript without flags uses UTF-16 code units. Translate only the shared subset;
 * lone dots, non-BMP patterns, assertions with lookaround, backreferences and complex
 * character classes stay on the JS engine. A dot-star can span whole scalar values. */
function nativeLogPattern(pattern: string): string | undefined {
  if (/[\ud800-\udfff]/.test(pattern)) return undefined;
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      const escaped = pattern[++i]!;
      if (escaped === 'd') out += '[0-9]';
      else if (escaped === 'w') out += '[A-Za-z0-9_]';
      else if (escaped === 'b') out += '(?-u:\\b)';
      else if (escaped === 's') out += '[\\x09-\\x0d \\x{a0}\\x{1680}\\x{2000}-\\x{200a}\\x{2028}\\x{2029}\\x{202f}\\x{205f}\\x{3000}\\x{feff}]';
      else if ('^$\\.*+?()[]{}|'.includes(escaped)) out += '\\' + escaped;
      else return undefined;
    } else if (ch === '.') {
      if (pattern[++i] !== '*') return undefined;
      out += '[^\\r\\n\\x{2028}\\x{2029}]*';
    } else if (ch === '[') {
      const simple = /^\[[a-zA-Z0-9_ -]+\]/.exec(pattern.slice(i))?.[0];
      if (!simple || simple.includes('--')) return undefined;
      out += simple;
      i += simple.length - 1;
    } else if (ch === '{') {
      // Rust accepts spaces inside a quantifier. JS treats those braces as literals.
      const repeat = /^\{\d+(?:,\d*)?\}/.exec(pattern.slice(i))?.[0];
      if (!repeat) return undefined;
      out += repeat;
      i += repeat.length - 1;
    } else if (ch === '(' && pattern[i + 1] === '?') return undefined;
    else out += ch;
  }
  return out;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/** `~` / `~/` expand against the home directory; relative paths are home-relative (legacy exec). */
function resolveJobCwd(raw: unknown): string {
  const home = homedir();
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || trimmed === '~') return home;
  const expanded = trimmed.startsWith('~/')
    ? resolve(home, trimmed.slice(2))
    : isAbsolute(trimmed) ? resolve(trimmed) : resolve(home, trimmed);
  let stats;
  try {
    stats = statSync(expanded);
  } catch {
    throw new AppError('INVALID_PATH', `Directory does not exist: ${expanded}`, 400);
  }
  if (!stats.isDirectory()) throw new AppError('INVALID_PATH', `Not a directory: ${expanded}`, 400);
  return expanded;
}

function shellPathFor(preference: RemoteShellPreference | undefined): { file: string; args: (command: string) => string[] } {
  const hasBash = existsSyncSafe('/bin/bash');
  switch (preference) {
    case 'bash':
      return { file: '/bin/bash', args: command => ['-lc', command] };
    case 'sh':
      return { file: '/bin/sh', args: command => ['-lc', command] };
    case 'zsh':
      return { file: '/bin/zsh', args: command => ['-lc', command] };
    case 'login': {
      const shell = process.env.SHELL?.trim();
      const file = shell && existsSyncSafe(shell) ? shell : hasBash ? '/bin/bash' : '/bin/sh';
      return { file, args: command => ['-lc', command] };
    }
    default:
      // Deliberately bash-first to avoid zsh's `=cmd` expansion and `.zshrc` stdout pollution.
      return { file: hasBash ? '/bin/bash' : '/bin/sh', args: command => ['-lc', command] };
  }
}

function existsSyncSafe(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

/** Keep partial lines as slices until the next LF, avoiding repeated copies for long lines. */
class LineSplitter {
  private rest: Buffer[] = [];

  push(chunk: Buffer, onLine: (line: Buffer) => boolean | void): void {
    let start = 0;
    let newline: number;
    while ((newline = chunk.indexOf(0x0a, start)) >= 0) {
      let line = chunk.subarray(start, newline);
      if (this.rest.length) {
        this.rest.push(line);
        line = Buffer.concat(this.rest);
        this.rest = [];
      }
      if (line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
      if (onLine(line) === false) return;
      start = newline + 1;
    }
    if (start < chunk.length) this.rest.push(chunk.subarray(start));
  }

  finish(onLine: (line: Buffer) => void): void {
    if (this.rest.length) {
      const line = Buffer.concat(this.rest);
      this.rest = [];
      if (line[line.length - 1] === 0x0d) onLine(line.subarray(0, line.length - 1));
      else onLine(line);
    }
  }
}

/** Bounded ring of the last N lines whose retained bytes stay near `maxBytes`. */
class TailLines {
  private lines: Buffer[] = [];
  private bytes = 0;

  constructor(private readonly maxLines: number, private readonly maxBytes: number) {}

  add(line: Buffer): void {
    let value = line;
    // A single line larger than the output cap keeps only its tail, which is what tail mode returns.
    if (value.length > this.maxBytes) value = value.subarray(value.length - this.maxBytes);
    this.lines.push(value);
    this.bytes += value.length + 1;
    while (this.lines.length > this.maxLines || this.bytes > this.maxBytes + 1) {
      const oldest = this.lines.shift();
      if (!oldest) break;
      this.bytes -= oldest.length + 1;
    }
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.lines.map(line => Buffer.concat([line, Buffer.from('\n')])));
  }
}

export class RemoteJobManager {
  private readonly root: string;
  private readonly muxBin?: string;
  private readonly jobs = new Map<string, JobRecord>();
  private readonly activeByLink = new Map<string, number>();
  private activeTotal = 0;
  private readonly sweepTimer: NodeJS.Timeout;
  private readonly sweepReady: Promise<void>;
  private closed = false;

  constructor(options: { stateDir: string; muxBin?: string }) {
    this.root = join(options.stateDir, 'remote-jobs');
    this.muxBin = options.muxBin;
    this.sweepReady = this.sweepStale();
    this.sweepTimer = setInterval(() => { this.evict(); }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  /** Interactive PTY jobs need the `riffet-mux` relay binary (Unix PTY or Windows ConPTY). */
  supportsPty(): boolean {
    return Boolean(this.muxBin);
  }

  /** Number of currently running jobs across all links (for `GET /api/remote/info`). */
  activeCount(): number {
    return this.activeTotal;
  }

  async start(owner: RemoteJobOwner, input: Partial<RemoteJobStartRequest>, waitSignal?: AbortSignal): Promise<RemoteJobStartResult> {
    const { displayCommand, spawnFile, spawnArgs } = this.prepareSpawn(input);
    const cwd = resolveJobCwd(input.cwd);
    const env = this.validateEnv(input.env);
    const stdin = this.validateStdin(input.stdin);
    const tty = this.parseTty(input.tty);
    if (tty && !this.supportsPty()) {
      throw new AppError('REMOTE_PTY_UNAVAILABLE', 'PTY jobs require riffet-mux on the target server', 501);
    }
    const waitMs = clampInt(input.waitMs, 0, LINK_BUDGET.execWaitMaxMs, LINK_BUDGET.execWaitDefaultMs);
    const timeoutMs = clampInt(input.timeoutMs, 1_000, LINK_BUDGET.execTimeoutMaxMs, LINK_BUDGET.execJobTimeoutDefaultMs);

    await this.sweepReady.catch(() => undefined);
    if (this.closed) throw new AppError('REMOTE_MANAGER_CLOSED', 'Remote job manager is closed', 503);

    const linkActive = this.activeByLink.get(owner.linkId) ?? 0;
    if (this.activeTotal >= LINK_BUDGET.execConcurrent || linkActive >= LINK_BUDGET.execConcurrentPerLink) {
      throw new AppError('REMOTE_EXEC_BUSY', 'Too many concurrent remote jobs', 429);
    }
    this.activeTotal++;
    this.activeByLink.set(owner.linkId, linkActive + 1);

    const id = randomUUID();
    const dir = join(this.root, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>(resolve => { resolveExit = resolve; });
    const writeChain: Promise<void> = Promise.resolve();
    let finishSpoolResolver: () => void = () => undefined;
    const spoolFinish = new Promise<void>(resolve => { finishSpoolResolver = resolve; });

    const job: JobRecord = {
      id,
      owner: { ...owner },
      ...(typeof input.label === 'string' && input.label ? { label: input.label } : {}),
      command: displayCommand,
      cwd,
      tty: Boolean(tty),
      startedAt: Date.now(),
      status: 'running',
      exitCode: null,
      timedOut: false,
      stopRequested: false,
      stdoutBytes: 0,
      stderrBytes: 0,
      mergedBytes: 0,
      logTruncated: false,
      fileBytes: 0,
      logIndex: [],
      headParts: [],
      headBytes: 0,
      tailParts: [],
      tailBytes: 0,
      dir,
      writeChain,
      spoolFinish,
      exitPromise,
      resolveExit,
      waiters: new Set(),
      subscribers: new Set(),
      lastProgressAt: 0,
      lastProgressBytes: 0,
      slotReleased: false,
      removed: false,
    };

    const out = createWriteStream(join(dir, 'stream.bin'), { flags: 'w', mode: 0o600 });
    job.out = out;
    out.once('finish', () => finishSpoolResolver());
    out.once('error', () => finishSpoolResolver());

    this.jobs.set(id, job);
    this.evict();

    let child: ChildProcess;
    let ptyCtrl: Writable | undefined;
    let closePtyCtrl: (() => void) | undefined;
    try {
      const childEnv = sanitizeRemoteEnv(process.env, env);
      if (tty) {
        // `riffet-mux pty-stdio` owns the PTY; fd 3 (Unix) or named pipe (Windows) carries resize frames and EOF reaps the leader.
        const spawned = spawnPtyStdio({
          muxBin: this.muxBin as string,
          command: spawnFile,
          args: spawnArgs,
          cols: tty.cols,
          rows: tty.rows,
          cwd,
          env: childEnv,
        });
        child = spawned.child;
        ptyCtrl = spawned.ctrl;
        closePtyCtrl = spawned.closeControl;
      } else {
        child = spawn(spawnFile, spawnArgs, {
          cwd,
          env: childEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
      }
    } catch (error) {
      closePtyCtrl?.();
      job.spawnError = error instanceof Error ? error.message : String(error);
      this.releaseSlot(job);
      this.removeRecord(job);
      try { out.destroy(); } catch { /* noop */ }
      throw new AppError('REMOTE_SPAWN_FAILED', job.spawnError, 500);
    }
    job.child = child;
    if (tty && ptyCtrl) {
      job.controlPipe = ptyCtrl;
      job.closeControlPipe = closePtyCtrl;
      // The relay exits on a closed control channel; swallow EPIPE from a resize raced with exit.
      job.controlPipe.on('error', () => undefined);
    }
    if (child.pid) {
      job.pid = child.pid;
      // Asynchronous start-time fingerprint for PID-reuse defence; never blocks execution.
      void probe(child.pid).then(row => {
        if (row.kind === 'found' && !job.removed) job.fingerprint = { start: row.start, startSec: row.startSec };
      }).catch(() => undefined);
    }

    child.stdout?.on('data', chunk => this.ingest(job, STREAM_STDOUT, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.stderr?.on('data', chunk => this.ingest(job, STREAM_STDERR, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.stdout?.on('error', () => undefined);
    child.stderr?.on('error', () => undefined);
    // A fast-exiting child that ignores stdin emits EPIPE; swallow it instead of crashing the server.
    child.stdin?.on('error', () => undefined);

    if (child.stdin) {
      if (stdin !== undefined) child.stdin.write(stdin);
      // PTY jobs keep stdin open for `remote_input`; pipe jobs signal EOF after the initial payload.
      if (!tty) child.stdin.end();
    }

    job.timeoutTimer = setTimeout(() => {
      if (job.status !== 'running') return;
      job.timedOut = true;
      this.escalateKill(job, 'SIGTERM');
    }, timeoutMs);
    job.timeoutTimer.unref();

    child.once('error', error => {
      job.spawnError = error.message;
      // On ENOENT/EACCES, Node may emit `error` without a subsequent `close`.
      this.onClose(job, null, null);
    });
    child.once('close', (code, signal) => this.onClose(job, code, signal));

    // Aborting the caller's wait only returns the current state; the job keeps running.
    return this.wait(owner, id, { waitMs }, waitSignal);
  }

  list(owner: RemoteJobOwner): RemoteJobListResult {
    const jobs = [...this.jobs.values()]
      .filter(job => this.ownerMatches(job.owner, owner))
      .sort((a, b) => b.startedAt - a.startedAt)
      .map(job => this.toSummary(job));
    return { jobs };
  }

  async wait(owner: RemoteJobOwner, jobId: string, input?: RemoteJobWaitRequest, signal?: AbortSignal): Promise<RemoteJobStartResult> {
    const job = this.requireOwned(owner, jobId);
    const waitMs = clampInt(input?.waitMs, 0, LINK_BUDGET.execWaitMaxMs, LINK_BUDGET.execWaitDefaultMs);
    const fromOffset = typeof input?.fromOffset === 'number' && Number.isFinite(input.fromOffset)
      ? Math.max(0, Math.trunc(input.fromOffset))
      : undefined;
    const deadline = Date.now() + waitMs;

    for (;;) {
      if (signal?.aborted) return this.buildResult(job);
      if (job.status !== 'running' || (fromOffset !== undefined && job.mergedBytes > fromOffset)) {
        return this.buildResult(job);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return this.buildResult(job);
      await this.pauseForWake(job, remaining, signal);
    }
  }

  async readLog(owner: RemoteJobOwner, jobId: string, query: RemoteJobLogQuery = {}): Promise<RemoteJobLogResult> {
    const job = this.requireOwned(owner, jobId);
    const stream: RemoteLogStream = query.stream ?? 'merged';
    const stripAnsiEnabled = query.stripAnsi !== false;

    const pattern = query.pattern;
    let mode: RemoteLogReadMode;
    if (query.mode) mode = query.mode;
    else if (pattern !== undefined) mode = 'grep';
    else if (query.offset !== undefined) mode = 'offset';
    else mode = 'tail';

    if (mode === 'grep') return this.readGrep(job, stream, query, pattern, stripAnsiEnabled);
    if (mode === 'offset') return this.readOffset(job, stream, query, stripAnsiEnabled);
    return this.readTail(job, stream, query, stripAnsiEnabled);
  }

  async stop(owner: RemoteJobOwner, jobId: string, input?: RemoteJobStopRequest): Promise<RemoteJobStartResult> {
    const job = this.requireOwned(owner, jobId);
    const signal: RemoteStopSignal = input?.signal ?? 'SIGTERM';
    if (job.status === 'running' && job.child) {
      job.stopRequested = true;
      this.escalateKill(job, signal);
      await Promise.race([
        job.exitPromise,
        new Promise<void>(resolve => { const timer = setTimeout(resolve, KILL_GRACE_MS + 1_000); timer.unref(); }),
      ]);
    }
    return this.buildResult(job);
  }

  subscribeEvents(owner: RemoteJobOwner, jobId: string, listener: RemoteJobEventListener): () => void {
    const job = this.requireOwned(owner, jobId);
    if (job.status !== 'running') {
      // Terminal jobs get their final exit immediately, on the next tick so registration is complete.
      const data = this.exitEventData(job);
      queueMicrotask(() => this.emit(listener, { type: 'exit', data }));
      return () => undefined;
    }
    job.subscribers.add(listener);
    return () => { job.subscribers.delete(listener); };
  }

  /** Kills every job of one link and removes its records and spool directories. */
  revokeLink(linkId: string): void {
    const jobs = [...this.jobs.values()].filter(job => job.owner.linkId === linkId);
    for (const job of jobs) {
      this.destroyControlPipe(job);
      if (job.status === 'running') {
        job.stopRequested = true;
        job.status = 'stopped';
        job.endedAt = Date.now();
        this.killGroup(job, 'SIGKILL');
      }
      this.releaseSlot(job);
      const data = this.exitEventData(job, true);
      this.emitToSubscribers(job, { type: 'exit', data });
      job.resolveExit();
      try { job.out?.destroy(); } catch { /* noop */ }
      this.removeRecord(job);
    }
  }

  /** Stops the manager: clears timers, kills all jobs and removes every spool directory. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.sweepTimer);
    for (const job of this.jobs.values()) {
      this.clearJobTimers(job);
      this.destroyControlPipe(job);
      if (job.status === 'running') this.killGroup(job, 'SIGKILL');
      this.releaseSlot(job);
      this.wakeWaiters(job);
      try { job.out?.destroy(); } catch { /* noop */ }
    }
    this.jobs.clear();
    this.activeByLink.clear();
    this.activeTotal = 0;
    try { rmSync(this.root, { recursive: true, force: true }); } catch { /* already gone */ }
  }

  // --------------------------------------------------------------------------- validation

  private prepareSpawn(input: Partial<RemoteJobStartRequest>): { displayCommand: string; spawnFile: string; spawnArgs: string[] } {
    const hasCommand = typeof input.command === 'string' && input.command.length > 0;
    const hasArgv = Array.isArray(input.argv);
    if (hasCommand === hasArgv) {
      throw new AppError('INVALID_INPUT', 'Provide exactly one of command or argv', 400);
    }

    if (hasCommand) {
      const command = input.command as string;
      if (!command.trim()) throw new AppError('INVALID_INPUT', 'command must be a non-empty string', 400);
      if (command.length > LINK_BUDGET.execCommandChars) {
        throw new AppError('INVALID_INPUT', `command exceeds ${LINK_BUDGET.execCommandChars} characters`, 400);
      }
      if (process.platform === 'win32') {
        const comspec = process.env.COMSPEC?.trim() || 'cmd.exe';
        return { displayCommand: command, spawnFile: comspec, spawnArgs: ['/c', command] };
      }
      const shell = shellPathFor(input.shell);
      return { displayCommand: command, spawnFile: shell.file, spawnArgs: shell.args(command) };
    }

    const argv = input.argv as unknown[];
    if (argv.length === 0) throw new AppError('INVALID_INPUT', 'argv must be a non-empty array', 400);
    const strings: string[] = [];
    let totalChars = 0;
    for (const arg of argv) {
      if (typeof arg !== 'string' || arg.length === 0) {
        throw new AppError('INVALID_INPUT', 'argv entries must be non-empty strings', 400);
      }
      strings.push(arg);
      totalChars += arg.length;
    }
    if (totalChars > LINK_BUDGET.execCommandChars) {
      throw new AppError('INVALID_INPUT', `argv exceeds ${LINK_BUDGET.execCommandChars} characters`, 400);
    }
    // argv bypasses the shell entirely: no `-lc`, no quoting interpretation.
    return { displayCommand: strings.join(' '), spawnFile: strings[0], spawnArgs: strings.slice(1) };
  }

  private validateEnv(env: Record<string, string> | undefined): Record<string, string> {
    if (env === undefined) return {};
    if (typeof env !== 'object' || env === null || Array.isArray(env)) {
      throw new AppError('INVALID_INPUT', 'env must be a plain object of string values', 400);
    }
    const keys = Object.keys(env);
    if (keys.length > LINK_BUDGET.execEnvMaxEntries) {
      throw new AppError('INVALID_INPUT', `env exceeds ${LINK_BUDGET.execEnvMaxEntries} entries`, 400);
    }
    let totalBytes = 0;
    for (const key of keys) {
      const value = env[key];
      if (typeof value !== 'string') throw new AppError('INVALID_INPUT', `env.${key} must be a string`, 400);
      if (key.includes('\0') || value.includes('\0')) throw new AppError('INVALID_INPUT', 'env values must not contain NUL bytes', 400);
      totalBytes += byteLength(key) + byteLength(value);
    }
    if (totalBytes > LINK_BUDGET.execEnvMaxBytes) {
      throw new AppError('INVALID_INPUT', `env exceeds ${LINK_BUDGET.execEnvMaxBytes} bytes`, 400);
    }
    return { ...env };
  }

  private validateStdin(stdin: string | undefined): string | undefined {
    if (stdin === undefined) return undefined;
    if (typeof stdin !== 'string') throw new AppError('INVALID_INPUT', 'stdin must be a string', 400);
    if (byteLength(stdin) > LINK_BUDGET.execStdinMaxBytes) {
      throw new AppError('INVALID_INPUT', `stdin exceeds ${LINK_BUDGET.execStdinMaxBytes} bytes`, 400);
    }
    return stdin;
  }

  /** Normalizes `tty`: `true` -> 120x40; object -> clamped cols/rows; `false`/absent -> pipe mode. */
  private parseTty(tty: RemoteJobStartRequest['tty']): { cols: number; rows: number } | undefined {
    if (tty === undefined || tty === false) return undefined;
    if (tty === true) return { cols: 120, rows: 40 };
    if (typeof tty !== 'object' || tty === null) {
      throw new AppError('INVALID_INPUT', 'tty must be a boolean or an object with cols/rows', 400);
    }
    const options = tty as RemoteJobTtyOptions;
    return {
      cols: clampInt(options.cols, 20, 400, 120),
      rows: clampInt(options.rows, 5, 200, 40),
    };
  }

  /** Clamps a resize request to the PTY-supported range. */
  private parseResize(resize: RemoteJobInputRequest['resize']): { cols: number; rows: number } {
    if (!resize || typeof resize !== 'object') {
      throw new AppError('INVALID_INPUT', 'resize must be an object with cols and rows', 400);
    }
    return {
      cols: clampInt(resize.cols, 20, 400, 120),
      rows: clampInt(resize.rows, 5, 200, 40),
    };
  }

  /**
   * Interactive input for a PTY job (docs/REMOTE-EXEC.md §4): writes keystrokes to the PTY master via
   * stdin, sends a terminal resize frame over fd 3, or closes stdin (EOF).
   */
  async sendInput(owner: RemoteJobOwner, jobId: string, input: Partial<RemoteJobInputRequest>): Promise<{ jobId: string; status: RemoteJobStatus; writtenBytes: number }> {
    const job = this.requireOwned(owner, jobId);
    if (job.status !== 'running') {
      throw new AppError('REMOTE_JOB_NOT_RUNNING', `Remote job ${jobId} is not running`, 409);
    }

    const hasData = input.data !== undefined;
    const hasEof = input.eof !== undefined;
    const hasResize = input.resize !== undefined;
    if (!hasData && !hasEof && !hasResize) {
      throw new AppError('INVALID_INPUT', 'Provide at least one of data, eof or resize', 400);
    }

    // Validate every field before touching the process so a bad request has no side effects.
    let data: string | undefined;
    let dataBytes = 0;
    if (hasData) {
      if (typeof input.data !== 'string') throw new AppError('INVALID_INPUT', 'data must be a string', 400);
      data = input.data;
      dataBytes = byteLength(data);
      if (dataBytes > LINK_BUDGET.execStdinMaxBytes) {
        throw new AppError('INVALID_INPUT', `data exceeds ${LINK_BUDGET.execStdinMaxBytes} bytes`, 400);
      }
    }
    if (hasEof && typeof input.eof !== 'boolean') {
      throw new AppError('INVALID_INPUT', 'eof must be a boolean', 400);
    }
    const resize = hasResize ? this.parseResize(input.resize) : undefined;
    if (resize && (!job.tty || !job.controlPipe || job.controlPipe.destroyed)) {
      throw new AppError('REMOTE_NOT_TTY', `Remote job ${jobId} is not an interactive PTY job`, 400);
    }

    let writtenBytes = 0;

    if (resize && job.controlPipe) {
      const frame = Buffer.alloc(4);
      frame.writeUInt16LE(resize.cols, 0);
      frame.writeUInt16LE(resize.rows, 2);
      job.controlPipe.write(frame);
    }

    if (data !== undefined) {
      const stdin = job.child?.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) {
        throw new AppError('REMOTE_STDIN_CLOSED', `Remote job ${jobId} stdin is closed`, 409);
      }
      stdin.write(data);
      writtenBytes = dataBytes;
    }

    if (input.eof === true) job.child?.stdin?.end();

    return { jobId: job.id, status: job.status, writtenBytes };
  }

  // --------------------------------------------------------------------------- output pipeline

  private ingest(job: JobRecord, stream: 1 | 2, chunk: Buffer): void {
    if (job.removed) return;
    if (stream === STREAM_STDOUT) job.stdoutBytes += chunk.length;
    else job.stderrBytes += chunk.length;
    job.mergedBytes += chunk.length;

    // Bounded head accumulator (first HEAD_PREVIEW_BYTES, 4 KiB).
    if (job.headBytes < HEAD_PREVIEW_BYTES) {
      const take = Math.min(chunk.length, HEAD_PREVIEW_BYTES - job.headBytes);
      job.headParts.push(Buffer.from(chunk.subarray(0, take)));
      job.headBytes += take;
    }
    // Rolling merged tail ring (64 KiB).
    job.tailParts.push(Buffer.from(chunk));
    job.tailBytes += chunk.length;
    while (job.tailBytes > TAIL_BUFFER_BYTES) {
      const first = job.tailParts[0];
      const overflow = job.tailBytes - TAIL_BUFFER_BYTES;
      if (first.length <= overflow) {
        job.tailParts.shift();
        job.tailBytes -= first.length;
      } else {
        job.tailParts[0] = first.subarray(overflow);
        job.tailBytes -= overflow;
      }
    }

    this.writeFrame(job, stream, chunk);
    this.wakeWaiters(job);
    this.maybeEmitProgress(job);
  }

  private writeFrame(job: JobRecord, stream: 1 | 2, payload: Buffer): void {
    const out = job.out;
    if (!out || job.removed) return;
    // Once the framed file reaches the cap, stop growing it but keep ingesting (head/tail and drains).
    if (job.fileBytes >= LINK_BUDGET.execJobMaxLogBytes) {
      job.logTruncated = true;
      return;
    }
    let data = payload;
    if (job.fileBytes + FRAME_HEADER_BYTES + payload.length > LINK_BUDGET.execJobMaxLogBytes) {
      const remaining = LINK_BUDGET.execJobMaxLogBytes - job.fileBytes - FRAME_HEADER_BYTES;
      if (remaining <= 0) {
        job.logTruncated = true;
        return;
      }
      data = payload.subarray(0, remaining);
      job.logTruncated = true;
    }
    const header = Buffer.alloc(FRAME_HEADER_BYTES);
    header[0] = stream;
    header.writeUInt32LE(data.length, 1);
    const frame = Buffer.concat([header, data]);
    // At most execJobMaxLogBytes / execReadMaxBytes checkpoints. Ingest already counted this chunk.
    if (job.fileBytes - (job.logIndex.at(-1)?.file ?? 0) >= LINK_BUDGET.execReadMaxBytes) {
      job.logIndex.push({
        file: job.fileBytes,
        merged: job.mergedBytes - payload.length,
        stdout: job.stdoutBytes - (stream === STREAM_STDOUT ? payload.length : 0),
        stderr: job.stderrBytes - (stream === STREAM_STDERR ? payload.length : 0),
      });
    }
    job.fileBytes += frame.length;

    const previous = job.writeChain;
    job.writeChain = previous.then(() => new Promise<void>(resolve => {
      if (job.removed || out.destroyed) { resolve(); return; }
      try {
        out.write(frame, () => resolve());
      } catch {
        resolve();
      }
    }));
  }

  private async flushWrites(job: JobRecord): Promise<void> {
    try { await job.writeChain; } catch { /* writer errors are non-fatal to reads */ }
    if (job.endedAt !== undefined) {
      try { await job.spoolFinish; } catch { /* noop */ }
    }
  }

  private onClose(job: JobRecord, code: number | null, signal: NodeJS.Signals | null): void {
    this.destroyControlPipe(job);
    if (job.removed || job.status !== 'running') {
      this.releaseSlot(job);
      return;
    }
    job.exitCode = code;
    if (signal) job.signal = signal;
    job.endedAt = Date.now();
    job.status = job.timedOut ? 'timed_out' : job.stopRequested ? 'stopped' : 'exited';
    this.clearJobTimers(job);
    // Drain queued frame writes before ending the WriteStream so fast-exiting commands never hit WRITE_AFTER_END.
    void job.writeChain.finally(() => {
      try { job.out?.end(); } catch { /* noop */ }
    });
    this.releaseSlot(job);
    job.resolveExit();
    this.wakeWaiters(job);
    this.emitToSubscribers(job, { type: 'exit', data: this.exitEventData(job) });
    this.evict();
  }

  private clearJobTimers(job: JobRecord): void {
    if (job.timeoutTimer) { clearTimeout(job.timeoutTimer); job.timeoutTimer = undefined; }
    if (job.graceTimer) { clearTimeout(job.graceTimer); job.graceTimer = undefined; }
  }

  private releaseSlot(job: JobRecord): void {
    if (job.slotReleased) return;
    job.slotReleased = true;
    this.activeTotal = Math.max(0, this.activeTotal - 1);
    const current = this.activeByLink.get(job.owner.linkId) ?? 0;
    if (current <= 1) this.activeByLink.delete(job.owner.linkId);
    else this.activeByLink.set(job.owner.linkId, current - 1);
  }

  private killGroup(job: JobRecord, signal: NodeJS.Signals): void {
    if (!job.child || job.child.exitCode !== null || job.child.signalCode !== null) return;
    if (job.tty && signal === 'SIGINT') {
      // Deliver interactive Ctrl-C through the PTY line discipline; signaling mux's own group would
      // tear down the relay instead of interrupting the foreground process.
      try { job.child.stdin?.write('\x03'); } catch { /* stdin already gone */ }
      return;
    }
    if (job.tty && signal === 'SIGKILL') {
      // Closing fd 3 makes pty-stdio SIGKILL and reap the PTY leader before we kill the relay group.
      this.destroyControlPipe(job);
    }
    try { signalOwnedGroup(job.child, signal); } catch { /* group already gone */ }
  }

  private escalateKill(job: JobRecord, signal: RemoteStopSignal): void {
    this.killGroup(job, signal);
    if (signal !== 'SIGKILL') {
      if (job.graceTimer) clearTimeout(job.graceTimer);
      job.graceTimer = setTimeout(() => {
        if (job.status === 'running') {
          // Grace expired: drop the PTY control channel and force-kill the whole relay group.
          this.destroyControlPipe(job);
          this.killGroup(job, 'SIGKILL');
          try { job.child?.stdout?.destroy(); job.child?.stderr?.destroy(); } catch { /* noop */ }
        }
      }, KILL_GRACE_MS);
      job.graceTimer.unref();
    }
  }

  /** Closes the mux control pipe exactly once; its EOF reaps the PTY leader. */
  private destroyControlPipe(job: JobRecord): void {
    const closeFn = job.closeControlPipe;
    const pipe = job.controlPipe;
    job.closeControlPipe = undefined;
    job.controlPipe = undefined;
    if (closeFn) {
      try { closeFn(); } catch { /* already closed */ }
      return;
    }
    if (!pipe) return;
    try { pipe.destroy(); } catch { /* already closed */ }
  }

  // --------------------------------------------------------------------------- waiting / events

  private pauseForWake(job: JobRecord, ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        job.waiters.delete(wake);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const wake = () => finish();
      const onAbort = () => finish();
      job.waiters.add(wake);
      if (signal?.aborted) { finish(); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(finish, Math.max(1, ms));
      timer.unref();
    });
  }

  private wakeWaiters(job: JobRecord): void {
    for (const wake of [...job.waiters]) {
      try { wake(); } catch { /* a waiter must not break ingestion */ }
    }
  }

  private maybeEmitProgress(job: JobRecord): void {
    const now = Date.now();
    if (job.mergedBytes <= job.lastProgressBytes) return;
    if (now - job.lastProgressAt < 2_000 && job.lastProgressAt !== 0) return;
    job.lastProgressAt = now;
    job.lastProgressBytes = job.mergedBytes;
    this.emitToSubscribers(job, { type: 'progress', data: this.progressData(job) });
  }

  private emitToSubscribers(job: JobRecord, event: RemoteJobEvent): void {
    for (const listener of [...job.subscribers]) this.emit(listener, event);
  }

  private emit(listener: RemoteJobEventListener, event: RemoteJobEvent): void {
    try { listener(event); } catch { /* subscriber errors must not break the manager */ }
  }

  private progressData(job: JobRecord): Record<string, unknown> {
    return {
      jobId: job.id,
      status: job.status,
      ...(job.pid ? { pid: job.pid } : {}),
      bytes: job.mergedBytes,
      stdoutBytes: job.stdoutBytes,
      stderrBytes: job.stderrBytes,
      logBytes: job.mergedBytes,
      logTruncated: job.logTruncated,
    };
  }

  private exitEventData(job: JobRecord, revoked = false): Record<string, unknown> {
    return {
      ...this.toSummary(job),
      ...(revoked ? { revoked: true } : {}),
      preview: this.tailText(job, Math.min(INLINE_BYTES, job.mergedBytes)),
      nextOffset: job.mergedBytes,
    };
  }

  // --------------------------------------------------------------------------- result projection

  private toSummary(job: JobRecord): RemoteJobSummary {
    const ended = job.endedAt ?? Date.now();
    return {
      jobId: job.id,
      status: job.status,
      ...(job.tty ? { tty: true } : {}),
      ...(job.label ? { label: job.label } : {}),
      command: job.command,
      cwd: job.cwd,
      ...(job.pid ? { pid: job.pid } : {}),
      startedAt: new Date(job.startedAt).toISOString(),
      ...(job.endedAt ? { endedAt: new Date(job.endedAt).toISOString() } : {}),
      durationMs: Math.max(0, ended - job.startedAt),
      exitCode: job.exitCode,
      ...(job.signal ? { signal: job.signal } : {}),
      stdoutBytes: job.stdoutBytes,
      stderrBytes: job.stderrBytes,
      logBytes: job.mergedBytes,
      logTruncated: job.logTruncated,
    };
  }

  private headText(job: JobRecord): string {
    return Buffer.concat(job.headParts, job.headBytes).toString('utf8');
  }

  private tailText(job: JobRecord, bytes: number): string {
    const all = Buffer.concat(job.tailParts, job.tailBytes);
    return all.subarray(Math.max(0, all.length - bytes)).toString('utf8');
  }

  private async buildResult(job: JobRecord): Promise<RemoteJobStartResult> {
    const summary = this.toSummary(job);
    const nextOffset = job.mergedBytes;

    if (job.status === 'running') {
      const preview = this.tailText(job, Math.min(INLINE_BYTES, job.mergedBytes));
      return { ...summary, nextOffset, ...(preview ? { preview } : {}) };
    }

    await this.flushWrites(job);

    if (job.mergedBytes <= INLINE_BYTES) {
      const { stdout, stderr } = await this.readFullStreams(job);
      return { ...summary, nextOffset, stdout, stderr };
    }

    const head = this.headText(job);
    const tail = this.tailText(job, TAIL_PREVIEW_BYTES);
    const omittedBytes = Math.max(0, job.mergedBytes - HEAD_PREVIEW_BYTES - TAIL_PREVIEW_BYTES);
    const preview = `${head}\n[... omitted ${omittedBytes} bytes ...]\n${tail}`;
    return { ...summary, nextOffset, preview, omittedBytes };
  }

  /** Reads the whole framed file (only reached when total output is within the inline budget). */
  private async readFullStreams(job: JobRecord): Promise<{ stdout: string; stderr: string }> {
    try {
      const buf = await readFile(join(job.dir, 'stream.bin'));
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let offset = 0;
      while (offset + FRAME_HEADER_BYTES <= buf.length) {
        const stream = buf[offset];
        const len = buf.readUInt32LE(offset + 1);
        const start = offset + FRAME_HEADER_BYTES;
        if (start + len > buf.length) break;
        const payload = buf.subarray(start, start + len);
        if (stream === STREAM_STDOUT) stdout.push(payload);
        else if (stream === STREAM_STDERR) stderr.push(payload);
        offset = start + len;
      }
      return { stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') };
    } catch {
      return { stdout: '', stderr: '' };
    }
  }

  // --------------------------------------------------------------------------- log reads

  private requireOwned(owner: RemoteJobOwner, jobId: string): JobRecord {
    const job = this.jobs.get(jobId);
    if (!job || !this.ownerMatches(job.owner, owner)) {
      throw new AppError('REMOTE_JOB_NOT_FOUND', `Remote job ${jobId} not found`, 404);
    }
    return job;
  }

  private ownerMatches(jobOwner: RemoteJobOwner, query: RemoteJobOwner): boolean {
    if (jobOwner.linkId !== query.linkId) return false;
    // An origin claim narrows the match; a link-level caller without origin sees the link's jobs.
    if (query.origin !== undefined && jobOwner.origin !== query.origin) return false;
    return true;
  }

  private projectionTotal(job: JobRecord, stream: RemoteLogStream): number {
    if (stream === 'stdout') return job.stdoutBytes;
    if (stream === 'stderr') return job.stderrBytes;
    return job.mergedBytes;
  }

  /** Seek to a frame boundary before the requested projection offset, then read that stream only. */
  private async scanFrames(
    job: JobRecord,
    stream: RemoteLogStream,
    offset: number,
    onFrame: (payload: Buffer, start: number) => boolean | void,
  ): Promise<void> {
    const checkpoint = job.logIndex.findLast(point => point[stream] <= offset);
    const selected = stream === 'merged' ? undefined : stream === 'stdout' ? STREAM_STDOUT : STREAM_STDERR;
    await this.flushWrites(job);
    const filePath = join(job.dir, 'stream.bin');
    let handle: FileHandle | undefined;
    try {
      handle = await open(filePath, 'r');
    } catch {
      return; // Spool already removed (revoke/evict); treat as empty.
    }
    try {
      const stat = await handle.stat();
      const buffer = Buffer.alloc(64 * 1024);
      let pending = Buffer.alloc(0);
      let cursor = checkpoint?.[stream] ?? 0;
      let position = checkpoint?.file ?? 0;
      while (position < stat.size) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) break;
        position += bytesRead;
        pending = pending.length ? Buffer.concat([pending, buffer.subarray(0, bytesRead)]) : Buffer.from(buffer.subarray(0, bytesRead));
        while (pending.length >= FRAME_HEADER_BYTES) {
          const id = pending[0];
          const len = pending.readUInt32LE(1);
          if (pending.length < FRAME_HEADER_BYTES + len) break;
          if (selected === undefined || id === selected) {
            const start = cursor;
            cursor += len;
            if (cursor > offset) {
              // A retained line or offset slice must not pin the whole read block for a tiny frame.
              const payload = Buffer.from(pending.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + len));
              if (onFrame(payload, start) === false) return;
            }
          }
          pending = pending.subarray(FRAME_HEADER_BYTES + len);
        }
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private async readOffset(job: JobRecord, stream: RemoteLogStream, query: RemoteJobLogQuery, stripAnsiEnabled: boolean): Promise<RemoteJobLogResult> {
    const totalBytes = this.projectionTotal(job, stream);
    const offset = clampInt(query.offset, 0, Number.MAX_SAFE_INTEGER, 0);
    const limit = clampInt(query.limit, 1, LINK_BUDGET.execReadMaxBytes, LINK_BUDGET.execReadDefaultBytes);
    const end = offset + limit;
    const parts: Buffer[] = [];
    let rawBytes = 0;

    await this.scanFrames(job, stream, offset, (payload, start) => {
      const lo = Math.max(0, offset - start);
      const hi = Math.min(payload.length, end - start);
      parts.push(payload.subarray(lo, hi));
      rawBytes += hi - lo;
      return rawBytes >= limit ? false : undefined;
    });

    const raw = Buffer.concat(parts);
    const content = stripAnsiEnabled ? stripAnsi(raw.toString('utf8')) : raw.toString('utf8');
    const nextOffset = offset + rawBytes;
    return {
      jobId: job.id,
      status: job.status,
      stream,
      mode: 'offset',
      content,
      offset,
      nextOffset,
      totalBytes,
      eof: nextOffset >= totalBytes || (job.logTruncated && rawBytes < limit),
      truncated: job.logTruncated,
    };
  }

  private async readTail(job: JobRecord, stream: RemoteLogStream, query: RemoteJobLogQuery, stripAnsiEnabled: boolean): Promise<RemoteJobLogResult> {
    const totalBytes = this.projectionTotal(job, stream);
    const tailLines = clampInt(query.tailLines, 1, TAIL_LINES_MAX, TAIL_LINES_DEFAULT);
    const byteCap = clampInt(query.limit, 1, LINK_BUDGET.execReadMaxBytes, LINK_BUDGET.execReadMaxBytes);
    const ring = new TailLines(tailLines, byteCap);
    const splitter = new LineSplitter();

    // Allow for CRLF normalization and one partial first line before the retained suffix.
    const needed = byteCap + tailLines + 2;
    if (stream === 'merged' && (job.logTruncated || job.tailBytes === totalBytes || job.tailBytes >= needed)) {
      splitter.push(Buffer.concat(job.tailParts, job.tailBytes), line => ring.add(line));
    } else {
      // Past the spool cap, logical counters keep advancing. Only seek from a known on-disk position.
      const end = job.logTruncated ? job.logIndex.at(-1)?.[stream] ?? 0 : totalBytes;
      await this.scanFrames(job, stream, Math.max(0, end - needed), payload => {
        splitter.push(payload, line => ring.add(line));
      });
    }
    splitter.finish(line => ring.add(line));

    let raw = ring.toBuffer();
    if (raw.length > byteCap) raw = raw.subarray(raw.length - byteCap);
    const content = stripAnsiEnabled ? stripAnsi(raw.toString('utf8')) : raw.toString('utf8');
    // Tail always reads to the logical end; nextOffset is the projection total.
    return {
      jobId: job.id,
      status: job.status,
      stream,
      mode: 'tail',
      content,
      offset: Math.max(0, totalBytes - raw.length),
      nextOffset: totalBytes,
      totalBytes,
      eof: true,
      truncated: job.logTruncated,
    };
  }

  private async readGrep(job: JobRecord, stream: RemoteLogStream, query: RemoteJobLogQuery, pattern: unknown, stripAnsiEnabled: boolean): Promise<RemoteJobLogResult> {
    if (typeof pattern !== 'string' || pattern.length === 0) {
      throw new AppError('INVALID_ARGUMENT', 'grep requires a non-empty pattern', 400);
    }
    if (pattern.length > PATTERN_MAX_CHARS) {
      throw new AppError('INVALID_ARGUMENT', `pattern exceeds ${PATTERN_MAX_CHARS} characters`, 400);
    }
    let regex: RegExp;
    try {
      regex = new RegExp(pattern);
    } catch (error) {
      throw new AppError('INVALID_ARGUMENT', `Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`, 400);
    }

    const contextLines = clampInt(query.contextLines, 0, CONTEXT_LINES_MAX, CONTEXT_LINES_DEFAULT);
    const maxMatches = clampInt(query.maxMatches, 1, MAX_MATCHES_MAX, MAX_MATCHES_DEFAULT);
    const byteCap = clampInt(query.limit, 1, LINK_BUDGET.execReadMaxBytes, LINK_BUDGET.execReadMaxBytes);
    const totalBytes = this.projectionTotal(job, stream);

    const native = this.muxBin && job.fileBytes >= LINK_BUDGET.execReadMaxBytes ? nativeLogPattern(pattern) : undefined;
    if (native && this.muxBin) {
      const fileBytes = job.fileBytes;
      await this.flushWrites(job);
      try {
        const { stdout } = await exec(this.muxBin, ['log-grep', join(job.dir, 'stream.bin')], {
          input: JSON.stringify({
            fileBytes, stream: stream === 'stdout' ? STREAM_STDOUT : stream === 'stderr' ? STREAM_STDERR : 0,
            pattern: native, contextLines, maxMatches, byteCap, stripAnsi: stripAnsiEnabled,
          }),
          timeout: LINK_BUDGET.execTimeoutDefaultMs,
          // JSON can escape a control byte as six characters. Leave room for the envelope.
          maxBuffer: LINK_BUDGET.execReadMaxBytes * 6 + LINK_BUDGET.execInlinePreviewBytes,
        });
        const result = JSON.parse(stdout) as { content: string; matches: number; truncated: boolean };
        if (typeof result.content === 'string' && Number.isInteger(result.matches) && typeof result.truncated === 'boolean') {
          return {
            jobId: job.id, status: job.status, stream, mode: 'grep',
            content: stripAnsiEnabled ? stripAnsi(result.content) : result.content,
            offset: 0, nextOffset: totalBytes, totalBytes, eof: true,
            truncated: job.logTruncated || result.truncated, matches: result.matches,
          };
        }
      } catch { /* Older mux binaries and unsupported expressions use the JS reader. */ }
    }

    const NEWLINE = Buffer.from('\n');
    const SEPARATOR = Buffer.from('--\n');
    const output: Buffer[] = [];
    let outputBytes = 0;
    let matches = 0;
    let truncated = false;
    let lineIndex = 0;
    let afterLeft = 0;
    let lastEmittedIndex = -1;
    const beforeRing: { index: number; line: Buffer }[] = [];
    let stopped = false;

    const appendLine = (index: number, line: Buffer): boolean => {
      // Before-context can overlap lines already emitted as trailing context; never duplicate.
      if (index <= lastEmittedIndex) return true;
      const needSep = lastEmittedIndex >= 0 && index > lastEmittedIndex + 1;
      const sepBytes = needSep ? SEPARATOR.length : 0;
      const avail = byteCap - outputBytes - sepBytes - 1;
      if (avail <= 0) return false;
      if (line.length > avail) truncated = true;
      const sized = line.length > avail ? line.subarray(0, avail) : line;
      if (needSep) {
        output.push(SEPARATOR);
        outputBytes += sepBytes;
      }
      output.push(sized, NEWLINE);
      outputBytes += sized.length + 1;
      lastEmittedIndex = index;
      return true;
    };

    const handleLine = (line: Buffer) => {
      if (stopped) return false;
      const index = lineIndex++;
      const text = line.toString('utf8');
      const matchText = stripAnsiEnabled ? stripAnsi(text) : text;
      const isMatch = regex.test(matchText);

      if (isMatch) {
        if (matches < maxMatches) {
          matches++;
          // Flush buffered before-context lines in chronological order.
          for (const item of beforeRing) {
            if (!appendLine(item.index, item.line)) { stopped = true; return; }
          }
          beforeRing.length = 0;
          if (!appendLine(index, line)) { stopped = true; return; }
          afterLeft = contextLines;
        } else {
          truncated = true;
          if (afterLeft > 0) {
            afterLeft--;
            if (!appendLine(index, line)) { stopped = true; return; }
          } else {
            stopped = true;
            return;
          }
        }
      } else if (afterLeft > 0) {
        afterLeft--;
        if (!appendLine(index, line)) { stopped = true; return; }
      }

      // Maintain the before-context ring for the next match.
      if (contextLines) {
        beforeRing.push({ index, line });
        if (beforeRing.length > contextLines) beforeRing.shift();
      }
    };

    const splitter = new LineSplitter();
    await this.scanFrames(job, stream, 0, payload => {
      splitter.push(payload, handleLine);
      if (stopped) return false;
    });
    if (!stopped) splitter.finish(handleLine);

    const raw = Buffer.concat(output);
    const content = stripAnsiEnabled ? stripAnsi(raw.toString('utf8')) : raw.toString('utf8');
    return {
      jobId: job.id,
      status: job.status,
      stream,
      mode: 'grep',
      content,
      offset: 0,
      nextOffset: totalBytes,
      totalBytes,
      eof: true,
      truncated: job.logTruncated || stopped || truncated,
      matches,
    };
  }

  // --------------------------------------------------------------------------- retention

  private async sweepStale(): Promise<void> {
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      return; // A missing/unreadable root is harmless; start() creates it per job.
    }
    await Promise.all(entries
      .filter(entry => entry.isDirectory())
      .map(entry => rm(join(this.root, entry.name), { recursive: true, force: true }).catch(() => undefined)));
  }

  private totalSpoolBytes(): number {
    let total = 0;
    for (const job of this.jobs.values()) total += job.fileBytes;
    return total;
  }

  private oldestFinished(): JobRecord | undefined {
    let oldest: JobRecord | undefined;
    for (const job of this.jobs.values()) {
      if (job.status === 'running' || job.endedAt === undefined) continue;
      if (!oldest || (job.endedAt ?? 0) < (oldest.endedAt ?? 0)) oldest = job;
    }
    return oldest;
  }

  private evict(): void {
    if (this.closed) return;
    const now = Date.now();

    // Age-based retention first.
    for (const job of [...this.jobs.values()]) {
      if (job.status !== 'running' && job.endedAt !== undefined && now - job.endedAt >= LINK_BUDGET.execJobRetentionMs) {
        this.removeRecord(job);
      }
    }

    // Tracked-count LRU: finished jobs only; active jobs are bounded by the concurrency quotas.
    while (this.jobs.size > LINK_BUDGET.execMaxJobsTracked) {
      const oldest = this.oldestFinished();
      if (!oldest) break;
      this.removeRecord(oldest);
    }

    // Total spool bytes LRU.
    let total = this.totalSpoolBytes();
    const byAge = [...this.jobs.values()]
      .filter(job => job.status !== 'running' && job.endedAt !== undefined)
      .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
    for (const job of byAge) {
      if (total <= LINK_BUDGET.execJobTotalSpoolBytes) break;
      total -= job.fileBytes;
      this.removeRecord(job);
    }
  }

  private removeRecord(job: JobRecord): void {
    if (job.removed) return;
    job.removed = true;
    this.clearJobTimers(job);
    this.destroyControlPipe(job);
    this.wakeWaiters(job);
    this.jobs.delete(job.id);
    job.subscribers.clear();
    job.waiters.clear();
    try { rmSync(job.dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
