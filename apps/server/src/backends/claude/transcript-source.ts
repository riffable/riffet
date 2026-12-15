import { watch as watchFile, type FSWatcher } from 'node:fs';
import { stat } from 'node:fs/promises';
import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { DORMANT_POLL_MS, DormancyClock } from '../shared/dormancy.js';
import { captureTranscriptFile, transcriptLines } from '../shared/transcript-file.js';
import type { ClaudeStepMeasurement, ClaudeSubagentContext, ClaudeToolParent } from './step-meter.js';
import type { NativeActivity, NativeWorkbenchEvent, Run, Session } from '../../../../../packages/contracts/src/index.js';
import { activityId, activityOfEvent } from '../../journal/activity.js';
import { subagentMetaId, type LaneWriter, type TranscriptSource, type TurnEndStatus } from '../../journal/ingest.js';
import { ClaudeActivities } from './activity.js';
import { ClaudeSubagentDiscovery, type ClaudeSubagentMeta as SubagentMeta } from './subagents.js';
import { mapRow, type ClaudeTranscriptHooks, type MapperState } from './row-mapper.js';
import { claudeRowSignals, clip, isClaudeSyntheticPlaceholder, type ClaudeRow, type QueueReceipt } from './rows.js';
import { ClaudeLiveDrafts, type LiveDrift } from './live/drafts.js';
import type { ClaudeScreenFeed } from './live/feed.js';
import { LaneRead, NO_TIME, PULL_BYTES, cursorTurn, decode, fileStamp, fresh, parseScannedRow, sameFile, tailStart, type Cursor } from './lane-read.js';
import { ClaudeInputReceipts, promptText, type ClaudeInputReceiptHooks, type InputScan } from './input-receipts.js';
import { ClaudeTranscriptRepairs } from './transcript-repairs.js';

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
  watch?(wake: (inputChanged?: boolean) => void): () => void;
  /** Runtime evidence while waiting for a prompt, a Run, or an interaction outside the transcript. */
  active?(): boolean;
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
  hooks?: Pick<ClaudeTranscriptHooks, 'additionalContext' | 'commandForUserMessage' | 'promptText' | 'putBlob' | 'observedChanges' | 'fileSnapshots'> & ClaudeInputReceiptHooks & {
    mainChanged?: (events: readonly NativeWorkbenchEvent[]) => void;
    measurements?: (steps: ClaudeStepMeasurement[], ended: boolean, serving: boolean) => void;
    /** Native input queue receipts use this file's durable byte boundary, never the model's response text. */
    queuedInput?: (row: ClaudeRow, position: { offset: number; inode?: number; receipt?: QueueReceipt; turnId?: string }, runs: readonly Run[]) => NativeWorkbenchEvent[];
    queueReceipt?: (event: NativeWorkbenchEvent) => void;
  };
}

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

interface ChildLane {
  writer: LaneWriter;
  owner: LaneWriter;
  agentId: string;
  description: string;
  read?: string;
}

const ACTIVE_POLL_MS = 300;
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
  private prepared?: {
    path: string | undefined; metas: SubagentMeta[]; childrenDone: boolean; cursor: string | null;
    generation: string; identity?: string; inputs?: InputScan; repair?: () => boolean;
  };
  private childRead?: { generation: string; identity: string | undefined; abort: AbortController };
  private lanes?: { owner: LaneWriter; generation: string; recent: Map<string, ChildLane> };

  private readonly inputReceipts = new ClaudeInputReceipts({
    sessionId: () => this.sessionId,
    session: () => this.session(),
    nativeSessionId: () => this.options.nativeSessionId(),
    previousNativeSessionIds: () => this.options.previousNativeSessionIds?.(),
    files: () => this.files(),
    activeTurn: w => this.activeTurn(w),
    hooks: () => this.options.hooks,
  });
  private readonly repairs = new ClaudeTranscriptRepairs({
    sessionId: () => this.sessionId,
    session: () => this.session(),
    nativeSessionId: () => this.options.nativeSessionId(),
    exited: () => this.options.exited?.(),
  });
  private watchPath?: (path: string | undefined) => void;

  /** Drafts of the text the CLI draws, for the turns this process saw open. */
  readonly live?: ClaudeLiveDrafts;
  private liveStopped = false;

  constructor(private readonly options: ClaudeTranscriptSourceOptions) {
    if (options.screen) this.live = new ClaudeLiveDrafts({ sessionId: options.sessionId, clip: text => clip(text), ...(options.drift ? { report: options.drift } : {}) });
  }

  /** No more drafts from the screen in this process (an untested CLI's draft drifted); answers arrive block by block. */
  stopLive(): void { this.liveStopped = true; }

  get sessionId(): string { return this.options.sessionId; }
  get hooks() {
    const hooks = this.options.hooks ?? {};
    const queuedInput = hooks.queuedInput;
    return {
      ...hooks,
      promptText: (text: string, uuid?: string) => (uuid ? this.inputReceipts.commandForPrompt(uuid)?.promptText : undefined) ?? hooks.promptText?.(text),
      commandForUserMessage: hooks.inputRuns
        ? (message: Parameters<NonNullable<ClaudeTranscriptHooks['commandForUserMessage']>>[0]) => this.inputReceipts.commandForPrompt(message.uuid)?.commandId
        : hooks.commandForUserMessage,
      queuedInput: queuedInput && ((row: ClaudeRow, position: Parameters<NonNullable<typeof queuedInput>>[1]) =>
        queuedInput(row, position, row.operation === 'enqueue' ? this.inputReceipts.cachedRuns ?? hooks.inputRuns?.() ?? [] : [])),
    };
  }

  commandForClear(row: ClaudeRow, fileIndex: number): string | undefined {
    return this.inputReceipts.commandForClear(row, fileIndex);
  }

  commandForLocalCommand(
    row: ClaudeRow,
    fileIndex: number,
    offset: number,
    inode: number | undefined,
    typed: string,
    claimed?: ReadonlyMap<string, string>,
  ): string | undefined {
    return this.inputReceipts.commandForLocalCommand(row, fileIndex, offset, inode, typed, claimed);
  }

  fencedInputs(file: number): ReturnType<ClaudeInputReceipts['fencedInputs']> {
    return this.inputReceipts.fencedInputs(file);
  }

  hasLaterCompletedTurn(w: LaneWriter, run: Run): Promise<boolean> {
    return this.inputReceipts.hasLaterCompletedTurn(w, run);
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
    this.watchPath?.(current);
    if (!current || signal?.aborted) return;
    const file = files.length - 1;
    const target = w.scratch ?? w;
    const cursor = decode(target.cursor);
    const importing = decode(w.cursor);
    if (cursor && !await sameFile(files[cursor.f], cursor) || importing && !await sameFile(files[importing.f], importing)) {
      child?.abort.abort();
      w.rebuild('identity-changed');
    }
    const found = await this.inputReceipts.scanInputs(w, current, PULL_BYTES, signal);
    const scan = this.inputReceipts.currentScan(found);
    if (signal?.aborted) return;
    if (scan) this.inputReceipts.acceptInputScan(scan);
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
    this.inputReceipts.publishInputs(w, scan?.receipts ?? []);
    this.options.hooks?.mainChanged?.([]);
  }

  cancelBackground(): void { this.childRead?.abort.abort(); }

  async preparePull(w: LaneWriter, signal: AbortSignal): Promise<void> {
    const generation = w.generation;
    const identity = this.identity();
    const { path, metas } = await this.discover(signal);
    const inputs = path && this.inputReceipts.needsHistory ? await this.inputReceipts.scanInputs(w, path, Infinity, signal) : undefined;
    const abort = new AbortController();
    const child = { generation, identity, abort };
    const cursor = w.cursor;
    this.childRead = child;
    let childrenDone = false;
    let repair: (() => boolean) | undefined;
    try {
      if (w.generation !== generation || this.identity() !== identity || signal.aborted) abort.abort();
      else {
        const readSignal = AbortSignal.any([signal, abort.signal]);
        const legacy = decode(cursor);
        if (legacy && !legacy.lifecycle) repair = await this.repairs.planLifecycleRepair(w, await this.files(), legacy, true, readSignal);
        childrenDone = await this.readChildren(w, metas, PULL_BYTES, readSignal);
      }
    } finally {
      if (this.childRead === child) this.childRead = undefined;
    }
    this.prepared = { path: abort.signal.aborted ? undefined : path, metas, childrenDone, cursor, generation, identity, inputs, repair };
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
    if (prepared && (prepared.path !== current || prepared.generation !== w.generation || prepared.identity !== this.identity())) return { caughtUp: false };
    const { metas } = prepared ?? await this.discover(signal);
    if (signal.aborted) return { caughtUp: false };
    const cursor = decode(w.cursor);
    if (cursor && !cursor.lifecycle && (cursor.o !== 0 || cursor.f !== 0)) {
      if (prepared) {
        // The tail and control writes may have advanced this cursor while the plan was being read.
        if (prepared.cursor !== w.cursor || !prepared.repair || !await sameFile(files[cursor.f], cursor) || signal.aborted) {
          return { caughtUp: false };
        }
        if (!prepared.repair()) return { caughtUp: false };
      } else {
        const repair = await this.repairs.planLifecycleRepair(w, files, cursor, true, signal);
        if (signal.aborted) return { caughtUp: false };
        if (repair && !repair()) return { caughtUp: false };
      }
    }
    const scan = prepared?.inputs ?? (!prepared && this.inputReceipts.needsHistory ? await this.inputReceipts.scanInputs(w, current, Infinity, signal) : undefined);
    const receipts = scan && !signal.aborted ? this.inputReceipts.acceptPreparedScan(current, scan, await stat(current)) : [];
    const { done } = await this.read(w, files, decode(w.cursor) ?? fresh(0, this.start(0)), PULL_BYTES, metas, signal, !w.scratch);
    const children = prepared ? prepared.childrenDone && (prepared.cursor === w.cursor || !metas.some(meta => meta.fork))
      : await this.readChildren(w, metas, PULL_BYTES, signal);
    this.inputReceipts.publishInputs(w, receipts);
    this.options.hooks?.mainChanged?.([]);
    if (done && children && !signal.aborted && (!w.scratch || decode(w.cursor)?.o === decode(w.scratch.cursor)?.o)) {
      // Import and scratch have now observed the same bytes. Notify after promotion as well.
      w.promote();
      this.options.hooks?.mainChanged?.([]);
      await this.drawLive(w).catch(error => console.warn('[claude] live draft skipped', { sessionId: this.sessionId, error: error instanceof Error ? error.message : String(error) }));
    }
    return { caughtUp: done && children && !signal.aborted && !w.scratch };
  }

  watch(w: LaneWriter, wake: () => void): () => void {
    const clock = new DormancyClock();
    let timer: ReturnType<typeof setTimeout>;
    let dormant = false;
    let watcher: FSWatcher | undefined;
    let watched: string | undefined;
    const schedule = () => {
      clearTimeout(timer);
      const active = this.activeTurn(w) !== undefined || this.options.active?.() === true || this.inputReceipts.unsettled;
      dormant = clock.dormant(active);
      timer = setTimeout(() => { wake(); schedule(); }, dormant ? DORMANT_POLL_MS : ACTIVE_POLL_MS);
      timer.unref();
    };
    const changed = () => { clock.watched(Date.now()); wake(); schedule(); };
    this.watchPath = path => {
      if (path === watched) return;
      watcher?.close();
      watched = undefined;
      if (!path) return;
      try {
        const current = watchFile(path, { persistent: false }, event => {
          if (watcher !== current) return;
          if (event === 'rename') { current.close(); watcher = undefined; watched = undefined; }
          // While polling quickly, batch file writes at the next tick instead of reading every block.
          if (dormant) changed();
          else clock.watched(Date.now());
        });
        current.on('error', () => {
          current.close();
          if (watcher === current) { watcher = undefined; watched = undefined; }
        });
        watcher = current;
        watched = path;
      } catch { /* The poll also discovers files and recovers missing notifications. */ }
    };
    const transcript = this.options.watch?.(inputChanged => {
      if (inputChanged) this.inputReceipts.inputsChanged();
      changed();
    });
    const screen = this.options.screen?.watch(wake);
    schedule();
    return () => { transcript?.(); screen?.(); clearTimeout(timer); watcher?.close(); this.watchPath = undefined; };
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
    await this.readChildren(w, metas, Infinity, undefined, false);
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
    if (!await this.repairs.repairReadImages(w, files, cursor, signal)) return { done: false, read: 0 };
    cursor = decode(w.cursor) ?? cursor;
    if (!await this.repairs.recoverForkActivities(w, files, cursor, metas, signal)) return { done: false, read: 0 };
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

  private readChildren(w: LaneWriter, metas: readonly SubagentMeta[], limit: number, signal?: AbortSignal, repairLegacy = true): Promise<boolean> {
    const read = this.childrenTail.catch(() => false).then(() => signal?.aborted ? false : this.children(w, metas, limit, signal, repairLegacy));
    this.childrenTail = read;
    return read;
  }

  /** Every subagent of the conversation into its lane, the agent that spawned it naming it there (G9). */
  private async children(w: LaneWriter, metas: readonly SubagentMeta[], limit: number, signal: AbortSignal | undefined, repairLegacy: boolean): Promise<boolean> {
    if (this.lanes?.owner !== w || this.lanes.generation !== w.generation) this.lanes = { owner: w, generation: w.generation, recent: new Map() };
    const { recent } = this.lanes;
    const lanes = new Map<string, ChildLane>();
    const owners = new Map<string, LaneWriter>();
    // Recover the first spawner from the durable binding even when its cached reader is gone.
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
          recent.delete(binding.toolCallId);
        } else {
          if (!owners.has(binding.toolCallId)) owners.set(binding.toolCallId, owner);
          const cached = recent.get(binding.toolCallId);
          const child = cached?.owner === owner && cached.agentId === binding.agentId
            ? cached.writer : owner.child(binding.toolCallId, binding.agentId, binding);
          reconcile(child);
        }
      }
    };
    reconcile(w);
    if (w.scratch) reconcile(w.scratch);
    const byAgent = new Map(metas.map(meta => [meta.agentId, meta.toolUseId]));
    const metaByAgent = new Map(metas.map(meta => [meta.agentId, meta]));
    const mainParents = new Map<string, ClaudeToolParent>([
      ...(decode(w.cursor)?.s.meter?.toolParents ?? []),
      ...(decode(w.scratch?.cursor ?? null)?.s.meter?.toolParents ?? []),
    ]);
    const available = new Set(byAgent.values());
    for (const id of recent.keys()) if (!available.has(id)) recent.delete(id);
    const exited = this.options.exited?.();
    let budget = limit, caughtUp = true;
    for (const meta of metas) {
      if (signal?.aborted) return false;
      // The metadata file can acquire its title after this child was first opened. The writer keeps
      // its identity/cursor and only records fields that changed, even when the transcript did not.
      // Its first spawner stays: naming it again from a parent found later would record it twice.
      const described = JSON.stringify([meta.agentId, meta.info]);
      let lane = recent.get(meta.toolUseId);
      const owner = owners.get(meta.toolUseId);
      if (!lane || lane.description !== described || owner && lane.owner !== owner) {
        const spawner = owner ?? (meta.parentAgentId ? lanes.get(byAgent.get(meta.parentAgentId) ?? '')?.writer : w);
        if (!spawner) continue;
        // Discovery reads ahead of the lane cursor. Wait until the launch has been ingested so
        // a partial import cannot permanently bind this child to an earlier unrelated turn.
        if (meta.fork && !spawner.event(`claude:${this.options.nativeSessionId()}:${meta.fork.resultUuid}:0`)) continue;
        lane = { writer: spawner.child(meta.toolUseId, meta.agentId, meta.info), owner: spawner, agentId: meta.agentId, description: described };
      }
      lanes.set(meta.toolUseId, lane);
      const child = lane.writer;
      const info = await stat(meta.file).catch(() => undefined);
      if (signal?.aborted) return false;
      if (!info) continue;
      const ownerEnd = this.ownerTerminal(lane.owner, meta.agentId);
      // A child that has not changed since it was read is not opened again.
      const seen = `${fileStamp(info)}:${meta.finished}:${meta.stopped}:${exited ?? ''}:${ownerEnd ? `${ownerEnd.status}@${ownerEnd.endedAt}` : ''}`;
      if (lane.read === `${seen}:${child.cursor}`) {
        this.subagentActivity(lane.owner, child, meta, exited);
        continue;
      }
      if (budget <= 0) { caughtUp = false; continue; }
      let cursor = decode(child.cursor);
      if (cursor && !await sameFile(meta.file, cursor)) {
        if (signal?.aborted) return false;
        child.rebuild('identity-changed');
        cursor = undefined;
      }
      if (cursor && repairLegacy) {
        const repair = await this.repairs.planLifecycleRepair(child, [meta.file], cursor, false, signal);
        if (signal?.aborted) return false;
        if (repair && !repair()) { caughtUp = false; continue; }
      }
      cursor = decode(child.cursor);
      if (cursor && !await this.repairs.repairReadImages(child, [meta.file], cursor, signal)) { caughtUp = false; continue; }
      cursor = decode(child.cursor);
      if (signal?.aborted) return false;
      const subagent = this.subagentContext(meta, metaByAgent, mainParents, lane.owner);
      const reader = new LaneRead(this, child, cursor ?? fresh(0, 0), false, undefined, true, subagent);
      const { done, read } = await reader.run([meta.file], budget, signal);
      if (signal?.aborted) return false;
      budget -= read;
      if (limit !== Infinity && read > 0) budget = 0;
      if (!done) { caughtUp = false; continue; }
      // A child stopped or done for good writes no end of its own when it was cut off mid-round, nor one the CLI took with it.
      if (meta.finished || meta.stopped) reader.finish(meta.stopped ? 'cancelled' : 'completed', new Date(info.mtimeMs).toISOString());
      else if (ownerEnd && this.belongsToEndedActivity(reader, child, info.mtimeMs, ownerEnd.endedAt)) reader.finish(ownerEnd.status, ownerEnd.endedAt);
      else if (exited) reader.finish('interrupted', exited);
      this.subagentActivity(lane.owner, child, meta, exited);
      if (repairLegacy || decode(child.cursor)?.lifecycle) {
        lane.read = `${seen}:${child.cursor}`;
        recent.delete(meta.toolUseId);
        recent.set(meta.toolUseId, lane);
        if (recent.size > SERVER_BUDGET.timelineSummaryEntries) recent.delete(recent.keys().next().value!);
      }
    }
    return caughtUp;
  }

  private subagentContext(
    meta: SubagentMeta,
    metaByAgent: ReadonlyMap<string, SubagentMeta>,
    mainParents: ReadonlyMap<string, ClaudeToolParent>,
    owner: LaneWriter,
  ): ClaudeSubagentContext {
    let root = meta;
    const seen = new Set<string>([meta.agentId]);
    while (root.parentAgentId && !seen.has(root.parentAgentId)) {
      const parentMeta = metaByAgent.get(root.parentAgentId);
      if (!parentMeta) break;
      seen.add(parentMeta.agentId);
      root = parentMeta;
    }
    const rootParent = mainParents.get(root.toolUseId);
    const directParent = meta.parentAgentId
      ? new Map(decode(owner.cursor)?.s.meter?.toolParents ?? []).get(meta.toolUseId)
      : rootParent;
    const subagentType = meta.info.subagentType ?? directParent?.subagentType;
    const commandId = directParent?.commandId ?? rootParent?.commandId;
    const nativeMessageId = directParent?.nativeMessageId ?? rootParent?.nativeMessageId;
    return {
      agentId: meta.agentId,
      toolUseId: meta.toolUseId,
      ...(subagentType ? { subagentType } : {}),
      ...(directParent?.stepId ? { parentStepId: directParent.stepId } : {}),
      ...(commandId ? { commandId } : {}),
      ...(nativeMessageId ? { nativeMessageId } : {}),
    };
  }

  private ownerTerminal(owner: LaneWriter, agentId: string): { status: TurnEndStatus; endedAt: string } | undefined {
    const id = activityId('claude', agentId);
    for (const lane of [owner.scratch, owner]) {
      if (!lane) continue;
      const activity = lane.activities.get(id) ?? activityOfEvent(lane.event(id));
      if (!activity) continue;
      if (activity.status === 'running' || activity.status === 'stopping') return undefined;
      if (!activity.endedAt) return undefined;
      if (activity.status === 'failed') return { status: 'failed', endedAt: activity.endedAt };
      if (activity.status === 'stopped') return { status: 'cancelled', endedAt: activity.endedAt };
      if (activity.status === 'completed') {
        // A `completed` report first hits main via `queue-operation` enqueue before the child JSONL flushes
        // its own final `end_turn` row (`fixtures/transcript-hooks/2.1.322/subagent.jsonl`). Wait until the
        // queued report has been consumed before closing an open child turn from owner activity alone.
        if ((decode(lane.cursor)?.s.m.x?.queued?.length ?? 0) > 0) return undefined;
        return { status: 'completed', endedAt: activity.endedAt };
      }
      return undefined;
    }
    return undefined;
  }

  private belongsToEndedActivity(reader: LaneRead, child: LaneWriter, mtimeMs: number, endedAt: string): boolean {
    const endedMs = Date.parse(endedAt);
    if (!Number.isFinite(endedMs)) return false;
    const turnId = reader.openTurnId();
    const openAt = reader.openTurnAt()
      ?? (turnId?.startsWith('claude-turn:')
        ? child.event(`claude:${this.options.nativeSessionId() ?? this.sessionId}:${turnId.slice('claude-turn:'.length)}:0`)?.createdAt
        : undefined);
    if (openAt) {
      const openMs = Date.parse(openAt);
      if (Number.isFinite(openMs)) return openMs <= endedMs;
    }
    return mtimeMs <= endedMs + 2_000;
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
  private readonly wakes = new Map<string, Set<(inputChanged?: boolean) => void>>();

  on(sessionId: string, wake: (inputChanged?: boolean) => void): () => void {
    let set = this.wakes.get(sessionId);
    if (!set) this.wakes.set(sessionId, set = new Set());
    set.add(wake);
    return () => { set.delete(wake); if (!set.size && this.wakes.get(sessionId) === set) this.wakes.delete(sessionId); };
  }

  emit(sessionId: string, inputChanged = false): void {
    for (const wake of this.wakes.get(sessionId) ?? []) { try { wake(inputChanged); } catch { /* a reader's failure is its own */ } }
  }
}
