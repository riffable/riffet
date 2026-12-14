import type { NativeWorkbenchEvent } from '@contracts';
import type { AgentTurnStatus } from '@riffet/plugin-api/experimental/agent';
import { userRowNativeId, type GrokTurnOutcome } from '../turns.js';
import { MessageMapper, requestIdOf, type MessageMapperState, type MappedEvent } from './messages.js';
import type { ChatMessage } from './proto.js';

/*
 * Stored messages -> lane events and turns (docs/GROK.md §3.3).
 *
 * - A row is `<position>:<part>`: its message's place in the root's message list (append-only, so it never moves)
 *   and its place among that message's events. The row of a turn's first prompt is `userRowNativeId(requestId)`,
 *   which the runtime's input receipt names too.
 * - A turn is the prompt's `requestId` (= the hooks' `promptId`), or `turn:<position>` for rows no prompt opened.
 * - A turn ends from outside the store: the hook outcome the bridge recorded. The one exception is a later prompt
 *   arriving while the turn has no outcome: that ends it, as `interrupted` when the model still owed a step and as
 *   `completed` when the last thing stored was its answer. A store that looks idle ends nothing.
 */

export interface TurnState {
  id: string;
  at: string;
  /** Rows no prompt opened. */
  synthetic?: true;
  ended?: true;
  /** The last message left the model owing a step, so a prompt that ends the turn finds it stopped. */
  owes?: true;
}

export interface MapState {
  mapper?: MessageMapperState;
  turn?: TurnState;
  /** Prompts opened so far, for dating them. */
  prompts: number;
}

export interface TurnEnd { status: AgentTurnStatus; at: string; error?: string }

export interface MapEnv {
  sessionId: string;
  outcome(turnId: string): GrokTurnOutcome | undefined;
  /** When the `index`th prompt (from 0) arrived; `previous` is the turn before it. */
  promptAt(index: number, previous?: TurnState): string;
  /** When Grok recorded a turn as finished (`usage.json`). */
  endedAt(turnId: string): string | undefined;
  onEvent(event: NativeWorkbenchEvent): void;
  onEnd(turn: TurnState, end: TurnEnd): void;
  onReopen(turn: TurnState): void;
}

const STATUS: Record<GrokTurnOutcome['end'], AgentTurnStatus> = { completed: 'completed', cancelled: 'cancelled', failed: 'failed', interrupted: 'interrupted' };

export function outcomeEnd(outcome: GrokTurnOutcome): TurnEnd {
  return { status: STATUS[outcome.end], at: outcome.at, ...(outcome.error ? { error: outcome.error } : {}) };
}

export class SessionMapper {
  private mapper: MessageMapper;
  state: MapState;

  constructor(saved: MapState | undefined, private readonly env: MapEnv) {
    this.state = saved ? { ...saved, ...(saved.turn ? { turn: { ...saved.turn } } : {}) } : { prompts: 0 };
    this.mapper = MessageMapper.restore(saved?.mapper);
  }

  /** The state to resume from after the last message fed. */
  snapshot(): MapState {
    return { ...this.state, mapper: this.mapper.state(), ...(this.state.turn ? { turn: { ...this.state.turn } } : {}) };
  }

  private end(turn: TurnState, end: TurnEnd): void {
    this.env.onEnd(turn, end);
    turn.ended = true;
  }

  private open(id: string, at: string, synthetic = false): TurnState {
    return this.state.turn = { id, at, ...(synthetic ? { synthetic: true as const } : {}) };
  }

  /** A turn the next message ends before it is mapped: a prompt other than this turn's own arriving while it is open. */
  private later(turn: TurnState | undefined): TurnEnd {
    const outcome = turn ? this.env.outcome(turn.id) : undefined;
    return outcome ? outcomeEnd(outcome) : { status: turn?.owes ? 'interrupted' : 'completed', at: (turn && this.env.endedAt(turn.id)) ?? turn?.at ?? new Date().toISOString() };
  }

  feed(position: number, message: ChatMessage): void {
    const prompt = MessageMapper.prompt(message);
    const requestId = requestIdOf(message);
    let turn = this.state.turn;
    // A prompt under the open turn's own request id (a steer) stays in it; any other prompt ends the turn it finds open.
    const own = Boolean(prompt && requestId && requestId === turn?.id);
    if (prompt && turn && !turn.ended && !own) this.end(turn, this.later(turn));
    // Rows of a turn the hooks already ended mean it went on (the outcome came ahead of the store): reopen it.
    if (turn?.ended && (own || (!prompt && (message.role === 'assistant' || message.role === 'tool')))) {
      this.env.onReopen(turn);
      delete turn.ended;
    }
    const events = this.mapper.map(message, '');
    let opened = false;
    if (prompt && !own) {
      turn = this.open(requestId ?? `turn:${position}`, this.env.promptAt(this.state.prompts, turn));
      this.state.prompts += 1;
      opened = true;
    } else if (!turn && events.length) turn = this.open(`turn:${position}`, this.env.promptAt(0), true);
    if (!turn) return;
    if (this.mapper.awaitingReply) turn.owes = true; else delete turn.owes;
    const owner = turn;
    events.forEach((event, part) => this.env.onEvent(this.event(owner, event, position, part, opened && Boolean(requestId) && event.prompt !== undefined)));
  }

  private event(turn: TurnState, event: MappedEvent, position: number, part: number, first: boolean): NativeWorkbenchEvent {
    return {
      sequence: 0, sessionId: this.env.sessionId, nativeId: first ? userRowNativeId(turn.id) : `${position}:${part}`,
      runId: turn.id, nativeTurnId: turn.id, type: event.type, data: event.data, createdAt: turn.at,
    };
  }

  /** The turn's end once the hooks have recorded one, after everything on disk has been fed. */
  settleTail(): void {
    const turn = this.state.turn;
    if (!turn || turn.ended) return;
    if (turn.synthetic) {
      if (!this.mapper.awaitingReply) this.end(turn, { status: 'completed', at: turn.at });
      return;
    }
    const outcome = this.env.outcome(turn.id);
    if (outcome) this.end(turn, outcomeEnd(outcome));
  }

  /** Ends the turn `end.turnId` from outside the store; false when the store has no such turn. */
  finish(end: TurnEnd & { turnId: string }): boolean {
    const turn = this.state.turn;
    if (!turn || turn.id !== end.turnId) return false;
    this.end(turn, end);
    return true;
  }

  /** The rows the step in progress will have once it is stored, under the ids it will have then. */
  draft(position: number, pending: ChatMessage): NativeWorkbenchEvent[] {
    const turn = this.state.turn;
    if (!turn || turn.ended) return [];
    return this.mapper.fork().map(pending, turn.at).map((event, part) => this.event(turn, event, position, part, false));
  }
}
