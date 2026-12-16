// Shared fixtures and helpers for the timeline service split suites.
//
// This file is intentionally NOT named *.test.ts: vitest only collects *.test.ts (see
// vitest.config.ts include), and the production checks (check:layers / check:modules /
// check:perf) scan apps/server/src and packages rather than tests/. Each service*.test.ts
// owns its own temp directory and clock bindings; createTimelineKit closes over a clock
// object supplied per file so no mutable state is shared across files.
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect } from 'vitest';
import type { NativeJob, NativeRunDetails, NativeWorkbenchEvent, Run, WorkbenchEvent } from '../../packages/contracts/src/index.js';
import type { SyncLane, TimelineRow } from '../../packages/contracts/src/sync.js';
import { buildTimeline } from '../../packages/timeline/src/buildTimeline.js';
import { projectEvents } from '../../packages/timeline/src/projectEvents.js';
import { timelineRows } from '../../packages/timeline/src/rows.js';
import { timelineRuns, type FoldChat } from '../../apps/server/src/timeline/fold.js';
import { withStanding } from '../../apps/server/src/store/run-lifecycle.js';
import { JournalLaneWriter } from '../../apps/server/src/journal/ingest.js';
import { Journal, laneKey } from '../../apps/server/src/journal/journal.js';
import { TimelineService, type TimelineChange } from '../../apps/server/src/timeline/service.js';

export const S = 'session-1';

/** Per-file mutable clock/directory. Test files proxy their own module-level `let` bindings onto it. */
export interface TimelineClock {
  dir: string;
  tick: number;
  cursor: number;
}

export function createTimelineKit(clock: TimelineClock) {
  const stamp = (index: number) => new Date(Date.UTC(2026, 9, 1) + index * 1000).toISOString();

  /** One database, journal, writer and timeline service; `reopen` is a restart. */
  function open(path = join(clock.dir, 'state.db'), options: { debounceMs?: number; rebuildSettleMs?: number; jobs?: NativeJob[]; stepRows?: number; chat?: () => FoldChat; idleSince?: string; activity?: (id: string) => { at?: string; running: boolean } | undefined; busy?: () => boolean } = {}) {
    const db = new DatabaseSync(path);
    const journal = new Journal(db);
    const writer = JournalLaneWriter.open(journal, S);
    const runs: Run[] = [];
    const runListeners = new Set<(run: Run) => void>();
    const jobListeners = new Set<(sessionId: string, job: NativeJob) => void>();
    const ranges: number[] = [];
    const chat: () => FoldChat = options.chat ?? (() => ({ nativeSessionId: 'chat-1' }));
    const range = journal.range.bind(journal);
    journal.range = (key, after, limit) => { ranges.push(after); return range(key, after, limit); };
    const service = new TimelineService({
      // As the store hands runs out: with their standing.
      db, journal, listRuns: () => runs.map(withStanding), onRunChanged: listener => { runListeners.add(listener); return () => runListeners.delete(listener); },
      nativeChat: chat, listJobs: () => options.jobs ?? [],
      onJobChanged: listener => { jobListeners.add(listener); return () => jobListeners.delete(listener); },
      coldSweep: false, busy: options.busy ?? (() => false), activity: options.activity ?? (() => ({ at: options.idleSince ?? new Date().toISOString(), running: false })),
      debounceMs: options.debounceMs ?? 5, ...(options.rebuildSettleMs !== undefined ? { rebuildSettleMs: options.rebuildSettleMs } : {}), ...(options.stepRows ? { stepRows: options.stepRows } : {}),
    });
    const frames: TimelineChange[] = [];
    return {
      db, journal, writer, runs, service, frames, ranges, chat,
      setRun(run: Run) { const at = runs.findIndex(item => item.id === run.id); if (at >= 0) runs[at] = run; else runs.push(run); for (const listener of runListeners) listener(withStanding(run)); },
      setJob(job: NativeJob) { for (const listener of jobListeners) listener(S, job); },
      listen(lane: SyncLane = 'main') { return service.subscribe(S, lane, change => frames.push(change)); },
      ready: (lane: SyncLane = 'main') => service.ready(S, lane),
      all: (lane: SyncLane = 'main') => service.page(S, lane, { from: 0, rows: 500, bytes: 1024 * 1024 }).rows,
      close() { service.close(); db.close(); },
    };
  }

  function ev(nativeId: string, type: string, data: Record<string, unknown>, turn: string, extra: Partial<NativeWorkbenchEvent> = {}): NativeWorkbenchEvent {
    return { sequence: 0, sessionId: S, type, data, createdAt: stamp(++clock.tick), nativeId, nativeTurnId: turn, ...extra };
  }
  const text = (value: string) => ({ content: { type: 'text', text: value } });
  const user = (id: string, turn: string, value: string) => ev(id, 'user_message_chunk', text(value), turn);
  const answer = (id: string, turn: string, value: string) => ev(id, 'agent_message_chunk', text(value), turn);
  const tool = (id: string, turn: string, toolCallId: string, status: string, extra: Record<string, unknown> = {}) => ev(id, 'tool_call', { toolCallId, title: `run ${toolCallId}`, status, ...extra }, turn);

  function nativeRun(id: string, state: Run['state'], prompt: string, native: Partial<NativeRunDetails>): Run {
    return {
      id, sessionId: S, commandId: `cmd-${id}`, prompt, state, createdAt: stamp(++clock.tick), updatedAt: stamp(clock.tick),
      native: { input: { text: prompt, attachmentIds: [], context: [] }, config: { mode: 'default' }, fingerprint: `fp-${id}`, delivery: 'observed', attempt: 1, configRevision: 1, ...native },
    };
  }

  const commit = (env: ReturnType<typeof open>, ...events: NativeWorkbenchEvent[]) => env.writer.commit({ events, cursor: String(++clock.cursor) });

  /** A whole turn: its marks, a prompt, an answer and a tool call that completes. */
  function turn(env: ReturnType<typeof open>, index: number): void {
    const id = `t${index}`;
    env.writer.turnStarted(id, stamp(++clock.tick));
    commit(env, user(`u${index}`, id, `question ${index}`), tool(`k${index}`, id, `call-${index}`, 'in_progress'));
    commit(env, tool(`k${index}`, id, `call-${index}`, 'completed', { content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] }), answer(`a${index}`, id, `answer ${index}`));
    env.writer.turnEnded(id, 'completed', stamp(++clock.tick));
  }

  /** The rows a fold of the whole lane from scratch gives: what the service's rows must equal, whatever it folded when. */
  function foldedFromScratch(env: ReturnType<typeof open>, lane: SyncLane = 'main'): unknown[] {
    const key = laneKey(S, lane);
    const latest = new Map<string, { identity: number; kind: string; payload: unknown; turnId?: string }>();
    const ended = new Set<string>();
    for (const row of env.journal.range(key, 0, 1_000_000)) {
      if (row.kind === 'meta.turn_ended') ended.add((row.payload as { turnId: string }).turnId);
      if (row.kind.startsWith('meta.')) continue;
      const identity = latest.get(row.nativeId)?.identity ?? row.seq;
      latest.set(row.nativeId, { identity, kind: row.kind, payload: row.payload, ...(row.turnId ? { turnId: row.turnId } : {}) });
    }
    const events = [...latest.values()]
      .filter(entity => entity.kind !== 'tombstone' && !(entity.kind === 'draft' && entity.turnId && ended.has(entity.turnId)))
      .sort((left, right) => left.identity - right.identity)
      .map(entity => ({ ...(entity.payload as object), sessionId: S, sequence: entity.identity }) as WorkbenchEvent);
    const runs = lane === 'main' ? timelineRuns(env.runs.map(withStanding)) : [];
    const generation = env.journal.peek(key)?.generation;
    const chat = lane === 'main' ? env.chat() : undefined;
    return timelineRows(buildTimeline(projectEvents(events), runs, undefined, undefined, chat?.nativeSessionId, generation ? { generation, from: 1 } : undefined, chat?.previousNativeSessionIds));
  }

  const withoutSeq = (rows: TimelineRow[]) => rows.map(({ seq: _seq, rev: _rev, ...row }) => row);

  /** Every rows frame continues the one before it, and together they reach the head. */
  function expectContiguous(frames: TimelineChange[], headSeq: number, from = 1): void {
    let next = from;
    for (const frame of frames) {
      if (frame.type !== 'rows') continue;
      expect(frame.from).toBe(next);
      expect(frame.to).toBe(frame.from + frame.upserts.length + frame.deletes.length - 1);
      next = frame.to + 1;
    }
    expect(next - 1).toBe(headSeq);
  }

  return { S, stamp, open, ev, text, user, answer, tool, nativeRun, commit, turn, foldedFromScratch, withoutSeq, expectContiguous };
}
