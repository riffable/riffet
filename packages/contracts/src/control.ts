import type { NativeInteraction, NativeQueue, NativeStatus, TurnProgress } from './native.js';
import type { NativeRunInput, OutputRate } from './run.js';
import type { RunStanding } from './run-standing.js';
import type { CapturedSessionReference } from './session.js';
import type { TextRef } from './settings.js';

/**
 * The session control view (docs/DISPATCH-ARCHITECTURE.md §3.2). One snapshot is the only
 * authority for the foreground turn, the inbox, and which actions a client may offer.
 */

export type InboxAction =
  | 'send_now'
  | 'steer'
  | 'edit'
  | 'cancel'
  | 'retry'
  | 'check'
  | 'continue'
  | 'restore';

export interface InboxEntry {
  id: string;
  commandId: string;
  kind: 'message' | 'steer';
  /** `sending`: entering the transcript directly. `queued`: blocked, shown in the queue. */
  placement: 'sending' | 'queued';
  status: 'queued' | 'preparing' | 'sending' | 'uncertain' | 'failed';
  prompt: NativeRunInput;
  contextSnapshots?: CapturedSessionReference[];
  createdAt: string;
  updatedAt: string;
  error?: string;
  errorRef?: TextRef;
  diagnostic?: { code?: string; message: string; stage?: string; at: string };
  /** Actions the server allows for this entry. A client does not infer a second set. */
  actions: readonly InboxAction[];
  /** What clients show for the run behind this entry. */
  standing: RunStanding;
}

export interface ActiveTurnState {
  /** Journal turn key, or the provider turn id when that is all the server has. */
  turnId?: string;
  ownerRunId?: string;
  nativeSessionId?: string;
  nativeTurnId?: string;
  phase: 'starting' | 'running' | 'stopping' | 'attention';
  progress?: TurnProgress;
  startedAt?: string;
  canStop: boolean;
  canSteer: boolean;
}

/** The outcome of a stop accepted for delivery over the conversation stream. */
export interface NativeStopState {
  requestId: string;
  state: 'pending' | 'stopped' | 'input_retracted' | 'already_ended' | 'unconfirmed' | 'rejected';
  commandId?: string;
  runId?: string;
  turnId?: string;
  replacementRunId?: string;
}

export const SESSION_BLOCKAGE_REASON = {
  pendingConfig: 'config_pending',
  sendWaitingForConfig: 'send_waiting_for_config',
  sendWaitingForTerminal: 'send_waiting_for_terminal',
  stopWaitingForCli: 'stop_waiting_for_cli',
  stopReleaseUnconfirmed: 'stop_release_unconfirmed',
  stopHeldByTerminal: 'stop_held_by_terminal',
  inputUnconfirmed: 'input_unconfirmed',
} as const;

/** The current reason a session operation is waiting. Unbounded waits must offer an action. */
export interface SessionBlockage {
  id: string;
  operation: 'send' | 'stop' | 'reconfigure' | 'release_input';
  /** See `SESSION_BLOCKAGE_REASON`. Readers can receive further codes. */
  reason: string;
  since: string;
  deadline?: string;
  target?: { runId?: string; stopRequestId?: string; configRevision?: string; nativeTurnId?: string };
  context?: Record<string, string | number>;
  actions: { kind: string; token: string }[];
}

export interface SessionControlSnapshot {
  /** Monotonic per stream. Clients drop a frame whose revision went backwards. */
  revision: number;
  runtime: 'offline' | 'starting' | 'ready' | 'conflict' | 'failed';
  /** `null` is an idle foreground. A value is the turn that owns it. */
  activeTurn: ActiveTurnState | null;
  stops?: readonly NativeStopState[];
  /** Lease of the terminal associated with this session at the time of the snapshot. */
  terminalBinding?: { terminalId: string; terminalEpoch: number };
  /** Unfinished inputs in dispatch order: the one sending now, then what is waiting. */
  inbox: readonly InboxEntry[];
  /** Why the queue is held. The same value `NativeDispatcher.queue` reports. */
  held?: NativeQueue['held'];
  /** Absent on older servers and unmigrated backends. `null` clears a previous blockage. */
  blockage?: SessionBlockage | null;
  capabilities: {
    canStop: boolean;
    canSteer: boolean;
    /** A queued message may stop the live turn and go now; true before any queued entry exists. */
    canSendNow: boolean;
  };
  interaction: NativeInteraction | null;
  activity: { compacting: boolean; background: number };
  outputRate?: OutputRate;
  connection?: NativeStatus['connection'];
  history?: NativeStatus['history'];
  runtimeControl?: NativeStatus['runtimeControl'];
  requiredAction?: NativeStatus['requiredAction'];
  notice?: string;
  noticeLevel?: 'info' | 'warning' | 'error';
  model?: string;
  modeFallback?: NativeStatus['modeFallback'];
  modelFallback?: NativeStatus['modelFallback'];
  permission?: string;
  approval?: string;
  approvalWarning?: NativeStatus['approvalWarning'];
  profilePending?: boolean;
  transcript?: NativeStatus['transcript'];
}
