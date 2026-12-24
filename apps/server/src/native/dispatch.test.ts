// Split from dispatch.test.ts — core durable delivery and the spawn/write path.
// Shared FakeNative/FakeRuntime/setup/seed helpers live in tests/helpers/dispatch-harness.ts.
import { afterEach, describe, expect, it } from 'vitest';
import type { NativeDeliveryState, NativeStatus, NativeWorkbenchEvent, Session, TerminalInfo } from '../../../../packages/contracts/src/index.js';
import { SessionControlSnapshotSchema } from '../../../../packages/contracts/src/schema/sync.js';
import { AppError } from '../errors.js';
import { NativeDispatcher, type DispatchObservation, type NativeDispatcherBackend } from './dispatch.js';
import { buildSessionControlSnapshot } from './control.js';
import { seedNativeRun, seedRun } from '../store/testing.js';

import { input, config, pause, until, deferred, makeEvent, FakeNative, FakeProtocolBackend, FakeRuntime, setup, saveNativeTerminal, dispatcher } from '../../../../tests/helpers/dispatch-harness.js';

describe('NativeDispatcher durable delivery', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  it('shares call capacity across callers, skips cancelled requests and recovers the queue on restart', async () => {
    const { store, project, createSession, accept, workspace, makeRuntime } = setup();
    const backend = new FakeNative(store), runtime = makeRuntime();
    const start = () => new NativeDispatcher(store, backend, runtime as never, workspace as never, { callConcurrency: 1 });
    const call = (commandId: string) => {
      const origin = { kind: 'call' as const, sessionId: createSession().id };
      const session = store.createSession({ projectId: project.id, kind: 'native', origin });
      return accept(session.id, commandId, commandId);
    };
    const first = call('call-open-a'), cancelled = call('call-open-b'), next = call('call-follow-c');
    const regular = accept(createSession().id, 'user-message', 'hello');
    const dispatch = start();
    cleanups.push(() => store.close(), () => dispatch.close());
    dispatch.kick();
    await until(() => [first, regular].every(run => store.getRun(run.id).native?.delivery === 'input_sent'), 'first call and user turn');
    expect(runtime.ensureCalls).toEqual([first.sessionId, regular.sessionId]);
    expect(dispatch.queue(next.sessionId, backend.status(next.sessionId)).next).toBeUndefined();
    dispatch.cancel(cancelled.sessionId, cancelled.id);
    seedNativeRun(store, first.id, ['input_sent'], { delivery: 'observed' }, { state: 'running' });
    await dispatch.close();

    const resumed = start();
    cleanups.push(() => resumed.close());
    resumed.kick();
    await pause();
    expect(store.getRun(next.id).native?.delivery).toBe('queued');
    store.updateSession(first.sessionId, { state: 'waiting' });
    await until(() => store.getRun(next.id).native?.delivery === 'input_sent', 'waiting for approval frees capacity');
    store.updateSession(first.sessionId, { state: 'running' });
    const last = call('call-open-d');
    resumed.kick(last.sessionId);
    seedNativeRun(store, next.id, ['input_sent'], { delivery: 'observed' }, { state: 'completed' });
    await pause();
    expect(store.getRun(last.id).native?.delivery).toBe('queued');
    seedRun(store, first.id, { state: 'completed' });
    await until(() => store.getRun(last.id).native?.delivery === 'input_sent', 'next call after both turns end');
    expect(runtime.ensureCalls).toEqual([first.sessionId, regular.sessionId, next.sessionId, last.sessionId]);
  });

  it.each([false, true])('retains an offline session message through recovery (fails: %s)', async fails => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { nativeSessionId: 'saved-conversation' });
    const run = accept(session.id, 'recover-and-send', 'continue the task');
    const runtime = makeRuntime(), backend = new FakeNative(store), gate = deferred();
    backend.currentStatus = { phase: 'offline' };
    backend.argvInitialPrompt = false;
    runtime.blockedSessionId = session.id;
    runtime.gate = gate.promise;
    if (fails) runtime.ensureError = new Error('Saved conversation could not be restored');
    const send = dispatcher(store, backend, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());
    send.kick();
    await until(() => runtime.ensureCalls.length === 1, 'pending recovery');
    expect(store.getRun(run.id)).toMatchObject({
      commandId: 'recover-and-send', prompt: 'continue the task',
      native: { delivery: 'preparing', stage: 'resuming', input: input('continue the task') },
    });
    expect(backend.writes).toEqual([]);
    gate.resolve();
    await until(() => store.getRun(run.id).native?.delivery === (fails ? 'failed' : 'input_sent'), 'recovery result');
    const retained = accept(session.id, 'recover-and-send', 'continue the task');
    expect(retained.id).toBe(run.id);
    send.kick();
    await pause();
    expect(runtime.ensureCalls).toEqual([session.id]);
    expect(backend.writes).toEqual(fails ? [] : [{ sessionId: session.id, text: 'continue the task' }]);
    expect(store.getRun(run.id)).toMatchObject({
      commandId: 'recover-and-send', prompt: 'continue the task',
      native: { input: input('continue the task'), stage: fails ? 'prepare' : 'confirmation' },
      ...(fails ? { state: 'failed', error: 'Saved conversation could not be restored' } : {}),
    });
  });

  it('keeps a message sent to an offline session inline while only its own delivery holds it (A6)', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { nativeSessionId: 'saved-conversation' });
    const run = accept(session.id, 'resume-and-send', 'continue the task');
    const runtime = makeRuntime(), backend = new FakeNative(store), lock = deferred();
    backend.currentStatus = { phase: 'offline' };
    backend.argvInitialPrompt = false;
    runtime.ensureError = new AppError('CLI_BUSY', 'Try again later', 409);
    const locked = runtime.withSession.bind(runtime);
    runtime.withSession = async (id, action) => { await lock.promise; return locked(id, action); };
    const send = dispatcher(store, backend, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());
    const seen = () => {
      const status = backend.status(session.id), queue = send.queue(session.id, status);
      const entry = buildSessionControlSnapshot({ revision: 1, session: store.getSession(session.id), status, queue, taken: send.taken(session.id), runs: store.listActiveRuns(session.id) }).inbox.find(item => item.id === run.id);
      return [queue.held?.reason, entry?.placement];
    };
    expect(seen()).toEqual([undefined, 'sending']);
    send.kick();
    // Its worker waits for the session lock (a resume holds it) before the run leaves `queued`.
    await until(() => send.taken(session.id) === run.id, 'worker took the run');
    expect(store.getRun(run.id).native?.delivery).toBe('queued');
    expect(seen()).toEqual(['sending', 'sending']);
    // The CLI refuses it while it comes up; the run backs off in `queued`.
    lock.resolve();
    await until(() => store.getRun(run.id).native?.attempt === 1 && store.getRun(run.id).native?.delivery === 'queued', 'refused and backing off');
    expect(seen()).toEqual(['retrying', 'sending']);
    // A second message waits behind it.
    const later = accept(session.id, 'after-resume', 'and then this');
    const status = backend.status(session.id);
    expect(buildSessionControlSnapshot({ revision: 2, session: store.getSession(session.id), status, queue: send.queue(session.id, status), runs: store.listActiveRuns(session.id) }).inbox.find(item => item.id === later.id)?.placement).toBe('queued');
  });

  it.each(['running', 'cold'] as const)('sends to a %s CLI without waiting for a checkpoint that never finishes', async cli => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    let session = createSession();
    if (cli === 'running') session = store.updateSession(session.id, { terminalId: `terminal-${session.id}` }), saveNativeTerminal(store, session);
    const run = accept(session.id, 'checkpoint-pending', 'inspect once');
    const runtime = makeRuntime(), backend = new FakeNative(store);
    let since: number | undefined;
    const send = new NativeDispatcher(store, backend, runtime as never, workspace as never, {
      intervalMs: 60_000,
      beforeTurn: async (_session, _run, at) => { since = at; await new Promise(() => {}); },
    });
    cleanups.push(() => store.close(), () => send.close());
    send.kick();
    await until(() => store.getRun(run.id).native?.delivery === 'input_sent', 'dispatch with the checkpoint pending');
    // The checkpoint tells the turn's changes apart by the time the turn was claimed, before anything was sent.
    expect(since).toBe(store.getRun(run.id).native?.timings?.prepareAt);
    expect(cli === 'running' ? backend.writes : runtime.argvSpawns).toEqual(cli === 'running' ? [{ sessionId: session.id, text: 'inspect once' }] : ['inspect once']);
  });

  it.each(['running', 'cold'] as const)('dispatches persisted channel context to a %s CLI while keeping the original prompt', async cli => {
    const { store, createSession, workspace, makeRuntime } = setup();
    let session = createSession();
    if (cli === 'running') {
      session = store.updateSession(session.id, { terminalId: `terminal-${session.id}` });
      saveNativeTerminal(store, session);
    }
    const original = input('Check the first draft\nthen send the result.');
    const channelMessage = {
      account: 'raw-bot-id', chatId: 'raw-group-id', chatType: 'group' as const, chatName: 'Review',
      senderId: 'raw-sender-id', senderName: 'Avery', senderRef: 'person-a',
      initiatorId: 'raw-initiator-id', initiatorName: 'Robin', initiatorRef: 'person-r',
      mentions: [{ id: 'raw-mention-id', name: 'Morgan', ref: 'person-m' }],
      sentAt: '2026-01-01T01:02:03.000Z', replyTo: 'raw-reply-id', requestRef: 'request-m',
    };
    const run = store.acceptNativeRun(session.id, 'channel-message', { ...original, channelMessage }, config);
    const retry = store.acceptNativeRun(session.id, run.commandId, { ...original, channelMessage: { ...channelMessage, senderName: 'Other display name' } }, config);
    expect(retry.id).toBe(run.id);
    expect(retry.native?.input).toEqual({ ...original, channelMessage });
    const runtime = makeRuntime(), backend = new FakeNative(store);
    const send = dispatcher(store, backend, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());
    send.kick();
    await until(() => store.getRun(run.id).native?.delivery === 'input_sent', 'channel message dispatch');

    const writes = cli === 'cold' ? runtime.argvSpawns : backend.writes.map(write => write.text);
    expect(writes).toHaveLength(1);
    const sent = writes[0]!;
    expect(sent.startsWith(original.text + '\n\n')).toBe(true);
    for (const value of ['group', 'Review', 'Avery', 'Robin', 'Morgan', 'person-a', 'person-r', 'person-m', '@[name](mention:ref)', channelMessage.sentAt]) {
      expect(sent).toContain(value);
    }
    expect(sent).not.toContain('request-m');
    expect(sent).not.toContain('raw-');
    expect(store.getRun(run.id)).toMatchObject({ prompt: original.text, native: { input: { ...original, channelMessage }, renderedText: sent } });
  });

  it('does not retake a failed checkpoint when a preparing run retries after restart', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'checkpoint-retry', 'inspect once');
    const runtime = makeRuntime(), backend = new FakeNative(store);
    runtime.ensureError = new AppError('CLI_BUSY', 'Try again later', 409);
    let checkpoints = 0;
    const options = { intervalMs: 60_000, beforeTurn: async () => { checkpoints++; throw new Error('snapshot failed'); } };
    const send = new NativeDispatcher(store, backend, runtime as never, workspace as never, options);
    cleanups.push(() => store.close(), () => send.close());
    send.kick();
    await until(() => store.getRun(run.id).native?.attempt === 1 && store.getRun(run.id).native?.delivery === 'queued', 'busy retry queued');
    expect(store.getRun(run.id).native?.checkpointAttempted).toBe(true);
    await send.close();
    const restarted = new NativeDispatcher(store, backend, makeRuntime() as never, workspace as never, options);
    cleanups.push(() => restarted.close());
    restarted.kick();
    await until(() => store.getRun(run.id).native?.delivery === 'input_sent', 'retry dispatch after restart');
    expect(checkpoints).toBe(1);
  });

  it('fails a message that a wedged CLI has refused for too long, and never offers one to a CLI running a turn', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const wedgedSession = createSession(), turnSession = createSession();
    const wedged = accept(wedgedSession.id, 'wedged', 'hello'), behindTurn = accept(turnSession.id, 'behind-turn', 'hello');
    // Both have been bouncing off a busy CLI for longer than the limit; only one CLI is running a turn.
    for (const run of [wedged, behindTurn]) {
      seedNativeRun(store, run.id, ['queued'], { timings: { blockedAt: Date.now() - 10 * 60_000 } });
    }
    const runtime = makeRuntime(), backend = new FakeNative(store);
    runtime.ensureError = new AppError('CLI_BUSY', 'Try again later', 409);
    backend.status = (sessionId: string) => ({ phase: sessionId === turnSession.id ? 'busy' : 'starting' });
    const send = new NativeDispatcher(store, backend, runtime as never, workspace as never, { intervalMs: 60_000 });
    cleanups.push(() => store.close(), () => send.close());
    send.kick();
    await until(() => store.getRun(wedged.id).state === 'failed', 'wedged run failed');
    expect(store.getRun(wedged.id).native).toMatchObject({ delivery: 'failed', attempt: 1 });
    // Held behind the live turn: never prepared, so it neither counts as wedged nor takes a checkpoint early.
    expect(store.getRun(behindTurn.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued', attempt: 0 } });
    expect(backend.writes).toEqual([]);
    expect(runtime.ensureCalls).toEqual([wedgedSession.id]);
  });

  it('bounds unadvertised CLI_INTERACTION_REQUIRED retries when status stays idle, and clears blockedAt once attention is reported', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const silent = createSession(), advertised = createSession();
    const silentRun = accept(silent.id, 'silent-block', 'hello');
    const advertisedRun = accept(advertised.id, 'advertised-block', 'hello');
    for (const run of [silentRun, advertisedRun]) {
      seedNativeRun(store, run.id, ['queued'], { timings: { blockedAt: Date.now() - 10 * 60_000 } });
    }
    const runtime = makeRuntime(), backend = new FakeNative(store);
    runtime.ensureError = new AppError('CLI_INTERACTION_REQUIRED', 'Terminal has an open dialog', 409);
    backend.status = (sessionId: string) => (sessionId === advertised.id
      ? { phase: 'attention', requiredAction: { reason: 'terminal', target: 'terminal' } }
      : { phase: 'idle' });
    const send = new NativeDispatcher(store, backend, runtime as never, workspace as never, { intervalMs: 60_000 });
    cleanups.push(() => store.close(), () => send.close());
    send.kick();
    await until(() => store.getRun(silentRun.id).state === 'failed', 'unadvertised interaction failed');
    expect(store.getRun(silentRun.id).native).toMatchObject({
      delivery: 'failed',
      diagnostic: { code: 'CLI_INTERACTION_REQUIRED', message: 'Terminal has an open dialog' },
    });
    expect(store.getRun(advertisedRun.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued', attempt: 0 } });
    expect(runtime.ensureCalls).toEqual([silent.id]);
  });

  it('holds a message for a pending relaunch while background work runs, and never fails it as a wedged CLI', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession();
    store.updateSession(session.id, { backendId: 'claude', configPending: true });
    const run = accept(session.id, 'pending-relaunch', 'hello');
    seedNativeRun(store, run.id, ['queued'], { timings: { blockedAt: Date.now() - 10 * 60_000 } });
    const runtime = makeRuntime(), backend = new FakeNative(store);
    runtime.ensureError = new AppError('CLI_BUSY', 'Finish background work first', 409);
    backend.status = () => ({ phase: 'idle', activity: { compacting: false, background: 1 } });
    const send = new NativeDispatcher(store, backend, runtime as never, workspace as never, { intervalMs: 60_000 });
    cleanups.push(() => store.close(), () => send.close());
    send.kick();
    await pause(50);
    expect(store.getRun(run.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued', attempt: 0 } });
    expect(runtime.ensureCalls).toEqual([]);
    expect(send.queue(session.id, backend.status(session.id)).held?.reason).toBe('turn_running');
  });

  it('carries one actionable configuration blockage from configure to the waiting send and clears it on resolution', async () => {
    const { store, createSession, workspace, makeRuntime } = setup();
    const session = store.bumpConfig(createSession().id, { configPending: true, model: 'alternate' });
    const backend = Object.assign(new FakeNative(store), {
      traits: () => ({ relaunchesForPendingConfig: true }), dispatchHold: () => 'turn_running' as const,
    });
    const dispatcher = new NativeDispatcher(store, backend, makeRuntime(), workspace as never);
    const off = dispatcher.watchPhase(session.id, () => {});
    const status: NativeStatus = { phase: 'idle' };
    try {
      const configuring = dispatcher.blockage(session, status);
      const run = store.acceptNativeRun(session.id, 'after-config', input('wait for settings'), config, session.configRevision);
      const sending = dispatcher.blockage(session, status);
      expect(configuring).toMatchObject({ operation: 'reconfigure', reason: 'config_pending' });
      expect(sending).toMatchObject({ id: configuring?.id, since: configuring?.since, operation: 'send', reason: 'send_waiting_for_config',
        target: { runId: run.id, configRevision: String(session.configRevision) }, actions: [{ kind: 'discard-pending-config', token: String(session.configRevision) }] });
      const schema = SessionControlSnapshotSchema.shape.blockage;
      expect(schema.safeParse(sending).success).toBe(true);
      expect(schema.safeParse({ ...sending, actions: [] }).success).toBe(false);
      expect(dispatcher.blockage(store.updateSession(session.id, { configPending: false }), status)).toBeNull();
    } finally {
      off();
      await dispatcher.close();
      store.close();
    }
  });

  it.each(['turn_running', 'attention', null] as const)('uses Claude’s current relaunch hold over journal activity (%s)', async initialHold => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = store.updateSession(createSession().id, { backendId: 'claude', configPending: true });
    const run = accept(session.id, 'after-429', 'try again');
    seedNativeRun(store, run.id, ['queued'], { timings: { blockedAt: Date.now() - 10 * 60_000 } });
    const runtime = makeRuntime();
    let hold = initialHold;
    const backend = Object.assign(new FakeNative(store), { dispatchHold: () => hold });
    const idle = { phase: 'idle', activity: { compacting: false, background: 1 } } as const;
    backend.currentStatus = idle;
    const send = new NativeDispatcher(store, backend, runtime as never, workspace as never, { intervalMs: 30, busyLimitMs: 1 });
    cleanups.push(() => store.close(), () => send.close());
    send.kick();
    if (initialHold) {
      await pause(100);
      expect(send.queue(session.id, idle).held?.reason).toBe(initialHold);
      expect(store.getRun(run.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued', attempt: 0 } });
      expect(runtime.ensureCalls).toEqual([]);
      hold = null;
      backend.emit(session.id, { type: 'status', status: idle });
    }
    await until(() => store.getRun(run.id).native?.delivery === 'input_sent', 'dispatch after the surface permits relaunch');
    expect(runtime.ensureCalls).toEqual([session.id]);
    expect(store.getRun(run.id).native?.attempt).toBe(1);
    expect(store.getSession(session.id).state).not.toBe('failed');
  });

  it('keeps a DSH message in the cancellable Riffet queue while autonomous native work is busy', async () => {
    const { store, project, workspace } = setup();
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'dsh', nativeSessionId: 'dsh-chat', mode: 'agent' });
    const run = store.acceptNativeRun(session.id, 'queued-once', input('next task'), config, 0);
    const backend = new FakeProtocolBackend(store);
    const send = dispatcher(store, backend, new FakeRuntime(), workspace);
    cleanups.push(() => store.close(), () => send.close());
    for (const phase of ['busy', 'attention', 'starting'] as const) {
      backend.currentStatus = { phase };
      send.kick();
      await pause();
      expect(store.getRun(run.id).native?.delivery).toBe('queued');
      expect(backend.sendCount).toBe(0);
    }
    backend.currentStatus = { phase: 'idle' };
    send.kick();
    await until(() => store.getRun(run.id).state === 'completed', 'idle DSH dispatch');
    send.kick();
    expect(backend.sendCount).toBe(1);
  });

  it('waits for a busy RPC receipt without a terminal and never releases the next queued message early', async () => {
    const { store, project, workspace } = setup();
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'dsh', nativeSessionId: 'dsh-chat', mode: 'agent' });
    const first = store.acceptNativeRun(session.id, 'already-sent', input('inspect once'), config, 0);
    const next = store.acceptNativeRun(session.id, 'queued-next', input('next task'), config, 0);
    seedNativeRun(store, first.id, ['queued'], {
      delivery: 'input_sent', stage: 'confirmation', backendId: 'dsh', nativeSessionId: 'dsh-chat',
      baselineSequence: 0, timings: { inputSentAt: Date.now() - 60_000 },
    });
    const backend = new FakeProtocolBackend(store);
    const send = dispatcher(store, backend, new FakeRuntime(), workspace, 10);
    cleanups.push(() => store.close(), () => send.close());
    for (const phase of ['busy', 'attention'] as const) {
      backend.currentStatus = { phase };
      send.kick();
      await pause();
      expect(store.getRun(first.id).native?.delivery).toBe('input_sent');
      expect(store.getRun(first.id).native?.nativeMessageId).toBeUndefined();
      expect(store.getRun(next.id).native?.delivery).toBe('queued');
      expect(backend.sendCount).toBe(0);
    }
    const stale = { ...makeEvent(session.id, 0, 'user_message_chunk', first.prompt), nativeTurnId: 'old-turn',
      data: { commandId: first.commandId, nativeSessionId: 'other-thread' } };
    backend.emit(session.id, { type: 'events', events: [stale] });
    expect(store.getRun(first.id).native?.nativeTurnId).toBeUndefined();
    expect(store.getRun(first.id).native?.nativeMessageId).toBeUndefined();
    const receipt = makeEvent(session.id, 1, 'user_message_chunk', first.prompt);
    receipt.data.commandId = first.commandId;
    backend.emit(session.id, { type: 'events', events: [receipt] });
    expect(store.getRun(first.id)).toMatchObject({ state: 'running', native: { delivery: 'observed', nativeMessageId: receipt.nativeId } });
    expect(backend.sendCount).toBe(0);
  });

  it('resumes only uncancelled inputs after restarting during first-time setup', async () => {
    const { store, project, workspace } = setup();
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'dsh', mode: 'agent' });
    const first = store.acceptNativeRun(session.id, 'cancel-during-setup', input('cancel me'), config, 0);
    const second = store.acceptNativeRun(session.id, 'keep-during-setup', input('send once'), config, 0);
    const backend = new FakeProtocolBackend(store);
    backend.currentStatus = { phase: 'attention', requiredAction: { reason: 'setup', target: 'terminal' } };
    let send = dispatcher(store, backend, new FakeRuntime(), workspace);
    try {
      send.kick();
      await pause();
      expect(send.queue(session.id, backend.currentStatus).held?.reason).toBe('attention');
      expect(store.getRun(first.id).native?.attempt).toBe(0);
      send.cancel(session.id, first.id);
      await send.close();
      send = dispatcher(store, backend, new FakeRuntime(), workspace);
      send.kick();
      await pause();
      expect(backend.sendCount).toBe(0);
      backend.currentStatus = { phase: 'idle' };
      send.kick();
      await until(() => store.getRun(second.id).state === 'completed', 'resumed after setup');
      expect(backend.sendCount).toBe(1);
      expect(store.getRun(first.id).state).toBe('cancelled');
    } finally { await send.close(); store.close(); }
  });

  it.each(['idle', 'wrong-chat'] as const)('keeps an unconfirmed RPC write fenced when %s cannot prove it is live', async (scenario) => {
    const { store, project, workspace } = setup();
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'dsh', nativeSessionId: 'dsh-chat', mode: 'agent' });
    const first = store.acceptNativeRun(session.id, 'already-sent', input('inspect once'), config, 0);
    const next = store.acceptNativeRun(session.id, 'queued-next', input('next task'), config, 0);
    seedNativeRun(store, first.id, ['queued'], {
      delivery: 'input_sent', stage: 'confirmation', backendId: 'dsh',
      nativeSessionId: scenario === 'wrong-chat' ? 'old-chat' : 'dsh-chat',
      baselineSequence: 0, timings: { inputSentAt: Date.now() - 60_000 },
    });
    const backend = new FakeProtocolBackend(store);
    backend.currentStatus = { phase: scenario === 'idle' ? 'idle' : 'busy' };
    const send = dispatcher(store, backend, new FakeRuntime(), workspace, 10);
    cleanups.push(() => store.close(), () => send.close());
    send.kick();
    await pause();
    expect(store.getRun(first.id).native?.delivery).toBe('uncertain');
    send.kick();
    expect(store.getRun(next.id).native?.delivery).toBe('queued');
    expect(backend.sendCount).toBe(0);
  });

  it('dispatches a durable run with no browser subscriber and does not resend an idempotent retry', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession();
    const first = accept(session.id, 'command-once', '/clear');
    const retry = accept(session.id, 'command-once', '/clear');
    expect(retry.id).toBe(first.id);
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => store.getRun(first.id).state === 'completed', 'slash command completion');
    expect(native.writes).toEqual([{ sessionId: session.id, text: '/clear' }]);
    expect(native.subscribeCalls).toBe(1); // The dispatcher owns this observer; no browser is connected.
    expect(store.listRuns(session.id)).toHaveLength(1);
    expect(store.findRunByCommand(session.id, 'command-once')?.id).toBe(first.id);
    expect(store.findRunByCommand(session.id, 'missing-command')).toBeUndefined();
  });

  it('unsubscribes the observer and drops the session actor once its run completes', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'actor-evict', '/clear');
    const native = new FakeNative(store), runtime = makeRuntime();
    let unsubscribed = 0;
    const subscribe = native.subscribe.bind(native);
    native.subscribe = (sessionId, listener) => {
      const unsubscribe = subscribe(sessionId, listener);
      return () => { unsubscribed += 1; return unsubscribe(); };
    };
    const send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());
    const actors = () => Reflect.get(send, 'actors') as Map<string, { timer?: NodeJS.Timeout }>;

    send.kick();
    await until(() => store.getRun(run.id).state === 'completed', 'slash command completion');
    await until(() => unsubscribed === 1 && actors().size === 0, 'actor eviction');
    expect(native.listeners.has(session.id)).toBe(false);
    expect(native.subscribeCalls).toBe(1);
    expect([...actors().values()].every(actor => actor.timer === undefined)).toBe(true);
    await pause(40);
    expect(unsubscribed).toBe(1);
    expect(native.subscribeCalls).toBe(1);
    expect(actors().size).toBe(0);
  });

  it('applies a confirmation timeout and a retry delay from per-session deadlines, with no periodic kick', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const confirmSession = createSession(), retrySession = createSession();
    const confirm = accept(confirmSession.id, 'confirm-timeout', 'inspect once');
    const sentAt = Date.now();
    seedNativeRun(store, confirm.id, ['queued'], {
      delivery: 'input_sent', stage: 'confirmation', timings: { inputSentAt: sentAt },
    }, { state: 'queued' });
    const retry = accept(retrySession.id, 'retry-delay', '/clear');
    const native = new FakeNative(store), runtime = makeRuntime();
    runtime.ensureError = new AppError('CLI_BUSY', 'Try again later', 409);
    const send = new NativeDispatcher(store, native as never, runtime as never, workspace as never, { intervalMs: 60_000, confirmationMs: 200, busyLimitMs: 60_000 });
    cleanups.push(() => store.close(), () => send.close());

    // Nothing calls kick() again. A 60s poll cannot be what moves either run.
    await until(() => store.getRun(confirm.id).native?.delivery === 'uncertain', 'confirmation timeout', 5_000);
    expect(Date.now() - sentAt).toBeLessThan(10_000);
    expect(store.getRun(retry.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued' } });
    expect(runtime.ensureCalls).toEqual([retrySession.id]);
    await until(() => runtime.ensureCalls.length >= 2, 'retry after its delay', 5_000);
    expect(runtime.ensureCalls).toEqual([retrySession.id, retrySession.id]);
    expect(store.getRun(confirm.id).native?.delivery).toBe('uncertain');
  });

  it('leaves a run queued while its backend\'s plugin is still starting, and delivers it once the backend is there', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'waits-for-plugin', '/clear');
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());
    native.starting = true;
    send.kick();
    await pause(30);
    expect(store.getRun(run.id).native?.delivery).toBe('queued');
    expect(runtime.ensureCalls).toEqual([]);
    native.starting = false;
    send.kick();
    await until(() => store.getRun(run.id).state === 'completed', 'the run delivered after the plugin started');
  });

  it('delivers a run whose configuration changed while it waited in the queue', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'adopted-config', 'switch the model');
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    store.updateSession(session.id, { model: 'gpt-5.6-luna[effort=high]', configRevision: (session.configRevision ?? 0) + 1 });

    send.kick();
    await until(() => store.getRun(run.id).native?.delivery === 'input_sent', 'the queued run to be delivered');
    // Delivered, not refused — and the accepted snapshot is still on the run as its own record.
    expect(store.getRun(run.id).error).toBeUndefined();
    expect(store.getRun(run.id).native?.config.model).toBe('gpt-5.6-luna');
  });

  it('completes slash commands when the CLI echoes them before the PTY write promise resolves', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'slash-echo-race', '/clear');
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    native.echoOnWrite = true;
    native.echoDuringDelivery = true;
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => store.getRun(run.id).state === 'completed', 'slash command completion after early transcript echo');
    expect(store.getRun(run.id).native).toMatchObject({ delivery: 'input_sent', stage: 'command_sent' });
    expect(native.writes).toEqual([{ sessionId: session.id, text: '/clear' }]);
  });

  it('fails a pre-write delivery without pasting any text', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'command-before-write', 'inspect the project');
    // Pre-seed a live terminal so the dispatcher stays on the paste path (Phase 1's argv branch
    // is skipped when `session.terminalId` is already set to a non-exited terminal).
    const terminalId = `terminal-${session.id}`;
    store.updateSession(session.id, { terminalId, state: 'running' });
    saveNativeTerminal(store, store.getSession(session.id));
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    native.failBeforeWrite = new AppError('AGY_UPDATE_REQUIRED', 'Antigravity needs an update. Bearer private-value', 409, undefined,
      { currentVersion: '1.5.18', minimumVersion: '1.5.25', versionKnown: 'yes' });
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => store.getRun(run.id).state === 'failed', 'pre-write failure');
    expect(store.getRun(run.id)).toMatchObject({
      error: 'Antigravity needs an update. Bearer [REDACTED]',
      errorRef: { code: 'AGY_UPDATE_REQUIRED', params: { currentVersion: '1.5.18', minimumVersion: '1.5.25', versionKnown: 'yes' } },
      native: { delivery: 'failed' },
    });
    expect(native.deliverCalls).toEqual([session.id]);
    expect(native.writes).toEqual([]);
    send.kick();
    await pause();
    expect(native.writes).toEqual([]);
  });

  it('fails a queued run whose profile is no longer configured instead of throwing out of the timer', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'profile-gone', 'inspect the project');
    store.updateSession(session.id, { terminalId: `terminal-${session.id}`, state: 'running' });
    saveNativeTerminal(store, store.getSession(session.id));
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    const gone = new AppError('NATIVE_PROFILE_NOT_FOUND', 'Profile removed is not configured for Claude', 404);
    native.subscribe = () => { throw gone; };
    native.failBeforeWrite = gone;
    cleanups.push(() => store.close(), () => send.close());

    expect(() => send.kick()).not.toThrow();
    await until(() => store.getRun(run.id).state === 'failed', 'run failed for its missing profile');
    expect(native.writes).toEqual([]);
  });

  it('requeues a stale pre-write terminal lease and succeeds after the lease settles', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'retry-stale-lease', '/clear');
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    native.failBeforeWriteOnce = new AppError('TERMINAL_INTERACTION_STALE', 'Terminal interaction lost control', 409);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => store.getRun(run.id).native?.delivery === 'queued', 'stale lease to return to queue');
    expect(store.getRun(run.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued', stage: 'waiting' } });
    expect(native.writes).toEqual([]);
    const actor = (Reflect.get(send, 'actors') as Map<string, { nextAttempt: Map<string, number> }>).get(session.id);
    actor!.nextAttempt.set(run.id, 0);

    send.kick();
    await until(() => store.getRun(run.id).state === 'completed', 'retry after the terminal lease settles');
    expect(native.deliverCalls).toEqual([session.id, session.id]);
    expect(native.writes).toEqual([{ sessionId: session.id, text: '/clear' }]);
  });

  it('completes a fenced empty new topic without starting the runtime', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'empty-topic', '/new');
    const native = Object.assign(new FakeNative(store), {
      async settleBeforeLaunch(_session, _run, fence) {
        fence({ slashCommand: true, renderedText: '/new' });
        return { settled: true };
      },
    } satisfies Pick<NativeDispatcherBackend, 'settleBeforeLaunch'>);
    const runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());
    send.kick();
    await until(() => store.getRun(run.id).state === 'completed', 'empty topic settlement');
    expect(store.getRun(run.id).native).toMatchObject({ delivery: 'input_sent', stage: 'command_sent', renderedText: '/new' });
    expect(runtime.ensureCalls).toEqual([]);
    expect(native.writes).toEqual([]);
  });

  it('routes a brand-new session\'s first message through the positional argv path', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'first-message', 'inspect the project');
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => store.getRun(run.id).native?.delivery === 'input_sent', 'argv-path input_sent transition');
    // The CLI accepted the prompt via argv; the dispatcher must not have called `deliver`.
    expect(native.deliverCalls).toEqual([]);
    expect(native.writes).toEqual([]);
    // The runtime must have been asked to spawn with the message as the initial prompt.
    expect(runtime.ensureOptions).toEqual([{ initialPrompt: 'inspect the project' }]);
    // The run owns a baseline fence rooted at the attached terminal so a later echo can bind.
    expect(store.getRun(run.id).native?.terminalId).toBe(`terminal-${session.id}`);
  });

  it('fails a first message, restorably, when the launch is refused before any process exists', async () => {
    // The fence goes down before the spawn; an argv over the terminal service's limit is then refused
    // without a process. Nothing reached a CLI, so the message is a failure to send again, not unconfirmed.
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'refused-launch', 'who are you');
    const native = new FakeNative(store), runtime = makeRuntime();
    runtime.attachTerminal = undefined;
    runtime.spawnError = new AppError('NATIVE_LAUNCH_INVALID', 'Native terminal launch command is invalid', 400);
    const send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => store.getRun(run.id).native?.delivery === 'failed', 'refused launch to fail the run');
    expect(store.getRun(run.id)).toMatchObject({ state: 'failed', native: { delivery: 'failed', stage: 'prepare', diagnostic: { code: 'NATIVE_LAUNCH_INVALID' } } });
    expect(store.getRun(run.id).native?.timings?.dispatchAt).toBeUndefined();
    expect(runtime.argvSpawns).toEqual([]);
    expect(native.writes).toEqual([]);
  });

  it('fails fast when the CLI exits immediately after an argv-path spawn', async () => {
    // Mirrors the "bad --model" or "bad --context" failure mode: `runtime.ensure` returns, but
    // the terminal row is already `exited` before the dispatcher reads the snapshot. The run
    // must fail cleanly instead of parking in `input_sent` for the 30s watchdog.
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'bad-model', 'hello');
    const error = 'Cursor 启动失败：Cannot use this model: retired-model.';
    const runtime = makeRuntime();
    runtime.attachTerminal = (s: Session) => {
      const terminalId = `terminal-${s.id}`;
      store.updateSession(s.id, { terminalId, state: 'failed', error });
      saveNativeTerminal(store, store.getSession(s.id), 'exited');
    };
    const native = new FakeNative(store), send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => store.getRun(run.id).native?.delivery === 'failed', 'argv-path exited failure');
    expect(store.getRun(run.id).error).toBe(error);
    expect(native.deliverCalls).toEqual([]);
  });

  it('falls back to the paste path when the initial prompt exceeds the argv length cap', async () => {
    // Linux execve rejects args larger than MAX_ARG_STRLEN (128 KiB). The gate caps at 64 KiB
    // and routes large drafts through the paste path, which has no comparable limit.
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'huge-draft', 'x'.repeat(65 * 1024));
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => native.deliverCalls.length === 1, 'paste-path fallback for oversize draft');
    expect(runtime.ensureOptions).toEqual([{}]);
  });

  it('marks a write-then-error uncertain and fences all retries', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'command-after-write', 'inspect the project');
    // Pre-seed a live terminal so the dispatcher stays on the paste path (Phase 1's argv branch
    // is skipped when `session.terminalId` is already set to a non-exited terminal).
    const terminalId = `terminal-${session.id}`;
    store.updateSession(session.id, { terminalId, state: 'running' });
    saveNativeTerminal(store, store.getSession(session.id));
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    native.failAfterWrite = new Error('connection closed after PTY write');
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => store.getRun(run.id).native?.delivery === 'uncertain', 'uncertain delivery');
    expect(store.getRun(run.id).state).toBe('interrupted');
    expect(native.writes).toHaveLength(1);
    send.kick();
    await pause();
    expect(native.writes).toHaveLength(1);
    expect(native.deliverCalls).toHaveLength(1);
  });

  it('fails a write the backend withdrew unsubmitted, restorably, instead of leaving it unconfirmed', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'command-not-taken', 'inspect the project');
    store.updateSession(session.id, { terminalId: `terminal-${session.id}`, state: 'running' });
    saveNativeTerminal(store, store.getSession(session.id));
    const native = new FakeNative(store), runtime = makeRuntime(), send = dispatcher(store, native, runtime, workspace);
    native.failAfterWrite = new AppError('NATIVE_INPUT_NOT_TAKEN', 'The CLI did not receive the whole message; it was not sent', 409);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => store.getRun(run.id).native?.delivery === 'failed', 'withdrawn write to fail the run');
    expect(store.getRun(run.id)).toMatchObject({ state: 'failed', native: { stage: 'prepare', diagnostic: { code: 'NATIVE_INPUT_NOT_TAKEN' } } });
    expect(store.getRun(run.id).native?.timings?.dispatchAt).toBeUndefined();
    send.kick();
    await pause();
    expect(native.deliverCalls).toHaveLength(1);
  });

  it.each([
    { label: 'paste', argv: false },
    { label: 'argv initial-prompt', argv: true },
  ])('cancels a queued run while runtime preparation is waiting, before the $label write fence', async ({ argv }) => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, `command-cancel-${argv}`, 'please inspect');
    const native = new FakeNative(store), runtime = makeRuntime(), gate = deferred();
    native.argvInitialPrompt = argv;
    runtime.blockedSessionId = session.id;
    runtime.gate = gate.promise;
    const send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => runtime.ensureCalls.includes(session.id), 'runtime preparation');
    expect(runtime.ensureOptions).toEqual([argv ? { initialPrompt: 'please inspect' } : {}]);
    expect(store.getRun(run.id).native?.delivery).toBe('preparing');
    expect(send.cancel(session.id, run.id).native?.delivery).toBe('cancelled');
    gate.resolve();
    await until(() => runtime.activeCalls === 0, 'cancelled worker exit');
    expect(store.getRun(run.id).state).toBe('cancelled');
    // Neither delivery channel ran: no CLI was spawned carrying the prompt and nothing was pasted
    // (the paste path may still reach `deliver`, whose pre-write fence refuses the cancelled run).
    expect(runtime.argvSpawns).toEqual([]);
    expect(native.writes).toEqual([]);
    if (argv) {
      expect(native.deliverCalls).toEqual([]);
      expect(store.getSession(session.id).terminalId).toBeUndefined();
    }
  });

  it('never pastes an argv prompt again when the launch skipped the fence hook', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'argv-unfenced', 'inspect the project');
    const native = new FakeNative(store), runtime = makeRuntime();
    const ensure = runtime.ensure.bind(runtime);
    // A runtime that spawns with the prompt but drops the hook on the way.
    runtime.ensure = (target, options) => ensure(target, options && { initialPrompt: options.initialPrompt });
    const send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close(), () => send.close());

    send.kick();
    await until(() => store.getRun(run.id).native?.delivery === 'uncertain', 'the unfenced launch to be held as uncertain');
    expect(store.getRun(run.id).state).toBe('interrupted');
    expect(native.deliverCalls).toEqual([]);
    expect(native.writes).toEqual([]);
  });

  it('fences an argv prompt before its CLI is spawned, so a crash before confirmation is never replayed or cancelled', async () => {
    const { store, createSession, accept, workspace, makeRuntime } = setup();
    const session = createSession(), run = accept(session.id, 'argv-crash', 'inspect the project');
    const native = new FakeNative(store), runtime = makeRuntime(), crash = deferred();
    runtime.afterSpawn = crash.promise; // The process dies between the spawn and the confirmation.
    const send = dispatcher(store, native, runtime, workspace);
    cleanups.push(() => store.close());

    send.kick();
    await until(() => runtime.argvSpawns.length === 1, 'the argv spawn');
    expect(store.getRun(run.id)).toMatchObject({ native: { delivery: 'dispatching', stage: 'input', renderedText: 'inspect the project', baselineSequence: 0 } });
    expect(() => send.cancel(session.id, run.id)).toThrow(expect.objectContaining({ code: 'RUN_ALREADY_DISPATCHED' }));

    // Restart: a fresh store reading the same rows recovers, then a new dispatcher runs.
    store.recoverInterruptedRuns();
    expect(store.getRun(run.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain' } });
    const restartedNative = new FakeNative(store), restartedRuntime = makeRuntime(), restarted = dispatcher(store, restartedNative, restartedRuntime, workspace);
    cleanups.push(() => restarted.close());
    restarted.kick();
    await pause(20);
    expect(restartedRuntime.ensureCalls).toEqual([]);
    expect(restartedRuntime.argvSpawns).toEqual([]);
    expect(restartedNative.deliverCalls).toEqual([]);
    expect(store.getRun(run.id).native?.delivery).toBe('uncertain');
    crash.resolve();
    await send.close();
  });
});
