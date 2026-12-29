import { afterEach, describe, expect, it, vi } from 'vitest';
import { summarizeWorkItem, WEB_STORAGE_BUDGET, type ServerInfo, type WorkItem } from '@contracts';
import { apiFor, type Bootstrap } from '@/lib/api';
import { forgetServer, serverOfObject } from '@/lib/server-routing';
import { toast } from '@/lib/toast';
import { createServerLists } from './serverLists';
import { createSettingsStore } from './settingsStore';
import { createWorkItemsStore } from './workItemsStore';

const PEER = 'work-item-peer';
const SELF: ServerInfo = { id: 'entry', self: true, name: 'Entry', alias: 'entry', online: true, inbound: true, outbound: true, compatible: true };
const LINK: ServerInfo = { id: PEER, name: 'Peer', alias: 'peer', online: true, inbound: true, outbound: true, compatible: true };
const blank: Bootstrap = { projects: [], sessions: [], terminals: [], settings: {}, csrfToken: '' };
const at = '2026-12-29T00:00:00Z';

function task(id: string, status: WorkItem['status'] = 'todo'): WorkItem {
  return { id, number: 1, title: id, status, assignee: { kind: 'owner' }, labels: [], source: 'session', createdAt: at, updatedAt: at, statusAt: at };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

function response(items: WorkItem[], revision: number): Response {
  return Response.json({ items }, { headers: { ETag: `W/"${revision}"` } });
}

afterEach(() => {
  forgetServer(PEER);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('work item synchronization', () => {
  it('keeps linked tasks through conversion, partial loading, cache, an offline reconnect and unlink', async () => {
    const local = task('local-task');
    const remote = task('linked-task');
    const sessionId = 'linked-task-session';
    const streams = new Map<string, EventTarget>();
    class EventSource extends EventTarget {
      constructor(url: string) { super(); streams.set(url.split('?')[0]!, this); }
      close() {}
    }
    const values = new Map<string, string>();
    const storage = {
      get length() { return values.size; },
      key: (n: number) => [...values.keys()][n] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    };
    let servers = [SELF, LINK];
    let reachable = true;
    let saved: WorkItem[] = [];
    let revision = 1;
    const firstRemoteList = deferred<Response>();
    let pendingRemoteList: Promise<Response> | undefined = firstRemoteList.promise;
    const peerList = `/api/servers/${PEER}/work-items`;
    const peerStream = `/api/servers/${PEER}/lists/stream`;
    const paths: Array<[string, string, string | null]> = [];
    vi.useFakeTimers();
    vi.stubGlobal('EventSource', EventSource);
    vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout, setInterval, clearInterval, localStorage: storage }));
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = String(input);
      const method = init?.method ?? 'GET';
      paths.push([method, path, new Headers(init?.headers).get('if-none-match')]);
      if (path === '/api/bootstrap') return Response.json({ ...blank, servers, workItemSummaries: [summarizeWorkItem(local)] });
      if (path === '/api/servers') return Response.json({ servers });
      if (path === `/api/servers/${PEER}/bootstrap`) return Response.json({ ...blank, workItemSummaries: saved.map(summarizeWorkItem) });
      if (path === `/api/servers/${PEER}/sessions/${sessionId}/work-item`) {
        saved = [remote];
        return Response.json({ session: { id: sessionId, workItemId: remote.id }, workItem: remote });
      }
      if (path === '/api/work-items') return response([local], 1);
      if (path.startsWith(`/api/servers/${PEER}/`) && !reachable) {
        return Response.json({ error: { code: 'LINK_OFFLINE', message: 'Offline' } }, { status: 503 });
      }
      if (path === peerList) return pendingRemoteList ?? response(saved, revision);
      if (path === `${peerList}/${remote.id}` && method === 'PATCH') {
        revision += 1;
        const next = { ...remote, ...JSON.parse(String(init?.body)) } as WorkItem;
        saved = [next];
        return Response.json(next);
      }
      return Response.json([]);
    });
    const lists = createServerLists({ settings: createSettingsStore({}), selectedSessionId: () => '', handlers: { selectSession() {}, reload() {} } });
    const changes = vi.fn();
    const unsubscribe = lists.onServerChanged(changes);
    const push = (path: string, type: string, payload: unknown) => streams.get(path)?.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(payload) }));
    let disconnect: (() => void) | undefined;
    try {
      await lists.load();
      const result = await apiFor(PEER).setSessionWorkItem(sessionId, { workItemId: 'new' });
      lists.workItems.accept(result.workItem!, PEER);
      expect(serverOfObject(remote.id)).toBe(PEER);
      expect(lists.workItems.get().summaries?.map((item) => item.id)).toEqual([local.id, remote.id]);

      lists.workItems.ensureLoaded();
      await vi.waitFor(() => expect(lists.workItems.get().items?.map((item) => item.id)).toEqual([local.id, remote.id]));
      expect(lists.workItems.get().settled).toBe(false);
      firstRemoteList.resolve(response(saved, revision));
      pendingRemoteList = undefined;
      await vi.waitFor(() => expect(lists.workItems.get().settled).toBe(true));
      expect(lists.workItems.get().items?.map((item) => item.number)).toEqual([1, 1]);
      expect(await lists.workItems.update(remote.id, { status: 'doing' })).toMatchObject({ status: 'doing' });

      disconnect = lists.connect();
      reachable = false;
      push(peerStream, 'changed', { workItems: revision });
      await vi.waitFor(() => expect(lists.get().linkedStatus[PEER]).toBe('offline'));
      expect(changes).toHaveBeenCalledWith({ workItems: revision }, PEER);
      expect(lists.workItems.get().items?.find((item) => item.id === remote.id)?.status).toBe('doing');
      expect(await lists.workItems.update(remote.id, { status: 'done' })).toBeUndefined();

      reachable = true;
      saved = [task(remote.id, 'review')];
      revision += 1;
      lists.retryConnection(PEER);
      push(peerStream, 'changed', { workItems: revision });
      await vi.waitFor(() => expect(lists.workItems.get().items?.find((item) => item.id === remote.id)?.status).toBe('review'));
      await vi.advanceTimersByTimeAsync(WEB_STORAGE_BUDGET.listWriteMs);
      expect(values.get('riffet.lists')).toContain(local.id);
      expect(values.get('riffet.lists')).not.toContain(remote.id);
      expect(values.get(`riffet.lists.${PEER}`)).toContain(remote.id);

      const late = deferred<Response>();
      pendingRemoteList = late.promise;
      const readsBefore = paths.filter(([method, path]) => method === 'GET' && path === peerList).length;
      push(peerStream, 'changed', { workItems: revision + 1 });
      await vi.waitFor(() => expect(paths.filter(([method, path]) => method === 'GET' && path === peerList)).toHaveLength(readsBefore + 1));
      servers = [SELF];
      push('/api/lists/stream', 'servers', {});
      await vi.waitFor(() => expect(serverOfObject(remote.id)).toBeUndefined());
      late.resolve(response([remote], revision + 1));
      await vi.advanceTimersByTimeAsync(0);
      expect(lists.workItems.get().items?.map((item) => item.id)).toEqual([local.id]);
      expect(values.get(`riffet.lists.${PEER}`)).toBeUndefined();
      await lists.workItems.update(remote.id, { status: 'done' });
      expect(paths.filter(([method]) => method === 'PATCH')).toEqual([['PATCH', `${peerList}/${remote.id}`, null]]);
    } finally {
      disconnect?.();
      unsubscribe();
    }
  });

  it('loads missing details on reconnect even when the bootstrap revision has not moved', async () => {
    const one = task('one');
    const store = createWorkItemsStore(undefined, undefined, () => {}, () => true);
    const read = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(response([one], 1));
    vi.useFakeTimers();
    try {
      store.absorbBootstrap([summarizeWorkItem(one)], 1, store.ticket());
      store.ensureLoaded();
      await vi.waitFor(() => expect(store.get().settled).toBe(true));
      expect(store.get().items).toBeUndefined();
      store.changed(1);
      await vi.waitFor(() => expect(store.get().items).toEqual([one]));
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      store.retire();
    }
  });

  it('serializes writes per item and reads after an ambiguous failure even when a stale list is in flight', async () => {
    const one = task('one');
    const two = task('two');
    const first = deferred<Response>();
    const stale = deferred<Response>();
    const next = deferred<Response>();
    const order: string[] = [];
    let reads = 0;
    const store = createWorkItemsStore(undefined, undefined, () => {}, () => true);
    vi.useFakeTimers();
    vi.spyOn(toast, 'error').mockReturnValue(undefined);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = String(input);
      if (path === '/api/work-items') {
        reads += 1;
        if (reads === 1) return response([one, two], 1);
        if (reads === 2) return stale.promise;
        return next.promise;
      }
      const patch = JSON.parse(String(init?.body)) as { status: WorkItem['status'] };
      const id = path.split('/').at(-1)!;
      order.push(`${id}:${patch.status}`);
      return patch.status === 'doing' ? first.promise : Response.json(task(id, patch.status));
    });
    try {
      store.ensureLoaded();
      await vi.waitFor(() => expect(store.get().items).toHaveLength(2));
      store.changed(2);
      await vi.waitFor(() => expect(reads).toBe(2));
      const doing = store.update(one.id, { status: 'doing' });
      const done = store.update(one.id, { status: 'done' });
      await expect(store.update(two.id, { status: 'review' })).resolves.toMatchObject({ status: 'review' });
      expect(order).toEqual(['one:doing', 'two:review']);
      expect(store.get().items?.map((item) => item.status)).toEqual(['doing', 'review']);
      store.changed(3);
      await vi.advanceTimersByTimeAsync(250);
      stale.resolve(response([one, two], 2));
      await vi.advanceTimersByTimeAsync(0);
      expect(store.get().items?.map((item) => item.status)).toEqual(['doing', 'review']);
      first.resolve(new Response(null, { status: 502 }));
      await expect(doing).resolves.toBeUndefined();
      await expect(done).resolves.toMatchObject({ status: 'done' });
      expect(order).toEqual(['one:doing', 'two:review', 'one:done']);
      next.resolve(response([task(one.id, 'done'), task(two.id, 'review')], 4));
      await vi.waitFor(() => expect(reads).toBe(3));
      expect(store.get().items?.map((item) => item.status)).toEqual(['done', 'review']);
    } finally {
      store.retire();
    }
  });
});
