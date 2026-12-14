import { realpath, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { cgroupPopulated, delegatedCgroupRoot } from '../process/cgroup.js';
import { nativeProcessAvailable, probe, sameBoot, sameScope, taskHostBinary } from '../process/index.js';

/** Only the operator's service configuration can authorise a delegation. The
 * task host additionally checks ownership, type and rights on open descriptors. */
export async function taskTreeRoot(): Promise<string | undefined> {
  if (!nativeProcessAvailable || !taskHostBinary()) return undefined;
  return delegatedCgroupRoot('RIFFET_TASK_CGROUP_ROOT');
}

/** Bind evidence to the actual kernfs file opened by the host before fork. */
export function treePopulated(path: string, expected: string): Promise<boolean | undefined> {
  return cgroupPopulated(path, expected);
}

/** Last resort after a lost host. Never reconstruct signal authority from a
 * pathname. Keep the empty leaf until the final database update commits. */
export async function taskTreeDrained(id: string, start?: string, expected?: string, cleanup = false): Promise<boolean> {
  if (!start || !expected) return false;
  const self = await probe(process.pid);
  if (self.kind !== 'found') return false;
  if (sameBoot(start, self.start) === false) return true;
  if (sameScope(start, self.start) !== true) return false;
  const root = await taskTreeRoot();
  if (!root) return false;
  const leaf = join(root, 'riffet-task-' + id);
  try {
    if (await realpath(leaf) !== leaf || await treePopulated(leaf, expected) !== false) return false;
    // Recheck the original event inode on cleanup too. A concurrent new arrival
    // makes the kernel reject rmdir, and we never descend into other groups.
    if (cleanup) await rmdir(leaf);
    return true;
  } catch { return false; }
}
