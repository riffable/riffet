import type { NativeContext, TimelineRow } from '@contracts';
import type { LaneHeld } from './lane';

/*
 * The main lane of recently opened conversations, kept across reloads (docs/SYNC-V3.md, 预算: the
 * window itself, at most 8 sessions, least recently used out). A cold start paints the copy and its
 * stream resumes from its generation and seq, so reopening a conversation costs only the delta.
 */

/** docs/SYNC-V3.md 预算, 客户端缓存. */
export const CACHE_SESSIONS = 8;
/** Maximum deleted conversation ids remembered per tab; oldest go first. */
export const CACHE_DELETED_LIMIT = 512;

export interface CachedLane extends LaneHeld { sessionId: string; savedAt: number; rows: TimelineRow[] }

/** Where the copies live; `idbBackend` in the browser. Writes apply in call order. */
export interface CacheBackend {
  get(sessionId: string): Promise<CachedLane | undefined>;
  /** Writes a copy and prunes the least recently saved copies in the same transaction. */
  put(record: CachedLane, limit: number): Promise<void>;
  delete(sessionId: string): Promise<void>;
  clear(): Promise<void>;
}

const valid = (record: unknown): record is CachedLane => {
  const value = record as Partial<CachedLane> | undefined;
  return typeof value?.generation === 'string' && typeof value.seq === 'number' && Array.isArray(value.rows) && typeof value.hasBefore === 'boolean';
};
const held = ({ generation, seq, rows, hasBefore }: CachedLane): LaneHeld => ({ generation, seq, rows, hasBefore });

/**
 * The copies, with this tab's own in memory in front of the backend: switching back to a
 * conversation paints at once, a reloaded page waits one IndexedDB read.
 */
export class SyncCache {
  /** Bumped by `clear` (signing out): a view still open from before may not write its copy back. */
  epoch = 0;
  private memory = new Map<string, CachedLane>();
  /** One read per session. Dropping its entry invalidates the result, even after its tombstone ages out. */
  private readonly loading = new Map<string, Promise<LaneHeld | undefined>>();
  /** The context usage each recent conversation last reported, in this tab only: switching back shows it before the hello. */
  private contexts = new Map<string, NativeContext | undefined>();
  /** Recently deleted conversations: no new read or write for them. */
  private readonly deleted = new Set<string>();
  private readonly forgetListeners = new Set<(sessionId: string) => void>();
  private readonly clearListeners = new Set<() => void>();
  private lastSavedAt = 0;

  constructor(
    private readonly backend?: CacheBackend,
    private readonly limit = CACHE_SESSIONS,
    private readonly deletedLimit = CACHE_DELETED_LIMIT,
  ) {}

  onForget(listener: (sessionId: string) => void): () => void {
    this.forgetListeners.add(listener);
    return () => { this.forgetListeners.delete(listener); };
  }

  onClear(listener: () => void): () => void {
    this.clearListeners.add(listener);
    return () => { this.clearListeners.delete(listener); };
  }

  /** This tab's copy, without waiting. */
  peek(sessionId: string): LaneHeld | undefined {
    const record = this.memory.get(sessionId);
    return record && !this.deleted.has(sessionId) ? held(record) : undefined;
  }

  peekContext(sessionId: string): NativeContext | undefined {
    return this.deleted.has(sessionId) ? undefined : this.contexts.get(sessionId);
  }

  rememberContext(sessionId: string, context: NativeContext | undefined, epoch = this.epoch): void {
    if (epoch !== this.epoch || this.deleted.has(sessionId)) return;
    this.contexts.delete(sessionId);
    this.contexts.set(sessionId, context);
    for (const key of this.contexts.keys()) {
      if (this.contexts.size <= this.limit) break;
      this.contexts.delete(key);
    }
  }

  async load(sessionId: string): Promise<LaneHeld | undefined> {
    if (this.deleted.has(sessionId)) return undefined;
    const memory = this.memory.get(sessionId);
    if (memory) return held(memory);
    if (!this.backend) return undefined;
    const pending = this.loading.get(sessionId);
    if (pending) return pending;
    const request = this.backend.get(sessionId).catch(() => undefined).then((record) => {
      if (this.loading.get(sessionId) !== request) return undefined;
      this.loading.delete(sessionId);
      const current = this.memory.get(sessionId);
      if (current) return held(current);
      if (!valid(record)) return undefined;
      this.remember(record);
      return held(record);
    });
    this.loading.set(sessionId, request);
    for (const key of this.loading.keys()) {
      if (this.loading.size <= this.limit) break;
      this.loading.delete(key);
    }
    return request;
  }

  async save(sessionId: string, lane: LaneHeld, epoch = this.epoch): Promise<void> {
    if (epoch !== this.epoch || this.deleted.has(sessionId)) return;
    // Save times order the copies; two in the same millisecond must still have an order.
    const savedAt = this.lastSavedAt = Math.max(Date.now(), this.lastSavedAt + 1);
    const record: CachedLane = { sessionId, savedAt, generation: lane.generation, seq: lane.seq, hasBefore: lane.hasBefore, rows: lane.rows.slice() };
    this.remember(record);
    await this.backend?.put(record, this.limit).catch(() => undefined);
  }

  /** The lane was rebuilt on the server: its copy can only mislead. */
  async drop(sessionId: string): Promise<void> {
    this.loading.delete(sessionId);
    this.memory.delete(sessionId);
    await this.backend?.delete(sessionId).catch(() => undefined);
  }

  /** The conversation was deleted on the server: drop its copy and remember the deletion. */
  async forget(sessionId: string): Promise<void> {
    this.deleted.delete(sessionId);
    this.deleted.add(sessionId);
    while (this.deleted.size > this.deletedLimit) {
      const oldest = this.deleted.values().next().value;
      if (oldest === undefined) break;
      this.deleted.delete(oldest);
    }
    this.contexts.delete(sessionId);
    for (const listener of [...this.forgetListeners]) listener(sessionId);
    await this.drop(sessionId);
  }

  /** Frees this tab's copies; the stored ones stay and a later `load` reads them again. */
  trimMemory(): void { this.loading.clear(); this.memory.clear(); this.contexts.clear(); }

  get memorySize(): number { return this.memory.size; }

  async clear(): Promise<void> {
    this.epoch += 1;
    this.trimMemory();
    this.deleted.clear();
    for (const listener of [...this.clearListeners]) listener();
    await this.backend?.clear().catch(() => undefined);
  }

  private remember(record: CachedLane): void {
    this.memory.delete(record.sessionId);
    this.memory.set(record.sessionId, record);
    for (const key of this.memory.keys()) {
      if (this.memory.size <= this.limit) break;
      this.memory.delete(key);
    }
  }
}

const DB_NAME = 'riffet-sync';
const DB_VERSION = 2;
const STORE = 'lanes';

/** The IndexedDB backend: one record per session, indexed by save time for the LRU cut. */
export function idbBackend(factory: IDBFactory = indexedDB): CacheBackend {
  let opening: Promise<IDBDatabase | undefined> | undefined;
  const open = () => opening ??= new Promise<IDBDatabase | undefined>((resolve) => {
    try {
      const request = factory.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = ({ oldVersion }) => {
        if (oldVersion === 0) {
          request.result.createObjectStore(STORE, { keyPath: 'sessionId' }).createIndex('savedAt', 'savedAt');
        } else if (oldVersion === 1) {
          // Old copies could contain expanded or oversized rows; rebuild them from the server.
          request.transaction!.objectStore(STORE).clear();
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); opening = undefined; };
        // A blocked upgrade already let callers fall back to the server. Reuse the DB once it opens.
        opening = Promise.resolve(db);
        resolve(db);
      };
      request.onerror = () => resolve(undefined);
      request.onblocked = () => resolve(undefined);
    } catch { resolve(undefined); }
  });
  /** Runs one request; storage that is missing, full or closing reads as nothing. */
  const run = async <T>(mode: IDBTransactionMode, make: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> => {
    const db = await open();
    if (!db) return undefined;
    return await new Promise<T | undefined>((resolve) => {
      try {
        const request = make(db.transaction(STORE, mode).objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(undefined);
      } catch { resolve(undefined); }
    });
  };
  return {
    get: async (sessionId) => await run('readonly', (store) => store.get(sessionId)) as CachedLane | undefined,
    put: async (record, limit) => {
      const db = await open();
      if (!db) return;
      await new Promise<void>((resolve) => {
        try {
          const transaction = db.transaction(STORE, 'readwrite');
          transaction.oncomplete = transaction.onabort = () => resolve();
          const store = transaction.objectStore(STORE);
          store.put(record);
          const count = store.count();
          count.onsuccess = () => {
            let excess = count.result - limit;
            if (excess <= 0) return;
            const oldest = store.index('savedAt').openKeyCursor();
            oldest.onsuccess = () => {
              const cursor = oldest.result;
              if (!cursor) return;
              store.delete(cursor.primaryKey);
              if (--excess > 0) cursor.continue();
            };
          };
        } catch { resolve(); }
      });
    },
    delete: async (sessionId) => { await run('readwrite', (store) => store.delete(sessionId)); },
    clear: async () => { await run('readwrite', (store) => store.clear()); },
  };
}
