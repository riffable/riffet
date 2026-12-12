import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TitleRule } from '../../../../packages/contracts/src/index.js';
import { SettingsService } from '../settings/index.js';
import { Store } from '../store.js';

const stores: Store[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function setup(rules: TitleRule[]) {
  const store = new Store(':memory:');
  stores.push(store);
  let current = rules;
  store.configureTitleRules(() => ({ rules: current, timeZone: 'UTC' }));
  return { store, setRules: (next: TitleRule[]) => { current = next; return store.refreshDisplayTitles(); } };
}

/** 会话标题规则 (docs/SESSION-TITLES.md): `displayTitle` is derived in the store, and the stored title is never rewritten. */
describe('session title rules', () => {
  it('derives the display title from the stored one and ignores what a writer passes for it', () => {
    const { store } = setup([{ id: 'work', match: { directories: ['/srv/work'] }, template: '[{{project}}] {{title}}' }]);
    const inside = store.createProject('/srv/work/api', 'api');
    const outside = store.createProject('/srv/other', 'other');
    const created = store.createSession({ projectId: inside.id, kind: 'native', displayTitle: 'forged' });
    expect(created).toMatchObject({ title: 'New conversation', displayTitle: '[api] New conversation' });
    const named = store.updateSession(created.id, { title: 'Fix login', titleSource: 'prompt' });
    expect(named).toMatchObject({ title: 'Fix login', displayTitle: '[api] Fix login' });
    expect(store.updateSession(named.id, { title: 'Fix logout', displayTitle: 'forged' })).toMatchObject({ title: 'Fix logout', displayTitle: '[api] Fix logout' });
    expect(store.createSession({ projectId: outside.id, kind: 'native' }).displayTitle).toBeUndefined();
  });

  it('leaves a title the owner typed alone unless the rule covers every title', () => {
    const { store, setRules } = setup([{ id: 'auto', match: {}, template: 'fixed' }]);
    const project = store.createProject('/srv/work', 'work');
    const typed = store.createSession({ projectId: project.id, kind: 'native', title: 'Mine' });
    expect(typed.titleSource).toBe('user');
    expect(typed.displayTitle).toBeUndefined();
    expect(setRules([{ id: 'all', match: {}, template: 'fixed', scope: 'all' }])).toBe(1);
    expect(store.getSession(typed.id)).toMatchObject({ title: 'Mine', displayTitle: 'fixed' });
    expect(setRules([])).toBe(1);
    expect(store.getSession(typed.id).displayTitle).toBeUndefined();
  });

  it('matches a worktree by the directory of the project it came from', () => {
    const { store } = setup([{ id: 'work', match: { directories: ['/srv/work'] }, template: '{{project}}: {{title}}' }]);
    const origin = store.createProject('/srv/work/api', 'api');
    const worktree = store.createProject('/tmp/worktrees/api-x', 'api (x)', { originProjectId: origin.id, branch: 'x' });
    expect(store.createSession({ projectId: worktree.id, kind: 'native' }).displayTitle).toBe('api: New conversation');
  });

  it('never renames the 助理\'s conversations', () => {
    const { store } = setup([{ id: 'all', match: {}, template: 'fixed', scope: 'all' }]);
    const project = store.createProject('/srv/assistant', 'assistant');
    store.updateProject(project.id, { system: 'assistant' });
    expect(store.createSession({ projectId: project.id, kind: 'native' }).displayTitle).toBeUndefined();
  });

  it('canonicalizes symlinked title rule directories on write and when loading pre-existing settings from disk', () => {
    const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'riffet-title-rules-symlink-')));
    try {
      const stateDir = path.join(scratch, 'state');
      const physicalHome = path.join(scratch, 'data00', 'home', 'alice');
      const logicalHome = path.join(scratch, 'home', 'alice');
      const physicalRepo = path.join(physicalHome, 'work', 'api');
      const logicalWork = path.join(logicalHome, 'work');
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(physicalRepo, { recursive: true });
      mkdirSync(path.dirname(logicalHome), { recursive: true });
      symlinkSync(physicalHome, logicalHome);

      const settings = new SettingsService({ stateDir });
      const saved = settings.setSettings({
        titleRules: [{ id: 'work', match: { directories: [logicalWork] }, template: '[{{project}}] {{title}}' }],
      });
      expect(saved.titleRules![0]!.match.directories).toEqual([path.join(physicalHome, 'work')]);

      // Pre-existing settings.json with logical symlink path must immediately match canonical projects on load.
      writeFileSync(
        path.join(stateDir, 'settings.json'),
        JSON.stringify({
          titleRules: [{ id: 'legacy', match: { directories: [logicalWork] }, template: '({{project}}) {{title}}' }],
        }),
      );
      const reloaded = new SettingsService({ stateDir });
      expect(reloaded.getSettings().titleRules![0]!.match.directories).toEqual([path.join(physicalHome, 'work')]);

      const { store } = setup(reloaded.getSettings().titleRules!);
      const project = store.createProject(physicalRepo, 'api');
      expect(store.createSession({ projectId: project.id, kind: 'native' }).displayTitle).toBe('(api) New conversation');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
