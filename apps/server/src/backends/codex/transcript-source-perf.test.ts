import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Journal, laneKey } from '../../journal/journal.js';
import { hasTurnEnded, JournalLaneWriter, pullLane } from '../../journal/ingest.js';
import { TranscriptIngest } from '../../sync/ingest.js';
import { CodexTranscriptSource, type CodexLiveFeed, type CodexThreadReader, type CodexTurnsRequest } from './transcript-source.js';
import type { RpcItem, RpcTurn } from './types.js';

class FakeThreads implements CodexThreadReader {
  current = 'thread-1';
  readonly threads = new Map<string, RpcTurn[]>();
  readonly feeds = new Set<CodexLiveFeed>();
  readonly requests: CodexTurnsRequest[] = [];
  onPage?: (request: CodexTurnsRequest) => Promise<void> | void;

  async turnsPage(request: CodexTurnsRequest) {
    this.requests.push(request);
    if (this.onPage) await this.onPage(request);
    await Promise.resolve();
    const turns = this.threads.get(request.threadId);
    if (!turns) return undefined;
    const full = request.itemsView === undefined || request.itemsView === 'full';
    const view = (turn: RpcTurn) => full ? structuredClone(turn) : { ...turn, items: [] };
    if (request.sortDirection === 'asc') {
      const start = request.cursor ? Number(request.cursor) : 0, end = Math.min(turns.length, start + request.limit);
      return { data: turns.slice(start, end).map(view), nextCursor: end < turns.length ? String(end) : null };
    }
    const end = request.cursor ? Number(request.cursor) : turns.length, start = Math.max(0, end - request.limit);
    return { data: turns.slice(start, end).reverse().map(view), nextCursor: start > 0 ? String(start) : null };
  }

  notify(method: string, params: Record<string, unknown>): void {
    for (const feed of this.feeds) feed.notification(method, { threadId: this.current, ...params });
  }
}

const user = (id: string, text: string): RpcItem => ({ type: 'userMessage', id, content: [{ type: 'text', text }] });
const answer = (id: string, text: string): RpcItem => ({ type: 'agentMessage', id, text, phase: 'final_answer' });
const turn = (id: string, at: number, items: RpcItem[], status = 'completed'): RpcTurn =>
  ({ id, status, startedAt: at, ...(status === 'inProgress' ? {} : { completedAt: at + 1 }), items });
const spawn = (id: string, child: string): RpcItem =>
  ({ type: 'collabAgentToolCall', id, tool: 'spawnAgent', receiverThreadIds: [child], prompt: `Work ${child}`, status: 'completed' });

function makeSource(native: FakeThreads): CodexTranscriptSource {
  return new CodexTranscriptSource({
    sessionId: 's', backend: 'codex',
    threadId: () => native.current,
    reader: async () => native,
    commandOf: () => undefined,
    runOf: () => undefined,
    observe: feed => { native.feeds.add(feed); return () => { native.feeds.delete(feed); }; },
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

describe('CodexTranscriptSource ingest isolation and lightweight refresh', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('settles endTurn immediately while preparePull is blocked reading slow subagent lanes', async () => {
    const native = new FakeThreads();
    native.threads.set('child-slow', [turn('c1', 10, [user('cu1', 'sub'), answer('ca1', 'working')], 'inProgress')]);
    native.threads.set('thread-1', [
      turn('t1', 10, [user('u1', 'first'), spawn('spawn-1', 'child-slow'), answer('a1', 'done')]),
      turn('t2', 20, [user('u2', 'running')], 'inProgress'),
    ]);
    const childStarted = deferred();
    const releaseChild = deferred();
    let gateChild = false;
    native.onPage = async req => {
      if (gateChild && req.threadId === 'child-slow') {
        childStarted.resolve();
        await releaseChild.promise;
      }
    };
    const journal = new Journal(new DatabaseSync(':memory:'));
    const source = makeSource(native);
    const ingest = new TranscriptIngest({ journal, source: () => source });
    const unfollow = ingest.follow('s');
    try {
      await ingest.read('s');
      expect(hasTurnEnded(journal, 's', 't2')).toBe(false);

      // Block the child lane read during the next background pull, then invoke Stop's endTurn.
      gateChild = true;
      ingest.wake('s');
      await childStarted.promise;

      native.threads.get('thread-1')![1] = turn('t2', 20, [user('u2', 'running')], 'interrupted');
      await ingest.endTurn('s', 't2', 'interrupted', new Date(25_000).toISOString());
      expect(hasTurnEnded(journal, 's', 't2')).toBe(true);
    } finally {
      releaseChild.resolve();
      unfollow();
      ingest.close();
    }
  });

  it('probes headers first on refresh: zero full reads when idle and single-turn fetch when one turn advances', async () => {
    const native = new FakeThreads();
    native.threads.set('thread-1', [
      turn('t1', 10, [user('u1', 'q1'), answer('a1', 'a1')]),
      turn('t2', 20, [user('u2', 'q2'), answer('a2', 'a2')]),
      turn('t3', 30, [user('u3', 'q3'), answer('a3', 'a3')]),
    ]);
    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = JournalLaneWriter.open(journal, 's');
    const source = makeSource(native);
    const signal = new AbortController().signal;
    await pullLane(source, writer, signal);

    // Unchanged settled thread: header probe only, zero full-turn fetches.
    native.requests.length = 0;
    await source.drain(writer);
    expect(native.requests).toEqual([{ threadId: 'thread-1', limit: 2, sortDirection: 'desc', itemsView: 'notLoaded' }]);

    // One new turn after durable settled boundary: fetches only limit: 1 full turn, never ROUTINE_TURNS (3).
    native.threads.get('thread-1')!.push(turn('t4', 40, [user('u4', 'q4'), answer('a4', 'a4')]));
    native.requests.length = 0;
    await source.drain(writer);
    expect(native.requests).toEqual([
      { threadId: 'thread-1', limit: 2, sortDirection: 'desc', itemsView: 'notLoaded' },
      { threadId: 'thread-1', limit: 1, sortDirection: 'desc' },
    ]);
    expect(hasTurnEnded(journal, 's', 't4')).toBe(true);
  });

  it('uses header-only backstop probes while live feed holds and refreshes when a TUI turn or missed end appears', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const native = new FakeThreads();
    native.threads.set('thread-1', [
      turn('t1', 10, [user('u1', 'q1'), answer('a1', 'a1')]),
      turn('t2', 20, [user('u2', 'q2')], 'inProgress'),
    ]);
    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = JournalLaneWriter.open(journal, 's');
    const source = makeSource(native);
    const signal = new AbortController().signal;
    let wakes = 0;
    const unwatch = source.watch(writer, () => { wakes += 1; });
    try {
      await source.pullMainTail(writer, signal);
      native.requests.length = 0;

      // Backstop fires while t2 is still running via live feed: header probe only, zero full fetches.
      vi.advanceTimersByTime(10_000);
      expect(wakes).toBeGreaterThan(0);
      await source.pullMainTail(writer, signal);
      expect(native.requests).toEqual([{ threadId: 'thread-1', limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' }]);

      // If a turn finishes without a live notification (e.g. missed event), backstop detects header drift and refreshes.
      native.threads.get('thread-1')![1] = turn('t2', 20, [user('u2', 'q2'), answer('a2', 'settled')], 'completed');
      native.requests.length = 0;
      vi.advanceTimersByTime(10_000);
      await source.pullMainTail(writer, signal);
      expect(native.requests.some(r => r.itemsView === undefined || r.itemsView === 'full')).toBe(true);
      expect(hasTurnEnded(journal, 's', 't2')).toBe(true);
    } finally {
      unwatch();
    }
  });

  it('caps idle finished subagent probes per preparePull and avoids full-turn reads when unchanged', async () => {
    const native = new FakeThreads();
    const spawns: RpcItem[] = [];
    for (let i = 0; i < 12; i += 1) {
      const childId = `child-${i}`;
      spawns.push(spawn(`spawn-${i}`, childId));
      native.threads.set(childId, [turn(`c-${i}`, 10, [user(`cu-${i}`, 'q'), answer(`ca-${i}`, 'done')])]);
    }
    native.threads.set('thread-1', [turn('t1', 10, [user('u1', 'root'), ...spawns, answer('a1', 'all done')])]);
    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = JournalLaneWriter.open(journal, 's');
    const source = makeSource(native);
    const signal = new AbortController().signal;
    await pullLane(source, writer, signal);
    expect(journal.peek(laneKey('s', 'sub:spawn-11'))).toBeDefined();

    // Advance past CHILD_IDLE_MS (30s): one preparePull probes at most 4 finished children, header-only.
    const future = Date.now() + 35_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(future);
    try {
      native.requests.length = 0;
      await source.preparePull(writer, signal);
      const childRequests = native.requests.filter(r => r.threadId.startsWith('child-'));
      expect(childRequests).toHaveLength(4);
      expect(childRequests.every(r => r.itemsView === 'notLoaded')).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
