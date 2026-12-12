import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Project } from '@riffet/contracts';
import { AppError } from './errors.js';
import { ensureSafeDirectoryBelow } from './paths.js';

/** A CLI management read needs a cwd, but must not borrow a task or the last selected project. */
export async function queryDirectory(project: Pick<Project, 'cwd'> | undefined, profile: { backendId: string; id: string }): Promise<string> {
  if (project) return project.cwd;
  const cache = process.platform === 'darwin' ? join(homedir(), 'Library', 'Caches')
    : process.env.XDG_CACHE_HOME?.startsWith('/') ? process.env.XDG_CACHE_HOME : join(homedir(), '.cache');
  const identity = createHash('sha256').update(JSON.stringify([profile.backendId, profile.id])).digest('hex').slice(0, 24);
  // Host/OS symlinks in `$HOME` or `XDG_CACHE_HOME` (e.g. `/home/<user> -> /data00/home/<user>`)
  // are resolved before validating Riffet's own managed subdirectories against symlink hijacking.
  return await ensureSafeDirectoryBelow(cache, ['riffet', 'queries', identity], {
    mode: 0o700,
    onUnsafe: () => new AppError('NATIVE_QUERY_DIRECTORY_UNAVAILABLE', 'The native catalog directory is unavailable', 503),
  });
}
