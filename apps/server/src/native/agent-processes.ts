import { readFile } from 'node:fs/promises';
import { macMemoryPressure, type ProcessSnapshot } from '../process/index.js';

/** The roots of one conversation's processes: its CLI's pane process, its app-server's process group. */
export interface AgentProcessRoots { panePid?: number; appServerPgid?: number }

/**
 * Resident memory of each conversation's processes, by the key `roots` gives them: the whole tree
 * under its pane process, plus every member of its app-server's process group and their trees. A
 * process counted under one key is not counted again. Do not base memory reclamation on a partial tree.
 */
export function agentMemory<K>(roots: ReadonlyMap<K, AgentProcessRoots>, table: ProcessSnapshot | undefined): Map<K, number> {
  const result = new Map<K, number>();
  if (!table?.complete) return result;
  const { rows, children, groups } = table;
  const counted = new Set<number>();
  for (const [key, { panePid, appServerPgid }] of roots) {
    let total = 0;
    const pending = [...(panePid ? [panePid] : []), ...(appServerPgid ? groups.get(appServerPgid) ?? [] : [])];
    while (pending.length) {
      const pid = pending.pop()!;
      const row = rows.get(pid);
      if (!row || counted.has(pid)) continue;
      counted.add(pid);
      total += row.rssBytes;
      pending.push(...children.get(pid) ?? []);
    }
    result.set(key, total);
  }
  return result;
}

export type MemoryPressure = 'normal' | 'warning' | 'critical';

/**
 * The system's memory pressure as the kernel reports it: macOS's VM pressure level, Linux's PSI
 * (`/proc/pressure/memory`, the share of the last 10 s some or all tasks stalled on memory).
 * `normal` where neither can be read.
 */
export async function memoryPressure(): Promise<MemoryPressure> {
  if (process.platform === 'darwin') {
    const level = await macMemoryPressure() ?? 1;
    // 1 normal, 2 warn, 4 critical (`sys/kern_memorystatus.h`).
    return level >= 4 ? 'critical' : level >= 2 ? 'warning' : 'normal';
  }
  if (process.platform === 'linux') {
    const text = await readFile('/proc/pressure/memory', 'utf8').catch(() => '');
    const avg10 = (kind: string) => Number(new RegExp(`^${kind} avg10=([\\d.]+)`, 'm').exec(text)?.[1] ?? 0);
    return avg10('full') >= 5 ? 'critical' : avg10('some') >= 10 ? 'warning' : 'normal';
  }
  return 'normal';
}
