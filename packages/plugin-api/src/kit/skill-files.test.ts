import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memberSkillDirectories, scanSkillDirectories, syncSkillDirectories } from './skill-files.js';

let root: string;
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'member-skills-'))); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it('preserves checkout aliases and keeps model-only skills out of the slash menu', async () => {
  const skills = join(root, 'state', 'member', '.claude', 'skills');
  const checkout = join(root, 'repo', 'shared');
  for (const dir of [checkout, join(skills, 'internal'), join(checkout, 'examples')]) await mkdir(dir, { recursive: true });
  await writeFile(join(checkout, 'SKILL.md'), '---\ndescription: Example\n---');
  await writeFile(join(checkout, 'examples', 'SKILL.md'), 'Nested example');
  await writeFile(join(skills, 'internal', 'SKILL.md'), '---\nuser-invocable: false\n---');
  await symlink(checkout, join(skills, 'alias'), 'junction');
  const dirs = memberSkillDirectories(skills, join(root, 'state'));
  expect(dirs.map(dir => dir.name).sort()).toEqual(['alias', 'internal']);
  expect(await scanSkillDirectories(dirs)).toEqual([{ name: 'alias', kind: 'skill', path: join(checkout, 'SKILL.md'), description: 'Example' }]);
});

it('accepts a symlinked home but rejects private skill redirects, including a replaced root', async () => {
  const state = join(root, 'state');
  const logical = join(root, 'link');
  const skills = join(logical, 'skills');
  const memory = join(state, 'memory');
  await mkdir(memory, { recursive: true });
  await symlink(state, logical, 'junction');
  expect(memberSkillDirectories(skills, logical)).toEqual([]);
  await mkdir(join(skills, 'copy'), { recursive: true });
  await writeFile(join(memory, 'SKILL.md'), 'private');
  await link(join(memory, 'SKILL.md'), join(skills, 'copy', 'SKILL.md'));
  await symlink(memory, join(skills, 'leak'), 'junction');
  await symlink(join(root, 'absent'), join(skills, 'broken'), 'junction');
  expect(memberSkillDirectories(skills, logical)).toEqual([]);
  await symlink(memory, join(state, 'redirected'), 'junction');
  expect(() => memberSkillDirectories(join(logical, 'redirected'), logical)).toThrowError(expect.objectContaining({ code: 'PATH_OUTSIDE_PROJECT' }));
});

it('refreshes real skill files without replacing unchanged scripts or following nested links', async () => {
  const source = join(root, 'checkout');
  const target = join(root, 'generated');
  const installed = join(target, 'alias');
  const dirs = [{ name: 'alias', path: source }];
  await mkdir(join(source, 'scripts'), { recursive: true });
  await writeFile(join(source, 'scripts', 'run.sh'), 'true', { mode: 0o700 });
  await writeFile(join(source, 'SKILL.md'), 'before');
  await writeFile(join(source, 'credentials.json'), 'private');
  await symlink(root, join(source, 'nested'), 'junction');
  syncSkillDirectories(target, dirs);
  const script = join(installed, 'scripts', 'run.sh');
  const first = await stat(script);
  expect((await readdir(installed)).sort()).toEqual(['SKILL.md', 'scripts']);
  expect(await realpath(installed)).toBe(installed);
  await writeFile(join(source, 'SKILL.md'), 'edited');
  syncSkillDirectories(target, dirs);
  expect(await readFile(join(installed, 'SKILL.md'), 'utf8')).toBe('edited');
  if (process.platform !== 'win32') expect((await stat(script)).ino).toBe(first.ino);
  await rm(join(source, 'scripts'), { recursive: true });
  syncSkillDirectories(target, dirs);
  expect(await readdir(installed)).toEqual(['SKILL.md']);
  expect(() => syncSkillDirectories(target, [{ name: '../escape', path: source }])).toThrow();
  syncSkillDirectories(target, []);
  expect(await readdir(target)).toEqual([]);
  expect(await readFile(join(source, 'SKILL.md'), 'utf8')).toBe('edited');
});
