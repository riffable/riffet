import { execFileSync } from 'node:child_process';
import { readFile, writeFile, rm, mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createAppHarness } from '../../../../tests/helpers/app-harness.js';
import { changesExecutable, ChangesClient } from './client.js';
import { changesTransport } from '../workspace/index-client.js';
import { indexExecutable, preferredIndexBackend } from '../workspace/index-bin.js';
import { JournalLaneWriter } from '../journal/ingest.js';
import { classifyLinkRoute } from '../links/policy.js';
import { classifyRoute } from '../access/capabilities.js';
import { restoreBackup } from '../system.js';

const { boot, cleanup } = createAppHarness();
afterEach(cleanup);

it.runIf(changesExecutable())('keeps the original bytes across backup and refuses to undo a later edit', async () => {
  const { store, projectDir, call } = await boot();
  const project = store.createProject(projectDir, 'demo');
  const path = 'file.txt';
  const file = join(projectDir, path);
  const url = `/api/projects/${project.id}/changes`;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: projectDir, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
  git('init', '-q');
  await writeFile(file, 'one\n');
  git('add', path);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial');
  const save = async (requestId: string) => {
    const response = await call('POST', url + '/capture', { requestId });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().revision.id as string;
  };
  const first = await save('start');
  await writeFile(file, 'two\n');
  const id = await save('changed');
  const diff = await call('GET', url + '/' + id + '/diff?path=file.txt');
  expect(diff.json()).toMatchObject({ before: 'one\n', after: 'two\n' });
  await writeFile(join(projectDir, 'extra'), 'unrelated');
  const other = await save('other');
  const filtered = (await call('GET', url + '?path=file.txt')).json();
  expect(filtered.revisions.map((revision: { id: string }) => revision.id)).toEqual([id, first]);
  expect(filtered.headId).toBe(other);
  expect((await call('GET', url + '?path=missing')).json().revisions).toEqual([]);
  await writeFile(file, 'three\n');
  const undo = (requestId: string) => call('POST', url + '/' + id + '/undo', { requestId, path, expectedHash: diff.json().afterRef.hash, resultHash: diff.json().beforeRef.hash });
  expect((await undo('reject')).statusCode).toBe(409);
  expect(await readFile(file, 'utf8')).toBe('three\n');
  await writeFile(file, 'two\n');
  const result = await undo('restore');
  expect(result.statusCode, result.body).toBe(200);
  expect(await readFile(file, 'utf8')).toBe('one\n');
  expect(git('diff', '--cached').length).toBe(0);
  const restoredId = (await call('GET', url + '?path=file.txt')).json().revisions[0].id;
  const unchanged = await call('GET', url + '/' + restoredId + '/diff?path=file.txt&baseId=' + first);
  expect(unchanged.statusCode, unchanged.body).toBe(409);
  expect(unchanged.body).toContain('CHANGES_IDENTICAL');
  await writeFile(file, 'a\nb\nc\nd\n');
  await save('before');
  await writeFile(file, 'A\nb\nc\nd\n');
  const edit = await save('edit');
  await writeFile(file, 'A\nb\nc\nD\n');
  const currentId = await save('later');
  const endpoint = url + '/' + edit + '/undo';
  const proposal = await call('POST', endpoint, { path, currentId, preview: true });
  expect(proposal.json()).toMatchObject({ before: 'A\nb\nc\nD\n', after: 'a\nb\nc\nD\n' });
  const { expectedHash, resultHash } = proposal.json();
  expect((await call('POST', endpoint, { path, currentId, expectedHash, resultHash, requestId: 'reverse' })).statusCode).toBe(200);
  expect(await readFile(file, 'utf8')).toBe('a\nb\nc\nD\n');
  await writeFile(file, 'AA\nb\nc\nDD\n');
  const piece = await save('piece');
  const selected = await call('POST', url + '/' + piece + '/undo', { path, preview: true, hunk: 0 });
  expect(selected.json()).toMatchObject({ before: 'AA\nb\nc\nDD\n', after: 'a\nb\nc\nDD\n' });
  const backup = await call('POST', '/api/system/backup', {});
  expect(backup.statusCode, backup.body).toBe(200);
  const restored = await mkdtemp(join(tmpdir(), 'changes-restore-'));
  const client = new ChangesClient(changesTransport(restored, changesExecutable()!, true), true);
  try {
    await restoreBackup(backup.json().path, restored);
    expect(await client.diff('history:' + project.id, id, { path })).toMatchObject({ before: 'one\n', after: 'two\n' });
  } finally {
    await client.close();
    await rm(restored, { recursive: true, force: true });
  }
}, 30_000);


it.runIf(changesExecutable() && indexExecutable() && preferredIndexBackend() === 'native' && process.platform === 'linux')(
  'reads symbols from the retained bytes after stopping an opted-in Index subscription', async () => {
    const { store, projectDir, call } = await boot();
    const { id } = store.createProject(projectDir, 'source');
    const url = `/api/projects/${id}/changes`;
    const file = join(projectDir, 'a.ts');
    await writeFile(file, 'export function original() { return 1; }\n');
    const settings = '/api/settings/file-history';
    for (const method of ['GET', 'PATCH']) {
      expect(classifyRoute(method, settings)).toBe('admin');
      expect(classifyLinkRoute(method, settings)).toBe('deny');
    }
    const initial = (await call('GET', settings)).json();
    expect(initial).toMatchObject({ enabled: false, scope: 'all', retentionDays: 30, storageBytes: 1024 ** 3 });
    const otherDir = join(projectDir, 'other');
    await mkdir(otherDir);
    const other = store.createProject(otherDir, 'excluded');
    await writeFile(join(otherDir, 'private.txt'), 'outside the automatic scope');
    const read = async (projectId: string) => (await call('GET', `/api/projects/${projectId}/changes`)).json();
    const update = (value: object) => call('PATCH', settings, value);
    expect((await update({ ...initial, enabled: true, scope: 'selected', includedProjectIds: ['unknown'] })).statusCode).toBe(409);
    expect((await update({ ...initial, storageBytes: 0 })).statusCode).toBe(400);
    const started = await update({ ...initial, enabled: true, excludedProjectIds: [other.id], retentionDays: 7 });
    expect(started.statusCode, started.body).toBe(200);
    expect((await update(initial)).statusCode).toBe(409);
    await vi.waitFor(async () => expect(await read(id)).toMatchObject({ watching: true, revisions: [expect.any(Object)] }), { timeout: 10_000 });
    expect(await read(other.id)).toMatchObject({ watching: false, revisions: [] });
    const childPath = url + '?path=other%2Fprivate.txt';
    expect((await call('GET', childPath)).json().revisions).toEqual([]);
    await writeFile(join(otherDir, 'private.txt'), 'still excluded');
    await writeFile(file, 'export function revised() { return 2; }\n');
    const revision = await vi.waitFor(async () => {
      const history = (await call('GET', url)).json();
      expect(history.watching).toBe(true);
      expect(history.revisions.length).toBeGreaterThan(1);
      return history.revisions[0].id;
    }, { timeout: 10_000 });
    expect((await call('GET', childPath)).json().revisions).toEqual([]);
    store.updateProject(other.id, { archivedAt: new Date().toISOString() });
    const archive = (await call('GET', settings)).json();
    expect(archive.excludedProjectIds).toEqual([]);
    expect((await update({ ...archive, retentionDays: 90 })).statusCode).toBe(200);
    store.updateProject(other.id, { archivedAt: undefined });
    const current = (await call('GET', settings)).json();
    expect(current).toMatchObject({ retentionDays: 90, excludedProjectIds: [other.id] });
    const selected = await update({ ...current, scope: 'selected', includedProjectIds: [other.id] });
    expect(selected.statusCode).toBe(200);
    await vi.waitFor(async () => expect((await read(other.id)).watching).toBe(true), { timeout: 10_000 });
    expect((await read(id)).watching).toBe(false);
    expect((await update({ ...selected.json(), enabled: false })).statusCode).toBe(200);
    await vi.waitFor(async () => expect((await read(other.id)).watching).toBe(false));
    await writeFile(file, 'export function unrelated() {}\n');
    const diff = (await call('GET', url + '/' + revision + '/diff?path=a.ts')).json();
    expect(diff.symbols).toMatchObject({ before: [{ name: 'original' }], after: [{ name: 'revised' }] });
  }, 30_000,
);

it.runIf(changesExecutable())('preflights a whole turn and submission, replays one receipt and restores only unchanged writes', async () => {
  const { projectDir, call, store, workItems, timeline } = await boot();
  const project = store.createProject(projectDir, 'batch');
  const base = `/api/projects/${project.id}/changes`;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: projectDir, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
  const names = ['a.txt', 'b.txt'];
  const set = (name: string, content: string) => writeFile(join(projectDir, name), content);
  const read = (name: string) => readFile(join(projectDir, name), 'utf8');
  const capture = async (requestId: string) => (await call('POST', base + '/capture', { requestId })).json().revision.id;
  git('init', '-q');
  for (const name of names) await set(name, 'base\n');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial');
  await capture('initial');
  const item = workItems.create({ title: 'A batch', projectId: project.id });
  const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor', title: 'Source' });
  workItems.attachSession(session.id, item.id);
  const writer = JournalLaneWriter.open(store.journal, session.id);
  const at = new Date().toISOString();
  writer.turnStarted('batch-turn', at);
  const preHash = store.journal.putSessionBlob(session.id, Buffer.from('base\n'));
  const postHash = store.journal.putSessionBlob(session.id, Buffer.from('changed\n'));
  for (const name of names) await set(name, 'changed\n');
  writer.commit({ cursor: '1', events: names.map((name, i) => ({
    sequence: 0, sessionId: session.id, nativeId: 'edit' + i, type: 'tool_call' as const,
    nativeTurnId: 'batch-turn', createdAt: at, data: { title: name, kind: 'edit', toolCallId: 'edit' + i, status: 'completed',
      fileSnapshots: [{ path: join(projectDir, name), status: 'modified', preHash, postHash, added: 1, removed: 1 }] },
  })) });
  await timeline.ready(session.id, 'main');
  const turn = timeline.outline(session.id, 'main').turns[0].turn;
  const turnSource = { kind: 'turn', sessionId: session.id, lane: 'main', turn };
  const preview = async (source: unknown) => call('POST', base + '/undo', { source, preview: true });
  const list = await call('GET', `/api/v3/sessions/${session.id}/outputs?lane=main&turn=${encodeURIComponent(turn)}`);
  expect(list.json()).toMatchObject({ scope: { lane: 'main', turn }, total: 2 });
  const turnPreview = await preview(turnSource);
  expect(turnPreview.statusCode, turnPreview.body).toBe(200);
  expect(turnPreview.json().files).toHaveLength(2);
  const other = store.createProject(join(projectDir, 'other'), 'wrong');
  expect((await call('POST', `/api/projects/${other.id}/changes/undo`, { source: turnSource, preview: true })).statusCode).toBe(409);
  const submitted = workItems.submit(session.id, { summary: 'Both files' }).submission!;
  await vi.waitFor(() => expect(workItems.get(item.id).submission?.snapshotState).toBe('complete'));
  const task = { kind: 'submission', workItemId: item.id, submissionId: submitted.id };
  const taskPreview = await preview(task);
  expect(taskPreview.statusCode, taskPreview.body).toBe(200);
  expect(taskPreview.json().files).toHaveLength(2);
  const revisionId = await capture('changed');
  const source = { kind: 'revision', revisionId, currentId: revisionId };
  const { fingerprint } = (await preview(source)).json();
  const selected = { ...source, paths: ['b.txt'] };
  const subset = (await preview(selected)).json();
  expect(subset.files).toMatchObject([{ path: 'b.txt' }]);
  expect((await call('POST', base + '/undo', { source, fingerprint: subset.fingerprint, requestId: 'mismatch' })).statusCode).toBe(409);
  const perform = () => call('POST', base + '/undo', { source, fingerprint, requestId: 'batch' });
  await set('b.txt', 'conflicting\n');
  expect((await perform()).statusCode).toBe(409);
  expect(await read('a.txt')).toBe('changed\n');
  await set('b.txt', 'changed\n');
  git('add', 'b.txt');
  expect((await perform()).statusCode).toBe(409);
  expect(await read('a.txt')).toBe('changed\n');
  git('reset', '-q', 'HEAD', '--', 'b.txt');
  const stateKey = 'changes.undo:' + project.id;
  const setSetting = store.setSetting.bind(store);
  // A failed second progress write must restore the first file before releasing either lock.
  let interrupted = false;
  const failure = vi.spyOn(store, 'setSetting').mockImplementation((key, value) => {
    if (key === stateKey && (value as {pending?: {started: number}}).pending?.started === 2) {
      interrupted = true;
      throw new Error('Simulated progress write failure');
    }
    setSetting(key, value);
  });
  try { expect((await perform()).statusCode).toBe(500); } finally { failure.mockRestore(); }
  expect(interrupted).toBe(true);
  expect(await Promise.all(names.map(read))).toEqual(['changed\n', 'changed\n']);
  let recovery: unknown;
  const spy = vi.spyOn(store, 'setSetting').mockImplementation((key, value) => {
    if (key === stateKey && (value as {pending?: {started: number}}).pending?.started === 2) recovery = structuredClone(value);
    setSetting(key, value);
  });
  const done = await perform();
  spy.mockRestore();
  expect(done.statusCode, done.body).toBe(200);
  expect(done.json()).toMatchObject({ count: 2, recorded: true });
  expect(await Promise.all(names.map(read))).toEqual(['base\n', 'base\n']);
  expect((await perform()).json().checkpointId).toBe(done.json().checkpointId);
  expect(git('diff', '--cached').length).toBe(0);
  // Simulate a stop just after the second rename, before the commit receipt.
  expect(recovery).toBeDefined();
  store.setSetting(stateKey, recovery);
  await set('b.txt', 'external\n');
  expect((await call('GET', base)).json().interruptedUndo.count).toBe(2);
  const restored = await call('POST', base + '/recover', { checkpointId: done.json().checkpointId });
  expect(restored.json()).toMatchObject({ skipped: ['b.txt'] });
  expect(await Promise.all(names.map(read))).toEqual(['changed\n', 'external\n']);
  expect((await call('GET', base)).json().interruptedUndo).toBeUndefined();
}, 30_000);
