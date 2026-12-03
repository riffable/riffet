import { KeyedTurnTrackers, wallClock, type AwakeClock } from '@riffet/plugin-api/kit';
import type { AgentSessionView } from '@riffet/plugin-api/experimental/agent';
import type { CursorPort } from '../host-port.js';
import { cursorLiveChain, cursorLiveOpen, cursorLiveRun, cursorLiveTurnIs, type CursorLive, type CursorLiveStep } from './live.js';
import type { Transcript } from './transcript.js';
import type { NativeTurnObserver } from './turn-observer.js';
import type { Watch } from './watch.js';

/** The phase of each watched conversation goes through its tracker; the pane and transcript are its evidence. */
export const cursorTurns = new KeyedTurnTrackers<object>();

/**
 * How long an answered store and an idle pane must both stay quiet before the turn counts as over.
 * Matches the window in which a late store write still belongs to the turn the pane last showed.
 */
const ANSWERED_SETTLE_MS = 3_000;

/** An idle pane with a painted footer, as one status pass read it. */
export interface IdlePane { terminalId: string; error?: string; outcomeKnown: boolean }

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
   * Live-step id abandoned by a confirmed stop. An idle pane must not treat that unsealed stream as
   * still working; a later step id is a new turn and is not ignored.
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
  activeLiveTurn(session: AgentSessionView): CursorLiveStep | undefined {
    const step = session.nativeSessionId ? this.deps.live?.read(session.nativeSessionId) : undefined;
    if (!step) return undefined;
    if (step.turnEnds) return this.openUnstopped(session.id, step) ? step : undefined;
    return !step.sealed && this.stoppedLiveSteps.get(session.id) !== step.step ? step : undefined;
  }

  /** Tool results can be the last store rows of a failed turn even after its provider outcome was recorded. */
  storeAwaitsReply(session: AgentSessionView, chat: Transcript | undefined): boolean {
    if (!chat || chat.status !== 'ok' || chat.chatId !== session.nativeSessionId || !chat.awaitingReply()) return false;
    const turnId = chat.turnId();
    if (!turnId) return true;
    if (this.deps.observer()?.recordedOutcome?.(session.id, { nativeSessionId: chat.chatId, turnId })) return false;
    // The hook bridge loses its in-memory outcomes on restart. Only the projection of a named
    // provider end counts here; a delivery failure or an unknown outcome leaves the turn unresolved.
    const owner = this.deps.port.runsOfTurn(session.id, chat.chatId, turnId).find(run => run.intent !== 'steer');
    return !(owner?.state === 'failed' && owner.stage === 'provider_failed'
      || owner?.state === 'interrupted' && owner.stage === 'provider_cancelled'
      || owner?.state === 'completed' && owner.stage === 'completed');
  }

  /** Whether the hook bridge, live tap, or followed store currently shows an unfinished turn. */
  hasOpenTurn(session: AgentSessionView, live: CursorLiveStep | undefined): boolean {
    return Boolean(live || this.deps.observer()?.activeTurn(session)) || this.storeAwaitsReply(session, this.deps.watchedChat(session.id));
  }

  /** An open stream, unless it is the run a confirmed stop left behind: it may still be closing on the server. */
  openUnstopped(sessionId: string, step: CursorLiveStep | undefined): boolean {
    if (!step || !cursorLiveOpen(step)) return false;
    const stopped = this.stoppedLiveSteps.get(sessionId);
    return !stopped || cursorLiveRun(stopped) !== cursorLiveRun(step.step);
  }

  observeSettledTurn(watch: Watch, session: AgentSessionView, idlePane: IdlePane | undefined, activeTurnId: string | undefined): void {
    const answered = this.deps.observer()?.answered;
    if (!answered) return;
    const chat = watch.chat;
    const rootId = chat?.rootId;
    const turnId = chat?.turnId();
    // Layer 1 (docs/TURN-LIFECYCLE.md §4.6): the stream of the turn the store names says whether it is over.
    const live = session.nativeSessionId ? this.deps.live?.read(session.nativeSessionId) : undefined;
    const protocol = live?.turnEnds && cursorLiveTurnIs(live, turnId) ? live : undefined;
    if (protocol?.ended !== undefined) {
      watch.idleTurn = undefined;
      this.settleEndedTurn(watch, session, protocol.ended, activeTurnId);
      return;
    }
    // Still streaming: an idle pane or an answered-looking store between steps says nothing. A CLI error shown for
    // it, or a broken stream (layer 2), leaves the decision to what the pane and the store show.
    if (protocol && this.openUnstopped(session.id, protocol) && !idlePane?.error) {
      watch.idleTurn = undefined;
      return;
    }
    if (!idlePane || !chat || chat.status !== 'ok' || !rootId || !chat.events.length || chat.chatId !== session.nativeSessionId
      || session.state === 'cancelling' || (turnId && activeTurnId && turnId !== activeTurnId)) {
      watch.idleTurn = undefined;
      return;
    }
    const { terminalId, error, outcomeKnown } = idlePane;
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
      return this.stillBound(session.id, nativeSessionId, terminalId);
    });
  }

  /**
   * The server ended the turn the store names (`ended`, field 14). Settles it as soon as the store holds its answer,
   * without waiting for the pane: the pane can show a prompt mid-turn or a spinner after it.
   */
  private settleEndedTurn(watch: Watch, session: AgentSessionView, ended: number, activeTurnId: string | undefined): void {
    const answered = this.deps.observer()?.answered;
    const chat = watch.chat;
    const rootId = chat?.rootId, turnId = chat?.turnId(), nativeSessionId = session.nativeSessionId, terminalId = session.terminalId;
    if (!answered || !chat || chat.status !== 'ok' || !rootId || !turnId || !chat.events.length || chat.chatId !== nativeSessionId
      || !terminalId || session.state === 'cancelling' || (activeTurnId && turnId !== activeTurnId) || !chat.answered()) return;
    answered(session, { nativeSessionId, rootId, turnId }, () => {
      if (watch.closed || watch.chat !== chat || chat.status !== 'ok' || chat.rootId !== rootId || chat.turnId() !== turnId
        || this.deps.live?.read(nativeSessionId)?.ended !== ended) return false;
      return this.stillBound(session.id, nativeSessionId, terminalId);
    });
  }

  /** The conversation still follows this chat in this live terminal. */
  private stillBound(sessionId: string, nativeSessionId: string, terminalId: string): boolean {
    const current = this.deps.port.getSession(sessionId);
    const terminal = this.deps.port.findTerminal(terminalId);
    return !current.archivedAt && current.state !== 'cancelling'
      && current.nativeSessionId === nativeSessionId && current.terminalId === terminalId
      && terminal !== undefined && terminal.state !== 'exited';
  }
}
