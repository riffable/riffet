import type { NativeStopRequest, NativeTurnTarget } from '@contracts';
import {
  AppError, isAfterWriteReceipt, waitFor,
  type SurfaceTracker, type TerminalSurfaceFrame, type TerminalWriteReceipt,
} from '@riffet/plugin-api/kit';
import type { AgentInterruptOutcome, AgentSessionView, AgentStopOptions, AgentTurnStatus } from '@riffet/plugin-api/experimental/agent';
import type { CursorPort } from '../host-port.js';
import { clearComposerInput, CURSOR_INTERACTION_WATCH_OPTIONS, leaveSubview } from './input-delivery.js';
import type { CursorLiveStep } from './live.js';
import { createCursorSurfaceWake, readCursorControlSample } from './screen.js';
import { strictInputHandle } from './strict-input-handle.js';

/**
 * How long a stop may take to confirm. It covers the moment after a submit in which Ctrl+C cannot
 * act yet (a second or more until `ctrl+c to stop` shows), plus one repeated press.
 */
const CURSOR_INTERRUPT_TIMEOUT_MS = 15_000;
/**
 * How long `interrupt` waits on an already-idle pane when `hasOpenTurn` is still true (e.g. a
 * just-submitted turn whose spinner has not drawn yet) before treating a missing `stop` hook as idle.
 */
const CURSOR_INTERRUPT_OPEN_GRACE_MS = 2_000;
/** "Press Ctrl+C again to exit" stays up for about two seconds (2026.10.01); a press inside it quits. */
const CURSOR_EXIT_WINDOW_MS = 3_000;
const CURSOR_INTERRUPT_POLL_MS = 150;
const CURSOR_INTERRUPT_RETRY_BACKOFF_MS = 80;

export interface InterruptOptions extends AgentStopOptions {
  beforeWrite?: (allowEnded?: boolean) => void | Promise<void>;
}

/** What the stop protocol asks of the conversation's turn state while it watches the pane. */
export interface InterruptEvidence {
  /** Throws `NATIVE_STOP_TARGET_CHANGED` when `expectedStop` targets an earlier turn than the one now running. */
  refreshTurnIdentity(session: AgentSessionView, expectedStop?: NativeStopRequest): void;
  activeLiveTurn(session: AgentSessionView): CursorLiveStep | undefined;
  hasOpenTurn(session: AgentSessionView, live: CursorLiveStep | undefined): boolean;
  activeTurn(session: AgentSessionView): NativeTurnTarget | undefined;
  recordedOutcome(sessionId: string, target: NativeTurnTarget): AgentTurnStatus | undefined;
}

/**
 * Confirm a stop against the live pane; never send Ctrl+C to an idle CLI. Resolves once the pane is
 * idle (or the CLI exited), throws `CLI_INTERRUPT_TIMEOUT` when that could not be confirmed.
 *
 * A Ctrl+C is pressed only while the prompt bar says `ctrl+c to stop`. Right after a submit the
 * spinner is up but the hint is not, and a Ctrl+C then cancels nothing: it only arms "Press
 * Ctrl+C again to exit", during which a second one quits the CLI. So the stop waits for the hint,
 * and a press that did not take is repeated once, after the exit window has closed.
 */
export async function confirmInterrupt(port: CursorPort, evidence: InterruptEvidence, session: AgentSessionView, id: string, options: InterruptOptions, tracker?: SurfaceTracker): Promise<AgentInterruptOutcome> {
  const nativeSessionId = options.expectedStop?.nativeSessionId || session.nativeSessionId;
  let turnId = options.expectedStop?.turnId;
  let sawTurn = Boolean(turnId);
  const rememberTurn = (current: AgentSessionView, live = evidence.activeLiveTurn(current)) => {
    const active = evidence.activeTurn(current);
    sawTurn ||= Boolean(active || live);
    if (nativeSessionId && current.nativeSessionId === nativeSessionId) {
      turnId ??= active?.nativeSessionId === nativeSessionId ? active.turnId : live?.turn;
    }
  };
  rememberTurn(session);
  let outcome: AgentInterruptOutcome | undefined;
  const confirm = (kind: AgentInterruptOutcome['kind']) => {
    if (outcome) return outcome;
    const chat = nativeSessionId ? { nativeSessionId } : {};
    const turn = turnId ? { turnId } : {};
    const status = kind === 'already_ended' && nativeSessionId && turnId
      ? evidence.recordedOutcome(session.id, { nativeSessionId, turnId }) : undefined;
    outcome = kind === 'input_retracted' ? { kind, ...chat }
      : kind === 'interrupted' ? { kind, ...chat, ...turn }
      : { kind, ...chat, ...turn, ...(status && status !== 'interrupted' ? { status } : {}) };
    options.onConfirmed?.(outcome);
    return outcome;
  };
  const checkBeforeWrite = async (allowEnded?: boolean) => {
    if (options.expectedStop) evidence.refreshTurnIdentity(port.getSession(session.id), options.expectedStop);
    await options.beforeWrite?.(allowEnded);
  };
  const deadline = Date.now() + CURSOR_INTERRUPT_TIMEOUT_MS;
  let sentInterrupt = false, dismissed = false, idleSamples = 0, clearingPrompt = false;
  const confirmTurn = () => confirm(sentInterrupt || dismissed ? 'interrupted' : 'already_ended');
  let presses = 0, pressedAt = 0, feedbackSent = false;
  let idleOpenSince: number | undefined;
  let lastWriteReceipt: TerminalWriteReceipt | undefined;
  const retryable = new Set(['TERMINAL_INTERACTION_BUSY', 'TERMINAL_INTERACTION_STALE', 'TERMINAL_DETACHED', 'SURFACE_EPOCH_MISMATCH']);
  type ProbeResult = { readonly outcome: AgentInterruptOutcome } | { readonly error: unknown };

  for (;;) {
    const initial = await port.terminals.get(id);
    if (initial.state === 'exited') return confirmTurn();
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      return await port.terminals.interact(id, async raw => {
        const control = strictInputHandle(raw);
        const binding = await port.terminals.get(id);
        const readSample = () => readCursorControlSample(control, binding, tracker, undefined, port.terminals);
        const wake = createCursorSurfaceWake(port.terminals, id, CURSOR_INTERACTION_WATCH_OPTIONS);
        const sendKey = async (key: string, frame?: TerminalSurfaceFrame) => {
          const keyOpts = frame?.surfaceEpoch !== undefined ? { expectSurfaceEpoch: frame.surfaceEpoch } : undefined;
          if (control.writeKeys) {
            lastWriteReceipt = await (keyOpts ? control.writeKeys([key], keyOpts) : control.writeKeys([key]));
          } else {
            await (keyOpts ? control.keys([key], keyOpts) : control.keys([key]));
          }
        };

        const result = await waitFor<ProbeResult>(async () => {
          try {
            // The final probe after the deadline may confirm idle, and never presses another key.
            const overdue = Date.now() >= deadline;
            let sample = await readSample();
            if (sample?.frame.syncActive === true) return false;
            if (sample?.surface.state.subview && !overdue) {
              await checkBeforeWrite();
              sample = await leaveSubview(control, readSample, sample, wake);
              if (!sample || sample.surface.state.subview) return false;
            }
            const surface = sample?.surface;
            const parsed = surface?.state;
            if (parsed?.phase === 'idle') {
              const controls = surface!.controls;
              const postWriteSettled = !sample || isAfterWriteReceipt(sample.frame, lastWriteReceipt);
              if (controls.followUps || !postWriteSettled) {
                idleSamples = 0;
                idleOpenSince = undefined;
              } else {
                const current = port.getSession(session.id);
                if (options.expectedStop) evidence.refreshTurnIdentity(current, options.expectedStop);
                const live = evidence.activeLiveTurn(current);
                const openTurn = !sentInterrupt && !dismissed && evidence.hasOpenTurn(current, live);
                if (!sentInterrupt && !dismissed) rememberTurn(current, live);
                sawTurn ||= openTurn;
                if (openTurn) idleOpenSince ??= Date.now();
                else idleOpenSince = undefined;
                const waitingForOpenTurn = openTurn && (live || Date.now() - idleOpenSince! < CURSOR_INTERRUPT_OPEN_GRACE_MS);
                // After input, require two observations so an intermediate paint is not a stop receipt.
                if (!waitingForOpenTurn && ((!sentInterrupt && !dismissed) || ++idleSamples >= 2)) {
                  const retractingDraft = options.clearPrompt && !sawTurn && !sentInterrupt && !dismissed
                    && surface?.reading.draft === 'foreignDraft';
                  if (!outcome && options.expectedStop) await checkBeforeWrite(true);
                  const turnOutcome = retractingDraft ? undefined : confirmTurn();
                  if (options.clearPrompt && sample) {
                    // Clearing mutates the CLI's draft. If the lease changes during that operation,
                    // leave it for a deliberate retry instead of risking new browser text.
                    clearingPrompt = true;
                    await checkBeforeWrite(true);
                    const empty = await clearComposerInput(control, readSample, sample, () => checkBeforeWrite(true), wake);
                    if (retractingDraft) {
                      if (!empty) throw new AppError('CLI_INTERRUPT_TIMEOUT', 'Could not confirm that the draft was cleared; try again shortly', 409);
                      return { outcome: confirm('input_retracted') };
                    }
                  }
                  return { outcome: turnOutcome! };
                }
              }
            } else if (!overdue) {
              idleSamples = 0;
              idleOpenSince = undefined;
              const controls = parsed?.phase === 'busy' ? surface?.controls : undefined;
              sawTurn ||= Boolean(controls);
              if (controls?.stoppable && (presses === 0 || (presses < 2 && Date.now() - pressedAt >= CURSOR_EXIT_WINDOW_MS))) {
                // Count the press before awaiting the key: a stale post-write lease error must not
                // turn into an extra Ctrl+C that could land inside the exit window.
                await checkBeforeWrite();
                if (!sentInterrupt && !dismissed) rememberTurn(port.getSession(session.id));
                sentInterrupt = true;
                presses += 1;
                pressedAt = Date.now();
                await sendKey('C-c', sample?.frame);
              } else if (surface?.feedback && parsed?.phase === 'attention') {
                // Esc on an approval opens the CLI's feedback box, and a second Esc backs out into
                // the approval again. Enter with nothing typed skips the command and frees the CLI.
                if (!feedbackSent) {
                  await checkBeforeWrite();
                  if (!sentInterrupt && !dismissed) rememberTurn(port.getSession(session.id));
                  feedbackSent = true;
                  dismissed = true;
                  await sendKey('Enter', sample?.frame);
                }
              } else if (surface && parsed?.phase === 'attention' && !dismissed
                && (surface.reading.keyboard === 'dialog' || surface.reading.reason === 'missing_composer')
                && await port.dialogs.current(session.id)) {
                await checkBeforeWrite();
                if (!sentInterrupt) rememberTurn(port.getSession(session.id));
                dismissed = true;
                await sendKey('Escape', sample?.frame);
              }
            } else {
              idleSamples = 0;
              idleOpenSince = undefined;
            }
            return false;
          } catch (error) {
            return { error };
          }
        }, { timeoutMs: remaining, intervalMs: CURSOR_INTERRUPT_POLL_MS, wake });

        if (result && 'error' in result) throw result.error;
        if (result) return result.outcome;
        throw new AppError('CLI_INTERRUPT_TIMEOUT', 'Could not confirm that the turn stopped; try again shortly', 409);
      });
    } catch (error) {
      // A target guard refusal remains authoritative even if a replacement process exited.
      if (error instanceof AppError && error.code === 'NATIVE_STOP_TARGET_CHANGED') throw error;
      // A browser claim/release may change the control epoch during an observation. Retry only
      // before draft cleanup; a sent Ctrl+C is remembered and never repeated across leases.
      const latest = await port.terminals.get(id).catch(() => undefined);
      if (latest?.id === id && latest.state === 'exited') return confirmTurn();
      const code = error instanceof AppError ? error.code : '';
      if (clearingPrompt || !retryable.has(code)) throw error;
      idleSamples = 0;
      idleOpenSince = undefined;
      if (Date.now() + CURSOR_INTERRUPT_RETRY_BACKOFF_MS >= deadline) break;
      // Wake early if the surface changes or the terminal exits instead of sleeping blindly.
      const retryWake = createCursorSurfaceWake(port.terminals, id, CURSOR_INTERACTION_WATCH_OPTIONS);
      let wakeChanged = false;
      const exited = await waitFor(async () => {
        const current = await port.terminals.get(id).catch(() => undefined);
        if (current?.id === id && current.state === 'exited') return true;
        return wakeChanged ? 'wake' : false;
      }, {
        timeoutMs: CURSOR_INTERRUPT_RETRY_BACKOFF_MS,
        intervalMs: CURSOR_INTERRUPT_RETRY_BACKOFF_MS,
        wake: retryWake ? notify => retryWake(() => { wakeChanged = true; notify(); }) : undefined,
        maxStallAllowanceMs: 0,
      });
      if (exited === true) return confirmTurn();
    }
  }
  const latest = await port.terminals.get(id).catch(() => undefined);
  if (latest?.id === id && latest.state === 'exited') return confirmTurn();
  throw new AppError('CLI_INTERRUPT_TIMEOUT', 'Could not confirm that the turn stopped; try again shortly', 409);
}
