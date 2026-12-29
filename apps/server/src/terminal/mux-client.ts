import { spawn } from 'node:child_process';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { TERMINAL_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { AppError } from '../errors.js';
import { terminalName } from './shared.js';

/**
 * Binary Unix domain socket framing protocol v1 for `riffet-mux`
 * (aligned byte-for-byte with `crates/riffet-mux/src/protocol.rs`).
 *
 * Frame layout:
 *   [payloadLen: u32le][kind: u8][reqId: u32le][payload: payloadLen bytes]
 *
 * `RES_BYTES` payload:
 *   [metaLen: u32le][metaJson: metaLen bytes][rawBytes]
 *
 * `EVT_OUTPUT` payload:
 *   [seq: u64le][outputRevision: u64le][lastOutputMonoMs: u64le][rawBytes]
 */
export const MUX_PROTOCOL_VERSION = 1;
export const FRAME_HEADER_BYTES = 9; // payloadLen (4) + kind (1) + reqId (4)
export const MAX_MUX_FRAME_BYTES = TERMINAL_BUDGET.snapshotInflateMaxBytes;
/** macOS `sun_path` limit is 104 bytes (Linux 108); stay strictly <= 100 bytes. */
export const MAX_UNIX_SOCKET_PATH_BYTES = 100;

export const MUX_FRAME_KIND = {
  REQ_JSON: 0x01,
  RES_JSON: 0x02,
  RES_BYTES: 0x03,
  INPUT_BYTES: 0x04,
  EVT_OUTPUT: 0x05,
  EVT_JSON: 0x06,
} as const;

export type MuxFrameKind = (typeof MUX_FRAME_KIND)[keyof typeof MUX_FRAME_KIND];

export interface MuxFrame {
  kind: MuxFrameKind;
  reqId: number;
  payload: Buffer;
}

export interface MuxResBytes<M = Record<string, unknown>> {
  meta: M;
  bytes: Buffer;
}

export interface MuxOutputEvent {
  seq: number;
  outputRevision: number;
  lastOutputMonoMs: number;
  data: Buffer;
}

export type MuxJsonEvent =
  | { event: 'meta' | 'metaChanged'; cwd?: string; foregroundCommand?: string; paneTitle?: string; fgCommand?: string; title?: string; passwordInput?: boolean }
  | { event: 'command_mark' | 'commandMark'; mark: 'A' | 'B' | 'C' | 'D' | string; exitCode?: number; outputRevision?: number }
  | { event: 'sync_frame'; outputRevision?: number; quietMs?: number }
  | { event: 'surface_frame'; reason?: 'sync_frame' | 'quiet' | 'max_interval' | string; frame: Record<string, unknown> }
  | { event: 'output_lagged'; seq?: number; droppedBytes?: number }
  | { event: 'command_block'; block: Record<string, unknown>; outputRevision?: number; passwordInput?: boolean }
  | { event: 'progress'; state: string; progress?: number | null; outputRevision?: number }
  | { event: 'notification'; title?: string; body?: string; outputRevision?: number; passwordInput?: boolean }
  | { event: 'bell'; count?: number; outputRevision?: number }
  | { event: 'clipboard_write'; location?: string; mime?: string; text?: string; byteLen?: number; truncated?: boolean; outputRevision?: number }
  | { event: 'unknown_sequence'; kind?: string; content?: string; truncated?: boolean; outputRevision?: number }
  | { event: 'exit'; exitCode?: number | null; signal?: number | string | null; outputRevision?: number }
  | { event: string; [key: string]: unknown };

export interface MuxSessionHandlers {
  output?: (event: MuxOutputEvent) => void;
  event?: (event: MuxJsonEvent) => void;
  close?: (error?: Error) => void;
}

export interface SpawnMuxDaemonOptions {
  bin: string;
  socketPath: string;
  stateDir: string;
  terminalId: string;
  deadRetentionMs?: number;
  cgroupRoot?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

/** Computes the Unix domain socket path for a `riffet-mux` terminal and enforces `<= 100` bytes. */
export function muxSocketPath(socketDirectory: string, terminalId: string): string {
  const sockPath = join(socketDirectory, `${terminalName(terminalId)}.sock`);
  if (Buffer.byteLength(sockPath, 'utf8') > MAX_UNIX_SOCKET_PATH_BYTES) {
    throw new AppError(
      'MUX_SOCKET_PATH_TOO_LONG',
      `Unix socket path exceeds ${MAX_UNIX_SOCKET_PATH_BYTES} bytes: ${sockPath}`,
      500,
    );
  }
  return sockPath;
}

/** Encodes a single v1 protocol frame into a Buffer (`[payloadLen: u32le][kind: u8][reqId: u32le][payload]`). */
export function encodeMuxFrame(kind: MuxFrameKind, reqId: number, payload: Uint8Array): Buffer {
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.byteLength);
  frame.writeUInt32LE(payload.byteLength, 0);
  frame.writeUInt8(kind, 4);
  frame.writeUInt32LE(reqId >>> 0, 5);
  if (payload.byteLength > 0) frame.set(payload, FRAME_HEADER_BYTES);
  return frame;
}

/** Encodes a `RES_BYTES` payload (`[metaLen: u32le][metaJson][rawBytes]`). */
export function encodeResBytesPayload(meta: Record<string, unknown>, rawBytes: Uint8Array): Buffer {
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  const out = Buffer.allocUnsafe(4 + metaBuf.length + rawBytes.byteLength);
  out.writeUInt32LE(metaBuf.length, 0);
  metaBuf.copy(out, 4);
  if (rawBytes.byteLength > 0) out.set(rawBytes, 4 + metaBuf.length);
  return out;
}

/** Decodes a `RES_BYTES` payload (`[metaLen: u32le][metaJson][rawBytes]`). */
export function decodeResBytesPayload<M = Record<string, unknown>>(payload: Buffer): MuxResBytes<M> {
  if (payload.length < 4) {
    throw new AppError('MUX_PROTOCOL_ERROR', 'RES_BYTES payload truncated', 503);
  }
  const metaLen = payload.readUInt32LE(0);
  if (payload.length < 4 + metaLen) {
    throw new AppError('MUX_PROTOCOL_ERROR', 'RES_BYTES metaLen exceeds payload', 503);
  }
  const meta = JSON.parse(payload.subarray(4, 4 + metaLen).toString('utf8')) as M;
  const bytes = Buffer.from(payload.subarray(4 + metaLen));
  return { meta, bytes };
}

function u64ToSafeNumber(value: bigint): number {
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
}

/** Decodes an `EVT_OUTPUT` payload: `[seq: u64le][outputRevision: u64le][lastOutputMonoMs: u64le][rawBytes]`. */
export function decodeOutputEvent(payload: Buffer): MuxOutputEvent {
  if (payload.length < 24) {
    return { seq: 0, outputRevision: 0, lastOutputMonoMs: 0, data: payload };
  }
  const seq = u64ToSafeNumber(payload.readBigUInt64LE(0));
  const outputRevision = u64ToSafeNumber(payload.readBigUInt64LE(8));
  const lastOutputMonoMs = u64ToSafeNumber(payload.readBigUInt64LE(16));
  return { seq, outputRevision, lastOutputMonoMs, data: payload.subarray(24) };
}

/** Streaming decoder for v1 binary frames across arbitrary socket read boundaries. */
export class MuxFrameDecoder {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  push(chunk: Buffer): MuxFrame[] {
    if (!chunk.length) return [];
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const frames: MuxFrame[] = [];
    let offset = 0;

    while (this.buffer.length - offset >= FRAME_HEADER_BYTES) {
      const payloadLen = this.buffer.readUInt32LE(offset);
      if (payloadLen > MAX_MUX_FRAME_BYTES) {
        this.buffer = Buffer.alloc(0);
        throw new Error(`Invalid riffet-mux frame payload length: ${payloadLen}`);
      }
      const frameLen = FRAME_HEADER_BYTES + payloadLen;
      if (this.buffer.length - offset < frameLen) break;

      const kind = this.buffer.readUInt8(offset + 4) as MuxFrameKind;
      const reqId = this.buffer.readUInt32LE(offset + 5);
      const payload = Buffer.from(this.buffer.subarray(offset + FRAME_HEADER_BYTES, offset + frameLen));
      frames.push({ kind, reqId, payload });
      offset += frameLen;
    }

    if (offset > 0) {
      this.buffer = offset === this.buffer.length ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(offset));
    }
    return frames;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}

/**
 * Spawns a detached `riffet-mux serve` daemon and resolves with its PID once stdout emits
 * `READY <pid>\n`, then unrefs the child and closes its stdio pipes so Node can exit cleanly.
 */
export function spawnMuxDaemon(options: SpawnMuxDaemonOptions): Promise<{ pid: number }> {
  const deadRetentionMs = options.deadRetentionMs ?? TERMINAL_BUDGET.muxDeadRetentionMs;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const args = [
    'serve',
    '--socket', options.socketPath,
    '--state-dir', options.stateDir,
    '--terminal-id', options.terminalId,
    '--dead-retention-ms', String(deadRetentionMs),
    ...(options.cgroupRoot ? ['--cgroup-root', options.cgroupRoot] : []),
  ];
  const daemonEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  delete daemonEnv.RIFFET_TERMINAL_CGROUP_ROOT;
  delete daemonEnv.RIFFET_TASK_CGROUP_ROOT;

  return new Promise<{ pid: number }>((resolve, reject) => {
    const child = spawn(options.bin, args, {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: daemonEnv,
    });

    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.removeAllListeners('error');
      child.removeAllListeners('exit');
      // Release pipe references so the parent Node process does not stay pinned to the daemon.
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const fail = (message: string, code = 'MUX_START_FAILED') => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new AppError(code, message, 503));
    };

    const timer = setTimeout(() => {
      const detail = stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 400)}` : '';
      fail(`Timed out waiting for riffet-mux READY handshake${detail}`);
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (settled) return;
      stdoutBuf += chunk;
      const nl = stdoutBuf.indexOf('\n');
      if (nl === -1) return;
      const line = stdoutBuf.slice(0, nl).trim();
      const match = /^READY\s+(\d+)$/.exec(line);
      if (!match) {
        fail(`Unexpected riffet-mux startup handshake: ${line.slice(0, 200)}`);
        return;
      }
      const pid = Number(match[1]);
      settled = true;
      cleanup();
      child.unref();
      resolve({ pid });
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderrBuf.length < 4096) stderrBuf += chunk;
    });

    child.once('error', error => {
      fail(`Failed to spawn riffet-mux: ${error.message}`);
    });

    child.once('exit', (code, signal) => {
      if (settled) return;
      const detail = stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 400)}` : '';
      fail(`riffet-mux exited before READY (code=${code ?? 'null'}, signal=${signal ?? 'null'})${detail}`);
    });
  });
}

interface PendingRequest {
  expectBytes: boolean;
  timer: NodeJS.Timeout;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  /** Invoked synchronously at the exact wire frame boundary before parsing subsequent frames in the same read. */
  onWireResolve?: (value: unknown) => void;
}

interface MuxJsonErrorBody {
  ok?: boolean;
  code?: string;
  message?: string;
  error?: string | { code?: string; message?: string };
  result?: unknown;
}

function unwrapJsonResponse<T>(raw: Buffer): T {
  const parsed = JSON.parse(raw.toString('utf8')) as MuxJsonErrorBody;
  if (parsed && typeof parsed === 'object' && parsed.ok === false) {
    const errObj = typeof parsed.error === 'object' && parsed.error ? parsed.error : undefined;
    const code = parsed.code ?? errObj?.code ?? 'MUX_COMMAND_FAILED';
    const message = parsed.message ?? errObj?.message ?? (typeof parsed.error === 'string' ? parsed.error : 'riffet-mux request failed');
    const missing = code === 'NOT_FOUND' || code === 'TERMINAL_NOT_FOUND' || code === 'PANE_DEAD';
    throw new AppError(code, message, missing ? 404 : 503, missing ? { missing: true } : undefined);
  }
  if (parsed && typeof parsed === 'object' && 'result' in parsed && parsed.ok === true) {
    return parsed.result as T;
  }
  return parsed as T;
}

export function muxTargetMissing(error: unknown): boolean {
  if (error instanceof AppError) {
    if (error.code === 'MUX_SOCKET_MISSING' || error.code === 'NOT_FOUND' || error.code === 'TERMINAL_NOT_FOUND') return true;
    return (error.details as { missing?: boolean } | undefined)?.missing === true;
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ECONNREFUSED';
}

/** Scoped to the original socket. A reconnect never inherits a pending submission. */
export interface MuxInputLease {
  readonly client: MuxSessionClient;
  readonly leaseId: number;
}

/** Persistent framed client connected to a single `riffet-mux` terminal Unix domain socket. */
export class MuxSessionClient {
  supportsInputLease = false;
  supportsPreserveOutput = false;
  private readonly decoder = new MuxFrameDecoder();
  private readonly pending = new Map<number, PendingRequest>();
  private nextReqId = 1;
  private closed = false;

  private constructor(
    private readonly socket: Socket,
    private handlers: MuxSessionHandlers = {},
  ) {
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', error => this.handleClose(error));
    socket.on('close', () => this.handleClose());
  }

  static connect(socketPath: string, handlers: MuxSessionHandlers = {}, timeoutMs = 5_000): Promise<MuxSessionClient> {
    return new Promise<MuxSessionClient>((resolve, reject) => {
      let settled = false;
      const socket = createConnection({ path: socketPath });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new AppError('MUX_CONNECT_TIMEOUT', `Timed out connecting to riffet-mux socket`, 503));
      }, timeoutMs);
      timer.unref?.();

      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(new MuxSessionClient(socket, handlers));
      });

      socket.once('error', error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        const errno = (error as NodeJS.ErrnoException).code;
        if (errno === 'ENOENT' || errno === 'ECONNREFUSED') {
          reject(new AppError('MUX_SOCKET_MISSING', `riffet-mux socket unavailable (${errno})`, 503, { missing: true }));
        } else {
          reject(new AppError('MUX_CONNECT_FAILED', `Failed to connect to riffet-mux: ${error.message}`, 503));
        }
      });
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  setHandlers(handlers: MuxSessionHandlers): void {
    this.handlers = handlers;
  }

  async acquireInput(): Promise<MuxInputLease> {
    const { leaseId } = await this.requestJson<{ leaseId: number }>('acquire_input', { timeoutMs: TERMINAL_BUDGET.muxInputLeaseMs });
    if (!Number.isSafeInteger(leaseId)) throw new AppError('TERMINAL_INTERACTION_STALE', 'Missing terminal input lease', 409);
    return { client: this, leaseId };
  }

  /** Sends a JSON request (`0x01 REQ_JSON`) and awaits a JSON response (`0x02 RES_JSON`). */
  requestJson<T>(op: string, params: Record<string, unknown> = {}, timeoutMs = 5_000): Promise<T> {
    return this.sendRequest<T>(MUX_FRAME_KIND.REQ_JSON, Buffer.from(JSON.stringify({ op, ...params }), 'utf8'), false, timeoutMs);
  }

  /**
   * Sends a JSON request (`0x01 REQ_JSON`) and awaits a `0x03 RES_BYTES` response (`{ meta, bytes }`),
   * with graceful fallback if the daemon replies with `0x02 RES_JSON`.
   *
   * When `onWireResolve` is supplied, it runs synchronously at the exact wire position of the response
   * frame before any following `EVT_OUTPUT` frame in the same socket read is dispatched.
   */
  requestBytes<M = Record<string, unknown>>(
    op: string,
    params: Record<string, unknown> = {},
    timeoutMs = 5_000,
    onWireResolve?: (value: MuxResBytes<M>) => void,
  ): Promise<MuxResBytes<M>> {
    return this.sendRequest<MuxResBytes<M>>(
      MUX_FRAME_KIND.REQ_JSON,
      Buffer.from(JSON.stringify({ op, ...params }), 'utf8'),
      true,
      timeoutMs,
      onWireResolve,
    );
  }

  /** Sends raw keyboard/input bytes (`0x04 INPUT_BYTES`) without waiting for a reply. */
  writeInput(bytes: Uint8Array): void {
    if (this.closed) {
      throw new AppError('MUX_DISCONNECTED', 'riffet-mux client is disconnected', 503);
    }
    this.socket.write(encodeMuxFrame(MUX_FRAME_KIND.INPUT_BYTES, 0, bytes));
  }

  /** Closes the Unix socket without terminating the remote `riffet-mux` daemon. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAll(new AppError('MUX_DISCONNECTED', 'riffet-mux client closed', 503));
    this.socket.destroy();
  }

  private sendRequest<T>(
    kind: MuxFrameKind,
    payload: Buffer,
    expectBytes: boolean,
    timeoutMs: number,
    onWireResolve?: (value: T) => void,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new AppError('MUX_DISCONNECTED', 'riffet-mux client is disconnected', 503));
    }
    const reqId = this.allocateReqId();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(reqId)) return;
        reject(new AppError('MUX_TIMEOUT', `riffet-mux request timed out after ${timeoutMs}ms`, 503));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(reqId, {
        expectBytes,
        timer,
        resolve: value => resolve(value as T),
        reject,
        ...(onWireResolve ? { onWireResolve: value => onWireResolve(value as T) } : {}),
      });

      try {
        this.socket.write(encodeMuxFrame(kind, reqId, payload));
      } catch (error) {
        this.pending.delete(reqId);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private allocateReqId(): number {
    const id = this.nextReqId;
    this.nextReqId = this.nextReqId >= 0x7fffffff ? 1 : this.nextReqId + 1;
    return id;
  }

  private onData(chunk: Buffer): void {
    let frames: MuxFrame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (error) {
      this.handleClose(error instanceof Error ? error : new Error(String(error)));
      this.socket.destroy();
      return;
    }

    for (const frame of frames) {
      this.dispatchFrame(frame);
    }
  }

  private dispatchFrame(frame: MuxFrame): void {
    if (frame.kind === MUX_FRAME_KIND.RES_JSON || frame.kind === MUX_FRAME_KIND.RES_BYTES) {
      const pending = this.pending.get(frame.reqId);
      if (!pending) return;
      this.pending.delete(frame.reqId);
      clearTimeout(pending.timer);
      if (frame.kind === MUX_FRAME_KIND.RES_BYTES) {
        try {
          const decoded = decodeResBytesPayload<MuxJsonErrorBody>(frame.payload);
          if (decoded.meta && typeof decoded.meta === 'object' && decoded.meta.ok === false) {
            const errObj = typeof decoded.meta.error === 'object' && decoded.meta.error ? decoded.meta.error : undefined;
            const code = decoded.meta.code ?? errObj?.code ?? 'MUX_COMMAND_FAILED';
            const message = decoded.meta.message ?? errObj?.message ?? (typeof decoded.meta.error === 'string' ? decoded.meta.error : 'riffet-mux request failed');
            const missing = code === 'NOT_FOUND' || code === 'TERMINAL_NOT_FOUND' || code === 'PANE_DEAD';
            throw new AppError(code, message, missing ? 404 : 503, missing ? { missing: true } : undefined);
          }
          const value = pending.expectBytes ? decoded : decoded.meta;
          pending.onWireResolve?.(value);
          pending.resolve(value);
        } catch (error) {
          pending.reject(error instanceof Error ? error : new Error(String(error)));
        }
        return;
      }
      try {
        const result = unwrapJsonResponse<Record<string, unknown>>(frame.payload);
        if (pending.expectBytes) {
          let bytes = Buffer.alloc(0);
          if (typeof result === 'string') {
            bytes = Buffer.from(result, 'base64');
          } else if (result && typeof result === 'object') {
            const raw = (result.seed ?? result.data) as string | undefined;
            if (typeof raw === 'string') {
              const encoding = (result.seedEncoding ?? result.encoding) === 'utf8' ? 'utf8' : 'base64';
              bytes = Buffer.from(raw, encoding);
            }
          }
          const value = { meta: result && typeof result === 'object' ? result : {}, bytes };
          pending.onWireResolve?.(value);
          pending.resolve(value);
        } else {
          pending.onWireResolve?.(result);
          pending.resolve(result);
        }
      } catch (error) {
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }

    if (frame.kind === MUX_FRAME_KIND.EVT_OUTPUT) {
      this.handlers.output?.(decodeOutputEvent(frame.payload));
      return;
    }

    if (frame.kind === MUX_FRAME_KIND.EVT_JSON) {
      try {
        const parsed = JSON.parse(frame.payload.toString('utf8')) as MuxJsonEvent;
        if (parsed && typeof parsed === 'object') this.handlers.event?.(parsed);
      } catch {
        // Ignore malformed event JSON rather than tearing down a live stream.
      }
    }
  }

  private handleClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAll(error ?? new AppError('MUX_DISCONNECTED', 'riffet-mux socket closed', 503));
    this.handlers.close?.(error);
  }

  private rejectAll(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }
}

/** Runs a single ephemeral JSON request over a short-lived Unix socket connection. */
export async function muxRequestOnce<T>(
  socketPath: string,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 5_000,
): Promise<T> {
  const client = await MuxSessionClient.connect(socketPath, {}, timeoutMs);
  try {
    return await client.requestJson<T>(method, params, timeoutMs);
  } finally {
    client.close();
  }
}

/** Runs a single ephemeral bytes request over a short-lived Unix socket connection. */
export async function muxRequestBytesOnce<M = Record<string, unknown>>(
  socketPath: string,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 5_000,
): Promise<MuxResBytes<M>> {
  const client = await MuxSessionClient.connect(socketPath, {}, timeoutMs);
  try {
    return await client.requestBytes<M>(method, params, timeoutMs);
  } finally {
    client.close();
  }
}
