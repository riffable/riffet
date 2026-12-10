import type { NativeDeliveryState, NativeRunDetails, Run } from '../../../../packages/contracts/src/index.js';

/** Shared by the lifecycle and the standing parity tests: not a test itself. */
export type State = Run['state'];
export interface Legacy {
  state: State; delivery: NativeDeliveryState; stage?: string; steer?: true; id?: true; released?: true; written?: true;
  turn?: true; slash?: true; proof?: true; reason?: string;
}

export function run(row: Legacy): Run {
  const native: NativeRunDetails = {
    input: { text: row.slash ? '/compact' : 'hello', attachmentIds: [], context: [] }, config: { mode: 'agent' }, fingerprint: 'f',
    delivery: row.delivery, attempt: 1, configRevision: 0, nativeSessionId: 'chat',
    ...(row.stage ? { stage: row.stage } : {}),
    ...(row.steer ? { intent: 'steer' as const, nativeTurnId: 'turn' } : {}),
    ...(row.turn ? { nativeTurnId: 'turn' } : {}),
    ...(row.id ? { nativeMessageId: 'message' } : {}),
    ...(row.released ? { queueReleasedAt: '2026-12-10T00:00:00.000Z' } : {}),
    ...(row.written || row.id ? { timings: { dispatchAt: 1 } } : {}),
    ...(row.slash ? { slashCommand: true } : {}),
    ...(row.proof ? { inputReleaseProofRequired: true as const } : {}),
  };
  return {
    id: 'run', sessionId: 'session', commandId: 'command', prompt: 'hello', state: row.state, native,
    createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:01.000Z',
    ...(row.reason ? { errorRef: { code: 'RUN_OUTCOME_UNCONFIRMED', params: { reason: row.reason } } } : {}),
  };
}


// Every combination the server writes (apps/server/src/native, store/runs.ts, store/maintenance.ts), and what it means.
export const WRITTEN: Array<[string, Legacy, string]> = [
  ['queued', { state: 'queued', delivery: 'queued' }, 'queued active'],
  ['held for a stop', { state: 'queued', delivery: 'queued', stage: 'interrupt_pending' }, 'queued active'],
  ['preparing', { state: 'queued', delivery: 'preparing', stage: 'runtime' }, 'preparing active'],
  ['fence committed', { state: 'queued', delivery: 'dispatching', stage: 'input', written: true }, 'fenced active'],
  ['written, awaiting its echo', { state: 'queued', delivery: 'input_sent', stage: 'confirmation', written: true }, 'fenced active'],
  ['slash command settled on submit', { state: 'completed', delivery: 'input_sent', stage: 'command_sent', written: true }, 'delivered/settled:provider closed'],
  ['running', { state: 'running', delivery: 'observed', stage: 'executing', id: true, turn: true }, 'delivered/running active'],
  ['completed', { state: 'completed', delivery: 'observed', stage: 'completed', id: true }, 'delivered/settled:provider closed'],
  ['turn failed', { state: 'failed', delivery: 'failed', stage: 'provider_failed', id: true }, 'delivered/settled:provider closed'],
  ['turn failed before its echo', { state: 'failed', delivery: 'failed', stage: 'provider_failed', turn: true, written: true }, 'unconfirmed_released/settled:provider closed'],
  ['slash command rejected', { state: 'failed', delivery: 'failed', stage: 'provider_failed', slash: true, written: true }, 'aborted:rejected closed'],
  ['never sent', { state: 'failed', delivery: 'failed', stage: 'prepare' }, 'aborted:not_sent closed'],
  ['steer rejected', { state: 'failed', delivery: 'failed', stage: 'steer_rejected', steer: true }, 'aborted:not_sent closed'],
  ['withdrawn', { state: 'cancelled', delivery: 'cancelled', stage: 'cancelled' }, 'aborted:withdrawn closed'],
  ['replaced by a steer', { state: 'cancelled', delivery: 'cancelled', stage: 'steer_replaced' }, 'aborted:replaced_by_steer closed'],
  ['stopped', { state: 'interrupted', delivery: 'cancelled', stage: 'interrupted', id: true }, 'delivered/settled:user_stop closed'],
  ['stopped before its echo', { state: 'interrupted', delivery: 'cancelled', stage: 'interrupted', written: true }, 'unconfirmed_released/settled:user_stop closed'],
  ['cancelled by the provider', { state: 'interrupted', delivery: 'cancelled', stage: 'provider_cancelled', id: true }, 'delivered/settled:provider closed'],
  ['idle with no end heard', { state: 'interrupted', delivery: 'cancelled', stage: 'turn_outcome_unknown', id: true, reason: 'idle' }, 'delivered/settled:idle closed'],
  ['superseded', { state: 'interrupted', delivery: 'cancelled', stage: 'turn_outcome_unknown', id: true, reason: 'superseded' }, 'delivered/settled:superseded closed'],
  ['CLI exited mid-turn', { state: 'interrupted', delivery: 'cancelled', stage: 'runtime_exit', id: true }, 'delivered/settled:runtime_exit closed'],
  ['no receipt in time', { state: 'interrupted', delivery: 'uncertain', stage: 'confirmation', written: true }, 'unconfirmed_blocking active'],
  ['released by the user', { state: 'interrupted', delivery: 'uncertain', stage: 'confirmation', written: true, released: true }, 'unconfirmed_released reconcilable'],
  ['late echo after release', { state: 'interrupted', delivery: 'observed', stage: 'executing', id: true, released: true }, 'delivered/settled:released reconcilable'],
  ['stop unconfirmed, runtime kept', { state: 'running', delivery: 'observed', stage: 'stop_unconfirmed', id: true }, 'delivered/unresolved:stop_unconfirmed active'],
  ['stop unconfirmed, run let go', { state: 'interrupted', delivery: 'uncertain', stage: 'stop_unconfirmed', id: true }, 'delivered/unresolved:stop_unconfirmed active'],
  ['stop unconfirmed, then released', { state: 'running', delivery: 'observed', stage: 'executing', id: true, released: true }, 'delivered/settled:released reconcilable'],
  // Only an older server wrote this: a turn found running is the receipt, and a restart records it as `observed`.
  ['reopened before its echo', { state: 'running', delivery: 'input_sent', stage: 'confirmation', turn: true, written: true }, 'delivered/running active'],
  ['steer accepted', { state: 'queued', delivery: 'queued', stage: 'steer_pending', steer: true }, 'queued active'],
  ['steer waiting for a tool boundary', { state: 'queued', delivery: 'preparing', stage: 'steer_waiting_boundary', steer: true }, 'preparing active'],
  ['steer delivered, turn running', { state: 'running', delivery: 'observed', stage: 'executing', steer: true, id: true }, 'delivered active'],
  ['steer delivered, turn over', { state: 'completed', delivery: 'observed', stage: 'completed', steer: true, id: true }, 'delivered closed'],
  ['steer whose turn was stopped', { state: 'interrupted', delivery: 'uncertain', stage: 'steer_stopped', steer: true, written: true }, 'unconfirmed_blocking active'],
  ['stopped steer, released', { state: 'interrupted', delivery: 'uncertain', stage: 'steer_stopped', steer: true, written: true, released: true }, 'unconfirmed_released reconcilable'],
  // Counted as unfinished for ever by the older query; closed here (`EXPECTED_DIFFERENCES`).
  ['stopped steer whose receipt came', { state: 'interrupted', delivery: 'observed', stage: 'interrupted', steer: true, id: true }, 'delivered closed'],
];

