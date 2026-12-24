import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ensureMemberHome } from '../apps/server/src/assistant/home.js';
import { standingLaunchArgs } from '../apps/server/src/backends/claude/standing.js';
import { codexStanding, standingSkill } from '../apps/server/src/backends/codex/standing.js';
import { prepareStandingGeminiDir } from '../plugins/riffet/antigravity/standing.js';
import { prepareStandingLaunch } from '../plugins/riffet/cursor/backend/standing.js';

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'riffet-member-parity-'))); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** Check the files chosen by the actual launch builders, independently of what the slash menu advertises. */
it.each(['shared', 'project'] as const)('keeps the same member skills on all five backends in a %s workspace', async audience => {
  const stateDir = join(root, 'state');
  const member = join(stateDir, 'team', 'writer');
  const cwd = join(root, 'work');
  const pack = join(member, 'packs', 'review');
  const file = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const skill = (dir: string, name: string) => file(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Test\n---\n${name}`);
  mkdirSync(cwd);
  file(join(member, 'AGENTS.md'), 'Writer rules');
  file(join(pack, '.claude-plugin', 'plugin.json'), '{"name":"review"}');
  skill(join(pack, 'skills', 'review'), 'review');
  const home = ensureMemberHome(stateDir, member, { memberId: 'writer', ...(audience === 'shared' ? { audience: 'public' } : { projectScoped: true }) });
  const launch = { ...home, compactAtTokens: 0, pluginDirs: [home.pluginDir, ...home.packDirs()], mcpConfigFiles: home.mcpConfigFiles() };
  skill(join(home.skillsDir, 'draft'), 'draft');
  skill(join(root, 'checkout', 'linked'), 'linked');
  skill(join(root, 'checkout', 'neighbor'), 'neighbor');
  symlinkSync(join(root, 'checkout', 'linked'), join(home.skillsDir, 'linked'), 'junction');
  if (audience === 'shared') {
    skill(join(member, 'memory', 'private'), 'private');
    symlinkSync(join(member, 'memory', 'private'), join(home.skillsDir, 'private'), 'junction');
  }

  const fromArgs = (args: string[]) => args.flatMap((arg, i) => arg === '--plugin-dir' ? [join(args[i + 1]!, 'skills')] : []);
  const configDir = join(root, 'cursor');
  const baseProfile = { configDir, executable: 'cursor-agent', disableAutoUpdate: true, identityKey: 'fixture' };
  const claude = fromArgs(await standingLaunchArgs(launch, cwd, cwd, []));
  const cursor = fromArgs(prepareStandingLaunch({ baseProfile, stateDir, cwd, launch }).args);
  const agy = prepareStandingGeminiDir({ stateDir, cwd, launch });
  const antigravity = [join(agy.standingDir, 'config', 'skills')];
  const candidates = ['draft', 'linked', 'review', 'private', 'neighbor'];
  const expected = ['draft', 'linked', 'review'];
  for (const [backend, dirs] of Object.entries({ claude, cursor, antigravity })) {
    const available = candidates.filter(name => dirs.some(dir => {
      const path = join(dir, name, 'SKILL.md');
      return existsSync(path) && readFileSync(path, 'utf8').includes(`name: ${name}\n`);
    }));
    expect(available, backend).toEqual(expected);
  }
  for (const backend of ['codex', 'traex'] as const) {
    const standing = codexStanding(launch, backend)!;
    const available = candidates.filter(name => {
      const dir = name === 'review' ? join(pack, 'skills') : name === 'neighbor' ? join(root, 'checkout') : home.skillsDir;
      const path = join(dir, name, 'SKILL.md');
      return existsSync(path) && standingSkill(realpathSync(path), standing);
    });
    expect(available, backend).toEqual(expected);
  }
});
