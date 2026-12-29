import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { changesExecutable } from '../../changes/client.js';
import { CHANGES_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { canonicalAppServerAddress } from './app-server-daemons.js';
import { SessionFileSnapshots } from './file-snapshots.js';
import { readsOnly, WorkspaceObserver } from './workspace-observer.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });

describe('WorkspaceObserver', () => {
  let base: string;
  let project: string;
  let state: string;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'riffet-observer-'));
    project = join(base, 'project');
    state = join(base, 'state');
    execFileSync('mkdir', ['-p', project]);
    git(project, 'init', '-q');
    await writeFile(join(project, 'a.txt'), 'one\ntwo\nthree\n');
    await writeFile(join(project, '.gitignore'), 'ignored/\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-qm', 'init');
  });

  afterEach(() => rm(base, { recursive: true, force: true }));

  it('reports what a command changed, leaves the project repository alone, and keeps the result', async () => {
    const indexBefore = await readFile(join(project, '.git', 'index'));
    const observer = new WorkspaceObserver(state);
    await observer.begin('call-1', project);
    await writeFile(join(project, 'a.txt'), 'one\nTWO\nthree\n');
    await writeFile(join(project, 'new.txt'), 'fresh\n');
    execFileSync('mkdir', ['-p', join(project, 'ignored')]);
    await writeFile(join(project, 'ignored', 'x.txt'), 'x\n');
    const diffs = await observer.end('call-1');
    expect(diffs?.map(diff => [diff.path, diff.oldText, diff.newText])).toEqual([
      [join(project, 'a.txt'), 'one\ntwo\nthree', 'one\nTWO\nthree'],
      [join(project, 'new.txt'), '', 'fresh'],
    ]);
    expect(diffs?.every(diff => diff.observed)).toBe(true);
    // Before `git status`, which refreshes the index on its own.
    expect(await readFile(join(project, '.git', 'index'))).toEqual(indexBefore);
    expect(git(project, 'status', '--porcelain')).toBe(' M a.txt\n?? new.txt\n');

    observer.record('session', 'call-1', diffs!);
    expect(new WorkspaceObserver(state).changes('session', 'call-1')).toEqual(diffs);
  });

  it('keeps exact bytes and owners when concurrent commands share Git blob batches', async () => {
    const observer = new WorkspaceObserver(state);
    const snapshots = new SessionFileSnapshots(join(state, 'snapshots'));
    const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    snapshots.configure({ putBlob: (_, bytes) => digest(bytes) });
    observer.attachSnapshots(snapshots);
    const edited = Buffer.from([0xf0, 0x9f, 0x98, 0x80, 10, 0xff, 10]);
    await observer.begin('first', project, 'touch a.txt', 'one');
    await observer.begin('second', project, 'touch b.txt', 'two');
    await writeFile(join(project, 'a.txt'), edited);
    await writeFile(join(project, 'b.txt'), '另一行\n');
    await observer.end('second');
    await observer.end('first');
    expect(observer.snapshots('two', 'second')).toMatchObject([
      { path: join(project, 'b.txt'), preHash: null, postHash: digest(Buffer.from('另一行\n')) },
    ]);
    expect(observer.snapshots('one', 'first')).toMatchObject([
      { path: join(project, 'a.txt'), preHash: digest(Buffer.from('one\ntwo\nthree\n')), postHash: digest(edited) },
    ]);
  });

  it('splits changes between overlapping commands, ending in either order, without losing or repeating any', async () => {
    const observer = new WorkspaceObserver(state);
    await observer.begin('outer', project, 'pnpm gen');
    await writeFile(join(project, 'one.txt'), '1\n');
    await observer.begin('inner', project, 'touch two.txt');
    await writeFile(join(project, 'two.txt'), '2\n');
    const inner = await observer.end('inner');
    await writeFile(join(project, 'three.txt'), '3\n');
    const outer = await observer.end('outer');
    expect(inner?.map(diff => diff.path)).toEqual([join(project, 'two.txt')]);
    expect(outer?.map(diff => diff.path)).toEqual([join(project, 'one.txt'), join(project, 'three.txt')]);
  });

  it('gives a file changed beside several commands to the one that names it, and to none when none does', async () => {
    const observer = new WorkspaceObserver(state);
    await observer.begin('writer', project, "python3 - <<'EOF'\nopen('docs/plan.md','w').write('x')\nEOF");
    await observer.begin('other', project, 'pnpm build');
    execFileSync('mkdir', ['-p', join(project, 'docs')]);
    await writeFile(join(project, 'docs', 'plan.md'), 'plan\n');
    await writeFile(join(project, 'stray.txt'), 'stray\n');
    // The command that names nothing ends first: it takes neither file, and the one it does not name waits for its writer.
    expect(await observer.end('other')).toEqual([]);
    await writeFile(join(project, 'late.txt'), 'late\n');
    expect((await observer.end('writer'))?.map(diff => diff.path)).toEqual([join(project, 'docs', 'plan.md'), join(project, 'late.txt')]);
  });

  it('observes nothing outside a git working tree', async () => {
    const observer = new WorkspaceObserver(state);
    await observer.begin('plain', base);
    expect(await observer.end('plain')).toBeUndefined();
  });

  it.skipIf(!changesExecutable())('pins the original index through git add, commit and deletion without persisting a shadow repo', async () => {
    const observer = new WorkspaceObserver(state);
    const file = join(project, 'a.txt');
    const tracked = join(project, 'a\n中.txt');
    await writeFile(tracked, 'initial\n');
    git(project, 'add', '-A');
    await writeFile(join(project, 'large.dat'), '');
    await truncate(join(project, 'large.dat'), CHANGES_BUDGET.fileBytes + 1);
    await observer.begin('edit', project);
    expect(await readdir(join(state, 'commands'))).toHaveLength(1);
    await writeFile(file, 'updated\n');
    await rm(tracked);
    git(project, 'add', '-u');
    git(project, 'commit', '-qm', 'staged changes');
    expect((await observer.end('edit'))?.map(change => [change.path, change.status, change.oldText, change.newText])).toEqual([
      [tracked, 'deleted', 'initial', ''],
      [file, 'modified', 'one\ntwo\nthree', 'updated'],
    ]);
    await observer.begin('noop', project);
    expect(await observer.end('noop')).toEqual([]);
    await expect(readdir(join(state, 'repos'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(!changesExecutable())('distinguishes ignored files from deletions across overlapping windows', async () => {
    const observer = new WorkspaceObserver(state);
    const ignored = join(project, 'local.txt');
    const removed = join(project, 'removed.txt');
    await writeFile(ignored, 'local\n');
    await writeFile(removed, 'removed\n');
    await observer.begin('outer', project);
    await writeFile(join(project, '.gitignore'), 'ignored/\nlocal.txt\n');
    await rm(removed);
    await observer.begin('inner', project);
    observer.discard('inner');
    expect((await observer.end('outer'))?.map(change => [change.path, change.status])).toEqual([
      [join(project, '.gitignore'), 'modified'], [removed, 'deleted'],
    ]);
  });

  it.skipIf(!changesExecutable())('keeps checkout line endings and changed paths when a large patch exceeds its budget', async () => {
    const observer = new WorkspaceObserver(state);
    const snaps = new SessionFileSnapshots(join(state, 'snapshots'));
    const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    snaps.configure({ putBlob: (_, bytes) => digest(bytes) });
    observer.attachSnapshots(snaps);
    const file = join(project, 'dos.txt');
    git(project, 'config', 'core.autocrlf', 'false');
    git(project, 'config', 'core.eol', 'crlf');
    const filtered = join(project, 'filtered.txt');
    await writeFile(join(project, '.gitattributes'), 'dos.txt text\nfiltered.txt ident\n');
    await writeFile(file, 'first\r\n');
    await writeFile(filtered, '$Id: original $\n');
    git(project, 'add', '.gitattributes', 'dos.txt', 'filtered.txt');
    await observer.begin('rewrite', project, 'pnpm gen', 'session');
    await writeFile(file, 'first\r\nsecond\r\n');
    await writeFile(filtered, 'changed\n');
    await writeFile(join(project, 'a.txt'), 'replacement\n'.repeat(100_000));
    expect(await observer.end('rewrite')).toMatchObject([
      { path: join(project, 'a.txt'), oldText: '', newText: '', added: 100_000, removed: 3 },
      { path: file, oldText: 'first', newText: 'first\nsecond' },
      { path: filtered, status: 'modified', oldText: '', newText: '' },
    ]);
    expect(observer.snapshots('session', 'rewrite')).toMatchObject([
      { path: join(project, 'a.txt'), status: 'modified', added: 100_000, removed: 3 },
      { path: file, added: 1, removed: 0, preHash: digest(Buffer.from('first\r\n')) },
      { path: filtered, status: 'modified' },
    ]);
    expect(observer.snapshots('session', 'rewrite')?.at(-1)).not.toHaveProperty('preHash');
  });

  it('prunes orphaned change logs and shadow repos of deleted git repositories while keeping active ones', async () => {
    const observer = new WorkspaceObserver(state, null);
    await observer.begin('c1', project);
    await writeFile(join(project, 'a.txt'), 'changed\n');
    const diffs = await observer.end('c1');
    observer.record('live-session', 'c1', diffs!);
    observer.record('dead-session', 'c1', diffs!);

    // Remove the origin repo so its shadow repo becomes orphaned after the age gate.
    await rm(project, { recursive: true, force: true });
    const stats = await observer.maintain(new Set(['live-session']), { minAgeMs: 0, nowMs: Date.now() + 10_000 });
    expect(stats.prunedChanges).toBe(1);
    expect(stats.prunedRepos).toBe(1);
    expect(new WorkspaceObserver(state).changes('live-session', 'c1')).toEqual(diffs);
    expect(new WorkspaceObserver(state).changes('dead-session', 'c1')).toBeUndefined();
  });

  it('keeps an in-flight edit tool out of a concurrent shell window even when the shell starts later and ends first', async () => {
    const observer = new WorkspaceObserver(state);
    const edited = join(project, 'a.txt');
    // Session B starts editing before Session A opens its shell window.
    observer.beginEdit(edited, 'session-b\0edit-1');
    await observer.begin('call-shell', project, 'python3 -c "print(1)"', 'session-a');
    // Session B writes to disk, and Session A ends before Session B calls endEdit.
    await writeFile(edited, 'one\nEDITED-BY-B\nthree\n');
    expect(await observer.end('call-shell', 'session-a')).toEqual([]);
    observer.endEdit(edited, 'session-b\0edit-1');

    // A denied edit cleared via cancelEdit leaves no stale timestamp blocking a subsequent shell command.
    const other = join(project, 'b.txt');
    observer.beginEdit(other, 'session-b\0denied');
    observer.cancelEdit('session-b\0denied');
    await observer.begin('call-shell-2', project, 'echo hi > b.txt', 'session-a');
    await writeFile(other, 'hi\n');
    expect((await observer.end('call-shell-2', 'session-a'))?.map(diff => diff.path)).toEqual([other]);
  });

  it('requires command path matching for failed shell commands so unrelated concurrent writes are not claimed', async () => {
    const observer = new WorkspaceObserver(state);
    // Failed command that does not name a.txt must not claim an unrelated write to a.txt.
    await observer.begin('fail-unrelated', project, "python3 -c 'syntax error'", 'session-a');
    await writeFile(join(project, 'a.txt'), 'one\nOTHER-SESSION\nthree\n');
    expect(await observer.end('fail-unrelated', 'session-a', { failed: true })).toEqual([]);

    // Failed command that explicitly names a.txt still attributes its change to a.txt.
    await observer.begin('fail-named', project, "sed -i '' 's/OTHER/NAMED/' a.txt && false", 'session-a');
    await writeFile(join(project, 'a.txt'), 'one\nNAMED-SESSION\nthree\n');
    expect((await observer.end('fail-named', 'session-a', { failed: true }))?.map(diff => diff.path)).toEqual([join(project, 'a.txt')]);
  });

  it('suppresses edit-tool files across symlinked vs physical workspace spellings, including newly created files', async () => {
    const symlinkProject = join(base, 'project-link');
    await symlink(project, symlinkProject);
    const observer = new WorkspaceObserver(state);

    // Edit tool starts creating a brand-new file using the logical symlink path while shell runs in physical path.
    const logicalNew = join(symlinkProject, 'fresh-by-edit.txt');
    observer.beginEdit(logicalNew, 'session-b\0edit-new');
    await observer.begin('call-shell-sym', await realpath(project), 'python3 -c "print(1)"', 'session-a');
    await writeFile(logicalNew, 'created by edit tool\n');
    expect(await observer.end('call-shell-sym', 'session-a')).toEqual([]);
    observer.endEdit(logicalNew, 'session-b\0edit-new');

    // Completed edit timestamp also suppresses subsequent overlap across logical/physical spellings,
    // while an unrelated file written during the same shell command is still attributed.
    await observer.begin('call-shell-sym-2', symlinkProject, 'python3 -c "print(2)"', 'session-a');
    await writeFile(join(await realpath(project), 'fresh-by-edit.txt'), 'updated again\n');
    await writeFile(join(await realpath(project), 'shell-owned.txt'), 'from shell\n');
    expect((await observer.end('call-shell-sym-2', 'session-a'))?.map(diff => diff.path)).toEqual([join(symlinkProject, 'shell-owned.txt')]);
  });

  it('canonicalizes SessionFileSnapshots keys before and after creation across symlinks', async () => {
    const symlinkProject = join(base, 'snap-link');
    await symlink(project, symlinkProject);
    const snaps = new SessionFileSnapshots(join(state, 'snapshots-test'));
    let persistedCalls = 0;
    snaps.configure({
      putBlob: (_sessionId, bytes) => {
        persistedCalls += 1;
        return createHash('sha256').update(bytes).digest('hex');
      },
    });

    const logicalFile = join(symlinkProject, 'brand-new.txt');
    const physicalFile = join(await realpath(project), 'brand-new.txt');

    // First edit creates brand-new.txt via the logical symlink path.
    await snaps.beginEdit('s1', 'call-1', logicalFile);
    await writeFile(logicalFile, 'hello world\n');
    const created = await snaps.finishEdit('s1', 'call-1', { applied: true, rawPath: logicalFile });
    expect(created).toHaveLength(1);
    expect(created![0]!.status).toBe('created');
    expect(persistedCalls).toBe(1);

    // Second edit references the physical path; beginEdit must recognize lastPostHash without re-persisting before-blob.
    await snaps.beginEdit('s1', 'call-2', physicalFile);
    expect(persistedCalls).toBe(1);
    await writeFile(physicalFile, 'hello world 2\n');
    const modified = await snaps.finishEdit('s1', 'call-2', { applied: true, rawPath: physicalFile });
    expect(modified).toHaveLength(1);
    expect(modified![0]!.status).toBe('modified');
    expect(modified![0]!.preHash).toBe(created![0]!.postHash);
  });

  it('canonicalizes unix:// app-server addresses through symlinked directories', async () => {
    const physicalSocketDir = join(base, 'real-sock-dir');
    const logicalSocketDir = join(base, 'link-sock-dir');
    execFileSync('mkdir', ['-p', physicalSocketDir]);
    await symlink(physicalSocketDir, logicalSocketDir);

    const expected = `unix://${join(await realpath(physicalSocketDir), 's')}`;
    await expect(canonicalAppServerAddress(`unix://${join(logicalSocketDir, 's')}`)).resolves.toBe(expected);
    await expect(canonicalAppServerAddress('ws://127.0.0.1:43123')).resolves.toBe('ws://127.0.0.1:43123');
  });
});

describe('readsOnly', () => {
  it('leaves only commands that cannot write the working tree unobserved', () => {
    const reads = [
      'git diff -U0 -- a.swift b.kt | grep "^[+-]" | grep -v "^+++\\|^---" | cut -c1-170',
      'cd apps/web && git -C . --no-pager log --oneline -5 2>/dev/null || true',
      "sed -n '1,40p' src/a.ts", 'rg -n "foo|bar" src 2>&1 | head', 'find . -name "*.ts" | wc -l',
      "GIT_PAGER=cat git show HEAD:README.md | awk '{print $1}'",
      'ps aux | grep -E "rm -rf|agent" | grep -v grep && ls -la ~/.x 2>/dev/null || echo "gone"', 'launchctl list | grep x', 'top -l 1 | head',
    ];
    const writes = [
      'git diff > out.patch', 'sed -i "" s/a/b/ f', 'sed "s/a/b/w out" f', 'cat a | tee b', 'echo $(touch x)', 'echo `touch x`',
      'git commit -m x', 'git diff --output=x', 'find . -delete', 'sort -o f f', 'uniq in out', 'npm test',
      `awk '{ print > "f" }' a`, 'cat <<EOF > f\nx\nEOF', 'ls &', 'ls; rm -rf x', 'bash -c "ls"', '(ls)', 'echo "x', 'rg --pre ./x foo', 'X=1 Y=2',
      'top', 'sysctl -w a=1', 'launchctl unload x.plist',
    ];
    expect(reads.filter(command => !readsOnly(command))).toEqual([]);
    expect(writes.filter(command => readsOnly(command))).toEqual([]);
  });
});
