import { firstHumanMessage } from '../../session-title.js';
import { claudeGoalChange } from './goal.js';
import { ClaudeStepMeter, type ClaudeMeterCheckpoint } from './step-meter.js';
import type { NativeModelFallback, SessionGoal } from '../../../../../packages/contracts/src/index.js';
import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { AppError } from '../../errors.js';
import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { SYNC_BUDGET } from '../../../../../packages/contracts/src/sync.js';
import { transcriptBatch } from '../shared/transcript-batch.js';
import { captureTranscriptFile, transcriptChunks } from '../shared/transcript-file.js';
import { projectOversizedClaudeRow } from './context-transcript.js';
import type { NativeActivity, NativeWorkbenchEvent } from '../../../../../packages/contracts/src/index.js';
import { activityId, activityOfEvent, isLiveActivity } from '../../journal/activity.js';
import { type LaneWriter, type TurnEndStatus } from '../../journal/ingest.js';
import { canSettleCompaction, ClaudeActivities, readTaskOutputTail, type ClaudeActivitiesState } from './activity.js';
import { type ClaudeSubagentMeta as SubagentMeta } from './subagents.js';
import { mapRow, type ClaudeTask, type MapperState, type ToolCall } from './row-mapper.js';
import { claudeApiFailure, claudePromptKey, claudeRowOwesStep, claudeRowSignals, imageSnapshotFile, isClearCommandRow, isTranscriptOnly, leadingRowType, MAPPED_TYPES, parseRow, promptIdOf, rowText, subagentSettles, subagentWake, type ClaudeRow } from './rows.js';
import type { ClaudeTranscriptSource } from './transcript-source.js';

export const READ_CHUNK = 1024 * 1024;
/** A pull reads about this much, so a long import goes in steps that leave the event loop free. */
// perf-rules: allow same byte step for main and child pulls and the start of the first tail window
export const PULL_BYTES = 4 * 1024 * 1024;
/** A tail window holds at least what the largest snapshot a client may ask for needs (G4). */
const TAIL_ROWS = SYNC_BUDGET.snapshot.maxRows;
const TAIL_BYTES = SYNC_BUDGET.snapshot.maxBytes;
/** How far back a tail window is looked for: a transcript with less conversation than that in it starts at its first prompt there. */

function queueKey(text: string): string {
  return createHash('sha256').update(claudePromptKey(text)).digest('hex');
}

function legacyQueueKey(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Rows per commit within a stretch that has no turn boundary or activity. */
export const COMMIT_EVENTS = 256;

/**
 * The longest a read keeps the event loop between two rows. Rows that change an activity commit one at a time (a
 * Monitor printing thousands of events), so a megabyte of them is far more than a megabyte of anything else. A
 * step after a file read and the one after it run in the same turn of the loop, so other work waits up to twice this.
 */
export const STEP_MS = 25;

export const giveWay = () => new Promise<void>(resolve => setImmediate(resolve));

export const PROBE_BYTES = 32;

/** What a cursor carries at most: ended activities, unanswered calls (and their text), recent turn keys. */
export const RETAIN_ENDED = 16;

export const OPEN_CALLS = 256;

export const CALL_TEXT = 4096;

export const RECENT_TURNS = 16;

export const QUEUE_RECEIPTS = 64;

/** Rows without a time of their own (rare) are stamped with this, never with when they were read. */
export const NO_TIME = new Date(0).toISOString();

export const EMPTY = Buffer.alloc(0);

/** The journal turn rows go to. `c`: opened by `/compact`; `s`: by another slash command; `p`: the CLI's prompt id. */
export interface Turn {
  k: string; open: boolean; p?: string; c?: 1; s?: 1; a?: 1; b?: 1; output?: 1;
  /** Where this turn opened, for distinguishing history from the generation of CLI now in the terminal. */
  file?: number; offset?: number;
}

/** Interpret a named JSONL boundary against the open turn's prompt and command kind. */
export function applyClaudeTurnBoundary(turn: Turn, signal: ReturnType<typeof claudeRowSignals>[number]): { status: TurnEndStatus; error?: string } | undefined {
  if (!turn.open) return undefined;
  switch (signal.type) {
    case 'stop_blocked':
      turn.b = 1;
      return undefined;
    case 'compact_boundary':
      return turn.c ? { status: 'completed' } : undefined;
    case 'command_output':
      return turn.c ? { status: 'failed' } : turn.s ? { status: 'completed' } : undefined;
    case 'turn_end': {
      if (signal.promptId !== undefined && turn.p !== undefined && signal.promptId !== turn.p) return undefined;
      if (signal.reason === 'interrupted') return { status: 'cancelled' };
      if (signal.reason === 'stop_failure') return { status: 'failed', ...(signal.error ? { error: signal.error } : {}) };
      if (turn.c) return undefined;
      if (signal.reason === 'stop' && turn.b) { delete turn.b; return undefined; }
      return { status: 'completed' };
    }
    default: return undefined;
  }
}

/**
 * A write outside a commit (a turn mark, an activity state), made right after the commit of the row that
 * caused it. The commit's cursor lists them, so a read that stopped in between makes them again (G7).
 */
export type Op = ['end', string, TurnEndStatus, string, string?] | ['start', string, string] | ['act', string, string];

/** `mapRow`'s state between rows. Tool calls keep only what their result needs. */
export interface MapperSnapshot { n?: string; u?: string; q?: string; c?: Array<[string, ToolCall]>; k?: ClaudeTask[]; x?: ClaudeActivitiesState }

export interface QueueReceipt { nativeId: string; runId: string; commandId: string }

type CompactionChange = { id: string; at: string } & (
  { trigger: 'manual' | 'auto'; promptId?: string } | { status: 'failed' | 'stopped' }
);
type CompactionControl = { file: number; offset: number; inode?: number; probe: string; change: CompactionChange };

export interface ClaudeMainMetadata {
  firstHuman?: string;
  fromStart?: true;
  autoCheckUnchecked?: true;
  aiTitle?: string;
  customTitle?: string;
  goal?: SessionGoal | null;
  model?: string;
  fallback?: NativeModelFallback;
}
export interface LaneState { metadata?: ClaudeMainMetadata; meter?: ClaudeMeterCheckpoint; m: MapperSnapshot; t?: Turn; r?: string[]; d?: 1; x?: Op[]; parents?: Array<[string, string]>; q?: Array<{ key?: string; receipt?: QueueReceipt; dequeued?: 1; consumed?: 1 }>; compactions?: CompactionControl[] }

/** File `f` of the conversation's transcripts, read up to byte `o`; `i` and `p` are the inode and the bytes before `o` it was read with. */
export interface Cursor { v: 1; f: number; o: number; i?: number; p?: string; s: LaneState; lifecycle?: 1; imageSnapshots?: 1 }

/** Older cursors kept the previous mapper identity when output continued after a control-path stop. */
export function cursorTurn(state: LaneState): Turn | undefined {
  const turn = state.t;
  return turn && !turn.p && !turn.a && state.m.n && turn.k.startsWith('claude-turn:')
    && turn.k !== state.m.n && turn.k !== state.m.u ? { ...turn, p: state.m.n, a: 1 } : turn;
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function decode(cursor: string | null): Cursor | undefined {
  if (cursor === null) return undefined;
  try {
    const value = JSON.parse(cursor) as Cursor;
    return value?.v === 1 && Number.isSafeInteger(value.f) && value.f >= 0 && Number.isSafeInteger(value.o) && value.o >= 0 && record(value.s) ? value : undefined;
  } catch { return undefined; }
}

export const fresh = (f: number, o: number): Cursor => ({ v: 1, f, o, s: { m: {} }, lifecycle: 1, imageSnapshots: 1 });

/** Whether `path` is still the file `cursor` was read from, as it was: Claude only appends (G8). Unknown files pass. */
export async function sameFile(path: string | undefined, cursor: Cursor | undefined): Promise<boolean> {
  if (!path || !cursor || (cursor.o === 0 && cursor.i === undefined)) return true;
  const handle = await openFile(path);
  if (!handle) return true;
  try {
    const { ino, size } = await handle.stat();
    if (cursor.i !== undefined && cursor.i !== ino) return false;
    if (size < cursor.o) return false;
    if (!cursor.p) return true;
    const probe = Buffer.from(cursor.p, 'base64');
    return (await readRange(handle, cursor.o - probe.length, cursor.o)).equals(probe);
  } finally { await handle.close(); }
}

/** The calls a result may still answer, holding only the input fields a result reads (`mapRow`, `launchOf`). */
export class OpenCalls extends Map<string, ToolCall> {
  override set(id: string, call: ToolCall): this {
    const input: Record<string, unknown> = {};
    for (const key of ['file_path', 'subject', 'taskId', 'status', 'description', 'command', 'skill', 'task_id', 'shell_id']) {
      const value = call.input[key];
      if (typeof value === 'string') input[key] = value.length > CALL_TEXT ? value.slice(0, CALL_TEXT) : value;
    }
    const matchInput = call.matchInput === null ? undefined : call.matchInput ?? (call.runId && Buffer.byteLength(JSON.stringify(call.input)) <= CALL_TEXT ? call.input : undefined);
    this.delete(id);
    super.set(id, { name: call.name, input, ...(matchInput ? { matchInput } : {}), ...(call.runId ? { runId: call.runId } : {}), ...(call.nativeTurnId ? { nativeTurnId: call.nativeTurnId } : {}), ...(call.matchTurn ? { matchTurn: call.matchTurn } : {}) });
    while (this.size > OPEN_CALLS) this.delete(this.keys().next().value!);
    return this;
  }
}

/** One line: unparsed when its type leads it and is one that maps to nothing, `undefined` when it is not a row. */
export function parseLine(bytes: Buffer): ClaudeRow | undefined {
  return parseLineText(bytes.toString('utf8'));
}

export function parseLineText(value: string): ClaudeRow | undefined {
  const type = leadingRowType(value.slice(0, 64));
  if (type && !MAPPED_TYPES.has(type)) return undefined;
  const text = value.trimEnd();
  if (!text) return undefined;
  try { return parseRow(text); } catch { return undefined; }
}

export async function readRange(handle: FileHandle, from: number, to: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(Math.max(0, to - from));
  let filled = 0;
  while (filled < buffer.length) {
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, from + filled);
    if (!bytesRead) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

export async function openFile(path: string): Promise<FileHandle | undefined> {
  let handle: FileHandle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    if ((await handle.stat()).isFile()) return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
  return undefined;
}

/**
 * One read of one lane from its cursor. Rows go out in commits; a row that ends or opens a turn or changes
 * an activity is committed at once and its other writes follow, listed in that commit's cursor.
 */
export class LaneRead {
  private events: NativeWorkbenchEvent[] = [];
  private ops: Op[] = [];
  private readonly mapper: MapperState;
  private turn?: Turn;
  private recent: string[];
  /** A subagent's round has given its answer: a message from the agent leading it starts the next one. */
  private settled: boolean;
  private f: number;
  private o: number;
  private ino?: number;
  private snapshotFile?: ReturnType<typeof imageSnapshotFile>;
  private readonly imageSnapshots?: 1;
  private readonly lifecycle?: 1;
  private readonly metadata: ClaudeMainMetadata;
  private readonly meter?: ClaudeStepMeter;
  private readonly firstHumanAllowed: boolean;
  private probe: Buffer;
  private queuedInputs: NonNullable<LaneState['q']>;
  /** Controls accepted by the scratch reader, waiting to be replayed by this main reader. */
  private readonly compactions: CompactionControl[];
  private readonly parents: Map<string, string>;

  /** Takes up the serving main lane after reading what is already on disk. */
  static async afterDrain(source: ClaudeTranscriptSource, writer: LaneWriter): Promise<LaneRead | undefined> {
    const identity = source.identity();
    await source.pullMainTail(writer);
    if (source.identity() !== identity) return undefined;
    if (writer.scratch && (decode(writer.cursor)?.s.compactions?.length ?? 0) >= RETAIN_ENDED) {
      // Usually the next followed pull has caught up before control runs again. If import has
      // fallen behind, keep accepted controls and make room before acknowledging another one.
      const deadline = AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
      while (writer.scratch && (decode(writer.cursor)?.s.compactions?.length ?? 0) >= RETAIN_ENDED) {
        const previous = writer.cursor;
        await source.pull(writer, deadline);
        deadline.throwIfAborted();
        if (source.identity() !== identity) return undefined;
        if (writer.cursor === previous) throw new Error('Claude transcript import did not reach its queued compaction controls');
      }
    }
    const target = writer.scratch ?? writer;
    const cursor = decode(target.cursor);
    return cursor ? new LaneRead(source, target, cursor, true, target === writer ? undefined : writer) : undefined;
  }

  constructor(private readonly source: ClaudeTranscriptSource, private readonly w: LaneWriter, cursor: Cursor, private readonly main: boolean, private readonly importing?: LaneWriter, private readonly serving = true) {
    const { m, t, r, d, x } = cursor.s;
    this.metadata = cursor.s.metadata ?? {};
    this.firstHumanAllowed = !importing && (cursor.f === 0 && cursor.o === source.start(0) || this.metadata.fromStart === true);
    if (this.firstHumanAllowed && main) this.metadata.fromStart = true;
    this.meter = main && source.hooks.measurements ? new ClaudeStepMeter(false, cursor.s.meter) : undefined;
    this.lifecycle = cursor.lifecycle;
    const putBlob = source.hooks.putBlob;
    const tracker = m.x ? ClaudeActivities.restore(source.sessionId, { ...(putBlob ? { putBlob } : {}) }, m.x, { retainEnded: RETAIN_ENDED })
      : new ClaudeActivities(source.sessionId, { ...(putBlob ? { putBlob } : {}) }, { retainEnded: RETAIN_ENDED });
    // A subagent's lane tracks only its compactions (`MapperState.compactions`).
    const activities = main ? tracker : undefined;
    this.mapper = {
      ...(m.n ? { nativeTurnId: m.n } : {}), ...(m.u ? { turnId: m.u } : {}), ...(m.q ? { turnPromptId: m.q } : {}), turnAt: '',
      modelFallback: this.metadata.fallback, calls: new OpenCalls((m.c ?? []).map(([id, call]) => [id, { ...call, matchInput: call.matchInput ?? null }])), tasks: new Map((m.k ?? []).map(task => [task.id, task])), ...(main ? { activities: tracker } : { compactions: tracker }),
    };
    if (t) this.turn = { ...cursorTurn(cursor.s)! };
    this.recent = r ?? [];
    this.settled = d === 1;
    this.f = cursor.f;
    this.o = cursor.o;
    this.imageSnapshots = cursor.imageSnapshots;
    if (cursor.i !== undefined) this.ino = cursor.i;
    this.probe = cursor.p ? Buffer.from(cursor.p, 'base64') : EMPTY;
    this.ops = x ?? [];
    this.queuedInputs = cursor.s.q ?? [];
    this.compactions = cursor.s.compactions ?? [];
    this.parents = new Map(cursor.s.parents ?? []);
    // A prior reader may have persisted this launch before its identity became ambiguous. Retire
    // only the activity, retaining the actual Skill call/result, and keep cursor state in sync.
    const invalid = activities?.list().filter(activity => source.invalidAgentActivity(activity)) ?? [];
    if (invalid.length) {
      for (const activity of invalid) activities!.forgetAgent(activity.id);
      const ids = new Set(invalid.map(activity => activity.id));
      this.ops = this.ops.filter(op => op[0] !== 'act' || !ids.has(op[1]));
      w.transaction(() => {
        w.commit({ events: [], retire: [...ids], cursor: this.encode() });
        for (const id of ids) w.activities.forget(id);
      });
    }
  }

  /** Reads `files` from the cursor on, about `limit` bytes of them; `done` once the last one is read to its end. */
  async run(files: ReadonlyArray<string | undefined>, limit: number, signal?: AbortSignal): Promise<{ done: boolean; read: number }> {
    if (signal?.aborted) return { done: false, read: 0 };
    // What the last commit listed is made again (each write is idempotent), then the activities still running are put
    // into the writer's ledger, so a stop can find them. One the mapping ended (`settle`) stays ended.
    this.apply();
    for (const activity of this.mapper.activities?.list() ?? []) if (activity.status === 'running') this.w.activities.apply(activity);
    let read = 0, done = false;
    for (;;) {
      const path = this.f < files.length ? files[this.f] : undefined;
      const last = this.f >= files.length - 1;
      if (path) {
        const file = await this.file(path, limit - read, signal);
        read += file.read;
        if (signal?.aborted) return { done: false, read };
        if (!file.eof) break;
      }
      if (this.compactions[0]?.file === this.f) this.compactionPositionChanged();
      if (last) { done = true; break; }
      this.f += 1;
      this.queuedInputs = [];
      this.o = this.main ? this.source.start(this.f) : 0;
      this.ino = undefined;
      this.probe = EMPTY;
    }
    this.flush();
    return { done, read };
  }

  /** The round still open ends: the subagent's metadata says it is over, or the CLI is gone. */
  finish(status: TurnEndStatus, at: string, error?: string): void {
    if (!this.turn?.open) return;
    this.end(status, at, error);
    this.flush();
    this.apply();
    this.flush();
  }

  /**
   * What no row of a lane read to its end says, written as a row's writes are (G7, G10) and kept in the mapping's
   * state, so a later read does not bring a running state back: a background subagent its metadata calls finished or
   * stopped, the tail of an ended task's output file (read once), and with the CLI gone (`exited`) the activities
   * and the turn it left open, ended when it was found gone.
   */
  async settle(metas: readonly SubagentMeta[], exited: string | undefined, outputs = true): Promise<void> {
    const activities = this.mapper.activities;
    if (!activities) return;
    for (const meta of metas) {
      const id = activityId('claude', meta.agentId);
      if (meta.background && (meta.finished || meta.stopped) && activities.ended(id, meta.stopped ? 'stopped' : 'completed', meta.at)) this.ops.push(['act', id, meta.at]);
    }
    const owed = outputs ? activities.owedOutputs() : [];
    for (const [id, path] of owed) {
      const text = await readTaskOutputTail(path);
      const at = activities.get(id)?.endedAt ?? NO_TIME;
      if (activities.outputRead(id, text, at)) this.ops.push(['act', id, at]);
    }
    if (exited) {
      for (const activity of activities.list()) if (isLiveActivity(activity) && activities.ended(activity.id, 'unknown', exited)) this.ops.push(['act', activity.id, exited]);
      this.end('interrupted', exited);
    }
    if (!this.ops.length && !owed.length) return;
    this.flush();
    this.apply();
    this.flush();
  }

  /** See `ClaudeTranscriptSource.compactionHooked`. */
  compactionHooked(id: string, trigger: 'manual' | 'auto', at: string, promptId?: string): 'ended' | undefined {
    return this.compactionControl({ id, trigger, at, promptId });
  }

  /** See `ClaudeTranscriptSource.settleCompactions`. */
  settleCompactions(ids: readonly string[], status: 'failed' | 'stopped', at: string): void {
    for (const id of ids) this.compactionControl({ id, status, at });
  }

  private compactionControl(change: CompactionChange): 'ended' | undefined {
    const applied = this.applyCompaction(change);
    if (applied !== true) return applied === 'ended' ? applied : undefined;
    const importing = this.importing;
    if (importing) {
      // Carry accepted controls across promotion. Checkpoint both cursors together so a restarted
      // reader can finish the scratch activity write and replay the same control in the main lane.
      this.w.transaction(() => {
        const cursor = decode(importing.cursor) ?? fresh(0, 0);
        const control = { file: this.f, offset: this.o, inode: this.ino, probe: this.probe.toString('base64'), change };
        const pending = cursor.s.compactions ??= [];
        if (pending.length >= RETAIN_ENDED) throw new Error('Claude transcript still has too many queued compaction controls');
        pending.push(control);
        importing.commit({ events: [], cursor: JSON.stringify(cursor) });
        this.flush();
      });
    } else this.flush();
    this.apply();
    this.flush();
    return undefined;
  }

  private applyCompaction(change: CompactionChange): boolean | 'ended' {
    const activities = this.mapper.activities;
    if (!activities) return false;
    const { id, at } = change;
    if ('status' in change) {
      const activity = this.w.activities.get(id);
      if (!canSettleCompaction(activity) || !activities.ended(id, change.status, at)) return false;
    } else {
      if (activities.compactionFinishedSince(id, change.trigger, at, change.promptId)) return 'ended';
      const wasHeld = activities.heldCompactionId === id;
      if (!activities.compactionHooked(id, change.trigger, at, this.mapper.turnId, change.promptId).length) {
        // A hook held for its prompt changes the cursor without writing an activity yet.
        return !wasHeld && activities.heldCompactionId === id;
      }
    }
    this.ops.push(['act', id, at]);
    return true;
  }

  private replayCompactions(): void {
    for (;;) {
      const control = this.compactions[0];
      if (control?.file !== this.f || control.offset > this.o) return;
      if (control.offset !== this.o || control.inode !== this.ino || control.probe !== this.probe.toString('base64')) this.compactionPositionChanged();
      this.compactions.shift();
      this.applyCompaction(control.change);
      // Keep same-offset starts and ends ordered, and checkpoint each removal with its mapper state.
      this.flush();
      this.apply();
    }
  }

  private compactionPositionChanged(): never {
    // A queued control is fenced by the same physical transcript as the scratch cursor.
    this.w.rebuild('identity-changed');
    throw new AppError('NATIVE_HISTORY_CHANGED', 'The Claude Code conversation history changed before its compaction could be imported', 409);
  }

  private async file(path: string, budget: number, signal?: AbortSignal): Promise<{ eof: boolean; read: number }> {
    this.snapshotFile = imageSnapshotFile(path, this.w.lane);
    let read = 0, since = performance.now();
    const deadline = AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
    const scanSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      const stamp = await captureTranscriptFile(path).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (!stamp) return { eof: true, read };
      scanSignal.throwIfAborted();
      const changed = () => new AppError('NATIVE_HISTORY_CHANGED', 'The Claude Code conversation history changed while reading', 409);
      if ((this.ino !== undefined && this.ino !== stamp.ino) || this.o > stamp.size) throw changed();
      if (this.probe.length) {
        for await (const bytes of transcriptChunks(path, { stamp, start: this.o - this.probe.length, end: this.o, signal: scanSignal, allowAppend: true })) {
          if (!bytes.equals(this.probe)) throw changed();
        }
      }
      this.ino = stamp.ino;
      const inputs = this.main && !this.serving
        ? this.source.fencedInputs(this.f).filter(input => input.offset >= this.o && input.offset <= stamp.size
          && (input.inode === undefined || input.inode === stamp.ino)) : [];
      let inputIndex = 0;
      const placeInputs = (offset: number) => {
        while (inputIndex < inputs.length && inputs[inputIndex]!.offset <= offset) {
          this.flush();
          const input = inputs[inputIndex++]!;
          this.w.inputSent(input.runId, input.commandId, input.at);
        }
      };
      this.replayCompactions();
      for (;;) {
        const batch = await transcriptBatch(path, this.o, Math.min(budget - read, READ_CHUNK), scanSignal, () => true, { stamp, probeBytes: PROBE_BYTES });
        for (const line of batch.lines) {
          scanSignal.throwIfAborted();
          const type = line.prefix !== undefined ? leadingRowType(line.prefix) : undefined;
          const row = line.text !== undefined ? parseLineText(line.text)
            : type && !MAPPED_TYPES.has(type) ? undefined : await projectOversizedClaudeRow(path, stamp, line, scanSignal);
          scanSignal.throwIfAborted();
          placeInputs(line.start);
          this.line(row, line.start, line.end, line.tail!);
          if (this.compactions.length) this.replayCompactions();
          read += line.end - line.start;
          if (performance.now() - since > STEP_MS) { await giveWay(); since = performance.now(); }
        }
        if (batch.eof || read >= budget) {
          placeInputs(this.o);
          return { eof: batch.eof, read };
        }
      }
    } catch (error) {
      if (signal?.aborted) return { eof: false, read };
      throw error;
    }
  }

  private line(row: ClaudeRow | undefined, start: number, end: number, tail: Buffer): void {
    if (row) { if (this.main) this.mainRow(row, start, end - start); else this.childRow(row, start, end - start); }
    this.o = end;
    this.probe = tail.length === PROBE_BYTES ? tail : Buffer.concat([this.probe, tail]).subarray(-PROBE_BYTES);
    if (this.ops.length) { this.flush(); this.apply(); }
    else if (this.events.length >= COMMIT_EVENTS) this.flush();
  }

  private mainRow(row: ClaudeRow, start: number, length: number): void {
    if (row.isSidechain === true || row.agentId !== undefined) return;
    if (row.type === 'ai-title' && typeof row.aiTitle === 'string') this.metadata.aiTitle = row.aiTitle;
    if (row.type === 'custom-title' && typeof row.customTitle === 'string') this.metadata.customTitle = row.customTitle;
    const goal = claudeGoalChange(this.metadata.goal ?? undefined, row);
    if (goal !== undefined) this.metadata.goal = goal;
    const m = this.mapper;
    const clear = isClearCommandRow(row);
    const signals = claudeRowSignals(row, this.parents, this.turn?.open ? this.turn.p : undefined);
    const prompt = signals.find(signal => signal.type === 'prompt');
    // The CLI's interruption marker names the prompt it ends: it closes a turn and never opens one.
    const marker = signals.some(signal => signal.type === 'turn_end' && signal.reason === 'interrupted');
    const before = m.turnId;
    const { visible, activities, uuid, at } = this.map(row, start, length, signals, clear);
    if (m.turnId !== before && !marker && m.turnId) {
      const text = visible.find(event => event.type === 'user_message_chunk')?.data.content as { text?: unknown } | undefined;
      const typed = typeof text?.text === 'string' ? text.text : '';
      const compact = prompt?.type === 'prompt' && prompt.compact === true || /^\/compact(?:\s|$)/.test(typed);
      const slash = prompt?.type === 'prompt' && prompt.slash === true || typed.startsWith('/');
      const promptId = m.nativeTurnId ?? m.turnPromptId;
      this.open(m.nativeTurnId ?? m.turnId, uuid, at, start, { ...(promptId ? { p: promptId } : {}), ...(compact ? { c: 1 } : {}), ...(slash ? { s: 1 } : {}) });
    }
    if (signals.some(signal => signal.type === 'auto_mode_unchecked')) this.metadata.autoCheckUnchecked = true;
    if (this.firstHumanAllowed) this.metadata.firstHuman ??= firstHumanMessage(visible);
    this.metadata.fallback = m.modelFallback;
    const callPrompt = promptIdOf(row) ?? this.parents.get(typeof row.parentUuid === 'string' ? row.parentUuid : '');
    if (callPrompt) {
      for (const event of visible) {
        if (event.type !== 'tool_call' || typeof event.data.toolCallId !== 'string') continue;
        const call = m.calls.get(event.data.toolCallId);
        if (call) call.matchTurn = callPrompt;
      }
    }
    this.meter?.add(row, visible);
    const wasOpen = Boolean(this.turn?.open);
    this.place(visible, activities, uuid, at, start);
    // `/clear` and transcript-only rows (e.g. a resumed task-notification) never run a model turn.
    if ((clear && m.turnId !== before) || (!wasOpen && isTranscriptOnly(row) && this.turn?.open && this.turn.a === 1)) {
      this.end('completed', at);
    }
    for (const signal of signals) {
      const turn = this.turn;
      if (!turn?.open) break;
      const ended = applyClaudeTurnBoundary(turn, signal);
      if (ended) this.end(ended.status, at, ended.error);
    }
  }

  /** A subagent's row: its rounds are its turns, opened by its prompt or a wake after an answer, ended by the answer. */
  private childRow(row: ClaudeRow, start: number, length: number): void {
    const m = this.mapper;
    const before = m.turnId;
    const uuid = typeof row.uuid === 'string' ? row.uuid : `line-${start}`;
    if (this.settled && subagentWake(row)) { m.turnId = `claude-turn:${uuid}`; this.settled = false; }
    const settles = subagentSettles(row);
    if (settles !== undefined) this.settled = settles;
    const marker = row.type === 'user' && claudeRowOwesStep(row) === false;
    const { visible, activities, at } = this.map(row, start, length);
    if (m.turnId !== before && !marker && m.turnId) this.open(m.turnId, uuid, at, start, {});
    this.place(visible, activities, uuid, at, start);
    const failure = claudeApiFailure(row);
    if (failure && this.turn?.open) this.end('failed', at, failure);
    else if (marker && this.turn?.open) this.end('cancelled', at);
    else if (settles === true && this.turn?.open) this.end('completed', at);
  }

  private map(row: ClaudeRow, start: number, length: number, signals: ReturnType<typeof claudeRowSignals> = [], clear = false) {
    const uuid = typeof row.uuid === 'string' ? row.uuid : `line-${start}`;
    const at = typeof row.timestamp === 'string' ? row.timestamp : NO_TIME;
    // The conversation's hooks match its own input and belong to the main lane; what a command changed is looked up
    // by its call, in a subagent's lane as well.
    const hooks = this.main ? { ...this.source.hooks, onModel: (model: string) => { this.metadata.model = model; } } : { observedChanges: this.source.hooks.observedChanges, fileSnapshots: this.source.hooks.fileSnapshots };
    const imageSnapshotRef = row.type === 'user' && Array.isArray(row.message?.content) ? this.snapshotFile?.(start, length) : undefined;
    // Queuing/consuming an input is a receipt, not an execution boundary. In particular an input
    // absorbed mid-turn must not open an anonymous turn or close the turn still producing output.
    if (this.main && row.type === 'queue-operation' && row.isSidechain !== true && row.agentId === undefined) {
      const text = typeof row.content === 'string' ? row.content : undefined;
      const key = text === undefined ? undefined : queueKey(text);
      const rawKey = text === undefined ? undefined : legacyQueueKey(text);
      let index = row.operation === 'remove' && key
        ? this.queuedInputs.findIndex(input => !input.consumed && !input.dequeued && (input.key === key || input.key === rawKey))
        : -1;
      if (row.operation === 'remove' && index < 0) index = this.queuedInputs.findIndex(input => !input.consumed && !input.dequeued && input.key === undefined);
      if (row.operation === 'dequeue') index = this.queuedInputs.findIndex(input => !input.consumed && !input.dequeued);
      const receipt = index >= 0 ? this.queuedInputs[index]!.receipt : undefined;
      const events = (this.source.hooks.queuedInput?.(row, {
        offset: start, ...(this.ino !== undefined ? { inode: this.ino } : {}), ...(receipt ? { receipt } : {}),
        ...(this.turn?.open ? { turnId: this.turn.k } : {}),
      }) ?? [])
        .filter(event => event.type !== 'native_input_receipt' || !this.queuedInputs.some(input => input.receipt?.commandId === event.data.commandId && input.receipt?.nativeId !== event.nativeId));
      this.events.push(...events);
      if (row.operation === 'enqueue') {
        const accepted = events.find(event => event.type === 'native_input_receipt' && event.runId && typeof event.data.commandId === 'string');
        this.queuedInputs.push({ ...(key ? { key } : {}), ...(accepted ? { receipt: { nativeId: accepted.nativeId, runId: accepted.runId!, commandId: accepted.data.commandId as string } } : {}) });
      } else if (index >= 0 && row.operation === 'dequeue') this.queuedInputs[index]!.dequeued = 1;
      else if (index >= 0) this.consumeQueuedInput(index);
      else if (row.operation === 'popAll') {
        for (let index = this.queuedInputs.length - 1; index >= 0; index -= 1) if (!this.queuedInputs[index]!.consumed) this.consumeQueuedInput(index);
      }
    }
    const visible: Array<Omit<NativeWorkbenchEvent, 'sequence'>> = [];
    const activities: string[] = [];
    for (const event of mapRow(row, start, this.source.session(), this.mapper, imageSnapshotRef ? { ...hooks, imageSnapshotRef } : hooks, !this.main)) {
      const activity = activityOfEvent(event);
      if (!activity) visible.push(event);
      else if (this.source.invalidAgentActivity(activity)) this.mapper.activities?.forgetAgent(activity.id);
      else if (!activities.includes(activity.id)) activities.push(activity.id);
    }
    if (this.main && row.type === 'user') {
      const prompt = visible.find(event => event.type === 'user_message_chunk');
      if (clear) {
        if (prompt) {
          const commandId = this.source.commandForClear(row, this.f);
          if (commandId) prompt.data.commandId = commandId;
        }
        return { visible, activities, uuid, at };
      }
      const content = prompt?.data.content as { text?: unknown } | undefined;
      // Notifications and hidden peer prompts consume the native queue too; their message
      // need not render as a human bubble. Use the same classification that opened the turn.
      if (prompt || signals.some(signal => signal.type === 'prompt') || visible.some(event => event.type === 'task_notification')) {
        const rawText = rowText(record(row.message)?.content);
        const key = typeof content?.text === 'string' ? queueKey(content.text) : undefined;
        const legacyContentKey = typeof content?.text === 'string' ? legacyQueueKey(content.text) : undefined;
        const legacyRawKey = rawText ? legacyQueueKey(rawText) : undefined;
        const index = this.queuedInputs.findIndex(input => !input.consumed && input.dequeued);
        const input = this.queuedInputs[index];
        if (input) {
          if (prompt) {
            const matched = input.key !== undefined && (input.key === key || input.key === legacyRawKey || input.key === legacyContentKey);
            // The durable queue order is authoritative over a runtime's provisional text claim.
            const { commandId: _claim, ...data } = prompt.data;
            prompt.data = { ...data, ...(matched && input.receipt ? { commandId: input.receipt.commandId } : {}) };
          }
          this.consumeQueuedInput(index);
        }
      }
    }
    return { visible, activities, uuid, at };
  }

  /** Retain recent command claims until the dispatcher has durably observed their receipts. */
  private consumeQueuedInput(index: number): void {
    const input = this.queuedInputs[index]!;
    if (input.receipt) input.consumed = 1;
    else this.queuedInputs.splice(index, 1);
    if (this.queuedInputs.filter(input => input.consumed).length > QUEUE_RECEIPTS) {
      this.queuedInputs.splice(this.queuedInputs.findIndex(input => input.consumed), 1);
    }
  }

  /** Puts a row's events into the turn they belong to (G3), and lists the activity states it changed (G10). */
  private place(visible: ReadonlyArray<Omit<NativeWorkbenchEvent, 'sequence'>>, activities: readonly string[], uuid: string, at: string, start: number): void {
    // Anything shown after its turn ended (a late result, work after an answer) opens a turn of its own (G6).
    if (visible.length && !this.turn?.open) {
      const promptId = this.mapper.nativeTurnId ?? this.mapper.turnPromptId;
      this.open(`claude-turn:${uuid}`, uuid, at, start, { a: 1, ...(promptId ? { p: promptId } : {}) });
    }
    const turn = this.turn;
    if (turn) {
      if (visible.some(event => ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(event.type))) turn.output = 1;
      for (const event of visible) this.events.push({ ...event, ...(turn.a && event.runId === this.mapper.turnId ? { runId: turn.k } : {}), sequence: 0, nativeTurnId: turn.k });
    }
    if (!activities.length) return;
    if (turn?.open) this.ops.push(['start', turn.k, at]);
    for (const id of activities) this.ops.push(['act', id, at]);
  }

  /** Turn `key` begins with this row; the turn before it ends here if nothing ended it (a prompt after a prompt). */
  private open(key: string, uuid: string, at: string, start: number, flags: Pick<Turn, 'p' | 'c' | 's' | 'a'>): void {
    if (key === this.turn?.k && this.turn.open) return;
    const unique = key === this.turn?.k || this.recent.includes(key) ? `claude-turn:${uuid}` : key;
    if (this.turn?.open) {
      const prior = !this.serving ? this.w.scratch?.turnEnd(this.turn.k) : undefined;
      this.end(prior?.status ?? 'completed', prior?.at ?? at, prior?.error);
    }
    this.turn = { k: unique, open: true, ...flags, ...(this.main ? { file: this.f, offset: start } : {}) };
    this.recent = [...this.recent, unique].slice(-RECENT_TURNS);
    if (this.main) this.source.live?.opened(unique);
  }

  private end(status: TurnEndStatus, at: string, error?: string): void {
    if (!this.turn?.open) return;
    this.ops.push(error ? ['end', this.turn.k, status, at, error] : ['end', this.turn.k, status, at]);
    this.turn.open = false;
  }

  /** Commits the rows read so far with the cursor after them, and the writes still to make. */
  private flush(): void {
    if (this.meter) {
      const ended = this.turn?.open !== true;
      const steps = this.meter.takeSteps();
      if (steps.length) this.source.hooks.measurements?.(steps, ended, this.serving);
    }
    const cursor = this.encode();
    // A text block the screen drafted is taken back in the commit that writes it, so the two never show together.
    const retire = this.main && this.events.length ? this.source.live?.committed(this.events) : undefined;
    if (this.events.length || cursor !== this.w.cursor) this.w.commit({ events: this.events, cursor, ...(retire?.length ? { retire } : {}) });
    const committed = this.events;
    this.events = [];
    if (this.main && this.serving && committed.length) this.source.hooks.mainChanged?.(committed);
    if (this.main && this.serving && this.source.hooks.queueReceipt) {
      const prefix = `claude:${this.source.session().nativeSessionId}:queue:`;
      for (const event of committed) {
        if (event.type === 'native_input_receipt' && event.nativeId.startsWith(prefix)) this.source.hooks.queueReceipt(event);
      }
    }
  }

  /** Makes the writes the last commit listed. */
  private apply(): void {
    for (const op of this.ops) {
      if (op[0] === 'end') this.w.turnEnded(op[1], op[2], op[3], op[4]);
      else if (op[0] === 'start') this.w.turnStarted(op[1], op[2]);
      else {
        const activity: NativeActivity | undefined = (this.mapper.activities ?? this.mapper.compactions)?.get(op[1]);
        const when = new Date(op[2]);
        if (activity) this.w.activities.apply(activity, Number.isFinite(when.getTime()) ? when : undefined);
      }
    }
    this.ops = [];
  }

  private encode(): string {
    const m = this.mapper;
    const mapper: MapperSnapshot = {
      ...(m.nativeTurnId ? { n: m.nativeTurnId } : {}), ...(m.turnId ? { u: m.turnId } : {}), ...(m.turnPromptId ? { q: m.turnPromptId } : {}),
      ...(m.calls.size ? { c: [...m.calls] } : {}), ...(m.tasks.size ? { k: [...m.tasks.values()] } : {}),
      ...(m.activities ?? m.compactions ? { x: (m.activities ?? m.compactions)!.state() } : {}),
    };
    const state: LaneState = {
      m: mapper, ...(this.main ? { metadata: this.metadata } : {}), ...(this.meter ? { meter: this.meter.checkpoint() } : {}), ...(this.turn ? { t: this.turn } : {}), ...(this.recent.length ? { r: this.recent } : {}),
      ...(this.settled ? { d: 1 as const } : {}), ...(this.ops.length ? { x: this.ops } : {}),
      ...(this.queuedInputs.length ? { q: this.queuedInputs } : {}),
      ...(this.parents.size ? { parents: [...this.parents] } : {}),
      ...(this.compactions.length ? { compactions: this.compactions } : {}),
    };
    const cursor: Cursor = { v: 1, f: this.f, o: this.o, ...(this.ino !== undefined ? { i: this.ino } : {}), ...(this.probe.length ? { p: this.probe.toString('base64') } : {}), s: state, lifecycle: this.lifecycle, imageSnapshots: this.imageSnapshots };
    return JSON.stringify(cursor);
  }
}

/**
 * Locate recent complete records with one bounded read. Prefer a prompt boundary, and use the
 * inherited-history floor when the whole current file suffix fits in the window.
 */
export async function tailStart(path: string, floor: number, signal?: AbortSignal): Promise<number> {
  if (signal?.aborted) return floor;
  const handle = await openFile(path);
  if (!handle) return floor;
  try {
    const { size } = await handle.stat();
    if (size - floor <= PULL_BYTES) return floor;
    const from = Math.max(floor, size - PULL_BYTES);
    const window = await readRange(handle, from, size);
    if (signal?.aborted) return floor;
    let rows = 0, bytes = 0, earliest: number | undefined;
    let since = performance.now();
    for (let end = window.lastIndexOf(0x0a); end > 0;) {
      if (performance.now() - since > STEP_MS) { await giveWay(); since = performance.now(); }
      if (signal?.aborted) return floor;
      const begin = window.lastIndexOf(0x0a, end - 1) + 1;
      if (begin === 0) break; // from can point into the middle of a record.
      const line = window.subarray(begin, end + 1);
      end = begin - 1;
      // Large request bodies do not help find a turn boundary.
      const type = leadingRowType(line.subarray(0, 1024).toString('utf8'));
      if (type === 'assistant') { rows += 1; bytes += line.length; continue; }
      if (type && type !== 'user') continue;
      const row = parseLine(line);
      if (!row || row.isSidechain === true || row.agentId !== undefined || row.type !== 'user') continue;
      rows += 1;
      bytes += line.length;
      if (!claudeRowSignals(row).some(signal => signal.type === 'prompt')) continue;
      earliest = from + begin;
      if (rows >= TAIL_ROWS || bytes >= TAIL_BYTES) break;
    }
    // A single large turn may begin outside this window. Start at a complete record and let the
    // background import recover its earlier context before promoting the canonical history.
    return earliest ?? from + (window.indexOf(0x0a) < 0 ? window.length : window.indexOf(0x0a) + 1);
  } finally { await handle.close(); }
}
