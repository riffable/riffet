import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type WebSocket from 'ws';
import {
  LINK_BUDGET,
  TERMINAL_BUDGET,
  type RemoteShellCreateRequest,
  type RemoteShellSessionInfo,
} from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { sanitizeRemoteEnv } from './exec-sandbox.js';
import { padShellMessage, parseShellMessage } from './shell-padding.js';

/**
 * Host-scoped persistent, reconnectable interactive shell manager backed by detached
 * `riffet-mux serve` daemons over Unix domain sockets. Speaks the `riffet-mux` v1 binary framing
 * protocol directly so `links/` remains in the `base` layer without importing `terminal/`.
 */

export interface RemoteShellOwner { linkId: string; origin?: string }
export interface RemoteShellSessionManagerOptions { stateDir: string; muxBin?: string; deadRetentionMs?: number }

const MUX_PROTOCOL_VERSION = 1;
const FRAME_HEADER_BYTES = 9;
const MAX_MUX_FRAME_BYTES = TERMINAL_BUDGET.snapshotInflateMaxBytes;
const MAX_UNIX_SOCKET_PATH_BYTES = 100;
const DEFAULT_DEAD_RETENTION_MS = 300_000;
const SWEEP_INTERVAL_MS = 30_000;
const DEFAULT_SCROLLBACK_ROWS = 5_000;
const LOGIN_SHELL_NAMES = new Set(['bash', 'zsh', 'sh', 'dash', 'ash', 'ksh', 'fish', 'tcsh', 'csh']);
const KIND = { REQ_JSON: 0x01, RES_JSON: 0x02, RES_BYTES: 0x03, INPUT_BYTES: 0x04, EVT_OUTPUT: 0x05, EVT_JSON: 0x06 } as const;

type FrameKind = (typeof KIND)[keyof typeof KIND];
interface MuxFrame { kind: FrameKind; reqId: number; payload: Buffer }
interface MuxResBytes<M = Record<string, unknown>> { meta: M; bytes: Buffer }
interface MuxHandlers { output?: (data: Buffer) => void; event?: (event: Record<string, unknown>) => void; close?: (error?: Error) => void }
interface PendingReq { expectBytes: boolean; timer: NodeJS.Timeout; resolve: (value: unknown) => void; reject: (error: Error) => void; onWireResolve?: (value: unknown) => void }
interface MuxErrorEnvelope { ok?: boolean; code?: string; message?: string; error?: string | { code?: string; message?: string }; result?: unknown }

function encodeFrame(kind: FrameKind, reqId: number, payload: Uint8Array): Buffer {
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.byteLength);
  frame.writeUInt32LE(payload.byteLength, 0);
  frame.writeUInt8(kind, 4);
  frame.writeUInt32LE(reqId >>> 0, 5);
  if (payload.byteLength > 0) frame.set(payload, FRAME_HEADER_BYTES);
  return frame;
}

function muxErrorFrom(body: MuxErrorEnvelope): AppError | undefined {
  if (!body || typeof body !== 'object' || body.ok !== false) return undefined;
  const errObj = typeof body.error === 'object' && body.error ? body.error : undefined;
  const code = body.code ?? errObj?.code ?? 'MUX_COMMAND_FAILED';
  const message = body.message ?? errObj?.message ?? (typeof body.error === 'string' ? body.error : 'riffet-mux request failed');
  const missing = code === 'NOT_FOUND' || code === 'TERMINAL_NOT_FOUND' || code === 'PANE_DEAD';
  return new AppError(code, message, missing ? 404 : 503);
}

function decodeResBytes<M = Record<string, unknown>>(payload: Buffer): MuxResBytes<M> {
  if (payload.length < 4) throw new AppError('MUX_PROTOCOL_ERROR', 'Truncated riffet-mux bytes response', 503);
  const metaLen = payload.readUInt32LE(0);
  if (payload.length < 4 + metaLen) throw new AppError('MUX_PROTOCOL_ERROR', 'Invalid riffet-mux bytes header', 503);
  return {
    meta: JSON.parse(payload.subarray(4, 4 + metaLen).toString('utf8')) as M,
    bytes: Buffer.from(payload.subarray(4 + metaLen)),
  };
}

class MuxRpcClient {
  supportsPreserveOutput = false;
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private readonly pending = new Map<number, PendingReq>();
  private nextReqId = 1;
  private closed = false;

  private constructor(private readonly socket: Socket, private handlers: MuxHandlers = {}) {
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', error => this.handleClose(error));
    socket.on('close', () => this.handleClose());
  }

  static connect(socketPath: string, handlers: MuxHandlers = {}, timeoutMs = 5_000): Promise<MuxRpcClient> {
    return new Promise<MuxRpcClient>((resolveClient, reject) => {
      let settled = false;
      const socket = createConnection({ path: socketPath });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new AppError('MUX_CONNECT_TIMEOUT', 'Timed out connecting to remote shell daemon', 503));
      }, timeoutMs);
      timer.unref?.();
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveClient(new MuxRpcClient(socket, handlers));
      });
      socket.once('error', error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        const code = (error as NodeJS.ErrnoException).code;
        reject(code === 'ENOENT' || code === 'ECONNREFUSED'
          ? new AppError('REMOTE_SHELL_GONE', 'Remote shell daemon is no longer reachable', 404)
          : new AppError('MUX_CONNECT_FAILED', `Could not connect to remote shell daemon: ${error.message}`, 503));
      });
    });
  }

  get isClosed(): boolean { return this.closed; }
  setHandlers(handlers: MuxHandlers): void { this.handlers = handlers; }

  requestJson<T>(op: string, params: Record<string, unknown> = {}, timeoutMs = 5_000): Promise<T> {
    return this.send<T>(Buffer.from(JSON.stringify({ op, ...params }), 'utf8'), false, timeoutMs);
  }

  requestBytes<M = Record<string, unknown>>(
    op: string,
    params: Record<string, unknown> = {},
    timeoutMs = 10_000,
    onWireResolve?: (value: MuxResBytes<M>) => void,
  ): Promise<MuxResBytes<M>> {
    return this.send<MuxResBytes<M>>(Buffer.from(JSON.stringify({ op, ...params }), 'utf8'), true, timeoutMs, onWireResolve);
  }

  writeInput(bytes: Uint8Array): boolean {
    if (this.closed || !bytes.byteLength) return true;
    if (this.socket.writableLength + bytes.byteLength > LINK_BUDGET.relayBufferBytes) return false;
    this.socket.write(encodeFrame(KIND.INPUT_BYTES, 0, bytes));
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAll(new AppError('MUX_DISCONNECTED', 'Remote shell socket closed', 503));
    this.socket.destroy();
  }

  private send<T>(payload: Buffer, expectBytes: boolean, timeoutMs: number, onWireResolve?: (value: T) => void): Promise<T> {
    if (this.closed) return Promise.reject(new AppError('MUX_DISCONNECTED', 'Remote shell socket closed', 503));
    const reqId = this.nextReqId;
    this.nextReqId = this.nextReqId >= 0x7fffffff ? 1 : this.nextReqId + 1;
    return new Promise<T>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(reqId)) rejectReq(new AppError('MUX_TIMEOUT', `Remote shell RPC timed out after ${timeoutMs}ms`, 503));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(reqId, {
        expectBytes, timer, resolve: v => resolveReq(v as T), reject: rejectReq,
        ...(onWireResolve ? { onWireResolve: v => onWireResolve(v as T) } : {}),
      });
      try {
        this.socket.write(encodeFrame(KIND.REQ_JSON, reqId, payload));
      } catch (error) {
        this.pending.delete(reqId);
        clearTimeout(timer);
        rejectReq(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private onData(chunk: Buffer): void {
    if (!chunk.length) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const frames: MuxFrame[] = [];
    let offset = 0;
    while (this.buffer.length - offset >= FRAME_HEADER_BYTES) {
      const payloadLen = this.buffer.readUInt32LE(offset);
      if (payloadLen > MAX_MUX_FRAME_BYTES) {
        this.buffer = Buffer.alloc(0);
        this.handleClose(new Error(`Invalid riffet-mux frame length: ${payloadLen}`));
        this.socket.destroy();
        return;
      }
      const total = FRAME_HEADER_BYTES + payloadLen;
      if (this.buffer.length - offset < total) break;
      frames.push({
        kind: this.buffer.readUInt8(offset + 4) as FrameKind,
        reqId: this.buffer.readUInt32LE(offset + 5),
        payload: Buffer.from(this.buffer.subarray(offset + FRAME_HEADER_BYTES, offset + total)),
      });
      offset += total;
    }
    if (offset > 0) this.buffer = offset === this.buffer.length ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(offset));
    for (const frame of frames) this.dispatch(frame);
  }

  private dispatch(frame: MuxFrame): void {
    if (frame.kind === KIND.RES_JSON || frame.kind === KIND.RES_BYTES) {
      const entry = this.pending.get(frame.reqId);
      if (!entry) return;
      this.pending.delete(frame.reqId);
      clearTimeout(entry.timer);
      try {
        if (frame.kind === KIND.RES_BYTES) {
          const decoded = decodeResBytes<MuxErrorEnvelope>(frame.payload);
          const err = muxErrorFrom(decoded.meta);
          if (err) throw err;
          const val = entry.expectBytes ? decoded : decoded.meta;
          entry.onWireResolve?.(val);
          entry.resolve(val);
        } else {
          const parsed = JSON.parse(frame.payload.toString('utf8')) as MuxErrorEnvelope;
          const err = muxErrorFrom(parsed);
          if (err) throw err;
          const result = (parsed && typeof parsed === 'object' && parsed.ok === true && 'result' in parsed ? parsed.result : parsed) as Record<string, unknown>;
          const val = entry.expectBytes ? { meta: result && typeof result === 'object' ? result : {}, bytes: Buffer.alloc(0) } : result;
          entry.onWireResolve?.(val);
          entry.resolve(val);
        }
      } catch (error) {
        entry.reject(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }
    if (frame.kind === KIND.EVT_OUTPUT) {
      const data = frame.payload.length >= 24 ? frame.payload.subarray(24) : frame.payload;
      if (data.length) this.handlers.output?.(data);
    } else if (frame.kind === KIND.EVT_JSON) {
      try {
        const parsed = JSON.parse(frame.payload.toString('utf8')) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') this.handlers.event?.(parsed);
      } catch { /* Ignore malformed event JSON. */ }
    }
  }

  private handleClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAll(error ?? new AppError('MUX_DISCONNECTED', 'Remote shell socket closed', 503));
    this.handlers.close?.(error);
  }

  private rejectAll(error: Error): void {
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    this.pending.clear();
  }
}

function spawnMuxDaemon(options: { bin: string; socketPath: string; stateDir: string; terminalId: string; deadRetentionMs: number }): Promise<{ pid: number }> {
  const args = [
    'serve', '--socket', options.socketPath, '--state-dir', options.stateDir,
    '--terminal-id', options.terminalId, '--dead-retention-ms', String(options.deadRetentionMs),
  ];
  const env: NodeJS.ProcessEnv = sanitizeRemoteEnv(process.env);
  delete env.RIFFET_TERMINAL_CGROUP_ROOT;
  delete env.RIFFET_TASK_CGROUP_ROOT;

  return new Promise<{ pid: number }>((resolveDaemon, rejectDaemon) => {
    const child = spawn(options.bin, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    let settled = false, stdoutBuf = '', stderrBuf = '';
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.removeAllListeners('error');
      child.removeAllListeners('exit');
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      rejectDaemon(new AppError('MUX_START_FAILED', message, 503));
    };
    const timer = setTimeout(() => fail(`Timed out waiting for riffet-mux READY${stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 300)}` : ''}`), 5_000);
    timer.unref?.();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (settled) return;
      stdoutBuf += chunk;
      const nl = stdoutBuf.indexOf('\n');
      if (nl === -1) return;
      const match = /^READY\s+(\d+)$/.exec(stdoutBuf.slice(0, nl).trim());
      if (!match) { fail(`Unexpected riffet-mux handshake: ${stdoutBuf.slice(0, nl).slice(0, 200)}`); return; }
      settled = true;
      cleanup();
      child.unref();
      resolveDaemon({ pid: Number(match[1]) });
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { if (stderrBuf.length < 4096) stderrBuf += chunk; });
    child.once('error', error => fail(`Failed to spawn riffet-mux: ${error.message}`));
    child.once('exit', (code, signal) => fail(`riffet-mux exited before READY (code=${code ?? 'null'}, signal=${signal ?? 'null'})${stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 300)}` : ''}`));
  });
}

function resolveShellCwd(raw?: string): string {
  const home = homedir();
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === '~') return home;
  const expanded = trimmed.startsWith('~/') ? resolve(home, trimmed.slice(2)) : isAbsolute(trimmed) ? resolve(trimmed) : resolve(home, trimmed);
  let stats;
  try { stats = statSync(expanded); } catch { throw new AppError('INVALID_PATH', `Directory does not exist: ${expanded}`, 400); }
  if (!stats.isDirectory()) throw new AppError('INVALID_PATH', `Not a directory: ${expanded}`, 400);
  return expanded;
}

function resolveUserShell(requested?: string): { command: string; args: string[] } {
  let command: string;
  if (requested !== undefined) {
    const trimmed = requested.trim();
    if (!trimmed || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) throw new AppError('INVALID_INPUT', 'shell must be a valid executable path', 400);
    if (isAbsolute(trimmed)) {
      if (!existsSync(trimmed)) throw new AppError('INVALID_INPUT', `Shell not found: ${trimmed}`, 400);
      command = trimmed;
    } else {
      const found = [`/bin/${trimmed}`, `/usr/bin/${trimmed}`, `/usr/local/bin/${trimmed}`].find(existsSync);
      if (!found) throw new AppError('INVALID_INPUT', `Shell not found: ${trimmed}`, 400);
      command = found;
    }
  } else {
    const env = process.env.SHELL?.trim();
    command = env && existsSync(env) ? env : existsSync('/bin/zsh') ? '/bin/zsh' : existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
  }
  const base = basename(command).replace(/^-/, '').toLowerCase();
  return { command, args: LOGIN_SHELL_NAMES.has(base) ? ['-l'] : [] };
}

const clampDim = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.trunc(value))) : fallback;

const wsRawToBuffer = (raw: WebSocket.RawData): Buffer =>
  Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);

const extractExitCode = (ev: Record<string, unknown>): number | null =>
  typeof ev.exitCode === 'number' && Number.isFinite(ev.exitCode)
    ? Math.trunc(ev.exitCode)
    : typeof ev.signal === 'number' && ev.signal > 0 ? 128 + Math.trunc(ev.signal) : null;

interface ShellAttachment { ws: WebSocket; mux: MuxRpcClient; detach: (code?: number, reason?: string) => void }
interface ShellRecord {
  id: string; owner: RemoteShellOwner; dir: string; socketPath: string; fallbackSocket: boolean;
  daemonPid: number; childPid?: number; cwd: string; shell: string; cols: number; rows: number; label?: string;
  status: 'running' | 'exited'; exitCode: number | null; createdAt: string; lastActivityAt: string;
  exitedAtMs?: number; slotReleased: boolean; monitor?: MuxRpcClient; attachments: Set<ShellAttachment>;
}

export class RemoteShellSessionManager {
  private readonly stateDir: string;
  private readonly root: string;
  private readonly muxBin?: string;
  private readonly deadRetentionMs: number;
  private readonly sessions = new Map<string, ShellRecord>();
  private readonly activeByLink = new Map<string, number>();
  private readonly revocationGen = new Map<string, number>();
  private activeTotal = 0;
  private fallbackSocketDir?: string;
  private readonly sweepTimer: NodeJS.Timeout;
  private closed = false;

  constructor(options: RemoteShellSessionManagerOptions) {
    this.stateDir = options.stateDir;
    this.root = join(options.stateDir, 'remote-shells');
    this.muxBin = options.muxBin;
    this.deadRetentionMs = options.deadRetentionMs ?? DEFAULT_DEAD_RETENTION_MS;
    this.sweepTimer = setInterval(() => { this.evictExpired(); }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  supportsPersistentShell(): boolean {
    return process.platform !== 'win32' && Boolean(this.muxBin);
  }

  async create(owner: RemoteShellOwner, req: RemoteShellCreateRequest = {}): Promise<RemoteShellSessionInfo> {
    if (this.closed) throw new AppError('SERVER_CLOSING', 'Server is shutting down', 503);
    if (!this.supportsPersistentShell() || !this.muxBin) {
      throw new AppError('REMOTE_PTY_UNAVAILABLE', process.platform === 'win32'
        ? 'Persistent remote shells are not supported on Windows'
        : 'Persistent remote shells require riffet-mux on the target server', 501);
    }
    if (req.cwd !== undefined && typeof req.cwd !== 'string') throw new AppError('INVALID_INPUT', 'cwd must be a string', 400);
    if (req.shell !== undefined && typeof req.shell !== 'string') throw new AppError('INVALID_INPUT', 'shell must be a string', 400);
    if (req.label !== undefined && typeof req.label !== 'string') throw new AppError('INVALID_INPUT', 'label must be a string', 400);

    const cwd = resolveShellCwd(req.cwd);
    const { command: shell, args: shellArgs } = resolveUserShell(req.shell);
    const cols = clampDim(req.cols, 20, 400, 120);
    const rows = clampDim(req.rows, 5, 200, 36);
    const label = req.label?.trim().slice(0, 120) || undefined;

    const gen = this.revocationGen.get(owner.linkId) ?? 0;
    const assertActive = () => {
      if (this.closed || (this.revocationGen.get(owner.linkId) ?? 0) !== gen) {
        throw new AppError('LINK_REVOKED', this.closed ? 'Server is shutting down' : 'Link was revoked', 403);
      }
    };

    this.acquireSlot(owner.linkId);
    const id = `sh_${randomBytes(6).toString('hex')}`;
    const dir = join(this.root, id);
    let socketPath = join(dir, 'mux.sock');
    let fallbackSocket = false;
    let daemonPid: number | undefined;
    let monitor: MuxRpcClient | undefined;
    let paneCreated = false;

    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (Buffer.byteLength(socketPath, 'utf8') > MAX_UNIX_SOCKET_PATH_BYTES) {
        const fallbackDir = this.ensureFallbackSocketDir();
        socketPath = join(fallbackDir, `${id}.sock`);
        fallbackSocket = true;
      }

      ({ pid: daemonPid } = await spawnMuxDaemon({
        bin: this.muxBin, socketPath, stateDir: this.stateDir, terminalId: id, deadRetentionMs: this.deadRetentionMs,
      }));
      assertActive();

      monitor = await this.connectAndHello(socketPath, id, daemonPid);
      assertActive();

      const sanitized = sanitizeRemoteEnv(process.env);
      delete sanitized.RIFFET_TERMINAL_CGROUP_ROOT;
      delete sanitized.RIFFET_TASK_CGROUP_ROOT;
      const childEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(sanitized)) if (typeof v === 'string') childEnv[k] = v;
      childEnv.TERM = childEnv.TERM || 'xterm-256color';

      const created = await monitor.requestJson<{ pid?: number; childPid?: number }>('create', {
        terminalId: id, command: shell, args: shellArgs, cwd, cols, rows, env: childEnv,
        scrollbackMaxBytes: TERMINAL_BUDGET.muxScrollbackBytesShell,
        scrollbackMaxLines: TERMINAL_BUDGET.muxScrollbackLinesShell,
      }, 10_000);
      paneCreated = true;
      assertActive();

      const nowIso = new Date().toISOString();
      const childPid = created.childPid ?? created.pid;
      const record: ShellRecord = {
        id, owner: { linkId: owner.linkId, ...(owner.origin ? { origin: owner.origin } : {}) },
        dir, socketPath, fallbackSocket, daemonPid, ...(childPid && childPid > 0 ? { childPid } : {}),
        cwd, shell, cols, rows, ...(label ? { label } : {}),
        status: 'running', exitCode: null, createdAt: nowIso, lastActivityAt: nowIso,
        slotReleased: false, monitor, attachments: new Set(),
      };
      monitor.setHandlers({
        event: ev => this.onMonitorEvent(record, ev),
        close: () => { if (record.status === 'running') this.markExited(record, record.exitCode); },
      });
      this.sessions.set(id, record);
      return this.toInfo(record);
    } catch (error) {
      this.releaseSlotForLink(owner.linkId);
      if (paneCreated && monitor && !monitor.isClosed) {
        await monitor.requestJson('kill', { signal: 'SIGTERM', graceMs: 500 }, 1_500).catch(() => undefined);
        await monitor.requestJson('ack_destroy', {}, 1_000).catch(() => undefined);
      }
      monitor?.close();
      if (daemonPid) try { process.kill(daemonPid, 'SIGKILL'); } catch { /* gone */ }
      await this.cleanupPaths(dir, fallbackSocket ? socketPath : undefined);
      if (this.closed && this.fallbackSocketDir) {
        const leftover = this.fallbackSocketDir;
        this.fallbackSocketDir = undefined;
        await rm(leftover, { recursive: true, force: true }).catch(() => undefined);
      }
      throw error;
    }
  }

  list(owner: RemoteShellOwner): RemoteShellSessionInfo[] {
    this.evictExpired();
    return [...this.sessions.values()]
      .filter(record => record.owner.linkId === owner.linkId)
      .map(record => this.toInfo(record))
      .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  }

  async kill(owner: RemoteShellOwner, id: string): Promise<{ stopped: boolean }> {
    await this.destroyRecord(this.requireOwned(owner, id), 1000, 'Shell terminated');
    return { stopped: true };
  }

  async attachSocket(
    owner: RemoteShellOwner,
    id: string,
    ws: WebSocket,
    onRevoke: (cb: () => void) => () => void,
    options?: { cols?: number; rows?: number },
  ): Promise<void> {
    let record: ShellRecord;
    try {
      record = this.requireOwned(owner, id);
    } catch (error) {
      if (ws.readyState === 1) ws.send(padShellMessage({ type: 'error', message: error instanceof Error ? error.message : 'Remote shell session not found' }));
      ws.close(1008, 'REMOTE_SHELL_NOT_FOUND');
      return;
    }
    if (record.status === 'exited') {
      if (ws.readyState === 1) ws.send(padShellMessage({ type: 'exit', exitCode: record.exitCode ?? 0 }));
      ws.close(1000);
      return;
    }

    let revoked = false;
    let detachActive: ((code?: number, reason?: string) => void) | undefined;
    const unwatch = onRevoke(() => {
      revoked = true;
      if (detachActive) {
        detachActive(4003, 'Link revoked');
      } else if (ws.readyState === 1) {
        try { ws.close(4003, 'Link revoked'); } catch { /* closed */ }
      }
    });

    let mux: MuxRpcClient;
    try {
      mux = await this.connectAndHello(record.socketPath, record.id, record.daemonPid);
    } catch (error) {
      unwatch();
      if (!revoked && ws.readyState === 1) {
        ws.send(padShellMessage({ type: 'error', message: error instanceof Error ? error.message : 'Unable to attach to remote shell' }));
        ws.close(1011, 'REMOTE_SHELL_UNAVAILABLE');
      }
      return;
    }
    if (revoked || this.closed || this.sessions.get(id) !== record) {
      unwatch();
      mux.close();
      if (ws.readyState === 1) {
        const code = revoked ? 4003 : this.closed ? 1001 : 1008;
        const reason = revoked ? 'Link revoked' : this.closed ? 'Server shutting down' : 'REMOTE_SHELL_NOT_FOUND';
        try { ws.close(code, reason); } catch { /* closed */ }
      }
      return;
    }
    if (record.status !== 'running') {
      unwatch();
      mux.close();
      if (ws.readyState === 1) {
        ws.send(padShellMessage({ type: 'exit', exitCode: record.exitCode ?? 0 }));
        try { ws.close(1000); } catch { /* closed */ }
      }
      return;
    }
    if (ws.readyState !== 1) {
      unwatch();
      mux.close();
      return;
    }

    const decoder = new StringDecoder('utf8');
    let detached = false;

    const sendFrame = (payload: Record<string, unknown>) => {
      if (detached || ws.readyState !== 1) return;
      if (ws.bufferedAmount > LINK_BUDGET.relayBufferBytes) {
        detach(1013, 'Remote shell output exceeded buffer limit');
        return;
      }
      ws.send(padShellMessage(payload));
    };

    const detach = (closeCode?: number, closeReason?: string) => {
      if (detached) return;
      detached = true;
      record.attachments.delete(attachment);
      unwatch();
      ws.off('message', onMessage);
      ws.off('close', onWsClose);
      ws.off('error', onWsClose);
      // Unsubscribe this viewer only; leave the persistent riffet-mux daemon running.
      if (!mux.isClosed) void mux.requestJson('unsubscribe', {}, 1_000).catch(() => undefined).finally(() => mux.close());
      if (closeCode !== undefined && ws.readyState === 1) try { ws.close(closeCode, closeReason); } catch { /* closed */ }
    };
    detachActive = detach;

    const attachment: ShellAttachment = { ws, mux, detach };
    record.attachments.add(attachment);
    record.lastActivityAt = new Date().toISOString();
    const onWsClose = () => detach();

    const onMessage = (raw: WebSocket.RawData) => {
      if (detached) return;
      const msg = parseShellMessage(wsRawToBuffer(raw));
      if (!msg) return;
      if (msg.type === 'input' && typeof msg.data === 'string' && msg.data.length > 0) {
        record.lastActivityAt = new Date().toISOString();
        if (!mux.writeInput(Buffer.from(msg.data, 'utf8'))) {
          detach(1013, 'Remote shell input exceeded buffer limit');
          return;
        }
      } else if (msg.type === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
        record.cols = clampDim(msg.cols, 20, 400, record.cols);
        record.rows = clampDim(msg.rows, 5, 200, record.rows);
        record.lastActivityAt = new Date().toISOString();
        void mux.requestJson('resize', { cols: record.cols, rows: record.rows }, 3_000).catch(() => undefined);
      }
    };

    mux.setHandlers({
      output: data => {
        record.lastActivityAt = new Date().toISOString();
        const text = decoder.write(data);
        if (text) sendFrame({ type: 'output', data: text });
      },
      event: ev => {
        if (ev.event !== 'exit') return;
        const tail = decoder.end();
        if (tail) sendFrame({ type: 'output', data: tail });
        const exitCode = extractExitCode(ev);
        this.markExited(record, exitCode);
        sendFrame({ type: 'exit', exitCode: exitCode ?? 0 });
        detach(1000);
      },
      close: () => {
        if (detached) return;
        const tail = decoder.end();
        if (tail) sendFrame({ type: 'output', data: tail });
        if (record.status === 'exited') { sendFrame({ type: 'exit', exitCode: record.exitCode ?? 0 }); detach(1000); }
        else detach(1011, 'Remote shell daemon closed');
      },
    });

    ws.on('message', onMessage);
    ws.once('close', onWsClose);
    ws.once('error', onWsClose);

    try {
      if (options?.cols !== undefined && options?.rows !== undefined) {
        record.cols = clampDim(options.cols, 20, 400, record.cols);
        record.rows = clampDim(options.rows, 5, 200, record.rows);
        await mux.requestJson('resize', { cols: record.cols, rows: record.rows }, 3_000).catch(() => undefined);
      }
      await mux.requestBytes<{ paneDead?: boolean; exitCode?: number | null; signal?: number | null }>('subscribe', {
        wantSeed: true,
        ...(mux.supportsPreserveOutput ? { preserveOutput: true } : {}),
        maxScrollbackRows: DEFAULT_SCROLLBACK_ROWS,
        streamMode: 'raw',
      }, 10_000, ({ meta, bytes }) => {
        if (bytes.length) {
          const text = decoder.write(bytes);
          if (text) sendFrame({ type: 'output', data: text });
        }
        if (meta.paneDead === true) {
          const tail = decoder.end();
          if (tail) sendFrame({ type: 'output', data: tail });
          const exitCode = extractExitCode(meta as Record<string, unknown>);
          this.markExited(record, exitCode);
          sendFrame({ type: 'exit', exitCode: exitCode ?? 0 });
          detach(1000);
        }
      });
    } catch (error) {
      sendFrame({ type: 'error', message: error instanceof Error ? error.message : 'Failed to subscribe to remote shell' });
      detach(1011, 'Subscribe failed');
    }
  }

  async revokeLink(linkId: string): Promise<void> {
    this.revocationGen.set(linkId, (this.revocationGen.get(linkId) ?? 0) + 1);
    const owned = [...this.sessions.values()].filter(record => record.owner.linkId === linkId);
    await Promise.allSettled(owned.map(record => this.destroyRecord(record, 4003, 'Link revoked')));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.sweepTimer);
    await Promise.allSettled([...this.sessions.values()].map(record => this.destroyRecord(record, 1001, 'Server shutting down')));
    if (this.fallbackSocketDir) {
      const dir = this.fallbackSocketDir;
      this.fallbackSocketDir = undefined;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private ensureFallbackSocketDir(): string {
    if (this.fallbackSocketDir && existsSync(this.fallbackSocketDir)) return this.fallbackSocketDir;
    const dir = mkdtempSync(join(tmpdir(), 'riffet-rsh-'));
    chmodSync(dir, 0o700);
    this.fallbackSocketDir = dir;
    return dir;
  }

  private async connectAndHello(socketPath: string, expectedId: string, expectedPid?: number): Promise<MuxRpcClient> {
    const client = await MuxRpcClient.connect(socketPath, {}, 5_000);
    try {
      const hello = await client.requestJson<{ terminalId: string; pid: number; protocolVersion: number; capabilities?: string[] }>(
        'hello', { protocol: MUX_PROTOCOL_VERSION, role: 'server' }, 5_000,
      );
      if (hello.terminalId !== expectedId || hello.protocolVersion !== MUX_PROTOCOL_VERSION
        || (expectedPid !== undefined && hello.pid !== expectedPid)) {
        throw new AppError('MUX_TARGET_CHANGED', 'Remote shell daemon identity mismatch', 409);
      }
      client.supportsPreserveOutput = hello.capabilities?.includes('preserve_output_on_seed') === true;
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  private requireOwned(owner: RemoteShellOwner, id: string): ShellRecord {
    const record = this.sessions.get(id);
    if (!record || record.owner.linkId !== owner.linkId) {
      throw new AppError('REMOTE_SHELL_NOT_FOUND', `Remote shell session not found: ${id}`, 404);
    }
    return record;
  }

  private acquireSlot(linkId: string): void {
    const perLink = this.activeByLink.get(linkId) ?? 0;
    if (this.activeTotal >= LINK_BUDGET.execConcurrent || perLink >= LINK_BUDGET.execConcurrentPerLink) {
      throw new AppError('REMOTE_EXEC_BUSY', 'Too many concurrent remote shells on this server', 429);
    }
    this.activeTotal++;
    this.activeByLink.set(linkId, perLink + 1);
  }

  private releaseSlotForLink(linkId: string): void {
    this.activeTotal = Math.max(0, this.activeTotal - 1);
    const current = this.activeByLink.get(linkId) ?? 0;
    if (current <= 1) this.activeByLink.delete(linkId);
    else this.activeByLink.set(linkId, current - 1);
  }

  private releaseSlot(record: ShellRecord): void {
    if (record.slotReleased) return;
    record.slotReleased = true;
    this.releaseSlotForLink(record.owner.linkId);
  }

  private onMonitorEvent(record: ShellRecord, ev: Record<string, unknown>): void {
    if (ev.event === 'meta' || ev.event === 'metaChanged') {
      if (typeof ev.cwd === 'string' && ev.cwd.trim()) record.cwd = ev.cwd.trim();
      record.lastActivityAt = new Date().toISOString();
    } else if (ev.event === 'exit') {
      this.markExited(record, extractExitCode(ev));
    }
  }

  private markExited(record: ShellRecord, exitCode: number | null): void {
    if (record.status === 'exited') return;
    record.status = 'exited';
    record.exitCode = exitCode;
    record.exitedAtMs = Date.now();
    record.lastActivityAt = new Date().toISOString();
    this.releaseSlot(record);
    record.monitor?.close();
    record.monitor = undefined;
  }

  private async destroyRecord(record: ShellRecord, closeCode: number, closeReason: string): Promise<void> {
    this.sessions.delete(record.id);
    this.releaseSlot(record);
    for (const attachment of [...record.attachments]) attachment.detach(closeCode, closeReason);

    const activeMonitor = record.monitor && !record.monitor.isClosed ? record.monitor : undefined;
    record.monitor = undefined;
    const killer = activeMonitor ?? await MuxRpcClient.connect(record.socketPath, {}, 1_500).catch(() => undefined);
    try {
      if (killer && !killer.isClosed) {
        await killer.requestJson('kill', { signal: 'SIGTERM', graceMs: 1_500 }, 3_500).catch(() => undefined);
        await killer.requestJson('ack_destroy', {}, 1_500).catch(() => undefined);
      }
    } finally {
      killer?.close();
    }
    try { process.kill(record.daemonPid, 'SIGKILL'); } catch { /* gone */ }
    await this.cleanupPaths(record.dir, record.fallbackSocket ? record.socketPath : undefined);
  }

  private evictExpired(): void {
    const now = Date.now();
    for (const record of [...this.sessions.values()]) {
      if (record.status === 'exited' && record.exitedAtMs !== undefined && now - record.exitedAtMs >= this.deadRetentionMs) {
        void this.destroyRecord(record, 1000, 'Session expired').catch(() => undefined);
      }
    }
  }

  private async cleanupPaths(dir: string, fallbackSocket?: string): Promise<void> {
    if (fallbackSocket) await rm(fallbackSocket, { force: true }).catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  private toInfo(record: ShellRecord): RemoteShellSessionInfo {
    return {
      id: record.id, cwd: record.cwd, shell: record.shell, cols: record.cols, rows: record.rows,
      ...(record.childPid ? { pid: record.childPid } : {}),
      status: record.status, ...(record.status === 'exited' ? { exitCode: record.exitCode } : {}),
      attachedClients: record.attachments.size, createdAt: record.createdAt, lastActivityAt: record.lastActivityAt,
      ...(record.label ? { label: record.label } : {}),
    };
  }
}
