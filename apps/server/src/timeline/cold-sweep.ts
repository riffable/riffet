import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { SERVER_BUDGET, STORAGE_BUDGET, type Run } from '../../../../packages/contracts/src/index.js';
import type { SyncLane } from '../../../../packages/contracts/src/sync.js';
import type { Journal } from '../journal/journal.js';
import { eventLoopBusy } from '../loop-health.js';
import { reclaimFreePages } from '../sqlite-storage.js';
import { generationOf } from './fold.js';
import type { StoredSubagentSummary, TimelineTables } from './tables.js';

const TERMINAL_RUNS = new Set<Run['state']>(['completed', 'failed', 'cancelled', 'interrupted']);
const RUNNING_STATES = new Set(['starting', 'running', 'waiting', 'cancelling']);
const COLD_FIRST_MS = 5 * 60_000;
const COLD_EVERY_MS = 6 * 60 * 60_000;

const laneId = (sessionId: string, lane: SyncLane) => `${sessionId}\n${lane}`;

export interface ColdTimelineSweeperDeps {
  db: DatabaseSync;
  journal: Journal;
  tables: TimelineTables;
  listRuns: (sessionId: string) => Run[];
  hasUnfinishedRuns?: (sessionId: string) => boolean;
  deleted?: (sessionId: string) => boolean;
  activity?: (sessionId: string) => { at?: string; running: boolean } | undefined;
  busy?: () => boolean;
  coldSweep?: false | { firstMs: number; everyMs: number };
  held: (sessionId: string) => boolean;
  clearExpandedFor: (sessionId: string) => void;
  subagentSummary: (sessionId: string, lane: SyncLane, nextSlice: () => Promise<boolean>) => Promise<StoredSubagentSummary | undefined>;
  tableTx: <T>(fn: () => T) => T;
  releaseBlobs: (sessionId: string, hashes: string[]) => void;
  forgetMemory: (sessionId: string) => void;
}

/**
 * Drops the rows of cold or over-quota sessions in bounded event-loop slices, persisting subagent
 * summaries onto `timeline_heads.summary` before their rows go.
 */
export class ColdTimelineSweeper {
  private closed = false;
  private coldTimers: Array<ReturnType<typeof setTimeout>> = [];
  private sweeping: Promise<number> | undefined;
  private readonly coldWaits = new Map<ReturnType<typeof setTimeout>, () => void>();
  /** Lanes of a cold drop whose rows are still being deleted. */
  private readonly dropping = new Set<string>();

  constructor(private readonly deps: ColdTimelineSweeperDeps) {
    if (deps.coldSweep !== false) {
      const { firstMs, everyMs } = deps.coldSweep ?? { firstMs: COLD_FIRST_MS, everyMs: COLD_EVERY_MS };
      const run = () => { void this.sweepCold(); };
      const first = setTimeout(run, firstMs), every = setInterval(run, everyMs);
      first.unref(); every.unref();
      this.coldTimers.push(first, every);
    }
  }

  cancelLane(id: string): void {
    this.dropping.delete(id);
  }

  forgetSession(sessionId: string): void {
    const prefix = `${sessionId}\n`;
    for (const id of [...this.dropping]) if (id.startsWith(prefix)) this.dropping.delete(id);
  }

  close(): void {
    this.closed = true;
    for (const timer of this.coldTimers.splice(0)) { clearTimeout(timer); clearInterval(timer); }
    for (const [timer, resolve] of [...this.coldWaits]) { clearTimeout(timer); resolve(); }
    this.coldWaits.clear();
    this.dropping.clear();
  }

  sweepCold(now = Date.now(), maxBytes = STORAGE_BUDGET.timelineMaxBytes): Promise<number> {
    if (this.sweeping) return this.sweeping;
    const sweep = (async () => {
      let dropped = 0;
      try {
        for await (const sessionId of this.headSessions()) {
          if (await this.dropIfCold(sessionId, now)) dropped++;
        }
        // Phase 2: enforce total byte quota on remaining folded rows (oldest idle sessions evicted first).
        if (!this.closed && maxBytes > 0) {
          dropped += await this.evictOverQuota(maxBytes);
        }
        if (dropped > 0 && !this.closed) reclaimFreePages(this.deps.db, { busy: this.deps.busy });
      } catch (error) {
        console.error('[timeline] cold sweep failed:', error);
      }
      return dropped;
    })();
    this.sweeping = sweep;
    void sweep.finally(() => { if (this.sweeping === sweep) this.sweeping = undefined; });
    return sweep;
  }

  private async *headSessions(): AsyncGenerator<string> {
    let after = '';
    while (await this.nextSlice()) {
      const batch = this.deps.tables.headSessions(after, SERVER_BUDGET.coldTimelineScanRows);
      for (const sessionId of batch) {
        if (this.closed) return;
        yield sessionId;
      }
      if (batch.length < SERVER_BUDGET.coldTimelineScanRows) break;
      after = batch.at(-1)!;
    }
  }

  /**
   * Evicts the least recently active eligible sessions until `timeline_rows` falls within 80% of `maxBytes`.
   * Measures sessions incrementally by PK prefix (yielding between batches and respecting `busy`) instead of
   * scanning the entire `timeline_rows` table synchronously on the event loop.
   */
  private async evictOverQuota(maxBytes: number): Promise<number> {
    const usages: Array<{ sessionId: string; bytes: number; at: number }> = [];
    let total = 0;
    for await (const sessionId of this.headSessions()) {
      const bytes = await this.sessionBytes(sessionId);
      if (this.closed) return 0;
      if (bytes > 0) {
        total += bytes;
        usages.push({ sessionId, bytes, at: this.sessionLastActivityMs(sessionId) });
      }
    }
    if (total <= maxBytes) return 0;
    const target = Math.floor(maxBytes * 0.8);
    usages.sort((a, b) => a.at - b.at);
    let dropped = 0;
    for (const candidate of usages) {
      if (total <= target || !await this.nextSlice()) break;
      const completed = await this.dropIfCold(candidate.sessionId, 0, true);
      const remaining = await this.sessionBytes(candidate.sessionId);
      const actuallyFreed = Math.max(0, candidate.bytes - remaining);
      total = Math.max(0, total - actuallyFreed);
      if (completed) dropped += 1;
    }
    return dropped;
  }

  private sessionLastActivityMs(sessionId: string): number {
    const activity = (this.deps.activity ?? ((id: string) => this.storedActivity(id)))(sessionId);
    const heads = this.deps.tables.lanesOf(sessionId);
    return Math.max(
      Date.parse(activity?.at ?? '') || 0,
      Date.parse(this.deps.journal.peek(sessionId)?.updatedAt ?? '') || 0,
      ...heads.map(head => Date.parse(head.updatedAt ?? '') || 0),
    );
  }

  private pause(ms: number): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.coldWaits.delete(timer); resolve(); }, ms);
      timer.unref();
      this.coldWaits.set(timer, resolve);
    });
  }

  private async nextSlice(): Promise<boolean> {
    await yieldTurn();
    while (!this.closed && (this.deps.busy ?? eventLoopBusy)()) await this.pause(SERVER_BUDGET.backgroundBusyRetryMs);
    return !this.closed;
  }

  private async sessionBytes(sessionId: string): Promise<number> {
    let after = { lane: '', key: '' };
    let total = 0;
    while (await this.nextSlice()) {
      const batch = this.deps.tables.sessionByteRows(sessionId, after, SERVER_BUDGET.coldTimelineScanRows);
      for (const row of batch) total += row.bytes;
      if (batch.length < SERVER_BUDGET.coldTimelineScanRows) break;
      after = batch.at(-1)!;
    }
    return total;
  }

  private hasUnfinishedRuns(sessionId: string): boolean {
    return this.deps.hasUnfinishedRuns?.(sessionId) ?? this.deps.listRuns(sessionId).some(run => !TERMINAL_RUNS.has(run.state));
  }

  private async dropIfCold(sessionId: string, now: number, ignoreAge = false): Promise<boolean> {
    if (this.deps.held(sessionId) || this.deps.deleted?.(sessionId)) return false;
    const heads = this.deps.tables.lanesOf(sessionId);
    if (!heads.length) return false;
    // A lane still being imported is served from its scratch window; leave the session alone.
    if (heads.some(head => head.scratch)) return false;
    const activeHeads = heads.filter(head => head.headSeq > 0 || head.foldedThrough > 0 || (head.epoch > 0 && this.deps.tables.hasLaneData(sessionId, head.lane)));
    if (!activeHeads.length) return false;
    const resumeOnly = activeHeads.every(head => head.headSeq === 0 && head.journalSeq === 0 && head.epoch > 0);
    if (!resumeOnly) {
      const activity = (this.deps.activity ?? ((id: string) => this.storedActivity(id)))(sessionId);
      if (!activity || activity.running) return false;
      if (!ignoreAge) {
        // The newest sign of use: the session's activity, its log, and any lane's last fold.
        const at = Math.max(
          Date.parse(activity.at ?? '') || 0,
          Date.parse(this.deps.journal.peek(sessionId)?.updatedAt ?? '') || 0,
          ...heads.map(head => Date.parse(head.updatedAt ?? '') || 0),
        );
        if (!at || now - at < SERVER_BUDGET.coldTimelineDays * 86_400_000) return false;
      }
      if (this.hasUnfinishedRuns(sessionId)) return false;
      if (await this.hasJob(sessionId)) return false;
      if (this.closed || this.deps.held(sessionId) || this.deps.deleted?.(sessionId)) return false;
    }
    this.deps.clearExpandedFor(sessionId);
    // Drop subagent lanes first (caching their summaries onto `timeline_heads.summary`), then the main lane.
    const ordered = [...activeHeads.filter(h => h.lane !== 'main'), ...activeHeads.filter(h => h.lane === 'main')];
    for (const head of ordered) {
      if (this.closed || this.deps.held(sessionId) || this.deps.deleted?.(sessionId) || this.hasUnfinishedRuns(sessionId)) return false;
      const id = laneId(sessionId, head.lane);
      this.dropping.add(id);
      const nextChunk = async () => await this.nextSlice()
        && this.dropping.has(id) && !this.deps.held(sessionId) && !this.hasUnfinishedRuns(sessionId);
      try {
        const resume = head.headSeq === 0 && head.journalSeq === 0 && head.epoch > 0;
        if (!resume) {
          // Publish the summary and new epoch together before making any old data unreachable.
          let summary = head.summary;
          if (head.lane !== 'main' && this.deps.tables.hasRows(sessionId, head.lane)) {
            summary = await this.deps.subagentSummary(sessionId, head.lane, nextChunk);
            if (!summary || !await nextChunk()) return false;
          }
          const epoch = head.epoch + 1;
          this.deps.tables.putHead({
            ...head, epoch, generation: generationOf(head.journalGeneration ?? undefined, epoch),
            headSeq: 0, foldedThrough: 0, journalSeq: 0, ...(summary ? { summary } : {}),
          });
        }
        this.deps.forgetMemory(sessionId);
        while (this.deps.tableTx(() => this.deps.tables.deleteLaneMetadataChunk(sessionId, head.lane, SERVER_BUDGET.coldTimelineDeleteRows))) {
          if (!await nextChunk()) return false;
        }
        for (;;) {
          const chunk = this.deps.tableTx(() => this.deps.tables.deleteRowsChunk(sessionId, head.lane, SERVER_BUDGET.coldTimelineDeleteRows));
          if (chunk.hashes.length) this.deps.releaseBlobs(sessionId, chunk.hashes);
          if (chunk.count < SERVER_BUDGET.coldTimelineDeleteRows) break;
          if (!await nextChunk()) return false;
        }
      } finally {
        this.dropping.delete(id);
      }
      if (!await this.nextSlice()) return false;
    }
    return true;
  }

  /** Whether a tool row of the main lane carries a background job, read a bounded step at a time. */
  private async hasJob(sessionId: string): Promise<boolean> {
    let after = 'tool:';
    for (;;) {
      const step = this.deps.tables.jobRowsAfter(sessionId, after, SERVER_BUDGET.coldTimelineScanRows);
      if (step.found) return true;
      if (step.last === undefined || this.closed) return false;
      after = step.last;
      if (!await this.nextSlice()) return false;
    }
  }

  /** The default `activity`: the store's session record, which shares this database. */
  private storedActivity(sessionId: string): { at?: string; running: boolean } | undefined {
    try {
      const row = this.deps.db.prepare("SELECT json_extract(json,'$.lastActivityAt') AS last, json_extract(json,'$.updatedAt') AS updated, json_extract(json,'$.state') AS state FROM sessions WHERE id=?").get(sessionId) as { last: string | null; updated: string | null; state: string | null } | undefined;
      if (!row) return undefined;
      const times = [row.last, row.updated].filter((value): value is string => typeof value === 'string').sort();
      return { ...(times.length ? { at: times.at(-1)! } : {}), running: row.state !== null && RUNNING_STATES.has(row.state) };
    } catch { return undefined; }
  }
}
