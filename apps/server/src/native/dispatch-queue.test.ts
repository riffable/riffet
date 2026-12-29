// Split from dispatch.test.ts — queue ordering, steering and workspace reservations.
// Shared FakeNative/FakeRuntime/setup/seed helpers live in tests/helpers/dispatch-harness.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import type { NativeDeliveryState, NativeStatus, NativeWorkbenchEvent, Session, TerminalInfo } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { Store } from '../store.js';
import { NativeDispatcher, type DispatchObservation, type NativeDispatcherBackend } from './dispatch.js';
import { pendingStopWrite, readStopReceipt, saveStopReceipt, streamedStops } from './stop-receipt.js';
import { SERVER_BUDGET, WORKBENCH_APPEARANCE_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { seedNativeRun } from '../store/testing.js';

import { input, config, pause, until, deferred, makeEvent, FakeNative, FakeProtocolBackend, FakeRuntime, setup, saveNativeTerminal, seedDeliveredRun, dispatcher, nowForTest } from '../../../../tests/helpers/dispatch-harness.js';

describe('NativeDispatcher queue ordering, steering and workspace reservations', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  it('keeps a receipted Claude queue input until native consumption or removal confirms its outcome', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const initial = createSession();
    const session = store.updateSession(initial.id, { backendId: 'claude', nativeSessionId: 'claude-queue', cursorSessionId: undefined });
    const run = accept(session.id, 'queued-receipt-stop', 'follow up');
    seedDeliveredRun(store, session, run.id, 'input_sent', { receipt: false, terminalKind: 'native' });
    seedNativeRun(store, run.id, ['input_sent'], { backendId: 'claude', nativeSessionId: session.nativeSessionId });
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());
    send.kick();
    const receipt = { ...makeEvent(session.id, 1, 'native_input_receipt', run.prompt), data: { commandId: run.commandId } };
    native.emit(session.id, { type: 'events', events: [receipt] });
    expect(store.getRun(run.id)).toMatchObject({ state: 'running', native: { delivery: 'observed', nativeMessageId: receipt.nativeId } });
    expect(store.getRun(run.id).native?.nativeTurnId).toBeUndefined();

    await send.interrupt(session.id);
    expect(store.getRun(run.id)).toMatchObject({ state: 'running', native: { delivery: 'observed', nativeMessageId: receipt.nativeId } });
    native.emit(session.id, { type: 'events', events: [{ ...makeEvent(session.id, 2, 'run_completed', ''), data: { commandId: run.commandId, nativeMessageId: receipt.nativeId } }] });
    expect(store.getRun(run.id)).toMatchObject({ state: 'completed', native: { delivery: 'observed', stage: 'completed' } });
    expect(native.writes).toEqual([]);
  });

  it('releases a pending receipt before Stop queues for the same session lock without replaying input', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession();
    const session = store.updateSession(created.id, { backendId: 'claude', nativeSessionId: 'claude-chat', terminalId: `terminal-${created.id}` });
    saveNativeTerminal(store, session, 'running', 1, 'native');
    const run = accept(session.id, 'receipt-before-stop', 'submit only once');
    const receipt = deferred(), confirmed = deferred();
    const notified: string[] = [];
    const native = Object.assign(new FakeNative(store), {
      requestInterrupt(id: string) { notified.push(id); receipt.resolve(); },
      async sendRun(current: Session, _run: unknown, fence: Parameters<NonNullable<NativeDispatcherBackend['sendRun']>>[2]) {
        fence({ backendId: 'claude', nativeSessionId: 'claude-chat', terminalId: current.terminalId, terminalEpoch: 1 });
        native.writes.push({ sessionId: current.id, text: run.prompt });
        native.currentStatus = { phase: 'busy' };
        await receipt.promise;
        // Ending the read wait establishes no delivery receipt and no stop confirmation.
        throw new Error('Receipt wait yielded to Stop');
      },
    });
    native.currentStatus = { phase: 'idle' };
    native.interruptOperation = async () => {
      await confirmed.promise;
      native.currentStatus = { phase: 'idle' };
      native.emit(session.id, { type: 'status', status: native.currentStatus });
    };
    const runtime = makeRuntime();
    // Unlike the ordinary fake, this serializes the send and Stop as production does. Without the
    // lock-free notice Stop cannot enter, since the send owns the lock while awaiting its receipt.
    let tail = Promise.resolve();
    runtime.withSession = async <T>(_id: string, action: () => Promise<T>): Promise<T> => {
      const previous = tail, released = deferred();
      tail = released.promise;
      await previous;
      try { return await action(); }
      finally { released.resolve(); }
    };
    const send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close(), () => { receipt.resolve(); confirmed.resolve(); });
    send.kick();
    await until(() => native.writes.length === 1, 'the fenced send waiting for its receipt');
    const stopping = send.interrupt(session.id);
    await until(() => native.interruptCalls === 1, 'Stop acquiring the session lock before the receipt timeout');
    expect(notified).toEqual([session.id]);
    expect(store.getRun(run.id)).toMatchObject({ native: { delivery: 'uncertain' } });
    expect(native.writes).toHaveLength(1);
    confirmed.resolve();
    await stopping;
    // Claude may still hold unreceipted input in its own queue. A stopped active turn is not a
    // receipt that this input was removed, so keep its original no-replay fence until native evidence.
    expect(store.getRun(run.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain', stage: 'confirmation' } });
    await send.interrupt(session.id);
    expect(store.getRun(run.id).native?.delivery).toBe('uncertain');
    send.kick();
    expect(native.writes).toHaveLength(1);
    native.emit(session.id, { type: 'events', events: [{
      ...makeEvent(session.id, 1, 'run_cancelled', ''),
      data: { commandId: run.commandId, reason: 'Claude confirmed input removal' },
    }] });
    expect(store.getRun(run.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'cancelled', stage: 'provider_cancelled' } });
  });

  it('waits for a confirmed stop before accepting a priority follow-up, then runs it before older queued input', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession(), session = store.updateSession(created.id, { terminalId: 'terminal-interrupt' });
    const active = accept(session.id, 'active-before-interrupt', 'old current task');
    seedNativeRun(store, active.id, ['queued'], { delivery: 'observed', stage: 'executing', timings: { busyAt: nowForTest() } }, { state: 'running' });
    const queued = accept(session.id, 'older-queued-input', '/clear');
    const native = new FakeNative(store), runtime = makeRuntime(), gate = deferred();
    native.busyOnWrite = false; // `/clear` is answered at the prompt: the CLI stays idle.
    native.interruptOperation = async () => {
      await gate.promise;
      native.currentStatus = { phase: 'idle' };
      native.emit(session.id, { type: 'status', status: native.currentStatus });
    };
    const send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    let submissions = 0;
    const first = send.interruptAndSend(session.id, 'follow-up', () => {
      submissions++;
      return accept(session.id, 'follow-up', '/clear');
    });
    await until(() => native.interruptCalls === 1, 'CLI interrupt start');
    send.kick();
    expect(submissions).toBe(0);
    expect(native.writes).toEqual([]);
    expect(store.getRun(active.id).state).toBe('running'); // An idle paint is not accepted before the stop receipt.
    await expect(send.interruptAndSend(session.id, 'other-follow-up', () => accept(session.id, 'other-follow-up', '/clear')))
      .rejects.toMatchObject({ code: 'NATIVE_INTERRUPT_IN_PROGRESS', statusCode: 409 });
    const duplicate = send.interruptAndSend(session.id, 'follow-up', () => accept(session.id, 'follow-up', '/clear'));

    gate.resolve();
    const accepted = await first;
    expect((await duplicate).id).toBe(accepted.id);
    expect(accepted.commandId).toBe('follow-up');
    expect(submissions).toBe(1);
    expect(store.getRun(active.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'cancelled', stage: 'interrupted' } });
    await until(() => store.getRun(accepted.id).state === 'completed', 'priority follow-up');
    await until(() => runtime.activeCalls === 0, 'priority worker exit');
    const queueDeadline = Date.now() + 1500;
    while (store.getRun(queued.id).state !== 'completed' && Date.now() < queueDeadline) { send.kick(); await pause(5); }
    expect(store.getRun(queued.id).state).toBe('completed');
    expect(native.writes).toEqual([
      { sessionId: session.id, text: '/clear' }, // The follow-up jumps ahead of the older queue.
      { sessionId: session.id, text: '/clear' },
    ]);
    expect(native.interruptCalls).toBe(1);
    expect(native.interruptOptions).toEqual([{ clearPrompt: true }]);
  });

  it('promotes the same queued run for immediate insert, coalesces duplicate requests, and preserves the rest of the queue', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession(), session = store.updateSession(created.id, { terminalId: `terminal-${created.id}` });
    const active = accept(session.id, 'four-digit-task', 'four digits currently running');
    seedDeliveredRun(store, session, active.id, 'observed', { timings: { busyAt: nowForTest() } });
    const queued = accept(session.id, 'five-digit-task', 'five digits queued');
    const older = accept(session.id, 'later-queue-item', '/older');
    const native = new FakeNative(store), runtime = makeRuntime(), gate = deferred();
    native.currentStatus = { phase: 'busy' };
    native.echoOnWrite = true;
    native.echoDuringDelivery = true;
    native.interruptOperation = async () => {
      await gate.promise;
      native.currentStatus = { phase: 'idle' };
      native.emit(session.id, { type: 'status', status: native.currentStatus });
    };
    const send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    const first = send.sendQueuedNow(session.id, queued.id);
    await until(() => native.interruptCalls === 1, 'priority stop before the queued run is promoted');
    const duplicate = send.sendQueuedNow(session.id, queued.id);
    send.kick();
    expect(native.writes).toEqual([]);
    expect(store.listRuns(session.id)).toHaveLength(3);

    gate.resolve();
    const [promoted, same] = await Promise.all([first, duplicate]);
    expect(promoted.id).toBe(queued.id);
    expect(same.id).toBe(queued.id);
    expect(store.getRun(active.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'cancelled' } });

    await until(() => store.getRun(queued.id).native?.delivery === 'observed', 'promoted prompt receipt');
    expect(native.writes).toEqual([{ sessionId: session.id, text: 'five digits queued' }]);
    const sequence = Math.max(0, ...native.events.map(event => event.sequence)) + 1;
    native.emit(session.id, { type: 'events', events: [makeEvent(session.id, sequence, 'agent_message_chunk', 'five digits answer')] });
    native.emit(session.id, { type: 'status', status: { phase: 'idle' } });
    native.emit(session.id, { type: 'events', events: [{ ...makeEvent(session.id, sequence + 1, 'run_completed', ''), data: { commandId: queued.commandId } }] });
    await until(() => store.getRun(queued.id).state === 'completed', 'promoted prompt completion');
    const remainingDeadline = Date.now() + 1500;
    while (store.getRun(older.id).state !== 'completed' && Date.now() < remainingDeadline) { send.kick(); await pause(5); }
    expect(store.getRun(older.id).state).toBe('completed');
    expect(native.writes).toEqual([
      { sessionId: session.id, text: 'five digits queued' },
      { sessionId: session.id, text: '/older' },
    ]);
    expect(store.listRuns(session.id)).toHaveLength(3);
    expect(native.interruptCalls).toBe(1);

    const repeated = await send.sendQueuedNow(session.id, queued.id);
    expect(repeated.id).toBe(queued.id);
    expect(repeated.native?.timings?.promotedAt).toEqual(expect.any(Number));
    expect(native.interruptCalls).toBe(1);

    // The promotion receipt remains durable when the dispatcher is reconstructed from Store.
    const afterRestart = new FakeNative(store), restarted = dispatcher(store, afterRestart, runtime, workspace);
    cleanups.push(() => restarted.close());
    expect((await restarted.sendQueuedNow(session.id, queued.id)).id).toBe(queued.id);
    expect(afterRestart.interruptCalls).toBe(0);
  });

  it('hands a follow-up to a backend that replaces its turn itself, without a separate stop', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession(), session = store.updateSession(created.id, { terminalId: `terminal-${created.id}` });
    const active = accept(session.id, 'running-task', 'long running task');
    seedDeliveredRun(store, session, active.id, 'observed', { timings: { busyAt: nowForTest() } });
    const native = new FakeNative(store), runtime = makeRuntime();
    native.sendNow = true;
    native.echoOnWrite = true;
    native.echoDuringDelivery = true;
    const send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    const followUp = await send.interruptAndSend(session.id, 'replacement', () => accept(session.id, 'replacement', 'do this instead'));
    expect(native.interruptCalls).toBe(0);
    expect(native.nowWrites).toEqual(['do this instead']);
    expect(followUp).toMatchObject({ commandId: 'replacement', native: { delivery: 'observed', stage: 'executing' } });
    expect(store.getRun(active.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'cancelled', stage: 'interrupted' } });
  });

  it('stops the turn first when the backend could not hand the follow-up over, keeping it first in line', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession(), session = store.updateSession(created.id, { terminalId: `terminal-${created.id}` });
    const active = accept(session.id, 'running-task', 'long running task');
    seedDeliveredRun(store, session, active.id, 'observed', { timings: { busyAt: nowForTest() } });
    const native = new FakeNative(store), runtime = makeRuntime();
    native.sendNow = true;
    native.failNowBeforeWrite = new AppError('CLI_BUSY', 'CLI 尚未能接收补充消息，消息继续排队', 409);
    native.interruptOperation = async () => {
      native.currentStatus = { phase: 'idle' };
      native.emit(session.id, { type: 'status', status: native.currentStatus });
    };
    const send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    const followUp = await send.interruptAndSend(session.id, 'replacement', () => accept(session.id, 'replacement', 'please clear'));
    expect(native.interruptCalls).toBe(1);
    expect(native.interruptOptions).toEqual([{ clearPrompt: true }]);
    expect(followUp).toMatchObject({ state: 'queued', native: { delivery: 'queued', stage: 'interrupt_followup' } });
    expect(store.getRun(active.id)).toMatchObject({ state: 'interrupted' });
    await until(() => {
      if (native.writes.length === 0) send.kick();
      return native.writes.length > 0;
    }, 'follow-up written after interrupt', 1500);
    expect(native.writes).toEqual([{ sessionId: session.id, text: 'please clear' }]);
  });

  it('keeps the stop-then-send order for a slash command follow-up', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession(), session = store.updateSession(created.id, { terminalId: `terminal-${created.id}` });
    const native = new FakeNative(store), runtime = makeRuntime();
    native.sendNow = true;
    const send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    await send.interruptAndSend(session.id, 'slash', () => accept(session.id, 'slash', '/clear'));
    expect(native.interruptCalls).toBe(1);
    expect(native.nowWrites).toEqual([]);
  });

  it('does not report a preparing prompt as a send failure when an atomic interrupt supersedes it', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession(), session = store.updateSession(created.id, { terminalId: 'terminal-preparing-interrupt' });
    const preparing = accept(session.id, 'preparing-before-interrupt', 'old unsent prompt');
    const native = new FakeNative(store), runtime = makeRuntime(), gate = deferred();
    runtime.blockedSessionId = session.id;
    runtime.gate = gate.promise;
    const send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());
    send.kick();
    await until(() => store.getRun(preparing.id).native?.delivery === 'preparing', 'preparing old prompt');

    const stopped = send.interruptAndSend(session.id, 'replacement', () => accept(session.id, 'replacement', '/clear'));
    gate.resolve();
    const replacement = await stopped;
    expect(store.getRun(preparing.id)).toMatchObject({ state: 'cancelled', native: { delivery: 'cancelled', stage: 'cancelled' } });
    await until(() => runtime.activeCalls === 0, 'superseded worker exit');
    const replacementDeadline = Date.now() + 1500;
    while (store.getRun(replacement.id).state !== 'completed' && Date.now() < replacementDeadline) { send.kick(); await pause(5); }
    expect(store.getRun(replacement.id).state).toBe('completed');
    expect(native.writes).toEqual([{ sessionId: session.id, text: '/clear' }]);
  });

  it('runs two native sessions in the same workspace concurrently', async () => {
    const { store, project, createSession, accept, workspace, makeRuntime } = setup();
    const firstSession = createSession(), secondSession = createSession();
    const first = accept(firstSession.id, 'first-command', '/clear');
    const second = accept(secondSession.id, 'second-command', '/clear');
    const native = new FakeNative(store), runtime = makeRuntime(), gate = deferred();
    // The first session is held mid-dispatch: sharing a directory must not make the second wait.
    runtime.blockedSessionId = firstSession.id;
    runtime.gate = gate.promise;
    const send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => store.getRun(second.id).state === 'completed', 'second command completion while the first is held');
    expect(store.getRun(first.id).state).not.toBe('completed');
    expect(() => send.reserveWorkspace([project.id])).toThrow(expect.objectContaining({ code: 'PROJECT_BUSY' }));
    gate.resolve();
    await until(() => store.getRun(first.id).state === 'completed', 'first command completion');
    expect(native.deliverCalls.sort()).toEqual([firstSession.id, secondSession.id].sort());
  });

  it('reserves a start against the same session only, not against its neighbours', async () => {
    const { store, project, createSession, accept, workspace } = setup();
    const opening = createSession(), peer = createSession();
    const native = new FakeNative(store), runtime = new FakeRuntime(), send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    const release = send.reserveSessionStart(opening.id);
    expect(() => send.reserveSessionStart(opening.id)).toThrow(expect.objectContaining({ code: 'NATIVE_SESSION_BUSY' }));
    expect(() => send.reserveWorkspace([project.id])).toThrow(expect.objectContaining({ code: 'PROJECT_BUSY' }));
    // A different conversation in the same directory opens and dispatches regardless.
    const peerRelease = send.reserveSessionStart(peer.id);
    peerRelease();
    const run = accept(peer.id, 'queued-under-start-reservation', '/clear');
    send.kick();
    await until(() => store.getRun(run.id).state === 'completed', 'peer dispatch during another start reservation');

    release();
  });

  it('holds new turns and starts in a reserved workspace and its nested projects until release', async () => {
    const { store, project, createSession, accept, workspace, makeRuntime } = setup();
    const nested = store.createProject(join(project.cwd, 'nested'), 'Nested');
    const sibling = store.createProject(`${project.cwd}-sibling`, 'Sibling');
    const session = createSession();
    const child = store.createSession({ projectId: nested.id, kind: 'native' });
    const peer = store.createSession({ projectId: sibling.id, kind: 'native' });
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());
    const release = send.reserveWorkspace([project.id]);
    expect(() => send.reserveWorkspace([nested.id])).toThrow(expect.objectContaining({ code: 'PROJECT_BUSY' }));
    expect(() => send.reserveSessionStart(child.id)).toThrow(expect.objectContaining({ code: 'PROJECT_BUSY' }));
    const run = accept(session.id, 'during-restore', '/clear');
    const childRun = accept(child.id, 'nested-during-restore', '/clear');
    const peerRun = accept(peer.id, 'sibling-during-restore', '/clear');
    await expect(send.steer(session.id, run.id)).rejects.toMatchObject({ code: 'PROJECT_BUSY' });
    await expect(send.interruptAndSend(session.id, 'replace-during-restore', () => { throw new Error('must not submit'); })).rejects.toMatchObject({ code: 'PROJECT_BUSY' });
    send.kick();
    await until(() => store.getRun(peerRun.id).state === 'completed', 'unrelated workspace dispatch');
    expect(store.getRun(run.id).native?.delivery).toBe('queued');
    expect(store.getRun(childRun.id).native?.delivery).toBe('queued');
    release();
    release();
    await until(() => store.getRun(run.id).state === 'completed' && store.getRun(childRun.id).state === 'completed', 'reserved queued turns after release');
    expect(native.writes).toHaveLength(3);
  });

  it.each(['close', 'archive'] as const)('does not dispatch queued turns when a workspace reservation releases after %s', async action => {
    const { store, project, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), native = new FakeNative(store), runtime = makeRuntime();
    const send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());
    const release = send.reserveWorkspace([project.id]);
    const run = accept(session.id, 'restore-while-closing', 'inspect once');
    if (action === 'close') await send.close();
    else {
      store.updateProject(project.id, { archivedAt: new Date().toISOString() });
      expect(() => send.reserveSessionStart(session.id)).toThrow(expect.objectContaining({ code: 'ARCHIVED_PROJECT' }));
    }
    release();
    if (action === 'archive') await until(() => store.getRun(run.id).native?.delivery === 'failed', 'archived project run rejected');
    else expect(store.getRun(run.id).native?.delivery).toBe('queued');
    expect(runtime.ensureCalls).toEqual([]);
  });

  it('sends a targeted stop through send-now and only settles the old turn once replacement is observed on a new turn', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession();
    const session = store.updateSession(created.id, { terminalId: `terminal-${created.id}` });
    const active = accept(session.id, 'running-task', 'still running');
    seedDeliveredRun(store, session, active.id, 'observed', { timings: { busyAt: nowForTest() } });
    const bound = store.getSession(session.id);
    seedNativeRun(store, active.id, ['observed'], { nativeTurnId: 'running-turn', terminalEpoch: 8 });
    const live = store.updateTerminal(bound.terminalId!, { epoch: store.getTerminal(bound.terminalId!).epoch + 4 });
    const queued = accept(session.id, 'replacement', 'do this instead');
    const stop = { requestId: 'send-now-stop', nativeSessionId: bound.nativeSessionId!, turnId: 'running-turn', terminalId: live.id, terminalEpoch: live.epoch };
    const sends: Array<{ now?: boolean; expectedStop?: { requestId: string } } | undefined> = [];
    const ended: Array<{ turnId: string; status: string }> = [];
    const native = Object.assign(new FakeNative(store), {
      async sendRun(current: Session, run: { id: string; commandId: string; native?: { input: { text: string } } }, fence: (binding?: object) => unknown, options?: { now?: boolean; expectedStop?: { requestId: string } }) {
        sends.push(options);
        fence({ backendId: 'cursor', nativeSessionId: current.nativeSessionId, terminalId: current.terminalId, terminalEpoch: live.epoch, baselineSequence: 0, renderedText: run.native?.input.text });
        seedNativeRun(store, run.id, ['dispatching'], { delivery: 'observed', stage: 'executing', nativeMessageId: 'msg-replacement', nativeTurnId: 'replacement-turn' }, { state: 'running' });
        native.setStatus(current.id, { phase: 'busy', activeTurn: { nativeSessionId: stop.nativeSessionId, turnId: 'replacement-turn' } });
      },
      endTurn: async (_sessionId: string, turnId: string, status: string) => { ended.push({ turnId, status }); },
    });
    native.sendNow = true;
    native.setStatus(session.id, { phase: 'busy', activeTurn: { nativeSessionId: stop.nativeSessionId, turnId: stop.turnId } });
    const send = dispatcher(store, native, makeRuntime(), workspace);
    try {
      const promoted = await send.sendQueuedNow(session.id, queued.id, stop);
      expect(sends).toEqual([{ now: true, expectedStop: stop }]);
      expect(native.interruptCalls).toBe(0);
      expect(promoted.native?.delivery).toBe('observed');
      expect(store.getRun(active.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'cancelled', stage: 'interrupted' } });
      expect(ended).toEqual([{ turnId: 'running-turn', status: 'interrupted' }]);
      const accepted = vi.fn();
      await send.sendQueuedNow(session.id, queued.id, stop, accepted);
      expect(accepted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: queued.id }));
      await expect(send.sendQueuedNow(session.id, queued.id, { ...stop, requestId: 'different-stop' }, accepted))
        .rejects.toMatchObject({ code: 'NATIVE_RUN_NOT_QUEUED' });
      expect(sends).toHaveLength(1);
    } finally { await send.close(); store.close(); }
  });

  it('refuses to settle the old turn when send-now only leaves the replacement unconfirmed in input_sent', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession();
    const session = store.updateSession(created.id, { terminalId: `terminal-${created.id}` });
    const active = accept(session.id, 'running-task', 'still running');
    seedDeliveredRun(store, session, active.id, 'observed', { timings: { busyAt: nowForTest() } });
    const bound = store.getSession(session.id);
    seedNativeRun(store, active.id, ['observed'], { nativeTurnId: 'running-turn', terminalEpoch: 8 });
    const live = store.updateTerminal(bound.terminalId!, { epoch: store.getTerminal(bound.terminalId!).epoch + 1 });
    const queued = accept(session.id, 'replacement-unconfirmed', 'do this instead');
    const stop = { requestId: 'send-now-unconfirmed', nativeSessionId: bound.nativeSessionId!, turnId: 'running-turn', terminalId: live.id, terminalEpoch: live.epoch };
    const native = Object.assign(new FakeNative(store), {
      async sendRun(current: Session, run: { native?: { input: { text: string } } }, fence: (binding?: object) => unknown) {
        fence({ backendId: 'cursor', nativeSessionId: current.nativeSessionId, terminalId: current.terminalId, terminalEpoch: live.epoch, baselineSequence: 0, renderedText: run.native?.input.text });
      },
    });
    native.sendNow = true;
    native.setStatus(session.id, { phase: 'busy', activeTurn: { nativeSessionId: stop.nativeSessionId, turnId: stop.turnId } });
    const send = dispatcher(store, native, makeRuntime(), workspace);
    try {
      await expect(send.sendQueuedNow(session.id, queued.id, stop)).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
      expect(store.getRun(active.id)).toMatchObject({ state: 'running', native: { delivery: 'observed' } });
    } finally { await send.close(); store.close(); }
  });

  it('uses later-turn protocol proof without requiring a terminal or replaying an uncertain input', async () => {
    const { store, project, workspace } = setup();
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', nativeSessionId: 'thread', mode: 'agent' });
    const old = store.acceptNativeRun(session.id, 'uncertain', input('do not replay'), config, 0);
    seedNativeRun(store, old.id, ['queued'], {
      delivery: 'uncertain', stage: 'confirmation', backendId: 'codex', nativeSessionId: 'thread',
      timings: { dispatchAt: nowForTest() - 60_000 },
    }, { state: 'interrupted' });
    const next = store.acceptNativeRun(session.id, 'next', input('new prompt'), config, 0);
    const backend = Object.assign(new FakeProtocolBackend(store), { canReleaseAfterLaterTurn: vi.fn(async () => true) });
    backend.currentStatus = { phase: 'idle' };
    const send = dispatcher(store, backend, new FakeRuntime(), workspace);
    try {
      send.kick();
      await until(() => store.getRun(next.id).state === 'completed', 'protocol follow-up');
      expect(store.getRun(old.id).native).toMatchObject({ delivery: 'uncertain', queueReleasedAt: expect.any(String) });
      expect(backend.canReleaseAfterLaterTurn).toHaveBeenCalledTimes(1);
      expect(backend.sendCount).toBe(1);
      expect(backend.writes).toEqual([]);
    } finally { await send.close(); store.close(); }
  });

  it('rechecks auto-release on a same-idle notification and retries a transient failure within a bounded window', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession();
    const session = store.updateSession(created.id, { terminalId: 'terminal-new', nativeSessionId: created.cursorSessionId });
    const old = accept(session.id, 'old-uncertain', 'stuck prompt');
    seedNativeRun(store, old.id, ['queued'], {
      delivery: 'uncertain', stage: 'runtime_exit', backendId: session.backendId,
      nativeSessionId: created.cursorSessionId, terminalId: 'terminal-old',
      timings: { dispatchAt: nowForTest() - 60_000 },
    }, { state: 'interrupted', error: '暂时无法确认是否已发送' });
    const queued = accept(session.id, 'next-queued', 'follow-up prompt');
    let probeCount = 0;
    let queueDrained = false;
    let screenReadFails = true;
    let hold: 'attention' | null = null;
    const native = Object.assign(new FakeNative(store), {
      dispatchHold: () => hold,
      canReleaseAfterLaterTurn: async () => {
        probeCount += 1;
        if (!queueDrained) return false;
        if (screenReadFails) throw new Error('screen temporarily unavailable');
        return true;
      },
    });
    native.argvInitialPrompt = false;
    native.currentStatus = { phase: 'idle' };
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const send = dispatcher(store, native, makeRuntime(), workspace);
    const delay = SERVER_BUDGET.deliveryReleaseRetryMs;
    const attempts = 1 + SERVER_BUDGET.deliveryReleaseMaxRetries;
    try {
      native.initialStatus = native.currentStatus;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(probeCount).toBe(1);
      native.emit(session.id, { type: 'status', status: { phase: 'idle' } });
      await vi.advanceTimersByTimeAsync(delay * (attempts + 1));
      expect(probeCount).toBe(attempts);
      expect(native.writes).toEqual([]);

      // New work is an external wake for this conversation even after its previous retry budget ran out.
      const later = accept(session.id, 'later-queued', 'another follow-up');
      send.kick();
      await vi.advanceTimersByTimeAsync(0);
      expect(probeCount).toBe(attempts + 1);

      // The same idle phase spans an unreadable pane and recovery. The driver publishes
      // its changed admission decision without setting recheckDelivery.
      hold = 'attention';
      native.emit(session.id, { type: 'status', status: { phase: 'idle' } });
      await vi.advanceTimersByTimeAsync(delay * (attempts + 1));
      expect(probeCount).toBe(attempts + 1);
      queueDrained = true;
      hold = null;
      native.emit(session.id, { type: 'status', status: { phase: 'idle' } });
      await vi.advanceTimersByTimeAsync(0);
      expect(probeCount).toBe(attempts + 2);
      expect(store.getRun(old.id).native?.queueReleasedAt).toBeUndefined();
      screenReadFails = false;
      await vi.advanceTimersByTimeAsync(delay);
      expect(store.getRun(old.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain', queueReleasedAt: expect.any(String) } });
      expect(native.writes).toEqual([{ sessionId: session.id, text: 'follow-up prompt' }]);
      expect(store.getRun(queued.id).native?.delivery).not.toBe('queued');
      expect(store.getRun(later.id).native?.delivery).toBe('queued');
    } finally { await send.close(); vi.useRealTimers(); store.close(); }
  });

  it('keeps the queued run when send-now rejects a changed stop target before the write', async () => {
    const { store, project, createSession, accept, workspace, makeRuntime } = setup();
    const origin = { kind: 'call' as const, sessionId: createSession().id };
    const created = store.createSession({ projectId: project.id, kind: 'native', origin, cursorSessionId: 'chat' });
    const session = store.updateSession(created.id, { terminalId: `terminal-${created.id}` });
    const active = accept(session.id, 'call-open-running', 'still running');
    seedDeliveredRun(store, session, active.id, 'observed', { timings: { busyAt: nowForTest() } });
    const bound = store.getSession(session.id);
    seedNativeRun(store, active.id, ['observed'], { nativeTurnId: 'running-turn' });
    const queued = accept(session.id, 'call-follow-steer-replacement', 'do this instead');
    const stop = { requestId: 'send-now-moved', nativeSessionId: bound.nativeSessionId!, turnId: 'running-turn', terminalId: bound.terminalId, terminalEpoch: store.getTerminal(bound.terminalId!).epoch };
    let sends = 0;
    const native = Object.assign(new FakeNative(store), {
      async sendRun(target, _run, fence) {
        if (target.id !== session.id) { fence(); return; }
        sends += 1;
        throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The original task changed before stopping', 409);
      },
    } satisfies Pick<NativeDispatcherBackend, 'sendRun'>);
    native.sendNow = true;
    native.setStatus(session.id, { phase: 'busy', activeTurn: { nativeSessionId: stop.nativeSessionId, turnId: stop.turnId } });
    const send = new NativeDispatcher(store, native, makeRuntime() as never, workspace as never, { callConcurrency: 1 });
    try {
      await expect(send.sendQueuedNow(session.id, queued.id, stop)).rejects.toMatchObject({ code: 'NATIVE_STOP_TARGET_CHANGED' });
      expect(sends).toBe(1);
      expect(native.interruptCalls).toBe(0);
      expect(store.getRun(queued.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued' } });
      expect(store.getRun(queued.id).state).not.toBe('failed');
      expect(store.getRun(active.id)).toMatchObject({ state: 'running', native: { delivery: 'observed' } });
      const other = store.createSession({ projectId: project.id, kind: 'native', origin });
      const otherRun = accept(other.id, 'call-open-other', 'review');
      send.kick(other.id);
      expect(send.taken(other.id)).toBeUndefined();
      seedNativeRun(store, active.id, ['observed'], {}, { state: 'completed' });
      await until(() => store.getRun(otherRun.id).native?.delivery === 'input_sent', 'rejected replacement releases capacity');
    } finally { await send.close(); store.close(); }
  });

  it('strips expectedStop on plain interrupt and settles when supportsTargetedStop is false', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession();
    const session = store.updateSession(created.id, { terminalId: `terminal-${created.id}` });
    const active = accept(session.id, 'running-task', 'still running');
    seedDeliveredRun(store, session, active.id, 'observed', { timings: { busyAt: nowForTest() } });
    const bound = store.getSession(session.id);
    seedNativeRun(store, active.id, ['observed'], { nativeTurnId: 'running-turn' });
    const stop = { requestId: 'non-targeted-stop', nativeSessionId: bound.nativeSessionId!, turnId: 'running-turn', terminalId: bound.terminalId, terminalEpoch: store.getTerminal(bound.terminalId!).epoch };
    const ended: Array<{ turnId: string; status: string }> = [];
    const native = Object.assign(new FakeNative(store), {
      supportsTargetedStop: async () => false,
      endTurn: async (_sessionId: string, turnId: string, status: string) => { ended.push({ turnId, status }); },
    });
    native.setStatus(session.id, { phase: 'busy', activeTurn: { nativeSessionId: stop.nativeSessionId, turnId: stop.turnId } });
    native.interruptOperation = async () => { native.setStatus(session.id, { phase: 'idle' }); };
    const send = dispatcher(store, native, makeRuntime(), workspace);
    try {
      const settled = await send.interrupt(session.id, stop);
      expect(native.interruptCalls).toBe(1);
      expect(native.interruptOptions).toEqual([{ clearPrompt: false, onConfirmed: expect.any(Function) }]);
      expect(settled).toMatchObject({ id: active.id, state: 'interrupted', native: { delivery: 'cancelled', stage: 'interrupted' } });
      expect(ended).toEqual([{ turnId: 'running-turn', status: 'interrupted' }]);
    } finally { await send.close(); store.close(); }
  });

  it('surfaces TARGETED_STOP_UNSUPPORTED on interruptAndSend without leaving a pending stop receipt', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession();
    const session = store.updateSession(created.id, { terminalId: `terminal-${created.id}` });
    const active = accept(session.id, 'running-task', 'still running');
    seedDeliveredRun(store, session, active.id, 'observed', { timings: { busyAt: nowForTest() } });
    const bound = store.getSession(session.id);
    seedNativeRun(store, active.id, ['observed'], { nativeTurnId: 'running-turn' });
    const stop = { requestId: 'reject-targeted-stop', nativeSessionId: bound.nativeSessionId!, turnId: 'running-turn', terminalId: bound.terminalId, terminalEpoch: store.getTerminal(bound.terminalId!).epoch };
    const native = Object.assign(new FakeNative(store), {
      supportsTargetedStop: async () => false,
    });
    native.setStatus(session.id, { phase: 'busy', activeTurn: { nativeSessionId: stop.nativeSessionId, turnId: stop.turnId } });
    native.interruptOperation = async () => { native.setStatus(session.id, { phase: 'idle' }); };
    const send = dispatcher(store, native, makeRuntime(), workspace);
    try {
      await expect(send.interruptAndSend(session.id, 'replacement', () => accept(session.id, 'replacement', 'next'), stop, 'fp-1')).rejects.toMatchObject({ code: 'TARGETED_STOP_UNSUPPORTED' });
      expect(native.interruptCalls).toBe(0);
      expect(readStopReceipt(store, session.id, stop)).toBeUndefined();
      expect(store.findRunByCommand(session.id, 'replacement')).toBeUndefined();
      // A subsequent plain stop (even reusing the same requestId) is not blocked by a stale pending receipt.
      await send.interrupt(session.id, stop);
      expect(native.interruptCalls).toBe(1);
      expect(store.getRun(active.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'cancelled', stage: 'interrupted' } });
    } finally { await send.close(); store.close(); }
  });
});
