// Split from dispatch.test.ts — protocol receipts and outcome reconciliation.
// Shared FakeNative/FakeRuntime/setup/seed helpers live in tests/helpers/dispatch-harness.ts.
import { afterEach, describe, expect, it } from 'vitest';
import type { NativeDeliveryState, NativeStatus, NativeWorkbenchEvent, Session, TerminalInfo } from '../../../../packages/contracts/src/index.js';
import { pendingStopWrite, readStopReceipt, saveStopReceipt, streamedStops } from './stop-receipt.js';
import { seedNativeRun } from '../store/testing.js';

import { input, config, pause, until, deferred, makeEvent, FakeNative, FakeProtocolBackend, FakeRuntime, setup, dispatcher } from '../../../../tests/helpers/dispatch-harness.js';

describe('NativeDispatcher protocol receipts and outcome reconciliation', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  it('uses protocol command receipts to complete a non-TTY backend run', async () => {
    const { store, project, workspace } = setup();
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', backendProfileId: 'local', nativeSessionId: 'thread-1', model: 'codex', mode: 'default', approval: 'on-request' });
    const run = store.acceptNativeRun(session.id, 'protocol-command', input('inspect this workspace'), { model: 'codex', mode: 'default', approval: 'on-request' }, 0);
    const backend = new FakeProtocolBackend(store), runtime = new FakeRuntime(), send = dispatcher(store, backend, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => store.getRun(run.id).state === 'completed', 'protocol run completion');
    expect(backend.sendCount).toBe(1);
    expect(store.getRun(run.id)).toMatchObject({ state: 'completed', native: { backendId: 'codex', nativeSessionId: 'thread-1', nativeMessageId: 'native-1' } });
  });

  it('tracks a leading /skill as a turn when the provider says it is not a slash command', async () => {
    const { store, project, workspace } = setup();
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude', backendProfileId: 'local', nativeSessionId: 'claude-1', model: 'haiku', mode: 'agent', approval: 'default' });
    const run = store.acceptNativeRun(session.id, 'skill-turn', input('/dataviz chart this'), { model: 'haiku', mode: 'agent', approval: 'default' }, 0);
    class SkillBackend extends FakeProtocolBackend {
      override async sendRun(target: Session, accepted: Parameters<FakeProtocolBackend['sendRun']>[1], commit: Parameters<FakeProtocolBackend['sendRun']>[2]): Promise<void> {
        await super.sendRun(target, accepted, binding => commit({ ...binding, backendId: 'claude', slashCommand: false }));
      }
    }
    const backend = new SkillBackend(store), runtime = new FakeRuntime(), send = dispatcher(store, backend, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => store.getRun(run.id).state === 'completed', 'skill turn completion');
    // Observed through its transcript echo, not closed at the PTY write like a command.
    expect(store.getRun(run.id).native).toMatchObject({ slashCommand: false, delivery: 'observed', nativeMessageId: 'native-1' });
  });

  it('keeps a handed-over protocol send pending when the provider cannot list its brand-new thread yet', async () => {
    const { store, project, workspace } = setup();
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', backendProfileId: 'local', nativeSessionId: 'thread-1', model: 'codex', mode: 'default', approval: 'on-request' });
    const run = store.acceptNativeRun(session.id, 'first-turn', input('plan the extension manager'), { model: 'codex', mode: 'default', approval: 'on-request' }, 0);
    class UnmaterializedBackend extends FakeProtocolBackend {
      override async sendRun(target: Session, accepted: Parameters<FakeProtocolBackend['sendRun']>[1], commit: Parameters<FakeProtocolBackend['sendRun']>[2]): Promise<void> {
        this.sendCount++;
        commit({ backendId: 'codex', nativeSessionId: target.nativeSessionId!, baselineSequence: 0, renderedText: accepted.native!.input.text, resolvedConfig: accepted.native!.config });
      }
      override async snapshot(): Promise<never> { throw new Error('thread history is not available yet'); }
    }
    const backend = new UnmaterializedBackend(store), runtime = new FakeRuntime(), send = dispatcher(store, backend, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => store.getRun(run.id).native?.delivery === 'input_sent', 'the handed-over send');
    await pause(20);
    expect(store.getRun(run.id)).toMatchObject({ state: 'queued', native: { delivery: 'input_sent' } });
    expect(store.getRun(run.id).error).toBeUndefined();

    const user = { ...makeEvent(session.id, 1, 'user_message_chunk', 'plan the extension manager'), data: { commandId: run.commandId, content: { text: 'plan the extension manager' } } };
    backend.emit(session.id, { type: 'events', events: [user] });
    expect(store.getRun(run.id)).toMatchObject({ state: 'running', native: { delivery: 'observed', nativeMessageId: user.nativeId } });
  });

  it.each([
    { baselineSequence: 0, receiptType: 'user_message_chunk' },
    { baselineSequence: 1316, receiptType: 'user_message_chunk' },
    { baselineSequence: 1316, receiptType: 'native_input_receipt' },
  ])('takes an uncertain run back to running for $receiptType after baseline $baselineSequence', async ({ baselineSequence, receiptType }) => {
    const { store, project, workspace } = setup();
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', backendProfileId: 'local', nativeSessionId: 'thread-1', model: 'codex', mode: 'default', approval: 'on-request' });
    const run = store.acceptNativeRun(session.id, 'late-receipt', input('apply a change'), { model: 'codex', mode: 'default', approval: 'on-request' }, 0);
    seedNativeRun(store, run.id, ['queued'], { delivery: 'uncertain', stage: 'confirmation', backendId: 'codex', nativeSessionId: 'thread-1', baselineSequence }, { state: 'interrupted', error: 'unconfirmed' });
    const backend = new FakeProtocolBackend(store), runtime = new FakeRuntime(), send = dispatcher(store, backend, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => backend.listeners.has(session.id), 'the dispatcher observer');
    const user = { ...makeEvent(session.id, 1, receiptType, 'apply a change'), data: { commandId: run.commandId, content: { text: 'apply a change' } } };
    backend.emit(session.id, { type: 'events', events: [{ ...user, data: { ...user.data, commandId: 'another-submission' } }] });
    expect(store.getRun(run.id).native?.delivery).toBe('uncertain');
    backend.emit(session.id, { type: 'events', events: [user] });
    expect(store.getRun(run.id)).toMatchObject({ state: 'running', native: { delivery: 'observed', nativeMessageId: user.nativeId } });
    expect(store.getRun(run.id).error).toBeUndefined();
    expect(backend.sendCount).toBe(0);

    // Resolving an unknown input is a durable user decision. A late queued-input receipt
    // may supply its exact native id, but neither that receipt nor its outcome can restart it.
    const resolved = store.acceptNativeRun(session.id, 'resolved-late-input', input('another change'), config, 0);
    seedNativeRun(store, resolved.id, ['queued'], { delivery: 'uncertain', nativeSessionId: 'thread-1' }, { state: 'interrupted' });
    // Persisted by an older client/server: keep its historical explicit resolution terminal.
    seedNativeRun(store, resolved.id, ['uncertain'], { delivery: 'cancelled', stage: 'acknowledged' }, { state: 'cancelled' });
    const late = { ...makeEvent(session.id, 2, receiptType, resolved.prompt), data: { commandId: resolved.commandId } };
    backend.emit(session.id, { type: 'events', events: [late, { ...makeEvent(session.id, 3, 'run_completed', ''), data: { commandId: resolved.commandId } }] });
    expect(store.getRun(resolved.id)).toMatchObject({ state: 'cancelled', native: { delivery: 'cancelled', stage: 'acknowledged', nativeMessageId: late.nativeId } });
    expect(backend.sendCount).toBe(0);
  });

  it('discards obsolete turn and steer outcomes before receipts, preserving explicit resolutions and other turns', () => {
    const { store, project, workspace } = setup();
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', nativeSessionId: 'thread-1', mode: 'agent' });
    const target = { nativeSessionId: 'thread-1', turnId: 'turn-1' };
    const owner = store.acceptNativeRun(session.id, 'owner', input('build it'), config, 0);
    seedNativeRun(store, owner.id, ['queued'], { delivery: 'observed', stage: 'executing', nativeSessionId: target.nativeSessionId, nativeTurnId: target.turnId, nativeMessageId: 'owner-receipt', attempt: 1 }, { state: 'running' });
    const steer = store.acceptNativeRun(session.id, 'steer', input('focus here'), config, 0, { target, ownerRunId: owner.id });
    seedNativeRun(store, steer.id, ['queued'], { delivery: 'input_sent', stage: 'steer_confirmation', attempt: 1 }, { state: 'running' });
    const preserved = [
      { stage: 'acknowledged', state: 'cancelled', delivery: 'cancelled' },
      { stage: 'cancelled', state: 'cancelled', delivery: 'cancelled' },
      { stage: 'steer_stopped', state: 'interrupted', delivery: 'uncertain' },
      { stage: 'interrupted', state: 'interrupted', delivery: 'cancelled' },
    ] as const;
    const resolved = preserved.map(({ stage, state, delivery }) => {
      const run = store.acceptNativeRun(session.id, stage, input(stage), config, 0, { target, ownerRunId: owner.id });
      return seedNativeRun(store, run.id, ['queued'], {
        delivery, stage, nativeMessageId: `receipt:${stage}`,
        ...(stage === 'steer_stopped' ? { queueReleasedAt: new Date(0).toISOString() } : {}),
      }, { state })!;
    });
    const other = store.acceptNativeRun(session.id, 'other-turn', input('other'), config, 0);
    resolved.push(seedNativeRun(store, other.id, ['queued'], { delivery: 'cancelled', stage: 'provider_cancelled', nativeSessionId: target.nativeSessionId, nativeTurnId: 'other-turn', nativeMessageId: 'other-receipt' }, { state: 'interrupted' })!);
    const backend = new FakeProtocolBackend(store), runtime = new FakeRuntime(), send = dispatcher(store, backend, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());
    send.kick();
    const outcome = (type: string, revision: number, commandId?: string): NativeWorkbenchEvent => ({
      ...makeEvent(session.id, revision, type, ''), nativeTurnId: target.turnId,
      data: { nativeSessionId: target.nativeSessionId, outcomeRevision: revision, ...(commandId ? { commandId } : {}) },
    });
    backend.emit(session.id, { type: 'events', events: [outcome('run_cancelled', 1, steer.commandId), outcome('run_cancelled', 1)] });
    expect(store.getRun(owner.id)).toMatchObject({ state: 'interrupted', native: { stage: 'provider_cancelled' } });
    const receipt = { ...makeEvent(session.id, 4, 'user_message_chunk', steer.prompt), nativeTurnId: target.turnId, data: { commandId: steer.commandId } };
    // Reopen follows the receipt in the delivered batch, while the old steer outcome is cached.
    backend.emit(session.id, { type: 'events', events: [receipt, outcome('native_turn_reopened', 2)] });
    for (const run of [owner, steer]) expect(store.getRun(run.id)).toMatchObject({ state: 'running', native: { delivery: 'observed', stage: 'executing', attempt: 1 } });
    backend.emit(session.id, { type: 'events', events: [outcome('run_failed', 1), outcome('run_cancelled', 1, steer.commandId)] });
    for (const run of [owner, steer]) expect(store.getRun(run.id).state).toBe('running');
    backend.emit(session.id, { type: 'events', events: [outcome('run_completed', 3)] });
    for (const run of [owner, steer]) expect(store.getRun(run.id).state).toBe('completed');
    // A restart replays a corrected end that is still a cancellation: the cancelled Run stays as it is.
    backend.emit(session.id, { type: 'events', events: [{ ...outcome('run_cancelled', 2), nativeTurnId: 'other-turn' }] });
    for (const before of resolved) expect(store.getRun(before.id)).toEqual(before);
    expect(backend.sendCount).toBe(0);
  });

  it.each([
    { type: 'run_failed', state: 'failed', delivery: 'failed', stage: 'provider_failed' },
    { type: 'run_completed', state: 'completed', delivery: 'observed', stage: 'completed' },
  ] as const)('restores a retracted $type without resending or overriding a user stop', ({ type, state, delivery, stage }) => {
    const { store, project, workspace } = setup();
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude', nativeSessionId: 'chat-1', mode: 'agent' });
    const target = { nativeSessionId: 'chat-1', turnId: 'turn-1' };
    const run = store.acceptNativeRun(session.id, 'owner', input('work'), config, 0);
    seedNativeRun(store, run.id, ['queued'], { delivery: 'observed', stage: 'executing', nativeSessionId: target.nativeSessionId, nativeTurnId: target.turnId,
      nativeMessageId: 'receipt', attempt: 1, timings: { inputSentAt: 1, observedAt: 2, completedAt: 3, interruptedAt: 4 } }, { state: 'running' });
    const backend = new FakeProtocolBackend(store), runtime = new FakeRuntime(), send = dispatcher(store, backend, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());
    send.kick();
    const outcome = (eventType: string, revision: number, turnId = target.turnId): NativeWorkbenchEvent => ({
      ...makeEvent(session.id, revision, eventType, ''), nativeTurnId: turnId,
      data: { nativeSessionId: target.nativeSessionId, outcomeRevision: revision, error: 'old failure' },
    });
    // A newer ordinary result cannot undo a settled run; only a scoped, newer retraction can.
    backend.emit(session.id, { type: 'events', events: [outcome(type, 1)] });
    expect(store.getRun(run.id)).toMatchObject({ state, native: { delivery, stage } });
    backend.emit(session.id, { type: 'events', events: [outcome('run_completed', 2), outcome('native_turn_reopened', 1)] });
    expect(store.getRun(run.id).state).toBe(state);
    backend.emit(session.id, { type: 'events', events: [{ ...outcome('native_turn_reopened', 3), data: { nativeSessionId: 'other-chat', outcomeRevision: 3 } }] });
    expect(store.getRun(run.id).state).toBe(state);
    backend.emit(session.id, { type: 'events', events: [outcome('native_turn_reopened', 3)] });
    expect(store.getRun(run.id)).toMatchObject({ state: 'running', native: { delivery: 'observed', stage: 'executing', attempt: 1,
      timings: { inputSentAt: 1, observedAt: 2 } } });
    expect(store.getRun(run.id).native!.timings?.completedAt).toBeUndefined();
    expect(store.getRun(run.id).native!.timings?.interruptedAt).toBeUndefined();
    expect(store.getRun(run.id).error).toBeUndefined();
    const reopened = store.getRun(run.id);
    backend.emit(session.id, { type: 'events', events: [outcome('native_turn_reopened', 3), outcome(type, 1)] });
    expect(store.getRun(run.id)).toEqual(reopened);
    backend.emit(session.id, { type: 'events', events: [outcome('run_completed', 4)] });
    expect(store.getRun(run.id)).toMatchObject({ state: 'completed', native: { delivery: 'observed', stage: 'completed' } });
    // A caught-up journal batch can contain both the retraction and its corrected final result.
    backend.emit(session.id, { type: 'events', events: [outcome('run_failed', 6), outcome('native_turn_reopened', 5)] });
    expect(store.getRun(run.id)).toMatchObject({ state: 'failed', native: { delivery: 'failed', stage: 'provider_failed' } });

    const stopped = store.acceptNativeRun(session.id, 'stopped', input('stopped work'), config, 0);
    seedNativeRun(store, stopped.id, ['queued'], { delivery, stage, nativeSessionId: target.nativeSessionId, nativeTurnId: 'stopped-turn', nativeMessageId: 'stopped-receipt' }, { state });
    saveStopReceipt(store, session.id, { request: { requestId: 'stop-1', nativeSessionId: target.nativeSessionId, turnId: 'stopped-turn' }, operation: 'stop', state: 'completed', createdAt: '', runId: stopped.id });
    const beforeStop = store.getRun(stopped.id);
    backend.emit(session.id, { type: 'events', events: [outcome('native_turn_reopened', 2, 'stopped-turn')] });
    expect(store.getRun(stopped.id)).toEqual(beforeStop);
    expect(backend.sendCount).toBe(0);
  });

  it('keeps an unconfirmed protocol delivery fenced after restart without replay', async () => {
    const { store, project, workspace } = setup();
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', backendProfileId: 'local', nativeSessionId: 'thread-1', model: 'codex', mode: 'default', approval: 'on-request' });
    const run = store.acceptNativeRun(session.id, 'unknown-protocol-command', input('apply a change'), { model: 'codex', mode: 'default', approval: 'on-request' }, 0);
    seedNativeRun(store, run.id, ['queued'], { delivery: 'dispatching', backendId: 'codex', nativeSessionId: 'thread-1' }, { state: 'interrupted' });
    store.recoverInterruptedRuns();
    expect(store.getRun(run.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain' } });
    const backend = new FakeProtocolBackend(store), runtime = new FakeRuntime(), send = dispatcher(store, backend, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await pause(20);
    expect(backend.sendCount).toBe(0);
    expect(store.getRun(run.id).native?.delivery).toBe('uncertain');
  });

  it('holds new deliveries while draining and blocks a restart only on turns it would end', async () => {
    const { store, project, createSession, accept, workspace, makeRuntime } = setup();
    const runtime = makeRuntime(), native = new FakeNative(store), send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());
    const running = (backendId: 'codex' | 'dsh') => {
      const session = store.createSession({ projectId: project.id, kind: 'native', backendId, nativeSessionId: `${backendId}-chat`, model: config.model, mode: config.mode });
      const run = accept(session.id, `${backendId}-turn`, 'keep working');
      seedNativeRun(store, run.id, ['queued'], { delivery: 'observed', stage: 'executing', nativeMessageId: `${backendId}-receipt`, nativeTurnId: `${backendId}-turn` }, { state: 'running' });
      return session;
    };
    running('codex');
    const dsh = running('dsh');
    expect(send.restartability()).toMatchObject({ restartable: false, blockers: [{ sessionId: dsh.id, backendId: 'dsh', reason: 'turn' }] });

    send.drain(true);
    const session = createSession(), held = accept(session.id, 'held-by-drain', '/clear');
    send.kick();
    await pause(20);
    expect(store.getRun(held.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued' } });
    expect(native.writes).toEqual([]);
    send.drain(false);
    await until(() => store.getRun(held.id).state === 'completed', 'delivery once the drain is lifted');
    expect(native.writes).toEqual([{ sessionId: session.id, text: '/clear' }]);

    // Drains are per holder: one holder letting go leaves the other's in place.
    send.drain(true, 'a'); send.drain(true, 'b');
    send.drain(false, 'a');
    expect(send.restartability().draining).toBe(true);
    send.drain(false, 'b');
    expect(send.restartability().draining).toBe(false);

    // An archived session's write in flight still blocks a restart.
    const archived = createSession(), inFlight = accept(archived.id, 'archived-in-flight', 'hello');
    seedNativeRun(store, inFlight.id, ['queued'], { delivery: 'dispatching', stage: 'dispatching', timings: { dispatchAt: Date.now() } }, { state: 'queued' });
    store.updateSession(archived.id, { archivedAt: new Date().toISOString() });
    expect(send.restartability().blockers.some(item => item.sessionId === archived.id && item.reason === 'delivery')).toBe(true);

    // Admitted before the drain, still waiting for the conversation's lock when it began: not written.
    const lock = deferred(), locked = runtime.withSession.bind(runtime);
    runtime.withSession = async (id, action) => { await lock.promise; return locked(id, action); };
    const waiting = createSession(), admitted = accept(waiting.id, 'admitted-before-drain', '/compact');
    send.kick();
    send.drain(true);
    lock.resolve();
    await pause(20);
    expect(store.getRun(admitted.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued' } });
    expect(native.writes).toHaveLength(1);
    send.drain(false);
    await until(() => store.getRun(admitted.id).state === 'completed', 'the admitted run once the drain is lifted');
    expect(native.writes.at(-1)).toEqual({ sessionId: waiting.id, text: '/compact' });
  });
});
