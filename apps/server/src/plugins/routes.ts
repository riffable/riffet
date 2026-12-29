import { createHash } from 'node:crypto';
import { linkOfRequest } from '../links/socket.js';
import { createReadStream } from 'node:fs';
import { basename, join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PluginDescriptor, PluginMarketList, PluginsResponse } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { clientKinds } from './page.js';
import { clientCapabilities, descriptorsForClient, pageKinds, pageSubpages } from './client-capabilities.js';
import { localRequest } from '../auth.js';
import { visibleSessionsForClient } from '../native/client-features.js';
import type { ServerCacheRegistry } from '../memory/cache-registry.js';
import type { RouteDeps } from '../routes/deps.js';
import { MAX_ARCHIVE_BYTES } from '../plugins-host/archive.js';
import { parseMultipart } from '../plugins-host/multipart.js';
import { PluginUpdateChecks } from './update-check.js';
import { addMarketSource, checkMarketReference, downloadMarketPackage, marketOffer, marketRecord, marketSources, removeMarketSource, resolveMarketPackage, setMarketSourceEnabled } from '../plugins-host/market.js';

/** A grant is a JSON list of capability names, or a comma-separated line of them. */
function grantOf(text: string): string[] {
  const value = text.trim();
  if (value.startsWith('[')) {
    try { const parsed: unknown = JSON.parse(value); if (Array.isArray(parsed)) return parsed.map(String); } catch { /* falls through to the error */ }
    throw new AppError('INVALID_INPUT', 'grant must be a list of capability names');
  }
  return value ? value.split(',').map(item => item.trim()).filter(Boolean) : [];
}

/** Built-in plugins (docs/PLUGIN_ARCHITECTURE.md). Device codes stay in the registry; clients only see a flow id. */
export function registerPluginRoutes(app: FastifyInstance, deps: Pick<RouteDeps, 'plugins'> & Partial<Pick<RouteDeps, 'store' | 'auth' | 'clientAccess'>>, caches?: ServerCacheRegistry): void {
  const { plugins } = deps;
  const canManageTrusted = (request: FastifyRequest) => deps.clientAccess ? deps.clientAccess(request).capabilities.includes('admin') : localRequest(request);
  if (deps.store && deps.auth) registerChannelRoute(app, plugins, deps.store, deps.auth, deps.clientAccess);
  const install = async (request: FastifyRequest, input: Parameters<typeof plugins.install>[0], details: Record<string, unknown> = {}) => {
    try { return forClient(request, [await plugins.install(input)])[0]!; }
    catch (error) {
      if (error instanceof AppError && (error.code === 'PLUGIN_GRANT_REQUIRED' || error.code === 'PLUGIN_TRUST_REQUIRED') && error.details && typeof error.details === 'object') {
        throw new AppError(error.code, error.message, error.statusCode, { ...error.details, ...details, trustedAllowed: canManageTrusted(request) });
      }
      throw error;
    }
  };
  // A client that names what it draws (`PLUGIN_CAPABILITIES_HEADER`) is not sent views and commands it cannot show; one that does not is sent all.
  const list = async (request: FastifyRequest): Promise<PluginsResponse> => ({ integrations: descriptorsForClient(await plugins.descriptors(), clientCapabilities(request.headers, request.query)), recovery: plugins.store.recovery() });
  // The write endpoints answer with the changed plugin(s), as `list` does: filtered for the client that named its capabilities.
  const forClient = (request: FastifyRequest, items: PluginDescriptor[]): PluginDescriptor[] => descriptorsForClient(items, clientCapabilities(request.headers, request.query));
  const marketOptions = () => ({
    sources: marketSources(plugins.store), ports: plugins.serverPorts(), installed: plugins.marketPackages(),
  });
  const checks = new PluginUpdateChecks(join(plugins.packages.root, 'update-check.json'), marketOptions);
  const unregister = caches?.register(checks);
  app.addHook('onClose', async () => { unregister?.(); checks.close(); });
  const marketList = async (request: FastifyRequest, fresh = false, locale?: string): Promise<PluginMarketList> => ({
    ...await checks.list(fresh ? 'refresh' : 'browse', locale), trustedAllowed: canManageTrusted(request),
  });
  app.get('/api/integrations/updates', () => checks.check());
  // The last evaluation: only `refresh` detects again.
  app.get('/api/integrations', list);
  app.post<{ Body: { enabled?: unknown } }>('/api/integrations/recovery', async request => {
    if (typeof request.body?.enabled !== 'boolean') throw new AppError('INVALID_INPUT', 'enabled must be a boolean');
    await plugins.setRecovery(request.body.enabled); return list(request);
  });
  app.post<{ Params: { id: string } }>('/api/integrations/:id/diagnostics', async request => plugins.diagnostics(request.params.id));
  app.get<{ Params: { id: string } }>('/api/integrations/:id/logs', async request => ({ logs: await plugins.logs(request.params.id) }));
  app.post<{ Params: { id: string }; Body: unknown }>('/api/integrations/:id/activate', { bodyLimit: 4096 }, async request => plugins.activateView(request.params.id, request.body));
  const mayManageAccount = (request: FastifyRequest) => deps.clientAccess?.(request).capabilities.includes('admin') === true;
  // The plugin's own page and README (docs/PLUGIN_ARCHITECTURE.md「插件页」).
  app.get<{ Params: { id: string }; Querystring: { locale?: string; kinds?: string; path?: string; pluginCapabilities?: string } }>('/api/integrations/:id/page', async request => {
    const caps = clientCapabilities(request.headers, request.query);
    return plugins.page(request.params.id, request.query.locale, pageKinds(clientKinds(request.query.kinds), caps), request.query.path, pageSubpages(caps), mayManageAccount(request));
  });
  app.post<{ Params: { id: string }; Body: unknown; Querystring: { kinds?: string; pluginCapabilities?: string } }>('/api/integrations/:id/page', { bodyLimit: 64 * 1024 }, async request => {
    const caps = clientCapabilities(request.headers, request.query);
    const admin = mayManageAccount(request) && deps.auth ? new AbortController() : undefined;
    const unwatch = admin && deps.auth?.onRevoke(request, () => admin.abort());
    try {
      return await plugins.changePage(request.params.id, request.body, pageKinds(clientKinds(request.query.kinds), caps), pageSubpages(caps), admin?.signal);
    } finally { unwatch?.(); }
  });
  app.get<{ Params: { id: string }; Querystring: { locale?: string } }>('/api/integrations/:id/readme', async request => plugins.readme(request.params.id, request.query.locale));
  app.post<{ Params: { id: string } }>('/api/integrations/:id/reload', async request => plugins.reload(request.params.id));

  app.post<{ Body: { path?: unknown } }>('/api/integrations/development', { bodyLimit: 4096 }, async request => {
    if (!canManageTrusted(request)) throw new AppError('PLUGIN_DEVELOPMENT_LOCAL_ONLY', 'Development links require an encrypted administrator session', 403);
    if (typeof request.body?.path !== 'string' || !request.body.path) throw new AppError('INVALID_INPUT', 'path must be text');
    return plugins.linkDevelopment(request.body.path);
  });
  app.delete<{ Params: { id: string } }>('/api/integrations/development/:id', async request => {
    if (!canManageTrusted(request)) throw new AppError('PLUGIN_DEVELOPMENT_LOCAL_ONLY', 'Development links require an encrypted administrator session', 403);
    return { integrations: await plugins.unlinkDevelopment(request.params.id) };
  });

  // The plugin indexes (docs/PLUGINS.md「插件市场」): what can be installed from them, and one release before installing it.
  app.get<{ Querystring: { refresh?: string; locale?: string } }>('/api/integrations/market', async (request): Promise<PluginMarketList> => marketList(request, request.query.refresh === '1', request.query.locale || undefined));
  app.get<{ Params: { id: string }; Querystring: { version?: string; source?: string } }>('/api/integrations/market/:id', async request => {
    const found = await resolveMarketPackage(checkMarketReference({ id: request.params.id, version: request.query.version || undefined, source: request.query.source || undefined }), marketOptions());
    return { ...marketOffer(found), ...(found.trustedRequired ? { trustedAllowed: canManageTrusted(request) } : {}) };
  });
  // Any signed-in client may manage sources: adding one decides what can be found, and every install still needs its grant.
  app.post<{ Body: { url?: unknown } }>('/api/integrations/sources', { bodyLimit: 4096 }, async request => {
    if (typeof request.body?.url !== 'string' || !request.body.url.trim()) throw new AppError('INVALID_INPUT', 'url must be text');
    await addMarketSource(plugins.store, request.body.url, { ports: plugins.serverPorts() });
    return marketList(request);
  });
  app.patch<{ Params: { id: string }; Body: { enabled?: unknown } }>('/api/integrations/sources/:id', { bodyLimit: 4096 }, async request => {
    if (typeof request.body?.enabled !== 'boolean') throw new AppError('INVALID_INPUT', 'enabled must be a boolean');
    setMarketSourceEnabled(plugins.store, request.params.id, request.body.enabled);
    return marketList(request);
  });
  app.delete<{ Params: { id: string } }>('/api/integrations/sources/:id', async request => {
    removeMarketSource(plugins.store, request.params.id);
    return marketList(request);
  });

  app.post('/api/integrations/refresh', { bodyLimit: 4096 }, async request => { await plugins.refresh(); return list(request); });
  app.patch<{ Body: unknown }>('/api/integrations', { bodyLimit: 4096 }, async request => {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError('INVALID_INTEGRATION_UPDATE', 'Expected an object');
    const { defaultSharePublisher, ...rest } = body as Record<string, unknown>;
    if (Object.keys(rest).length) throw new AppError('INVALID_INTEGRATION_UPDATE', `Unknown field ${Object.keys(rest)[0]}`);
    if (defaultSharePublisher !== undefined) plugins.setDefaultSharePublisher(defaultSharePublisher);
    return list(request);
  });

  // Installing: a multipart upload of a .tgz (`package`, with `grant`), `{ path, grant }` naming a
  // directory or .tgz on this machine (requiring an encrypted administrator session), or
  // `{ market: { source?, id, version? }, grant }`, a release of a plugin index that the server downloads.
  // The parser is local to this scope so no other route accepts a multipart body.
  void app.register(async scope => {
    scope.addContentTypeParser('multipart/form-data', { parseAs: 'buffer', bodyLimit: MAX_ARCHIVE_BYTES + 1024 * 1024 }, (_request, body, done) => done(null, body));
    scope.post('/api/integrations/install', { bodyLimit: MAX_ARCHIVE_BYTES + 1024 * 1024 }, async (request: FastifyRequest) => {
      const type = request.headers['content-type'] ?? '';
      if (type.toLowerCase().startsWith('multipart/form-data')) {
        const parts = parseMultipart(request.body as Buffer, type);
        const file = parts.find(part => part.name === 'package' && part.filename !== undefined);
        if (!file) throw new AppError('INVALID_INPUT', 'Expected a file in the "package" field');
        const grant = parts.filter(part => part.name === 'grant').flatMap(part => grantOf(part.data.toString('utf8')));
        const trust = parts.filter(part => part.name === 'trusted');
        const choice = trust[0]?.data.toString('utf8').trim();
        if (trust.length > 1 || (choice !== undefined && choice !== 'true' && choice !== 'false')) throw new AppError('INVALID_INPUT', 'trusted must be true or false');
        if (choice === 'true' && !canManageTrusted(request)) throw new AppError('PLUGIN_TRUST_LOCAL_ONLY', 'Trusted installation requires an encrypted administrator session', 403);
        return install(request, { input: { archive: file.data }, source: `upload:${basename(file.filename!).slice(0, 120) || 'package.tgz'}`, grant, ...(choice === 'true' ? { trusted: true } : {}) });
      }
      const body = request.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError('INVALID_INPUT', 'Expected a multipart upload, { path, grant } or { market, grant }');
      const { path, grant, trusted, market } = body as Record<string, unknown>;
      if (trusted !== undefined && typeof trusted !== 'boolean') throw new AppError('INVALID_INPUT', 'trusted must be a boolean');
      // From the plugin index: any encrypted administrator session may confirm trust, as for an upload.
      if (market !== undefined) {
        const reference = checkMarketReference(market);
        if (trusted === true && !canManageTrusted(request)) throw new AppError('PLUGIN_TRUST_LOCAL_ONLY', 'Trusted installation requires an encrypted administrator session', 403);
        const options = marketOptions();
        const found = await resolveMarketPackage(reference, options);
        const archive = await downloadMarketPackage(found, { ports: options.ports });
        return install(request, { input: { archive }, source: marketRecord(found), grant, expected: found, ...(trusted === true ? { trusted: true } : {}) }, { sourceId: found.sourceId });
      }
      if (typeof path !== 'string' || !path) throw new AppError('INVALID_INPUT', 'path must be text');
      if (!canManageTrusted(request)) throw new AppError('PLUGIN_PATH_INSTALL_LOCAL_ONLY', 'Installing from a path requires an encrypted administrator session; upload the package instead', 403);
      return install(request, { input: { path }, source: `path:${path}`, grant, ...(trusted === true ? { trusted: true } : {}) });
    });
  });

  app.patch<{ Params: { id: string }; Body: unknown }>('/api/integrations/:id', { bodyLimit: 256 * 1024 }, async request => forClient(request, [await plugins.update(request.params.id, request.body)])[0]);
  app.post<{ Params: { id: string; version: string } }>('/api/integrations/:id/versions/:version/select', { bodyLimit: 4096 }, async request => forClient(request, [await plugins.selectVersion(request.params.id, request.params.version)])[0]);
  app.delete<{ Params: { id: string; version: string } }>('/api/integrations/:id/versions/:version', async request => ({ integrations: forClient(request, await plugins.uninstallVersion(request.params.id, request.params.version)) }));
  app.delete<{ Params: { id: string }; Querystring: { source?: string; path?: string } }>('/api/integrations/:id', async request => {
    const { source, path } = request.query;
    if (source !== undefined && source !== 'installed' && source !== 'development') throw new AppError('INVALID_INPUT', 'source must be installed or development');
    if (path !== undefined && typeof path !== 'string') throw new AppError('INVALID_INPUT', 'path must be text');
    return { integrations: forClient(request, await plugins.uninstall(request.params.id, { source, path, allowDevelopment: canManageTrusted(request) })) };
  });
  app.delete<{ Params: { id: string } }>('/api/integrations/:id/data', async request => ({ integrations: forClient(request, await plugins.deleteData(request.params.id)) }));
  app.post<{ Params: { id: string; action: string } }>('/api/integrations/:id/actions/:action', { bodyLimit: 4096 }, async request => plugins.runAction(request.params.id, request.params.action));
  app.post<{ Params: { id: string; flowId: string } }>('/api/integrations/:id/flows/:flowId/poll', { bodyLimit: 4096 }, async request => plugins.pollFlow(request.params.id, request.params.flowId));
  // The files of a development or installed package, such as its web entry. Never a built-in's.
  app.get<{ Params: { id: string; '*': string } }>('/api/integrations/:id/files/*', async (request, reply) => {
    const { file, type } = await plugins.developmentFile(request.params.id, request.params['*']);
    // Package bytes on the app's own origin: opened as a page (an SVG with a script, say) they would run with the user's session.
    // Every client fetches these or loads them as subresources, where the sandbox does not apply.
    return reply.type(type).header('Cache-Control', 'no-cache').header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "sandbox; default-src 'none'").send(createReadStream(file));
  });
}

function registerChannelRoute(app: FastifyInstance, plugins: RouteDeps['plugins'], store: RouteDeps['store'], auth: RouteDeps['auth'], clientAccess?: RouteDeps['clientAccess']): void {
  // A plugin's per-session socket (`contributes.channels`, docs/BROWSER.md §5). The user is checked by the API hook; the
  // session, the plugin being on and the declaration here. Turning the plugin off or revoking the login closes it.
  app.get<{ Params: { id: string; name: string }; Querystring: { sessionId?: string; peerSession?: string } }>('/api/integrations/:id/channels/:name', { websocket: true }, (socket, request) => {
    const found = plugins.channel(request.params.id, request.params.name);
    if (!found) { socket.close(4503, 'Channel unavailable'); return; }
    const peer = request.query.peerSession;
    const linkedServerId = linkOfRequest(request.raw);
    const canChat = clientAccess?.(request).capabilities.includes('chat') ?? false;
    let sessionId: string;
    let projectId: string | undefined;
    if (peer !== undefined) {
      // Only direct service calls may name a session from another server.
      if (!linkedServerId || request.headers['x-riffet-link-origin'] !== undefined || !canChat || !found.handler.openPeer || typeof peer !== 'string' || !peer || peer.length > 200 || request.query.sessionId !== undefined) {
        socket.close(4403, 'Peer channel denied'); return;
      }
      sessionId = 'linked-' + createHash('sha256').update(JSON.stringify([linkedServerId, peer])).digest('hex');
    } else {
      let session: ReturnType<typeof store.getSession> | undefined;
      try { session = store.getSession(String(request.query.sessionId ?? '')); } catch { /* answered below */ }
      if (!session || session.archivedAt) { socket.close(4404, 'No such conversation'); return; }
      sessionId = session.id;
      projectId = session.projectId;
    }
    const controller = new AbortController();
    const close = () => { if (socket.readyState <= 1) socket.close(4503, 'Plugin turned off'); };
    found.signal.addEventListener('abort', close, { once: true });
    const unwatch = auth.onRevoke(request, () => socket.terminate());
    socket.once('close', () => { controller.abort(); unwatch(); found.signal.removeEventListener('abort', close); });
    let handlers: ReturnType<typeof found.handler.open>;
    try {
      const transport: import('@riffet/plugin-api').PluginChannelSocket = {
        send: data => { if (socket.readyState === 1) socket.send(data); },
        close: (code, reason) => socket.close(code ?? 1000, reason),
        get bufferedAmount() { return socket.bufferedAmount; },
      };
      const context = { sessionId, signal: controller.signal, canChat };
      handlers = peer !== undefined ? found.handler.openPeer!({ ...context, linkedServerId: linkedServerId! }, transport) : found.handler.open({
        ...context, projectId,
        visibleSessionTitle(id) {
          try {
            const source = store.getSession(id);
            if (!source.archivedAt) return visibleSessionsForClient(request.headers, [source], key => store.getProject(key))[0]?.title;
          } catch { /* removed conversation or project */ }
          return undefined;
        },
      }, transport);
    } catch { socket.close(1011, 'Channel failed to open'); return; }
    socket.on('message', (raw: Buffer | ArrayBuffer | Buffer[], binary: boolean) => {
      try { auth.authenticate(request); } catch { socket.terminate(); return; }
      const bytes = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer);
      try { handlers?.message?.(binary ? new Uint8Array(bytes) : bytes.toString('utf8'), binary); } catch { /* the plugin's own failure */ }
    });
  });
}
