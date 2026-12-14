import { KeyedTurnTrackers, wallClock, type AwakeClock } from '@riffet/plugin-api/kit';
import type { AgentSessionView } from '@riffet/plugin-api/experimental/agent';
import type { CursorPort } from '../host-port.js';
import { cursorLiveChain, cursorLiveOpen, cursorLiveRun, cursorLiveTurnIs, type CursorLive, type CursorLiveStep } from './live.js';
import type { Transcript } from './transcript.js';
import type { NativeTurnObserver } from './turn-observer.js';
import { restoredDraftMatches } from './input-delivery.js';
import type { CursorSurface } from './screen.js';
import type { Watch } from './watch.js';

/** The phase of each watched conversation goes through its tracker; the pane and transcript are its evidence. */
export const cursorTurns = new KeyedTurnTrackers<object>();

/**
 * How long an answered store and an idle pane must both stay quiet before the turn counts as over.
 * Matches the window in which a late store write still belongs to the turn the pane last showed.
 */
const ANSWERED_SETTLE_MS = 3_000;

/** An idle pane with a painted footer, as one status pass read it. */
export interface IdlePane { terminalId: string; epoch: number; error?: string; outcomeKnown: boolean; restoredInput?: Watch['submittedInput']; brokenStep?: CursorLiveStep; paneError?: string }

/** The id the store files a live step's turn under: the re-sent request once the store holds the prompt under it (T7). */
export function liveStoreTurn(step: CursorLiveStep, chat: { turnId(): string | undefined } | undefined): string {
  const chain = cursorLiveChain(step);
  return chain && chat?.turnId() === chain[1] ? chain[1] : step.turn;
}

/**
 * Whether a conversation's turn is still open, from the live tap, the hook bridge and the followed store,
 * and when an answered turn counts as settled. Owns the live steps a confirmed stop abandoned.
 */
export class CursorTurnEvidence {
  /**
   * Live-step id left behind by a verified stop or pane failure. The stream may still be
   * unsealed. A later step belongs to the next turn.
   */
  private readonly stoppedLiveSteps = new Map<string, string>();

  constructor(private readonly deps: {
    port: CursorPort;
    live?: CursorLive;
    clock?: AwakeClock;
    observer(): NativeTurnObserver | undefined;
    /** The chat store the conversation's watch currently follows. */
    watchedChat(sessionId: string): Transcript | undefined;
  }) {}

  stoppedStep(sessionId: string): string | undefined { return this.stoppedLiveSteps.get(sessionId); }

  noteStopped(sessionId: string, step: string): void { this.stoppedLiveSteps.set(sessionId, step); }

  forget(sessionId: string): void { this.stoppedLiveSteps.delete(sessionId); }

  clear(): void { this.stoppedLiveSteps.clear(); }

  /** A checkpoint seals a step while the same protocol stream can still be running. */
  activeLiveTurn(session: AgentSessionView, step = session.nativeSessionId ? this.deps.live?.read(session.nativeSessionId) : undefined): CursorLiveStep | undefined {
    if (!step) return undefined;
    if (step.turnEnds) return this.openUnstopped(session.id, step) ? step : undefined;
    return !step.sealed && this.stoppedLiveSteps.get(session.id) !== step.step ? step : undefined;
  }

  /** Tool results can be the last store rows of a failed turn even after its provider outcome was recorded. */
  storeAwaitsReply(session: AgentSessionView, chat: Transcript | undefined): boolean {
    if (!chat || chat.status !== 'ok' || chat.chatId !== session.nativeSessionId || !chat.awaitingReply()) return false;
    const turnId = chat.turnId();
    // A turn the CLI started itself can end on a tool call; only its stream says it is over.
    if (!turnId) return this.protocolTurn(chat, this.deps.live?.read(chat.chatId))?.ended === undefined;
    if (this.deps.observer()?.recordedOutcome?.(session.id, { nativeSessionId: chat.chatId, turnId })) return false;
    // The hook bridge loses its in-memory outcomes on restart, and a gateway may never send the stop hook. Only the
    // projection of a named provider end or a stop confirmed on the pane counts here; a delivery failure or an
    // unknown outcome leaves the turn unresolved. A turn stopped mid-tool leaves the store on that tool's result,
    // and so does one whose CLI died (`runtime_exit`, delivery observed): a --resume relaunch does not continue it, and
    // a continuation that does would reopen the Run (T7), which takes it out of this list.
    const owner = this.deps.port.runsOfTurn(session.id, chat.chatId, turnId).find(run => run.intent !== 'steer');
    return !(owner?.state === 'failed' && owner.stage === 'provider_failed'
      || owner?.state === 'interrupted' && (owner.stage === 'provider_cancelled' || owner.stage === 'interrupted' || owner.stage === 'runtime_exit')
      || owner?.state === 'completed' && owner.stage === 'completed');
  }

  /** Whether the hook bridge, live tap, or followed store currently shows an unfinished turn. */
  hasOpenTurn(session: AgentSessionView, live: CursorLiveStep | undefined): boolean {
    return Boolean(live || this.deps.observer()?.activeTurn(session)) || this.storeAwaitsReply(session, this.deps.watchedChat(session.id));
  }

  /**
   * The protocol stream of the turn the store has reached. The store files a turn under its request id, except one
   * the CLI started itself (a background task's notification): that turn's stream is the one no prompt in the store names.
   */
  protocolTurn(chat: Transcript | undefined, step: CursorLiveStep | undefined): CursorLiveStep | undefined {
    if (!step?.turnEnds || !chat || chat.status !== 'ok') return undefined;
    const turnId = chat.turnId();
    if (turnId) return cursorLiveTurnIs(step, turnId) ? step : undefined;
    return [step.turn, step.request].every(id => !id || chat.turnState(id) === 'open') ? step : undefined;
  }

  /** An open stream, unless it is the run a confirmed stop left behind: it may still be closing on the server. */
  openUnstopped(sessionId: string, step: CursorLiveStep | undefined): boolean {
    if (!step || !cursorLiveOpen(step)) return false;
    const stopped = this.stoppedLiveSteps.get(sessionId);
    return !stopped || cursorLiveRun(stopped) !== cursorLiveRun(step.step);
  }

  /** A request that produced no output and returned its leased input is a failed provider turn. */
  restoredBeforeOutput(watch: Watch, session: AgentSessionView, terminal: { id: string; epoch: number; ownerId?: string },
    surface: CursorSurface | undefined, step: CursorLiveStep | undefined): boolean {
    const input = watch.submittedInput;
    if (!input || !surface || !step?.turnEnds || step.broken === undefined || step.ended !== undefined
      || step.parts.length || step.firstDeltaAt !== undefined || !step.step.endsWith(':0')
      || input.terminalId !== terminal.id || input.epoch !== terminal.epoch || terminal.ownerId || session.terminalHold
      || session.state === 'cancelling' || input.nativeSessionId !== session.nativeSessionId || step.prompt !== input.text
      || !restoredDraftMatches(surface, input.text, true)) return false;
    const turnId = liveStoreTurn(step, watch.chat);
    const active = this.deps.observer()?.activeTurn(session);
    if (!turnId || !cursorLiveTurnIs(step, turnId) || active && !cursorLiveTurnIs(step, active.turnId)) return false;
    const owner = this.deps.port.runsOfTurn(session.id, input.nativeSessionId, turnId).find(run => run.id === input.runId && !run.intent);
    return !!owner && owner.delivery === 'observed' && owner.state === 'running'
      && (watch.chat?.turnId() !== turnId || !watch.chat.answered());
  }

  observeSettledTurn(watch: Watch, session: AgentSessionView, idlePane: IdlePane | undefined, activeTurnId: string | undefined): void {
    const answered = this.deps.observer()?.answered;
    if (!answered) return;
    const chat = watch.chat;
    const rootId = chat?.rootId;
    const turnId = chat?.turnId();
    // Layer 1 (docs/TURN-LIFECYCLE.md §4.6): the stream of the turn the store has reached says whether it is over.
    const live = session.nativeSessionId ? this.deps.live?.read(session.nativeSessionId) : undefined;
    const protocol = this.protocolTurn(chat, live);
    if (idlePane?.restoredInput && idlePane.brokenStep && idlePane.error && chat && rootId && turnId) {
      const input = idlePane.restoredInput;
      const broken = idlePane.brokenStep;
      const failedTurnId = liveStoreTurn(broken, chat);
      answered(session, { nativeSessionId: input.nativeSessionId, rootId, turnId: failedTurnId, error: idlePane.error }, () => {
        const current = this.deps.live?.read(input.nativeSessionId);
        const terminal = this.deps.port.findTerminal(input.terminalId);
        const currentSession = this.deps.port.getSession(session.id);
        const active = this.deps.observer()?.activeTurn(currentSession);
        return !currentSession.terminalHold && currentSession.state !== 'cancelling' && !watch.closed && watch.submittedInput === input && watch.chat === chat && chat.rootId === rootId
          && chat.turnId() === turnId && (turnId !== failedTurnId || !chat.answered()) && current?.step === broken.step && current.broken === broken.broken
          && current.ended === undefined && current.firstDeltaAt === undefined && current.prompt === input.text && !current.parts.length && (!active || cursorLiveTurnIs(current, active.turnId))
          && terminal?.epoch === input.epoch && !terminal.ownerId
          && this.stillBound(session.id, input.nativeSessionId, input.terminalId, input.epoch, true);
      });
      return;
    }
    if (protocol?.ended !== undefined && !idlePane?.error) {
      watch.idleTurn = undefined;
      this.settleEndedTurn(watch, session, protocol, activeTurnId);
      return;
    }
    // Still streaming: an idle pane or an answered-looking store between steps says nothing. A CLI error shown for
    // it, or a broken stream (layer 2), leaves the decision to what the pane and the store show.
    if (protocol && this.openUnstopped(session.id, protocol) && !idlePane?.error) {
      watch.idleTurn = undefined;
      return;
    }
    if (!idlePane || !chat || chat.status !== 'ok' || !rootId || !chat.events.length || chat.chatId !== session.nativeSessionId
      || (session.state === 'cancelling' && !idlePane.error) || (turnId && activeTurnId && turnId !== activeTurnId)) {
      watch.idleTurn = undefined;
      return;
    }
    const { terminalId, epoch, error, outcomeKnown } = idlePane;
    const canSettle = () => Boolean(error || outcomeKnown || chat.answered());
    if (!canSettle()) {
      watch.idleTurn = undefined;
      return;
    }
    const nativeSessionId = chat.chatId;
    const idle = watch.idleTurn;
    if (!idle || idle.nativeSessionId !== nativeSessionId || idle.terminalId !== terminalId || idle.rootId !== rootId
      || idle.activeTurnId !== activeTurnId || idle.error !== error) {
      watch.idleTurn = { nativeSessionId, terminalId, rootId, activeTurnId, error, since: Date.now() };
      return;
    }
    if ((this.deps.clock ?? wallClock).elapsedSince(Math.max(idle.since, watch.paneBusyAt, chat.lastActivityAt)) < ANSWERED_SETTLE_MS) return;
    const { paneBusyAt } = watch;
    const { lastActivityAt } = chat;
    answered(session, { nativeSessionId, rootId, turnId, error }, () => {
      if (watch.closed || watch.idleTurn !== idle || watch.chat !== chat || chat.status !== 'ok'
        || chat.rootId !== rootId || chat.turnId() !== turnId || paneBusyAt !== watch.paneBusyAt
        || lastActivityAt !== chat.lastActivityAt || !canSettle()) return false;
      return this.stillBound(session.id, nativeSessionId, terminalId, epoch, Boolean(error));
    });
  }

  /**
   * The server ended the turn the store has reached (`ended`, field 14). Settles it as soon as the store holds its
   * answer, without waiting for the pane: the pane can show a prompt mid-turn or a spinner after it. A turn that ends
   * on a tool call (a notification turn's acknowledgement), or that the CLI started itself and the store files under
   * no request id, settles once the store has stayed quiet a moment past the end, so its last step has landed.
   */
  private settleEndedTurn(watch: Watch, session: AgentSessionView, protocol: CursorLiveStep, activeTurnId: string | undefined): void {
    const answered = this.deps.observer()?.answered;
    const chat = watch.chat;
    const ended = protocol.ended!;
    const rootId = chat?.rootId, turnId = chat?.turnId(), nativeSessionId = session.nativeSessionId, terminalId = session.terminalId;
    if (!answered || !chat || !rootId || !chat.events.length || chat.chatId !== nativeSessionId
      || !terminalId || session.state === 'cancelling' || !chat.caughtUp()) return;
    // The hook bridge's turn is the store's, or for an unnamed turn, the stream's.
    if (activeTurnId && (turnId ? turnId !== activeTurnId : !cursorLiveTurnIs(protocol, activeTurnId))) return;
    if ((!turnId || !chat.answered())
      && (this.deps.clock ?? wallClock).elapsedSince(Math.max(ended, chat.lastActivityAt)) < ANSWERED_SETTLE_MS) return;
    answered(session, { nativeSessionId, rootId, turnId }, () => {
      if (watch.closed || watch.chat !== chat || chat.status !== 'ok' || chat.rootId !== rootId || chat.turnId() !== turnId
        || this.deps.live?.read(nativeSessionId)?.ended !== ended) return false;
      return this.stillBound(session.id, nativeSessionId, terminalId);
    });
  }

  /** The conversation still follows this chat in this live terminal. */
  private stillBound(sessionId: string, nativeSessionId: string, terminalId: string, epoch?: number, failed = false): boolean {
    const current = this.deps.port.getSession(sessionId);
    const terminal = this.deps.port.findTerminal(terminalId);
    return !current.archivedAt && (failed || current.state !== 'cancelling')
      && current.nativeSessionId === nativeSessionId && current.terminalId === terminalId
      && terminal !== undefined && terminal.state !== 'exited' && (epoch === undefined || terminal.epoch === epoch);
  }
}
