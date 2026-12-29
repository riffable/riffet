import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { CodeLocation, CodeIndexStatus, CodeModule, CodeOutline, CodeSymbol, CodeSymbolResults, SearchHit, SearchResults } from '../../../../packages/contracts/src/index.js';
import { CHANGES_BUDGET, CODE_INDEX_BUDGET, WORKSPACE_INDEX_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { supportedChangesFormat } from '../changes/client.js';
import { AppError } from '../errors.js';
import type { DefinitionLines, DefinitionScan, IndexedReferences, ReferenceScan } from './code-nav.js';
import type { SearchOptions } from './search-options.js';
import type { Declaration } from './symbols/store.js';

/**
 * Framed Unix domain socket RPC client for `crates/riffet-index`
 * (9-byte header aligned with `riffet-mux`: `[payloadLen: u32le][kind: u8][reqId: u32le][payload]`).
 */
export const INDEX_PROTOCOL_VERSION = 1;
const FRAME_HEADER_BYTES = 9;
const MAX_FRAME_BYTES = WORKSPACE_INDEX_BUDGET.maxFrameBytes;
const MAX_UNIX_SOCKET_PATH_BYTES = 100;
const SPAWN_TIMEOUT_MS = 10_000;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;

const KIND_REQ_JSON = 0x01;
const KIND_RES_JSON = 0x02;
const KIND_EVT_JSON = 0x06;

export interface WorkspaceChangeEvent {
  event: 'workspace_changed';
  root: string;
  kind: 'dirty' | 'rescan';
  paths?: string[];
  truncated?: boolean;
}

export interface RankedPathItem {
  path: string;
  directory: boolean;
}

export interface NativeSearchResponse extends SearchResults {
  usedIndex?: boolean;
  candidateFiles?: number;
  elapsedMs?: number;
}

export interface NativeIndexStatus {
  state: 'idle' | 'building' | 'ready' | 'failed';
  files: number;
  indexedFiles: number;
  trigramBytes: number;
  deltaFiles: number;
  tombstoneFiles?: number;
  sharedBase?: boolean;
  symbolState?: 'idle' | 'building' | 'ready' | 'failed';
  symbolCount?: number;
  resourceCount?: number;
  symbolBytes?: number;
  languages?: string[];
  watchDegraded?: boolean;
  watchReason?: string;
  gitCommonDir?: string;
  error?: string;
}

export interface NativeDaemonStatus {
  pid: number;
  uptimeMs: number;
  workspaces: number;
  rssBytes?: number;
  estimatedMemoryBytes?: number;
  watchCount?: number;
  threads?: number;
  workspaceIdleMs?: number;
  maxWorkspaces?: number;
  maxWatches?: number;
}

interface PendingRpc {
  socket: Socket;
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  cleanupAbort?: () => void;
}

function tryRealpath(target: string): string | undefined {
  try { return realpathSync(target); } catch { return undefined; }
}

/** Normalizes a daemon symbol-index status payload into a clean `CodeIndexStatus` contract object. */
export function normalizeCodeIndexStatus(raw: unknown): CodeIndexStatus {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
  const rawState = obj?.state;
  const state: CodeIndexStatus['state'] = rawState === 'ready' || rawState === 'building' || rawState === 'failed'
    ? rawState
    : 'idle';
  const files = typeof obj?.files === 'number' && Number.isFinite(obj.files) ? obj.files : 0;
  const done = typeof obj?.done === 'number' && Number.isFinite(obj.done)
    ? obj.done
    : (state === 'ready' ? files : 0);
  const symbols = typeof obj?.symbols === 'number' && Number.isFinite(obj.symbols) ? obj.symbols : 0;
  let builtAt: string | undefined;
  if (typeof obj?.builtAt === 'number' && Number.isFinite(obj.builtAt) && obj.builtAt > 0) {
    builtAt = new Date(obj.builtAt).toISOString();
  } else if (typeof obj?.builtAt === 'string' && obj.builtAt) {
    builtAt = obj.builtAt;
  }
  const error = typeof obj?.error === 'string' && obj.error ? obj.error : undefined;
  const rawPhase = obj?.phase;
  const phase: CodeIndexStatus['phase'] = rawPhase === 'listing' || rawPhase === 'parsing' || rawPhase === 'finishing'
    ? rawPhase
    : undefined;
  return {
    state,
    files,
    done,
    symbols,
    ...(builtAt ? { builtAt } : {}),
    ...(error ? { error } : {}),
    ...(phase ? { phase } : {}),
  };
}

function encodeFrame(kind: number, reqId: number, payload: Buffer): Buffer {
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.byteLength);
  frame.writeUInt32LE(payload.byteLength, 0);
  frame.writeUInt8(kind, 4);
  frame.writeUInt32LE(reqId >>> 0, 5);
  if (payload.byteLength > 0) payload.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

/** Computes a Unix domain socket path strictly `<= 100` bytes for `riffet-index`. */
export function indexSocketPath(stateDir: string, service: 'index' | 'changes' = 'index'): string {
  const direct = join(stateDir, `riffet-${service}.sock`);
  if (Buffer.byteLength(direct, 'utf8') <= MAX_UNIX_SOCKET_PATH_BYTES) return direct;
  const shortDir = join(tmpdir(), `riffet-idx-${process.getuid?.() ?? 0}`);
  mkdirSync(shortDir, { recursive: true, mode: 0o700 });
  const digest = createHash('sha256').update(service === 'index' ? stateDir : 'changes:' + stateDir).digest('hex').slice(0, 16);
  return join(shortDir, `${digest}.sock`);
}

function connectSocket(socketPath: string, timeoutMs = 2_000): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('timed out connecting to riffet-index socket'));
    }, timeoutMs);
    timer.unref();
    const onError = (error: Error) => {
      clearTimeout(timer);
      socket.removeListener('connect', onConnect);
      reject(error);
    };
    const onConnect = () => {
      clearTimeout(timer);
      socket.removeListener('error', onError);
      resolve(socket);
    };
    socket.once('error', onError);
    socket.once('connect', onConnect);
  });
}

function spawnDaemon(options: {
  bin: string;
  socketPath: string;
  stateDir: string;
  idleExitMs: number;
  maxWorkspaces?: number;
  maxWatches?: number;
  workspaceIdleMs?: number;
  threads?: number;
  watchRoots?: number;
  replayBytes?: number;
  extraArgs?: string[];
}): Promise<number> {
  return new Promise((resolve, reject) => {
    mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
    const defaultArgs = [
      '--max-workspaces', String(options.maxWorkspaces ?? WORKSPACE_INDEX_BUDGET.maxWorkspaces),
      '--max-watches', String(options.maxWatches ?? WORKSPACE_INDEX_BUDGET.maxWatchesPerWorkspace),
      ...(options.workspaceIdleMs && options.workspaceIdleMs > 0 ? ['--workspace-idle-ms', String(options.workspaceIdleMs)] : []),
      ...(options.threads && options.threads > 0 ? ['--threads', String(options.threads)] : []),
    ];
    const child = spawn(options.bin, [
      'serve',
      '--socket', options.socketPath,
      '--state-dir', options.stateDir,
      '--idle-exit-ms', String(options.idleExitMs),
      ...(options.extraArgs ?? defaultArgs),
    ], {
      env: {
        ...process.env,
        ...(options.threads && options.threads > 0 ? { RIFFET_INDEX_THREADS: String(options.threads) } : {}),
        RIFFET_INDEX_SINGLE_SAVE_MS: String(WORKSPACE_INDEX_BUDGET.singleSaveMs),
        RIFFET_INDEX_REPLAY_EVENTS: String(CHANGES_BUDGET.replayEvents),
        RIFFET_INDEX_REPLAY_PATHS: String(CHANGES_BUDGET.replayPaths),
        RIFFET_INDEX_WATCH_ROOTS: String(options.watchRoots ?? CHANGES_BUDGET.maxWatches),
        RIFFET_INDEX_REPLAY_BYTES: String(options.replayBytes ?? CHANGES_BUDGET.replayBytes),
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      fn();
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(() => reject(new Error(`riffet-index did not become ready within ${SPAWN_TIMEOUT_MS}ms: ${stderr.trim()}`)));
    }, SPAWN_TIMEOUT_MS);
    timer.unref();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { if (stderr.length < 4096) stderr += chunk; });
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      while (!settled) {
        const lineEnd = stdout.indexOf('\n');
        if (lineEnd < 0) break;
        const line = stdout.slice(0, lineEnd).trim();
        stdout = stdout.slice(lineEnd + 1);
        const match = /^READY\s+(\d+)$/.exec(line);
        if (match) {
          child.unref();
          finish(() => resolve(Number(match[1])));
          return;
        }
      }
      if (stdout.length > 16_384) stdout = stdout.slice(-4096);
    });
    child.once('error', (error) => finish(() => reject(error)));
    child.once('exit', (code, signal) => finish(() => reject(new Error(`riffet-index exited before READY (${signal ?? `code ${code}`}): ${stderr.trim()}`))));
  });
}

export function changesTransport(
  stateDir: string,
  bin: string,
  ephemeralOrOptions: boolean | { ephemeral?: boolean; idleExitMs?: number; budgets?: Partial<Record<keyof typeof CHANGES_BUDGET, number>> } = false,
) {
  const opts = typeof ephemeralOrOptions === 'boolean' ? { ephemeral: ephemeralOrOptions } : ephemeralOrOptions;
  const mergedBudgets = opts.budgets ? { ...CHANGES_BUDGET, ...opts.budgets } : CHANGES_BUDGET;
  const idleExitMs = opts.ephemeral
    ? Math.min(15_000, opts.idleExitMs ?? 15_000)
    : opts.idleExitMs;
  return new IndexDaemonClient({
    bin, stateDir, socketPath: indexSocketPath(stateDir, 'changes'), service: 'riffet-changes',
    extraArgs: ['--budgets', JSON.stringify(mergedBudgets), '--index-socket', indexSocketPath(stateDir)],
    ...(idleExitMs !== undefined ? { idleExitMs } : {}),
  });
}

export class IndexDaemonClient {
  private static readonly RECONNECT_BACKOFF_MS = [1_000, 2_000, 5_000, 15_000];
  private static readonly STATS_REFRESH_MS = 30_000;

  readonly socketPath: string;
  private socket?: Socket;
  private connecting?: Promise<Socket>;
  private buffer: Buffer = Buffer.alloc(0);
  private nextReqId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly changeListeners = new Map<string, Set<(event: WorkspaceChangeEvent) => void>>();
  private readonly subChains = new Map<string, Promise<void>>();
  private readonly daemonSubscribed = new Set<string>();
  private reconnectTimer?: NodeJS.Timeout;
  private reconnectAttempt = 0;
  private closed = false;
  private stopOnClose = false;
  private closing?: Promise<void>;
  private lastMemoryEstimate = { entries: 0, bytes: 0 };
  private lastStatsRefreshAt = 0;
  private statsRefreshing = false;
  private readonly idleExitMs: number;

  constructor(private readonly options: {
    bin: string;
    stateDir: string;
    socketPath?: string;
    idleExitMs?: number;
    maxWorkspaces?: number;
    maxWatches?: number;
    workspaceIdleMs?: number;
    threads?: number;
    watchRoots?: number;
    replayBytes?: number;
    extraArgs?: string[];
    service?: string;
  }) {
    this.socketPath = options.socketPath ?? indexSocketPath(options.stateDir);
    this.idleExitMs = options.idleExitMs ?? WORKSPACE_INDEX_BUDGET.daemonIdleExitMs;
  }

  get connected(): boolean {
    return Boolean(this.socket && !this.socket.destroyed);
  }

  cachedStats(): { entries: number; bytes: number } {
    const now = Date.now();
    if (this.connected && !this.closed && !this.statsRefreshing && now - this.lastStatsRefreshAt >= IndexDaemonClient.STATS_REFRESH_MS) {
      this.lastStatsRefreshAt = now;
      this.statsRefreshing = true;
      void this.status().catch(() => undefined).finally(() => { this.statsRefreshing = false; });
    }
    return this.lastMemoryEstimate;
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer || this.changeListeners.size === 0) return;
    const delays = IndexDaemonClient.RECONNECT_BACKOFF_MS;
    const delay = delays[Math.min(this.reconnectAttempt, delays.length - 1)]!;
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, delays.length - 1);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closed || this.changeListeners.size === 0) return;
      void this.ensureConnected().catch(() => {
        if (!this.closed && this.changeListeners.size > 0) this.scheduleReconnect();
      });
    }, delay);
    this.reconnectTimer.unref();
  }

  private async abortClosedConnect(socket?: Socket): Promise<never> {
    if (this.stopOnClose) {
      let target = socket;
      if (!target || target.destroyed) {
        target = await connectSocket(this.socketPath, 1_000).catch(() => undefined);
      }
      if (target && !target.destroyed) {
        if (this.socket !== target) this.attachSocket(target);
        await this.sendRaw({ op: 'shutdown' }, 3_000, undefined, target).catch(() => undefined);
      }
      if (target && this.socket === target) {
        this.socket = undefined;
        this.buffer = Buffer.alloc(0);
        this.daemonSubscribed.clear();
      }
      target?.destroy();
    } else {
      if (socket && this.socket === socket) {
        this.socket = undefined;
        this.buffer = Buffer.alloc(0);
        this.daemonSubscribed.clear();
      }
      socket?.destroy();
    }
    throw new Error('riffet-index client closed');
  }

  private async ensureConnected(): Promise<Socket> {
    if (this.closed) throw new Error('riffet-index client closed');
    if (this.connecting) return this.connecting;
    if (this.socket && !this.socket.destroyed) return this.socket;
    const connect = (async () => {
      let socket: Socket;
      try {
        socket = await connectSocket(this.socketPath);
      } catch {
        if (this.closed) throw new Error('riffet-index client closed');
        await spawnDaemon({
          bin: this.options.bin,
          socketPath: this.socketPath,
          stateDir: this.options.stateDir,
          idleExitMs: this.idleExitMs,
          ...(this.options.maxWorkspaces !== undefined ? { maxWorkspaces: this.options.maxWorkspaces } : {}),
          ...(this.options.maxWatches !== undefined ? { maxWatches: this.options.maxWatches } : {}),
          ...(this.options.workspaceIdleMs !== undefined ? { workspaceIdleMs: this.options.workspaceIdleMs } : {}),
          ...(this.options.threads !== undefined ? { threads: this.options.threads } : {}),
          ...(this.options.watchRoots !== undefined ? { watchRoots: this.options.watchRoots } : {}),
          ...(this.options.replayBytes !== undefined ? { replayBytes: this.options.replayBytes } : {}),
          extraArgs: this.options.extraArgs,
        });
        if (this.closed) return await this.abortClosedConnect();
        socket = await connectSocket(this.socketPath, 5_000);
      }
      if (this.closed) return await this.abortClosedConnect(socket);
      this.attachSocket(socket);
      const hello = await this.sendRaw({ op: 'hello', clientVersion: '1', protocolVersion: INDEX_PROTOCOL_VERSION }, 5_000, undefined, socket)
        .catch(error => { socket.destroy(); throw error; });
      if (this.closed) return await this.abortClosedConnect(socket);
      if (Number(hello.protocolVersion) !== INDEX_PROTOCOL_VERSION || (this.options.service && (hello.service !== this.options.service || !supportedChangesFormat(hello.formatVersion)))) {
        if (this.socket === socket) {
          this.socket = undefined;
          this.buffer = Buffer.alloc(0);
          this.daemonSubscribed.clear();
        }
        socket.destroy();
        throw new Error(`Unsupported ${this.options.service ?? 'riffet-index'} protocol or storage format: ${String(hello.protocolVersion)}`);
      }
      this.clearReconnect();
      this.reconnectAttempt = 0;
      return socket;
    })();
    this.connecting = connect;
    let socket: Socket;
    try {
      socket = await connect;
    } finally {
      if (this.connecting === connect) this.connecting = undefined;
    }
    if (!this.closed) {
      // Re-subscribe any active workspace change listeners after a reconnect/respawn.
      for (const root of this.changeListeners.keys()) {
        this.enqueueSubscriptionSync(root);
      }
    }
    return socket;
  }

  private attachSocket(socket: Socket): void {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.daemonSubscribed.clear();
    socket.on('data', (chunk: Buffer) => {
      if (this.socket !== socket) return;
      this.onData(chunk, socket);
    });
    let down = false;
    const onDown = (error?: Error) => {
      if (down) return;
      down = true;
      const wasCurrent = this.socket === socket;
      if (wasCurrent) {
        this.socket = undefined;
        this.buffer = Buffer.alloc(0);
        this.daemonSubscribed.clear();
        this.lastMemoryEstimate = { entries: 0, bytes: 0 };
      }
      const reason = error ?? new Error('riffet-index socket closed');
      for (const [id, entry] of this.pending) {
        if (entry.socket !== socket) continue;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        entry.reject(reason);
      }
      if (wasCurrent && !this.closed && this.changeListeners.size > 0) {
        this.scheduleReconnect();
      }
    };
    socket.on('error', onDown);
    socket.once('close', () => onDown());
  }

  private onData(chunk: Buffer, socket: Socket): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.length >= FRAME_HEADER_BYTES) {
      const payloadLen = this.buffer.readUInt32LE(0);
      if (payloadLen > MAX_FRAME_BYTES) {
        socket.destroy(new Error(`riffet-index frame exceeds ${MAX_FRAME_BYTES} bytes`));
        return;
      }
      const total = FRAME_HEADER_BYTES + payloadLen;
      if (this.buffer.length < total) return;
      const kind = this.buffer.readUInt8(4);
      const reqId = this.buffer.readUInt32LE(5);
      const payloadText = this.buffer.subarray(FRAME_HEADER_BYTES, total).toString('utf8');
      this.buffer = total === this.buffer.length ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(total));
      if (kind === KIND_EVT_JSON) {
        try {
          const decoded = JSON.parse(payloadText) as WorkspaceChangeEvent;
          if (decoded?.event === 'workspace_changed' && typeof decoded.root === 'string') {
            this.dispatchChangeEvent(decoded);
          }
        } catch { /* ignore malformed event frame */ }
        continue;
      }
      if (kind !== KIND_RES_JSON) continue;
      const entry = this.pending.get(reqId);
      if (!entry || entry.socket !== socket) continue;
      this.pending.delete(reqId);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      try {
        const decoded = JSON.parse(payloadText) as Record<string, unknown>;
        if (decoded.ok === false) {
          const code = typeof decoded.code === 'string' ? decoded.code : 'INDEX_ERROR';
          const message = typeof decoded.error === 'string' ? decoded.error : 'riffet-index request failed';
          entry.reject(code === 'INVALID_QUERY' ? new AppError('INVALID_QUERY', message, 400) : new AppError(code, message, 500));
        } else {
          entry.resolve(decoded);
        }
      } catch (error) {
        entry.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  private sendRaw(body: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal, targetSocket?: Socket): Promise<Record<string, unknown>> {
    const socket = targetSocket ?? this.socket;
    if (!socket || socket.destroyed) return Promise.reject(new Error('riffet-index socket not connected'));
    if (signal?.aborted) return Promise.reject(new Error('aborted'));
    const reqId = this.nextReqId++;
    if (this.nextReqId >= 0x7fffffff) this.nextReqId = 1;
    const frame = encodeFrame(KIND_REQ_JSON, reqId, Buffer.from(JSON.stringify(body), 'utf8'));
    if (frame.length - FRAME_HEADER_BYTES > MAX_FRAME_BYTES) return Promise.reject(new AppError('FRAME_TOO_LARGE', 'Request exceeds frame limit', 413));
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(reqId)) return;
        cleanupAbort?.();
        this.sendCancel(reqId, socket);
        reject(new Error(`riffet-index RPC ${String(body.op)} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      const onAbort = () => {
        if (!this.pending.delete(reqId)) return;
        clearTimeout(timer);
        this.sendCancel(reqId, socket);
        reject(new Error('aborted'));
      };
      const cleanupAbort = signal ? () => signal.removeEventListener('abort', onAbort) : undefined;
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(reqId, { socket, resolve: resolvePromise, reject, timer, cleanupAbort });
      socket.write(frame, (error) => {
        if (!error) return;
        if (!this.pending.delete(reqId)) return;
        clearTimeout(timer);
        cleanupAbort?.();
        reject(error);
      });
    });
  }

  private sendCancel(targetReqId: number, socket: Socket): void {
    if (socket.destroyed || this.socket !== socket) return;
    const cancelId = this.nextReqId++;
    if (this.nextReqId >= 0x7fffffff) this.nextReqId = 1;
    const payload = Buffer.from(JSON.stringify({ op: 'cancel', targetReqId }), 'utf8');
    try { socket.write(encodeFrame(KIND_REQ_JSON, cancelId, payload)); } catch { /* ignore */ }
  }

  async rpc(body: Record<string, unknown>, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
    if (options.signal?.aborted) throw new Error('aborted');
    for (let attempt = 0; attempt < 2; attempt++) {
      const socket = await this.ensureConnected();
      try {
        return await this.sendRaw(body, options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS, options.signal, socket);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        const msg = error instanceof Error ? error.message : '';
        const staleSocket = code === 'EPIPE'
          || code === 'ECONNRESET'
          || code === 'ERR_STREAM_DESTROYED'
          || msg === 'riffet-index socket closed'
          || msg === 'riffet-index socket not connected';
        const operation = String(body.op);
        const replayable = !this.options.service
          || ['hello', 'status', 'diff', 'history', 'lookup_request', 'verify', 'preview', 'validate', 'line_delta', 'workspace_identity'].includes(operation)
          || (typeof body.requestId === 'string' && ['capture', 'freeze', 'fork', 'materialize', 'capture_fork', 'compose'].includes(operation));
        if (attempt === 0 && staleSocket && !this.closed && !options.signal?.aborted && operation !== 'shutdown' && replayable) {
          if (this.socket === socket) {
            this.socket = undefined;
            this.buffer = Buffer.alloc(0);
            this.daemonSubscribed.clear();
          }
          socket.destroy();
          continue;
        }
        throw error;
      }
    }
    throw new Error('riffet-index RPC retry exhausted');
  }

  async findPaths(root: string, query: string, limit: number, offset: number, within = ''): Promise<RankedPathItem[]> {
    const res = await this.rpc({ op: 'find_paths', root, query, limit, offset, ...(within ? { within } : {}) });
    return Array.isArray(res.items) ? (res.items as RankedPathItem[]) : [];
  }

  async search(root: string, within: string, query: string, limit: number, offset: number, signal?: AbortSignal, options: SearchOptions = {}): Promise<NativeSearchResponse> {
    const timeoutMs = WORKSPACE_INDEX_BUDGET.searchTimeoutMs;
    const res = await this.rpc({
      op: 'search',
      root,
      ...(within ? { within } : {}),
      query,
      limit,
      offset,
      caseSensitive: options.caseSensitive === true,
      word: options.word === true,
      regex: options.regex === true,
      ...(options.include ? { include: options.include } : {}),
      ...(options.exclude ? { exclude: options.exclude } : {}),
      timeoutMs,
    }, { timeoutMs: timeoutMs + 5_000, signal });
    const hits = Array.isArray(res.hits) ? (res.hits as SearchHit[]) : [];
    const incomplete = res.incomplete === 'time' || res.incomplete === 'error' ? res.incomplete : undefined;
    return {
      hits,
      more: Boolean(res.more),
      ...(incomplete ? { incomplete } : {}),
      ...(typeof res.usedIndex === 'boolean' ? { usedIndex: res.usedIndex } : {}),
      ...(typeof res.candidateFiles === 'number' ? { candidateFiles: res.candidateFiles } : {}),
      ...(typeof res.elapsedMs === 'number' ? { elapsedMs: res.elapsedMs } : {}),
    };
  }

  async modules(root: string, projectName: string): Promise<CodeModule[]> {
    const res = await this.rpc({ op: 'modules', root, projectName });
    return Array.isArray(res.modules) ? (res.modules as CodeModule[]) : [];
  }

  async resolveSuffix(root: string, suffix: string): Promise<string | undefined> {
    const res = await this.rpc({ op: 'resolve_suffix', root, suffix });
    return typeof res.path === 'string' && res.path ? res.path : undefined;
  }

  async ensureIndex(root: string, options: { trigram?: boolean; symbols?: boolean; watch?: boolean; signal?: AbortSignal } = {}): Promise<NativeIndexStatus> {
    const res = await this.rpc({
      op: 'ensure_index',
      root,
      trigram: options.trigram ?? true,
      ...(options.symbols !== undefined ? { symbols: options.symbols } : {}),
      watch: options.watch ?? true,
    }, { timeoutMs: 180_000, ...(options.signal ? { signal: options.signal } : {}) });
    return res as unknown as NativeIndexStatus;
  }

  async indexStatus(root: string): Promise<NativeIndexStatus> {
    const res = await this.rpc({ op: 'index_status', root });
    return res as unknown as NativeIndexStatus;
  }

  async rebuildIndex(root: string, options: { trigram?: boolean; symbols?: boolean; signal?: AbortSignal } = {}): Promise<NativeIndexStatus> {
    const res = await this.rpc({
      op: 'rebuild_index',
      root,
      ...(options.trigram !== undefined ? { trigram: options.trigram } : {}),
      ...(options.symbols !== undefined ? { symbols: options.symbols } : {}),
    }, { timeoutMs: 180_000, ...(options.signal ? { signal: options.signal } : {}) });
    return res as unknown as NativeIndexStatus;
  }

  async outline(root: string, relPath: string): Promise<CodeOutline> {
    const res = await this.rpc({ op: 'outline', root, path: relPath }, { timeoutMs: 10_000 });
    return {
      path: typeof res.path === 'string' ? res.path : relPath,
      ...(typeof res.package === 'string' && res.package ? { package: res.package } : {}),
      items: Array.isArray(res.items) ? (res.items as CodeOutline['items']) : [],
    };
  }

  async symbolSearch(root: string, query: string, options: { types: boolean; limit: number }): Promise<CodeSymbolResults> {
    const res = await this.rpc({ op: 'symbol_search', root, query, types: options.types, limit: options.limit }, { timeoutMs: 10_000 });
    const items = Array.isArray(res.items) ? (res.items as CodeSymbol[]) : [];
    const index = normalizeCodeIndexStatus(res.index);
    return { items, index };
  }

  async definitionLines(root: string, scan: DefinitionScan): Promise<DefinitionLines | undefined> {
    const { signal, ...options } = scan;
    const res = await this.rpc({ op: 'definition_lines', root, ...options, limit: CODE_INDEX_BUDGET.candidateRows }, {
      signal, timeoutMs: WORKSPACE_INDEX_BUDGET.searchTimeoutMs,
    });
    return Array.isArray(res.lines) && res.lines.length === scan.files.length ? res.lines as DefinitionLines : undefined;
  }

  async declarations(root: string, name: string, limit = CODE_INDEX_BUDGET.definitionRows): Promise<{ ready: boolean; items: Declaration[] }> {
    const res = await this.rpc({ op: 'declarations', root, name, limit }, { timeoutMs: 10_000 });
    return { ready: Boolean(res.ready), items: Array.isArray(res.items) ? (res.items as Declaration[]) : [] };
  }

  async resources(root: string, type: string, name: string, limit = CODE_INDEX_BUDGET.definitionRows): Promise<{ ready: boolean; items: Array<{ path: string; line: number }> }> {
    const res = await this.rpc({ op: 'resources', root, type, name, limit }, { timeoutMs: 10_000 });
    return { ready: Boolean(res.ready), items: Array.isArray(res.items) ? (res.items as Array<{ path: string; line: number }>) : [] };
  }

  async wordFiles(root: string, word: string, within: string, scan?: ReferenceScan): Promise<IndexedReferences> {
    const { signal, ...references } = scan ?? {};
    const res = await this.rpc({
      op: 'word_files', root, word, within, limit: CODE_INDEX_BUDGET.referenceFiles,
      ...(scan ? { references } : {}),
    }, { timeoutMs: scan ? scan.timeoutMs + 5_000 : 10_000, signal });
    if (!res.ready) return undefined;
    if (scan && Array.isArray(res.locations)) {
      return { locations: res.locations as CodeLocation[], complete: res.complete === true };
    }
    return Array.isArray(res.files) ? res.files as string[] : undefined;
  }

  private dispatchChangeEvent(event: WorkspaceChangeEvent): void {
    const normEventRoot = resolve(event.root);
    const exact = this.changeListeners.get(normEventRoot);
    if (exact) {
      for (const listener of [...exact]) try { listener(event); } catch { /* isolate listener errors */ }
      return;
    }
    // Canonical fallback for symlinked spellings (e.g. /home -> /data00/home, /var -> /private/var); never substring/endsWith.
    const canonicalEventRoot = tryRealpath(normEventRoot);
    if (!canonicalEventRoot) return;
    for (const [key, listeners] of this.changeListeners) {
      if (tryRealpath(key) === canonicalEventRoot) {
        for (const listener of [...listeners]) try { listener(event); } catch { /* isolate listener errors */ }
      }
    }
  }

  private enqueueSubscriptionSync(normRoot: string): void {
    const prev = this.subChains.get(normRoot) ?? Promise.resolve();
    const next = prev.then(() => this.syncSubscription(normRoot)).catch(() => undefined);
    this.subChains.set(normRoot, next);
    void next.finally(() => {
      if (this.subChains.get(normRoot) === next) this.subChains.delete(normRoot);
    });
  }

  private async syncSubscription(normRoot: string): Promise<void> {
    if (this.closed) return;
    const want = this.changeListeners.has(normRoot);
    if (want) {
      if (this.daemonSubscribed.has(normRoot) && this.connected) return;
      let socket: Socket;
      try {
        socket = await this.ensureConnected();
      } catch {
        if (!this.closed && this.changeListeners.has(normRoot)) this.scheduleReconnect();
        return;
      }
      // Re-check after connect so early unsubscribes never leak a daemon subscription.
      if (this.closed || !this.changeListeners.has(normRoot)) return;
      if (this.daemonSubscribed.has(normRoot) && this.socket === socket && !socket.destroyed) return;
      try {
        await this.rpc({ op: 'subscribe_changes', root: normRoot }, { timeoutMs: 30_000 });
        if (this.connected) this.daemonSubscribed.add(normRoot);
      } catch {
        if (!this.closed && this.changeListeners.has(normRoot)) this.scheduleReconnect();
        return;
      }
      // Reconcile immediately if the caller unsubscribed while `subscribe_changes` was in flight.
      if (!this.closed && !this.changeListeners.has(normRoot) && this.connected) {
        this.daemonSubscribed.delete(normRoot);
        await this.rpc({ op: 'unsubscribe_changes', root: normRoot }, { timeoutMs: 5_000 }).catch(() => undefined);
      }
    } else {
      if (!this.daemonSubscribed.has(normRoot)) return;
      this.daemonSubscribed.delete(normRoot);
      if (this.connected) {
        await this.rpc({ op: 'unsubscribe_changes', root: normRoot }, { timeoutMs: 5_000 }).catch(() => undefined);
      }
    }
  }

  /** Subscribes to real-time workspace file-change events pushed by `riffet-index` (`KIND_EVT_JSON`). */
  subscribeChanges(root: string, listener: (event: WorkspaceChangeEvent) => void): () => void {
    const normRoot = resolve(root);
    let set = this.changeListeners.get(normRoot);
    const first = !set;
    if (!set) {
      set = new Set();
      this.changeListeners.set(normRoot, set);
    }
    set.add(listener);
    if (first && !this.closed) {
      this.enqueueSubscriptionSync(normRoot);
    }
    return () => {
      const current = this.changeListeners.get(normRoot);
      if (!current) return;
      current.delete(listener);
      if (current.size > 0) return;
      this.changeListeners.delete(normRoot);
      if (this.changeListeners.size === 0) {
        this.clearReconnect();
        this.reconnectAttempt = 0;
      }
      if (!this.closed) {
        this.enqueueSubscriptionSync(normRoot);
      }
    };
  }

  async notifyDirty(root: string, paths: readonly string[]): Promise<void> {
    if (!paths.length || !this.connected) return;
    await this.rpc({ op: 'notify_dirty', root, paths: [...paths] }, { timeoutMs: 5_000 }).catch(() => undefined);
  }

  async status(): Promise<NativeDaemonStatus> {
    const res = await this.rpc({ op: 'status' }, { timeoutMs: 5_000 });
    const workspaces = Number(res.workspaces ?? 0);
    const bytes = Number(res.estimatedMemoryBytes ?? res.rssBytes ?? 0);
    this.lastMemoryEstimate = { entries: workspaces, bytes };
    this.lastStatsRefreshAt = Date.now();
    return {
      pid: Number(res.pid ?? 0),
      uptimeMs: Number(res.uptimeMs ?? 0),
      workspaces,
      ...(typeof res.rssBytes === 'number' ? { rssBytes: res.rssBytes } : {}),
      ...(typeof res.estimatedMemoryBytes === 'number' ? { estimatedMemoryBytes: res.estimatedMemoryBytes } : {}),
      ...(typeof res.watchCount === 'number' ? { watchCount: res.watchCount } : {}),
      ...(typeof res.threads === 'number' ? { threads: res.threads } : {}),
      ...(typeof res.workspaceIdleMs === 'number' ? { workspaceIdleMs: res.workspaceIdleMs } : {}),
      ...(typeof res.maxWorkspaces === 'number' ? { maxWorkspaces: res.maxWorkspaces } : {}),
      ...(typeof res.maxWatches === 'number' ? { maxWatches: res.maxWatches } : {}),
    };
  }

  async trim(reason: 'idle' | 'pressure'): Promise<void> {
    if (!this.connected) return;
    await this.rpc({ op: 'trim', reason }, { timeoutMs: 5_000 }).catch(() => undefined);
    if (reason === 'idle') this.lastMemoryEstimate = { entries: 0, bytes: 0 };
  }

  async shutdown(): Promise<void> {
    if (!this.connected) return;
    await this.rpc({ op: 'shutdown' }, { timeoutMs: 3_000 }).catch(() => undefined);
  }

  close(stopDaemon = false): Promise<void> {
    this.closed = true;
    if (stopDaemon) this.stopOnClose = true;
    this.clearReconnect();
    if (!this.stopOnClose && this.socket && !this.socket.destroyed) {
      const sock = this.socket;
      this.socket = undefined;
      this.buffer = Buffer.alloc(0);
      this.daemonSubscribed.clear();
      sock.destroy();
    }
    if (this.closing) return this.closing;
    const run = (async () => {
      if (this.connecting) {
        await this.connecting.catch(() => undefined);
      }
      if (this.stopOnClose && this.socket && !this.socket.destroyed) {
        await this.sendRaw({ op: 'shutdown' }, 3_000).catch(() => undefined);
      }
      const sock = this.socket;
      this.socket = undefined;
      this.buffer = Buffer.alloc(0);
      this.daemonSubscribed.clear();
      sock?.destroy();
    })();
    this.closing = run;
    void run.finally(() => {
      if (this.closing === run) this.closing = undefined;
    });
    return run;
  }
}
