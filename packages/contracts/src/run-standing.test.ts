import { describe, expect, it } from 'vitest';
import type { RunLifecycle, RunStatus } from './index.js';
import { standingOf } from './run-standing.js';

const echo = { via: 'echo' as const, nativeMessageId: 'm' };
const turn = { turnId: 't' };
const steer = (ingress: Extract<RunLifecycle, { role: 'steer' }>['ingress']): RunLifecycle => ({ role: 'steer', ingress, target: { nativeSessionId: 's', turnId: 't' } });

// One lifecycle per status the server sends, with the actions and occupancy it carries.
const CASES: Array<[Exclude<RunStatus, 'submitting'>, RunLifecycle, { actions: string[]; occupying: boolean }]> = [
  ['queued', { role: 'message', ingress: { kind: 'queued', lane: 'ordinary' } }, { actions: ['cancel'], occupying: true }],
  ['sending', { role: 'message', ingress: { kind: 'fenced', phase: 'writing' } }, { actions: [], occupying: true }],
  ['resuming', { role: 'message', ingress: { kind: 'preparing', step: 'resuming' } }, { actions: ['cancel'], occupying: true }],
  ['waiting_boundary', steer({ kind: 'preparing', step: 'awaiting_boundary' }), { actions: ['cancel'], occupying: true }],
  ['awaiting_receipt', steer({ kind: 'fenced', phase: 'awaiting_echo', providerAcceptedAt: 1 }), { actions: [], occupying: true }],
  ['received', steer({ kind: 'delivered', receipt: echo }), { actions: [], occupying: false }],
  ['running', { role: 'message', ingress: { kind: 'delivered', receipt: echo }, execution: { kind: 'running', turn } }, { actions: [], occupying: true }],
  ['completed', { role: 'message', ingress: { kind: 'delivered', receipt: echo }, execution: { kind: 'settled', finality: 'authoritative', by: 'provider', outcome: 'completed' } }, { actions: [], occupying: false }],
  ['unconfirmed', { role: 'message', ingress: { kind: 'unconfirmed_blocking', cause: 'no_receipt' } }, { actions: ['check'], occupying: true }],
  ['outcome_unknown', { role: 'message', ingress: { kind: 'delivered', receipt: echo }, execution: { kind: 'settled', finality: 'inferred', by: 'idle', outcome: 'unknown' } }, { actions: ['check'], occupying: false }],
  ['task_failed', { role: 'message', ingress: { kind: 'delivered', receipt: echo }, execution: { kind: 'settled', finality: 'authoritative', by: 'provider', outcome: 'failed' } }, { actions: [], occupying: false }],
  ['send_failed', { role: 'message', ingress: { kind: 'aborted', cause: 'not_sent', restorable: true } }, { actions: ['restore'], occupying: false }],
  ['stopped', { role: 'message', ingress: { kind: 'unconfirmed_released', cause: 'no_receipt', releasedAt: 'x', proof: 'stop_confirmed' } }, { actions: [], occupying: false }],
  ['cancelled', { role: 'message', ingress: { kind: 'aborted', cause: 'replaced_by_steer', restorable: false } }, { actions: [], occupying: false }],
];

describe('standingOf', () => {
  it.each(CASES)('says %s', (status, lifecycle, expected) => {
    expect(standingOf(lifecycle)).toMatchObject({ status, kind: lifecycle.role, ...expected });
  });

  it('reads a released input by its proof', () => {
    const released = (proof: 'stop_confirmed' | 'turn_settled' | 'user', execution?: object): RunLifecycle =>
      ({ role: 'message', ingress: { kind: 'unconfirmed_released', cause: 'no_receipt', releasedAt: 'x', proof }, ...(execution ? { execution } : {}) }) as RunLifecycle;
    const failed = { kind: 'settled', finality: 'authoritative', by: 'provider', outcome: 'failed' };
    expect(standingOf(released('turn_settled', failed)).status).toBe('task_failed');
    expect(standingOf(released('turn_settled')).status).toBe('unconfirmed');
    expect(standingOf(released('user')).status).toBe('unconfirmed');
  });

  it('reads an inferred end by what it says', () => {
    const ended = (by: 'released' | 'runtime_exit' | 'idle'): RunLifecycle =>
      ({ role: 'message', ingress: { kind: 'delivered', receipt: echo }, execution: { kind: 'settled', finality: 'inferred', by, outcome: 'unknown' } });
    expect(standingOf(ended('released'))).toMatchObject({ status: 'received', actions: [] });
    expect(standingOf(ended('runtime_exit'))).toMatchObject({ status: 'stopped', actions: [] });
    expect(standingOf(ended('idle'))).toMatchObject({ status: 'outcome_unknown', actions: ['check'] });
    expect(standingOf(steer({ kind: 'fenced', phase: 'awaiting_echo' })).status).toBe('awaiting_receipt');
    expect(standingOf(steer({ kind: 'fenced', phase: 'writing' })).status).toBe('sending');
    expect(standingOf({ role: 'message', ingress: { kind: 'fenced', phase: 'awaiting_echo' } }).status).toBe('awaiting_receipt');
    expect(standingOf({ role: 'message', ingress: { kind: 'fenced', phase: 'writing' } }).status).toBe('sending');
  });

  it('says how far the input got', () => {
    const message = (ingress: object): RunLifecycle => ({ role: 'message', ingress }) as RunLifecycle;
    const released = (proof: string) => message({ kind: 'unconfirmed_released', cause: 'no_receipt', releasedAt: 'x', proof });
    expect(standingOf(message({ kind: 'queued', lane: 'ordinary' })).input).toBe('unwritten');
    expect(standingOf(message({ kind: 'preparing', step: 'runtime' })).input).toBe('unwritten');
    expect(standingOf(message({ kind: 'aborted', cause: 'rejected', restorable: false })).input).toBe('unwritten');
    expect(standingOf(message({ kind: 'fenced', phase: 'awaiting_echo' })).input).toBe('written');
    expect(standingOf(message({ kind: 'fenced', phase: 'awaiting_echo', providerAcceptedAt: 1 })).input).toBe('received');
    expect(standingOf(message({ kind: 'unconfirmed_blocking', cause: 'no_receipt' })).input).toBe('written');
    expect(standingOf(released('user')).input).toBe('written');
    expect(standingOf(released('stop_confirmed')).input).toBe('written');
    // Only the provider's end proves the CLI took it; a guessed one leaves it written.
    const settledBy = (execution: object): RunLifecycle => ({ role: 'message', ingress: { kind: 'unconfirmed_released', cause: 'no_receipt', releasedAt: 'x', proof: 'turn_settled' }, execution }) as RunLifecycle;
    expect(standingOf(settledBy({ kind: 'settled', finality: 'authoritative', by: 'provider', outcome: 'failed' })).input).toBe('received');
    expect(standingOf(settledBy({ kind: 'settled', finality: 'inferred', by: 'idle', outcome: 'unknown' })).input).toBe('written');
    expect(standingOf(message({ kind: 'delivered', receipt: echo })).input).toBe('received');
  });

  it('keeps sentOn and treats a delivered message without a turn by whether it holds the queue', () => {
    expect(standingOf({ role: 'message', sentOn: true, ingress: { kind: 'queued', lane: 'steer_fallback' } }).sentOn).toBe(true);
    expect(standingOf({ role: 'message', ingress: { kind: 'delivered', receipt: echo } }).status).toBe('completed');
  });
});
