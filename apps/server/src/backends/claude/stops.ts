import type { TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import type { ClaudeSurfaceReader } from './surface.js';
import type { ClaudeTranscriptReads } from './transcript-reads.js';
import type { NativeActivity, NativeInteraction, NativeStatus, NativeStopRequest, NativeTurnTarget, Session, TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import { AppError } from '../../errors.js';
import { recordCompatSignal } from '../../compat-signals.js';
import { isLiveActivity, type ActivityLedger } from '../../journal/activity.js';
import { stoppable } from './activity.js';
import { DeferredSteerInputs } from '../shared/deferred-steer.js';
import type { NativeBackendHost, NativeInterruptOptions, NativeInterruptOutcome, TerminalInteractionControl } from '../types.js';
import { waitFor } from '../shared/wait-for.js';
import { ClaudeTranscriptSource } from './transcript-source.js';
import { LaneRead } from './lane-read.js';
import type { TurnEndStatus } from '../../journal/ingest.js';
import type { ClaudeScreenState } from './launch.js';
import { activeTurnOf, type ClaudeSessionState } from './session-state.js';
import { ComposerDriver } from './composer.js';
import { ClaudeInteractions } from './interactions.js';
import { ClaudeSends } from './sends.js';
import { admit, type AdmissionRejection } from './admission.js';

/** How long a stop waits for the CLI to write the record that confirms it (turn end, agents killed, input removed). */
const STOP_CONFIRM_MS = 20_000;

/** Ends the main turn, including one waiting on a tool approval (Claude Code 2.1.322 ignores Ctrl-C there). */
export const STOP_KEY = 'Escape';

/** Give the stop key a chance to redraw before confirming a recordless stop against two native idle frames. */
const INTERRUPT_RESTORE_AFTER_MS = 750;

/** How long a stop waits for a freshly pasted message to show whether it was submitted, queued or left in the box. */
const SEND_OUTCOME_WAIT_MS = 2_500;

/** A send whose Enter is older than this and still has no outcome is no longer waited for by a stop (it stays under `stopRequested`). */
const SEND_OUTCOME_FRESH_MS = 30_000;

/** How long a prompt that started after a stop is given to show it runs before that stop is reported as not done. */
const LATE_STOP_WAIT_MS = 15_000;

/** The published turn a stop took down, and the tool calls guidance was waiting on. */
export interface WithdrawnTurn { target: NativeTurnTarget & { ownerRunId?: string }; tools: string[] }

/** What the group takes from `ClaudeSessionRuntime`: values read on demand and callbacks, never the runtime itself. */
export interface ClaudeStopsDeps {
  composer: ComposerDriver;
  host: NativeBackendHost;
  interactions: ClaudeInteractions;
  nativeSessionId: string;
  sends: ClaudeSends;
  statusWaiters: Set<() => void>;
  steering: DeferredSteerInputs;
  transcript: ClaudeTranscriptReads;
  surfaceReader: ClaudeSurfaceReader;
  inspect(frame: TerminalSurfaceFrame | undefined, terminal: TerminalInfo, options?: { endorsed?: (dialog: NativeInteraction) => boolean }): ClaudeScreenState;
  lastActivityAt(): number;
  nativeTurn(): NativeTurnTarget & { ownerRunId?: string } | undefined;
  outputPromptId(): string | undefined;
  journalTurn(): { turnId: string; promptId?: string } | undefined;
  hookTurn(): { promptId?: string } | undefined;
  hookEnd(turnId: string): { status: 'completed' | 'failed' | 'cancelled'; error?: string } | undefined;
  probeMainTurn(terminal: TerminalInfo, turnId: string, pressedWithoutOutput: boolean): Promise<{ remainingMs: number } | 'interrupted' | undefined>;
  screenAttention(): boolean;
  session(): Session;
  state(): ClaudeSessionState;
  status(): NativeStatus;
  terminalExited(): boolean;
  terminalId(): string | undefined;
  turnSeq(): number;
  refreshTerminalStatus(force?: boolean): Promise<void>;
  refreshTranscript(follow?: boolean): Promise<void>;
  logSurface(op: 'interrupt', decision: AdmissionRejection, surface?: ClaudeScreenState): void;
  restorePublishedTurn(withdrawn: WithdrawnTurn): void;
  setStatus(requested: Omit<NativeStatus, 'phase'>): void;
  untestedVersion(): Promise<string | undefined>;
  waitUntil(done: () => boolean, timeoutMs: number, probe?: () => Promise<boolean>): Promise<boolean>;
  withdrawPublishedTurn(): WithdrawnTurn | undefined;
}

type StopScreenEvidence = 'hook_end' | 'escape_before_output';

/** Stopping what the CLI is doing: the main turn, background work, one activity, and a turn that started after its stop was asked for. */
export class ClaudeStops {
  /** A main-turn stop is in flight. The Journal decides how the turn ended. */
  interrupting = false;
  /** The last Escape this runtime actually wrote, bound to its turn and terminal. */
  private mainStopKey?: string;
  /** A request to stop the conversation's background tasks that is still waiting for the CLI to report. */
  stopping?: Promise<void>;

  constructor(private readonly deps: ClaudeStopsDeps) {}

  private createStopWake(terminalId: string | undefined, signal?: AbortSignal): (notify: () => void) => () => void {
    const surfaceWake = terminalId
      ? this.deps.surfaceReader.createWake(terminalId, { mode: 'sync_or_quiet', quietMs: 40, maxIntervalMs: 200, deltaOnly: true })
      : undefined;
    return notify => {
      this.deps.statusWaiters.add(notify);
      const stopSurface = surfaceWake?.(notify);
      if (signal) signal.addEventListener('abort', notify, { once: true });
      return () => {
        this.deps.statusWaiters.delete(notify);
        stopSurface?.();
        if (signal) signal.removeEventListener('abort', notify);
      };
    };
  }

  /** A turn the CLI ends without writing so: persist its end after reading what is on disk (G6). */
  async endJournalTurn(status: TurnEndStatus, promptId: string, error?: string, verify?: () => Promise<boolean>): Promise<boolean> {
    const at = new Date().toISOString();
    if (!this.deps.host.transcript) throw new AppError('NATIVE_STOP_UNCONFIRMED', 'The Journal is unavailable to record the turn end', 409);
    const closed = await this.deps.host.transcript.withSource(this.deps.session().id, async (source, w) => {
      if (!(source instanceof ClaudeTranscriptSource) || source.session().nativeSessionId !== this.deps.nativeSessionId) return false;
      if (verify) {
        // Recheck while the writer is held, after the drain that can invalidate a screen-based end.
        const reader = await LaneRead.afterDrain(source, w);
        if (!await verify()) return false;
        const target = w.scratch ?? w;
        if (source.session().nativeSessionId !== this.deps.nativeSessionId || target.turnEndStatus(promptId)) return false;
        const turn = source.activeTurn(w);
        if (reader && (turn?.turnId === promptId || turn?.promptId === promptId)) {
          target.transaction(() => reader.finish(status, at, error));
          return true;
        }
        // A named hook can be the only record of a submitted prompt. Leave any unrelated cursor alone.
        if (this.deps.hookTurn()?.promptId !== promptId) return false;
        target.turnEnded(promptId, status, at, error);
        return true;
      }
      await source.endTurn(w, status, at, promptId, error);
      return source.closedPrompt(w, promptId);
    });
    if (verify) return closed === true;
    if (!closed && !this.deps.transcript.endStatus(promptId)) throw new AppError('NATIVE_STOP_UNCONFIRMED', 'Claude stopped, but its turn end could not be persisted', 409);
    return true;
  }

  /**
   * A stop that came while this prompt's outcome was unknown, and the prompt has since started (docs/DELIVERY.md §3,
   * rule 3). Only that exact turn is stopped, under the session lock like any other stop, so it neither races the
   * user's own stop nor reaches a later turn, background work or the input box. It waits for the turn to show it runs:
   * at the prompt hook the screen can still look idle, which a stop reads as a turn the CLI dropped.
   */
  async stopLateTurn(promptId: string): Promise<void> {
    const own = () => activeTurnOf(this.deps.state().mainTurn)?.promptId === promptId;
    const shown = await waitFor(async () => {
      if (!own()) return 'over';
      if (this.deps.outputPromptId() === promptId || this.deps.transcript.hasTurnOutput(promptId)) return 'running';
      const terminalId = this.deps.terminalId();
      const terminal = terminalId ? await this.deps.host.terminal.get(terminalId).catch(() => undefined) : undefined;
      if (!terminal || terminal.state !== 'running') return undefined;
      const frame = await this.deps.surfaceReader.capture(terminal).catch(() => undefined);
      return frame && this.deps.inspect(frame, terminal).foreground === 'busy' ? 'running' : undefined;
    }, { timeoutMs: LATE_STOP_WAIT_MS, intervalMs: 250, wake: this.createStopWake(this.deps.terminalId()) });
    if (shown === 'over') return;
    const failed = (reason: string) => {
      console.warn('[claude] stop of a prompt that started after the stop failed', { sessionId: this.deps.session().id, promptId, reason });
      this.deps.setStatus({ ...this.deps.status(), notice: 'A message started after Stop was pressed and could not be stopped; check the terminal.', noticeLevel: 'error' });
    };
    if (shown !== 'running') return failed('the turn showed no sign of running');
    try {
      await this.deps.host.withSessionLock(this.deps.session().id, async () => {
        const terminalId = this.deps.terminalId();
        if (!terminalId || !own()) return;
        await this.stopMainTurn(terminalId, { requestId: `late-stop:${promptId}`, nativeSessionId: this.deps.nativeSessionId, turnId: promptId, terminalId });
      });
    } catch (error) { failed(error instanceof Error ? error.message : String(error)); }
  }

  /** Stop the verified foreground turn or background tasks. */
  async interrupt(options: Omit<NativeInterruptOptions, 'checkTarget'> = {}): Promise<NativeInterruptOutcome> {
    const knownTurn = options.expectedStop?.turnId ?? this.deps.hookTurn()?.promptId ?? this.deps.journalTurn()?.turnId;
    await this.deps.refreshTerminalStatus(true);
    await this.deps.refreshTranscript();
    const terminalId = this.deps.terminalId();
    const current = this.deps.host.getSession(this.deps.session().id);
    const expected = options.expectedStop;
    const terminal = terminalId ? await this.deps.host.terminal.get(terminalId).catch(() => undefined) : undefined;
    if (expected && ((current.nativeSessionId ?? '') !== expected.nativeSessionId
      || (expected.terminalId !== undefined && expected.terminalId !== current.terminalId))) {
      throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The original Claude task changed; no further stop keys were sent', 409);
    }
    let ended = knownTurn ? this.recordedEnd(knownTurn, false) : undefined;
    const active = activeTurnOf(this.deps.state().mainTurn);
    if (!terminalId || this.deps.terminalExited() || terminal?.state === 'exited' || this.deps.state().process === 'exited') {
      if (ended) return ended;
      if (!options.hasTargets && !expected?.turnId && !current.nativeSessionId) return { kind: 'already_ended' };
      throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code terminal could not be located to confirm the interrupt', 409);
    }
    if (!terminal || current.terminalId !== terminalId || terminal.kind !== 'native'
      || terminal.sessionId !== current.id || terminal.projectId !== current.projectId) {
      throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code terminal binding could not be verified', 409);
    }
    const expectedStop = expected ? { ...expected, terminalId, terminalEpoch: expected.terminalEpoch ?? terminal.epoch } : undefined;
    if (expectedStop && active && !ended) await this.assertExpectedStop(expectedStop, terminalId);
    // Only a send whose Enter was pressed can still become a prompt after this stop.
    const unsettled = () => this.deps.sends.claimables().filter(send => send.fenced && !send.promptSeen && !send.queued && !send.command
      && !this.deps.sends.closedCommands.has(send.commandId) && send.submittedAt !== undefined && Date.now() - send.submittedAt < SEND_OUTCOME_FRESH_MS);
    await this.deps.waitUntil(() => unsettled().length === 0, SEND_OUTCOME_WAIT_MS);
    for (const send of unsettled()) send.stopRequested = true;
    const latest = activeTurnOf(this.deps.state().mainTurn);
    ended = knownTurn ? this.recordedEnd(knownTurn, false, !latest && terminal.state === 'running' && !this.deps.terminalExited()) : undefined;
    if (latest && !ended) return this.stopMainTurn(terminalId, expectedStop, options.onConfirmed, options.signal, options.onAccepted);
    if (expectedStop) await this.assertExpectedStop(expectedStop, terminalId, true);
    if (ended) {
      if (latest && latest.promptId !== knownTurn && this.deps.journalTurn()?.turnId !== knownTurn) {
        throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'A newer Claude task is running', 409);
      }
      return ended;
    }
    if (this.deps.state().background.length > 0 && !expectedStop?.turnId && !options.hasTargets) {
      await this.stopBackground(terminalId, expectedStop);
      return { kind: 'interrupted' };
    }
    const ready = await this.stopIdleScreen(terminalId);
    if (activeTurnOf(this.deps.state().mainTurn)) return this.stopMainTurn(terminalId, expectedStop, options.onConfirmed, options.signal, options.onAccepted);
    if (!ready || expectedStop?.turnId || this.deps.status().phase === 'busy') {
      throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code has no verified turn to stop', 409);
    }
    if (options.hasTargets) throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code has no verified turn or input to stop', 409);
    return { kind: 'already_ended' };
  }

  private recordedEnd(turnId: string, pressed: boolean, liveIdle = false): NativeInterruptOutcome | undefined {
    const status = this.deps.transcript.endStatus(turnId);
    if (status === 'completed' || status === 'failed') return { kind: 'already_ended', turnId, status };
    if (status === 'cancelled') return pressed
      ? { kind: 'interrupted', turnId, journaled: true }
      : { kind: 'already_ended', turnId, status };
    // A live idle terminal may have converged during the stop preflight. An exit does not confirm the stop.
    if (status === 'interrupted' && liveIdle) return { kind: 'already_ended', turnId, journaled: true };
    return undefined;
  }

  /** Recheck immediately before native writes; PTY input has no atomic turn-addressed protocol. */
  async assertExpectedStop(stop: NativeStopRequest, terminalId: string, allowEnded = false, stopping?: NativeTurnTarget): Promise<void> {
    const terminal = await this.deps.host.terminal.get(terminalId).catch(() => undefined);
    const current = this.deps.host.getSession(this.deps.session().id);
    const turn = activeTurnOf(this.deps.state().mainTurn);
    // The client names the turn the status published (`activeTurn`, none for a cold-attached or hook-without-prompt turn), not
    // the internal prompt id. A stop under way took it down already and passes it as `stopping`, valid while that prompt runs.
    // It is read first: with the published turn withdrawn, `nativeTurn` falls back to the Journal's key, which is not the
    // prompt id for a turn the CLI opened itself (a task notification), and would refuse the stop that withdrew it.
    const turnId = turn ? ((stopping && turn.promptId === stopping.turnId ? stopping : undefined) ?? this.deps.nativeTurn())?.turnId : undefined;
    if (!terminal || terminal.state !== 'running' || terminal.kind !== 'native' || terminal.sessionId !== current.id
      || terminal.projectId !== current.projectId || current.terminalId !== terminalId || this.deps.terminalId() !== terminalId
      || current.nativeSessionId !== stop.nativeSessionId || this.deps.nativeSessionId !== stop.nativeSessionId
      || (stop.terminalId !== undefined && stop.terminalId !== terminalId)
      || (turnId !== stop.turnId && !(allowEnded && !turn))) {
      throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The original Claude task changed; no further stop keys were sent', 409);
    }
  }

  private async stopMainTurn(
    terminalId: string,
    expectedStop?: NativeStopRequest,
    onConfirmed?: NativeInterruptOptions['onConfirmed'],
    signal?: AbortSignal,
    onAccepted?: NativeInterruptOptions['onAccepted'],
  ): Promise<NativeInterruptOutcome> {
    const hookTurn = this.deps.hookTurn();
    const cursor = this.deps.journalTurn();
    const cursorTurn = !hookTurn?.promptId || cursor?.promptId === hookTurn.promptId || cursor?.turnId === hookTurn.promptId ? cursor : undefined;
    const turnId = cursorTurn?.turnId ?? hookTurn?.promptId;
    const promptId = cursorTurn?.promptId ?? hookTurn?.promptId ?? turnId;
    if (!turnId) throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code has no identified turn to stop', 409);
    if (expectedStop) await this.assertExpectedStop(expectedStop, terminalId);
    const started = this.deps.turnSeq();
    const terminal = await this.deps.host.terminal.get(terminalId);
    const binding = expectedStop ?? {
      requestId: '', nativeSessionId: this.deps.nativeSessionId, terminalId, terminalEpoch: terminal.epoch,
      turnId: this.deps.nativeTurn()?.turnId,
    };
    const hasOutput = () => this.deps.outputPromptId() === promptId || this.deps.transcript.hasTurnOutput(turnId);
    const stopKeyTarget = JSON.stringify([terminal.id, started, turnId]);
    // An open cursor carried across attachment has no live hook for this process. Only such a target
    // can be dropped while already at a verified idle prompt and without any execution evidence.
    let alreadyIdle = !!cursorTurn && !hookTurn && !hasOutput() && await this.stopIdleScreen(terminalId);
    const sameTurn = () => {
      if (this.deps.turnSeq() !== started) throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'A newer Claude task is running', 409);
    };
    sameTurn();
    const withdrawn = this.deps.withdrawPublishedTurn();
    const target = withdrawn?.target;
    this.interrupting = true;
    this.deps.setStatus(this.deps.status());
    let succeeded = false;
    try {
      let pressed = false;
      let emptyBeforePress = false;
      let pressedAt = Date.now();
      const press = async () => {
        sameTurn();
        emptyBeforePress = await this.pressMainStop(terminalId, binding, target, sameTurn);
        pressed = true;
        this.mainStopKey = stopKeyTarget;
        pressedAt = Date.now();
        onAccepted?.({ nativeSessionId: this.deps.nativeSessionId, turnId: target?.turnId ?? turnId });
        this.deps.interactions.cancelPending('Claude was interrupted before the web interaction completed.', 'deny', true);
        this.deps.steering.reject('Claude was interrupted before receiving further guidance.');
      };
      let result = this.recordedEnd(turnId, false);
      let remainingIdleMs: number | undefined;
      const probeConvergence = async () => {
        const idle = await this.deps.probeMainTurn(terminal, turnId, this.mainStopKey === stopKeyTarget && !hasOutput());
        sameTurn();
        result = idle === 'interrupted' ? { kind: 'already_ended', turnId, journaled: true }
          : this.recordedEnd(turnId, pressed);
        remainingIdleMs = typeof idle === 'object' ? idle.remainingMs : undefined;
        return remainingIdleMs !== undefined;
      };
      // A mature idle observation is usable before pressing a key, including after cold attachment.
      let waitingForIdle = !result && !this.deps.hookEnd(turnId) && await probeConvergence();
      if (!result && !alreadyIdle && !waitingForIdle) {
        try { await press(); } catch (error) {
          await this.deps.refreshTranscript();
          result = this.deps.turnSeq() === started ? this.recordedEnd(turnId, false) : undefined;
          if (!result) throw error;
        }
      }
      let idleSince: number | undefined;
      let idleActivity: number | undefined;
      const probe = async () => {
        if (signal?.aborted) return true;
        try {
          await this.deps.refreshTranscript();
        } catch (error) {
          // A concurrent append can invalidate this sample. Only a stable read can confirm the stop.
          if (!(error instanceof AppError) || error.code !== 'NATIVE_HISTORY_CHANGED') throw error;
          sameTurn();
          idleSince = undefined;
          return false;
        }
        if (signal?.aborted) return true;
        sameTurn();
        result = this.recordedEnd(turnId, pressed);
        if (result) return true;
        if (this.deps.terminalExited()) return true;
        const hookEnd = this.deps.hookEnd(turnId);
        if (!hookEnd && (waitingForIdle || hasOutput() || pressed)) {
          if (pressed && Date.now() - pressedAt < INTERRUPT_RESTORE_AFTER_MS) return false;
          const waiting = await probeConvergence();
          if (result) return true;
          if (waitingForIdle && !waiting && !pressed) { alreadyIdle = false; await press(); }
          waitingForIdle = waiting;
          if (hasOutput() || !pressed || (waiting && !emptyBeforePress)) return false;
        }
        if (pressed && Date.now() - pressedAt < INTERRUPT_RESTORE_AFTER_MS) return false;
        // An Escape before output can restore the input without an interruption row or idle banner.
        const evidence = hookEnd ? 'hook_end' : pressed && emptyBeforePress && !hasOutput() ? 'escape_before_output' : undefined;
        if (!await this.stopIdleScreen(terminalId, evidence)) {
          idleSince = undefined;
          if (alreadyIdle) { alreadyIdle = false; await press(); }
          return false;
        }
        if (idleSince === undefined || idleActivity !== this.deps.lastActivityAt()) {
          idleSince = Date.now();
          idleActivity = this.deps.lastActivityAt();
          return false;
        }
        if (Date.now() - idleSince < 200 || Date.now() - this.deps.lastActivityAt() < INTERRUPT_RESTORE_AFTER_MS) return false;
        try {
          await this.verifyStoppedInput(terminalId, evidence);
        } catch (error) {
          if (hookEnd || !(error instanceof AppError) || error.code !== 'NATIVE_INTERRUPT_UNCONFIRMED') throw error;
          // The locked capture can see the composer redraw after the idle probe.
          // Keep observing the same turn. The common idle window can confirm it without editing.
          idleSince = undefined;
          return false;
        }
        await this.assertExpectedStop(binding, terminalId, true, target);
        sameTurn();
        if (idleActivity !== this.deps.lastActivityAt()) { idleSince = undefined; return false; }
        onConfirmed?.(hookEnd && hookEnd.status !== 'cancelled'
          ? { kind: 'already_ended', turnId, status: hookEnd.status, journaled: false, ...(hookEnd.error ? { error: hookEnd.error } : {}) }
          : { kind: 'interrupted', turnId });
        try {
          await this.endJournalTurn(hookEnd?.status ?? 'cancelled', turnId, hookEnd?.error);
        } catch (cause) {
          throw Object.assign(new AppError('NATIVE_STOP_UNCONFIRMED', 'The stop was confirmed but its Journal end could not be saved', 409), { cause });
        }
        result = this.recordedEnd(turnId, pressed || !hookEnd);
        return Boolean(result);
      };
      if (!result) {
        const confirm = (timeoutMs: number) => waitFor(async () => {
          if (signal?.aborted) return true;
          try { return await probe() ? true : undefined; }
          catch (error) { return { error }; }
        }, { timeoutMs, intervalMs: 250, wake: this.createStopWake(terminalId, signal) });
        let confirmation = await confirm(STOP_CONFIRM_MS);
        // Let a still-valid passive observation mature. Its clock belongs to the turn, including
        // across repeated Stop requests within this runtime. Retain the normal timeout for a busy CLI.
        if (!confirmation && !signal?.aborted && remainingIdleMs !== undefined) confirmation = await confirm(remainingIdleMs + 250);
        if (confirmation && confirmation !== true) throw confirmation.error;
      }
      if (signal?.aborted) throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code stop timed out before confirmation', 409);
      if (!result) throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code did not confirm that the current turn stopped', 409);
      succeeded = true;
      return result;
    } finally {
      this.interrupting = false;
      if (!succeeded && withdrawn && !this.deps.terminalExited() && activeTurnOf(this.deps.state().mainTurn)?.promptId === withdrawn.target.turnId) {
        this.deps.restorePublishedTurn(withdrawn);
        this.deps.setStatus(this.deps.status());
      }
    }
  }

  private async pressMainStop(terminalId: string, expectedStop: NativeStopRequest, target: NativeTurnTarget | undefined, verify: () => void): Promise<boolean> {
    return this.sendStopKey(terminalId, STOP_KEY, true, async () => {
      await this.assertExpectedStop(expectedStop, terminalId, false, target);
      verify();
    });
  }

  private async sendStopKey(terminalId: string, key: string, allowMainDialog: boolean, verify: () => Promise<void>): Promise<boolean> {
    const terminalService = this.deps.host.terminal;
    const press = async (control?: TerminalInteractionControl) => {
      const info = await terminalService.get(terminalId).catch(() => undefined);
      const session = this.deps.host.getSession(this.deps.session().id);
      if (!info || info.state !== 'running' || info.kind !== 'native' || info.sessionId !== session.id
        || info.projectId !== session.projectId || session.terminalId !== terminalId || session.nativeSessionId !== this.deps.nativeSessionId) {
        throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The Claude Code terminal binding changed before stopping', 409);
      }
      const frame = await this.deps.surfaceReader.capture(info, { fresh: true }, control);
      const surface = frame ? this.deps.inspect(frame, info, {
        endorsed: dialog => allowMainDialog && (dialog.kind === 'permission' || dialog.kind === 'question'),
      }) : undefined;
      const decision = admit({ op: 'interrupt_key', surface, allowMainDialog });
      if (!decision.allow) {
        this.deps.logSurface('interrupt', decision, surface);
        throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code is not showing its main turn. Check its terminal.', 409);
      }
      await verify();
      const keyOpts = frame?.surfaceEpoch !== undefined ? { expectSurfaceEpoch: frame.surfaceEpoch } : undefined;
      try {
        if (control) {
          if (control.writeKeys) await (keyOpts ? control.writeKeys([key], keyOpts) : control.writeKeys([key]));
          else await (keyOpts ? control.keys([key], keyOpts) : control.keys([key]));
        } else {
          await (keyOpts ? terminalService.sendKeys(terminalId, [key], keyOpts) : terminalService.sendKeys(terminalId, [key]));
        }
      } catch (error) {
        if ((error as { code?: unknown } | undefined)?.code === 'SURFACE_EPOCH_MISMATCH') {
          throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code terminal surface changed before stopping. Check its terminal.', 409);
        }
        throw error;
      }
      return surface?.kind === 'composer' && (surface.draftKind === 'empty' || surface.draftKind === 'placeholder');
    };
    const empty = await this.deps.composer.interact(terminalId, control =>
      control.surfaceFrame || terminalService.surfaceFrame ? press(control) : Promise.resolve(undefined));
    return empty ?? await press();
  }

  /** Used only for an explicitly stopped/persistently ended turn, never to infer ordinary live turn state. */
  async stopIdleScreen(terminalId: string, evidence?: StopScreenEvidence): Promise<boolean> {
    if (!admit({ op: 'interrupt_idle', stage: 'preflight', interactionPending: this.deps.interactions.hasPending(),
      screenAttention: this.deps.screenAttention() }).allow) return false;
    const session = this.deps.host.getSession(this.deps.session().id);
    const terminal = await this.deps.host.terminal.get(terminalId).catch(() => undefined);
    if (!terminal || terminal.state !== 'running' || terminal.kind !== 'native' || terminal.sessionId !== session.id
      || terminal.projectId !== session.projectId || session.terminalId !== terminalId) return false;
    const frame = await this.deps.surfaceReader.capture(terminal).catch(() => undefined);
    return this.idleScreen(terminal, frame, evidence);
  }

  private idleScreen(terminal: TerminalInfo, frame: TerminalSurfaceFrame | undefined, evidence?: StopScreenEvidence): boolean {
    if (!frame) return false;
    const surface = this.deps.inspect(frame, terminal, { endorsed: () => true });
    // An empty box with an unrecognized tail still needs the longer convergence probe.
    const turnEnded = evidence === 'hook_end' || evidence === 'escape_before_output' && surface.draft;
    return admit({ op: 'interrupt_idle', stage: 'screen', surface, turnEnded }).allow;
  }

  private async verifyStoppedInput(terminalId: string, evidence?: StopScreenEvidence): Promise<void> {
    await this.deps.composer.interact(terminalId, async control => {
      const terminal = await this.deps.host.terminal.get(terminalId);
      const frame = await this.deps.surfaceReader.capture(terminal, { fresh: true }, control);
      if (this.idleScreen(terminal, frame, evidence)) return;
      throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code input could not be verified after stopping', 409);
    });
  }

  /**
   * Stops every background task of the conversation: agents with Ctrl-C (the CLI answers with
   * `agents_killed`), shells, monitors and workflows through its "Background" list, the only place
   * Claude Code 2.1.x stops those (Ctrl-C and its stop-all chord leave them running) — on a version
   * whose list was captured; on any other, those are left to the terminal. Each stop is proved by the
   * CLI's own report in the transcript; nothing here assumes one.
   */
  private async stopBackground(terminalId: string, expectedStop?: NativeStopRequest): Promise<void> {
    if (expectedStop) await this.assertExpectedStop(expectedStop, terminalId);
    const isAgent = (task: ClaudeSessionState['background'][number]) => task.kind === undefined || task.kind === 'agent';
    const shells = this.deps.state().background.some(task => !isAgent(task));
    const untested = shells ? await this.deps.untestedVersion() : undefined;
    if (shells && !untested) {
      await this.deps.composer.stopBackgroundTasks(terminalId, expectedStop);
      await this.deps.refreshTranscript();
    }
    // Pressing Ctrl-C with no agent left would ask the CLI to quit, so it is pressed only for one that is still there.
    if (this.deps.state().background.some(isAgent)) {
      await this.sendStopKey(terminalId, 'C-c', false, async () => {
        if (expectedStop) await this.assertExpectedStop(expectedStop, terminalId);
        if (!this.deps.state().background.some(isAgent)) {
          throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The Claude Code background agent already ended', 409);
        }
      });
    }
    // On an untested version only the agents are stopped from here; the shells and monitors are left to the terminal.
    const stopped = await this.deps.waitUntil(() => this.deps.terminalExited() || !this.deps.state().background.some(task => !untested || isAgent(task)), STOP_CONFIRM_MS);
    if (!stopped) throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code did not confirm that the background tasks stopped', 409);
    if (untested && !this.deps.terminalExited() && this.deps.state().background.length) {
      recordCompatSignal('claude', 'conservative-hold', untested);
      throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', `Claude Code ${untested} background shells and monitors have to be stopped in its terminal`, 409);
    }
  }

  /**
   * A request to stop a background task. Claude Code can only stop all of them at once, so every task
   * of the conversation goes `stopping`; each becomes `stopped` when the CLI reports it, and one the CLI
   * did not report goes back to running.
   */
  async stopActivity(activityId: string): Promise<NativeActivity> {
    await this.deps.refreshTerminalStatus(true);
    await this.deps.refreshTranscript();
    const known = this.deps.transcript.activities();
    const target = known.find(activity => activity.id === activityId);
    if (!target) throw new AppError('ACTIVITY_NOT_FOUND', 'This activity is not known to the conversation', 404);
    if (!target.stop) throw new AppError('ACTIVITY_NOT_STOPPABLE', 'This activity cannot be stopped from here', 409);
    if (!isLiveActivity(target)) throw new AppError('ACTIVITY_ENDED', 'This activity has already ended', 409);
    if (this.stopping) { await this.stopping.catch(() => undefined); return this.deps.transcript.activities().find(activity => activity.id === activityId) ?? target; }
    const terminalId = this.deps.terminalId();
    if (!terminalId || this.deps.terminalExited() || this.deps.state().process === 'exited') {
      throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code terminal could not be located to confirm the stop', 409);
    }
    const current = this.deps.host.getSession(this.deps.session().id);
    const terminal = await this.deps.host.terminal.get(terminalId).catch(() => undefined);
    if (!terminal || current.terminalId !== terminalId || terminal.kind !== 'native' || terminal.sessionId !== current.id
      || terminal.projectId !== current.projectId || terminal.state === 'exited') {
      throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'Claude Code terminal binding could not be verified', 409);
    }
    const doomed = known.filter(stoppable);
    const journaled = await this.journalStops(doomed.map(activity => activity.id));
    const task = (async () => { await this.stopBackground(terminalId); })();
    this.stopping = task;
    let failure: unknown;
    try { await task; }
    catch (error) { failure = error; }
    finally { if (this.stopping === task) this.stopping = undefined; }
    await this.deps.refreshTranscript();
    // Whatever the CLI did not report as stopped is still running.
    const kept: string[] = [];
    for (const activity of this.deps.transcript.activities()) {
      if (doomed.some(item => item.id === activity.id) && activity.status === 'stopping') {
        kept.push(activity.id);
      }
    }
    await journaled(kept);
    if (failure) throw failure;
    return this.deps.transcript.activities().find(activity => activity.id === activityId) ?? target;
  }

  /**
   * A stop as the journal's ledger of the conversation's activities records it (G10), which is where clients read them:
   * `stopping` now; each becomes `stopped` there once the transcript's report of it is read. Returns how to put back
   * to running the ones the CLI did not stop.
   */
  private async journalStops(ids: readonly string[]): Promise<(kept: readonly string[]) => Promise<void>> {
    const onLedger = <T>(task: (ledger: ActivityLedger) => T) => this.deps.host.transcript?.withSource(this.deps.session().id, (source, w) => source instanceof ClaudeTranscriptSource ? task((w.scratch ?? w).activities) : undefined).catch(() => undefined);
    const tokens = await onLedger(ledger => {
      const held = new Map<string, number>();
      for (const id of ids) {
        // One the journal has not read yet, or has seen end, has no `stopping` to show.
        try { const { token } = ledger.beginStop(id); if (token !== undefined) held.set(id, token); } catch { /* see above */ }
      }
      return held;
    });
    return async kept => {
      const undo = kept.filter(id => tokens?.has(id));
      if (undo.length) await onLedger(ledger => { for (const id of undo) ledger.stopFailed(id, tokens!.get(id)); });
    };
  }
}
