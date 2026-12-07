import type { ClaudeScreenState } from './launch.js';
import { statSync } from 'node:fs';
import type { NativeStatus, NativeStopRequest, NativeTurnTarget, NativeWorkbenchEvent, Session, TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import { AppError } from '../../errors.js';
import { materializeNativeInput } from '../attachments.js';
import type { NativeBackendHost, NativeBackendSendRequest } from '../types.js';
import { claudeComposer, claudeComposerHoldsPrompt, claudeComposerText, claudeComposerVisible, claudeFooterFocused, claudeScreenBusy, claudeTasksEntryFocused, claudeTasksEntryShown, claudeViewsSubagent } from '../../adapters/cli/claude-code.js';
import type { ClaudeTranscriptReads } from './transcript-reads.js';
import { claudePromptKey, claudeSamePrompt, stripPastedContent } from './rows.js';
import { type ClaudeHookState } from './session-state.js';
import { string, backendId, asRecord, pause } from './launch.js';
import { ComposerDriver, FOOTER_KEY_MS, checkSendInterrupt, type PendingSend } from './composer.js';
import { READY_GATE_MS } from './ready-gate.js';
import { recordCompatSignal } from '../../compat-signals.js';

export const RECEIPT_TIMEOUT_MS = 90_000;

export const MAX_REMEMBERED_PROMPTS = 200;

const MAX_RECENT_SENDS = 8;
const SUBMIT_LATE_POLL_MS = 500;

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
  blocksSend(screen: string, terminal: TerminalInfo): boolean;
  inspect(screen: string, terminal: TerminalInfo): ClaudeScreenState;
  observeSurface(surface: ClaudeScreenState): void;
  logSurface(op: 'send', reason: string, surface: ClaudeScreenState): void;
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
    if (this.deps.status().phase === 'attention') throw new AppError('CLI_INTERACTION_REQUIRED', 'Resolve the pending Claude interaction before sending another message', 409);
    if (this.deps.state().mainTurn.kind !== 'idle') throw new AppError('CLI_BUSY', 'Claude Code is working on another turn', 409);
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
    const expectedModel = request.config.model ?? this.deps.session().model;
    try {
      const untested = await this.deps.untestedVersion();
      try { await this.deps.refreshTranscript(); }
      catch { throw new AppError('CLI_BUSY', 'Claude Code transcript could not be checked before sending', 409); }
      const { before, epoch, entered } = await this.deps.host.withSessionLock(this.deps.session().id, async () => {
        if (this.pendingSend || this.deps.disposed() || this.deps.terminalId() !== terminalId) {
          throw new AppError('CLI_BUSY', 'Claude Code already has a write in progress', 409);
        }
        this.pendingSend = pending;
        return this.deps.host.terminal.withInteraction(terminalId, async control => {
          let screen = await control.screen();
          const info = await this.deps.host.terminal.get(terminalId);
          // A menu can appear between polls while leaving the input box drawn. Refuse before the
          // dispatch fence so the message stays queued and no paste or Enter answers the menu.
          if (screen !== undefined && this.deps.blocksSend(screen, info)) {
            const surface = this.deps.inspect(screen, info);
            this.deps.observeSurface(surface);
            this.deps.logSurface('send', surface.keyboard === 'unknown' ? 'surface_unknown' : 'interaction', surface);
            throw new AppError('CLI_INTERACTION_REQUIRED', 'Claude Code is not at its input prompt; check its terminal', 409);
          }
          // Recheck after taking the terminal lease: a live hook can report a turn meanwhile.
          if (this.deps.state().mainTurn.kind !== 'idle') throw new AppError('CLI_BUSY', 'Claude Code is working on another turn', 409);
          if (!claudeComposerVisible(screen)) {
            const surface = this.deps.inspect(screen ?? '', info);
            this.deps.observeSurface(surface);
            this.deps.logSurface('send', 'surface_unknown', surface);
            throw new AppError('CLI_BUSY', 'Claude Code is not at its input prompt', 409);
          }
          // A reader who opened a background agent's view leaves the composer talking to that agent; the
          // message is the main agent's, so the composer is taken back first.
          if (screen !== undefined && (claudeViewsSubagent(screen) || claudeFooterFocused(screen))) {
            if (untested) throw conservativeHold(untested, `Claude Code ${untested} is showing a background agent; switch its terminal back to the main agent`);
            screen = await this.deps.composer.focusMainComposer(control, screen);
          }
          // A focus on the footer's tasks entry is drawn only as styling; with it, the paste is dropped and Enter opens the entry.
          if (screen !== undefined && claudeTasksEntryShown(screen) && claudeTasksEntryFocused(await control.screen({ styled: true }) ?? '')) {
            if (untested) throw conservativeHold(untested, `Claude Code ${untested} has its background tasks entry focused; give its input box the keyboard`);
            await control.keys(['Up']);
            await pause(FOOTER_KEY_MS);
            if (claudeTasksEntryFocused(await control.screen({ styled: true }) ?? '')) throw new AppError('CLI_BUSY', 'Claude Code kept the keyboard on its background tasks entry', 409);
            screen = await control.screen();
          }
          // A message of ours that an interruption put back is still in the box, and Enter would submit it
          // together with this one. It was cancelled; take it out first.
          if (screen !== undefined && this.recentSends.some(earlier => earlier !== pending && claudeComposerHoldsPrompt(screen!, earlier.text))) {
            const stale = (current: string) => this.recentSends.some(earlier => earlier !== pending && claudeComposerHoldsPrompt(current, earlier.text));
            screen = await this.deps.composer.wipeComposer(control, stale);
            if (screen === undefined || stale(screen)) {
              throw new AppError('CLI_BUSY', 'Claude Code’s input box still holds an earlier message', 409);
            }
          }
          let surface = this.deps.inspect(screen ?? '', info);
          if (!surface.draft && claudeComposerText(screen)) {
            const styled = await control.screen({ styled: true });
            if (styled !== undefined) surface = this.deps.inspect(styled, info);
          }
          this.deps.observeSurface(surface);
          if (surface.keyboard !== 'main_composer' || surface.foreground !== 'ready' || surface.draft) {
            const reason = surface.draft ? 'composer_draft' : surface.foreground === 'busy' ? 'foreground_busy' : 'surface_unknown';
            this.deps.logSurface('send', reason, surface);
            throw new AppError(reason === 'foreground_busy' ? 'CLI_BUSY' : 'CLI_INTERACTION_REQUIRED',
              'Claude Code is not ready to accept a new message. Check its terminal.', 409);
          }
          // What the composer held before this write, so the poll below can tell "my paste is in" from
          // "something was already sitting there".
          const composerBefore = screen === undefined ? undefined : claudeComposer(screen);
          let inputFile: ReturnType<typeof statSync> | undefined;
          const currentPath = this.deps.transcript.path ?? path;
          if (currentPath) {
            try { inputFile = statSync(currentPath); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          }
          const terminal = await this.deps.host.terminal.get(terminalId);
          if (this.deps.state().mainTurn.kind !== 'idle') throw new AppError('CLI_BUSY', 'Claude Code is working on another turn', 409);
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
          await control.paste(text, false);
          const entered = await this.deps.composer.submitPaste(control, pending, composerBefore, frame => this.canEnter(frame, info));
          return { before: composerBefore, epoch: terminal.epoch, entered };
        });
      });
      if (!entered && !pending.received && !pending.promptSeen) await this.submitLate(terminalId, epoch, pending, before);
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

  private canEnter(frame: string, info: TerminalInfo): boolean {
    return this.deps.inspect(frame, info).keyboard === 'main_composer' && !this.deps.blocksSend(frame, info);
  }

  /** This path can submit a late paste once; successful submission leaves receipt waiting to the actor. */
  private async submitLate(terminalId: string, epoch: number, pending: PendingSend, before?: string): Promise<void> {
    const deadline = Date.now() + RECEIPT_TIMEOUT_MS;
    while (Date.now() < deadline && !this.deps.disposed()) {
      await pause(SUBMIT_LATE_POLL_MS);
      checkSendInterrupt(pending);
      if (pending.received || pending.promptSeen) return;
      const frame = await this.deps.host.terminal.screen(terminalId, { fresh: true }).catch(() => undefined);
      if (!frame || !this.deps.composer.matchesPaste(frame, pending.text, before)) continue;
      const entered = await this.deps.host.withSessionLock(this.deps.session().id, async () => {
        checkSendInterrupt(pending);
        const session = this.deps.host.getSession(this.deps.session().id);
        const info = await this.deps.host.terminal.get(terminalId);
        if (this.deps.disposed() || session.nativeSessionId !== this.deps.nativeSessionId || session.terminalId !== terminalId
          || info.epoch !== epoch || info.state !== 'running') {
          throw new AppError('NATIVE_SEND_UNCONFIRMED', 'Claude Code terminal changed before confirming the paste', 409);
        }
        return this.deps.host.terminal.withInteraction(terminalId, control =>
          this.deps.composer.submitVisiblePaste(control, pending, before, screen => this.canEnter(screen, info)));
      }).catch(error => {
        if (error instanceof AppError && error.code === 'TERMINAL_INTERACTION_BUSY') return false;
        throw error;
      });
      if (entered) return;
    }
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
  async clearOwnInput(terminalId: string, boxRequired = false, expectedStop?: NativeStopRequest, stopping?: NativeTurnTarget): Promise<string | undefined> {
    if (!this.recentSends.length && !boxRequired) return;
    const cleared = await this.deps.composer.interact(terminalId, async control => {
      const screen = await control.screen();
      if (boxRequired && (screen === undefined || claudeComposer(screen) === undefined || claudeScreenBusy(screen))) {
        throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code input box could not be read', 409);
      }
      if (screen === undefined) return [];
      const held = this.recentSends.filter(send => claudeComposerHoldsPrompt(screen, send.text));
      if (!held.length) return [];
      const after = await this.deps.composer.wipeComposer(control, current => held.some(send => claudeComposerHoldsPrompt(current, send.text)),
        expectedStop ? () => this.deps.assertExpectedStop(expectedStop, terminalId, true, stopping) : undefined);
      if (after === undefined || held.some(send => claudeComposerHoldsPrompt(after, send.text))) {
        throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code did not clear its input box', 409);
      }
      return held;
    });
    const send = cleared.at(-1);
    if (!send || send.promptSeen || this.closedCommands.has(send.commandId)) return undefined;
    this.emitRunTerminal('run_cancelled', { commandId: send.commandId, runId: send.runId }, undefined, 'The message was cleared from the Claude Code input box before it was submitted.');
    return send.commandId;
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
