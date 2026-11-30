import type { DatabaseSync } from 'node:sqlite';
import { SERVER_BUDGET, STORAGE_BUDGET, type Run } from '../../../../packages/contracts/src/index.js';
import type { FileChange, SyncLane } from '../../../../packages/contracts/src/sync.js';
import type { Journal } from '../journal/journal.js';
import { eventLoopBusy } from '../loop-health.js';
import { reclaimFreePages } from '../sqlite-storage.js';
import { generationOf } from './fold.js';
import type { TimelineTables } from './tables.js';

const TERMINAL_RUNS = new Set<Run['state']>(['completed', 'failed', 'cancelled', 'interrupted']);
const RUNNING_STATES = new Set(['starting', 'running', 'waiting', 'cancelling']);
/** Rows a cold drop deletes per transaction; the event loop is yielded between chunks. */
const COLD_CHUNK_ROWS = 2_000;
/** Rows of the job check read per turn of the event loop. */
const COLD_SCAN_ROWS = 500;
const COLD_FIRST_MS = 5 * 60_000;
const COLD_EVERY_MS = 6 * 60 * 60_000;
const COLD_RETRY_MS = 30_000;

const laneId = (sessionId: string, lane: SyncLane) => `${sessionId}\n${lane}`;

export interface ColdTimelineSweeperDeps {
  db: DatabaseSync;
  journal: Journal;
  tables: TimelineTables;
  listRuns: (sessionId: string) => Run[];
  deleted?: (sessionId: string) => boolean;
  activity?: (sessionId: string) => { at?: string; running: boolean } | undefined;
  busy?: () => boolean;
  coldSweep?: false | { firstMs: number; everyMs: number };
  held: (sessionId: string) => boolean;
  clearExpandedFor: (sessionId: string) => void;
  subagentFileChanges: (sessionId: string, lane: SyncLane) => FileChange[];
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
      await Promise.resolve();
      let dropped = 0, after = '';
      try {
        while (!this.closed) {
          const [sessionId] = this.deps.tables.foldedSessions(after, 1);
          if (!sessionId) break;
          after = sessionId;
          while (!this.closed && (this.deps.busy ?? eventLoopBusy)()) await this.pause(COLD_RETRY_MS);
          if (this.closed) break;
          if (await this.dropIfCold(sessionId, now)) dropped++;
          await new Promise<void>(resolve => setImmediate(resolve));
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

  /**
   * Evicts the least recently active eligible sessions until `timeline_rows` falls within 80% of `maxBytes`.
   * Measures sessions incrementally by PK prefix (yielding between batches and respecting `busy`) instead of
   * scanning the entire `timeline_rows` table synchronously on the event loop.
   */
  private async evictOverQuota(maxBytes: number): Promise<number> {
    const usages: Array<{ sessionId: string; bytes: number; at: number }> = [];
    let total = 0;
    let after = '';
    while (!this.closed) {
      while (!this.closed && (this.deps.busy ?? eventLoopBusy)()) await this.pause(COLD_RETRY_MS);
      if (this.closed) return 0;
      const batch = this.deps.tables.foldedSessions(after, 16);
      if (!batch.length) break;
      for (const sessionId of batch) {
        after = sessionId;
        const bytes = this.deps.tables.sessionBytes(sessionId);
        if (bytes > 0) {
          total += bytes;
          usages.push({ sessionId, bytes, at: this.sessionLastActivityMs(sessionId) });
        }
      }
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    if (total <= maxBytes) return 0;
    const target = Math.floor(maxBytes * 0.8);
    usages.sort((a, b) => a.at - b.at);
    let dropped = 0;
    for (const candidate of usages) {
      if (this.closed || total <= target) break;
      while (!this.closed && (this.deps.busy ?? eventLoopBusy)()) await this.pause(COLD_RETRY_MS);
      if (this.closed) break;
      const completed = await this.dropIfCold(candidate.sessionId, 0, true);
      const remaining = this.deps.tables.sessionBytes(candidate.sessionId);
      const actuallyFreed = Math.max(0, candidate.bytes - remaining);
      total = Math.max(0, total - actuallyFreed);
      if (completed) dropped += 1;
      await new Promise<void>(resolve => setImmediate(resolve));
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

  private async dropIfCold(sessionId: string, now: number, ignoreAge = false): Promise<boolean> {
    if (this.deps.held(sessionId) || this.deps.deleted?.(sessionId)) return false;
    const heads = this.deps.tables.lanesOf(sessionId);
    if (!heads.length) return false;
    // A lane still being imported is served from its scratch window; leave the session alone.
    if (heads.some(head => head.scratch)) return false;
    const activeHeads = heads.filter(head => head.headSeq > 0 || head.foldedThrough > 0 || (head.epoch > 0 && this.deps.tables.hasRows(sessionId, head.lane)));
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
      if (this.deps.listRuns(sessionId).some(run => !TERMINAL_RUNS.has(run.state))) return false;
      if (await this.hasJob(sessionId)) return false;
      if (this.closed || this.deps.held(sessionId)) return false;
    }
    this.deps.clearExpandedFor(sessionId);
    // Drop subagent lanes first (caching their summaries onto `timeline_heads.summary`), then the main lane.
    const ordered = [...activeHeads.filter(h => h.lane !== 'main'), ...activeHeads.filter(h => h.lane === 'main')];
    let interrupted = false;
    for (const head of ordered) {
      if (this.closed || this.deps.held(sessionId)) { interrupted = true; break; }
      const id = laneId(sessionId, head.lane);
      this.dropping.add(id);
      const resume = head.headSeq === 0 && head.journalSeq === 0 && head.epoch > 0 && this.deps.tables.hasRows(sessionId, head.lane);
      // Snapshot subagent summary before removing its rows so parent tool cards refold identically later.
      let summary = head.summary;
      if (head.lane !== 'main' && !resume && this.deps.tables.hasRows(sessionId, head.lane)) {
        summary = { rows: this.deps.tables.countLive(sessionId, head.lane), changes: this.deps.subagentFileChanges(sessionId, head.lane) };
      }
      const released = this.deps.tables.truncatedBlobs(sessionId, head.lane);
      let left = true;
      this.deps.tableTx(() => {
        this.deps.tables.clearTurns(sessionId, head.lane);
        if (!resume) {
          const epoch = head.epoch + 1;
          this.deps.tables.putHead({
            ...head, epoch, generation: generationOf(head.journalGeneration ?? undefined, epoch),
            headSeq: 0, foldedThrough: 0, journalSeq: 0, ...(summary ? { summary } : {}),
          });
        }
        left = this.deleteChunk(sessionId, head.lane);
      });
      if (released.length) this.deps.releaseBlobs(sessionId, released);
      this.deps.forgetMemory(sessionId);
      while (left) {
        await new Promise<void>(resolve => setImmediate(resolve));
        if (this.closed || !this.dropping.has(id)) { interrupted = true; break; }
        this.deps.tableTx(() => { left = this.deleteChunk(sessionId, head.lane); });
      }
      this.dropping.delete(id);
    }
    return !interrupted;
  }

  /** Whether a tool row of the main lane carries a background job, read a bounded step at a time. */
  private async hasJob(sessionId: string): Promise<boolean> {
    let after = 'tool:';
    for (;;) {
      const step = this.deps.tables.jobRowsAfter(sessionId, after, COLD_SCAN_ROWS);
      if (step.found) return true;
      if (step.last === undefined || this.closed) return false;
      after = step.last;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }

  /** Deletes a chunk of a lane's rows; whether rows may be left. */
  private deleteChunk(sessionId: string, lane: SyncLane): boolean {
    return this.deps.tables.deleteRowsChunk(sessionId, lane, COLD_CHUNK_ROWS) === COLD_CHUNK_ROWS;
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
