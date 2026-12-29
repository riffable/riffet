import { afterEach, expect, it, vi } from 'vitest';
import type { Mark } from '@contracts';
import { forgetServer, locate } from '@/lib/server-routing';
import { createMarksStore, sessionMarksKey } from './marksStore';
import type { ServerLists } from './serverLists';

const { marks, deleteMarks } = vi.hoisted(() => ({ marks: vi.fn(), deleteMarks: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/api')>(),
  apiFor: (serverId: string | undefined) => ({ marks: (...args: unknown[]) => marks(serverId, ...args), deleteMarks }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

const peer = 'marks-peer';
const stamp = '2026-12-29T00:00:00Z';
const mark = (id: string, sessionId: string): Mark => ({
  id, sessionId, projectId: 'project', kind: 'message', anchor: { messageId: id },
  state: 'ok', createdAt: stamp, updatedAt: stamp, snapshot: { text: id, sessionTitle: id, at: stamp },
});
const page = (...items: Mark[]) => ({ unchanged: false, etag: 'W/"2"', data: { marks: items, total: items.length } });

function deferredPage() {
  let resolve!: (value: ReturnType<typeof page>) => void;
  const promise = new Promise<ReturnType<typeof page>>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  let changed: Parameters<ServerLists['onServerChanged']>[0] = () => {};
  let updated: () => void = () => {};
  let link = {} as object | undefined;
  const lists: Parameters<typeof createMarksStore>[0] = {
    get: () => ({ servers: [] }),
    onServerChanged(listener) { changed = listener; return () => {}; },
    captureServer(serverId) {
      if (!serverId) return () => true;
      const capture = link;
      return () => Boolean(capture && link === capture);
    },
    subscribe(listener) { updated = listener; return () => {}; },
  };
  const store = createMarksStore(lists);
  locate(['remote-session', 'remote-mark'], peer);
  return {
    store,
    push: (revision: number, serverId?: string) => changed({ marks: revision }, serverId),
    unlink: () => { link = undefined; forgetServer(peer); updated(); },
    items: (sessionId: string, serverId?: string) => store.get().bySession.get(sessionMarksKey(sessionId, serverId)),
  };
}

afterEach(() => {
  forgetServer(peer);
  vi.resetAllMocks();
  vi.useRealTimers();
});

it('keeps each pane subscribed until its last reader closes and discards a released read', async () => {
  const left = mark('left-mark', 'local-session');
  const right = mark('remote-mark', 'remote-session');
  const late = deferredPage();
  marks.mockResolvedValueOnce(page(left)).mockReturnValueOnce(late.promise);
  const { store, items } = setup();
  const closeLeft = store.watch(left.sessionId);
  const closeOtherLeft = store.watch(left.sessionId);
  const closeRight = store.watch(right.sessionId);
  await Promise.resolve();
  closeLeft();
  closeRight();
  late.resolve(page(right));
  await late.promise;
  expect(marks).toHaveBeenCalledTimes(2);
  expect(marks.mock.calls[1]?.[3].aborted).toBe(true);
  expect(items(left.sessionId)).toEqual([left]);
  expect(items(right.sessionId, peer)).toBeUndefined();
  closeOtherLeft();
  expect(store.get().bySession.size).toBe(0);
});

it('limits revision pushes to their source server and drops a reply after unlink', async () => {
  vi.useFakeTimers();
  const left = mark('left-mark', 'local-session');
  const right = mark('remote-mark', 'remote-session');
  const late = deferredPage();
  marks.mockResolvedValueOnce(page(left)).mockResolvedValueOnce(page(right)).mockReturnValueOnce(late.promise);
  const { store, items, push, unlink } = setup();
  const closeLeft = store.watch(left.sessionId);
  const closeRight = store.watch(right.sessionId);
  await Promise.resolve();
  push(3, peer);
  await vi.runAllTimersAsync();
  expect(marks.mock.calls.map((call) => call[0])).toEqual([undefined, peer, peer]);
  unlink();
  late.resolve(page(right));
  await late.promise;
  expect(items(left.sessionId)).toEqual([left]);
  expect(items(right.sessionId, peer)).toBeUndefined();
  closeLeft();
  closeRight();
});

it('applies successful deletes and rereads a failed server without restoring another server’s marks', async () => {
  const left = mark('left-mark', 'local-session');
  const right = mark('remote-mark', 'remote-session');
  marks.mockResolvedValueOnce(page(left)).mockResolvedValueOnce(page(right)).mockResolvedValueOnce(page({ ...right, note: 'Updated while deleting' }));
  deleteMarks.mockResolvedValue({ removed: [left.id], failed: [{ ids: [right.id], error: new Error('Offline') }] });
  const { store, items } = setup();
  const closeLeft = store.watch(left.sessionId);
  const closeRight = store.watch(right.sessionId);
  await Promise.resolve();
  await expect(store.remove([left.id, right.id])).resolves.toEqual([left.id]);
  expect(items(left.sessionId)).toEqual([]);
  expect(items(right.sessionId, peer)?.[0]?.note).toBe('Updated while deleting');
  closeLeft();
  closeRight();
});
