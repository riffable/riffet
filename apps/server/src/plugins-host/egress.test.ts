import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { createServer as createHttpServer, request, type RequestOptions } from 'node:http';
import { createServer as createTcpServer, Server, Socket, type AddressInfo, type NetConnectOpts } from 'node:net';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SourceAddresses } from './addresses.js';
import { startPluginEgress, type PluginEgress } from './egress.js';

const network = vi.hoisted(() => ({ lookup: vi.fn(), dial: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup: network.lookup }));
vi.mock('node:net', async importOriginal => {
  const original = await importOriginal<typeof import('node:net')>();
  return {
    ...original,
    createConnection: (options: NetConnectOpts) => {
      network.dial(options);
      if (!('port' in options)) throw new Error('Expected a TCP connection');
      return original.createConnection({ host: '127.0.0.1', port: options.port });
    },
  };
});

function through(proxy: PluginEgress, path: string, options?: RequestOptions, body?: string): Promise<{ status?: number; body: string }> {
  return new Promise((resolve, reject) => {
    const target = proxy.socketPath ? { socketPath: proxy.socketPath } : { host: '127.0.0.1', port: proxy.port };
    const outgoing = request({ ...target, path, agent: false, ...options }, response => {
      let received = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { received += chunk; });
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, body: received }));
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

describe('isolated plugin egress', () => {
  const cleanups: Array<() => Promise<void>> = [];
  beforeEach(() => {
    network.lookup.mockReset();
    network.dial.mockClear();
  });
  afterEach(async () => {
    for (const close of cleanups.splice(0).reverse()) await close();
  });

  it('rejects undeclared hosts, local addresses and a DNS answer containing a nonpublic address before dialing', async () => {
    const addresses = new SourceAddresses({
      contributes: { modelSources: [{ id: 'test.plugin.models', title: {}, hosts: ['allowed.example', '*.gateway.example'] }] },
      settings: [
        { kind: 'text', key: 'metadata', label: 'Metadata' },
        { kind: 'text', key: 'local', label: 'Local service' },
      ],
    }, () => ({ metadata: 'http://metadata.example/health', local: 'http://local.example:7443/health' }), () => [7443]);
    const proxy = await startPluginEgress(addresses, 'tcp', vi.fn());
    cleanups.push(proxy.close);
    network.lookup.mockImplementation(async name => {
      if (name === 'metadata.example') return [{ address: '169.254.169.254', family: 4 }];
      if (name === 'local.example') return [{ address: '127.0.0.1', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }, { address: '::ffff:127.0.0.2', family: 6 }];
    });

    for (const endpoint of [
      'http://localhost./', 'http://127.9.8.7/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/',
      'http://[fe80::1]/', 'http://169.254.169.254/', 'http://10.20.30.40/', 'http://[fc00::1]/',
      'http://allowed.example:7443/', 'http://outside.example/', 'http://eu.gateway.example/',
      'http://metadata.example/health', 'http://local.example:7443/health',
    ]) {
      expect((await through(proxy, endpoint)).status, endpoint).toBe(403);
    }
    await addresses.during({ apiEndpoint: 'http://127.0.0.1:18080' }, async () => {
      expect((await through(proxy, 'http://127.0.0.1:18080/v1/models')).status).toBe(403);
      const tunnel = request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: '127.0.0.1:18080' });
      const connected = once(tunnel, 'connect');
      tunnel.end();
      const [reply, socket] = await connected;
      socket.destroy();
      expect(reply.statusCode).toBe(403);
    });
    expect(network.lookup.mock.calls).toEqual(['eu.gateway.example', 'metadata.example', 'local.example'].map(name => [name, { all: true }]));
    expect(network.dial).not.toHaveBeenCalled();
  });

  it('forwards HTTP and CONNECT over a private Unix socket with pinned IPs and closes live tunnels', async () => {
    let captured: Record<string, string | string[] | undefined> | undefined;
    const origin = createHttpServer((input, output) => {
      let body = '';
      input.setEncoding('utf8');
      input.on('data', chunk => { body += chunk; });
      input.on('end', () => {
        captured = {
          path: input.url,
          host: input.headers.host,
          proxyAuth: input.headers['proxy-authorization'],
          privateHop: input.headers['x-private-hop'],
          body,
        };
        output.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      });
    });
    const echo = createTcpServer(socket => socket.pipe(socket));
    for (const service of [origin, echo]) {
      service.listen(0, '127.0.0.1');
      await once(service, 'listening');
      cleanups.push(() => new Promise(resolve => service.close(() => resolve())));
    }
    const originPort = (origin.address() as AddressInfo).port;
    const echoPort = (echo.address() as AddressInfo).port;
    const webhook = `http://api.example:${originPort}/webhook?token=fixture`;
    const addresses = new SourceAddresses({
      settings: [
        { kind: 'text', key: 'endpoint', label: 'Endpoint' },
        { kind: 'text', key: 'tunnel', label: 'Tunnel' },
      ],
    }, () => ({ endpoint: webhook, tunnel: `https://tunnel.example:${echoPort}/service` }));
    const proxy = await startPluginEgress(addresses, 'unix', vi.fn());
    cleanups.push(proxy.close);
    expect((await stat(dirname(proxy.socketPath!))).mode & 0o777).toBe(0o700);
    network.lookup.mockImplementation(async name => [{ address: name === 'profile.example' ? '93.184.216.34' : '10.20.30.40', family: 4 }]);

    expect((await through(proxy, 'http://outside.example/')).status).toBe(403);
    expect((await through(proxy, `http://api.example:${echoPort}/webhook`)).status).toBe(403);
    const result = await through(proxy, webhook, {
      method: 'POST',
      headers: { connection: 'x-private-hop', 'x-private-hop': 'remove', 'proxy-authorization': 'remove', host: 'ignored.example' },
    }, 'body');
    expect(result.status).toBe(200);
    expect(result.body).toBe('ok');
    expect(captured).toEqual({
      path: '/webhook?token=fixture',
      host: `api.example:${originPort}`,
      proxyAuth: undefined,
      privateHop: undefined,
      body: 'body',
    });

    const tunnelRequest = request({ socketPath: proxy.socketPath!, method: 'CONNECT', path: `tunnel.example:${echoPort}`, agent: false });
    const connected = once(tunnelRequest, 'connect');
    tunnelRequest.end();
    const [tunnelReply, tunnelSocket] = await connected;
    try {
      expect(tunnelReply.statusCode).toBe(200);
      const echoed = once(tunnelSocket, 'data');
      tunnelSocket.write('configured tunnel');
      expect((await echoed)[0].toString()).toBe('configured tunnel');
    } finally {
      tunnelSocket.destroy();
    }

    const client = new Socket();
    cleanups.push(async () => { client.destroy(); });
    const overrides = { apiEndpoint: `https://profile.example:${echoPort}/v1` };
    const closed = once(client, 'close');
    await addresses.during(overrides, async () => {
      client.connect(proxy.socketPath!);
      await once(client, 'connect');
      const received = new Promise<string>((resolve, reject) => {
        let reply = '';
        client.on('error', reject);
        client.on('data', chunk => {
          reply += chunk.toString();
          if (reply.includes('echo body')) resolve(reply);
        });
      });
      await addresses.during(overrides, async () => {
        client.write(`CONNECT profile.example:${echoPort} HTTP/1.1\r\nHost: profile.example:${echoPort}\r\n\r\necho body`);
        expect(await received).toBe('HTTP/1.1 200 Connection Established\r\n\r\necho body');
      });
      const echo = once(client, 'data');
      client.write('still granted');
      expect((await echo)[0].toString()).toBe('still granted');
    });
    expect(network.dial.mock.calls).toEqual([
      [{ host: '10.20.30.40', port: originPort }],
      [{ host: '10.20.30.40', port: echoPort }],
      [{ host: '93.184.216.34', port: echoPort }],
    ]);
    await closed;
    expect((await through(proxy, `http://profile.example:${echoPort}/`)).status).toBe(403);
    await proxy.close();
    await expect(stat(dirname(proxy.socketPath!))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['profile', 'manifest', 'setting'])('rechecks the %s grant for a streaming HTTP response', async kind => {
    const origin = createHttpServer((_request, response) => { response.write('first'); });
    origin.listen(0, '127.0.0.1');
    await once(origin, 'listening');
    cleanups.push(() => new Promise(resolve => origin.close(() => resolve())));
    const endpoint = `http://api.example:${(origin.address() as AddressInfo).port}`;
    let configured = '';
    const addresses = new SourceAddresses({
      contributes: { modelSources: [{ id: 'test.plugin.models', title: {}, hosts: kind === 'manifest' ? ['api.example'] : [] }] },
      settings: [{ kind: 'text', key: 'url', label: 'URL' }],
    }, () => ({ url: configured }));
    const proxy = await startPluginEgress(addresses, 'tcp', vi.fn());
    cleanups.push(proxy.close);
    network.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const upstream = once(origin, 'request');
    const clientResponse = await addresses.during({ apiEndpoint: endpoint }, async () => {
      const req = request({ host: '127.0.0.1', port: proxy.port, path: endpoint });
      const received = once(req, 'response');
      req.end();
      const [response] = await received;
      response.on('error', () => undefined);
      expect((await once(response, 'data'))[0].toString()).toBe('first');
      if (kind === 'setting') configured = endpoint;
      return response;
    });
    const [, response] = await upstream;
    if (kind === 'profile') {
      if (!response.destroyed) await once(response, 'close');
    } else {
      // An explicit grant still covers this exact connection after the last profile call.
      const nextChunk = once(clientResponse, 'data');
      response.end('last');
      expect((await nextChunk)[0].toString()).toBe('last');
    }
  });

  it('holds a failed listener until its owner releases the port', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const fatal = vi.fn();
    const addresses = new SourceAddresses({}, () => ({}));
    const proxy = await startPluginEgress(addresses, 'tcp', fatal);
    cleanups.push(proxy.close);
    const listener = listen.mock.contexts[0] as Server;
    listen.mockRestore();
    listener.emit('error', new Error('listener failed'));
    expect(fatal).toHaveBeenCalledOnce();
    expect(listener.listening).toBe(true);
    await expect(through(proxy, 'http://allowed.example')).rejects.toThrow();
    expect(network.lookup).not.toHaveBeenCalled();
    await proxy.close();
    expect(listener.listening).toBe(false);
  });
});
