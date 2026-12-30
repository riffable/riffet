import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { PassThrough, type Writable } from 'node:stream';

export interface SpawnedPtyStdio {
  child: ChildProcess;
  /** Writable control channel accepting 4-byte LE `(u16 cols, u16 rows)` resize frames; closing terminates the PTY. */
  ctrl: Writable;
  /** Closes the control channel and cleans up any Windows named pipe listener. */
  closeControl: () => void;
}

/**
 * Spawns `riffet-mux pty-stdio` with a unified resize/lifecycle control channel across platforms:
 * - Unix: fd 3 (`stdio[3]`), zero overhead.
 * - Windows: named pipe (`\\.\pipe\riffet-pty-<uuid>`) passed via `--ctrl-pipe`, preserving the exact
 *   4-byte little-endian `(cols, rows)` resize protocol and EOF-terminates-child-tree invariant.
 */
export function spawnPtyStdio(options: {
  muxBin: string;
  command: string;
  args?: readonly string[];
  cols: number;
  rows: number;
  cwd: string;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): SpawnedPtyStdio {
  const platform = options.platform ?? process.platform;
  const tailArgs = options.args && options.args.length > 0 ? ['--', ...options.args] : [];

  if (platform !== 'win32') {
    const child = spawn(
      options.muxBin,
      ['pty-stdio', options.command, String(options.cols), String(options.rows), ...tailArgs],
      {
        cwd: options.cwd,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        detached: true,
      },
    );
    const ctrl = child.stdio[3] as Writable;
    ctrl.on('error', () => undefined);
    return {
      child,
      ctrl,
      closeControl: () => {
        try { ctrl.destroy(); } catch { /* ignore */ }
      },
    };
  }

  const pipePath = `\\\\.\\pipe\\riffet-pty-${randomUUID()}`;
  const ctrl = new PassThrough();
  ctrl.on('error', () => undefined);
  let activeSocket: net.Socket | undefined;
  let accepted = false;
  let closed = false;

  const server = net.createServer(socket => {
    if (closed || accepted) {
      socket.destroy();
      return;
    }
    accepted = true;
    activeSocket = socket;
    socket.on('error', () => undefined);
    try { server.close(); } catch { /* ignore */ }
    ctrl.pipe(socket);
  });
  server.on('error', () => undefined);
  server.listen(pipePath);

  const closeControl = () => {
    if (closed) return;
    closed = true;
    try { ctrl.destroy(); } catch { /* ignore */ }
    try { activeSocket?.destroy(); } catch { /* ignore */ }
    try { server.close(); } catch { /* ignore */ }
  };

  const child = spawn(
    options.muxBin,
    ['pty-stdio', options.command, String(options.cols), String(options.rows), '--ctrl-pipe', pipePath, ...tailArgs],
    {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  child.once('close', closeControl);
  child.once('error', closeControl);

  return { child, ctrl, closeControl };
}
