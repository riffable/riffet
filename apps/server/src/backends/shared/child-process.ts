import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { childHasExited, waitForExit, waitForProcessGroupExit } from '../../../../../packages/plugin-api/src/kit/child-process.js';
import { canTerminateInstance, details, hasLaunchMarker, mapProcesses, probe, snapshot, type ProcessRow, type ProcessSnapshot } from '../../process/index.js';
import { stopInstances } from '../../process/stop.js';

export { childHasExited, waitForExit, waitForProcessGroupExit };

export interface AppServerChild { child: ChildProcess; marker: string }

/** A wrapper can spawn a native child and exit before the first socket or process lookup. */
export function spawnAppServer(
  options: { executable: string; args?: string[]; cwd: string; env?: NodeJS.ProcessEnv },
  args: string[],
): AppServerChild {
  const marker = randomUUID();
  const child = spawn(options.executable, [...(options.args ?? []), 'app-server', ...args], {
    cwd: options.cwd,
    env: { ...(options.env ?? process.env), RIFFET_APP_SERVER_LAUNCH: marker },
    stdio: 'ignore',
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  return { child, marker };
}

/** The caller verified this member's endpoint. Require it to still anchor exactly this sampled group. */
export async function stopVerifiedGroup(anchor: ProcessRow, table: ProcessSnapshot): Promise<boolean> {
  const pids = table.groups.get(anchor.pgid);
  if (!table.complete || anchor.pgid <= 1 || !pids?.includes(anchor.pid) || table.rows.get(anchor.pid)?.start !== anchor.start) return false;
  // A listener attached under a wrapper may authorize its own launch group, never an unrelated
  // shell that happens to be its parent. Verify the launcher names exactly the same endpoint.
  const leader = table.rows.get(anchor.pgid);
  if (leader && leader.pid !== anchor.pid) {
    const [wrapper, listener] = await Promise.all([details(leader, ['argv']), details(anchor, ['argv'])]);
    const endpoint = (args?: string[]) => {
      const index = args?.indexOf('--listen') ?? -1;
      return index > 0 && args?.includes('app-server') ? args[index + 1] : undefined;
    };
    const address = endpoint(listener?.argv);
    if (!address || address !== endpoint(wrapper?.argv)) return false;
  }
  const current = await probe(anchor.pid);
  if (current.kind !== 'found' || current.start !== anchor.start || current.pgid !== anchor.pgid) return false;
  if (!await stopInstances(pids.map(pid => table.rows.get(pid)!))) return false;
  // A late child can still hold the socket. Never add it to a stop already in progress.
  return waitForProcessGroupExit(anchor.pgid, SERVER_BUDGET.nativeStopProcessExitMs);
}

async function stopDirectChild(child: ChildProcess): Promise<void> {
  if (childHasExited(child)) return;
  child.kill('SIGTERM');
  if (await waitForExit(child, SERVER_BUDGET.nativeStopProcessExitMs)) return;
  child.kill('SIGKILL');
  if (!await waitForExit(child, SERVER_BUDGET.nativeStopProcessExitMs)) throw new Error('App-server did not exit');
}

export async function stopAppServerChild({ child, marker }: AppServerChild): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') return stopDirectChild(child);
  const table = canTerminateInstance ? await snapshot() : undefined;
  if (table?.complete) {
    const leader = table.rows.get(pid);
    if (!childHasExited(child) && leader?.pgid === pid && leader.ppid === process.pid) {
      if (await stopVerifiedGroup(leader, table)) return;
    } else if (childHasExited(child)) {
      // Once Node reaped the wrapper the numeric group is only a search key. Every survivor
      // must carry the marker that this particular spawn passed to its descendants.
      const members = (table.groups.get(pid) ?? []).map(member => table.rows.get(member)!);
      const matches = await mapProcesses(members, row => hasLaunchMarker(row, marker));
      if (matches.includes(false)) throw new Error('App-server group belongs to another launch');
      if (members.length && matches.every(match => match === true) && await stopVerifiedGroup(members[0]!, table)) return;
    }
  }
  // The only fallback is the still-owned ChildProcess handle. Preserve artifacts if a survivor
  // cannot be verified or the platform does not support an instance-bound signal.
  await stopDirectChild(child);
  if (!await waitForProcessGroupExit(pid, SERVER_BUDGET.nativeStopProcessExitMs)) {
    throw new Error('Could not confirm that the original app-server group exited');
  }
}
