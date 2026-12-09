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

/** [graceMs] first waits for a group already told to stop (a hang-up, say) to exit on its own. */
export async function stopProcessGroup(pid: number, graceMs = 0): Promise<void> {
  if (graceMs > 0 && await waitForProcessGroupExit(pid, graceMs)) return;
  signalProcessGroup(pid, 'SIGTERM');
  if (await waitForProcessGroupExit(pid, 2_000)) return;
  signalProcessGroup(pid, 'SIGKILL');
  if (await waitForProcessGroupExit(pid, 2_000)) return;
  throw new Error(`Process group ${pid} did not exit after SIGKILL`);
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); }
  catch (error) {
    if (isErrnoException(error) && error.code === 'ESRCH') return;
    throw error;
  }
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
