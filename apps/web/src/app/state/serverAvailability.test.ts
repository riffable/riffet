import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerInfo } from '@contracts';
import { requestResponse, subscribeServerReachability, type ServerReachabilityEvent } from '@/lib/api';
import { HttpError } from '@/lib/errors';
import { forgetServer, locate } from '@/lib/server-routing';
import { isUncertainRequest } from '../session/nativeOutbox';
import { createListsStore } from './listsStore';
import { readServerAvailability } from './serverAvailability';
import { createSettingsStore } from './settingsStore';

const SERVERS: ServerInfo[] = [
  { id: 'self', name: 'Local', alias: 'local', self: true, online: true, inbound: true, outbound: true, compatible: true },
  { id: 'peer-1', name: 'Mac Studio', alias: 'studio', online: true, inbound: true, outbound: true, compatible: true },
  { id: 'peer-2', name: 'Linux Box', alias: 'linux', online: false, inbound: true, outbound: true, compatible: true },
];

describe('server availability', () => {
  afterEach(() => {
    forgetServer('peer-1');
    forgetServer('peer-2');
  });

  it('marks everything offline when the entry server is offline', () => {
    locate(['sess-peer-1'], 'peer-1');
    const result = readServerAvailability(
      { status: 'offline', servers: SERVERS, linkedStatus: { 'peer-1': 'fresh' } },
      { objectId: 'sess-peer-1' },
    );
    expect(result).toEqual({ offline: true, entryOffline: true, peerOffline: false });
  });

  it('isolates an offline linked peer to objects hosted on that peer', () => {
    locate(['sess-peer-1'], 'peer-1');
    locate(['sess-peer-2'], 'peer-2');
    const state = { status: 'fresh' as const, servers: SERVERS, linkedStatus: { 'peer-1': 'fresh' as const, 'peer-2': 'offline' as const } };

    expect(readServerAvailability(state, { objectId: 'sess-local' }).offline).toBe(false);
    expect(readServerAvailability(state, { objectId: 'sess-peer-1' }).offline).toBe(false);
    expect(readServerAvailability(state, { objectId: 'sess-peer-2' })).toEqual({
      offline: true,
      entryOffline: false,
      peerOffline: true,
      peerServerId: 'peer-2',
      serverName: 'Linux Box',
    });
  });

  it('respects explicit serverId targeting a peer or entry server', () => {
    const state = { status: 'fresh' as const, servers: SERVERS, linkedStatus: { 'peer-1': 'offline' as const } };
    expect(readServerAvailability(state, { serverId: 'self' }).offline).toBe(false);
    expect(readServerAvailability(state, { serverId: 'peer-1' })).toEqual({
      offline: true,
      entryOffline: false,
      peerOffline: true,
      peerServerId: 'peer-1',
      serverName: 'Mac Studio',
    });
  });

  it('treats explicit pre-acceptance 503 shutdown codes as rejected rather than uncertain', () => {
    expect(isUncertainRequest(new HttpError(503, 'The service is shutting down', 'DISPATCH_STOPPED'))).toBe(false);
    expect(isUncertainRequest(new HttpError(503, 'The workbench is starting', 'SERVICE_STARTING'))).toBe(false);
    expect(isUncertainRequest(new HttpError(503, 'The workbench is shutting down', 'SERVICE_CLOSED'))).toBe(false);
    expect(isUncertainRequest(new HttpError(503, 'Mac Studio is offline', 'LINK_OFFLINE'))).toBe(false);
    // Network drop or opaque gateway 503 remains uncertain because acceptance is unknown.
    expect(isUncertainRequest(new HttpError(0, 'Failed to fetch'))).toBe(true);
    expect(isUncertainRequest(new HttpError(503, 'Service Unavailable'))).toBe(true);
  });

  it('emits reachability only for network drops, opaque 502/503/504, or explicit server-unavailable codes', async () => {
    const events: ServerReachabilityEvent[] = [];
    const unsubscribe = subscribeServerReachability((event) => events.push(event));
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      // Healthy server returning an application-level 503 stays reachable.
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'NATIVE_PROFILE_UNAVAILABLE', message: 'No profile' } }), { status: 503, headers: { 'content-type': 'application/json' } }));
      await expect(requestResponse('/api/models')).rejects.toThrow();
      expect(events).toEqual([{ reachable: true }]);

      // Opaque proxy 503 marks entry unreachable.
      events.length = 0;
      fetchSpy.mockResolvedValueOnce(new Response('Service Unavailable', { status: 503 }));
      await expect(requestResponse('/api/models')).rejects.toThrow();
      expect(events).toEqual([{ reachable: false }]);

      // Linked peer restarting marks entry reachable and only that peer unreachable.
      events.length = 0;
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'SERVICE_CLOSED', message: 'Shutting down' } }), { status: 503, headers: { 'content-type': 'application/json' } }));
      await expect(requestResponse('/api/servers/peer-1/sessions')).rejects.toThrow();
      expect(events).toEqual([{ reachable: true }, { serverId: 'peer-1', reachable: false }]);
    } finally {
      unsubscribe();
      fetchSpy.mockRestore();
    }
  });

  it('keeps cached lists online on server 4xx/5xx bootstrap errors and only marks offline when unreachable', () => {
    const reload = vi.fn();
    const cached = {
      savedAt: Date.now(),
      bootstrap: { projects: [], sessions: [], terminals: [], settings: {}, csrfToken: '' },
    };
    const lists = createListsStore({
      settings: createSettingsStore({}),
      selectedSessionId: () => '',
      handlers: { selectSession: () => {}, reload },
      cache: { load: () => cached, save: () => {}, refresh: () => {}, clear: () => {}, retire: () => {} },
    });
    expect(lists.get().status).toBe('syncing');
    lists.fail('Project does not exist', false);
    expect(lists.get().status).toBe('fresh');
    expect(lists.get().bootError).toBe('Project does not exist');
    expect(lists.get().bootUnreachable).toBe(false);
    lists.retryConnection();
    expect(reload).toHaveBeenCalledTimes(1);

    lists.fail('无法连接 Riffet 服务器', true);
    expect(lists.get().status).toBe('offline');
    expect(lists.get().bootUnreachable).toBe(true);
  });
});
