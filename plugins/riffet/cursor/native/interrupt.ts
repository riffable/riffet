import type { NativeStopRequest, NativeTurnTarget } from '@contracts';
import { AppError, type SurfaceTracker } from '@riffet/plugin-api/kit';
import type { AgentInterruptOutcome, AgentSessionView, AgentStopOptions, AgentTurnStatus } from '@riffet/plugin-api/experimental/agent';
import type { CursorPort } from '../host-port.js';
import { clearComposerInput, CURSOR_INTERACTION_WATCH_OPTIONS, leaveSubview } from './input-delivery.js';
import type { CursorLiveStep } from './live.js';
import { createCursorSurfaceWake, readCursorControl } from './screen.js';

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
  // A late poll extends the deadline, and the pane is read once more after it. A bare
  // `while (Date.now() < deadline)` drops the stop that landed while the loop was stalled.
  let deadline = Date.now() + CURSOR_INTERRUPT_TIMEOUT_MS;
  let stallUsed = 0;
  const pause = async (ms: number) => {
    const sleptFrom = Date.now();
    await new Promise<void>(resolve => setTimeout(resolve, ms));
    const late = Date.now() - sleptFrom - ms;
    if (late > 0 && stallUsed < CURSOR_INTERRUPT_TIMEOUT_MS) {
      const moved = Math.min(late, CURSOR_INTERRUPT_TIMEOUT_MS - stallUsed);
      stallUsed += moved;
      deadline += moved;
    }
  };
  let sentInterrupt = false, dismissed = false, idleSamples = 0, clearingPrompt = false;
  const confirmTurn = () => confirm(sentInterrupt || dismissed ? 'interrupted' : 'already_ended');
  let presses = 0, pressedAt = 0, feedbackSent = false;
  let idleOpenSince: number | undefined;
  const retryable = new Set(['TERMINAL_INTERACTION_BUSY', 'TERMINAL_INTERACTION_STALE', 'TERMINAL_DETACHED']);
  for (;;) {
    const initial = await port.terminals.get(id);
    if (initial.state === 'exited') return confirmTurn();
    if (Date.now() >= deadline) break;
    try {
      return await port.terminals.interact(id, async control => {
        const binding = await port.terminals.get(id);
        const read = () => readCursorControl(control, binding, tracker);
        const wake = createCursorSurfaceWake(port.terminals, id, CURSOR_INTERACTION_WATCH_OPTIONS);
        for (;;) {
          // The read after a sleep that crossed the deadline is the final probe: it can confirm
          // idle, and it does not press another key.
          const overdue = Date.now() >= deadline;
          const surface = await read();
          const parsed = surface?.state;
          if (parsed?.subview && !overdue) {
            await checkBeforeWrite();
            await leaveSubview(control, read, surface, wake);
            continue;
          }
          if (parsed?.phase === 'idle') {
            const controls = surface!.controls;
            if (controls.followUps) {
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
                if (options.clearPrompt) {
                  // Clearing mutates the CLI's draft. If the lease changes during that operation,
                  // leave it for a deliberate retry instead of risking new browser text.
                  clearingPrompt = true;
                  await checkBeforeWrite(true);
                  const empty = await clearComposerInput(control, read, surface!, () => checkBeforeWrite(true), wake);
                  if (retractingDraft) {
                    if (!empty) throw new AppError('CLI_INTERRUPT_TIMEOUT', 'Could not confirm that the draft was cleared; try again shortly', 409);
                    return confirm('input_retracted');
                  }
                }
                return turnOutcome!;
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
              await control.keys(['C-c']);
            } else if (surface?.feedback && parsed?.phase === 'attention') {
              // Esc on an approval opens the CLI's feedback box, and a second Esc backs out into
              // the approval again. Enter with nothing typed skips the command and frees the CLI.
              if (!feedbackSent) {
                await checkBeforeWrite();
                if (!sentInterrupt && !dismissed) rememberTurn(port.getSession(session.id));
                feedbackSent = true;
                dismissed = true;
                await control.keys(['Enter']);
              }
            } else if (surface && parsed?.phase === 'attention' && !dismissed
              && (surface.reading.keyboard === 'dialog' || surface.reading.reason === 'missing_composer')
              && await port.dialogs.current(session.id)) {
              await checkBeforeWrite();
              if (!sentInterrupt) rememberTurn(port.getSession(session.id));
              dismissed = true;
              await control.keys(['Escape']);
            }
          } else {
            idleSamples = 0;
            idleOpenSince = undefined;
          }
          if (overdue) throw new AppError('CLI_INTERRUPT_TIMEOUT', 'Could not confirm that the turn stopped; try again shortly', 409);
          await pause(150);
        }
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
      if (Date.now() + 80 >= deadline) break;
      await pause(80);
    }
  }
  const latest = await port.terminals.get(id).catch(() => undefined);
  if (latest?.id === id && latest.state === 'exited') return confirmTurn();
  throw new AppError('CLI_INTERRUPT_TIMEOUT', 'Could not confirm that the turn stopped; try again shortly', 409);
}
