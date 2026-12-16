import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { AppError, isNativeOperationDeferred } from '../errors.js';
import { safeDiagnostic, safeErrorParams } from '../../../../packages/plugin-api/src/kit/error-diagnostics.js';
import type { HostToChild, RpcError } from '../../../../packages/plugin-api/src/runtime/protocol.js';
import { errorRecoveryTarget, isCataloguedErrorCode, PLUGIN_EGRESS_BUDGET, PLUGIN_HOST_BUDGET, PLUGIN_SANDBOX_BUDGET } from '@riffet/contracts';
import { LINUX_EGRESS_SOCKET, SYSTEMD_SCOPE_STARTED, sandboxCommand, type Isolation, type SandboxCommand } from './sandbox.js';
import type { PluginEgress } from './egress.js';

// The process an installed package runs in. It is a separate Node process under the permission model
// (`--permission`): it may read the runtime shim, the package directory and the plugin's own state
// directory, write only the latter, and start no process, worker, addon or WASI instance. That model
// does not restrict signals (or the network on Node 24). Seatbelt or bubblewrap confines the process
// to its own resources and its egress proxy. Other hosts require an explicit operator opt-in.

const MAX_INCOMING = 64;
/** The longest message the child may send; a longer one is a protocol error rather than memory the server keeps growing. */
const MAX_MESSAGE_CHARS = PLUGIN_HOST_BUDGET.maxMessageChars;
const TAIL_BYTES = 2000;
/** How long a broken stdin write waits for the child's `close` (and drained stderr) before using the raw transport error. */
const WRITE_CLOSE_GRACE_MS = 2000;
// No other process owns a listener in the new Linux network namespace.
const LINUX_PROXY_PORT = 3128;

export interface PluginProcessOptions {
  /** The real path of the shim (`child.mjs`). */
  runtime: string;
  /** Real paths: the permission model matches them literally, and a symlinked prefix would not match. */
  packageRoot: string;
  stateDir: string;
  /** Answers a request the child makes; a rejection is sent back as an error. */
  serve(method: string, params: unknown): Promise<unknown>;
  /** The process ended or broke the protocol without being asked to stop. Called once. */
  onFailure(reason: string): void;
  onLog?(message: string): void;
  redact?(text: string): string;
  maxMemoryMb?: number;
  /** Whether the package has the network capability. Node 25+ enforces it as well as the OS sandbox. */
  network?: boolean;
  /** Run under the operating system's sandbox (`requireIsolation`); without it only Node's permission model applies. */
  sandbox?: Extract<Isolation, { kind: 'os' }>;
  egress?: PluginEgress;
}

interface Waiting {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  /** The call's original budget; a sandbox fallback re-arms the timer with this same value. */
  timeoutMs: number;
  method: string;
  /** The timer was re-armed after the launch fell back from systemd-run to bwrap. */
  fellBack?: boolean;
  detach?: () => void;
  redact?: (text: string) => string;
  request?: string;
}
type PluginChild = ChildProcessByStdio<Writable, Readable, Readable>;

/**
 * What the permission model is told: exactly these and nothing else. Exported so a test can show what an
 * installed package gets. `node:sqlite` is removed from the process because it opens database files
 * outside the granted paths (a documented gap of the permission model).
 */
export function permissionArguments(options: Pick<PluginProcessOptions, 'runtime' | 'packageRoot' | 'stateDir' | 'maxMemoryMb' | 'network'>): string[] {
  return [
    '--permission', '--no-experimental-sqlite', '--enable-source-maps',
    `--allow-fs-read=${options.runtime}`, `--allow-fs-read=${options.packageRoot}`, `--allow-fs-read=${options.stateDir}`,
    `--allow-fs-write=${options.stateDir}`,
    `--max-old-space-size=${options.maxMemoryMb ?? PLUGIN_SANDBOX_BUDGET.heapMb}`,
    ...(options.network && process.allowedNodeEnvironmentFlags.has('--allow-net') ? ['--allow-net'] : []),
  ];
}

/**
 * Statuses an error from the child may carry on to a client. The status is the child's to choose, so it must not be able
 * to pass for a verdict of the server's own (a 401 or 403 would read as the session or its rights failing): any other
 * status, and an error with none, is the child failing, a 502.
 */
const CHILD_STATUSES: ReadonlySet<number> = new Set([400, 404, 409, 422]);
const CHILD_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

function childError(body: RpcError, redact?: (text: string) => string): AppError {
  const message = typeof body.message === 'string' && body.message ? body.message : 'the plugin reported an error';
  const code = typeof body.code === 'string' && CHILD_CODE.test(body.code) ? body.code : undefined;
  // A model source can fail during dispatch. Only the host can declare a write unsubmitted,
  // defer a send, change authentication state or suggest navigation to privileged settings.
  const reserved = code && (isNativeOperationDeferred(code) || errorRecoveryTarget(code)
    || code === 'UNAUTHENTICATED' || code === 'LINK_OFFLINE' || code === 'COMMAND_ID_CONFLICT'
    || /^(NATIVE|STEER|RUN|SERVICE|TERMINAL)_/.test(code));
  const pluginCode = reserved ? undefined : code;
  const status = typeof body.statusCode === 'number' && CHILD_STATUSES.has(body.statusCode) ? body.statusCode : 502;
  const params = pluginCode && !isCataloguedErrorCode(pluginCode) ? safeErrorParams(body.params, redact) : undefined;
  return new AppError(pluginCode ?? 'INTEGRATION_ACTION_FAILED', safeDiagnostic(redact?.(message) ?? message, 2000),
    code && !pluginCode ? 502 : status, undefined, params);
}

function toRpcError(error: unknown): RpcError {
  if (error instanceof AppError) return { code: error.code, message: error.message, statusCode: error.statusCode };
  return { message: error instanceof Error && error.message ? error.message : String(error) };
}

let signalGuarded = false;
/**
 * The permission model does not restrict signals, and SIGUSR1 makes a Node process open its inspector
 * on a local port, which an unrestricted network lets the package connect to: that would be code
 * execution in the server. A JS listener keeps Node from starting the inspector (verified on 24.19);
 * a server started with `--disable-sigusr1` is covered too.
 */
function guardServerFromSignal(): void {
  if (signalGuarded) return;
  signalGuarded = true;
  if (process.listenerCount('SIGUSR1') === 0) process.on('SIGUSR1', () => undefined);
}

export class PluginProcess {
  private child: PluginChild;
  private readonly waiting = new Map<number, Waiting>();
  private nextId = 1;
  private incoming = 0;
  private tail = '';
  private partial = '';
  private logPartial = '';
  private logDiscarding = false;
  private scopePending = false;
  private stopping = false;
  private ended = false;
  private failure?: string;
  private readonly exited: Promise<void>;

  constructor(private readonly options: PluginProcessOptions) {
    guardServerFromSignal();
    // Messages are JSON lines: to the child on its stdin, from it on its stdout. Not Node's IPC channel, whose parser
    // throws a malformed line (which the child can write to the channel's descriptor) at the server's top level and
    // buffers a line without an end for as long as it grows.
    const { sandbox, egress, runtime, packageRoot, stateDir } = options;
    const proxy = egress ? `http://127.0.0.1:${egress.port ?? LINUX_PROXY_PORT}` : undefined;
    const env = {
      NODE_ENV: process.env.NODE_ENV ?? 'production', OPENSSL_CONF: '/dev/null',
      ...(process.env.LANG ? { LANG: process.env.LANG } : {}), ...(process.env.TZ ? { TZ: process.env.TZ } : {}),
      ...(proxy ? { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: '', NODE_USE_ENV_PROXY: '1' } : {}),
    };
    const command = sandbox ? sandboxCommand(sandbox, {
      read: [runtime, packageRoot, stateDir], write: [stateDir], cwd: stateDir, egress,
    }, env) : { file: process.execPath, args: [], env: {} };
    const args = [
      ...permissionArguments(options), runtime,
      // In its private Linux namespace the shim listens on loopback and relays bytes to this socket.
      ...(egress?.socketPath ? [LINUX_EGRESS_SOCKET, String(PLUGIN_EGRESS_BUDGET.connections)] : []),
    ];
    let resolveExit!: () => void;
    this.exited = new Promise(resolve => { resolveExit = resolve; });
    this.child = this.start(command, args, env, resolveExit);
  }

  private start(command: SandboxCommand, args: string[], env: NodeJS.ProcessEnv, resolveExit: () => void): PluginChild {
    const child = spawn(command.file, [...command.args, ...args], {
      cwd: this.options.stateDir,
      env: { ...env, ...command.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.scopePending = Boolean(command.fallback);
    child.unref();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.read(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.tail = (this.tail + chunk).slice(-TAIL_BYTES);
      this.readLog(chunk);
    });
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      // A pipe the child closed or broke must not raise an unhandled `error` in the server.
      stream.on('error', () => undefined);
      (stream as unknown as { unref?: () => void }).unref?.();
    }
    let spawnError: Error | undefined;
    child.once('error', error => {
      if (!child.pid) spawnError = error;
      else this.fail(`the process could not run: ${error.message}`);
    });
    // 'close' drains stdout, so a scope-start marker cannot be waiting behind this event.
    child.once('close', (code, signal) => {
      if (command.fallback && this.scopePending && !this.stopping && !this.failure && (spawnError || (code !== null && code !== 0))) {
        this.tail = this.partial = this.logPartial = '';
        this.logDiscarding = false;
        try {
          this.child = this.start(command.fallback, args, env, resolveExit);
          this.rearmPendingTimers();
          this.flushRequests();
          return;
        } catch (error) {
          spawnError = error instanceof Error ? error : new Error(String(error));
        }
      }
      this.ended = true;
      resolveExit();
      this.fail(spawnError ? `the process could not run: ${spawnError.message}` : `the process ended unexpectedly (${signal ?? `exit code ${code}`})${this.lastLine()}`);
    });
    return child;
  }

  get alive(): boolean { return !this.ended && !this.failure && !this.stopping; }
  get failed(): string | undefined { return this.failure; }

  private readLog(chunk: string): void {
    if (this.logDiscarding) {
      const end = chunk.indexOf('\n');
      if (end < 0) return;
      chunk = chunk.slice(end + 1); this.logDiscarding = false;
    }
    const lines = (this.logPartial + chunk).split('\n');
    this.logPartial = lines.pop() ?? '';
    for (const line of lines) if (line) this.options.onLog?.(line.length > 64 * 1024 ? '[oversized plugin log line omitted]' : line);
    if (this.logPartial.length > 64 * 1024) {
      this.options.onLog?.('[oversized plugin log line omitted]');
      this.logPartial = ''; this.logDiscarding = true;
    }
  }

  /** A request to the child. A timeout or a dead process fails the plugin; the caller sees the same error. */
  call<M extends keyof HostToChild>(method: M, params: HostToChild[M]['params'], timeoutMs: number, querySignal?: AbortSignal): Promise<HostToChild[M]['result']> {
    if (this.failure) return Promise.reject(new Error(this.failure));
    if (this.ended || this.stopping) return Promise.reject(new Error('the process is not running'));
    if (querySignal?.aborted) return Promise.reject(querySignal.reason);
    return new Promise<HostToChild[M]['result']>((resolve, reject) => {
      const id = this.nextId++;
      const request = JSON.stringify({ id, method, params });
      const entry: Waiting = {
        resolve: resolve as (value: unknown) => void, reject,
        method, timeoutMs,
        timer: setTimeout(() => this.fail(this.timeoutMessage(method, timeoutMs, false, this.lastLine())), timeoutMs),
      };
      // Model-source RPCs can carry a profile key that differs from the plugin's stored secrets.
      const key = 'overrides' in params ? params.overrides.apiKey : undefined;
      if (key) entry.redact = text => text.replaceAll(key, '[REDACTED]');
      if (querySignal) {
        // Keep the original RPC until the child answers; a non-cooperative child still has a hard deadline.
        const cancel = () => { void this.call('query.cancel', { requestId: id }, timeoutMs).catch(() => undefined); };
        querySignal.addEventListener('abort', cancel, { once: true });
        entry.detach = () => querySignal.removeEventListener('abort', cancel);
      }
      this.waiting.set(id, entry);
      if (this.scopePending) entry.request = request;
      else this.write(request);
    });
  }

  /**
   * A fallback spends the first wave's startup budget without answering. Re-arm every still-pending
   * request with its original budget so the two spawns do not share one deadline.
   */
  private rearmPendingTimers(): void {
    for (const entry of this.waiting.values()) {
      clearTimeout(entry.timer);
      entry.fellBack = true;
      entry.timer = setTimeout(
        () => this.fail(this.timeoutMessage(entry.method, entry.timeoutMs, true, this.lastLine())),
        entry.timeoutMs,
      );
    }
  }

  private timeoutMessage(method: string, timeoutMs: number, fellBack: boolean, lastLine: string): string {
    const fallback = fellBack ? ' (after a sandbox launch fallback)' : '';
    return `${method} did not answer within ${Math.round(timeoutMs / 1000)}s${fallback}${lastLine}`;
  }

  /** Asks the child to finish (its stdin closes), then ends it if it has not gone within `graceMs`. */
  stop(graceMs = 1000): Promise<void> {
    if (this.ended) return this.exited;
    if (!this.stopping) {
      this.stopping = true;
      this.rejectAll(new Error('the process was stopped'));
      this.child.stdin.end();
      if (graceMs > 0) {
        const timer = setTimeout(() => this.child.kill('SIGKILL'), graceMs).unref();
        void this.exited.then(() => clearTimeout(timer));
      }
    }
    if (graceMs <= 0) this.child.kill('SIGKILL');
    return this.exited;
  }

  private flushRequests(): void {
    for (const entry of this.waiting.values()) {
      if (entry.request) this.write(entry.request);
      entry.request = undefined;
    }
  }

  private write(line: string): void {
    if (this.ended || !this.child.stdin.writable) return;
    this.child.stdin.write(`${line}\n`, error => { if (error) this.reportWriteError(error); });
  }

  /**
   * A stdin write can fail with EPIPE while the sandbox child is already exiting. The subsequent
   * `close` event drains stderr and reports the real reason (for example `sandbox setup failed`), so
   * let that verdict win instead of rejecting first with a bare `write EPIPE`. Wait for the terminal
   * close, but fall back to the transport error after a bound so a wedged close cannot hang a call.
   */
  private reportWriteError(error: Error): void {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const pipeGone = code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ERR_STREAM_WRITE_AFTER_END';
    const reason = `the process could not be reached: ${error.message}`;
    if (!pipeGone || this.ended || this.failure || this.stopping) {
      this.fail(reason);
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      this.fail(reason);
    }, WRITE_CLOSE_GRACE_MS);
    timer.unref?.();
    void this.exited.then(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // The close handler has already published the authoritative failure; this only covers a
      // close that resolved without one.
      if (!this.failure) this.fail(reason);
    });
  }

  /** Splits the child's stdout into messages; an over-long or malformed one fails the plugin. */
  private read(chunk: string): void {
    if (this.failure || this.stopping) return;
    // Only the new chunk is searched for line ends, so a long message costs its length once.
    const lines = chunk.split('\n');
    lines[0] = this.partial + lines[0];
    this.partial = lines.pop()!;
    if (this.partial.length > MAX_MESSAGE_CHARS) return this.fail('protocol error: a message that is too long');
    for (const line of lines) {
      if (this.failure || this.stopping) return;
      if (line.length > MAX_MESSAGE_CHARS) return this.fail('protocol error: a message that is too long');
      if (this.scopePending && line === SYSTEMD_SCOPE_STARTED) {
        this.scopePending = false;
        this.flushRequests();
        continue;
      }
      let message: unknown;
      try { message = JSON.parse(line); } catch { return this.fail('protocol error: a message that is not JSON'); }
      this.receive(message);
    }
  }

  private receive(message: unknown): void {
    if (this.failure || this.stopping) return;
    if (!message || typeof message !== 'object' || typeof (message as { id?: unknown }).id !== 'number') return this.fail('protocol error: a message without an id');
    const { id, method, params, result, error } = message as { id: number; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
    if (method === undefined) {
      const entry = this.waiting.get(id);
      if (!entry) return this.fail(`protocol error: an answer to request ${id}, which nobody asked`);
      this.waiting.delete(id);
      clearTimeout(entry.timer);
      entry.detach?.();
      if (error && typeof error === 'object') {
        const redact = (text: string) => {
          const safe = entry.redact?.(text) ?? text;
          return this.options.redact?.(safe) ?? safe;
        };
        entry.reject(childError(error as RpcError, redact));
      } else entry.resolve(result ?? null);
      return;
    }
    if (typeof method !== 'string') return this.fail('protocol error: a request without a method');
    if (this.incoming >= MAX_INCOMING) return this.fail('the plugin sent too many requests at once');
    this.incoming++;
    void this.options.serve(method, params).then(
      value => this.write(JSON.stringify({ id, result: value ?? null })),
      (reason: unknown) => this.write(JSON.stringify({ id, error: toRpcError(reason) })),
    ).finally(() => { this.incoming--; });
  }

  private lastLine(): string {
    const line = this.tail.trim().split('\n').filter(Boolean).at(-1);
    return line ? `: ${line.slice(0, 200)}` : '';
  }

  private rejectAll(error: Error): void {
    for (const entry of this.waiting.values()) {
      clearTimeout(entry.timer);
      entry.detach?.();
      entry.reject(error);
    }
    this.waiting.clear();
  }

  private fail(reason: string): void {
    if (this.failure || this.stopping) return;
    this.failure = reason;
    this.rejectAll(new Error(reason));
    if (!this.ended) this.child.kill('SIGKILL');
    this.options.onFailure(reason);
  }
}
