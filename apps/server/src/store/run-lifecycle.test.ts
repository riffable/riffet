import { describe, expect, it } from 'vitest';
import type { NativeDeliveryState, Run } from '../../../../packages/contracts/src/index.js';
import { bucketOf, illegalEdge, lifecycleOf, type RunLifecycle } from './run-lifecycle.js';
import { run, WRITTEN, type Legacy } from './run-lifecycle-rows.js';

type State = Run['state'];

/** `ingress[/execution[:by]] bucket`, the shape the table below is written in. */
function shape(lifecycle: RunLifecycle): string {
  const execution = lifecycle.role === 'message' && 'execution' in lifecycle ? lifecycle.execution : undefined;
  const settled = execution?.kind === 'settled' ? `:${execution.by}` : execution?.kind === 'unresolved' ? `:${execution.cause}` : '';
  const ingress = lifecycle.ingress.kind === 'aborted' ? `aborted:${lifecycle.ingress.cause}` : lifecycle.ingress.kind;
  return `${ingress}${execution ? `/${execution.kind}${settled}` : ''} ${bucketOf(lifecycle)}`;
}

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
