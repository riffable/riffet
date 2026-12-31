// Split from dispatch.test.ts — recovery, observation and delivery blockages.
// Shared FakeNative/FakeRuntime/setup/seed helpers live in tests/helpers/dispatch-harness.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NativeDeliveryState, NativeStatus, NativeWorkbenchEvent, Session, TerminalInfo } from '../../../../packages/contracts/src/index.js';
import { NativeDispatcher, type DispatchObservation, type NativeDispatcherBackend } from './dispatch.js';
import { runtimeAdmissionHold } from './lane.js';
import { hasReleasedUnheardTurn } from '../store/runs.js';
import { SERVER_BUDGET, WORKBENCH_APPEARANCE_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { seedNativeRun } from '../store/testing.js';

import { input, config, pause, until, makeEvent, FakeNative, FakeRuntime, setup, saveNativeTerminal, seedDeliveredRun, dispatcher, nowForTest } from '../../../../tests/helpers/dispatch-harness.js';

describe('NativeDispatcher recovery, observation and delivery blockages', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  it.each([
    { delivery: 'input_sent' as const, terminalState: 'running' as const },
    { delivery: 'observed' as const, terminalState: 'detached' as const },
  ])('does not treat initial offline observer status as a runtime exit for a $delivery run with a $terminalState terminal', ({ delivery, terminalState }) => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, `offline-${delivery}`, 'continue the task');
    seedDeliveredRun(store, session, run.id, delivery, { terminalState });
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    native.initialStatus = { phase: 'offline' };
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    expect(store.getRun(run.id).native?.delivery).toBe(delivery);
    expect(store.getRun(run.id).native?.stage).not.toBe('runtime_exit');
  });

  it.each(['cursor', 'claude'] as const)('closes a receipted %s run after restart when its chat terminal exits, without fencing the next message', async backendId => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const original = createSession();
    const session = store.updateSession(original.id, { backendId });
    const run = accept(session.id, 'confirmed-exit', 'continue the task');
    const next = accept(session.id, 'after-confirmed-exit', '/clear');
    seedDeliveredRun(store, session, run.id, 'observed', { terminalState: 'exited' });
    seedNativeRun(store, run.id, ['observed'], { backendId });
    store.recoverInterruptedRuns();
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    native.emit(session.id, { type: 'status', status: { phase: 'offline' } });

    expect(store.getRun(run.id)).toMatchObject({ state: 'interrupted', error: 'CLI 在回复过程中退出，这条回复可能不完整。', native: { delivery: 'cancelled', stage: 'runtime_exit', nativeMessageId: 'native-receipt-1' } });
    send.kick();
    await until(() => store.getRun(next.id).state === 'completed', 'the next message after the exited turn');
    expect(native.writes).toEqual([{ sessionId: session.id, text: '/clear' }]);
  });

  it.each([
    { type: 'run_completed', state: 'completed', stage: 'completed' },
    { type: 'run_cancelled', state: 'interrupted', stage: 'provider_cancelled' },
  ] as const)('waits for a bound TRAE app-server to report $type after its companion terminal exits', ({ type, state, stage }) => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, {
      backendId: 'traex', nativeSessionId: 'daemon-thread',
      nativeRuntime: { address: 'ws://127.0.0.1:4242', fingerprint: 'daemon' },
    });
    const run = accept(session.id, 'daemon-restart', 'continue the task');
    seedDeliveredRun(store, session, run.id, 'observed', { terminalState: 'exited', terminalKind: 'native' });
    seedNativeRun(store, run.id, ['observed'], {
      backendId: 'traex', nativeSessionId: 'daemon-thread', nativeTurnId: 'daemon-turn',
    });
    store.recoverInterruptedRuns();
    const native = new FakeNative(store);
    native.initialStatus = { phase: 'offline' };
    native.currentStatus = { phase: 'offline' };
    const send = dispatcher(store, native, makeRuntime(), workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    expect(store.getRun(run.id)).toMatchObject({ state: 'running', native: { delivery: 'observed', stage: 'executing' } });

    native.emit(session.id, { type: 'events', events: [{
      ...makeEvent(session.id, 1, type, ''), nativeTurnId: 'daemon-turn',
      data: { nativeSessionId: 'daemon-thread', commandId: run.commandId },
    }] });
    expect(store.getRun(run.id)).toMatchObject({ state, native: { stage } });
    expect(native.writes).toEqual([]);
  });

  it('still fences later messages when a run was written but never echoed before its terminal exited', () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'unechoed-exit', 'continue the task');
    seedDeliveredRun(store, session, run.id, 'input_sent', { terminalState: 'exited', receipt: false });
    const error = 'Cursor 启动失败：Cannot use this model: retired-model.';
    store.updateSession(session.id, { state: 'failed', error });
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    native.emit(session.id, { type: 'status', status: { phase: 'offline' } });

    expect(store.getRun(run.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain', stage: 'runtime_exit' } });
    expect(store.getRun(run.id).error).toContain(error);
    expect(store.getRun(run.id).error).toContain('不会自动重发');
    expect(store.getRun(run.id).errorRef).toEqual({ code: 'RUN_CLI_EXITED', params: { phase: 'startup', detail: error } });
    // The ref words that message only: a message written without one leaves none behind.
    expect(store.updateRun(run.id, { error: 'provider text' }).errorRef).toBeUndefined();
  });

  it('keeps a Claude receipt observed on connection loss while its PTY lives, then completes it on its turn end, not on idle', async () => {
    const { store, createSession, accept, workspace } = setup();
    const initial = createSession();
    const session = store.updateSession(initial.id, { backendId: 'claude', backendProfileId: 'local', nativeSessionId: 'claude-thread-1', cursorSessionId: undefined });
    const run = accept(session.id, 'claude-live-offline', 'continue the task');
    seedDeliveredRun(store, session, run.id, 'observed', { terminalState: 'running', terminalKind: 'native' });
    store.updateSession(session.id, { state: 'idle' });
    const queuedSession = createSession(), queued = accept(queuedSession.id, 'after-claude-offline', '/clear');
    const native = new FakeNative(store), runtime = new FakeRuntime(), send = dispatcher(store, native, runtime, workspace);
    native.currentStatus = { phase: 'offline' };
    native.initialStatus = { phase: 'offline' };
    cleanups.push(() => store.close(), () => send.close());

    send.kick();

    expect(store.getRun(run.id)).toMatchObject({ state: 'running', native: { delivery: 'observed', stage: 'executing' } });
    // The unresolved run fences its own conversation only; the neighbour never waited on it.
    await until(() => store.getRun(queued.id).state === 'completed', 'neighbour dispatch beside the unresolved run');

    native.currentStatus = { phase: 'idle' };
    native.emit(session.id, { type: 'status', status: { phase: 'idle' } });
    send.kick();
    await pause();
    expect(store.getRun(run.id).state).toBe('running');
    native.emit(session.id, { type: 'events', events: [{ ...makeEvent(session.id, 9, 'run_completed', ''), data: { commandId: run.commandId } }] });
    await until(() => store.getRun(run.id).state === 'completed', 'the original run after its turn ended');
    expect(store.getRun(run.id)).toMatchObject({ state: 'completed', native: { delivery: 'observed' } });
    expect(native.deliverCalls).toEqual([queuedSession.id]);
  });

  it.each([
    { phase: 'busy' as const, expectedState: 'running' as const },
    { phase: 'attention' as const, expectedState: 'running' as const },
    // An idle screen names no turn: the recovered run waits for its end like any other.
    { phase: 'idle' as const, expectedState: 'running' as const },
  ])('recovers a runtime_exit run with an exact receipt on matching $phase status despite a terminal epoch change', ({ phase, expectedState }) => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, `recover-${phase}`, 'continue the task');
    seedDeliveredRun(store, session, run.id, 'uncertain', {
      terminalState: 'running', epoch: 12,
      timings: { inputSentAt: nowForTest() - 10_000, observedAt: nowForTest() - 9_000, firstOutputAt: nowForTest() - 2_000 },
    });
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    // The new reset may no longer include the original user row; its persisted nativeMessageId is
    // already the exact receipt. Status is valid only while terminal/session/chat identity matches.
    native.emit(session.id, { type: 'status', status: { phase } });

    expect(store.getRun(run.id)).toMatchObject({ state: expectedState, native: { delivery: 'observed', stage: 'executing', nativeMessageId: 'native-receipt-1' } });
    expect(native.writes).toEqual([]);
    expect(native.deliverCalls).toEqual([]);
  });

  it.each([
    { label: 'without a stored receipt', receipt: false },
    { label: 'after the session switches chats', receipt: true, switchChat: true },
  ])('does not recover runtime_exit $label', ({ receipt, switchChat }) => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, `no-recover-${receipt}-${switchChat}`, 'continue the task');
    seedDeliveredRun(store, session, run.id, 'uncertain', { terminalState: 'running', receipt });
    if (switchChat) store.updateSession(session.id, { cursorSessionId: 'different-chat' });
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    native.emit(session.id, { type: 'status', status: { phase: 'busy' } });

    expect(store.getRun(run.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain', stage: 'runtime_exit' } });
    expect(native.writes).toEqual([]);
    expect(native.deliverCalls).toEqual([]);
  });

  it('does not use an exited terminal linked to another session as runtime_exit evidence', () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), otherSession = createSession();
    const run = accept(session.id, 'foreign-terminal-exit', 'continue the task');
    seedDeliveredRun(store, session, run.id, 'observed', { terminalState: 'exited' });
    store.updateTerminal(store.getRun(run.id).native!.terminalId!, { sessionId: otherSession.id });
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    native.emit(session.id, { type: 'status', status: { phase: 'offline' } });

    expect(store.getRun(run.id)).toMatchObject({ state: 'running', native: { delivery: 'observed', stage: 'executing' } });
  });

  it.each(['busy', 'attention'] as const)('keeps a long-running input_sent task and queue fence on valid %s terminal status without resending', (phase) => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), active = accept(session.id, `long-task-${phase}`, 'continue the long task');
    const queued = accept(session.id, `queued-after-long-task-${phase}`, '/clear');
    seedDeliveredRun(store, session, active.id, 'input_sent', {
      terminalState: 'running', receipt: false, timings: { inputSentAt: nowForTest() - 31_000 },
    });
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace, 30_000);
    native.currentStatus = { phase };
    cleanups.push(() => store.close(), () => send.close());

    send.kick();

    expect(store.getRun(active.id)).toMatchObject({ state: 'queued', native: { delivery: 'input_sent', stage: 'confirmation' } });
    expect(store.getRun(active.id).native?.nativeMessageId).toBeUndefined();
    expect(store.getRun(queued.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued' } });
    expect(native.writes).toEqual([]);
    expect(native.deliverCalls).toEqual([]);
  });

  it('marks a timed-out input_sent run uncertain when there is no valid live terminal evidence', () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), active = accept(session.id, 'long-task-no-terminal', 'continue the long task');
    const queued = accept(session.id, 'queued-after-no-terminal', '/clear');
    seedDeliveredRun(store, session, active.id, 'input_sent', {
      terminalState: 'exited', receipt: false, timings: { inputSentAt: nowForTest() - 31_000 },
    });
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace, 30_000);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();

    expect(store.getRun(active.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain', stage: 'confirmation' } });
    expect(store.getRun(queued.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued' } });
    expect(native.writes).toEqual([]);
    expect(native.deliverCalls).toEqual([]);
  });

  it('refuses to bind a second conversation to one CLI chat', () => {
    // The case that genuinely corrupts a transcript is two conversations driving one CLI chat,
    // and it is refused at the store rather than fenced at dispatch.
    const { store, createSession } = setup();
    const owner = createSession(), second = createSession();
    cleanups.push(() => store.close());

    expect(() => store.updateSession(second.id, { cursorSessionId: store.getSession(owner.id).cursorSessionId! }))
      .toThrow(expect.objectContaining({ code: 'NATIVE_SESSION_ID_IN_USE' }));
  });

  it.each([
    { label: 'a confirmed idle CLI', terminalState: 'running' as const, phase: 'idle' as const },
    { label: 'the same exited terminal', terminalState: 'exited' as const, phase: 'offline' as const },
  ])('lets an unrelated idle session send while another session has an uncertain receipt and $label', async ({ terminalState, phase }) => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const oldSession = createSession();
    const uncertain = accept(oldSession.id, `ambiguous-${terminalState}`, 'may still be running');
    seedDeliveredRun(store, oldSession, uncertain.id, 'uncertain', { terminalState, receipt: false });
    seedNativeRun(store, uncertain.id, ['uncertain'], { stage: 'confirmation' });
    store.updateSession(oldSession.id, { state: 'idle' });

    const waitingSession = createSession();
    const linkedWaitingSession = store.updateSession(waitingSession.id, { terminalId: `terminal-${waitingSession.id}`, state: 'idle' });
    saveNativeTerminal(store, linkedWaitingSession);
    const waiting = accept(waitingSession.id, `unblocked-${terminalState}`, '/clear');
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    native.currentStatus = { phase };
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => store.getRun(waiting.id).state === 'completed', 'idle peer queue to proceed');

    expect(store.getRun(uncertain.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain', stage: 'confirmation' } });
    expect(native.deliverCalls).toEqual([waitingSession.id]);
    expect(native.writes).toEqual([{ sessionId: waitingSession.id, text: '/clear' }]);
  });

  it.each([
    { label: 'busy CLI', phase: 'busy' as const },
    { label: 'attention screen', phase: 'attention' as const },
    { label: 'offline observer', phase: 'offline' as const },
    { label: 'session still starting', phase: 'idle' as const, sessionState: 'starting' as const },
    { label: 'unverified chat identity', phase: 'idle' as const, switchChat: true },
  ])('lets another session in the same workspace send while uncertain delivery is $label', async ({ phase, switchChat, sessionState }) => {
    // An unresolved peer used to fence the directory in every one of these states. It no longer
    // does: only the peer's own conversation waits on it.
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const oldSession = createSession();
    const uncertain = accept(oldSession.id, `blocked-${phase}-${switchChat}`, 'may still be running');
    seedDeliveredRun(store, oldSession, uncertain.id, 'uncertain', { terminalState: 'running', receipt: false });
    seedNativeRun(store, uncertain.id, ['uncertain'], { stage: 'confirmation' });
    store.updateSession(oldSession.id, {
      state: sessionState ?? 'idle',
      ...(switchChat ? { cursorSessionId: 'different-chat' } : {}),
    });
    const waitingSession = createSession();
    const linkedWaitingSession = store.updateSession(waitingSession.id, { terminalId: `terminal-${waitingSession.id}`, state: 'idle' });
    saveNativeTerminal(store, linkedWaitingSession);
    const waiting = accept(waitingSession.id, `unblocked-${phase}-${switchChat}`, '/clear');
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    native.setStatus(oldSession.id, { phase });
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => store.getRun(waiting.id).state === 'completed', 'neighbour dispatch beside an unresolved peer');

    expect(store.getRun(uncertain.id).native?.delivery).toBe('uncertain');
    expect(native.deliverCalls).toEqual([waitingSession.id]);
    expect(native.writes).toEqual([{ sessionId: waitingSession.id, text: '/clear' }]);
  });

  it('keeps an idle uncertain run as a same-session resend and queue fence', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession();
    const uncertain = accept(session.id, 'same-chat-uncertain', 'may still be running');
    seedDeliveredRun(store, session, uncertain.id, 'uncertain', { terminalState: 'running', receipt: false });
    seedNativeRun(store, uncertain.id, ['uncertain'], { stage: 'confirmation' });
    store.updateSession(session.id, { state: 'idle' });
    const queued = accept(session.id, 'same-chat-queued', '/clear');
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    native.currentStatus = { phase: 'idle' };
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await pause(20);

    expect(store.getRun(uncertain.id).native?.delivery).toBe('uncertain');
    expect(store.getRun(queued.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued' } });
    expect(runtime.ensureCalls).toEqual([]);
    expect(native.writes).toEqual([]);
  });

  it('binds a unique post-baseline user echo and completes it on its turn end, not on output then idle', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'command-observe', 'inspect the project');
    // Pre-seed a live terminal so the dispatcher stays on the paste path.
    const terminalId = `terminal-${session.id}`;
    store.updateSession(session.id, { terminalId, state: 'running' });
    saveNativeTerminal(store, store.getSession(session.id));
    const native = new FakeNative(store), runtime = makeRuntime();
    native.events = [makeEvent(session.id, 10, 'agent_message_chunk', 'previous turn')];
    native.echoOnWrite = true;
    const send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => send.close(), () => store.close());

    send.kick();
    await until(() => store.getRun(run.id).native?.delivery === 'observed', 'transcript echo binding');
    expect(store.getRun(run.id)).toMatchObject({ state: 'running', native: { nativeMessageId: 'native-11', baselineSequence: 10, cursorSessionId: session.cursorSessionId } });
    expect(store.getRun(run.id).native?.timings?.firstOutputAt).toBeUndefined();

    native.emit(session.id, { type: 'events', events: [makeEvent(session.id, 12, 'agent_message_chunk', 'new answer')] });
    expect(store.getRun(run.id).native?.timings?.firstOutputAt).toEqual(expect.any(Number));
    expect(store.getRun(run.id).state).toBe('running');
    const queued = accept(session.id, 'after-answer', 'next message');
    for (const kind of ['awaiting_turn_end', 'retrying'] as const) {
      native.emit(session.id, { type: 'status', status: {
        phase: 'busy', activeTurn: { nativeSessionId: session.cursorSessionId!, turnId: 'live-turn' },
        turnProgress: { kind, turnId: 'live-turn', since: new Date().toISOString() },
      } });
      expect(store.getRun(queued.id).native?.delivery).toBe('queued');
    }
    native.emit(session.id, { type: 'status', status: { phase: 'idle' } });
    expect(store.getRun(run.id).state).toBe('running');
    native.emit(session.id, { type: 'events', events: [{ ...makeEvent(session.id, 13, 'run_completed', ''), data: { commandId: run.commandId } }] });
    expect(store.getRun(run.id)).toMatchObject({ state: 'completed', native: { delivery: 'observed', stage: 'completed' } });
    await until(() => store.getRun(queued.id).native?.delivery === 'observed', 'next message after the turn ends');
    expect(native.writes.map(write => write.text)).toEqual([run.prompt, queued.prompt]);
  });

  it('closes an observed run as unconfirmed once the provider stays idle with no turn, and sends the next message without resending it', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'command-lost-completion', 'inspect the project');
    const terminalId = `terminal-${session.id}`;
    store.updateSession(session.id, { terminalId, state: 'running' });
    saveNativeTerminal(store, store.getSession(session.id));
    const native = new FakeNative(store), runtime = makeRuntime();
    native.echoOnWrite = true;
    const send = new NativeDispatcher(store, native as never, runtime as never, workspace as never, { intervalMs: 60_000, idleReconcileMs: 20 });
    cleanups.push(() => send.close(), () => store.close());

    send.kick();
    await until(() => store.getRun(run.id).native?.delivery === 'observed', 'transcript echo binding');
    // The turn never delivers its end, so idle alone cannot complete this run. The status keeps
    // claiming that same turn (only the lost end would clear the claim); the idle screen must still
    // settle the run as unconfirmed once it has stayed idle past the reconcile window.
    seedNativeRun(store, run.id, ['observed'], { nativeTurnId: 'turn-lost-stop' });
    const next = accept(session.id, 'command-after-lost-completion', 'and the tests');
    const idle: NativeStatus = { phase: 'idle', activeTurn: { nativeSessionId: session.cursorSessionId!, turnId: 'turn-lost-stop' } };
    native.emit(session.id, { type: 'status', status: idle });
    expect(store.getRun(run.id).state).toBe('running');
    expect(store.getRun(next.id).native?.delivery).toBe('queued');
    await pause(40);
    native.emit(session.id, { type: 'status', status: idle });
    expect(store.getRun(run.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'cancelled', stage: 'turn_outcome_unknown' } });
    await until(() => native.writes.length === 2, 'the queued message to be sent');
    expect(native.writes.filter(write => write.text === 'inspect the project')).toHaveLength(1);
    expect(native.writes[1]!.text).toBe('and the tests');
  });

  it('keeps waiting past the idle window while another Stop hook is still running, then takes the late outcome', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'command-slow-stop-hooks', 'inspect the project');
    const terminalId = `terminal-${session.id}`;
    store.updateSession(session.id, { terminalId, state: 'running' });
    saveNativeTerminal(store, store.getSession(session.id));
    const native = new FakeNative(store), runtime = makeRuntime();
    native.echoOnWrite = true;
    const send = new NativeDispatcher(store, native as never, runtime as never, workspace as never, { intervalMs: 60_000, idleReconcileMs: 200 });
    cleanups.push(() => send.close(), () => store.close());

    send.kick();
    await until(() => store.getRun(run.id).native?.delivery === 'observed', 'transcript echo binding');
    seedNativeRun(store, run.id, ['observed'], { nativeTurnId: 'turn-slow-stop' });
    const idle: NativeStatus = { phase: 'idle', activeTurn: { nativeSessionId: session.cursorSessionId!, turnId: 'turn-slow-stop' } };
    native.emit(session.id, { type: 'status', status: idle });
    await pause(60);
    native.emit(session.id, { type: 'status', status: idle });
    // Inside the reconcile window the Stop hook chain may still be running: the run must not be
    // shown as unconfirmed and corrected a moment later.
    expect(store.getRun(run.id)).toMatchObject({ state: 'running' });
    // The turn duration only reaches the transcript once the other hooks finish.
    native.emit(session.id, { type: 'events', events: [{
      ...makeEvent(session.id, 20, 'run_completed', ''),
      nativeTurnId: 'turn-slow-stop',
      data: { commandId: run.commandId },
    }] });
    expect(store.getRun(run.id)).toMatchObject({ state: 'completed', native: { stage: 'completed' } });
  });

  it('reconciles an idle status that arrived before the transcript echo without requiring another status event', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'command-idle-before-echo', 'inspect the project');
    const native = new FakeNative(store), runtime = makeRuntime();
    native.events = [makeEvent(session.id, 10, 'agent_message_chunk', 'previous turn')];
    const send = new NativeDispatcher(store, native as never, runtime as never, workspace as never, { intervalMs: 60_000, idleReconcileMs: 20 });
    cleanups.push(() => send.close(), () => store.close());

    send.kick();
    await until(() => store.getRun(run.id).native?.delivery === 'input_sent', 'input written before delayed transcript echo');
    await until(() => runtime.activeCalls === 0, 'initial post-send snapshot to finish');

    // The CLI finishes before its transcript echo is persisted. Its idle event therefore cannot
    // complete the run yet because the run is still input_sent and has not bound a native message.
    native.currentStatus = { phase: 'idle' };
    native.emit(session.id, { type: 'status', status: native.currentStatus });
    expect(store.getRun(run.id).state).toBe('queued');

    native.emit(session.id, { type: 'events', events: [
      makeEvent(session.id, 11, 'user_message_chunk', 'inspect the project'),
      makeEvent(session.id, 12, 'agent_message_chunk', 'answer already finished'),
    ] });
    expect(store.getRun(run.id)).toMatchObject({ state: 'running', native: { delivery: 'observed' } });
    expect(store.getRun(run.id).native?.timings?.firstOutputAt).toEqual(expect.any(Number));

    // No new stream status arrives: the dispatcher reads the status itself. Idle names no turn, so the
    // run waits for its end and, when none comes, closes as unconfirmed.
    const emittedStatuses = native.emittedStatusCount;
    const reads = native.statusCalls;
    send.kick();
    expect(native.statusCalls).toBe(reads + 1);
    expect(store.getRun(run.id).state).toBe('running');
    await pause(40);
    send.kick();
    expect(native.emittedStatusCount).toBe(emittedStatuses);
    expect(store.getRun(run.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'cancelled', stage: 'turn_outcome_unknown' } });
  });

  it('queries only unfinished native runs from the indexed JSON state', () => {
    const { store, createSession, accept } = setup();
    const session = createSession(), otherSession = createSession();
    const done = accept(session.id, 'finished-command', '/clear');
    seedNativeRun(store, done.id, ['queued'], { delivery: 'input_sent' }, { state: 'completed' });
    const pending = accept(session.id, 'pending-command', 'wait for me');
    const latest = accept(session.id, 'latest-command', 'latest request');
    const other = accept(otherSession.id, 'other-session-command', 'other session');
    const result = store.listActiveRuns();
    expect(result.map((run) => run.id)).toEqual([pending.id, latest.id, other.id]);
    expect(store.listActiveRuns(session.id).map((run) => run.id)).toEqual([pending.id, latest.id]);
    expect(store.findRunByCommand(session.id, 'pending-command')?.id).toBe(pending.id);
    expect(store.listRecentNativeRuns(session.id, 2).map((run) => run.id)).toEqual([latest.id, pending.id]);
    expect(store.listRecentNativeRuns(otherSession.id).map((run) => run.id)).toEqual([other.id]);
    const indexes = (store.db.prepare("PRAGMA index_list('runs')").all() as Array<{ name: string }>).map(index => index.name);
    expect(indexes).toEqual(expect.arrayContaining(['run_active', 'run_reconcilable']));
    expect(indexes).not.toContain('run_native_unfinished');

    const recentPlan = store.db.prepare(`EXPLAIN QUERY PLAN SELECT r.json FROM runs r JOIN sessions s ON s.id=r.session_id
      WHERE r.session_id=? AND json_extract(s.json,'$.kind')='native' ORDER BY r.rowid DESC LIMIT ?`).all(session.id, 100) as Array<{ detail: string }>;
    expect(recentPlan.some((step) => step.detail.includes('session_id=?'))).toBe(true);
    store.close();
  });

  it('does not turn a completed native command into uncertain during restart recovery', () => {
    const { store, createSession, accept } = setup();
    const session = createSession(), run = accept(session.id, 'completed-before-restart', '/clear');
    seedNativeRun(store, run.id, ['queued'], { delivery: 'input_sent' }, { state: 'completed' });
    store.recoverInterruptedRuns();
    expect(store.getRun(run.id)).toMatchObject({ state: 'completed', native: { delivery: 'input_sent' } });
    store.close();
  });

  it('checks late evidence without another write and does not offer release without provider proof', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'late-check', 'one message');
    store.updateSession(session.id, { nativeSessionId: session.cursorSessionId });
    seedNativeRun(store, run.id, ['queued'], { delivery: 'uncertain', nativeSessionId: session.cursorSessionId, baselineSequence: 0 }, { state: 'interrupted' });
    const backend = new FakeNative(store); backend.currentStatus = { phase: 'idle' };
    const dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      expect((await dispatcher.check(session.id, run.id)).canContinue).toBe(false);
      backend.events = [{ ...makeEvent(session.id, 1, 'user_message_chunk', run.prompt), data: { commandId: run.commandId } }];
      expect((await dispatcher.check(session.id, run.id)).run.native?.delivery).toBe('observed');
      expect(backend.writes).toEqual([]);
    } finally { await dispatcher.close(); store.close(); }
  });

  it('requires the reviewed queue and preserves late receipt correction after releasing an unknown input', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'release-original', 'old input');
    store.updateSession(session.id, { nativeSessionId: session.cursorSessionId });
    seedNativeRun(store, run.id, ['queued'], { delivery: 'uncertain', nativeSessionId: session.cursorSessionId, baselineSequence: 0 }, { state: 'interrupted' });
    const backend = Object.assign(new FakeNative(store), { canReleaseInput: async () => true });
    backend.currentStatus = { phase: 'idle' };
    const dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      await expect(dispatcher.continue(session.id, run.id, ['not-the-current-queue'])).rejects.toMatchObject({ code: 'NATIVE_QUEUE_CHANGED' });
      const released = await dispatcher.continue(session.id, run.id, []);
      expect(released.native?.queueReleasedAt).toBeTruthy();
      expect(released).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain' } });
      dispatcher.kick();
      backend.emit(session.id, { type: 'events', events: [{ ...makeEvent(session.id, 1, 'native_input_receipt', run.prompt), data: { commandId: run.commandId } }] });
      expect(store.getRun(run.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'observed', queueReleasedAt: released.native?.queueReleasedAt } });
      backend.emit(session.id, { type: 'events', events: [{ ...makeEvent(session.id, 2, 'run_completed', ''), data: { commandId: run.commandId } }] });
      expect(store.getRun(run.id).state).toBe('completed');
      expect(backend.writes).toEqual([]);
    } finally { await dispatcher.close(); store.close(); }
  });

  it('checks and continues an unidentified Turn-1 uncertain run across same-terminal binding while refusing a different terminal', async () => {
    const { store, project, accept, workspace, makeRuntime } = setup();
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'antigravity', model: config.model, mode: config.mode });
    const bound = store.updateSession(session.id, { terminalId: 'terminal-turn1' });
    const run = accept(bound.id, 'turn1-uncertain', 'first turn prompt');
    seedNativeRun(store, run.id, ['queued'], {
      delivery: 'uncertain', stage: 'confirmation', backendId: 'antigravity', terminalId: 'terminal-turn1',
    }, { state: 'interrupted' });
    const backend = Object.assign(new FakeNative(store), { canReleaseInput: vi.fn(async () => true) });
    backend.currentStatus = { phase: 'idle' };
    const send = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    try {
      expect((await send.check(bound.id, run.id)).canContinue).toBe(true);

      // A different terminal cannot vouch for an unidentified Turn-1 send.
      store.updateSession(bound.id, { terminalId: 'terminal-other' });
      expect((await send.check(bound.id, run.id)).canContinue).toBe(false);

      // Returning to the same terminal continues cleanly even after nativeSessionId binds.
      store.updateSession(bound.id, { terminalId: 'terminal-turn1', nativeSessionId: 'bound-turn1-chat' });
      expect((await send.check(bound.id, run.id)).canContinue).toBe(true);
      const released = await send.continue(bound.id, run.id, []);
      expect(released.native?.queueReleasedAt).toBeTruthy();
      expect(backend.writes).toEqual([]);
    } finally { await send.close(); store.close(); }
  });

  it('auto-releases an unidentified Turn-1 uncertain run only on its original terminal, never on a recreated one', async () => {
    const { store, project, accept, workspace, makeRuntime } = setup();
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'antigravity', model: config.model, mode: config.mode });
    const old = accept(session.id, 'turn1-stuck', 'stuck prompt');
    seedNativeRun(store, old.id, ['queued'], {
      delivery: 'uncertain', stage: 'confirmation', backendId: 'antigravity', terminalId: 'terminal-turn1',
      timings: { dispatchAt: nowForTest() - 60_000 },
    }, { state: 'interrupted', error: '暂时无法确认是否已发送' });
    store.updateSession(session.id, { terminalId: 'terminal-recreated', nativeSessionId: 'bound-chat' });
    const queued = accept(session.id, 'turn1-followup', 'next prompt');
    const canReleaseAfterLaterTurn = vi.fn(async () => true);
    const native = Object.assign(new FakeNative(store), { canReleaseAfterLaterTurn });
    native.argvInitialPrompt = false;
    native.currentStatus = { phase: 'idle' };
    const send = dispatcher(store, native, makeRuntime(), workspace);
    try {
      send.kick();
      await pause(30);
      expect(canReleaseAfterLaterTurn).not.toHaveBeenCalled();
      expect(store.getRun(old.id).native?.queueReleasedAt).toBeUndefined();
      expect(native.writes).toEqual([]);

      store.updateSession(session.id, { terminalId: 'terminal-turn1' });
      send.kick();
      await until(() => store.getRun(old.id).native?.queueReleasedAt !== undefined && native.writes.length === 1, 'same-terminal turn1 release');
      expect(native.writes).toEqual([{ sessionId: session.id, text: 'next prompt' }]);
      expect(store.getRun(queued.id).native?.delivery).not.toBe('queued');
    } finally { await send.close(); store.close(); }
  });

  it('admits a queued message when the CLI is offline despite earlier released uncertain history', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), old = accept(session.id, 'released-old', 'old input');
    seedNativeRun(store, old.id, ['queued'], {
      delivery: 'uncertain', stage: 'confirmation', queueReleasedAt: new Date(0).toISOString(),
    }, { state: 'interrupted' });
    const next = accept(session.id, 'next-after-offline', 'new input');
    const backend = new FakeNative(store), runtime = makeRuntime();
    backend.argvInitialPrompt = false;
    backend.currentStatus = { phase: 'offline' };
    const dispatcher = new NativeDispatcher(store, backend, runtime, workspace as never);
    try {
      expect(dispatcher.queue(session.id, backend.currentStatus)).toEqual({ next: next.id });
      expect(dispatcher.busy(session.id)).toBe(true);
      dispatcher.kick();
      await until(() => backend.writes.length === 1, 'offline released history admits next run');
      expect(runtime.ensureCalls).toEqual([session.id]);
      expect(backend.writes).toEqual([{ sessionId: session.id, text: 'new input' }]);
    } finally { await dispatcher.close(); store.close(); }
  });

  it('requeues without writing when reconnecting an offline session reveals an active turn', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), old = accept(session.id, 'released-before-reconnect', 'old input');
    seedNativeRun(store, old.id, ['queued'], {
      delivery: 'uncertain', stage: 'confirmation', queueReleasedAt: new Date(0).toISOString(),
    }, { state: 'interrupted' });
    const next = accept(session.id, 'wait-for-reconnected-turn', 'new input');
    const backend = new FakeNative(store), runtime = makeRuntime();
    backend.argvInitialPrompt = false;
    backend.currentStatus = { phase: 'offline' };
    const baseEnsure = runtime.ensure.bind(runtime);
    runtime.ensure = async (targetSession, options) => {
      await baseEnsure(targetSession, options);
      backend.currentStatus = { phase: 'busy', activeTurn: { nativeSessionId: session.cursorSessionId!, turnId: 'live-turn' } };
    };
    const dispatcher = new NativeDispatcher(store, backend, runtime, workspace as never);
    try {
      dispatcher.kick();
      await until(() => runtime.ensureCalls.length === 1 && store.getRun(next.id).native?.stage === 'waiting', 'reconnected busy session requeues run');
      expect(backend.writes).toEqual([]);
      expect(store.getRun(next.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued', stage: 'waiting' } });
    } finally { await dispatcher.close(); store.close(); }
  });

  it.each([
    { label: 'released steer + idle dispatchHold', steer: true, dispatchHold: () => null as null },
    { label: 'released message + idle dispatchHold', steer: false, dispatchHold: () => null as null },
    { label: 'released message without dispatchHold', steer: false, dispatchHold: undefined },
  ])('dispatches on first attempt while background tasks run ($label)', async ({ steer, dispatchHold }) => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession();
    const old = steer
      ? store.acceptNativeRun(session.id, 'old-steer', input('old steer'), config, session.configRevision, { target: { nativeSessionId: session.cursorSessionId!, turnId: 'stopped-turn' } })
      : accept(session.id, 'old-msg', 'old input');
    seedNativeRun(store, old.id, ['queued'], {
      delivery: 'uncertain',
      stage: steer ? 'steer_stopped' : 'confirmation',
      queueReleasedAt: new Date(0).toISOString(),
    }, { state: 'interrupted' });
    const next = accept(session.id, 'while-bg-runs', 'is python running locally');
    const backend = Object.assign(new FakeNative(store), dispatchHold ? { dispatchHold } : {});
    backend.argvInitialPrompt = false;
    backend.currentStatus = { phase: 'idle', activity: { compacting: false, background: 2 } };
    const runtime = makeRuntime();
    const send = new NativeDispatcher(store, backend, runtime, workspace as never, { intervalMs: 30 });
    try {
      expect(send.queue(session.id, backend.currentStatus)).toEqual({ next: next.id });
      send.kick();
      await until(() => backend.writes.length === 1, 'dispatched while background tasks run');
      expect(backend.writes).toEqual([{ sessionId: session.id, text: 'is python running locally' }]);
      expect(store.getRun(next.id).native?.attempt).toBe(1);
    } finally { await send.close(); store.close(); }
  });

  it('never lets post-ensure runtimeAdmissionHold reject a snapshot that pre-dispatch admission allowed', () => {
    const phases: Array<NativeStatus['phase']> = ['offline', 'starting', 'idle', 'busy', 'attention'];
    const holds: Array<'attention' | 'turn_running' | null | undefined> = [undefined, null, 'turn_running', 'attention'];
    for (const phase of phases) {
      for (const hasInteraction of [false, true]) {
        for (const hasActiveTurn of [false, true]) {
          for (const background of [0, 1]) {
            for (const compacting of [false, true]) {
              const status: NativeStatus = {
                phase,
                ...(hasInteraction ? { interaction: { id: 'i1', revision: 'r1', kind: 'permission' as const, title: 'Approve', options: [], actions: [] } } : {}),
                ...(hasActiveTurn ? { activeTurn: { nativeSessionId: 'chat-1', turnId: 'turn-1' } } : {}),
                activity: { compacting, background },
              };
              for (const providerHold of holds) {
                for (const releasedUnheard of [false, true]) {
                  for (const pendingRelaunch of [false, true]) {
                    for (const waitsWhileStarting of [false, true]) {
                      const facts = { status, providerHold, releasedUnheard, pendingRelaunch, waitsWhileStarting };
                      if (!runtimeAdmissionHold(facts)) {
                        expect(runtimeAdmissionHold({ ...facts, afterEnsure: true })).toBeUndefined();
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  });

  it('scopes hasReleasedUnheardTurn to main messages that can still belong to the current runtime', () => {
    const { store, createSession, accept } = setup();
    try {
      const created = createSession();
      const terminalId = `terminal-${created.id}`;
      const session = store.updateSession(created.id, { terminalId });
      saveNativeTerminal(store, session, 'running', 2);
      const findTerminal = (id: string) => store.findTerminal(id);

      const stoppedSteer = store.acceptNativeRun(session.id, 's1', input('steer'), config, session.configRevision, { target: { nativeSessionId: session.cursorSessionId!, turnId: 't0' } });
      seedNativeRun(store, stoppedSteer.id, ['queued'], { delivery: 'uncertain', stage: 'steer_stopped', terminalId, terminalEpoch: 2, queueReleasedAt: new Date(0).toISOString() }, { state: 'interrupted' });
      expect(hasReleasedUnheardTurn(session, [store.getRun(stoppedSteer.id)], findTerminal)).toBe(false);

      const oldEpoch = accept(session.id, 'm-old-epoch', 'old epoch');
      seedNativeRun(store, oldEpoch.id, ['queued'], { delivery: 'uncertain', stage: 'confirmation', terminalId, terminalEpoch: 1, queueReleasedAt: new Date(0).toISOString() }, { state: 'interrupted' });
      expect(hasReleasedUnheardTurn(session, [store.getRun(oldEpoch.id)], findTerminal)).toBe(false);

      const oldChat = accept(session.id, 'm-old-chat', 'old chat');
      seedNativeRun(store, oldChat.id, ['queued'], { delivery: 'uncertain', stage: 'confirmation', nativeSessionId: 'earlier-chat', terminalId, terminalEpoch: 2, queueReleasedAt: new Date(0).toISOString() }, { state: 'interrupted' });
      expect(hasReleasedUnheardTurn(session, [store.getRun(oldChat.id)], findTerminal)).toBe(false);

      const currentMsg = accept(session.id, 'm-current', 'same runtime');
      seedNativeRun(store, currentMsg.id, ['queued'], { delivery: 'uncertain', stage: 'confirmation', terminalId, terminalEpoch: 2, queueReleasedAt: new Date(0).toISOString() }, { state: 'interrupted' });
      expect(hasReleasedUnheardTurn(session, [store.getRun(currentMsg.id)], findTerminal)).toBe(true);

      store.updateTerminal(terminalId, { state: 'exited' });
      expect(hasReleasedUnheardTurn(session, [store.getRun(currentMsg.id)], findTerminal)).toBe(false);
    } finally { store.close(); }
  });

  it('publishes a bounded stop blockage while a streamed stop waits for the CLI', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession();
    const session = store.updateSession(created.id, { terminalId: `terminal-${created.id}` });
    const active = accept(session.id, 'running-task', 'still running');
    seedDeliveredRun(store, session, active.id, 'observed', { timings: { busyAt: nowForTest() } });
    const bound = store.getSession(session.id);
    seedNativeRun(store, active.id, ['observed'], { nativeTurnId: 'running-turn' });
    const stop = { requestId: 'stream-stop-blockage', nativeSessionId: bound.nativeSessionId!, turnId: 'running-turn', terminalId: bound.terminalId, terminalEpoch: store.getTerminal(bound.terminalId!).epoch };
    let finishStop!: () => void;
    const stopGate = new Promise<void>(resolve => { finishStop = resolve; });
    const native = Object.assign(new FakeNative(store), {
      terminateRuntime: async () => undefined,
      endTurn: async () => undefined,
    });
    native.setStatus(session.id, { phase: 'busy', activeTurn: { nativeSessionId: stop.nativeSessionId, turnId: stop.turnId } });
    native.interruptOperation = async () => { await stopGate; native.setStatus(session.id, { phase: 'idle' }); };
    const send = dispatcher(store, native, makeRuntime(), workspace);
    try {
      let accepted = false;
      const stopping = send.interrupt(session.id, stop, () => { accepted = true; });
      expect(accepted).toBe(true);
      const blockage = send.blockage(store.getSession(session.id), native.status(session.id));
      expect(blockage).toMatchObject({
        operation: 'stop',
        reason: 'stop_waiting_for_cli',
        target: { stopRequestId: 'stream-stop-blockage', runId: active.id, nativeTurnId: 'running-turn' },
        actions: [],
      });
      expect(blockage?.deadline).toBeTruthy();
      expect(Date.parse(blockage!.deadline!) - Date.parse(blockage!.since)).toBe(30_000);
      finishStop();
      await stopping;
      expect(send.blockage(store.getSession(session.id), native.status(session.id))).toBeNull();
    } finally { await send.close(); store.close(); }
  });

  it('surfaces release_input blockage for ordinary uncertain deliveries and allows continuing after runtime exit', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession();
    const session = store.updateSession(created.id, { terminalId: `terminal-${created.id}` });
    const uncertain = accept(session.id, 'timed-out-input', 'did it land');
    seedDeliveredRun(store, session, uncertain.id, 'input_sent');
    seedNativeRun(store, uncertain.id, ['input_sent'], { delivery: 'uncertain', stage: 'confirmation' }, { state: 'interrupted', error: 'receipt timeout' });
    let hold: 'attention' | 'turn_running' | null = null;
    const native = Object.assign(new FakeNative(store), {
      terminateRuntime: async () => undefined,
      dispatchHold: () => hold,
    });
    native.setStatus(session.id, { phase: 'busy' });
    const send = dispatcher(store, native, makeRuntime(), workspace);
    try {
      // While the CLI is busy and holding an uncertain send, offer end-runtime.
      expect(send.blockage(store.getSession(session.id), native.status(session.id))).toMatchObject({
        operation: 'release_input',
        reason: 'input_unconfirmed',
        target: { runId: uncertain.id },
        actions: [{ kind: 'end-runtime' }],
      });
      // Once the CLI is idle, fall back to check-status so the message row owns recovery.
      native.setStatus(session.id, { phase: 'idle' });
      expect(send.blockage(store.getSession(session.id), native.status(session.id))).toMatchObject({
        operation: 'release_input',
        reason: 'input_unconfirmed',
        target: { runId: uncertain.id },
        actions: [{ kind: 'check-status' }],
      });
      // A delivery stage or a terminal attention hold warrants inspection, not ending a runtime.
      const liveTerminal = store.getTerminal(session.terminalId!);
      store.annotateNativeRun(uncertain.id, { stage: 'pasted' });
      const staged = send.blockage(store.getSession(session.id), native.status(session.id));
      expect(staged?.actions.map(action => action.kind)).toEqual(['check-status', 'open-terminal']);
      expect(staged?.context).toBeUndefined();
      store.annotateNativeRun(uncertain.id, { stage: 'confirmation',
        diagnostic: { stage: 'input', code: 'AGY_INPUT_UNCONFIRMED', message: 'Input unconfirmed', at: new Date().toISOString() } });
      expect(send.blockage(store.getSession(session.id), native.status(session.id))?.actions.map(action => action.kind))
        .toEqual(['check-status', 'open-terminal']);
      store.annotateNativeRun(uncertain.id, { stage: 'submitting', diagnostic: undefined });
      expect(send.blockage(store.getSession(session.id), native.status(session.id))?.actions.map(action => action.kind))
        .toEqual(['check-status']);
      store.annotateNativeRun(uncertain.id, { stage: 'confirmation' });
      hold = 'attention';
      const attention = send.blockage(store.getSession(session.id), native.status(session.id));
      expect(attention?.context).toBeUndefined();
      expect(attention?.actions.map(action => action.kind)).toEqual(['check-status', 'open-terminal']);
      hold = null;
      // When a partial paste left an unverified draft in the terminal, offer end-runtime and open-terminal even while idle.
      seedNativeRun(store, uncertain.id, ['uncertain'], {
        diagnostic: { code: 'NATIVE_INPUT_PARTIAL', message: 'Cursor still holds an unverified draft', at: new Date().toISOString() },
      });
      expect(send.blockage(store.getSession(session.id), native.status(session.id))).toMatchObject({
        operation: 'release_input',
        reason: 'input_unconfirmed',
        target: { runId: uncertain.id },
        context: { cause: 'composer_draft' },
        actions: [
          { kind: 'end-runtime' },
          { kind: 'open-terminal', token: `${liveTerminal.id}:${liveTerminal.epoch}` },
        ],
      });
      // Once the CLI process is proven exited and offline, check/continue releases the queue without resending.
      store.updateTerminal(session.terminalId!, { state: 'exited' });
      native.setStatus(session.id, { phase: 'offline' });
      const recovery = await send.check(session.id, uncertain.id);
      expect(recovery.canContinue).toBe(true);
      await send.continue(session.id, uncertain.id, recovery.queuedRunIds);
      expect(store.getRun(uncertain.id).native?.queueReleasedAt).toBeTruthy();
      expect(send.blockage(store.getSession(session.id), native.status(session.id))).toBeNull();
    } finally { await send.close(); store.close(); }
  });

  it.each(['idle', 'starting'] as const)('only surfaces an unreadable %s terminal for the queued send and wakes without a user action', async phase => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession();
    const session = store.updateSession(created.id, { terminalId: `terminal-${created.id}` });
    saveNativeTerminal(store, session, 'running', 1, 'native');
    let hold: 'attention' | 'turn_running' | null = 'attention';
    const native = Object.assign(new FakeNative(store), { dispatchHold: () => hold });
    native.currentStatus = { phase };
    const send = dispatcher(store, native, makeRuntime(), workspace);
    const off = send.watchPhase(session.id, () => undefined);
    cleanups.push(() => store.close(), () => send.close(), off);
    const blockage = () => send.blockage(store.getSession(session.id), native.status(session.id));
    expect(blockage()).toBeNull();
    hold = 'turn_running';
    const queued = accept(session.id, 'waiting-for-input', 'hello');
    send.kick();
    await until(() => native.listeners.has(session.id), 'watching the held queue');
    expect(blockage()).toBeNull();
    hold = 'attention';
    expect(blockage()).toMatchObject({
      reason: 'send_waiting_for_terminal', target: { runId: queued.id }, actions: [{ kind: 'open-terminal' }],
    });
    expect(native.writes).toEqual([]);
    hold = null;
    native.emit(session.id, { type: 'status', status: { phase: 'idle' } });
    await until(() => native.writes.length === 1, 'sent after terminal recovery');
    expect(blockage()).toBeNull();
    expect(native.writes).toEqual([{ sessionId: session.id, text: 'hello' }]);
  });

  it('publishes config and terminal-attention blockages across non-relaunching and terminal backends', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession();
    const terminalId = `terminal-${created.id}`;
    const session = store.updateSession(created.id, { terminalId, backendId: 'codex', nativeRuntime: { address: 'unix:/tmp/codex.sock', fingerprint: 'fp-1' } });
    saveNativeTerminal(store, session, 'running', 1, 'native');
    const native = Object.assign(new FakeNative(store), {
      traits: () => ({}),
      configWait: () => ({ cause: 'profile_pending', restart: { token: 'fp-1:unix:/tmp/codex.sock' }, needsTerminal: false }),
    });
    const send = dispatcher(store, native, makeRuntime(), workspace);
    const off = send.watchPhase(session.id, () => undefined);
    try {
      // Non-relaunching backend (Codex) publishes profile_pending config blockage with restart-backend action.
      expect(send.blockage(store.getSession(session.id), { phase: 'idle', profilePending: true })).toMatchObject({
        operation: 'reconfigure',
        reason: 'config_pending',
        context: { cause: 'profile_pending' },
        actions: [{ kind: 'restart-backend', token: 'fp-1:unix:/tmp/codex.sock' }],
      });
      // Terminal-backed session with terminal attention publishes send_waiting_for_terminal blockage with open-terminal exit.
      const queued = accept(session.id, 'waiting-for-terminal', 'hello');
      const terminal = store.getTerminal(session.terminalId!);
      expect(send.blockage(store.getSession(session.id), { phase: 'attention', requiredAction: { reason: 'terminal', target: 'terminal' } })).toMatchObject({
        operation: 'send',
        reason: 'send_waiting_for_terminal',
        target: { runId: queued.id },
        actions: [{ kind: 'open-terminal', token: `${terminal.id}:${terminal.epoch}` }],
      });
    } finally { off(); await send.close(); store.close(); }
  });

  it('re-probes canReleaseAfterLaterTurn after browser releases terminal control', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession();
    const terminalId = `terminal-${created.id}`;
    const session = store.updateSession(created.id, { terminalId, nativeSessionId: 'native-session' });
    saveNativeTerminal(store, session, 'running', 1, 'native');
    store.updateTerminal(terminalId, { ownerId: 'browser-1', epoch: 1 });
    const uncertain = accept(session.id, 'uncertain-before-release', 'old prompt');
    seedDeliveredRun(store, session, uncertain.id, 'input_sent', { receipt: false });
    store.updateTerminal(terminalId, { ownerId: 'browser-1', epoch: 1 });
    seedNativeRun(store, uncertain.id, ['input_sent'], {
      delivery: 'uncertain', stage: 'confirmation', timings: { dispatchAt: Date.now() - 60_000 },
    }, { state: 'interrupted', error: 'receipt timeout' });
    const native = Object.assign(new FakeNative(store), {
      canReleaseAfterLaterTurn: vi.fn(async () => !store.getTerminal(terminalId).ownerId),
    });
    native.currentStatus = { phase: 'idle' };
    native.initialStatus = native.currentStatus;
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const send = dispatcher(store, native, makeRuntime(), workspace);
    const delay = SERVER_BUDGET.deliveryReleaseRetryMs;
    const attempts = 1 + SERVER_BUDGET.deliveryReleaseMaxRetries;
    try {
      // Exhaust all initial probes while the browser still owns the terminal.
      send.kick(session.id);
      await vi.advanceTimersByTimeAsync(delay * (attempts + 1));
      expect(native.canReleaseAfterLaterTurn).toHaveBeenCalledTimes(attempts);
      expect(store.getRun(uncertain.id).native?.queueReleasedAt).toBeUndefined();
      // Releasing browser control increments epoch and clears ownerId; the probe key changes and releases immediately.
      store.updateTerminal(terminalId, { ownerId: undefined, epoch: 2 });
      send.kick(session.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(native.canReleaseAfterLaterTurn).toHaveBeenCalledTimes(attempts + 1);
      expect(store.getRun(uncertain.id).native?.queueReleasedAt).toBeTruthy();
    } finally { await send.close(); vi.useRealTimers(); store.close(); }
  });

  it('releases an uncertain blockage while a later distinct turn is running without racing queued follow-ups', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession();
    const terminalId = `terminal-${created.id}`;
    const session = store.updateSession(created.id, { terminalId, nativeSessionId: 'native-session' });
    const uncertain = accept(session.id, 'uncertain-before-busy', 'old prompt');
    seedDeliveredRun(store, session, uncertain.id, 'input_sent', { receipt: false });
    seedNativeRun(store, uncertain.id, ['input_sent'], {
      delivery: 'uncertain', stage: 'confirmation', timings: { dispatchAt: Date.now() - 60_000 },
    }, { state: 'interrupted', error: 'receipt timeout' });
    const queued = accept(session.id, 'queued-while-busy', 'next prompt');
    const native = Object.assign(new FakeNative(store), {
      canReleaseAfterLaterTurn: vi.fn(async () => native.status(session.id).phase === 'busy'),
    });
    native.argvInitialPrompt = false;
    native.currentStatus = { phase: 'busy', activeTurnId: 'later-turn' };
    native.initialStatus = native.currentStatus;
    const send = dispatcher(store, native, makeRuntime(), workspace);
    try {
      send.kick(session.id);
      await until(() => store.getRun(uncertain.id).native?.queueReleasedAt !== undefined, 'busy later-turn release');
      expect(send.blockage(store.getSession(session.id), native.status(session.id))).toBeNull();
      // The queued follow-up must wait for the running turn to finish instead of racing it.
      expect(native.writes).toEqual([]);
      expect(store.getRun(queued.id).native?.delivery).toBe('queued');
    } finally { await send.close(); store.close(); }
  });

  it.each(['turn_running', 'attention'] as const)('does not time out an input_sent run while idle status carries a %s dispatchHold, and times out once the hold clears', async activeHold => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const created = createSession();
    const session = store.updateSession(created.id, { terminalId: `terminal-${created.id}` });
    let hold: 'attention' | 'turn_running' | null = activeHold;
    const native = Object.assign(new FakeNative(store), { dispatchHold: () => hold });
    native.setStatus(session.id, { phase: 'idle' });
    const run = accept(session.id, 'held-confirmation', 'queued in cli tray');
    seedDeliveredRun(store, session, run.id, 'input_sent', {
      receipt: false,
      epoch: 8,
      timings: { dispatchAt: nowForTest() - 600, inputSentAt: nowForTest() - 500 },
    });
    const send = new NativeDispatcher(store, native, makeRuntime(), workspace as never, { confirmationMs: 40, intervalMs: 20 });
    try {
      send.kick(session.id);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(store.getRun(run.id)).toMatchObject({
        state: 'queued',
        native: { delivery: 'input_sent', stage: 'confirmation' },
      });

      hold = null;
      await until(() => store.getRun(run.id).native?.delivery === 'uncertain', 'times out once dispatchHold clears');
      expect(store.getRun(run.id)).toMatchObject({
        state: 'interrupted',
        native: { delivery: 'uncertain', stage: 'confirmation', diagnostic: { code: 'NATIVE_RECEIPT_TIMEOUT' } },
      });
    } finally { await send.close(); store.close(); }
  });
});
