import type { NativeInteraction, NativeInteractionResponse, NativeInteractionResult, NativeStatus, NativeTurnTarget, Run, Session, TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import { AppError } from '../../errors.js';
import { isLiveActivity } from '../../journal/activity.js';
import { DORMANT_POLL_MS, DormancyClock } from '../shared/dormancy.js';
import type { NativeBackendHost, NativeControlMessage } from '../types.js';
import {
  awakeClock, hashSurfaceZone, isAfterWriteReceipt, verifyTerminalInputRelease, waitFor,
  type SurfaceReading, type TerminalSurfaceFrame, type TerminalWriteReceipt,
} from '@riffet/plugin-api/kit';
import { claudeSurface } from '../../adapters/cli/claude-code.js';
import { ClaudeTranscriptSource } from './transcript-source.js';
import { claudeScreenInteraction, isClaudeScreenInteraction, parseClaudeScreenDialog } from './screen-dialog.js';
import { type ClaudeSessionState, type ClaudeSignal, type Transition } from './session-state.js';
import { canUnwindLocalOverlay, inspectClaudeScreen, screenDialogEndorsed, type ClaudeScreenState } from './launch.js';
import { ComposerDriver, type ScreenAnswer } from './composer.js';
import { ClaudeInteractions } from './interactions.js';
import { ClaudeSends } from './sends.js';
import type { ClaudeStops } from './stops.js';
import { ClaudeTerminalBinding } from './binding.js';
import { ClaudeTranscriptReads } from './transcript-reads.js';
import type { ClaudeSurfaceReader } from './surface.js';
import { admit } from './admission.js';

/** Rows a notice form's cursor may cross to reach its Continue row; the auto-mode setup form has four. */
const CONFIRM_ROW_STEPS = 12;

/** Transcript and screen polls while somebody watches the session or work is waiting. */
const SCREEN_POLL_MS = 750;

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

/** Give late batches of transcript rows and hooks time to arrive before dropping a named turn. */
const MAIN_TURN_SCREEN_SETTLE_MS = 10_000;
const MAIN_TURN_SCREEN_MIN_READS = 3;
/** A quiet composer with an unlabelled tail needs a longer observation than Claude's idle chrome. */
const AMBIGUOUS_TURN_SCREEN_SETTLE_MS = 30_000;
const AMBIGUOUS_TURN_SCREEN_MIN_READS = 5;
/** Our own Esc is additional evidence before a model response. Still wait for redraw and delayed records. */
const ESCAPED_TURN_SCREEN_SETTLE_MS = 3_000;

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
  surfaceReader: ClaudeSurfaceReader;
  transcript: ClaudeTranscriptReads;
  disposed(): boolean;
  monitorStarted(): boolean;
  hasQueuedRun(): boolean;
  hookTurn(): { promptId?: string } | undefined;
  journalTurn(): { turnId: string; promptId?: string } | undefined;
  nativeTurn(): NativeTurnTarget & { ownerRunId?: string } | undefined;
  turnSeq(): number;
  screenAttention(): boolean;
  session(): Session;
  state(): ClaudeSessionState;
  surface(): Pick<ClaudeScreenState, 'keyboard' | 'foreground'> | undefined;
  status(): NativeStatus;
  checkSilence(): void;
  dispatchSignal(signal: ClaudeSignal, status?: Omit<NativeStatus, 'phase'>): Transition;
  mainTurnConverged(turnSeq: number, hookPromptId?: string): void;
  observeSurface(surface: ClaudeScreenState): void;
  recordUnknown(frame: TerminalSurfaceFrame, reading: SurfaceReading): void;
  screenConvergenceSupported(): Promise<boolean>;
  setScreenAttention(shown: boolean, questionToolUseId?: string): void;
  setStatus(requested: Omit<NativeStatus, 'phase'>, recheckDelivery?: boolean): void;
}

/** Polling and the screen: how often to look, the dialogs the CLI draws itself, and holding the records against an idle screen. */
export class ClaudeScreenWatch {
  private terminalPollTimer?: NodeJS.Timeout;
  private pollDormant?: boolean;
  private surfaceWatch?: { terminalId: string; unwatch: () => void };
  private lastWatchPushAt = 0;
  private watchRefreshPending = false;
  private pendingWatchFrame?: TerminalSurfaceFrame;
  private lastHoldWakeAt = 0;
  /** Both polls slow to `DORMANT_POLL_MS` once idle and unwatched; a new subscriber or a hook brings them back at once. */
  private readonly dormancy = new DormancyClock();
  screenDialogTask?: Promise<void>;
  /** AskUserQuestion calls announced by PreToolUse whose PermissionRequest has not arrived yet, with when they were announced. */
  private readonly questionHooksDue = new Map<string, number>();
  /** Since when consecutive screen reads show no background work while the records still count some. */
  private backgroundScreen?: { since: number; reads: number };
  /** Evidence belongs to a single turn, serving transcript position and stream of terminal frames. */
  private mainTurnScreen?: { key: string; since: number; reads: number; frameId: number };
  /** An automatic check waited for a reading from this terminal. The poll signals recovery once per outage. */
  private releaseScreen?: { runId: string; terminalId: string; epoch: number; state: 'waiting' | 'notified' | 'waiting_after_notification' };

  constructor(private readonly deps: ClaudeScreenWatchDeps) {}

  private syncSurfaceWatch(dormant: boolean): void {
    const terminalId = !dormant && !this.deps.binding.terminalExited && this.deps.state().process !== 'exited'
      ? this.deps.binding.terminalId : undefined;
    if (this.surfaceWatch?.terminalId === terminalId) {
      if (this.watchRefreshPending && !this.screenDialogTask && !this.screenHeld() && !this.deps.disposed()) {
        const queuedFrame = this.pendingWatchFrame;
        this.watchRefreshPending = false;
        this.pendingWatchFrame = undefined;
        void this.refreshScreenState(queuedFrame ? { pushedFrame: queuedFrame, fallbackFresh: true } : { fresh: true }).catch(() => undefined);
      }
      return;
    }
    this.surfaceWatch?.unwatch();
    this.surfaceWatch = undefined;
    this.lastWatchPushAt = 0;
    this.watchRefreshPending = false;
    this.pendingWatchFrame = undefined;
    if (!terminalId) return;
    let active = true;
    const unwatch = this.deps.surfaceReader.watch(terminalId, frame => {
      if (!active || this.deps.disposed()) return;
      this.lastWatchPushAt = Date.now();
      // Never drop a frame push while a prior read is in flight or a protocol dialog holds the screen:
      // remember it so the latest idle/ready frame is re-read immediately once the flight finishes.
      if (this.screenDialogTask || this.screenHeld()) {
        this.watchRefreshPending = true;
        this.pendingWatchFrame = frame;
        return;
      }
      void this.refreshScreenState({ pushedFrame: frame }).catch(() => undefined);
    }, {
      mode: 'sync_or_quiet',
      quietMs: 60,
      maxIntervalMs: 300,
      deltaOnly: true,
      onResume: () => {
        if (!active || this.deps.disposed()) return;
        this.watchRefreshPending = true;
        this.pendingWatchFrame = undefined;
        if (!this.screenDialogTask && !this.screenHeld()) {
          void this.refreshScreenState({ fresh: true }).catch(() => undefined);
        }
      },
    });
    this.surfaceWatch = {
      terminalId,
      unwatch: () => { active = false; unwatch(); },
    };
  }

  private needsScreenHeartbeat(): boolean {
    if (!this.surfaceWatch || this.lastWatchPushAt === 0 || this.watchRefreshPending) return true;
    if (Date.now() - this.lastWatchPushAt < SCREEN_POLL_MS) return false;
    const { process, mainTurn, background } = this.deps.state();
    const surface = this.deps.surface();
    let configPending = false;
    try { configPending = Boolean(this.deps.host.getSession(this.deps.session().id).configPending); } catch { /* deleted */ }
    return process === 'starting'
      || mainTurn.kind !== 'idle'
      || background.length > 0
      || this.mainTurnScreen !== undefined
      || this.backgroundScreen !== undefined
      || this.deps.journalTurn() !== undefined
      || this.deps.hookTurn() !== undefined
      || this.deps.screenAttention()
      || this.deps.interactions.delivered().length > 0
      || this.releaseScreen?.state === 'waiting'
      || this.deps.hasQueuedRun()
      || configPending
      || surface === undefined
      || surface.foreground !== 'ready'
      || surface.keyboard !== 'main_composer';
  }

  /**
   * Poll at full rate only while it can matter to somebody: a listener is attached, or a turn,
   * submission or dialog is open, or was within the last half minute. Past that an idle session is
   * polled every few seconds — enough to pick up a turn Claude starts on its own — and back at full
   * rate as soon as either changes.
   */
  schedulePolling(): void {
    if (this.deps.disposed() || !this.deps.monitorStarted()) return;
    const { process, mainTurn, background } = this.deps.state();
    const watching = this.deps.listeners.size > 0 || process === 'starting' || mainTurn.kind !== 'idle' || background.length > 0
      || !!this.deps.sends.activeWebTurn || !!this.deps.nativeTurn() || !!this.deps.sends.pendingSend
      || this.deps.interactions.hasPending() || this.deps.screenAttention()
      || this.deps.journalTurn() !== undefined || this.deps.hookTurn() !== undefined
      || this.mainTurnScreen !== undefined || this.backgroundScreen !== undefined
      || this.releaseScreen?.state === 'waiting' || this.watchRefreshPending;
    const surface = this.deps.surface();
    const waitingForSurface = !watching && this.deps.binding.isLive()
      && (surface?.foreground !== 'ready' || surface?.keyboard !== 'main_composer' || this.deps.hasQueuedRun());
    let configPending = false;
    try { configPending = Boolean(this.deps.host.getSession(this.deps.session().id).configPending); } catch { /* deleted */ }
    const dormant = this.dormancy.dormant(watching || waitingForSurface || configPending);
    this.syncSurfaceWatch(dormant);
    const changed = dormant !== this.pollDormant;
    const waking = this.pollDormant === true && !dormant;
    this.pollDormant = dormant;
    if (!changed && this.terminalPollTimer) return;
    if (this.terminalPollTimer) clearInterval(this.terminalPollTimer);
    // A tick that fails (the conversation deleted while its runtime is being closed) is the next tick's to retry.
    this.terminalPollTimer = setInterval(() => {
      void this.deps.binding.refreshTerminalStatus(false, !this.pollDormant).catch(() => undefined);
      // An idle conversation nobody watches shows nothing new on its screen; a turn, a hook or a client wakes it.
      if (!this.pollDormant && this.needsScreenHeartbeat()) {
        const currentSurface = this.deps.surface();
        const staleBlocked = this.watchRefreshPending || this.deps.hasQueuedRun()
          || this.deps.interactions.delivered().length > 0
          || currentSurface === undefined || currentSurface.foreground !== 'ready'
          || currentSurface.keyboard !== 'main_composer';
        void this.refreshScreenState({ fresh: staleBlocked }).catch(() => undefined);
      }
      // A pick recorded through another route (tools, extensions) shows or drops its waiting notice from here
      // (`runtime.ts#relaunchControl`).
      void this.deps.binding.applyPendingConfig().catch(() => undefined).finally(() => {
        if (this.deps.disposed()) return;
        const session = this.deps.host.getSession(this.deps.session().id);
        if (session.configPending || this.deps.status().runtimeControl) this.deps.setStatus(this.deps.status());
      }).catch(() => undefined);
      this.deps.checkSilence();
      this.schedulePolling();
    }, dormant ? DORMANT_POLL_MS : SCREEN_POLL_MS);
    this.terminalPollTimer.unref?.();
    // Whatever happened while polls were sparse is read now rather than at the next tick.
    if (waking) { void this.deps.reads.refreshTranscript().catch(() => undefined); void this.refreshScreenState({ fresh: true }).catch(() => undefined); }
  }

  private hasQuestionHookDue(): boolean {
    const now = Date.now();
    for (const [toolUseId, at] of this.questionHooksDue) if (now - at >= QUESTION_HOOK_GRACE_MS) this.questionHooksDue.delete(toolUseId);
    return this.questionHooksDue.size > 0;
  }

  private openScreenCalls() {
    return this.deps.transcript.openToolUses().filter(call => !this.deps.interactions.isQuestionSettled(call.id));
  }

  /** Whether a dialog the screen shows is one this CLI is known to wait on (see `screenDialogEndorsed`). */
  endorsesDialog(dialog: NativeInteraction): boolean {
    return screenDialogEndorsed(dialog, {
      held: this.deps.interactions.hasPending(), turnOpen: this.deps.state().mainTurn.kind !== 'idle', open: this.openScreenCalls(), questionHookDue: this.hasQuestionHookDue(),
    });
  }

  private inspectSurface(frame: string | TerminalSurfaceFrame, terminal: TerminalInfo,
    endorsed: (dialog: NativeInteraction) => boolean, reading?: SurfaceReading): ClaudeScreenState {
    return inspectClaudeScreen(frame, terminal, endorsed, this.hasQuestionHookDue(), reading, () => this.openTerminalQuestion());
  }

  private openTerminalQuestion(): string | false | undefined {
    if (this.deps.transcript.state !== 'ok') return;
    if (this.deps.state().mainTurn.kind === 'idle') return false;
    const questions = this.openScreenCalls().filter(call => call.name === 'AskUserQuestion');
    return questions.length === 1 ? questions[0]!.id : questions.length ? undefined : false;
  }

  inspect(frame: TerminalSurfaceFrame | undefined, terminal: TerminalInfo, {
    observe = false, endorsed = (dialog: NativeInteraction) => this.endorsesDialog(dialog), reading,
  }: { observe?: boolean; endorsed?: (dialog: NativeInteraction) => boolean; reading?: SurfaceReading } = {}): ClaudeScreenState {
    const current = frame && reading
      ? { frame, reading }
      : this.deps.surfaceReader.resolve(frame, terminal, observe);
    const screen = this.inspectSurface(current.frame, terminal, endorsed, current.reading);
    if (observe && frame) {
      if (screen.escalationReady
        && (screen.kind === 'unknown' || screen.kind === 'composer' && screen.foreground === 'unknown')) {
        this.deps.recordUnknown(frame, current.reading);
      }
    }
    return screen;
  }

  /** Publish what owns the keyboard. A shared card gets its public id from TerminalDialogObserver. */
  private publishScreen(blocked: boolean, screen?: ClaudeScreenState): void {
    if (this.screenHeld()) return;
    if (screen || !blocked) this.deps.setScreenAttention(blocked, screen?.questionToolUseId);
    const status = this.deps.status();
    const requiredAction = screen?.kind === 'terminal' ? screen.requiredAction
      : blocked && screen && canUnwindLocalOverlay(screen) ? { reason: 'terminal' as const, target: 'terminal' as const }
      : blocked && (!screen || screen.kind === 'unknown') ? status.requiredAction : undefined;
    this.deps.setStatus({ ...status, requiredAction, interaction: screen?.kind === 'dialog' ? screen.interaction : undefined });
  }

  /** The locked capture can reveal an obstacle before the next poll. Hold dispatch until the composer returns. */
  blocksSend(current: ClaudeScreenState, options?: { allowUnwindable?: boolean }): boolean {
    if (this.screenHeld()) return true;
    if (current.kind === 'composer') return false;
    if (options?.allowUnwindable && canUnwindLocalOverlay(current)) return false;
    // A failed unwind of a known menu has a terminal remedy. An unreadable prompt only holds the write.
    if (current.kind !== 'unknown' || canUnwindLocalOverlay(current)) this.publishScreen(true, current);
    return true;
  }

  /** Follow a committed key through a redraw. Only the shared observer can return a shared card's public id. */
  afterScreenAnswer(screen: string | TerminalSurfaceFrame, terminal: TerminalInfo): NativeInteractionResult | undefined {
    if (this.deps.disposed() || this.deps.binding.terminalId !== terminal.id || this.deps.binding.terminalExited) return;
    if (this.screenHeld()) {
      const interaction = this.deps.status().interaction;
      return interaction ? { status: 'advanced', interaction } : undefined;
    }
    const current = typeof screen === 'string'
      ? this.inspectSurface(screen, terminal, dialog => this.endorsesDialog(dialog))
      : this.inspect(screen, terminal);
    const interaction = current.kind === 'dialog' ? current.interaction : undefined;
    // Polling releases the gate when the prompt returns. A single inter-page frame can also contain a composer.
    if (current.kind === 'unknown') this.deps.observeSurface(current);
    else if (current.kind !== 'composer') this.publishScreen(true, current);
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
    return this.verifyRelease(run, false);
  }

  /** Automatic release check: requires the same idle/empty-composer proof plus a strictly later completed turn. */
  canReleaseAfterLaterTurn(run: Run): Promise<boolean> {
    return this.verifyRelease(run, true);
  }

  private async verifyRelease(run: Run, requireLaterTurn: boolean): Promise<boolean> {
    await this.deps.binding.refreshTerminalStatus(true);
    await this.deps.reads.refreshTranscript();
    const transcript = this.deps.host.transcript;
    if (!transcript) return false;
    const current = this.deps.host.getSession(this.deps.session().id);
    const terminalId = this.deps.binding.terminalId;
    const binding = run.native;
    if (this.deps.disposed() || this.deps.binding.terminalExited || !terminalId || !binding
      || current.nativeSessionId !== this.deps.nativeSessionId || binding.nativeSessionId !== this.deps.nativeSessionId
      || current.terminalId !== terminalId || (!requireLaterTurn && binding.terminalId !== terminalId)) return false;
    const decision = admit({ op: 'release_input', stage: 'state', interactionPending: this.deps.interactions.hasPending(),
      writeInProgress: Boolean(this.deps.sends.pendingSend || this.deps.stops.interrupting || this.deps.stops.stopping),
      backgroundCount: this.deps.reads.activities().filter(isLiveActivity).length });
    if (!decision.allow) return false;
    let pendingScreen: ClaudeScreenWatch['releaseScreen'];
    // The epoch the send was bound to is not asked for: every reader who opens the terminal to look moves it, which is
    // what an unconfirmed send asks them to do. What is proven here is the terminal now, so it only has to hold still.
    return verifyTerminalInputRelease({
      terminals: this.deps.host.terminal,
      terminalId,
      requireUnowned: requireLaterTurn,
      matchesTerminal: terminal => terminal.kind === 'native' && terminal.sessionId === current.id && terminal.projectId === current.projectId,
      verify: async terminal => {
        pendingScreen = this.releaseScreen;
        const frame = await this.deps.surfaceReader.capture(terminal, { fresh: true }).catch(() => undefined);
        if (requireLaterTurn && !frame && !this.deps.disposed() && !this.deps.binding.terminalExited && this.deps.binding.terminalId === terminalId) {
          const previous = this.releaseScreen;
          if (previous?.runId !== run.id || previous.terminalId !== terminalId || previous.epoch !== terminal.epoch) {
            this.releaseScreen = { runId: run.id, terminalId, epoch: terminal.epoch, state: 'waiting' };
          } else if (previous.state === 'notified') this.releaseScreen = { ...previous, state: 'waiting_after_notification' };
        }
        if (!frame || this.deps.stops.interrupting || this.deps.stops.stopping) return false;
        const surface = this.inspect(frame, terminal, { observe: !requireLaterTurn });
        // The manual check advances the same proof as the observer/Stop. It never ends a turn from one frame.
        const converged = !requireLaterTurn && await this.convergeMainTurn(terminal, frame, surface) === 'interrupted';
        const releaseSurface = converged && surface.reason === 'ambiguous_status'
          ? { ...surface, foreground: 'ready' as const } : surface;
        if (!admit({ op: 'release_input', stage: 'screen', surface: releaseSurface }).allow) return false;
        const transcriptReady = await transcript.withSource(this.deps.session().id, async (source, writer) => {
          if (!(source instanceof ClaudeTranscriptSource) || (writer.scratch ?? writer).cursor === null) return false;
          if (source.activeTurn(writer) !== undefined) return false;
          return requireLaterTurn ? await source.hasLaterCompletedTurn(writer, run) : true;
        });
        return transcriptReady === true;
      },
      postVerify: () => {
        const latest = this.deps.host.getSession(this.deps.session().id);
        const ready = !this.deps.disposed() && !this.deps.binding.terminalExited
          && admit({ op: 'release_input', stage: 'state', interactionPending: this.deps.interactions.hasPending(),
            writeInProgress: Boolean(this.deps.sends.pendingSend) }).allow
          && this.deps.state().mainTurn.kind === 'idle'
          && latest.terminalId === terminalId && latest.nativeSessionId === this.deps.nativeSessionId;
        if (ready && requireLaterTurn && this.releaseScreen === pendingScreen) this.releaseScreen = undefined;
        return ready;
      },
    });
  }

  /**
   * The screen reports dialogs and startup, and can retire a stale claim of work after sustained idle evidence.
   */
  async refreshScreenState(options: { fresh?: boolean; pushedFrame?: TerminalSurfaceFrame; fallbackFresh?: boolean } = {}): Promise<void> {
    if (this.deps.disposed() || !this.deps.binding.terminalId || this.screenDialogTask || this.deps.state().process === 'exited') return;
    if (this.deps.surfaceReader.isInteracting) {
      this.watchRefreshPending = true;
      this.pendingWatchFrame = undefined;
      return;
    }
    if (this.screenHeld()) {
      this.mainTurnScreen = undefined;
      return;
    }
    this.watchRefreshPending = false;
    this.pendingWatchFrame = undefined;
    const terminalId = this.deps.binding.terminalId;
    const sessionId = this.deps.nativeSessionId;
    const current = () => !this.deps.disposed() && !this.deps.binding.terminalExited && terminalId === this.deps.binding.terminalId
      && sessionId === this.deps.nativeSessionId && !this.screenHeld() && !this.deps.surfaceReader.isInteracting;
    const task = (async () => {
      const terminal = await this.deps.host.terminal.get(terminalId).catch(() => undefined);
      if (!terminal || terminal.state === 'exited' || !current()) { this.mainTurnScreen = undefined; return; }
      const pendingScreen = this.releaseScreen;
      const matchesBinding = (info: TerminalInfo | undefined): info is TerminalInfo => Boolean(
        info && info.state !== 'exited' && info.epoch === terminal.epoch
        && info.kind === 'native' && info.sessionId === this.deps.session().id && info.projectId === this.deps.session().projectId,
      );
      const checkDelivered = (candidate: TerminalSurfaceFrame | undefined, info: TerminalInfo): boolean => {
        const delivered = this.deps.interactions.delivered();
        if (!delivered.length) return false;
        const surface = this.inspect(candidate, info, { endorsed: () => true });
        if (surface.kind === 'dialog' || surface.kind === 'shared' || surface.kind === 'terminal') {
          // A terminal dialog can linger while the CLI consumes the answer.
          this.mainTurnScreen = undefined;
          if (delivered.some(item => Date.now() - item.candidate!.deliveredAt < REPROMPT_SETTLE_MS)) return true;
          for (const item of delivered) this.deps.interactions.confirmProviderInteraction(item, 'Claude Code asked again in its terminal dialog.', 'uncertain');
        } else if (surface.kind === 'composer') {
          // Claude emits no hook when an allowed tool begins executing, so a composer without a
          // dialog confirms the CLI accepted the decision (leaving plans, questions, and subagent
          // requests to their own receipts).
          for (const item of delivered) {
            if (item.interaction.kind !== 'permission' || item.mainThread === false) continue;
            if (!candidate || candidate.capturedAt < item.candidate!.deliveredAt) continue;
            this.deps.interactions.confirmPermissionFromScreen(item);
          }
        }
        return false;
      };
      let frame: TerminalSurfaceFrame | undefined;
      let checked: TerminalInfo | undefined;
      let observedReading: SurfaceReading | undefined;
      const pushed = !options.fresh && options.pushedFrame
        && !options.pushedFrame.syncActive
        && options.pushedFrame.terminalId === terminal.id
        && options.pushedFrame.epoch === terminal.epoch
        ? options.pushedFrame : undefined;
      if (pushed && matchesBinding(terminal)) {
        if (pushed.paneDead) { this.mainTurnScreen = undefined; await this.deps.binding.refreshTerminalStatus(true); return; }
        if (checkDelivered(pushed, terminal)) return;
        const direct = this.deps.surfaceReader.observePushed(pushed, terminal);
        if (direct) {
          frame = direct.frame;
          checked = terminal;
          observedReading = direct.reading;
        } else if (!options.fallbackFresh) {
          return;
        }
      }
      if (!checked) {
        frame = await this.deps.surfaceReader.capture(terminal, options.fresh || Boolean(options.pushedFrame) ? { fresh: true } : undefined).catch(() => undefined);
        checked = await this.deps.host.terminal.get(terminalId).catch(() => undefined);
        if (!current() || !matchesBinding(checked)) {
          this.mainTurnScreen = undefined;
          // If only the terminal epoch moved (e.g. drawer opened/closed mid-capture), re-read under the new epoch.
          if (current() && checked && checked.state === 'running' && checked.epoch !== terminal.epoch
            && checked.kind === 'native' && checked.sessionId === this.deps.session().id && checked.projectId === this.deps.session().projectId) {
            this.watchRefreshPending = true;
          }
          return;
        }
        if (frame?.paneDead) { this.mainTurnScreen = undefined; await this.deps.binding.refreshTerminalStatus(true); return; }
        if (checkDelivered(frame, terminal)) return;
      }
      const pending = pendingScreen === this.releaseScreen && pendingScreen?.terminalId === terminalId
        && pendingScreen.epoch === terminal.epoch ? pendingScreen : undefined;
      // After a wake, only a fresh failure seen by this poll can re-arm it. If the probe's read
      // repeatedly fails while polling succeeds, the dispatcher's retry budget still runs out.
      if (!frame && pending?.state === 'waiting_after_notification') this.releaseScreen = { ...pending, state: 'waiting' };
      const surface = this.inspect(frame, terminal, { observe: true, ...(observedReading ? { reading: observedReading } : {}) });
      this.deps.observeSurface(surface);
      void this.convergeBackground(frame?.grid.plainText() ?? '', surface).catch(() => undefined);
      if (!this.deps.stops.interrupting) await this.convergeMainTurn(checked, frame, surface);
      const idleLocalOverlay = this.deps.state().process === 'alive'
        && this.deps.state().mainTurn.kind === 'idle'
        && !this.deps.interactions.hasPending()
        && canUnwindLocalOverlay(surface);
      const { questionToolUseId } = surface;
      // A hook or transcript result can settle the question while convergeMainTurn awaits.
      if (questionToolUseId && !this.openScreenCalls().some(call => call.id === questionToolUseId)) return;
      if (!idleLocalOverlay && (surface.kind === 'dialog' || surface.kind === 'shared' || surface.kind === 'terminal')) {
        if (!this.deps.stops.interrupting) this.publishScreen(true, surface);
        return;
      }
      if ((surface.kind === 'unknown' && !surface.questionClosed || idleLocalOverlay) && this.deps.screenAttention()) {
        // Withdraw the old card during a redraw, or preserve a failed auto-unwind escalation until the overlay clears.
        this.publishScreen(true, idleLocalOverlay ? surface : undefined);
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
      const releaseReady = admit({ op: 'release_input', stage: 'screen', surface }).allow;
      const recheckDelivery = pending?.state === 'waiting' && !terminal.ownerId && releaseReady;
      if (recheckDelivery) this.releaseScreen = { ...pending, state: 'notified' };
      if (cleared || recheckDelivery) {
        const status = this.deps.status();
        this.deps.setStatus(cleared
          ? { ...status, requiredAction: undefined, ...(isClaudeScreenInteraction(status.interaction) ? { interaction: undefined } : {}) }
          : status, recheckDelivery || cleared);
      }
    })();
    this.screenDialogTask = task;
    try { await task; }
    finally {
      if (this.screenDialogTask === task) this.screenDialogTask = undefined;
      if (this.watchRefreshPending && !this.deps.disposed() && !this.screenHeld() && !this.screenDialogTask) {
        const queuedFrame = this.pendingWatchFrame;
        this.watchRefreshPending = false;
        this.pendingWatchFrame = undefined;
        void this.refreshScreenState(
          queuedFrame ? { pushedFrame: queuedFrame, fallbackFresh: true } : { fresh: true },
        ).catch(() => undefined);
      }
    }
  }

  /** While stopping this exact turn, use the same idle window even though the passive poll is held. */
  async probeMainTurn(terminal: TerminalInfo, turnId: string, pressedWithoutOutput: boolean): Promise<{ remainingMs: number } | 'interrupted' | undefined> {
    const frame = await this.deps.surfaceReader.capture(terminal, { fresh: true }).catch(() => undefined);
    const current = await this.deps.host.terminal.get(terminal.id).catch(() => undefined);
    if (current?.state !== 'running' || current.epoch !== terminal.epoch || current.kind !== 'native'
      || current.sessionId !== terminal.sessionId || current.projectId !== terminal.projectId) {
      this.mainTurnScreen = undefined;
      return;
    }
    return this.convergeMainTurn(terminal, frame, this.inspect(frame, terminal, { observe: true }), { turnId, pressedWithoutOutput });
  }

  private async convergeMainTurn(terminal: TerminalInfo, frame: TerminalSurfaceFrame | undefined, surface: ClaudeScreenState,
    stop?: { turnId: string; pressedWithoutOutput: boolean }): Promise<{ remainingMs: number } | 'interrupted' | undefined> {
    const hook = this.deps.hookTurn();
    const journal = this.deps.journalTurn();
    const turnId = hook?.promptId && hook.promptId !== journal?.promptId && hook.promptId !== journal?.turnId
      ? hook.promptId : journal?.turnId;
    const turnSeq = this.deps.turnSeq();
    const tailKey = () => JSON.stringify(this.deps.reads.tailPosition);
    const tail = tailKey();
    const idle = (current: TerminalSurfaceFrame, screen: ClaudeScreenState) => {
      if (screen.kind !== 'composer' || screen.keyboard !== 'main_composer') return;
      if (screen.reason === 'ambiguous_status' && screen.foreground === 'unknown'
        && (screen.draftKind === 'empty' || screen.draftKind === 'placeholder')
        && screen.background === 'none' && !this.deps.state().background.length && !this.deps.status().activity?.compacting
        && !this.deps.reads.openToolUses(turnId).length && !this.deps.reads.activities().some(isLiveActivity)
        && current.coverage !== 'gap') {
        const zone = screen.statusZone;
        if (!zone) return;
        // Compare the status/prose itself. Cursor and footer hints can change while the CLI is idle,
        // and in split layouts the independent diff panel can repaint outside this region.
        return hashSurfaceZone(current.grid, zone);
      }
      if (screen.foreground === 'ready') return 'ready';
    };
    const settled = () => {
      const session = this.deps.host.getSession(this.deps.session().id);
      const current = this.deps.journalTurn();
      return !this.deps.disposed() && !this.deps.binding.terminalExited && this.deps.binding.terminalId === terminal.id
        && session.terminalId === terminal.id && session.nativeSessionId === this.deps.nativeSessionId
        && this.deps.state().process === 'alive'
        && current?.turnId === journal?.turnId && current?.promptId === journal?.promptId
        && !this.deps.binding.writeInProgress && !this.deps.sends.pendingSend && !this.deps.stops.stopping
        && (stop ? stop.turnId === turnId && this.deps.stops.interrupting : !this.deps.stops.interrupting)
        && !this.deps.interactions.hasPending() && !this.deps.status().interaction && !this.deps.screenAttention()
        && this.deps.turnSeq() === turnSeq && this.deps.hookTurn() === hook && tailKey() === tail;
    };
    const evidence = frame && idle(frame, surface);
    if (!frame || !turnId || !evidence || !settled()) {
      this.mainTurnScreen = undefined;
      return;
    }
    const key = JSON.stringify([terminal.id, terminal.epoch, frame.paneId, frame.streamId, frame.cols, frame.rows, turnId, turnSeq, tail, evidence]);
    const previous = this.mainTurnScreen;
    const seen = this.mainTurnScreen = previous?.key === key ? previous : { key, since: frame.capturedAt, reads: 0, frameId: -1 };
    if (frame.frameId > seen.frameId) { seen.frameId = frame.frameId; seen.reads += 1; }
    const elapsed = awakeClock().elapsedSince(seen.since, frame.capturedAt);
    const ambiguous = evidence !== 'ready';
    const settleMs = ambiguous
      ? stop?.pressedWithoutOutput ? ESCAPED_TURN_SCREEN_SETTLE_MS : AMBIGUOUS_TURN_SCREEN_SETTLE_MS
      : MAIN_TURN_SCREEN_SETTLE_MS;
    const minReads = ambiguous && !stop?.pressedWithoutOutput ? AMBIGUOUS_TURN_SCREEN_MIN_READS : MAIN_TURN_SCREEN_MIN_READS;
    const remainingMs = Math.max(settleMs - elapsed, (minReads - seen.reads) * SCREEN_POLL_MS);
    const ready = remainingMs <= 0;
    // A stop only waits on an idle reading if this CLI's screen is verified.
    if (!ready && !stop) return;
    if (!await this.deps.screenConvergenceSupported() || this.mainTurnScreen !== seen || !settled()) return;
    if (!ready) return { remainingMs };
    const saved = await this.deps.stops.endJournalTurn('interrupted', turnId, undefined, async () => {
      const fresh = await this.deps.surfaceReader.capture(terminal, { fresh: true }).catch(() => undefined);
      const current = await this.deps.host.terminal.get(terminal.id).catch(() => undefined);
      if (this.mainTurnScreen !== seen) return false;
      const screen = this.inspect(fresh, terminal, { observe: true });
      const stillIdle = fresh && fresh.paneId === frame.paneId && fresh.streamId === frame.streamId
        && idle(fresh, screen) === evidence
        && current?.state === 'running' && current.kind === 'native' && current.epoch === terminal.epoch
        && current.sessionId === terminal.sessionId && current.projectId === terminal.projectId && settled();
      if (!stillIdle) this.mainTurnScreen = undefined;
      return Boolean(stillIdle);
    });
    if (!saved) return this.mainTurnScreen === seen && settled() ? { remainingMs: SCREEN_POLL_MS } : undefined;
    this.mainTurnScreen = undefined;
    console.info(`[claude-surface] ${JSON.stringify({ session: this.deps.session().id, op: 'converge', decision: 'ended',
      reason: ambiguous ? 'sustained_ambiguous_idle' : 'sustained_idle',
      surface: { epoch: terminal.epoch, keyboard: surface.keyboard, foreground: surface.foreground, reason: surface.reason },
      journal: { turnId, status: 'interrupted' } })}`);
    this.deps.mainTurnConverged(turnSeq, hook?.promptId);
    return 'interrupted';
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
        if (isLiveActivity(activity) && (activity.toolCallId === task.toolUseId || activity.id === `claude:${task.agentId ?? task.taskId}`)) await this.deps.reads.publishActivity({ ...activity, status: 'unknown' });
      }
    }
  }

  /** Any sign of life (a hook, a transcript row) ends dormancy now rather than at the next slow tick. */
  wakePolling(at: number): void {
    this.mainTurnScreen = undefined;
    if (this.pollDormant) { this.dormancy.watched(at); this.schedulePolling(); }
  }

  /** Called when `dispatchHold` blocks a queued message on cached surface state: exit dormancy without disturbing turn convergence, and trigger a bounded fresh verification if stale. */
  wakeForDispatchHold(): void {
    if (this.deps.disposed() || !this.deps.monitorStarted() || !this.deps.binding.isLive()) return;
    const now = Date.now();
    const wasDormant = this.pollDormant === true;
    if (wasDormant) {
      // Do NOT call `wakePolling` here: `dispatchHold` runs every ~500 ms while a queued run waits,
      // and clearing `mainTurnScreen` would prevent `convergeMainTurn` from ever reaching 10 s / 30 s.
      this.dormancy.watched(now);
      this.schedulePolling();
    }
    if (now - this.lastHoldWakeAt < SCREEN_POLL_MS) return;
    const pushStale = !this.surfaceWatch || this.lastWatchPushAt === 0 || now - this.lastWatchPushAt >= SCREEN_POLL_MS;
    if (!wasDormant && !pushStale && this.deps.surface() !== undefined) return;
    this.lastHoldWakeAt = now;
    if (this.screenDialogTask) {
      this.watchRefreshPending = true;
      this.pendingWatchFrame = undefined;
      return;
    }
    if (!this.screenHeld()) void this.refreshScreenState({ fresh: true }).catch(() => undefined);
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
      const readFrame = async () => {
        const frame = await this.deps.surfaceReader.capture(terminal, { fresh: true }, control);
        if (!frame) return;
        const { reading } = this.deps.surfaceReader.resolve(frame, terminal);
        if (frame.paneInMode || frame.paneDead || frame.truncated || frame.grid.truncated || reading.reason === 'alt_screen' || reading.reason === 'stale_frame' || reading.reason === 'geometry_unknown') return;
        return frame;
      };
      const readScreen = async () => (await readFrame())?.grid.plainText();
      let activeFrame = await readFrame();
      const initialScreen = activeFrame?.grid.plainText() ?? '';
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
        const row = parseClaudeScreenDialog(initialScreen)?.confirmRow;
        if (row !== undefined && row !== 'focused') {
          activeFrame = await this.deps.composer.focusConfirmRow(control, terminal, stillCurrent, CONFIRM_ROW_STEPS);
        }
      }
      // The terminal write can succeed before its acknowledgement or the following read fails.
      // Persist the fence first so retrying this request can never press the key twice.
      this.deps.interactions.saveResponse(response, fingerprint, { status: 'uncertain', message: 'Claude Code has not yet confirmed the notice response.' });
      try {
        let writeReceipt: TerminalWriteReceipt | undefined;
        if (answer) {
          const failure = await this.deps.composer.answerScreenQuestion({
            screen: readScreen,
            surfaceFrame: readFrame,
            keys: (keys, opts) => (opts ? control.keys(keys, opts) : control.keys(keys)),
            paste: (text, submit, opts) => (opts ? control.paste(text, submit, opts) : control.paste(text, submit)),
            ...(control.writeKeys ? { writeKeys: control.writeKeys } : {}),
            ...(control.writePaste ? { writePaste: control.writePaste } : {}),
          }, answer, stillCurrent);
          if (failure) return { status: 'uncertain', message: failure } satisfies NativeInteractionResult;
        } else {
          const keyOpts = activeFrame?.surfaceEpoch !== undefined ? { expectSurfaceEpoch: activeFrame.surfaceEpoch } : undefined;
          if (control.writeKeys) {
            writeReceipt = await (keyOpts ? control.writeKeys([key!], keyOpts) : control.writeKeys([key!]));
          } else {
            await (keyOpts ? control.keys([key!], keyOpts) : control.keys([key!]));
          }
        }
        const wake = this.deps.surfaceReader.createWake(terminalId, {
          mode: 'sync_or_quiet', quietMs: 30, maxIntervalMs: 60, deltaOnly: true, watchRowsFromBottom: 18,
        });
        let settled = 0;
        let settledSince = 0;
        let lastProbeAt = 0;
        const confirmed = await waitFor<NativeInteractionResult | { error: unknown }>(async () => {
          try {
            if (wake && lastProbeAt > 0) {
              const elapsed = Date.now() - lastProbeAt;
              if (elapsed < 15) await new Promise<void>(resolvePause => {
                const timer = setTimeout(resolvePause, 15 - elapsed);
                timer.unref?.();
              });
            }
            lastProbeAt = Date.now();
            const frame = await readFrame();
            if (frame && (!isAfterWriteReceipt(frame, writeReceipt) || frame.syncActive === true)) return undefined;
            if (!frame || claudeScreenInteraction(frame.grid.plainText(), terminal)?.id === current.id) {
              settled = 0;
              settledSince = 0;
              return undefined;
            }
            const outcome = this.afterScreenAnswer(frame, terminal);
            if (outcome?.status === 'completed') {
              const now = Date.now();
              if (settled === 0) settledSince = now;
              settled += 1;
              if (settled < 5 || (wake && now - settledSince < 240)) return undefined;
              if (this.inspect(frame, terminal).kind === 'composer') this.publishScreen(false);
            } else {
              settled = 0;
              settledSince = 0;
            }
            return outcome;
          } catch (error) {
            return { error };
          }
        }, { timeoutMs: 3_000, intervalMs: 60, wake, maxStallAllowanceMs: 0 });
        if (confirmed && 'error' in confirmed) throw confirmed.error;
        return confirmed ?? ({ status: 'uncertain', message: 'Claude Code has not closed the notice yet. Sync the state or open the terminal.' } satisfies NativeInteractionResult);
      } catch {
        return { status: 'uncertain', message: 'Claude Code’s notice response could not be confirmed. Sync the state or open the terminal; it will not be sent again.' } satisfies NativeInteractionResult;
      }
    });
    this.deps.interactions.saveResponse(response, fingerprint, result);
    return result;
  }

  /** Stops both polls and active surface subscriptions. */
  dispose(): void {
    if (this.terminalPollTimer) clearInterval(this.terminalPollTimer);
    this.surfaceWatch?.unwatch();
    this.surfaceWatch = undefined;
    this.lastWatchPushAt = 0;
    this.watchRefreshPending = false;
    this.pendingWatchFrame = undefined;
    this.deps.surfaceReader.dispose();
  }

  /** PreToolUse announced an AskUserQuestion call; its PermissionRequest is due. */
  questionAnnounced(toolUseId: string): void { this.questionHooksDue.set(toolUseId, Date.now()); }

  /** The PermissionRequest of an announced question arrived. */
  questionAsked(toolUseId: string): void { this.questionHooksDue.delete(toolUseId); }
}
