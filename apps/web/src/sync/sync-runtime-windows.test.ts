import type { LaneToolSummary, TimelineRow } from '@contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncCache } from './cache';
import { SessionRuntimePool } from './pool';
import { parseFrame } from './protocol';
import { SessionSync } from './session';
import { LaneWindow } from './window';
import { FakeServer, FakeVisibility, hello, memoryBackend, row, rowsFrame, snapshot } from '../../../../tests/helpers/web-sync-harness.js';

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

describe('sync v3 toolSummaries & subscriptions', () => {
  const summary = (toolCallId: string, seq: number, running: boolean): LaneToolSummary => ({
    key: `tool:${toolCallId}`,
    seq,
    toolCallId,
    createdAt: '2026-10-25T00:00:00Z',
    subagent: { lane: `sub:${toolCallId}`, agentId: `agent-${toolCallId}`, running, status: running ? 'running' : 'completed', rows: 0 },
  });

  it('populates toolSummaries from hello and toolSummaries frames and clears them on reset', async () => {
    expect(parseFrame('toolSummaries', JSON.stringify({ summaries: [] }))).toEqual({ type: 'toolSummaries', summaries: [] });
    expect(parseFrame('toolSummaries', JSON.stringify({ summaries: 'invalid' }))).toBeUndefined();

    const controlTypes: string[] = [];
    const subControlTypes: string[] = [];
    const subUpserts: string[][] = [];
    let closedCount = 0;
    const sync = await started({ onControl: (frame) => controlTypes.push(frame.type) });
    const unsubControl = sync.subscribeControl((frame) => subControlTypes.push(frame.type));
    const unsubUpserts = sync.subscribeUpserts((rows) => subUpserts.push(rows.map((item) => item.key)));
    const unsubClosed = sync.subscribeClosed(() => { closedCount += 1; });

    expect(sync.store.get().toolSummaries).toEqual([]);
    const initial = [summary('call_1', 1, true)];
    server.live.open();
    server.live.send(hello('G1', 1, 'snapshot', { toolSummaries: initial }));
    expect(sync.store.get().toolSummaries).toEqual(initial);
    server.live.send(snapshot('G1', 1, [row('a', 1024, 1)]));

    const updated = [summary('call_1', 2, false), summary('call_2', 3, true)];
    server.live.send({ type: 'toolSummaries', summaries: updated });
    expect(sync.store.get().toolSummaries).toEqual(updated);

    server.live.send(rowsFrame('G1', 2, 2, [row('b', 2048, 2)]));
    expect(subUpserts).toEqual([['b']]);
    expect(controlTypes).toEqual(['hello', 'toolSummaries']);
    expect(subControlTypes).toEqual(['hello', 'toolSummaries']);

    // Generation reset clears window-independent toolSummaries immediately.
    server.live.send({ type: 'reset', generation: 'G2', reason: 'rebuilt' });
    expect(sync.store.get().toolSummaries).toEqual([]);

    // Terminal stream drop fires closedListeners alongside onClosed.
    server.live.fail(true);
    expect(closedCount).toBe(1);

    unsubControl();
    unsubUpserts();
    unsubClosed();
    await vi.advanceTimersByTimeAsync(30_000);
    server.live.open();
    server.live.send(hello('G2', 0, 'snapshot', { toolSummaries: [] }));
    expect(subControlTypes).toEqual(['hello', 'toolSummaries']);
  });
});

describe('sync v3 SessionRuntimePool', () => {
  const streamsFor = (sessionId: string) => server.streams.filter((stream) => stream.url.includes(`/sessions/${sessionId}/sync`));
  const liveForSession = (sessionId: string) => streamsFor(sessionId).filter((stream) => !stream.closed).at(-1);

  it('opens only one stream with the restored cursor when switching back during the cache read', async () => {
    const backend = memoryBackend();
    backend.records.set('s1', { sessionId: 's1', generation: 'G1', seq: 1, rows: [row('a', 1024, 1)], hasBefore: false, savedAt: Date.now() });
    const visibility = new FakeVisibility();
    const pool = new SessionRuntimePool({ transport: server, cache: new SyncCache(backend), visibility, maxLiveStreams: 1 });
    try {
      pool.acquire('s1').release();
      pool.acquire('s2').release();
      const current = pool.acquire('s1');
      expect(pool.liveStreamCount).toBe(1);
      visibility.set(true);
      visibility.set(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(server.streams).toHaveLength(1);
      const stream = liveForSession('s1')!;
      expect([stream.query.get('generation'), stream.query.get('after')]).toEqual(['G1', '1']);
      current.release();
    } finally {
      pool.clear();
    }
  });

  it('keeps full unclipped window warm across switches, keeps SSE live during grace period, and resumes via delta after idleSuspendMs', async () => {
    const visibility = new FakeVisibility();
    const pool = new SessionRuntimePool({ transport: server, visibility, idleSuspendMs: 30_000, maxLiveStreams: 3, maxEntries: 6 });
    try {
      const first = pool.acquire('s1');
      expect(first.warm).toBe(false);
      await vi.advanceTimersByTimeAsync(0);
      const stream1 = liveForSession('s1')!;
      stream1.open();
      // 600 rows exceeds CACHED_TAIL (500), verifying the pool keeps the full unclipped window in memory.
      const fullRows = Array.from({ length: 600 }, (_, i) => row(`r${i}`, (i + 1) * 1024, i + 1));
      stream1.send(hello('G1', 600, 'snapshot'));
      stream1.send(snapshot('G1', 600, fullRows));
      expect(first.sync.rows()).toHaveLength(600);
      expect(pool.liveStreamCount).toBe(1);

      // Releasing starts the grace timer but leaves the stream live.
      first.release();
      // Idempotent release does not underflow refCount.
      first.release();
      await pinging(15_000);
      expect(stream1.closed).toBe(false);
      expect(pool.liveStreamCount).toBe(1);

      // Re-acquiring within idleSuspendMs reuses the exact same open SSE stream and full 600-row window.
      const second = pool.acquire('s1');
      expect(second.warm).toBe(true);
      expect(second.sync).toBe(first.sync);
      expect(second.sync.rows()).toHaveLength(600);
      expect(liveForSession('s1')).toBe(stream1);
      expect(streamsFor('s1')).toHaveLength(1);

      // Release again and let idleSuspendMs elapse: stream suspends, full window stays intact.
      second.release();
      await pinging(30_000);
      expect(stream1.closed).toBe(true);
      expect(second.sync.store.get().connection).toBe('suspended');
      expect(second.sync.rows()).toHaveLength(600);
      expect(pool.liveStreamCount).toBe(0);

      // Visibility changes while suspended in the pool must NOT wake up suspended streams.
      visibility.set(true);
      visibility.set(false);
      expect(streamsFor('s1')).toHaveLength(1);
      expect(pool.liveStreamCount).toBe(0);

      // Re-acquiring after suspend returns warm: true with full window and resumes via delta.
      const third = pool.acquire('s1');
      expect(third.warm).toBe(true);
      expect(third.sync.rows()).toHaveLength(600);
      const stream2 = liveForSession('s1')!;
      expect(stream2).toBeDefined();
      expect([stream2.query.get('generation'), stream2.query.get('after')]).toEqual(['G1', '600']);
      stream2.open();
      stream2.send(hello('G1', 601, 'delta'));
      stream2.send(rowsFrame('G1', 601, 601, [row('r600', 601 * 1024, 601)]));
      expect(third.sync.rows()).toHaveLength(601);
      third.release();
    } finally {
      pool.clear();
    }
  });

  it('enforces maxLiveStreams by suspending the oldest inactive stream first without suspending active ones', async () => {
    const pool = new SessionRuntimePool({ transport: server, maxLiveStreams: 2, maxEntries: 6, idleSuspendMs: 30_000 });
    try {
      const openSession = async (id: string) => {
        const handle = pool.acquire(id);
        await vi.advanceTimersByTimeAsync(0);
        const stream = liveForSession(id)!;
        stream.open();
        stream.send(hello(`G-${id}`, 1, 'snapshot'));
        stream.send(snapshot(`G-${id}`, 1, [row(`${id}:a`, 1024, 1)]));
        return { handle, stream };
      };

      const s1 = await openSession('s1');
      s1.handle.release();
      const s2 = await openSession('s2');
      s2.handle.release();
      expect(pool.liveStreamCount).toBe(2);

      // Acquiring s3 suspends s1 (oldest inactive) before opening s3's stream.
      const s3 = await openSession('s3');
      expect(s1.stream.closed).toBe(true);
      expect(s1.handle.sync.store.get().connection).toBe('suspended');
      expect(s1.handle.sync.rows().map((r) => r.key)).toEqual(['s1:a']);
      expect(s2.stream.closed).toBe(false);
      expect(s3.stream.closed).toBe(false);
      expect(pool.liveStreamCount).toBe(2);

      // Re-acquiring s1 while s3 is active suspends s2 (the only inactive live stream), keeping active s3 live.
      const s1Again = pool.acquire('s1');
      expect(s1Again.warm).toBe(true);
      expect(s2.stream.closed).toBe(true);
      expect(s3.stream.closed).toBe(false);
      expect(pool.liveStreamCount).toBe(2);
      const resumed = liveForSession('s1')!;
      expect([resumed.query.get('generation'), resumed.query.get('after')]).toEqual(['G-s1', '1']);
      s1Again.release();
      s3.handle.release();
    } finally {
      pool.clear();
    }
  });

  it('enforces maxEntries and maxBytes, and supports drop, trimInactive, and SyncCache forget hooks', async () => {
    const cache = new SyncCache(memoryBackend());
    const pool = new SessionRuntimePool({ transport: server, cache, maxEntries: 2, maxLiveStreams: 3, maxBytes: 1_200, idleSuspendMs: 30_000 });
    const unsubForget = cache.onForget((sessionId) => pool.drop(sessionId));
    try {
      const load = async (id: string, text: string) => {
        const handle = pool.acquire(id);
        await vi.advanceTimersByTimeAsync(0);
        const stream = liveForSession(id)!;
        stream.open();
        stream.send(hello(`G-${id}`, 1, 'snapshot'));
        stream.send(snapshot(`G-${id}`, 1, [row(`${id}:a`, 1024, 1, text)]));
        return handle;
      };

      const h1 = await load('s1', 'x'.repeat(400));
      h1.release();
      const h2 = await load('s2', 'x'.repeat(400));
      // The new window exceeds the budget while h2 is still leased.
      await vi.advanceTimersByTimeAsync(0);
      expect(pool.size).toBe(1);
      expect(h1.sync.main.connection).toBe('closed');
      expect(h2.sync.main.connection).not.toBe('closed');
      h2.release();

      // maxEntries=2: acquiring s3 and s4 (small rows) evicts s2 once s4 enters.
      const h3 = await load('s3', 'a');
      h3.release();
      expect(pool.size).toBe(2);
      const h4 = await load('s4', 'b');
      expect(pool.size).toBe(2);
      expect(h2.sync.main.connection).toBe('closed');

      // trimInactive drops inactive s3 while leaving active s4 untouched.
      pool.trimInactive();
      expect(pool.size).toBe(1);
      expect(h3.sync.main.connection).toBe('closed');
      expect(h4.sync.main.connection).toBe('open');

      // SyncCache.forget drops the pooled runtime immediately via hook.
      await cache.forget('s4');
      expect(pool.size).toBe(0);
      expect(h4.sync.main.connection).toBe('closed');
      h4.release();
    } finally {
      unsubForget();
      pool.clear();
    }
  });
});

describe('sync v3 LaneWindow in-place apply & byte estimator', () => {
  const exactBytes = (item: TimelineRow) => new TextEncoder().encode(JSON.stringify(item)).byteLength;

  it('updates rows in place when pos is unchanged while preserving ordering, exact byte accounting, and expansion cleanup', () => {
    const window = new LaneWindow({ rows: 10, bytes: 10_000 });
    const a: TimelineRow = { ...row('a', 1024, 1, 'preview-a'), truncated: { blobRef: 'b1', bytes: 500 } };
    const b = row('b', 2048, 2, 'hello "world"\nline2 界😀');
    const c = row('c', 3072, 3, 'tail-1');
    const pending: Extract<TimelineRow, { kind: 'user' }> = { ...row('user:p1', 2 ** 52, 4, 'queued'), kind: 'user', text: 'queued', attachments: [], pending: 'queued' };
    window.replace([a, b, c, pending], { hasBefore: false, hasAfter: false });
    expect(window.bytes).toBe(exactBytes(a) + exactBytes(b) + exactBytes(c) + exactBytes(pending));

    // Expand truncated row `a`, then update it in place at a newer seq -> stale expansion must be cleared.
    expect(window.expand('a', 1, { ...row('a', 1024, 0, 'full-expanded-text-for-a') })).toBe(true);
    expect(window.get('a')).toMatchObject({ text: 'full-expanded-text-for-a' });
    const aNext = row('a', 1024, 5, 'updated-a');
    expect(window.apply([aNext], [], 5)).toBe(true);
    expect(window.get('a')).toMatchObject({ text: 'updated-a', seq: 5 });

    // Streaming hot path: tail row `c` updated repeatedly in place at same pos.
    const cNext = row('c', 3072, 6, 'tail-1 streaming delta with utf8 中文');
    const pNext: Extract<TimelineRow, { kind: 'user' }> = { ...pending, seq: 7, text: 'queued-updated' };
    expect(window.apply([cNext, pNext], [], 7)).toBe(true);

    expect(window.rows().map((item) => item.key)).toEqual(['a', 'b', 'c', 'user:p1']);
    expect(window.get('c')).toMatchObject({ text: 'tail-1 streaming delta with utf8 中文', seq: 6 });
    expect(window.get('user:p1')).toMatchObject({ text: 'queued-updated', seq: 7 });
    expect(window.bytes).toBe(exactBytes(aNext) + exactBytes(b) + exactBytes(cNext) + exactBytes(pNext));

    // Growth past byte budget during an in-place update still evicts from the end away from the reader.
    const tight = new LaneWindow({ rows: 10, bytes: 800 });
    tight.replace([row('x', 1024, 1, 'short'), row('y', 2048, 2, 'short')], { hasBefore: false, hasAfter: false });
    expect(tight.rows().map((item) => item.key)).toEqual(['x', 'y']);
    expect(tight.apply([row('y', 2048, 3, 'z'.repeat(300))], [], 3)).toBe(true);
    expect(tight.rows().map((item) => item.key)).toEqual(['y']);
    expect(tight.hasBefore).toBe(true);
    expect(tight.bytes).toBeLessThanOrEqual(800);
  });
});
