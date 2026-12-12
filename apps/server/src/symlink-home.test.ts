import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  abbreviateHomeInText,
  abbreviateHomePath,
  canonicalPath,
  ensureSafeDirectoryBelow,
  queryDirectory,
  resolveScopedPath,
} from '@riffet/plugin-api/kit';
import { isSecretPath } from './workspace/scope.js';
import { validateTitleRules } from './settings/title-rules.js';
import { validateConversationRules } from './settings/conversation-rules.js';
import { matchTitleRule } from '../../../packages/contracts/src/title-rules.js';
import { matchConversationRules } from '../../../packages/contracts/src/conversation-rules.js';
import { ExternalSessions } from './native/external-sessions.js';
import { Store } from './store.js';

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const mockHomedir = vi.fn(() => actual.homedir());
  return { ...actual, default: { ...actual, homedir: mockHomedir }, homedir: mockHomedir };
});

/**
 * End-to-end regression suite simulating a Linux host where `/home/<user>` is a symlink to
 * `/data00/home/<user>`. Every module here previously failed or bypassed security boundaries when
 * `os.homedir()` and `stateDir` resolved through an OS-level symlink.
 */
describe('symlinked $HOME regression matrix', () => {
  let scratch: string;
  let physicalHome: string;
  let logicalHome: string;
  let logicalStateDir: string;
  let physicalRepo: string;
  let logicalRepo: string;
  let store: Store | undefined;

  beforeEach(async () => {
    scratch = await realpath(await mkdtemp(path.join(tmpdir(), 'riffet-symlink-home-')));
    physicalHome = path.join(scratch, 'data00', 'home', 'alice');
    logicalHome = path.join(scratch, 'home', 'alice');
    await mkdir(physicalHome, { recursive: true });
    await mkdir(path.dirname(logicalHome), { recursive: true });
    await symlink(physicalHome, logicalHome, 'dir');

    logicalStateDir = path.join(logicalHome, '.local', 'share', 'riffet-test');
    await mkdir(logicalStateDir, { recursive: true });

    physicalRepo = path.join(physicalHome, 'workspace', 'riffet');
    logicalRepo = path.join(logicalHome, 'workspace', 'riffet');
    await mkdir(physicalRepo, { recursive: true });

    vi.mocked(homedir).mockReturnValue(logicalHome);
    vi.stubEnv('HOME', logicalHome);
    vi.stubEnv('XDG_CACHE_HOME', '');
  });

  afterEach(async () => {
    store?.close();
    store = undefined;
    vi.mocked(homedir).mockReset();
    vi.unstubAllEnvs();
    await rm(scratch, { recursive: true, force: true });
  });

  it('resolves projectless queryDirectory (Codex quota path) under symlinked $HOME while blocking inner symlinks', async () => {
    const dir = await queryDirectory(undefined, { backendId: 'codex', id: 'local' });
    const expectedCache = process.platform === 'darwin' ? path.join(physicalHome, 'Library', 'Caches') : path.join(physicalHome, '.cache');
    expect(dir.startsWith(path.join(expectedCache, 'riffet', 'queries') + path.sep)).toBe(true);

    const escape = path.join(scratch, 'outside');
    await mkdir(escape);
    await rm(dir, { recursive: true });
    await symlink(escape, dir, 'dir');
    await expect(queryDirectory(undefined, { backendId: 'codex', id: 'local' })).rejects.toMatchObject({
      code: 'NATIVE_QUERY_DIRECTORY_UNAVAILABLE',
    });
  });

  it('blocks nonexistent secret paths under symlinked $HOME in isSecretPath', async () => {
    const sshKey = await canonicalPath(path.join(logicalHome, '.ssh', 'authorized_keys'));
    const npmrc = await canonicalPath(path.join(logicalHome, '.npmrc'));
    expect(await isSecretPath(sshKey, [logicalStateDir], false)).toBe(true);
    expect(await isSecretPath(npmrc, [logicalStateDir], false)).toBe(true);
    expect(await isSecretPath(await canonicalPath(path.join(logicalStateDir, 'workbench.db')), [logicalStateDir], false)).toBe(true);
  });

  it('accepts symlinked roots in resolveScopedPath and rejects dangling escape symlinks', async () => {
    await writeFile(path.join(physicalRepo, 'README.md'), 'hi\n');
    expect(await resolveScopedPath(logicalRepo, 'README.md')).toBe(path.join(logicalRepo, 'README.md'));
    expect(await resolveScopedPath(logicalRepo, path.join(physicalRepo, 'README.md'))).toBe(path.join(logicalRepo, 'README.md'));

    await symlink(path.join(scratch, 'outside', 'future.txt'), path.join(physicalRepo, 'dangling'), 'file');
    await expect(resolveScopedPath(logicalRepo, 'dangling')).rejects.toMatchObject({ code: 'PATH_OUTSIDE_PROJECT' });
  });

  it('matches ~/workspace titleRules and conversationRules against canonical /data00/home/... projects', () => {
    const titleRules = validateTitleRules([{
      id: 'rule-1',
      match: { directories: ['~/workspace'] },
      template: '{{project}}: {{title}}',
    }]);
    expect(titleRules[0]?.match.directories).toEqual([path.join(physicalHome, 'workspace')]);
    expect(matchTitleRule(
      titleRules,
      { backendId: 'codex', tags: [], title: 'Fix', createdAt: new Date().toISOString() },
      { project: { cwd: physicalRepo, name: 'riffet' } },
    )?.id).toBe('rule-1');

    const convRules = validateConversationRules([{
      id: 'c-1',
      name: 'Workspace rule',
      content: 'Always verify',
      match: { directories: ['~/workspace'], models: ['*'], agents: ['codex'], origins: ['manual'] },
    }]);
    expect(convRules[0]?.match.directories).toEqual([path.join(physicalHome, 'workspace')]);
    expect(matchConversationRules(
      convRules,
      { backendId: 'codex', model: 'gpt-6' },
      { project: { cwd: physicalRepo } },
    ).map((r) => r.id)).toEqual(['c-1']);
  });

  it('blocks importing external sessions from a system project stored with logical stateDir cwd and filters directory scope across spellings', async () => {
    store = new Store(path.join(logicalStateDir, 'workbench.db'));
    const assistantDir = path.join(logicalStateDir, 'assistant');
    await mkdir(assistantDir, { recursive: true });
    const assistant = store.createProject(assistantDir, 'Assistant');
    store.updateProject(assistant.id, { system: 'assistant' });

    const external = new ExternalSessions({
      store,
      settings: {} as never,
      nativeBackends: {
        externalSessionSources: () => [{
          backendId: 'codex',
          profileId: 'local',
          list: async () => [
            {
              nativeSessionId: 'ext-system',
              cwd: await canonicalPath(assistantDir),
              updatedAt: Date.now(),
              title: 'Secret assistant turn',
              interactive: true,
            },
            {
              nativeSessionId: 'ext-repo',
              cwd: physicalRepo,
              updatedAt: Date.now(),
              title: 'Repo session',
              interactive: true,
            },
          ],
        }],
      } as never,
    });

    await expect(external.import({ backendId: 'codex', nativeSessionId: 'ext-system' })).rejects.toMatchObject({
      code: 'SYSTEM_PROJECT',
    });

    const page = await external.list({ scope: 'directory', cwd: logicalRepo });
    expect(page.items.map((item) => item.nativeSessionId)).toEqual(['ext-repo']);
  });

  it('abbreviates canonical home paths without corrupting /data00/home/... into /data00~', () => {
    expect(abbreviateHomePath(physicalRepo, logicalHome)).toBe(path.join('~', 'workspace', 'riffet'));
    expect(abbreviateHomeInText(`CLI at ${physicalRepo}/dist/cli.js (home ${logicalHome})`, logicalHome))
      .toBe('CLI at ~/workspace/riffet/dist/cli.js (home ~)');
  });

  it('allows host symlinks in ensureSafeDirectoryBelow while rejecting managed subtree symlinks', async () => {
    const safe = await ensureSafeDirectoryBelow(logicalStateDir, ['bridge', 'session-1']);
    expect(safe).toBe(path.join(physicalHome, '.local', 'share', 'riffet-test', 'bridge', 'session-1'));
  });
});
