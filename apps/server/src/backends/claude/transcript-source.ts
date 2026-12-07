import { stat } from 'node:fs/promises';
import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { transcriptBatch } from '../shared/transcript-batch.js';
import { captureTranscriptFile, transcriptLines, type TranscriptFileStamp, type TranscriptLine } from '../shared/transcript-file.js';
import type { ClaudeStepMeasurement } from './step-meter.js';
import type { NativeActivity, NativeWorkbenchEvent, Run, Session } from '../../../../../packages/contracts/src/index.js';
import { activityId, activityOfEvent } from '../../journal/activity.js';
import { subagentMetaId, turnMetaId, type LaneWriter, type TranscriptSource, type TurnEndStatus } from '../../journal/ingest.js';
import { ClaudeActivities, type ClaudeActivitiesState } from './activity.js';
import { projectOversizedClaudeRow } from './context-transcript.js';
import { ClaudeSubagentDiscovery, type ClaudeSubagentMeta as SubagentMeta } from './subagents.js';
import { mapRow, readImageSnapshot, type ClaudeTranscriptHooks, type MapperState } from './row-mapper.js';
import { claudeApiFailure, claudeFailureText, claudeRowSignals, claudeSamePrompt, clip, imageSnapshotFile, isClaudeSyntheticPlaceholder, isClearCommandRow, isNotificationText, leadingRowType, MAPPED_TYPES, MAX_IMAGE_SNAPSHOT_ROW_BYTES, promptIdOf, string, subagentSettles, subagentWake, toolResultImages, toolResultsOf, type ClaudeRow } from './rows.js';
import { ClaudeLiveDrafts, type LiveDrift } from './live/drafts.js';
import type { ClaudeScreenFeed } from './live/feed.js';
import { LaneRead, NO_TIME, OpenCalls, PULL_BYTES, READ_CHUNK, RETAIN_ENDED, STEP_MS, applyClaudeTurnBoundary, cursorTurn, decode, fresh, giveWay, openFile, parseLineText, tailStart, readRange, record, sameFile, type Cursor, type QueueReceipt, type Turn } from './lane-read.js';

/*
 * Claude Code's transcript as the session journal reads it (docs/SYNC-V3.md, 写入契约). The CLI only
 * appends to `<projects>/<dir>/<sessionId>.jsonl`, so a lane's cursor is a byte offset into the file, the
 * file's identity (inode, and the bytes just before the offset) and what mapping a row needs from the
 * rows before it: the open turn, unanswered tool calls, the task plan and the system activities. Rows
 * are mapped by `mapRow`, the mapping the live view uses, so every entity is keyed by the row's own
 * `uuid` and content part and reading a line again writes nothing. Subagents are read from their own
 * `subagents/agent-<id>.jsonl` into a lane per spawning tool call.
 */

export interface ClaudeTranscriptSourceOptions {
  /** The workbench session the events are stamped with. */
  sessionId: string;
  /** Claude's session id now; a launch that had to start over gets a new one. */
  nativeSessionId(): string | undefined;
  /** The ids the conversation ran under before, oldest first: their transcripts lead it (`Session.previousNativeSessionIds`). */
  previousNativeSessionIds?(): readonly string[];
  /** The transcript file of a Claude session, once the CLI has written one. */
  locate(nativeSessionId: string): Promise<string | undefined>;
  /** How much of a Claude session's transcript a fork copied from its source (`Session.inheritedHistory`); it is not read. */
  inheritedBytes?(nativeSessionId: string): number;
  /** The validated path initially announced by this runtime's SessionStart hook. */
  reportedPath?(nativeSessionId: string): string | undefined;
  /** Calls `wake` when the CLI may have written something (a hook, the source poll); returns how to stop. */
  watch?(wake: () => void): () => void;
  /**
   * Since when the CLI writing the conversation is known to be gone, while it is: what it left open never ends on its
   * own. Undefined while it may be running, or nothing knows.
   */
  exited?(): string | undefined;
  /**
   * The CLI's terminal, looked at for the text block it is drawing before it writes it (`live/`). Without it the
   * conversation's text arrives a block at a time.
   */
  screen?: Pick<ClaudeScreenFeed, 'watch' | 'arm' | 'read'>;
  /** A draft its transcript text contradicted: the screen's layout has likely changed (`live/screen.ts`). */
  drift?(drift: LiveDrift): void;
  /** What a running conversation knows about its rows; nothing that acts on the CLI. */
  hooks?: Pick<ClaudeTranscriptHooks, 'additionalContext' | 'commandForUserMessage' | 'promptText' | 'putBlob' | 'observedChanges' | 'fileSnapshots'> & {
    /** Persisted input fences survive the runtime and the journal's read cursor. */
    inputRuns?: () => readonly Run[];
    inputPromptId?: (commandId: string) => string | undefined;
    mainChanged?: (events: readonly NativeWorkbenchEvent[]) => void;
    measurements?: (steps: ClaudeStepMeasurement[], ended: boolean, serving: boolean) => void;
    inputReceipt?: (event: NativeWorkbenchEvent) => void;
    /** Native input queue receipts use this file's durable byte boundary, never the model's response text. */
    queuedInput?: (row: ClaudeRow, position: { offset: number; inode?: number; receipt?: QueueReceipt; turnId?: string }) => NativeWorkbenchEvent[];
    queueReceipt?: (event: NativeWorkbenchEvent) => void;
  };
}

/** Receipt and repair scans use the same bounded projection as normal journal reads. */
function parseScannedRow(file: string, stamp: TranscriptFileStamp, line: TranscriptLine, signal?: AbortSignal, types = MAPPED_TYPES): ClaudeRow | undefined | Promise<ClaudeRow> {
  if (line.text !== undefined) return parseLineText(line.text);
  const type = leadingRowType(line.prefix ?? '');
  return type && !types.has(type) ? undefined : projectOversizedClaudeRow(file, stamp, line, signal);
}

const INPUT_ROWS = new Set(['user', 'queue-operation']);
const LATER_TURN_ROWS = new Set(['user', 'queue-operation', 'system']);
const CONVERSATION_ROWS = new Set(['user', 'assistant']);

/** Check only the current native transcript, including prompts sent outside Riffet. */
export async function hasClaudeConversation(path: string, session: Session): Promise<boolean> {
  const stamp = await captureTranscriptFile(path);
  const state: MapperState = { turnAt: '', calls: new Map(), tasks: new Map(), activities: new ClaudeActivities(session.id) };
  for await (const line of transcriptLines(path, { stamp, allowAppend: true })) {
    const row = await parseScannedRow(path, stamp, line, undefined, CONVERSATION_ROWS);
    if (!row || row.isSidechain === true || row.agentId !== undefined
      || (row.sessionId !== undefined && row.sessionId !== session.nativeSessionId)) continue;
    if (row.type === 'assistant' && row.message && row.isMeta !== true && !isClaudeSyntheticPlaceholder(row)) return true;
    if (row.type !== 'user') continue;
    if (claudeRowSignals(row).some(signal => signal.type === 'prompt' && !signal.slash)) return true;
    // Older transcripts can omit `origin` on a regular prompt. Read it with the same filters as history.
    const message = mapRow(row, line.start, session, state, {}).find(event => event.type === 'user_message_chunk');
    const text = message && promptText(message);
    if (text && !text.startsWith('/') && !text.startsWith('!')) return true;
  }
  return false;
}

/** What a receipt scan keeps of a transcript suffix, in file order: the CLI's queue moves and its prompt rows. */
type SuffixStep =
  | { op: 'enqueue'; offset: number; at: number; text?: string }
  | { op: 'dequeue' }
  | { op: 'popAll' }
  | { op: 'remove'; text?: string }
  /** `notification`: a task report the CLI took from its queue; it opens a turn or only settles background work. */
  | { op: 'prompt'; offset: number; event?: NativeWorkbenchEvent; notification?: true };

/** A human prompt of the suffix; `queued` when the CLI ran it from its queue, placed at the row that queued it. */
interface SuffixPrompt { event: NativeWorkbenchEvent; offset: number; at: number; queued?: true }

function promptText(event: Pick<NativeWorkbenchEvent, 'data'>): string | undefined {
  const text = (event.data.content as { text?: unknown } | undefined)?.text;
  return typeof text === 'string' ? text : undefined;
}

/**
 * The human prompts of a transcript suffix, each placed where the CLI took it in. A prompt the CLI ran
 * from its own input queue stands at the row that queued it: that is the position and time a dispatch
 * fence is compared with, and the prompt row itself may come long after a later send. What the queue
 * held when the suffix begins is not in it, so it is inferred first: a dequeue or remove the suffix's
 * own enqueues cannot answer took an input queued earlier, and that many unknown inputs are put ahead.
 * A prompt run from an unknown input, or whose text is not the one queued, is left out.
 */
function suffixPrompts(steps: readonly SuffixStep[]): SuffixPrompt[] {
  const replay = (unknown: number) => {
    const queue: Array<{ offset?: number; at?: number; text?: string; dequeued?: true }> = Array.from({ length: unknown }, () => ({}));
    const users: SuffixPrompt[] = [];
    let missing = 0;
    for (const step of steps) {
      if (step.op === 'enqueue') queue.push({ offset: step.offset, at: step.at, ...(step.text !== undefined ? { text: step.text } : {}) });
      else if (step.op === 'popAll') queue.length = 0;
      else if (step.op === 'dequeue') {
        const input = queue.find(item => !item.dequeued);
        if (input) input.dequeued = true; else missing += 1;
      } else if (step.op === 'remove') {
        let index = step.text === undefined ? -1 : queue.findIndex(item => !item.dequeued && item.text === step.text);
        if (index < 0) index = queue.findIndex(item => !item.dequeued && item.text === undefined);
        if (index >= 0) queue.splice(index, 1); else missing += 1;
      } else {
        // A task report and a person's message never take each other's queued entry: a report taken from the
        // queue just before a send would otherwise be paired with the sent prompt and leave it unconfirmed.
        const index = queue.findIndex(item => item.dequeued && (item.text === undefined || isNotificationText(item.text) === (step.notification === true)));
        const input = index >= 0 ? queue.splice(index, 1)[0] : undefined;
        const text = step.event && promptText(step.event);
        if (!step.event || text === undefined) continue;
        if (!input) users.push({ event: step.event, offset: step.offset, at: Date.parse(step.event.createdAt) });
        else if (input.offset !== undefined && input.text !== undefined && claudeSamePrompt(text, input.text)) {
          users.push({ event: step.event, offset: input.offset, at: input.at!, queued: true });
        }
      }
    }
    return { users, missing };
  };
  const first = replay(0);
  return first.missing ? replay(first.missing).users : first.users;
}

type InputReceipt = { event: NativeWorkbenchEvent; run: Run };
interface InputScan {
  nativeSessionId: string;
  key?: string;
  commands: Map<string, string>;
  receipts: InputReceipt[];
  stamp: { ino: number; size: number; mtimeMs: number };
  needsHistory?: boolean;
}

/**
 * The conversation's transcripts, read into its lanes: `main` from the session file (and, before it, the
 * files of the ids it ran under earlier), `sub:<toolCallId>` from each subagent's own file.
 */
export class ClaudeTranscriptSource implements TranscriptSource {
  /** Where each Claude session's file was found; a file that went is looked for again. */
  private readonly located = new Map<string, string>();
  /** Subagent metadata as last read, by file, and the lane writers handed out for the main writer of one generation. */
  private readonly discovery = new ClaudeSubagentDiscovery();
  private discoveryRead: Promise<{ path: string | undefined; metas: SubagentMeta[] }> = Promise.resolve({ path: undefined, metas: [] });
  private childrenTail = Promise.resolve(true);
  private prepared?: { path: string | undefined; metas: SubagentMeta[]; childrenDone: boolean; cursor: string | null; inputs?: InputScan };
  private childRead?: { generation: string; identity: string | undefined; abort: AbortController };
  private lanes?: { owner: LaneWriter; generation: string; writers: Map<string, LaneWriter>; bound: Map<string, { spawner: LaneWriter; info: string }>; read: Map<string, string> };

  private inputCommands = new Map<string, string>();
  private needsInputHistory = false;
  private clearRuns: readonly Run[] = [];
  private inputScan?: string;
  private runsByCommand = new Map<string, Run>();
  private readonly repairedInputs = new Set<string>();

  /** Drafts of the text the CLI draws, for the turns this process saw open. */
  readonly live?: ClaudeLiveDrafts;
  private liveStopped = false;

  constructor(private readonly options: ClaudeTranscriptSourceOptions) {
    if (options.screen) this.live = new ClaudeLiveDrafts({ sessionId: options.sessionId, clip: text => clip(text), ...(options.drift ? { report: options.drift } : {}) });
  }

  /** No more drafts from the screen in this process (an untested CLI's draft drifted); answers arrive block by block. */
  stopLive(): void { this.liveStopped = true; }

  get sessionId(): string { return this.options.sessionId; }
  get hooks(): NonNullable<ClaudeTranscriptSourceOptions['hooks']> {
    const hooks = this.options.hooks ?? {};
    return { ...hooks, promptText: (text, uuid) => {
      const command = uuid ? this.inputCommands.get(uuid) : undefined;
      const native = command ? this.runsByCommand.get(command)?.native : undefined;
      return native?.renderedText && native.renderedText !== native.input.text ? native.input.text : hooks.promptText?.(text);
    }, commandForUserMessage: hooks.inputRuns
      ? message => this.inputCommands.get(message.uuid)
      : hooks.commandForUserMessage };
  }

  /** Claude writes the local command to the file opened by the confirmed clear handoff. */
  commandForClear(row: ClaudeRow, fileIndex: number): string | undefined {
    const previous = this.options.previousNativeSessionIds?.() ?? [];
    const before = previous[fileIndex - 1];
    const after = previous[fileIndex] ?? this.options.nativeSessionId();
    const at = Date.parse(row.timestamp ?? '');
    if (!before || !after || row.sessionId !== after || !row.uuid || !Number.isFinite(at)) return undefined;
    const candidates = this.clearRuns.filter(run => {
      const native = run.native!;
      const timing = native.timings;
      if (native.nativeSessionId !== before || timing?.dispatchAt === undefined || at < timing.dispatchAt) return false;
      if (native.nativeMessageId && !native.nativeMessageId.endsWith(`:${row.uuid}:0`)) return false;
      return timing.inputSentAt === undefined
        ? native.delivery === 'dispatching'
        : run.state === 'completed' && at <= timing.inputSentAt;
    });
    if (candidates.length === 1) return candidates[0]!.commandId;
    return undefined;
  }

  /** Durable byte positions reinsert the app input before its echo during scratch promotion. */
  fencedInputs(file: number): Array<{ offset: number; inode?: number; runId: string; commandId: string; at: string }> {
    const id = [...(this.options.previousNativeSessionIds?.() ?? []), this.options.nativeSessionId()][file];
    return (this.options.hooks?.inputRuns?.() ?? []).flatMap(run => {
      const native = run.native;
      if (!id || native?.backendId !== 'claude' || native.nativeSessionId !== id || !native.nativeInputBoundary) return [];
      let fence: Record<string, unknown> | undefined;
      try { fence = record(JSON.parse(native.nativeInputBoundary)); } catch { return []; }
      const at = native.timings?.dispatchAt;
      if (fence?.type !== 'claude-transcript' || fence.nativeSessionId !== id
        || !Number.isSafeInteger(fence.offset) || (fence.offset as number) < 0
        || (fence.inode !== undefined && typeof fence.inode !== 'number')
        || at === undefined || !Number.isFinite(at)) return [];
      return [{ offset: fence.offset as number, inode: fence.inode as number | undefined,
        runId: run.id, commandId: run.commandId, at: new Date(at).toISOString() }];
    }).sort((a, b) => a.offset - b.offset || a.at.localeCompare(b.at));
  }

  identity(): string | undefined {
    const current = this.options.nativeSessionId();
    return current ? [...(this.options.previousNativeSessionIds?.() ?? []), current].join(' ') : undefined;
  }

  /** The `Session` the mapping stamps rows with; ids derive from the current Claude session. */
  session(): Session {
    return { id: this.options.sessionId, nativeSessionId: this.options.nativeSessionId(), updatedAt: NO_TIME } as Session;
  }

  invalidAgentActivity(activity: NativeActivity): boolean {
    return activity.task?.kind === 'agent' && Boolean(activity.toolCallId)
      && this.discovery.invalidates(activity.id.slice('claude:'.length), activity.toolCallId!);
  }

  /** The current native file is the only foreground read. Scratch serves while history catches up. */
  async pullMainTail(w: LaneWriter, signal?: AbortSignal): Promise<void> {
    const child = this.childRead;
    if (child && (child.generation !== w.generation || child.identity !== this.identity())) child.abort.abort();
    const files = await this.files();
    const current = files.at(-1);
    if (!current || signal?.aborted) return;
    const file = files.length - 1;
    const target = w.scratch ?? w;
    const cursor = decode(target.cursor);
    const importing = decode(w.cursor);
    if (cursor && !await sameFile(files[cursor.f], cursor) || importing && !await sameFile(files[importing.f], importing)) {
      child?.abort.abort();
      w.rebuild('identity-changed');
    }
    const runs = this.inputRuns();
    const scan = await this.scanInputs(w, current, runs, PULL_BYTES, signal);
    if (signal?.aborted) return;
    if (scan) this.acceptInputScan(scan);
    let serving = w.scratch ?? w;
    let next = decode(serving.cursor);
    if (serving === w) {
      const size = await stat(current).then(info => info.size);
      const floor = this.start(file);
      const farBehind = next && (next.f !== file || size - next.o > PULL_BYTES);
      if (!next || farBehind) {
        const start = await tailStart(current, floor, signal);
        if (signal?.aborted) return;
        if (start > (next?.f === file ? next.o : floor) || file > (next?.f ?? 0)) {
          serving = w.openScratch({ catchUp: Boolean(next) });
          next = fresh(file, start);
        } else next ??= fresh(file, start);
      }
    }
    next ??= fresh(file, await tailStart(current, this.start(file), signal));
    if (next.f !== file) return; // A pre-existing import can still be finishing an earlier native id.
    const reader = new LaneRead(this, serving, next, true, serving === w ? undefined : w);
    const result = await reader.run(files, Infinity, signal);
    if (result.done && !signal?.aborted) await reader.settle([], this.options.exited?.(), false);
    this.publishInputs(w, scan?.receipts ?? []);
    this.options.hooks?.mainChanged?.([]);
  }

  cancelBackground(): void { this.childRead?.abort.abort(); }

  async preparePull(w: LaneWriter, signal: AbortSignal): Promise<void> {
    const generation = w.generation;
    const identity = this.identity();
    const { path, metas } = await this.discover(signal);
    const inputs = path && this.needsInputHistory ? await this.scanInputs(w, path, this.options.hooks?.inputRuns?.() ?? [], Infinity, signal) : undefined;
    const abort = new AbortController();
    const child = { generation, identity, abort };
    const cursor = w.cursor;
    this.childRead = child;
    let childrenDone = false;
    try {
      if (w.generation !== generation || this.identity() !== identity || signal.aborted) abort.abort();
      else childrenDone = await this.readChildren(w, metas, PULL_BYTES, AbortSignal.any([signal, abort.signal]));
    } finally {
      if (this.childRead === child) this.childRead = undefined;
    }
    this.prepared = { path: abort.signal.aborted ? undefined : path, metas, childrenDone, cursor, inputs };
  }

  private discover(signal?: AbortSignal): Promise<{ path: string | undefined; metas: SubagentMeta[] }> {
    const read = this.discoveryRead.catch(() => undefined).then(async () => {
      const path = (await this.files()).at(-1);
      return { path, metas: path && !signal?.aborted ? await this.discovery.read(path, signal) : [] };
    });
    this.discoveryRead = read;
    return read;
  }

  async pull(w: LaneWriter, signal: AbortSignal): Promise<{ caughtUp: boolean }> {
    if (!this.prepared) await this.pullMainTail(w, signal);
    const files = await this.files();
    const current = files.at(-1);
    if (!current) return { caughtUp: true };
    if (signal.aborted) return { caughtUp: false };
    const prepared = this.prepared;
    this.prepared = undefined;
    if (prepared && prepared.path !== current) return { caughtUp: false };
    const { metas } = prepared ?? await this.discover(signal);
    if (signal.aborted) return { caughtUp: false };
    const scan = prepared?.inputs ?? (!prepared && this.needsInputHistory ? await this.scanInputs(w, current, this.inputRuns(), Infinity, signal) : undefined);
    let receipts: InputReceipt[] = [];
    if (scan && !signal.aborted) {
      const info = await stat(current);
      const currentRuns = new Map(this.inputRuns().map(run => [run.id, run.native]));
      const currentClaims = scan.receipts.every(({ event, run }) => {
        const native = currentRuns.get(run.id);
        return native?.nativeInputBoundary === run.native?.nativeInputBoundary
          && native?.nativeSessionId === scan.nativeSessionId
          && (native.nativeMessageId ? native.nativeMessageId === event.nativeId : !native.queueReleasedAt);
      });
      if (currentClaims && scan.stamp.ino === info.ino && scan.stamp.size === info.size && scan.stamp.mtimeMs === info.mtimeMs) {
        this.acceptInputScan(scan);
        receipts = scan.receipts;
      }
    }
    const { done } = await this.read(w, files, decode(w.cursor) ?? fresh(0, this.start(0)), PULL_BYTES, metas, signal, !w.scratch);
    const children = prepared ? prepared.childrenDone && (prepared.cursor === w.cursor || !metas.some(meta => meta.fork))
      : await this.readChildren(w, metas, PULL_BYTES, signal);
    this.publishInputs(w, receipts);
    this.options.hooks?.mainChanged?.([]);
    if (done && children && !signal.aborted && (!w.scratch || decode(w.cursor)?.o === decode(w.scratch.cursor)?.o)) {
      // Import and scratch have now observed the same bytes. Notify after promotion as well.
      w.promote();
      this.options.hooks?.mainChanged?.([]);
      await this.drawLive(w).catch(error => console.warn('[claude] live draft skipped', { sessionId: this.sessionId, error: error instanceof Error ? error.message : String(error) }));
    }
    return { caughtUp: done && children && !signal.aborted && !w.scratch };
  }

  watch(_w: LaneWriter, wake: () => void): () => void {
    const transcript = this.options.watch?.(wake);
    const screen = this.options.screen?.watch(wake);
    return () => { transcript?.(); screen?.(); };
  }

  /**
   * Drafts what the screen shows of the open turn past what the transcript has, once the transcript is read to its end;
   * takes back the drafts of turns that are over. Never on a lane being rebuilt: its open turn is not settled yet.
   */
  private async drawLive(w: LaneWriter): Promise<void> {
    const { live } = this, { screen } = this.options;
    if (!live || !screen || w.scratch || this.liveStopped) return;
    const turnId = this.activeTurn(w)?.turnId;
    const watching = live.watching(turnId);
    screen.arm(watching);
    const tail = watching ? await screen.read() : undefined;
    // The read may have let a commit in: the plan is for the turn open now.
    const plan = live.plan(this.activeTurn(w)?.turnId === turnId ? turnId : undefined, tail, new Date().toISOString(), id => {
      const end = w.turnEnd(id);
      return end?.status === 'failed' ? end : undefined;
    });
    // Kept text belongs to a turn that is over, perhaps behind a newer one: it goes in on its own, not moving the lane's turn.
    if (plan.kept.length) w.commit({ events: plan.kept, cursor: w.cursor, ended: true });
    if (plan.drafts.length || plan.retire.length) w.commit({ events: [], drafts: plan.drafts, retire: plan.retire, cursor: w.cursor });
  }

  async drain(w: LaneWriter): Promise<void> {
    await this.pullMainTail(w);
    const files = await this.files();
    const current = files.at(-1);
    if (!current) return;
    const { metas } = await this.discover();
    const serving = w.scratch ?? w;
    const cursor = decode(serving.cursor);
    if (cursor) await this.read(serving, files, cursor, Infinity, metas);
    await this.readChildren(w, metas, Infinity);
  }

  async settleTurnEnd(w: LaneWriter, end: { turnId: string; status: TurnEndStatus; at: string; error?: string }): Promise<boolean> {
    return (await this.endTurn(w, end.status, end.at, end.turnId, end.error)) !== undefined;
  }

  /**
   * Ends the turn rows go to, for the control path when the transcript will not (the CLI took a prompt back
   * without a row): reads what is on disk first (G6), and records the end in the cursor so a row read later
   * opens a turn of its own. With `promptId`, only if the open turn is that prompt's; without, whatever turn
   * is open, which only a caller that knows nothing will write to it may want (a CLI that is gone ends its
   * turn through `exited` instead). A lane nothing was read into has no turn to end. Returns the turn ended.
   */
  async endTurn(w: LaneWriter, status: TurnEndStatus, at: string, promptId?: string, error?: string): Promise<string | undefined> {
    await this.pullMainTail(w);
    const target = w.scratch ?? w;
    const cursor = decode(target.cursor);
    const turn = cursor && cursorTurn(cursor.s);
    if (!cursor || !turn?.open || (promptId !== undefined && turn.p !== promptId && turn.k !== promptId)) return undefined;
    cursor.s.t = turn;
    turn.open = false;
    target.transaction(() => {
      target.turnEnded(turn.k, status, at, error);
      target.commit({ events: [], cursor: JSON.stringify(cursor) });
    });
    return turn.k;
  }

  publishActivity(w: LaneWriter, activity: NativeActivity, options?: { restored?: boolean }): void {
    const lane = w.scratch ?? w;
    if (options?.restored) lane.activities.stopFailed(activity.id);
    else lane.transaction(() => {
      const applied = lane.activities.apply(activity);
      const cursor = decode(lane.cursor);
      const items = cursor?.s.m.x?.items;
      const index = items?.findIndex(item => item.id === activity.id) ?? -1;
      if (cursor && items && index >= 0) {
        items[index] = applied;
        lane.commit({ events: [], cursor: JSON.stringify(cursor) });
      }
    });
  }

  /** Records the PreCompact hook after the existing rows, so the boundary can complete the same activity. */
  async compactionHooked(w: LaneWriter, id: string, trigger: 'manual' | 'auto', at: string, promptId?: string): Promise<'ended' | undefined> {
    const reader = await LaneRead.afterDrain(this, w);
    return this.options.exited?.() ? undefined : reader?.compactionHooked(id, trigger, at, promptId);
  }

  /** Settles the named compactions still open after reading any boundary already on disk. */
  async settleCompactions(w: LaneWriter, ids: readonly string[], status: 'failed' | 'stopped', at: string): Promise<void> {
    if (!ids.length) return;
    const reader = await LaneRead.afterDrain(this, w);
    reader?.settleCompactions(ids, status, at);
  }

  /** A control-path end survives a missing JSONL marker; only that exact, already-read prompt is closed. */
  closedPrompt(w: LaneWriter, promptId: string): boolean {
    const state = decode((w.scratch ?? w).cursor)?.s;
    const turn = state && cursorTurn(state);
    return turn?.open === false && (turn.p === promptId || turn.k === promptId);
  }

  /** The execution grouping clients read, including continued output after a control-path end. */
  activeTurn(w: LaneWriter): { turnId: string; promptId?: string } | undefined {
    const state = decode((w.scratch ?? w).cursor)?.s;
    const turn = state && cursorTurn(state);
    return turn?.open ? { turnId: turn.k, ...(turn.p ? { promptId: turn.p } : {}) } : undefined;
  }

  /**
   * Read-only proof for `canReleaseAfterLaterTurn`: verifies no open turn remains in the serving lane,
   * the file was not truncated past any known fence on this inode, the uncertain run itself is absent
   * after its durable fence, and at least one independently attributed later human turn (either owned
   * by another Run or strictly after an earlier post-fence human prompt) ended via its own explicit
   * `turn_duration` / `stop_hook_summary` and is `completed` in the journal.
   */
  async hasLaterCompletedTurn(w: LaneWriter, run: Run): Promise<boolean> {
    const native = run.native;
    const nativeSessionId = this.options.nativeSessionId();
    if (!native || native.backendId !== 'claude' || !nativeSessionId || native.nativeSessionId !== nativeSessionId || !native.nativeInputBoundary) return false;
    const sentAt = native.timings?.inputSentAt ?? native.timings?.dispatchAt;
    if (sentAt === undefined || !Number.isFinite(sentAt)) return false;
    let fence: Record<string, unknown> | undefined;
    try { fence = record(JSON.parse(native.nativeInputBoundary)); } catch { return false; }
    if (fence?.type !== 'claude-transcript' || fence.nativeSessionId !== nativeSessionId
      || !Number.isSafeInteger(fence.offset) || (fence.offset as number) < 0
      || (fence.inode !== undefined && typeof fence.inode !== 'number')) return false;
    const target = w.scratch ?? w;
    if (target.cursor === null || this.activeTurn(w) !== undefined) return false;
    const path = (await this.files()).at(-1);
    if (!path) return false;
    const handle = await openFile(path);
    if (!handle) return false;
    try {
      const stamp = await handle.stat();
      const { ino, size } = stamp;
      const from = fence.offset as number;
      if ((fence.inode !== undefined && fence.inode !== ino) || from > size) return false;
      // Match `recoverInputs`: any compatible fence on this inode beyond EOF means the file was truncated.
      const knownRuns = this.options.hooks?.inputRuns?.() ?? [run];
      for (const candidate of knownRuns) {
        const cn = candidate.native;
        if (cn?.backendId !== 'claude' || cn.nativeSessionId !== nativeSessionId || !cn.nativeInputBoundary) continue;
        let cf: Record<string, unknown> | undefined;
        try { cf = record(JSON.parse(cn.nativeInputBoundary)); } catch { continue; }
        if (cf?.type !== 'claude-transcript' || cf.nativeSessionId !== nativeSessionId
          || !Number.isSafeInteger(cf.offset) || (cf.offset as number) < 0) continue;
        if ((cf.inode === undefined || cf.inode === ino) && (cf.offset as number) > size) return false;
      }
      const partial = from > 0 && (await readRange(handle, from - 1, from))[0] !== 0x0a;
      const steps: SuffixStep[] = [];
      const explicitlyEnded = new Set<string>();
      const promptIdsByNativeId = new Map<string, string>();
      let currentPromptNativeId: string | undefined;
      let held = 0;
      for await (const line of transcriptLines(path, { stamp, start: from, allowAppend: true })) {
        if (partial && line.start === from) continue;
        const row = await parseScannedRow(path, stamp, line, undefined, LATER_TURN_ROWS);
        if (steps.length >= SERVER_BUDGET.transcriptIndexEntries) return false;
        if (!row || row.isSidechain === true || row.agentId !== undefined
          || (row.sessionId !== undefined && row.sessionId !== nativeSessionId)) continue;
        if (row.type === 'queue-operation') {
          const text = typeof row.content === 'string' ? row.content : undefined;
          if (text) held += Buffer.byteLength(text);
          if (held > SERVER_BUDGET.parsedTranscriptBytes) return false;
          if (row.operation === 'enqueue') steps.push({ op: 'enqueue', offset: line.start, at: Date.parse(String(row.timestamp)), ...(text !== undefined ? { text } : {}) });
          else if (row.operation === 'dequeue') steps.push({ op: 'dequeue' });
          else if (row.operation === 'popAll') steps.push({ op: 'popAll' });
          else if (row.operation === 'remove') steps.push({ op: 'remove', ...(text !== undefined ? { text } : {}) });
          continue;
        }
        const signals = claudeRowSignals(row);
        if (row.type === 'system') {
          if (currentPromptNativeId && signals.some(signal => signal.type === 'turn_end' && (signal.reason === 'duration' || signal.reason === 'stop'))) {
            explicitlyEnded.add(currentPromptNativeId);
            currentPromptNativeId = undefined;
          }
          continue;
        }
        if (row.type !== 'user' || isClearCommandRow(row)) continue;
        const prompt = signals.some(signal => signal.type === 'prompt');
        const human = typeof row.uuid === 'string' && row.isMeta !== true && row.isCompactSummary !== true && row.isVisibleInTranscriptOnly !== true
          && (record(row.origin)?.kind === undefined || record(row.origin)?.kind === 'human');
        const mapper: MapperState = { turnAt: '', calls: new Map(), tasks: new Map(), activities: new ClaudeActivities(this.sessionId) };
        const event = human ? mapRow(row, line.start, { ...this.session(), nativeSessionId }, mapper, { unbounded: true }, false).find(item => item.type === 'user_message_chunk') : undefined;
        const content = record(row.message)?.content;
        const notification = record(row.origin)?.kind === 'task-notification' || (typeof content === 'string' && isNotificationText(content));
        if (event) {
          currentPromptNativeId = event.nativeId;
          const pid = promptIdOf(row);
          if (pid) promptIdsByNativeId.set(event.nativeId, pid);
        } else if (prompt) {
          currentPromptNativeId = undefined;
        }
        if (prompt || event || notification) {
          if (event) held += Buffer.byteLength(JSON.stringify(event));
          if (held > SERVER_BUDGET.parsedTranscriptBytes) return false;
          steps.push({ op: 'prompt', offset: line.start, ...(event ? { event: { ...event, sequence: 0 } } : {}), ...(notification ? { notification: true as const } : {}) });
        }
      }
      const rendered = native.renderedText ?? native.input.text;
      // Replay queue operations so inputs queued before the fence cannot count as later turns.
      const users = suffixPrompts(steps);
      const postFence: SuffixPrompt[] = [];
      for (const user of users) {
        const pid = promptIdsByNativeId.get(user.event.nativeId);
        if (native.nativeMessageId && native.nativeMessageId === user.event.nativeId) return false;
        if (native.nativeTurnId && (native.nativeTurnId === pid || native.nativeTurnId === user.event.nativeAliases?.[0])) return false;
        const text = promptText(user.event);
        if (rendered && text && claudeSamePrompt(rendered, text)) return false;
        if (native.input.text && native.input.text !== rendered && text && claudeSamePrompt(native.input.text, text)) return false;
        if (user.offset >= from && Number.isFinite(user.at) && user.at > sentAt) postFence.push(user);
      }
      return postFence.some((user, index) => {
        if (!explicitlyEnded.has(user.event.nativeId)) return false;
        const committed = target.event(user.event.nativeId);
        if (committed?.type !== 'user_message_chunk') return false;
        const turnId = committed.nativeTurnId;
        if (!turnId || turnId === native.nativeTurnId || target.turnEndStatus(turnId) !== 'completed') return false;
        const committedCommand = typeof committed.data.commandId === 'string' ? committed.data.commandId : undefined;
        // Require independent attribution: either another confirmed Run owns this turn, or at least
        // one earlier post-fence human prompt preceded it (so an unclaimed rewritten own-turn alone
        // cannot self-release without explicit user confirmation).
        return (committedCommand !== undefined && committedCommand !== run.commandId) || index >= 1;
      });
    } finally { await handle.close(); }
  }

  /**
   * A receipt is established from the complete file suffix, never the row currently being mapped.
   * Every later write (including cancelled/acknowledged writes) fences off the previous input.
   * Both sides must be unique: two native prompts or equal Run boundaries are left unresolved.
   */
  private inputRuns(): readonly Run[] {
    const runs = this.options.hooks?.inputRuns?.() ?? [];
    this.runsByCommand = new Map(runs.map(run => [run.commandId, run]));
    this.clearRuns = runs.filter(run => run.native?.backendId === 'claude' && run.native.slashCommand === true
      && ['/new', '/clear'].includes(run.native.input.text.trim()) && run.native.renderedText?.trim() === '/clear');
    return runs;
  }

  private acceptInputScan(scan: InputScan): void {
    if (scan.nativeSessionId !== this.options.nativeSessionId()) return;
    this.inputCommands = scan.commands;
    this.inputScan = scan.key;
    this.needsInputHistory = scan.needsHistory === true;
  }

  private async scanInputs(w: LaneWriter, path: string, runs: readonly Run[], budget: number, signal?: AbortSignal): Promise<InputScan | undefined> {
    const nativeSessionId = this.options.nativeSessionId();
    if (!this.options.hooks?.inputRuns || !nativeSessionId) return undefined;
    const fences = runs.flatMap(run => {
      const native = run.native;
      if (native?.backendId !== 'claude' || native.nativeSessionId !== nativeSessionId || !native.nativeInputBoundary) return [];
      try {
        const fence = record(JSON.parse(native.nativeInputBoundary));
        if (fence?.type !== 'claude-transcript' || fence.nativeSessionId !== nativeSessionId
          || !Number.isSafeInteger(fence.offset) || (fence.offset as number) < 0
          || (fence.inode !== undefined && typeof fence.inode !== 'number')) return [];
        return [{ run, offset: fence.offset as number, inode: fence.inode as number | undefined }];
      } catch { return []; }
    });
    const handle = await openFile(path);
    if (!handle) return undefined;
    try {
      const stamp = await handle.stat();
      const { ino, size, mtimeMs } = stamp;
      const compatible = fences.filter(fence => fence.inode === undefined || fence.inode === ino);
      const commands = new Map<string, string>();
      const receipts: InputReceipt[] = [];
      const scan: InputScan = { nativeSessionId, commands, receipts, stamp };
      // A later fence beyond EOF means this inode was truncated; no earlier fence remains proof.
      if (compatible.some(fence => fence.offset > size)) return scan;
      const key = JSON.stringify([nativeSessionId, ino, size, mtimeMs, compatible.map(({ run, offset }) =>
        [run.id, offset, run.native!.nativeMessageId, run.native!.delivery, run.native!.stage, Boolean(run.native!.queueReleasedAt), this.options.hooks?.inputPromptId?.(run.commandId)])]);
      if (key === this.inputScan) return undefined;

      const prefix = `claude:${nativeSessionId}:`;
      for (const { run } of compatible) {
        const id = run.native!.nativeMessageId;
        if (!id?.startsWith(prefix) || !id.endsWith(':0') || id.startsWith(`${prefix}queue:`)) continue;
        commands.set(id.slice(prefix.length, -2), run.commandId);
        // The Run already named its exact native row. Repair it from the Journal if needed.
        const event = (w.scratch ?? w).event(id) ?? w.event(id);
        if (event?.type === 'user_message_chunk' && event.data.commandId !== run.commandId && !run.native!.slashCommand) receipts.push({ event, run });
      }
      const earlier = (this.options.previousNativeSessionIds?.() ?? []).map(id => `claude:${id}:`);
      for (const run of earlier.length ? runs : []) {
        const id = run.native?.nativeMessageId;
        const prior = id?.endsWith(':0') ? earlier.find(item => id.startsWith(item) && !id.startsWith(`${item}queue:`)) : undefined;
        if (prior) commands.set(id!.slice(prior.length, -2), run.commandId);
      }

      const eligible = compatible.filter(({ run }) => !run.native!.slashCommand && run.native!.intent !== 'steer'
        && !run.native!.nativeMessageId && !run.native!.queueReleasedAt && ['dispatching', 'input_sent', 'uncertain'].includes(run.native!.delivery));
      const recent = eligible.filter(fence => size - fence.offset <= budget);
      scan.needsHistory = recent.length !== eligible.length;
      if (!scan.needsHistory) scan.key = key;
      if (!recent.length) return scan;
      const start = recent.reduce((offset, fence) => Math.min(offset, fence.offset), size);
      // A fence captured in the middle of an unfinished JSONL row must not make that row claimable.
      const partial = start > 0 && (await readRange(handle, start - 1, start))[0] !== 0x0a;
      const steps: SuffixStep[] = [];
      let held = 0;
      for await (const line of transcriptLines(path, { stamp, start, signal, allowAppend: true })) {
        if (partial && line.start === start) continue;
        const row = await parseScannedRow(path, stamp, line, signal, INPUT_ROWS);
        if (steps.length >= SERVER_BUDGET.transcriptIndexEntries) return undefined;
        if (!row || row.isSidechain === true || row.agentId !== undefined
          || (row.sessionId !== undefined && row.sessionId !== nativeSessionId)) continue;
        if (row.type === 'queue-operation') {
          const text = typeof row.content === 'string' ? row.content : undefined;
          if (text) held += Buffer.byteLength(text);
          if (held > SERVER_BUDGET.parsedTranscriptBytes) return undefined;
          if (row.operation === 'enqueue') steps.push({ op: 'enqueue', offset: line.start, at: Date.parse(String(row.timestamp)), ...(text !== undefined ? { text } : {}) });
          else if (row.operation === 'dequeue') steps.push({ op: 'dequeue' });
          else if (row.operation === 'popAll') steps.push({ op: 'popAll' });
          else if (row.operation === 'remove') steps.push({ op: 'remove', ...(text !== undefined ? { text } : {}) });
          continue;
        }
        if (row.type !== 'user' || isClearCommandRow(row)) continue;
        const prompt = claudeRowSignals(row).some(signal => signal.type === 'prompt');
        const human = typeof row.uuid === 'string' && row.isMeta !== true && row.isCompactSummary !== true && row.isVisibleInTranscriptOnly !== true
          && (record(row.origin)?.kind === undefined || record(row.origin)?.kind === 'human');
        const mapper: MapperState = { turnAt: '', calls: new Map(), tasks: new Map(), activities: new ClaudeActivities(this.sessionId) };
        const event = human ? mapRow(row, line.start, { ...this.session(), nativeSessionId }, mapper, { unbounded: true }, false).find(event => event.type === 'user_message_chunk') : undefined;
        // A report that only settles background work opens no turn, yet still took its entry off the queue.
        const content = record(row.message)?.content;
        const notification = record(row.origin)?.kind === 'task-notification' || (typeof content === 'string' && isNotificationText(content));
        if (prompt || event || notification) {
          if (event) held += Buffer.byteLength(JSON.stringify(event));
          if (held > SERVER_BUDGET.parsedTranscriptBytes) return undefined;
          steps.push({ op: 'prompt', offset: line.start, ...(event ? { event: { ...event, sequence: 0 } } : {}), ...(notification ? { notification: true as const } : {}) });
        }
      }
      if (signal?.aborted || nativeSessionId !== this.options.nativeSessionId()) return undefined;
      const users = suffixPrompts(steps);
      const matches = recent.map(fence => {
        const native = fence.run.native!;
        const next = compatible.filter(other => other.offset > fence.offset).reduce((limit, other) => Math.min(limit, other.offset), Infinity);
        const at = native.timings?.dispatchAt;
        const hookPrompt = this.options.hooks?.inputPromptId?.(fence.run.commandId);
        const candidates = users.filter(user => {
          if (compatible.some(other => other.run.native!.nativeMessageId === user.event.nativeId)
            || compatible.filter(other => other.offset === fence.offset).length !== 1
            || user.offset < fence.offset || user.offset >= next || at === undefined || !Number.isFinite(at)
            || !Number.isFinite(user.at) || user.at < at
            // A queued input is the queue receipt's to claim; this only settles one whose send was left unknown.
            || user.queued && native.delivery !== 'uncertain') return false;
          if (hookPrompt) return user.event.nativeTurnId === hookPrompt;
          const text = promptText(user.event);
          return text !== undefined && claudeSamePrompt(native.renderedText ?? native.input.text, text);
        });
        return { run: fence.run, candidates };
      });
      for (const match of matches) {
        if (match.candidates.length !== 1) continue;
        const user = match.candidates[0]!;
        if (matches.filter(other => other.candidates.some(candidate => candidate.event.nativeId === user.event.nativeId)).length !== 1) continue;
        const event = { ...user.event, data: { ...user.event.data, commandId: match.run.commandId } };
        commands.set(event.nativeAliases![0]!, match.run.commandId);
        receipts.push({ event, run: match.run });
      }
      return scan;
    } finally { await handle.close(); }
  }

  /** Repair already-ingested rows before announcing their receipt; the input itself is never replayed. */
  private publishInputs(writer: LaneWriter, receipts: readonly InputReceipt[]): void {
    for (const { event, run } of receipts) {
      if (run.native?.nativeSessionId !== this.options.nativeSessionId()) { this.inputScan = undefined; continue; }
      const recent = writer.scratch ?? writer;
      const w = recent.canReproject(event) ? recent : writer;
      if (!w.canReproject(event)) { this.inputScan = undefined; continue; }
      const mapped = w.event(event.nativeId);
      w.commit({ events: [{ ...(mapped ?? event), data: { ...(mapped ?? event).data, commandId: run.commandId } }], cursor: w.cursor!, reproject: true });
      const nativeTurnId = mapped?.nativeTurnId ?? event.nativeTurnId ?? event.runId!;
      if (!w.turnEndStatus(nativeTurnId)) w.turnStarted(nativeTurnId, event.createdAt, run.id);
      const receiptId = `${run.id}:${event.nativeId}`;
      if (this.repairedInputs.has(receiptId)) continue;
      this.repairedInputs.add(receiptId);
      this.options.hooks?.inputReceipt?.({ ...event, runId: run.id, nativeTurnId,
        type: 'native_input_receipt', data: { commandId: run.commandId, nativeSessionId: this.options.nativeSessionId() } });
    }
  }

  private async files(): Promise<Array<string | undefined>> {
    const current = this.options.nativeSessionId();
    if (!current) return [];
    const ids = [...(this.options.previousNativeSessionIds?.() ?? []), current];
    const paths = await Promise.all(ids.map(async id => {
      const known = this.options.reportedPath?.(id) ?? this.located.get(id);
      if (known && await stat(known).then(info => info.isFile(), () => false)) return known;
      const found = await this.options.locate(id);
      if (found) this.located.set(id, found); else this.located.delete(id);
      return found;
    }));
    return paths.at(-1) ? paths : [];
  }

  /** Where reading file `f` of `files()` begins: after the history a fork copied into it. */
  start(f: number): number {
    const id = [...this.options.previousNativeSessionIds?.() ?? [], this.options.nativeSessionId()][f];
    return id ? this.options.inheritedBytes?.(id) ?? 0 : 0;
  }

  /** Reads one main lane from `cursor`; once it is read to the end, what the files beside it say is settled in it too. */
  private async read(w: LaneWriter, files: ReadonlyArray<string | undefined>, cursor: Cursor, limit: number, metas: readonly SubagentMeta[], signal?: AbortSignal, serving = true): Promise<{ done: boolean; read: number }> {
    if (!await this.repairLifecycle(w, files, cursor, true, signal)) return { done: false, read: 0 };
    cursor = decode(w.cursor) ?? cursor;
    if (!await this.repairReadImages(w, files, cursor, signal)) return { done: false, read: 0 };
    cursor = decode(w.cursor) ?? cursor;
    if (!await this.recoverForkActivities(w, files, cursor, metas, signal)) return { done: false, read: 0 };
    cursor = decode(w.cursor) ?? cursor;
    const reader = new LaneRead(this, w, cursor, true, undefined, serving);
    const result = await reader.run(files, limit, signal);
    if (result.done && !signal?.aborted) {
      await reader.settle(metas, this.options.exited?.());
      const imported = decode(w.cursor);
      const turn = imported && cursorTurn(imported.s);
      const controlled = !serving && turn?.open ? w.scratch?.turnEnd(turn.k) : undefined;
      if (controlled) reader.finish(controlled.status, controlled.at, controlled.error);
    }
    return result;
  }

  /** Add image references to existing Read results once, preserving their turn, path and other content. */
  private async repairReadImages(w: LaneWriter, files: ReadonlyArray<string | undefined>, cursor: Cursor, signal?: AbortSignal): Promise<boolean> {
    if (cursor.imageSnapshots === 1) return true;
    const sessionId = this.options.nativeSessionId();
    for (let f = 0; f <= cursor.f; f += 1) {
      const path = files[f];
      const snapshotFile = path && imageSnapshotFile(path, w.lane);
      if (!path || !snapshotFile) continue;
      const stamp = await captureTranscriptFile(path).catch(() => undefined);
      if (!stamp) continue;
      const end = f === cursor.f ? Math.min(stamp.size, cursor.o) : stamp.size;
      let position = 0, since = performance.now();
      const deadline = AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
      const scanSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      while (position < end) {
        if (signal?.aborted) return false;
        const batch = await transcriptBatch(path, position, Math.min(end - position, READ_CHUNK), scanSignal, () => true, {
          stamp, maxLineBytes: MAX_IMAGE_SNAPSHOT_ROW_BYTES,
        });
        const changes: NativeWorkbenchEvent[] = [];
        for (const line of batch.lines) {
          if (line.end > end) break;
          if (performance.now() - since > STEP_MS) { await giveWay(); since = performance.now(); if (signal?.aborted) return false; }
          if (!line.text?.includes('"image"')) continue;
          const row = parseLineText(line.text);
          if (!row || w.lane === 'main' && (row.isSidechain === true || row.agentId !== undefined)) continue;
          const uuid = string(row.uuid) ?? `line-${line.start}`;
          const snapshotRef = snapshotFile(line.start, line.end - line.start);
          if (!snapshotRef) continue;
          for (const [resultIndex, part] of toolResultsOf(row).entries()) {
            const toolUseId = string(part.tool_use_id);
            if (!toolUseId || part.is_error === true) continue;
            const nativeId = `claude:${sessionId ?? this.sessionId}:${uuid}:${resultIndex}`;
            const event = w.event(nativeId);
            if (event?.type !== 'tool_call_update' || event.data.toolName !== 'Read'
              || event.data.toolCallId !== toolUseId || event.data.status !== 'completed' || !Array.isArray(event.data.content)) continue;
            const images = toolResultImages(part.content).slice(0, 4);
            let imageIndex = 0, changed = false;
            const content = event.data.content.map((item: unknown) => {
              const wrapper = record(item);
              const image = record(wrapper?.content);
              if (image?.type !== 'image') return item;
              const index = imageIndex++;
              if (image.snapshot) return item;
              const snapshot = readImageSnapshot(record(images[index]?.source), () => snapshotRef(uuid, toolUseId, index, nativeId), image);
              if (!snapshot) return item;
              changed = true;
              return { ...wrapper, content: snapshot };
            });
            if (changed) changes.push({ ...event, data: { ...event.data, content } });
          }
        }
        if (changes.length) w.commit({ events: changes, cursor: w.cursor, reproject: true });
        position = batch.end;
        if (batch.eof) break;
      }
    }
    if (signal?.aborted) return false;
    w.commit({ events: [], cursor: JSON.stringify({ ...cursor, imageSnapshots: 1 }) });
    return true;
  }

  /** Recover only omitted Skill activities before an old cursor; never replay input or unrelated events. */
  private async recoverForkActivities(w: LaneWriter, files: ReadonlyArray<string | undefined>, cursor: Cursor, metas: readonly SubagentMeta[], signal?: AbortSignal): Promise<boolean> {
    const targets = metas.flatMap(meta => {
      if (!meta.fork || !meta.background || meta.parentAgentId || w.event(activityId('claude', meta.agentId))) return [];
      const result = w.event(`claude:${this.options.nativeSessionId()}:${meta.fork.resultUuid}:0`);
      return result?.type === 'tool_call_update' && result.data.toolCallId === meta.toolUseId && result.data.status === 'completed' ? [{ meta, result }] : [];
    });
    if (!targets.length) return true;
    const activities = new ClaudeActivities(this.sessionId);
    const mapper: MapperState = { turnAt: '', calls: new OpenCalls(), tasks: new Map(), activities };
    for (let f = 0; f <= cursor.f; f += 1) {
      const file = files[f];
      if (!file) continue;
      const stamp = await captureTranscriptFile(file).catch(() => undefined);
      if (!stamp) return false;
      const end = f === cursor.f ? Math.min(stamp.size, cursor.o) : stamp.size;
      let since = performance.now();
      for await (const line of transcriptLines(file, { stamp, end, signal, allowAppend: true })) {
        const row = await parseScannedRow(file, stamp, line, signal);
        if (row && row.isSidechain !== true && row.agentId === undefined) mapRow(row, line.start, this.session(), mapper, {});
        if (performance.now() - since >= STEP_MS) { await giveWay(); since = performance.now(); }
        if (signal?.aborted) return false;
      }
    }
    const exited = this.options.exited?.();
    for (const { meta } of targets) {
      const id = activityId('claude', meta.agentId);
      if (meta.finished || meta.stopped) activities.ended(id, meta.stopped ? 'stopped' : 'completed', meta.at);
      else if (exited) activities.ended(id, 'unknown', exited);
    }
    const recovered = activities.state();
    const ids = new Set(targets.map(({ meta }) => activityId('claude', meta.agentId)));
    const items = recovered.items.filter(item => ids.has(item.id));
    if (!items.length) return true;
    const old = cursor.s.m.x ?? { items: [] };
    const merged: ClaudeActivitiesState = {
      ...old, items: [...old.items.filter(item => !ids.has(item.id)), ...items],
      runs: [...(old.runs ?? []).filter(([id]) => !ids.has(id)), ...(recovered.runs ?? []).filter(([id]) => ids.has(id))],
      byToolCall: [...(old.byToolCall ?? []).filter(([, id]) => !ids.has(id)), ...(recovered.byToolCall ?? []).filter(([, id]) => ids.has(id))],
      agentsOver: [...new Set([...(old.agentsOver ?? []).filter(id => !ids.has(activityId('claude', id))), ...(recovered.agentsOver ?? []).filter(id => ids.has(activityId('claude', id)))])],
    };
    const next: Cursor = { ...cursor, s: { ...cursor.s, m: { ...cursor.s.m, x: merged } } };
    // Activities enter through the writer's ledger; `writeActivity` resolves each activity's issuing
    // turn from its `toolCallId` without touching turn lifecycle markers.
    w.transaction(() => {
      for (const activity of items) w.activities.apply(activity);
      w.commit({ events: [], cursor: JSON.stringify(next) });
    });
    return true;
  }

  /**
   * Upgrade an already-read lane once. Only rows which the old classifier demonstrably got wrong
   * are revised; control-path stops, receipt ownership, unrelated rows and the generation survive.
   * Scan into memory before writing so an interrupted scan leaves the old cursor fully usable.
   */
  private async repairLifecycle(w: LaneWriter, files: ReadonlyArray<string | undefined>, cursor: Cursor, main: boolean, signal?: AbortSignal): Promise<boolean> {
    if (cursor.lifecycle === 1 || cursor.o === 0 && cursor.f === 0) return true;
    const changes: NativeWorkbenchEvent[] = [];
    const reopen = new Map<string, string>();
    const retire = new Set<string>();
    const continuations = new Map<string, string>();
    const stopped = new Set<string>();
    const ends = new Map<string, { status: TurnEndStatus; at: string; error?: string }>();
    const mapper: MapperState = { turnAt: '', calls: new OpenCalls(), tasks: new Map(), ...(main ? { activities: new ClaudeActivities(this.sessionId, {}, { retainEnded: RETAIN_ENDED }) } : {}) };
    const parents = new Map<string, string>();
    let turn: Turn | undefined, correction: { promptId: string; runId?: string } | undefined;
    let childTurn: string | undefined, childSettled = false, boundary: { promptId: string; blocked: boolean } | undefined;
    for (let f = 0; f <= cursor.f; f += 1) {
      const path = files[f];
      if (!path) continue;
      const stamp = await captureTranscriptFile(path).catch(() => undefined);
      if (!stamp) continue;
      const end = f === cursor.f ? Math.min(cursor.o, stamp.size) : stamp.size;
      let since = performance.now();
      for await (const line of transcriptLines(path, { stamp, end, signal, allowAppend: true })) {
        if (performance.now() - since > STEP_MS) { await giveWay(); since = performance.now(); if (signal?.aborted) return false; }
        const row = await parseScannedRow(path, stamp, line, signal);
        if (!row || main && (row.isSidechain === true || row.agentId !== undefined)) continue;
        const at = typeof row.timestamp === 'string' ? row.timestamp : NO_TIME;
        const uuid = typeof row.uuid === 'string' ? row.uuid : `line-${line.start}`;
        const before = turn?.open ? turn.p : undefined;
        const signals = main ? claudeRowSignals(row, parents, before) : [];
        const failure = claudeApiFailure(row);
        const message = record(row.message);
        if (main && row.isApiErrorMessage === true && message?.stop_reason === 'tool_use' && before) {
          const content = message.content;
          const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => record(part)?.text ?? '').join('') : '';
          if (w.turnFailedAt(before, at, claudeFailureText(text))) {
            correction = { promptId: before, ...(mapper.turnId ? { runId: mapper.turnId } : {}) };
            reopen.set(before, at);
          }
        }
        if (!main && childSettled && subagentWake(row)) { childTurn = mapper.turnId = `claude-turn:${uuid}`; childSettled = false; }
        if (!main) childSettled = subagentSettles(row) ?? childSettled;
        const previousTurn = mapper.turnId;
        const events = mapRow(row, line.start, this.session(), mapper, {}, !main);
        if (!main && mapper.turnId && (!childTurn || previousTurn !== mapper.turnId)) childTurn = mapper.turnId;
        for (const event of events) {
          if (activityOfEvent(event)) continue;
          if (correction) {
            const saved = w.event(event.nativeId);
            // Old readers opened an anonymous continuation after the false failure. Reassign
            // only rows in that continuation or the original prompt, preserving their data.
            const old = saved?.nativeTurnId;
            const belongs = !signals.some(signal => signal.type === 'prompt') && (!old || old === correction.promptId || old.startsWith('claude-turn:'));
            if (belongs) {
              if (old && old !== correction.promptId) {
                const status = w.turnEndStatus(old);
                if (status === 'cancelled' || status === 'interrupted') stopped.add(correction.promptId);
                continuations.set(old, correction.promptId);
                retire.add(turnMetaId(old, 'started')); retire.add(turnMetaId(old, 'ended'));
              }
              changes.push({ ...(saved ?? event), sequence: 0, nativeTurnId: correction.promptId,
                ...(correction.runId ? { runId: correction.runId } : {}) } as NativeWorkbenchEvent);
            }
          }
        }
        if (!main && failure) {
          const id = `claude:${this.options.nativeSessionId()}:${uuid}:0`;
          const turnId = w.event(id)?.nativeTurnId ?? childTurn;
          if (turnId && w.turnEndStatus(turnId) === 'completed') {
            ends.set(turnId, { status: 'failed', at, error: failure });
            retire.add(id);
          }
        }
        for (const signal of signals) {
          if (signal.type === 'prompt') {
            const key = signal.promptId ?? uuid;
            if (turn?.k !== key) {
              if (turn?.open) correction = undefined;
              turn = { k: key, open: true, p: signal.promptId, ...(signal.compact ? { c: 1 } : {}), ...(signal.slash ? { s: 1 } : {}) };
            }
            continue;
          }
          if (!turn) continue;
          const ended = applyClaudeTurnBoundary(turn, signal);
          if (!ended) continue;
          const promptId = turn.p;
          if (promptId && (correction?.promptId === promptId || signal.type === 'turn_end' && signal.reason === 'stop' && w.turnEndStatus(promptId) === undefined)) {
            ends.set(promptId, { ...ended, at });
          }
          turn.open = false;
          correction = undefined;
        }
        boundary = turn?.open && turn.p ? { promptId: turn.p, blocked: turn.b === 1 } : undefined;
      }
    }
    if (signal?.aborted) return false;
    for (const promptId of stopped) { reopen.delete(promptId); ends.delete(promptId); }
    for (const [turnId, promptId] of continuations) if (stopped.has(promptId)) {
      retire.delete(turnMetaId(turnId, 'started')); retire.delete(turnMetaId(turnId, 'ended'));
    }
    const next: Cursor = { ...cursor, s: { ...cursor.s, m: { ...cursor.s.m }, ...(parents.size ? { parents: [...parents] } : {}) }, lifecycle: 1 };
    const old = cursorTurn(cursor.s);
    if (old && main && (reopen.has(old.p ?? old.k) || retire.has(turnMetaId(old.k, 'started')))) {
      const promptId = old.p ?? old.k;
      next.s.t = { k: promptId, p: promptId, open: !ends.has(promptId), ...(boundary?.promptId === promptId && boundary.blocked ? { b: 1 } : {}) };
      next.s.m.n = promptId;
      if (mapper.turnId) next.s.m.u = mapper.turnId;
      next.s.r = (next.s.r ?? []).filter(key => !retire.has(turnMetaId(key, 'started')));
    } else if (old && ends.has(old.k)) next.s.t = { ...old, open: false };
    else if (old?.open && boundary && boundary.promptId === old.p) next.s.t = { ...old, ...(boundary.blocked ? { b: 1 } : {}) };
    next.s.x = next.s.x?.filter(op => op[0] === 'act' || !reopen.has(op[1]) && !ends.has(op[1]) && !retire.has(turnMetaId(op[1], 'started')));
    // Open calls keep their issuing turn so later tool results merge with the corrected call.
    next.s.m.c = next.s.m.c?.map(([id, call]) => {
      const promptId = call.nativeTurnId ? continuations.get(call.nativeTurnId) : undefined;
      if (!promptId || stopped.has(promptId)) return [id, call];
      const changed = changes.find(event => event.type === 'tool_call' && event.data.toolCallId === id && event.nativeTurnId === promptId);
      return [id, { ...call, nativeTurnId: promptId, ...(changed?.runId ? { runId: changed.runId } : {}) }];
    });
    w.transaction(() => {
      for (const [turnId, at] of reopen) w.turnReopened(turnId, at);
      w.commit({ events: changes.filter(event => !stopped.has(event.nativeTurnId!)), retire: [...retire], cursor: w.cursor });
      for (const [turnId, end] of ends) w.turnEnded(turnId, end.status, end.at, end.error);
      w.commit({ events: [], cursor: JSON.stringify(next) });
    });
    return true;
  }

  private readChildren(w: LaneWriter, metas: readonly SubagentMeta[], limit: number, signal?: AbortSignal): Promise<boolean> {
    const read = this.childrenTail.catch(() => false).then(() => signal?.aborted ? false : this.children(w, metas, limit, signal));
    this.childrenTail = read;
    return read;
  }

  /** Every subagent of the conversation into its lane, the agent that spawned it naming it there (G9). */
  private async children(w: LaneWriter, metas: readonly SubagentMeta[], limit: number, signal?: AbortSignal): Promise<boolean> {
    if (this.lanes?.owner !== w || this.lanes.generation !== w.generation) this.lanes = { owner: w, generation: w.generation, writers: new Map(), bound: new Map(), read: new Map() };
    const lanes = this.lanes;
    // Bindings are durable, so reconcile even after a restart or when this scan found no children.
    const visited = new Set<LaneWriter>();
    const reconcile = (owner: LaneWriter) => {
      if (visited.has(owner)) return;
      visited.add(owner);
      for (const binding of owner.subagents) {
        if (this.discovery.invalidates(binding.agentId, binding.toolCallId)) {
          const id = activityId('claude', binding.agentId);
          const activity = activityOfEvent(owner.event(id));
          owner.transaction(() => {
            owner.commit({ events: [], retire: [subagentMetaId(binding.toolCallId), ...(activity && this.invalidAgentActivity(activity) ? [id] : [])], cursor: owner.cursor });
            if (activity && this.invalidAgentActivity(activity)) owner.activities.forget(id);
          });
          lanes.writers.delete(binding.toolCallId);
          lanes.bound.delete(binding.toolCallId);
          lanes.read.delete(binding.toolCallId);
        } else reconcile(owner.child(binding.toolCallId, binding.agentId, binding));
      }
    };
    reconcile(w);
    if (w.scratch) reconcile(w.scratch);
    const exited = this.options.exited?.();
    let budget = limit, caughtUp = true;
    for (const meta of metas) {
      if (signal?.aborted) return false;
      // The metadata file can acquire its title after this child was first opened. The writer keeps
      // its identity/cursor and only records fields that changed, even when the transcript did not.
      // Its first spawner stays: naming it again from a parent found later would record it twice.
      const described = JSON.stringify([meta.agentId, meta.info]);
      const bound = lanes.bound.get(meta.toolUseId);
      let child = lanes.writers.get(meta.toolUseId);
      if (!child || bound?.info !== described) {
        const spawner = bound?.spawner ?? (meta.parentAgentId ? lanes.writers.get(metas.find(item => item.agentId === meta.parentAgentId)?.toolUseId ?? '') : w);
        if (!spawner) continue;
        // Discovery reads ahead of the lane cursor. Wait until the launch has been ingested so
        // a partial import cannot permanently bind this child to an earlier unrelated turn.
        if (meta.fork && !spawner.event(`claude:${this.options.nativeSessionId()}:${meta.fork.resultUuid}:0`)) continue;
        child = spawner.child(meta.toolUseId, meta.agentId, meta.info);
        lanes.writers.set(meta.toolUseId, child);
        lanes.bound.set(meta.toolUseId, { spawner, info: described });
      }
      if (signal?.aborted || budget <= 0) { caughtUp = false; continue; }
      const info = await stat(meta.file).catch(() => undefined);
      if (signal?.aborted) return false;
      if (!info) continue;
      // A child that has not changed since it was read is not opened again.
      const seen = `${info.ino}:${info.size}:${info.mtimeMs}:${meta.finished}:${meta.stopped}:${exited ?? ''}`;
      if (lanes.read.get(meta.toolUseId) === `${seen}:${child.cursor}`) {
        this.subagentActivity(bound?.spawner ?? w, child, meta, exited);
        continue;
      }
      let cursor = decode(child.cursor);
      if (cursor && !await sameFile(meta.file, cursor)) {
        if (signal?.aborted) return false;
        child.rebuild('identity-changed');
        cursor = undefined;
      }
      if (cursor && !await this.repairLifecycle(child, [meta.file], cursor, false, signal)) { caughtUp = false; continue; }
      cursor = decode(child.cursor);
      if (cursor && !await this.repairReadImages(child, [meta.file], cursor, signal)) { caughtUp = false; continue; }
      cursor = decode(child.cursor);
      if (signal?.aborted) return false;
      const reader = new LaneRead(this, child, cursor ?? fresh(0, 0), false);
      const { done, read } = await reader.run([meta.file], budget, signal);
      if (signal?.aborted) return false;
      budget -= read;
      if (limit !== Infinity) budget = 0;
      if (!done) { caughtUp = false; continue; }
      // A child stopped or done for good writes no end of its own when it was cut off mid-round, nor one the CLI took with it.
      if (meta.finished || meta.stopped) reader.finish(meta.stopped ? 'cancelled' : 'completed', new Date(info.mtimeMs).toISOString());
      else if (exited) reader.finish('interrupted', exited);
      this.subagentActivity(lanes.bound.get(meta.toolUseId)?.spawner ?? w, child, meta, exited);
      lanes.read.set(meta.toolUseId, `${seen}:${child.cursor}`);
    }
    return caughtUp;
  }

  private subagentActivity(owner: LaneWriter, child: LaneWriter, meta: SubagentMeta, exited?: string): void {
    if (!meta.background) return;
    const id = activityId('claude', meta.agentId);
    const status = meta.stopped ? 'stopped' : meta.finished ? 'completed' : exited ? 'unknown' : undefined;
    const startedAt = meta.at;
    for (const lane of [owner, owner.scratch]) {
      if (!lane) continue;
      const known = lane.activities.get(id) ?? activityOfEvent(lane.event(id));
      if (status) {
        if (known && ['running', 'stopping'].includes(known.status)) lane.activities.apply({ ...known, status, endedAt: exited ?? meta.at });
      } else if (!known && this.activeTurn(child)) {
        lane.activities.apply({ id, kind: 'background_task', status: 'running', title: meta.info.title ?? 'Claude agent',
          toolCallId: meta.toolUseId, startedAt, stop: { via: 'session' }, task: { kind: 'agent' } });
      }
    }
  }

}

/** Who to wake when a conversation's transcript may have changed: the hooks and the transcript poll a running CLI already has. */
export class ClaudeTranscriptChanges {
  private readonly wakes = new Map<string, Set<() => void>>();

  on(sessionId: string, wake: () => void): () => void {
    let set = this.wakes.get(sessionId);
    if (!set) this.wakes.set(sessionId, set = new Set());
    set.add(wake);
    return () => { set.delete(wake); if (!set.size && this.wakes.get(sessionId) === set) this.wakes.delete(sessionId); };
  }

  emit(sessionId: string): void {
    for (const wake of this.wakes.get(sessionId) ?? []) { try { wake(); } catch { /* a reader's failure is its own */ } }
  }
}
