import { afterEach, describe, it, expect } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { createApp } from './app.js';
import { createAppHarness } from '../../../tests/helpers/app-harness.js';

const { boot, cleanups, cleanup } = createAppHarness();
afterEach(cleanup);

describe('reading files outside the project', () => {
  it('reads absolute paths in a registered descendant worktree without granting cross-project writes', async () => {
    const { call, store, projectDir, stateDir } = await boot({ allowOutsideRead: false });
    const origin = store.createProject(await realpath(projectDir), 'Origin');
    const unrelated = store.createProject(await realpath(dirname(projectDir)), 'Other project');
    const group = join(await realpath(stateDir), 'worktrees', createHash('sha256').update(origin.id).digest('hex').slice(0, 24));
    const directory = join(group, 'managed-worktree');
    const stray = join(group, 'unregistered-directory');
    await mkdir(directory, { recursive: true });
    await mkdir(stray);
    const worktree = store.createProject(directory, 'Worktree', { originProjectId: origin.id, branch: 'managed-worktree' });
    const filename = 'same-name.md';
    const target = join(directory, filename);
    await writeFile(join(projectDir, filename), 'main version');
    await writeFile(target, 'worktree version');
    await writeFile(join(stray, filename), 'unregistered content');
    await writeFile(join(directory, '.env'), 'API_KEY=secret');
    await writeFile(join(directory, '.git'), 'gitdir: ../unrelated');
    await symlink(join(stateDir, 'access-token'), join(directory, 'credential-link'));
    const read = (id: string, path: string) => call('GET', `/api/projects/${id}/file?path=${encodeURIComponent(path)}`);

    const preview = await read(origin.id, target);
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ path: target, content: 'worktree version', editable: false });
    expect((await read(origin.id, filename)).json().content).toBe('main version');
    expect((await read(worktree.id, filename)).json()).toMatchObject({ path: filename, content: 'worktree version', editable: true });
    const stateAlias = join(stateDir, 'worktrees', basename(group), basename(directory), filename);
    expect((await read(origin.id, stateAlias)).json().path).toBe(target);
    expect((await read(worktree.id, stateAlias)).json().path).toBe(filename);
    expect((await call('GET', `/api/projects/${origin.id}/file/raw?download=1&path=${encodeURIComponent(target)}`)).body).toBe('worktree version');
    const source = join(directory, 'example.ts');
    await writeFile(source, 'export function worktreeOnly() { return 1; }\nworktreeOnly();\n');
    const definition = await call('GET', `/api/projects/${origin.id}/code/definition?path=${encodeURIComponent(source)}&line=2&column=1&word=worktreeOnly`);
    expect(definition.statusCode).toBe(200);
    expect(definition.json().locations).toContainEqual(expect.objectContaining({ path: source, line: 1 }));
    const diff = await call('GET', `/api/projects/${origin.id}/git/diff?path=${encodeURIComponent(target)}&commit=abcdef1&from=${encodeURIComponent(join(projectDir, filename))}`);
    expect(diff.statusCode).toBe(403);
    expect((await read(unrelated.id, target)).statusCode).toBe(403);
    for (const denied of [join(stray, filename), join(directory, '.env'), join(directory, '.git'), join(directory, 'credential-link')]) {
      expect((await read(origin.id, denied)).statusCode, denied).toBe(403);
    }
    const write = await call('PUT', `/api/projects/${origin.id}/file`, { path: target, content: 'changed', expectedHash: preview.json().hash });
    expect(write.statusCode).toBe(403);
    expect(await readFile(target, 'utf8')).toBe('worktree version');
    const list = (dir: string) => call('GET', `/api/projects/${origin.id}/files?path=${encodeURIComponent(dir)}`);
    expect((await list(directory)).statusCode).not.toBe(200);
    await call('PATCH', '/api/settings', { allowOutsideRead: true });
    expect((await read(origin.id, directory)).json().error.code).toBe('NOT_A_FILE');
    expect((await list(directory)).json().map((entry: { name: string }) => entry.name)).toEqual(['example.ts', filename]);
    expect((await list(stray)).statusCode).toBe(403);
  });

  it('lets a bound project browse member notes and outputs read-only without opening other state', async () => {
    const { call, store, projectDir, stateDir } = await boot();
    const project = store.createProject(await realpath(projectDir), 'Bound');
    const other = store.createProject(await realpath(dirname(projectDir)), 'Unrelated');
    const created = await call('POST', '/api/team/members', { name: 'Reviewer', scope: { kind: 'project', projectIds: [project.id] } });
    expect(created.statusCode, created.body).toBe(201);
    const home = join(await realpath(stateDir), 'team', created.json().id);
    const memory = join(home, 'memory');
    const note = join(memory, 'release.md');
    await mkdir(join(home, 'files'), { recursive: true });
    await writeFile(note, '# Release');
    await writeFile(join(home, 'files', 'report.md'), 'Report');
    await symlink(join(stateDir, 'access-token'), join(memory, 'link.md'));
    const get = (resource: string, path: string, id = project.id) => call('GET', `/api/projects/${id}/${resource}?path=${encodeURIComponent(path)}`);
    const preview = await get('file', note);
    expect(preview.json()).toMatchObject({ path: note, content: '# Release' });
    expect(preview.json().editable).not.toBe(true);
    expect((await get('file/raw', join(home, 'files', 'report.md'))).body).toBe('Report');
    expect((await get('file', memory)).json().error.code).toBe('NOT_A_FILE');
    const entries = (await get('files', memory)).json();
    expect(entries).toContainEqual(expect.objectContaining({ path: note }));
    expect(entries).not.toContainEqual(expect.objectContaining({ name: 'link.md' }));
    expect((await get('file', join(memory, 'link.md'))).statusCode).toBe(403);
    expect((await get('files', home)).statusCode).toBe(403);
    expect((await get('file', note, other.id)).statusCode).toBe(403);
    expect((await call('PUT', `/api/projects/${project.id}/file`, { path: note, content: 'changed', expectedHash: preview.json().hash })).statusCode).toBe(403);
  });

  it('never serves the workbench state or credential files, even with outside reads enabled', async () => {
    const { call, projectDir, stateDir } = await boot();
    const project = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string };
    const outsideDir = await mkdtemp(join(tmpdir(), 'riffet-outside-'));
    cleanups.push(() => rm(outsideDir, { recursive: true, force: true }));
    const shot = join(outsideDir, 'shot.txt');
    await writeFile(shot, 'agent output\n');
    const read = (path: string) => call('GET', `/api/projects/${project.id}/file?path=${encodeURIComponent(path)}`);

    expect((await read(shot)).statusCode).toBe(200);
    for (const secret of [join(stateDir, 'access-token'), join(stateDir, 'cookie-secret')]) {
      const response = await read(secret);
      expect(response.statusCode, secret).toBe(403);
      expect(response.json().error.code).toBe('PATH_DENIED');
    }
    for (const name of ['.env', 'id_ed25519', 'server.pem']) {
      await writeFile(join(outsideDir, name), 'secret\n');
      expect((await read(join(outsideDir, name))).statusCode, name).toBe(403);
    }
    // A symlink outside the project cannot launder the state directory either.
    await symlink(join(stateDir, 'access-token'), join(outsideDir, 'innocent.txt'));
    expect((await read(join(outsideDir, 'innocent.txt'))).statusCode).toBe(403);

    // Rejected names and symlinks must not consume a page or expose state through directory metadata.
    const list = (path: string) => call('GET', `/api/projects/${project.id}/files?limit=1&path=${encodeURIComponent(path)}`);
    expect((await list(outsideDir)).json()).toEqual([expect.objectContaining({ path: shot, name: 'shot.txt' })]);
    expect((await list(stateDir)).statusCode).toBe(403);

    // A project's own .env stays readable, but a project above the state directory cannot reach it.
    await writeFile(join(projectDir, '.env'), 'LOCAL=1\n');
    expect((await read('.env')).statusCode).toBe(200);
    const parent = (await call('POST', '/api/projects', { cwd: dirname(stateDir) })).json() as { id: string };
    const inside = await call('GET', `/api/projects/${parent.id}/file?path=${encodeURIComponent(`${basename(stateDir)}/access-token`)}`);
    expect(inside.statusCode).toBe(403);
  });

  it('treats a request relayed by a proxy as remote when outside reads are left unset', async () => {
    const { app, call, projectDir } = await boot();
    const project = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string };
    const outsideDir = await mkdtemp(join(tmpdir(), 'riffet-outside-'));
    cleanups.push(() => rm(outsideDir, { recursive: true, force: true }));
    await writeFile(join(outsideDir, 'shot.txt'), 'agent output\n');
    const url = `/api/projects/${project.id}/file?path=${encodeURIComponent(join(outsideDir, 'shot.txt'))}`;
    expect((await call('GET', url)).statusCode).toBe(200);
    const relayed = await app.inject({ method: 'GET', url, headers: { host: '127.0.0.1:4317', 'x-forwarded-for': '100.64.0.7' } });
    expect(relayed.statusCode).not.toBe(200);
    const directory = `/api/projects/${project.id}/files?path=${encodeURIComponent(outsideDir)}`;
    expect((await app.inject({ method: 'GET', url: directory, headers: { host: '127.0.0.1:4317', 'x-forwarded-for': '100.64.0.7' } })).statusCode).not.toBe(200);
  });

  it('defaults outside reads off when the server listens beyond loopback', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-lan-'));
    const token = 'y'.repeat(32);
    const { app } = await createApp({ stateDir, host: '0.0.0.0', token, cliPath: '/nonexistent/cursor-agent' });
    cleanups.push(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: '127.0.0.1' }, payload: { token } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const settings = await app.inject({ method: 'GET', url: '/api/settings', headers: { host: '127.0.0.1', cookie } });
    expect(settings.json().allowOutsideRead).toBe(false);
  });
});

describe('browser diagnostics', () => {
  it('takes crash reports without credentials within tight limits, and jank batches only with them', async () => {
    const { app, stateDir } = await boot(undefined, '<html></html>', undefined, true);
    const headers = { host: '127.0.0.1:4317', 'content-type': 'application/reports+json' };
    const crash = { type: 'crash', url: 'http://127.0.0.1:4317/a?secret=1', body: { reason: 'unresponsive', stack: 'at loop (/assets/index-abc.js:1:2)\nat x', extra: 'dropped' } };
    const post = (payload: string) => app.inject({ method: 'POST', url: '/api/client-reports', headers, payload });
    const dir = join(stateDir, 'diagnostics', 'browser');
    const shell = await app.inject({ method: 'GET', url: '/deep/link', headers: { host: '127.0.0.1:4317' } });
    expect(shell.headers['document-policy']).toBe('include-js-call-stacks-in-crash-reports');
    expect(String(shell.headers['reporting-endpoints'])).toContain('default="/api/client-reports"');

    expect((await post('{"not":"an array"}')).statusCode).toBe(400);
    expect((await post(JSON.stringify([{ type: 'deprecation', body: {} }]))).statusCode).toBe(204);
    expect((await post(JSON.stringify([{ type: 'crash', body: { stack: 'x'.repeat(70_000) } }]))).statusCode).toBe(413);
    expect((await app.inject({ method: 'POST', url: '/api/client-reports', headers: { host: '127.0.0.1:4317', 'content-type': 'text/plain' }, payload: '[]' })).statusCode).toBe(400);
    await expect(readdir(dir)).rejects.toMatchObject({ code: 'ENOENT' });

    expect((await post(JSON.stringify([crash]))).statusCode).toBe(204);
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    const saved = JSON.parse(await readFile(join(dir, files[0]!), 'utf8'));
    expect(saved[0]).toMatchObject({ url: 'http://127.0.0.1:4317/a', reason: 'unresponsive' });
    expect(saved[0]).not.toHaveProperty('extra');
    let limited = 0;
    for (let i = 0; i < 8; i += 1) if ((await post(JSON.stringify([crash]))).statusCode === 429) limited += 1;
    expect(limited).toBeGreaterThan(0);

    expect((await app.inject({ method: 'POST', url: '/api/client-jank', headers: { host: '127.0.0.1:4317' }, payload: { entries: [] } })).statusCode).toBe(401);
  });

  it('refuses implicit or default user stateDir under Vitest', async () => {
    await expect(createApp()).rejects.toThrow(/Vitest/);
    await expect(createApp({ stateDir: join(homedir(), '.local/share/riffet') })).rejects.toThrow(/Vitest/);
  });
});

describe('app route surface after ACP removal', () => {
  it.each(['draft', 'print'])('preserves share %s error references after switching to a progress stream', async path => {
    const { app, cookie, csrf, projectDir, store } = await boot();
    const session = store.createSession({ projectId: store.createProject(projectDir, 'share-draft').id, kind: 'native' });
    const response = await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/share/${path}`,
      headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf, accept: 'application/x-ndjson' },
      payload: { appearance: { themeId: 'custom-deleted-theme', mode: 'dark', themeRevision: 'previous' } } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/x-ndjson');
    expect(JSON.parse(response.body.trim())).toMatchObject({ type: 'error', messageRef: { code: 'SHARE_THEME_CHANGED' } });
  });

  it('serves the workbench after an external link navigation without opening cross-site APIs or frames', async () => {
    const html = '<!doctype html><title>Riffet</title>';
    const { app } = await boot(undefined, html);
    const headers = {
      host: '127.0.0.1:4317', 'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-user': '?1',
    };
    const page = await app.inject({ method: 'GET', url: '/', headers });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).toBe(html);
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    for (const url of ['/api/bootstrap', '/api/auth/status']) {
      const response = await app.inject({ method: 'GET', url, headers });
      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('INVALID_ORIGIN');
    }
    const frame = await app.inject({ method: 'GET', url: '/', headers: { ...headers, 'sec-fetch-dest': 'iframe' } });
    expect(frame.statusCode).toBe(403);
    const form = await app.inject({ method: 'POST', url: '/api/auth/login', headers, payload: {} });
    expect(form.statusCode).toBe(403);
  });
});
