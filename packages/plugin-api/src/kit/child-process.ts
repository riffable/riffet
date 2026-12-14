import type { ChildProcess } from 'node:child_process';

/** A child that never got a pid failed to spawn, so it counts as exited as well. */
export function childHasExited(child: ChildProcess): boolean {
  return child.pid === undefined || child.exitCode !== null || child.signalCode !== null;
}

/** Resolves true once the child has exited, or false when `timeoutMs` passes first. */
export async function waitForExit(child: ChildProcess, timeoutMs?: number): Promise<boolean> {
  if (childHasExited(child)) return true;
  return await new Promise<boolean>(resolvePromise => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (exited: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolvePromise(exited || childHasExited(child));
    };
    const onExit = () => finish(true);
    if (timeoutMs !== undefined) timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
  });
}

/**
 * Only call for a direct child spawned detached on POSIX. The leader reserves
 * its group number until it is reaped. Never retry a numeric PGID after exit.
 */
export function signalOwnedGroup(child: ChildProcess, signal: NodeJS.Signals): boolean {
  if (childHasExited(child) || !child.pid || child.pid <= 1) return false;
  if (process.platform === 'win32') return child.kill(signal);
  try { return process.kill(-child.pid, signal); }
  catch (error) {
    if (isErrnoException(error) && error.code === 'ESRCH') return false;
    throw error;
  }
}

/** A bare number from older callers can only be used to observe an exit. */
export async function stopProcessGroup(owner: ChildProcess | number, graceMs = 0): Promise<void> {
  const pid = typeof owner === 'number' ? owner : owner.pid;
  if (pid === undefined) return;
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Invalid process group');
  if (graceMs > 0 && await waitForProcessGroupExit(pid, graceMs)) return;
  if (typeof owner === 'number') {
    if (!processGroupExists(pid)) return;
    throw new Error('Stopping a process group requires its original ChildProcess');
  }
  if (signalOwnedGroup(owner, 'SIGTERM') && !await waitForExit(owner, 2_000)) {
    signalOwnedGroup(owner, 'SIGKILL');
  }
  if (!await waitForProcessGroupExit(pid, 2_000)) throw new Error('Could not confirm that the original group exited');
}

export async function waitForProcessGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (processGroupExists(pid)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await new Promise<void>(resolve => setTimeout(resolve, Math.min(25, remaining)));
  }
  return true;
}

function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ESRCH') return false;
    if (isErrnoException(error) && error.code === 'EPERM') return true;
    throw error;
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
