// Split from dispatch.test.ts — targeted stop lifecycle and durable recovery.
// Shared FakeNative/FakeRuntime/setup/seed helpers live in tests/helpers/dispatch-harness.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import type { NativeDeliveryState, NativeStatus, NativeWorkbenchEvent, Session, TerminalInfo } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { NativeDispatcher, type DispatchObservation, type NativeDispatcherBackend } from './dispatch.js';
import { turnMetaId } from '../journal/ingest.js';
import { registerNativeRoutes } from '../routes/native.js';
import type { RouteDeps } from '../routes/deps.js';
import { pendingStopWrite, readStopReceipt, saveStopReceipt, streamedStops } from './stop-receipt.js';
import type { NativeBackendTraits, NativeInterruptOptions, NativeInterruptOutcome } from '../backends/types.js';
import { SERVER_BUDGET, WORKBENCH_APPEARANCE_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { seedNativeRun } from '../store/testing.js';

import { input, until, deferred, makeEvent, FakeNative, setup, saveNativeTerminal, seedDeliveredRun, dispatcher, nowForTest } from '../../../../tests/helpers/dispatch-harness.js';

describe('Targeted stop lifecycle and durable recovery', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  it('persists stop identity and refuses a delayed request for a different task', async () => {
    const { store, createSession, workspace, makeRuntime } = setup();
    const session = createSession();
    const backend = new FakeNative(store);
    const stop = { requestId: 'stop-once', nativeSessionId: session.cursorSessionId!, turnId: 'first' };
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: stop.nativeSessionId, turnId: 'first' } };
    let dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      await dispatcher.interrupt(session.id, stop);
      expect(backend.interruptCalls).toBe(1);
      await dispatcher.close();
      dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
      backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: stop.nativeSessionId, turnId: 'second' } };
      await dispatcher.interrupt(session.id, stop);
      expect(backend.interruptCalls).toBe(1);
      await expect(dispatcher.interrupt(session.id, { ...stop, requestId: 'delayed-first' })).rejects.toMatchObject({ code: 'NATIVE_STOP_TARGET_CHANGED' });
      await expect(dispatcher.interrupt(session.id, { ...stop, turnId: 'second' })).rejects.toMatchObject({ code: 'NATIVE_STOP_CONFLICT' });
      expect(backend.interruptCalls).toBe(1);
    } finally { await dispatcher.close(); store.close(); }
  });

  it('tells queue readers when a stop is over, though no run or provider status changes with it', async () => {
    const { store, createSession, workspace, makeRuntime } = setup();
    const session = createSession();
    const backend = new FakeNative(store);
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: session.cursorSessionId!, turnId: 'running' } };
    const dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    const held: (string | undefined)[] = [];
    const off = dispatcher.watchPhase(session.id, () => { held.push(dispatcher.queue(session.id, backend.currentStatus).held?.reason); });
    backend.interruptOperation = async () => { backend.currentStatus = { phase: 'idle' }; };
    try {
      await dispatcher.interrupt(session.id, { requestId: 'stop-read', nativeSessionId: session.cursorSessionId!, turnId: 'running' });
      await until(() => held.length > 0 && held.at(-1) === undefined, 'the end of the stop reaches queue readers');
      expect(held).toContain('stopping');
    } finally { off(); await dispatcher.close(); store.close(); }
  });

  it('interrupts the provider turn for a specific run once, including a retry after that run ends', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), backend = new FakeNative(store);
    const target = { nativeSessionId: session.cursorSessionId!, turnId: 'call-turn' };
    const run = accept(session.id, 'call', 'agent call');
    seedDeliveredRun(store, session, run.id, 'observed', { epoch: 8 });
    seedNativeRun(store, run.id, ['observed'], { nativeTurnId: target.turnId });
    backend.currentStatus = { phase: 'busy', activeTurn: target };
    const dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      await dispatcher.interruptRun(session.id, run.id);
      expect(store.getRun(run.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'cancelled' } });
      expect(backend.interruptOptions).toEqual([
        expect.objectContaining({ expectedStop: expect.objectContaining(target) }),
      ]);
      backend.currentStatus = { phase: 'busy', activeTurn: { ...target, turnId: 'user-turn' } };
      await dispatcher.interruptRun(session.id, run.id);
      expect(backend.interruptCalls).toBe(1);
    } finally { await dispatcher.close(); store.close(); }
  });

  it.each(['same terminal instance', 'matching legacy turn id'])('stops the observed run using %s when the structured turn is absent, even after terminal epoch bumps', async evidence => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), backend = new FakeNative(store);
    const run = accept(session.id, 'call', 'agent call');
    const delivered = seedDeliveredRun(store, session, run.id, 'observed', { epoch: 8 });
    backend.currentStatus = { phase: 'attention' };
    const dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      await expect(dispatcher.interruptRun(session.id, run.id)).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
      expect(backend.interruptCalls).toBe(0);

      seedNativeRun(store, run.id, ['observed'], { nativeTurnId: 'call-turn' });
      // Opening/closing the terminal drawer bumps epoch on the same terminal; a live browser owner still blocks,
      // while releasing the drawer restores stop eligibility without requiring epoch equality.
      saveNativeTerminal(store, store.getSession(session.id), 'running', 9);
      store.updateTerminal(delivered.native!.terminalId!, { ownerId: 'user' });
      if (evidence === 'matching legacy turn id') backend.currentStatus = { phase: 'attention', activeTurnId: 'call-turn' };
      await expect(dispatcher.interruptRun(session.id, run.id)).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
      expect(backend.interruptCalls).toBe(0);
      store.updateTerminal(delivered.native!.terminalId!, { ownerId: undefined, epoch: 10 });

      await dispatcher.interruptRun(session.id, run.id);
      expect(store.getRun(run.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'cancelled' } });
      expect(backend.interruptOptions).toEqual([
        expect.objectContaining({ expectedStop: expect.objectContaining({ nativeSessionId: session.cursorSessionId, terminalId: delivered.native?.terminalId, terminalEpoch: 10 }) }),
      ]);
      expect(backend.interruptOptions[0]?.expectedStop).not.toHaveProperty('turnId');
    } finally { await dispatcher.close(); store.close(); }
  });

  it('rejects a run stop when a different turn starts before the stop acquires the session lock', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), backend = new FakeNative(store);
    const target = { nativeSessionId: session.cursorSessionId!, turnId: 'call-turn' };
    const run = accept(session.id, 'call', 'agent call');
    seedDeliveredRun(store, session, run.id, 'observed', { epoch: 8 });
    seedNativeRun(store, run.id, ['observed'], { nativeTurnId: target.turnId });
    backend.currentStatus = { phase: 'busy', activeTurn: target };
    const runtime = makeRuntime(), entered = deferred(), gate = deferred();
    runtime.withSession = async (_id, action) => {
      entered.resolve();
      await gate.promise;
      return await action();
    };
    const dispatcher = new NativeDispatcher(store, backend, runtime, workspace as never);
    try {
      const stopped = expect(dispatcher.interruptRun(session.id, run.id)).rejects.toMatchObject({ code: 'NATIVE_STOP_TARGET_CHANGED' });
      await Promise.race([entered.promise, stopped]);
      backend.currentStatus = { phase: 'busy', activeTurn: { ...target, turnId: 'user-turn' } };
      gate.resolve();
      await stopped;
      expect(backend.interruptCalls).toBe(0);
    } finally { gate.resolve(); await dispatcher.close(); store.close(); }
  });

  it('rejects conflicting in-flight stop identities before the durable receipt is written', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), backend = new FakeNative(store), gate = deferred();
    const runtime = makeRuntime();
    runtime.withSession = async (_id, action) => { await gate.promise; return await action(); };
    const stop = { requestId: 'inflight-stop', nativeSessionId: session.cursorSessionId!, turnId: 'original' };
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: stop.nativeSessionId, turnId: stop.turnId } };
    const dispatcher = new NativeDispatcher(store, backend, runtime, workspace as never);
    const submit = () => accept(session.id, 'followup-one', '/clear');
    try {
      const first = dispatcher.interruptAndSend(session.id, 'followup-one', submit, stop, 'payload-one');
      await expect(dispatcher.interruptAndSend(session.id, 'followup-two', () => accept(session.id, 'followup-two', 'other'), stop, 'payload-two')).rejects.toMatchObject({ code: 'NATIVE_STOP_CONFLICT' });
      await expect(dispatcher.interruptAndSend(session.id, 'followup-one', submit, { ...stop, turnId: 'different' }, 'payload-one')).rejects.toMatchObject({ code: 'NATIVE_STOP_CONFLICT' });
      await expect(dispatcher.interruptAndSend(session.id, 'followup-one', submit, stop, 'changed-payload')).rejects.toMatchObject({ code: 'NATIVE_STOP_CONFLICT' });
      const duplicate = dispatcher.interruptAndSend(session.id, 'followup-one', submit, stop, 'payload-one');
      gate.resolve();
      expect((await duplicate).id).toBe((await first).id);
      expect(backend.interruptCalls).toBe(1);
      expect(store.findRunByCommand(session.id, 'followup-two')).toBeUndefined();
    } finally { gate.resolve(); await dispatcher.close(); store.close(); }
  });

  it('settles only the stopped turn and keeps released or other-turn unknown messages unchanged', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), backend = new FakeNative(store);
    store.updateSession(session.id, { terminalId: `terminal-${session.id}` });
    saveNativeTerminal(store, store.getSession(session.id));
    const stop = { requestId: 'precise-stop', nativeSessionId: session.cursorSessionId!, turnId: 'current' };
    const current = accept(session.id, 'current', 'current input');
    const other = accept(session.id, 'other', 'other input');
    const released = accept(session.id, 'released', 'released input');
    for (const run of [current, other, released]) seedNativeRun(store, run.id, ['queued'], {
      delivery: 'uncertain', nativeSessionId: stop.nativeSessionId, nativeTurnId: run === current ? stop.turnId : 'older',
      ...(run === released ? { queueReleasedAt: new Date().toISOString() } : {}),
    }, { state: 'interrupted' });
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: stop.nativeSessionId, turnId: stop.turnId } };
    const dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      await dispatcher.interrupt(session.id, stop);
      expect(store.getRun(current.id).native?.delivery).toBe('cancelled');
      expect(store.getRun(other.id).native?.delivery).toBe('uncertain');
      expect(store.getRun(released.id).native).toMatchObject({ delivery: 'uncertain', queueReleasedAt: expect.any(String) });
      expect(backend.interruptCalls).toBe(1);
    } finally { await dispatcher.close(); store.close(); }
  });

  it('recovers an exact stopped target after restart before accepting its immutable replacement once', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), old = accept(session.id, 'original', 'original input');
    store.updateSession(session.id, { terminalId: `terminal-${session.id}` });
    saveNativeTerminal(store, store.getSession(session.id));
    const stop = { requestId: 'persistent-followup-stop', nativeSessionId: session.cursorSessionId!, turnId: 'original-turn' };
    seedNativeRun(store, old.id, ['queued'], { delivery: 'uncertain', nativeSessionId: stop.nativeSessionId, nativeTurnId: stop.turnId }, { state: 'interrupted' });
    let safe = false;
    const backend = Object.assign(new FakeNative(store), { canReleaseInput: async () => safe });
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: stop.nativeSessionId, turnId: stop.turnId } };
    backend.interruptOperation = async () => { throw new Error('response lost after Stop'); };
    let dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    const submit = () => accept(session.id, 'replacement', '/clear');
    try {
      await expect(dispatcher.interruptAndSend(session.id, 'replacement', submit, stop, 'original-payload')).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
      await dispatcher.close();
      dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
      await expect(dispatcher.interruptAndSend(session.id, 'replacement', submit, stop, 'changed-payload')).rejects.toMatchObject({ code: 'NATIVE_STOP_CONFLICT' });
      backend.currentStatus = { phase: 'idle' };
      await expect(dispatcher.interruptAndSend(session.id, 'replacement', submit, stop, 'original-payload')).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
      // Even a precise end does not prove the composer/CLI queue is empty.
      backend.events = [{ ...makeEvent(session.id, 1, 'run_cancelled', ''), nativeTurnId: stop.turnId, data: { nativeSessionId: stop.nativeSessionId } }];
      await expect(dispatcher.interruptAndSend(session.id, 'replacement', submit, stop, 'original-payload')).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
      expect(store.findRunByCommand(session.id, 'replacement')).toBeUndefined();
      safe = true;
      const result = await dispatcher.interruptAndSend(session.id, 'replacement', submit, stop, 'original-payload');
      const duplicate = await dispatcher.interruptAndSend(session.id, 'replacement', submit, stop, 'original-payload');
      expect(duplicate.id).toBe(result.id);
      expect(store.getRun(old.id).native?.delivery).toBe('cancelled');
      expect(backend.interruptCalls).toBe(1);
      await until(() => backend.writes.length === 1, 'the replacement to run after the old target settled');
      expect(backend.writes).toEqual([{ sessionId: session.id, text: '/clear' }]);
    } finally { await dispatcher.close(); store.close(); }
  });

  it.each([
    { outcome: { kind: 'interrupted', turnId: 'plugin-turn' }, delivery: 'observed', state: 'interrupted', stage: 'provider_cancelled' },
    { outcome: { kind: 'already_ended', turnId: 'plugin-turn', status: 'failed', error: 'native error' }, delivery: 'observed', state: 'failed', stage: 'provider_failed' },
    { outcome: { kind: 'interrupted', turnId: 'plugin-turn' }, delivery: 'observed', state: 'completed', stage: 'completed' },
    { outcome: { kind: 'interrupted' }, delivery: 'input_sent', state: 'interrupted', stage: 'interrupted' },
    { outcome: { kind: 'input_retracted' }, delivery: 'preparing', state: 'cancelled', stage: 'cancelled' },
  ] as const)('settles a plugin stop with $outcome.kind from $delivery to $state', async ({ outcome, delivery, state, stage }) => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession();
    const run = accept(session.id, 'original', 'old task');
    const turnId = 'turnId' in outcome ? outcome.turnId : undefined;
    const stop = { requestId: 'plugin-stop', nativeSessionId: session.nativeSessionId!, ...(turnId ? { turnId } : {}) };
    if (delivery === 'preparing') {
      store.updateSession(session.id, { terminalId: `terminal-${session.id}` });
      saveNativeTerminal(store, store.getSession(session.id));
      seedNativeRun(store, run.id, ['queued'], { delivery });
    } else {
      seedDeliveredRun(store, session, run.id, delivery, { receipt: Boolean(turnId) });
      if (turnId) seedNativeRun(store, run.id, [delivery], { nativeTurnId: turnId });
    }
    const appendEnd = (target: string, status: string, at: string, error?: string) => store.journal.append(session.id, [{
      kind: 'meta.turn_ended', nativeId: turnMetaId(target, 'ended'), turnId: target, payload: { turnId: target, status, error }, at,
    }]);
    const endTurn = vi.fn(async (_sessionId: string, target: string, status: string, at: string, error?: string) => {
      appendEnd(target, status, at, error);
    });
    const backend = Object.assign(new FakeNative(store), {
      traits: () => ({ stopKeepsPendingInput: true }),
      interrupt: async (_session: Session, options?: NativeInterruptOptions): Promise<NativeInterruptOutcome> => {
        backend.interruptCalls++;
        options?.onConfirmed?.(outcome);
        expect(readStopReceipt(store, session.id, stop)).toMatchObject({ state: 'pending', outcome });
        if (state === 'completed') appendEnd(turnId!, 'completed', new Date().toISOString());
        backend.setStatus(session.id, { phase: 'idle' });
        return outcome;
      },
      endTurn,
      turnEndEvents: (_sessionId: string, [target]: string[]) => {
        const end = store.journal.entity(session.id, turnMetaId(target, 'ended'));
        if (!end) return [];
        const { status, error } = end.payload as { status: string; error?: string };
        const type = status === 'failed' ? 'run_failed' : status === 'completed' ? 'run_completed' : 'run_cancelled';
        return [{ ...makeEvent(session.id, end.seq, type, ''),
          nativeTurnId: target, data: { nativeSessionId: stop.nativeSessionId, error } }];
      },
    });
    backend.currentStatus = { phase: 'busy', ...(turnId ? { activeTurn: { nativeSessionId: stop.nativeSessionId, turnId } } : {}) };
    const dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      const settled = await dispatcher.interrupt(session.id, stop);
      expect(settled).toMatchObject({ id: run.id, state, native: { stage } });
      if (outcome.kind === 'already_ended') expect(settled?.error).toBe(outcome.error);
      if (turnId && state !== 'completed') {
        expect(endTurn).toHaveBeenCalledExactlyOnceWith(session.id, turnId, outcome.kind === 'already_ended' ? 'failed' : 'cancelled',
          expect.any(String), outcome.kind === 'already_ended' ? outcome.error : undefined);
      } else {
        expect(endTurn).not.toHaveBeenCalled();
      }
      expect(await dispatcher.interrupt(session.id, stop)).toEqual(settled);
      expect(backend.interruptCalls).toBe(1);
    } finally { await dispatcher.close(); store.close(); }
  });

  it.each(['matching', 'other-turn', 'budget-exhausted'] as const)('extends only a protocol receipt for the stopped turn (%s)', async mode => {
    const matching = mode !== 'other-turn';
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { nativeSessionId: 'chat' });
    const run = accept(session.id, 'original', 'work');
    seedDeliveredRun(store, session, run.id, 'observed', { epoch: 8 });
    seedNativeRun(store, run.id, ['observed'], { nativeSessionId: 'chat', nativeTurnId: 'turn' });
    const backend = new FakeNative(store);
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: 'chat', turnId: 'turn' } };
    const soft = deferred();
    backend.interrupt = async (_session, options) => {
      options?.onAccepted?.({ nativeSessionId: 'chat', turnId: matching ? 'turn' : 'another-turn' });
      await soft.promise;
      if (!options?.signal?.aborted) backend.setStatus(session.id, { phase: 'idle' });
    };
    const teardown = deferred();
    const terminateRuntime = vi.fn(async () => {
      if (mode === 'budget-exhausted') await teardown.promise;
      backend.setStatus(session.id, { phase: 'idle' });
    });
    const dispatcher = new NativeDispatcher(store, Object.assign(backend, { terminateRuntime }), makeRuntime(), workspace as never);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const stop = dispatcher.interrupt(session.id, { requestId: 'stop', commandId: run.commandId }, () => {});
      void stop.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(SERVER_BUDGET.nativeSoftStopMs + 1);
      expect(terminateRuntime).toHaveBeenCalledTimes(matching ? 0 : 1);
      if (mode === 'budget-exhausted') {
        await vi.advanceTimersByTimeAsync(SERVER_BUDGET.nativeStopRuntimeMs - SERVER_BUDGET.nativeSoftStopMs);
        await expect(stop).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
        expect(store.getRun(run.id).state).toBe('interrupted');
        expect(dispatcher.blockage(store.getSession(session.id), backend.currentStatus)).toMatchObject({
          operation: 'release_input', actions: [{ kind: 'end-runtime' }],
        });
        return;
      }
      soft.resolve();
      await vi.advanceTimersByTimeAsync(200);
      await stop;
      expect(store.getRun(run.id).native?.diagnostic?.code === 'NATIVE_STOP_FORCED').toBe(!matching);
    } finally { soft.resolve(); teardown.resolve(); vi.useRealTimers(); await dispatcher.close(); store.close(); }
  });

  it.each(['pending', 'acknowledged', 'unreadable'] as const)('retires the stopped runtime before dispatching to a new one (%s)', async mode => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { nativeSessionId: 'chat' });
    const run = accept(session.id, 'original', 'work');
    seedDeliveredRun(store, session, run.id, 'observed', { epoch: 8 });
    seedNativeRun(store, run.id, ['observed'], { nativeSessionId: 'chat', nativeTurnId: 'turn' });
    const oldSoft = deferred();
    const teardown = deferred();
    const backend = new FakeNative(store);
    let unreadable = mode === 'unreadable';
    backend.currentStatus = unreadable ? { phase: 'idle' } : { phase: 'busy', activeTurn: { nativeSessionId: 'chat', turnId: 'turn' } };
    backend.argvInitialPrompt = false;
    backend.interruptOperation = () => mode === 'pending' ? oldSoft.promise : Promise.resolve();
    const terminateRuntime = vi.fn(async () => {
      await teardown.promise;
      unreadable = false;
      backend.setStatus(session.id, { phase: 'idle' });
    });
    const native = Object.assign(backend, {
      terminateRuntime,
      dispatchHold: () => unreadable ? 'attention' as const : undefined,
    });
    const dispatcher = new NativeDispatcher(store, native, makeRuntime(), workspace as never);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const stop = dispatcher.interrupt(session.id, { requestId: 'stop', commandId: run.commandId }, () => {});
      void stop.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(backend.interruptCalls).toBe(1);
      const queued = accept(session.id, 'next', 'after stop');
      dispatcher.kick(session.id);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(terminateRuntime).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: session.id }));
      expect(store.getRun(queued.id).native?.delivery).toBe('queued');
      expect(backend.writes).toEqual([]);
      teardown.resolve();
      await expect(stop).resolves.toMatchObject({ id: run.id, state: 'interrupted', native: { diagnostic: { code: 'NATIVE_STOP_FORCED' } } });
      expect(store.getSession(session.id).nativeSessionId).toBe('chat');
      oldSoft.resolve();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      await until(() => backend.writes.length > 0, 'the queued input to reach the new runtime');
      expect(backend.writes.map(write => write.text)).toEqual(['after stop']);
      expect(streamedStops(store, session.id)).toMatchObject([{ requestId: 'stop', state: 'stopped' }]);
    } finally {
      teardown.resolve();
      oldSoft.resolve();
      vi.useRealTimers();
      await dispatcher.close();
      store.close();
    }
  });

  it('releases a stopped Run while leaving a user-held terminal alone', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { nativeSessionId: 'chat' });
    const run = accept(session.id, 'original', 'work');
    const delivered = seedDeliveredRun(store, session, run.id, 'observed', { epoch: 8 });
    seedNativeRun(store, run.id, ['observed'], { nativeSessionId: 'chat', nativeTurnId: 'turn' });
    store.updateSession(session.id, { terminalHold: { since: new Date().toISOString() } });
    const terminateRuntime = vi.fn();
    const backend = Object.assign(new FakeNative(store), { terminateRuntime });
    const dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      const held = dispatcher.blockage(store.getSession(session.id), { phase: 'idle' });
      expect(held).toMatchObject({ operation: 'release_input', reason: 'stop_held_by_terminal', actions: [{ kind: 'return-after-terminal-exit' }] });
      expect(held?.target).toBeUndefined();
      await expect(dispatcher.interrupt(session.id, { requestId: 'stop', commandId: run.commandId }, () => {}))
        .resolves.toMatchObject({ id: run.id, state: 'interrupted', native: { diagnostic: { code: 'SESSION_IN_TERMINAL' } } });
      expect(streamedStops(store, session.id)).toMatchObject([{ requestId: 'stop', state: 'stopped' }]);
      expect(store.getSession(session.id).terminalId).toBe(delivered.native?.terminalId);
      const blocked = dispatcher.blockage(store.getSession(session.id), { phase: 'idle' });
      expect(blocked).toMatchObject({ id: held?.id, operation: 'release_input', reason: 'stop_held_by_terminal',
        target: { runId: run.id }, actions: [{ kind: 'return-after-terminal-exit', token: expect.any(String) }] });
      expect(() => dispatcher.assertTerminalInputRelease(store.getSession(session.id), blocked!.actions[0].token)).not.toThrow();
      expect(backend.interruptCalls).toBe(0);
      expect(terminateRuntime).not.toHaveBeenCalled();
    } finally { await dispatcher.close(); store.close(); }
  });

  it('versions the explicit runtime shutdown after a streamed stop could not retire its CLI', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { nativeSessionId: 'chat' });
    const run = accept(session.id, 'original', 'work');
    const delivered = seedDeliveredRun(store, session, run.id, 'observed', { epoch: 8 });
    seedNativeRun(store, run.id, ['observed'], { nativeSessionId: 'chat', nativeTurnId: 'turn' });
    const backend = new FakeNative(store);
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: 'chat', turnId: 'turn' } };
    backend.interruptOperation = () => Promise.reject(new Error('stop unconfirmed'));
    const terminateRuntime = vi.fn().mockRejectedValueOnce(new Error('shutdown unconfirmed')).mockResolvedValue(undefined);
    const dispatcher = new NativeDispatcher(store, Object.assign(backend, { terminateRuntime }), makeRuntime(), workspace as never);
    try {
      await expect(dispatcher.interrupt(session.id, { requestId: 'stop', commandId: run.commandId }, () => {}))
        .rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
      expect(store.getRun(run.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain' } });
      const blockage = () => dispatcher.blockage(store.getSession(session.id), backend.currentStatus);
      const old = blockage();
      expect(old).toMatchObject({ operation: 'release_input', reason: 'stop_release_unconfirmed', actions: [{ kind: 'end-runtime' }] });
      store.updateTerminal(delivered.native!.terminalId!, { epoch: 9 });
      await expect(dispatcher.endRuntimeForRelease(session.id, run.id, old!.actions[0].token)).rejects.toMatchObject({ code: 'NATIVE_INPUT_RELEASE_CHANGED' });
      expect(terminateRuntime).toHaveBeenCalledTimes(1);
      await expect(dispatcher.endRuntimeForRelease(session.id, run.id, blockage()!.actions[0].token)).resolves.toMatchObject({
        id: run.id, state: 'interrupted', native: { queueReleasedAt: expect.any(String), diagnostic: { code: 'NATIVE_STOP_FORCED' } },
      });
      expect(terminateRuntime).toHaveBeenCalledTimes(2);
      expect(store.getSession(session.id)).toMatchObject({ nativeSessionId: 'chat' });
      expect(blockage()).toBeNull();
    } finally { await dispatcher.close(); store.close(); }
  });

  it.each([true, false])('keeps stream acceptance separate from provider completion (streamed: %s)', async streamed => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { nativeSessionId: 'chat' });
    const run = accept(session.id, 'original', 'old task');
    seedDeliveredRun(store, session, run.id, 'observed');
    seedNativeRun(store, run.id, ['observed'], { nativeSessionId: 'chat', nativeTurnId: 'turn' });
    const stop = { requestId: 'stop', nativeSessionId: 'chat', turnId: 'turn' };
    const backend = Object.assign(new FakeNative(store), { requestInterrupt: vi.fn() }), gate = deferred();
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: 'chat', turnId: 'turn' } };
    backend.interruptOperation = async () => { await gate.promise; backend.setStatus(session.id, { phase: 'idle' }); };
    const send = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    const observed = vi.fn(() => streamedStops(store, session.id));
    const off = send.watchPhase(session.id, observed);
    const app = Fastify();
    registerNativeRoutes(app, { store, dispatch: send, nativeBackends: {
      capabilities: async () => ({ supportsInterrupt: true, supportsTargetedStop: true }),
    } } as unknown as RouteDeps);
    const reply = vi.fn();
    const url = `/api/sessions/${session.id}/cancel${streamed ? '?delivery=stream' : ''}`;
    try {
      const completion = app.inject({ method: 'POST', url, payload: stop }).then(response => { reply(response.statusCode, response.json()); });
      await until(() => backend.interruptCalls === 1, 'the provider stop to start');
      expect(backend.requestInterrupt).toHaveBeenCalledExactlyOnceWith(session.id);
      expect(store.getRun(run.id).state).toBe('running');
      if (streamed) {
        await until(() => reply.mock.calls.length === 1, 'the HTTP admission before the provider stops');
        expect(reply).toHaveBeenCalledWith(202, { accepted: true, requestId: stop.requestId });
        expect(streamedStops(store, session.id)).toMatchObject([{ requestId: stop.requestId, state: 'pending', runId: run.id }]);
        expect((await app.inject({ method: 'POST', url, payload: stop })).statusCode).toBe(202);
      } else expect(reply).not.toHaveBeenCalled();
      gate.resolve();
      await completion;
      if (streamed) await until(() => observed.mock.results.some(item => item.value?.[0]?.state === 'stopped'), 'the stop outcome to reach the control observer');
      else expect(reply).toHaveBeenCalledWith(200, { interrupted: true, run: expect.objectContaining({ id: run.id, state: 'interrupted' }) });
      expect(backend.interruptCalls).toBe(1);
    } finally { gate.resolve(); off(); await app.close(); await send.close(); store.close(); }
  });

  it('settles an interrupted Journal end that arrives before the named stop confirms', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { backendId: 'claude', nativeSessionId: 'chat' });
    const run = accept(session.id, 'original', 'work');
    seedDeliveredRun(store, session, run.id, 'observed');
    seedNativeRun(store, run.id, ['observed'], { nativeSessionId: 'chat', nativeTurnId: 'turn' });
    const stop = { requestId: 'stop', nativeSessionId: 'chat', turnId: 'turn' };
    const outcome = { kind: 'interrupted', turnId: 'turn', journaled: true } as const;
    const backend = Object.assign(new FakeNative(store), {
      interrupt: async (_session: Session, options?: NativeInterruptOptions) => {
        expect(readStopReceipt(store, session.id, stop)).toMatchObject({ attempted: true });
        expect(readStopReceipt(store, session.id, stop)?.outcome).toBeUndefined();
        backend.emit(session.id, { type: 'events', events: [{
          ...makeEvent(session.id, 2, 'run_cancelled', ''), nativeTurnId: 'turn',
          data: { commandId: run.commandId, nativeSessionId: 'chat', turnEndStatus: 'interrupted' },
        }] });
        expect(store.getRun(run.id)).toMatchObject({ state: 'interrupted', native: { stage: 'provider_cancelled' } });
        options?.onConfirmed?.(outcome);
        return outcome;
      },
    });
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: 'chat', turnId: 'turn' } };
    const send = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      await send.interrupt(session.id, stop, vi.fn());
      expect(streamedStops(store, session.id)).toMatchObject([{ requestId: 'stop', state: 'stopped', runId: run.id }]);
    } finally { await send.close(); store.close(); }
  });

  it('projects pending and recent stops and republishes an evicted result on replay', async () => {
    const { store, createSession, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { nativeSessionId: 'chat' });
    const first = { requestId: 'first', nativeSessionId: 'chat' };
    const pending = { requestId: 'pending', nativeSessionId: 'chat' };
    const createdAt = new Date().toISOString();
    const receipt = { streamed: true, operation: 'stop', createdAt };
    saveStopReceipt(store, session.id, { ...receipt, request: pending, state: 'pending', runCommandId: 'not-accepted-yet', awaitingRun: true });
    saveStopReceipt(store, session.id, { ...receipt, request: first, state: 'completed', result: 'stopped' });
    const cap = WORKBENCH_APPEARANCE_BUDGET.receiptsPerConnection;
    for (let index = 0; index < cap; index++) saveStopReceipt(store, session.id, {
      ...receipt, request: { ...first, requestId: `completed-${index}` }, state: 'completed', result: 'stopped',
    });
    const backend = new FakeNative(store);
    const send = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      expect(streamedStops(store, session.id)).toHaveLength(cap + 1);
      expect(streamedStops(store, session.id).map(item => item.requestId)).toContain('pending');
      expect(streamedStops(store, session.id).map(item => item.requestId)).not.toContain('first');
      store.updateSession(session.id, { terminalHold: { since: createdAt } });
      const accepted = vi.fn();
      await send.interrupt(session.id, first, accepted);
      expect(accepted).toHaveBeenCalledOnce();
      expect(streamedStops(store, session.id)).toContainEqual({ requestId: 'first', state: 'stopped' });
      expect(backend.interruptCalls).toBe(0);
    } finally { await send.close(); store.close(); }
  });

  it.each(['bound', 'epoch-bumped', 'other-turn', 'replaced-terminal', 'timeout', 'unidentified-end'] as const)('stops only the originating Run after its receipt (%s)', async scenario => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { nativeSessionId: 'chat' });
    const run = accept(session.id, 'first-message', 'work');
    seedDeliveredRun(store, session, run.id, 'input_sent', { receipt: false });
    seedNativeRun(store, run.id, ['input_sent'], { terminalEpoch: 12, nativeSessionId: 'chat' });
    const request = { requestId: 'early-stop', commandId: run.commandId };
    const backend = new FakeNative(store);
    backend.currentStatus = { phase: 'busy' };
    backend.interruptOperation = async () => { backend.setStatus(session.id, { phase: 'idle' }); };
    const driver = scenario === 'unidentified-end' ? Object.assign(backend, {
      interrupt: async (_session: Session, options?: NativeInterruptOptions): Promise<NativeInterruptOutcome> => {
        backend.interruptCalls++;
        const outcome = { kind: 'already_ended' } as const;
        options?.onConfirmed?.(outcome);
        return outcome;
      },
    }) : backend;
    const send = new NativeDispatcher(store, driver, makeRuntime(), workspace as never, { confirmationMs: scenario === 'timeout' ? 30 : 1500 });
    try {
      const admitted = vi.fn();
      const result = send.interrupt(session.id, request, admitted);
      const stops = scenario === 'bound' || scenario === 'epoch-bumped';
      const unconfirmed = scenario === 'timeout' || scenario === 'unidentified-end';
      const checked = stops ? expect(result).resolves.toMatchObject({ id: run.id, state: 'interrupted' })
        : expect(result).rejects.toMatchObject({ code: unconfirmed ? 'NATIVE_STOP_UNCONFIRMED' : 'NATIVE_STOP_TARGET_CHANGED' });
      expect(admitted).toHaveBeenCalledOnce();
      await until(() => backend.listeners.has(session.id), 'the Run observer');
      expect(backend.interruptCalls).toBe(0);
      if (scenario !== 'timeout') {
        if (scenario === 'epoch-bumped') saveNativeTerminal(store, store.getSession(session.id), 'running', 13);
        if (scenario === 'replaced-terminal') {
          const replacement = store.updateSession(session.id, { terminalId: `replacement-${session.id}` });
          saveNativeTerminal(store, replacement, 'running', 1);
        }
        backend.emit(session.id, { type: 'status', status: {
          phase: 'busy', activeTurn: { nativeSessionId: 'chat', turnId: scenario === 'other-turn' ? 'unrelated' : 'own-turn' },
        } });
        backend.emit(session.id, { type: 'events', events: [{
          ...makeEvent(session.id, 1, 'user_message_chunk', run.prompt), nativeTurnId: 'own-turn',
          data: { commandId: run.commandId, nativeSessionId: 'chat', content: { text: run.prompt } },
        }] });
      }
      await checked;
      expect(streamedStops(store, session.id)[0]?.state).toBe(stops ? 'stopped' : unconfirmed ? 'unconfirmed' : 'rejected');
      const replay = vi.fn();
      await send.interrupt(session.id, request, replay);
      expect(replay).toHaveBeenCalledOnce();
      expect(backend.interruptCalls).toBe(stops || scenario === 'unidentified-end' ? 1 : 0);
      if (scenario === 'bound') expect(backend.interruptOptions[0]?.expectedStop).toMatchObject({ turnId: 'own-turn', terminalEpoch: 12 });
      if (scenario === 'epoch-bumped') expect(backend.interruptOptions[0]?.expectedStop).toMatchObject({ turnId: 'own-turn', terminalEpoch: 13 });
      if (scenario === 'unidentified-end') expect(store.getRun(run.id)).toMatchObject({ state: 'running', native: { stage: 'stop_unconfirmed' } });
    } finally { await send.close(); store.close(); }
  });

  it('withdraws a command even if its HTTP Stop arrives before acceptance and before native session binding', async () => {
    const { store, project, accept, workspace, makeRuntime } = setup();
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', mode: 'agent' });
    const backend = new FakeNative(store);
    const send = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      const request = { requestId: 'early-stop', commandId: 'first-message' };
      const result = send.interrupt(session.id, request, vi.fn());
      const run = accept(session.id, request.commandId, 'never write this');
      send.kick(session.id);
      await expect(result).resolves.toMatchObject({ id: run.id, state: 'cancelled' });
      expect(streamedStops(store, session.id)).toMatchObject([{ state: 'input_retracted', requestId: request.requestId, runId: run.id }]);
      expect(backend.deliverCalls).toEqual([]);
      expect(backend.interruptCalls).toBe(0);
      expect(await send.interrupt(session.id, request, vi.fn())).toMatchObject({ id: run.id, state: 'cancelled' });
    } finally { await send.close(); store.close(); }
  });

  it.each(['same-terminal', 'epoch-bumped', 'replaced-terminal'] as const)('rechecks a persisted Run stop after restart (%s)', async mode => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { nativeSessionId: 'chat' });
    const run = accept(session.id, 'original', 'work');
    seedDeliveredRun(store, session, run.id, 'input_sent', { receipt: false });
    seedNativeRun(store, run.id, ['input_sent'], { terminalEpoch: 12, nativeSessionId: 'chat' });
    const backend = new FakeNative(store), request = { requestId: 'stop-before-restart', commandId: run.commandId };
    backend.currentStatus = { phase: 'busy' };
    const previous = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    const interrupted = previous.interrupt(session.id, request, vi.fn()).catch(() => undefined);
    await previous.close();
    await interrupted;
    expect(readStopReceipt(store, session.id, request)).toMatchObject({ awaitingRun: true, state: 'pending' });
    backend.interruptOperation = async () => { backend.setStatus(session.id, { phase: 'idle' }); };
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: 'chat', turnId: 'own-turn' } };
    seedNativeRun(store, run.id, ['input_sent'], { nativeTurnId: 'own-turn', nativeMessageId: 'first-input', delivery: 'observed' }, { state: 'running' });
    if (mode === 'epoch-bumped') store.updateTerminal(store.getSession(session.id).terminalId!, { epoch: 13 });
    if (mode === 'replaced-terminal') {
      const replacement = store.updateSession(session.id, { terminalId: `replacement-${session.id}` });
      saveNativeTerminal(store, replacement, 'running', 1);
    }
    const replaced = mode === 'replaced-terminal';
    const restarted = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      await until(() => streamedStops(store, session.id)[0]?.state === (replaced ? 'unconfirmed' : 'stopped'), 'the original Stop to settle after restart');
      expect(backend.interruptCalls).toBe(replaced ? 0 : 1);
      expect(store.getRun(run.id)).toMatchObject(replaced
        ? { state: 'running', native: { stage: 'stop_unconfirmed' } } : { state: 'interrupted' });
    } finally { await restarted.close(); store.close(); }
  });

  it('accepts a replacement once and holds it through a confirmed stop with a missing Journal end', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { nativeSessionId: 'chat' });
    const run = accept(session.id, 'old', 'old task');
    seedDeliveredRun(store, session, run.id, 'observed');
    seedNativeRun(store, run.id, ['observed'], { nativeSessionId: 'chat', nativeTurnId: 'turn' });
    const backend = Object.assign(new FakeNative(store), {
      interrupt: vi.fn(async (_session: Session, options?: NativeInterruptOptions) => {
        const outcome = { kind: 'interrupted', turnId: 'turn' } as const;
        backend.setStatus(session.id, { phase: 'idle' });
        options?.onConfirmed?.(outcome);
        return outcome;
      }),
      endTurn: vi.fn(async () => { throw new Error('Journal write failed'); }),
    });
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: 'chat', turnId: 'turn' } };
    const send = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      const stop = { requestId: 'stop-and-send', nativeSessionId: 'chat', turnId: 'turn' };
      const acceptReplacement = vi.fn(() => accept(session.id, 'replacement', 'next'));
      const admitted = vi.fn();
      const result = send.interruptAndSend(session.id, 'replacement', acceptReplacement, stop, 'same-payload', admitted);
      const replacement = store.findRunByCommand(session.id, 'replacement')!;
      expect(admitted).toHaveBeenCalledWith(expect.objectContaining({ id: replacement.id, native: expect.objectContaining({ stage: 'interrupt_pending' }) }));
      await expect(result).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
      expect(streamedStops(store, session.id)).toMatchObject([{ requestId: stop.requestId, state: 'unconfirmed', runId: run.id, replacementRunId: replacement.id }]);
      expect(pendingStopWrite(store, session.id)).toBe(true);
      expect(send.queue(session.id, backend.status(session.id)).held?.reason).toBe('recovering');
      expect(backend.deliverCalls).toEqual([]);
      expect(await send.interruptAndSend(session.id, 'replacement', acceptReplacement, stop, 'same-payload', admitted)).toMatchObject({ id: replacement.id });
      expect(backend.interrupt).toHaveBeenCalledOnce();
      expect(acceptReplacement).toHaveBeenCalledOnce();
    } finally { await send.close(); store.close(); }
  });

  it.each(['journal-failure', 'natural-completion', 'plugin-journal-failure'] as const)('keeps the durable stop order for %s', async scenario => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const plugin = scenario === 'plugin-journal-failure';
    const backendId = plugin ? 'cursor' : 'claude';
    const nativeSessionId = 'stop-chat', turnId = 'original-turn';
    const session = store.updateSession(createSession().id, { backendId, nativeSessionId });
    const run = accept(session.id, 'original', 'old task');
    seedDeliveredRun(store, session, run.id, 'observed');
    seedNativeRun(store, run.id, ['observed'], { nativeSessionId, nativeTurnId: turnId });
    const stop = { requestId: 'persistent-stop', nativeSessionId, turnId };
    const endId = turnMetaId(turnId, 'ended');
    const appendEnd = (status: 'completed' | 'cancelled') => store.journal.append(session.id, [{
      kind: 'meta.turn_ended', nativeId: endId, turnId: stop.turnId, payload: { turnId: stop.turnId, status }, at: new Date().toISOString(),
    }]);
    let writeFails = scenario !== 'natural-completion';
    const backend = Object.assign(new FakeNative(store), {
      canReleaseInput: async () => true,
      interrupt: async (_session: Session, options?: NativeInterruptOptions): Promise<NativeInterruptOutcome> => {
        backend.interruptCalls++;
        backend.setStatus(session.id, { phase: 'idle' });
        if (scenario === 'natural-completion') {
          appendEnd('completed');
          return { kind: 'already_ended', turnId: stop.turnId, status: 'completed' };
        }
        const outcome = { kind: 'interrupted', turnId: stop.turnId } as const;
        options?.onConfirmed?.(outcome);
        await backend.endTurn();
        return { ...outcome, journaled: true };
      },
      endTurn: async () => {
        if (writeFails) throw new Error('injected meta.turn_ended write failure');
        appendEnd('cancelled');
      },
      turnEndEvents: () => {
        const end = store.journal.entity(session.id, endId);
        if (!end) return [];
        const status = (end.payload as { status: string }).status;
        return [{ ...makeEvent(session.id, end.seq, status === 'completed' ? 'run_completed' : 'run_cancelled', ''),
          nativeTurnId: stop.turnId, data: { nativeSessionId: stop.nativeSessionId } }];
      },
    });
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: stop.nativeSessionId, turnId: stop.turnId } };
    let send = new NativeDispatcher(store, backend as never, makeRuntime(), workspace as never);
    const submit = vi.fn(() => accept(session.id, 'replacement', 'next task'));
    const replace = () => send.interruptAndSend(session.id, 'replacement', submit, stop, 'same-payload');
    try {
      if (writeFails) {
        await expect(replace()).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
        expect(readStopReceipt(store, session.id, stop)).toMatchObject({ state: 'pending', outcome: { kind: 'interrupted', turnId: stop.turnId } });
        expect(store.getRun(run.id).state).toBe('running');
        expect(store.journal.entity(session.id, endId)).toBeUndefined();
        expect(submit).not.toHaveBeenCalled();
        expect(backend.writes).toEqual([]);
        await send.close();
        send = new NativeDispatcher(store, backend as never, makeRuntime(), workspace as never);
        await expect(replace()).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
        writeFails = false;
      }
      const accepted = await replace();
      expect((await replace()).id).toBe(accepted.id);
      expect(submit).toHaveBeenCalledOnce();
      expect(backend.interruptCalls).toBe(1);
      expect(readStopReceipt(store, session.id, stop)?.state).toBe('completed');
      expect(store.getRun(run.id).state).toBe(scenario === 'natural-completion' ? 'completed' : 'interrupted');
      expect(store.journal.entity(session.id, endId)?.payload).toMatchObject({
        status: scenario === 'natural-completion' ? 'completed' : 'cancelled',
      });
      await until(() => backend.writes.length > 0, 'the replacement input');
      expect(backend.writes).toEqual([{ sessionId: session.id, text: 'next task' }]);
    } finally { await send.close(); store.close(); }
  });

  it('recovers a named run stop from its stored target when the driver had no active turn id', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'call', 'agent call');
    seedDeliveredRun(store, session, run.id, 'observed', { epoch: 8 });
    seedNativeRun(store, run.id, ['observed'], { nativeTurnId: 'call-turn' });
    const backend = Object.assign(new FakeNative(store), {
      traits: () => ({ stopKeepsPendingInput: true }),
      canReleaseInput: async (_session: Session, original: { id: string }) => original.id === run.id,
    });
    backend.currentStatus = { phase: 'attention' };
    backend.interruptOperation = async () => { throw new Error('stop receipt lost'); };
    const dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      await expect(dispatcher.interruptRun(session.id, run.id)).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
      backend.currentStatus = { phase: 'idle' };
      backend.events = [{ ...makeEvent(session.id, 1, 'run_cancelled', ''), nativeTurnId: 'call-turn', data: { nativeSessionId: session.cursorSessionId } }];
      await dispatcher.interruptRun(session.id, run.id);
      expect(backend.interruptCalls).toBe(1);
      expect(store.getRun(run.id).state).toBe('interrupted');
    } finally { await dispatcher.close(); store.close(); }
  });

  it('recovers a pending stop after an epoch bump on the same terminal, and rejects only a replacement terminal instance', async () => {
    const { store, createSession, workspace, makeRuntime } = setup();
    let session = createSession();
    session = store.updateSession(session.id, { terminalId: 'original-terminal' });
    const terminal = saveNativeTerminal(store, session);
    const stop = { requestId: 'old-process-stop', nativeSessionId: session.cursorSessionId!, turnId: 'original-turn', terminalId: terminal.id, terminalEpoch: terminal.epoch };
    const backend = new FakeNative(store);
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: stop.nativeSessionId, turnId: stop.turnId } };
    backend.interruptOperation = async () => { throw new Error('stop result lost'); };
    let dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      await expect(dispatcher.interrupt(session.id, stop)).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
      await dispatcher.close();
      dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
      // A different terminalId is a new CLI process and must reject recovery.
      const replaced = store.updateSession(session.id, { terminalId: 'replacement-terminal' });
      saveNativeTerminal(store, replaced, 'running', 1);
      backend.currentStatus = { phase: 'idle' };
      backend.events = [{ ...makeEvent(session.id, 1, 'run_cancelled', ''), nativeTurnId: stop.turnId, data: { nativeSessionId: stop.nativeSessionId } }];
      await expect(dispatcher.interrupt(session.id, stop)).rejects.toMatchObject({ code: 'NATIVE_STOP_TARGET_CHANGED' });
      // Same terminalId with a bumped epoch (e.g., mux reattach or viewer claim/release) still recovers cleanly.
      store.updateSession(session.id, { terminalId: terminal.id });
      store.updateTerminal(terminal.id, { epoch: terminal.epoch + 5 });
      await expect(dispatcher.interrupt(session.id, stop)).resolves.toBeUndefined();
      expect(backend.interruptCalls).toBe(1);
    } finally { await dispatcher.close(); store.close(); }
  });

  it('never repeats a stop whose provider response was lost', async () => {
    const { store, createSession, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { terminalId: 'original-terminal' });
    const terminal = saveNativeTerminal(store, session);
    const backend = new FakeNative(store);
    const stop = { requestId: 'stop-unknown', nativeSessionId: session.cursorSessionId!, turnId: 'original' };
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: stop.nativeSessionId, turnId: stop.turnId } };
    backend.interruptOperation = async () => { throw new Error('connection lost after stop'); };
    const dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      await expect(dispatcher.interrupt(session.id, stop)).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
      await expect(dispatcher.interrupt(session.id, stop)).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
      backend.currentStatus = { phase: 'offline' };
      store.saveTerminal({ ...terminal, state: 'exited' });
      await expect(dispatcher.interrupt(session.id, stop)).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
      backend.events = [{ ...makeEvent(session.id, 1, 'run_cancelled', ''), nativeTurnId: stop.turnId, data: { nativeSessionId: stop.nativeSessionId } }];
      await dispatcher.interrupt(session.id, stop);
      expect(backend.interruptCalls).toBe(1);
    } finally { await dispatcher.close(); store.close(); }
  });

  it('sends an unconfirmed stop again on a repeatable-stop backend only while its turn still runs', async () => {
    const { store, createSession, workspace, makeRuntime } = setup();
    const session = createSession(), backend = new FakeNative(store);
    backend.traits = () => ({ repeatableStop: true });
    const stop = { requestId: 'stop-unconfirmed', nativeSessionId: session.cursorSessionId!, turnId: 'original' };
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: stop.nativeSessionId, turnId: stop.turnId } };
    backend.interruptOperation = async () => { throw new AppError('NATIVE_INTERRUPT_UNCONFIRMED', 'the turn is still running', 409); };
    const dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      await expect(dispatcher.interrupt(session.id, stop)).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
      await expect(dispatcher.interrupt(session.id, stop)).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
      expect(backend.interruptCalls).toBe(2);
      backend.interruptOperation = async () => { backend.currentStatus = { phase: 'idle' }; };
      await dispatcher.interrupt(session.id, stop);
      expect(backend.interruptCalls).toBe(3);
      // Completed: a further retry replays the receipt and presses nothing.
      await dispatcher.interrupt(session.id, stop);
      expect(backend.interruptCalls).toBe(3);
    } finally { await dispatcher.close(); store.close(); }
  });

  it('settles a running turn and dispatches the queue when the stop has no turn id and a newer terminal epoch', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession();
    const session = store.updateSession(created.id, { terminalId: `terminal-${created.id}` });
    const active = accept(session.id, 'running-task', 'still running');
    seedDeliveredRun(store, session, active.id, 'observed', { timings: { busyAt: nowForTest(), firstOutputAt: nowForTest() } });
    seedNativeRun(store, active.id, ['observed'], { nativeTurnId: 'live-turn', terminalEpoch: 8 });
    const bound = store.getSession(session.id);
    const terminal = store.getTerminal(bound.terminalId!);
    const live = store.updateTerminal(terminal.id, { epoch: terminal.epoch + 9 });
    const queued = accept(session.id, 'queued-next', 'send the next one');
    const stop = { requestId: 'stop-without-turn', nativeSessionId: bound.nativeSessionId!, terminalId: live.id, terminalEpoch: live.epoch };
    const ended: Array<{ turnId: string; status: string }> = [];
    const native = Object.assign(new FakeNative(store), {
      endTurn: async (_sessionId: string, turnId: string, status: string) => { ended.push({ turnId, status }); },
    });
    native.setStatus(session.id, { phase: 'busy' });
    native.interruptOperation = async () => { native.setStatus(session.id, { phase: 'idle' }); };
    const send = dispatcher(store, native, makeRuntime(), workspace);
    try {
      expect(store.getRun(active.id).native?.terminalEpoch).toBe(8);
      expect(live.epoch).toBeGreaterThan(8);
      await send.sendQueuedNow(session.id, queued.id, stop);
      expect(store.getRun(active.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'cancelled', stage: 'interrupted' } });
      expect(ended).toEqual([{ turnId: 'live-turn', status: 'interrupted' }]);
      await until(() => native.writes.some(write => write.text === 'send the next one'), 'queued run dispatched');
    } finally { await send.close(); store.close(); }
  });

  it('confirms a plain streamed stop immediately when the driver stops but Journal end lags, then completes in background', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { backendId: 'codex', nativeSessionId: 'chat' });
    const run = accept(session.id, 'root', 'long task');
    seedDeliveredRun(store, session, run.id, 'observed');
    seedNativeRun(store, run.id, ['observed'], { nativeSessionId: 'chat', nativeTurnId: 'turn-1' });
    const steer = accept(session.id, 'steer-1', 'nudge');
    seedDeliveredRun(store, session, steer.id, 'observed');
    seedNativeRun(store, steer.id, ['observed'], { intent: 'steer', ownerRunId: run.id, nativeSessionId: 'chat', nativeTurnId: 'turn-1' });
    const stop = { requestId: 'stop-slow-journal', nativeSessionId: 'chat', turnId: 'turn-1' };
    const endId = turnMetaId('turn-1', 'ended');
    const journalGate = deferred();
    const writeEnd = () => store.journal.append(session.id, [{
      kind: 'meta.turn_ended', nativeId: endId, turnId: 'turn-1', payload: { turnId: 'turn-1', status: 'interrupted' }, at: new Date().toISOString(),
    }]);
    let endCalls = 0;
    const backend = Object.assign(new FakeNative(store), {
      terminateRuntime: vi.fn(async () => undefined),
      endTurn: vi.fn(async () => {
        endCalls += 1;
        if (endCalls === 1) {
          await journalGate.promise;
        }
        writeEnd();
      }),
      turnEndEvents: () => {
        const end = store.journal.entity(session.id, endId);
        if (!end) return [];
        return [{ ...makeEvent(session.id, end.seq, 'run_cancelled', ''), nativeTurnId: 'turn-1', data: { nativeSessionId: 'chat' } }];
      },
    });
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: 'chat', turnId: 'turn-1' } };
    backend.interruptOperation = async () => { backend.setStatus(session.id, { phase: 'idle' }); };
    const send = new NativeDispatcher(store, backend as never, makeRuntime(), workspace as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const admitted = vi.fn();
      const pending = send.interrupt(session.id, stop, admitted);
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(SERVER_BUDGET.nativeStopJournalMs + 50);
      await expect(pending).resolves.toMatchObject({ id: run.id, state: 'interrupted' });
      expect(admitted).toHaveBeenCalledOnce();
      expect(streamedStops(store, session.id)).toMatchObject([{ requestId: stop.requestId, state: 'stopped', runId: run.id }]);
      expect(store.getRun(run.id).state).toBe('interrupted');
      expect(store.getRun(steer.id).state).toBe('interrupted');
      expect(readStopReceipt(store, session.id, stop)).toMatchObject({ state: 'pending', result: 'stopped', outcome: { kind: 'interrupted', turnId: 'turn-1' } });
      expect(pendingStopWrite(store, session.id)).toBe(true);
      expect(backend.terminateRuntime).not.toHaveBeenCalled();

      // Once the slow Journal write finishes in the background, recovery finalizes the receipt.
      vi.useRealTimers();
      journalGate.resolve();
      await until(() => readStopReceipt(store, session.id, stop)?.state === 'completed', 'background journal recovery to complete the stop receipt');
      expect(pendingStopWrite(store, session.id)).toBe(false);
      expect(store.journal.entity(session.id, endId)).toBeDefined();
    } finally {
      vi.useRealTimers();
      journalGate.resolve();
      await send.close();
      store.close();
    }
  });

  it('escalates one-click stop to forced runtime retirement even after terminal epoch drifts during a long turn', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { nativeSessionId: 'chat' });
    const run = accept(session.id, 'long-turn', 'build android apk');
    const delivered = seedDeliveredRun(store, session, run.id, 'observed', { epoch: 3 });
    seedNativeRun(store, run.id, ['observed'], { nativeSessionId: 'chat', nativeTurnId: 'turn-1' });
    // Simulate opening and closing the terminal drawer multiple times during the turn (epoch 3 -> 11).
    store.updateTerminal(delivered.native!.terminalId!, { epoch: 11 });
    const queued = accept(session.id, 'next-msg', 'continue');

    const soft = deferred();
    const backend = new FakeNative(store);
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: 'chat', turnId: 'turn-1' } };
    backend.argvInitialPrompt = false;
    let sawAbort = false;
    backend.interrupt = async (_session, options) => {
      options?.signal?.addEventListener('abort', () => { sawAbort = true; });
      await soft.promise;
    };
    const terminateRuntime = vi.fn(async () => {
      backend.setStatus(session.id, { phase: 'idle' });
    });
    const dispatcher = new NativeDispatcher(store, Object.assign(backend, { terminateRuntime }), makeRuntime(), workspace as never);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const stop = {
        requestId: 'stop-after-drawer-drift',
        nativeSessionId: 'chat',
        turnId: 'turn-1',
        terminalId: delivered.native!.terminalId!,
        terminalEpoch: 11,
      };
      const pending = dispatcher.interrupt(session.id, stop, () => {});
      void pending.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(SERVER_BUDGET.nativeSoftStopMs + 50);
      await expect(pending).resolves.toMatchObject({
        id: run.id,
        state: 'interrupted',
        native: { diagnostic: { code: 'NATIVE_STOP_FORCED' } },
      });
      expect(sawAbort).toBe(true);
      expect(terminateRuntime).toHaveBeenCalledOnce();
      expect(streamedStops(store, session.id)).toMatchObject([{ requestId: stop.requestId, state: 'stopped' }]);
      expect(dispatcher.blockage(store.getSession(session.id), backend.currentStatus)).toBeNull();

      soft.resolve();
      vi.useRealTimers();
      await until(() => backend.writes.some(write => write.text === 'continue'), 'queued follow-up to dispatch after forced stop');
      expect(store.getRun(queued.id).native?.delivery).not.toBe('queued');
    } finally {
      soft.resolve();
      vi.useRealTimers();
      await dispatcher.close();
      store.close();
    }
  });

  it('credits a mid-stop event-loop stall below AwakeClock suspend gap so soft stop is not killed prematurely', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { nativeSessionId: 'chat' });
    const run = accept(session.id, 'stalled-stop', 'work');
    const delivered = seedDeliveredRun(store, session, run.id, 'observed', { epoch: 4 });
    seedNativeRun(store, run.id, ['observed'], { nativeSessionId: 'chat', nativeTurnId: 'turn-1' });

    const soft = deferred();
    const backend = new FakeNative(store);
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: 'chat', turnId: 'turn-1' } };
    backend.interrupt = async (_session, options) => {
      await soft.promise;
      if (!options?.signal?.aborted) {
        backend.setStatus(session.id, { phase: 'idle' });
      }
    };
    const terminateRuntime = vi.fn(async () => undefined);
    // Simulate a 5.4 s main-thread stall on the first soft-stop timer tick: AwakeClock (6 s gap threshold)
    // does not subtract it, so Date.now jumps +5.4 s on the first callback.
    let virtualNow = 1_000_000;
    const realDateNow = Date.now;
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => virtualNow);
    const originalSetTimeout = globalThis.setTimeout;
    const stalled = deferred();
    let firstTickStalled = false;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((cb: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      return originalSetTimeout(() => {
        if (!firstTickStalled && delay === 1_000) {
          firstTickStalled = true;
          virtualNow += 6_400; // 1 s scheduled + 5.4 s main-thread stall
          cb(...args);
          stalled.resolve();
          return;
        }
        virtualNow += Math.max(0, delay ?? 0);
        cb(...args);
      }, 1);
    }) as typeof setTimeout);
    const dispatcher = new NativeDispatcher(store, Object.assign(backend, { terminateRuntime }), makeRuntime(), workspace as never);
    try {
      const stop = {
        requestId: 'stop-with-stall',
        nativeSessionId: 'chat',
        turnId: 'turn-1',
        terminalId: delivered.native!.terminalId!,
        terminalEpoch: 4,
      };
      const pending = dispatcher.interrupt(session.id, stop, () => {});
      await stalled.promise;
      // Still inside soft-stop budget after crediting the stall — must NOT have escalated yet.
      expect(terminateRuntime).not.toHaveBeenCalled();
      soft.resolve();
      await expect(pending).resolves.toMatchObject({ id: run.id, state: 'interrupted' });
      expect(terminateRuntime).not.toHaveBeenCalled();
      expect(store.getRun(run.id).native?.diagnostic?.code).not.toBe('NATIVE_STOP_FORCED');
    } finally {
      soft.resolve();
      stalled.resolve();
      setTimeoutSpy.mockRestore();
      dateSpy.mockRestore();
      expect(Date.now).toBe(realDateNow);
      await dispatcher.close();
      store.close();
    }
  });

  it('gives a non-retirable plain streamed stop the full driver confirmation budget instead of aborting at 5 s', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { nativeSessionId: 'chat' });
    // Slash commands are excluded from forced runtime retirement (`mayRelease = false`).
    const run = accept(session.id, 'slash-cmd', '/summarize');
    const delivered = seedDeliveredRun(store, session, run.id, 'observed', { epoch: 2 });
    seedNativeRun(store, run.id, ['observed'], { nativeSessionId: 'chat', nativeTurnId: 'turn-slash', slashCommand: true });

    const soft = deferred();
    const backend = new FakeNative(store);
    backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: 'chat', turnId: 'turn-slash' } };
    let aborted = false;
    backend.interrupt = async (_session, options) => {
      options?.signal?.addEventListener('abort', () => { aborted = true; });
      await soft.promise;
      if (!options?.signal?.aborted) {
        backend.setStatus(session.id, { phase: 'idle' });
      }
    };
    const terminateRuntime = vi.fn(async () => undefined);
    const dispatcher = new NativeDispatcher(store, Object.assign(backend, { terminateRuntime }), makeRuntime(), workspace as never);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const stop = {
        requestId: 'stop-slash',
        nativeSessionId: 'chat',
        turnId: 'turn-slash',
        terminalId: delivered.native!.terminalId!,
        terminalEpoch: 2,
      };
      const pending = dispatcher.interrupt(session.id, stop, () => {});
      void pending.catch(() => undefined);
      // Past 5 s (`nativeSoftStopMs`), soft-stop must still be alive up to `nativeStopDriverConfirmMs` (15 s).
      await vi.advanceTimersByTimeAsync(SERVER_BUDGET.nativeSoftStopMs + 2_000);
      expect(aborted).toBe(false);
      expect(terminateRuntime).not.toHaveBeenCalled();
      soft.resolve();
      await vi.advanceTimersByTimeAsync(100);
      await expect(pending).resolves.toMatchObject({ id: run.id, state: 'interrupted' });
      expect(terminateRuntime).not.toHaveBeenCalled();
    } finally {
      soft.resolve();
      vi.useRealTimers();
      await dispatcher.close();
      store.close();
    }
  });
});
