import { AppError } from '../../errors.js';
import {
  isAfterWriteReceipt, navigateSurface, readSurfaceNode, stageAndSubmitComposer,
  type SurfaceNavigationOptions, type SurfaceNavigationResult, type SurfaceReading,
  type TerminalSurfaceFrame, type TerminalWriteReceipt,
} from '@riffet/plugin-api/kit';
import type { NativeStopRequest, TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import { claudeStringFrame } from '../../adapters/cli/claude-code.js';
import type { TerminalInteractionControl } from '../../terminal/service.js';
import { waitFor } from '../shared/wait-for.js';
import type { NativeBackendHost, NativeBackendSendRequest } from '../types.js';
import { pause } from './launch.js';
import type { ClaudeSurfaceReader } from './surface.js';
import { CLAUDE_FORM_NAVIGATION_GRAPH, CLAUDE_FREE_TEXT_LABEL, CLAUDE_NAVIGATION_GRAPH, readClaudeQuestion, type ClaudeNavigationNode } from './surface-navigation.js';

const INTERACTION_RETRY_MS = 4_000;

/** Poll spacing while waiting for the paste to appear. */
const SUBMIT_POLL_MS = 60;
/** How many tasks one stop works through the CLI's "Background" list. */
const MAX_BACKGROUND_STOPS = 12;
/** Narrow bottom-window watch for composer/footer/dialog interactions (steady-state watch stays full-screen). */
const COMPOSER_WATCH_OPTIONS = {
  mode: 'sync_or_quiet', quietMs: 25, maxIntervalMs: 60, deltaOnly: true, watchRowsFromBottom: 18,
} as const;

export interface PendingSend {
  commandId: string;
  runId: string;
  /** What was typed into the CLI, which its prompt hook echoes back. */
  text: string;
  /** What its transcript shows for it: a skill-led rewrite is stored as the user's own text. */
  echo: string;
  /** The user sent a slash command, which the CLI answers in its own pane rather than as a turn. */
  command: boolean;
  promptId?: string;
  promptSeen: boolean;
  /** The write fence is committed: any prompt the CLI submits from here on may be this one. */
  fenced: boolean;
  /** When Enter was last about to be pressed for it: from here the CLI may start the prompt at any moment. */
  submittedAt?: number;
  /** A stop was asked for while the outcome of this send was unknown; if it starts a turn, that turn is stopped. */
  stopRequested?: boolean;
  /** The CLI queued it (a `queue-operation` enqueue): it holds the text, and a prompt row follows when it takes it. */
  queued?: boolean;
  interruptRequested?: boolean;
  received?: boolean;
}

async function writeControlPaste(
  control: Pick<TerminalInteractionControl, 'paste' | 'writePaste'>,
  text: string,
  frame?: TerminalSurfaceFrame,
): Promise<TerminalWriteReceipt | undefined> {
  const opts = frame?.modes?.bracketedPaste === true || frame?.surfaceEpoch !== undefined
    ? {
        ...(frame.modes?.bracketedPaste === true ? { requireBracketedPaste: true } : {}),
        ...(frame.surfaceEpoch !== undefined ? { expectSurfaceEpoch: frame.surfaceEpoch } : {}),
      }
    : undefined;
  if (control.writePaste) return opts ? control.writePaste(text, false, opts) : control.writePaste(text, false);
  await (opts ? control.paste(text, false, opts) : control.paste(text, false));
  return undefined;
}

export interface ScreenAnswer { text: string; choice: number }

type ClaudeWalkOptions = Omit<SurfaceNavigationOptions<ClaudeNavigationNode>, 'graph' | 'capture' | 'press' | 'version'>;
type ClaudeWalkResult = SurfaceNavigationResult<ClaudeNavigationNode>;

interface QuestionControl {
  screen(): Promise<string | undefined>;
  surfaceFrame?(): Promise<TerminalSurfaceFrame | undefined>;
  keys(keys: string[], options?: { expectSurfaceEpoch?: number }): Promise<void>;
  paste(text: string, submit: boolean, options?: { requireBracketedPaste?: boolean; expectSurfaceEpoch?: number }): Promise<void>;
  writeKeys?(keys: string[], options?: { expectSurfaceEpoch?: number }): Promise<TerminalWriteReceipt | undefined>;
  writePaste?(text: string, submit: boolean, options?: { requireBracketedPaste?: boolean; expectSurfaceEpoch?: number }): Promise<TerminalWriteReceipt | undefined>;
}


export function checkSendInterrupt(pending: PendingSend): void {
  if (!pending.interruptRequested) return;
  throw new AppError('NATIVE_SEND_UNCONFIRMED', 'Claude delivery confirmation was interrupted by a stop request', 409);
}

export class ComposerDriver {
  constructor(private readonly deps: {
    terminal: NativeBackendHost['terminal'];
    surfaceReader: ClaudeSurfaceReader;
    sessionId(): string;
    assertExpectedStop(stop: NativeStopRequest, terminalId: string, allowEnded?: boolean): Promise<void>;
    /** The version of this bound CLI process, supplied by the runtime. */
    cliVersion?(terminalId?: string): Promise<string | undefined>;
    /** Recheck the stop target before sending the key for the focused task. */
    fenceBackgroundStop?(terminal: TerminalInfo, label: string, expectedStop?: NativeStopRequest): Promise<void>;
  }) {}

  private surfaceWatch(terminalId: string | undefined): ((listener: (frame: TerminalSurfaceFrame) => void) => () => void) | undefined {
    if (!terminalId || !this.deps.terminal.watchSurface) return undefined;
    if (this.deps.terminal.supportsSurfaceWatch && !this.deps.terminal.supportsSurfaceWatch(terminalId)) return undefined;
    return listener => this.deps.surfaceReader.watch(terminalId, frame => listener(frame), COMPOSER_WATCH_OPTIONS);
  }

  private async walk(terminal: TerminalInfo, control: TerminalInteractionControl, options: ClaudeWalkOptions): Promise<ClaudeWalkResult> {
    return navigateSurface({
      watch: this.surfaceWatch(terminal.id),
      ...options,
      graph: CLAUDE_NAVIGATION_GRAPH,
      version: await this.deps.cliVersion?.(terminal.id),
      capture: () => this.deps.surfaceReader.capture(terminal, { fresh: true }, control),
      press: (key, keyOpts) => (keyOpts ? control.keys([key], keyOpts) : control.keys([key])),
      ...(control.writeKeys ? { writeKeys: control.writeKeys } : {}),
      ...(control.writePaste ? { writePaste: control.writePaste } : {}),
    });
  }

  /** Give the main composer the keyboard before a send. */
  async focusMainComposer(control: TerminalInteractionControl, terminal: TerminalInfo, frame: TerminalSurfaceFrame,
    checkWrite?: () => void): Promise<TerminalSurfaceFrame> {
    const result = await this.walk(terminal, control, {
      target: { node: 'main' },
      validate: (_state, current) => {
        checkWrite?.();
        if (current.terminalId !== frame.terminalId || current.paneId !== frame.paneId || current.epoch !== frame.epoch
          || current.streamId !== frame.streamId || current.frameId <= frame.frameId) throw new Error('Terminal binding changed');
      },
    });
    if (result.status === 'reached') return result.frame;
    throw new AppError('CLI_BUSY', 'Claude Code is showing a background agent and could not be switched back to the main agent. Check the terminal.', 409);
  }

  /**
   * Unwind an idle local TUI overlay stack (e.g. `/usage`, 2-level `/mcp`, `/help`, `Background`) back
   * to `main_composer` using bounded physical `Escape` steps. Driven solely by physical redraw evidence
   * and caller-supplied safety gates — never by menu-text regexes.
   */
  async unwindToMainComposer<S extends { kind: string }>(
    control: TerminalInteractionControl,
    terminal: TerminalInfo,
    initialFrame: TerminalSurfaceFrame,
    inspect: (frame: TerminalSurfaceFrame | undefined, terminal: TerminalInfo) => S,
    canContinue: (surface: S) => boolean,
    checkWrite: () => void,
  ): Promise<{ reached: true; frame: TerminalSurfaceFrame; steps: number } | { reached: false; frame?: TerminalSurfaceFrame; reason: 'no_effect' | 'hard_gate' | 'max_steps' | 'binding_changed' }> {
    const MAX_UNWIND_STEPS = 3;
    const UNWIND_STEP_TIMEOUT_MS = 650;
    const UNWIND_POLL_MS = 50;
    let current = initialFrame;
    for (let step = 1; step <= MAX_UNWIND_STEPS; step += 1) {
      checkWrite();
      const beforeText = current.grid.plainText();
      const receipt = control.writeKeys
        ? await control.writeKeys(['Escape'], { ...(current.surfaceEpoch !== undefined ? { expectSurfaceEpoch: current.surfaceEpoch } : {}) })
        : (await control.keys(['Escape']), undefined);
      const wake = this.deps.surfaceReader.createWake(terminal.id, COMPOSER_WATCH_OPTIONS);
      let latestFrame: TerminalSurfaceFrame | undefined;
      const next = await waitFor<TerminalSurfaceFrame | undefined>(async () => {
        const candidate = await this.deps.surfaceReader.capture(terminal, { fresh: true }, control).catch(() => undefined);
        if (!candidate) return undefined;
        if (candidate.terminalId !== initialFrame.terminalId || candidate.paneId !== initialFrame.paneId
          || candidate.epoch !== initialFrame.epoch || candidate.streamId !== initialFrame.streamId) {
          latestFrame = candidate;
          return candidate;
        }
        if (receipt && !isAfterWriteReceipt(candidate, receipt)) return undefined;
        if (candidate.syncActive === true) return undefined;
        latestFrame = candidate;
        if (candidate.grid.plainText() !== beforeText || inspect(candidate, terminal).kind === 'composer') return candidate;
        return undefined;
      }, { timeoutMs: UNWIND_STEP_TIMEOUT_MS, intervalMs: UNWIND_POLL_MS, wake, maxStallAllowanceMs: 0 });
      const settled = next ?? latestFrame ?? await this.deps.surfaceReader.capture(terminal, { fresh: true }, control).catch(() => undefined);
      if (!settled) return { reached: false, reason: 'no_effect' };
      if (settled.terminalId !== initialFrame.terminalId || settled.paneId !== initialFrame.paneId
        || settled.epoch !== initialFrame.epoch || settled.streamId !== initialFrame.streamId) {
        return { reached: false, frame: settled, reason: 'binding_changed' };
      }
      const nextSurface = inspect(settled, terminal);
      if (nextSurface.kind === 'composer') return { reached: true, frame: settled, steps: step };
      if (!canContinue(nextSurface)) return { reached: false, frame: settled, reason: 'hard_gate' };
      if (settled.grid.plainText() === beforeText) return { reached: false, frame: settled, reason: 'no_effect' };
      current = settled;
    }
    return { reached: false, frame: current, reason: 'max_steps' };
  }

  /** Claude draws pasted text asynchronously. Keep the write lease until Enter or a terminal outcome. */
  async submitPaste(control: TerminalInteractionControl, terminal: TerminalInfo, pending: PendingSend,
    initial: TerminalSurfaceFrame, options: {
      deadline: number;
      commitFence(): Promise<void>;
      onInputProgress?: NativeBackendSendRequest['onInputProgress'];
      current(): boolean;
      replaceInput: boolean;
      canReset(frame: TerminalSurfaceFrame, reading: SurfaceReading): boolean;
      canStart(frame: TerminalSurfaceFrame, reading: SurfaceReading): boolean;
      canEnter(frame: TerminalSurfaceFrame, reading: SurfaceReading): boolean;
    }) {
    let blocked = false;
    let first = true;
    let pasted = false;
    const abort = () => Boolean(blocked || pending.interruptRequested || pending.received || pending.promptSeen || !options.current());
    const result = await stageAndSubmitComposer({
      control,
      read: async () => {
        const frame = first ? initial : await this.deps.surfaceReader.capture(terminal, { fresh: true }, control);
        // Compare redraws under the same lease. Only a pasted ! command can enter the Bash composer.
        const { reading } = this.deps.surfaceReader.resolve(frame, terminal, !first, pasted && pending.text.startsWith('!'));
        first = false;
        if (!frame || frame.terminalId !== initial.terminalId || frame.paneId !== initial.paneId
          || frame.streamId !== initial.streamId || frame.epoch !== initial.epoch
          || !frame.syncActive && (reading.keyboard === 'dialog'
            || reading.keyboard === 'terminal_blocker' || reading.keyboard === 'subagent_composer' || reading.keyboard === 'footer')) {
          blocked = true;
        }
        return { frame, reading };
      },
      text: pending.text,
      canStart: options.canStart,
      wake: this.deps.surfaceReader.createWake(terminal.id, COMPOSER_WATCH_OPTIONS),
      commitFence: options.commitFence,
      abortCheck: abort,
      stageTimeoutMs: Math.max(0, options.deadline - performance.now()),
      now: () => performance.now(),
      stageIntervalMs: SUBMIT_POLL_MS,
      submit: { mode: 'single' },
      exclusive: {
        deadline: options.deadline,
        // Ctrl+C can kill background agents. Double Escape clears a nonempty prompt.
        reset: { authorized: options.replaceInput, keys: ['Escape', 'Escape'], canReset: options.canReset },
        onPaste: () => {
          pasted = true;
          options.onInputProgress?.('pasted');
        },
        beforeEnter: (frame, reading) => {
          if (abort() || !options.canEnter(frame, reading)) return false;
          options.onInputProgress?.('submitting');
          pending.submittedAt = Date.now();
          return true;
        },
      },
    });
    if (result.status === 'unconfirmed' && result.enterCount === 0) {
      // Enter was refused before enqueue. A later manual submit must not inherit a pending stop.
      delete pending.submittedAt;
      delete pending.stopRequested;
    }
    return result;
  }

  /** Stop each uniquely focused running task and leave the empty Background panel. */
  async stopBackgroundTasks(terminalId: string, expectedStop?: NativeStopRequest): Promise<void> {
    const refuse = (message: string) => new AppError('NATIVE_INTERRUPT_UNCONFIRMED', message, 409);
    const fence = this.deps.fenceBackgroundStop;
    if (!fence) throw refuse('Claude Code background tasks have to be stopped in its terminal');
    await this.interact(terminalId, async control => {
      const terminal = await this.deps.terminal.get(terminalId);
      const initial = await this.deps.surfaceReader.capture(terminal, { fresh: true }, control);
      const start = initial && readSurfaceNode(CLAUDE_NAVIGATION_GRAPH, initial);
      if (!initial || !start || (start.node !== 'main' && start.node !== 'tasks-entry')) {
        throw refuse('Claude Code must show its main input box and background tasks entry before stopping background tasks');
      }
      const validate = async () => { if (expectedStop) await this.deps.assertExpectedStop(expectedStop, terminalId); };
      const checked = async (options: ClaudeWalkOptions) => {
        const result = await this.walk(terminal, control, { ...options, validate });
        if (result.status === 'reached') return result.state;
        if (result.status === 'stopped' && result.reason === 'validation_failed' && result.error instanceof AppError
          && !result.error.code.startsWith('TERMINAL_')) throw result.error;
        throw refuse(result.status === 'unconfirmed' ? 'Claude Code did not confirm that the background task stopped. Check the terminal.'
          : 'Claude Code background tasks have to be stopped in its terminal');
      };
      let view = await checked({ target: { node: 'background-list' }, rollback: true });
      for (let stopped = 0; view.node === 'background-list' && stopped < MAX_BACKGROUND_STOPS; stopped++) {
        const label = view.focus;
        if (!label) throw refuse('Claude Code did not show a focused running background task. Check the terminal.');
        view = await checked({ target: { node: 'background-list', focus: label }, commit: 'stop-focused-task',
          beforeCommit: async () => { await fence(terminal, label, expectedStop); } });
        // On 2.1.332 the list can show a new marker after a stop while its stop key still acts on the old row.
        if (view.node === 'background-list' && stopped + 1 < MAX_BACKGROUND_STOPS) {
          await checked({ target: { node: 'main' } });
          view = await checked({ target: { node: 'background-list' } });
        }
      }
      if (view.node !== 'background-empty') throw refuse('Claude Code did not confirm that all background tasks stopped. Check the terminal.');
      await checked({ target: { node: 'main' } });
    });
  }

  /** A terminal transaction that waits out another operation's turn at the terminal, as a stop must not give up on one. */
  async interact<T>(terminalId: string, task: (control: TerminalInteractionControl) => Promise<T>): Promise<T> {
    const deadline = Date.now() + INTERACTION_RETRY_MS;
    for (;;) {
      try { return await this.deps.terminal.withInteraction(terminalId, task); }
      catch (error) {
        const retryable = error instanceof AppError && ['TERMINAL_INTERACTION_BUSY', 'TERMINAL_INTERACTION_STALE', 'TERMINAL_CONTROL_STALE', 'TERMINAL_DETACHED'].includes(error.code);
        if (!retryable || Date.now() >= deadline) throw error;
        await pause(80);
      }
    }
  }

  /** Move a form's focus to its Continue row via closed-loop frame navigation before confirming. */
  async focusConfirmRow(
    control: TerminalInteractionControl,
    terminal: TerminalInfo,
    stillCurrent: (frame: string) => boolean,
    maxSteps = 12,
  ): Promise<TerminalSurfaceFrame> {
    const capture = async () => {
      const frame = await this.deps.surfaceReader.capture(terminal, { fresh: true }, control);
      if (!frame) return undefined;
      const { reading } = this.deps.surfaceReader.resolve(frame, terminal);
      if (frame.paneInMode || frame.paneDead || frame.truncated || frame.grid.truncated
        || reading.reason === 'alt_screen' || reading.reason === 'stale_frame' || reading.reason === 'geometry_unknown') return undefined;
      return frame;
    };
    const result = await navigateSurface({
      graph: CLAUDE_FORM_NAVIGATION_GRAPH,
      version: await this.deps.cliVersion?.(terminal.id),
      target: { node: 'confirm-focused' },
      capture,
      press: (key, keyOpts) => (keyOpts ? control.keys([key], keyOpts) : control.keys([key])),
      ...(control.writeKeys ? { writeKeys: control.writeKeys } : {}),
      ...(control.writePaste ? { writePaste: control.writePaste } : {}),
      watch: this.surfaceWatch(terminal.id),
      maxSteps,
      validate: (_state, frame) => {
        if (!stillCurrent(frame.grid.plainText())) {
          throw new AppError('NATIVE_INTERACTION_STALE', 'The Claude Code form changed while moving to Continue.', 409);
        }
      },
    });
    if (result.status === 'reached') return result.frame;
    if (result.status === 'stopped' && result.reason === 'validation_failed' && result.error instanceof AppError) throw result.error;
    throw new AppError('NATIVE_INTERACTION_STALE', 'Claude Code’s Continue row could not be focused.', 409);
  }

  /** Move to the answer label, recheck the dialog and send Enter once. */
  async answerScreenQuestion(control: QuestionControl, { text, choice }: ScreenAnswer, stillCurrent: (frame: string) => boolean): Promise<string | undefined> {
    const stale = 'Claude Code’s question is no longer on screen. Nothing was submitted; sync the state.';
    const needTerminal = 'Claude Code’s answer could not be sent from this view. Open the terminal to answer.';
    let frameId = 0;
    const capture = async () => {
      if (control.surfaceFrame) return control.surfaceFrame();
      const raw = await control.screen();
      return raw === undefined ? undefined : claudeStringFrame(raw, { frameId: ++frameId });
    };
    const initial = await capture();
    if (!initial || !stillCurrent(initial.grid.plainText())) return stale;
    const question = readClaudeQuestion(initial);
    if (!question) return stale;
    const label = text ? CLAUDE_FREE_TEXT_LABEL : question.question.options[choice]?.label;
    if (label === undefined) return needTerminal;
    const terminalId = initial.terminalId || undefined;
    const watch = this.surfaceWatch(terminalId);
    const wake = terminalId
      ? this.deps.surfaceReader.createWake(terminalId, { ...COMPOSER_WATCH_OPTIONS, maxIntervalMs: 40 })
      : undefined;
    const verifyQuestion = (frame: TerminalSurfaceFrame) => {
      const current = readClaudeQuestion(frame);
      return current && current.identity === question.identity && stillCurrent(frame.grid.plainText()) ? current : undefined;
    };
    const result = await navigateSurface({
      graph: CLAUDE_NAVIGATION_GRAPH,
      version: await this.deps.cliVersion?.(terminalId),
      target: { node: 'question', focus: label },
      commit: 'submit-answer',
      capture,
      press: (key, keyOpts) => (keyOpts ? control.keys([key], keyOpts) : control.keys([key])),
      ...(control.writeKeys ? { writeKeys: control.writeKeys } : {}),
      ...(control.writePaste ? { writePaste: control.writePaste } : {}),
      watch,
      validate: (_state, frame) => {
        if (!verifyQuestion(frame)) throw new Error(stale);
      },
      beforeCommit: async (_state, frame) => {
        // respondScreenDialog already persisted the request receipt before entering this method.
        if (!text) return;
        const current = verifyQuestion(frame);
        if (!current || current.focus !== label) throw new Error(stale);
        if (current.question.typed !== text) {
          if (current.question.typed !== undefined) throw new Error(needTerminal);
          const pasteReceipt = await writeControlPaste(control, text, frame);
          const shown = await waitFor(async () => {
            const next = await capture();
            if (!next || !isAfterWriteReceipt(next, pasteReceipt) || next.syncActive === true) return false;
            const value = verifyQuestion(next);
            return value?.focus === label && value.question.typed === text;
          }, { timeoutMs: 1800, intervalMs: 40, wake, maxStallAllowanceMs: 0 });
          if (!shown) throw new Error('Claude Code did not show the typed answer. Open the terminal to answer.');
        }
      },
      verifyCommit: (_state, frame) => {
        const current = verifyQuestion(frame);
        if (!current || text && current.question.typed !== text) throw new Error(stale);
        return true;
      },
    });
    if (result.status === 'reached') return undefined;
    if (result.status === 'unconfirmed') return 'Claude Code did not confirm the answer. Sync the state or open the terminal.';
    if (result.status === 'stopped' && result.reason === 'validation_failed' && result.error instanceof Error) return result.error.message;
    return needTerminal;
  }
}
