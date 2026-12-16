import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../errors.js';
import { AgentCallService } from './service.js';
import { seedNativeRun, seedRun } from '../store/testing.js';
import { harness, text } from '../../../../tests/helpers/agent-calls-harness.js';

let open: ReturnType<typeof harness> | undefined;
afterEach(() => { open?.service.close(); open = undefined; vi.useRealTimers(); });

describe('AgentCallService', () => {
  it.each([undefined, 300])('counts slow opening against the 45-second fallback cap for wait=%s', async wait => {
    vi.useFakeTimers();
    const h = open = harness([], { beforeOpenReturns: () => new Promise<void>(resolve => setTimeout(resolve, 10_000)) });
    const caller = h.caller([{ backendId: 'codex' }]);
    const response = vi.fn();
    const waiting = h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait }).then(response);

    await vi.advanceTimersByTimeAsync(44_999);
    expect(response).not.toHaveBeenCalled();
    const call = h.service.list(caller.id)[0]!.id;
    await vi.advanceTimersByTimeAsync(1);
    expect(response).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ call, agent: 'Codex', state: 'working', note: expect.any(String) }));
    await waiting;
  });

  it('takes a new 45-second budget when agent_wait asks for longer on the fallback backend', async () => {
    vi.useFakeTimers();
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const opening = h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait: 0 });
    await vi.advanceTimersByTimeAsync(1);
    const { call } = await opening;
    const response = vi.fn();
    const waiting = h.service.agentWait(caller, { call, wait: 300 }).then(response);

    await vi.advanceTimersByTimeAsync(44_999);
    expect(response).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(response).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ call, state: 'working' }));
    await waiting;
  });

  it('returns an answer after 45 seconds when the caller declares a 330-second MCP timeout', async () => {
    vi.useFakeTimers();
    const h = open = harness([], {
      beforeOpenReturns: () => new Promise<void>(resolve => setTimeout(resolve, 10_000)),
      callerMcpTimeoutSeconds: backendId => backendId === 'codex' ? 330 : undefined,
    });
    const caller = h.caller([{ backendId: 'codex' }], undefined, 'codex');
    const response = vi.fn();
    const waiting = h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait: 300 }).then(response);

    await vi.advanceTimersByTimeAsync(50_000);
    expect(response).not.toHaveBeenCalled();
    const call = h.service.list(caller.id)[0]!.id;
    h.finish(h.store.listRuns(call)[0]!, 'Looks fine.');
    await vi.advanceTimersByTimeAsync(1);
    expect(response).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ call, state: 'completed', answer: 'Looks fine.' }));
    await waiting;
  });

  it.each(['agent_call', 'agent_wait'])('sends the answer once after %s disconnects during an active caller turn', async tool => {
    vi.useFakeTimers();
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const own = h.store.acceptNativeRun(caller.id, crypto.randomUUID(), text('ask codex'), { mode: 'default' });
    h.start(own);
    const controller = new AbortController();
    const args = { agent: 'codex', prompt: 'review' };
    let waiting: ReturnType<AgentCallService['agentCall']>;
    if (tool === 'agent_call') {
      waiting = h.service.agentCall(caller, args, controller.signal);
    } else {
      const opening = h.service.agentCall(caller, { ...args, wait: 0 });
      await vi.advanceTimersByTimeAsync(1);
      const { call } = await opening;
      h.start(h.store.listRuns(call)[0]!);
      waiting = h.service.agentWait(caller, { call }, controller.signal);
    }
    await vi.advanceTimersByTimeAsync(1);
    const call = h.service.list(caller.id)[0]!.id;
    const run = h.store.listRuns(call)[0]!;

    controller.abort();
    await expect(waiting).resolves.toMatchObject({ call, state: 'working' });
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.interruptRun).not.toHaveBeenCalled();
    expect(h.store.getRun(run.id).state).toBe(tool === 'agent_call' ? 'queued' : 'running');
    h.finish(run, 'Looks fine.');
    await vi.advanceTimersByTimeAsync(1);
    expect(h.messages).toHaveLength(0);

    seedRun(h.store, own.id, { state: 'completed' });
    h.store.updateSession(caller.id, { state: 'idle' });
    await vi.advanceTimersByTimeAsync(10);
    expect(h.messages).toEqual([{ sessionId: caller.id, commandId: `call-${run.id}`, text: expect.stringContaining('Looks fine.') }]);
  });

  it('hands back a completed answer when the signal was already aborted before waiting began', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const h = open = harness([], { beforeOpenReturns: run => {
      h.finish(run, 'Looks fine.');
      controller.abort();
    } });
    const caller = h.caller([{ backendId: 'codex' }]);
    const own = h.store.acceptNativeRun(caller.id, crypto.randomUUID(), text('ask codex'), { mode: 'default' });
    h.start(own);
    const result = await h.service.agentCall(caller, { agent: 'codex', prompt: 'review' }, controller.signal);
    expect(result.state).toBe('working');
    expect(result.answer).toBeUndefined();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.interruptRun).not.toHaveBeenCalled();

    seedRun(h.store, own.id, { state: 'completed' });
    h.store.updateSession(caller.id, { state: 'idle' });
    await vi.advanceTimersByTimeAsync(10);
    const run = h.store.listRuns(result.call)[0]!;
    expect(h.messages).toEqual([{ sessionId: caller.id, commandId: `call-${run.id}`, text: expect.stringContaining('Looks fine.') }]);
  });

  it('keeps the answer owed when agent_wait disconnects while reading the timeline', async () => {
    vi.useFakeTimers();
    let finishReading!: () => void;
    const reading = new Promise<void>(resolve => { finishReading = resolve; });
    const beforeRead = vi.fn().mockReturnValueOnce(reading);
    const h = open = harness([], { beforeRead });
    const caller = h.caller([{ backendId: 'codex' }]);
    const own = h.store.acceptNativeRun(caller.id, crypto.randomUUID(), text('ask codex'), { mode: 'default' });
    h.start(own);
    const opening = h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait: 0 });
    await vi.advanceTimersByTimeAsync(1);
    const { call } = await opening;
    const run = h.store.listRuns(call)[0]!;
    h.finish(run, 'Looks fine.');
    const controller = new AbortController();
    const waiting = h.service.agentWait(caller, { call }, controller.signal);
    await vi.advanceTimersByTimeAsync(1);
    expect(beforeRead).toHaveBeenCalledTimes(1);

    controller.abort();
    seedRun(h.store, own.id, { state: 'completed' });
    h.store.updateSession(caller.id, { state: 'idle' });
    await vi.advanceTimersByTimeAsync(10);
    expect(h.messages).toHaveLength(0);
    finishReading();
    await expect(waiting).resolves.toMatchObject({ call, state: 'working' });
    await vi.advanceTimersByTimeAsync(10);
    expect(h.messages).toEqual([{ sessionId: caller.id, commandId: `call-${run.id}`, text: expect.stringContaining('Looks fine.') }]);
  });

  it('stops the turn a caller waits on when the caller is stopped, and sends nothing for it', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    // The caller's own turn is running and its tool call waits; Esc ends the turn but not the tool call.
    const own = h.store.acceptNativeRun(caller.id, crypto.randomUUID(), text('ask codex'), { mode: 'default' });
    seedNativeRun(h.store, own.id, ['queued'], { delivery: 'observed', stage: 'executing', nativeTurnId: `turn-${own.id}` }, { state: 'running' });
    h.store.updateSession(caller.id, { state: 'running' });
    const waiting = h.service.agentCall(caller, { agent: 'codex', prompt: 'review the diff', wait: 30 });
    const called = await vi.waitFor(() => {
      const id = h.service.list(caller.id)[0]?.id;
      expect(id).toBeDefined();
      return h.store.listRuns(id!)[0]!;
    });
    h.start(called);
    seedRun(h.store, own.id, { state: 'cancelled' });
    const result = await waiting;
    expect(result.state).toBe('cancelled');
    expect(h.interruptRun).toHaveBeenCalledExactlyOnceWith(result.call, called.id);
    expect(h.store.getRun(called.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'cancelled' } });
    h.store.updateSession(caller.id, { state: 'idle' });
    await h.settle();
    expect(h.messages.filter(item => item.sessionId === caller.id)).toHaveLength(0);
  });

  it.each([
    { tool: 'agent_call', endState: 'completed' },
    { tool: 'agent_wait', endState: 'failed' },
  ] as const)('hands the answer back in the background when the caller turn ends $endState during $tool', async ({ tool, endState }) => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const own = h.store.acceptNativeRun(caller.id, crypto.randomUUID(), text('ask codex'), { mode: 'default' });
    h.start(own);
    let waiting: ReturnType<AgentCallService['agentCall']>;
    let call: string;
    if (tool === 'agent_call') {
      waiting = h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait: 30 });
      call = await vi.waitFor(() => {
        const id = h.service.list(caller.id)[0]?.id;
        expect(id).toBeDefined();
        return id!;
      });
    } else {
      call = (await h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait: 0 })).call;
      h.start(h.store.listRuns(call)[0]!);
      waiting = h.service.agentWait(caller, { call, wait: 30 });
    }
    const calleeRun = h.store.listRuns(call)[0]!;
    if (calleeRun.state === 'queued') h.start(calleeRun);

    seedRun(h.store, own.id, { state: endState });
    h.store.updateSession(caller.id, { state: 'idle' });
    await expect(waiting).resolves.toMatchObject({ call, state: 'working' });
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.interruptRun).not.toHaveBeenCalled();
    expect(h.store.getRun(calleeRun.id).state).toBe('running');

    h.finish(calleeRun, 'Finished in background.');
    await h.settle();
    expect(h.messages.filter(item => item.sessionId === caller.id)).toEqual([
      { sessionId: caller.id, commandId: `call-${calleeRun.id}`, text: expect.stringContaining('Finished in background.') },
    ]);
  });

  it.each(['interrupted', 'provider_cancelled'] as const)('stops a waited call when the caller is interrupted with cancelled/%s, but not on uncertain interruption', async stage => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const stoppedOwn = h.store.acceptNativeRun(caller.id, crypto.randomUUID(), text('ask codex'), { mode: 'default' });
    h.start(stoppedOwn);
    const waitingStopped = h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait: 30 });
    const firstRun = await vi.waitFor(() => {
      const id = h.service.list(caller.id)[0]?.id;
      expect(id).toBeDefined();
      return h.store.listRuns(id!)[0]!;
    });
    h.start(firstRun);
    seedNativeRun(h.store, stoppedOwn.id, ['observed'], { delivery: 'cancelled', stage }, { state: 'interrupted' });
    await expect(waitingStopped).resolves.toMatchObject({ call: firstRun.sessionId, state: 'cancelled' });
    expect(h.interruptRun).toHaveBeenCalledExactlyOnceWith(firstRun.sessionId, firstRun.id);
    h.store.updateSession(caller.id, { state: 'idle' });
    await h.settle();
    expect(h.messages).toHaveLength(0);

    const uncertainOwn = h.store.acceptNativeRun(caller.id, crypto.randomUUID(), text('ask again'), { mode: 'default' });
    h.start(uncertainOwn);
    const waitingUncertain = h.service.agentCall(caller, { agent: 'codex', prompt: 'check', wait: 30 });
    const secondRun = await vi.waitFor(() => {
      const id = h.service.list(caller.id)[1]?.id;
      expect(id).toBeDefined();
      return h.store.listRuns(id!)[0]!;
    });
    h.start(secondRun);
    seedNativeRun(h.store, uncertainOwn.id, ['observed'], { delivery: 'uncertain', stage: 'confirmation' }, { state: 'interrupted' });
    h.store.updateSession(caller.id, { state: 'idle' });
    await expect(waitingUncertain).resolves.toMatchObject({ call: secondRun.sessionId, state: 'working' });
    expect(h.interruptRun).toHaveBeenCalledTimes(1);
    expect(h.store.getRun(secondRun.id).state).toBe('running');
    h.finish(secondRun, 'Still succeeded.');
    seedNativeRun(h.store, uncertainOwn.id, ['uncertain'], { delivery: 'failed', queueReleasedAt: new Date().toISOString() }, { state: 'failed' });
    await h.settle();
    expect(h.messages).toEqual([
      { sessionId: caller.id, commandId: `call-${secondRun.id}`, text: expect.stringContaining('Still succeeded.') },
    ]);
  });

  it('supersedes an earlier waiter without marking background, and does not stop the call if the caller stops after wait times out', async () => {
    vi.useFakeTimers();
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const own = h.store.acceptNativeRun(caller.id, crypto.randomUUID(), text('ask codex'), { mode: 'default' });
    h.start(own);

    const firstWait = h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait: 30 });
    await vi.advanceTimersByTimeAsync(1);
    const call = h.service.list(caller.id)[0]!.id;
    const calleeRun = h.store.listRuns(call)[0]!;
    h.start(calleeRun);

    const secondWait = h.service.agentWait(caller, { call, wait: 5 });
    await expect(firstWait).resolves.toMatchObject({ call, state: 'working' });
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.interruptRun).not.toHaveBeenCalled();
    expect((h.store.db.prepare('SELECT background FROM agent_call_turns WHERE run_id=?').get(calleeRun.id) as { background: number }).background).toBe(0);

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(secondWait).resolves.toMatchObject({ call, state: 'working' });
    expect((h.store.db.prepare('SELECT background FROM agent_call_turns WHERE run_id=?').get(calleeRun.id) as { background: number }).background).toBe(1);

    seedRun(h.store, own.id, { state: 'cancelled' });
    h.store.updateSession(caller.id, { state: 'idle' });
    await vi.advanceTimersByTimeAsync(10);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.interruptRun).not.toHaveBeenCalled();
    expect(h.store.getRun(calleeRun.id).state).toBe('running');

    h.finish(calleeRun, 'Delivered later.');
    await vi.advanceTimersByTimeAsync(10);
    expect(h.messages).toEqual([
      { sessionId: caller.id, commandId: `call-${calleeRun.id}`, text: expect.stringContaining('Delivered later.') },
    ]);
  });

  it('cancels the queued call by run id', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait: 0 });
    const run = h.store.listRuns(call)[0]!;

    await expect(h.service.agentStop(caller, { call })).resolves.toMatchObject({ state: 'cancelled' });
    expect(h.cancel).toHaveBeenCalledExactlyOnceWith(call, run.id);
    expect(h.interruptRun).not.toHaveBeenCalled();
    expect(h.store.getRun(run.id)).toMatchObject({ state: 'cancelled', native: { delivery: 'cancelled' } });
  });

  it('confirms repeated stops once and avoids delivering a background result while the stop is pending', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait: 0 });
    const run = h.store.listRuns(call)[0]!;
    h.start(run);
    let confirm!: () => void;
    const confirmation = new Promise<void>(resolve => { confirm = resolve; });
    h.interruptRun.mockImplementationOnce(() => confirmation);

    const stops = Promise.all([h.service.agentStop(caller, { call }), h.service.agentStop(caller, { call })]);
    try {
      await vi.waitFor(() => expect(h.interruptRun).toHaveBeenCalledExactlyOnceWith(call, run.id));
      seedNativeRun(h.store, run.id, ['observed'], { delivery: 'cancelled', stage: 'provider_cancelled' }, { state: 'interrupted' });
      h.store.updateSession(call, { state: 'idle' });
      await h.settle();
      expect(h.messages).toHaveLength(0);
    } finally { confirm(); }
    await expect(stops).resolves.toMatchObject([{ state: 'cancelled' }, { state: 'cancelled' }]);
    expect(h.interruptRun).toHaveBeenCalledTimes(1);
    await h.settle();
    expect(h.messages).toHaveLength(0);
  });

  it('keeps the background answer owed if the backend refuses to stop an active call', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait: 0 });
    const run = h.store.listRuns(call)[0]!;
    h.start(run);
    h.interruptRun.mockRejectedValueOnce(new AppError('NATIVE_STOP_UNCONFIRMED', 'Could not confirm the stop'));

    await expect(h.service.agentStop(caller, { call })).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
    expect(h.interruptRun).toHaveBeenCalledExactlyOnceWith(call, run.id);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.store.getRun(run.id).state).toBe('running');

    h.finish(run, 'Looks fine.');
    h.store.updateSession(call, { state: 'idle' });
    await vi.waitFor(() => expect(h.messages.filter(item => item.sessionId === caller.id)).toMatchObject([
      { commandId: `call-${run.id}`, text: expect.stringContaining('Looks fine.') },
    ]));
  });

  it('answers agent_stop for an ended call while leaving the user’s next turn running, and allows follow-up once idle', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const result = await h.service.agentCall(caller, { agent: 'codex', prompt: 'review the diff', wait: 0 });
    h.store.updateSession(caller.id, { state: 'running' });
    h.finish(h.store.listRuns(result.call)[0]!, 'Looks fine.');
    const userRun = h.store.acceptNativeRun(result.call, crypto.randomUUID(), text('my follow-up'), { mode: 'default' });
    h.start(userRun);
    await expect(h.service.agentStop(caller, { call: result.call })).resolves.toMatchObject({ state: 'completed', answer: 'Looks fine.' });
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.interruptRun).not.toHaveBeenCalled();
    expect(h.store.getRun(userRun.id).state).toBe('running');
    await expect(h.service.agentCall(caller, { call: result.call, prompt: 'continue', wait: 0 })).rejects.toMatchObject({ code: 'CALL_BUSY' });
    h.store.updateSession(caller.id, { state: 'idle' });
    await h.settle();
    expect(h.messages.filter(item => item.sessionId === caller.id)).toHaveLength(0);

    // Once the user's interjected turn finishes, the caller can continue the same call.
    h.finish(userRun, 'Handled user note.');
    h.store.updateSession(result.call, { state: 'idle' });
    await expect(h.service.agentCall(caller, { call: result.call, prompt: 'continue', wait: 0 })).resolves.toMatchObject({ call: result.call, state: 'working' });
    expect(h.store.listRuns(result.call)).toHaveLength(3);
  });
});
