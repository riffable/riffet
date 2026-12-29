import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createApp } from './app.js';
import { CLIENT_FEATURES_HEADER, DEFAULT_QUICK_CHAT_PRESETS } from '../../../packages/contracts/src/index.js';
import { Store } from './store.js';
import { JournalSessionDeleted, laneKey } from './journal/journal.js';
import { seedRun } from './store/testing.js';
import { createAppHarness } from '../../../tests/helpers/app-harness.js';

const { boot, cleanups, cleanup } = createAppHarness();
afterEach(cleanup);

describe('API authentication boundary', () => {
  it('authorizes native preview subresources without granting other APIs or drafts', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-preview-auth-'));
    const { app, auth } = await createApp({ stateDir, token: 'x'.repeat(32), cliPath: '/nonexistent/cursor-agent' });
    cleanups.push(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); });
    const draftId = 'a'.repeat(32);
    const otherId = 'b'.repeat(32);
    for (const id of [draftId, otherId]) {
      const root = join(stateDir, 'shares', 'drafts', id);
      await mkdir(join(root, 'public', 'data'), { recursive: true });
      await writeFile(join(root, 'draft.json'), JSON.stringify({ id, sessionId: 'session', capturedAt: new Date().toISOString() }));
      await writeFile(join(root, 'public', 'index.html'), '<html><head></head><body></body></html>');
      await writeFile(join(root, 'public', 'data', 'session.json'), '{"format":"riffet-share-v1"}');
    }
    const { device, token } = auth.issueDevice('Mac');
    const host = { host: '127.0.0.1:4317' };
    const url = `/api/shares/drafts/${draftId}/files/`;
    const initial = await app.inject({ url: url + 'index.html', headers: { ...host, authorization: `Bearer ${token}`, 'x-riffet-share-preview': '1' } });
    expect(initial.statusCode).toBe(200);
    expect(initial.body).toContain('name="riffet-share-preview"');
    const cookie = String(initial.headers['set-cookie']).split(';')[0]!;
    expect(cookie).toMatch(/^wkn_share_preview=/);
    expect(initial.headers['set-cookie']).toContain('Max-Age=600');
    const plainBearer = await app.inject({ url: url + 'index.html', headers: { ...host, authorization: `Bearer ${token}` } });
    expect(plainBearer.headers['set-cookie']).toBeUndefined();
    for (const method of ['GET', 'HEAD'] as const) {
      const asset = await app.inject({ method, url: url + 'data/session.json', headers: { ...host, cookie } });
      expect(asset.statusCode).toBe(200);
    }
    for (const denied of ['/api/settings', `/api/shares/drafts/${otherId}/files/index.html`, url + '../draft.json', url + '%2e%2e/draft.json', url + 'data%2f..%2f..%2fdraft.json']) {
      expect((await app.inject({ url: denied, headers: { ...host, cookie } })).statusCode).toBeGreaterThanOrEqual(400);
    }
    expect((await app.inject({ method: 'POST', url: '/api/sessions/session/share', headers: { ...host, cookie }, payload: { draftId } })).statusCode).toBe(401);
    auth.revokeDevice(device.id);
    expect((await app.inject({ url: url + 'data/session.json', headers: { ...host, cookie } })).statusCode).toBe(401);
  });

  async function bootGuarded() {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-guard-'));
    const { app } = await createApp({ stateDir, token: 'x'.repeat(32), cliPath: '/nonexistent/cursor-agent' });
    cleanups.push(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); });
    return app;
  }
  const host = { host: '127.0.0.1' };

  it('guards percent-encoded spellings of API routes', async () => {
    const app = await bootGuarded();
    for (const url of ['/api/settings', '/%61pi/settings', '/%61%70%69/settings', '/api/%73ettings', '/api/projects/x/file?path=/etc/hosts']) {
      const response = await app.inject({ method: 'GET', url, headers: host });
      expect(response.statusCode, url).toBe(401);
    }
    const write = await app.inject({ method: 'POST', url: '/%61pi/projects', headers: host, payload: { cwd: tmpdir() } });
    expect(write.statusCode).toBe(401);
    // Public routes stay public whichever way they are spelled.
    expect((await app.inject({ method: 'GET', url: '/%61pi/auth/status', headers: host })).statusCode).toBe(200);
  });

  it('classifies every registered API route by the capability it requires', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-access-'));
    const { app, registeredRoutes } = await createApp({ stateDir, token: 'x'.repeat(32), cliPath: '/nonexistent/cursor-agent' });
    cleanups.push(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); });
    await app.ready();
    const { classifyRoute } = await import('./access/capabilities.js');
    const missing = registeredRoutes.filter(route => route.url.startsWith('/api/') && !['HEAD', 'OPTIONS'].includes(route.method) && !classifyRoute(route.method, route.url));
    expect([...new Set(missing.map(route => `${route.method} ${route.url}`))]).toEqual([]);
  });

  it('takes a webhook delivery without a session, on its signature alone, and refuses one through a link', async () => {
    const { app, call } = await boot(undefined, undefined, undefined, true);
    const created = await call('POST', '/api/webhooks', { name: 'CI', verification: 'token' });
    expect(created.statusCode).toBe(201);
    const { endpoint, secret } = created.json() as { endpoint: { id: string; path: string }; secret: string };
    const deliver = (authorization?: string) => app.inject({ method: 'POST', url: endpoint.path,
      headers: { host: '127.0.0.1:4317', 'content-type': 'application/json', ...(authorization ? { authorization } : {}) }, payload: '{"ok":true}' });
    expect((await deliver()).statusCode).toBe(401);
    expect((await deliver('Bearer wrong')).statusCode).toBe(401);
    const accepted = await deliver(`Bearer ${secret}`);
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json()).toMatchObject({ status: 'accepted' });
    // Managing endpoints is not public.
    expect((await app.inject({ method: 'GET', url: '/api/webhooks', headers: { host: '127.0.0.1:4317' } })).statusCode).toBe(401);
    const { linkPolicy } = await import('./links/policy.js');
    expect(linkPolicy('POST', '/api/hooks/:id')).toBe('deny');
    expect(linkPolicy('GET', '/api/webhooks')).toBe('deny');
  });

  it('lets a browser on an unencrypted LAN connection only read, whatever headers it sends', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-access-'));
    const token = 'z'.repeat(32);
    const { app, auth, settings } = await createApp({ stateDir, host: '0.0.0.0', token, cliPath: '/nonexistent/cursor-agent', trustedNetworks: ['10.8.0.0/24'] });
    cleanups.push(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); });
    const as = async (remoteAddress: string, extra: Record<string, string> = {}) => {
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress, headers: { host: '127.0.0.1', ...extra }, payload: { token } });
      const cookie = String(login.headers['set-cookie']).split(';')[0]!;
      const csrf = (login.json() as { csrfToken: string }).csrfToken;
      return (method: string, url: string, payload?: unknown) => app.inject({ method: method as 'GET', url, remoteAddress, headers: { host: '127.0.0.1', cookie, 'x-csrf-token': csrf, ...extra }, ...(payload === undefined ? {} : { payload: payload as object }) });
    };
    const lan = await as('192.0.2.10');
    // A sign-in that crossed the network in the clear lasts a day; one over HTTPS is `__Host-` prefixed and lasts the usual 30.
    const lanLogin = await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '192.0.2.10', headers: { host: '127.0.0.1' }, payload: { token } });
    expect(String(lanLogin.headers['set-cookie'])).toMatch(/^cw_session=.*Max-Age=86400$/);
    const httpsHeaders = { host: '127.0.0.1', origin: 'https://127.0.0.1', 'x-forwarded-proto': 'https', 'x-forwarded-for': '192.0.2.10' };
    const httpsLogin = await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '127.0.0.1', headers: httpsHeaders, payload: { token } });
    const hostCookie = [httpsLogin.headers['set-cookie']].flat().map(String).find(value => value.startsWith('__Host-cw_session='))!;
    expect(hostCookie).toMatch(/; Secure;.*Max-Age=2592000$/);
    expect((await app.inject({ method: 'GET', url: '/api/sessions', remoteAddress: '127.0.0.1', headers: { ...httpsHeaders, cookie: hostCookie.split(';')[0]! } })).statusCode).toBe(200);
    expect((await lan('GET', '/api/sessions')).statusCode).toBe(200);
    expect((await lan('GET', '/api/bootstrap')).json().access).toEqual({ secure: false, capabilities: ['read'] });
    expect((await lan('GET', '/api/ocr/capabilities')).statusCode).toBe(200);
    expect((await lan('POST', '/api/ocr/image', { mimeType: 'image/svg+xml', dataBase64: 'PHN2Zz4=' })).statusCode).toBe(415);
    for (const [url, payload] of [
      ['/api/projects/absent/file/ocr', { path: 'test.png' }],
      ['/api/sessions/absent/media/ocr', { snapshot: 'absent' }],
      ['/api/attachments/absent/ocr', undefined],
    ] as const) {
      expect((await lan('POST', url, payload)).statusCode, url).toBe(404);
    }
    for (const [method, url, payload] of [['POST', '/api/projects', { cwd: tmpdir() }], ['POST', '/api/pairing/code', {}], ['POST', '/api/terminals', {}], ['POST', '/api/remote/exec', { command: 'true' }], ['PATCH', '/api/settings', { allowInsecureChat: true }], ['POST', '/api/servers/7f1c2f2e-0000-4000-8000-000000000000/remote/exec', { command: 'true' }]] as const) {
      const response = await lan(method, url, payload);
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(response.json().error.code).toBe('INSECURE_CONNECTION_READ_ONLY');
    }
    const channel = '/integrations/riffet.browser/channels/live?sessionId=missing';
    for (const base of ['/api', '/api/servers/7f1c2f2e-0000-4000-8000-000000000000']) {
      const response = await lan('GET', base + channel);
      expect(response.statusCode, base).toBe(403);
      expect(response.json().error.code).toBe('INSECURE_CONNECTION_READ_ONLY');
    }
    // A client cannot claim the front door's HTTPS; only a loopback peer is believed.
    const spoofed = await as('192.0.2.10', { 'x-forwarded-proto': 'https' });
    expect((await spoofed('POST', '/api/projects', { cwd: tmpdir() })).statusCode).toBe(403);
    // A local HTTPS proxy and an explicitly trusted network qualify. A shared-range peer alone does not.
    const proxied = await as('127.0.0.1', { 'x-forwarded-proto': 'https', 'x-forwarded-for': '192.0.2.10' });
    expect((await proxied('POST', '/api/projects', { cwd: tmpdir() })).statusCode).toBe(200);
    const plainProxy = await as('127.0.0.1', { 'x-forwarded-for': '192.0.2.10' });
    expect((await plainProxy('POST', '/api/projects', { cwd: tmpdir() })).statusCode).toBe(403);
    expect((await (await as('100.101.102.103'))('POST', '/api/projects', { cwd: tmpdir() })).statusCode).toBe(403);
    expect((await (await as('10.8.0.9'))('POST', '/api/projects', { cwd: tmpdir() })).statusCode).toBe(200);
    // The owner may let such a browser talk to agents; running things directly stays closed.
    settings.setSettings({ ...settings.getSettings(), allowInsecureChat: true });
    expect((await lan('POST', '/api/projects', { cwd: tmpdir() })).statusCode).toBe(200);
    expect((await lan('POST', '/api/terminals', {})).json().error.code).toBe('INSECURE_CONNECTION_READ_ONLY');
    // A paired app's bearer token is not narrowed by the transport until apps speak TLS (docs/TRANSPORT-SECURITY.md §11).
    const { token: deviceToken } = auth.issueDevice('Phone');
    const device = await app.inject({ method: 'POST', url: '/api/projects', remoteAddress: '192.0.2.10', headers: { host: '127.0.0.1', authorization: `Bearer ${deviceToken}` }, payload: { cwd: tmpdir() } });
    expect(device.statusCode).toBe(200);
    // A link string admits a server, so it never crosses an unencrypted connection, whoever asks.
    const invite = await app.inject({ method: 'POST', url: '/api/links/invites', remoteAddress: '192.0.2.10', headers: { host: '127.0.0.1', authorization: `Bearer ${deviceToken}` }, payload: { inbound: false } });
    expect(invite.json().error.code).toBe('LINK_INSECURE_TRANSPORT');
    // Each refusal is in the security record once per window, however often it was retried, and the record survives a restart.
    const events = (await proxied('GET', '/api/security/events')).json().events as Array<{ id: string; kind: string; subject?: string; actor: { address?: string } }>;
    const denied = events.filter(event => event.kind === 'access-denied' && event.actor.address === '192.0.2.10');
    expect(denied.map(event => event.subject)).toContain('POST /api/terminals');
    expect(new Set(denied.map(event => event.subject)).size).toBe(denied.length);
    const { SecurityAudit } = await import('./access/audit.js');
    expect(new SecurityAudit(stateDir).list().map(event => event.id)).toEqual(events.map(event => event.id));
  });

  it('checks the accepted socket against the local Tailscale interface before issuing a browser cookie', async () => {
    const app = await bootGuarded();
    const v4 = '100.101.102.103', v6 = 'fd7a:115c:a1e0::12';
    const ipv4 = (address: string): os.NetworkInterfaceInfo => ({
      family: 'IPv4', address, netmask: '255.255.255.255', cidr: address + '/32', mac: '00:00:00:00:00:00', internal: false,
    });
    const ipv6: os.NetworkInterfaceInfo = {
      family: 'IPv6', address: v6, netmask: 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', cidr: v6 + '/128',
      scopeid: 0, mac: '00:00:00:00:00:00', internal: false,
    };
    // Use the real TCP admission and HTTP login paths; substitute only the endpoints and host network data.
    let local = v4, peer = '100.100.0.7';
    app.server.prependListener('connection', socket => Object.defineProperties(socket, {
      localAddress: { value: local, configurable: true }, remoteAddress: { value: peer, configurable: true },
    }));
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as import('node:net').AddressInfo;
    const lifetime = async () => {
      const response = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
        method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' },
        body: JSON.stringify({ token: 'x'.repeat(32) }),
      });
      expect(response.status).toBe(200);
      await response.text();
      return response.headers.get('set-cookie')?.match(/Max-Age=(\d+)/)?.[1];
    };
    const platform = vi.spyOn(os, 'platform').mockReturnValue('linux');
    const interfaces = vi.spyOn(os, 'networkInterfaces').mockReturnValue({
      tailscale0: [ipv4(v4), ipv6], eth0: [ipv4('100.101.102.104')],
    });
    const exec = await import('../../../packages/plugin-api/src/kit/exec.js');
    const probe = vi.spyOn(exec, 'runProcess');
    try {
      local = '::ffff:' + v4;
      peer = '::ffff:100.100.0.7';
      expect(await lifetime()).toBe('2592000');
      local = '100.101.102.104';
      expect(await lifetime()).toBe('86400');
      interfaces.mockReturnValue({ tailscale0: [ipv4(v4)], eth0: [ipv4(v4)] });
      local = v4;
      expect(await lifetime()).toBe('86400');

      platform.mockReturnValue('darwin');
      interfaces.mockReturnValue({ utun4: [ipv6], utun8: [ipv4(v4)] });
      const emptyOutput = { stdoutData: Buffer.alloc(0), stderrData: Buffer.alloc(0), timedOut: false, truncated: false };
      probe.mockResolvedValueOnce({ ...emptyOutput, code: null, stdout: '', stderr: '', spawnErrorCode: 'ENOENT' });
      probe.mockResolvedValue({
        ...emptyOutput, code: 0, stdout: JSON.stringify({ BackendState: 'Running', TailscaleIPs: [v6] }), stderr: '',
      });
      peer = 'fd7a:115c:a1e0::34';
      local = v6;
      expect(await lifetime()).toBe('2592000');
      peer = '100.100.0.7';
      local = v4;
      expect(await lifetime()).toBe('86400');
      interfaces.mockReturnValue({ utun8: [ipv6] });
      local = v6;
      peer = 'fd7a:115c:a1e0::34';
      expect(await lifetime()).toBe('86400');
      const commands = probe.mock.calls.filter(([, args]) => args.includes('--peers=false')).map(([file]) => file);
      expect(commands).toEqual(['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']);
    } finally {
      probe.mockRestore();
      interfaces.mockRestore();
      platform.mockRestore();
    }
  });

  it('closes a failed incoming socket while choosing its protocol', async () => {
    const { app } = await boot();
    const { Socket } = await import('node:net');
    const socket = new Socket();
    app.server.emit('connection', socket);
    socket.emit('error', new Error('read failed'));
    expect(socket.destroyed).toBe(true);
  });

  it('speaks TLS on its own port and binds a device paired over it to its certificate', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-tls-'));
    const { app } = await createApp({ stateDir, host: '127.0.0.1', token: 't'.repeat(32), cliPath: '/nonexistent/cursor-agent' });
    cleanups.push(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as import('node:net').AddressInfo;
    const { request: httpsRequest } = await import('node:https');
    const { createIdentity, verificationCode } = await import('./links/identity.js');
    const phone = createIdentity('phone', 'p256');
    const call = (path: string, options: { method?: string; body?: unknown; bearer?: string; cert?: boolean; agent?: import('node:https').Agent }) => new Promise<{ status: number; json: Record<string, any>; server: string; resumed: boolean }>((resolve, reject) => {
      const request = httpsRequest({ host: '127.0.0.1', port, path, method: options.method ?? 'GET', rejectUnauthorized: false, ...(options.cert ? { key: phone.key, cert: phone.cert } : {}), ...(options.agent ? { agent: options.agent } : {}),
        headers: { host: `127.0.0.1:${port}`, ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}) } }, response => {
        const socket = response.socket as import('node:tls').TLSSocket;
        const server = socket.getPeerCertificate().fingerprint256, resumed = socket.isSessionReused();
        let text = ''; response.on('data', chunk => { text += chunk; }); response.on('end', () => resolve({ status: response.statusCode!, json: JSON.parse(text || '{}'), server, resumed }));
      });
      request.on('error', reject);
      request.end(options.body ? JSON.stringify(options.body) : undefined);
    });
    // The pairing code names the certificate the TLS connection then presents.
    const local = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: '127.0.0.1' }, payload: { token: 't'.repeat(32) } });
    const cookie = String(local.headers['set-cookie']).split(';')[0]!;
    const pairing = (await app.inject({ method: 'POST', url: '/api/pairing/code', headers: { host: '127.0.0.1', cookie, 'x-csrf-token': local.json().csrfToken }, payload: {} })).json() as { payload: string; tlsFingerprint: string };
    const { code, fp } = JSON.parse(pairing.payload) as { code: string; fp: string };
    const paired = await call('/api/devices/pair', { method: 'POST', body: { code, name: 'Phone' }, cert: true });
    expect(paired.status).toBe(200);
    expect(paired.server.replaceAll(':','')).toBe(fp);
    const token = paired.json.token as string;
    // Its token works over TLS with its certificate, and nowhere else.
    expect((await call('/api/sessions', { bearer: token, cert: true })).status).toBe(200);
    expect((await call('/api/sessions', { bearer: token })).json.error.code).toBe('DEVICE_CERTIFICATE_REQUIRED');
    // A new connection resumes the TLS session, as phones do, and still carries the device's certificate.
    const { Agent } = await import('node:https');
    const fresh = new Agent({ keepAlive: false });
    expect((await call('/api/sessions', { bearer: token, cert: true, agent: fresh })).status).toBe(200);
    expect(await call('/api/sessions', { bearer: token, cert: true, agent: fresh })).toMatchObject({ status: 200, resumed: true });
    const plain = await app.inject({ method: 'GET', url: '/api/sessions', headers: { host: '127.0.0.1', authorization: `Bearer ${token}` } });
    expect(plain.json().error.code).toBe('DEVICE_CERTIFICATE_REQUIRED');
    // Both ends show the same comparison code.
    const listed = (await call('/api/devices', { bearer: token, cert: true })).json.devices as Array<{ id: string; verificationCode?: string }>;
    expect(listed.find(device => device.id === paired.json.device.id)?.verificationCode).toBe(verificationCode('riffet-device-sas', fp, phone.fingerprint));
    // A device paired before TLS learns the fingerprint from an answer keyed by its own record.
    const nonce = 'n'.repeat(16), hex = fp.replace(/:/g, '');
    const proved = await app.inject({ method: 'POST', url: '/api/devices/prove', headers: { host: '127.0.0.1' }, payload: { device: paired.json.device.id, nonce } });
    const { createHmac } = await import('node:crypto');
    const key = createHash('sha256').update(token).digest('base64url');
    expect(proved.json().tls).toEqual({ fingerprint: hex, proof: createHmac('sha256', key).update(`riffet-tls\n${nonce}\n${hex}`).digest('base64url') });
    // A device paired over plain HTTP binds the certificate it later presents over TLS, once; its token then needs it.
    const second = (await app.inject({ method: 'POST', url: '/api/pairing/code', headers: { host: '127.0.0.1', cookie, 'x-csrf-token': local.json().csrfToken }, payload: {} })).json() as { code: string };
    const older = (await app.inject({ method: 'POST', url: '/api/devices/pair', headers: { host: '127.0.0.1' }, payload: { code: second.code, name: 'Tablet' } })).json() as { token: string };
    expect((await call('/api/devices/me/certificate', { method: 'PUT', bearer: older.token })).json.error.code).toBe('CLIENT_CERTIFICATE_REQUIRED');
    const tablet = createIdentity('tablet', 'p256');
    phone.key = tablet.key; phone.cert = tablet.cert;
    expect((await call('/api/devices/me/certificate', { method: 'PUT', bearer: older.token, cert: true })).status).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/sessions', headers: { host: '127.0.0.1', authorization: `Bearer ${older.token}` } })).json().error.code).toBe('DEVICE_CERTIFICATE_REQUIRED');
    expect((await call('/api/sessions', { bearer: older.token, cert: true })).status).toBe(200);
  });

  it('rejects absolute-form request targets before any handler, including WebSocket upgrades', async () => {
    const app = await bootGuarded();
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as import('node:net').AddressInfo;
    const raw = async (request: string) => {
      const { connect } = await import('node:net');
      return await new Promise<string>((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () => socket.write(request));
        let data = '';
        socket.on('data', (chunk) => { data += chunk; if (data.includes('\r\n\r\n')) { socket.destroy(); resolve(data); } });
        socket.on('error', reject);
      });
    };
    const plain = await raw(`GET http://127.0.0.1:${port}/api/settings HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    expect(plain.split('\r\n')[0]).toContain('400');
    const upgrade = await raw(`GET http://127.0.0.1:${port}/api/terminals/x/ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
    expect(upgrade.split('\r\n')[0]).not.toContain('101');
    const encodedUpgrade = await raw(`GET /%61pi/terminals/x/ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
    expect(encodedUpgrade.split('\r\n')[0]).toContain('401');
  });
});

describe('app route surface after ACP removal', () => {
  it('boots with retired persisted backend settings and preserves other settings on save', async () => {
    const { stateDir, call } = await boot({ defaultBackend: 'native', defaultModel: 'legacy-model' });
    const bootstrap = await call('GET', '/api/bootstrap');
    expect(bootstrap.statusCode).toBe(200);
    expect(bootstrap.json().settings).toEqual({ defaultModel: 'legacy-model', defaultBackendId: 'claude', allowOutsideRead: true, quickChat: { presets: DEFAULT_QUICK_CHAT_PRESETS } });
    const saved = await call('PATCH', '/api/settings', { defaultBackendId: 'codex', notifications: true });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ defaultBackendId: 'codex', defaultModel: 'legacy-model', notifications: true });
    const persisted = JSON.parse(await readFile(join(stateDir, 'settings.json'), 'utf8'));
    expect(persisted).not.toHaveProperty('defaultBackend');
    expect(persisted.defaultModel).toBe('legacy-model');
    // The default presets are what a reader sees, never what is stored.
    expect(persisted).not.toHaveProperty('quickChat');
    const invalid = await call('PATCH', '/api/settings', { defaultBackend: 'native' });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('INVALID_SETTINGS');
    expect((await call('PATCH', '/api/settings', { defaultBackendId: ['codex'] })).statusCode).toBe(400);
  });

  it('stores the composer Enter behavior as one of two literal values', async () => {
    const { stateDir, call } = await boot();
    // Absent means "newline" on the client; the server only has to not invent a value.
    expect((await call('GET', '/api/bootstrap')).json().settings).not.toHaveProperty('composerEnterBehavior');
    const saved = await call('PATCH', '/api/settings', { composerEnterBehavior: 'send' });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().composerEnterBehavior).toBe('send');
    // A partial patch leaves the rest of the record alone, so the switch survives other saves.
    expect((await call('PATCH', '/api/settings', { notifications: true })).json()).toMatchObject({ composerEnterBehavior: 'send', notifications: true });
    expect(JSON.parse(await readFile(join(stateDir, 'settings.json'), 'utf8')).composerEnterBehavior).toBe('send');
    const invalid = await call('PATCH', '/api/settings', { composerEnterBehavior: 'steer' });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('INVALID_SETTINGS');
    expect((await call('PATCH', '/api/settings', { composerEnterBehavior: 'newline' })).json().composerEnterBehavior).toBe('newline');
  });

  it('stores auxiliary models per purpose, refuses a backend that cannot serve them, and clears one with null', async () => {
    const { call } = await boot();
    const title = { backendId: 'dsh', profileId: 'gateway', model: 'deepseek-v4.1-flash' };
    const handoff = { ...title, model: 'glm-5.3' };
    expect((await call('PATCH', '/api/settings', { auxiliaryModels: { title } })).statusCode).toBe(400);
    expect((await call('POST', '/api/backends/dsh/profiles', { id: 'gateway', name: 'Gateway', apiEndpoint: 'https://gateway.example.com', enabledModels: ['deepseek-v4.1-flash'] })).statusCode).toBe(200);
    expect((await call('PATCH', '/api/settings', { auxiliaryModels: { title } })).json().auxiliaryModels).toEqual({ title });
    // A request naming one purpose leaves the others as they were.
    expect((await call('PATCH', '/api/settings', { auxiliaryModels: { handoff } })).json().auxiliaryModels).toEqual({ title, handoff });
    expect((await call('PATCH', '/api/settings', { auxiliaryModels: { handoff: { ...title, backendId: 'cursor' } } })).statusCode).toBe(400);
    expect((await call('PATCH', '/api/settings', { auxiliaryModels: { title: { ...title, extra: 1 } } })).statusCode).toBe(400);
    expect((await call('PATCH', '/api/settings', { auxiliaryModels: { weather: title } })).statusCode).toBe(400);
    expect((await call('PATCH', '/api/settings', { auxiliaryModels: { title: null } })).json().auxiliaryModels).toEqual({ handoff });
    expect((await call('PATCH', '/api/settings', { auxiliaryModels: { handoff: null } })).json()).not.toHaveProperty('auxiliaryModels');
    expect((await call('GET', '/api/auxiliary-models')).json().models).toContainEqual({ ...title, profileName: 'Gateway', transport: 'http' });
    // The canvas's summary model is a purpose of its own.
    expect((await call('PATCH', '/api/settings', { auxiliaryModels: { summary: handoff } })).json().auxiliaryModels).toEqual({ summary: handoff });
    expect((await call('PATCH', '/api/settings', { auxiliaryModels: { summary: null } })).json()).not.toHaveProperty('auxiliaryModels');
  });

  it('previews both auxiliary purposes on explicit input without saving or launching, and exposes model failures', async () => {
    const { call, store, settings } = await boot();
    const ref = { backendId: 'dsh', profileId: 'preview-gateway', model: 'preview-model' };
    expect((await call('POST', '/api/backends/dsh/profiles', {
      id: ref.profileId, name: 'Preview', apiEndpoint: 'https://preview.example/v1', apiKey: 'preview-key', enabledModels: [ref.model],
    })).statusCode).toBe(200);
    const before = settings.getSettings();
    const completion = (text: string) => new Response(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }), { status: 200 });
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(completion('优化辅助模型试用'))
      .mockResolvedValueOnce(completion('## 已完成\n精简菜单。\n\n## 待处理\n验证输入和生成结果。'))
      .mockResolvedValueOnce(completion(''));
    try {
      const invalid = await call('POST', '/api/auxiliary-models/preview', { ...ref, purpose: 'title' });
      expect(invalid.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } });
      expect((await call('POST', '/api/auxiliary-models/preview', { ...ref, purpose: 'handoff', message: '  \n ' })).statusCode).toBe(400);
      expect((await call('POST', '/api/auxiliary-models/preview', { ...ref, purpose: 'handoff', message: 'x'.repeat(150_001) })).statusCode).toBe(400);
      expect(request).not.toHaveBeenCalled();

      const message = '精简辅助模型菜单，并让用户输入后查看生成结果';
      const title = await call('POST', '/api/auxiliary-models/preview', { ...ref, purpose: 'title', message });
      expect(title.statusCode).toBe(200);
      expect(title.json()).toEqual({ text: '优化辅助模型试用' });
      const transcript = '用户：精简辅助模型菜单。\n助手：菜单已精简，输入和生成结果还需要验证。';
      const summary = await call('POST', '/api/auxiliary-models/preview', { ...ref, purpose: 'handoff', message: transcript });
      expect(summary.statusCode).toBe(200);
      expect(summary.json().text).toContain('## 已完成');
      const [titleCall, summaryCall] = request.mock.calls;
      expect(String(titleCall![0])).toBe('https://preview.example/v1/chat/completions');
      expect(titleCall![1]?.headers).toMatchObject({ authorization: 'Bearer preview-key' });
      const titleBody = JSON.parse(String(titleCall![1]?.body));
      const summaryBody = JSON.parse(String(summaryCall![1]?.body));
      expect(titleBody.model).toBe(ref.model);
      expect(titleBody.messages[1].content).toContain(message);
      expect(summaryBody.messages[1].content).toContain(transcript);
      expect(summaryBody.messages[0].content).toContain('handoff note');
      expect(summaryBody.max_tokens).toBe(8_192);
      expect(settings.getSettings()).toEqual(before);
      expect(store.listSessions()).toEqual([]);

      const failed = await call('POST', '/api/auxiliary-models/preview', { ...ref, purpose: 'handoff', message: transcript });
      expect(failed.statusCode).toBe(400);
      expect(failed.json()).toMatchObject({ error: { code: 'AUXILIARY_MODEL_FAILED', params: { message: 'model returned no summary' } } });
      expect(request).toHaveBeenCalledTimes(3);
    } finally { request.mockRestore(); }
  });

  it('runs a multi-turn quick chat against a gateway, shown only to clients that ask, and archives what nobody kept', async () => {
    const { app, cookie, csrf, call, store, quickChats } = await boot();
    expect((await call('POST', '/api/backends/dsh/profiles', { id: 'gw', name: 'Gateway', apiEndpoint: 'https://gw.example/v1', apiKey: 'k', enabledModels: ['m'] })).statusCode).toBe(200);
    const asks = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => app.inject({ method, url, headers: { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf, 'x-riffet-features': 'quick-chat' }, ...(payload === undefined ? {} : { payload: payload as object }) });
    const project = (await asks('GET', '/api/projects')).json().find((item: { system?: string }) => item.system === 'quick-chat');
    expect(project).toBeDefined();
    expect((await call('GET', '/api/projects')).json()).not.toContainEqual(expect.objectContaining({ system: 'quick-chat' }));
    expect((await call('POST', '/api/sessions', { projectId: project.id, kind: 'native', backendId: 'codex' })).statusCode).toBe(400);
    const models=(await asks('GET', `/api/backends/chat/catalog?projectId=${project.id}`)).json().models;
    expect(models.map(({value,name}:{value:string;name:string})=>({value,name}))).toEqual([{value:'dsh:gw:m',name:'Gateway · m'}]);
    expect(models[0].configOptions.map(({id,options}:{id:string;options:Array<{value:string}>})=>({id,values:options.map(option=>option.value)}))).toEqual([{id:'effort',values:['default','low','medium','high']}]);

    const sse = (...events: unknown[]) => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(sse({ choices: [{ delta: { content: 'Hello' } }] }, { choices: [{ delta: { content: ' world' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } }))
      .mockResolvedValueOnce(sse({ choices: [{ delta: { content: '你好' }, finish_reason: 'stop' }] }));
    try {
      const created = await asks('POST', '/api/sessions', { projectId: project.id, kind: 'native', model: 'dsh:gw:m', clientSessionId: 'qc-1', initialMessage: { commandId: 'c1', text: 'translate hello' } });
      expect(created.statusCode).toBe(202);
      const sessionId = created.json().session.id;
      const settled = async (commandId: string) => vi.waitFor(() => {
        const run = store.findRunByCommand(sessionId, commandId);
        expect(run?.state).toBe('completed');
        return run!;
      }, { timeout: 5_000 });
      await settled('c1');
      // A preset is the chat's mode: its prompt joins the instructions from the next turn on.
      expect((await call('GET', '/api/settings')).json().quickChat.presets.map((preset: { id: string }) => preset.id)).toEqual(['translate', 'explain', 'polish']);
      expect((await asks('POST', `/api/sessions/${sessionId}/native/mode`, { mode: 'preset:translate' })).json().mode).toBe('preset:translate');
      expect((await asks('POST', `/api/sessions/${sessionId}/native/send`, { commandId: 'c2', text: 'in Chinese' })).statusCode).toBe(202);
      await settled('c2');
      const second = JSON.parse(String(request.mock.calls[1]![1]?.body));
      expect(String(request.mock.calls[1]![0])).toBe('https://gw.example/v1/chat/completions');
      expect(second).toMatchObject({ model: 'm', stream: true });
      expect(second.messages[0].content).toContain('翻译用户发来的内容');
      expect(second.messages.slice(1)).toEqual([{ role: 'user', content: 'translate hello' }, { role: 'assistant', content: 'Hello world' }, { role: 'user', content: 'in Chinese' }]);
      const page = (await asks('GET', `/api/v3/sessions/${sessionId}/timeline?lane=main&before=999999999`)).json();
      expect(JSON.stringify(page)).toContain('Hello world');
      expect(JSON.stringify(page)).toContain('你好');
      expect((await call('GET', '/api/sessions')).json()).not.toContainEqual(expect.objectContaining({ id: sessionId }));
      expect((await asks('GET', '/api/sessions')).json()).toContainEqual(expect.objectContaining({ id: sessionId, backendId: 'chat' }));

      // A file the model cannot read fails the send before anything is recorded or asked.
      const binary = (await asks('POST', `/api/projects/${project.id}/attachments`, { name: 'blob.bin', mimeType: 'application/octet-stream', dataBase64: Buffer.from([0, 1, 2, 0, 255]).toString('base64') })).json();
      expect((await asks('POST', `/api/sessions/${sessionId}/native/send`, { commandId: 'bad', text: 'read this', attachments: [{ id: binary.id }] })).statusCode).toBe(202);
      await vi.waitFor(() => expect(store.findRunByCommand(sessionId, 'bad')?.state).toBe('failed'), { timeout: 5_000 });
      expect(request).toHaveBeenCalledTimes(2);
      // `/clear` starts the context over without asking the model anything.
      expect((await asks('POST', `/api/sessions/${sessionId}/native/send`, { commandId: 'c3', text: '/clear' })).statusCode).toBe(202);
      await settled('c3');
      expect(store.getSession(sessionId).state).toBe('idle');
      expect(request).toHaveBeenCalledTimes(2);

      expect((await call('PATCH', '/api/settings', { quickChat: { retentionDays: 7 } })).statusCode).toBe(200);
      const later = Date.now() + 8 * 86_400_000;
      store.updateSession(sessionId, { pinnedAt: new Date().toISOString() });
      expect(await quickChats.sweep(later)).toEqual([]);
      store.updateSession(sessionId, { pinnedAt: undefined });
      // Letting go of a kept chat restarts its days rather than archiving it at once.
      expect(await quickChats.sweep(later)).toEqual([]);
      expect(await quickChats.sweep(later + 8 * 86_400_000)).toEqual([sessionId]);
      expect(store.getSession(sessionId).archivedAt).toBeDefined();
    } finally {
      request.mockRestore();
    }
  });

  it('reads a saved title model as the auxiliary title model and saves the new shape', async () => {
    const titleModel = { backendId: 'dsh', profileId: 'gateway', model: 'deepseek-v4.1-flash' };
    const { call, stateDir } = await boot({ notifications: true, titleModel });
    expect((await call('GET', '/api/settings')).json()).toMatchObject({ notifications: true, auxiliaryModels: { title: titleModel } });
    expect((await call('PATCH', '/api/settings', { composerEnterBehavior: 'send' })).statusCode).toBe(200);
    const saved = JSON.parse(await readFile(join(stateDir, 'settings.json'), 'utf8'));
    expect(saved).toMatchObject({ auxiliaryModels: { title: titleModel } });
    expect(saved).not.toHaveProperty('titleModel');
  });

  it('accepts a native conversation and rejects the retired ACP kind', async () => {
    const { projectDir, call } = await boot();
    const created = await call('POST', '/api/projects', { cwd: projectDir, name: 'smoke' });
    expect(created.statusCode).toBe(200);
    const projectId = (created.json() as { id: string }).id;

    const native = await call('POST', '/api/sessions', { projectId, kind: 'native', title: 'Terminal' });
    expect(native.statusCode).toBe(200);
    expect((native.json() as { kind: string }).kind).toBe('native');

    const acp = await call('POST', '/api/sessions', { projectId, kind: 'acp' });
    expect(acp.statusCode).toBe(400);
    expect((acp.json() as { error: { code: string } }).error.code).toBe('INVALID_SESSION_KIND');
  });

  it('answers a session list read since a revision with only what changed after it', async () => {
    const { projectDir, call, store } = await boot();
    const projectId = ((await call('POST', '/api/projects', { cwd: projectDir, name: 'delta' })).json() as { id: string }).id;
    const kept = store.createSession({ projectId, kind: 'native', title: 'Kept' });
    const renamed = store.createSession({ projectId, kind: 'native', title: 'Before' });
    const deleted = store.createSession({ projectId, kind: 'native', title: 'Deleted' });
    const { revisions } = (await call('GET', '/api/bootstrap')).json() as { revisions: { sessions: number; terminals: number; projects: number; workItems: number } };
    expect(revisions).toEqual({ sessions: store.listRevision, terminals: store.terminalsRevision, projects: store.projectRevision, workItems: store.workItemsRevision });
    expect((await call('GET', `/api/sessions?since=${revisions.sessions}`)).json()).toEqual({ revision: revisions.sessions, sessions: [] });
    // A terminal or project change moves only its own list.
    store.saveTerminal({ id: 't-delta', projectId, state: 'detached', epoch: 0, createdAt: new Date().toISOString() } as never);
    await call('PATCH', `/api/projects/${projectId}`, { name: 'Renamed project' });
    expect(store.listRevision).toBe(revisions.sessions);
    expect(store.terminalsRevision).toBeGreaterThan(revisions.terminals);
    store.updateSession(renamed.id, { title: 'After' });
    store.deleteSessions(deleted.id, [deleted.id]);
    const delta = await call('GET', `/api/sessions?since=${revisions.sessions}`);
    expect(delta.headers.etag).toBe(`W/"${store.listRevision}"`);
    expect(delta.json()).toEqual({ revision: store.listRevision, sessions: [expect.objectContaining({ id: renamed.id, title: 'After' })], removed: [deleted.id] });
    // A revision from before this process (a restart may have lost changes) gets the whole list.
    const full = (await call('GET', `/api/sessions?since=${revisions.sessions - 1_000_000}`)).json() as { full?: boolean; sessions: Array<{ id: string }> };
    expect(full.full).toBe(true);
    expect(full.sessions.map(item => item.id).sort()).toEqual([kept.id, renamed.id].sort());
  });

  it('no longer serves the sync v2 transcript routes', async () => {
    const { app, store, projectDir, cookie } = await boot();
    const session = store.createSession({ projectId: store.createProject(projectDir, 'v2').id, kind: 'native', backendId: 'cursor' });
    for (const path of ['/native/stream', '/native/snapshot', '/native/history?cursor=c&generation=g']) {
      const response = await app.inject({ method: 'GET', url: `/api/sessions/${session.id}${path}`, headers: { host: '127.0.0.1:4317', cookie } });
      expect(response.statusCode).toBe(404);
    }
  });

  it('no longer exposes any ACP-only route', async () => {
    const { projectDir, call } = await boot();
    const created = await call('POST', '/api/projects', { cwd: projectDir, name: 'smoke' });
    const projectId = (created.json() as { id: string }).id;
    const session = await call('POST', '/api/sessions', { projectId, kind: 'native', title: 'Terminal' });
    const sessionId = (session.json() as { id: string }).id;

    for (const [method, url] of [
      ['GET', `/api/sessions/${sessionId}/interactions`],
      ['POST', `/api/sessions/${sessionId}/configure`],
      ['POST', `/api/sessions/${sessionId}/send`],
      ['POST', '/api/interactions/whatever/respond'],
      ['GET', `/api/projects/${projectId}/cursor-sessions`],
    ] as const) {
      const response = await call(method, url, method === 'POST' ? {} : undefined);
      expect([method, url, response.statusCode]).toEqual([method, url, 404]);
    }

    // The model catalog is native-only and reports a retryable error without a real CLI.
    const models = await call('GET', '/api/cursor/models');
    expect(models.statusCode).toBe(503);
    expect((models.json() as { error: { code: string } }).error.code).toBe('MODEL_CATALOG_UNAVAILABLE');

    const exported = await call('GET', `/api/sessions/${sessionId}/export`);
    expect(exported.statusCode).toBe(200);
    expect(exported.json()).not.toHaveProperty('interactions');
  });

  it('deletes an idle conversation with its side chats, atomically, and no retried request brings it back', async () => {
    const { app, cookie, csrf, projectDir, stateDir, store } = await boot();
    const headers = { host: '127.0.0.1:4317', cookie, 'x-csrf-token': csrf, [CLIENT_FEATURES_HEADER]: 'quick-chat' };
    const call = (method: 'GET' | 'DELETE', url: string, payload?: object) => app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
    const project = store.createProject(projectDir, 'Delete');
    const input = { text: 'Plan the work', attachmentIds: [], context: [] };
    const { session: root, run } = store.createNativeSubmission('delete-root', { projectId: project.id, backendId: 'cursor' }, 'first', input);
    const chat = store.createSession({ projectId: project.id, kind: 'native', backendId: 'chat', origin: { kind: 'discussion', sessionId: root.id } as never });
    const kept = store.createSession({ projectId: project.id, kind: 'native', backendId: 'cursor', origin: { kind: 'fork', sessionId: root.id } as never });
    store.journal.append(root.id, [{ kind: 'user_message_chunk', nativeId: 'q', payload: { text: 'Plan the work' } }]);
    store.journal.append(laneKey(root.id, 'sub:agent-1'), [{ kind: 'agent_message_chunk', nativeId: 'a', payload: { text: 'child' } }]);
    await mkdir(join(stateDir, 'chat'), { recursive: true });
    await writeFile(join(stateDir, 'chat', `${encodeURIComponent(chat.id)}.jsonl`), '{}\n');

    const preview = (await call('GET', `/api/sessions/${root.id}/deletion`)).json();
    expect(preview).toMatchObject({ sessionIds: [root.id, chat.id], effects: { discussions: 1, schedules: 0 }, blocker: { code: 'SESSION_DELETE_BLOCKED' } });
    // The first message is still queued: nothing is stopped or cancelled on the user's behalf.
    expect((await call('DELETE', `/api/sessions/${root.id}`, { sessionIds: preview.sessionIds })).json().error.code).toBe('SESSION_DELETE_BLOCKED');
    seedRun(store, run.id, { state: 'completed', native: { ...run.native!, delivery: 'observed' } });
    // A side chat opened after the confirmation is confirmed again rather than deleted unseen.
    expect((await call('DELETE', `/api/sessions/${root.id}`, { sessionIds: [root.id] })).json().error.code).toBe('SESSION_DELETE_SCOPE_CHANGED');

    const deleted = await call('DELETE', `/api/sessions/${root.id}`, { sessionIds: [chat.id, root.id] });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(deleted.json().sessionIds).toEqual([root.id, chat.id]);
    for (const id of [root.id, chat.id]) {
      const read = await call('GET', `/api/sessions/${id}/events`);
      expect(read.statusCode).toBe(410);
      expect(read.json().error.code).toBe('SESSION_DELETED');
    }
    expect((await call('DELETE', `/api/sessions/${root.id}`, { sessionIds: [root.id, chat.id] })).statusCode).toBe(410);
    expect(store.listSessions().map(item => item.id)).toEqual([kept.id]);
    expect(store.listRuns(root.id)).toEqual([]);
    expect(store.journal.keysOf(root.id)).toEqual([]);
    expect(await readdir(join(stateDir, 'chat'))).toEqual([]);
    // A transcript read or fold finishing late writes nothing.
    expect(() => store.journal.append(root.id, [{ kind: 'user_message_chunk', nativeId: 'late', payload: {} }])).toThrow(JournalSessionDeleted);
    // Another device retrying the original creation, before or after a restart, does not recreate it.
    expect(() => store.createNativeSubmission('delete-root', { projectId: project.id, backendId: 'cursor' }, 'first', input)).toThrow(expect.objectContaining({ code: 'SESSION_DELETED', statusCode: 410 }));
    const reopened = new Store(store.path);
    try {
      expect(() => reopened.createNativeSubmission('delete-root', { projectId: project.id, backendId: 'cursor' }, 'first', input)).toThrow(expect.objectContaining({ code: 'SESSION_DELETED' }));
      expect(reopened.pendingDeletionCleanups()).toEqual([]);
    } finally { reopened.close(); }
  });

  it('returns an accepted command receipt after archive and attachment cleanup, and looks it up exactly', async () => {
    const { projectDir, stateDir, call } = await boot();
    const project = await call('POST', '/api/projects', { cwd: projectDir, name: 'retry' });
    const created = await call('POST', '/api/sessions', { projectId: project.json().id, kind: 'native' });
    const sessionId = created.json().id;
    const attachment = (await call('POST', `/api/projects/${project.json().id}/attachments`, { name: 'input.txt', mimeType: 'text/plain', dataBase64: Buffer.from('context').toString('base64') })).json();
    const payload = { commandId: 'archived-retry', text: 'Inspect this project', attachments: [{ id: attachment.id }] };
    const accepted = await call('POST', `/api/sessions/${sessionId}/native/send`, payload);
    expect(accepted.statusCode).toBe(202);
    const archived = await call('PATCH', `/api/sessions/${sessionId}`, { archived: true });
    expect(archived.statusCode).toBe(200);

    await rm(join(stateDir, 'attachments', `${attachment.id}.bin`));
    const exact = await call('GET', `/api/sessions/${sessionId}/runs?commandId=${payload.commandId}`);
    expect(exact.json().map((run: { id: string }) => run.id)).toEqual([accepted.json().id]);
    expect((await call('GET', `/api/sessions/${sessionId}/runs?commandId=missing`)).json()).toEqual([]);
    expect((await call('POST', `/api/sessions/${sessionId}/native/runs/${accepted.json().id}/resolve`, { outcome: 'discard' })).json().error.code).toBe('NATIVE_RECOVERY_REQUIRED');

    const retry = await call('POST', `/api/sessions/${sessionId}/native/send`, payload);
    expect(retry.statusCode).toBe(202);
    expect(retry.json().id).toBe(accepted.json().id);
    const conflict = await call('POST', `/api/sessions/${sessionId}/native/send`, { ...payload, text: 'Different input' });
    expect(conflict.statusCode).toBe(409);
    const newCommand = await call('POST', `/api/sessions/${sessionId}/native/send`, { ...payload, attachments: [], commandId: 'new-after-archive' });
    expect(newCommand.statusCode).toBe(409);
    expect(newCommand.json().error.code).toBe('ARCHIVED_SESSION');
    const rejectedLookup = await call('GET', `/api/sessions/${sessionId}/runs?commandId=new-after-archive`);
    expect(rejectedLookup.statusCode).toBe(409);
    expect(rejectedLookup.json().error).toMatchObject({
      code: 'ARCHIVED_SESSION',
      details: { accepted: false, rejectedCommandId: 'new-after-archive' },
    });
  });

  it('saves any setting while a backend is off: its stored defaults pass unchecked, changing them is refused', async () => {
    const cursor = { profileId: 'default', approval: 'allowlist' };
    const { call, settings } = await boot({ defaultMode: 'agent', nativeBackendDefaults: { cursor } }, undefined, []);
    const saved = await call('PATCH', '/api/settings', { defaultMode: 'agent', nativeBackendDefaults: { cursor, codex: { model: 'codex-model' } }, notifications: false });
    expect(saved.statusCode).toBe(200);
    expect(settings.getSettings()).toMatchObject({ notifications: false, nativeBackendDefaults: { cursor, codex: { model: 'codex-model' } } });
    const changed = await call('PATCH', '/api/settings', { nativeBackendDefaults: { cursor: { ...cursor, approval: 'unrestricted' } } });
    expect(changed.statusCode).toBe(503);
    expect(changed.json().error.code).toBe('NATIVE_BACKEND_UNAVAILABLE');
    expect((await call('PATCH', '/api/settings', { defaultMode: 'plan' })).statusCode).toBe(503);
  });

  it('merges Agent defaults per Agent: saving one keeps the others', async () => {
    const codex = { profileId: 'local', model: 'codex-model' };
    const plugin = { model: 'plugin-model' };
    const { call, settings } = await boot({ nativeBackendDefaults: { codex, 'acme.agent': plugin } as never });
    expect((await call('PATCH', '/api/settings', { nativeBackendDefaults: { codex: { ...codex, model: 'next' } } })).statusCode).toBe(200);
    expect(settings.getSettings().nativeBackendDefaults).toMatchObject({ codex: { model: 'next' }, 'acme.agent': plugin });
  });

  it('applies approval defaults to new sessions, permits overrides and restores the backend default when cleared', async () => {
    const codex = { profileId: 'local', model: 'codex-model', mode: 'agent' };
    const cursor = { profileId: 'default', approval: 'allowlist' };
    const { projectDir, stateDir, call } = await boot({ defaultBackendId: 'codex', nativeBackendDefaults: { codex, cursor } });
    const project = await call('POST', '/api/projects', { cwd: projectDir, name: 'approval-defaults' });
    const input = { projectId: project.json().id, kind: 'native' };
    const existing = await call('POST', '/api/sessions', { ...input, approval: 'on-request' });
    expect(existing.statusCode).toBe(200);

    const saved = await call('PATCH', '/api/settings', { nativeBackendDefaults: { codex: { ...codex, approval: 'read-only' }, cursor } });
    expect(saved.statusCode).toBe(200);
    const remembered = { profileModels: { local: 'codex-model' } };
    expect(saved.json().nativeBackendDefaults).toEqual({ codex: { ...codex, approval: 'read-only', ...remembered }, cursor });
    expect(JSON.parse(await readFile(join(stateDir, 'settings.json'), 'utf8')).nativeBackendDefaults.codex.approval).toBe('read-only');
    const created = await call('POST', '/api/sessions', input);
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({ backendId: 'codex', model: 'codex-model', approval: 'read-only' });
    expect((await call('GET', '/api/sessions')).json().find((item: { id: string }) => item.id === existing.json().id).approval).toBe('on-request');
    expect((await call('POST', '/api/sessions', { ...input, approval: 'on-request' })).json().approval).toBe('on-request');
    expect((await call('POST', '/api/sessions', { ...input, backendId: 'cursor' })).json().approval).toBe('allowlist');
    expect((await call('POST', '/api/backends/codex/profiles', { id: 'team', name: 'Team', defaultModel: 'team-model' })).statusCode).toBe(200);
    expect((await call('POST', '/api/sessions', { ...input, backendProfileId: 'team' })).json()).toMatchObject({ backendId: 'codex', backendProfileId: 'team', approval: 'read-only' });

    const invalid = await call('PATCH', '/api/settings', { nativeBackendDefaults: { codex: { ...codex, approval: 'allowlist' }, cursor } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('INVALID_APPROVAL_MODE');
    const cleared = await call('PATCH', '/api/settings', { nativeBackendDefaults: { codex, cursor } });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().nativeBackendDefaults).toEqual({ codex: { ...codex, ...remembered }, cursor });
    const backendDefault = await call('POST', '/api/sessions', input);
    expect(backendDefault.statusCode).toBe(200);
    expect(backendDefault.json().approval).toBe('on-request');
  });

  it('syncs profile model changes only with the effective backend default', async () => {
    const { call, settings, stateDir } = await boot({ nativeBackendDefaults: { codex: { model: 'local-account-model', approval: 'read-only' } } });
    const defaults = () => settings.getSettings().nativeBackendDefaults?.codex;
    expect((await call('POST', '/api/backends/codex/profiles', { id: 'team', name: 'Team', defaultModel: 'team-model' })).statusCode).toBe(200);
    expect(defaults()).toEqual({ model: 'local-account-model', approval: 'read-only' });
    expect((await call('PATCH', '/api/backends/codex/profiles/team', { defaultModel: 'team-only-model' })).statusCode).toBe(200);
    expect(defaults()).toEqual({ model: 'local-account-model', approval: 'read-only' });

    expect((await call('PATCH', '/api/backends/codex/profiles/local', { defaultModel: 'local-next-model' })).statusCode).toBe(200);
    expect(defaults()).toEqual({ model: 'local-next-model', approval: 'read-only' });
    expect((await call('PATCH', '/api/backends/codex/profiles/local', { defaultModel: '' })).statusCode).toBe(200);
    expect(defaults()).toEqual({ approval: 'read-only' });

    settings.setSettings({ nativeBackendDefaults: { codex: { profileId: 'team', model: 'team-saved-model', approval: 'read-only' } } });
    expect((await call('PATCH', '/api/backends/codex/profiles/local', { defaultModel: 'local-only-model' })).statusCode).toBe(200);
    expect(defaults()).toEqual({ profileId: 'team', model: 'team-saved-model', approval: 'read-only', profileModels: { team: 'team-saved-model' } });
    expect((await call('PATCH', '/api/backends/codex/profiles/team', { defaultModel: 'team-next-model' })).statusCode).toBe(200);
    expect(defaults()).toEqual({ profileId: 'team', model: 'team-next-model', approval: 'read-only', profileModels: { team: 'team-next-model' } });
    expect((await call('PATCH', '/api/backends/codex/profiles/team', { defaultModel: null })).statusCode).toBe(200);
    expect(defaults()).toEqual({ profileId: 'team', approval: 'read-only' });
    expect(JSON.parse(await readFile(join(stateDir, 'settings.json'), 'utf8')).nativeBackendDefaults.codex).toEqual({ profileId: 'team', approval: 'read-only' });

    // Each provider's last model is the server's record: a switch naming no model starts on it, and a
    // client that sends a stale copy of the record (or none) does not overwrite it.
    settings.setSettings({ nativeBackendDefaults: { codex: { profileId: 'team', model: 'team-picked[effort=high]', approval: 'read-only' } } });
    expect((await call('PATCH', '/api/settings', { nativeBackendDefaults: { codex: { profileId: 'local', model: 'local-picked', approval: 'read-only', profileModels: { team: 'stale' } } } })).statusCode).toBe(200);
    const back = await call('PATCH', '/api/settings', { nativeBackendDefaults: { codex: { profileId: 'team', approval: 'read-only' } } });
    expect(back.json().nativeBackendDefaults.codex).toEqual({ profileId: 'team', model: 'team-picked[effort=high]', approval: 'read-only', profileModels: { local: 'local-picked', team: 'team-picked[effort=high]' } });
  });

  it('keeps backend defaults scoped to the selected profile and rejects unsupported modes', async () => {
    const { projectDir, call, settings } = await boot();
    const projectResponse = await call('POST', '/api/projects', { cwd: projectDir, name: 'profiles' });
    const projectId = (projectResponse.json() as { id: string }).id;
    const profile = await call('POST', '/api/backends/codex/profiles', { id: 'team', name: 'Team', defaultModel: 'team-model' });
    expect(profile.statusCode).toBe(200);
    const defaults = await call('PATCH', '/api/settings', { nativeBackendDefaults: { codex: { profileId: 'local', model: 'account-a-model' } } });
    expect(defaults.statusCode).toBe(200);

    const session = await call('POST', '/api/sessions', { projectId, kind: 'native', backendId: 'codex', backendProfileId: 'team' });
    expect(session.statusCode).toBe(200);
    expect(session.json()).toMatchObject({ backendId: 'codex', backendProfileId: 'team', model: 'team-model', mode: 'agent' });
    expect(JSON.stringify(session.json())).not.toContain('account-a-model');

    // Legacy/local UI state may already have persisted an empty override; it must not suppress
    // the selected profile's default model when creating a new session.
    settings.setSettings({ nativeBackendDefaults: { codex: { profileId: 'team', model: '' } } });
    const emptyModelSession = await call('POST', '/api/sessions', { projectId, kind: 'native', backendId: 'codex', backendProfileId: 'team' });
    expect(emptyModelSession.statusCode).toBe(200);
    expect(emptyModelSession.json()).toMatchObject({ backendId: 'codex', backendProfileId: 'team', model: 'team-model' });

    const unsupportedMode = await call('POST', '/api/sessions', { projectId, kind: 'native', backendId: 'claude', mode: 'plan' });
    expect(unsupportedMode.statusCode).toBe(400);
    expect((unsupportedMode.json() as { error: { code: string } }).error.code).toBe('NATIVE_MODE_UNSUPPORTED');
    const traex = await call('POST', '/api/sessions', { projectId, kind: 'native', backendId: 'traex' });
    expect(traex.statusCode).toBe(200);
    expect(traex.json()).toMatchObject({ backendId: 'traex', mode: 'default' });
    const invalidReference = await call('POST', '/api/sessions', { projectId, kind: 'native', backendId: 'claude', nativeSessionId: '../../bad' });
    expect(invalidReference.statusCode).toBe(400);

    const cursorModel = await call('PATCH', '/api/backends/cursor/profiles/default', { defaultModel: 'cursor-profile-model' });
    expect(cursorModel.statusCode).toBe(200);
    expect(cursorModel.json().profiles.find((item: { id: string }) => item.id === 'default')).toMatchObject({ defaultModel: 'cursor-profile-model' });
    const cursorProfiles = await call('GET', '/api/backends/cursor/profiles');
    expect(cursorProfiles.json().profiles.find((item: { id: string }) => item.id === 'default')).toMatchObject({ defaultModel: 'cursor-profile-model' });
    // Profiles beside the built-in one are stored like any backend's; the built-in one stays.
    const cursorGateway = await call('POST', '/api/backends/cursor/profiles', { id: 'gateway', name: 'Gateway', apiEndpoint: 'https://gateway.example.com', apiKey: 'gateway-key' });
    expect(cursorGateway.statusCode).toBe(200);
    expect(cursorGateway.json().profiles.map((item: { id: string }) => item.id).sort()).toEqual(['default', 'gateway']);
    expect(cursorGateway.json().profiles.find((item: { id: string }) => item.id === 'gateway')).toMatchObject({ apiEndpoint: 'https://gateway.example.com', hasApiKey: true });
    expect((await call('DELETE', '/api/backends/cursor/profiles/default')).statusCode).toBe(400);
    expect((await call('PATCH', '/api/backends/cursor/profiles/default', { name: 'Renamed' })).statusCode).toBe(400);
    expect((await call('DELETE', '/api/backends/cursor/profiles/gateway')).json().profiles.map((item: { id: string }) => item.id)).toEqual(['default']);
  });
});
