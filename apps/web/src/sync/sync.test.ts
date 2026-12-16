import type { NativeInteraction, Run, SessionControlSnapshot, TimelinePage, TimelineRow } from '@contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncCache } from './cache';
import { timelineItems } from './rows';
import { HIDDEN_CLOSE_MS, SessionSync } from './session';
import { releaseRowExpansionOf } from './window';
import { FakeServer, FakeVisibility, hello, keys, memoryBackend, row, rowsFrame, snapshot } from '../../../../tests/helpers/web-sync-harness.js';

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

describe('sync v3 stream', () => {
  it('shows a snapshot only once all its parts are in, then applies rows in lane seq order', async () => {
    const onUpserts = vi.fn();
    const sync = await started({ onUpserts });
    const stream = server.live;
    expect(stream.query.get('lane')).toBe('main');
    expect(stream.query.has('after')).toBe(false);
    stream.open();
    stream.send(hello('G1', 3, 'snapshot'));
    stream.send(snapshot('G1', 3, [row('a', 1024, 1), row('b', 2048, 2)], false, 0, false));
    expect(keys(sync)).toEqual([]);
    stream.send(snapshot('G1', 3, [row('c', 3072, 3)], false, 1, true));
    expect(keys(sync)).toEqual(['a', 'b', 'c']);
    expect(sync.store.get()).toMatchObject({ synced: true, loaded: true, generation: 'G1', resetVersion: 1 });

    stream.send(rowsFrame('G1', 4, 5, [row('b', 2048, 5, 'b2'), row('d', 4096, 4)], ['a']));
    expect(keys(sync)).toEqual(['b', 'c', 'd']);
    expect(sync.rows().find((item) => item.key === 'b')).toMatchObject({ text: 'b2', seq: 5 });
    expect(sync.main.held).toBe(5);
    // A frame wholly at or below what is held is a repeat.
    stream.send(rowsFrame('G1', 3, 5, [row('x', 9216, 5)]));
    expect(keys(sync)).not.toContain('x');
    expect(onUpserts).toHaveBeenCalledTimes(1);
    expect(onUpserts.mock.calls[0]![0].map((item: TimelineRow) => item.key)).toEqual(['b', 'd']);
    // Valid frame seq does not make a malformed row safe for either the window or its consumers.
    const malformed = ['key', 'pos', 'kind'].map((field) => ({ ...row('bad', 5120, 6), [field]: null })) as unknown as TimelineRow[];
    stream.send(rowsFrame('G1', 6, 6, [...malformed, row('e', 5120, 6)]));
    expect(onUpserts.mock.calls[1]![0].map((item: TimelineRow) => item.key)).toEqual(['e']);
    expect(keys(sync)).toEqual(['b', 'c', 'd', 'e']);
    expect(sync.main.held).toBe(6);
    expect(server.streams).toHaveLength(1);
  });

  it('redials from what it holds when a rows frame does not follow on, and never fetches the gap', async () => {
    const sync = await synced();
    server.live.send(rowsFrame('G1', 5, 6, [row('e', 5120, 6)]));
    expect(keys(sync)).toEqual(['a', 'b', 'c']);
    expect(server.streams[0]!.closed).toBe(true);
    expect(server.live.query.get('generation')).toBe('G1');
    expect(server.live.query.get('after')).toBe('3');
    expect(server.reads.filter((path) => path !== '/health')).toEqual([]);
    // A gap the server keeps reproducing backs off rather than looping.
    server.live.send(rowsFrame('G1', 5, 6, [row('e', 5120, 6)]));
    expect(server.streams.filter((stream) => !stream.closed)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.live.query.get('after')).toBe('3');
  });

  it('resumes a reopened conversation from its saved copy with a delta', async () => {
    const backend = memoryBackend();
    const first = await synced({ cache: new SyncCache(backend) });
    server.live.send(rowsFrame('G1', 4, 4, [row('d', 4096, 4)]));
    first.close();
    expect(backend.records.get('s1')).toMatchObject({ generation: 'G1', seq: 4 });

    // A reloaded page: only the stored copy survives.
    const cache = new SyncCache(backend);
    const reopened = await started({ cache });
    expect(keys(reopened)).toEqual(['a', 'b', 'c', 'd']);
    expect(reopened.store.get()).toMatchObject({ loaded: true, synced: false });
    const stream = server.live;
    expect([stream.query.get('generation'), stream.query.get('after')]).toEqual(['G1', '4']);
    stream.open();
    stream.send(hello('G1', 5, 'delta'));
    // A hello that is not catching up is current once its own rows are in.
    expect(reopened.store.get().catchingUp).toBe(true);
    stream.send(rowsFrame('G1', 5, 5, [row('c', 3072, 5, 'c2')]));
    expect(reopened.store.get().catchingUp).toBe(false);
    expect(keys(reopened)).toEqual(['a', 'b', 'c', 'd']);
    expect(reopened.rows()[2]).toMatchObject({ text: 'c2' });
    expect(reopened.store.get().synced).toBe(true);
    expect(server.reads.filter((path) => path.includes('/timeline'))).toEqual([]);
  });

  it('is caught up only once it holds the seq the server named, whichever of the two arrives first', async () => {
    const sync = await started();
    server.live.open();
    server.live.send(hello('G1', 3, 'snapshot', { catchingUp: true }));
    server.live.send(snapshot('G1', 3, [row('a', 1024, 1), row('b', 2048, 2), row('c', 3072, 3)]));
    expect(sync.store.get().catchingUp).toBe(true);
    // Control frames go out ahead of queued rows: the read's end can arrive before what it found.
    server.live.send({ type: 'caughtUp', generation: 'G1', headSeq: 5 });
    server.live.send(rowsFrame('G1', 4, 4, [row('d', 4096, 4)]));
    expect(sync.store.get().catchingUp).toBe(true);
    server.live.send(rowsFrame('G1', 5, 5, [row('e', 5120, 5)]));
    expect(sync.store.get().catchingUp).toBe(false);
    server.live.send(rowsFrame('G1', 6, 6, [row('f', 6144, 6)]));
    expect(sync.store.get().catchingUp).toBe(false);
    // A redialed stream catches up again.
    server.live.send(hello('G1', 6, 'delta', { catchingUp: true }));
    expect(sync.store.get().catchingUp).toBe(true);
    server.live.send({ type: 'caughtUp', generation: 'G1', headSeq: 6 });
    expect(sync.store.get().catchingUp).toBe(false);
  });

  it('on reset keeps the rows on screen until the snapshot replaces them, and drops the saved copy', async () => {
    const backend = memoryBackend();
    const cache = new SyncCache(backend);
    const sync = await synced({ cache });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(backend.records.has('s1')).toBe(true);
    const resets = sync.store.get().resetVersion;
    const heldRows = sync.rows();

    server.live.send({ type: 'reset', generation: 'G2', reason: 'rebuilt' });
    await vi.advanceTimersByTimeAsync(0);
    expect(backend.records.has('s1')).toBe(false);
    expect(keys(sync)).toEqual(['a', 'b', 'c']);
    // The old generation's rows stay on screen as the same window until its snapshot: a view can
    // tell them from the new generation's rows by that, and not seed the old children again.
    expect(sync.rows()).toBe(heldRows);
    // Nothing of the old generation may be resumed from, and nothing is applied before the snapshot.
    server.live.send(rowsFrame('G2', 1, 1, [row('z', 1024, 1)]));
    expect(keys(sync)).toEqual(['a', 'b', 'c']);
    expect(await sync.pageUp()).toBe('none');
    server.live.fail(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(server.live.query.has('after')).toBe(false);

    server.live.open();
    server.live.send(hello('G2', 2, 'snapshot'));
    server.live.send(snapshot('G2', 2, [row('x', 1024, 1), row('y', 2048, 2)]));
    expect(keys(sync)).toEqual(['x', 'y']);
    expect(sync.rows()).not.toBe(heldRows);
    expect(sync.store.get()).toMatchObject({ generation: 'G2', resetVersion: resets + 1 });
  });

  it('keeps the window within its limit, giving up the end away from the reader', async () => {
    const sync = await started({ limit: { rows: 4, bytes: Number.MAX_SAFE_INTEGER } });
    server.live.open();
    server.live.send(hello('G1', 4, 'snapshot'));
    server.live.send(snapshot('G1', 4, [row('c', 3072, 1), row('d', 4096, 2), row('e', 5120, 3), row('f', 6144, 4)], true));
    server.live.send(rowsFrame('G1', 5, 6, [row('g', 7168, 5), row('h', 8192, 6)]));
    expect(keys(sync)).toEqual(['e', 'f', 'g', 'h']);
    expect(sync.store.get()).toMatchObject({ hasBefore: true, hasAfter: false });

    // A prefetch of older rows while the reader is at the end: the full window keeps the end, the page does not fit.
    server.answer('before=5120', { generation: 'G1', rows: [row('c', 3072, 1), row('d', 4096, 2)], hasBefore: true, hasAfter: true } satisfies TimelinePage);
    expect(await sync.pageUp()).toBe('none');
    expect(keys(sync)).toEqual(['e', 'f', 'g', 'h']);
    expect(sync.store.get()).toMatchObject({ hasBefore: true, hasAfter: false });

    // The reader at the top pages up: the page goes in at the top and the bottom gives way, so the window leaves the lane's end.
    sync.readerAtEnd(false);
    server.answer('before=5120', { generation: 'G1', rows: [row('c', 3072, 1), row('d', 4096, 2)], hasBefore: true, hasAfter: true } satisfies TimelinePage);
    expect(await sync.pageUp()).toBe('progress');
    expect(server.reads.at(-1)).toContain('/api/v3/sessions/s1/timeline?lane=main&generation=G1&before=5120');
    expect(keys(sync)).toEqual(['c', 'd', 'e', 'f']);
    expect(sync.store.get()).toMatchObject({ hasBefore: true, hasAfter: true });
    // Away from the end, a new row past the window is left out; a change to a row in it still applies.
    server.live.send(rowsFrame('G1', 7, 8, [row('i', 9216, 7), row('d', 4096, 8, 'd2')]));
    expect(keys(sync)).toEqual(['c', 'd', 'e', 'f']);
    expect(sync.rows()[1]).toMatchObject({ text: 'd2' });

    // Coming back down pages from the bottom edge until the lane's end is reached again.
    sync.readerAtEnd(true);
    server.answer('from=6144', { generation: 'G1', rows: [row('f', 6144, 4), row('g', 7168, 5), row('h', 8192, 6), row('i', 9216, 7)], hasBefore: true, hasAfter: false } satisfies TimelinePage);
    expect(await sync.pageDown()).toBe('progress');
    expect(keys(sync)).toEqual(['f', 'g', 'h', 'i']);
    expect(sync.store.get()).toMatchObject({ hasAfter: false });
  });

  it('delivers a completed tool summary after its row has left the window without bringing the row back', async () => {
    const onUpserts = vi.fn();
    const sync = await started({ limit: { rows: 2, bytes: Number.MAX_SAFE_INTEGER }, onUpserts });
    const tool: Extract<TimelineRow, { kind: 'tool' }> = {
      ...row('tool:call_1', 1024, 1), kind: 'tool',
      subagent: { lane: 'sub:call_1', agentId: 'agent-1', running: true, status: 'running', rows: 0 },
      job: { id: 'job-1', toolCallId: 'call_1', title: 'Work', command: 'work', status: 'running', startedAt: '2026-10-25T00:00:00Z' },
    };
    server.live.open();
    server.live.send(hello('G1', 2, 'snapshot'));
    server.live.send(snapshot('G1', 2, [tool, row('b', 2048, 2)]));
    server.live.send(rowsFrame('G1', 3, 3, [row('c', 3072, 3)]));
    expect(keys(sync)).toEqual(['b', 'c']);
    const heldRows = sync.rows();

    server.live.send(rowsFrame('G1', 4, 4, [{
      ...tool, seq: 4, rev: 2,
      subagent: { ...tool.subagent!, running: false, status: 'completed', endedAt: '2026-10-25T00:01:00Z' },
      job: { ...tool.job!, status: 'succeeded', exitCode: 0 },
    }]));
    expect(onUpserts).toHaveBeenCalledTimes(2);
    expect(onUpserts.mock.calls[1]![0]).toEqual([expect.objectContaining({
      key: tool.key, subagent: expect.objectContaining({ running: false, status: 'completed' }), job: expect.objectContaining({ status: 'succeeded' }),
    })]);
    expect(sync.rows()).toBe(heldRows);
    expect(keys(sync)).toEqual(['b', 'c']);
    expect(sync.main.held).toBe(4);
    expect(sync.store.get()).toMatchObject({ hasBefore: true, hasAfter: false });
  });

  it('lays the stream changes made while a page was on its way over that page', async () => {
    const sync = await started();
    server.live.open();
    server.live.send(hello('G1', 2, 'snapshot'));
    server.live.send(snapshot('G1', 2, [row('c', 3072, 1), row('d', 4096, 2)], true));
    let land!: () => void;
    server.answer('before=3072', { generation: 'G1', rows: [row('a', 1024, 1), row('b', 2048, 1)], hasBefore: false, hasAfter: true } satisfies TimelinePage, new Promise((resolve) => { land = resolve; }));
    const paging = sync.pageUp();
    // The page was cut before these: `a` was deleted and `b` changed meanwhile, both outside the window.
    server.live.send(rowsFrame('G1', 3, 4, [row('b', 2048, 4, 'b2')], ['a']));
    land();
    expect(await paging).toBe('progress');
    expect(keys(sync)).toEqual(['b', 'c', 'd']);
    expect(sync.rows()[0]).toMatchObject({ text: 'b2', seq: 4 });
  });

  it('drops an outline turn the server announces with no rows', async () => {
    const sync = await synced();
    const turn = (id: string, rows: number) => ({ turn: `run:${id}`, turnId: id, runId: id, startPos: 2 ** 52, rows, at: '', status: 'running' as const, hasUserMessage: true, preview: 'again' });
    server.live.send({ type: 'outline', turnCount: 2, turns: [turn('q0', 1), turn('q1', 1)] });
    server.live.send({ type: 'outline', turnCount: 1, turns: [turn('q0', 0)] });
    expect(sync.store.get().outline.turns.map(item => item.turn)).toEqual(['run:q1']);
  });

  it('jumps to an outline position and comes back to the live end', async () => {
    const sync = await synced();
    server.answer('around=40960', { generation: 'G1', rows: [row('old1', 40000, 1), row('old2', 41000, 1)], hasBefore: true, hasAfter: true } satisfies TimelinePage);
    expect(await sync.jump(40960)).toBe('progress');
    expect(keys(sync)).toEqual(['old1', 'old2']);
    // A jump stands in for a page still on its way at either end.
    server.answer('from=41000', { generation: 'G1', rows: [row('stale', 42000, 1)], hasBefore: true, hasAfter: true } satisfies TimelinePage, new Promise(() => undefined));
    const stale = sync.pageDown();
    server.answer('around=40960', { generation: 'G1', rows: [row('old1', 40000, 1), row('old2', 41000, 1)], hasBefore: true, hasAfter: true } satisfies TimelinePage);
    expect(await sync.jump(40960)).toBe('progress');
    void stale;
    expect(sync.store.get().hasAfter).toBe(true);
    server.answer('before=9007199254740991', { generation: 'G1', rows: [row('b', 2048, 2), row('c', 3072, 3)], hasBefore: true, hasAfter: false } satisfies TimelinePage);
    expect(await sync.latest()).toBe('progress');
    expect(keys(sync)).toEqual(['b', 'c']);
    expect(sync.store.get().hasAfter).toBe(false);
  });

  it.each(['around', 'latest'] as const)('keeps the loaded window when a %s navigation is cancelled before its answer arrives', async (mode) => {
    const sync = await synced();
    if (mode === 'latest') {
      server.answer('around=40960', { generation: 'G1', rows: [row('old', 40960, 1)], hasBefore: true, hasAfter: true } satisfies TimelinePage);
      expect(await sync.jump(40960)).toBe('progress');
    }
    const beforeKeys = keys(sync);
    const resetVersion = sync.store.get().resetVersion;
    const cancelled = new AbortController();
    cancelled.abort();
    const reads = server.reads.length;
    expect(await sync.jump(40960, cancelled.signal)).toBe('none');
    expect(await sync.latest(cancelled.signal)).toBe('none');
    expect(server.reads).toHaveLength(reads);

    // An uncooperative transport may still deliver the cancelled answer; the lane must reject it.
    const get = server.get.bind(server);
    vi.spyOn(server, 'get').mockImplementation(<T>(path: string) => get<T>(path));
    let land!: () => void;
    server.answer(mode === 'around' ? 'around=40960' : 'before=9007199254740991', {
      generation: 'G1', rows: [row('late', 8192, 3)], hasBefore: true, hasAfter: false,
    } satisfies TimelinePage, new Promise((resolve) => { land = resolve; }));
    const controller = new AbortController();
    const pending = mode === 'around' ? sync.jump(40960, controller.signal) : sync.latest(controller.signal);
    controller.abort();
    land();
    expect(await pending).toBe('none');
    expect(keys(sync)).toEqual(beforeKeys);
    expect(sync.store.get().resetVersion).toBe(resetVersion);
  });

  it('fetches the whole of a truncated row from its blob when asked', async () => {
    const sync = await started();
    server.live.open();
    server.live.send(hello('G1', 1, 'snapshot'));
    server.live.send(snapshot('G1', 1, [{ ...row('a', 1024, 1, 'preview'), truncated: { blobRef: 'hash1', bytes: 90_000 } }]));
    server.answer('/blobs/hash1', { ...row('a', 1024, 0, 'the whole text'), seq: undefined, rev: undefined });
    expect(await sync.expand('a')).toBe(true);
    expect(server.reads.at(-1)).toBe('/api/sessions/s1/blobs/hash1');
    expect(sync.rows()[0]).toMatchObject({ text: 'the whole text', seq: 1, rev: 1 });
    expect(sync.rows()[0]!.truncated).toBeUndefined();
    // Collapsing returns the compact preview without losing the row.
    expect(sync.main.collapse('a')).toBe(true);
    expect(sync.rows()[0]).toMatchObject({ text: 'preview', truncated: { blobRef: 'hash1', bytes: 90_000 } });
  });

  it('bounds expanded rows to the window byte budget, keeps saved copies compact, and aborts in-flight reads on close', async () => {
    const backend = memoryBackend();
    const sync = await started({ cache: new SyncCache(backend), limit: { rows: 10, bytes: 3_000 } });
    server.live.open();
    server.live.send(hello('G1', 3, 'snapshot'));
    const mk = (key: string, pos: number, seq: number, ref: string): TimelineRow => ({
      ...row(key, pos, seq, 'preview'),
      truncated: { blobRef: ref, bytes: 1_200 },
    });
    server.live.send(snapshot('G1', 3, [mk('a', 1024, 1, 'h1'), mk('b', 2048, 2, 'h2'), mk('c', 3072, 3, 'h3')]));

    const medium = 'x'.repeat(700);
    server.answer('/blobs/h1', { ...row('a', 1024, 0, medium) });
    server.answer('/blobs/h2', { ...row('b', 2048, 0, medium) });
    server.answer('/blobs/h3', { ...row('c', 3072, 0, medium) });
    expect(await sync.expand('a')).toBe(true);
    expect(await sync.expand('b')).toBe(true);
    expect(sync.main.window.bytes).toBeLessThanOrEqual(3_000);
    // Expanding a third row exceeds the budget: the oldest expanded overlay reverts to its preview.
    expect(await sync.expand('c')).toBe(true);
    expect(sync.main.window.bytes).toBeLessThanOrEqual(3_000);
    expect(keys(sync)).toEqual(['a', 'b', 'c']);
    expect(sync.rows()[0]).toMatchObject({ text: 'preview', truncated: { blobRef: 'h1', bytes: 1_200 } });
    expect(sync.rows()[1]).toMatchObject({ text: medium });
    expect(sync.rows()[2]).toMatchObject({ text: medium });

    // This response fits by itself but exceeds the budget with the previews. Its wire size matters, not its string length.
    server.answer('/blobs/h1', { ...row('a', 1024, 0, '界'.repeat(700)) });
    expect(await sync.expand('a')).toBe(false);
    expect(keys(sync)).toEqual(['a', 'b', 'c']);
    expect(sync.main.window.hasAfter).toBe(false);
    expect(sync.main.window.bytes).toBeLessThanOrEqual(3_000);

    // Saved copies keep only compact base previews, never expanded overlays.
    const saved = sync.main.saved()!;
    expect(saved.rows.map((item) => (item.kind === 'assistant' ? item.text : ''))).toEqual(['preview', 'preview', 'preview']);
    const resetVersion = sync.store.get().resetVersion;
    releaseRowExpansionOf(timelineItems(sync.rows(), 's1', [])[2]!)!();
    expect(sync.rows()[2]).toMatchObject({ key: 'c', pos: 3072, text: 'preview' });
    expect(sync.store.get().resetVersion).toBe(resetVersion);

    // Closing the lane aborts in-flight expand and outline requests.
    const signals: AbortSignal[] = [];
    const origGet = server.get.bind(server);
    vi.spyOn(server, 'get').mockImplementation(<T>(path: string, signal?: AbortSignal) => {
      if (signal) signals.push(signal);
      return origGet<T>(path, signal);
    });
    let releaseBlob!: () => void;
    let releaseOutline!: () => void;
    server.answer('/blobs/h1', { ...row('a', 1024, 0, 'late') }, new Promise((resolve) => { releaseBlob = resolve; }));
    server.answer('/outline', { turnCount: 1, turns: [] }, new Promise((resolve) => { releaseOutline = resolve; }));
    const pendingExpand = sync.expand('a');
    const pendingOutline = sync.loadOutline();
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    sync.close();
    expect(backend.records.get('s1')?.rows).toEqual(saved.rows);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    releaseBlob();
    releaseOutline();
    expect(await pendingExpand).toBe(false);
    expect(await pendingOutline).toBeUndefined();
  });

  it('keeps an outline read through its own snapshot and aborts both reads at generation reset', async () => {
    const sync = await started();
    const stream = server.live;
    stream.open();
    stream.send(hello('G1', 1, 'snapshot'));
    const signals: AbortSignal[] = [];
    const get = server.get.bind(server);
    vi.spyOn(server, 'get').mockImplementation(<T>(path: string, signal?: AbortSignal) => {
      if (signal) signals.push(signal);
      return get<T>(path, signal);
    });
    let finish!: () => void;
    const outline = { generation: 'G1', turnCount: 1, turns: [] };
    server.answer('/outline', outline, new Promise((resolve) => { finish = resolve; }));
    const first = sync.loadOutline();
    const same = sync.loadOutline();
    stream.send(snapshot('G1', 1, [{ ...row('a', 1024, 1), truncated: { blobRef: 'first', bytes: 1024 } }]));
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    finish();
    expect(await first).toEqual({ turnCount: 1, turns: [] });
    expect(await same).toEqual(await first);

    const gate = new Promise<void>((resolve) => { finish = resolve; });
    server.answer('/outline', outline, gate);
    server.answer('/blobs/first', row('a', 1024, 1, 'late'), gate);
    const pending = sync.loadOutline();
    const expand = sync.expand('a');
    stream.send({ type: 'reset', generation: 'G2', reason: 'rebuilt' });
    expect(signals.slice(1).map((signal) => signal.aborted)).toEqual([true, true]);
    expect(await sync.expand('a')).toBe(false);
    finish();
    expect(await pending).toBeUndefined();
    expect(await expand).toBe(false);
  });

  it('cancels an in-flight blob read when its preview is released', async () => {
    const sync = await started();
    const stream = server.live;
    stream.open();
    stream.send(hello('G1', 1, 'snapshot'));
    stream.send(snapshot('G1', 1, [{ ...row('a', 1024, 1, 'preview'), truncated: { blobRef: 'first', bytes: 1024 } }]));
    const get = server.get.bind(server);
    let signal: AbortSignal | undefined;
    let finish!: () => void;
    vi.spyOn(server, 'get').mockImplementation(<T>(path: string, requestSignal?: AbortSignal) => {
      signal = requestSignal;
      return get<T>(path);
    });
    server.answer('/blobs/first', row('a', 1024, 1, 'late'), new Promise((resolve) => { finish = resolve; }));
    const pending = sync.expand('a');
    releaseRowExpansionOf(timelineItems(sync.rows(), 's1', [])[0]!)!();
    expect(signal?.aborted).toBe(true);
    finish();
    expect(await pending).toBe(false);
    expect(sync.rows()[0]).toMatchObject({ key: 'a', text: 'preview' });
  });
});

describe('sync v3 subagent lanes', () => {
  const child = async () => {
    const sync = await synced();
    const sub = sync.openLane('sub:call_1', () => undefined);
    const stream = server.liveFor('sub:call_1')!;
    stream.open();
    stream.send(hello('C1', 1, 'snapshot', { lane: 'sub:call_1' }));
    stream.send(snapshot('C1', 1, [row('child', 1024, 1)]));
    return { sync, sub, stream };
  };

  it('publishes a child lane on its own generation, apart from the main lane', async () => {
    const { sub } = await child();
    expect(sub.lane.synced).toBe(true);
    expect(sub.lane.generation).toBe('C1');
    expect(sub.lane.window.rows().map((item) => item.key)).toEqual(['child']);
  });

  it('clears the child when its new generation is empty, once the snapshot replaces the window', async () => {
    const { sub, stream } = await child();
    const held = sub.lane.window.rows();
    stream.send({ type: 'reset', generation: 'C2', reason: 'rebuilt' });
    // The reset alone leaves the old rows up until the snapshot that replaces them.
    expect(sub.lane.window.rows()).toBe(held);
    expect(sub.lane.synced).toBe(true);
    stream.send(snapshot('C2', 0, []));
    expect(sub.lane.window.rows()).toEqual([]);
    expect(sub.lane.window.rows()).not.toBe(held);
    expect(sub.lane.generation).toBe('C2');
  });
});

describe('sync v3 session state', () => {
  const pending: NativeInteraction = {
    id: 'A', revision: 'z:submitted', transport: 'protocol', kind: 'plan', title: 'Plan', options: [], actions: [{ id: 'approve', label: 'Approve' }],
  };

  it('shares manual snapshots with the live consumer and rejects snapshots superseded by newer observations', async () => {
    let consumer: NativeInteraction | null = null;
    const sync = await started({ onControl: (frame) => {
      if (frame.type === 'hello' || frame.type === 'interaction' || frame.type === 'status') consumer = sync.store.get().interaction;
    } });
    server.live.open();
    server.live.send(hello('G1', 0, 'snapshot', { interaction: pending }));
    server.live.send(snapshot('G1', 0, []));

    const read = sync.interactionVersion;
    server.live.send({ type: 'status', status: { phase: 'busy' } });
    expect(sync.updateInteraction(null, read)).toBe(true);
    expect(sync.store.get().interaction).toBeNull();
    expect(consumer).toBeNull();
    // A subsequent status must not resurrect the engine's previously held card.
    server.live.send({ type: 'status', status: { phase: 'idle' } });
    expect(consumer).toBeNull();
    expect(sync.updateInteraction(pending, read)).toBe(false);

    server.live.send({ type: 'interaction', interaction: pending });
    const oldRead = sync.interactionVersion;
    const next = { ...pending, id: 'B', revision: 'a:live' };
    server.live.send({ type: 'interaction', interaction: next });
    expect(sync.updateInteraction(pending, oldRead)).toBe(false);
    expect(sync.updateInteraction(null, oldRead)).toBe(false);
    expect(sync.store.get().interaction).toEqual(next);
    expect(consumer).toEqual(next);

    const beforeReset = sync.interactionVersion;
    server.live.send({ type: 'reset', generation: 'G2', reason: 'rebuilt' });
    expect(sync.updateInteraction(null, beforeReset)).toBe(false);
    expect(consumer).toEqual(next);
  });

  it('applies receipts only to the submitted revision before any newer interaction observation', async () => {
    const sync = await synced();
    const submitted = { interactionId: pending.id, revision: pending.revision };
    server.live.send({ type: 'interaction', interaction: pending });
    // A reconnect repeating this exact request is not a newer decision. Its in-flight completion
    // must still clear the card, even if both hello and interaction repeat before the POST returns.
    const terminalPost = sync.interactionVersion;
    server.live.send(hello('G1', 3, 'delta', { interaction: pending }));
    server.live.send({ type: 'interaction', interaction: { actions: pending.actions, options: pending.options, title: pending.title, kind: pending.kind, transport: pending.transport, revision: pending.revision, id: pending.id } });
    expect(sync.interactionVersion).toBe(terminalPost);
    // A completed receipt has no next card and clears the submitted one without changing phase.
    expect(sync.updateInteraction(null, terminalPost, submitted)).toBe(true);
    expect(sync.store.get()).toMatchObject({ interaction: null, status: { phase: 'idle' } });

    server.live.send({ type: 'interaction', interaction: pending });
    const firstPost = sync.interactionVersion;
    const advanced = { ...pending, revision: 'm:receipt' };
    expect(sync.updateInteraction(advanced, firstPost, submitted)).toBe(true);
    expect(sync.store.get().interaction).toEqual(advanced);

    server.live.send({ type: 'interaction', interaction: pending });
    const delayedPost = sync.interactionVersion;
    const live = { ...pending, revision: 'a:live' };
    server.live.send({ type: 'interaction', interaction: live });
    // Revisions are opaque: a delayed intermediate revision cannot overwrite the newest same-id card.
    expect(sync.updateInteraction(advanced, delayedPost, submitted)).toBe(false);
    expect(sync.updateInteraction(null, delayedPost, submitted)).toBe(false);
    // The observation fence is not a substitute for identifying the actual submitted revision.
    expect(sync.updateInteraction(null, sync.interactionVersion, submitted)).toBe(false);
    expect(sync.store.get().interaction).toEqual(live);

    const post = sync.interactionVersion;
    const next = { ...pending, id: 'B' };
    server.live.send({ type: 'interaction', interaction: next });
    expect(sync.updateInteraction(null, post, { interactionId: live.id, revision: live.revision })).toBe(false);
    expect(sync.store.get().interaction).toEqual(next);

    // Fixed-revision providers can still update the actual request content; that is not a repeat.
    const beforeContent = sync.interactionVersion;
    const changed = { ...next, options: [{ id: 'new-scope', label: 'Different permission scope', selected: false }] };
    server.live.send({ type: 'interaction', interaction: changed });
    expect(sync.updateInteraction(null, beforeContent, { interactionId: next.id, revision: next.revision })).toBe(false);

    const oldThreadPost = sync.interactionVersion;
    const sameCardNewThread = { ...sync.store.get().session!, nativeSessionId: 'replacement-thread' };
    server.live.send(hello('G1', 3, 'delta', { interaction: changed, session: sameCardNewThread }));
    expect(sync.updateInteraction(null, oldThreadPost, { interactionId: next.id, revision: next.revision })).toBe(false);
    const beforeGeneration = sync.interactionVersion;
    server.live.send(hello('G2', 0, 'snapshot', { interaction: changed, session: sameCardNewThread }));
    expect(sync.updateInteraction(null, beforeGeneration, { interactionId: next.id, revision: next.revision })).toBe(false);
    const beforeReset = sync.interactionVersion;
    server.live.send({ type: 'reset', generation: 'G3', reason: 'rebuilt' });
    expect(sync.updateInteraction(null, beforeReset, { interactionId: next.id, revision: next.revision })).toBe(false);
  });

  it('takes control state only from control frames and the hello', async () => {
    const run: Run = { id: 'r1', sessionId: 's1', commandId: 'c1', prompt: 'hi', state: 'running', createdAt: '2026-10-25T00:00:00Z', updatedAt: '2026-10-25T00:00:00Z' };
    const frames: string[] = [];
    const sync = await started({ onControl: (frame) => frames.push(frame.type) });
    server.live.open();
    server.live.send(hello('G1', 0, 'snapshot', { status: { phase: 'busy' }, runs: [run], activities: [] }));
    server.live.send(snapshot('G1', 0, []));
    expect(sync.store.get()).toMatchObject({ statusKnown: true, status: { phase: 'busy' }, runs: [run], loaded: true });
    // A transcript that says the turn ended changes none of it.
    server.live.send(rowsFrame('G1', 1, 1, [{ ...row('done', 1024, 1), kind: 'status', tone: 'muted', text: 'ended' } as TimelineRow]));
    expect(sync.store.get().status.phase).toBe('busy');
    server.live.send({ type: 'status', status: { phase: 'idle' } });
    server.live.send({ type: 'run', run: { ...run, state: 'completed' } });
    server.live.send({ type: 'metrics', metrics: { outputTokens: 5, durationMs: 1000 } as never, runId: 'r1', run: { outputTokens: 5, durationMs: 1000, steps: 1 } as never });
    server.live.send({ type: 'interaction', interaction: null });
    expect(sync.store.get()).toMatchObject({ status: { phase: 'idle' }, runs: [{ id: 'r1', state: 'completed' }] });
    expect(sync.store.get().metrics.get('r1')).toMatchObject({ outputTokens: 5 });
    expect(frames).toEqual(['hello', 'status', 'run', 'metrics', 'interaction']);
  });

  it('replaces control from hello and ignores a control frame whose revision went backwards', async () => {
    const frames: string[] = [];
    const sync = await started({ onControl: (frame) => frames.push(frame.type) });
    const control = (revision: number, runtime: SessionControlSnapshot['runtime'] = 'ready'): SessionControlSnapshot => ({
      revision, runtime, activeTurn: null, inbox: [], interaction: null, activity: { compacting: false, background: 0 },
      capabilities: { canStop: false, canSteer: false, canSendNow: false },
    });
    server.live.open();
    // No baseline yet: the first control frame is kept, and it is not a transcript delta.
    server.live.send({ type: 'control', control: control(4) });
    expect(sync.store.get().control).toMatchObject({ revision: 4, runtime: 'ready' });
    expect(keys(sync)).toEqual([]);
    // A hello is the baseline for this connection, even when its revision is older.
    server.live.send(hello('G1', 1, 'snapshot', { control: control(1), runs: [] }));
    expect(sync.store.get().control?.revision).toBe(1);
    server.live.send(snapshot('G1', 1, [row('a', 1024, 1)]));
    // Equal revision still carries a newer body. An older one does not move the snapshot.
    server.live.send({ type: 'control', control: control(1, 'failed') });
    expect(sync.store.get().control).toMatchObject({ revision: 1, runtime: 'failed' });
    server.live.send({ type: 'control', control: control(0) });
    expect(sync.store.get().control?.revision).toBe(1);
    server.live.send({ type: 'control', control: control(2) });
    expect(sync.store.get().control?.revision).toBe(2);
    // The next hello clears a snapshot it does not repeat, and live rows still apply.
    server.live.send(hello('G1', 1, 'delta'));
    expect(sync.store.get().control).toBeUndefined();
    server.live.send(rowsFrame('G1', 2, 2, [row('b', 2048, 2)]));
    expect(keys(sync)).toEqual(['a', 'b']);
    expect(sync.store.get().status.phase).toBe('idle');
    expect(frames).toEqual(['control', 'hello', 'control', 'control', 'control', 'hello']);
  });

  it('expires turn progress until the replacement stream confirms it', async () => {
    const sync = await started();
    const activeTurn = { turnId: 'turn:1', phase: 'running', canStop: true, canSteer: true } as const;
    const retrying = { kind: 'retrying', since: '2026-10-25T00:00:00Z', detail: 'idle timeout waiting for websocket' } as const;
    const first: SessionControlSnapshot = {
      revision: 7, runtime: 'ready',
      activeTurn: { ...activeTurn, progress: retrying },
      notice: retrying.detail, noticeLevel: 'warning',
      inbox: [], held: { reason: 'turn_running' }, interaction: null, activity: { compacting: false, background: 0 },
      capabilities: { canStop: true, canSteer: true, canSendNow: true },
    };
    const stream = server.live;
    stream.open();
    stream.send(hello('G1', 0, 'snapshot', {
      control: first, status: { phase: 'busy', turnProgress: { ...retrying, turnId: activeTurn.turnId }, notice: retrying.detail, noticeLevel: 'warning' },
    }));
    stream.send(snapshot('G1', 0, []));
    expect(sync.store.get().control).toEqual(first);

    stream.fail(false);
    expect(sync.store.get().connection).toBe('retrying');
    const detached = { ...first, activeTurn, notice: undefined, noticeLevel: undefined };
    expect(sync.store.get().control).toEqual(detached);
    expect(sync.store.get().status).toEqual({ phase: 'busy' });
    stream.open();
    expect(sync.store.get().connection).toBe('open');
    expect(sync.store.get().control).toEqual(detached);
    expect(sync.store.get().status).toEqual({ phase: 'busy' });

    const warning = { notice: 'Other diagnostic', noticeLevel: 'warning' } as const;
    const confirmed: SessionControlSnapshot = {
      ...first, ...warning, revision: 1,
      activeTurn: { ...activeTurn, progress: { kind: 'awaiting_turn_end', since: '2026-10-25T00:00:10Z' } },
    };
    stream.send(hello('G1', 0, 'delta', { control: confirmed, status: { phase: 'busy', ...warning } }));
    expect(sync.store.get().control).toEqual(confirmed);

    sync.retry();
    expect(sync.store.get().control).toEqual({ ...confirmed, activeTurn });
    expect(sync.store.get().status).toEqual({ phase: 'busy', ...warning });
    server.live.open();
    expect(sync.store.get().control).toEqual({ ...confirmed, activeTurn });
    server.live.send(hello('G1', 0, 'delta'));
    expect(sync.store.get().control).toBeUndefined();
  });

  it('closes the streams after the tab has been hidden a minute and resumes from what it holds', async () => {
    const visibility = new FakeVisibility();
    const sync = await synced({ visibility });
    const sub = sync.openLane('sub:t1', () => undefined);
    server.liveFor('sub:t1')!.open();
    visibility.set(true);
    await pinging(HIDDEN_CLOSE_MS - 1_000);
    expect(server.streams.every((stream) => !stream.closed)).toBe(true);
    await pinging(1_000);
    expect(server.streams.every((stream) => stream.closed)).toBe(true);
    expect(sync.store.get().connection).toBe('suspended');
    visibility.set(false);
    const main = server.liveFor('main')!;
    expect([main.query.get('generation'), main.query.get('after')]).toEqual(['G1', '3']);
    expect(server.liveFor('sub:t1')).toBeDefined();
    // Shown again before the minute was up: nothing closes.
    main.open();
    visibility.set(true);
    await pinging(30_000);
    visibility.set(false);
    await pinging(HIDDEN_CLOSE_MS);
    expect(server.liveFor('main')).toBe(main);
    sub.release();
  });

  it('subscribes to a subagent lane only while a panel holds it', async () => {
    const sync = await synced();
    const first = sync.openLane('sub:call_1', () => undefined);
    const second = sync.openLane('sub:call_1', () => undefined);
    expect(server.streams.filter((stream) => stream.query.get('lane') === 'sub:call_1')).toHaveLength(1);
    first.release();
    expect(server.liveFor('sub:call_1')).toBeDefined();
    second.release();
    expect(server.liveFor('sub:call_1')).toBeUndefined();
  });

  it('reports a server that speaks no v3 as outdated, and tries again when asked', async () => {
    server.protocol = 2;
    const sync = await started();
    await vi.advanceTimersByTimeAsync(0);
    expect(sync.store.get().connection).toBe('outdated');
    expect(server.streams.every((stream) => stream.closed)).toBe(true);
    server.protocol = 3;
    sync.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.live.closed).toBe(false);
    expect(sync.store.get().connection).toBe('connecting');
  });

  it('reports a missing v3 route as outdated', async () => {
    const sync = await started();
    server.live.open();
    server.live.send(hello('G1', 1, 'snapshot'));
    server.live.send(snapshot('G1', 1, [row('a', 1024, 1)], true));
    // No page route answers: the server's framework says 404 without an app error code.
    expect(await sync.pageUp()).toBe('none');
    expect(sync.store.get().connection).toBe('outdated');
    // A stream that gave up on an old server finds out the same way.
    server.protocol = 2;
    const other = new SessionSync({ sessionId: 's2', transport: server });
    open.push(other);
    await other.start();
    server.live.fail(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(other.store.get().connection).toBe('outdated');
  });

  it('shows a retryable error on a stream that goes on, and stops on one that is not', async () => {
    const sync = await synced();
    const stream = server.live;
    server.live.send({ type: 'error', code: 'TRANSCRIPT_READ_FAILED', message: 'unreadable', retryable: true });
    expect(stream.closed).toBe(false);
    expect(sync.store.get()).toMatchObject({ connection: 'open', error: { code: 'TRANSCRIPT_READ_FAILED' } });
    // A read can recover without producing another transcript row.
    stream.send({ type: 'status', status: { phase: 'idle', history: { state: 'loading' } } });
    expect(sync.store.get().error?.code).toBe('TRANSCRIPT_READ_FAILED');
    stream.send({ type: 'status', status: { phase: 'idle', history: { state: 'ready' } } });
    expect(sync.store.get().error).toBeUndefined();
    stream.send({ type: 'error', code: 'TRANSCRIPT_READ_FAILED', message: 'unreadable', retryable: true });
    stream.send(hello('G1', 3, 'snapshot'));
    expect(sync.store.get().error?.code).toBe('TRANSCRIPT_READ_FAILED');
    stream.send(snapshot('G1', 3, []));
    expect(sync.store.get().error).toBeUndefined();
    stream.send({ type: 'error', code: 'TRANSCRIPT_READ_FAILED', message: 'unreadable', retryable: true });
    stream.send(rowsFrame('G1', 4, 4, [row('d', 4096, 4)]));
    expect(sync.store.get().error).toBeUndefined();
    stream.send({ type: 'error', code: 'OTHER_FAILURE', message: 'unrelated', retryable: true });
    stream.send({ type: 'status', status: { phase: 'idle', history: { state: 'ready' } } });
    stream.send(rowsFrame('G1', 5, 5, [row('e', 5120, 5)]));
    expect(sync.store.get().error?.code).toBe('OTHER_FAILURE');
    // The server repeats a failure that still holds after its hello; one it does not repeat is over.
    stream.send(hello('G1', 5, 'delta'));
    expect(sync.store.get().error).toBeUndefined();
    stream.send({ type: 'error', code: 'SESSION_NOT_FOUND', message: 'gone', retryable: false });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.streams.filter((each) => !each.closed)).toHaveLength(0);
    expect(sync.store.get()).toMatchObject({ connection: 'failed', error: { code: 'SESSION_NOT_FOUND' } });
    sync.retry();
    expect(server.live.query.get('after')).toBe('5');
  });

  it('replaces a stream that went silent past two pings', async () => {
    await synced();
    const stream = server.live;
    await vi.advanceTimersByTimeAsync(30_000);
    stream.send({ type: 'ping' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(server.live).toBe(stream);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(stream.closed).toBe(true);
    expect(server.live.query.get('after')).toBe('3');
  });
});
