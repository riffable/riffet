import type { NativeStatus, NativeTurnTarget, NativeWorkbenchEvent } from '@contracts';
import type { AgentSessionView, AgentTurnStatus } from '@riffet/plugin-api/experimental/agent';

export interface SettledCursorTurn {
  nativeSessionId: string;
  turnId?: string;
  rootId: string;
  error?: string;
}

/** Provider hooks supply identities; screen parsing continues to own the coarse UI phase. */
export interface NativeTurnObserver {
  activeTurn(session: AgentSessionView): NativeStatus['activeTurn'];
  /** A provider outcome for this exact turn also allows a checkpoint ending on an incomplete step. */
  recordedOutcome?(sessionId: string, target: NativeTurnTarget): AgentTurnStatus | undefined;
  /** Events just read from the conversation's chat store, where a steer the CLI took leaves its context. */
  transcript?(session: AgentSessionView, events: NativeWorkbenchEvent[]): void;
  offline(session: AgentSessionView): void;
  /**
   * The same store and the normal CLI prompt have settled. The guard is checked again after the
   * journal reads the last messages, since the CLI can start another turn in the meantime.
   */
  answered?(session: AgentSessionView, answer: SettledCursorTurn, stillIdle: () => boolean): void;
  /**
   * The CLI is busy and no hook has named its turn. Some gateways never send `beforeSubmitPrompt`, so
   * without this the turn stays unnamed — and cannot be steered — until its first tool call.
   */
  unnamedBusy?(session: AgentSessionView): void;
  /** The live tap or chat store confirmed that Cursor actually started running `turnId`. */
  requestStarted?(sessionId: string, nativeSessionId: string, turnId: string, fromStore: boolean): void;
}
