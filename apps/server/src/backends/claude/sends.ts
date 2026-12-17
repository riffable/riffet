import type { SurfaceReading, TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import type { ClaudeSurfaceReader } from './surface.js';
import type { ClaudeScreenState } from './launch.js';
import { statSync } from 'node:fs';
import { TERMINAL_BUDGET, type NativeStatus, type NativeWorkbenchEvent, type Session, type TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import { AppError } from '../../errors.js';
import { materializeNativeInput } from '../attachments.js';
import type { NativeBackendHost, NativeBackendSendRequest } from '../types.js';
import { claudeVimMode, claudeTasksEntryShown } from '../../adapters/cli/claude-code.js';
import type { ClaudeTranscriptReads } from './transcript-reads.js';
import { claudePromptKey, claudeSamePrompt } from './rows.js';
import { type ClaudeSessionState } from './session-state.js';
import { string, backendId, asRecord, canUnwindLocalOverlay } from './launch.js';
import { ComposerDriver, checkSendInterrupt, type PendingSend } from './composer.js';
import { READY_GATE_MS } from './ready-gate.js';
import { recordCompatSignal } from '../../compat-signals.js';
import { admit, type AdmissionRejection } from './admission.js';

export const RECEIPT_TIMEOUT_MS = 90_000;

export const MAX_REMEMBERED_PROMPTS = 200;

const MAX_RECENT_SENDS = 8;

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
 * The native prompt id identifies a turn. Correlate the full body, including known paste and
 * IDE envelopes. An unrecognized rewrite stays available for Journal reconciliation.
 */
function promptConsistent(hook: string | undefined, sent: Pick<PendingSend, 'text' | 'echo'>): boolean {
  if (!hook?.trim()) return false;
  const matches = (observed: string) => claudeSamePrompt(sent.text, observed)
    || (sent.echo !== sent.text && !!sent.echo.trim() && claudeSamePrompt(sent.echo, observed));
  if (matches(hook)) return true;
  const end = '</ide_opened_file>';
  const closing = hook.startsWith('<ide_opened_file>') ? hook.indexOf(end) : -1;
  if (closing < 0) return false;
  const body = hook.slice(closing + end.length);
  return (body.startsWith('\n') || body.startsWith('\r\n')) && matches(body);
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
  state(): ClaudeSessionState;
  status(): NativeStatus;
  terminalId(): string | undefined;
  surfaceReader: ClaudeSurfaceReader;
  blocksSend(surface: ClaudeScreenState, options?: { allowUnwindable?: boolean }): boolean;
  inspect(frame: TerminalSurfaceFrame | undefined, terminal: TerminalInfo, options?: { reading?: SurfaceReading }): ClaudeScreenState;
  observeSurface(surface: ClaudeScreenState): void;
  logSurface(op: 'send', decision: AdmissionRejection, surface?: ClaudeScreenState): void;
  logSubmitBlock(reason: string, frame?: TerminalSurfaceFrame, reading?: SurfaceReading): void;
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
  /** Correlate prompt and receipt events to this runtime’s sends. */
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
    const expectedModel = request.config.model ?? this.deps.session().model;
    try {
      const untested = await this.deps.untestedVersion();
      try { await this.deps.refreshTranscript(); }
      catch { throw new AppError('CLI_BUSY', 'Claude Code transcript could not be checked before sending', 409); }
      await this.deps.host.withSessionLock(this.deps.session().id, async () => {
        const decision = admit({ op: 'send', stage: 'write', writeInProgress: Boolean(this.pendingSend)
          || this.deps.disposed() || this.deps.terminalId() !== terminalId });
        if (!decision.allow) {
          this.deps.logSurface('send', decision);
          throw new AppError('CLI_BUSY', 'Claude Code already has a write in progress', 409);
        }
        this.pendingSend = pending;
      });
      // The session lock protects admission only. Hooks and Stop must run while the *same*
      // terminal interaction owns staging and submission, including a delayed repaint.
      const active = () => !this.deps.disposed() && this.pendingSend === pending && this.deps.terminalId() === terminalId;
      const current = () => {
        if (!active()) return false;
        const session = this.deps.host.getSession(this.deps.session().id);
        return session.terminalId === terminalId && session.nativeSessionId === this.deps.nativeSessionId;
      };
      let deadline = Infinity;
      const checkWrite = () => {
        checkSendInterrupt(pending);
        if (!current()) throw new AppError('TERMINAL_INTERACTION_STALE', 'Claude terminal changed before sending', 409);
        if (performance.now() >= deadline) throw new AppError('CLI_BUSY', 'Claude Code input did not become ready in time', 409);
        this.assertTurnIdle(this.deps.status().phase === 'attention');
      };
      await this.deps.surfaceReader.withInteraction(() => this.deps.host.terminal.withInteraction(terminalId, async control => {
        deadline = performance.now() + TERMINAL_BUDGET.composerSubmitMs;
        const info = await this.deps.host.terminal.get(terminalId);
        checkWrite();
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
        checkWrite();
        // On an alive, idle session with no pending Hook, unwind any local TUI overlay stack (e.g. /usage,
        // multi-level /mcp, /help, /model, Background) with bounded physical Escape steps back to main_composer.
        if (frame && surface.kind !== 'composer' && canUnwindLocalOverlay(surface)) {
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
            checkWrite,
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
          // Local commands can append their own records when their overlay closes.
          await this.deps.refreshTranscript();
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
          frame = await this.deps.composer.focusMainComposer(control, info, frame, checkWrite);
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
        if (!frame) throw new AppError('CLI_BUSY', 'Claude Code input is not visible', 409);
        const commitFence = async () => {
          let inputFile: ReturnType<typeof statSync> | undefined;
          const currentPath = this.deps.transcript.path ?? path;
          if (currentPath) {
            try { inputFile = statSync(currentPath); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          }
          checkWrite();
          if (info.epoch !== surface.epoch) throw new AppError('TERMINAL_INTERACTION_STALE', 'Claude Code terminal control changed before sending', 409);
          const tail = this.deps.transcript.tailPosition;
          if (inputFile?.size && this.deps.host.journal && (tail?.offset !== inputFile.size || tail.inode !== inputFile.ino)) {
            throw new AppError('CLI_BUSY', 'Claude Code transcript changed before sending', 409);
          }
          request.beforeWrite?.();
          checkSendInterrupt(pending);
          request.commitDispatchFence({
            backendId, nativeSessionId: this.deps.nativeSessionId, terminalId, terminalEpoch: info.epoch,
            baselineSequence: 0, renderedText: text, slashCommand: isSlashCommand,
            nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: this.deps.nativeSessionId,
              offset: inputFile?.size ?? 0, ...(inputFile ? { inode: inputFile.ino } : {}) }),
            resolvedConfig: { model: expectedModel, mode: request.config.mode, approval: request.config.approval },
          });
          pending.fenced = true;
          this.recentSends.push(pending);
          if (this.recentSends.length > MAX_RECENT_SENDS) this.recentSends.shift();
        };
        const acceptsInput = (candidate: TerminalSurfaceFrame, reading: SurfaceReading) =>
          !this.deps.blocksSend(this.deps.inspect(candidate, info, { reading }));
        const outcome = await this.deps.composer.submitPaste(control, info, pending, frame, {
          deadline, commitFence, onInputProgress: request.onInputProgress,
          current: () => current() && this.deps.state().mainTurn.kind === 'idle' && this.deps.status().phase !== 'attention',
          replaceInput: request.replaceInput === true,
          canReset: (candidate, reading) => {
            const { footer } = reading.zones;
            if (!reading.draftText?.trim() || !footer || claudeVimMode(candidate.grid, footer)) return false;
            checkWrite();
            if (!acceptsInput(candidate, reading)) return false;
            request.beforeWrite?.();
            return true;
          },
          canStart: acceptsInput,
          canEnter: acceptsInput,
        });
        if (outcome.status === 'submitted' || pending.received || pending.promptSeen) return;
        if (!pending.fenced) {
          if (outcome.status === 'blocked' && outcome.reason === 'reset_unconfirmed') {
            throw new AppError('NATIVE_INPUT_NOT_TAKEN', 'Claude Code did not confirm that its input was cleared', 409);
          }
          if (outcome.status === 'blocked' && outcome.reason === 'foreign_draft') {
            const message = request.replaceInput === true
              ? 'Claude Code could not clear its input. Check its terminal.'
              : 'Claude Code has an unsubmitted draft in its terminal';
            throw new AppError('NATIVE_INPUT_NOT_TAKEN', message, 409);
          }
          throw new AppError('CLI_BUSY', 'Claude Code input is no longer ready', 409);
        }
        if (outcome.status === 'blocked') {
          throw new AppError('NATIVE_INPUT_NOT_TAKEN', 'The terminal changed before the paste was written', 409);
        }
        this.deps.logSubmitBlock(outcome.reason, outcome.frame, outcome.reading);
        checkSendInterrupt(pending);
        throw new AppError('NATIVE_SEND_UNCONFIRMED', 'Claude Code has not confirmed the message was submitted', 409);
      }, { authorize: () => checkSendInterrupt(pending), beforeWrite: checkWrite }));
      // A /clear (or Claude's built-in /new alias) is a binding change. Keep admission closed until
      // the old journal has drained and SessionStart has registered the replacement runtime.
      // Neither write lock is held here.
      const trimmed = text.trim();
      if (isSlashCommand && (trimmed === '/clear' || trimmed === '/new')) {
        const rebound = () => this.deps.host.getSession(this.deps.session().id).previousNativeSessionIds?.includes(this.deps.nativeSessionId) === true;
        await this.deps.waitUntil(() => rebound() || this.deps.disposed(), RECEIPT_TIMEOUT_MS);
        if (!rebound()) throw new AppError('NATIVE_SEND_UNCONFIRMED', 'Claude Code did not confirm the new session after /clear', 409);
      }
    } finally {
      if (this.pendingSend === pending) this.pendingSend = undefined;
      this.deps.schedulePolling();
    }
  }

  /** A delayed or synthetic prompt cannot claim a send by order alone. */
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
