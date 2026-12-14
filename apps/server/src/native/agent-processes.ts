import { readFile } from 'node:fs/promises';
import { macMemoryPressure, type ProcessSnapshot } from '../process/index.js';

/** The roots of one conversation's processes: its CLI's pane process, its terminal host daemon (`riffet-mux`), and its app-server's process group. */
export interface AgentProcessRoots { panePid?: number; daemonPid?: number; appServerPgid?: number }

/** Order-independent resident memory attribution separating per-conversation exclusive trees from shared processes. */
export interface AgentMemoryBreakdown<K> {
  exclusive: Map<K, number>;
  sharedBytes: number;
  sharedPids: Map<number, K[]>;
  totalBytes: number;
}

/**
 * Computes order-independent resident memory attribution across conversations:
 * - Processes reachable from exactly one conversation count toward its `exclusive` bytes (what reclaiming it frees).
 * - Processes reachable from multiple conversations count once toward `sharedBytes` and `sharedPids`, never charged
 *   to an arbitrary first conversation in map iteration order.
 * - `totalBytes` is the exact sum of every reachable process counted once (`sum(exclusive) + sharedBytes`).
 * Returns empty / zero totals when the snapshot is missing or incomplete.
 */
export function agentMemoryBreakdown<K>(
  roots: ReadonlyMap<K, AgentProcessRoots>,
  table: ProcessSnapshot | undefined,
): AgentMemoryBreakdown<K> {
  const exclusive = new Map<K, number>();
  const sharedPids = new Map<number, K[]>();
  if (!table?.complete) return { exclusive, sharedBytes: 0, sharedPids, totalBytes: 0 };

  const { rows, children, groups } = table;
  const ownersByPid = new Map<number, K[]>();

  for (const [key, { panePid, daemonPid, appServerPgid }] of roots) {
    exclusive.set(key, 0);
    const seen = new Set<number>();
    const pending = [
      ...(panePid ? [panePid] : []),
      ...(appServerPgid ? groups.get(appServerPgid) ?? [] : []),
    ];
    while (pending.length) {
      const pid = pending.pop()!;
      if (seen.has(pid) || !rows.has(pid)) continue;
      seen.add(pid);
      const owners = ownersByPid.get(pid);
      if (owners) owners.push(key);
      else ownersByPid.set(pid, [key]);
      const kids = children.get(pid);
      if (kids) pending.push(...kids);
    }
    if (daemonPid && !seen.has(daemonPid) && rows.has(daemonPid)) {
      seen.add(daemonPid);
      const owners = ownersByPid.get(daemonPid);
      if (owners) owners.push(key);
      else ownersByPid.set(daemonPid, [key]);
    }
  }

  let sharedBytes = 0;
  let totalBytes = 0;
  for (const [pid, owners] of ownersByPid) {
    const bytes = rows.get(pid)?.rssBytes ?? 0;
    totalBytes += bytes;
    if (owners.length === 1) {
      const owner = owners[0]!;
      exclusive.set(owner, (exclusive.get(owner) ?? 0) + bytes);
    } else {
      sharedBytes += bytes;
      sharedPids.set(pid, owners);
    }
  }

  return { exclusive, sharedBytes, sharedPids, totalBytes };
}

/**
 * Exclusive resident memory of each conversation's processes, by the key `roots` gives them: the whole tree
 * under its pane process, plus every member of its app-server's process group and their trees, excluding
 * processes shared with another conversation. Do not base memory reclamation on a partial tree.
 */
export function agentMemory<K>(roots: ReadonlyMap<K, AgentProcessRoots>, table: ProcessSnapshot | undefined): Map<K, number> {
  return agentMemoryBreakdown(roots, table).exclusive;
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
