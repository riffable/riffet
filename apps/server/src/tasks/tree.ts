import { constants } from 'node:fs';
import { access, open, realpath, rmdir, statfs } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { nativeProcessAvailable, probe, sameBoot, sameScope, taskHostBinary } from '../process/index.js';

const CGROUP2_SUPER_MAGIC = 0x63677270;

/** Only the operator's service configuration can authorise a delegation. The
 * task host additionally checks ownership, type and rights on open descriptors. */
export async function taskTreeRoot(): Promise<string | undefined> {
  const root = process.env.RIFFET_TASK_CGROUP_ROOT;
  if (process.platform !== 'linux' || !nativeProcessAvailable || !taskHostBinary() ||
      !root?.startsWith('/sys/fs/cgroup/') || root !== resolve(root)) return undefined;
  try {
    if (await realpath(root) !== root || (await statfs(root)).type !== CGROUP2_SUPER_MAGIC) return undefined;
    await access(root, constants.W_OK);
    await access(join(root, 'cgroup.kill'));
    return root;
  } catch { return undefined; }
}

/** Bind evidence to the actual kernfs file opened by the host before fork. */
export async function treePopulated(path: string, expected: string): Promise<boolean | undefined> {
  try {
    const events = await open(join(path, 'cgroup.events'), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await events.stat({ bigint: true });
      if (`${info.dev}:${info.ino}` !== expected) return undefined;
      const lines = (await events.readFile('utf8')).split('\n');
      if (lines.includes('populated 0')) return false;
      if (lines.includes('populated 1')) return true;
    } finally { await events.close(); }
  } catch { /* Missing or unreadable evidence keeps the task open. */ }
  return undefined;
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
