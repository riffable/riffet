import type { NativeStatus } from '../../../../../packages/contracts/src/index.js';

export type ClaudeProcess = 'starting' | 'alive' | 'exited';

export interface ActiveTurn {
  kind: 'running' | 'compacting';
  promptId?: string;
}
export type MainTurn =
  | { kind: 'idle' }
  | ActiveTurn
  /** A child agent's request can wait for a response while no main turn is running. */
  | { kind: 'attention'; requestId: string; resume?: ActiveTurn };

/** Process and participating hooks owned by this observer. Historical state belongs to the Journal. */
export interface ClaudeHookState {
  mainTurn: MainTurn;
  process: ClaudeProcess;
}

export interface ClaudeSessionState extends ClaudeHookState {
  /** A projection of the Journal activity ledger. */
  background: Array<{
    toolUseId: string; agentId?: string; description?: string;
    kind?: 'agent' | 'shell' | 'monitor' | 'workflow'; taskId?: string;
  }>;
}

type TurnEndReason = 'stop' | 'stop_failure' | 'interrupted' | 'compact' | 'superseded' | 'session_end' | 'exit';

export type ClaudeSignal =
  | { type: 'tool_activity'; promptId: string }
  | { type: 'prompt'; promptId?: string; compact?: boolean; slash?: boolean }
  | { type: 'turn_end'; source: 'hook' | 'journal'; reason: 'stop' | 'stop_failure' | 'interrupted' | 'session_end'; promptId?: string; error?: string }
  | { type: 'compact_start' }
  | { type: 'compact_boundary' }
  | { type: 'attention'; requestId?: string; mainThread?: boolean }
  | { type: 'process'; process: ClaudeProcess };

export interface Transition {
  state: ClaudeHookState;
  started?: { promptId?: string };
  ended?: { promptId?: string; reason: TurnEndReason; compact: boolean; error?: string };
}

export function initialState(process: ClaudeProcess = 'exited'): ClaudeHookState {
  return { mainTurn: { kind: 'idle' }, process };
}

/** The turn in progress, whether or not a request is currently waiting on a person. */
export function activeTurnOf(mainTurn: MainTurn): ActiveTurn | undefined {
  return mainTurn.kind === 'idle' ? undefined : mainTurn.kind === 'attention' ? mainTurn.resume : mainTurn;
}

export function phaseOf(state: ClaudeHookState): NativeStatus['phase'] {
  if (state.process === 'exited') return 'offline';
  if (state.process === 'starting') return 'starting';
  switch (state.mainTurn.kind) {
    case 'idle': return 'idle';
    case 'attention': return 'attention';
    default: return 'busy';
  }
}

function end(state: ClaudeHookState, turn: ActiveTurn, reason: TurnEndReason, error?: string): Transition {
  return { state: { ...state, mainTurn: { kind: 'idle' } },
    ended: { promptId: turn.promptId, reason, compact: turn.kind === 'compacting', ...(error ? { error } : {}) } };
}

/** Transitions for live control. The caller checks named hooks against Journal before opening a turn. */
export function reduce(state: ClaudeHookState, signal: ClaudeSignal): Transition {
  const { mainTurn } = state;
  const turn = activeTurnOf(mainTurn);
  switch (signal.type) {
    case 'tool_activity':
      if (state.process !== 'alive' || turn) return { state };
      return reduce(state, { type: 'prompt', promptId: signal.promptId });
    case 'prompt': {
      if (signal.promptId !== undefined && signal.promptId === turn?.promptId) return { state };
      const next: ActiveTurn = { kind: signal.compact ? 'compacting' : 'running', promptId: signal.promptId };
      return {
        state: { ...state, mainTurn: next },
        started: { promptId: next.promptId },
        ...(turn ? { ended: end(state, turn, 'superseded').ended } : {}),
      };
    }
    case 'turn_end':
      if (!turn || signal.promptId !== undefined && turn.promptId !== undefined && signal.promptId !== turn.promptId) return { state };
      if (turn.kind === 'compacting' && signal.reason === 'stop') return { state };
      return end(state, turn, signal.reason, signal.error);
    case 'compact_start':
      return mainTurn.kind === 'idle' ? { state: { ...state, mainTurn: { kind: 'compacting' } }, started: {} } : { state };
    case 'compact_boundary':
      return turn?.kind === 'compacting' ? end(state, turn, 'compact') : { state };
    case 'attention': {
      if (signal.requestId !== undefined) {
        const resume = turn ?? (signal.mainThread === false ? undefined : { kind: 'running' } as const);
        return { state: { ...state, mainTurn: { kind: 'attention', requestId: signal.requestId, resume } } };
      }
      return mainTurn.kind === 'attention' ? { state: { ...state, mainTurn: turn ?? { kind: 'idle' } } } : { state };
    }
    case 'process':
      if (signal.process === 'alive') return { state: { ...state, process: 'alive' } };
      return turn && signal.process === 'exited' ? end({ ...state, process: 'exited' }, turn, 'exit') : { state: initialState(signal.process) };
  }
}
