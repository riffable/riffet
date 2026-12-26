import { SESSION_RUNTIME_POOL } from '@contracts';
import type { SyncCache } from './cache';
import type { SyncTransport } from './protocol';
import { SessionSync, type Visibility } from './session';

/** A consumer lease on a pooled `SessionSync` runtime. Call `release()` on unmount or session switch. */
export interface PooledSessionHandle {
  readonly sync: SessionSync;
  /** True when the pool already held a loaded window for this session before this acquire. */
  readonly warm: boolean;
  release(): void;
}

export interface SessionRuntimePoolOptions {
  transport: SyncTransport;
  cache?: SyncCache;
  visibility?: Visibility;
  maxEntries?: number;
  maxLiveStreams?: number;
  idleSuspendMs?: number;
  maxBytes?: number;
}

interface PoolEntry {
  readonly sessionId: string;
  readonly sync: SessionSync;
  readonly unsubscribe: () => void;
  refCount: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * In-memory LRU pool of warm `SessionSync` runtimes (docs/SYNC-V3.md).
 *
 * Keeps recently visited sessions with their full in-memory window across fast switches:
 * - Within `idleSuspendMs`, an inactive session keeps its SSE stream open (subject to `maxLiveStreams`
 *   so HTTP/1.1 connection slots are never starved).
 * - Past `idleSuspendMs` (or when another session needs a live slot), the stream suspends while the
 *   full window and sync cursor stay in memory, resuming via delta on re-acquire.
 * - Past `maxEntries` or `maxBytes`, the least recently used inactive runtimes are closed and evicted.
 */
export class SessionRuntimePool {
  private readonly entries = new Map<string, PoolEntry>();
  private readonly maxEntries: number;
  private readonly maxLiveStreams: number;
  private readonly idleSuspendMs: number;
  private readonly maxBytes: number;

  constructor(private readonly options: SessionRuntimePoolOptions) {
    this.maxEntries = Math.max(1, options.maxEntries ?? SESSION_RUNTIME_POOL.maxEntries);
    this.maxLiveStreams = Math.max(1, options.maxLiveStreams ?? SESSION_RUNTIME_POOL.maxLiveStreams);
    this.idleSuspendMs = Math.max(0, options.idleSuspendMs ?? SESSION_RUNTIME_POOL.idleSuspendMs);
    this.maxBytes = Math.max(0, options.maxBytes ?? SESSION_RUNTIME_POOL.maxBytes);
  }

  get size(): number {
    return this.entries.size;
  }

  get liveStreamCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.sync.isLive) count += 1;
    }
    return count;
  }

  get totalBytes(): number {
    let bytes = 0;
    for (const entry of this.entries.values()) {
      bytes += entry.sync.windowBytes;
    }
    return bytes;
  }

  acquire(sessionId: string): PooledSessionHandle {
    let entry = this.entries.get(sessionId);
    if (entry && entry.sync.main.connection === 'closed') {
      this.drop(sessionId);
      entry = undefined;
    }

    let warm: boolean;
    if (entry) {
      this.touch(entry);
      this.clearIdleTimer(entry);
      entry.refCount += 1;
      warm = entry.sync.store.get().loaded;
      if (!entry.sync.isLive) this.enforceLiveStreamCap(1);
      entry.sync.resume();
      this.enforceLiveStreamCap();
    } else {
      const sync = new SessionSync({
        sessionId,
        transport: this.options.transport,
        cache: this.options.cache,
        visibility: this.options.visibility,
      });
      let bytes = sync.windowBytes;
      const unsubscribe = sync.store.subscribe(() => {
        const previousBytes = bytes;
        bytes = sync.windowBytes;
        if (bytes <= previousBytes || this.totalBytes <= this.maxBytes) return;
        // A growing idle runtime can itself be evicted. Let its frame handler finish first.
        queueMicrotask(() => {
          if (this.entries.get(sessionId)?.sync === sync) this.enforceCapacity();
        });
      });
      entry = { sessionId, sync, unsubscribe, refCount: 1, idleTimer: undefined };
      this.entries.set(sessionId, entry);
      warm = false;
      this.enforceLiveStreamCap();
      void sync.start();
      this.enforceCapacity();
    }

    const held = entry;
    let released = false;
    return {
      sync: held.sync,
      warm,
      release: () => {
        if (released) return;
        released = true;
        if (held.refCount > 0) held.refCount -= 1;
        if (this.entries.get(sessionId) !== held) return;
        if (held.refCount === 0) {
          this.touch(held);
          if (held.sync.isLive) {
            this.clearIdleTimer(held);
            held.idleTimer = setTimeout(() => {
              held.idleTimer = undefined;
              if (this.entries.get(sessionId) === held && held.refCount === 0) {
                held.sync.suspend();
              }
            }, this.idleSuspendMs);
          }
          this.enforceLiveStreamCap();
          this.enforceCapacity();
        }
      },
    };
  }

  /** Closes and removes one session immediately (e.g. after server deletion). */
  drop(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    this.clearIdleTimer(entry);
    this.entries.delete(sessionId);
    entry.unsubscribe();
    entry.sync.close();
  }

  /** Closes and removes every inactive runtime while leaving mounted active sessions untouched. */
  trimInactive(): void {
    for (const [sessionId, entry] of [...this.entries]) {
      if (entry.refCount > 0) continue;
      this.drop(sessionId);
    }
  }

  /** Closes and removes every runtime in the pool (e.g. on sign-out). */
  clear(): void {
    for (const sessionId of this.entries.keys()) this.drop(sessionId);
  }

  private touch(entry: PoolEntry): void {
    this.entries.delete(entry.sessionId);
    this.entries.set(entry.sessionId, entry);
  }

  private clearIdleTimer(entry: PoolEntry): void {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  }

  private enforceLiveStreamCap(reserve = 0): void {
    let live = this.liveStreamCount + reserve;
    if (live <= this.maxLiveStreams) return;
    for (const entry of this.entries.values()) {
      if (live <= this.maxLiveStreams) break;
      if (entry.refCount > 0 || !entry.sync.isLive) continue;
      this.clearIdleTimer(entry);
      entry.sync.suspend();
      live -= 1;
    }
  }

  private enforceCapacity(): void {
    let bytes = this.totalBytes;
    if (this.entries.size <= this.maxEntries && bytes <= this.maxBytes) return;
    for (const [sessionId, entry] of [...this.entries]) {
      if (this.entries.size <= this.maxEntries && bytes <= this.maxBytes) break;
      if (entry.refCount > 0) continue;
      bytes -= entry.sync.windowBytes;
      this.drop(sessionId);
    }
  }
}
