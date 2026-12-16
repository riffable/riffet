import { readFileSync } from 'node:fs';
import type { Run, RunStatus, SyncFrame, TimelinePage, TimelineRow } from '@contracts';
import { transformSync } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OutboxHandoff } from '@/app/session/nativeOutbox';
import { createWarmSessionView, resetWarmSessionView, writeLaneToolSummaries, writeToolSummaries } from '@/app/session/sessionViewCache';
import { standingAt } from '@/app/session/standingSamples';
import { SubagentStore, subagentTitle, type SubagentTranscript } from '@/app/session/subagents';
import { TurnCompletionNotifications } from '@/app/session/turnCompletionNotifications';
import { idbBackend, SyncCache, type CachedLane } from './cache';
import { timelineItems, withLocalOutbox } from './rows';
import { SessionSync } from './session';
import { FakeServer, hello, keys, memoryBackend, row, rowsFrame, snapshot } from '../../../../tests/helpers/web-sync-harness.js';

/** Lets [ms] pass with the server's heartbeat on every open stream, as a live server sends it. */
async function pinging(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 15_000) {
    await vi.advanceTimersByTimeAsync(Math.min(15_000, left));
    for (const stream of server.streams) if (!stream.closed) stream.send({ type: 'ping' });
  }
}

let server: FakeServer;
const open: SessionSync[] = [];
async function started(options: Partial<ConstructorParameters<typeof SessionSync>[0]> = {}): Promise<SessionSync> {
  const sync = new SessionSync({ sessionId: 's1', transport: server, ...options });
  open.push(sync);
  await sync.start();
  return sync;
}
/** A session the server has brought to G1 through seq 3: rows a, b, c. */
async function synced(options: Partial<ConstructorParameters<typeof SessionSync>[0]> = {}): Promise<SessionSync> {
  const sync = await started(options);
  server.live.open();
  server.live.send(hello('G1', 3, 'snapshot'));
  server.live.send(snapshot('G1', 3, [row('a', 1024, 1), row('b', 2048, 2), row('c', 3072, 3)]));
  return sync;
}

beforeEach(() => {
  vi.useFakeTimers();
  server = new FakeServer();
});
afterEach(() => {
  for (const sync of open.splice(0)) sync.close();
  vi.useRealTimers();
});

describe('sync v3 cache', () => {
  const lane = (seq: number) => ({ generation: 'G', seq, rows: [row('a', 1024, seq)], hasBefore: false });

  it('discards v1 copies and restores caching once a blocked database upgrade finishes', async () => {
    const legacy: CachedLane = { ...lane(1), sessionId: 's1', savedAt: 1 };
    const records = new Map([[legacy.sessionId, legacy]]);
    const store = {
      clear: vi.fn(() => records.clear()),
      createIndex: vi.fn(),
      get: (id: string) => {
        const request = { result: records.get(id) } as IDBRequest<CachedLane | undefined>;
        queueMicrotask(() => request.onsuccess?.(new Event('success')));
        return request;
      },
    };
    const transaction = { objectStore: vi.fn(() => store) };
    const db = {
      transaction: vi.fn(() => transaction), createObjectStore: vi.fn(() => store), close: vi.fn(),
    } as unknown as IDBDatabase;
    const upgrade = { result: db, transaction } as unknown as IDBOpenDBRequest;
    const reopen = { result: db } as IDBOpenDBRequest;
    const open = vi.fn().mockReturnValueOnce(upgrade).mockReturnValueOnce(reopen);
    const backend = idbBackend({ open } as unknown as IDBFactory);

    const blocked = backend.get('s1');
    expect(open).toHaveBeenCalledWith('riffet-sync', 2);
    upgrade.onblocked?.({ oldVersion: 1, newVersion: 2 } as IDBVersionChangeEvent);
    expect(await blocked).toBeUndefined();
    expect(db.transaction).not.toHaveBeenCalled();

    upgrade.onupgradeneeded?.({ oldVersion: 1, newVersion: 2 } as IDBVersionChangeEvent);
    upgrade.onsuccess?.(new Event('success'));
    expect(transaction.objectStore).toHaveBeenCalledWith('lanes');
    expect(store.clear).toHaveBeenCalledOnce();
    expect(await backend.get('s1')).toBeUndefined();
    const current: CachedLane = { ...lane(2), sessionId: 's1', savedAt: 2 };
    records.set('s1', current);
    expect(await backend.get('s1')).toEqual(current);
    expect(open).toHaveBeenCalledOnce();

    db.onversionchange?.({ oldVersion: 2, newVersion: null } as IDBVersionChangeEvent);
    expect(db.close).toHaveBeenCalledOnce();
    const fresh = backend.get('missing');
    reopen.onupgradeneeded?.({ oldVersion: 0, newVersion: 2 } as IDBVersionChangeEvent);
    reopen.onsuccess?.(new Event('success'));
    expect(db.createObjectStore).toHaveBeenCalledWith('lanes', { keyPath: 'sessionId' });
    expect(store.createIndex).toHaveBeenCalledWith('savedAt', 'savedAt');
    expect(store.clear).toHaveBeenCalledOnce();
    expect(await fresh).toBeUndefined();
  });

  it('keeps the eight most recently saved conversations', async () => {
    const backend = memoryBackend();
    const cache = new SyncCache(backend);
    for (let index = 1; index <= 9; index += 1) await cache.save(`s${index}`, lane(index));
    expect([...backend.records.keys()].sort()).toEqual(['s2', 's3', 's4', 's5', 's6', 's7', 's8', 's9']);
    await cache.save('s2', lane(20));
    await cache.save('s10', lane(10));
    expect(backend.records.has('s2')).toBe(true);
    expect(backend.records.has('s3')).toBe(false);
    expect(await new SyncCache(backend).load('s2')).toEqual(lane(20));
    expect(new SyncCache(backend).peek('s2')).toBeUndefined();
  });

  it('saves only the newest rows of a long window', async () => {
    const backend = memoryBackend();
    const sync = await started({ cache: new SyncCache(backend) });
    server.live.open();
    server.live.send(hello('G1', 700, 'snapshot'));
    const long = 'x'.repeat(4000);
    server.live.send(snapshot('G1', 700, Array.from({ length: 700 }, (_, index) => row(`r${index}`, 1024 * (index + 1), index + 1, long)), false));
    sync.close();
    await vi.advanceTimersByTimeAsync(0);
    const saved = backend.records.get('s1')!;
    expect(saved.hasBefore).toBe(true);
    expect(saved.rows.length).toBeLessThan(700);
    expect(saved.rows.map((item) => JSON.stringify(item).length).reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(1024 * 1024);
    expect(saved.rows.at(-1)!.key).toBe('r699');
  });

  it('writes nothing back for a view opened before signing out', async () => {
    const backend = memoryBackend();
    const cache = new SyncCache(backend);
    const epoch = cache.epoch;
    await cache.clear();
    await cache.save('s1', lane(1), epoch);
    expect(backend.records.size).toBe(0);
    expect(await cache.load('s1')).toBeUndefined();
  });

  it('ignores a late load even when its tombstone has been evicted', async () => {
    const backend = memoryBackend();
    await backend.put({ ...lane(1), sessionId: 's1', savedAt: 1 }, 8);
    const cache = new SyncCache(backend, 8, 1);
    const get = backend.get.bind(backend);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    vi.spyOn(backend, 'get').mockImplementation(async (id) => {
      const record = await get(id);
      await gate;
      return record;
    });
    const pending = cache.load('s1');
    await cache.forget('s1');
    await cache.forget('s2');
    finish();
    expect(await pending).toBeUndefined();
    expect(cache.peek('s1')).toBeUndefined();
  });

  it('bounds deleted tombstones FIFO and clears them on sign out, and skips caching oversized tail rows', async () => {
    const backend = memoryBackend();
    const cache = new SyncCache(backend, 8, 2);
    await cache.forget('s1');
    await cache.forget('s2');
    await cache.forget('s3');
    // s1 was evicted from the tombstone set while s2 and s3 remain blocked.
    await cache.save('s1', lane(1));
    await cache.save('s2', lane(2));
    await cache.save('s3', lane(3));
    expect(cache.peek('s1')).toEqual(lane(1));
    expect(cache.peek('s2')).toBeUndefined();
    expect(cache.peek('s3')).toBeUndefined();
    // Signing out clears tombstones so a subsequent sign-in can cache again.
    await cache.clear();
    await cache.save('s2', lane(4));
    expect(cache.peek('s2')).toEqual(lane(4));

    // A tail row exceeding the 1 MiB cache budget is not persisted as an oversized copy.
    const sync = await started({ cache: new SyncCache(backend) });
    server.live.open();
    server.live.send(hello('G1', 1, 'snapshot'));
    server.live.send(snapshot('G1', 1, [row('huge', 1024, 1, 'y'.repeat(1_200_000))], false));
    expect(sync.main.saved()).toBeUndefined();
  });
});

describe('sync v3 summary consistency', () => {
  // Exercise the hook's actual private callbacks without rendering UI or adding test-only exports.
  // These are the same read-only production slices used by the two reported defect reproducers.
  const source = readFileSync(new URL('../app/session/useSessionSync.ts', import.meta.url), 'utf8');
  const section = (start: string, end: string, bodyOnly = false): string => {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from + start.length);
    if (from < 0 || to < 0) throw new Error(`Missing summary callback: ${start}`);
    return source.slice(from + (bodyOnly ? start.length : 0), to);
  };
  const compile = (text: string) => transformSync(text, { loader: 'ts', format: 'cjs' }).code;
  // Bind the shared identity boundary and notification eligibility without rendering UI.
  const bind = new Function('sync', 'nativeThread', 'warmView', 'resetWarmSessionView', 'writeLaneToolSummaries', 'writeToolSummaries', 'identityEpoch', 'watchedPanels', 'completions', 'EMPTY_ACTIVITIES', 'EMPTY_BRIEFS', `${compile(`
    ${section('    let blockedResetVersion:', '\n    const notify')}
    const onUpserts = (rows) => {${section('    const stopUpserts = sync.subscribeUpserts((rows) => {', '\n    });', true)}\n};
    const onControl = (frame) => {${section("      if (frame.type === 'hello' || frame.type === 'session') {", '\n      if (completed) {')}\nreturn completed;\n};
  `)}\nreturn { onUpserts, onControl, hydrateSummaries };`);
  const bindLanes = new Function('sync', 'subagents', 'watchedPanels', 'identityEpoch', 'session', 'store', 'timelineItems', 'coalesced', compile(section('    const watched = new Map<', '\n    syncToolSummaries.current')));
  const tool = (call: string, seq: number, running: boolean, agentId = 'same-agent'): Extract<TimelineRow, { kind: 'tool' }> => ({
    ...row(`tool:${call}`, seq * 1024, seq), kind: 'tool',
    event: { ...row(call, 0, seq).event, type: 'tool_call', data: { toolCallId: call } },
    subagent: { lane: `sub:${call}`, agentId, running, status: running ? 'running' : 'completed', rows: 0 },
    job: { id: `job:${call}`, toolCallId: call, title: 'Work', command: 'work', status: running ? 'running' : 'succeeded', startedAt: '' },
  });
  const consumer = async (panels = new Set<{ attach(): void; detach(): void }>()) => {
    const warmView = createWarmSessionView('s1');
    warmView.summaryThread = 'T1';
    const { subagents, jobs } = warmView;
    let callbacks!: { onUpserts(rows: readonly TimelineRow[]): void; onControl(frame: SyncFrame): boolean; hydrateSummaries(): void };
    const completions: boolean[] = [];
    const sync = await started({ limit: { rows: 2, bytes: Number.MAX_SAFE_INTEGER }, onUpserts: rows => callbacks.onUpserts(rows), onControl: frame => { completions.push(Boolean(callbacks.onControl(frame))); } });
    const epoch = { current: 0 };
    const watchedPanels = { current: panels };
    callbacks = bind(sync, { current: { prop: 'T1', current: 'T1' } }, warmView, resetWarmSessionView, writeLaneToolSummaries, writeToolSummaries, epoch, watchedPanels, new TurnCompletionNotifications(), [], new Map());
    // Lane watches are transport subscriptions, not rendered UI; advance them through fake timers.
    bindLanes(sync, subagents, watchedPanels, epoch, thread('T1'), { get: () => ({ runs: [] }) }, timelineItems, (run: () => void) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return { schedule: () => { timer ??= setTimeout(() => { timer = undefined; run(); }, 0); }, cancel: () => { clearTimeout(timer); timer = undefined; } };
    });
    const stop = sync.store.subscribe(callbacks.hydrateSummaries);
    return { sync, subagents, jobs, stop, completions, stream: server.liveFor('main')! };
  };
  const thread = (id: string) => ({ ...(hello('G1', 0, 'snapshot') as Extract<SyncFrame, { type: 'hello' }>).session, nativeSessionId: id });

  it('resumes completion notifications after session-only identity changes and ignores old-generation outlines', async () => {
    const { stream, stop, completions } = await consumer();
    const outline = (status: 'running' | 'completed', endedAt?: string): SyncFrame => ({
      type: 'outline', turnCount: 1, turns: [{ turn: 'native:turn', turnId: 'turn', startPos: 1024, rows: 1, at: '', status, ...(endedAt ? { endedAt } : {}) }],
    });
    try {
      stream.open();
      stream.send(hello('G1', 1, 'snapshot', { session: thread('T1') }));
      stream.send(snapshot('G1', 1, [row('old', 1024, 1)]));
      stream.send(outline('running'));
      stream.send({ type: 'session', session: thread('T2') });
      stream.send(outline('completed', new Date().toISOString()));
      stream.send({ type: 'reset', generation: 'G2', reason: 'rebuilt' });
      stream.send(snapshot('G2', 1, [row('new', 1024, 1)]));
      stream.send(outline('running'));
      expect(completions.some(Boolean)).toBe(false);
      stream.send(outline('completed', new Date().toISOString()));
      stream.send(outline('completed', new Date().toISOString()));
      expect(completions.filter(Boolean)).toHaveLength(1);
    } finally { stop(); }
  });

  it('shares summary ordering across a resumed child and its older aliases, then forgets it on generation reset', async () => {
    const { sync, subagents, stream, stop } = await consumer();
    try {
      stream.open();
      const old = tool('call-1', 10, false);
      stream.send(hello('G1', 11, 'snapshot', { session: thread('T1') }));
      stream.send(snapshot('G1', 11, [old, row('b', 11 * 1024, 11)]));
      stream.send(rowsFrame('G1', 12, 20, [tool('call-9', 20, true)]));
      expect(subagents.canonical('call-9')).toBe('call-1');
      expect(subagents.get('call-9')).toMatchObject({ lane: 'sub:call-9', running: true });
      // Paging the canonical call back in, plus a previously unseen old alias, only joins identities.
      server.answer('around=10240', { generation: 'G1', rows: [tool('call-0', 5, false), old], hasBefore: false, hasAfter: true } satisfies TimelinePage);
      expect(await sync.jump(10240)).toBe('progress');
      expect(subagents.canonical('call-0')).toBe('call-1');
      expect(subagents.getSnapshot()).toHaveLength(1);
      expect(subagents.get('call-1')).toMatchObject({ lane: 'sub:call-9', running: true });
      stream.send(rowsFrame('G1', 21, 21, [{ ...tool('call-9', 21, false), pos: 20 * 1024 }]));
      expect(subagents.get('call-1')).toMatchObject({ lane: 'sub:call-9', running: false });
      // A newer claim for the same agent is not pinned to the former call/lane or terminal state.
      stream.send(rowsFrame('G1', 22, 22, [tool('call-20', 22, true)]));
      expect(subagents.get('call-1')).toMatchObject({ lane: 'sub:call-20', running: true });
      stream.send({ type: 'reset', generation: 'G2', reason: 'rebuilt' });
      expect(subagents.getSnapshot()).toEqual([]);
      stream.send(snapshot('G2', 1, [tool('call-1', 1, false)]));
      expect(subagents.get('call-1')).toMatchObject({ lane: 'sub:call-1', running: false });
      expect(subagents.get('call-9')).toBeUndefined();
      // A hello can publish generation before its consumer observes the thread in that same frame.
      stream.send(hello('G3', 1, 'snapshot', { session: thread('T3') }));
      stream.send(snapshot('G3', 1, [tool('call-1', 1, true)]));
      expect(subagents.get('call-1')).toMatchObject({ lane: 'sub:call-1', running: true });
    } finally { stop(); }
  });

  it('separates a reclaimed alias from its old agent and follows its lane again after reset and rebinding', async () => {
    const { subagents, stream, stop } = await consumer();
    let unwatch: (() => void) | undefined;
    let unwatchAgain: (() => void) | undefined;
    try {
      stream.open();
      stream.send(hello('G1', 1, 'snapshot', { session: thread('T1') }));
      stream.send(snapshot('G1', 1, [tool('call-1', 1, true, 'agent-A')]));
      stream.send(rowsFrame('G1', 2, 2, [tool('call-9', 2, true, 'agent-A')]));
      unwatch = subagents.lanes!.watch('call-9');
      unwatchAgain = subagents.lanes!.watch('call-9');
      const oldLane = server.liveFor('sub:call-9')!;
      oldLane.open();
      oldLane.send(hello('CA', 1, 'snapshot', { lane: 'sub:call-9' }));
      oldLane.send(snapshot('CA', 1, [row('history-A', 1024, 1)]));
      await vi.advanceTimersByTimeAsync(0);
      expect(subagents.get('call-1')?.events).toHaveLength(1);

      stream.send(rowsFrame('G1', 3, 3, [tool('call-9', 3, true, 'agent-B')]));
      expect(subagents.getSnapshot()).toHaveLength(2);
      expect(subagents.get('call-1')).toMatchObject({ agentId: 'agent-A', lane: 'sub:call-1', events: [], synced: false });
      expect(subagents.get('call-9')).toMatchObject({ agentId: 'agent-B', lane: 'sub:call-9', events: [] });
      expect(subagents.get('call-9')?.timeline).toBeUndefined();
      expect(subagents.get('call-9')?.history).toBeUndefined();
      expect(oldLane.closed).toBe(true);
      expect(server.liveFor('sub:call-9')).not.toBe(oldLane);
      // Reclaiming another old alias also joins an already-held B rather than replacing A.
      stream.send(rowsFrame('G1', 4, 4, [tool('call-11', 4, true, 'agent-A')]));
      stream.send(rowsFrame('G1', 5, 5, [tool('call-11', 5, true, 'agent-B')]));
      expect(subagents.canonical('call-11')).toBe('call-9');
      expect(subagents.get('call-11')).toMatchObject({ agentId: 'agent-B', lane: 'sub:call-11', events: [] });
      expect(subagents.get('call-1')?.events).toHaveLength(0);
      expect(subagents.getSnapshot()).toHaveLength(2);

      stream.send({ type: 'reset', generation: 'G2', reason: 'rebuilt' });
      stream.send(snapshot('G2', 1, [tool('call-9', 1, true, 'agent-B')]));
      const resumed = server.liveFor('sub:call-9')!;
      expect(resumed).toBeDefined();
      // The watch was created while call-9 resolved to call-1. It must now follow call-9, not
      // remain subscribed to that forgotten canonical id or wait for the old child lane to answer.
      stream.send(rowsFrame('G2', 2, 2, [tool('call-20', 2, true, 'agent-B')]));
      expect(subagents.get('call-9')).toMatchObject({ lane: 'sub:call-20', agentId: 'agent-B' });
      expect(resumed.closed).toBe(true);
      const repaired = server.liveFor('sub:call-20')!;
      expect(repaired).toBeDefined();
      repaired.open();
      repaired.send(hello('CB', 1, 'snapshot', { lane: 'sub:call-20' }));
      repaired.send(snapshot('CB', 1, [row('history-B', 1024, 1)]));
      await vi.advanceTimersByTimeAsync(0);
      expect(subagents.get('call-9')?.events).toEqual([expect.objectContaining({ projectionKey: 'history-B' })]);
    } finally { unwatch?.(); unwatchAgain?.(); stop(); }
    expect(server.liveFor('sub:call-20')).toBeUndefined();
  });

  it('isolates consecutive old-thread upserts and pages, then recovers new-generation summaries outside the window', async () => {
    const panel = { attach: vi.fn(), detach: vi.fn() };
    const panels = new Set<typeof panel>();
    const { sync, subagents, jobs, stream, stop } = await consumer(panels);
    try {
      stream.open();
      stream.send(hello('G1', 1, 'snapshot', { session: thread('T1') }));
      stream.send(snapshot('G1', 1, [tool('old-call', 1, true)]));
      panels.add(panel);
      stream.send({ type: 'session', session: thread('T2') });
      for (const seq of [2, 3]) stream.send(rowsFrame('G1', seq, seq, [tool('old-call', seq, true)]));
      // Even a replacement window in the old generation is not evidence of the new thread.
      server.answer('around=1024', { generation: 'G1', rows: [tool('old-call', 3, true)], hasBefore: false, hasAfter: false } satisfies TimelinePage);
      expect(await sync.jump(1024)).toBe('progress');
      stream.send(rowsFrame('G1', 4, 4, [tool('old-call', 4, true)]));
      expect(subagents.getSnapshot()).toEqual([]);
      expect(jobs.getSnapshot()).toEqual([]);
      expect(panel.detach).toHaveBeenCalledTimes(1);
      expect(panel.attach).not.toHaveBeenCalled();

      stream.send({ type: 'reset', generation: 'G2', reason: 'rebuilt' });
      stream.send(hello('G2', 2, 'snapshot', { session: thread('T2') }));
      stream.send(snapshot('G2', 2, [tool('new-call', 1, true), row('b', 2048, 2)]));
      expect(subagents.get('new-call')).toMatchObject({ lane: 'sub:new-call', running: true });
      expect(jobs.get('new-call')).toMatchObject({ status: 'running' });
      expect(panel.attach).toHaveBeenCalledTimes(1);
      stream.send(rowsFrame('G2', 3, 3, [row('c', 3072, 3)]));
      const held = sync.rows();
      stream.send(rowsFrame('G2', 4, 4, [{ ...tool('new-call', 4, false), pos: 1024 }]));
      expect(sync.rows()).toBe(held);
      expect(subagents.get('new-call')).toMatchObject({ running: false, status: 'completed' });
      expect(jobs.get('new-call')).toMatchObject({ status: 'succeeded' });
      expect(subagents.get('old-call')).toBeUndefined();
    } finally { stop(); }
  });

  it('releases each closed subagent transcript body and reloads it on reopen', async () => {
    const { subagents, stream, stop } = await consumer();
    try {
      stream.open();
      stream.send(hello('G1', 1, 'snapshot', { session: thread('T1') }));
      stream.send(snapshot('G1', 1, [tool('c1', 1, false, 'a1')]));
      stream.send(rowsFrame('G1', 2, 3, [tool('c2', 2, false, 'a2'), tool('c3', 3, false, 'a3')]));
      const openAndClose = async (call: string, text: string) => {
        const unwatch = subagents.lanes!.watch(call);
        const childStream = server.liveFor(`sub:${call}`)!;
        childStream.open();
        childStream.send(hello(`G-${call}`, 1, 'snapshot', { lane: `sub:${call}` }));
        childStream.send(snapshot(`G-${call}`, 1, [row(`${call}:r1`, 1024, 1, text)]));
        await vi.advanceTimersByTimeAsync(0);
        expect(subagents.get(call)?.events).toHaveLength(1);
        unwatch();
        expect(subagents.get(call)).toMatchObject({ lane: `sub:${call}`, events: [], synced: false });
        expect(subagents.get(call)?.timeline).toBeUndefined();
        expect(server.liveFor(`sub:${call}`)).toBeUndefined();
      };
      await openAndClose('c1', 'first child');
      await openAndClose('c2', 'second child');
      await openAndClose('c3', 'third child');
      expect(subagents.get('c1')?.agentId).toBe('a1');

      // Reopening c1 re-streams its lane and restores its transcript.
      const unwatch = subagents.lanes!.watch('c1');
      try {
        const reopened = server.liveFor('sub:c1')!;
        reopened.open();
        reopened.send(hello('G-c1-2', 1, 'snapshot', { lane: 'sub:c1' }));
        reopened.send(snapshot('G-c1-2', 1, [row('c1:r1', 1024, 1, 'first child')]));
        await vi.advanceTimersByTimeAsync(0);
        expect(subagents.get('c1')).toMatchObject({ agentId: 'a1', synced: true });
        expect(subagents.get('c1')?.events).toHaveLength(1);
      } finally { unwatch(); }
    } finally { stop(); }
  });
});

describe('sync v3 subagent store', () => {
  const transcript = (agentId: string, over: Partial<SubagentTranscript> = {}): SubagentTranscript => ({ agentId, events: [], ...over });

  it('keeps one entry for a child announced under two call ids, and its spawn lane', () => {
    const store = new SubagentStore();
    store.set('subagent-activity:call_1', transcript('agent-1', { lane: 'sub:subagent-activity:call_1', running: true }));
    store.set('call_1', transcript('agent-1', { lane: 'sub:call_1', running: false, title: 'Explore' }));
    expect(store.getSnapshot()).toEqual([{ toolCallId: 'call_1', transcript: expect.objectContaining({ agentId: 'agent-1', lane: 'sub:call_1', title: 'Explore' }) }]);
    // A later activity announcement of the same spawn leaves the lane the spawn's row named.
    store.set('subagent-activity:call_1', { ...store.get('call_1')!, lane: 'sub:subagent-activity:call_1' });
    expect(store.get('subagent-activity:call_1')).toMatchObject({ lane: 'sub:call_1', title: 'Explore' });
  });

  it('clears the transcript a child lane answered empty, keeping only a merge across call ids', () => {
    const store = new SubagentStore();
    store.set('call_1', transcript('agent-1', { lane: 'sub:call_1' }));
    const items = timelineItems([row('child', 1024, 1)], 's1', []);
    store.set('call_1', transcript('agent-1', { lane: 'sub:call_1', events: items.map((item) => item.event), timeline: items, synced: true }));
    store.set('call_1', transcript('agent-1', { lane: 'sub:call_1', synced: true }));
    expect(store.get('call_1')).toMatchObject({ events: [], synced: true });
    expect(store.get('call_1')?.timeline).toBeUndefined();
    // The same child under another call id joins the entry and keeps what it already showed.
    store.set('call_9', transcript('agent-1', { lane: 'sub:call_9', running: true }));
    expect(store.getSnapshot().map((entry) => entry.toolCallId)).toEqual(['call_1']);
    expect(store.get('call_9')).toMatchObject({ lane: 'sub:call_9', running: true });
  });

  it('retires an existing unidentified entry when its summary identifies an already known child', () => {
    const store = new SubagentStore();
    const items = timelineItems([row('child', 1024, 1)], 's1', []);
    const unidentified = transcript('', { lane: 'sub:call_9', events: items.map(item => item.event), timeline: items });
    store.set('call_9', unidentified);
    store.set('call_1', transcript('agent-1', { lane: 'sub:call_1' }));
    let updates = 0;
    const release = store.subscribe('call_9', () => { updates += 1; });
    store.set('call_9', { ...unidentified, agentId: 'agent-1' });
    expect(store.getSnapshot().map(entry => entry.toolCallId)).toEqual(['call_1']);
    expect(store.get('call_9')).toBe(store.get('call_1'));
    expect(store.get('call_9')?.events).toEqual(unidentified.events);
    expect(updates).toBe(1);
    store.set('call_1', { ...store.get('call_1')!, running: false });
    expect(updates).toBe(2);
    release();
  });

  it('keeps the other children when a trimmed window re-announces only some of them', () => {
    const store = new SubagentStore();
    store.set('call_1', transcript('agent-1', { lane: 'sub:call_1' }));
    store.set('call_2', transcript('agent-2', { lane: 'sub:call_2' }));
    store.set('call_1', transcript('agent-1', { lane: 'sub:call_1', running: true }));
    expect(store.getSnapshot().map((entry) => entry.toolCallId)).toEqual(['call_1', 'call_2']);
    expect(store.get('call_1')?.running).toBe(true);
    store.clear();
    expect(store.getSnapshot()).toEqual([]);
  });

  it('keeps a watched transcript and releases its body when the last viewer leaves', () => {
    const store = new SubagentStore();
    const promptRow = (key: string, text: string): TimelineRow => ({
      key, pos: 1024, turn: 'turn:1', seq: 1, rev: 1,
      kind: 'user',
      text,
      attachments: [],
      event: { type: 'user_message_chunk', data: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } }, createdAt: '2026-10-25T00:00:00Z', lastAt: '2026-10-25T00:00:00Z', sourceIds: [key] },
    });
    const loadChild = (id: string, agentId: string, prompt: string, over: Partial<SubagentTranscript> = {}) => {
      const items = timelineItems([promptRow(`${id}:p`, prompt)], 's1', []);
      store.set(id, transcript(agentId, {
        lane: `sub:${id}`,
        subagentType: 'explore',
        status: 'completed',
        running: false,
        events: items.map((item) => item.event),
        timeline: items,
        history: { generation: 'C1', hasMore: false },
        synced: true,
        ...over,
      }));
    };

    const unwatch1 = store.retainBody('call_1');
    const unwatch1b = store.retainBody('call_1');
    loadChild('call_1', 'agent-1', 'Investigate memory leak\nmore details');
    // Closing one of two watchers on the same child keeps it pinned.
    unwatch1();
    const unwatch2 = store.retainBody('call_2');
    loadChild('call_2', 'agent-2', 'Check cache eviction');
    unwatch2();
    expect(store.get('call_1')?.events).toHaveLength(1);
    const evicted2 = store.get('call_2')!;
    expect(evicted2.events).toEqual([]);
    expect(evicted2.timeline).toBeUndefined();
    expect(evicted2.history).toBeUndefined();
    expect(evicted2.synced).toBe(false);
    expect(evicted2).toMatchObject({ agentId: 'agent-2', lane: 'sub:call_2', subagentType: 'explore', status: 'completed' });
    expect(subagentTitle({ toolCallId: 'call_2', transcript: evicted2 })).toBe('Check cache eviction');

    // Paging can leave the prompt row outside the held window before the panel closes.
    const watched = store.get('call_1')!;
    store.set('call_1', { ...watched, events: [], timeline: [] });
    unwatch1b();
    const released = store.get('call_1')!;
    expect(released.events).toEqual([]);
    expect(released.timeline).toBeUndefined();
    expect(released.synced).toBe(false);
    expect(subagentTitle({ toolCallId: 'call_1', transcript: released })).toBe('Investigate memory leak');
  });
});

describe('sync v3 outbox', () => {
  const nativeRun = (id: string, commandId: string, state: Run['state'], status: RunStatus, native: Partial<NonNullable<Run['native']>> = {}): Run => ({
    id, sessionId: 's1', commandId, prompt: 'hello', state, createdAt: '2026-10-25T00:00:01Z', updatedAt: '2026-10-25T00:00:01Z',
    native: {
      input: { text: 'hello', attachmentIds: [], context: [] },
      config: { mode: 'agent' },
      fingerprint: 'server',
      delivery: 'queued',
      attempt: 1,
      configRevision: 1,
      standing: standingAt(status),
      ...native,
    },
  });

  it('shows a local send under the key the server will use and drops it when the server row arrives', () => {
    const local: Run = { id: 'cmd1', sessionId: 's1', commandId: 'cmd1', prompt: 'hello', state: 'queued', createdAt: '2026-10-25T00:00:01Z', updatedAt: '2026-10-25T00:00:01Z' };
    const rows = [row('a', 1024, 1)];
    const withLocal = withLocalOutbox(rows, [local]);
    expect(withLocal.map((item) => item.key)).toEqual(['a', 'user:cmd1']);
    expect(withLocalOutbox(rows, [local])).toEqual(withLocal);
    const items = timelineItems(withLocal, 's1', [local]);
    expect(items[1]).toMatchObject({ kind: 'user', key: 'user:cmd1', text: 'hello', run: local });
    // A non-user row carrying the same runId must not hide the user placeholder.
    const statusForRun: TimelineRow[] = [...rows, { ...row('status:1', 2048, 2), kind: 'status', tone: 'danger', text: 'boom', runId: 'cmd1' } as TimelineRow];
    expect(withLocalOutbox(statusForRun, [local]).map((item) => item.key)).toEqual(['a', 'status:1', 'user:cmd1']);
    const server = [...rows, { ...row('user:cmd1', 2 ** 52, 2), kind: 'user', text: 'hello', attachments: [], runId: 'cmd1', pending: 'queued' } as TimelineRow];
    expect(withLocalOutbox(server, [local]).map((item) => item.key)).toEqual(['a', 'user:cmd1']);
    expect(withLocalOutbox(server, [local])).toBe(server);
  });

  it('keeps a local send through fast control transitions until the server user row lands, then retires it permanently', () => {
    const handoff = new OutboxHandoff();
    const baseRows = [row('a', 1024, 1)];
    const local = nativeRun('cmd1', 'cmd1', 'queued', 'submitting', { fingerprint: 'client-pending', delivery: 'queued', stage: 'http_pending' });
    expect(withLocalOutbox(baseRows, handoff.reconcile([local], baseRows, { hasAfter: false, generation: 'g1' })).map((item) => item.key)).toEqual(['a', 'user:cmd1']);

    // Control plane races ahead of timeline folding: input_sent -> observed -> completed.
    for (const advanced of [
      nativeRun('r1', 'cmd1', 'running', 'sending', { delivery: 'input_sent' }),
      nativeRun('r1', 'cmd1', 'running', 'running', { delivery: 'observed', nativeMessageId: 'native-u1' }),
      nativeRun('r1', 'cmd1', 'completed', 'completed', { delivery: 'observed', nativeMessageId: 'native-u1' }),
    ]) {
      const outbox = handoff.reconcile([advanced], baseRows, { hasAfter: false, generation: 'g1' });
      expect(withLocalOutbox(baseRows, outbox).map((item) => item.key)).toEqual(['a', 'user:cmd1']);
      // Idempotent under StrictMode double-invocation.
      expect(handoff.reconcile([advanced], baseRows, { hasAfter: false, generation: 'g1' })).toEqual(outbox);
    }

    // Server user row finally arrives -> handoff completes.
    const completed = nativeRun('r1', 'cmd1', 'completed', 'completed', { delivery: 'observed', nativeMessageId: 'native-u1' });
    const withServerUser: TimelineRow[] = [...baseRows, { ...row('user:cmd1', 2048, 2), kind: 'user', text: 'hello', attachments: [], runId: 'r1' } as TimelineRow];
    expect(handoff.reconcile([completed], withServerUser, { hasAfter: false, generation: 'g1' })).toEqual([]);

    // Later the old row scrolls out of the top of the sliding window: must not be re-appended.
    const newerWindow = [row('later', 4096, 3)];
    expect(handoff.reconcile([completed], newerWindow, { hasAfter: false, generation: 'g1' })).toEqual([]);
  });

  it('drops a tracked handoff on cancellation, confirmed generation change, or when scrolled off the top', () => {
    const handoff = new OutboxHandoff();
    const baseRows = [row('a', 1024, 1)];
    const local1 = nativeRun('cmd1', 'cmd1', 'queued', 'submitting', { fingerprint: 'client-pending', stage: 'http_pending' });
    const local2 = nativeRun('cmd2', 'cmd2', 'queued', 'submitting', { fingerprint: 'client-pending', stage: 'http_pending' });
    const local3 = nativeRun('cmd3', 'cmd3', 'queued', 'submitting', { fingerprint: 'client-pending', stage: 'http_pending' });
    expect(handoff.reconcile([local1, local2, local3], baseRows, { hasAfter: false, generation: 'g1' }).map((run) => run.commandId)).toEqual(['cmd1', 'cmd2', 'cmd3']);

    const cancelled = nativeRun('r1', 'cmd1', 'cancelled', 'cancelled', { delivery: 'cancelled' });
    const stillRunning = nativeRun('r2', 'cmd2', 'running', 'running', { delivery: 'observed', nativeMessageId: 'm2' });
    const scrolledOld = nativeRun('r3', 'cmd3', 'completed', 'completed', { delivery: 'observed', nativeMessageId: 'm3' });
    expect(handoff.reconcile([cancelled, stillRunning, scrolledOld], baseRows, { hasAfter: false, generation: 'g1' }).map((run) => run.commandId)).toEqual(['cmd2', 'cmd3']);

    // While a reset snapshot is still pending (`windowReady: false`), a new generation does not retire runs early.
    expect(handoff.reconcile([cancelled, stillRunning, scrolledOld], baseRows, { hasAfter: false, generation: 'g2', windowReady: false }).map((run) => run.commandId)).toEqual(['cmd2', 'cmd3']);

    // Once the new generation's snapshot lands (`windowReady: true`), a run that settles later still retires against its origin generation.
    expect(handoff.reconcile([cancelled, stillRunning], baseRows, { hasAfter: false, generation: 'g2', windowReady: true }).map((run) => run.commandId)).toEqual(['cmd2']);
    const settledLater = nativeRun('r2', 'cmd2', 'completed', 'completed', { delivery: 'observed', nativeMessageId: 'm2' });
    expect(handoff.reconcile([cancelled, settledLater], baseRows, { hasAfter: false, generation: 'g2', windowReady: true })).toEqual([]);

    // Same generation, but the window moved past a terminal run's timestamp (`hasBefore: true`): retires instead of pinning at the foot.
    const handoff2 = new OutboxHandoff();
    expect(handoff2.reconcile([local3], baseRows, { hasAfter: false, generation: 'g1' }).map((run) => run.commandId)).toEqual(['cmd3']);
    const newerPlaced: TimelineRow[] = [{ ...row('later', 4096, 3), event: { ...row('later', 4096, 3).event, createdAt: '2026-10-25T00:05:00Z' } }];
    expect(handoff2.reconcile([scrolledOld], newerPlaced, { hasBefore: true, hasAfter: false, generation: 'g1' })).toEqual([]);
  });

  it('moves failure ownership with the loaded window and applies a late error reference only to its own run', () => {
    const prompt = { ...row('user:cmd', 1024, 1), kind: 'user', text: 'hello', attachments: [], runId: 'r' } as TimelineRow;
    const status = row('failure', 2048, 2);
    const failure = { ...status, kind: 'status', tone: 'danger', text: 'failed', event: { ...status.event, type: 'run_failed', runId: 'r' } } as TimelineRow;
    const errorRef = { code: 'RUN_NOT_SENT', params: { reason: 'launch' } };
    const diagnostic = { code: 'NATIVE_LAUNCH_CWD_INVALID', message: 'invalid directory', at: '2026-01-01T00:00:00Z' };
    const run = { ...nativeRun('r', 'cmd', 'failed', 'send_failed', { diagnostic }), errorRef };
    const cached = timelineItems([prompt, failure], 's1', [{ ...run, id: 'another', commandId: 'other' }]);
    expect(cached[1]).not.toHaveProperty('failedRun');
    const loaded = timelineItems([prompt, failure], 's1', [run], cached);
    expect(loaded[0]).toMatchObject({ failureShown: true });
    expect(loaded[1]).toMatchObject({ failedRun: { errorRef, native: { diagnostic } } });
    expect(timelineItems([prompt], 's1', [run], loaded)[0]).not.toHaveProperty('failureShown');
  });

  it('hides orphan pending=queued rows before hello and links user rows by commandId when server runId arrives first', () => {
    const base = row('a', 1024, 1);
    const pendingQueued: TimelineRow = {
      ...row('user:cmd1', 2 ** 52, 2),
      kind: 'user',
      text: 'queued text',
      attachments: [],
      runId: 'server-run-1',
      pending: 'queued',
    } as TimelineRow;
    // Pre-hello cached window (runs = []): never leak a pending=queued row into the main transcript.
    expect(timelineItems([base, pendingQueued], 's1', []).map((item) => item.key)).toEqual(['a']);

    // Server row arrived while this tab still holds the local copy keyed by commandId: link by commandId.
    const local = nativeRun('cmd1', 'cmd1', 'queued', 'submitting', { fingerprint: 'client-pending', delivery: 'queued', stage: 'http_pending' });
    const linked = timelineItems([base, pendingQueued], 's1', [local]);
    expect(linked.map((item) => item.key)).toEqual(['a', 'user:cmd1']);
    expect(linked[1]).toMatchObject({ kind: 'user', run: local });

    // Once withdrawn (cancelled), pending=queued stays hidden even before timeline refolds.
    const cancelled = nativeRun('server-run-1', 'cmd1', 'cancelled', 'cancelled', { delivery: 'cancelled' });
    expect(timelineItems([base, pendingQueued], 's1', [cancelled]).map((item) => item.key)).toEqual(['a']);
  });
});
