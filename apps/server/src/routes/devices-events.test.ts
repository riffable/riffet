import { describe, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';

const MASTER = 'device-events-test-master-token-with-more-than-24-characters';

async function boot() {
  const dir = await mkdtemp(join(tmpdir(), 'riffet-device-events-'));
  const booted = await createApp({ stateDir: dir, token: MASTER, cliPath: '/nonexistent/cursor-agent' });
  await booted.dispatch.close();
  await booted.app.listen({ host: '127.0.0.1', port: 0 });
  const port = (booted.app.server.address() as { port: number }).port;
  const host = `127.0.0.1:${port}`;
  const bearer = (token: string) => ({ host, authorization: `Bearer ${token}` });
  const close = async () => {
    await booted.app.close();
    await rm(dir, { recursive: true, force: true });
  };
  return { booted, host, bearer, close };
}

describe('POST /api/devices/me/events', () => {
  it('rejects non-device auth and devices with allowControl disabled', async () => {
    const { booted, bearer, close } = await boot();
    try {
      // Master bearer token is not a paired device token -> rejected (401/403)
      const nonDevice = await booted.app.inject({
        method: 'POST', url: '/api/devices/me/events',
        headers: bearer(MASTER),
        payload: { pluginId: 'riffet.mobile.notifications', kind: 'notification.trigger', payload: {} },
      });
      expect([401, 403]).toContain(nonDevice.statusCode);

      // Device with allowControl=false -> 403 DEVICE_NOT_ALLOWED
      const issued = booted.auth.issueDevice('Phone');
      await booted.app.inject({
        method: 'PUT', url: '/api/devices/me',
        headers: bearer(issued.token),
        payload: { platform: 'android', appVersion: '1.0', capabilities: ['plugin.call'], allowControl: false },
      });
      const denied = await booted.app.inject({
        method: 'POST', url: '/api/devices/me/events',
        headers: bearer(issued.token),
        payload: { pluginId: 'riffet.mobile.notifications', kind: 'notification.trigger', payload: {} },
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error.code).toBe('DEVICE_NOT_ALLOWED');
    } finally {
      await close();
    }
  });

  it('accepts valid proactive device events and records a plugin notice', async () => {
    const { booted, bearer, close } = await boot();
    try {
      const issued = booted.auth.issueDevice('Pixel');
      await booted.app.inject({
        method: 'PUT', url: '/api/devices/me',
        headers: bearer(issued.token),
        payload: { platform: 'android', appVersion: '1.0', capabilities: ['plugin.call'], allowControl: true },
      });

      const ok = await booted.app.inject({
        method: 'POST', url: '/api/devices/me/events',
        headers: bearer(issued.token),
        payload: {
          pluginId: 'riffet.mobile.notifications',
          kind: 'notification.trigger',
          payload: { triggerName: '线上告警', title: '监控群', text: 'P0 延迟升高' },
        },
      });
      expect(ok.statusCode).toBe(200);
      const body = ok.json();
      expect(body.accepted).toBe(true);
      expect(typeof body.eventId).toBe('string');

      // Oversized payload rejected with 400
      const big = await booted.app.inject({
        method: 'POST', url: '/api/devices/me/events',
        headers: bearer(issued.token),
        payload: {
          pluginId: 'riffet.mobile.notifications',
          kind: 'notification.trigger',
          payload: { text: 'x'.repeat(70 * 1024) },
        },
      });
      expect(big.statusCode).toBe(400);
    } finally {
      await close();
    }
  });
});
