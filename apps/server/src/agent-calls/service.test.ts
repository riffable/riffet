import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const stubbedDom = vi.hoisted(() => {
  if (typeof globalThis.window === 'undefined') {
    vi.stubGlobal('window', Object.assign(new EventTarget(), {
      location: { pathname: '/', search: '', hash: '' },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
    }));
  }
  if (typeof globalThis.document === 'undefined') {
    vi.stubGlobal('document', {
      documentElement: { dataset: {}, style: { setProperty() {} }, classList: { toggle() {}, add() {}, remove() {} } },
      head: { appendChild() {} },
      getElementById: () => null,
      querySelector: () => null,
      createElement: () => ({ id: '', textContent: '', setAttribute() {} }),
    });
  }
  if (typeof globalThis.getComputedStyle === 'undefined') {
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
  }
  return true;
});

import Fastify from 'fastify';
import { parseCallDelivery, stripCallBrief } from '../../../web/src/app/session/TranscriptRowView.js';
import { registerAgentCallRoutes } from '../routes/agent-calls.js';
import { seedNativeRun, seedRun } from '../store/testing.js';
import { harness } from '../../../../tests/helpers/agent-calls-harness.js';
import { deliveryText } from './results.js';

let open: ReturnType<typeof harness> | undefined;
afterEach(() => { open?.service.close(); open = undefined; vi.useRealTimers(); });
afterAll(() => { if (stubbedDom) vi.unstubAllGlobals(); });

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
      h.progress.set(call, [
        { kind: 'assistant', text: 'Checking the diff', turn: run.id, key: 'answer', pos: 1, seq: 1, rev: 1,
          event: { type: 'agent_message_chunk', data: {}, createdAt: run.createdAt, lastAt: run.createdAt, sourceIds: [] } },
        { kind: 'tool', turn: run.id, key: 'partial-command', pos: 2, seq: 2, rev: 1,
          event: { type: 'tool_call', data: { status: 'in_progress' }, createdAt: run.createdAt, lastAt: run.createdAt, sourceIds: [] } },
      ]);
      expect(progress.json().calls).toMatchObject([{ id: call, latest: 'Checking the diff' }]);

      const partial = await read(progress.headers.etag);
      expect(partial.statusCode).toBe(304);
      expect(partial.body).toBe('');

      const command = `cd /tmp/work && rg "CallResults" apps/server/src/agent-calls`;
      h.progress.set(call, [{
        kind: 'tool', turn: run.id, key: 'command', pos: 2, seq: 2, rev: 1,
        event: { type: 'tool_call', data: { toolName: 'Bash', title: command, input: { command } }, createdAt: run.createdAt, lastAt: run.createdAt, sourceIds: [] },
      }]);
      const concise = await read(progress.headers.etag);
      expect(concise.json().calls).toMatchObject([{ id: call, latest: 'Search CallResults src/agent-calls' }]);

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
      text: expect.stringContaining(outcome === 'completion' ? 'Recovered answer.' : 'did not finish'),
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

  it('round-trips server call briefs and deliveryText through web parseCallDelivery and stripCallBrief', async () => {
    const h = open = harness([], { worktreePath: '/tmp/roundtrip worktree' });
    const caller = h.caller([{ backendId: 'codex' }]);
    const consult = await h.service.agentCall(caller, { agent: 'codex', prompt: 'Inspect auth', mode: 'consult', wait: 0 });
    const consultBrief = h.store.listRuns(consult.call)[0]!.prompt;
    expect(consultBrief).toMatch(/^\[Riffet Call\] /);
    expect(stripCallBrief(consultBrief)).toBe('Inspect auth');

    const work = await h.service.agentCall(caller, { agent: 'codex', prompt: 'Update README', mode: 'work', worktree: true, wait: 0 });
    const workRun = h.store.listRuns(work.call)[0]!;
    expect(stripCallBrief(workRun.prompt)).toBe('Update README');
    h.finish(workRun, '[README](README.md)');
    await h.settle();
    const delivered = h.messages.find(item => item.commandId === `call-${workRun.id}`)!;
    expect(parseCallDelivery(delivered.text)).toEqual({
      agentName: 'Codex',
      callId: work.call,
      state: 'completed',
      branch: 'riffet/call',
      body: '[README](README.md)',
    });

    const cases = [
      {
        input: { call: 'c1', agent: 'Riffet QA', state: 'completed' as const, answer: '| a | b |' },
        options: undefined,
        expected: { agentName: 'Riffet QA', callId: 'c1', state: 'completed', body: '| a | b |' },
      },
      {
        input: { call: 'c2', agent: 'Codex', state: 'completed' as const, answer: 'Continued.' },
        options: { resumed: true },
        expected: { agentName: 'Codex', callId: 'c2', state: 'completed', body: 'Continued.' },
      },
      {
        input: { call: 'c3', agent: 'Codex', state: 'cancelled' as const },
        options: undefined,
        expected: { agentName: 'Codex', callId: 'c3', state: 'cancelled', body: 'stopped It did not provide an answer.' },
      },
      {
        input: { call: 'c4', agent: 'Codex', state: 'failed' as const, branch: 'riffet/call-c4', error: 'timeout' },
        options: undefined,
        expected: { agentName: 'Codex', callId: 'c4', state: 'failed', branch: 'riffet/call-c4', body: 'did not finish Reason: timeout' },
      },
    ];
    for (const item of cases) {
      expect(parseCallDelivery(deliveryText(item.input, item.options))).toEqual(item.expected);
    }
  });
});
