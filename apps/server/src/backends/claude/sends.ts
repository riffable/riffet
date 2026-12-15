import { isAfterWriteReceipt, waitFor, type SurfaceReading, type TerminalSurfaceFrame, type TerminalWriteReceipt } from '@riffet/plugin-api/kit';
import type { ClaudeSurfaceReader } from './surface.js';
import type { ClaudeScreenState } from './launch.js';
import { statSync } from 'node:fs';
import type { NativeStatus, NativeStopRequest, NativeTurnTarget, NativeWorkbenchEvent, Session, TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import { AppError } from '../../errors.js';
import { materializeNativeInput } from '../attachments.js';
import type { NativeBackendHost, NativeBackendSendRequest } from '../types.js';
import { claudeTasksEntryShown } from '../../adapters/cli/claude-code.js';
import type { ClaudeTranscriptReads } from './transcript-reads.js';
import { claudePromptKey, claudeSamePrompt, stripPastedContent } from './rows.js';
import { type ClaudeHookState } from './session-state.js';
import { string, backendId, asRecord, canUnwindLocalOverlay } from './launch.js';
import { ComposerDriver, checkSendInterrupt, type PasteBlock, type PendingSend } from './composer.js';
import { READY_GATE_MS } from './ready-gate.js';
import { recordCompatSignal } from '../../compat-signals.js';
import { admit, type AdmissionRejection } from './admission.js';

export const RECEIPT_TIMEOUT_MS = 90_000;

export const MAX_REMEMBERED_PROMPTS = 200;

const MAX_RECENT_SENDS = 8;
const SUBMIT_LATE_POLL_MS = 500;
/** Extra time for a delayed repaint after releasing the initial composer lease. */
const SUBMIT_LATE_TIMEOUT_MS = 3_000;

type SubmitBlock = PasteBlock | 'frame_unavailable' | 'native_turn_open' | 'foreground_busy'
  | 'enter_surface_unknown' | 'route_blocked' | 'interaction_busy';
type SubmitCheck = (frame: TerminalSurfaceFrame | undefined, terminal: TerminalInfo) => SubmitBlock | undefined;

/** How long a send waits for a launch to finish starting before it is refused and queued again. */
const STARTING_SEND_WAIT_MS = READY_GATE_MS + 5_000;

interface ActiveWebTurn { commandId: string; runId: string; promptId?: string; }

/** An untested version leaves a multi-step screen action to the terminal; counted for `riffet doctor`. */
function conservativeHold(version: string, message: string): AppError {
  recordCompatSignal('claude', 'conservative-hold', version);
  return new AppError('CLI_BUSY', message, 409);
}

function isSyntheticPrompt(prompt: string | undefined, payload: Record<string, unknown>): boolean {
  const origin = string(asRecord(payload.origin)?.kind);
  if (origin !== undefined && origin !== 'human') return true;
  return prompt !== undefined && /^\s*<task-notification\b/i.test(prompt);
}

/** Whether `seen` contains `want` as a complete wrapped segment (delimited by start/end, whitespace, or XML tag angle brackets). */
function isWrappedPrompt(want: string, seen: string): boolean {
  if (!want || seen.length <= want.length) return false;
  for (let at = seen.indexOf(want); at >= 0; at = seen.indexOf(want, at + 1)) {
    const before = at === 0 ? '' : seen[at - 1]!;
    const after = at + want.length === seen.length ? '' : seen[at + want.length]!;
    const leftOk = !before || before === ' ' || before === '>';
    const rightOk = !after || after === ' ' || after === '<';
    if (leftOk && rightOk) return true;
  }
  return false;
}

/** Length and first mismatch offset for mismatch diagnostics (never logs prompt content). */
function promptDiffSummary(sent: string, hook: string | undefined): { sentLength: number; hookLength: number; firstDiffOffset: number } {
  const a = sent.replace(/\r\n/g, '\n').trim().replace(/\s+/g, ' ');
  const b = hook === undefined ? '' : claudePromptKey(hook);
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return { sentLength: a.length, hookLength: b.length, firstDiffOffset: i };
}

/**
 * Whether what the CLI says it was given could be what was sent: the same text (through the verified
 * paste-unwrapping + `samePromptText` transform), or the sent text enclosed in a hook/IDE wrapper.
 * Arbitrary edit distance and shortened substrings are refused so a similar manual prompt typed in
 * the terminal cannot be misbound to this run.
 */
function promptConsistent(hook: string | undefined, sent: Pick<PendingSend, 'text' | 'echo'>): boolean {
  if (hook === undefined) return true;
  const unwrapped = stripPastedContent(hook);
  const seen = unwrapped.replace(/\r\n/g, '\n').trim().replace(/\s+/g, ' ');
  if (!seen) return true;
  return [sent.text, sent.echo].some(expected => {
    const want = expected.replace(/\r\n/g, '\n').trim().replace(/\s+/g, ' ');
    return !want || claudeSamePrompt(expected, hook) || isWrappedPrompt(want, seen);
  });
}

/** What the group takes from `ClaudeSessionRuntime`: values read on demand and callbacks, never the runtime itself. */
export interface ClaudeSendsDeps {
  composer: ComposerDriver;
  host: NativeBackendHost;
  nativeSessionId: string;
  transcript: ClaudeTranscriptReads;
  locateTranscript(): Promise<string | undefined>;
  disposed(): boolean;
  session(): Session;
  started(): boolean;
  state(): ClaudeHookState;
  status(): NativeStatus;
  terminalId(): string | undefined;
  assertExpectedStop(stop: NativeStopRequest, terminalId: string, allowEnded?: boolean, stopping?: NativeTurnTarget): Promise<void>;
  surfaceReader: ClaudeSurfaceReader;
  blocksSend(surface: ClaudeScreenState, options?: { allowUnwindable?: boolean }): boolean;
  inspect(frame: TerminalSurfaceFrame | undefined, terminal: TerminalInfo, options?: { expectedOwnedText?: string }): ClaudeScreenState;
  observeSurface(surface: ClaudeScreenState): void;
  logSurface(op: 'send', decision: AdmissionRejection, surface?: ClaudeScreenState): void;
  logSubmitBlock(reason: SubmitBlock, frame?: TerminalSurfaceFrame, reading?: SurfaceReading): void;
  recordReceiptOrphan(): void;
  noteActivity(): void;
  ownPublishedTurn(promptId: string | undefined, runId: string): void;
  refreshTranscript(follow?: boolean): Promise<void>;
  schedulePolling(): void;
  stopLateTurn(promptId: string): Promise<void>;
  untestedVersion(): Promise<string | undefined>;
  waitUntil(done: () => boolean, timeoutMs: number, probe?: () => Promise<boolean>): Promise<boolean>;
}

/** Messages on their way into the CLI: the write, its receipt, the CLI's own input queue, and which transcript row belongs to which send. */
export class ClaudeSends {
  pendingSend?: PendingSend;
  /**
   * The last few messages this process typed. When the CLI is interrupted before it has answered, it puts
   * the message back into its input box; seeing one of these there is how a stale message is told from a draft.
   */
  private readonly recentSends: PendingSend[] = [];
  private readonly orphanedReceipts = new WeakSet<PendingSend>();
  /** Commands whose Run already got its terminal event, so a second cause for the same end says nothing. */
  readonly closedCommands = new Set<string>();
  /** Prompt ids the hook has announced: a send claims the first one it has not seen. */
  private readonly seenPromptIds = new Set<string>();
  activeWebTurn?: ActiveWebTurn;
  constructor(private readonly deps: ClaudeSendsDeps) {}

  /** Recent fenced writes are kept only for native stop and live hook ownership. */
  claimables(): PendingSend[] {
    return this.recentSends.filter(send => send.fenced && !send.received && !this.closedCommands.has(send.commandId)).slice(-1);
  }

  /** The send's turn is the one in flight: its end is the Run's end. */
  private bindWebTurn(send: PendingSend, promptId: string | undefined): void {
    if (send.command) return;
    if (send.stopRequested) {
      send.stopRequested = false;
      if (promptId) void this.deps.stopLateTurn(promptId);
    }
    this.activeWebTurn = { commandId: send.commandId, runId: send.runId, ...(promptId ? { promptId } : {}) };
    this.deps.ownPublishedTurn(promptId, send.runId);
  }

  /** Release the receipt/terminal wait so the serialized native stop can acquire its turn. No PTY write. */
  requestInterrupt(): void {
    const pending = this.pendingSend ?? this.lastWrite;
    if (!pending || pending.received) return;
    pending.interruptRequested = true;
    if (pending.submittedAt !== undefined && !pending.promptSeen) pending.stopRequested = true;
  }

  private assertTurnIdle(attention?: boolean): void {
    const decision = admit({ op: 'send', stage: 'turn', nativeTurnOpen: this.deps.state().mainTurn.kind !== 'idle', attention });
    if (decision.allow) return;
    this.deps.logSurface('send', decision);
    if (decision.kind === 'interaction') {
      throw new AppError('CLI_INTERACTION_REQUIRED', 'Resolve the pending Claude interaction before sending another message', 409);
    }
    throw new AppError('CLI_BUSY', 'Claude Code is working on another turn', 409);
  }

  /**
   * `deliverText` replaces what is typed into the CLI while the run keeps the user's own text.
   * `command` is the adapter's verdict on whether the CLI answers this in its own pane; a skill,
   * leading or moved to the front, runs as a turn this runtime tracks. Without a verdict a leading
   * `/` decides.
   */
  async send(request: NativeBackendSendRequest, options: { deliverText?: string; command?: boolean } = {}): Promise<void> {
    const terminalId = this.deps.terminalId();
    if (!terminalId || !this.deps.started()) throw new AppError('TERMINAL_NOT_RUNNING', 'Claude Code is not running', 409);
    // Whether the main agent is free is the state's to say (background agents do not occupy it), so a
    // message sent while only background work runs is written straight away.
    // A CLI that is still drawing its first screen is a few seconds from its input box. Waiting for it
    // here delivers the first message as soon as it can take it; refusing would send the run back to the
    // queue for another round of preparation. One that is not ready in time is refused as before.
    if (this.deps.state().process === 'starting') {
      const process = () => this.deps.state().process;
      await this.deps.waitUntil(() => this.deps.disposed() || process() !== 'starting' || this.deps.status().phase === 'attention', STARTING_SEND_WAIT_MS);
      if (this.deps.disposed() || this.deps.terminalId() !== terminalId
        || (process() !== 'alive' && this.deps.status().phase !== 'attention')) {
        throw new AppError('CLI_BUSY', 'Claude Code is still starting', 409);
      }
    }
    this.assertTurnIdle(this.deps.status().phase === 'attention');
    const { deliverText } = options;
    const { text } = await materializeNativeInput(this.deps.host, deliverText === undefined ? request.input : { ...request.input, text: deliverText });
    // `/compact` is a turn: it runs for a while, ends with its own record, and is the Run's to wait for.
    const compact = /^\/compact(?:\s|$)/.test(request.input.text.trim());
    const isSlashCommand = !compact && (options.command ?? request.input.text.trimStart().startsWith('/'));
    const echo = deliverText === undefined ? text : request.sourceText ?? request.input.text;
    const path = this.deps.transcript.path ?? await this.deps.locateTranscript();
    const pending: PendingSend = {
      commandId: request.commandId, runId: request.runId, text, command: isSlashCommand, echo,
      promptSeen: false, fenced: false,
    };
    let rejected: { reason: SubmitBlock; frame?: TerminalSurfaceFrame } = { reason: 'frame_unavailable' };
    let reported: SubmitBlock | undefined;
    const check: SubmitCheck = (frame, terminal) => {
      const reason = !frame ? 'frame_unavailable'
        : this.deps.composer.pasteBlock(frame, terminal, pending.text)
          ?? this.enterBlock(frame, terminal, pending);
      if (reason) rejected = { reason, frame: frame ?? rejected.frame };
      return reason;
    };
    const report = (reason?: SubmitBlock, frame?: TerminalSurfaceFrame) => {
      if (reason) rejected = { reason, frame: frame ?? rejected.frame };
      if (reported === rejected.reason) return;
      reported = rejected.reason;
      const last = rejected.frame;
      const reading = last && this.deps.surfaceReader.resolve(last, { id: last.terminalId, epoch: last.epoch }, false, pending.text).reading;
      this.deps.logSubmitBlock(rejected.reason, last, reading);
    };
    const expectedModel = request.config.model ?? this.deps.session().model;
    try {
      const untested = await this.deps.untestedVersion();
      try { await this.deps.refreshTranscript(); }
      catch { throw new AppError('CLI_BUSY', 'Claude Code transcript could not be checked before sending', 409); }
      const { epoch, entered, pasteReceipt } = await this.deps.host.withSessionLock(this.deps.session().id, async () => {
        const decision = admit({ op: 'send', stage: 'write', writeInProgress: Boolean(this.pendingSend)
          || this.deps.disposed() || this.deps.terminalId() !== terminalId });
        if (!decision.allow) {
          this.deps.logSurface('send', decision);
          throw new AppError('CLI_BUSY', 'Claude Code already has a write in progress', 409);
        }
        this.pendingSend = pending;
        return this.deps.surfaceReader.withInteraction(() => this.deps.host.terminal.withInteraction(terminalId, async control => {
          const info = await this.deps.host.terminal.get(terminalId);
          const capture = () => this.deps.surfaceReader.capture(info, { fresh: true }, control);
          let frame = await capture();
          let surface = this.deps.inspect(frame, info);
          // A terminal dialog can appear between polls while the input box is still visible.
          const verifyRoute = (allowUnwindable = false) => {
            if (!frame || surface.kind === 'unknown' && !(allowUnwindable && canUnwindLocalOverlay(surface))) return;
            const decision = admit({ op: 'send', stage: 'route', routeBlocked: this.deps.blocksSend(surface, { allowUnwindable }) });
            if (decision.allow) return;
            this.deps.observeSurface(surface);
            this.deps.logSurface('send', decision, surface);
            throw new AppError('CLI_INTERACTION_REQUIRED', 'Claude Code is not at its input prompt; check its terminal', 409);
          };
          verifyRoute(true);
          this.assertTurnIdle(this.deps.status().phase === 'attention');
          // On an alive, idle session with no pending Hook, unwind any local TUI overlay stack (e.g. /usage,
          // multi-level /mcp, /help, /model, Background) with bounded physical Escape steps back to main_composer.
          if (frame && surface.kind !== 'composer' && canUnwindLocalOverlay(surface)) {
            checkSendInterrupt(pending);
            if (untested) {
              throw conservativeHold(untested,
                `Claude Code ${untested} is showing an overlay panel; close it in the terminal to return to the input box`);
            }
            const unwound = await this.deps.composer.unwindToMainComposer(
              control,
              info,
              frame,
              (candidate, terminal) => this.deps.inspect(candidate, terminal),
              nextSurface => canUnwindLocalOverlay(nextSurface),
            );
            if (!unwound.reached) {
              const latest = await this.deps.host.terminal.get(terminalId);
              if (latest.epoch !== info.epoch || unwound.reason === 'binding_changed') {
                throw new AppError('TERMINAL_INTERACTION_STALE', 'Claude Code terminal control changed before sending', 409);
              }
              frame = unwound.frame ?? await capture();
              surface = this.deps.inspect(frame, info);
              this.deps.observeSurface(surface);
              this.deps.blocksSend(surface);
              throw new AppError('CLI_INTERACTION_REQUIRED', 'Claude Code overlay could not be dismissed back to its input prompt; check its terminal', 409);
            }
            // Unwinding a local TUI overlay (e.g. /usage, /mcp) may flush local_command rows to JSONL.
            // Sync the journal before capturing the post-unwind byte fence so the tail check stays aligned.
            await this.deps.refreshTranscript();
            const postPath = this.deps.transcript.path ?? path;
            if (postPath && this.deps.host.journal) {
              try {
                const postStat = statSync(postPath);
                const postTail = this.deps.transcript.tailPosition;
                if (postStat.size && (postTail?.offset !== postStat.size || postTail.inode !== postStat.ino)) {
                  await this.deps.refreshTranscript();
                }
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
              }
            }
            frame = await capture();
            surface = this.deps.inspect(frame, info);
            verifyRoute(false);
          }
          // A reader can leave the keyboard on a background agent or the footer's tasks entry.
          if (frame && surface.kind === 'composer' && (surface.keyboard === 'subagent_composer' || surface.keyboard === 'footer')) {
            if (untested) {
              const tasks = surface.keyboard === 'footer' && claudeTasksEntryShown(frame.grid);
              throw conservativeHold(untested, tasks
                ? `Claude Code ${untested} has its background tasks entry focused; give its input box the keyboard`
                : `Claude Code ${untested} is showing a background agent; switch its terminal back to the main agent`);
            }
            frame = await this.deps.composer.focusMainComposer(control, info, frame);
            surface = this.deps.inspect(frame, info);
            verifyRoute();
          }
          // An interrupted turn can put the exact earlier message back in the composer.
          const currentFrame = frame;
          const earlier = currentFrame && surface.keyboard === 'main_composer' && surface.foreground === 'ready' && surface.draft
            ? this.recentSends.findLast(send => this.deps.composer.ownsDraft(currentFrame, info, send.text)) : undefined;
          if (earlier) {
            frame = await this.deps.composer.wipeComposer(control, info, earlier.text);
            surface = this.deps.inspect(frame, info);
            verifyRoute();
          }
          if (frame) this.deps.observeSurface(surface);
          const admission = admit({ op: 'send', stage: 'paste', frame: frame !== undefined, surface,
            routeBlocked: frame !== undefined && this.deps.blocksSend(surface) });
          if (!admission.allow) {
            this.deps.logSurface('send', admission, surface);
            throw new AppError(admission.kind === 'busy' ? 'CLI_BUSY' : 'CLI_INTERACTION_REQUIRED',
              'Claude Code is not ready to accept a new message. Check its terminal.', 409);
          }
          let inputFile: ReturnType<typeof statSync> | undefined;
          const currentPath = this.deps.transcript.path ?? path;
          if (currentPath) {
            try { inputFile = statSync(currentPath); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          }
          const terminal = await this.deps.host.terminal.get(terminalId);
          this.assertTurnIdle();
          if (terminal.epoch !== surface.epoch) throw new AppError('TERMINAL_INTERACTION_STALE', 'Claude Code terminal control changed before sending', 409);
          const tail = this.deps.transcript.tailPosition;
          if (inputFile?.size && this.deps.host.journal && (tail?.offset !== inputFile.size || tail.inode !== inputFile.ino)) {
            throw new AppError('CLI_BUSY', 'Claude Code transcript changed before sending', 409);
          }
          request.beforeWrite?.();
          checkSendInterrupt(pending);
          request.commitDispatchFence({
            backendId, nativeSessionId: this.deps.nativeSessionId, terminalId, terminalEpoch: terminal.epoch,
            baselineSequence: 0, renderedText: text, slashCommand: isSlashCommand,
            nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: this.deps.nativeSessionId,
              offset: inputFile?.size ?? 0, ...(inputFile ? { inode: inputFile.ino } : {}) }),
            resolvedConfig: { model: expectedModel, mode: request.config.mode, approval: request.config.approval },
          });
          pending.fenced = true;
          this.recentSends.push(pending);
          if (this.recentSends.length > MAX_RECENT_SENDS) this.recentSends.shift();
          const pasteReceipt = await this.deps.composer.writePaste(control, text, frame);
          const entered = await this.deps.composer.submitPaste(control, info, pending, candidate => !check(candidate, info), pasteReceipt);
          return { epoch: terminal.epoch, entered, pasteReceipt };
        }));
      });
      if (!entered && !pending.received && !pending.promptSeen) {
        checkSendInterrupt(pending);
        report();
        await this.submitLate(terminalId, epoch, pending, check, report, pasteReceipt);
      }
      // A /clear is a binding change. Keep admission closed until the old journal has drained and
      // SessionStart has registered the replacement runtime. Neither write lock is held here.
      if (text.trim() === '/clear') {
        const rebound = () => this.deps.host.getSession(this.deps.session().id).previousNativeSessionIds?.includes(this.deps.nativeSessionId) === true;
        await this.deps.waitUntil(() => rebound() || this.deps.disposed(), RECEIPT_TIMEOUT_MS);
        if (!rebound()) throw new AppError('NATIVE_SEND_UNCONFIRMED', 'Claude Code did not confirm the new session after /clear', 409);
      }
    } finally {
      if (this.pendingSend === pending) this.pendingSend = undefined;
      this.deps.schedulePolling();
    }
  }

  private enterBlock(frame: TerminalSurfaceFrame, info: TerminalInfo, pending: PendingSend): SubmitBlock | undefined {
    const surface = this.deps.inspect(frame, info, { expectedOwnedText: pending.text });
    const nativeTurnOpen = this.deps.state().mainTurn.kind !== 'idle';
    const decision = admit({ op: 'enter', surface, nativeTurnOpen });
    if (!decision.allow) {
      if (nativeTurnOpen) return 'native_turn_open';
      return decision.reason === 'foreground_busy' ? 'foreground_busy' : 'enter_surface_unknown';
    }
    if (this.deps.blocksSend(surface)) return 'route_blocked';
  }

  /** This path can submit a late paste once; successful submission leaves receipt waiting to the actor. */
  private async submitLate(
    terminalId: string,
    epoch: number,
    pending: PendingSend,
    check: SubmitCheck,
    report: (reason?: SubmitBlock, frame?: TerminalSurfaceFrame) => void,
    pasteReceipt?: TerminalWriteReceipt,
  ): Promise<void> {
    const startedAt = performance.now();
    let deadline = startedAt + SUBMIT_LATE_TIMEOUT_MS;
    const screenTurnDeadline = startedAt + RECEIPT_TIMEOUT_MS;
    const wake = this.deps.surfaceReader.createWake(terminalId, { mode: 'sync_or_quiet', quietMs: 40, maxIntervalMs: 200, deltaOnly: true });
    const outcome = await waitFor<'done' | 'timeout' | { error: unknown }>(async () => {
      try {
        if (this.deps.disposed()) return 'timeout';
        checkSendInterrupt(pending);
        if (pending.received || pending.promptSeen) return 'done';
        const terminal = await this.deps.host.terminal.get(terminalId);
        if (terminal.epoch !== epoch || terminal.state !== 'running') {
          throw new AppError('NATIVE_SEND_UNCONFIRMED', 'Claude Code terminal changed before confirming the paste', 409);
        }
        const captured = await this.deps.surfaceReader.capture(terminal, { fresh: true }).catch(() => undefined);
        const now = performance.now();
        if (captured && (!isAfterWriteReceipt(captured, pasteReceipt) || captured.syncActive === true)) {
          if (this.deps.state().mainTurn.kind !== 'idle') deadline = now + SUBMIT_LATE_TIMEOUT_MS;
          return now >= deadline ? 'timeout' : undefined;
        }
        const block = check(captured, terminal);
        // A terminal prompt or task notification can start between our send fence and the actual
        // paste. Keep the same draft and fence until that turn ends; Enter during it may absorb
        // the text and render another user row. With only screen evidence the wait stays bounded.
        if (this.deps.state().mainTurn.kind !== 'idle' || (block === 'foreground_busy' && now < screenTurnDeadline)) {
          deadline = now + SUBMIT_LATE_TIMEOUT_MS;
        }
        if (block) {
          report();
          return now >= deadline ? 'timeout' : undefined;
        }
        if (now > deadline) return 'timeout';
        const entered = await this.deps.host.withSessionLock(this.deps.session().id, async () => {
          checkSendInterrupt(pending);
          const session = this.deps.host.getSession(this.deps.session().id);
          const info = await this.deps.host.terminal.get(terminalId);
          if (this.deps.disposed() || session.nativeSessionId !== this.deps.nativeSessionId || session.terminalId !== terminalId
            || info.epoch !== epoch || info.state !== 'running') {
            throw new AppError('NATIVE_SEND_UNCONFIRMED', 'Claude Code terminal changed before confirming the paste', 409);
          }
          return this.deps.host.terminal.withInteraction(terminalId, control =>
            this.deps.composer.submitVisiblePaste(control, info, pending, candidate =>
              performance.now() <= deadline && !check(candidate, info), pasteReceipt));
        }).catch(error => {
          if (error instanceof AppError && error.code === 'TERMINAL_INTERACTION_BUSY') {
            report('interaction_busy', captured);
            return false;
          }
          throw error;
        });
        if (entered || pending.received || pending.promptSeen) return 'done';
        report();
        return performance.now() >= deadline ? 'timeout' : undefined;
      } catch (error) {
        return { error };
      }
    }, { timeoutMs: Number.POSITIVE_INFINITY, intervalMs: SUBMIT_LATE_POLL_MS, wake, maxStallAllowanceMs: 0 });
    if (outcome === 'done') return;
    if (outcome && typeof outcome === 'object') throw outcome.error;
    throw new AppError('NATIVE_SEND_UNCONFIRMED', 'Claude Code has not confirmed the message was submitted', 409);
  }

  /**
   * Take back text this process put in the CLI's input box and the CLI did not turn into a prompt — typed
   * and not submitted, or put back by an interruption. Only a box that shows one of our own recent messages
   * is touched (a draft the reader typed is theirs), and the clear is confirmed against the box, never
   * assumed. The Runs those messages belonged to are cancelled with that evidence.
   *
   * `boxRequired`: the caller takes an empty box as proof that the CLI dropped a message, so a box that
   * cannot be read is no proof of anything.
   */
  async clearOwnInput(terminalId: string, boxRequired = false, expectedStop?: NativeStopRequest, stopping?: NativeTurnTarget,
    restoredPromptId?: string): Promise<string | undefined> {
    if (!this.recentSends.length && !boxRequired) return;
    const send = await this.deps.composer.interact(terminalId, async control => {
      const terminal = await this.deps.host.terminal.get(terminalId);
      const frame = await this.deps.surfaceReader.capture(terminal, { fresh: true }, control);
      const surface = this.deps.inspect(frame, terminal);
      const restored = frame && restoredPromptId ? this.restoredInput(frame, terminal, restoredPromptId) : undefined;
      if (!frame || !admit({ op: 'clear_input', surface }).allow && !(restored && surface.kind === 'composer' && surface.foreground !== 'busy')) {
        if (boxRequired) throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code input box could not be read', 409);
        return undefined;
      }
      const earlier = restoredPromptId ? restored : this.recentSends.findLast(send => this.deps.composer.ownsDraft(frame, terminal, send.text));
      if (!earlier) {
        if (boxRequired && surface.draft) throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code still shows a draft in its input box', 409);
        return undefined;
      }
      const after = await this.deps.composer.wipeComposer(control, terminal, earlier.text,
        expectedStop ? () => this.deps.assertExpectedStop(expectedStop, terminalId, true, stopping) : undefined);
      const cleared = this.deps.inspect(after, terminal);
      if (!after || cleared.keyboard !== 'main_composer' || cleared.draftKind !== 'empty' && cleared.draftKind !== 'placeholder') {
        throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code did not clear its input box', 409);
      }
      return earlier;
    });
    if (!send || restoredPromptId || send.promptSeen || this.closedCommands.has(send.commandId)) return undefined;
    this.emitRunTerminal('run_cancelled', { commandId: send.commandId, runId: send.runId }, undefined, 'The message was cleared from the Claude Code input box before it was submitted.');
    return send.commandId;
  }

  restoredInput(frame: TerminalSurfaceFrame, terminal: TerminalInfo, promptId: string): PendingSend | undefined {
    const commandId = this.activeWebTurn?.promptId === promptId ? this.activeWebTurn.commandId : undefined;
    const send = this.recentSends.findLast(item => item.promptId === promptId || item.commandId === commandId);
    return send && this.deps.composer.ownsDraft(frame, terminal, send.text) ? send : undefined;
  }

  /**
   * The send a prompt hook belongs to. Once the write fence is committed, the first prompt the CLI
   * submits under an id it has not used is the message just pasted, whatever the hook shows of it:
   * a wrapper or a rewrite must not leave the run unconfirmed. The text is only a sanity check, and
   * a prompt that reads as something else entirely (a person typing into the pane at the same
   * moment) is left unclaimed. Turns the CLI opens for itself never count. Without a `prompt_id` the
   * text alone has to match. Sends the CLI holds in its own queue are claimed in the order they entered it.
   */
  claimingSend(prompt: string | undefined, promptId: string | undefined, payload: Record<string, unknown>): PendingSend | undefined {
    if (isSyntheticPrompt(prompt, payload)) return undefined;
    for (const send of this.claimables()) {
      if (send.promptSeen || !send.fenced) continue;
      if (promptId !== undefined) {
        if (this.seenPromptIds.has(promptId)) return undefined;
        if (promptConsistent(prompt, send)) return send;
        if (send.submittedAt !== undefined && !send.command) this.recordReceiptOrphan(send.runId);
        console.warn('[riffet] claude: the first prompt after dispatch does not read as the message sent; left unclaimed', {
          session: this.deps.session().id, promptId, commandId: send.commandId, ...promptDiffSummary(send.text, prompt),
        });
        return undefined;
      }
      if (prompt !== undefined && claudeSamePrompt(send.text, prompt)) return send;
    }
    return undefined;
  }

  /**
   * `marked`: the transcript records the turn's end, and the journal's mark of it settles the Run (sync v3). Any other
   * outcome (a failure only a hook reported, a turn stopped from here, a send taken back) also goes to the dispatcher on
   * the control path, as the same event.
   */
  emitRunTerminal(type: 'run_completed' | 'run_failed' | 'run_cancelled', turn: ActiveWebTurn, error?: string, reason?: string, marked = false): void {
    // One end per Run: the first cause stands.
    if (this.closedCommands.has(turn.commandId)) return;
    this.closedCommands.add(turn.commandId);
    if (this.closedCommands.size > MAX_REMEMBERED_PROMPTS) this.closedCommands.delete(this.closedCommands.values().next().value!);
    // The journal ends a turn the transcript recorded; one it did not (`marked` false) reaches the run here.
    if (marked) return;
    this.deps.host.emitEvent(this.deps.session().id, {
      sequence: 0, sessionId: this.deps.session().id,
      nativeId: `claude:${this.deps.nativeSessionId}:run:${turn.commandId}:${type}`,
      runId: turn.runId, ...(turn.promptId ? { nativeTurnId: turn.promptId } : {}), createdAt: new Date().toISOString(), type,
      data: { commandId: turn.commandId, ...(error ? { error } : {}), ...(reason ? { reason } : {}) },
    });
  }

  settleReceipt(commandId: string, event: NativeWorkbenchEvent): void {
    const send = this.recentSends.find(item => item.commandId === commandId);
    if (!send || send.received && !send.queued) return;
    send.received = true;
    send.queued = event.nativeId.includes(':queue:');
    if (!send.queued) this.bindWebTurn(send, event.nativeTurnId);
  }

  /** A mismatched hook and a later handoff can describe the same live send. */
  recordReceiptOrphan(runId: string): void {
    const send = this.recentSends.find(item => item.runId === runId);
    if (send) {
      if (this.orphanedReceipts.has(send)) return;
      this.orphanedReceipts.add(send);
    }
    this.deps.recordReceiptOrphan();
  }

  /** A manual compaction hook confirms the CLI took the input before its boundary is written. */
  compactionStarted(): void {
    const send = this.lastWrite;
    if (send?.fenced && /^\/compact(?:\s|$)/.test(send.text.trim())) send.received = true;
  }

  get lastWrite(): PendingSend | undefined { return this.recentSends.at(-1); }

  deliveredPromptId(commandId: string): string | undefined {
    return this.recentSends.find(send => send.commandId === commandId && send.promptSeen)?.promptId;
  }

  /** A prompt id the hook announced. */
  rememberPrompt(promptId: string): void {
    this.seenPromptIds.add(promptId);
    if (this.seenPromptIds.size > MAX_REMEMBERED_PROMPTS) this.seenPromptIds.delete(this.seenPromptIds.values().next().value!);
  }

  /** The hook named the prompt `send` became. */
  promptSubmitted(send: PendingSend, promptId: string | undefined): void {
    send.promptSeen = true;
    send.promptId = promptId;
    // The Hook can name a live stop target. Only the committed Journal receipt owns the Run.
    if (promptId && send.stopRequested) {
      send.stopRequested = false;
      void this.deps.stopLateTurn(promptId);
    }
  }

  /** Takes the web turn in progress, leaving none. */
  takeWebTurn(): ActiveWebTurn | undefined {
    const web = this.activeWebTurn;
    this.activeWebTurn = undefined;
    return web;
  }

}
