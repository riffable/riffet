import { lstat, mkdir, mkdtemp, opendir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
// The system temporary directory keeps the full path below sockaddr_un's shortest limit.
const rootOf = (uid: number): string => `/tmp/riffet-egress-${uid}`;

async function privateDirectory(path: string, uid: number): Promise<boolean> {
  const info = await lstat(path).catch(error => { if (!missing(error)) throw error; });
  return Boolean(info?.isDirectory() && info.uid === uid && (info.mode & 0o077) === 0);
}

function pidIsGone(pid: number): boolean {
  if (pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

async function sweep(root: string, uid: number): Promise<void> {
  if (!await privateDirectory(root, uid)) return;
  const entries = await opendir(root).catch(error => { if (!missing(error)) throw error; });
  if (!entries) return;
  for await (const entry of entries) {
    const match = /^([1-9]\d{0,9})-[a-zA-Z0-9]{6}$/.exec(entry.name);
    if (!entry.isDirectory() || !match || !pidIsGone(Number(match[1]))) continue;
    const dir = join(root, entry.name);
    if (!await privateDirectory(dir, uid)) continue;
    const socket = join(dir, 'proxy.sock');
    const info = await lstat(socket).catch(error => { if (!missing(error)) throw error; });
    if (info) {
      if (!info.isSocket() || info.uid !== uid) continue;
      await unlink(socket).catch(error => { if (!missing(error)) throw error; });
    }
    // Only remove the expected socket and empty directory. Leave any other contents alone.
    await rmdir(dir).catch(error => { if (!missing(error) && (error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error; });
  }
}

let cleanup: Promise<void> | undefined;

/** One scan when the Linux host starts. A live or inaccessible PID may own an active proxy. */
export function cleanStaleEgressDirectories(): Promise<void> {
  const uid = process.geteuid?.();
  if (uid === undefined) return Promise.resolve();
  return cleanup ??= sweep(rootOf(uid), uid).catch(error => {
    // An unreadable stale entry should not prevent creating a new private proxy directory.
    console.warn('[riffet] could not finish cleaning stale plugin egress sockets:', error);
  });
}

export async function createEgressDirectory(): Promise<string> {
  const uid = process.geteuid?.();
  if (uid === undefined) throw new Error('The plugin egress socket needs a Unix user ID');
  const root = rootOf(uid);
  await cleanStaleEgressDirectories();
  await mkdir(root, { mode: 0o700 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; });
  if (!await privateDirectory(root, uid)) throw new Error('The plugin egress directory must be private and owned by the service user');
  return mkdtemp(join(root, `${process.pid}-`));
}
