import { constants } from 'node:fs';
import { access, open, realpath, statfs } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const CGROUP2_SUPER_MAGIC = 0x63677270;

/**
 * Verifies an operator-configured Linux cgroup v2 delegation root named by `envVar`.
 * Rejects non-Linux hosts, non-cgroupfs mounts, symlinked or unnormalized paths, and
 * directories lacking write access or `cgroup.kill`.
 */
export async function delegatedCgroupRoot(envVar: string): Promise<string | undefined> {
  const root = process.env[envVar];
  if (
    process.platform !== 'linux' ||
    !root?.startsWith('/sys/fs/cgroup/') ||
    root !== resolve(root)
  ) {
    return undefined;
  }
  try {
    if (await realpath(root) !== root || (await statfs(root)).type !== CGROUP2_SUPER_MAGIC) {
      return undefined;
    }
    await access(root, constants.W_OK);
    await access(join(root, 'cgroup.kill'));
    return root;
  } catch {
    return undefined;
  }
}

/**
 * Reads `cgroup.events` inside `leafPath` via `O_NOFOLLOW` and checks whether the
 * cgroup is populated, binding the result to the expected `dev:ino` kernfs identity.
 */
export async function cgroupPopulated(leafPath: string, expectedEventsInode: string): Promise<boolean | undefined> {
  try {
    const events = await open(join(leafPath, 'cgroup.events'), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await events.stat({ bigint: true });
      if (`${info.dev}:${info.ino}` !== expectedEventsInode) return undefined;
      const lines = (await events.readFile('utf8')).split('\n');
      if (lines.includes('populated 0')) return false;
      if (lines.includes('populated 1')) return true;
    } finally {
      await events.close();
    }
  } catch {
    /* Missing or unreadable evidence leaves population unknown. */
  }
  return undefined;
}
