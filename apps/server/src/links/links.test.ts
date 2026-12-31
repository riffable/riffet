import { on, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { FILE_BUDGET, LINK_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { AgentMember, LinkedTeamMember, Project, Run, Session } from '../../../../packages/contracts/src/index.js';
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import http2 from 'node:http2';
import net, { type AddressInfo } from 'node:net';
import WebSocket, { createWebSocketStream } from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { muxExecutable } from '../terminal/mux-bin.js';
import { createLinkIdentity } from './identity.js';
import { decodeInvite } from './invite.js';
import { classifyLinkRoute } from './policy.js';
import { gateExecutable } from './transport-gate.js';
import { plain, secure } from './tunnel.js';
import { routeAccess } from '../access/capabilities.js';
import { grantsForLink } from '../access/grants.js';
import { LINKED_PUSH_ROUTE } from '../push/linked.js';

/**
 * Server links end to end (docs/SERVER-LINKS.md): two real servers on loopback, joined with a link string over the
 * `direct` transport. Covers what the link must guarantee: data isolation (the inbound switch, the denied routes),
 * forwarding of plain requests, uploads and WebSockets, and that ending the link on one side ends it on both.
 */
type Booted = Awaited<ReturnType<typeof boot>>;
const cleanups: Array<() => Promise<void>> = [];

async function boot(host = '127.0.0.1') {
  const stateDir = await mkdtemp(join(tmpdir(), 'riffet-link-'));
  const previous = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME };
  process.env.CLAUDE_CONFIG_DIR = join(stateDir, 'claude'); process.env.CODEX_HOME = join(stateDir, 'codex');
  const created = await createApp({ stateDir, cliPath: '/nonexistent/cursor-agent' });
  process.env.CLAUDE_CONFIG_DIR = previous.claude; process.env.CODEX_HOME = previous.codex;
  await created.app.listen({ host: '127.0.0.1', port: 0 });
  const port = (created.app.server.address() as AddressInfo).port;
  const base = `http://${host}:${port}`;
  const token = (await readFile(join(stateDir, 'access-token'), 'utf8')).trim();
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
  const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).find(value => value?.startsWith('cw_session='))!;
  const { csrfToken } = await login.json() as { csrfToken: string };
  const call = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
    const response = await fetch(base + path, { method, headers: { cookie, 'x-csrf-token': csrfToken, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => ({})) as T & { error?: { code?: string } } };
  };
  cleanups.push(async () => { await created.app.close(); await rm(stateDir, { recursive: true, force: true }); });
  return { ...created, base, port, cookie, csrfToken, call, serverId: (await (await fetch(`${base}/health`)).json() as { serverId: string }).serverId };
}

async function until(check: () => Promise<boolean> | boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 50)); }
  throw new Error('timed out');
}

describe('server links', () => {
  let a: Booted, b: Booted;
  beforeAll(async () => {
    a = await boot(); b = await boot();
    // B makes the link string; A joins it. B lets A operate it; A does not let B operate A.
    const invite = await b.call<{ link: string }>('POST', '/api/links/invites', { url: b.base, inbound: true });
    expect(invite.status).toBe(200);
    const joined = await a.call<{ link: { serverId: string; outbound: boolean } }>('POST', '/api/links/join', { link: invite.body.link, inbound: false });
    expect(joined.status).toBe(200);
    expect(joined.body.link.serverId).toBe(b.serverId);
    await until(async () => (await a.call<{ links: Array<{ state: string }> }>('GET', '/api/links')).body.links[0]?.state === 'online');
  }, 30_000);
  afterAll(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

  it('classifies every registered route', () => {
    const missing = [a.registeredRoutes, b.registeredRoutes].flat()
      .filter(route => !classifyLinkRoute(route.method, route.url))
      .map(route => `${route.method} ${route.url}`);
    expect([...new Set(missing)]).toEqual([]);

    // Every API route served through a link (except the server-to-server push relay) must be granted by `full`.
    const full = grantsForLink('full');
    const blockedByAdmin = [a.registeredRoutes, b.registeredRoutes].flat()
      .filter(route => route.url.startsWith('/api/') && route.url !== LINKED_PUSH_ROUTE && classifyLinkRoute(route.method, route.url) !== 'deny')
      .filter(route => {
        const req = routeAccess(route.method, route.url);
        return req !== 'public' && !full.has(req);
      })
      .map(route => `${route.method} ${route.url}`);
    expect([...new Set(blockedByAdmin)]).toEqual([]);
  });

  it('serves plugin approvals through a link and denies the rest of their routes', () => {
    expect(classifyLinkRoute('GET', '/api/plugin-approvals')).toBe('serve');
    expect(classifyLinkRoute('POST', '/api/plugin-approvals/:pluginId/:id/decide')).toBe('serve');
    expect(classifyLinkRoute('DELETE', '/api/plugin-approvals/:pluginId/:id')).toBe('deny');
  });

  it('serves the terminal foundation routes on the terminal owner through a link', async () => {
    const id = randomUUID();
    const routes = [
      ['PATCH', '', { title: 'Remote shell' }], ['GET', '/processes'],
      ['POST', '/signal', { signal: 'SIGINT', target: 'foreground' }],
      ['GET', '/recording'], ['POST', '/recording'], ['DELETE', '/recording'], ['GET', '/recording/download'],
      ['POST', '/snapshot'], ['GET', '/snapshot'],
    ] as const;
    for (const [method, suffix, body] of routes) {
      expect(classifyLinkRoute(method, `/api/terminals/:id${suffix}`)).toBe('serve');
      const response = await a.call(method, `/api/servers/${b.serverId}/terminals/${id}${suffix}`, body);
      expect([response.status, response.body.error?.code]).toEqual([404, 'TERMINAL_NOT_FOUND']);
    }
  });

  it('lists and decides the peer\'s approvals through the link, and keeps its plugin management closed', async () => {
    const peer = `/api/servers/${b.serverId}`;
    expect((await a.call(`GET`, `${peer}/plugin-approvals`)).status).toBe(200);
    // An approval that is not open answers as on the peer itself: the link may decide, so access and policy let it through.
    const decided = await a.call('POST', `${peer}/plugin-approvals/acme.none/nope/decide`, { actionId: 'ok' });
    expect([decided.status, decided.body.error?.code]).toEqual([404, 'PLUGIN_APPROVAL_NOT_FOUND']);
    const managed = await a.call('PATCH', `${peer}/integrations`, {});
    expect(managed.status).toBe(403);
    expect((await a.call('GET', `${peer}/integrations/updates`)).status).toBe(403);
  });

  it('identifies a query peer by its link even when the caller supplies a different identity', async () => {
    const query = vi.spyOn(b.plugins, 'query').mockReturnValue({
      declaration: { id: 'example.source/who' }, signal: new AbortController().signal,
      handler: { run: ({ linkedServerId }) => ({ linkedServerId }) },
    });
    try {
      const path = '/integrations/example.source/queries/who';
      const body = { linkedServerId: 'forged', params: { linkedServerId: 'forged' } };
      const headers = { 'x-riffet-link': 'forged', 'x-riffet-link-origin': 'forged' };
      expect(await b.call('POST', '/api' + path, body, headers)).toEqual({ status: 200, body: {} });
      expect(await a.call('POST', `/api/servers/${b.serverId}${path}`, body, headers))
        .toEqual({ status: 200, body: { linkedServerId: a.serverId } });
    } finally { query.mockRestore(); }
  });

  it('lists both sides with their directions', async () => {
    const servers = (await a.call<{ servers: Array<{ id: string; self?: boolean; outbound: boolean; inbound: boolean; online: boolean }> }>('GET', '/api/servers')).body.servers;
    expect(servers[0]).toMatchObject({ id: a.serverId, self: true });
    expect(servers[1]).toMatchObject({ id: b.serverId, outbound: true, inbound: false, online: true });
    const fromB = (await b.call<{ links: Array<{ serverId: string; inbound: boolean; outbound: boolean; dialer: boolean }> }>('GET', '/api/links')).body.links;
    expect(fromB).toEqual([expect.objectContaining({ serverId: a.serverId, inbound: true, outbound: false, dialer: false })]);
    // Both ends derive the same comparison code from the two certificates.
    const code = (await a.call<{ links: Array<{ verificationCode: string }> }>('GET', '/api/links')).body.links[0]?.verificationCode;
    expect(code).toMatch(/^\d{3} \d{3}$/);
    expect((fromB[0] as { verificationCode?: string }).verificationCode).toBe(code);
    // Both security records hold the link: B's names A as the server that joined.
    const events = (await b.call<{ events: Array<{ kind: string; subjectId?: string; actor: { kind?: string } }> }>('GET', '/api/security/events')).body.events;
    expect(events).toContainEqual(expect.objectContaining({ kind: 'link-added', subjectId: a.serverId, actor: expect.objectContaining({ kind: 'link' }) }));
    expect((await a.call<{ events: Array<{ kind: string }> }>('GET', '/api/security/events')).body.events.map(event => event.kind)).toContain('link-added');
  });

  it('names the linked servers in its own bootstrap, not in one read through the link', async () => {
    const own = await a.call<{ serverId?: string; servers?: Array<{ id: string }> }>('GET', '/api/bootstrap');
    expect(own.body.serverId).toBe(a.serverId);
    expect(own.body.servers?.map(server => server.id)).toEqual([a.serverId, b.serverId]);
    const peer = await a.call<{ serverId?: string; servers?: unknown; projects: unknown[] }>('GET', `/api/servers/${b.serverId}/bootstrap`);
    expect(peer.status).toBe(200);
    expect(peer.body).not.toHaveProperty('servers');
    expect(peer.body).not.toHaveProperty('serverId');
    // Only the link sets `x-riffet-link`; a client's own copy is dropped.
    const forged = await fetch(`${a.base}/api/bootstrap`, { headers: { cookie: a.cookie, 'x-riffet-link': b.serverId } });
    expect(((await forged.json()) as { servers?: unknown[] }).servers).toHaveLength(2);
  });

  it('serves the read-only health summary and heartbeat rtt over the link while keeping full monitor denied', async () => {
    expect(classifyLinkRoute('GET', '/api/system/summary')).toBe('serve');
    expect(classifyLinkRoute('GET', '/api/system/monitor')).toBe('deny');
    await until(async () => typeof (await a.call<{ links: Array<{ rttMs?: number }> }>('GET', '/api/links')).body.links[0]?.rttMs === 'number');
    const summary = await a.call<Record<string, unknown>>('GET', `/api/servers/${b.serverId}/system/summary`);
    expect(summary.status).toBe(200);
    expect(summary.body).toMatchObject({
      process: expect.objectContaining({ version: expect.any(String), nodeVersion: expect.any(String) }),
      host: expect.objectContaining({ cpuCount: expect.any(Number), totalMemBytes: expect.any(Number) }),
      sessions: expect.objectContaining({ total: expect.any(Number), running: expect.any(Number), waiting: expect.any(Number) }),
      terminals: expect.objectContaining({ total: expect.any(Number), live: expect.any(Number) }),
    });
    expect(summary.body).not.toHaveProperty('processes');
    expect(summary.body).not.toHaveProperty('clients');
    expect(summary.body).not.toHaveProperty('requests');
    expect(summary.body).not.toHaveProperty('caches');
    const monitor = await a.call('GET', `/api/servers/${b.serverId}/system/monitor`);
    expect([monitor.status, monitor.body.error?.code]).toEqual([403, 'LINK_FORBIDDEN']);
  });

  it('forwards requests to the peer and records its writes there', async () => {
    const projects = await a.call<unknown[]>('GET', `/api/servers/${b.serverId}/projects`);
    expect(projects.status).toBe(200);
    const created = await a.call<{ id: string; cwd: string }>('POST', `/api/servers/${b.serverId}/projects`, { cwd: tmpdir() });
    expect(created.status).toBeLessThan(300);
    const onB = await b.call<Array<{ id: string }>>('GET', '/api/projects');
    expect(onB.body.some(project => project.id === created.body.id)).toBe(true);
    // An id of the peer's in the query is the peer's to check, not the entry's.
    expect((await a.call('GET', `/api/servers/${b.serverId}/folder-favorites?projectId=${created.body.id}`)).status).toBe(200);
    await until(async () => ((await b.call<{ entries: Array<{ method: string; path: string }> }>('GET', `/api/links/${a.serverId}/audit`)).body.entries ?? []).some(entry => entry.method === 'POST' && entry.path === '/api/projects'));
  });

  it('relays an upload body unchanged', async () => {
    const data = Buffer.alloc(3 * 1024 * 1024, 7).toString('base64');
    const upload = await a.call<{ id?: string; size?: number }>('POST', `/api/servers/${b.serverId}/attachments`, { name: 'blob.bin', mimeType: 'application/octet-stream', dataBase64: data });
    expect(upload.status, JSON.stringify(upload.body)).toBeLessThan(300);
  });

  it('streams a file to its peer in order and publishes only on the last chunk', async () => {
    const peer = `/api/servers/${b.serverId}/attachments`;
    const size = FILE_BUDGET.attachmentChunkBytes;
    const upload = randomUUID();
    const chunk = (offset: number, data: Buffer, path = peer) => fetch(a.base + path, {
      method: 'POST', body: new Uint8Array(data), headers: {
        cookie: a.cookie, 'x-csrf-token': a.csrfToken, 'content-type': 'application/octet-stream',
        'x-riffet-upload-id': upload, 'x-riffet-upload-size': String(size + 1), 'x-riffet-upload-offset': String(offset),
        'x-riffet-file-name': encodeURIComponent('录屏.mp4'), 'x-riffet-file-type': 'video/mp4',
      },
    });
    const first = await chunk(0, Buffer.alloc(size, 7));
    expect(await first.json()).toEqual({ offset: size });
    const tail = Buffer.of(8);
    expect((await chunk(size, tail, '/api/attachments')).status).toBe(409);
    const results = await Promise.all([chunk(size, tail), chunk(size, tail)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const saved = await results.find(r => r.ok)!.json() as { id: string };
    expect(saved).toMatchObject({ name: '录屏.mp4', size: size + 1 });
    const range = await fetch(a.base + peer + '/' + saved.id, { headers: { cookie: a.cookie, range: `bytes=${size - 1}-` } });
    expect(range.status).toBe(206);
    expect(Array.from(new Uint8Array(await range.arrayBuffer()))).toEqual([7, 8]);
  });

  it('reads OCR capability and image attachments on their server, and keeps draft OCR local', async () => {
    const peer = `/api/servers/${b.serverId}`;
    const capability = await a.call('GET', `${peer}/ocr/capabilities`);
    expect(capability.status).toBe(200);
    expect(capability.body).toEqual((await b.call('GET', '/api/ocr/capabilities')).body);
    const mimeType = 'image/svg+xml';
    const dataBase64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');
    const draft = await a.call('POST', `${peer}/ocr/image`, { mimeType, dataBase64 });
    expect(draft.status).toBe(403);
    expect(draft.body.error?.code).toBe('LINK_FORBIDDEN');

    const attachment = await b.call<{ id: string }>('POST', '/api/attachments', { name: 'picture.svg', mimeType, dataBase64 });
    const route = `/attachments/${attachment.body.id}/ocr`;
    expect((await a.call('POST', `/api${route}`)).status).toBe(404);
    expect((await a.call('POST', peer + route)).status).toBe(415);
  });

  it('blocks session access across incompatible protocols until a compatible handshake', async () => {
    const dir = join(b.stateDir, 'version-test');
    await mkdir(dir);
    const project = b.store.createProject(dir, 'Version test');
    const session = b.store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude' });
    const sessions = `/api/servers/${b.serverId}/sessions`;
    const runs = `${sessions}/${session.id}/runs`;
    const create = { kind: 'native', backendId: 'claude', projectId: project.id, clientSessionId: randomUUID() };
    const options = b.links['options'];
    const original = options.protocol;
    const reconnect = async (compatible: boolean) => {
      a.links['dropTunnels'](b.serverId);
      await until(() => a.links.servers().some(peer => peer.id === b.serverId && peer.online && peer.compatible === compatible));
    };
    const denied = { status: 409, body: { error: { code: 'LINK_INCOMPATIBLE' } } };
    try {
      options.protocol = { ...original, version: original.version + 1 };
      // The sender still has the old handshake. The receiver must reject its API tunnel.
      expect(await a.call('GET', runs)).toMatchObject(denied);
      await reconnect(false);
      a.links.update(b.serverId, { name: '测试'.repeat(16) });
      const socket = new WebSocket(`ws://127.0.0.1:${a.port}/api/servers/${b.serverId}/lists/stream`, { headers: { cookie: a.cookie, origin: a.base } });
      const closed = await new Promise((resolve, reject) => {
        socket.once('error', reject);
        socket.once('close', (code, reason) => resolve([code, reason.toString()]));
      });
      expect(closed).toEqual([1011, 'LINK_INCOMPATIBLE']);
      expect(await a.call('GET', runs)).toMatchObject(denied);
      expect(await a.call('POST', sessions, create)).toMatchObject(denied);
      expect(await a.call('POST', `${sessions}/${session.id}/native/send`, { commandId: randomUUID(), text: 'Test' })).toMatchObject(denied);
      expect(b.store.findSession(create.clientSessionId)).toBeUndefined();
      expect(b.store.listRuns(session.id)).toHaveLength(0);
    } finally {
      a.links.update(b.serverId, { name: '' });
      options.protocol = original;
      await reconnect(true);
    }
    expect((await a.call('GET', runs)).status).toBe(200);
  }, 30_000);

  it('relays WebSockets', async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${a.port}/api/servers/${b.serverId}/lists/stream`, { headers: { cookie: a.cookie, origin: a.base } });
    const [first] = await new Promise<[string]>((resolve, reject) => { socket.once('message', data => resolve([String(data)])); socket.once('error', reject); socket.once('close', code => reject(new Error(`closed ${code}`))); });
    expect(JSON.parse(first)).toMatchObject({ event: 'changed' });
    socket.close();
  });

  it('relays a browser to the peer\'s own web app on a loopback port, signed in as a remote browser there', async () => {
    let localWebUrl: string | undefined;
    await until(async () => { localWebUrl = (await a.call<{ links: Array<{ localWebUrl?: string }> }>('GET', '/api/links')).body.links[0]?.localWebUrl; return !!localWebUrl; });
    // B does not let A's side be operated from B, so B relays nothing to A.
    expect((await b.call<{ links: Array<{ localWebUrl?: string }> }>('GET', '/api/links')).body.links[0]?.localWebUrl).toBeUndefined();
    const url = new URL(localWebUrl!);
    expect(url.hostname).toMatch(/\.localhost$/);
    // `*.localhost` is not resolved the same everywhere, so the request goes to 127.0.0.1 and names the host itself.
    const send = (path: string, options: { method?: string; host?: string; headers?: Record<string, string>; body?: unknown } = {}) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: { error?: { code?: string }; csrfToken?: string; payload?: string; localOnly?: boolean } }>((resolve, reject) => {
      const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
      const request = http.request({ host: '127.0.0.1', port: Number(url.port), method: options.method ?? 'GET', path, headers: { host: options.host ?? url.host, ...(payload ? { 'content-type': 'application/json' } : {}), ...options.headers } }, response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }));
      });
      request.on('error', reject);
      request.end(payload);
    });
    // Not the link's identity: B asks for its own sign-in, and a page that rebound its own name to the port is refused.
    expect((await send('/api/projects')).body.error?.code).toBe('UNAUTHENTICATED');
    expect((await send('/api/projects', { host: `evil.example:${url.port}` })).body.error?.code).toBe('INVALID_HOST');
    const issue = () => a.call<{ code?: string }>('POST', `/api/links/${b.serverId}/web-login`, {});
    const grant = (webLogin: boolean) => b.call('PATCH', `/api/links/${a.serverId}`, { webLogin });
    const redeem = (webLogin: string) => send('/api/auth/login', { method: 'POST', body: { webLogin } });
    expect((await issue()).body.code).toBeUndefined();
    expect((await grant(true)).status).toBe(200);
    const expired = (await issue()).body.code!;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + LINK_BUDGET.webLoginTtlMs);
    try { expect((await redeem(expired)).status).toBe(401); } finally { clock.mockRestore(); }
    const code = (await issue()).body.code!;
    expect(code).toHaveLength(43);
    expect((await b.call('POST', '/api/auth/login', { webLogin: code })).status).toBe(401);
    const delegated = await redeem(code);
    expect(delegated.status).toBe(200);
    expect((await redeem(code)).status).toBe(401);
    const headers = { cookie: delegated.headers['set-cookie']![0]!.split(';')[0]!, 'x-csrf-token': delegated.body.csrfToken! };
    expect((await send('/api/projects', { headers })).status).toBe(200);
    expect((await send('/api/servers', { headers })).body).toMatchObject({ servers: [{ id: b.serverId, self: true }] });
    expect((await send('/api/bootstrap', { headers })).body).toMatchObject({ servers: [{ id: b.serverId, self: true }] });
    expect((await b.call('GET', '/api/projects', undefined, headers)).status).toBe(401);
    expect((await send('/api/links', { headers })).status).toBe(403);
    expect((await send('/api/settings/secrets/reveal', { method: 'POST', headers, body: { kind: 'voice' } })).status).toBe(403);
    expect((await send('/api/pairing/code', { method: 'POST', headers, body: {} })).status).toBe(403);
    expect((await send(`/api/servers/${a.serverId}/projects`, { headers })).body.error?.code).toBe('LINK_FORBIDDEN');
    expect((await send(`/api/links/${a.serverId}`, { method: 'PATCH', headers, body: { webLogin: true } })).status).toBe(403);
    const pending = (await issue()).body.code!;
    const project = b.store.createProject(b.stateDir, 'stream');
    const room = b.store.createSession({ projectId: project.id, kind: 'native', title: 'Room' });
    const stream = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: Number(url.port), path: `/api/sessions/${room.id}/room/stream`, headers: { host: url.host, ...headers } },
        response => { response.on('error', () => undefined); response.resume(); resolve(response); }).on('error', reject);
    });
    expect(stream.statusCode).toBe(200);
    expect((await grant(false)).status).toBe(200);
    await until(() => stream.destroyed);
    expect((await send('/api/projects', { headers })).status).toBe(401);
    expect((await grant(true)).status).toBe(200);
    expect((await redeem(pending)).status).toBe(401);
    expect((await send('/api/projects', { headers })).status).toBe(401);
    expect((await grant(false)).status).toBe(200);
    const token = (await readFile(join(b.stateDir, 'access-token'), 'utf8')).trim();
    const login = await send('/api/auth/login', { method: 'POST', body: { token } });
    expect(login.status).toBe(200);
    const cookie = String(login.headers['set-cookie']?.[0] ?? '').split(';')[0]!;
    expect(cookie).toMatch(/^cw_session=/);
    // Encrypted all the way, so the browser is not held to an unencrypted one's reads; B's own settings are reachable.
    expect((await send('/api/links', { headers: { cookie } })).status).toBe(200);
    // The browser's relay is never a phone address. This peer only listens on loopback, so the web
    // page must get the same local-only result and certificate as a request made on the peer itself.
    const relayed = await send('/api/pairing/code', { method: 'POST', headers: { cookie, 'x-csrf-token': login.body.csrfToken!, origin: url.origin }, body: {} });
    const direct = await b.call<{ payload: string }>('POST', '/api/pairing/code', {});
    expect(relayed.body.localOnly).toBe(true);
    const qr = JSON.parse(relayed.body.payload!);
    expect(qr).toEqual({ ...JSON.parse(direct.body.payload), code: qr.code });
    expect(qr).toMatchObject({ host: '127.0.0.1', port: b.port, fp: expect.any(String) });
    const created = await send('/api/projects', { method: 'POST', headers: { cookie, 'x-csrf-token': login.body.csrfToken!, origin: `http://${url.host}` }, body: { cwd: tmpdir() } });
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
  });

  it('denies what a peer must not reach, and its control over this server', async () => {
    for (const [method, path] of [['GET', '/settings/push'], ['POST', '/pairing/code'], ['GET', '/links'], ['PATCH', '/links/self'], ['GET', '/devices'], ['PATCH', '/settings'], ['GET', `/servers/${a.serverId}/projects`], ['GET', '/assistant/memory']] as const) {
      const reply = await a.call(method, `/api/servers/${b.serverId}${path}`, method === 'GET' ? undefined : {});
      expect(reply.status, `${method} ${path}`).toBe(403);
      expect(reply.body.error?.code, `${method} ${path}`).toBe('LINK_FORBIDDEN');
    }
  });

  it('keeps member assignments local when converting, forking or handing off a session', async () => {
    const { body: member } = await b.call<{ id: string; projectId: string }>('POST', '/api/team/members', { name: 'Reviewer', scope: { kind: 'personal' } });
    const session = b.store.createSession({ projectId: member.projectId, kind: 'native', agentMemberId: member.id, backendId: 'claude', title: 'Review' });
    const path = `/api/sessions/${session.id}`;
    const peer = `/api/servers/${b.serverId}${path}`;
    expect((await a.call('POST', peer + '/work-item', { workItemId: 'new' })).status).toBe(403);
    expect((await b.call('POST', path + '/work-item', { workItemId: 'new' })).status).toBe(200);
    for (const action of ['fork', 'handoff']) {
      const response = await a.call('POST', peer + '/' + action, { clientSessionId: randomUUID(), commandId: randomUUID(), target: { backendId: 'claude' } });
      expect(response.body.error?.code).toBe('LINK_FORBIDDEN');
    }
  });

  it('shares an ordered roster, history and member avatars with a negotiated workbench', async () => {
    const peer = `/api/servers/${b.serverId}`;
    const features = { 'x-riffet-features': 'linked-team-v1' };
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR2sAAAAASUVORK5CYII=';
    const avatar = { kind: 'image', type: 'image/png', data: png };
    const { body: first } = await b.call<AgentMember>('POST', '/api/team/members', { name: 'First', scope: { kind: 'personal' }, avatar, description: 'private instructions' });
    const { body: second } = await b.call<AgentMember>('POST', '/api/team/members', { name: 'Second', scope: { kind: 'personal' }, avatar });
    expect((await b.call('PATCH', '/api/settings', { teamMemberOrder: [second.id, first.id] })).status).toBe(200);
    const history = b.store.createSession({ projectId: first.projectId, kind: 'native', agentMemberId: first.id, backendId: 'claude' });
    const legacy = (await a.call('GET', `${peer}/bootstrap`)).body;
    expect(legacy).not.toHaveProperty('teamMembers');
    expect(legacy).not.toHaveProperty('linkedTeamMembers');
    const read = await a.call<{ linkedTeamMembers: LinkedTeamMember[]; projects: Project[]; sessions: Session[] }>('GET', `${peer}/bootstrap`, undefined, features);
    const summaries = [second, first].map(({ id, name, projectId, scope, avatar }) => ({ id, name, projectId, scope, avatar }));
    expect(read.body.linkedTeamMembers.slice(0, 2)).toEqual(summaries);
    expect(read.body.projects).toContainEqual(expect.objectContaining({ id: first.projectId }));
    expect(read.body.sessions).toContainEqual(expect.objectContaining({ id: history.id, agentMemberId: first.id }));
    expect(read.body).not.toHaveProperty('teamMembers');
    expect((await a.call('GET', `${peer}/team/members/${first.id}/memory`, undefined, features)).status).toBe(403);
    expect((await a.call('PATCH', `${peer}/team/members/${first.id}`, { name: 'No' }, features)).status).toBe(403);
    expect((await a.call('GET', `${peer}/projects/${first.projectId}/file?path=AGENTS.md`, undefined, features)).status).toBe(403);
    const image = first.avatar?.kind === 'image' ? first.avatar.url : '';
    const path = `${peer}${image.replace('/api', '')}`;
    const response = await fetch(a.base + path + '&features=linked-team-v1', { headers: { cookie: a.cookie } });
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).toString('base64')).toBe(png);
    expect((await a.call('GET', path)).status).toBe(403);

    const snapshots: LinkedTeamMember[][] = [];
    const connect = () => {
      const socket = new WebSocket(`ws://127.0.0.1:${a.port}${peer}/lists/stream?features=linked-team-v1`, { headers: { cookie: a.cookie, origin: a.base } });
      socket.on('message', raw => {
        const message = JSON.parse(raw.toString());
        if (message.event === 'team') snapshots.push(message.data.linkedTeamMembers);
      });
      return socket;
    };
    const socket = connect();
    try {
      await until(() => snapshots.length === 1);
      expect(snapshots[0]?.slice(0, 2)).toEqual(summaries);
      expect((await b.call('PATCH', '/api/settings', { teamMemberOrder: [first.id, second.id] })).status).toBe(200);
      await until(() => snapshots.at(-1)?.[0]?.id === first.id);
      expect((await b.call('PATCH', `/api/team/members/${first.id}`, { archived: true })).status).toBe(200);
      await until(() => snapshots.at(-1)?.[0]?.id === second.id);
    } finally { socket.close(); }
    expect((await a.call('GET', path, undefined, features)).status).toBe(404);
    const beforeReconnect = snapshots.length;
    const reconnected = connect();
    try {
      await until(() => snapshots.length > beforeReconnect);
      expect(snapshots.at(-1)?.some(member => member.id === first.id)).toBe(false);
    } finally { reconnected.close(); }
  });

  it('starts or resumes a linked member guest conversation with the owning server’s launch settings', async () => {
    const peer = `/api/servers/${b.serverId}`;
    const features = { 'x-riffet-features': 'linked-team-v1' };
    const { body: member } = await b.call<AgentMember>('POST', '/api/team/members', {
      name: 'Remote member', scope: { kind: 'global' }, target: { backendId: 'claude', model: 'sonnet' },
      toolGroups: ['riffet.agents', 'riffet.sessions', `server:${a.serverId}`],
    });
    expect(member.id).toBeTruthy();
    const project = b.store.getProject(member.projectId);
    const otherDir = join(b.stateDir, 'project-member-test');
    await mkdir(otherDir);
    const otherProject = b.store.createProject(otherDir, 'Other');
    const history = b.store.createSession({ projectId: member.projectId, kind: 'native', agentMemberId: member.id, backendId: 'claude' });
    const create = { kind: 'native', clientSessionId: randomUUID(), projectId: project.id, agentMemberId: member.id };
    expect((await a.call('POST', `${peer}/sessions`, create)).status).toBe(403);
    expect((await a.call('POST', `${peer}/sessions`, { ...create, agentMemberId: undefined }, features)).status).toBe(403);
    expect((await a.call('POST', `${peer}/sessions`, { ...create, projectId: otherProject.id }, features)).body.error?.code).toBe('INVALID_PROJECT');
    expect((await a.call('POST', `${peer}/sessions`, { ...create, clientSessionId: undefined }, features)).status).toBe(400);
    for (const override of [{ backendId: 'codex' }, { approval: 'bypassPermissions' }, { cursorSessionId: randomUUID() }, { toolGroups: ['riffet.agents'] }]) {
      expect((await a.call('POST', `${peer}/sessions`, { ...create, ...override }, features)).status).toBe(403);
    }
    // This test exercises HTTP transport and persisted acceptance without depending on a developer's CLI login.
    const availability = vi.spyOn(b.nativeBackends.catalog, 'assertProfileAvailable').mockResolvedValue();
    const kick = vi.spyOn(b.dispatch, 'kick').mockImplementation(() => undefined);
    try {
      const historyPath = `/sessions/${history.id}/native/send`;
      const followUp = { commandId: randomUUID(), text: 'Continue on my original session' };
      expect((await a.call('POST', `${peer}${historyPath}`, followUp, { ...features, cookie: '' })).status).toBe(401);
      const continued = await a.call<Run>('POST', `${peer}${historyPath}`, followUp, features);
      expect(continued.status, JSON.stringify(continued.body)).toBe(202);
      expect(b.store.getRun(continued.body.id).sessionId).toBe(history.id);
      const resumed = b.store.getSession(history.id);
      expect(resumed.origin).toEqual(history.origin);
      expect(resumed.agentMemberId).toBe(member.id);
      const retried = await a.call<Run>('POST', `${peer}${historyPath}`, followUp, features);
      expect(retried.status).toBe(202);
      expect(retried.body.id).toBe(continued.body.id);
      expect(b.store.listRuns(history.id)).toHaveLength(1);

      const want = { id: create.clientSessionId, projectId: project.id, agentMemberId: member.id, backendId: 'claude', model: 'sonnet', origin: { kind: 'link', serverId: a.serverId } };
      const idle = await a.call<Session>('POST', `${peer}/sessions`, create, features);
      expect(idle.body).toMatchObject({ ...want, state: 'idle' });
      expect(idle.body.toolGroups).toBeUndefined();
      const tools = b.riffetMcp.tools(b.store.getSession(idle.body.id)).map(tool => tool.name);
      for (const localTool of ['agent_member', 'member_memory', 'task_plan', 'server_status', 'agent_call', 'session_send', 'remote_exec']) {
        expect(tools).not.toContain(localTool);
      }
      expect((await a.call<Session>('POST', `${peer}/sessions`, create, features)).body.id).toBe(idle.body.id);
      expect(a.store.findSession(idle.body.id)).toBeUndefined();
      const send = await a.call<Run>('POST', `${peer}/sessions/${idle.body.id}/native/send`, { commandId: randomUUID(), text: 'Next' }, features);
      expect(send.status, JSON.stringify(send.body)).toBe(202);
      expect(b.store.getRun(send.body.id).sessionId).toBe(idle.body.id);
      for (const [action, body] of [['fork', {}], ['handoff', {}], ['native/configure', { approval: 'bypassPermissions' }]] as const) {
        expect((await a.call('POST', `${peer}/sessions/${idle.body.id}/${action}`, body, features)).status).toBe(403);
      }
      expect((await a.call('PATCH', `${peer}/sessions/${idle.body.id}`, { toolGroups: ['riffet.agents'] }, features)).status).toBe(403);
      const firstMessage = { ...create, clientSessionId: randomUUID(), initialMessage: { commandId: randomUUID(), text: 'First' } };
      const started = await a.call<{ session: Session; run: Run }>('POST', `${peer}/sessions`, firstMessage, features);
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      expect(started.body.session).toMatchObject({ ...want, id: firstMessage.clientSessionId });
      expect((await a.call<{ run: Run }>('POST', `${peer}/sessions`, firstMessage, features)).body.run.id).toBe(started.body.run.id);
      const { body: scoped } = await b.call<AgentMember>('POST', '/api/team/members', {
        name: 'Project member', scope: { kind: 'project', projectIds: [otherProject.id] }, target: { backendId: 'claude' },
      });
      const scopedCreate = { ...create, clientSessionId: randomUUID(), agentMemberId: scoped.id };
      expect((await a.call('POST', `${peer}/sessions`, scopedCreate, features)).body.error?.code).toBe('INVALID_PROJECT');
      const scopedStarted = await a.call<Session>('POST', `${peer}/sessions`, { ...scopedCreate, projectId: otherProject.id }, features);
      expect(scopedStarted.body).toMatchObject({ agentMemberId: scoped.id, projectId: otherProject.id });
      expect((await a.call('POST', `${peer}/sessions/${scopedStarted.body.id}/fork`, {}, features)).status).toBe(403);
      expect((await b.call('PATCH', `/api/team/members/${member.id}`, { archived: true })).status).toBe(200);
      expect((await a.call('POST', `${peer}/sessions`, { ...create, clientSessionId: randomUUID() }, features)).body.error?.code).toBe('TEAM_MEMBER_ARCHIVED');
      expect((await a.call<Session>('POST', `${peer}/sessions`, create, features)).body.id).toBe(idle.body.id);
      expect((await a.call<{ run: Run }>('POST', `${peer}/sessions`, firstMessage, features)).body.run.id).toBe(started.body.run.id);
      expect((await a.call<Run>('POST', `${peer}${historyPath}`, followUp, features)).body.id).toBe(continued.body.id);
      expect((await a.call('POST', `${peer}/sessions`, { ...create, title: 'Changed' }, features)).status).toBe(409);
      expect((await a.call('POST', `${peer}/sessions`, { ...firstMessage, title: 'Changed' }, features)).status).toBe(409);
      expect(b.store.listRuns(history.id)).toHaveLength(1);
    } finally { availability.mockRestore(); kick.mockRestore(); }
  });

  it('reveals a saved secret to its own clients only, and keeps its masked form from a peer', async () => {
    const key = 'sk-test-0123456789abcdefgh';
    expect((await b.call('PATCH', '/api/settings', { voiceInput: { remote: { apiKey: key } } })).status).toBe(200);
    const own = await b.call<{ voiceInput?: { remote?: { hasApiKey?: boolean; secretHint?: string } } }>('GET', '/api/settings');
    expect(own.body.voiceInput?.remote).toMatchObject({ hasApiKey: true, secretHint: 'sk-••••efgh' });
    expect((await b.call<{ value: string }>('POST', '/api/settings/secrets/reveal', { kind: 'voice' })).body.value).toBe(key);
    const events = await b.call<{ events: Array<{ kind: string }> }>('GET', '/api/security/events');
    expect(events.body.events.filter(event => event.kind === 'secret-revealed')).toHaveLength(1);

    const peer = await a.call<{ voiceInput?: { remote?: { hasApiKey?: boolean; secretHint?: string } } }>('GET', `/api/servers/${b.serverId}/settings`);
    expect(peer.status).toBe(200);
    expect(peer.body.voiceInput?.remote?.hasApiKey).toBe(true);
    expect(peer.body.voiceInput?.remote).not.toHaveProperty('secretHint');
    const reveal = await a.call('POST', `/api/servers/${b.serverId}/settings/secrets/reveal`, { kind: 'voice' });
    expect(reveal.status).toBe(403);
    expect(reveal.body.error?.code).toBe('LINK_FORBIDDEN');
  });

  it('renames this server and linked peers with unique aliases preserved across updates', async () => {
    const renamedSelf = await b.call<{ self: { name: string } }>('PATCH', '/api/links/self', { name: 'Build Mac' });
    expect(renamedSelf.status).toBe(200);
    expect(renamedSelf.body.self.name).toBe('Build Mac');
    await until(async () => (await a.call<{ servers: Array<{ id: string; name: string }> }>('GET', '/api/servers')).body.servers.find(server => server.id === b.serverId)?.name === 'Build Mac');

    const badAlias = await a.call('PATCH', `/api/links/${b.serverId}`, { alias: 'Bad Alias!' });
    expect(badAlias.status).toBe(400);
    expect(badAlias.body.error?.code).toBe('INVALID_LINK_ALIAS');

    const updated = await a.call<{ link: { name: string; peerName?: string; alias: string; note?: string; platform?: { os: string; arch: string } } }>('PATCH', `/api/links/${b.serverId}`, { name: 'My Mac', alias: 'mac-mini', note: 'iOS builds' });
    expect(updated.status).toBe(200);
    expect(updated.body.link).toMatchObject({ name: 'My Mac', peerName: 'Build Mac', alias: 'mac-mini', note: 'iOS builds', platform: { os: process.platform, arch: process.arch } });

    // A later rename on the peer updates `peerName` without overwriting the local custom name or alias.
    await b.call('PATCH', '/api/links/self', { name: 'Build Mac 2' });
    await until(async () => (await a.call<{ links: Array<{ serverId: string; peerName?: string }> }>('GET', '/api/links')).body.links.find(link => link.serverId === b.serverId)?.peerName === 'Build Mac 2');
    const kept = (await a.call<{ links: Array<{ serverId: string; name: string; alias: string; note?: string }> }>('GET', '/api/links')).body.links.find(link => link.serverId === b.serverId);
    expect(kept).toMatchObject({ name: 'My Mac', alias: 'mac-mini', note: 'iOS builds' });
  });

  it.skipIf(!muxExecutable())('resizes a real login PTY through the link and preserves the shell exit status', async () => {
    vi.stubEnv('SHELL', '/bin/sh');
    const socket = new WebSocket(`ws://127.0.0.1:${a.port}/api/servers/${b.serverId}/remote/shell?cols=111&rows=28`, {
      headers: { cookie: a.cookie, origin: a.base },
    });
    let output = '';
    let exitCode: number | undefined;
    socket.on('message', raw => {
      const frame = JSON.parse(String(raw));
      if (frame.type === 'output') output += frame.data;
      if (frame.type === 'exit') exitCode = frame.exitCode;
    });
    try {
      await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
      socket.send(JSON.stringify({ type: 'input', data: 'stty size\n' }));
      await until(() => output.includes('28 111') || socket.readyState === WebSocket.CLOSED);
      expect(output).toContain('28 111');
      socket.send(JSON.stringify({ type: 'resize', cols: 123, rows: 35 }));
      socket.send(JSON.stringify({ type: 'input', data: 'stty size; exit 7\n' }));
      await until(() => socket.readyState === WebSocket.CLOSED);
      expect(output).toContain('35 123');
      expect(exitCode).toBe(7);
    } finally {
      socket.terminate();
      vi.unstubAllEnvs();
    }
  }, 25_000);

  it('runs remote commands over the link with exit codes, timeout and inbound enforcement', async () => {
    const ok = await a.call<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean }>('POST', `/api/servers/${b.serverId}/remote/exec`, { command: 'printf hello; printf err >&2; exit 7' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ exitCode: 7, stdout: 'hello', stderr: 'err', timedOut: false, truncated: false });

    const timed = await a.call<{ timedOut: boolean }>('POST', `/api/servers/${b.serverId}/remote/exec`, { command: 'sleep 5', timeoutMs: 1_000 });
    expect(timed.status).toBe(200);
    expect(timed.body.timedOut).toBe(true);

    // Turning off inbound on B immediately blocks remote execution too.
    await b.call('PATCH', `/api/links/${a.serverId}`, { inbound: false });
    const blocked = await a.call('POST', `/api/servers/${b.serverId}/remote/exec`, { command: 'echo nope' });
    expect(blocked.status).toBe(403);
    await b.call('PATCH', `/api/links/${a.serverId}`, { inbound: true });
    await until(async () => (await a.call('POST', `/api/servers/${b.serverId}/remote/exec`, { command: 'true' })).status === 200);
  }, 20_000);

  it('does not let a linked caller add machines to a locally created session or restore a revoked grant', async () => {
    const project = b.store.createProject(tmpdir(), 'peer');
    const session = b.store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', title: 'peer tools' });
    const local = `/api/sessions/${session.id}`;
    const linked = `/api/servers/${b.serverId}/sessions/${session.id}`;
    const machine = `server:${a.serverId}`;
    const pick = { toolGroups: [machine, 'riffet.sessions'] };
    const denied = await a.call('PATCH', linked, pick);
    expect([denied.status, denied.body.error?.code]).toEqual([400, 'INVALID_TOOL_GROUPS']);
    expect(b.store.getSession(session.id).toolGroups).toBeUndefined();

    expect((await b.call('PATCH', local, { toolGroups: [machine] })).status).toBe(200);
    // A remote picker can echo the full selection or omit hidden machines.
    expect((await a.call('PATCH', linked, pick)).status).toBe(200);
    expect(b.store.getSession(session.id).toolGroups).toEqual(pick.toolGroups);
    // Omitting hidden machines alone must not reorder the launch configuration.
    expect((await a.call('PATCH', linked, { toolGroups: ['riffet.sessions'] })).status).toBe(200);
    expect(b.store.getSession(session.id).toolGroups).toEqual(pick.toolGroups);
    expect((await a.call('PATCH', linked, { toolGroups: [] })).status).toBe(200);
    expect(b.store.getSession(session.id).toolGroups).toEqual([machine]);
    expect((await b.call('PATCH', local, { toolGroups: [] })).status).toBe(200);
    expect((await a.call('PATCH', linked, pick)).status).toBe(400);
    expect(b.store.getSession(session.id).toolGroups).toBeUndefined();
  });

  it('cannot upgrade a shared screen to a launch grant over a link or restore it after revocation', async () => {
    const project = b.store.createProject(tmpdir(), 'screen grants');
    const session = b.store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });
    const phone = b.auth.issueDevice('phone').device.id;
    const screen = { toolGroups: [`device:${phone}`, `share-screen:${phone}`] };
    const open = { toolGroups: [...screen.toolGroups, `share-open:${phone}`] };
    const local = `/api/sessions/${session.id}`;
    const linked = `/api/servers/${b.serverId}/sessions/${session.id}`;
    expect((await b.call('PATCH', local, screen)).status).toBe(200);
    expect((await a.call('PATCH', linked, open)).body.error?.code).toBe('INVALID_TOOL_GROUPS');
    expect((await b.call('PATCH', local, open)).status).toBe(200);
    expect((await a.call('PATCH', linked, open)).status).toBe(200);
    expect((await b.call('PATCH', local, screen)).status).toBe(200);
    expect((await a.call('PATCH', linked, open)).body.error?.code).toBe('INVALID_TOOL_GROUPS');
    expect(b.store.getSession(session.id).toolGroups).toEqual(screen.toolGroups);
    b.auth.revokeDevice(phone);
    expect((await b.call('PATCH', local, open)).body.error?.code).toBe('UNKNOWN_DEVICE');
    expect((await b.call('PATCH', local, { toolGroups: [] })).status).toBe(200);
  });

  async function sessionMcp(session: Session) {
    const spec = a.riffetMcp.server(session.id)!;
    const token = (JSON.parse(await readFile(spec.args[spec.args.indexOf('--credential') + 1]!, 'utf8')) as { credential: string }).credential;
    return async (method: string, params?: Record<string, unknown>) => {
      const response = await a.app.inject({
        method: 'POST',
        url: '/api/riffet-mcp',
        headers: { authorization: `Bearer ${token}` },
        payload: { method, params },
      });
      return response.json().result;
    };
  }

  it('routes browser calls only while both the owner grant and the peer opt-in hold', async () => {
    const plugin = 'riffet.browser', group = 'riffet.browser/browser';
    const project = a.store.createProject(tmpdir(), 'browser-local');
    await a.plugins.update(plugin, { enablement: 'on' });
    await b.plugins.update(plugin, { enablement: 'on' });
    const session = a.store.createSession({
      projectId: project.id, kind: 'native', backendId: 'codex', title: 'browser', toolGroups: [group, `server:${b.serverId}`],
    });
    const mcp = await sessionMcp(session);
    const tabs = () => mcp('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } });
    const live = `ws://127.0.0.1:${a.port}/api/integrations/${plugin}/channels/live`;
    const headers = { cookie: a.cookie, origin: a.base };
    const view = () => new WebSocket(`${live}?sessionId=${session.id}`, { headers });
    const panel = view();
    try {
      const [first] = await once(panel, 'message');
      expect(JSON.parse(String(first))).toMatchObject({ type: 'targets', options: [{ id: b.serverId }] });
      panel.send(JSON.stringify({ type: 'target', id: b.serverId }));
      expect((await once(panel, 'close'))[0]).toBe(4000);
      // A hand-picked unavailable machine must never fall back to A's own browser.
      expect(await tabs()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('LINK_FAILED') }] });
      await b.plugins.update(plugin, { settings: { linkedControl: 'true' } });
      const forwarded = new WebSocket(`ws://127.0.0.1:${a.port}/api/servers/${b.serverId}/integrations/${plugin}/channels/live?peerSession=${session.id}`, { headers });
      expect((await once(forwarded, 'close'))[0]).toBe(4403);
      const stale = await mcp('tools/call', { name: 'browser_act', arguments: { steps: [{ action: 'click', ref: 'e1' }] } });
      expect(stale).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('BROWSER_STALE_REF') }] });
      const result = await tabs();
      expect(JSON.parse(result.content[0].text)).toMatchObject({ tabs: [], untrusted: true });
      await b.plugins.update(plugin, { settings: { linkedControl: 'false' } });
      expect(await tabs()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('LINK_FAILED') }] });
      await b.plugins.update(plugin, { settings: { linkedControl: 'true' } });
      // Verify that the viewer and MCP calls share B's session, and that revocation
      // stops input on a socket which was already connected.
      const viewer = view();
      const messages = on(viewer, 'message', { close: ['close'], signal: AbortSignal.timeout(5000) });
      const receive = async (type: string) => {
        for (;;) {
          const { done, value } = await messages.next();
          if (done) throw new Error(`Closed before ${type}`);
          const msg = JSON.parse(String(value[0]));
          expect(['library', 'visit', 'icons']).not.toContain(msg.type);
          if (msg.type === type) return msg;
        }
      };
      try {
        await receive('state');
        viewer.send(JSON.stringify({ type: 'takeOver' }));
        const { pending } = await receive('state');
        expect(pending.kind).toBe('handoff');
        expect(await tabs()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('BROWSER_HANDOFF_PENDING') }] });
        viewer.send(JSON.stringify({ type: 'done', id: pending.id }));
        expect((await receive('state')).pending).toBeUndefined();
        expect((await a.call('PATCH', `/api/sessions/${session.id}`, { toolGroups: [group] })).status).toBe(200);
        viewer.send(JSON.stringify({ type: 'takeOver' }));
        expect((await receive('error')).code).toBe('LINK_FAILED');
      } finally { viewer.close(); }
      expect(await tabs()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('LINK_NOT_ALLOWED') }] });
      // A normal client cannot impersonate a linked server with just the peer query parameter.
      const forged = new WebSocket(`${live}?peerSession=${session.id}`, { headers });
      expect((await once(forged, 'close'))[0]).toBe(4403);
    } finally {
      panel.close();
      await a.plugins.update(plugin, { enablement: 'off' });
      await b.plugins.update(plugin, { enablement: 'off', settings: { linkedControl: null } });
    }
  }, 20_000);

  it('lets the host grant and revoke remote tools on a session opened from the peer', async () => {
    const project = a.store.createProject(tmpdir(), 'local');
    const session = a.store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', title: 'remote mcp', origin: { kind: 'link', serverId: b.serverId } });
    const mcp = await sessionMcp(session);

    // By default, no remote tools are injected into ordinary conversations.
    const initial = await mcp('tools/list') as { tools: Array<{ name: string }> };
    expect(initial.tools.map(t => t.name)).not.toContain('remote_exec');

    // Granting server B exposes `remote_list` and `remote_exec` scoped strictly to B.
    const granted = await a.call('PATCH', `/api/sessions/${session.id}`, { toolGroups: [`server:${b.serverId}`] });
    expect(granted.status, JSON.stringify(granted.body)).toBe(200);
    expect(a.store.getSession(session.id).origin).toEqual(session.origin);
    const listed = await mcp('tools/list') as { tools: Array<{ name: string }> };
    expect(listed.tools.map(t => t.name)).toEqual(expect.arrayContaining(['remote_list', 'remote_exec']));

    const remotes = await mcp('tools/call', { name: 'remote_list', arguments: {} }) as { structuredContent?: { servers: Array<{ id: string; alias: string }> } };
    expect(remotes.structuredContent?.servers).toHaveLength(1);
    const peer = remotes.structuredContent!.servers[0]!;
    expect(peer.id).toBe(b.serverId);
    expect(peer.alias).toBeTruthy();

    const ran = await mcp('tools/call', { name: 'remote_exec', arguments: { server: peer.alias, command: 'printf from-mcp' } }) as { isError?: boolean; structuredContent?: { stdout: string; exitCode: number } };
    expect(ran.isError).not.toBe(true);
    expect(ran.structuredContent).toMatchObject({ stdout: 'from-mcp', exitCode: 0 });

    // Calling a server outside the conversation's grant is rejected by the server whitelist.
    const denied = await mcp('tools/call', { name: 'remote_exec', arguments: { server: 'ungranted-box', command: 'echo hi' } }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(denied.isError).toBe(true);
    expect(denied.content[0]?.text).toContain('REMOTE_NOT_ALLOWED');

    // Removing the grant stops subsequent tool calls immediately without restarting the CLI.
    await a.call('PATCH', `/api/sessions/${session.id}`, { toolGroups: [] });
    const revoked = await mcp('tools/call', { name: 'remote_exec', arguments: { server: peer.alias, command: 'echo hi' } }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(revoked.isError).toBe(true);
    expect(revoked.content[0]?.text).toContain('TOOL_NOT_AVAILABLE');
  }, 20_000);

  it('manages remote jobs with env/argv/stdin, head+tail preview, remote_read grep/offset/tail, remote_stop and session isolation', async () => {
    const project = a.store.createProject(tmpdir(), 'jobs-local');
    const makeMcp = async (title: string) => {
      const session = a.store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude', title });
      await a.call('PATCH', `/api/sessions/${session.id}`, { toolGroups: [`server:${b.serverId}`] });
      const spec = a.riffetMcp.server(session.id)!;
      const token = (JSON.parse(await readFile(spec.args[spec.args.indexOf('--credential') + 1]!, 'utf8')) as { credential: string }).credential;
      return async (name: string, args: Record<string, unknown>) => {
        const response = await a.app.inject({
          method: 'POST',
          url: '/api/riffet-mcp',
          headers: { authorization: `Bearer ${token}` },
          payload: { method: 'tools/call', params: { name, arguments: args } },
        });
        return response.json().result as { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
      };
    };

    const mcpA = await makeMcp('jobs-a');
    const mcpB = await makeMcp('jobs-b');

    // Environment & capability discovery via remote_list.
    const info = await mcpA('remote_list', {});
    const peer = (info.structuredContent?.servers as Array<Record<string, unknown>>)?.[0];
    expect(peer?.capabilities).toEqual(expect.arrayContaining(['exec-jobs-v1']));
    expect((peer?.env as Record<string, unknown>)?.defaultShell).toBeTruthy();

    // Direct argv + env + stdin (including newline-only stdin preservation).
    const direct = await mcpA('remote_exec', {
      server: b.serverId,
      argv: [process.execPath, '-e', 'const fs=require("fs"); process.stdout.write(process.env.GREETING + ":" + fs.readFileSync(0,"utf8"));'],
      env: { GREETING: 'hi' },
      stdin: 'world\n',
    });
    expect(direct.isError).not.toBe(true);
    expect(direct.structuredContent).toMatchObject({ status: 'exited', exitCode: 0, stdout: 'hi:world\n', stderr: '' });

    // >16 KiB output preserves both head and tail (never loses final compiler error) and supports offset/tail/grep + ANSI strip.
    const big = await mcpA('remote_exec', {
      server: b.serverId,
      argv: [process.execPath, '-e', [
        'console.log("HEAD_MARKER");',
        'process.stderr.write("different stream\\n");',
        'process.stdout.write("pad\\r\\n".repeat(60000));',
        'console.log("x{ 4}");',
        'for (let i = 0; i < 600; i++) console.log("pad line " + i + " " + "x".repeat(40));',
        'console.log("\\x1b[31mERROR: Build failed at SwiftFile.swift:42\\x1b[0m");',
        'console.log("TAIL_MARKER");',
      ].join('')],
    });
    expect(big.isError).not.toBe(true);
    const bigRes = big.structuredContent!;
    expect(bigRes.status).toBe('exited');
    expect(bigRes.omittedBytes as number).toBeGreaterThan(0);
    expect(String(bigRes.preview)).toContain('HEAD_MARKER');
    expect(String(bigRes.preview)).toContain('TAIL_MARKER');
    expect(String(bigRes.preview)).toContain('SwiftFile.swift:42');

    const bigJobId = String(bigRes.jobId);
    const grepped = await mcpA('remote_read', { server: b.serverId, jobId: bigJobId, mode: 'grep', pattern: 'SwiftFile\\.swift:\\d+', contextLines: 1 });
    expect(grepped.isError).not.toBe(true);
    expect(grepped.structuredContent?.matches).toBe(1);
    const grepText = String(grepped.structuredContent?.content);
    expect(grepText).toContain('ERROR: Build failed at SwiftFile.swift:42\nTAIL_MARKER\n');
    expect(grepText).not.toContain('\x1b[31m');
    // Lookbehind needs ECMAScript matching. Context, line endings and ANSI stripping must agree.
    const lookbehind = await mcpA('remote_read', {
      server: b.serverId, jobId: bigJobId, mode: 'grep', pattern: '(?<=at )SwiftFile\\.swift:\\d+', contextLines: 1,
    });
    expect(lookbehind.structuredContent).toEqual(grepped.structuredContent);
    const literal = await mcpA('remote_read', {
      server: b.serverId, jobId: bigJobId, mode: 'grep', pattern: 'x{ 4}', contextLines: 0,
    });
    expect(literal.structuredContent).toMatchObject({ matches: 1, content: 'x{ 4}\n' });
    for (const pattern of ['TAIL_MARKER', '(?:TAIL_MARKER)']) {
      const clipped = await mcpA('remote_read', {
        server: b.serverId, jobId: bigJobId, mode: 'grep', pattern, contextLines: 0, limitBytes: 5,
      });
      expect(clipped.structuredContent).toMatchObject({ matches: 1, content: 'TAIL\n', truncated: true });
    }

    const paged = await mcpA('remote_read', { server: b.serverId, jobId: bigJobId, mode: 'offset', offset: 0, limitBytes: 64 });
    expect(paged.isError).not.toBe(true);
    expect(String(paged.structuredContent?.content)).toContain('HEAD_MARKER');
    expect(paged.structuredContent?.eof).toBe(false);

    // Seek across multiple spool checkpoints. Stderr and frame headers never count as stdout bytes.
    const last = await mcpA('remote_read', { server: b.serverId, jobId: bigJobId, stream: 'stdout', tailLines: 1 });
    expect(last.structuredContent?.content).toBe('TAIL_MARKER\n');
    const suffix = await mcpA('remote_read', {
      server: b.serverId, jobId: bigJobId, stream: 'stdout', offset: Number(last.structuredContent?.totalBytes) - 'TAIL_MARKER\n'.length,
    });
    expect(suffix.structuredContent).toMatchObject({ content: 'TAIL_MARKER\n', eof: true });

    // Cross-session isolation: Session B cannot read or stop Session A's job.
    const foreign = await mcpB('remote_read', { server: b.serverId, jobId: bigJobId, mode: 'tail' });
    expect(foreign.isError).toBe(true);
    expect(foreign.content[0]?.text).toContain('REMOTE_JOB_NOT_FOUND');

    // Background launch (waitSeconds: 0) + remote_wait + remote_stop cleanly terminates process group.
    const bg = await mcpA('remote_exec', {
      server: b.serverId,
      command: 'sleep 0.3; echo DONE_BG',
      waitSeconds: 0,
      notifyOnExit: false,
    });
    expect(bg.isError).not.toBe(true);
    expect(bg.structuredContent?.status).toBe('running');
    const waited = await mcpA('remote_wait', { server: b.serverId, jobId: String(bg.structuredContent?.jobId), waitSeconds: 10 });
    expect(waited.isError).not.toBe(true);
    expect(waited.structuredContent).toMatchObject({ status: 'exited', exitCode: 0, stdout: 'DONE_BG\n' });

    const sleeper = await mcpA('remote_exec', { server: b.serverId, command: 'sleep 30', waitSeconds: 0, notifyOnExit: false });
    expect(sleeper.structuredContent?.status).toBe('running');
    const stopped = await mcpA('remote_stop', { server: b.serverId, jobId: String(sleeper.structuredContent?.jobId) });
    expect(stopped.isError).not.toBe(true);
    expect(stopped.structuredContent?.status).toBe('stopped');

    // Interactive PTY job (M3): tty:true + remote_input (interactive prompt + resize) via riffet-mux pty-stdio.
    if (muxExecutable()) {
      expect(peer?.capabilities).toEqual(expect.arrayContaining(['pty-jobs-v1']));
      const ptyJob = await mcpA('remote_exec', {
        server: b.serverId,
        argv: [process.execPath, '-e', [
          'const rl = require("readline").createInterface({ input: process.stdin, output: process.stdout });',
          'process.stdout.write("TTY=" + Boolean(process.stdout.isTTY) + " COLS=" + process.stdout.columns + "\\nPROMPT>");',
          'rl.once("line", line => { console.log("GOT:" + line.trim() + " NEWCOLS=" + process.stdout.columns); rl.close(); });',
        ].join('')],
        tty: { cols: 100, rows: 30 },
        waitSeconds: 0,
        notifyOnExit: false,
      });
      expect(ptyJob.isError, JSON.stringify(ptyJob)).not.toBe(true);
      expect(ptyJob.structuredContent?.tty).toBe(true);
      const ptyId = String(ptyJob.structuredContent?.jobId);

      // Wait until the prompt arrives, resize PTY, send interactive line, then wait for exit.
      const promptReady = await mcpA('remote_wait', { server: b.serverId, jobId: ptyId, waitSeconds: 10, fromOffset: 0 });
      expect(promptReady.isError).not.toBe(true);
      const fed = await mcpA('remote_input', { server: b.serverId, jobId: ptyId, resize: { cols: 132, rows: 40 }, data: 'hello-pty\n' });
      expect(fed.isError, JSON.stringify(fed)).not.toBe(true);

      const ptyDone = await mcpA('remote_wait', { server: b.serverId, jobId: ptyId, waitSeconds: 10 });
      expect(ptyDone.isError).not.toBe(true);
      expect(ptyDone.structuredContent?.status).toBe('exited');
      expect(ptyDone.structuredContent?.exitCode).toBe(0);
      const ptyOut = String(ptyDone.structuredContent?.stdout ?? ptyDone.structuredContent?.preview ?? '');
      expect(ptyOut).toContain('TTY=true COLS=100');
      expect(ptyOut).toContain('GOT:hello-pty');
    }
  }, 30_000);

  it('streams files with SHA-256 verification and runs 2-RTT delta directory sync with PAX paths, gitignore and symlink containment', async () => {
    const work = await mkdtemp(join(tmpdir(), 'riffet-remote-sync-'));
    try {
      const localSrc = join(work, 'local-src');
      const remoteDst = join(work, 'remote-dst');
      const localPulled = join(work, 'local-pulled');
      await mkdir(localSrc, { recursive: true });
      await mkdir(join(localSrc, 'node_modules', 'pkg'), { recursive: true });
      await mkdir(join(localSrc, 'ignored-dir'), { recursive: true });
      // >100-char nested path to exercise PAX extended tar headers.
      const deepRel = 'apps/mobile/shared/src/commonMain/kotlin/io/github/riffable/client/features/transcript/LongSwiftKotlinSourceFile.kt';
      await mkdir(join(localSrc, deepRel, '..'), { recursive: true });
      await writeFile(join(localSrc, '.gitignore'), 'ignored-dir/\n*.log\n');
      await writeFile(join(localSrc, 'ignored-dir', 'skip.txt'), 'skip');
      await writeFile(join(localSrc, 'debug.log'), 'skip');
      await writeFile(join(localSrc, 'node_modules', 'pkg', 'index.js'), 'skip');
      await writeFile(join(localSrc, 'hello.txt'), 'v1');
      await writeFile(join(localSrc, deepRel), 'package riffet\nval ok = true\n');
      // Escaping symlink must be skipped safely rather than leaking outside root.
      await symlink('/etc/hosts', join(localSrc, 'escape-link'));

      // Pre-populate target with an excluded cache dir (`build/`) that delete:true must preserve, plus one stale file.
      await mkdir(join(remoteDst, 'build'), { recursive: true });
      await writeFile(join(remoteDst, 'build', 'cached.o'), 'keep-cache');
      await writeFile(join(remoteDst, 'stale.txt'), 'remove-me');

      const project = a.store.createProject(work, 'sync-local');
      const session = a.store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude', title: 'sync-session' });
      await a.call('PATCH', `/api/sessions/${session.id}`, { toolGroups: [`server:${b.serverId}`] });
      const spec = a.riffetMcp.server(session.id)!;
      const token = (JSON.parse(await readFile(spec.args[spec.args.indexOf('--credential') + 1]!, 'utf8')) as { credential: string }).credential;
      const callTool = async (name: string, args: Record<string, unknown>) => {
        const response = await a.app.inject({
          method: 'POST',
          url: '/api/riffet-mcp',
          headers: { authorization: `Bearer ${token}` },
          payload: { method: 'tools/call', params: { name, arguments: args } },
        });
        return response.json().result as { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
      };

      // 1. Single-file binary push & pull over raw HTTP/2 tunnel with SHA-256 verification.
      const binSrc = join(work, 'sample.bin');
      const binRemote = join(work, 'remote-sample.bin');
      const binBack = join(work, 'pulled-sample.bin');
      const payload = Buffer.alloc(65_537);
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
      await writeFile(binSrc, payload);

      const pushed = await callTool('remote_transfer', { server: b.serverId, direction: 'push', localPath: binSrc, remotePath: binRemote });
      expect(pushed.isError, JSON.stringify(pushed)).not.toBe(true);
      expect(pushed.structuredContent?.bytes).toBe(payload.length);

      const noOverwrite = await callTool('remote_transfer', { server: b.serverId, direction: 'push', localPath: binSrc, remotePath: binRemote, overwrite: false });
      expect(noOverwrite.isError).toBe(true);
      expect(noOverwrite.content[0]?.text).toContain('FILE_EXISTS');

      const pulled = await callTool('remote_transfer', { server: b.serverId, direction: 'pull', localPath: binBack, remotePath: binRemote });
      expect(pulled.isError, JSON.stringify(pulled)).not.toBe(true);
      expect(pulled.structuredContent?.sha256).toBe(pushed.structuredContent?.sha256);
      expect(Buffer.compare(await readFile(binBack), payload)).toBe(0);

      // 2. 2-RTT directory sync push: honors .gitignore, PAX >100-char paths, skips escaping symlink, preserves build/ cache.
      const sync1 = await callTool('remote_sync', { server: b.serverId, direction: 'push', localDir: localSrc, remoteDir: remoteDst, delete: true });
      expect(sync1.isError, JSON.stringify(sync1)).not.toBe(true);
      expect(sync1.structuredContent?.filesTransferred).toBe(3); // .gitignore, hello.txt, deepRel
      expect(sync1.structuredContent?.filesDeleted).toBe(1); // stale.txt
      expect(sync1.structuredContent?.skippedSymlinks).toEqual(['escape-link']);
      expect(await readFile(join(remoteDst, deepRel), 'utf8')).toContain('val ok = true');
      expect(await readFile(join(remoteDst, 'build', 'cached.o'), 'utf8')).toBe('keep-cache');
      await expect(readFile(join(remoteDst, 'stale.txt'), 'utf8')).rejects.toThrow();
      await expect(readFile(join(remoteDst, 'debug.log'), 'utf8')).rejects.toThrow();

      // 3. Changed timestamps force source and target hashes without resending identical content.
      for (const rel of ['hello.txt', deepRel]) await utimes(join(remoteDst, rel), 1, 1);
      const syncNoop = await callTool('remote_sync', { server: b.serverId, direction: 'push', localDir: localSrc, remoteDir: remoteDst });
      expect(syncNoop.isError).not.toBe(true);
      expect(syncNoop.structuredContent?.filesTransferred).toBe(0);

      await writeFile(join(localSrc, 'hello.txt'), 'v2-updated');
      const syncDelta = await callTool('remote_sync', { server: b.serverId, direction: 'push', localDir: localSrc, remoteDir: remoteDst });
      expect(syncDelta.isError).not.toBe(true);
      expect(syncDelta.structuredContent?.filesTransferred).toBe(1);
      expect(await readFile(join(remoteDst, 'hello.txt'), 'utf8')).toBe('v2-updated');

      // 4. Reverse pull sync brings remote directory contents to localPulled.
      await writeFile(join(remoteDst, 'artifact.txt'), 'built-on-mac');
      const syncPull = await callTool('remote_sync', { server: b.serverId, direction: 'pull', localDir: localPulled, remoteDir: remoteDst });
      expect(syncPull.isError, JSON.stringify(syncPull)).not.toBe(true);
      expect(await readFile(join(localPulled, 'artifact.txt'), 'utf8')).toBe('built-on-mac');
      expect(await readFile(join(localPulled, 'hello.txt'), 'utf8')).toBe('v2-updated');
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }, 30_000);

  it('refuses the direction the other side did not allow', async () => {
    const reverse = await b.call('GET', `/api/servers/${a.serverId}/projects`);
    expect(reverse.status).toBe(403);
    expect(reverse.body.error?.code).toBe('LINK_NOT_ALLOWED');
  });

  it('stops serving at once when inbound is switched off', async () => {
    expect((await b.call('PATCH', `/api/links/${a.serverId}`, { webLogin: true })).status).toBe(200);
    const off = await b.call('PATCH', `/api/links/${a.serverId}`, { inbound: false });
    expect(off.body).toMatchObject({ link: { webLogin: false } });
    expect((await b.call('PATCH', `/api/links/${a.serverId}`, { webLogin: true })).status).toBe(403);
    expect(off.status).toBe(200);
    const denied = await a.call('GET', `/api/servers/${b.serverId}/projects`);
    expect(denied.status).toBe(403);
    await until(async () => (await a.call<{ servers: Array<{ id: string; outbound: boolean }> }>('GET', '/api/servers')).body.servers.find(server => server.id === b.serverId)?.outbound === false);
    await b.call('PATCH', `/api/links/${a.serverId}`, { inbound: true });
    await until(async () => (await a.call('GET', `/api/servers/${b.serverId}/projects`)).status === 200);
  });

  it('survives an unpaired caller that resets its streams', async () => {
    // The tunnel endpoint is public: any certificate gets through TLS, and a reset stream must not stop the process.
    for (const query of ['role=primary', 'role=primary&join=not-an-invite']) {
      const socket = new WebSocket(`ws://127.0.0.1:${b.port}/api/links/tunnel?${query}`);
      await new Promise<void>((resolve, reject) => { socket.once('open', () => resolve()); socket.once('error', reject); });
      const { socket: tlsSocket } = await secure(createWebSocketStream(socket), createLinkIdentity('stranger'), 'client');
      const session = http2.connect('http://riffet.link', { createConnection: () => plain(tlsSocket) as never });
      session.on('error', () => undefined);
      for (const method of ['POST', 'CONNECT']) {
        for (const code of [http2.constants.NGHTTP2_INTERNAL_ERROR, http2.constants.NGHTTP2_NO_ERROR]) {
          const stream = session.request(method === 'CONNECT' ? { ':method': 'CONNECT', ':authority': 'riffet.link:80' } : { ':method': 'POST', ':path': '/_link/hello' });
          stream.on('error', () => undefined);
          stream.close(code);
        }
      }
      await new Promise(resolve => setTimeout(resolve, 200));
      session.destroy(); socket.terminate();
    }
    expect((await fetch(`${b.base}/health`)).status).toBe(200);
  });

  it('survives a paired peer closing CONNECT streams before the server responds', async () => {
    // Closing a stream with NGHTTP2_NO_ERROR right after opening it (e.g. a cancelled browser preconnect during an
    // event-loop stall) can deliver `stream.closed === true` with `stream.destroyed === false` to `server.on('stream')`.
    const opened: Array<ReturnType<typeof a.links.open>> = [];
    for (let i = 0; i < 8; i++) {
      const tunnel = a.links.open(b.serverId);
      tunnel.on('error', () => undefined);
      opened.push(tunnel);
    }
    for (const tunnel of opened) tunnel.destroy();
    await new Promise(resolve => setTimeout(resolve, 200));
    expect((await a.call('GET', `/api/servers/${b.serverId}/projects`)).status).toBe(200);
  });

  it('tunnels loopback TCP streams through the link, audits them, and enforces inbound and port bounds', async () => {
    const echo = net.createServer(socket => { socket.pipe(socket); });
    await new Promise<void>(resolve => echo.listen({ host: '127.0.0.1', port: 0 }, () => resolve()));
    const echoPort = (echo.address() as AddressInfo).port;
    try {
      // Invalid ports are rejected locally.
      expect(() => a.links.openLoopback(b.serverId, 0)).toThrow(/port/i);
      expect(() => a.links.openLoopback(b.serverId, 70_000)).toThrow(/port/i);
      // B cannot tunnel into A while A's inbound is off.
      expect(() => b.links.openLoopback(a.serverId, echoPort)).toThrow(/does not allow/i);

      // A can tunnel to B's loopback echo server through the mTLS + HTTP/2 link.
      const tunnel = a.links.openLoopback(b.serverId, echoPort);
      const reply = await new Promise<string>((resolve, reject) => {
        let out = '';
        tunnel.on('data', chunk => {
          out += chunk.toString('utf8');
          if (out.includes('pong-over-link')) resolve(out);
        });
        tunnel.once('error', reject);
        tunnel.write('pong-over-link');
      });
      expect(reply).toBe('pong-over-link');

      const audit = await b.call<{ entries: Array<{ method: string; path: string; status: number }> }>('GET', `/api/links/${a.serverId}/audit`);
      expect(audit.body.entries.some(entry => entry.method === 'CONNECT' && entry.path === `loopback:${echoPort}` && entry.status === 200)).toBe(true);

      // Turning off B's inbound closes active loopback streams immediately.
      const closed = new Promise<void>(resolve => tunnel.once('close', () => resolve()));
      expect((await b.call('PATCH', `/api/links/${a.serverId}`, { inbound: false })).status).toBe(200);
      await closed;
      expect((await b.call('PATCH', `/api/links/${a.serverId}`, { inbound: true })).status).toBe(200);
      await until(async () => (await a.call<{ links: Array<{ outbound: boolean }> }>('GET', '/api/links')).body.links[0]?.outbound === true);

      // Connecting to B's own listening port via loopback is blocked (403) to prevent policy bypass.
      const selfAttempt = a.links.openLoopback(b.serverId, b.port);
      await expect(new Promise<void>((resolve, reject) => {
        selfAttempt.once('error', reject);
        selfAttempt.once('close', () => resolve());
      })).rejects.toThrow(/refused loopback tunnel/i);
      const selfAudit = await b.call<{ entries: Array<{ method: string; path: string; status: number }> }>('GET', `/api/links/${a.serverId}/audit`);
      expect(selfAudit.body.entries.some(entry => entry.method === 'CONNECT' && entry.path === `loopback:${b.port}` && entry.status === 403)).toBe(true);

      // Connecting to an unused loopback port returns an error on the tunnel rather than hanging.
      const deadServer = net.createServer();
      await new Promise<void>(resolve => deadServer.listen({ host: '127.0.0.1', port: 0 }, () => resolve()));
      const closedPort = (deadServer.address() as AddressInfo).port;
      await new Promise<void>(resolve => deadServer.close(() => resolve()));
      const refused = a.links.openLoopback(b.serverId, closedPort);
      await expect(new Promise<void>((resolve, reject) => {
        refused.once('error', reject);
        refused.once('close', () => resolve());
      })).rejects.toThrow(/did not accept connection/i);

      // openLoopbackReady waits for :status 200 and rejects cleanly on 403 / 502 before WS upgrade.
      const readyTunnel = await a.links.openLoopbackReady(b.serverId, echoPort);
      const readyReply = await new Promise<string>((resolve, reject) => {
        readyTunnel.once('data', chunk => resolve(chunk.toString('utf8')));
        readyTunnel.once('error', reject);
        readyTunnel.write('ready-ping');
      });
      expect(readyReply).toBe('ready-ping');
      readyTunnel.destroy();
      await expect(a.links.openLoopbackReady(b.serverId, b.port)).rejects.toMatchObject({ statusCode: 403, code: 'LINK_NOT_ALLOWED' });
      await expect(a.links.openLoopbackReady(b.serverId, closedPort)).rejects.toMatchObject({ statusCode: 502, code: 'LINK_LOOPBACK_FAILED' });

      // Legacy v3 peers without `link-loopback-v1` must be rejected with 501 before opening CONNECT.
      const peerRecord = a.links['records'].get(b.serverId)!;
      const savedFeatures = peerRecord.protocol!.features;
      peerRecord.protocol = { ...peerRecord.protocol!, features: savedFeatures.filter(f => f !== 'link-loopback-v1') };
      try {
        expect(() => a.links.openLoopback(b.serverId, echoPort)).toThrow(/does not support loopback/i);
        await expect(a.links.openLoopbackReady(b.serverId, echoPort)).rejects.toMatchObject({ statusCode: 501, code: 'LINK_LOOPBACK_UNSUPPORTED' });
      } finally {
        peerRecord.protocol = { ...peerRecord.protocol!, features: savedFeatures };
      }
    } finally {
      await new Promise<void>(resolve => echo.close(() => resolve()));
    }
  });

  it('enforces granular inbound tiers (read, chat, full) across HTTP routes and loopback tunnels', async () => {
    const echo = net.createServer(socket => { socket.pipe(socket); });
    await new Promise<void>(resolve => echo.listen({ host: '127.0.0.1', port: 0 }, () => resolve()));
    const echoPort = (echo.address() as AddressInfo).port;
    const peer = `/api/servers/${b.serverId}`;
    try {
      // Open an active loopback tunnel under full tier, then downgrade to read — the tunnel must close at once.
      const liveTunnel = a.links.openLoopback(b.serverId, echoPort);
      await new Promise<void>((resolve, reject) => {
        liveTunnel.once('data', () => resolve());
        liveTunnel.once('error', reject);
        liveTunnel.write('hi');
      });
      const downgradedClose = new Promise<void>(resolve => liveTunnel.once('close', () => resolve()));

      // Tier: read — reads work, chat/exec/loopback fail with 403.
      b.links.update(a.serverId, { inboundLevel: 'read' });
      await downgradedClose;
      await until(async () => (await a.call<{ servers: Array<{ id: string; outbound: boolean; outboundLevel?: string }> }>('GET', '/api/servers')).body.servers.find(s => s.id === b.serverId)?.outboundLevel === 'read');

      expect((await a.call('GET', `${peer}/projects`)).status).toBe(200);
      expect((await a.call('GET', `${peer}/remote/info`)).status).toBe(200);

      const chatDenied = await a.call('POST', `${peer}/projects`, { cwd: tmpdir() });
      expect([chatDenied.status, chatDenied.body.error?.code]).toEqual([403, 'CAPABILITY_REQUIRED']);

      const execDenied = await a.call('POST', `${peer}/remote/exec`, { command: 'true' });
      expect([execDenied.status, execDenied.body.error?.code]).toEqual([403, 'CAPABILITY_REQUIRED']);

      const loopbackReadDenied = a.links.openLoopback(b.serverId, echoPort);
      await expect(new Promise<void>((resolve, reject) => {
        loopbackReadDenied.once('error', reject);
        loopbackReadDenied.once('close', () => resolve());
      })).rejects.toThrow(/refused loopback tunnel/i);

      // Tier: chat — reads and chat work, exec and loopback still fail with 403.
      b.links.update(a.serverId, { inboundLevel: 'chat' });
      await until(async () => (await a.call<{ servers: Array<{ id: string; outboundLevel?: string }> }>('GET', '/api/servers')).body.servers.find(s => s.id === b.serverId)?.outboundLevel === 'chat');

      expect((await a.call('GET', `${peer}/projects`)).status).toBe(200);
      expect((await a.call('POST', `${peer}/projects`, { cwd: tmpdir() })).status).toBeLessThan(300);

      const execDeniedChat = await a.call('POST', `${peer}/remote/exec`, { command: 'true' });
      expect([execDeniedChat.status, execDeniedChat.body.error?.code]).toEqual([403, 'CAPABILITY_REQUIRED']);

      const loopbackChatDenied = a.links.openLoopback(b.serverId, echoPort);
      await expect(new Promise<void>((resolve, reject) => {
        loopbackChatDenied.once('error', reject);
        loopbackChatDenied.once('close', () => resolve());
      })).rejects.toThrow(/refused loopback tunnel/i);

      // Tier: full — exec and loopback succeed again.
      b.links.update(a.serverId, { inboundLevel: 'full' });
      await until(async () => (await a.call<{ servers: Array<{ id: string; outboundLevel?: string }> }>('GET', '/api/servers')).body.servers.find(s => s.id === b.serverId)?.outboundLevel === 'full');
      expect((await a.call('POST', `${peer}/remote/exec`, { command: 'true' })).status).toBe(200);
      const restored = a.links.openLoopback(b.serverId, echoPort);
      const echoed = await new Promise<string>((resolve, reject) => {
        restored.once('data', chunk => resolve(chunk.toString('utf8')));
        restored.once('error', reject);
        restored.write('ok');
      });
      expect(echoed).toBe('ok');
      restored.destroy();
    } finally {
      b.links.update(a.serverId, { inboundLevel: 'full' });
      await new Promise<void>(resolve => echo.close(() => resolve()));
    }
  }, 20_000);

  it('ends the link on both sides when one removes it', async () => {
    const removed = await b.call('DELETE', `/api/links/${a.serverId}`);
    expect(removed.status).toBe(200);
    await until(async () => (await a.call<{ links: Array<{ state: string }> }>('GET', '/api/links')).body.links[0]?.state === 'removed');
    const after = await a.call('GET', `/api/servers/${b.serverId}/projects`);
    expect(after.status).toBe(404);
  });

  it('links again after either side ended the link', async () => {
    const relink = async () => {
      const invite = await b.call<{ link: string }>('POST', '/api/links/invites', { url: b.base, inbound: true });
      const joined = await a.call('POST', '/api/links/join', { link: invite.body.link, inbound: false });
      expect(joined.status, JSON.stringify(joined.body)).toBe(200);
      await until(async () => (await a.call<{ links: Array<{ state: string }> }>('GET', '/api/links')).body.links[0]?.state === 'online');
    };
    // B ended it in the previous case; now the joiner ends it, which leaves B holding the record the peer removed.
    await relink();
    expect((await a.call('DELETE', `/api/links/${b.serverId}`)).status).toBe(200);
    await until(async () => (await b.call<{ links: Array<{ state: string }> }>('GET', '/api/links')).body.links[0]?.state === 'removed');
    await relink();
    expect((await a.call('GET', `/api/servers/${b.serverId}/projects`)).status).toBe(200);
  }, 30_000);
});

describe('browser link pairing', () => {
  afterAll(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

  it('completes only the verified request from its initiating browser and server', async () => {
    const source = await boot(), peer = await boot('localhost'), unrelated = await boot();
    const browser = (server: Booted) => ({ origin: server.base });
    const params = (url: string) => Object.fromEntries(new URLSearchParams(new URL(url).hash.slice(1)));
    const path = '/api/links/browser';
    expect((await source.call('POST', path + '/start', { peerOrigin: 'http://192.0.2.2:4337', inbound: false }, browser(source))).body.error?.code).toBe('LINK_INSECURE_TRANSPORT');
    expect((await source.call('POST', path + '/start', { peerOrigin: `http://127.0.0.1:${peer.port}`, inbound: false }, browser(source))).body.error?.code).toBe('INVALID_LINK_URL');
    const start = await source.call<{ url: string }>('POST', path + '/start', { peerOrigin: peer.base, inbound: false }, browser(source));
    expect(start.status).toBe(200);
    const intent = params(start.body.url);
    expect(new URL(start.body.url).pathname).toBe('/link/authorize');
    expect(new URL(start.body.url).search).toBe('');
    expect((await peer.call('POST', path + '/challenge', { ...intent, kind: 'authorize', returnOrigin: 'https://example.org' }, browser(peer))).body.error?.code).toBe('INVALID_LINK_URL');
    const authorize = await peer.call<{ compareUrl: string }>('POST', path + '/challenge', { ...intent, kind: 'authorize' }, browser(peer));
    expect(authorize.status).toBe(200);
    const challenge = params(authorize.body.compareUrl);
    expect((await source.call('POST', path + '/challenge', { ...challenge, kind: 'compare', peerOrigin: unrelated.base }, browser(source))).body.error?.code).toBe('LINK_MISMATCH');
    const compared = await source.call<{ verificationCode: string }>('POST', path + '/challenge', { ...challenge, kind: 'compare' }, browser(source));
    expect(compared.status).toBe(200);

    expect((await peer.call('POST', path + '/approve', { ...intent, verificationCode: `x${compared.body.verificationCode}`, inbound: true }, browser(peer))).body.error?.code).toBe('LINK_MISMATCH');
    const approved = await peer.call<{ url: string }>('POST', path + '/approve', { ...intent, verificationCode: compared.body.verificationCode, inbound: true }, browser(peer));
    expect(approved.status).toBe(200);
    const finish = params(approved.body.url);
    expect(new URL(approved.body.url).origin).toBe(source.base);
    expect(new URL(approved.body.url).search).toBe('');
    const rejected = await unrelated.call('POST', '/api/links/join', { link: finish.invite, inbound: false });
    expect(rejected.body.error?.code).toBe('LINK_MISMATCH');

    const token = (await readFile(join(source.stateDir, 'access-token'), 'utf8')).trim();
    const other = await fetch(source.base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
    const cookie = other.headers.getSetCookie().map(value => value.split(';')[0]).find(value => value?.startsWith('cw_session='))!;
    const { csrfToken } = await other.json() as { csrfToken: string };
    const wrongBrowser = await source.call('POST', path + '/finish', finish, { ...browser(source), cookie, 'x-csrf-token': csrfToken });
    expect(wrongBrowser.body.error?.code).toBe('LINK_EXPIRED');
    const joined = await source.call<{ link: { serverId: string; inbound: boolean; outbound: boolean } }>('POST', path + '/finish', finish, browser(source));
    expect(joined.status, JSON.stringify(joined.body)).toBe(200);
    expect(joined.body.link).toMatchObject({ serverId: peer.serverId, inbound: false, outbound: true });
    expect((await source.call('POST', path + '/finish', finish, browser(source))).body.error?.code).toBe('LINK_EXPIRED');
    expect((await source.call('POST', `/api/servers/${peer.serverId}/links/browser/approve`, {}, browser(source))).body.error?.code).toBe('LINK_FORBIDDEN');
  }, 30_000);
});

describe('gate link transport', () => {
  afterAll(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

  it('exposes gate status/control routes, joins over gate with WS fallback, syncs allowlist, and never leaks gatePsk', async () => {
    const a = await boot(), b = await boot();
    const { createSocket } = await import('node:dgram');
    const udpPort = await new Promise<number>((resolve, reject) => {
      const s = createSocket('udp4');
      s.once('error', reject);
      s.bind(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    });

    const initialGate = await b.call<{ available: boolean; staticPub?: string; peers: number; runningMode?: string }>('GET', '/api/links/gate');
    expect(initialGate.status).toBe(200);
    expect(initialGate.body.staticPub).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(initialGate.body.peers).toBe(0);

    const selfRes = await b.call<{ self: { gate?: { staticPub?: string } } }>('GET', '/api/links');
    expect(selfRes.body.self.gate?.staticPub).toBe(initialGate.body.staticPub);

    expect((await b.call('POST', '/api/links/gate', { action: 'bogus' })).status).toBe(400);
    expect((await b.call('POST', '/api/links/gate', { action: 'start', mode: 'udp', listenAddr: 'bad-addr' })).status).toBe(400);

    if (gateExecutable()) {
      const started = await b.call<{ runningMode?: string; listenAddr?: string }>('POST', '/api/links/gate', {
        action: 'start',
        mode: 'udp',
        listenAddr: `127.0.0.1:${udpPort}`,
      });
      expect(started.status, JSON.stringify(started.body)).toBe(200);
      expect(started.body.runningMode).toBe('udp');
      expect(started.body.listenAddr).toBe(`127.0.0.1:${udpPort}`);
      expect(b.links.gateListenPort()).toBe(udpPort);
      expect(b.links.gateListenPorts()).toContain(udpPort);
      expect(b.links.gateListenPorts().length).toBeGreaterThanOrEqual(2);
    }

    // --gate without --url is rejected with an actionable error to prevent initial-pairing deadlock.
    const gateOnly = await b.call('POST', '/api/links/invites', {
      inbound: true,
      gateEndpoint: `127.0.0.1:${udpPort}`,
      gateMode: 'udp',
    });
    expect([gateOnly.status, gateOnly.body.error?.code]).toEqual([400, 'LINK_ADDRESS_REQUIRED']);

    const invite = await b.call<{ link: string }>('POST', '/api/links/invites', {
      url: b.base,
      inbound: true,
      gateEndpoint: `127.0.0.1:${udpPort}`,
      gateMode: 'udp',
    });
    expect(invite.status).toBe(200);
    const decoded = decodeInvite(invite.body.link);
    expect(decoded.gate).toEqual({
      mode: 'udp',
      endpoint: `127.0.0.1:${udpPort}`,
      staticPub: initialGate.body.staticPub,
    });

    const joined = await a.call<{ link: Record<string, unknown> & { serverId: string; transport: string; gate?: { mode: string; endpoint: string; peerStaticPub: string; fallbackUrl?: string } } }>(
      'POST',
      '/api/links/join',
      { link: invite.body.link, inbound: false, transport: 'gate' },
    );
    expect(joined.status, JSON.stringify(joined.body)).toBe(200);
    expect(joined.body.link.transport).toBe('gate');
    expect(joined.body.link.gate).toEqual({
      mode: 'udp',
      endpoint: `127.0.0.1:${udpPort}`,
      peerStaticPub: initialGate.body.staticPub,
      fallbackUrl: b.base,
    });
    expect(joined.body.link.gatePsk).toBeUndefined();

    await until(async () => (await a.call<{ links: Array<{ state: string }> }>('GET', '/api/links')).body.links[0]?.state === 'online');

    // Verify PSK is never exposed in GET /api/links on either server, while peer allowlist is synced on acceptor B.
    const aLinks = await a.call<{ links: Array<Record<string, unknown>> }>('GET', '/api/links');
    const bLinks = await b.call<{ links: Array<Record<string, unknown>> }>('GET', '/api/links');
    expect(aLinks.body.links[0]?.gatePsk).toBeUndefined();
    expect(bLinks.body.links[0]?.gatePsk).toBeUndefined();
    const bGateAfter = await b.call<{ peers: number }>('GET', '/api/links/gate');
    expect(bGateAfter.body.peers).toBe(1);

    // Forwarded API calls work over the gate link, and /api/links/gate is denied over links.
    expect((await a.call('GET', `/api/servers/${b.serverId}/projects`)).status).toBe(200);
    expect((await a.call('GET', `/api/servers/${b.serverId}/links/gate`)).body.error?.code).toBe('LINK_FORBIDDEN');
    expect((await a.call('POST', `/api/servers/${b.serverId}/links/gate`, { action: 'stop' })).body.error?.code).toBe('LINK_FORBIDDEN');

    if (gateExecutable()) {
      const stopped = await b.call<{ runningMode?: string }>('POST', '/api/links/gate', { action: 'stop' });
      expect(stopped.status).toBe(200);
      expect(stopped.body.runningMode).toBeUndefined();
    }
  }, 30_000);
});
