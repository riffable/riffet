import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import type { Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type WebSocket from 'ws';
import { LINK_BUDGET, type RemoteExecRequest, type RemoteExecResult } from '../../../../packages/contracts/src/index.js';
import { signalOwnedGroup } from '../../../../packages/plugin-api/src/kit/child-process.js';
import { AppError } from '../errors.js';

/**
 * Controlled remote command execution and interactive PTY shell for server links
 * (`POST /api/remote/exec` and `GET /api/remote/shell`). Every child is owned by its
 * request/socket, tracked against `LINK_BUDGET.execConcurrent`, and killed as a process
 * group on timeout, client disconnect, or link revocation.
 */

let activeExecs = 0;

function acquireSlot(): () => void {
  if (activeExecs >= LINK_BUDGET.execConcurrent) {
    throw new AppError('REMOTE_EXEC_BUSY', 'Too many concurrent remote commands on this server', 429);
  }
  activeExecs++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeExecs = Math.max(0, activeExecs - 1);
  };
}

function resolveCwd(raw?: string): string {
  const home = homedir();
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === '~') return home;
  const expanded = trimmed.startsWith('~/') ? resolve(home, trimmed.slice(2)) : isAbsolute(trimmed) ? resolve(trimmed) : resolve(home, trimmed);
  if (!existsSync(expanded) || !statSync(expanded).isDirectory()) {
    throw new AppError('INVALID_PATH', `Directory does not exist: ${expanded}`, 400);
  }
  return expanded;
}

function userShell(): string {
  if (process.platform === 'win32') return process.env.COMSPEC || 'cmd.exe';
  const env = process.env.SHELL?.trim();
  if (env && existsSync(env)) return env;
  return existsSync('/bin/zsh') ? '/bin/zsh' : existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
}

function terminateGroup(child: ChildProcess, graceMs = 2_000): NodeJS.Timeout | undefined {
  const send = (signal: NodeJS.Signals) => {
    try { signalOwnedGroup(child, signal); } catch { /* Permission lost, close the local pipes below. */ }
  };
  send('SIGTERM');
  const force = setTimeout(() => {
    send('SIGKILL');
    child.stdout?.destroy();
    child.stderr?.destroy();
  }, graceMs);
  force.unref();
  return force;
}

/** Runs one non-interactive command in the user's shell with bounded output and strict lifecycle cleanup. */
export async function runRemoteExec(input: Partial<RemoteExecRequest>, signal?: AbortSignal): Promise<RemoteExecResult> {
  if (typeof input.command !== 'string' || !input.command.trim()) {
    throw new AppError('INVALID_INPUT', 'command must be a non-empty string', 400);
  }
  if (input.command.length > LINK_BUDGET.execCommandChars) {
    throw new AppError('INVALID_INPUT', `command exceeds ${LINK_BUDGET.execCommandChars} characters`, 400);
  }
  if (input.cwd !== undefined && typeof input.cwd !== 'string') {
    throw new AppError('INVALID_INPUT', 'cwd must be a string', 400);
  }
  const cwd = resolveCwd(input.cwd);
  const rawTimeout = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
    ? Math.trunc(input.timeoutMs)
    : LINK_BUDGET.execTimeoutDefaultMs;
  // The legacy synchronous endpoint stays at the 10-minute ceiling; the 60-minute `execTimeoutMaxMs`
  // belongs to the background job manager (`remote-jobs.ts`).
  const timeoutMs = Math.max(1_000, Math.min(LINK_BUDGET.execLegacyTimeoutMaxMs, rawTimeout));
  const release = acquireSlot();
  const startedAt = Date.now();
  const shell = userShell();
  const args = process.platform === 'win32' ? ['/c', input.command] : ['-lc', input.command];

  return new Promise<RemoteExecResult>((resolveResult, rejectResult) => {
    let child: ChildProcess;
    try {
      child = spawn(shell, args, {
        cwd,
        env: { ...process.env, TERM: process.env.TERM || 'xterm-256color' },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      release();
      rejectResult(error);
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let collectedBytes = 0;
    let truncated = false;
    let timedOut = false;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let settled = false;

    const append = (target: Buffer[], chunk: Buffer) => {
      if (collectedBytes >= LINK_BUDGET.execOutputBytes) { truncated = true; return; }
      const remaining = LINK_BUDGET.execOutputBytes - collectedBytes;
      if (chunk.length <= remaining) {
        target.push(chunk);
        collectedBytes += chunk.length;
      } else {
        target.push(chunk.subarray(0, remaining));
        collectedBytes += remaining;
        truncated = true;
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => append(stdoutChunks, chunk));
    child.stderr?.on('data', (chunk: Buffer) => append(stderrChunks, chunk));

    const finish = (err?: Error, exitCode: number | null = null, exitSignal?: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceKillTimer);
      signal?.removeEventListener('abort', onAbort);
      release();
      if (err) { rejectResult(err); return; }
      resolveResult({
        exitCode,
        ...(exitSignal ? { signal: exitSignal } : {}),
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        truncated,
        timedOut,
        durationMs: Date.now() - startedAt,
        cwd,
      });
    };

    const onAbort = () => {
      forceKillTimer ??= terminateGroup(child);
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      forceKillTimer ??= terminateGroup(child);
    }, timeoutMs);
    timer.unref();

    child.once('error', (error) => finish(error));
    child.once('close', (code, exitSignal) => finish(undefined, code, exitSignal));
  });
}

/** Bridges one interactive WebSocket (`GET /api/remote/shell`) to a login PTY on this machine. */
export function attachRemoteShell(
  socket: WebSocket,
  query: { cwd?: string; cols?: number; rows?: number },
  onRevoke: (cb: () => void) => () => void,
  mux: string | undefined,
): void {
  let cwd: string;
  let release: () => void;
  try {
    cwd = resolveCwd(query.cwd);
    release = acquireSlot();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to start remote shell';
    if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'error', message }));
    socket.close(1008, error instanceof AppError ? error.code : 'REMOTE_EXEC_FAILED');
    return;
  }

  const cols = Math.max(20, Math.min(400, Math.trunc(query.cols || 120)));
  const rows = Math.max(5, Math.min(200, Math.trunc(query.rows || 36)));
  const shell = userShell();

  if (process.platform === 'win32' || !mux) {
    release();
    const message = process.platform === 'win32'
      ? 'Interactive remote shell is not yet supported on Windows; pass a command instead'
      : 'Interactive riffet ssh requires riffet-mux on the target server';
    if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'error', message }));
    socket.close(1008, message);
    return;
  }

  const child = spawn(mux, ['pty-stdio', shell, String(cols), String(rows)], {
    cwd,
    env: { ...process.env, TERM: process.env.TERM || 'xterm-256color' },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    detached: true,
  });

  const ctrl = child.stdio[3] as Writable;
  child.stdin?.on('error', () => undefined);
  ctrl.on('error', () => undefined);
  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');
  let cleaned = false;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    unwatch();
    // The relay owns the PTY session. Closing fd 3 ends it even if Node exits.
    ctrl.destroy();
    child.stdin?.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  };

  const unwatch = onRevoke(() => {
    if (socket.readyState === 1) socket.close(4003, 'Link revoked');
    cleanup();
  });

  const send = (payload: Record<string, unknown>) => {
    if (cleaned || socket.readyState !== 1) return;
    if (socket.bufferedAmount > LINK_BUDGET.relayBufferBytes) {
      socket.close(1013, 'Remote shell output exceeded buffer limit');
      cleanup();
      return;
    }
    socket.send(JSON.stringify(payload));
  };

  child.stdout?.on('data', (chunk: Buffer) => {
    const text = stdoutDecoder.write(chunk);
    if (text) send({ type: 'output', data: text });
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    const text = stderrDecoder.write(chunk);
    if (text) send({ type: 'output', data: text });
  });

  child.once('error', (error) => {
    send({ type: 'error', message: error.message });
    if (socket.readyState === 1) socket.close(1011, 'Shell spawn failed');
    cleanup();
  });

  child.once('close', (exitCode, signal) => {
    release();
    const tail = stdoutDecoder.end() + stderrDecoder.end();
    if (tail) send({ type: 'output', data: tail });
    if (exitCode === null) send({ type: 'error', message: signal ? `Remote shell ended on ${signal}` : 'Remote shell exit unavailable' });
    else send({ type: 'exit', exitCode });
    if (socket.readyState === 1) socket.close(1000);
    cleanup();
  });

  const write = (stream: Writable, data: string | Buffer) => {
    if (stream.writableLength + Buffer.byteLength(data) > LINK_BUDGET.relayBufferBytes) {
      socket.close(1013, 'Remote shell input exceeded buffer limit');
      cleanup();
      return;
    }
    stream.write(data);
  };

  socket.on('message', (raw) => {
    if (cleaned) return;
    try {
      const msg = JSON.parse(String(raw)) as { type?: string; data?: string; cols?: number; rows?: number };
      if (msg.type === 'input' && typeof msg.data === 'string' && child.stdin) {
        write(child.stdin, msg.data);
      } else if (msg.type === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
        // fd 3 carries a fixed-size pair of little-endian u16 values.
        const size = Buffer.allocUnsafe(4);
        size.writeUInt16LE(Math.max(20, Math.min(400, Math.trunc(msg.cols))), 0);
        size.writeUInt16LE(Math.max(5, Math.min(200, Math.trunc(msg.rows))), 2);
        write(ctrl, size);
      }
    } catch { /* Ignore malformed client frames. */ }
  });

  socket.once('close', cleanup);
  socket.once('error', cleanup);
}
