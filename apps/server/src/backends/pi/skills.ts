import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { canonicalPathSync, samePathSync } from '@riffet/plugin-api/kit';
import { PI_SKILL_DIRECTORIES } from '../shared/skill-files.js';

/** Pi looks for shared project skills from the working directory up to the first .git file or directory. */
export async function piSkillRoots(agentDir: string, cwd?: string): Promise<string[]> {
  const sharedUser = canonicalPathSync(join(homedir(), PI_SKILL_DIRECTORIES.shared));
  const roots: string[] = [];
  if (cwd) {
    roots.push(resolve(cwd, PI_SKILL_DIRECTORIES.project));
    let dir = resolve(cwd);
    for (;;) {
      const shared = join(dir, PI_SKILL_DIRECTORIES.shared);
      if (!samePathSync(shared, sharedUser)) roots.push(shared);
      const parent = dirname(dir);
      if (dir === parent || await access(join(dir, '.git')).then(() => true, () => false)) break;
      dir = parent;
    }
  }
  const result: string[] = [];
  for (const root of [...roots, join(agentDir, PI_SKILL_DIRECTORIES.user), sharedUser]) {
    if (!result.some(existing => samePathSync(existing, root))) result.push(root);
  }
  return result;
}
