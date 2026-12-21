import { isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { canonicalPathSync, isWithinPath } from '@riffet/plugin-api/kit';
import { CHANGES_BUDGET, OUTPUT_BUDGET, SERVER_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { FileChange, FileChangeStatus, OutputAccuracy, SessionOutputDiff, SessionOutputDiffSegment, SessionOutputsSummary, SyncLane } from '../../../../packages/contracts/src/sync.js';
import { bufferLineDelta, textLineDelta, toolFileChanges } from '../../../../packages/timeline/src/lineDiff.js';
import type { RowContent } from '../../../../packages/timeline/src/rows.js';

/*
 * Server-side session output aggregation & net-diff reconstruction (docs/SESSION-OUTPUTS.md).
 *
 * Extracted from full, pre-`fitRow` tool rows so row truncation (16 KiB diff / 64 KiB row) and
 * client pagination windows (300 rows) never distort or drop outputs. When per-file CAS snapshots
 * are present, consecutive edits chain by `(preHash, postHash)` into exact net deltas and detect
 * intervening external writes without counting them as agent output.
 */

export interface StoredRowOutput {
  path: string;
  added: number;
  removed: number;
  created: boolean;
  status: FileChangeStatus;
  binary?: boolean;
  accuracy: OutputAccuracy;
  preHash?: string | null;
  postHash?: string | null;
  observed?: boolean;
  lane?: SyncLane;
  startedAt?: string;
  updatedAt?: string;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
// perf-rules: allow bounded to MAX_ROOT_CACHE (64) entries with FIFO eviction
const realRootCache = new Map<string, string>();
const MAX_ROOT_CACHE = 64;

function resolvedRoot(root: string): string {
  const cached = realRootCache.get(root);
  if (cached !== undefined) return cached;
  const real = canonicalPathSync(root);
  realRootCache.set(root, real);
  while (realRootCache.size > MAX_ROOT_CACHE) {
    const oldest = realRootCache.keys().next().value as string | undefined;
    if (!oldest) break;
    realRootCache.delete(oldest);
  }
  return real;
}

function stripLeadingDotSlash(value: string): string {
  let next = value;
  while (next.startsWith('./')) next = next.slice(2);
  return next;
}

/** Normalizes a raw tool/observer path against the session's project root, deduplicating aliases and relative spellings. */
export function normalizeOutputPath(rawPath: string, root?: string): { path: string; outsideProject: boolean } {
  const cleaned = rawPath.replace(/\\/g, '/').trim();
  if (!cleaned) return { path: '', outsideProject: false };
  const isAbs = cleaned.startsWith('/') || /^[A-Za-z]:\//.test(cleaned);
  if (!root) {
    const norm = posix.normalize(cleaned);
    return { path: isAbs ? norm : stripLeadingDotSlash(norm), outsideProject: false };
  }

  const base = resolve(root).replace(/\\/g, '/').replace(/\/+$/, '');
  const realBase = resolvedRoot(root).replace(/\\/g, '/').replace(/\/+$/, '');
  const candidates = new Set<string>([base, realBase]);
  for (const item of [...candidates]) {
    if (item.startsWith('/private/')) candidates.add(item.slice('/private'.length));
    else if (item.startsWith('/')) candidates.add(`/private${item}`);
  }

  if (!isAbs) {
    const rel = posix.normalize(cleaned);
    if (rel === '..' || rel.startsWith('../')) {
      const abs = resolve(base, cleaned).replace(/\\/g, '/');
      return { path: abs, outsideProject: true };
    }
    return { path: stripLeadingDotSlash(rel), outsideProject: false };
  }

  const normAbs = posix.normalize(cleaned);
  const absVariants = [normAbs];
  if (normAbs.startsWith('/private/')) absVariants.push(normAbs.slice('/private'.length));
  else if (normAbs.startsWith('/')) absVariants.push(`/private${normAbs}`);

  for (const candidateRoot of [...candidates].sort((a, b) => b.length - a.length)) {
    const prefix = `${candidateRoot}/`;
    for (const variant of absVariants) {
      if (variant.startsWith(prefix)) {
        const rel = stripLeadingDotSlash(posix.normalize(variant.slice(prefix.length)));
        if (rel && rel !== '.' && !rel.startsWith('../')) return { path: rel, outsideProject: false };
      }
    }
  }

  // Fallback for symlinks inside the project tree and symlink-aliased deleted/uncreated paths.
  if (isAbsolute(rawPath)) {
    const realRoot = resolvedRoot(root);
    const realTarget = canonicalPathSync(rawPath);
    if (isWithinPath(realRoot, realTarget)) {
      const rel = relative(realRoot, realTarget).split(sep).join('/');
      if (rel && rel !== '.') {
        return { path: stripLeadingDotSlash(posix.normalize(rel)), outsideProject: false };
      }
    }
  }

  return { path: normAbs, outsideProject: true };
}

/**
 * Extracts file change records from one full, pre-`fitRow` timeline row.
 * Only direct changes on the tool row are extracted here; child lane rows are stored under their
 * own lanes so multi-level nested subagents aggregate cleanly without double-counting.
 */
export function extractDirectRowOutputs(row: RowContent): StoredRowOutput[] {
  if (row.kind !== 'tool') return [];
  const changes = toolFileChanges(row.event.data);
  if (!changes.length) return [];
  const updatedAt = row.event.lastAt || row.event.createdAt;
  return changes.map(change => ({
    path: change.path,
    added: change.added,
    removed: change.removed,
    created: change.created,
    status: change.status,
    ...(change.binary ? { binary: true } : {}),
    accuracy: change.accuracy ?? 'estimated',
    ...(change.preHash !== undefined ? { preHash: change.preHash } : {}),
    ...(change.postHash !== undefined ? { postHash: change.postHash } : {}),
    ...(change.observed ? { observed: true } : {}),
    ...(row.event.createdAt ? { startedAt: row.event.createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  }));
}

/** Converts a cold-evicted subagent summary's `FileChange` entries into `StoredRowOutput` records. */
export function summaryChangesToOutputs(changes: readonly FileChange[]): StoredRowOutput[] {
  return changes.map(change => ({
    path: change.path,
    added: change.added,
    removed: change.removed,
    created: change.created,
    status: change.status ?? (change.created ? 'created' : 'modified'),
    ...(change.binary ? { binary: true } : {}),
    accuracy: 'estimated',
    ...(change.observed ? { observed: true } : {}),
    ...(change.updatedAt ? { updatedAt: change.updatedAt } : {}),
  }));
}

/** Bounded LRU cache for `(preHash, postHash) -> { added, removed }` net line deltas. */
export class OutputDiffCache {
  private readonly entries = new Map<string, ReturnType<typeof textLineDelta>>();

  constructor(private readonly maxEntries: number = OUTPUT_BUDGET.diffCacheEntries) {}

  get(key: string): ReturnType<typeof textLineDelta> | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit;
  }

  set(key: string, value: ReturnType<typeof textLineDelta>): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (!oldest) break;
      this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

interface SnapshotSegment {
  preHash: string | null;
  postHash: string | null;
  binary: boolean;
  fallbackAdded: number;
  fallbackRemoved: number;
  observed: boolean;
  lane?: SyncLane;
  endedAt?: string;
  edits: number;
}

interface PathBucket {
  path: string;
  outsideProject: boolean;
  segments: SnapshotSegment[];
  hasEstimated: boolean;
  estimatedAdded: number;
  estimatedRemoved: number;
  estimatedFirstStatus?: FileChangeStatus;
  estimatedLastStatus?: FileChangeStatus;
  estimatedBinary: boolean;
  estimatedGap: boolean;
  observed: boolean;
  updatedAt?: string;
}

export interface OutputAggregateOptions {
  root?: string;
  readBlob?: (hash: string) => Buffer | undefined;
  diffCache?: OutputDiffCache;
  maxOutputs?: number;
}

export type OutputLineDelta = (before: Buffer, after: Buffer) => Promise<{ added: number; removed: number }>;

function buildBuckets(records: readonly StoredRowOutput[], root?: string): Map<string, PathBucket> {
  const byPath = new Map<string, PathBucket>();
  addRecords(byPath, records, root);
  return byPath;
}

function addRecords(byPath: Map<string, PathBucket>, records: readonly StoredRowOutput[], root?: string): void {
  for (const record of records) {
    const normalized = normalizeOutputPath(record.path, root);
    if (!normalized.path) continue;
    let bucket = byPath.get(normalized.path);
    if (bucket) {
      // Touching the file again moves it to the newest position.
      byPath.delete(normalized.path);
    } else {
      bucket = {
        path: normalized.path,
        outsideProject: normalized.outsideProject,
        segments: [],
        hasEstimated: false,
        estimatedAdded: 0,
        estimatedRemoved: 0,
        estimatedBinary: false,
        estimatedGap: false,
        observed: false,
      };
    }
    byPath.set(normalized.path, bucket);
    if (record.updatedAt) bucket.updatedAt = record.updatedAt;
    bucket.observed ||= Boolean(record.observed);

    const hasExactHashes = record.preHash !== undefined && record.postHash !== undefined;
    if (hasExactHashes) {
      const last = bucket.segments.at(-1);
      const ordered = last?.lane === record.lane
        ? !last?.endedAt || !record.startedAt || last.endedAt <= record.startedAt
        : Boolean(last?.endedAt && record.startedAt && last.endedAt < record.startedAt);
      if (last && !bucket.estimatedGap && ordered && last.postHash === record.preHash) {
        last.postHash = record.postHash!;
        last.binary = last.binary || Boolean(record.binary);
        last.fallbackAdded += record.added;
        last.fallbackRemoved += record.removed;
        last.observed ||= Boolean(record.observed);
        last.lane = record.lane;
        last.endedAt = record.updatedAt;
        last.edits += 1;
      } else {
        bucket.segments.push({
          preHash: record.preHash!,
          postHash: record.postHash!,
          binary: Boolean(record.binary),
          fallbackAdded: record.added,
          fallbackRemoved: record.removed,
          observed: Boolean(record.observed),
          lane: record.lane,
          endedAt: record.updatedAt,
          edits: 1,
        });
      }
      bucket.estimatedGap = false;
    } else {
      bucket.hasEstimated = true;
      bucket.estimatedGap = true;
      bucket.estimatedAdded += record.added;
      bucket.estimatedRemoved += record.removed;
      bucket.estimatedBinary = bucket.estimatedBinary || Boolean(record.binary);
      if (!bucket.estimatedFirstStatus) bucket.estimatedFirstStatus = record.status;
      bucket.estimatedLastStatus = record.status;
    }
  }
}

function isReadableCasHash(hash: string | null): boolean {
  return hash === null || SHA256_HEX.test(hash);
}

function segmentDelta(
  segment: SnapshotSegment,
  readBlob: ((hash: string) => Buffer | undefined) | undefined,
  diffCache: OutputDiffCache | undefined,
): { added: number; removed: number; estimated?: boolean } {
  if (segment.binary) return { added: 0, removed: 0 };
  if (segment.preHash === segment.postHash) return { added: 0, removed: 0 };
  const cacheKey = segmentKey(segment);
  const cached = diffCache?.get(cacheKey);
  if (cached) return cached;
  if (readBlob && isReadableCasHash(segment.preHash) && isReadableCasHash(segment.postHash)) {
    const beforeBuf = segment.preHash === null ? Buffer.alloc(0) : readBlob(segment.preHash);
    const afterBuf = segment.postHash === null ? Buffer.alloc(0) : readBlob(segment.postHash);
    if (beforeBuf !== undefined && afterBuf !== undefined) {
      const delta = bufferLineDelta(beforeBuf, afterBuf, CHANGES_BUDGET.diffTextBytes);
      if (delta) {
        diffCache?.set(cacheKey, delta);
        return delta;
      }
    }
  }
  return { added: segment.fallbackAdded, removed: segment.fallbackRemoved, ...(segment.edits > 1 ? { estimated: true } : {}) };
}

function segmentKey(segment: SnapshotSegment): string {
  return `${segment.preHash ?? 'null'}\u0000${segment.postHash ?? 'null'}`;
}

/** Warm the bounded line-count cache from Changes for an explicit snapshot request. */
export async function resolveOutputLineDeltas(
  records: readonly StoredRowOutput[],
  options: OutputAggregateOptions & { readBlob: NonNullable<OutputAggregateOptions['readBlob']>; diffCache: OutputDiffCache },
  delta: OutputLineDelta,
  path?: string,
): Promise<void> {
  const target = path !== undefined ? normalizeOutputPath(path, options.root).path : undefined;
  const buckets = buildBuckets(records, options.root);
  const selected = target !== undefined ? [buckets.get(target)].filter(Boolean) as PathBucket[] : [...buckets.values()].reverse();
  let calculated = 0;
  for (const bucket of selected) {
    for (const segment of activeSegments(bucket)) {
      if (segment.binary || !isReadableCasHash(segment.preHash) || !isReadableCasHash(segment.postHash)) continue;
      const key = segmentKey(segment);
      const cached = options.diffCache.get(key);
      if (cached && !cached.estimated) continue;
      if (calculated >= OUTPUT_BUDGET.diffCacheEntries) return;
      const before = segment.preHash === null ? Buffer.alloc(0) : options.readBlob(segment.preHash);
      const after = segment.postHash === null ? Buffer.alloc(0) : options.readBlob(segment.postHash);
      if (before === undefined || after === undefined) continue;
      calculated++;
      try {
        options.diffCache.set(key, await delta(before, after));
      } catch {
        // The legacy calculation below the asynchronous boundary handles offline or budget-limited Changes.
        return;
      }
    }
  }
}

function segmentStatus(preHash: string | null, postHash: string | null): FileChangeStatus {
  return preHash === null && postHash !== null ? 'created'
    : preHash !== null && postHash === null ? 'deleted' : 'modified';
}

function activeSegments(bucket: PathBucket): SnapshotSegment[] {
  return bucket.segments.filter(segment => segment.preHash !== segment.postHash);
}

/**
 * Aggregates ordered file-change records into net session outputs (newest first).
 * Files whose exact snapshots cancel out (`preHash === postHash`) or that were created and later
 * deleted within the same conversation are omitted.
 */
export function aggregateSessionOutputs(records: readonly StoredRowOutput[], options: OutputAggregateOptions = {}): SessionOutputsSummary {
  const byPath = buildBuckets(records, options.root);
  const resolved: FileChange[] = [];
  for (const bucket of byPath.values()) {
    const change = resolveBucket(bucket, options);
    if (change) resolved.push(change);
  }
  resolved.reverse();
  const netZeroFiles = byPath.size - resolved.length;
  return { items: resolved.slice(0, options.maxOutputs ?? OUTPUT_BUDGET.maxOutputs), total: resolved.length,
    ...(netZeroFiles ? { netZeroFiles } : {}) };
}

/** Cold subagent summaries use the same rules, yielding across query batches and file buckets. */
export async function aggregateColdOutputs(
  batches: AsyncIterable<{ outputs: StoredRowOutput[]; direct: boolean }>,
  options: OutputAggregateOptions,
  nextSlice: () => Promise<boolean>,
): Promise<{ changes: FileChange[]; directChanges: FileChange[] } | undefined> {
  const byPath = new Map<string, PathBucket>();
  const direct = new Map<string, PathBucket>();
  for await (const batch of batches) {
    addRecords(byPath, batch.outputs, options.root);
    if (batch.direct) addRecords(direct, batch.outputs, options.root);
  }
  const limit = options.maxOutputs ?? OUTPUT_BUDGET.maxOutputs;
  const resolve = async (buckets: Map<string, PathBucket>): Promise<FileChange[] | undefined> => {
    const resolved: FileChange[] = [];
    let count = 0;
    if (!await nextSlice()) return undefined;
    for (const bucket of buckets.values()) {
      if (++count % SERVER_BUDGET.coldTimelineScanRows === 0 && !await nextSlice()) return undefined;
      const change = resolveBucket(bucket, options);
      if (change) resolved.push(change);
      if (resolved.length > 2 * limit) resolved.splice(0, limit);
    }
    return resolved.slice(-limit);
  };
  const changes = await resolve(byPath);
  const directChanges = changes && await resolve(direct);
  return changes && directChanges ? { changes, directChanges } : undefined;
}

function resolveBucket(bucket: PathBucket, options: OutputAggregateOptions): FileChange | undefined {
  const segments = activeSegments(bucket);
  if (!segments.length && !bucket.hasEstimated) return undefined;

  let added = bucket.estimatedAdded;
  let removed = bucket.estimatedRemoved;
  let estimated = bucket.hasEstimated;
  for (const segment of segments) {
    const delta = segmentDelta(segment, options.readBlob, options.diffCache);
    added += delta.added;
    removed += delta.removed;
    estimated ||= Boolean(delta.estimated);
  }

  const firstPre = segments[0]?.preHash;
  const lastPost = segments.at(-1)?.postHash;
  const status: FileChangeStatus = !bucket.hasEstimated && firstPre !== undefined && lastPost !== undefined
    ? segmentStatus(firstPre, lastPost)
    : bucket.estimatedLastStatus === 'deleted' || (lastPost === null && !bucket.estimatedLastStatus)
    ? 'deleted'
    : bucket.estimatedFirstStatus === 'created' || firstPre === null
      ? 'created'
      : 'modified';
  const binary = (bucket.hasEstimated ? bucket.estimatedBinary : segments.length > 0) && segments.every(segment => segment.binary);
  const hasSnapshotDiff = segments.some(segment => segment.binary || (isReadableCasHash(segment.preHash) && isReadableCasHash(segment.postHash)));
  return {
    path: bucket.path,
    added,
    removed,
    created: status === 'created',
    status,
    ...(binary ? { binary: true } : {}),
    ...(bucket.outsideProject ? { outsideProject: true } : {}),
    accuracy: estimated ? 'estimated' : 'exact',
    ...(bucket.observed ? { observed: true } : {}),
    hasSnapshotDiff,
    ...(bucket.updatedAt ? { updatedAt: bucket.updatedAt } : {}),
  };
}

/**
 * Reconstructs the same continuous segments used in the file summary. The outer endpoints only
 * serve clients that predate segmented diffs.
 */
export function readSessionOutputDiff(
  records: readonly StoredRowOutput[],
  targetPath: string,
  options: OutputAggregateOptions & { readBlob: (hash: string) => Buffer | undefined },
): SessionOutputDiff | undefined {
  const target = normalizeOutputPath(targetPath, options.root).path;
  if (!target) return undefined;
  const bucket = buildBuckets(records.filter(record => normalizeOutputPath(record.path, options.root).path === target), options.root).get(target);
  if (!bucket) return undefined;
  const active = activeSegments(bucket);
  if (!active.length) return undefined;
  function textAt(hash: string | null): string | undefined {
    return hash === null ? '' : isReadableCasHash(hash) ? options.readBlob(hash)?.toString('utf8') : undefined;
  }
  const firstPre = active[0]!.preHash;
  const lastPost = active.at(-1)!.postHash;
  const segments: SessionOutputDiffSegment[] = [];
  let remainingBytes = 2 * OUTPUT_BUDGET.snapshotMaxFileBytes;
  let incomplete = bucket.hasEstimated;
  for (const segment of active) {
    const { added, removed } = segmentDelta(segment, options.readBlob, options.diffCache);
    const detail: SessionOutputDiffSegment = {
      added, removed, status: segmentStatus(segment.preHash, segment.postHash),
      ...(segment.observed ? { observed: true } : {}),
    };
    if (segment.binary) detail.binary = true;
    else {
      const before = remainingBytes > 0 ? textAt(segment.preHash) : undefined;
      const after = remainingBytes > 0 ? textAt(segment.postHash) : undefined;
      const size = before !== undefined && after !== undefined ? Buffer.byteLength(before) + Buffer.byteLength(after) : Infinity;
      if (size <= remainingBytes) {
        detail.before = before;
        detail.after = after;
        remainingBytes -= size;
      } else incomplete = true;
    }
    segments.push(detail);
    if (segments.length === OUTPUT_BUDGET.maxOutputs && active.length > segments.length) {
      incomplete = true;
      break;
    }
  }
  if (!segments.some(segment => segment.binary || segment.before !== undefined)) return undefined;
  const binary = active.some(segment => segment.binary);
  const externalEdits = active.length > 1 || bucket.hasEstimated;
  const before = binary ? '' : segments[0]?.before ?? textAt(firstPre);
  const after = binary ? '' : (active.length === segments.length ? segments.at(-1)?.after : undefined) ?? textAt(lastPost);
  return {
    path: target,
    before: before ?? '',
    after: after ?? '',
    status: segmentStatus(firstPre, lastPost),
    source: 'session',
    ...(binary ? { binary: true } : {}),
    ...(before === undefined || after === undefined ? { truncated: true } : {}),
    ...(externalEdits ? { externalEdits: true } : {}),
    ...(externalEdits || incomplete ? { segments } : {}),
    ...(incomplete ? { incomplete: true } : {}),
  };
}
