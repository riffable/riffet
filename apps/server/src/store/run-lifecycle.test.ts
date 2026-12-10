import { describe, expect, it } from 'vitest';
import type { NativeDeliveryState, NativeRunDetails, Run } from '../../../../packages/contracts/src/index.js';
import { bucketOf, illegalEdge, lifecycleOf, type RunLifecycle } from './run-lifecycle.js';

type State = Run['state'];
interface Legacy {
  state: State; delivery: NativeDeliveryState; stage?: string; steer?: true; id?: true; released?: true; written?: true;
  turn?: true; slash?: true; proof?: true; reason?: string;
}

function run(row: Legacy): Run {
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

/** `ingress[/execution[:by]] bucket`, the shape the table below is written in. */
function shape(lifecycle: RunLifecycle): string {
  const execution = lifecycle.role === 'message' && 'execution' in lifecycle ? lifecycle.execution : undefined;
  const settled = execution?.kind === 'settled' ? `:${execution.by}` : execution?.kind === 'unresolved' ? `:${execution.cause}` : '';
  const ingress = lifecycle.ingress.kind === 'aborted' ? `aborted:${lifecycle.ingress.cause}` : lifecycle.ingress.kind;
  return `${ingress}${execution ? `/${execution.kind}${settled}` : ''} ${bucketOf(lifecycle)}`;
}

// Every combination the server writes (apps/server/src/native, store/runs.ts, store/maintenance.ts), and what it means.
const WRITTEN: Array<[string, Legacy, string]> = [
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

const DELIVERIES: NativeDeliveryState[] = ['queued', 'preparing', 'dispatching', 'input_sent', 'observed', 'uncertain', 'failed', 'cancelled'];
const STATES: State[] = ['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted'];
const STAGES = [undefined, 'executing', 'confirmation', 'interrupted', 'stop_unconfirmed', 'steer_stopped', 'provider_failed', 'provider_cancelled',
  'turn_outcome_unknown', 'runtime_exit', 'acknowledged', 'cancelled', 'never_written_by_anything'];
const OPEN = new Set<NativeDeliveryState>(['queued', 'preparing', 'dispatching', 'input_sent', 'observed', 'uncertain']);

// Where the buckets part from the older query (listed and not released: active; listed and released: reconcilable).
const EXPECTED_DIFFERENCES = [
  // A delivered input whose run is `interrupted` was never unfinished work.
  'observed/interrupted closed', 'steer observed/interrupted closed',
  // A delivered steer has nothing left to hear once it is released.
  'steer observed/interrupted/released closed', 'steer observed/queued/released closed', 'steer observed/running/released closed',
  // A release flag on an input that was never written means nothing: the dispatcher starts it regardless.
  'preparing/interrupted/released active', 'preparing/queued/released active', 'preparing/running/released active',
  'queued/interrupted/released active', 'queued/queued/released active', 'queued/running/released active',
  'steer preparing/interrupted/released active', 'steer preparing/queued/released active', 'steer preparing/running/released active',
  'steer queued/interrupted/released active', 'steer queued/queued/released active', 'steer queued/running/released active',
].sort();

describe('run lifecycle', () => {
  it.each(WRITTEN)('reads %s', (_name, row, expected) => {
    expect(shape(lifecycleOf(run(row))!)).toBe(expected);
  });

  it('sorts every combination the way the older unfinished query and its release filter did', () => {
    const differences = new Set<string>();
    for (const delivery of DELIVERIES) for (const state of STATES) for (const stage of STAGES) {
      for (const steer of [undefined, true] as const) for (const id of [undefined, true] as const) {
        for (const isReleased of [undefined, true] as const) for (const written of [undefined, true] as const) {
          const row: Legacy = { delivery, state, stage, steer, id, released: isReleased, written };
          const lifecycle = lifecycleOf(run(row))!;
          const bucket = bucketOf(lifecycle);
          const listed = OPEN.has(delivery) && !['completed', 'failed', 'cancelled'].includes(state);
          if ('execution' in lifecycle && lifecycle.execution) expect(['queued', 'preparing', 'aborted']).not.toContain(lifecycle.ingress.kind);
          if (bucket === (!listed ? 'closed' : isReleased ? 'reconcilable' : 'active')) continue;
          differences.add(`${steer ? 'steer ' : ''}${delivery}/${state}${isReleased ? '/released' : ''} ${bucket}`);
        }
      }
    }
    expect([...differences].sort()).toEqual(EXPECTED_DIFFERENCES);
  });

  it('refuses the edges that broke history', () => {
    const of = (row: Legacy) => lifecycleOf(run(row))!;
    const delivered = of({ state: 'running', delivery: 'observed', id: true });
    const released = of({ state: 'interrupted', delivery: 'uncertain', written: true, released: true });
    const stopped = of({ state: 'interrupted', delivery: 'cancelled', stage: 'interrupted', id: true });
    expect(illegalEdge(delivered, of({ state: 'queued', delivery: 'queued' }))).toBe('ingress delivered -> queued');
    expect(illegalEdge(released, of({ state: 'queued', delivery: 'queued' }))).toBe('ingress unconfirmed_released -> queued');
    expect(illegalEdge(released, of({ state: 'running', delivery: 'observed', id: true }))).toBe('released input -> execution running');
    expect(illegalEdge(stopped, delivered)).toBe('execution settled(user_stop) -> running');
    expect(illegalEdge(released, of({ state: 'interrupted', delivery: 'observed', id: true, released: true }))).toBeUndefined();
    expect(illegalEdge(of({ state: 'interrupted', delivery: 'cancelled', stage: 'turn_outcome_unknown', id: true }), delivered)).toBeUndefined();
    expect(illegalEdge(of({ state: 'interrupted', delivery: 'uncertain', steer: true, written: true, proof: true }), of({ state: 'queued', delivery: 'queued', stage: 'steer_fallback' }))).toBeUndefined();
  });
});
