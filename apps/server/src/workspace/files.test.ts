import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceService } from './index.js';
import { isSecretPath } from './scope.js';

const finder = vi.hoisted(() => ({ execFile: vi.fn() }));
const testHome = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: finder.execFile,
}));
vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => testHome.value ?? actual.homedir() };
});

it('orders directories before files across listing pages', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'riffet-files-'));
  try {
    await Promise.all([
      mkdir(path.join(root, 'z-folder')),
      mkdir(path.join(root, 'b-folder')),
      writeFile(path.join(root, 'a.txt'), ''),
      writeFile(path.join(root, 'm.txt'), ''),
    ]);
    const workspace = new WorkspaceService({ stateDir: path.join(root, '.state') });
    const pages = await Promise.all([0, 2].map(offset => workspace.files(root, { limit: 2, offset })));
    expect(pages.map(page => page.map(entry => [entry.name, entry.kind]))).toEqual([
      [['b-folder', 'directory'], ['z-folder', 'directory']],
      [['a.txt', 'file'], ['m.txt', 'file']],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('searches with file masks that keep ignore rules, reports more results, and rejects a bad regex', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'riffet-search-')));
  try {
    spawnSync('git', ['init', '-q'], { cwd: root });
    await Promise.all([mkdir(path.join(root, 'src')), mkdir(path.join(root, 'build'))]);
    await Promise.all([
      writeFile(path.join(root, '.gitignore'), 'build/\n'),
      writeFile(path.join(root, 'src/A.kt'), 'val Needle = 1\nneedles\n'),
      writeFile(path.join(root, 'src/B.java'), 'Needle\n'),
      writeFile(path.join(root, 'build/C.kt'), 'Needle\n'),
    ]);
    const workspace = new WorkspaceService({ stateDir: path.join(root, '.state') });
    const paths = async (options: object) => (await workspace.search(root, { q: 'needle', ...options })).hits.map(hit => `${hit.path}:${hit.line}`).sort();
    expect(await paths({ include: '*.kt' })).toEqual(['src/A.kt:1', 'src/A.kt:2']);
    expect(await paths({ include: '*.kt', word: true, caseSensitive: true })).toEqual([]);
    expect(await paths({ word: true, exclude: '*.java' })).toEqual(['src/A.kt:1']);
    expect(await paths({ regex: true, q: 'Needle$', caseSensitive: true })).toEqual(['src/B.java:1']);
    expect(await workspace.search(root, { q: 'needle', limit: 1 })).toMatchObject({ more: true });
    expect(await workspace.search(root, { q: 'needle', limit: 5 })).toMatchObject({ more: false });
    await expect(workspace.search(root, { q: 'foo(', regex: true })).rejects.toMatchObject({ code: 'INVALID_QUERY' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe('Finder file handoff', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let root: string;
  let project: string;
  let workspace: WorkspaceService;
  beforeEach(async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    finder.execFile.mockReset().mockImplementation((_command, _args, _options, callback) => callback(null));
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'riffet-finder-')));
    project = path.join(root, 'project');
    await mkdir(project);
    await mkdir(path.join(root, 'state'));
    workspace = new WorkspaceService({ stateDir: path.join(root, 'state') });
  });
  afterEach(async () => {
    Object.defineProperty(process, 'platform', platform);
    await rm(root, { recursive: true, force: true });
  });

  it('hands the file to Finder once as an argument, including shell punctuation', async () => {
    const name = '题包 $(echo unused); "v2".json';
    await writeFile(path.join(project, name), '{}');
    await expect(workspace.revealInFinder(project, name)).resolves.toEqual({ opened: true });
    expect(finder.execFile).toHaveBeenCalledTimes(1);
    expect(finder.execFile).toHaveBeenCalledWith('/usr/bin/open', ['-R', path.join(project, name)], { cwd: project, timeout: 10_000 }, expect.any(Function));
  });

  it('keeps the existing outside-file and credential restrictions before launching Finder', async () => {
    const outside = path.join(root, 'artifact.json');
    const secret = path.join(root, 'state', 'access-token');
    await writeFile(outside, '{}');
    await writeFile(secret, 'secret');
    await symlink(secret, path.join(project, 'linked-token'));
    await expect(workspace.revealInFinder(project, outside)).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(workspace.revealInFinder(project, 'linked-token', { allowOutside: true })).rejects.toMatchObject({ code: 'PATH_OUTSIDE_PROJECT' });
    await expect(workspace.revealInFinder(project, secret, { allowOutside: true })).rejects.toMatchObject({ code: 'PATH_DENIED' });
    expect(finder.execFile).not.toHaveBeenCalled();
    await expect(workspace.revealInFinder(project, outside, { allowOutside: true })).resolves.toEqual({ opened: true });
    expect(finder.execFile).toHaveBeenCalledTimes(1);
  });

  it('reports a failed Finder handoff and refuses hosts without Finder', async () => {
    await writeFile(path.join(project, 'file.txt'), 'text');
    finder.execFile.mockImplementation((_command, _args, _options, callback) => callback(new Error('open failed')));
    await expect(workspace.revealInFinder(project, 'file.txt')).rejects.toMatchObject({ code: 'FINDER_OPEN_FAILED', statusCode: 500 });
    Object.defineProperty(process, 'platform', { value: 'linux' });
    await expect(workspace.revealInFinder(project, 'file.txt')).rejects.toMatchObject({ code: 'FINDER_OPEN_FAILED', statusCode: 501 });
    expect(finder.execFile).toHaveBeenCalledTimes(1);
  });
});

describe('Agent session artifact reads', () => {
  it('allows reading Antigravity brain, Cursor standing and TRAE non-credential artifacts while keeping secrets, symlinks and writes denied', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'riffet-agy-artifacts-')));
    testHome.value = root;
    try {
      const project = path.join(root, 'project');
      const stateDir = path.join(root, '.local', 'share', 'riffet');
      const otherStateDir = path.join(root, 'other-state');
      const sessionNative = path.join(stateDir, 'plugin-data', 'riffet.antigravity', 'sessions', '67271511-923c-4e66-ae85-dd3c9199c4d6', 'native');
      const brainDir = path.join(sessionNative, 'antigravity-cli', 'brain', '4956d6a6-3d50-491f-ba4b-29456d191075');
      const report = path.join(brainDir, 'antigravity_review.md');
      const htmlReport = path.join(brainDir, 'report.html');
      const envFile = path.join(brainDir, '.env');
      const settingsFile = path.join(sessionNative, 'antigravity-cli', 'settings.json');
      const tokenFile = path.join(stateDir, 'auth.json');
      const symlinkEscape = path.join(brainDir, 'escape.md');
      const cursorPlan = path.join(stateDir, 'cursor-standing', 'plans', 'daily.md');
      const cursorToolLog = path.join(stateDir, 'cursor-standing', 'projects', 'assistant-home', 'agent-tools', 'out.txt');
      const cursorConfig = path.join(stateDir, 'cursor-standing', 'cli-config.json');
      const traeArtifact = path.join(root, '.trae', 'cli', 'plans', 'plan.md');
      const traeConfig = path.join(root, '.trae', 'cli', 'config.toml');
      const traeAuth = path.join(root, '.trae', 'cli', 'auth.json');
      await Promise.all([
        mkdir(project, { recursive: true }),
        mkdir(brainDir, { recursive: true }),
        mkdir(otherStateDir, { recursive: true }),
        mkdir(path.dirname(cursorPlan), { recursive: true }),
        mkdir(path.dirname(cursorToolLog), { recursive: true }),
        mkdir(path.dirname(traeArtifact), { recursive: true }),
      ]);
      await Promise.all([
        writeFile(report, '# Review\n'),
        writeFile(htmlReport, '<h1>Report</h1>'),
        writeFile(envFile, 'SECRET=1\n'),
        writeFile(settingsFile, '{"apiKey":"secret"}'),
        writeFile(tokenFile, '{"token":"secret"}'),
        writeFile(cursorPlan, '# Plan\n'),
        writeFile(cursorToolLog, 'tool output\n'),
        writeFile(cursorConfig, '{"token":"secret"}'),
        writeFile(traeArtifact, '# TRAE Plan\n'),
        writeFile(traeConfig, 'token = "secret"\n'),
        writeFile(traeAuth, '{"token":"secret"}'),
      ]);
      await symlink(tokenFile, symlinkEscape);

      const workspace = new WorkspaceService({ stateDir });
      const preview = await workspace.preview(project, report, { allowOutside: true });
      expect(preview).toMatchObject({ path: report, content: '# Review\n' });
      expect(preview.editable).toBeUndefined();
      await expect(workspace.rawFile(project, report, { allowOutside: true })).resolves.toMatchObject({ path: report, name: 'antigravity_review.md' });
      await expect(workspace.siteFile(project, brainDir, 'report.html', { allowOutside: true, only: 'report.html' })).resolves.toMatchObject({ path: htmlReport });
      await expect(workspace.preview(project, cursorPlan, { allowOutside: true })).resolves.toMatchObject({ path: cursorPlan, content: '# Plan\n' });
      await expect(workspace.preview(project, cursorToolLog, { allowOutside: true })).resolves.toMatchObject({ path: cursorToolLog, content: 'tool output\n' });
      await expect(workspace.preview(project, traeArtifact, { allowOutside: true })).resolves.toMatchObject({ path: traeArtifact, content: '# TRAE Plan\n' });
      await expect(workspace.preview(project, report, { allowOutside: false })).rejects.toMatchObject({ code: 'INVALID_PATH' });

      // When a project is rooted above stateDir (e.g. $HOME), artifacts stay read-only and .env stays denied.
      const homePreview = await workspace.preview(root, path.relative(root, report));
      expect(homePreview).toMatchObject({ content: '# Review\n' });
      expect(homePreview.editable).toBeUndefined();
      await expect(workspace.preview(root, path.relative(root, envFile))).rejects.toMatchObject({ code: 'PATH_DENIED' });

      // Another active stateDir must not unlock ~/.local/share/riffet files.
      const otherWorkspace = new WorkspaceService({ stateDir: otherStateDir });
      await expect(otherWorkspace.preview(project, report, { allowOutside: true })).rejects.toMatchObject({ code: 'PATH_DENIED' });
      await expect(otherWorkspace.preview(project, cursorPlan, { allowOutside: true })).rejects.toMatchObject({ code: 'PATH_DENIED' });

      for (const denied of [envFile, settingsFile, tokenFile, symlinkEscape, cursorConfig, traeConfig, traeAuth]) {
        await expect(workspace.preview(project, denied, { allowOutside: true })).rejects.toMatchObject({ code: 'PATH_DENIED' });
      }
      // Writes to stateDir remain refused even when a project is rooted above stateDir.
      await expect(workspace.writes.save(root, { path: path.relative(root, report), content: 'tampered', expectedHash: '0'.repeat(64) })).rejects.toMatchObject({ code: 'PATH_DENIED' });
      await expect(workspace.writes.save(root, { path: path.relative(root, cursorPlan), content: 'tampered', expectedHash: '0'.repeat(64) })).rejects.toMatchObject({ code: 'PATH_DENIED' });
    } finally {
      testHome.value = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reads a team member project inside stateDir like any project, without opening the state around it', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'riffet-member-project-')));
    testHome.value = root;
    try {
      const stateDir = path.join(root, '.local', 'share', 'riffet');
      const member = path.join(stateDir, 'team', '2faa6e12-1b2a-4f5e-9bb4-396ef3f56337');
      const other = path.join(stateDir, 'team', 'df6d76d9-e25c-47f9-b833-40e13eb62b46');
      const token = path.join(stateDir, 'access-token');
      await Promise.all([mkdir(path.join(member, 'files'), { recursive: true }), mkdir(other, { recursive: true })]);
      await Promise.all([
        writeFile(path.join(member, 'files', 'report.md'), '# Report\n'),
        writeFile(path.join(other, 'AGENTS.md'), '# Other\n'),
        writeFile(token, 'secret'),
      ]);
      await symlink(token, path.join(member, 'files', 'token.md'));
      const workspace = new WorkspaceService({ stateDir });

      await expect(workspace.preview(member, 'files/report.md')).resolves.toMatchObject({ content: '# Report\n' });
      await expect(workspace.preview(member, path.join(member, 'files', 'report.md'))).resolves.toMatchObject({ content: '# Report\n' });
      // A link out of the member directory, another member's directory and the state itself stay denied.
      await expect(workspace.preview(member, 'files/token.md')).rejects.toMatchObject({ code: 'PATH_OUTSIDE_PROJECT' });
      await expect(workspace.preview(member, path.join(other, 'AGENTS.md'), { allowOutside: true })).rejects.toMatchObject({ code: 'PATH_DENIED' });
      await expect(workspace.preview(member, token, { allowOutside: true })).rejects.toMatchObject({ code: 'PATH_DENIED' });
      await expect(workspace.preview(other, path.join(member, 'files', 'report.md'), { allowOutside: true })).rejects.toMatchObject({ code: 'PATH_DENIED' });
      // The default member's directory is `<stateDir>/assistant`.
      const assistant = path.join(stateDir, 'assistant');
      await mkdir(path.join(assistant, 'files'), { recursive: true });
      await writeFile(path.join(assistant, 'files', 'note.md'), '# Note\n');
      await expect(workspace.preview(assistant, 'files/note.md')).resolves.toMatchObject({ content: '# Note\n' });
      // A directory named like a member directory elsewhere gets nothing.
      await expect(workspace.preview(stateDir, 'team/2faa6e12-1b2a-4f5e-9bb4-396ef3f56337/files/report.md')).rejects.toMatchObject({ code: 'PATH_DENIED' });

      // When $HOME is a symlink (e.g. /home/<user> -> /data00/home/<user>), both the symlinked
      // and canonical absolute paths resolve inside the member project while sibling/state escapes stay denied.
      const linkBase = await realpath(await mkdtemp(path.join(tmpdir(), 'riffet-home-link-')));
      const symlinkHome = path.join(linkBase, 'home-link');
      await symlink(root, symlinkHome);
      try {
        const linkedStateDir = path.join(symlinkHome, '.local', 'share', 'riffet');
        const linkedMember = path.join(linkedStateDir, 'team', '2faa6e12-1b2a-4f5e-9bb4-396ef3f56337');
        const linkedOther = path.join(linkedStateDir, 'team', 'df6d76d9-e25c-47f9-b833-40e13eb62b46');
        const linkedWorkspace = new WorkspaceService({ stateDir: linkedStateDir });

        await expect(linkedWorkspace.preview(linkedMember, path.join(member, 'files', 'report.md'))).resolves.toMatchObject({
          path: 'files/report.md',
          content: '# Report\n',
        });
        await expect(linkedWorkspace.preview(linkedMember, path.join(linkedMember, 'files', 'report.md'))).resolves.toMatchObject({
          path: 'files/report.md',
          content: '# Report\n',
        });
        await expect(linkedWorkspace.preview(linkedMember, path.join(linkedMember, 'files', 'token.md'), { allowOutside: true })).rejects.toMatchObject({ code: 'PATH_DENIED' });
        await expect(linkedWorkspace.preview(linkedMember, path.join(linkedOther, 'AGENTS.md'), { allowOutside: true })).rejects.toMatchObject({ code: 'PATH_DENIED' });
      } finally {
        await rm(linkBase, { recursive: true, force: true });
      }
    } finally {
      testHome.value = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reads and writes a managed git worktree inside stateDir without opening sibling worktrees or state', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'riffet-worktree-project-')));
    testHome.value = root;
    try {
      const stateDir = path.join(root, '.local', 'share', 'riffet');
      const projectHash = '0123456789abcdef01234567';
      const worktree = path.join(stateDir, 'worktrees', projectHash, 'riffet-plugin-sandbox');
      const otherWorktree = path.join(stateDir, 'worktrees', projectHash, 'riffet-other-branch');
      const token = path.join(stateDir, 'access-token');
      await Promise.all([
        mkdir(path.join(worktree, 'docs'), { recursive: true }),
        mkdir(otherWorktree, { recursive: true }),
      ]);
      await Promise.all([
        writeFile(path.join(worktree, 'CHANGELOG.zh-CN.md'), '# Changelog\n'),
        writeFile(path.join(worktree, 'docs', 'demo.html'), '<h1>Demo</h1>\n'),
        writeFile(path.join(worktree, '.git'), 'gitdir: /tmp/fake\n'),
        writeFile(path.join(otherWorktree, 'secret.md'), '# Other\n'),
        writeFile(token, 'secret'),
      ]);
      await symlink(token, path.join(worktree, 'token.md'));
      const workspace = new WorkspaceService({ stateDir });

      const preview = await workspace.preview(worktree, 'CHANGELOG.zh-CN.md');
      expect(preview).toMatchObject({ path: 'CHANGELOG.zh-CN.md', content: '# Changelog\n', editable: true });
      await expect(workspace.siteFile(worktree, path.join(worktree, 'docs'), 'demo.html')).resolves.toMatchObject({ name: 'demo.html' });
      await expect(workspace.writes.save(worktree, { path: 'CHANGELOG.zh-CN.md', content: '# Updated\n', expectedHash: preview.hash })).resolves.toMatchObject({ path: 'CHANGELOG.zh-CN.md' });

      // `.git`, symlink escapes, sibling worktrees, state files, and reading from stateDir remain denied.
      await expect(workspace.writes.save(worktree, { path: '.git', content: 'tampered', expectedHash: '0'.repeat(64) })).rejects.toMatchObject({ code: 'PATH_DENIED' });
      await expect(workspace.preview(worktree, 'token.md')).rejects.toMatchObject({ code: 'PATH_OUTSIDE_PROJECT' });
      await expect(workspace.preview(worktree, path.join(otherWorktree, 'secret.md'), { allowOutside: true })).rejects.toMatchObject({ code: 'PATH_DENIED' });
      await expect(workspace.preview(worktree, token, { allowOutside: true })).rejects.toMatchObject({ code: 'PATH_DENIED' });
      await expect(workspace.preview(stateDir, `worktrees/${projectHash}/riffet-plugin-sandbox/CHANGELOG.zh-CN.md`)).rejects.toMatchObject({ code: 'PATH_DENIED' });
      await expect(workspace.preview(path.join(stateDir, 'worktrees', projectHash), 'riffet-plugin-sandbox/CHANGELOG.zh-CN.md')).rejects.toMatchObject({ code: 'PATH_DENIED' });
    } finally {
      testHome.value = undefined;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('blocks nonexistent secret home paths under symlinked $HOME', async () => {
    const base = await realpath(await mkdtemp(path.join(tmpdir(), 'riffet-symlink-home-secret-')));
    const physicalHome = path.join(base, 'data00', 'home', 'alice');
    const logicalHome = path.join(base, 'home', 'alice');
    const stateDir = path.join(physicalHome, '.local', 'share', 'riffet');
    await Promise.all([mkdir(stateDir, { recursive: true }), mkdir(path.dirname(logicalHome), { recursive: true })]);
    await symlink(physicalHome, logicalHome);
    testHome.value = logicalHome;
    try {
      // Neither ~/.ssh nor ~/.npmrc exist on disk yet; both must still be blocked under canonical $HOME.
      await expect(isSecretPath(path.join(physicalHome, '.ssh', 'authorized_keys'), [stateDir], false)).resolves.toBe(true);
      await expect(isSecretPath(path.join(logicalHome, '.ssh', 'authorized_keys'), [stateDir], false)).resolves.toBe(true);
      await expect(isSecretPath(path.join(physicalHome, '.npmrc'), [stateDir], false)).resolves.toBe(true);
      await expect(isSecretPath(path.join(logicalHome, '.npmrc'), [stateDir], false)).resolves.toBe(true);

      const workspace = new WorkspaceService({ stateDir });
      await expect(workspace.writes.create(physicalHome, { path: '.ssh/authorized_keys', kind: 'file' })).rejects.toMatchObject({ code: 'PATH_DENIED' });
      await expect(workspace.writes.create(physicalHome, { path: '.npmrc', kind: 'file' })).rejects.toMatchObject({ code: 'PATH_DENIED' });
    } finally {
      testHome.value = undefined;
      await rm(base, { recursive: true, force: true });
    }
  });

  it('reads attachments and preview images across logical and physical stateDir spellings', async () => {
    const base = await realpath(await mkdtemp(path.join(tmpdir(), 'riffet-attachment-symlink-')));
    const physicalHome = path.join(base, 'data00', 'home', 'alice');
    const logicalHome = path.join(base, 'home', 'alice');
    const project = path.join(physicalHome, 'project');
    const physicalState = path.join(physicalHome, '.local', 'share', 'riffet');
    const logicalState = path.join(logicalHome, '.local', 'share', 'riffet');
    await Promise.all([
      mkdir(project, { recursive: true }),
      mkdir(physicalState, { recursive: true }),
      mkdir(path.dirname(logicalHome), { recursive: true }),
    ]);
    await symlink(physicalHome, logicalHome);
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    try {
      const logicalWorkspace = new WorkspaceService({ stateDir: logicalState });
      const physicalWorkspace = new WorkspaceService({ stateDir: physicalState });

      // Uploaded under logical stateDir -> readable from physical stateDir and via both path spellings.
      const uploaded = await logicalWorkspace.upload(project, { name: 'dot.png', mimeType: 'image/png', dataBase64: pngBase64 });
      expect(uploaded.path).toBe(path.join(logicalState, 'attachments', `${uploaded.id}.bin`));

      await expect(physicalWorkspace.readAttachmentMetadata(uploaded.id)).resolves.toMatchObject({ id: uploaded.id, name: 'dot.png' });
      const read = await physicalWorkspace.readAttachment(uploaded.id);
      expect(read.data.toString('base64')).toBe(pngBase64);

      const physicalBin = path.join(physicalState, 'attachments', `${uploaded.id}.bin`);
      await expect(physicalWorkspace.readPreviewImage(project, uploaded.path)).resolves.toMatchObject({ mimeType: 'image/png' });
      await expect(physicalWorkspace.readPreviewImage(project, physicalBin)).resolves.toMatchObject({ mimeType: 'image/png' });
      await expect(logicalWorkspace.readPreviewImage(project, physicalBin)).resolves.toMatchObject({ mimeType: 'image/png' });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
