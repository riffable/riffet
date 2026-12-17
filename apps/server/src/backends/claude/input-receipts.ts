import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import type { NativeWorkbenchEvent, Run, Session } from '../../../../../packages/contracts/src/index.js';
import { agree, bucketOfRun, executionOfLifecycle, lifecycleOf } from '../../store/run-lifecycle.js';
import { completedMessage, queueReleasedOf } from '../input-release.js';
import type { LaneWriter } from '../../journal/ingest.js';
import { transcriptLines, type TranscriptFileStamp } from '../shared/transcript-file.js';
import { ClaudeActivities } from './activity.js';
import { PROBE_BYTES, fileStamp, openFile, parseScannedRow, readRange, record } from './lane-read.js';
import { mapRow, type MapperState } from './row-mapper.js';
import { ClaudeInputQueue, claudeRowSignals, claudeSamePrompt, isClearCommandRow, isNotificationText, promptIdOf, rowText, string, type ClaudeRow } from './rows.js';

export interface ClaudeInputReceiptHooks {
  /** Persisted input fences survive the runtime and the journal's read cursor. */
  inputRuns?: () => readonly Run[];
  inputRun?: (id: string) => Run | undefined;
  inputPromptId?: (commandId: string) => string | undefined;
  inputReceipt?: (event: NativeWorkbenchEvent) => void;
}

interface ClaudeInputReceiptsDeps {
  sessionId(): string;
  session(): Session;
  nativeSessionId(): string | undefined;
  previousNativeSessionIds(): readonly string[] | undefined;
  files(): Promise<readonly (string | undefined)[]>;
  activeTurn(w: LaneWriter): { turnId: string; promptId?: string } | undefined;
  hooks(): ClaudeInputReceiptHooks | undefined;
}

const INPUT_ROWS = new Set(['user', 'queue-operation']);
const LATER_TURN_ROWS = new Set(['user', 'queue-operation', 'system']);

/** A human prompt of the suffix, placed at the row that queued it when the CLI ran it from its queue. */
interface SuffixPrompt { event: NativeWorkbenchEvent; offset: number; at: number; queued?: true }

export function promptText(event: Pick<NativeWorkbenchEvent, 'data'>): string | undefined {
  return string(record(event.data.content)?.text);
}

function suffixPrompt(queue: ClaudeInputQueue, row: ClaudeRow, offset: number, event?: Omit<NativeWorkbenchEvent, 'sequence'>): SuffixPrompt | undefined {
  const queued = queue.take(row, event && promptText(event));
  if (!event) return undefined;
  const projected = { ...event, sequence: 0 };
  if (!queued) return { event: projected, offset, at: Date.parse(event.createdAt) };
  // A dequeue of an input queued before the fence, or a text mismatch, cannot confirm a send.
  const input = queued.input;
  if (queued.matched && input?.offset !== undefined && input.at !== undefined) {
    return { event: projected, offset: input.offset, at: input.at, queued: true };
  }
  return undefined;
}

type InputReceipt = { event: NativeWorkbenchEvent; run: Run };
type InputFence = { run: Run; offset: number; inode?: number };
type InputCommand = { commandId: string; promptText?: string };
type InputRuns = { key: string; version: number; runs: readonly Run[]; recheck: readonly Run[]; fences: Map<string, InputFence[]> };

function inputCommand(run: Run): InputCommand {
  const native = run.native;
  return { commandId: run.commandId, ...(native?.renderedText && native.renderedText !== native.input.text ? { promptText: native.input.text } : {}) };
}

function inputFences(runs: readonly Run[]): Map<string, InputFence[]> {
  const bySession = new Map<string, InputFence[]>();
  for (const run of runs) {
    const native = run.native;
    if (native?.backendId !== 'claude' || !native.nativeSessionId || !native.nativeInputBoundary) continue;
    let fence: Record<string, unknown> | undefined;
    try { fence = record(JSON.parse(native.nativeInputBoundary)); } catch { continue; }
    const offset = fence?.offset;
    const inode = fence?.inode;
    if (fence?.type !== 'claude-transcript' || fence.nativeSessionId !== native.nativeSessionId
      || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0
      || inode !== undefined && typeof inode !== 'number') continue;
    let inputs = bySession.get(native.nativeSessionId);
    if (!inputs) bySession.set(native.nativeSessionId, inputs = []);
    inputs.push({ run, offset, inode });
  }
  return bySession;
}

export interface InputScan {
  nativeSessionId: string;
  inputChange: number;
  key?: string;
  commands: Map<string, InputCommand>;
  receipts: InputReceipt[];
  stamp: TranscriptFileStamp;
  needsHistory?: boolean;
}

interface InputHistory {
  path: string;
  nativeSessionId: string;
  stamp: TranscriptFileStamp;
  start: number;
  offset: number;
  probe: Buffer;
  partial: boolean;
  queue: ClaudeInputQueue;
  users: SuffixPrompt[];
  steps: number;
  bytes: number;
  saturated?: boolean;
}

function unsettledRun(run: Run): boolean {
  return agree('claude/input-receipts.unsettledRun', !run.native?.queueReleasedAt && (run.state === 'queued' || run.state === 'running'
    || run.state === 'interrupted' && run.native?.delivery === 'uncertain'), bucketOfRun(run) === 'active');
}

const fencedWriting = (run: Run): boolean => {
  const ingress = lifecycleOf(run)?.ingress;
  return ingress?.kind === 'fenced' && ingress.phase === 'writing';
};

/** Delivery uncertain and not released: the input holds the queue, or its turn is unresolved. */
function unconfirmedUnreleased(run: Run): boolean {
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return !queueReleasedOf(run) && (life?.ingress.kind === 'unconfirmed_blocking' || execution?.kind === 'unresolved');
}

/** A message written into the CLI whose receipt has not come. */
const unwrittenMessage = (run: Run): boolean => {
  const life = lifecycleOf(run);
  return life?.role === 'message' && (life.ingress.kind === 'fenced' || life.ingress.kind === 'unconfirmed_blocking');
};

export class ClaudeInputReceipts {
  private inputCommands = new Map<string, InputCommand>();
  private needsInputHistory = false;
  private inputScan?: string;
  private partialInputScan?: string;
  private inputHistory?: InputHistory;
  private runSnapshot?: InputRuns;
  private runVersion = 0;
  private unsettledInputs = false;
  private inputChange = 0;
  private readonly repairedInputs = new Set<string>();
  private repairedGeneration?: string;

  constructor(private readonly deps: ClaudeInputReceiptsDeps) {}

  get needsHistory(): boolean { return this.needsInputHistory; }
  get unsettled(): boolean { return this.unsettledInputs; }
  get cachedRuns(): readonly Run[] | undefined { return this.runSnapshot?.runs; }

  commandForPrompt(uuid: string): InputCommand | undefined { return this.inputCommands.get(uuid); }

  inputsChanged(): void {
    this.runSnapshot = undefined;
    this.inputChange += 1;
  }

  currentScan(scan: InputScan | undefined): InputScan | undefined {
    return scan?.inputChange === this.inputChange ? scan : undefined;
  }

  acceptPreparedScan(path: string, scan: InputScan, info: TranscriptFileStamp): InputReceipt[] {
    const inputRun = this.deps.hooks()?.inputRun;
    const currentRuns = !inputRun && scan.receipts.length
      ? new Map(this.inputRuns(`${path}:${fileStamp(info)}`).runs.map(run => [run.id, run])) : undefined;
    const currentClaims = scan.receipts.every(({ event, run }) => {
      const current = inputRun?.(run.id) ?? currentRuns?.get(run.id);
      const native = current?.native;
      return native?.nativeInputBoundary === run.native?.nativeInputBoundary
        && native?.nativeSessionId === scan.nativeSessionId
        && (native.nativeMessageId ? native.nativeMessageId === event.nativeId
          : !agree('claude/input-receipts.acceptPreparedScan.released', Boolean(native.queueReleasedAt), queueReleasedOf(current)));
    });
    if (currentClaims && scan.inputChange === this.inputChange && fileStamp(scan.stamp) === fileStamp(info)) {
      this.acceptInputScan(scan);
      return scan.receipts;
    }
    return [];
  }

  /** Claude writes the local command to the file opened by the confirmed clear handoff. */
  commandForClear(row: ClaudeRow, fileIndex: number): string | undefined {
    const previous = this.deps.previousNativeSessionIds() ?? [];
    const before = previous[fileIndex - 1];
    const after = previous[fileIndex] ?? this.deps.nativeSessionId();
    const at = Date.parse(row.timestamp ?? '');
    if (!before || !after || row.sessionId !== after || !row.uuid || !Number.isFinite(at)) return undefined;
    const candidates = (this.runSnapshot?.runs ?? this.deps.hooks()?.inputRuns?.() ?? []).filter(run => {
      const native = run.native;
      const rendered = native?.renderedText?.trim();
      if (native?.backendId !== 'claude' || !native.slashCommand || !['/new', '/clear'].includes(native.input.text.trim())
        || (rendered !== '/clear' && rendered !== '/new')) return false;
      const timing = native.timings;
      if (native.nativeSessionId !== before || timing?.dispatchAt === undefined || at < timing.dispatchAt) return false;
      if (native.nativeMessageId && !native.nativeMessageId.endsWith(`:${row.uuid}:0`)) return false;
      const upperAt = timing.inputSentAt === undefined ? undefined : rendered === '/new' ? timing.inputSentAt + 5_000 : timing.inputSentAt;
      return upperAt === undefined
        ? agree('claude/input-receipts.commandForClear.dispatching', native.delivery === 'dispatching', fencedWriting(run))
        : agree('claude/input-receipts.commandForClear.completed', run.state === 'completed', completedMessage(run)) && at <= upperAt;
    });
    if (candidates.length === 1) return candidates[0]!.commandId;
    return undefined;
  }

  /**
   * Pairs a settled local slash-command row (e.g. `/context`) with the Run that dispatched it using
   * the Run's byte-offset fence, so repeated sends within seconds never duplicate or swap bubbles.
   */
  commandForLocalCommand(
    row: ClaudeRow,
    fileIndex: number,
    offset: number,
    inode: number | undefined,
    typed: string,
    claimed?: ReadonlyMap<string, string>,
  ): string | undefined {
    const ids = [...(this.deps.previousNativeSessionIds() ?? []), this.deps.nativeSessionId()];
    const nativeSessionId = ids[fileIndex];
    const uuid = typeof row.uuid === 'string' ? row.uuid : undefined;
    if (!nativeSessionId || (row.sessionId !== undefined && row.sessionId !== nativeSessionId) || !uuid) return undefined;
    const runs = this.runSnapshot?.runs ?? this.deps.hooks()?.inputRuns?.() ?? [];
    const fences = (this.runSnapshot?.fences ?? inputFences(runs)).get(nativeSessionId) ?? [];
    const compatible = fences.filter(fence => inode === undefined || fence.inode === undefined || fence.inode === inode);
    const slashFences = compatible.filter(fence => Boolean(fence.run.native?.slashCommand));
    const sameCommand = slashFences.filter(fence => {
      const native = fence.run.native!;
      return claudeSamePrompt(native.renderedText ?? native.input.text, typed);
    });
    const at = Date.parse(row.timestamp ?? '');
    const candidates = sameCommand.filter(fence => {
      const native = fence.run.native!;
      if (native.nativeMessageId && !native.nativeMessageId.endsWith(`:${uuid}:0`)) return false;
      const owner = claimed?.get(fence.run.commandId);
      if (owner && owner !== uuid) return false;
      if (sameCommand.filter(other => other.offset === fence.offset).length !== 1) return false;
      const next = compatible.filter(other => other.offset > fence.offset).reduce((limit, other) => Math.min(limit, other.offset), Infinity);
      if (offset < fence.offset || offset >= next) return false;
      const dispatchAt = native.timings?.dispatchAt;
      if (dispatchAt !== undefined && Number.isFinite(dispatchAt) && Number.isFinite(at) && at < dispatchAt) return false;
      return true;
    });
    return candidates.length === 1 ? candidates[0]!.run.commandId : undefined;
  }

  /** Durable byte positions reinsert the app input before its echo during scratch promotion. */
  fencedInputs(file: number): Array<{ offset: number; inode?: number; runId: string; commandId: string; at: string }> {
    const id = [...(this.deps.previousNativeSessionIds() ?? []), this.deps.nativeSessionId()][file];
    if (!id) return [];
    const fences = this.runSnapshot?.fences ?? inputFences(this.deps.hooks()?.inputRuns?.() ?? []);
    return (fences.get(id) ?? []).flatMap(({ run, offset, inode }) => {
      const native = run.native;
      const at = native?.timings?.dispatchAt;
      if (at === undefined || !Number.isFinite(at)) return [];
      return [{ offset, inode, runId: run.id, commandId: run.commandId, at: new Date(at).toISOString() }];
    }).sort((a, b) => a.offset - b.offset || a.at.localeCompare(b.at));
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
    const nativeSessionId = this.deps.nativeSessionId();
    if (!native || native.backendId !== 'claude' || !nativeSessionId || native.nativeSessionId !== nativeSessionId || !native.nativeInputBoundary) return false;
    const sentAt = native.timings?.inputSentAt ?? native.timings?.dispatchAt;
    if (sentAt === undefined || !Number.isFinite(sentAt)) return false;
    let fence: Record<string, unknown> | undefined;
    try { fence = record(JSON.parse(native.nativeInputBoundary)); } catch { return false; }
    if (fence?.type !== 'claude-transcript' || fence.nativeSessionId !== nativeSessionId
      || !Number.isSafeInteger(fence.offset) || (fence.offset as number) < 0
      || (fence.inode !== undefined && typeof fence.inode !== 'number')) return false;
    const target = w.scratch ?? w;
    if (target.cursor === null || this.deps.activeTurn(w) !== undefined) return false;
    const path = (await this.deps.files()).at(-1);
    if (!path) return false;
    const handle = await openFile(path);
    if (!handle) return false;
    try {
      const stamp = await handle.stat();
      const { ino, size } = stamp;
      const from = fence.offset as number;
      if ((fence.inode !== undefined && fence.inode !== ino) || from > size) return false;
      // Match `scanInputs`: any compatible fence on this inode beyond EOF means the file was truncated.
      const knownRuns = this.deps.hooks()?.inputRuns?.() ?? [run];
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
      const queue = new ClaudeInputQueue();
      const users: SuffixPrompt[] = [];
      let steps = 0;
      const explicitlyEnded = new Set<string>();
      const promptIdsByNativeId = new Map<string, string>();
      let currentPromptNativeId: string | undefined;
      let held = 0;
      for await (const line of transcriptLines(path, { stamp, start: from, allowAppend: true })) {
        if (partial && line.start === from) continue;
        const row = await parseScannedRow(path, stamp, line, undefined, LATER_TURN_ROWS);
        if (steps >= SERVER_BUDGET.transcriptIndexEntries) return false;
        if (!row || row.isSidechain === true || row.agentId !== undefined
          || (row.sessionId !== undefined && row.sessionId !== nativeSessionId)) continue;
        if (row.type === 'queue-operation') {
          const text = typeof row.content === 'string' ? row.content : undefined;
          if (text) held += Buffer.byteLength(text);
          if (held > SERVER_BUDGET.parsedTranscriptBytes) return false;
          steps += 1;
          queue.operation(row.operation, text, () => ({ offset: line.start, at: Date.parse(String(row.timestamp)) }));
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
        const mapper: MapperState = { turnAt: '', calls: new Map(), tasks: new Map(), activities: new ClaudeActivities(this.deps.sessionId()) };
        const event = human ? mapRow(row, line.start, { ...this.deps.session(), nativeSessionId }, mapper, { unbounded: true }, false).find(item => item.type === 'user_message_chunk') : undefined;
        const content = record(row.message)?.content;
        const notification = record(row.origin)?.kind === 'task-notification' || isNotificationText(rowText(content));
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
          steps += 1;
          const user = suffixPrompt(queue, row, line.start, event);
          if (user) users.push(user);
        }
      }
      const rendered = native.renderedText ?? native.input.text;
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
  private inputRuns(key: string): InputRuns {
    const saved = this.runSnapshot;
    if (saved?.key === key) {
      const current = this.deps.hooks()?.inputRun;
      if (!saved.recheck.length || current && saved.recheck.every(run => {
        const next = current(run.id);
        return next?.state === run.state && next.updatedAt === run.updatedAt && next.native?.delivery === run.native?.delivery
          && next.native?.nativeMessageId === run.native?.nativeMessageId
          && next.native?.nativeInputBoundary === run.native?.nativeInputBoundary
          && next.native?.queueReleasedAt === run.native?.queueReleasedAt;
      })) return saved;
    }
    const runs = this.deps.hooks()?.inputRuns?.() ?? [];
    const snapshot = {
      key, version: ++this.runVersion, runs, fences: inputFences(runs),
      recheck: runs.filter(run => unsettledRun(run) || agree('claude/input-receipts.inputRuns.uncertain', run.native?.delivery === 'uncertain' && !run.native.queueReleasedAt, unconfirmedUnreleased(run))),
    };
    this.unsettledInputs = runs.some(unsettledRun);
    this.runSnapshot = runs.length <= SERVER_BUDGET.transcriptIndexEntries ? snapshot : undefined;
    return snapshot;
  }

  acceptInputScan(scan: InputScan): void {
    if (scan.nativeSessionId !== this.deps.nativeSessionId()) return;
    this.inputCommands = scan.commands;
    if (scan.needsHistory) this.partialInputScan = scan.key;
    else this.inputScan = scan.key;
    this.needsInputHistory = scan.needsHistory === true;
  }

  async scanInputs(w: LaneWriter, path: string, budget: number, signal?: AbortSignal): Promise<InputScan | undefined> {
    const nativeSessionId = this.deps.nativeSessionId();
    if (!this.deps.hooks()?.inputRuns || !nativeSessionId) return undefined;
    const inputChange = this.inputChange;
    const handle = await openFile(path);
    if (!handle) return undefined;
    try {
      const stamp = await handle.stat();
      const { runs, fences, version } = this.inputRuns(`${path}:${fileStamp(stamp)}`);
      const { ino, size } = stamp;
      const cachedHistory = this.inputHistory;
      if (cachedHistory && (cachedHistory.path !== path || cachedHistory.nativeSessionId !== nativeSessionId
        || cachedHistory.stamp.dev !== stamp.dev || cachedHistory.stamp.ino !== ino || cachedHistory.stamp.size > size)) this.inputHistory = undefined;
      const compatible = (fences.get(nativeSessionId) ?? []).filter(fence => fence.inode === undefined || fence.inode === ino);
      const commands = new Map<string, InputCommand>();
      const receipts: InputReceipt[] = [];
      const scan: InputScan = { nativeSessionId, inputChange, commands, receipts, stamp };
      // A later fence beyond EOF means this inode was truncated; no earlier fence remains proof.
      if (compatible.some(fence => fence.offset > size)) return scan;
      const eligible = compatible.filter(({ run }) => !run.native!.slashCommand
        && agree('claude/input-receipts.eligible', run.native!.intent !== 'steer'
          && !run.native!.nativeMessageId && !run.native!.queueReleasedAt && ['dispatching', 'input_sent', 'uncertain'].includes(run.native!.delivery),
        unwrittenMessage(run)));
      const key = JSON.stringify([nativeSessionId, version, eligible.map(({ run }) => this.deps.hooks()?.inputPromptId?.(run.commandId))]);
      if (key === this.inputScan || budget !== Infinity && key === this.partialInputScan) return undefined;

      const prefix = `claude:${nativeSessionId}:`;
      for (const { run } of compatible) {
        const id = run.native!.nativeMessageId;
        if (!id?.startsWith(prefix) || !id.endsWith(':0') || id.startsWith(`${prefix}queue:`)) continue;
        commands.set(id.slice(prefix.length, -2), inputCommand(run));
        // The Run already named its exact native row. Repair it from the Journal if needed.
        const event = (w.scratch ?? w).event(id) ?? w.event(id);
        if (event?.type === 'user_message_chunk' && event.data.commandId !== run.commandId && !run.native!.slashCommand) receipts.push({ event, run });
      }
      const earlier = (this.deps.previousNativeSessionIds() ?? []).map(id => `claude:${id}:`);
      for (const run of earlier.length ? runs : []) {
        const id = run.native?.nativeMessageId;
        const prior = id?.endsWith(':0') ? earlier.find(item => id.startsWith(item) && !id.startsWith(`${item}queue:`)) : undefined;
        if (prior) commands.set(id!.slice(prior.length, -2), inputCommand(run));
      }

      const recent = eligible.filter(fence => size - fence.offset <= budget);
      scan.needsHistory = recent.length !== eligible.length;
      scan.key = key;
      if (!scan.needsHistory && budget !== Infinity) this.inputHistory = undefined;
      if (!recent.length) return scan;
      const start = recent.reduce((offset, fence) => Math.min(offset, fence.offset), size);
      const old = budget === Infinity ? this.inputHistory : undefined;
      if (old) this.inputHistory = undefined;
      const reuse = old && old.nativeSessionId === nativeSessionId && old.path === path && old.start === start
        && old.stamp.dev === stamp.dev && old.stamp.ino === stamp.ino
        && (fileStamp(old.stamp) === fileStamp(stamp) || stamp.size > old.stamp.size
          && old.probe.equals(await readRange(handle, old.offset - old.probe.length, old.offset)));
      const history: InputHistory = reuse ? old : {
        path, nativeSessionId, stamp, start, offset: start, probe: Buffer.alloc(0),
        // A fence in the middle of an unfinished row cannot claim that row.
        partial: start > 0 && (await readRange(handle, start - 1, start))[0] !== 0x0a,
        queue: new ClaudeInputQueue(), users: [], steps: 0, bytes: 0,
      };
      history.stamp = stamp;
      const { queue, users } = history;
      const saturate = () => {
        history.saturated = true;
        history.users.length = history.queue.entries.length = 0;
        if (budget === Infinity) this.inputHistory = history;
      };
      if (history.saturated) { this.inputHistory = history; return undefined; }
      for await (const line of transcriptLines(path, { stamp, start: history.offset, signal, allowAppend: true, probeBytes: PROBE_BYTES })) {
        history.offset = line.end;
        const tail = line.tail!;
        history.probe = tail.length === PROBE_BYTES ? tail : Buffer.concat([history.probe, tail]).subarray(-PROBE_BYTES);
        if (history.partial && line.start === start) continue;
        const row = await parseScannedRow(path, stamp, line, signal, INPUT_ROWS);
        if (history.steps >= SERVER_BUDGET.transcriptIndexEntries) { saturate(); return undefined; }
        if (!row || row.isSidechain === true || row.agentId !== undefined
          || (row.sessionId !== undefined && row.sessionId !== nativeSessionId)) continue;
        if (row.type === 'queue-operation') {
          const text = typeof row.content === 'string' ? row.content : undefined;
          if (text) history.bytes += Buffer.byteLength(text);
          if (history.bytes > SERVER_BUDGET.parsedTranscriptBytes) { saturate(); return undefined; }
          history.steps += 1;
          queue.operation(row.operation, text, () => ({ offset: line.start, at: Date.parse(String(row.timestamp)) }));
          continue;
        }
        if (row.type !== 'user' || isClearCommandRow(row)) continue;
        const prompt = claudeRowSignals(row).some(signal => signal.type === 'prompt');
        const human = typeof row.uuid === 'string' && row.isMeta !== true && row.isCompactSummary !== true && row.isVisibleInTranscriptOnly !== true
          && (record(row.origin)?.kind === undefined || record(row.origin)?.kind === 'human');
        const mapper: MapperState = { turnAt: '', calls: new Map(), tasks: new Map(), activities: new ClaudeActivities(this.deps.sessionId()) };
        const event = human ? mapRow(row, line.start, { ...this.deps.session(), nativeSessionId }, mapper, { unbounded: true }, false).find(event => event.type === 'user_message_chunk') : undefined;
        // A report that only settles background work opens no turn, yet still took its entry off the queue.
        const content = record(row.message)?.content;
        const notification = record(row.origin)?.kind === 'task-notification' || isNotificationText(rowText(content));
        if (prompt || event || notification) {
          if (event) history.bytes += Buffer.byteLength(JSON.stringify(event));
          if (history.bytes > SERVER_BUDGET.parsedTranscriptBytes) { saturate(); return undefined; }
          history.steps += 1;
          const user = suffixPrompt(queue, row, line.start, event);
          if (user) users.push(user);
        }
      }
      if (signal?.aborted || nativeSessionId !== this.deps.nativeSessionId()) return undefined;
      if (budget === Infinity) this.inputHistory = history;
      // Slash-command runs (e.g. /usage opening a TUI overlay) may append 0 bytes to JSONL before the next
      // conversation message dispatches. Keep message-fence collision and upper-bound checks within message runs.
      const messageFences = compatible.filter(({ run }) => !run.native!.slashCommand);
      const matches = recent.map(fence => {
        const native = fence.run.native!;
        const next = messageFences.filter(other => other.offset > fence.offset).reduce((limit, other) => Math.min(limit, other.offset), Infinity);
        const at = native.timings?.dispatchAt;
        const hookPrompt = this.deps.hooks()?.inputPromptId?.(fence.run.commandId);
        const candidates = users.filter(user => {
          if (compatible.some(other => other.run.native!.nativeMessageId === user.event.nativeId)
            || messageFences.filter(other => other.offset === fence.offset).length !== 1
            || user.offset < fence.offset || user.offset >= next || at === undefined || !Number.isFinite(at)
            || !Number.isFinite(user.at) || user.at < at
            // A queued input is the queue receipt's to claim; this only settles one whose send was left unknown.
            || user.queued && agree('claude/input-receipts.matches.uncertain', native.delivery !== 'uncertain', lifecycleOf(fence.run)?.ingress.kind !== 'unconfirmed_blocking')) return false;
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
        commands.set(event.nativeAliases![0]!, inputCommand(match.run));
        receipts.push({ event, run: match.run });
      }
      return scan;
    } finally { await handle.close(); }
  }

  /** Repair already-ingested rows before announcing their receipt; the input itself is never replayed. */
  publishInputs(writer: LaneWriter, receipts: readonly InputReceipt[]): void {
    if (!receipts.length) return;
    if (this.repairedGeneration !== writer.generation) {
      this.repairedInputs.clear();
      this.repairedGeneration = writer.generation;
    }
    for (const { event, run } of receipts) {
      if (run.native?.nativeSessionId !== this.deps.nativeSessionId()) { this.inputScan = this.partialInputScan = undefined; continue; }
      const recent = writer.scratch ?? writer;
      const w = recent.canReproject(event) ? recent : writer;
      if (!w.canReproject(event)) { this.inputScan = this.partialInputScan = undefined; continue; }
      const mapped = w.event(event.nativeId);
      w.commit({ events: [{ ...(mapped ?? event), data: { ...(mapped ?? event).data, commandId: run.commandId } }], cursor: w.cursor!, reproject: true });
      const nativeTurnId = mapped?.nativeTurnId ?? event.nativeTurnId ?? event.runId!;
      if (!w.turnEndStatus(nativeTurnId)) w.turnStarted(nativeTurnId, event.createdAt, run.id);
      const receiptId = `${run.id}:${event.nativeId}`;
      if (this.repairedInputs.has(receiptId)) continue;
      this.repairedInputs.add(receiptId);
      if (this.repairedInputs.size > SERVER_BUDGET.timelineSummaryEntries) this.repairedInputs.delete(this.repairedInputs.values().next().value!);
      this.deps.hooks()?.inputReceipt?.({ ...event, runId: run.id, nativeTurnId,
        type: 'native_input_receipt', data: { commandId: run.commandId, nativeSessionId: this.deps.nativeSessionId() } });
    }
  }
}
