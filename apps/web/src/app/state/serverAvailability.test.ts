import { afterEach, describe, expect, it, vi } from 'vitest';
import { WEB_STORAGE_BUDGET, type LinkedTeamMember, type ServerInfo, type Session } from '@contracts';
import { api, apiFor, isUnreachable, linkedTeamAvatarUrl, requestResponse, subscribeServerReachability, type Bootstrap, type ProjectRecord, type ServerReachabilityEvent } from '@/lib/api';
import { HttpError } from '@/lib/errors';
import { forgetServer, locate } from '@/lib/server-routing';
import { isUncertainRequest } from '../session/nativeOutbox';
import { watchGitStatus } from './gitStatusStore';
import { createListsStore } from './listsStore';
import { createServerLists } from './serverLists';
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

  it('keeps returned bookmark ids on their source and reports a failed peer separately on bulk delete', async () => {
    locate(['s1'], 'peer-1');
    const fetcher = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ id: 'existing', sessionId: 's1' }))
      .mockResolvedValueOnce(Response.json({ marks: [{ id: 'other', sessionId: 's1' }] }))
      .mockResolvedValueOnce(Response.json({ error: { code: 'LINK_OFFLINE' } }, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    try {
      await api.createMark({ sessionId: 's1', id: 'new', kind: 'message', anchor: { messageId: 'reply' }, snapshot: { text: 'reply', at: new Date().toISOString() } });
      await api.marks({ sessionId: 's1' });
      const result = await api.deleteMarks(['existing', 'local', 'other']);
      expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
        '/api/servers/peer-1/marks', '/api/servers/peer-1/marks?sessionId=s1',
        '/api/servers/peer-1/marks/delete', '/api/marks/local',
      ]);
      expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body))).toEqual({ ids: ['existing', 'other'] });
      expect(result).toMatchObject({ removed: ['local'], failed: [{ ids: ['existing', 'other'] }] });
    } finally { fetcher.mockRestore(); }
  });

  it('falls back to SSE when a relay accepts the Git socket but the peer rejects the upgrade', () => {
    vi.useFakeTimers();
    const socket = { onopen: () => {}, onclose: () => {}, close: vi.fn() };
    const ws = vi.fn(function () { return socket; });
    const sse = vi.fn(function () { return Object.assign(new EventTarget(), { close() {} }); });
    vi.stubGlobal('WebSocket', ws);
    vi.stubGlobal('EventSource', sse);
    vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout, location: { href: 'http://localhost/' } }));
    vi.stubGlobal('document', new EventTarget());
    locate(['project'], 'peer-1');
    const stop = watchGitStatus('project');
    try {
      socket.onopen();
      socket.onclose();
      expect(ws).toHaveBeenCalledOnce();
      expect(sse).toHaveBeenCalledOnce();
      expect(sse).toHaveBeenCalledWith(expect.stringContaining('/api/servers/peer-1/projects/project/git/stream'));
    } finally {
      stop();
      vi.runAllTimers();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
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
      const error = await requestResponse('/api/models').catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(HttpError);
      expect(isUnreachable(error)).toBe(false);
      expect(events).toEqual([{ reachable: true }]);

      // The gateway and a failed fetch both need a list probe.
      events.length = 0;
      fetchSpy.mockResolvedValueOnce(new Response('Service Unavailable', { status: 503 }));
      await expect(requestResponse('/api/models')).rejects.toThrow();
      expect(events).toEqual([{ reachable: false, probe: true }]);

      // Linked peer restarting marks entry reachable and only that peer unreachable.
      events.length = 0;
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'SERVICE_CLOSED', message: 'Shutting down' } }), { status: 503, headers: { 'content-type': 'application/json' } }));
      await expect(requestResponse('/api/servers/peer-1/sessions')).rejects.toThrow();
      expect(events).toEqual([{ reachable: true }, { serverId: 'peer-1', reachable: false }]);

      // Network failure on a linked peer targets only that peer, not the entry server.
      events.length = 0;
      fetchSpy.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await expect(requestResponse('/api/servers/peer-1/sessions')).rejects.toThrow();
      expect(events).toEqual([{ serverId: 'peer-1', reachable: false, probe: true }]);

      // Best-effort keepalive beacons never flip the workbench offline on rejection.
      events.length = 0;
      fetchSpy.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await expect(requestResponse('/api/client-jank', { method: 'POST', keepalive: true })).rejects.toThrow();
      expect(events).toEqual([]);
    } finally {
      unsubscribe();
      fetchSpy.mockRestore();
    }
  });

  it('recovers from offline with a single bootstrap reload instead of a readSessions livelock', async () => {
    const cached = {
      savedAt: 1_000,
      bootstrap: { projects: [], sessions: [], terminals: [], settings: {}, csrfToken: '' },
    };
    let resolveBootstrap!: (response: Response) => void;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/bootstrap')) {
        return new Promise<Response>((resolve) => { resolveBootstrap = resolve; });
      }
      if (url.includes('/api/sessions')) {
        return Promise.resolve(new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json', ETag: 'W/"2"' } }));
      }
      if (url.includes('/api/terminals')) {
        return Promise.resolve(new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }));
    });
    class FakeEventSource {
      static CLOSED = 2;
      readyState = 1;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      addEventListener() {}
      close() {}
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;
    const stubWindow = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { href: 'http://127.0.0.1:4337/' },
    };
    const stubDocument = {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    if (!originalWindow) vi.stubGlobal('window', stubWindow);
    if (!originalDocument) vi.stubGlobal('document', stubDocument);

    let disconnect: (() => void) | undefined;
    try {
      let reloadCount = 0;
      let lists!: ReturnType<typeof createListsStore>;
      lists = createListsStore({
        settings: createSettingsStore({}),
        selectedSessionId: () => '',
        handlers: {
          selectSession: () => {},
          reload: () => {
            reloadCount += 1;
            void lists.load();
          },
        },
        cache: { load: () => cached, save: () => {}, refresh: () => {}, clear: () => {}, retire: () => {} },
      });
      disconnect = lists.connect();
      // A failed background request first checks sessions. A healthy list stays online.
      fetchSpy.mockRejectedValueOnce(new TypeError('Network request failed'));
      await expect(requestResponse('/api/models')).rejects.toThrow();
      await vi.waitFor(() => expect(lists.get().status).toBe('fresh'));
      expect(reloadCount).toBe(0);

      // An unavailable list confirms the outage.
      fetchSpy.mockRejectedValueOnce(new TypeError('Network request failed'))
        .mockRejectedValueOnce(new TypeError('Network request failed'));
      await expect(requestResponse('/api/models')).rejects.toThrow();
      await vi.waitFor(() => expect(lists.get().status).toBe('offline'));

      // Any reachable answer triggers a single sessions check -> single bootstrap reload.
      await requestResponse('/api/models');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(lists.get().status).toBe('syncing');
      expect(reloadCount).toBe(1);

      resolveBootstrap(new Response(
        JSON.stringify({ projects: [], sessions: [], terminals: [], settings: {}, csrfToken: '' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(lists.get().status).toBe('fresh');
      expect(reloadCount).toBe(1);
    } finally {
      disconnect?.();
      fetchSpy.mockRestore();
      vi.unstubAllGlobals();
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

  it('keeps the manual reconnect and discards deferred pushes from the old stream while bootstrap is pending', async () => {
    let finishBootstrap!: (value: Bootstrap) => void;
    vi.spyOn(api, 'bootstrap').mockReturnValue(new Promise((resolve) => { finishBootstrap = resolve; }));
    vi.spyOn(api, 'sessionsIfChanged').mockResolvedValue({ unchanged: true });
    vi.spyOn(api, 'terminalsIfChanged').mockResolvedValue({ unchanged: true });
    const sources: FakeEventSource[] = [];
    class FakeEventSource extends EventTarget {
      constructor() { super(); sources.push(this); }
      close = vi.fn();
      push(marks: number) { this.dispatchEvent(new MessageEvent('changed', { data: JSON.stringify({ marks }) })); }
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout, setInterval, clearInterval }));
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));

    const lists = createListsStore({
      settings: createSettingsStore({}), selectedSessionId: () => '', handlers: { selectSession() {}, reload() {} },
      cache: { load: () => undefined, save() {}, refresh() {}, clear() {}, retire() {} },
    });
    const changed = vi.fn();
    const unsubscribe = lists.onChanged(changed);
    const bootstrap = lists.load();
    const disconnect = lists.connect();
    try {
      expect(sources).toHaveLength(0);
      lists.retryConnection();
      sources[0]!.push(1);
      lists.retryConnection();
      expect(sources[0]!.close).toHaveBeenCalledOnce();
      sources[0]!.push(2);
      sources[1]!.push(3);
      sources[1]!.push(4);
      finishBootstrap({ projects: [], sessions: [], terminals: [], settings: {}, csrfToken: '' });
      await bootstrap;

      expect(sources).toHaveLength(2);
      expect(sources[1]!.close).not.toHaveBeenCalled();
      expect(changed.mock.calls).toEqual([[{ marks: 4 }]]);
    } finally {
      disconnect();
      unsubscribe();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it('follows a linked roster independently and clears its lists and cache when the link is removed', async () => {
    const member = { id: 'member', name: 'Reviewer', projectId: 'assistant', scope: { kind: 'global' } } satisfies LinkedTeamMember;
    const project = (id: string, system: ProjectRecord['system']) => ({ id, system }) as ProjectRecord;
    const conversation = { id: 'remote-conversation', projectId: 'assistant', agentMemberId: member.id, createdAt: '2026-12-01T00:00:00Z' } as Session;
    const empty: Bootstrap = { projects: [], sessions: [], terminals: [], settings: {}, csrfToken: '', protocol: { features: ['list-delta'], version: 3 } };
    const source = new Map<string, EventTarget>();
    class FakeEventSource extends EventTarget {
      constructor(url: string) { super(); source.set(url.split('?')[0]!, this); }
      close() {}
    }
    const values = new Map<string, string>();
    const storage = {
      get length() { return values.size; },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    };
    let servers = SERVERS;
    let peerOffline = false;
    let pendingPeer: Promise<Response> | undefined;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/api/servers') return Response.json({ servers });
      if (url === '/api/servers/peer-1/bootstrap') {
        return pendingPeer ?? Response.json({ ...empty, linkedTeamMembers: [member], projects: [project('assistant', 'assistant'), project('chat', 'quick-chat')], sessions: [conversation] });
      }
      if (url === '/api/servers/peer-2/bootstrap') return Response.json({ ...empty, projects: [project('old-assistant', 'assistant')] });
      if (url === '/api/bootstrap') return Response.json({ ...empty, servers });
      if (url === '/api/servers/peer-1/sessions' && !peerOffline) return Response.json(init?.method === 'POST' ? conversation : [conversation]);
      if (url === '/api/servers/peer-1/terminals' && !peerOffline) return Response.json([]);
      if (url === `/api/servers/peer-1/sessions/${conversation.id}/native/send` && !peerOffline) return Response.json({ id: 'run', sessionId: conversation.id });
      throw new TypeError('Failed to fetch');
    });
    vi.useFakeTimers();
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout, setInterval, clearInterval, localStorage: storage }));
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
    const lists = createServerLists({ settings: createSettingsStore({}), selectedSessionId: () => '', handlers: { selectSession() {}, reload() {} } });
    const push = (path: string, type: string, data: unknown) => source.get(path)?.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
    const peerStream = '/api/servers/peer-1/lists/stream';
    let disconnect: (() => void) | undefined;
    try {
      await lists.load();
      disconnect = lists.connect();
      const roster = lists.get().linkedTeams;
      const projects = lists.get().projects;
      expect(roster).toEqual({ 'peer-1': [member] });
      expect(projects.map(({ id }) => id)).toEqual(['assistant']);
      expect(lists.get().sessions.map(({ id }) => id)).toEqual([conversation.id]);
      expect(lists.get().teamMembers).toEqual([]);
      expect(linkedTeamAvatarUrl('/api/team/members/member/avatar?v=hash', 'peer-1')).toMatch(/^\/api\/servers\/peer-1\/team\/members\/member\/avatar\?v=hash&features=.*linked-team-v1/);
      expect(linkedTeamAvatarUrl('/api/servers/peer-2/team/members/member/avatar', 'peer-1')).toBeUndefined();
      await expect(apiFor('peer-1').createSession({ kind: 'native', projectId: member.projectId, agentMemberId: member.id, clientSessionId: conversation.id })).resolves.toMatchObject({ id: conversation.id });
      await expect(api.nativeSend(conversation.id, { commandId: 'command', text: 'Review' })).resolves.toMatchObject({ sessionId: conversation.id });

      push(peerStream, 'team', { linkedTeamMembers: [member] });
      expect(lists.get().linkedTeams).toBe(roster);
      peerOffline = true;
      await expect(requestResponse('/api/servers/peer-1/sessions')).rejects.toThrow();
      expect(lists.get().linkedStatus['peer-1']).toBe('offline');
      expect(lists.get().linkedTeams).toBe(roster);

      const previousStream = source.get(peerStream);
      peerOffline = false;
      lists.retryConnection('peer-1');
      await vi.waitFor(() => expect(lists.get().linkedStatus['peer-1']).toBe('fresh'));
      expect(source.get(peerStream)).not.toBe(previousStream);
      const renamed = { ...member, name: 'Maintainer' };
      push(peerStream, 'team', { linkedTeamMembers: [renamed] });
      previousStream?.dispatchEvent(new MessageEvent('team', { data: JSON.stringify({ linkedTeamMembers: [member] }) }));
      expect(lists.get().linkedTeams).toEqual({ 'peer-1': [renamed] });
      expect(lists.get().projects).toBe(projects);
      await vi.advanceTimersByTimeAsync(2_000 + WEB_STORAGE_BUDGET.listWriteMs);
      const peerCache = 'riffet.lists.peer-1';
      expect(JSON.parse(values.get(peerCache)!).bootstrap.linkedTeamMembers).toEqual([renamed]);
      expect(JSON.parse(values.get('riffet.lists')!).bootstrap.linkedTeamMembers).toBeUndefined();

      let finishPeer!: (response: Response) => void;
      pendingPeer = new Promise((resolve) => { finishPeer = resolve; });
      const loading = lists.load();
      await vi.waitFor(() => expect(fetchSpy.mock.calls.filter(([url]) => url === '/api/servers/peer-1/bootstrap')).toHaveLength(2));
      servers = SERVERS.filter(({ id }) => id !== 'peer-1');
      push('/api/lists/stream', 'servers', {});
      await vi.waitFor(() => expect(lists.get().linkedTeams).toEqual({}));
      finishPeer(Response.json({ ...empty, linkedTeamMembers: [member] }));
      await loading;
      lists.upsertSession({ ...conversation, title: 'Late update' });
      await vi.advanceTimersByTimeAsync(WEB_STORAGE_BUDGET.listWriteMs);
      expect(lists.get().linkedTeams).toEqual({});
      expect(lists.get().projects).toEqual([]);
      expect(lists.get().sessions).toEqual([]);
      expect(values.has(peerCache)).toBe(false);
    } finally {
      disconnect?.();
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it('replaces stalled list reads on retry and ignores their late results', async () => {
    class FakeEventSource extends EventTarget { close() {} }
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout, setInterval, clearInterval }));
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
    const pending = new Map<string, { signal: AbortSignal; finish: () => void }>();
    let stalled = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = String(input);
      if (!stalled) return Response.json([{ id: `${path}-fresh` }]);
      const isTerminals = path === '/api/terminals';
      const oldBody = isTerminals
        ? { error: { code: 'SERVICE_CLOSED', message: 'Shutting down' } }
        : [{ id: `${path}-old` }];
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          pending.set(path, { signal: init!.signal!, finish: () => {
            controller.enqueue(new TextEncoder().encode(JSON.stringify(oldBody)));
            controller.close();
          } });
        },
      }), { status: isTerminals ? 503 : 200, headers: { 'content-type': 'application/json' } });
    });
    const lists = createListsStore({
      settings: createSettingsStore({}), selectedSessionId: () => '',
      handlers: { selectSession() {}, reload() {} },
    });
    const disconnect = lists.connect();
    try {
      lists.retryConnection();
      // Fetch has returned the headers, but neither response body has finished.
      await Promise.resolve();
      expect(pending.size).toBe(2);
      lists.fail('无法连接 Riffet 服务器', true);
      stalled = false;
      lists.retryConnection();
      expect([...pending.values()].every(({ signal }) => signal.aborted)).toBe(true);
      await vi.waitFor(() => {
        expect(lists.get().status).toBe('fresh');
        expect(lists.get().sessions.map(({ id }) => id)).toEqual(['/api/sessions-fresh']);
        expect(lists.get().terminals.map(({ id }) => id)).toEqual(['/api/terminals-fresh']);
      });

      const recovered = lists.get();
      for (const { finish } of pending.values()) finish();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(lists.get()).toBe(recovered);
    } finally {
      disconnect();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});
