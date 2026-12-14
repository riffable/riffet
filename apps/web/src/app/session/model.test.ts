import { describe, expect, it } from 'vitest';
import type { Run, RunStanding, RunStatus } from '@contracts';
import { canRestoreUnsentRun } from './model';
import { nativeDeliveryStatus } from './delivery';
import { standingAt } from './standingSamples';

describe('restoring a failed send', () => {
  it('restores preparation failures only before the input fence', () => {
    const run: Run = {
      id: 'run', sessionId: 'session', commandId: 'command', prompt: 'continue',
      state: 'failed', createdAt: '', updatedAt: '',
      native: {
        input: { text: 'continue', attachmentIds: ['attachment'], context: [] },
        config: { mode: 'agent' }, fingerprint: 'request', configRevision: 0,
        delivery: 'failed', stage: 'prepare', attempt: 1,
        standing: standingAt('send_failed', 'message', { actions: ['restore'] }),
      },
    };
    expect(canRestoreUnsentRun(run)).toBe(true);
    // The server decides what may come back: a prompt that crossed the fence, or whose delivery is unconfirmed, may not.
    expect(canRestoreUnsentRun({ ...run, native: { ...run.native!, standing: standingAt('task_failed') } })).toBe(false);
    expect(canRestoreUnsentRun({ ...run, native: { ...run.native!, standing: standingAt('unconfirmed') } })).toBe(false);
  });
});

describe('nativeDeliveryStatus for steers', () => {
  const runAt = (status: RunStatus, kind: 'message' | 'steer' = 'steer', patch: Partial<RunStanding> = {}): Run => ({
    id: 'steer-1', sessionId: 'session', commandId: 'cmd-1', prompt: 'focus on login',
    state: 'queued', createdAt: '', updatedAt: '',
    native: {
      input: { text: 'focus on login', attachmentIds: [], context: [] },
      config: { mode: 'agent' }, fingerprint: 'fp', configRevision: 0,
      delivery: 'queued', attempt: 1, // older fields: removed with the contract fields
      standing: standingAt(status, kind, patch),
    },
  });

  it('does not treat parent turn output as delivery confirmation for an unreceipted steer', () => {
    expect(nativeDeliveryStatus(runAt('sending'), true, true)).toBe('sending');
    expect(nativeDeliveryStatus(runAt('waiting_boundary'), true, true)).toBe('waiting_boundary');
    expect(nativeDeliveryStatus(runAt('awaiting_receipt'), true, true)).toBe('awaiting_receipt');
    expect(nativeDeliveryStatus(runAt('unconfirmed'), true, true)).toBe('unconfirmed');
    expect(nativeDeliveryStatus(runAt('send_failed'), true, true)).toBe('send_failed');
  });

  it('keeps waiting for the receipt and clears on it', () => {
    expect(nativeDeliveryStatus(runAt('awaiting_receipt'), true, true)).toBe('awaiting_receipt');
    expect(nativeDeliveryStatus(runAt('received'), true, true)).toBe('');
  });

  it('shows a fallback on the queued run and after it enters the transcript', () => {
    expect(nativeDeliveryStatus(runAt('queued', 'message', { sentOn: true }))).toBe('steer_fallback');
    expect(nativeDeliveryStatus(runAt('running', 'message', { sentOn: true }))).toBe('steer_fallback');
    expect(nativeDeliveryStatus(runAt('send_failed', 'message', { sentOn: true }))).toBe('send_failed');
  });

  it('still treats same-turn output as confirmation for ordinary non-steer prompts', () => {
    const ordinary = runAt('sending', 'message');
    expect(nativeDeliveryStatus(ordinary, true, true)).toBe('');
    expect(nativeDeliveryStatus(ordinary, true, false)).toBe('sending');
  });
});
