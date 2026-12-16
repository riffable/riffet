/**
 * Shared fakes and pure frame/build helpers for the split sync suites.
 * Per-file mutable lifecycle state (`server`/`open`/`pinging`/`started`/`synced`)
 * stays in each test file so the three suites own independent timers and servers.
 */
import type { SyncFrame, TimelineRow } from '@contracts';
import type { CacheBackend, CachedLane } from '../../apps/web/src/sync/cache.js';
import type { SessionSync, Visibility } from '../../apps/web/src/sync/session.js';
import type { StreamListener, SyncTransport } from '../../apps/web/src/sync/protocol.js';

/** One SSE stream the fake server holds open. */
export class FakeStream {
  closed = false;
  constructor(readonly url: string, private readonly listener: StreamListener) {}
  get query(): URLSearchParams { return new URL(this.url, 'http://local').searchParams; }
  open(): void { this.listener.open(); }
  send(frame: SyncFrame | { type: 'ping' }): void {
    if (this.closed) throw new Error(`frame on a closed stream: ${frame.type}`);
    const { type, ...body } = frame;
    this.listener.frame(type, JSON.stringify(body), undefined);
  }
  fail(closed = true): void { this.listener.error(closed); }
  close(): void { this.closed = true; }
}

/** The server side of the protocol: streams it was asked for, and answers for every JSON read. */
export class FakeServer implements SyncTransport {
  streams: FakeStream[] = [];
  reads: string[] = [];
  protocol = 3;
  pages: Array<{ match: (path: string) => boolean; answer: () => unknown }> = [];
  stream(url: string, listener: StreamListener): FakeStream {
    const stream = new FakeStream(url, listener);
    this.streams.push(stream);
    return stream;
  }
  async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    this.reads.push(path);
    if (path === '/health') return { ok: true, protocol: { version: this.protocol, features: [] } } as T;
    const route = this.pages.find((entry) => entry.match(path));
    if (!route) throw Object.assign(new Error('Not Found'), { status: 404 });
    const value = await route.answer();
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    return value as T;
  }
  /** Answers the next read whose path contains [part]; the answer may be held back with [gate]. */
  answer(part: string, value: unknown, gate?: Promise<void>): void {
    const route = { match: (path: string) => path.includes(part), answer: async () => { await gate; this.pages.splice(this.pages.indexOf(route), 1); return value; } };
    this.pages.push(route);
  }
  get live(): FakeStream { return this.streams.filter((stream) => !stream.closed).at(-1)!; }
  liveFor(lane: string): FakeStream | undefined { return this.streams.find((stream) => !stream.closed && stream.query.get('lane') === lane); }
}

export const row = (key: string, pos: number, seq: number, text = key): TimelineRow => ({
  key, pos, turn: 'turn:1', seq, rev: 1, kind: 'assistant', text,
  event: { type: 'agent_message_chunk', data: { sessionUpdate: 'agent_message_chunk', content: { type: 'text' } }, createdAt: '2026-10-25T00:00:00Z', lastAt: '2026-10-25T00:00:00Z', sourceIds: [key] },
});
export const hello = (generation: string, headSeq: number, mode: 'delta' | 'snapshot', extra: Partial<Extract<SyncFrame, { type: 'hello' }>> = {}): SyncFrame => ({
  type: 'hello', protocol: 3, lane: 'main', generation, headSeq, mode,
  session: { id: 's1', projectId: 'p', kind: 'native', title: 't', tags: [], state: 'running', mode: 'default', createdAt: '', updatedAt: '' },
  status: { phase: 'idle' }, interaction: null, runs: [], activities: [], outline: { turnCount: 0, turns: [] }, ...extra,
});
export const snapshot = (generation: string, asOfSeq: number, rows: TimelineRow[], hasBefore = false, part = 0, final = true): SyncFrame => ({ type: 'snapshot', generation, asOfSeq, part, final, rows, hasBefore });
export const rowsFrame = (generation: string, from: number, to: number, upserts: TimelineRow[], deletes?: string[]): SyncFrame => ({ type: 'rows', generation, from, to, upserts, ...(deletes ? { deletes } : {}) });
export const keys = (sync: SessionSync) => sync.rows().map((item) => item.key);

export function memoryBackend(): CacheBackend & { records: Map<string, CachedLane> } {
  const records = new Map<string, CachedLane>();
  return {
    records,
    get: async (id) => records.get(id),
    put: async (record, limit) => {
      records.set(record.sessionId, structuredClone(record));
      const excess = records.size - limit;
      if (excess <= 0) return;
      const oldest = [...records.values()].sort((a, b) => a.savedAt - b.savedAt).slice(0, excess);
      for (const { sessionId } of oldest) records.delete(sessionId);
    },
    delete: async (id) => { records.delete(id); },
    clear: async () => { records.clear(); },
  };
}

export class FakeVisibility implements Visibility {
  isHidden = false;
  private listeners = new Set<() => void>();
  hidden = () => this.isHidden;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  set(hidden: boolean): void { this.isHidden = hidden; for (const listener of this.listeners) listener(); }
}
