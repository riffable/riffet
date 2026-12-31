import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import sharp from 'sharp';
import { PROTOCOL_INFO } from '../../../packages/contracts/src/index.js';
import * as imageOcr from './previews/image-ocr.js';
import { createAppHarness } from '../../../tests/helpers/app-harness.js';

const { boot, cleanups, cleanup } = createAppHarness();
afterEach(cleanup);

describe('conversation search', () => {
  it('answers an empty query with nothing, and reports how much is still to index', async () => {
    const { call, projectDir } = await boot({ defaultBackendId: 'cursor' });
    const origin = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string };
    await call('POST', '/api/sessions', { projectId: origin.id, kind: 'native', title: 'Build failing' });

    expect((await call('GET', '/api/search/messages?q=')).json()).toEqual({ query: '', hits: [], pending: 0 });

    const found = await call('GET', '/api/search/messages?q=build');
    expect(found.statusCode).toBe(200);
    expect((found.json() as { query: string }).query).toBe('build');
    // The conversation has never been opened, so it is still missing from the index; the client
    // asks again while this is above zero.
    expect((found.json() as { pending: number }).pending).toBe(1);
  });

  it('hides quick chats before limiting for clients without the feature', async () => {
    const { app, cookie, csrf, call, projectDir, store } = await boot();
    const project = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string };
    const agent = store.createSession({ projectId: project.id, kind: 'native', title: 'Agent', backendId: 'codex' });
    const quick = store.createSession({ projectId: project.id, kind: 'native', title: 'Quick chat', backendId: 'chat' });
    store.createRun(agent.id, 'agent-run', 'needle older prompt');
    store.createRun(quick.id, 'quick-run-1', 'needle newer prompt one');
    store.createRun(quick.id, 'quick-run-2', 'needle newer prompt two');
    store.indexMessages([
      { sessionId: agent.id, messageId: 'agent-answer', kind: 'assistant', text: 'needle older answer', at: '2020-01-01T00:00:00.000Z' },
      { sessionId: quick.id, messageId: 'quick-answer-1', kind: 'assistant', text: 'needle newer answer one', at: '2026-01-01T00:00:00.000Z' },
      { sessionId: quick.id, messageId: 'quick-answer-2', kind: 'assistant', text: 'needle newer answer two', at: '2026-02-01T00:00:00.000Z' },
    ]);
    // Both the indexed and the scan query paths hide quick chats before applying the limit.
    for (const query of ['needle', 'ne']) {
      const found = await call('GET', `/api/search/messages?q=${query}&limit=2`);
      expect(found.json().hits).toHaveLength(2);
      expect(found.json().hits.map((hit: { backendId: string }) => hit.backendId)).toEqual(['codex', 'codex']);
    }
    const declared = await app.inject({
      method: 'GET', url: '/api/search/messages?q=needle&limit=2',
      headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf, 'x-riffet-features': 'quick-chat' },
    });
    expect(declared.json().hits.map((hit: { backendId: string }) => hit.backendId)).toEqual(['chat', 'chat']);
  });
});

describe('conversation search scope', () => {
  it('returns only the requested session and counts only its pending transcript', async () => {
    const { call, projectDir, store } = await boot();
    const project = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string };
    const first = store.createSession({ projectId: project.id, kind: 'native', title: 'First' });
    const second = store.createSession({ projectId: project.id, kind: 'native', title: 'Second' });
    store.createRun(first.id, 'first-search', 'build first');
    store.createRun(second.id, 'second-search', 'build second');
    const found = await call('GET', `/api/search/messages?q=build&limit=1&sessionId=${first.id}`);
    expect(found.statusCode).toBe(200);
    expect(found.json().hits.map((hit: { sessionId: string }) => hit.sessionId)).toEqual([first.id]);
    expect(found.json().pending).toBe(1);
    const missing = await call('GET', '/api/search/messages?q=build&sessionId=missing');
    expect(missing.json()).toEqual({ query: 'build', hits: [], pending: 0 });
  });
});

describe('session list push', () => {
  it('tells an open workbench which lists moved, debounced and carrying independent revisions', async () => {
    const { app, projectDir, call, store, cookie } = await boot(undefined, undefined, undefined, true);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as import('node:net').AddressInfo;
    const { request } = await import('node:http');
    let body = '';
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/api/lists/stream', headers: { host: '127.0.0.1:4317', cookie } }, resolve);
      req.on('error', reject); req.end();
    });
    cleanups.unshift(async () => { response.destroy(); });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/event-stream');
    response.setEncoding('utf8');
    response.on('data', (chunk: string) => { body += chunk; });
    const frames = () => [...body.matchAll(/event: changed\ndata: (.*)\n/g)].map(match => JSON.parse(match[1]!) as Record<string, number>);
    const current = () => ({ revision: store.listRevision, terminals: store.terminalsRevision, projects: store.projectRevision, marks: store.marksRevision, workItems: store.workItemsRevision, favorites: store.favoritesRevision });
    const { diagrams } = (await call('GET', '/api/bootstrap')).json();
    const stream = '/api/lists/stream';
    const host = '127.0.0.1:4317';
    await expect(app.injectWS(stream, { headers: { host } })).rejects.toThrow('401');
    await expect(app.injectWS(stream, { headers: { host, cookie, origin: 'https://cross-origin.example' } })).rejects.toThrow('403');
    const socketFrames: unknown[] = [];
    const socket = await app.injectWS(stream, { headers: { host, cookie, origin: `http://${host}` } }, {
      onInit: peer => peer.on('message', frame => socketFrames.push(JSON.parse(frame.toString()))),
    });
    cleanups.unshift(async () => { socket.terminate(); });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(body).toContain(': connected');
    // Where every list stands on connect, so a reconnect reads only what moved meanwhile.
    const initial = { ...current(), diagrams };
    expect(frames()).toEqual([initial]);
    expect(socketFrames).toEqual([{ event: 'changed', data: initial }]);
    const sessions = store.listRevision;
    const created = await call('POST', '/api/projects', { cwd: projectDir });
    expect(created.statusCode).toBe(200);
    await call('PATCH', `/api/projects/${created.json().id}`, { name: 'Renamed' });
    const deadline = Date.now() + 2_000;
    while (frames().length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(frames()).toHaveLength(2);
    expect(frames()[1]).toEqual(current());
    expect(socketFrames).toEqual(frames().map(data => ({ event: 'changed', data })));
    // Projects move on their own: the session list is not read again for them.
    expect(store.listRevision).toBe(sessions);
  });
});

describe('folder favorites', () => {
  it('keeps one host favorite per canonical folder, marks it in browse and stamps it when a project opens there', async () => {
    const { call, projectDir, store } = await boot();
    const root = await realpath(await mkdtemp(join(tmpdir(), 'riffet-favorites-')));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'a')); await mkdir(join(root, 'b')); await symlink(join(root, 'a'), join(root, 'link'));
    const listRevision = store.listRevision, favoritesRevision = store.favoritesRevision;
    const first = await call('POST', '/api/folder-favorites', { path: join(root, 'link'), label: '  Alpha  ' });
    expect(first.statusCode).toBe(200);
    // A favorite moves its own revision on the lists stream, not the session list's.
    expect(store.favoritesRevision).toBeGreaterThan(favoritesRevision);
    expect(store.listRevision).toBe(listRevision);
    expect(first.json()).toMatchObject({ path: join(root, 'a'), label: 'Alpha', sort: 0, exists: true });
    expect(first.json().projectId).toBeUndefined();
    const again = (await call('POST', '/api/folder-favorites', { path: `${root}/a/` })).json();
    expect(again).toEqual(first.json());
    const second = (await call('POST', '/api/folder-favorites', { path: join(root, 'b') })).json();
    expect(second.sort).toBe(1);
    const browse = (await call('POST', '/api/browse', { path: root })).json();
    expect(Object.fromEntries(browse.entries.map((entry: { name: string; favoriteId?: string }) => [entry.name, entry.favoriteId]))).toEqual({ a: first.json().id, b: second.id, link: first.json().id });
    expect((await call('POST', '/api/browse', { path: join(root, 'b') })).json().favoriteId).toBe(second.id);
    expect((await call('PUT', '/api/folder-favorites/order', { ids: [second.id] })).statusCode).toBe(400);
    expect((await call('PUT', '/api/folder-favorites/order', { ids: [second.id, second.id] })).statusCode).toBe(400);
    const ordered = (await call('PUT', '/api/folder-favorites/order', { ids: [second.id, first.json().id] })).json();
    expect(ordered.favorites.map((item: { id: string }) => item.id)).toEqual([second.id, first.json().id]);
    expect((await call('POST', '/api/projects', { cwd: join(root, 'b') })).statusCode).toBe(200);
    const [stamped] = (await call('GET', '/api/folder-favorites')).json().favorites;
    expect(stamped).toMatchObject({ id: second.id, lastUsedAt: expect.any(String) });
    expect((await call('GET', `/api/folder-favorites?projectId=${encodeURIComponent((await call('POST', '/api/projects', { cwd: projectDir })).json().id)}`)).json()).toEqual({ favorites: [] });
  });

  it('keeps project favorites inside the project and drops them with it', async () => {
    const { call, projectDir, stateDir, store } = await boot();
    await mkdir(join(projectDir, 'src', 'lib'), { recursive: true });
    await symlink(stateDir, join(projectDir, 'outside'));
    await symlink(join(projectDir, 'src'), join(projectDir, 'inside'));
    const project = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string };
    for (const path of ['../x', 'src/../../x', '/etc', 'outside', '.', 'index.html']) {
      expect((await call('POST', '/api/folder-favorites', { path, projectId: project.id })).statusCode).toBe(400);
    }
    const created = (await call('POST', '/api/folder-favorites', { path: 'src/lib/', projectId: project.id })).json();
    expect(created).toMatchObject({ path: 'src/lib', projectId: project.id, exists: true });
    const viaLink = (await call('POST', '/api/folder-favorites', { path: 'inside', projectId: project.id })).json();
    expect(viaLink.path).toBe('src');
    expect((await call('GET', '/api/folder-favorites')).json()).toEqual({ favorites: [] });
    expect((await call('GET', `/api/folder-favorites?projectId=${project.id}`)).json().favorites.map((item: { path: string }) => item.path)).toEqual(['src/lib', 'src']);
    expect((await call('DELETE', `/api/projects/${project.id}`)).json()).toEqual({ ok: true });
    expect(store.listFolderFavorites(project.id)).toEqual([]);
    expect((await call('PATCH', `/api/folder-favorites/${created.id}`, { used: true })).statusCode).toBe(404);
    expect((await call('GET', `/api/folder-favorites?projectId=${project.id}`)).statusCode).toBe(404);
  });

  it('marks session message notices read in bulk while leaving active waiting notices intact', async () => {
    const { call, notices, projectDir } = await boot();
    const project = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string };
    const session = (await call('POST', '/api/sessions', { projectId: project.id, kind: 'native', backendId: 'claude' })).json() as { id: string };
    notices.add({ sessionId: session.id, body: 'First note', source: 'agent' });
    notices.add({ sessionId: session.id, body: 'Second note', source: 'wakeup' });
    notices.upsert(`call-waiting:${session.id}`, { sessionId: session.id, body: 'Codex 在等你确认', source: 'agent', kind: 'waiting' });

    const res = await call('POST', '/api/inbox/notices/read-session', { sessionId: session.id });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ count: 2 });

    const listed = (await call('GET', '/api/inbox/notices')).json() as { notices: Array<{ body: string; kind?: string; readAt?: string }> };
    expect(listed.notices.filter(n => n.kind !== 'waiting').every(n => Boolean(n.readAt))).toBe(true);
    expect(listed.notices.find(n => n.kind === 'waiting')?.readAt).toBeUndefined();
  });
});

describe('app route surface after ACP removal', () => {
  it('serves the isolated Mermaid renderer without credentials and revalidates its compressed document', async () => {
    const { app } = await boot();
    const page = await app.inject({ method: 'GET', url: '/mermaid', headers: { host: '127.0.0.1:4317', 'accept-encoding': 'gzip' } });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.headers['content-encoding']).toBe('gzip');
    expect(page.headers.vary).toBe('Accept-Encoding');
    const csp = String(page.headers['content-security-policy']);
    expect(csp).toContain("sandbox allow-scripts; default-src 'none'");
    expect(csp).not.toContain('allow-same-origin');
    const html = gunzipSync(page.rawPayload).toString('utf8');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]!);
    expect(scripts.length).toBeGreaterThan(0);
    const scriptPolicy = csp.split(';').find((directive) => directive.trim().startsWith('script-src'))!;
    expect(scriptPolicy).not.toMatch(/unsafe-inline|unsafe-eval|https?:/);
    for (const script of scripts) expect(scriptPolicy).toContain(`'sha256-${createHash('sha256').update(script).digest('base64')}'`);
    const cached = await app.inject({ method: 'GET', url: '/mermaid', headers: { host: '127.0.0.1:4317', 'accept-encoding': 'gzip', 'if-none-match': String(page.headers.etag) } });
    expect(cached.statusCode).toBe(304);
    expect(cached.rawPayload.length).toBe(0);
  }, 45_000);

  it('stores and downloads archives, documents and unknown binary attachments without changing their bytes or names', async () => {
    const { projectDir, call } = await boot();
    const project = (await call('POST', '/api/projects', { cwd: projectDir, name: 'attachments' })).json();
    const session = (await call('POST', '/api/sessions', { projectId: project.id, kind: 'native' })).json();
    const data = Buffer.from('UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==', 'base64');
    const attachments = [];
    for (const [name, mimeType] of [
      ['项目 资料.zip', 'application/zip'],
      ['report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['data.csv', 'text/csv'],
      ['unknown.custom', 'application/octet-stream'],
    ]) {
      const uploaded = await call('POST', `/api/projects/${project.id}/attachments`, { name, mimeType, dataBase64: data.toString('base64') });
      expect(uploaded.statusCode).toBe(200);
      const attachment = uploaded.json();
      attachments.push({ id: attachment.id });
      const metadata = await call('GET', `/api/attachments/${attachment.id}/metadata`);
      expect(metadata.json()).toMatchObject({ name, mimeType, size: data.length });
      const downloaded = await call('GET', `/api/attachments/${attachment.id}`);
      expect(downloaded.statusCode).toBe(200);
      expect(downloaded.rawPayload).toEqual(data);
      expect(downloaded.headers['content-type']).toBe(mimeType);
      expect(downloaded.headers['content-length']).toBe(String(data.length));
      expect(downloaded.headers['content-disposition']).toBe(`attachment; filename*=UTF-8''${encodeURIComponent(name!)}`);
      expect(downloaded.headers['cache-control']).toBe('private, max-age=31536000, immutable');
      expect(downloaded.headers['x-content-type-options']).toBe('nosniff');
    }
    // Multi-megabyte media used to overflow the base64 validation and fail with a 500.
    const video = randomBytes(4 * 1024 * 1024);
    const uploaded = await call('POST', `/api/projects/${project.id}/attachments`, { name: 'clip.mp4', mimeType: 'video/mp4', dataBase64: video.toString('base64') });
    expect(uploaded.json()).toMatchObject({ mimeType: 'video/mp4', size: video.length });
    expect((await call('POST', `/api/projects/${project.id}/attachments`, { name: 'bad.bin', mimeType: 'application/octet-stream', dataBase64: 'AA=A' })).statusCode).toBe(400);
    const sent = await call('POST', `/api/sessions/${session.id}/native/send`, { commandId: 'generic-files', text: 'Inspect these files', attachments });
    expect(sent.statusCode).toBe(202);
    expect(sent.json().native.input.attachmentIds).toEqual(attachments.map(attachment => attachment.id));
  });

  it('streams a previewed media file by range through an address scoped to that file', async () => {
    const { app, cookie, projectDir, call } = await boot(undefined, undefined, undefined, true);
    const project = (await call('POST', '/api/projects', { cwd: projectDir })).json();
    await writeFile(join(projectDir, 'clip.mp4'), Buffer.from('0123456789'));
    await writeFile(join(projectDir, 'notes.txt'), 'neighbour');
    const preview = await call('GET', `/api/projects/${project.id}/file/raw?path=clip.mp4&render=preview`);
    expect(preview.statusCode).toBe(200);
    const src = /<video[^>]* src="([^"]+)"/.exec(preview.body)?.[1];
    expect(src).toMatch(/^\.\.\/\.\.\/\.\.\/file-sites\/[^/]+\/clip\.mp4$/);
    const media = new URL(src!.replaceAll('&amp;', '&'), `http://127.0.0.1:4317/api/projects/${project.id}/file/raw`).pathname;
    const fromPage = (url: string, range?: string) => app.inject({ method: 'GET', url, headers: { host: '127.0.0.1:4317', 'sec-fetch-site': 'cross-site', ...(range ? { range } : {}) } });
    const part = await fromPage(media, 'bytes=2-5');
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe('bytes 2-5/10');
    expect(part.body).toBe('2345');
    expect((await fromPage(media, 'bytes=-3')).body).toBe('789');
    expect((await fromPage(media, 'bytes=20-')).statusCode).toBe(416);
    expect((await fromPage(media)).body).toBe('0123456789');
    // The address names one file; the folder it sits in stays closed.
    expect((await fromPage(media.replace(/clip\.mp4$/, 'notes.txt'))).statusCode).toBe(404);
    const raw = await app.inject({ method: 'GET', url: `/api/projects/${project.id}/file/raw?path=clip.mp4`, headers: { host: '127.0.0.1:4317', cookie, range: 'bytes=0-0' } });
    expect(raw.statusCode).toBe(206);
  });

  it('serves a previewed page its own folder, reached from its opaque origin, until the session ends', async () => {
    const { app, projectDir, call } = await boot(undefined, undefined, undefined, true);
    const project = (await call('POST', '/api/projects', { cwd: projectDir })).json();
    await mkdir(join(projectDir, 'site', '.git'), { recursive: true });
    await writeFile(join(projectDir, 'site', 'index.html'), '<!doctype html><html><head><link rel="stylesheet" href="app.css"></head><body><a href="next.html">next</a></body></html>');
    await writeFile(join(projectDir, 'site', 'app.css'), 'body{color:red}');
    await writeFile(join(projectDir, 'site', '.env'), 'SECRET=1');
    await writeFile(join(projectDir, 'site', '.git', 'config'), '[core]');
    await writeFile(join(projectDir, 'site', 'deploy.pem'), 'key');
    await writeFile(join(projectDir, 'outside.txt'), 'project root');
    const minted = await call('GET', `/api/projects/${project.id}/file/raw?path=site%2Findex.html&render=site`);
    expect(minted.statusCode).toBe(302);
    const page = new URL(String(minted.headers.location), `http://127.0.0.1:4317/api/projects/${project.id}/file/raw`).pathname;
    expect(page).toMatch(/^\/api\/file-sites\/[^/]+\/index\.html$/);
    const site = page.slice(0, -'index.html'.length);
    // The page's own requests: no cookie, cross-site, and `Origin: null` for fetches.
    const fromPage = (url: string) => app.inject({ method: 'GET', url, headers: { host: '127.0.0.1:4317', origin: 'null', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' } });
    const html = await fromPage(page);
    expect(html.statusCode, html.body).toBe(200);
    expect(String(html.headers['content-security-policy'])).toMatch(/^sandbox allow-scripts/);
    expect(String(html.headers['content-security-policy'])).not.toContain('allow-same-origin');
    expect(html.body).toMatch(/^<!doctype html><html><head><script>.*riffet-file-site/);
    const css = await fromPage(`${site}app.css`);
    expect(css.statusCode).toBe(200);
    expect(css.headers['content-type']).toContain('text/css');
    expect(css.headers['access-control-allow-origin']).toBe('*');
    expect((await app.inject({ method: 'GET', url: `${site}app.css`, headers: { host: '127.0.0.1:4317', 'if-none-match': String(css.headers.etag) } })).statusCode).toBe(304);
    // A link followed inside the frame gets a page that reports its status to the panel.
    const missing = await app.inject({ method: 'GET', url: `${site}gone.html`, headers: { host: '127.0.0.1:4317', 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate' } });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers['content-type']).toContain('text/html');
    expect(missing.body).toContain('status:404');
    for (const refused of ['.env', '.git/config', 'deploy.pem', '..%2Foutside.txt', '%2E%2E/outside.txt']) expect((await fromPage(`${site}${refused}`)).statusCode, refused).toBeGreaterThanOrEqual(400);
    const tampered = page.replace(/\/api\/file-sites\/([^/]+)\./, (_, payload: string) => `/api/file-sites/${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), r: projectDir })).toString('base64url')}.`);
    expect((await fromPage(tampered.replace('index.html', 'outside.txt'))).statusCode).toBe(401);
    // Other API routes still refuse the page's cross-site, cookie-less requests.
    expect((await fromPage(`/api/projects/${project.id}/file/raw?path=outside.txt`)).statusCode).toBe(403);
    expect((await call('GET', `/api/projects/${project.id}/file/raw?path=site%2Fapp.css&render=site`)).statusCode).toBe(415);
    // Reopening another page keeps the site rooted at the folder first opened.
    await mkdir(join(projectDir, 'site', 'sub'));
    await writeFile(join(projectDir, 'site', 'sub', 'a.html'), '<a href="../index.html">up</a>');
    const reopened = await call('GET', `/api/projects/${project.id}/file/raw?path=site%2Findex.html&render=site&page=sub%2Fa.html`);
    const reopenedPage = new URL(String(reopened.headers.location), `http://127.0.0.1:4317/api/projects/${project.id}/file/raw`).pathname;
    expect(reopenedPage).toMatch(/\/sub\/a\.html$/);
    expect((await fromPage(reopenedPage.replace(/sub\/a\.html$/, 'app.css'))).statusCode).toBe(200);
    expect((await call('GET', `/api/projects/${project.id}/file/raw?path=site%2Findex.html&render=site&page=..%2Foutside.txt`)).statusCode).toBe(400);
    // Outside the project only the single file opens, as the single-file read there allows.
    const elsewhere = await mkdtemp(join(tmpdir(), 'riffet-elsewhere-'));
    await writeFile(join(elsewhere, 'page.html'), '<p>outside</p>');
    await writeFile(join(elsewhere, 'neighbour.txt'), 'private');
    const outsideMint = await call('GET', `/api/projects/${project.id}/file/raw?path=${encodeURIComponent(join(elsewhere, 'page.html'))}&render=site`);
    const outsidePage = new URL(String(outsideMint.headers.location), `http://127.0.0.1:4317/api/projects/${project.id}/file/raw`).pathname;
    expect((await fromPage(outsidePage)).statusCode).toBe(200);
    expect((await fromPage(outsidePage.replace(/page\.html$/, 'neighbour.txt'))).statusCode).toBe(404);
    await rm(elsewhere, { recursive: true, force: true });
    await call('POST', '/api/auth/logout');
    expect((await fromPage(page)).statusCode).toBe(401);
    const expired = await app.inject({ method: 'GET', url: page, headers: { host: '127.0.0.1:4317', 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate' } });
    expect(expired.statusCode).toBe(401);
    expect(expired.body).toContain('status:401');
  });

  it('offers original PDF and unsupported file bytes through the project download route', async () => {
    const { projectDir, call } = await boot();
    const project = (await call('POST', '/api/projects', { cwd: projectDir })).json();
    const pdf = Buffer.from('%PDF-1.7\n%%EOF');
    const gltf = Buffer.from('{"asset":{"version":"2.0"}}');
    await writeFile(join(projectDir, 'report.pdf'), pdf);
    await writeFile(join(projectDir, 'model.gltf'), gltf);
    const base = `/api/projects/${project.id}/file`;

    const pdfMeta = await call('GET', `${base}?path=report.pdf`);
    expect(pdfMeta.json()).toMatchObject({ binary: true, render: { kind: 'pdf' } });
    const raw = await call('GET', `${base}/raw?path=report.pdf`);
    expect(raw.headers['content-type']).toBe('application/pdf');
    expect(raw.rawPayload).toEqual(pdf);
    expect((await call('GET', `${base}/raw?path=report.pdf&render=preview`)).statusCode).toBe(415);

    const modelMeta = await call('GET', `${base}?path=model.gltf`);
    expect(modelMeta.json()).toMatchObject({ binary: true, content: '' });
    expect(modelMeta.json().render).toBeUndefined();
    expect((await call('GET', `${base}/raw?path=model.gltf&render=preview`)).statusCode).toBe(415);
    const download = await call('GET', `${base}/raw?path=model.gltf`);
    expect(download.headers['content-disposition']).toMatch(/^attachment/);
    expect(download.rawPayload).toEqual(gltf);
  });

  it('keeps generated previews scoped and isolated while original downloads retain their bytes', async () => {
    const { projectDir, stateDir, call } = await boot();
    const project = (await call('POST', '/api/projects', { cwd: projectDir })).json();
    const data = Buffer.from('name,value\r\n"<script>parent.fetch(1)</script>",42\r\n"with, comma","two\r\nlines with ""quotes"""\r\n');
    await writeFile(join(projectDir, 'data.csv'), data);
    await writeFile(join(projectDir, 'utf16.md'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('# 中文', 'utf16le')]));
    const metadata = await call('GET', `/api/projects/${project.id}/file?path=utf16.md`);
    expect(metadata.json()).toMatchObject({ binary: false, content: '# 中文', render: { kind: 'markdown' } });
    await writeFile(join(projectDir, 'rule.mdc'), '---\ndescription: Rule note\nalwaysApply: true\n---\n\n# Rule Title\n');
    const mdcMeta = await call('GET', `/api/projects/${project.id}/file?path=rule.mdc`);
    expect(mdcMeta.json()).toMatchObject({ binary: false, render: { kind: 'markdown' } });
    const mdcRendered = await call('GET', `/api/projects/${project.id}/file/raw?path=rule.mdc&render=preview`);
    expect(mdcRendered.statusCode, mdcRendered.body).toBe(200);
    expect(mdcRendered.body).toContain('Rule note');
    expect(mdcRendered.body).toContain('<h1>Rule Title</h1>');
    expect(mdcRendered.body).not.toContain('<h2>description:');
    const rendered = await call('GET', `/api/projects/${project.id}/file/raw?path=data.csv&render=preview&scheme=dark&color=%23ededed`);
    expect(rendered.statusCode).toBe(200);
    expect(rendered.headers['content-type']).toContain('text/html');
    expect(rendered.headers['cache-control']).toBe('no-store');
    const csp = String(rendered.headers['content-security-policy']);
    expect(csp).toContain("sandbox allow-scripts; default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).not.toContain('allow-same-origin');
    expect(rendered.body).toContain('&lt;script&gt;parent.fetch(1)&lt;/script&gt;');
    expect(rendered.body).not.toContain('<script>parent.fetch(1)</script>');
    expect(rendered.body).toContain('<td>with, comma</td><td>two\r\nlines with &quot;quotes&quot;</td>');
    await writeFile(join(projectDir, 'data.tsv'), 'first\t"second\tfield"\t\n');
    const tsv = await call('GET', `/api/projects/${project.id}/file/raw?path=data.tsv&render=preview`);
    expect(tsv.body).toContain('<td>first</td><td>second\tfield</td><td></td>');
    expect((await call('GET', `/api/projects/${project.id}/file/raw?path=data.csv&download=1&render=preview`)).rawPayload).toEqual(data);
    const denied = await call('GET', `/api/projects/${project.id}/file/raw?path=${encodeURIComponent(join(stateDir, 'access-token'))}&render=preview`);
    expect(denied.statusCode).toBe(403);
    const attachment = (await call('POST', `/api/projects/${project.id}/attachments`, { name: 'data.csv', mimeType: 'text/csv', dataBase64: data.toString('base64') })).json();
    expect((await call('GET', `/api/attachments/${attachment.id}?render=preview`)).headers['content-type']).toContain('text/html');
    expect((await call('GET', `/api/attachments/${attachment.id}`)).rawPayload).toEqual(data);
    await mkdir(join(projectDir, 'docs'));
    const light = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>light-only</text></svg>');
    const dark = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>dark-only</text></svg>');
    await writeFile(join(projectDir, 'docs', 'light.svg'), light);
    await writeFile(join(projectDir, 'docs', 'dark.svg'), dark);
    await writeFile(join(projectDir, 'docs', 'README.md'), `<picture><source media="(prefers-color-scheme: dark)" srcset="dark.svg"><source media="(prefers-color-scheme: light)" srcset="light.svg"><img src="light.svg" alt="Logo" width="100%"></picture>\n\n![denied](${join(stateDir, 'access-token')})\n\n<script>parent.fetch('/api/auth/status')</script><iframe src="/api/auth/status"></iframe>`);
    for (const [scheme, selected, excluded] of [['dark', dark, light], ['light', light, dark]] as const) {
      const page = await call('GET', `/api/projects/${project.id}/file/raw?path=docs%2FREADME.md&render=preview&scheme=${scheme}`);
      expect(page.statusCode, page.body).toBe(200);
      expect(page.body).toContain(`data:image/svg+xml;base64,${selected.toString('base64')}`);
      expect(page.body).not.toContain(excluded.toString('base64'));
      expect(page.body).not.toContain('<picture');
      expect(page.body).not.toContain('srcSet=');
      expect(page.body).not.toContain('docs/dark.svg');
      expect(page.body).not.toContain(join(stateDir, 'access-token'));
      expect(page.body).not.toContain('parent.fetch');
      expect(page.body).not.toContain('<iframe');
      expect(page.body).toContain('alt="denied"');
    }
    const imageAttachment = (await call('POST', `/api/projects/${project.id}/attachments`, { name: 'dark.svg', mimeType: 'image/svg+xml', dataBase64: dark.toString('base64') })).json();
    const markdownAttachment = (await call('POST', `/api/projects/${project.id}/attachments`, { name: 'note.md', mimeType: 'text/markdown', dataBase64: Buffer.from(`![attached](attachment:${imageAttachment.id}) ![unscoped](light.svg)`).toString('base64') })).json();
    const attachedPreview = await call('GET', `/api/attachments/${markdownAttachment.id}?render=preview`);
    expect(attachedPreview.statusCode, attachedPreview.body).toBe(200);
    expect(attachedPreview.body).toContain(`data:image/svg+xml;base64,${dark.toString('base64')}`);
    expect(attachedPreview.body).not.toContain('light.svg');
    const { DatabaseSync } = await import('node:sqlite');
    const databasePath = join(projectDir, 'readonly.db');
    const database = new DatabaseSync(databasePath);
    database.exec('CREATE TABLE records (value TEXT); INSERT INTO records VALUES (\'saved value\'); CREATE VIEW hidden_view AS SELECT * FROM records;');
    database.close();
    const original = await readFile(databasePath);
    const databasePreview = await call('GET', `/api/projects/${project.id}/file/raw?path=readonly.db&render=preview`);
    expect(databasePreview.statusCode).toBe(200);
    expect(databasePreview.body).toContain('saved value');
    expect(databasePreview.body).not.toContain('hidden_view');
    expect(await readFile(databasePath)).toEqual(original);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>parent.fetch(1)</script></svg>';
    await writeFile(join(projectDir, 'vector.svg'), svg);
    const vector = await call('GET', `/api/projects/${project.id}/file/image?path=vector.svg`);
    expect(vector.statusCode).toBe(200);
    expect(vector.headers['content-type']).toContain('image/svg+xml');
    expect(vector.headers['content-security-policy']).toContain("sandbox; default-src 'none'");
    expect(vector.headers['content-security-policy']).not.toContain('allow-scripts');
  });

  it('caps project, attachment and tool snapshot display images while keeping original bytes for OCR', async () => {
    const { call, store, projectDir, nativeBackends } = await boot();
    const project = store.createProject(projectDir, 'Display images');
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });
    const original = await sharp({ create: { width: 240, height: 120, channels: 3, background: '#ff0000' } }).png().toBuffer();
    await writeFile(join(projectDir, 'picture.png'), original);
    const uploaded = await call('POST', `/api/projects/${project.id}/attachments`, { name: 'picture.png', mimeType: 'image/png', dataBase64: original.toString('base64') });
    expect(uploaded.statusCode).toBe(200);
    const file = `/api/projects/${project.id}/file`;
    const attachment = `/api/attachments/${uploaded.json().id}`;
    const media = `/api/sessions/${session.id}/media`;
    const snapshot = vi.spyOn(nativeBackends, 'readToolImage').mockResolvedValue(original);
    const recognize = vi.spyOn(imageOcr, 'recognizeImage').mockResolvedValue({ width: 240, height: 120, lines: [], engine: 'vision' });
    try {
      for (const [url, ocr, body] of [
        [`${file}/image?path=picture.png`, `${file}/ocr`, { path: 'picture.png' }],
        [attachment, `${attachment}/ocr`, undefined],
        [`${media}?snapshot=tool-image`, `${media}/ocr`, { snapshot: 'tool-image' }],
      ] as const) {
        for (const edge of [undefined, '1e2', '300']) {
          const query = edge === undefined ? url : `${url}${url.includes('?') ? '&' : '?'}maxEdge=${edge}`;
          expect((await call('GET', query)).rawPayload).toEqual(original);
        }
        const thumbnail = await call('GET', `${url}${url.includes('?') ? '&' : '?'}maxEdge=32`);
        expect(thumbnail.statusCode).toBe(200);
        expect(thumbnail.headers['content-type']).toBe('image/png');
        expect(Number(thumbnail.headers['content-length'])).toBe(thumbnail.rawPayload.length);
        expect(await sharp(thumbnail.rawPayload).metadata()).toMatchObject({ width: 32, height: 16 });
        expect((await call('POST', ocr, body)).statusCode).toBe(200);
      }
      expect(recognize.mock.calls.map(([data]) => data)).toEqual([original, original, original]);

      const frame = await sharp({ create: { width: 240, height: 120, channels: 3, background: '#0000ff' } }).png().toBuffer();
      const animated = await sharp([original, frame], { join: { animated: true } }).gif({ delay: [20, 20] }).toBuffer();
      const vector = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120"></svg>');
      for (const [name, bytes] of [
        ['animated.gif', animated],
        ['broken.png', original.subarray(0, 33)],
        ['vector.svg', vector],
      ] as const) {
        await writeFile(join(projectDir, name), bytes);
        const response = await call('GET', `${file}/image?path=${name}&maxEdge=32`);
        expect(response.statusCode).toBe(200);
        expect(response.rawPayload).toEqual(bytes);
      }
      const mislabeled = await call('POST', '/api/attachments', { name: 'vector.png', mimeType: 'image/png', dataBase64: vector.toString('base64') });
      expect(mislabeled.statusCode).toBe(200);
      const mislabeledResponse = await call('GET', `/api/attachments/${mislabeled.json().id}?maxEdge=32`);
      expect(mislabeledResponse.rawPayload).toEqual(vector);
      expect(mislabeledResponse.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    } finally {
      recognize.mockRestore();
      snapshot.mockRestore();
    }
  });

  it('keeps OCR inside the image readers’ permissions and rejects invalid draft input', async () => {
    const { call, store, projectDir, stateDir } = await boot({ allowOutsideRead: false });
    const project = store.createProject(projectDir, 'OCR');
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>Example</text></svg>';
    const dataBase64 = Buffer.from(svg).toString('base64');
    const projectOcr = `/api/projects/${project.id}/file/ocr`;
    await writeFile(join(projectDir, 'inside.svg'), svg);
    expect((await call('POST', projectOcr, { path: 'inside.svg' })).statusCode).toBe(415);
    const outside = join(stateDir, 'outside.svg');
    await writeFile(outside, svg);
    const denied = await call('GET', `/api/projects/${project.id}/file/image?path=${encodeURIComponent(outside)}`);
    expect(denied.statusCode).toBe(403);
    expect((await call('POST', projectOcr, { path: outside })).json()).toEqual(denied.json());

    const mediaOcr = `/api/sessions/${session.id}/media/ocr`;
    expect((await call('POST', mediaOcr, { path: 'inside.svg' })).statusCode).toBe(404);
    expect((await call('POST', mediaOcr, { path: 'inside.svg', snapshot: 'tool-image' })).statusCode).toBe(404);

    const attachment = await call('POST', '/api/attachments', { name: 'picture.svg', mimeType: 'image/svg+xml', dataBase64 });
    expect(attachment.statusCode).toBe(200);
    expect((await call('POST', `/api/attachments/${attachment.json().id}/ocr`)).statusCode).toBe(415);
    expect((await call('POST', '/api/ocr/image', { mimeType: 'image/svg+xml', dataBase64 })).statusCode).toBe(415);
    if ((await call('GET', '/api/ocr/capabilities')).json().available) {
      expect((await call('POST', '/api/ocr/image', { mimeType: 'image/png', dataBase64 })).statusCode).toBe(415);
    }
    expect((await call('POST', '/api/ocr/image', { mimeType: 'image/png', dataBase64: 'AA=A' })).statusCode).toBe(400);
  });

  it('cancels in-progress OCR when the HTTP client leaves', async () => {
    const { app, cookie, csrf } = await boot();
    let signalReady!: (signal: AbortSignal) => void;
    let observedAbort!: () => void;
    const entered = new Promise<AbortSignal>(resolve => { signalReady = resolve; });
    const cancelled = new Promise<void>(resolve => { observedAbort = resolve; });
    const engine = vi.spyOn(imageOcr, 'recognizeImage').mockImplementation((_data, _mimeType, signal) => {
      signalReady(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          observedAbort();
          reject(signal.reason);
        }, { once: true });
      });
    });
    const controller = new AbortController();
    try {
      const base = await app.listen({ host: '127.0.0.1', port: 0 });
      const pending = fetch(`${base}/api/ocr/image`, {
        method: 'POST',
        headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
        body: JSON.stringify({ mimeType: 'image/png', dataBase64: 'AAAA' }),
        signal: controller.signal,
      }).catch(() => undefined);
      const signal = await Promise.race([entered, pending.then(() => undefined)]);
      expect(signal?.aborted).toBe(false);
      controller.abort();
      await pending;
      await cancelled;
      expect(signal?.aborted).toBe(true);
    } finally {
      controller.abort();
      engine.mockRestore();
    }
  });

  it('ranks pins: new pins go first, pin-order persists and repeats as a no-op, unpinned ids are rejected', async () => {
    const { projectDir, call, store } = await boot();
    const projectId = ((await call('POST', '/api/projects', { cwd: projectDir, name: 'pins' })).json() as { id: string }).id;
    const ids: string[] = [];
    for (const title of ['A', 'B', 'C', 'D']) ids.push(((await call('POST', '/api/sessions', { projectId, kind: 'native', title })).json() as { id: string }).id);
    const [a, b, c, d] = ids as [string, string, string, string];
    const pin = async (id: string, pinned = true) => (await call('PATCH', `/api/sessions/${id}`, { pinned })).json() as { pinRank?: number };
    // No ranked pin yet: the first pins stay unranked.
    expect((await pin(a)).pinRank).toBeUndefined();
    expect((await pin(b)).pinRank).toBeUndefined();

    const ordered = await call('PUT', '/api/sessions/pin-order', { sessionIds: [a, b] });
    expect(ordered.statusCode).toBe(200);
    expect((ordered.json() as { sessions: { id: string; pinRank?: number }[] }).sessions.map(s => [s.id, s.pinRank])).toEqual([[a, 0], [b, 1]]);
    expect((await pin(c)).pinRank).toBe(-1);
    expect(store.getSession(c).pinRank).toBe(-1);

    const sequences = () => ids.map(id => store.getEvents(id, 0).length);
    const before = sequences();
    const again = await call('PUT', '/api/sessions/pin-order', { sessionIds: [a, b] });
    expect((again.json() as { sessions: { id: string }[] }).sessions.map(s => s.id)).toEqual([c, a, b]);
    expect(sequences()).toEqual(before);

    const reversed = await call('PUT', '/api/sessions/pin-order', { sessionIds: [b, a] });
    expect((reversed.json() as { sessions: { id: string; pinRank?: number }[] }).sessions.map(s => [s.id, s.pinRank])).toEqual([[c, -1], [b, 0], [a, 1]]);

    for (const sessionIds of [[d], [a, a], ['missing']]) {
      const rejected = await call('PUT', '/api/sessions/pin-order', { sessionIds });
      expect(rejected.statusCode).toBe(400);
      expect((rejected.json() as { error: { code: string } }).error.code).toBe('INVALID_PIN_ORDER');
    }
    expect(store.getSession(a).pinRank).toBe(1);

    expect((await pin(a, false)).pinRank).toBeUndefined();
    expect(store.getSession(a).pinnedAt).toBeUndefined();

    const listed = await call('PATCH', `/api/sessions/${a}`, { listed: true });
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as { listed?: boolean }).listed).toBe(true);
    expect(store.getSession(a).listed).toBe(true);
    const unlisted = await call('PATCH', `/api/sessions/${a}`, { listed: false });
    expect(unlisted.statusCode).toBe(200);
    expect('listed' in (unlisted.json() as Record<string, unknown>)).toBe(false);
    expect(store.getSession(a).listed).toBeUndefined();
    const badListed = await call('PATCH', `/api/sessions/${a}`, { listed: 'yes' });
    expect(badListed.statusCode).toBe(400);
    expect((badListed.json() as { error: { code: string } }).error.code).toBe('INVALID_LISTED');
  });

  it('advertises protocol v3 and answers an unchanged session or terminal list with 304', async () => {
    const { projectDir, call, app, cookie, store } = await boot();
    expect((await call('GET', '/health')).json().protocol).toEqual(PROTOCOL_INFO);
    expect(Array.isArray((await call('GET', '/api/integrations')).json().integrations)).toBe(true);
    const projectId = ((await call('POST', '/api/projects', { cwd: projectDir, name: 'etag' })).json() as { id: string }).id;
    await call('POST', '/api/sessions', { projectId, kind: 'native', title: 'First' });
    for (const url of ['/api/sessions', '/api/terminals', '/api/projects']) {
      const first = await call('GET', url);
      const etag = String(first.headers.etag);
      expect(etag).toMatch(/^W\/"\d+"$/);
      expect(first.headers['cache-control']).toBe('no-cache');
      expect(String(first.headers.vary).toLowerCase()).toContain('x-riffet-features');
      const unchanged = await app.inject({ method: 'GET', url, headers: { host: '127.0.0.1:4317', cookie, 'if-none-match': etag } });
      expect(unchanged.statusCode).toBe(304);
      expect(unchanged.body).toBe('');
      expect(String(unchanged.headers.vary).toLowerCase()).toContain('x-riffet-features');
    }
    const etag = String((await call('GET', '/api/sessions')).headers.etag);
    await call('POST', '/api/sessions', { projectId, kind: 'native', title: 'Second' });
    expect(String((await call('GET', '/api/sessions')).headers.etag)).not.toBe(etag);
    for (let index=0;index<3;index++) store.createSession({projectId,kind:'native',title:`Compression ${index} ${'x'.repeat(150)}`});
    const compressed = await app.inject({ method: 'GET', url: '/api/sessions', headers: { host: '127.0.0.1:4317', cookie, 'accept-encoding': 'gzip' } });
    expect(compressed.headers['content-encoding']).toBe('gzip');
    expect(String(compressed.headers.vary).toLowerCase().split(',').map(value=>value.trim())).toEqual(expect.arrayContaining(['x-riffet-features','accept-encoding']));
  });

  it('keeps background plugin submissions out of session lists and preserves direct access and re-listing', async () => {
    const { projectDir, call, store, dispatch } = await boot();
    vi.spyOn(dispatch, 'kick').mockImplementation(() => undefined);
    const projectId = store.createProject(projectDir, 'Background').id;
    const origin = { kind: 'plugin', pluginId: 'test.batch' } as const;
    const normal = store.createSession({ projectId, kind: 'native', origin });
    const { session } = store.createNativeSubmission('background', { projectId, backendId: 'codex', origin, listed: false },
      'batch-turn', { text: 'Test', attachmentIds: [], context: [] });
    const visible = expect.objectContaining({ id: normal.id });
    expect((await call('GET', '/api/bootstrap')).json().sessions).toEqual([visible]);
    expect((await call('GET', '/api/sessions')).json()).toEqual([visible]);
    expect((await call('GET', '/api/sessions/background/runs?commandId=batch-turn')).json()).toHaveLength(1);
    const revision = store.listRevision;
    await call('PATCH', '/api/sessions/background', { listed: true });
    await call('PATCH', `/api/sessions/${normal.id}`, { listed: false });
    expect((await call('GET', `/api/sessions?since=${revision}`)).json()).toMatchObject({
      sessions: [{ id: session.id, listed: true }], removed: [normal.id],
    });
    expect(store.getSession(normal.id).archivedAt).toBeUndefined();
  });

  it('lists active terminals and keeps exited terminal records readable by id', async () => {
    const { projectDir, call, store } = await boot();
    const project = store.createProject(projectDir, 'Terminal history test');
    const shell = { id: 'listed-terminal', projectId: project.id, title: 'Shell', kind: 'shell' as const,
      persistent: true, epoch: 1, cols: 80, rows: 24, createdAt: new Date().toISOString() };
    store.saveTerminal({ ...shell, state: 'detached' });
    const listed = await call('GET', '/api/terminals');
    store.saveTerminal({ ...shell, id: 'historical-terminal', state: 'exited' });
    const withHistory = await call('GET', '/api/terminals');
    expect(withHistory.json().map((item: { id: string }) => item.id)).toEqual(['listed-terminal']);
    expect(withHistory.headers.etag).toBe(listed.headers.etag);
    expect((await call('GET', '/api/bootstrap')).json().terminals).toEqual(withHistory.json());
    expect((await call('GET', '/api/terminals/historical-terminal')).json()).toMatchObject({ id: 'historical-terminal', state: 'exited' });
    store.deleteTerminal('historical-terminal');
    expect((await call('GET', '/api/terminals')).headers.etag).toBe(listed.headers.etag);

    store.updateTerminal(shell.id, { state: 'exited' });
    const afterExit = await call('GET', '/api/terminals');
    expect(afterExit.json()).toEqual([]);
    expect(afterExit.headers.etag).not.toBe(listed.headers.etag);
  });

  it('pins and unpins ordinary projects while rejecting system projects and non-boolean values', async () => {
    const { projectDir, call, store } = await boot();
    const projectId = ((await call('POST', '/api/projects', { cwd: projectDir, name: 'pin-target' })).json() as { id: string }).id;
    const pinned = await call('PATCH', `/api/projects/${projectId}`, { pinned: true });
    expect(pinned.statusCode).toBe(200);
    const pinnedBody = pinned.json() as { pinnedAt?: string };
    expect(typeof pinnedBody.pinnedAt).toBe('string');
    expect(store.getProject(projectId).pinnedAt).toBe(pinnedBody.pinnedAt);

    const unpinned = await call('PATCH', `/api/projects/${projectId}`, { pinned: false });
    expect(unpinned.statusCode).toBe(200);
    expect('pinnedAt' in (unpinned.json() as Record<string, unknown>)).toBe(false);
    expect(store.getProject(projectId).pinnedAt).toBeUndefined();

    const invalid = await call('PATCH', `/api/projects/${projectId}`, { pinned: 'yes' });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('INVALID_INPUT');

    const systemProject = store.listProjects().find(project => project.system === 'quick-chat')!;
    const rejected = await call('PATCH', `/api/projects/${systemProject.id}`, { pinned: true });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().error.code).toBe('SYSTEM_PROJECT');
  });

  it('batch-resolves previewable file mentions and rejects missing, ambiguous, directory, and out-of-scope paths', async () => {
    const { call, store, projectDir, stateDir } = await boot({ allowOutsideRead: false });
    const project = store.createProject(projectDir, 'Resolve');
    await mkdir(join(projectDir, 'src', 'a'), { recursive: true });
    await mkdir(join(projectDir, 'src', 'b'), { recursive: true });
    await mkdir(join(projectDir, 'dir.d'), { recursive: true });
    await writeFile(join(projectDir, 'src', 'a', 'UniqueFile.kt'), 'class UniqueFile');
    await writeFile(join(projectDir, 'src', 'a', 'index.ts'), 'export const a = 1;');
    await writeFile(join(projectDir, 'src', 'b', 'index.ts'), 'export const b = 2;');
    const outside = join(stateDir, 'outside-resolve.txt');
    await writeFile(outside, 'secret');

    const response = await call('POST', `/api/projects/${project.id}/file/resolve`, {
      paths: [
        'src/a/UniqueFile.kt',
        'UniqueFile.kt',
        'audit-02-chat.jpg',
        'index.ts',
        'dir.d',
        outside,
      ],
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      resolved: {
        'src/a/UniqueFile.kt': 'src/a/UniqueFile.kt',
        'UniqueFile.kt': 'src/a/UniqueFile.kt',
        'audit-02-chat.jpg': null,
        'index.ts': null,
        'dir.d': null,
        [outside]: null,
      },
    });

    const bad = await call('POST', `/api/projects/${project.id}/file/resolve`, { paths: 'not-an-array' });
    expect(bad.statusCode).toBe(400);
  });
});
