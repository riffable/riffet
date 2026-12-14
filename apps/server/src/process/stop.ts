import { setTimeout as sleep } from 'node:timers/promises';
import { SERVER_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import {
  canTerminateInstance,
  mapProcesses,
  nativeProcessAvailable,
  probe,
  ProcessControls,
  waitExit,
  type ProcessRow,
} from './index.js';

const WAIT_EXIT_SLICE_MS = 250;

/** Only the instances captured while the owner still held them. A new member never inherits an old stop. */
export async function stopInstances(
  rows: readonly ProcessRow[],
  options: { force?: boolean; graceMs?: number } = {},
): Promise<boolean> {
  if (!rows.length || rows.some(row => row.pid <= 1 || row.pid === process.pid)) return false;
  let pending = rows;
  let useWaitExit = nativeProcessAvailable;
  const exited = async (timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const gone = await mapProcesses(pending, async row => {
        const current = await probe(row.pid);
        return current.kind === 'gone' || (current.kind === 'found' && current.start !== row.start);
      });
      pending = pending.filter((_, index) => !gone[index]);
      if (!pending.length) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      if (useWaitExit && pending.length === 1) {
        const sliceMs = Math.min(remaining, WAIT_EXIT_SLICE_MS);
        const startedAt = Date.now();
        const result = await waitExit(pending[0]!, sliceMs);
        if (result === undefined) {
          // Older binary, unavailable, or concurrent waitExit cap reached: fall back to polling.
          useWaitExit = false;
        } else if (result === 'exited') {
          pending = [];
          return true;
        } else {
          if (Date.now() >= deadline || Date.now() - startedAt >= Math.min(sliceMs, SERVER_BUDGET.processExitPollMs)) {
            continue;
          }
          useWaitExit = false;
        }
      }
      // This can be a standalone CLI's last operation after its detached launcher has exited.
      await sleep(Math.min(remaining, SERVER_BUDGET.processExitPollMs));
    }
  };

  if (!canTerminateInstance) return exited(options.graceMs ?? 0);
  const controls = new ProcessControls();
  try {
    // A group member can leave while its launcher handles HUP. Never acquire a
    // new reference after the grace period or when escalating a previous TERM.
    const pinned = await mapProcesses(rows, row => controls.pin(row));
    if (await exited(options.graceMs ?? 0)) return true;
    const unavailable = new Set(rows.filter((_, index) => !pinned[index]));
    if (pending.some(row => unavailable.has(row))) return false;
    if (!options.force) {
      const sent = await mapProcesses(pending, row => controls.signal(row, 'SIGTERM'));
      const unconfirmed = new Set(pending.filter((_, index) => !sent[index]));
      if (await exited(SERVER_BUDGET.nativeStopProcessExitMs)) return true;
      if (pending.some(row => unconfirmed.has(row))) return false;
    }
    await mapProcesses(pending, row => controls.signal(row, 'SIGKILL'));
    return await exited(SERVER_BUDGET.nativeStopProcessExitMs);
  } finally { controls.close(); }
}
