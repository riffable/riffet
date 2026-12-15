import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { statSync } from 'node:fs';
import { CLIENT_FEATURES_HEADER } from '../../../packages/contracts/src/index.js';
import { WorkspaceService } from './workspace/index.js';
import { seedNativeRun } from './store/testing.js';
import { createAppHarness } from '../../../tests/helpers/app-harness.js';

const { boot, cleanup } = createAppHarness();
afterEach(cleanup);

describe('worktree projects', () => {
  /** A repository with one commit; `git worktree add` needs a commit to branch from. */
  async function repo(dir: string) {
    const run = async (...args: string[]) => {
      const { execFile } = await import('node:child_process');
      await new Promise<void>((resolve, reject) => execFile('git', args, { cwd: dir }, (error) => error ? reject(error) : resolve()));
    };
    await run('init', '-q', '-b', 'main');
    await run('config', 'user.email', 'test@example.com');
    await run('config', 'user.name', 'Test');
    await writeFile(join(dir, 'README.md'), 'seed\n');
    await run('add', '.');
    await run('commit', '-qm', 'seed');
  }

  it('creates one isolated automation session on concurrent retries, rejecting a different launch before making another worktree', async () => {
    const { projectDir, call, dispatch, git, store } = await boot();
    await dispatch.close();
    await repo(projectDir);
    const project = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string };
    const automation = (await call('POST', '/api/automations', { name: 'check', prompt: 'inspect', isolate: true })).json() as { id: string };
    const body = { projectId: project.id, clientSessionId: 'automation-retry', commandId: 'automation-command' };
    const responses = await Promise.all([call('POST', `/api/automations/${automation.id}/run`, body), call('POST', `/api/automations/${automation.id}/run`, body)]);
    expect(responses.map(response => response.statusCode)).toEqual([202, 202]);
    expect(responses[0].json().runId).toBe(responses[1].json().runId);
    expect(await git.worktrees(store.getProject(project.id))).toHaveLength(2);
    const other = (await call('POST', '/api/automations', { name: 'other', prompt: 'different' })).json() as { id: string };
    expect((await call('POST', `/api/automations/${other.id}/run`, body)).statusCode).toBe(409);
    const invalid = (await call('POST', '/api/automations', { name: 'invalid', prompt: 'inspect', isolate: true, target: { backendId: 'cursor', mode: 'unsupported-mode' } })).json() as { id: string };
    expect((await call('POST', `/api/automations/${invalid.id}/run`, { ...body, clientSessionId: 'invalid-launch' })).statusCode).toBe(400);
    expect(await git.worktrees(store.getProject(project.id))).toHaveLength(2);
  });

  it('resumes a partially created attempt group without repeating its completed work on concurrent retries', async () => {
    const { projectDir, call, dispatch, git, store } = await boot();
    await dispatch.close();
    await repo(projectDir);
    const project = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string };
    const create = git.createWorktree.bind(git);
    let creations = 0;
    vi.spyOn(git, 'createWorktree').mockImplementation(async (...args) => {
      if (++creations === 2) throw new Error('temporary worktree failure');
      return create(...args);
    });
    const body = { prompt: 'inspect', targets: [{ backendId: 'cursor' }, { backendId: 'cursor' }], requestId: 'attempt-retry' };
    expect((await call('POST', `/api/projects/${project.id}/attempts`, body)).statusCode).toBe(500);
    const partial = (await call('GET', `/api/projects/${project.id}/attempts`)).json();
    expect(partial).toHaveLength(1);
    expect(partial[0].attempts).toHaveLength(1);
    const retried = await Promise.all([call('POST', `/api/projects/${project.id}/attempts`, body), call('POST', `/api/projects/${project.id}/attempts`, body)]);
    expect(retried.map(response => response.statusCode)).toEqual([202, 202]);
    expect(retried[0].json().group.id).toBe(partial[0].id);
    expect(retried[1].json().group.attempts).toHaveLength(2);
    expect(store.listSessions().filter(session => session.origin?.groupId === partial[0].id)).toHaveLength(2);
    expect(await git.worktrees(store.getProject(project.id))).toHaveLength(3);
    expect((await call('POST', `/api/projects/${project.id}/attempts`, { ...body, base: 'main' })).statusCode).toBe(409);
  });

  it('adds an attempt to a group and discards one, archiving its session and removing its clean worktree', async () => {
    const { projectDir, call, dispatch, git, store } = await boot();
    await dispatch.close();
    await repo(projectDir);
    const project = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string };
    const created = (await call('POST', `/api/projects/${project.id}/attempts`, { prompt: 'inspect', targets: [{ backendId: 'cursor' }, { backendId: 'cursor', model: 'second' }], requestId: 'attempt-lifecycle' })).json();
    const group = created.group as { id: string; attempts: Array<{ sessionId: string; projectId: string }> };
    expect(group.attempts).toHaveLength(2);
    const added = await call('POST', `/api/attempts/${group.id}/attempts`, { target: { backendId: 'cursor', model: 'third' } });
    expect(added.statusCode).toBe(202);
    expect(added.json().group.attempts).toHaveLength(3);
    // The launched runs never ran (the dispatcher is closed); settle one so it can be discarded.
    const victim = group.attempts[0]!;
    for (const run of store.listRuns(victim.sessionId)) {
      seedNativeRun(store, run.id, ['queued', 'preparing', 'dispatching', 'input_sent', 'observed', 'uncertain'], { delivery: 'failed' }, { state: 'failed' });
    }
    const discarded = await call('POST', `/api/attempts/${group.id}/discard`, { sessionId: victim.sessionId, removeWorktree: true });
    expect(discarded.statusCode).toBe(200);
    expect(discarded.json().warnings).toEqual([]);
    expect(discarded.json().group.attempts[0].discardedAt).toBeTruthy();
    expect(store.getSession(victim.sessionId).archivedAt).toBeTruthy();
    expect(store.getProject(victim.projectId).archivedAt).toBeTruthy();
    expect(await git.worktrees(store.getProject(project.id))).toHaveLength(3);
  });

  it('runs attempts in a directory outside Git without writing a repository into it, and merges the adopted one over later edits', async () => {
    const { projectDir, call, dispatch, store } = await boot();
    await dispatch.close();
    await writeFile(join(projectDir, 'notes.txt'), 'one\ntwo\nthree\n');
    await writeFile(join(projectDir, '.gitignore'), 'local.env\n');
    await writeFile(join(projectDir, 'local.env'), 'MINE\n');
    const project = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string };
    const created = await call('POST', `/api/projects/${project.id}/attempts`, { prompt: 'edit', targets: [{ backendId: 'cursor' }, { backendId: 'cursor', model: 'second' }] });
    expect(created.statusCode).toBe(202);
    expect(created.json().warnings).toEqual([]);
    const group = created.json().group as { id: string; attempts: Array<{ sessionId: string; projectId: string }> };
    expect(() => statSync(join(projectDir, '.git'))).toThrow();
    const chosen = group.attempts[0]!;
    const attemptDir = store.getProject(chosen.projectId).cwd;
    expect(await readFile(join(attemptDir, 'notes.txt'), 'utf8')).toBe('one\ntwo\nthree\n');
    await writeFile(join(attemptDir, 'notes.txt'), 'ONE\ntwo\nthree\n');
    await writeFile(join(attemptDir, 'added.txt'), 'new\n');
    // The directory moves on while the attempt runs: adopting merges into it instead of overwriting.
    await writeFile(join(projectDir, 'notes.txt'), 'one\ntwo\nTHREE\n');
    const compared = (await call('GET', `/api/attempts/${group.id}`)).json() as { attempts: Array<{ sessionId: string; comparison?: { files: Array<{ path: string }> } }> };
    expect(compared.attempts.find(item => item.sessionId === chosen.sessionId)?.comparison?.files.map(file => file.path)).toEqual(['added.txt', 'notes.txt']);
    for (const attempt of group.attempts) {
      for (const run of store.listRuns(attempt.sessionId)) {
        seedNativeRun(store, run.id, ['queued', 'preparing', 'dispatching', 'input_sent', 'observed', 'uncertain'], { delivery: 'failed' }, { state: 'failed' });
      }
    }
    // The dispatcher is closed so the attempts never run; the merge only needs their workspaces held.
    vi.spyOn(dispatch, 'reserveWorkspace').mockReturnValue(() => undefined);
    // An attempt that starts tracking a file the directory ignores must not write over the only copy.
    const other = store.getProject(group.attempts[1]!.projectId).cwd;
    await writeFile(join(other, '.gitignore'), '');
    await writeFile(join(other, 'local.env'), 'THEIRS\n');
    const refused = await call('POST', `/api/attempts/${group.id}/adopt`, { sessionId: group.attempts[1]!.sessionId, commitPending: 'other', cleanup: 'keep' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe('MERGE_CONFLICT');
    expect(await readFile(join(projectDir, 'local.env'), 'utf8')).toBe('MINE\n');
    const adopted = await call('POST', `/api/attempts/${group.id}/adopt`, { sessionId: chosen.sessionId, commitPending: 'attempt', cleanup: 'keep' });
    expect(adopted.statusCode).toBe(200);
    expect(adopted.json().merge.merged).toBe(true);
    expect(await readFile(join(projectDir, 'notes.txt'), 'utf8')).toBe('ONE\ntwo\nTHREE\n');
    expect(await readFile(join(projectDir, 'added.txt'), 'utf8')).toBe('new\n');
    expect(await readFile(join(projectDir, 'local.env'), 'utf8')).toBe('MINE\n');
    expect(() => statSync(join(projectDir, '.git'))).toThrow();
  });

  it('cuts a worktree, registers it as a project, and keeps uncommitted work behind', async () => {
    const { projectDir, call } = await boot();
    await repo(projectDir);
    // An unclean source is the normal reason to want a separate checkout, so it must not block.
    await writeFile(join(projectDir, 'README.md'), 'edited but not committed\n');
    const origin = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string; name: string };

    const response = await call('POST', `/api/projects/${origin.id}/worktree-projects`);
    expect(response.statusCode).toBe(200);
    const created = response.json() as { id: string; cwd: string; worktree?: { originProjectId: string; branch: string } };
    expect(created.worktree?.originProjectId).toBe(origin.id);
    expect(created.worktree?.branch).toMatch(/^riffet\/[^/]+_\d{8}-[0-9a-f]{4}$/);
    expect(created.cwd).not.toBe(projectDir);
    // The worktree is cut from the commit, so the edit stays in the original checkout only.
    expect(await readFile(join(created.cwd, 'README.md'), 'utf8')).toBe('seed\n');
    expect(await readFile(join(projectDir, 'README.md'), 'utf8')).toBe('edited but not committed\n');

    // Adopting the same worktree again returns the project that already exists.
    const again = await call('POST', `/api/projects/${origin.id}/worktree-projects`, { path: created.cwd });
    expect((again.json() as { id: string }).id).toBe(created.id);
  });

  it('refuses a worktree origin loop and keeps an origin with worktrees from being deleted', async () => {
    const { projectDir, store, call } = await boot();
    await repo(projectDir);
    const root = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string; cwd: string };
    const worktree = (await call('POST', `/api/projects/${root.id}/worktree-projects`)).json() as { id: string };
    // Adopting the main checkout as a worktree of its own worktree would link the chain back on itself.
    const loop = await call('POST', `/api/projects/${worktree.id}/worktree-projects`, { path: root.cwd });
    expect(loop.statusCode).toBe(409);
    expect(loop.json().error.code).toBe('PROJECT_ORIGIN_CYCLE');
    expect(store.getProject(root.id).worktree).toBeUndefined();
    const deleted = await call('DELETE', `/api/projects/${root.id}`);
    expect(deleted.statusCode).toBe(409);
    expect(deleted.json().error.code).toBe('PROJECT_HAS_WORKTREES');
  });

  it('refuses to turn an unrelated directory or the project itself into a worktree project', async () => {
    const { projectDir, stateDir, call } = await boot();
    await repo(projectDir);
    const origin = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string };

    const outside = await call('POST', `/api/projects/${origin.id}/worktree-projects`, { path: stateDir });
    expect(outside.statusCode).toBe(404);
    const itself = await call('POST', `/api/projects/${origin.id}/worktree-projects`, { path: projectDir });
    expect(itself.statusCode).toBe(400);
  });

  // git reports a worktree's real path, and a client can reach the same directory through a symlink
  // (macOS `/var` and `/private/var` are the same place). Comparing unresolved paths turned a real
  // worktree into an unrelated one.
  it.skipIf(process.platform === 'win32')('adopts a worktree handed over through a symlinked path', async () => {
    const { projectDir, call } = await boot();
    await repo(projectDir);
    const origin = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string };
    const created = (await call('POST', `/api/projects/${origin.id}/worktree-projects`)).json() as { id: string; cwd: string };

    const link = `${created.cwd}-link`;
    await symlink(created.cwd, link);
    const adopted = await call('POST', `/api/projects/${origin.id}/worktree-projects`, { path: link });
    expect(adopted.statusCode).toBe(200);
    expect((adopted.json() as { id: string }).id).toBe(created.id);
  });

  // Merging writes into the checkout the user works in, so a refused or conflicting merge must leave
  // it exactly as it was rather than half-merged.
  it('merges a worktree back only cleanly, aborting a conflict without touching the target', async () => {
    const { projectDir, call } = await boot();
    await repo(projectDir);
    const git = async (cwd: string, ...args: string[]) => {
      const { execFile } = await import('node:child_process');
      return new Promise<string>((resolve, reject) => execFile('git', args, { cwd }, (error, stdout) => error ? reject(error) : resolve(stdout)));
    };
    const origin = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string };
    const created = (await call('POST', `/api/projects/${origin.id}/worktree-projects`)).json() as { id: string; cwd: string };

    await writeFile(join(created.cwd, 'feature.txt'), 'feature\n');
    const dirty = await call('POST', `/api/projects/${created.id}/worktree/merge`);
    expect(dirty.json()).toMatchObject({ error: { code: 'WORKTREE_DIRTY' } });
    const merged = await call('POST', `/api/projects/${created.id}/worktree/merge`, { commitPending: 'add feature' });
    expect(merged.json()).toMatchObject({ merged: true, commits: 1, into: 'main' });
    expect(await readFile(join(projectDir, 'feature.txt'), 'utf8')).toBe('feature\n');

    await writeFile(join(created.cwd, 'README.md'), 'from worktree\n');
    await git(created.cwd, 'commit', '-qam', 'worktree edit');
    await writeFile(join(projectDir, 'README.md'), 'from main\n');
    await git(projectDir, 'commit', '-qam', 'main edit');
    const conflict = await call('POST', `/api/projects/${created.id}/worktree/merge`);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ error: { code: 'MERGE_CONFLICT', details: { paths: ['README.md'] } } });
    expect(await git(projectDir, 'status', '--porcelain')).toBe('');
    expect(await readFile(join(projectDir, 'README.md'), 'utf8')).toBe('from main\n');
  }, 45_000);
});

describe('app route surface after ACP removal', () => {
  it('creates a projectless task atomically, remembers its receipt and promotes the same directory', async () => {
    const { app, cookie, csrf, projectDir, store, dispatch } = await boot();
    const root = join(projectDir, 'task-files');
    const call = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => app.inject({ method, url,
      headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf, [CLIENT_FEATURES_HEADER]: 'projectless-tasks' }, ...(payload ? { payload } : {}) });
    const kick = vi.spyOn(dispatch, 'kick').mockImplementation(() => undefined);
    try {
      const updated = await call('PATCH', '/api/settings', { taskWorkspaceRoot: root });
      expect(updated.statusCode).toBe(200);
      expect(updated.json().taskWorkspaceRoot).toBe(await realpath(root));
      const providerHome = join(projectDir, 'provider-home');
      expect((await call('POST', '/api/backends/codex/profiles', { id: 'private-home', name: 'Private home', configDir: providerHome })).statusCode).toBe(200);
      const privateRoot = await call('PATCH', '/api/settings', { taskWorkspaceRoot: join(providerHome, 'tasks') });
      expect(privateRoot.json().error.code).toBe('INVALID_TASK_WORKSPACE_ROOT');
      await expect(readdir(providerHome)).rejects.toMatchObject({ code: 'ENOENT' });
      const location = await call('GET', '/api/task-workspaces/location');
      expect(location.json()).toEqual({ path: await realpath(root), source: 'custom', available: true });
      expect(store.listProjects().filter(project=>project.system!=='quick-chat'&&project.system!=='assistant')).toHaveLength(0);
      const request = { kind: 'native', projectless: true, backendId: 'cursor', clientSessionId: 'projectless-route-1', initialMessage: { commandId: 'first-1', text: '整理资料' } };
      const unsupportedRequest={...request,clientSessionId:'projectless-unsupported',initialMessage:{...request.initialMessage,commandId:'unsupported-first'}};
      const unsupported=await app.inject({method:'POST',url:'/api/sessions',headers:{host:'127.0.0.1:4317',cookie,'x-csrf-token':csrf},payload:unsupportedRequest});
      expect(unsupported.statusCode).toBe(409);
      expect(unsupported.json().error).toMatchObject({code:'FEATURE_REQUIRED',details:{accepted:false}});
      // A definitive rejection cannot later accept a delayed retry of the same command.
      expect((await call('POST','/api/sessions',unsupportedRequest)).json().error).toMatchObject({code:'FEATURE_REQUIRED',details:{accepted:false}});
      for (const [index,invalid] of [
        { ...request, projectId: 'other' }, { ...request, backendId: 'chat' }, { ...request, resumePicker: true },
        { ...request, initialMessage: { ...request.initialMessage, context: [{ path: '/old-project/file.md' }] } },
      ].entries()) {
        expect([400,404]).toContain((await call('POST', '/api/sessions', {...invalid,clientSessionId:`invalid-task-${index}`,initialMessage:{...invalid.initialMessage,commandId:`invalid-first-${index}`}})).statusCode);
        expect(store.listProjects().filter(project=>project.system!=='quick-chat'&&project.system!=='assistant')).toHaveLength(0);
      }
      const first = await call('POST', '/api/sessions', request);
      expect(first.statusCode).toBe(202);
      const accepted = first.json();
      expect(accepted.project.system).toBe('task-workspace');
      expect(accepted.session.projectId).toBe(accepted.project.id);
      expect(accepted.run.sessionId).toBe(accepted.session.id);
      const negotiated = await app.inject({ method: 'POST', url: '/api/sessions', payload: { ...request, backendId: 'pi', clientSessionId: 'projectless-pi', initialMessage: { commandId: 'first-pi', text: 'Pi task' } },
        headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf, [CLIENT_FEATURES_HEADER]: 'projectless-tasks,pi-agent' } });
      expect(negotiated.statusCode).toBe(202);
      expect((await call('POST', '/api/sessions', { ...request, backendId: 'pi', clientSessionId: 'projectless-pi', initialMessage: { commandId: 'first-pi', text: 'Pi task' } })).json().error.code).toBe('SESSION_NOT_FOUND');
      expect((await call('POST',`/api/projects/${accepted.project.id}/worktree-projects`,{})).json().error.code).toBe('TASK_WORKSPACE_SAVE_REQUIRED');
      const oldCall=(method:'GET'|'POST'|'PATCH'|'PUT'|'DELETE',url:string,payload?:object)=>app.inject({method,url,headers:{host:'127.0.0.1:4317',cookie,'x-csrf-token':csrf},...(payload?{payload}:{})});
      expect((await oldCall('POST','/api/projects',{cwd:accepted.project.cwd})).statusCode).toBe(404);
      expect((await oldCall('POST',`/api/projects/${accepted.project.id}/file/ocr`,{path:'image.png'})).json().error.code).toBe('PROJECT_NOT_FOUND');
      expect((await oldCall('POST',`/api/sessions/${accepted.session.id}/media/ocr`,{path:'image.png'})).json().error.code).toBe('SESSION_NOT_FOUND');
      expect((await call('POST','/api/projects',{cwd:accepted.project.cwd})).json().error.code).toBe('SYSTEM_PROJECT');
      await mkdir(join(accepted.project.cwd,'assets'));
      const favorite=store.createFolderFavorite('assets',accepted.project.id);
      expect((await oldCall('GET',`/api/folder-favorites?projectId=${accepted.project.id}`)).statusCode).toBe(404);
      expect((await oldCall('PATCH',`/api/folder-favorites/${favorite.id}`,{label:'hidden update'})).statusCode).toBe(404);
      expect((await oldCall('PUT','/api/folder-favorites/order',{ids:[favorite.id]})).statusCode).toBe(404);
      expect((await oldCall('DELETE',`/api/folder-favorites/${favorite.id}`)).statusCode).toBe(404);
      expect(store.getFolderFavorite(favorite.id).label).toBeUndefined();
      const mark=await call('POST','/api/marks',{id:'managed-mark',sessionId:accepted.session.id,kind:'message',anchor:{messageId:'managed-answer'},snapshot:{text:'saved answer',at:new Date().toISOString()}});
      expect(mark.statusCode).toBe(200);
      const hiddenMarks = await oldCall('GET','/api/marks');
      expect(hiddenMarks.json()).toMatchObject({total:0,marks:[]});
      expect((await call('GET','/api/marks')).json().marks.map(({id}:{id:string})=>id)).toEqual(['managed-mark']);
      expect((await oldCall('GET','/api/marks/managed-mark/prompt')).statusCode).toBe(404);
      expect((await oldCall('POST','/api/marks/delete',{ids:['managed-mark']})).statusCode).toBe(404);
      seedNativeRun(store, accepted.run.id,['queued'],{delivery:'observed'},{state:'completed'});
      expect((await oldCall('GET','/api/stats/runs')).json().rows).toEqual([]);
      expect((await call('GET','/api/stats/runs')).json().rows.map(({runId}:{runId:string})=>runId)).toEqual([accepted.run.id]);
      expect((await call('POST', '/api/sessions', { ...request, initialMessage: { ...request.initialMessage, text: 'changed' } })).json().error.code).toBe('SESSION_ID_CONFLICT');
      await writeFile(join(accepted.project.cwd, 'result.md'), 'saved work');
      const promoted = await call('POST', `/api/projects/${accepted.project.id}/promote`, { name: 'Saved project' });
      expect(promoted.statusCode).toBe(200);
      expect(promoted.json()).toMatchObject({ id: accepted.project.id, cwd: accepted.project.cwd, name: 'Saved project' });
      expect(promoted.json().system).toBeUndefined();
      const visibleMarks = await app.inject({ method: 'GET', url: '/api/marks', headers: {
        host: '127.0.0.1:4317', cookie, 'if-none-match': hiddenMarks.headers.etag!,
      } });
      expect(visibleMarks.statusCode).toBe(200);
      expect(visibleMarks.json().marks.map(({id}:{id:string})=>id)).toEqual(['managed-mark']);
      expect((await oldCall('GET','/api/stats/runs')).json().rows.map(({runId}:{runId:string})=>runId)).toEqual([accepted.run.id]);
      const marksRevision = store.marksRevision;
      expect((await call('POST', `/api/projects/${accepted.project.id}/promote`, { name: 'Saved project' })).statusCode).toBe(200);
      expect(store.marksRevision).toBe(marksRevision);
      expect((await call('POST', `/api/projects/${accepted.project.id}/promote`, { name: 'Other name' })).json().error.code).toBe('PROJECT_PROMOTION_CONFLICT');
      await rm(accepted.project.cwd, { recursive: true });
      const replay = await call('POST', '/api/sessions', request);
      expect(replay.statusCode).toBe(202);
      expect(replay.json().run.id).toBe(accepted.run.id);
      expect(replay.json().project.system).toBeUndefined();
      expect(store.listRuns(accepted.session.id)).toHaveLength(1);
      expect((await call('PATCH', '/api/settings', { taskWorkspaceRoot: null })).json().taskWorkspaceRoot).toBeUndefined();
    } finally { kick.mockRestore(); }
  });

  it('rejects continuing a missing managed task directory while preserving history', async () => {
    const { app, cookie, csrf, projectDir, store, terminal, dispatch } = await boot();
    // Set an isolated writable root after boot; no user's Documents folder is touched.
    const root = join(projectDir, 'managed');
    const call = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => app.inject({ method, url,
      headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf, [CLIENT_FEATURES_HEADER]: 'projectless-tasks' }, ...(payload ? { payload } : {}) });
    const kick = vi.spyOn(dispatch, 'kick').mockImplementation(() => undefined);
    try {
      await call('PATCH', '/api/settings', { taskWorkspaceRoot: root });
      const created = await call('POST', '/api/sessions', { kind: 'native', projectless: true, backendId: 'cursor', clientSessionId: 'missing-managed', initialMessage: { commandId: 'first', text: 'Create a report' } });
      expect(created.statusCode).toBe(202);
      const result = created.json();
      await rm(result.project.cwd, { recursive: true });
      const started = await call('POST', `/api/sessions/${result.session.id}/start`, {});
      expect(started.statusCode).toBe(409);
      expect(started.json().error.code).toBe('TASK_WORKSPACE_UNAVAILABLE');
      expect((await call('POST',`/api/sessions/${result.session.id}/native/send`,{commandId:'second',text:'Continue'})).json().error.code).toBe('TASK_WORKSPACE_UNAVAILABLE');
      expect((await call('POST','/api/native/prewarm',{projectId:result.project.id,backendId:'cursor'})).json().error.code).toBe('TASK_WORKSPACE_UNAVAILABLE');
      expect((await call('POST','/api/terminals',{projectId:result.project.id})).json().error.code).toBe('TASK_WORKSPACE_UNAVAILABLE');
      await expect(terminal.create(result.project)).rejects.toMatchObject({ code: 'TASK_WORKSPACE_UNAVAILABLE' });
      await expect(terminal.createWarmup(result.project, { launchSpec: { command: 'agent', args: [], cwd: result.project.cwd }, warmup: {
        nativeSessionId: 'warmup', ownerToken: 'test', resourceKey: 'test', expiresAt: Date.now() + 60_000,
      } })).rejects.toMatchObject({ code: 'TASK_WORKSPACE_UNAVAILABLE' });
      expect(store.listTerminals()).toHaveLength(0);
      expect(store.listRuns(result.session.id)).toHaveLength(1);
      expect(store.getSession(result.session.id)).toMatchObject({ id: result.session.id });
      await expect(readdir(result.project.cwd)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { kick.mockRestore(); }
  });

  it('guards Finder handoffs with CSRF and accepts only direct local requests', async () => {
    const { app, cookie, csrf, projectDir, store, call } = await boot(undefined, undefined, undefined, true);
    const project = store.createProject(projectDir, 'Finder');
    const url = `/api/projects/${project.id}/reveal`;
    const reveal = vi.spyOn(WorkspaceService.prototype, 'revealInFinder').mockResolvedValue({ opened: true });
    try {
      const support = await call('GET', url);
      expect(support.statusCode).toBe(200);
      expect(support.json()).toEqual({ supported: process.platform === 'darwin' });
      const proxySupport = await app.inject({ method: 'GET', url, headers: { host: '127.0.0.1:4317', cookie, 'x-forwarded-for': '192.0.2.10' } });
      expect(proxySupport.json()).toEqual({ supported: false });
      const remoteSupport = await app.inject({ method: 'GET', url, remoteAddress: '192.0.2.10', headers: { host: '127.0.0.1:4317', cookie } });
      expect(remoteSupport.statusCode).toBe(200);
      expect(remoteSupport.json()).toEqual({ supported: false });
      const withoutCsrf = await app.inject({ method: 'POST', url, headers: { host: '127.0.0.1:4317', cookie }, payload: { path: 'artifact.json' } });
      expect(withoutCsrf.statusCode).toBe(403);
      // Served over HTTPS by a front door on this machine, so the transport allows it; the route still wants this machine.
      const proxied = await app.inject({ method: 'POST', url, headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf, 'x-forwarded-for': '192.0.2.10', 'x-forwarded-proto': 'https' }, payload: { path: 'artifact.json' } });
      expect(proxied.statusCode).toBe(403);
      expect(proxied.json().error.code).toBe('LOCAL_ACCESS_ONLY');
      const remote = await app.inject({ method: 'POST', url, remoteAddress: '192.0.2.10', headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf }, payload: { path: 'artifact.json' } });
      expect(remote.statusCode).toBe(403);
      expect(reveal).not.toHaveBeenCalled();
      const local = await call('POST', url, { path: 'artifact.json' });
      expect(local.statusCode).toBe(200);
      expect(local.json()).toEqual({ opened: true });
      expect(reveal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: project.id }), 'artifact.json', expect.objectContaining({ allowOutside: true }));
    } finally { reveal.mockRestore(); }
  });
});
