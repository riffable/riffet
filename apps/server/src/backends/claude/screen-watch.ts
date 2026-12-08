import type { NativeInteraction, NativeInteractionResponse, NativeInteractionResult, NativeStatus, NativeTurnTarget, Run, Session, TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import { AppError } from '../../errors.js';
import { isLiveActivity } from '../../journal/activity.js';
import { DORMANT_POLL_MS, DormancyClock } from '../shared/dormancy.js';
import type { NativeBackendHost, NativeControlMessage } from '../types.js';
import { claudeSurface, claudeVisibleOutputTail } from '../../adapters/cli/claude-code.js';
import { ClaudeTranscriptSource } from './transcript-source.js';
import { claudeScreenInteraction, isClaudeScreenInteraction, parseClaudeScreenDialog } from './screen-dialog.js';
import { type ClaudeSessionState, type ClaudeSignal, type Transition } from './session-state.js';
import { inspectClaudeScreen, pause, screenDialogEndorsed, type ClaudeScreenState } from './launch.js';
import { ComposerDriver, FOOTER_KEY_MS, type ScreenAnswer } from './composer.js';
import { ClaudeInteractions } from './interactions.js';
import { ClaudeSends } from './sends.js';
import { ClaudeStops } from './stops.js';
import { ClaudeTerminalBinding } from './binding.js';
import { ClaudeTranscriptReads } from './transcript-reads.js';

/** Rows a notice form's cursor may cross to reach its Continue row; the auto-mode setup form has four. */
const CONFIRM_ROW_STEPS = 12;

/** Transcript and screen polls while somebody watches the session or work is waiting. */
const SCREEN_POLL_MS = 750;

/** How long an ambiguous output tail must hold still before it counts as static prose. */
const STATIC_PROSE_SETTLE_MS = 2_000;

/**
 * Claude Code draws its own dialog beside a held hook and closes it once the hook answers. A dialog still
 * (or again) on screen this long after an answer was delivered is the CLI asking again (see `refreshScreenState`).
 */
const REPROMPT_SETTLE_MS = 2_000;

/**
 * How long after a question's PreToolUse its screen dialog waits for the PermissionRequest hook (2.1.302: 1–1.7 s
 * apart) before it is taken as a question no hook will bring, and lifted from the screen.
 */
const QUESTION_HOOK_GRACE_MS = 5_000;

/**
 * How long the screen has to keep showing no background work (no footer tasks entry, no agent rows, no spinner)
 * before the background work the records still count is dropped, and the fewest reads that make that span.
 */
const BACKGROUND_SCREEN_SETTLE_MS = 5_000;

const BACKGROUND_SCREEN_MIN_READS = 2;

function releaseScreenReady(surface: ClaudeScreenState): boolean {
  return surface.keyboard === 'main_composer' && surface.foreground === 'ready' && !surface.draft && surface.background === 'none';
}

function screenAnswer(question: NativeInteraction, response: NativeInteractionResponse): ScreenAnswer {
  const text = (response.otherText ?? '').replace(/\s+/g, ' ').trim().slice(0, 2000);
  const choice = response.selectedIds?.length === 1 ? question.options.findIndex(option => option.id === response.selectedIds![0]) : -1;
  if (!text && choice < 0) throw new AppError('INVALID_NATIVE_INTERACTION', 'Choose one option or enter an answer for this Claude Code question');
  return { text, choice };
}

/** What the group takes from `ClaudeSessionRuntime`: values read on demand and callbacks, never the runtime itself. */
export interface ClaudeScreenWatchDeps {
  binding: ClaudeTerminalBinding;
  composer: ComposerDriver;
  host: NativeBackendHost;
  interactions: ClaudeInteractions;
  listeners: Set<(message: NativeControlMessage) => void>;
  nativeSessionId: string;
  reads: ClaudeTranscriptReads;
  sends: ClaudeSends;
  stops: ClaudeStops;
  transcript: ClaudeTranscriptReads;
  disposed(): boolean;
  monitorStarted(): boolean;
  hasQueuedRun(): boolean;
  nativeTurn(): NativeTurnTarget & { ownerRunId?: string } | undefined;
  screenAttention(): boolean;
  session(): Session;
  state(): ClaudeSessionState;
  surface(): Pick<ClaudeScreenState, 'foreground' | 'draft'> | undefined;
  status(): NativeStatus;
  checkSilence(): void;
  dispatchSignal(signal: ClaudeSignal, status?: Omit<NativeStatus, 'phase'>): Transition;
  observeSurface(surface: ClaudeScreenState): void;
  screenConvergenceSupported(): Promise<boolean>;
  setScreenAttention(shown: boolean): void;
  setStatus(requested: Omit<NativeStatus, 'phase'>, recheckDelivery?: boolean): void;
}

/** Polling and the screen: how often to look, the dialogs the CLI draws itself, and holding the records against an idle screen. */
export class ClaudeScreenWatch {
  private terminalPollTimer?: NodeJS.Timeout;
  private pollDormant?: boolean;
  /** Both polls slow to `DORMANT_POLL_MS` once idle and unwatched; a new subscriber or a hook brings them back at once. */
  private readonly dormancy = new DormancyClock();
  screenDialogTask?: Promise<void>;
  /** AskUserQuestion calls announced by PreToolUse whose PermissionRequest has not arrived yet, with when they were announced. */
  private readonly questionHooksDue = new Map<string, number>();
  /** Since when consecutive screen reads show no background work while the records still count some. */
  private backgroundScreen?: { since: number; reads: number };
  private outputTail?: { terminalId: string; epoch: number; line: string; since: number; settled?: boolean };
  /** An automatic check waited for a reading from this terminal. The poll signals recovery once per outage. */
  private releaseScreen?: { runId: string; terminalId: string; epoch: number; state: 'waiting' | 'notified' | 'waiting_after_notification' };

  constructor(private readonly deps: ClaudeScreenWatchDeps) {}

  /**
   * Poll at full rate only while it can matter to somebody: a listener is attached, or a turn,
   * submission or dialog is open, or was within the last half minute. Past that an idle session is
   * polled every few seconds — enough to pick up a turn Claude starts on its own — and back at full
   * rate as soon as either changes.
   */
  schedulePolling(): void {
    if (this.deps.disposed() || !this.deps.monitorStarted()) return;
    const { mainTurn, background } = this.deps.state();
    const watching = this.deps.listeners.size > 0 || mainTurn.kind !== 'idle' || background.length > 0
      || !!this.deps.sends.activeWebTurn || !!this.deps.nativeTurn() || !!this.deps.sends.pendingSend
      || this.deps.interactions.hasPending() || this.deps.screenAttention();
    const surface = this.deps.surface();
    const waitingForSurface = !watching && this.deps.binding.isLive()
      && (surface?.foreground === 'unknown' || surface?.draft || this.deps.hasQueuedRun());
    const dormant = this.dormancy.dormant(watching || waitingForSurface || Boolean(this.deps.host.getSession(this.deps.session().id).configPending));
    const changed = dormant !== this.pollDormant;
    const waking = this.pollDormant === true && !dormant;
    this.pollDormant = dormant;
    if (!changed && this.terminalPollTimer) return;
    if (this.terminalPollTimer) clearInterval(this.terminalPollTimer);
    // A tick that fails (the conversation deleted while its runtime is being closed) is the next tick's to retry.
    this.terminalPollTimer = setInterval(() => {
      void this.deps.binding.refreshTerminalStatus(false, !this.pollDormant).catch(() => undefined);
      // An idle conversation nobody watches shows nothing new on its screen; a turn, a hook or a client wakes it.
      if (!this.pollDormant) void this.refreshScreenState().catch(() => undefined);
      // A pick recorded through another route (tools, extensions) shows or drops its waiting notice from here
      // (`runtime.ts#relaunchControl`); only a conversation with background work can have one.
      void this.deps.binding.applyPendingConfig().catch(() => undefined).finally(() => {
        if (!this.deps.disposed() && (this.deps.state().background.length || this.deps.status().runtimeControl)) this.deps.setStatus({ ...this.deps.status() });
      });
      this.deps.checkSilence();
      this.schedulePolling();
    }, dormant ? DORMANT_POLL_MS : SCREEN_POLL_MS);
    this.terminalPollTimer.unref?.();
    // Whatever happened while polls were sparse is read now rather than at the next tick.
    if (waking) { void this.deps.reads.refreshTranscript().catch(() => undefined); void this.refreshScreenState().catch(() => undefined); }
  }

  private hasQuestionHookDue(): boolean {
    const now = Date.now();
    for (const [toolUseId, at] of this.questionHooksDue) if (now - at >= QUESTION_HOOK_GRACE_MS) this.questionHooksDue.delete(toolUseId);
    return this.questionHooksDue.size > 0;
  }

  /** Whether a dialog the screen shows is one this CLI is known to wait on (see `screenDialogEndorsed`). */
  endorsesDialog(dialog: NativeInteraction): boolean {
    return screenDialogEndorsed(dialog, {
      held: this.deps.interactions.hasPending(), turnOpen: this.deps.state().mainTurn.kind !== 'idle', open: this.deps.transcript.openToolUses(), questionHookDue: this.hasQuestionHookDue(),
    });
  }

  private inspectFrame(screen: string, terminal: TerminalInfo): ClaudeScreenState {
    return inspectClaudeScreen(screen, terminal, dialog => this.endorsesDialog(dialog), this.hasQuestionHookDue());
  }

  /** Reuse a settled reading only when the fresh capture and the idle control state still agree. */
  inspect(screen: string, terminal: TerminalInfo): ClaudeScreenState {
    const surface = this.inspectFrame(screen, terminal);
    if (surface.keyboard !== 'main_composer' || surface.foreground !== 'unknown') return surface;
    const tail = this.outputTail;
    return tail?.settled && tail.terminalId === surface.terminalId && tail.epoch === surface.epoch
      && tail.line === claudeVisibleOutputTail(screen) && this.deps.state().mainTurn.kind === 'idle'
      ? { ...surface, foreground: 'ready' } : surface;
  }

  private observeForeground(screen: string, surface: ClaudeScreenState): ClaudeScreenState {
    const line = surface.keyboard === 'main_composer' && surface.foreground === 'unknown' ? claudeVisibleOutputTail(screen) : '';
    if (!line.trim()) {
      this.outputTail = undefined;
      return surface;
    }
    const previous = this.outputTail;
    const { terminalId, epoch } = surface;
    const now = Date.now();
    if (previous?.terminalId === terminalId && previous.epoch === epoch) {
      if (line === previous.line) {
        // The control view includes both hook state and any open turn in the Journal.
        if (now - previous.since >= STATIC_PROSE_SETTLE_MS && this.deps.state().mainTurn.kind === 'idle') {
          previous.settled = true;
          return { ...surface, foreground: 'ready' };
        }
        return surface;
      }
      if (line.length > previous.line.length && line.startsWith(previous.line)) {
        this.outputTail = { terminalId, epoch, line, since: now };
        return { ...surface, foreground: 'busy' };
      }
    }
    this.outputTail = { terminalId, epoch, line, since: now };
    return surface;
  }

  /** Publish what owns the keyboard. A shared card gets its public id from TerminalDialogObserver. */
  private publishScreen(blocked: boolean, screen?: ClaudeScreenState): void {
    if (this.screenHeld()) return;
    this.deps.setScreenAttention(blocked);
    const status = this.deps.status();
    const requiredAction = screen?.kind === 'terminal' ? screen.requiredAction
      : blocked && (!screen || screen.kind === 'unknown') ? status.requiredAction : undefined;
    this.deps.setStatus({ ...status, requiredAction, interaction: screen?.kind === 'dialog' ? screen.interaction : undefined });
  }

  /** The locked capture can reveal an obstacle before the next poll. Hold dispatch until the composer returns. */
  blocksSend(screen: string, terminal: TerminalInfo): boolean {
    if (this.screenHeld()) return true;
    const current = this.inspect(screen, terminal);
    if (current.kind === 'composer') return false;
    this.publishScreen(true, current);
    return true;
  }

  /** Follow a committed key through a redraw. Only the shared observer can return a shared card's public id. */
  afterScreenAnswer(screen: string, terminal: TerminalInfo): NativeInteractionResult | undefined {
    if (this.deps.disposed() || this.deps.binding.terminalId !== terminal.id || this.deps.binding.terminalExited) return;
    if (this.screenHeld()) {
      const interaction = this.deps.status().interaction;
      return interaction ? { status: 'advanced', interaction } : undefined;
    }
    const current = this.inspect(screen, terminal);
    const interaction = current.kind === 'dialog' ? current.interaction : undefined;
    // Polling releases the gate when the prompt returns. A single inter-page frame can also contain a composer.
    if (current.kind !== 'composer') this.publishScreen(true, current);
    if (interaction) return { status: 'advanced', interaction };
    // The observer will publish its own card. A terminal-only page has no receipt we can verify.
    if (current.kind === 'composer' || current.kind === 'shared') return { status: 'completed' };
    if (current.kind === 'terminal') return { status: 'uncertain', message: 'Continue in the Claude Code terminal.' };
    return undefined;
  }

  /**
   * A hook held open for a person owns the screen, over the dialog the CLI draws for the same request.
   * One whose answer was delivered no longer does: the CLI may ask again in its own dialog.
   */
  private screenHeld(): boolean {
    const shown = this.deps.status().interaction;
    return this.deps.interactions.hasUndelivered()
      || (shown?.transport === 'protocol' && !this.deps.interactions.hasDelivered(shown.id));
  }

  /** Passive safety check: neither acquiring an observer nor reading the composer submits input. */
  canReleaseInput(run: Run): Promise<boolean> {
    return this.checkInputRelease(run, false);
  }

  /** Automatic release check: requires the same idle/empty-composer proof plus a strictly later completed turn. */
  canReleaseAfterLaterTurn(run: Run): Promise<boolean> {
    return this.checkInputRelease(run, true);
  }

  private async checkInputRelease(run: Run, requireLaterTurn: boolean): Promise<boolean> {
    await this.deps.binding.refreshTerminalStatus(true);
    await this.deps.reads.refreshTranscript();
    if (!this.deps.host.transcript) return false;
    const transcriptReady = await this.deps.host.transcript.withSource(this.deps.session().id, async (source, writer) => {
      if (!(source instanceof ClaudeTranscriptSource) || (writer.scratch ?? writer).cursor === null) return false;
      if (source.activeTurn(writer) !== undefined) return false;
      return requireLaterTurn ? await source.hasLaterCompletedTurn(writer, run) : true;
    });
    if (transcriptReady !== true) return false;
    const current = this.deps.host.getSession(this.deps.session().id);
    const terminalId = this.deps.binding.terminalId;
    const binding = run.native;
    if (this.deps.disposed() || this.deps.binding.terminalExited || !terminalId || !binding
      || current.nativeSessionId !== this.deps.nativeSessionId || binding.nativeSessionId !== this.deps.nativeSessionId
      || current.terminalId !== terminalId || (!requireLaterTurn && binding.terminalId !== terminalId)
      || this.deps.interactions.hasPending() || this.deps.sends.pendingSend || this.deps.stops.interrupting || this.deps.stops.stopping
      || this.deps.reads.activities().filter(isLiveActivity).length > 0) return false;
    // The epoch the send was bound to is not asked for: every reader who opens the terminal to look moves it, which is
    // what an unconfirmed send asks them to do. What is proven here is the terminal now, so it only has to hold still.
    const terminal = await this.deps.host.terminal.get(terminalId).catch(() => undefined);
    if (!terminal || terminal.kind !== 'native' || terminal.sessionId !== current.id || terminal.projectId !== current.projectId
      || terminal.state === 'exited' || (requireLaterTurn && terminal.ownerId)) return false;
    const pendingScreen = this.releaseScreen;
    const screen = await this.deps.host.terminal.screen(terminalId).catch(() => undefined);
    if (requireLaterTurn && !screen && !this.deps.disposed() && !this.deps.binding.terminalExited && this.deps.binding.terminalId === terminalId) {
      const previous = this.releaseScreen;
      if (previous?.runId !== run.id || previous.terminalId !== terminalId || previous.epoch !== terminal.epoch) {
        this.releaseScreen = { runId: run.id, terminalId, epoch: terminal.epoch, state: 'waiting' };
      } else if (previous.state === 'notified') this.releaseScreen = { ...previous, state: 'waiting_after_notification' };
    }
    if (!screen || !releaseScreenReady(this.inspectFrame(screen, terminal))) return false;
    const checked = await this.deps.host.terminal.get(terminalId).catch(() => undefined);
    if (!checked || checked.epoch !== terminal.epoch || checked.state === 'exited' || checked.kind !== 'native'
      || checked.sessionId !== current.id || checked.projectId !== current.projectId
      || (requireLaterTurn && checked.ownerId)) return false;
    const latest = this.deps.host.getSession(this.deps.session().id);
    const ready = !this.deps.disposed() && !this.deps.binding.terminalExited && !this.deps.sends.pendingSend && !this.deps.interactions.hasPending()
      && latest.terminalId === terminalId && latest.nativeSessionId === this.deps.nativeSessionId;
    if (ready && requireLaterTurn && this.releaseScreen === pendingScreen) this.releaseScreen = undefined;
    return ready;
  }

  /**
   * The screen speaks only for what no record or hook can: a dialog the CLI drew itself (a notice, a
   * question it asks in the terminal), and whether a launch has drawn its input box yet. It never
   * decides whether a turn is running — that is the transcript's and the hooks'.
   */
  async refreshScreenState(): Promise<void> {
    if (this.deps.disposed() || !this.deps.binding.terminalId || this.screenDialogTask || this.deps.state().process === 'exited') return;
    if (this.screenHeld()) return;
    const terminalId = this.deps.binding.terminalId;
    const sessionId = this.deps.nativeSessionId;
    const current = () => !this.deps.disposed() && !this.deps.binding.terminalExited && terminalId === this.deps.binding.terminalId
      && sessionId === this.deps.nativeSessionId && !this.screenHeld();
    const task = (async () => {
      const terminal = await this.deps.host.terminal.get(terminalId).catch(() => undefined);
      if (!terminal || terminal.state === 'exited' || !current()) return;
      const pendingScreen = this.releaseScreen;
      const screen = await this.deps.host.terminal.screen(terminalId).catch(() => undefined);
      const checked = await this.deps.host.terminal.get(terminalId).catch(() => undefined);
      if (!current() || checked?.state !== 'running' || checked.epoch !== terminal.epoch) return;
      const pending = pendingScreen === this.releaseScreen && pendingScreen?.terminalId === terminalId
        && pendingScreen.epoch === terminal.epoch ? pendingScreen : undefined;
      // After a wake, only a fresh failure seen by this poll can re-arm it. If the probe's read
      // repeatedly fails while polling succeeds, the dispatcher's retry budget still runs out.
      if (!screen && pending?.state === 'waiting_after_notification') this.releaseScreen = { ...pending, state: 'waiting' };
      if (!screen?.trim()) {
        this.outputTail = undefined;
        if (pending === undefined) this.deps.observeSurface(this.inspect('', terminal));
        return;
      }
      const delivered = this.deps.interactions.delivered();
      let surface = delivered.length ? inspectClaudeScreen(screen, terminal, () => true) : this.inspectFrame(screen, terminal);
      const blocking = surface.kind === 'dialog' || surface.kind === 'shared' || surface.kind === 'terminal';
      if (blocking && delivered.length) {
        // The dialog drawn while the hook was held may take a moment to close; past that it is the CLI asking
        // again, which the delivered answer can no longer settle and only the screen can answer.
        if (delivered.some(item => Date.now() - item.candidate!.deliveredAt < REPROMPT_SETTLE_MS)) return;
        for (const item of delivered) this.deps.interactions.confirmProviderInteraction(item, 'Claude Code asked again in its terminal dialog.', 'uncertain');
        // A held request can endorse a generic menu. Check again after withdrawing that request.
        surface = this.inspectFrame(screen, terminal);
      }
      surface = this.observeForeground(screen, surface);
      this.deps.observeSurface(surface);
      void this.convergeBackground(screen, surface).catch(() => undefined);
      if (surface.kind === 'dialog' || surface.kind === 'shared' || surface.kind === 'terminal') {
        if (!this.deps.stops.interrupting) this.publishScreen(true, surface);
        return;
      }
      if (surface.kind === 'unknown' && this.deps.screenAttention()) {
        // Withdraw the old card during a redraw, but keep the dispatch gate closed.
        this.publishScreen(true);
        return;
      }
      const cleared = this.deps.screenAttention();
      this.deps.setScreenAttention(false);
      // A launched Claude whose SessionStart hook never came (it is lost, late, or of a source we did
      // not expect) would sit on `starting` for good: `send()` refuses it, and the cold-terminal
      // refresh stops once the launch is done. A drawn input box ends the wait.
      if (this.deps.state().process === 'starting' && this.deps.binding.started && surface.kind === 'composer') {
        this.deps.dispatchSignal({ type: 'process', process: 'alive' }, { ...this.deps.status(), notice: undefined, noticeLevel: undefined, interaction: undefined, requiredAction: undefined });
        return;
      }
      const recheckDelivery = pending?.state === 'waiting' && !terminal.ownerId && releaseScreenReady(surface);
      if (recheckDelivery) this.releaseScreen = { ...pending, state: 'notified' };
      if (cleared || recheckDelivery) {
        const status = this.deps.status();
        this.deps.setStatus(cleared
          ? { ...status, requiredAction: undefined, ...(isClaudeScreenInteraction(status.interaction) ? { interaction: undefined } : {}) }
          : status, recheckDelivery);
      }
    })();
    this.screenDialogTask = task;
    try { await task; }
    finally { if (this.screenDialogTask === task) this.screenDialogTask = undefined; }
  }

  /**
   * State convergence with the screen (docs/DELIVERY.md, 状态收敛): what the records imply is held against what an idle
   * CLI draws, and a claim of pending work the screen has contradicted for `BACKGROUND_SCREEN_SETTLE_MS` of consecutive
   * reads is dropped. Only claims that hold the conversation busy are converged; the screen never makes it busy.
   *
   * The footer lists shells, monitors and agents. If it stays empty, matching background records
   * can be retired. Workflows stay with the records because the captured layouts do not list them.
   */
  async convergeBackground(screen: string, surface = claudeSurface(screen)): Promise<void> {
    const entries = this.deps.state().background.filter(task => task.kind !== 'workflow');
    const idleScreen = surface.keyboard === 'main_composer' && surface.foreground === 'ready';
    const background = surface.background === 'none' ? entries : [];
    // Nothing of the conversation is in motion: what the screen showed can be held against the records.
    const settled = () => this.deps.state().process === 'alive' && !this.deps.sends.pendingSend
      && !this.deps.interactions.hasPending() && this.deps.status().interaction === undefined && !this.deps.screenAttention() && !this.deps.stops.interrupting && !this.deps.stops.stopping;
    if (!background.length || !idleScreen || !settled()) {
      this.backgroundScreen = undefined;
      return;
    }
    const now = Date.now();
    const seen = this.backgroundScreen ??= { since: now, reads: 0 };
    seen.reads += 1;
    if (seen.reads < BACKGROUND_SCREEN_MIN_READS || now - seen.since < BACKGROUND_SCREEN_SETTLE_MS) return;
    this.backgroundScreen = undefined;
    if (!await this.deps.screenConvergenceSupported()) return;
    // The version probe can take a while: a stop, a dialog or a send that began meanwhile makes the screen read stale.
    if (!settled() || this.deps.binding.terminalExited) return;
    const current = this.deps.state().background.filter(task => background.some(entry => entry.toolUseId === task.toolUseId));
    if (!current.length) return;
    console.warn('[claude] background converged from screen', { sessionId: this.deps.session().id, tasks: current.map(task => `${task.kind ?? 'agent'}:${task.toolUseId}`) });
    for (const task of current) {
      for (const activity of this.deps.transcript.activities()) {
        if (isLiveActivity(activity) && (activity.toolCallId === task.toolUseId || activity.id === `claude:${task.agentId ?? task.taskId}`)) this.deps.reads.publishActivity({ ...activity, status: 'unknown' });
      }
    }
  }

  /** Any sign of life (a hook, a transcript row) ends dormancy now rather than at the next slow tick. */
  wakePolling(at: number): void {
    if (this.pollDormant) { this.dormancy.watched(at); this.schedulePolling(); }
  }

  /**
   * Answers a dialog Claude Code drew itself: a notice is passed with the key its footer names; its own
   * question is answered by moving the cursor to the chosen row (or the free-text row, which is typed
   * into) and pressing Enter.
   */
  async respondScreenDialog(response: NativeInteractionResponse, fingerprint: string): Promise<NativeInteractionResult> {
    const answering = response.action === 'answer';
    const terminalId = this.deps.binding.terminalId;
    if (!terminalId || this.deps.binding.terminalExited) throw new AppError('TERMINAL_NOT_RUNNING', 'Claude Code is not running', 409);
    const result = await this.deps.host.terminal.withInteraction(terminalId, async control => {
      const terminal = await this.deps.host.terminal.get(terminalId);
      const initialScreen = await control.screen() ?? '';
      const current = claudeScreenInteraction(initialScreen, terminal);
      if (current?.id !== response.interactionId || current.revision !== response.revision || !this.endorsesDialog(current)) {
        throw new AppError('NATIVE_INTERACTION_STALE', 'Claude Code’s notice changed. Sync the current request before answering.', 409);
      }
      if (this.deps.interactions.hasPending() || this.deps.status().interaction?.transport === 'protocol') {
        throw new AppError('NATIVE_INTERACTION_STALE', 'Claude is waiting on a protocol interaction. Sync the current request.', 409);
      }
      if (!current.actions.some(action => action.id === response.action)) {
        throw new AppError('INVALID_NATIVE_INTERACTION', 'This Claude Code dialog must be answered in the terminal');
      }
      const answer = answering ? screenAnswer(current, response) : undefined;
      const key = answering ? undefined : parseClaudeScreenDialog(initialScreen)?.actions.find(action => action.id === response.action)?.key;
      if (!answering && !key) throw new AppError('INVALID_NATIVE_INTERACTION', 'This Claude Code dialog must be answered in the terminal');
      const previous = this.deps.host.getInteractionReceipt(this.deps.session().id, response.requestId);
      if (previous) {
        if (previous.fingerprint !== fingerprint || previous.interactionId !== response.interactionId || previous.revision !== response.revision) {
          throw new AppError('NATIVE_INTERACTION_REQUEST_CONFLICT', 'This interaction retry id was already used for a different answer', 409);
        }
        return previous.result;
      }
      // A form's Enter acts on its focused row (a toggle flips), so Continue is pressed on its own row. Moving
      // the cursor answers nothing; the fence below is still written before the one key that does.
      const stillCurrent = (frame: string) => !this.deps.interactions.hasPending() && this.endorsesDialog(current)
        && claudeScreenInteraction(frame, terminal)?.id === current.id;
      if (!answer && response.action === 'continue') {
        let screen = initialScreen;
        for (let step = 0; step < CONFIRM_ROW_STEPS; step++) {
          const row = parseClaudeScreenDialog(screen)?.confirmRow;
          if (row === undefined || row === 'focused') break;
          await control.keys([row === 'below' ? 'Down' : 'Up']);
          await pause(FOOTER_KEY_MS);
          screen = await control.screen() ?? '';
          if (!stillCurrent(screen)) throw new AppError('NATIVE_INTERACTION_STALE', 'The Claude Code form changed while moving to Continue.', 409);
        }
        const row = parseClaudeScreenDialog(screen)?.confirmRow;
        if (row !== undefined && row !== 'focused') throw new AppError('NATIVE_INTERACTION_STALE', 'Claude Code’s Continue row could not be focused.', 409);
      }
      // The terminal write can succeed before its acknowledgement or the following read fails.
      // Persist the fence first so retrying this request can never press the key twice.
      this.deps.interactions.saveResponse(response, fingerprint, { status: 'uncertain', message: 'Claude Code has not yet confirmed the notice response.' });
      try {
        if (answer) {
          const failure = await this.deps.composer.answerScreenQuestion(control, answer, stillCurrent);
          if (failure) return { status: 'uncertain', message: failure } satisfies NativeInteractionResult;
        } else await control.keys([key!]);
        let settled = 0;
        for (let attempt = 0; attempt < 50; attempt++) {
          await new Promise(resolvePause => setTimeout(resolvePause, 60));
          const screen = await control.screen();
          if (screen === undefined || claudeScreenInteraction(screen, terminal)?.id === current.id) { settled = 0; continue; }
          const result = this.afterScreenAnswer(screen, terminal);
          if (result?.status === 'completed') {
            if (++settled < 5) continue;
            if (this.inspect(screen, terminal).kind === 'composer') this.publishScreen(false);
          } else settled = 0;
          if (result) return result;
        }
        return { status: 'uncertain', message: 'Claude Code has not closed the notice yet. Sync the state or open the terminal.' } satisfies NativeInteractionResult;
      } catch {
        return { status: 'uncertain', message: 'Claude Code’s notice response could not be confirmed. Sync the state or open the terminal; it will not be sent again.' } satisfies NativeInteractionResult;
      }
    });
    this.deps.interactions.saveResponse(response, fingerprint, result);
    return result;
  }

  /** Stops both polls. */
  dispose(): void {
    if (this.terminalPollTimer) clearInterval(this.terminalPollTimer);
  }

  /** PreToolUse announced an AskUserQuestion call; its PermissionRequest is due. */
  questionAnnounced(toolUseId: string): void { this.questionHooksDue.set(toolUseId, Date.now()); }

  /** The PermissionRequest of an announced question arrived. */
  questionAsked(toolUseId: string): void { this.questionHooksDue.delete(toolUseId); }
}
