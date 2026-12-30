import type { FastifyInstance, FastifyRequest } from 'fastify';
import { CLIENT_FEATURES_HEADER } from '../../../../packages/contracts/src/index.js';
import { SERVER_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { AppError } from '../errors.js';
import { RIFFET_PACKAGES } from '../riffet-mcp/adb.js';
import type { RouteDeps } from './deps.js';
import { peerCertificateFingerprint } from '../access/tls.js';

/**
 * A paired device's own side of the device channel (docs/DEVICES.md §3). Every `/api/devices/me` route
 * takes only the device's bearer token: a browser cookie, even a paired browser's, is not a device that
 * can serve calls. The conversation's device-action log is an ordinary signed-in route.
 */
export function registerDeviceRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { auth, devices, adb, streams, store } = deps;
  const me = (request: FastifyRequest) => {
    const context = auth.authenticate(request, true);
    if (context.kind !== 'device' || !context.deviceId) throw new AppError('DEVICE_TOKEN_REQUIRED', 'Only a paired device can use this route', 403);
    return context.deviceId;
  };
  app.put('/api/devices/me', async request => {
    const header = request.headers[CLIENT_FEATURES_HEADER];
    const features = [...new Set((Array.isArray(header) ? header.join(',') : header ?? '').split(',').map(item => item.trim()).filter(item => item && item.length <= 64))].slice(0, 64);
    return devices.report(me(request), request.body, features);
  });
  // A device paired before TLS binds the certificate it now presents (docs/TRANSPORT-SECURITY.md §11); its token then needs it.
  app.put('/api/devices/me/certificate', async request => {
    const deviceId = me(request);
    const fingerprint = peerCertificateFingerprint(request.raw.socket);
    if (!fingerprint) throw new AppError('CLIENT_CERTIFICATE_REQUIRED', 'Present the device certificate over TLS', 400);
    const outcome = auth.bindDeviceCertificate(deviceId, fingerprint);
    if (outcome === 'bound') deps.recordSecurity(request, 'device-certificate-bound', { subject: auth.device(deviceId)?.name ?? deviceId, subjectId: deviceId });
    return { bound: true };
  });
  const packageName = (value: unknown) => {
    if (typeof value !== 'string' || !RIFFET_PACKAGES.has(value)) throw new AppError('INVALID_PACKAGE_NAME', 'packageName must name the Riffet app', 400);
    return value;
  };
  // Optional shortcut: the phone is also on this Mac's adb. Identified by the installation id it wrote to its app files, never by model.
  app.get<{ Querystring: { package?: string } }>('/api/devices/me/adb', async request => {
    const deviceId = me(request);
    return adb.status(auth.installationIdOf(deviceId), packageName(request.query.package));
  });
  app.post('/api/devices/me/adb/grant', async request => {
    const deviceId = me(request);
    return adb.grant(auth.installationIdOf(deviceId), packageName((request.body as { packageName?: unknown } | null)?.packageName));
  });
  app.get('/api/devices/me/stream', async (request, reply) => {
    const deviceId = me(request);
    // Revoking the device ends its stream at once, not at its next reconnect.
    const unwatch = auth.onRevoke(request, () => reply.raw.destroy());
    reply.raw.once('close', unwatch);
    reply.hijack(); streams.add(reply.raw);
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    reply.raw.write(': connected\n\n');
    const disconnect = devices.connect(deviceId, (event, data) => {
      if (reply.raw.destroyed || reply.raw.writableEnded) return;
      // A device that stopped reading is dropped; it replays what it missed when it reconnects.
      if (reply.raw.writableLength > SERVER_BUDGET.eventStreamBackpressureBytes) { reply.raw.end(); return; }
      reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }, () => reply.raw.destroy());
    reply.raw.on('close', () => { disconnect(); streams.delete(reply.raw); });
  });
  app.post<{ Params: { callId: string } }>('/api/devices/me/calls/:callId/result', async request => devices.answer(me(request), request.params.callId, request.body));
  app.post<{ Params: { callId: string } }>('/api/devices/me/calls/:callId/files', async request => devices.attach(me(request), request.params.callId, request.body));
  // Proactive Phone -> Server push channel (docs/MOBILE-PLUGINS.md §1.4 / §1.6): notification triggers & capsule snapshots.
  app.post('/api/devices/me/events', async request => {
    const deviceId = me(request);
    const record = auth.device(deviceId);
    if (!record?.allowControl) throw new AppError('DEVICE_NOT_ALLOWED', 'This device does not allow control', 403);
    const body = (request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? request.body : null) as Record<string, unknown> | null;
    if (!body) throw new AppError('INVALID_ARGUMENT', 'Event body must be a JSON object', 400);
    const pluginId = typeof body.pluginId === 'string' && body.pluginId.length > 0 && body.pluginId.length <= 120 ? body.pluginId : null;
    const kind = typeof body.kind === 'string' && body.kind.length > 0 && body.kind.length <= 120 ? body.kind : null;
    if (!pluginId || !kind) throw new AppError('INVALID_ARGUMENT', 'pluginId and kind are required non-empty strings', 400);
    const payload = body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload) ? body.payload as Record<string, unknown> : {};
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized, 'utf8') > 64 * 1024) throw new AppError('INVALID_ARGUMENT', 'Event payload exceeds 64 KiB', 400);
    const requestedSession = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : '';
    let targetSessionId = '';
    if (requestedSession) {
      const session = store.getSession(requestedSession);
      const allowedGroups = session.toolGroups ?? [];
      if (!allowedGroups.includes(`device:${deviceId}`)) throw new AppError('DEVICE_NOT_ALLOWED', 'Session is not bound to this device', 403);
      targetSessionId = session.id;
    }
    const title = typeof payload.triggerName === 'string' ? payload.triggerName : `${pluginId} · ${kind}`;
    const summary = typeof payload.text === 'string' && payload.text.trim()
      ? `${typeof payload.title === 'string' && payload.title ? `${payload.title}: ` : ''}${payload.text}`.slice(0, 1000)
      : serialized.slice(0, 1000);
    const notice = deps.notices.add({
      sessionId: targetSessionId,
      title: title.slice(0, 120),
      body: summary,
      source: 'plugin',
      senderName: record.name || deviceId,
      kind: 'message',
    });
    return { accepted: true, eventId: notice.id };
  });
  // A conversation's record of what it did on device screens, read like its notices: not a device route.
  app.get<{ Params: { id: string } }>('/api/sessions/:id/device-actions', async request => {
    store.getSession(request.params.id);
    return devices.audit.list(request.params.id);
  });
}
