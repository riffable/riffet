import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { registerAgentCallRoutes } from '../routes/agent-calls.js';
import { seedNativeRun, seedRun } from '../store/testing.js';
import { harness } from '../../../../tests/helpers/agent-calls-harness.js';

let open: ReturnType<typeof harness> | undefined;
afterEach(() => { open?.service.close(); open = undefined; vi.useRealTimers(); });

describe('AgentCallService', () => {
  it('revalidates the call list when progress or completion changes its representation', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait: 0 });
    const run = h.store.listRuns(call)[0]!;
    const app = Fastify();
    registerAgentCallRoutes(app, { store: h.store, agentCalls: h.service });
    const url = `/api/sessions/${caller.id}/calls`;
    const read = (etag?: string) => app.inject({ url, ...(etag ? { headers: { 'if-none-match': etag } } : {}) });
    try {
      const first = await read();
      expect(first.statusCode).toBe(200);
      expect(first.json().calls).toMatchObject([{ id: call, state: 'working' }]);
      expect(first.headers.etag).toMatch(/^W\//);
      const unchanged = await read(first.headers.etag);
      expect(unchanged.statusCode).toBe(304);
      expect(unchanged.body).toBe('');

      h.progress.set(call, [{
        kind: 'assistant', text: 'Checking the diff', turn: run.id, key: 'answer', pos: 1, seq: 1, rev: 1,
        event: { type: 'agent_message_chunk', data: {}, createdAt: run.createdAt, lastAt: run.createdAt, sourceIds: [] },
      }]);
      const progress = await read(first.headers.etag);
      expect(progress.statusCode).toBe(200);
      expect(progress.json().calls).toMatchObject([{ id: call, latest: 'Checking the diff' }]);

      seedRun(h.store, run.id, { state: 'completed' });
      const complete = await read(progress.headers.etag);
      expect(complete.statusCode).toBe(200);
      expect(complete.json().calls).toMatchObject([{ id: call, state: 'completed' }]);
      expect(complete.json().calls[0]).not.toHaveProperty('latest');
    } finally {
      await app.close();
    }
  });

  it('calls only an Agent the owner mentioned, in a conversation of its own that the caller cannot be called back from', async () => {
    const h = open = harness();
    const stranger = h.caller();
    await expect(h.service.agentCall(stranger, { agent: 'codex', prompt: 'review', wait: 0 })).rejects.toMatchObject({ code: 'AGENT_NOT_ALLOWED' });

    const caller = h.caller([{ backendId: 'codex' }]);
    const result = await h.service.agentCall(caller, { agent: 'codex', prompt: 'review the diff', wait: 0 });
    expect(result).toMatchObject({ agent: 'Codex', state: 'working' });
    const called = h.store.getSession(result.call);
    expect(called.origin).toMatchObject({ kind: 'call', sessionId: caller.id });
    expect(called.approval).toBe('read-only');
    // Depth 1: the called conversation cannot call further.
    await expect(h.service.agentCall(called, { agent: 'codex', prompt: 'again', wait: 0 })).rejects.toMatchObject({ code: 'TOOL_NOT_AVAILABLE' });
  });

  it('runs on what the owner picked for the Agent, else on the model and parameters the caller chose from its catalog', async () => {
    const h = open = harness();
    const picked = h.caller([{ backendId: 'codex', backendProfileId: 'work', model: 'gpt-5.5[effort=low]' }]);
    const first = await h.service.agentCall(picked, { agent: 'codex', prompt: 'review', model: 'gpt-5.5', params: { effort: 'high' }, wait: 0 });
    expect(h.store.getSession(first.call)).toMatchObject({ backendProfileId: 'work', model: 'gpt-5.5[effort=low]' });
    expect(first.note).toContain('not used');
    await expect(h.service.agentCall(picked, { agent: 'codex/default', prompt: 'review', wait: 0 })).rejects.toMatchObject({ code: 'AGENT_NOT_ALLOWED' });

    const free = h.caller([{ backendId: 'codex' }]);
    await expect(h.service.agentCall(free, { agent: 'codex', prompt: 'review', params: { effort: 'extreme' }, wait: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const chosen = await h.service.agentCall(free, { agent: 'codex/work', prompt: 'review', params: { effort: 'high' }, wait: 0 });
    expect(h.store.getSession(chosen.call)).toMatchObject({ backendProfileId: 'work', model: 'gpt-5.5[effort=high,fast=false]' });
  });

  it('hands an answer back once: as a message when the caller stopped waiting, never again after', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const result = await h.service.agentCall(caller, { agent: 'codex', prompt: 'review the diff', wait: 0 });
    const run = h.store.listRuns(result.call)[0]!;
    h.finish(run, 'Looks fine.');
    await h.settle();
    const delivered = h.messages.filter(item => item.sessionId === caller.id);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.commandId).toBe(`call-${run.id}`);
    expect(delivered[0]!.text).toContain('Looks fine.');
    // The caller's new turn ends and the stores change again: nothing more is sent.
    seedRun(h.store, h.store.listRuns(caller.id).at(-1)!.id, { state: 'completed' });
    await h.settle();
    expect(h.messages.filter(item => item.sessionId === caller.id)).toHaveLength(1);
  });

  it('includes the worktree directory in a background answer sent to the caller', async () => {
    const worktreePath = '/tmp/call worktree';
    const h = open = harness([], { worktreePath });
    const caller = h.caller([{ backendId: 'codex' }]);
    const result = await h.service.agentCall(caller, { agent: 'codex', prompt: 'edit the readme', mode: 'work', worktree: true, wait: 0 });
    const answer = '[README](README.md)';
    h.finish(h.store.listRuns(result.call)[0]!, answer);
    await h.settle();
    const delivered = h.messages.find(item => item.sessionId === caller.id);
    expect(delivered?.text).toContain(`\nResolve relative file links against worktreePath: "${worktreePath}"\n`);
    expect(delivered?.text.endsWith(`\n\n${answer}`)).toBe(true);
  });

  it.each(['completion', 'release'])('keeps the answer owed until an unconfirmed call reaches %s', async outcome => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait: 0 });
    const run = h.store.listRuns(call)[0]!;
    seedNativeRun(h.store, run.id, ['queued'], { delivery: 'input_sent' }, { state: 'running' });
    seedNativeRun(h.store, run.id, ['input_sent'], { delivery: 'uncertain', stage: 'confirmation' }, { state: 'interrupted' });
    h.store.updateSession(call, { state: 'idle' });

    await expect(h.service.agentWait(caller, { call, wait: 0 })).resolves.toMatchObject({ state: 'working' });
    await h.settle();
    expect(h.messages).toHaveLength(0);
    expect(h.service.list(caller.id)[0]?.state).toBe('working');

    if (outcome === 'completion') {
      seedNativeRun(h.store, run.id, ['uncertain'], { delivery: 'observed', nativeMessageId: 'late-receipt' }, { state: 'running' });
      h.finish(run, 'Recovered answer.');
    } else {
      seedNativeRun(h.store, run.id, ['uncertain'], { queueReleasedAt: new Date().toISOString() });
    }
    await vi.waitFor(() => expect(h.messages).toEqual([{
      sessionId: caller.id, commandId: `call-${run.id}`,
      text: expect.stringContaining(outcome === 'completion' ? 'Recovered answer.' : '没有完成'),
    }]));
    const expectedState = outcome === 'completion' ? 'completed' : 'failed';
    expect(h.service.list(caller.id)[0]?.state).toBe(expectedState);
    await expect(h.service.agentWait(caller, { call, wait: 0 })).resolves.toMatchObject({
      state: expectedState, note: expect.stringContaining('already sent'),
    });
  });

  it('opens a check on behalf of a conversation that is listed under it and never handed back to it', async () => {
    const h = open = harness();
    const caller = h.caller();
    const { sessionId, runId } = await h.service.consultFor(caller.id, { backendId: 'codex' }, 'Check task #1', 'Check the work');
    expect(h.store.getSession(sessionId)).toMatchObject({ origin: { kind: 'call', sessionId: caller.id }, approval: 'read-only' });
    expect(h.service.list(caller.id).map(call => call.id)).toEqual([sessionId]);
    // Out of the caller's own reach.
    await expect(h.service.agentWait(caller, { call: sessionId, wait: 0 })).rejects.toMatchObject({ code: 'CALL_NOT_FOUND' });
    h.finish({ id: runId }, '结论：通过');
    await h.settle();
    expect(await h.service.answerOf(sessionId, runId)).toBe('结论：通过');
    expect(h.messages).toHaveLength(0);
  });

  it('sends nothing for an answer the caller took with agent_wait', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const result = await h.service.agentCall(caller, { agent: 'codex', prompt: 'review the diff', wait: 0 });
    const run = h.store.listRuns(result.call)[0]!;
    // The caller is busy with its own turn, so the answer waits for it to be idle.
    h.store.updateSession(caller.id, { state: 'running' });
    h.finish(run, 'Looks fine.');
    await expect(h.service.agentWait(caller, { call: result.call, wait: 1 })).resolves.toMatchObject({ state: 'completed', answer: 'Looks fine.' });
    h.store.updateSession(caller.id, { state: 'idle' });
    await h.settle();
    expect(h.messages.filter(item => item.sessionId === caller.id)).toHaveLength(0);
  });
});
