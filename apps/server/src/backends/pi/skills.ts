import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PI_SKILL_DIRECTORIES } from '../shared/skill-files.js';

/** Pi looks for shared project skills from the working directory up to the first .git file or directory. */
export async function piSkillRoots(agentDir: string, cwd?: string): Promise<string[]> {
  const sharedUser = resolve(homedir(), PI_SKILL_DIRECTORIES.shared);
  const roots: string[] = [];
  if (cwd) {
    roots.push(resolve(cwd, PI_SKILL_DIRECTORIES.project));
    let dir = resolve(cwd);
    for (;;) {
      const shared = join(dir, PI_SKILL_DIRECTORIES.shared);
      if (shared !== sharedUser) roots.push(shared);
      const parent = dirname(dir);
      if (dir === parent || await access(join(dir, '.git')).then(() => true, () => false)) break;
      dir = parent;
    }
  }
  return [...new Set([...roots, join(agentDir, PI_SKILL_DIRECTORIES.user), sharedUser])];
}
