import { STORAGE_BUDGET, type NativeWorkbenchEvent, type Run, type WorkbenchEvent } from '../../../../packages/contracts/src/index.js';
import { buildTimeline } from '../../../../packages/timeline/src/buildTimeline.js';
import { projectEvents } from '../../../../packages/timeline/src/projectEvents.js';
import { rowContent, type RowContent } from '../../../../packages/timeline/src/rows.js';
import { blobSha256 } from '../journal/blob-store.js';
import { servingKey } from '../journal/ingest.js';
import { META_PREFIX, TOMBSTONE_KIND, type Journal, type SessionBlobResult } from '../journal/journal.js';
import { materializeRowImages } from './budget.js';
import { timelineRuns, type FoldChat } from './fold.js';
import type { TimelineTables } from './tables.js';

export interface TruncatedRowExpanderDeps {
  journal: Journal;
  tables: TimelineTables;
  listRuns: (sessionId: string) => Run[];
  nativeChat?: (sessionId: string) => FoldChat | undefined;
  maxEntries?: number;
  maxBytes?: number;
}

/**
 * Reconstructs the full JSON of a truncated timeline row directly from the journal on demand,
 * eliminating duplicate full-row copies in the `blobs` table. Backed by a bounded LRU cache.
 */
export class TruncatedRowExpander {
  private readonly cache = new Map<string, Buffer>();
  private cacheBytes = 0;

  constructor(private readonly deps: TruncatedRowExpanderDeps) {}

  get size(): number { return this.cache.size; }
  get bytes(): number { return this.cacheBytes; }
  get limitBytes(): number { return this.deps.maxBytes ?? STORAGE_BUDGET.expandedRowCacheBytes; }

  expand(sessionId: string, hash: string): SessionBlobResult | undefined {
    const cacheKey = `${sessionId}\n${hash}`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, cached);
      return { size: cached.length, type: 'application/json', bytes: () => cached };
    }
    const stored = this.deps.tables.truncatedRowByHash(sessionId, hash);
    if (!stored) return undefined;
    let preview: RowContent;
    try { preview = JSON.parse(stored.payload) as RowContent; } catch { return undefined; }
    const sourceIds = preview.event?.sourceIds;
    if (!Array.isArray(sourceIds) || !sourceIds.length) return undefined;
    const { key: journalKey } = servingKey(this.deps.journal, sessionId, stored.lane);
    const seen = new Set<string>();
    const events: WorkbenchEvent[] = [];
    for (const nativeId of sourceIds) {
      if (typeof nativeId !== 'string' || !nativeId || seen.has(nativeId)) continue;
      seen.add(nativeId);
      const entity = this.deps.journal.entity(journalKey, nativeId);
      // Allow live draft entities (streaming long answers) while skipping tombstones and meta markers.
      if (!entity || entity.kind === TOMBSTONE_KIND || entity.kind.startsWith(META_PREFIX)) continue;
      const payload = entity.payload as Omit<NativeWorkbenchEvent, 'sequence' | 'sessionId'> | undefined;
      if (!payload || typeof payload.type !== 'string' || !payload.data || typeof payload.data !== 'object') continue;
      events.push({ ...payload, sessionId, sequence: entity.identity } as WorkbenchEvent);
    }
    if (!events.length) return undefined;
    events.sort((a, b) => a.sequence - b.sequence);
    const runs = stored.lane === 'main' && preview.kind === 'user' ? timelineRuns(this.deps.listRuns(sessionId)) : [];
    const chat = stored.lane === 'main' ? this.deps.nativeChat?.(sessionId) : undefined;
    const items = buildTimeline(projectEvents(events), runs, undefined, undefined, chat?.nativeSessionId, undefined, chat?.previousNativeSessionIds);
    const matched = items.find(item => item.key === stored.key) ?? (items.length === 1 && items[0]!.kind === preview.kind ? items[0] : undefined);
    if (!matched) return undefined;
    const rebuilt = { ...rowContent(matched, { pos: stored.pos, turn: stored.turn }), key: stored.key } as RowContent;
    if (rebuilt.kind === 'tool' && preview.kind === 'tool') {
      if (preview.subagent) rebuilt.subagent = preview.subagent;
      if (preview.activity) rebuilt.activity = preview.activity;
    }
    const materialized = materializeRowImages(rebuilt, sessionId, (_sid, bytes) => blobSha256(bytes));
    const buf = Buffer.from(JSON.stringify(materialized));
    this.put(cacheKey, buf);
    return { size: buf.length, type: 'application/json', bytes: () => buf };
  }

  private put(cacheKey: string, bytes: Buffer): void {
    const maxEntries = this.deps.maxEntries ?? STORAGE_BUDGET.expandedRowCacheEntries;
    const maxBytes = this.limitBytes;
    const existing = this.cache.get(cacheKey);
    if (existing) {
      this.cacheBytes -= existing.length;
      this.cache.delete(cacheKey);
    }
    if (bytes.length > maxBytes) return;
    this.cache.set(cacheKey, bytes);
    this.cacheBytes += bytes.length;
    while (this.cache.size > maxEntries || this.cacheBytes > maxBytes) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.cache.get(oldest)!;
      this.cache.delete(oldest);
      this.cacheBytes -= evicted.length;
    }
  }

  clearFor(sessionId?: string): void {
    if (!sessionId) {
      this.cache.clear();
      this.cacheBytes = 0;
      return;
    }
    const prefix = `${sessionId}\n`;
    for (const [key, bytes] of [...this.cache]) {
      if (!key.startsWith(prefix)) continue;
      this.cache.delete(key);
      this.cacheBytes -= bytes.length;
    }
  }
}
