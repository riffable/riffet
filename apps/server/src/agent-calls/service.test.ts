import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import type { AgentMember, AgentMention, ModelInfo, NativeBackendCapabilities, NativeBackendCatalogEntry, NativeBackendId, Run, Session, TimelineRow } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { NoticeLog } from '../riffet-mcp/notices.js';
import { registerAgentCallRoutes } from '../routes/agent-calls.js';
import { SESSION_TITLE_LIMIT } from '../session-title.js';
import { Store } from '../store.js';
import { AgentCallService, type AgentCallDeps, type AgentCallSteerAttempt } from './service.js';
import { seedNativeRun, seedRun } from '../store/testing.js';

const CODEX: NativeBackendCatalogEntry = {
  backendId: 'codex', label: 'Codex', available: true, models: [],
  profiles: [{ id: 'default', backendId: 'codex', name: 'Default', isDefault: true }, { id: 'work', backendId: 'codex', name: 'Work', isDefault: false }],
  capabilities: { consultPermission: 'read-only' } as NativeBackendCapabilities,
};
const DROID: NativeBackendCatalogEntry = {
  backendId: 'droid', label: 'Droid', available: true, models: [],
  profiles: [{ id: 'default', backendId: 'droid', name: 'Droid', isDefault: true }],
  capabilities: {} as NativeBackendCapabilities,
};
const select = (id: string, category: string, currentValue: string, values: string[]) => ({ id, name: id, category, type: 'select' as const, currentValue, options: values.map(value => ({ value, name: value })) });
const MODELS: ModelInfo[] = [{
  value: 'gpt-5.5', name: 'GPT-5.5',
  configOptions: [select('effort', 'thought_level', 'medium', ['low', 'medium', 'high']), select('fast', 'model_config', 'false', ['false', 'true'])],
}];

const text = (value: string) => ({ text: value, attachmentIds: [], context: [] });

/** A server's worth of calls over an in-memory store; turns end when the test says so, with the answer it gives. */
function harness(members: AgentMember[] = [], options: {
  callerMcpTimeoutSeconds?: AgentCallDeps['callerMcpTimeoutSeconds'];
  beforeOpenReturns?(run: Run): void | Promise<void>;
  beforeRead?(): void | Promise<void>;
  beforeCatalog?(): void | Promise<void>;
  onMessage?(sessionId: string, body: string, commandId: string): void;
  onSteer?(sessionId: string, body: string, commandId: string, store: Store): Promise<AgentCallSteerAttempt> | AgentCallSteerAttempt;
  outlineStatus?: (run: Run) => 'running' | 'completed';
  worktreePath?: string;
} = {}) {
  const store = new Store(':memory:');
  const notices = new NoticeLog(store);
  const project = store.createProject('/tmp/agent-calls', 'Example');
  const answers = new Map<string, string>();
  const progress = new Map<string, TimelineRow[]>();
  const pageRequests: Array<Record<string, unknown>> = [];
  const messages: Array<{ sessionId: string; text: string; commandId: string }> = [];
  const cancel = vi.fn((_sessionId: string, runId: string) => {
    const cancelled = seedNativeRun(store, runId, ['queued', 'preparing'], { delivery: 'cancelled' }, { state: 'cancelled' });
    if (!cancelled) throw new AppError('RUN_ALREADY_DISPATCHED', 'The message may already be running');
  });
  const interruptRun = vi.fn(async (sessionId: string, runId: string) => {
    seedNativeRun(store, runId, ['observed'], { delivery: 'cancelled', stage: 'interrupted' }, { state: 'interrupted' });
    store.updateSession(sessionId, { state: 'idle' });
  });
  const deps: AgentCallDeps = {
    store,
    team: () => ({ list: () => members, find: id => members.find(item => item.id === id) }),
    timeline: {
      ready: async () => {
        await options.beforeRead?.();
        return { generation: 'g', headSeq: 0 };
      },
      outline: sessionId => ({
        generation: 'g',
        turnCount: 0,
        turns: store.listRuns(sessionId).map(run => ({
          turn: run.id,
          turnId: run.id,
          startPos: 0,
          endPos: 500,
          status: options.outlineStatus ? options.outlineStatus(run) : 'completed' as const,
          at: run.createdAt,
          rows: 0,
          runId: run.id,
        })),
      }),
      turnText: (_sessionId, turn) => answers.has(turn) ? { question: '', answer: answers.get(turn)! } : undefined,
      page: (sessionId, _lane, request) => {
        pageRequests.push(request as unknown as Record<string, unknown>);
        return { generation: 'g', rows: progress.get(sessionId) ?? [], hasBefore: false, hasAfter: false };
      },
    },
    orchestration: {
      async start(body, first, origin, ids, startOptions) {
        const { session, run } = store.createNativeSubmission(ids.sessionId, {
          projectId: body.projectId!, title: body.title, backendId: body.backendId as 'codex', origin,
          ...(body.agentMemberId ? { agentMemberId: body.agentMemberId } : {}),
          ...(body.backendProfileId ? { backendProfileId: body.backendProfileId } : {}), ...(body.model ? { model: body.model } : {}), ...(body.approval ? { approval: body.approval } : {}),
        }, ids.commandId, text(first), undefined, startOptions);
        await options.beforeOpenReturns?.(run);
        return session;
      },
      message(sessionId, body, commandId) {
        options.onMessage?.(sessionId, body, commandId);
        messages.push({ sessionId, text: body, commandId });
        return store.acceptNativeRun(sessionId, commandId, text(body), { mode: 'default' });
      },
      ...(options.onSteer ? {
        async steer(sessionId: string, body: string, commandId: string) {
          return await options.onSteer!(sessionId, body, commandId, store);
        },
      } : {}),
    },
    agents: async () => [CODEX, DROID],
    capabilities: async backendId => backendId === CODEX.backendId ? CODEX.capabilities : DROID.capabilities,
    callerMcpTimeoutSeconds: options.callerMcpTimeoutSeconds,
    catalog: async backendId => {
      await options.beforeCatalog?.();
      return backendId === CODEX.backendId ? ({ ...CODEX, models: MODELS, defaultModel: 'gpt-5.5' }) : DROID;
    },
    usage: async () => undefined,
    worktree: async originProjectId => {
      if (!options.worktreePath) throw new AppError('NO_WORKTREE', 'not in this test');
      return store.createProject(options.worktreePath, 'Call worktree', { originProjectId, branch: 'riffet/call' });
    },
    cancel,
    interruptRun,
    notify: input => {
      if (input.key) notices.upsert(input.key, { ...input, source: 'agent' });
      else notices.add({ ...input, source: 'agent' });
    },
    resolveNotice: key => { notices.removeByKey(key); },
    pruneNotices: predicate => { notices.removeWhere(predicate); },
    label: backendId => backendId === 'codex' ? 'Codex' : backendId === 'droid' ? 'Droid' : backendId,
    isModelChat: backendId => backendId === 'chat',
  };
  const service = new AgentCallService(deps);
  /** A conversation of the owner's whose first message mentions `agents`; its turn has ended. */
  const caller = (agents?: AgentMention[], agentMemberId?: string, backendId: NativeBackendId = 'claude'): Session => {
    const { session, run } = store.createNativeSubmission(crypto.randomUUID(), { projectId: project.id, title: 'Caller', backendId, ...(agentMemberId ? { agentMemberId } : {}) }, crypto.randomUUID(), { ...text('look at this'), ...(agents ? { agents } : {}) });
    seedRun(store, run.id, { state: 'completed' });
    return store.updateSession(session.id, { state: 'idle' });
  };
  const finish = (run: Pick<Run, 'id'>, answer: string) => { answers.set(run.id, answer); seedRun(store, run.id, { state: 'completed' }); };
  const start = (run: Run) => {
    seedNativeRun(store, run.id, ['queued'], { delivery: 'observed', nativeTurnId: `turn-${run.id}` }, { state: 'running' });
    store.updateSession(run.sessionId, { state: 'running' });
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  return { store, notices, deps, project, service, caller, finish, start, settle, messages, cancel, interruptRun, progress, pageRequests };
}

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

  it('calls team members with explicit @mention even without 调度, routes project scope, blocks self-call and enforces autonomous calls by 调度', async () => {
    const members: AgentMember[] = [];
    const h = open = harness(members);
    const releaseProject = h.store.createProject('/tmp/arch-agent', 'ArchAgent');
    const now = new Date().toISOString();
    const baseCaps = { workspace: true, orchestrate: false, delegations: false, workbenchAdmin: false };
    members.push(
      { id: 'default', name: '个人助理', scope: { kind: 'global' }, sessionMode: 'continuous', projectId: h.project.id, capabilities: { ...baseCaps, orchestrate: true }, memory: { consolidation: true }, budget: { dailyRuns: 24 }, createdAt: now, updatedAt: now },
      { id: 'release', name: 'ArchAgent 发版', description: '负责发版与打包', scope: { kind: 'project', projectIds: [releaseProject.id] }, sessionMode: 'fresh', projectId: releaseProject.id, target: { backendId: 'codex', profileId: 'work', model: 'gpt-5.5[effort=high]' }, capabilities: { ...baseCaps, workspace: false }, memory: { consolidation: true }, budget: { dailyRuns: 24 }, createdAt: now, updatedAt: now },
      { id: 'finance', name: '投资理财', scope: { kind: 'personal' }, sessionMode: 'continuous', projectId: h.project.id, capabilities: { ...baseCaps, orchestrate: false }, memory: { consolidation: true }, budget: { dailyRuns: 24 }, createdAt: now, updatedAt: now },
    );

    // A member without 调度 (`orchestrate`) cannot call another member without explicit `@`.
    const financeNoMention = h.caller(undefined, 'finance');
    await expect(h.service.agentCall(financeNoMention, { agent: 'member/release', prompt: 'status', wait: 0 })).rejects.toMatchObject({ code: 'AGENT_NOT_ALLOWED' });

    // Explicit user `@member` authorizes the call even when the caller member has no 调度.
    const financeMentioned = h.caller([{ backendId: 'codex', memberId: 'release', label: 'ArchAgent 发版' }], 'finance');
    const call = await h.service.agentCall(financeMentioned, { agent: 'member/release', prompt: '发版状态如何', wait: 0 });
    expect(call).toMatchObject({ agent: 'ArchAgent 发版', state: 'working' });
    const calledSession = h.store.getSession(call.call);
    expect(calledSession).toMatchObject({
      projectId: releaseProject.id,
      agentMemberId: 'release',
      backendProfileId: 'work',
      model: 'gpt-5.5[effort=high]',
      origin: { kind: 'call', sessionId: financeMentioned.id },
    });
    expect(h.service.list(financeMentioned.id)[0]).toMatchObject({ memberId: 'release', memberName: 'ArchAgent 发版' });
    // Calling a team member with consult passes authorized caller provenance and read-only constraint, without boilerplate.
    const releaseFirstPrompt = h.store.listRuns(call.call)[0]!.prompt;
    expect(releaseFirstPrompt).toBe('[Riffet 调用] 来自团队成员「投资理财」的已授权调用。只读咨询，不要修改文件。\n\n发版状态如何');
    // @member mention note stays concise (routing + description + consult-only capability).
    const mentionRun = h.store.listRuns(financeMentioned.id)[0]!;
    const renderedMention = await h.service.render(mentionRun, mentionRun.native!.input);
    expect(renderedMention.text).toContain('- ArchAgent 发版: agent="member/release"（负责发版与打包；仅 consult）');
    // Project member without `workspace` capability rejects `work` mode.
    await expect(h.service.agentCall(financeMentioned, { agent: 'member/release', prompt: '改文件', mode: 'work', wait: 0 })).rejects.toMatchObject({ code: 'WORKSPACE_DISABLED' });

    // A member with 调度 lists peers (excluding itself) and can call autonomously, but never itself.
    const chief = h.caller(undefined, 'default');
    const listed = await h.service.agentList(chief);
    const listedAgents = (listed.agents as Array<{ agent: string }>).map(item => item.agent);
    expect(listedAgents).toContain('member/release');
    expect(listedAgents).toContain('member/finance');
    expect(listedAgents).not.toContain('member/default');
    await expect(h.service.agentCall(chief, { agent: 'member/default', prompt: 'self', wait: 0 })).rejects.toMatchObject({ code: 'AGENT_NOT_ALLOWED' });
  });

  it('runs consult and default work calls in the caller project without requiring consultPermission or a git worktree', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: DROID.backendId }]);
    const listed = await h.service.agentList(caller);
    expect((listed.agents as Array<{ modes: string[] }>)[0]!.modes).toEqual(['consult', 'work']);

    const consult = await h.service.agentCall(caller, { agent: DROID.backendId, prompt: 'hello', wait: 0 });
    const consultSession = h.store.getSession(consult.call);
    expect(consultSession.projectId).toBe(h.project.id);
    expect(consultSession.approval).toBeUndefined();

    const work = await h.service.agentCall(caller, { agent: DROID.backendId, prompt: 'edit files', mode: 'work', wait: 0 });
    const workSession = h.store.getSession(work.call);
    expect(workSession.projectId).toBe(h.project.id);

    await expect(h.service.agentCall(caller, { agent: DROID.backendId, prompt: 'hello', mode: 'consult', worktree: true, wait: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.service.agentCall(caller, { agent: DROID.backendId, prompt: 'isolated edit', mode: 'work', worktree: true, wait: 0 })).rejects.toMatchObject({ code: 'NO_WORKTREE' });
  });

  it('admits five concurrent caller-owned turns across new calls and follow-ups, including after an unconfirmed send', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    h.store.updateSession(caller.id, { state: 'running' });
    const start = () => h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait: 0 });
    const follow = (call: string) => h.service.agentCall(caller, { call, prompt: 'follow up', wait: 0 });
    const previous = await start();
    h.finish(h.store.listRuns(previous.call)[0]!, 'Done.');
    h.store.updateSession(previous.call, { state: 'idle' });

    await h.service.consultFor(caller.id, { backendId: 'codex' }, 'Check', 'Verify the work');
    const calls = await Promise.all(Array.from({ length: 5 }, start));
    h.store.updateSession(calls[1]!.call, { state: 'waiting' });
    await expect(follow(previous.call)).rejects.toMatchObject({ code: 'CALL_LIMIT' });
    const interrupted = h.store.listRuns(calls[0]!.call)[0]!;
    seedNativeRun(h.store, interrupted.id, ['queued'], { delivery: 'uncertain', stage: 'confirmation' }, { state: 'interrupted' });
    h.store.updateSession(calls[0]!.call, { state: 'idle' });
    await expect(h.service.agentStop(caller, { call: calls[0]!.call })).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
    expect(h.interruptRun).not.toHaveBeenCalled();
    await expect(follow(calls[0]!.call)).rejects.toMatchObject({ code: 'CALL_BUSY' });

    const [resumed, extra] = await Promise.allSettled([follow(previous.call), start()]);
    expect(resumed.status).toBe('fulfilled');
    expect(extra).toMatchObject({ status: 'rejected', reason: { code: 'CALL_LIMIT' } });
    expect(h.store.getRun(interrupted.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain' } });
    expect(h.store.listRuns(calls[0]!.call)).toHaveLength(1);
  });

  it('distinguishes unconfirmed delivery from busy session state on follow-up and allows resuming a cancelled idle call', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'first turn', wait: 0 });
    const first = h.store.listRuns(call)[0]!;
    h.start(first);
    await expect(h.service.agentStop(caller, { call })).resolves.toMatchObject({ state: 'cancelled' });

    // Busy/waiting session state with no unconfirmed run must not blame an unconfirmed message.
    h.store.updateSession(call, { state: 'running' });
    await expect(h.service.agentCall(caller, { call, prompt: 'retry', wait: 0 })).rejects.toMatchObject({
      code: 'CALL_BUSY',
      message: expect.not.stringContaining('unconfirmed'),
    });
    h.store.updateSession(call, { state: 'waiting' });
    await expect(h.service.agentCall(caller, { call, prompt: 'retry', wait: 0 })).rejects.toMatchObject({
      code: 'CALL_BUSY',
      message: expect.stringContaining('waiting for user input'),
    });

    // Once idle, a cancelled call can be followed up.
    h.store.updateSession(call, { state: 'idle' });
    const resumed = await h.service.agentCall(caller, { call, prompt: 'continue', wait: 0 });
    expect(resumed).toMatchObject({ call, state: 'working' });
    expect(h.store.listRuns(call)).toHaveLength(2);

    // An unconfirmed message still reports the delivery-status reason even when the session is idle.
    const second = h.store.listRuns(call)[1]!;
    seedNativeRun(h.store, second.id, ['queued'], { delivery: 'uncertain', stage: 'confirmation' }, { state: 'interrupted' });
    h.store.updateSession(call, { state: 'idle' });
    await expect(h.service.agentCall(caller, { call, prompt: 'again', wait: 0 })).rejects.toMatchObject({
      code: 'CALL_BUSY',
      message: expect.stringContaining('unconfirmed message'),
    });
  });

  it('names new call sessions from the raw prompt with prompt titleSource so title generation can upgrade them', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const prompt = '请接手继续推进移动端「【内容兴趣卡】增加收藏、转发功能」需求的调研、方案对齐与研发实现，确认现有代码状态与后续计划';
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt, wait: 0 });
    const session = h.store.getSession(call);
    expect(session.title).toBe(`${prompt.slice(0, SESSION_TITLE_LIMIT)}…`);
    expect(session.titleSource).toBe('prompt');
    expect(h.store.firstUserMessage(session)).toBe(prompt);
  });

  it('targets waiting alerts at the callee, deduplicates across restarts, and withdraws them once handled', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    // Seed a legacy unkeyed waiting alert that should be swept once reconciled.
    h.notices.add({ sessionId: caller.id, title: 'Old Call', body: 'Codex 在等你确认', source: 'agent' });
    h.notices.add({ sessionId: caller.id, title: 'Note', body: 'Ordinary notice', source: 'agent' });

    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'review change', wait: 0 });
    const run = h.store.listRuns(call)[0]!;
    h.start(run);
    h.store.updateSession(call, { state: 'waiting' });

    await vi.waitFor(() => {
      const waiting = h.notices.listAll().filter(item => item.kind === 'waiting');
      expect(waiting).toHaveLength(1);
      expect(waiting[0]).toMatchObject({
        sessionId: call,
        senderName: 'Caller',
        title: 'review change',
        body: 'Codex 在等你确认',
        key: `call-waiting:${call}`,
        kind: 'waiting',
      });
    });
    expect(h.notices.listAll().map(item => item.body)).toEqual(['Codex 在等你确认', 'Ordinary notice']);

    // Mark the waiting notice read, then simulate a server restart while the callee is still waiting.
    const firstId = h.notices.listAll().find(item => item.kind === 'waiting')!.id;
    h.notices.markRead(firstId);
    h.service.close();
    const restarted = new AgentCallService(h.deps);
    try {
      await h.settle();
      const waiting = h.notices.listAll().filter(item => item.kind === 'waiting');
      expect(waiting).toHaveLength(1);
      expect(waiting[0]!.id).toBe(firstId);
      expect(waiting[0]!.readAt).toBeTruthy();

      // markSessionRead for normal messages must not accidentally consume waiting prompts unless asked.
      expect(h.notices.markSessionRead(caller.id)).toBe(1);
      expect(h.notices.listAll().find(item => item.body === 'Ordinary notice')?.readAt).toBeTruthy();

      // Leaving `waiting` (resumed -> finished) removes the waiting notice automatically.
      h.store.updateSession(call, { state: 'running' });
      await vi.waitFor(() => {
        expect(h.notices.listAll().filter(item => item.kind === 'waiting')).toHaveLength(0);
      });
      h.finish(run, 'Done');
      h.store.updateSession(call, { state: 'idle' });
      await h.settle();
      expect(h.notices.listAll().map(item => item.body)).toEqual(['Ordinary notice']);
    } finally {
      restarted.close();
    }
  });

  it('delivers the final answer when a non-agent_stop stopped call is continued by the user in its conversation, and ignores later chats after completion', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'review the diff', wait: 0 });
    const firstRun = h.store.listRuns(call)[0]!;
    h.start(firstRun);

    // User stops the call directly in the called conversation.
    seedNativeRun(h.store, firstRun.id, ['observed'], { delivery: 'cancelled', stage: 'interrupted' }, { state: 'interrupted' });
    h.store.updateSession(call, { state: 'idle' });
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    expect(h.messages[0]).toMatchObject({ commandId: `call-${firstRun.id}`, text: expect.stringContaining('已停止') });
    // Caller finishes handling the stop notice and goes idle again.
    seedRun(h.store, h.store.listRuns(caller.id).at(-1)!.id, { state: 'completed' });
    h.store.updateSession(caller.id, { state: 'idle' });

    // User continues the work in the original called conversation.
    const resumedRun = h.store.acceptNativeRun(call, crypto.randomUUID(), text('continue and summarize'), { mode: 'default' });
    h.start(resumedRun);
    expect(h.service.list(caller.id)[0]).toMatchObject({ id: call, state: 'working' });

    h.finish(resumedRun, 'Final continued answer.');
    h.store.updateSession(call, { state: 'idle' });
    await vi.waitFor(() => expect(h.messages).toHaveLength(2));
    expect(h.messages[1]).toMatchObject({
      sessionId: caller.id,
      commandId: `call-${firstRun.id}-r2`,
      text: expect.stringContaining('此前中断后已在原会话继续并完成'),
    });
    expect(h.messages[1]!.text).toContain('Final continued answer.');
    expect(h.service.list(caller.id)[0]?.state).toBe('completed');

    // Subsequent user messages after a completed delivery stay private to the called conversation.
    seedRun(h.store, h.store.listRuns(caller.id).at(-1)!.id, { state: 'completed' });
    h.store.updateSession(caller.id, { state: 'idle' });
    const sideChat = h.store.acceptNativeRun(call, crypto.randomUUID(), text('one more private question'), { mode: 'default' });
    h.start(sideChat);
    h.finish(sideChat, 'Private reply.');
    h.store.updateSession(call, { state: 'idle' });
    await h.settle();
    expect(h.messages).toHaveLength(2);
  });

  it('delivers the final answer when a caller-stop propagated call is continued in the original conversation, but not after explicit agent_stop', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);

    // Case 1: Caller turn cancelled (Esc) propagated stop -> user continues in original conversation -> delivered.
    const own = h.store.acceptNativeRun(caller.id, crypto.randomUUID(), text('ask codex'), { mode: 'default' });
    h.start(own);
    const waiting = h.service.agentCall(caller, { agent: 'codex', prompt: 'analyze', wait: 30 });
    const firstCallRun = await vi.waitFor(() => {
      const id = h.service.list(caller.id)[0]?.id;
      expect(id).toBeDefined();
      return h.store.listRuns(id!)[0]!;
    });
    h.start(firstCallRun);
    seedRun(h.store, own.id, { state: 'cancelled' });
    await expect(waiting).resolves.toMatchObject({ state: 'cancelled' });
    h.store.updateSession(caller.id, { state: 'idle' });

    const continued = h.store.acceptNativeRun(firstCallRun.sessionId, crypto.randomUUID(), text('keep going'), { mode: 'default' });
    h.start(continued);
    h.finish(continued, 'Recovered after caller stop.');
    h.store.updateSession(firstCallRun.sessionId, { state: 'idle' });
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    expect(h.messages[0]).toMatchObject({
      sessionId: caller.id,
      commandId: `call-${firstCallRun.id}-r2`,
      text: expect.stringContaining('Recovered after caller stop.'),
    });
    seedRun(h.store, h.store.listRuns(caller.id).at(-1)!.id, { state: 'completed' });
    h.store.updateSession(caller.id, { state: 'idle' });

    // Case 2: Caller explicitly abandoned the call with `agent_stop` -> user follow-up does not auto-deliver.
    const second = await h.service.agentCall(caller, { agent: 'codex', prompt: 'abandoned task', wait: 0 });
    const secondRun = h.store.listRuns(second.call)[0]!;
    h.start(secondRun);
    await expect(h.service.agentStop(caller, { call: second.call })).resolves.toMatchObject({ state: 'cancelled' });
    const userAfterStop = h.store.acceptNativeRun(second.call, crypto.randomUUID(), text('finish anyway'), { mode: 'default' });
    h.start(userAfterStop);
    h.finish(userAfterStop, 'Should stay private.');
    h.store.updateSession(second.call, { state: 'idle' });
    await h.settle();
    expect(h.messages).toHaveLength(1);
  });

  it('re-delivers the final answer when a tentatively interrupted run reopens and completes (T7/T8)', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'deep audit', wait: 0 });
    const run = h.store.listRuns(call)[0]!;
    h.start(run);

    // Idle reconcile marks the run as turn_outcome_unknown and delivers a failure once.
    seedNativeRun(h.store, run.id, ['observed'], { delivery: 'cancelled', stage: 'turn_outcome_unknown' }, { state: 'interrupted', error: 'Outcome unconfirmed' });
    h.store.updateSession(call, { state: 'idle' });
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    expect(h.messages[0]).toMatchObject({ commandId: `call-${run.id}`, text: expect.stringContaining('没有完成') });
    seedRun(h.store, h.store.listRuns(caller.id).at(-1)!.id, { state: 'completed' });
    h.store.updateSession(caller.id, { state: 'idle' });

    // Native T7/T8 reopens the same run and finishes it.
    seedNativeRun(h.store, run.id, ['cancelled'], { delivery: 'observed', stage: 'executing' }, { state: 'running', error: undefined });
    h.finish(run, 'Complete audit findings.');
    await vi.waitFor(() => expect(h.messages).toHaveLength(2));
    expect(h.messages[1]).toMatchObject({
      commandId: `call-${run.id}-r2`,
      text: expect.stringContaining('Complete audit findings.'),
    });
  });

  it('adopts a replacement user run seamlessly during interrupt-and-send without sending an intermediate stop', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'initial task', wait: 0 });
    const run = h.store.listRuns(call)[0]!;
    h.start(run);

    // Replacement run is queued before the old run settles, as in interrupt-and-send.
    const replacement = h.store.acceptNativeRun(call, crypto.randomUUID(), text('steer to plan B'), { mode: 'default' });
    seedNativeRun(h.store, run.id, ['observed'], { delivery: 'cancelled', stage: 'interrupted' }, { state: 'interrupted' });
    h.start(replacement);
    await h.settle();
    expect(h.messages).toHaveLength(0);

    h.finish(replacement, 'Plan B done.');
    h.store.updateSession(call, { state: 'idle' });
    await vi.waitFor(() => expect(h.messages).toHaveLength(1));
    expect(h.messages[0]).toMatchObject({
      commandId: `call-${run.id}`,
      text: expect.stringContaining('Plan B done.'),
    });
  });

  it('retries transient background delivery failures with backoff and stops on permanent errors', async () => {
    vi.useFakeTimers();
    let failOnce = true;
    const h = open = harness([], {
      onMessage: () => {
        if (failOnce) {
          failOnce = false;
          throw new AppError('SESSION_IN_TERMINAL', 'Caller is currently open in terminal', 409);
        }
      },
    });
    const caller = h.caller([{ backendId: 'codex' }]);
    const opening = h.service.agentCall(caller, { agent: 'codex', prompt: 'review', wait: 0 });
    await vi.advanceTimersByTimeAsync(1);
    const { call } = await opening;
    const run = h.store.listRuns(call)[0]!;
    h.finish(run, 'Delivered after retry.');
    await vi.advanceTimersByTimeAsync(10);
    expect(h.messages).toHaveLength(0);

    // Backoff timer fires after deliveryRetryBaseMs (2000ms) and delivers without needing another store event.
    await vi.advanceTimersByTimeAsync(2_100);
    expect(h.messages).toEqual([{
      sessionId: caller.id,
      commandId: `call-${run.id}`,
      text: expect.stringContaining('Delivered after retry.'),
    }]);
  });

  it('reads the tail of long turns when turnText is unavailable and waits for timeline fold lag on completed runs', async () => {
    vi.useFakeTimers();
    let folded = false;
    const h = open = harness([], {
      outlineStatus: () => folded ? 'completed' : 'running',
    });
    const caller = h.caller([{ backendId: 'codex' }]);
    const opening = h.service.agentCall(caller, { agent: 'codex', prompt: 'long work', wait: 0 });
    await vi.advanceTimersByTimeAsync(1);
    const { call } = await opening;
    const run = h.store.listRuns(call)[0]!;

    // Completed in runs store, but timeline is still folding (`status: 'running'` and no answer rows yet).
    seedRun(h.store, run.id, { state: 'completed' });
    await vi.advanceTimersByTimeAsync(10);
    expect(h.messages).toHaveLength(0);

    // Timeline finishes folding with tail assistant rows (no turnText) -> delivered from tail via `before`.
    folded = true;
    h.progress.set(call, [{
      kind: 'assistant', text: 'Tail answer past row 400.', turn: run.id, key: 'tail', pos: 500, seq: 500, rev: 1,
      event: { type: 'agent_message_chunk', data: {}, createdAt: run.createdAt, lastAt: run.createdAt, sourceIds: [] },
    }]);
    await vi.advanceTimersByTimeAsync(300);
    expect(h.messages).toEqual([{
      sessionId: caller.id,
      commandId: `call-${run.id}`,
      text: expect.stringContaining('Tail answer past row 400.'),
    }]);
    expect(h.pageRequests.some(req => 'before' in req && req.before === 501)).toBe(true);
  });

  it('suppresses background wake-up when caller-stop fails to confirm, aborts opening cleanly, and tracks input_sent caller runs', async () => {
    const h = open = harness();
    const caller = h.caller([{ backendId: 'codex' }]);

    // Pre-aborted signal must not create an orphan called conversation.
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(h.service.agentCall(caller, { agent: 'codex', prompt: 'should not open', wait: 0 }, preAborted.signal)).rejects.toMatchObject({ code: 'CALL_ABORTED' });
    expect(h.service.list(caller.id)).toHaveLength(0);

    // Caller run still in `input_sent` (queued state) is still recognized as the active caller turn.
    const own = h.store.acceptNativeRun(caller.id, crypto.randomUUID(), text('ask codex'), { mode: 'default' });
    seedNativeRun(h.store, own.id, ['queued'], { delivery: 'input_sent', stage: 'confirmation' });
    h.store.updateSession(caller.id, { state: 'running' });
    h.interruptRun.mockRejectedValueOnce(new AppError('NATIVE_STOP_UNCONFIRMED', 'Stop unconfirmed'));

    const waiting = h.service.agentCall(caller, { agent: 'codex', prompt: 'stop fail check', wait: 30 });
    const calleeRun = await vi.waitFor(() => {
      const id = h.service.list(caller.id)[0]?.id;
      expect(id).toBeDefined();
      return h.store.listRuns(id!)[0]!;
    });
    expect(h.service.list(caller.id)[0]?.turns[0]?.callerRunId).toBe(own.id);
    h.start(calleeRun);

    // Caller turn is cancelled while interruptRun fails -> child call must be suppressed so it does not wake the stopped caller.
    seedNativeRun(h.store, own.id, ['input_sent'], { delivery: 'cancelled', stage: 'interrupted' }, { state: 'interrupted' });
    await expect(waiting).rejects.toMatchObject({ code: 'NATIVE_STOP_UNCONFIRMED' });
    h.store.updateSession(caller.id, { state: 'idle' });
    h.finish(calleeRun, 'Late answer after caller stopped.');
    await h.settle();
    expect(h.messages).toHaveLength(0);
  });

  it('keeps @mention notes and initial call briefs minimal, and pages truncated answers via agent_read', async () => {
    const worktreePath = '/tmp/paged-call-worktree';
    const h = open = harness([], { worktreePath });
    const caller = h.caller([{ backendId: 'codex' }]);

    // @mention note lists only routing info without repeating tool manuals or upfront length/splitting directives.
    const callerRun = h.store.listRuns(caller.id)[0]!;
    const renderedCaller = await h.service.render(callerRun, callerRun.native!.input);
    expect(renderedCaller.text).toContain('agent="codex"');
    expect(renderedCaller.text).not.toContain('24000');
    expect(renderedCaller.text).not.toContain('精炼');

    // Ordinary in-place work call passes the caller prompt verbatim without a platform wrapper.
    const inPlaceWork = await h.service.agentCall(caller, { agent: 'codex', prompt: 'fix the bug directly', mode: 'work', wait: 0 });
    expect(h.store.listRuns(inPlaceWork.call)[0]!.prompt).toBe('fix the bug directly');

    // Read-only consult call prepends only the minimal read-only fact.
    const consult = await h.service.agentCall(caller, { agent: 'codex', prompt: 'review the diff', mode: 'consult', wait: 0 });
    const consultPrompt = h.store.listRuns(consult.call)[0]!.prompt;
    expect(consultPrompt).toBe('[Riffet 调用] 只读咨询，不要修改文件。\n\nreview the diff');

    // Worktree call prepends only the isolated worktree fact (no answer-limit or reporting boilerplate).
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'audit all gates', mode: 'work', worktree: true, wait: 0 });
    const firstRun = h.store.listRuns(call)[0]!;
    expect(firstRun.prompt).toContain('[Riffet 调用] 当前为独立 worktree（分支 riffet/call），不含调用方未提交改动。\n\naudit all gates');
    expect(firstRun.prompt).not.toContain('24000');
    expect(firstRun.prompt).not.toContain('分页工具');

    // Busy turn cannot be read yet.
    await expect(h.service.agentRead(caller, { call })).rejects.toMatchObject({ code: 'CALL_BUSY' });

    // Place a surrogate pair (😀) straddling the 24,000-char boundary to verify UTF-16 pair safety across clip + paging.
    const head = `${'A'.repeat(23_999)}😀`;
    const middle = 'B'.repeat(23_998);
    const tail = 'C'.repeat(5_000);
    const fullAnswer = `${head}${middle}${tail}`;
    h.finish(firstRun, fullAnswer);

    // Waiting returns truncated first slice plus structured pagination metadata and an agent_read hint.
    const firstPage = await h.service.agentWait(caller, { call, wait: 1 });
    expect(firstPage).toMatchObject({
      call,
      runId: firstRun.id,
      state: 'completed',
      answerTruncated: true,
      totalChars: fullAnswer.length,
      nextOffset: 23_999,
      worktreePath,
    });
    expect(firstPage.answer).toContain('agent_read');
    expect(firstPage.answer).toContain(`offset: 23999`);
    expect(firstPage.answer?.startsWith('A'.repeat(23_999))).toBe(true);
    expect(firstPage.answer).not.toContain('\ufffd');

    // Page 2 and Page 3 reconstruct the remainder losslessly without splitting surrogate pairs.
    await expect(h.service.agentRead(caller, { call, offset: firstPage.nextOffset, limit: 1 })).resolves.toMatchObject({
      offset: 23_999,
      chars: 2,
      answer: '😀',
      nextOffset: 24_001,
      hasMore: true,
    });
    const secondPage = await h.service.agentRead(caller, { call, offset: firstPage.nextOffset, limit: 24_000 });
    expect(secondPage).toMatchObject({
      call,
      runId: firstRun.id,
      totalChars: fullAnswer.length,
      offset: 23_999,
      chars: 24_000,
      hasMore: true,
      nextOffset: 47_999,
      worktreePath,
    });
    expect((secondPage.answer as string).startsWith('😀')).toBe(true);

    const thirdPage = await h.service.agentRead(caller, { call, offset: secondPage.nextOffset, limit: 24_000 });
    expect(thirdPage).toMatchObject({
      call,
      runId: firstRun.id,
      totalChars: fullAnswer.length,
      offset: 47_999,
      hasMore: false,
    });
    expect(thirdPage.nextOffset).toBeUndefined();
    const reassembled = `${'A'.repeat(23_999)}${secondPage.answer as string}${thirdPage.answer as string}`;
    expect(reassembled).toBe(fullAnswer);

    // Starting a follow-up turn does not block reading the earlier finished turn by runId, and background delivery also points to agent_read.
    h.store.updateSession(call, { state: 'idle' });
    await h.service.agentCall(caller, { call, prompt: 'follow up', wait: 0 });
    const secondRun = h.store.listRuns(call)[1]!;
    await expect(h.service.agentRead(caller, { call })).rejects.toMatchObject({ code: 'CALL_BUSY' });
    await expect(h.service.agentRead(caller, { call, runId: firstRun.id, offset: 47_999 })).resolves.toMatchObject({
      runId: firstRun.id,
      answer: tail,
      hasMore: false,
    });

    // Finish turn 2 in background with >24k answer and check delivered message hints at agent_read.
    const secondAnswer = 'D'.repeat(25_000);
    h.finish(secondRun, secondAnswer);
    await h.settle();
    const delivered = h.messages.find(item => item.commandId === `call-${secondRun.id}`);
    expect(delivered?.text).toContain('agent_read');
    expect(delivered?.text).toContain(secondRun.id);

    // Out-of-bounds offset, invalid arguments, and foreign/called-session isolation.
    await expect(h.service.agentRead(caller, { call, offset: 99_999 })).resolves.toMatchObject({ offset: 25_000, chars: 0, answer: '', hasMore: false });
    await expect(h.service.agentRead(caller, { call, offset: -1 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.service.agentRead(caller, { call, limit: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const stranger = h.caller([{ backendId: 'codex' }]);
    await expect(h.service.agentRead(stranger, { call })).rejects.toMatchObject({ code: 'CALL_NOT_FOUND' });
    const called = h.store.getSession(call);
    await expect(h.service.agentRead(called, { call })).rejects.toMatchObject({ code: 'TOOL_NOT_AVAILABLE' });
  });

  it('steers a running call via agent_call, handles sync/async steer_fallback, and reports precise CALL_BUSY reasons', async () => {
    const steers: Array<{ sessionId: string; body: string; commandId: string }> = [];
    let mode: 'steer' | 'sync_fallback' | 'unsupported' | 'waiting' | 'no_active_turn' | 'failed' = 'steer';
    const h = open = harness([], {
      onSteer(sessionId, body, commandId, store) {
        const owner = store.listRuns(sessionId).findLast(item => item.native?.intent !== 'steer' && item.state === 'running');
        if (!owner) return { status: 'unavailable', reason: 'no_active_turn' };
        if (mode === 'unsupported' || mode === 'waiting' || mode === 'no_active_turn') {
          steers.push({ sessionId, body, commandId });
          return { status: 'unavailable', reason: mode };
        }
        const nativeSessionId = store.getSession(sessionId).nativeSessionId ?? `native-${sessionId}`;
        if (!store.getSession(sessionId).nativeSessionId) store.updateSession(sessionId, { nativeSessionId });
        const run = store.acceptNativeRun(
          sessionId,
          commandId,
          text(body),
          { mode: 'default' },
          undefined,
          { target: { nativeSessionId, turnId: `turn-${owner.id}` }, ownerRunId: owner.id },
        );
        steers.push({ sessionId, body, commandId });
        if (mode === 'failed') {
          const failed = seedNativeRun(store, run.id, ['queued'], { delivery: 'failed', stage: 'steer_rejected' }, { state: 'failed', error: 'Steer rejected by CLI' })!;
          return { status: 'failed', run: failed };
        }
        if (mode === 'sync_fallback') {
          const queued = store.requeueSteer(run.id)!;
          return { status: 'queued', run: queued };
        }
        const sent = seedNativeRun(store, run.id, ['queued'], { delivery: 'observed', stage: 'executing', nativeMessageId: 'msg-steer-1' }, { state: 'running' })!;
        return { status: 'steered', run: sent };
      },
    });
    const caller = h.caller([{ backendId: 'codex' }]);
    const { call } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'update plugin code', wait: 0 });
    const first = h.store.listRuns(call)[0]!;
    h.start(first);

    // Mid-turn steer injects into the running turn without opening a second call turn.
    const steered = await h.service.agentCall(caller, { call, prompt: 'do not modify README.md', wait: 0 });
    expect(steered).toMatchObject({
      call,
      state: 'working',
      delivery: 'steered',
      received: true,
      note: expect.stringContaining('Guidance sent into the running turn'),
    });
    expect(steered.steerRunId).toBeTruthy();
    expect(steers[0]?.commandId).toMatch(/^call-follow-steer-/);
    expect(h.service.list(caller.id)[0]?.turns).toHaveLength(1);

    // Async steer_fallback (e.g. deferred hook steer missing turn end) is adopted as a tracked background turn and delivers its answer.
    const deferredRun = h.store.acceptNativeRun(
      call,
      `call-follow-steer-${crypto.randomUUID()}`,
      text('also revert README'),
      { mode: 'default' },
      undefined,
      { target: { nativeSessionId: h.store.getSession(call).nativeSessionId!, turnId: `turn-${first.id}` }, ownerRunId: first.id },
    );
    h.finish(first, 'First turn done.');
    h.store.requeueSteer(deferredRun.id);
    await vi.waitFor(() => expect(h.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ commandId: `call-${first.id}`, text: expect.stringContaining('First turn done.') }),
    ])));
    // Complete the caller's delivery run so the caller is idle again when the adopted fallback turn finishes.
    for (const run of h.store.listActiveRuns(caller.id)) seedRun(h.store, run.id, { state: 'completed' });
    expect(h.service.list(caller.id)[0]?.turns).toHaveLength(2);
    h.finish(deferredRun, 'Reverted README.');
    await vi.waitFor(() => expect(h.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ commandId: `call-${first.id}`, text: expect.stringContaining('First turn done.') }),
      expect.objectContaining({ commandId: `call-${deferredRun.id}`, text: expect.stringContaining('Reverted README.') }),
    ])));

    // Sync steer_fallback when the target turn finishes right before steer write registers the fallback run and waits on it.
    h.store.updateSession(call, { state: 'idle' });
    const { call: call2 } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'run checks', wait: 0 });
    const run2 = h.store.listRuns(call2)[0]!;
    h.start(run2);
    mode = 'sync_fallback';
    const fallback = await h.service.agentCall(caller, { call: call2, prompt: 'check lint too', wait: 0 });
    expect(fallback).toMatchObject({
      call: call2,
      state: 'working',
      delivery: 'queued',
      note: expect.stringContaining('queued as the next turn'),
    });
    expect(h.service.list(caller.id).find(item => item.id === call2)?.turns).toHaveLength(2);

    // Unavailable & failed steer paths return specific errors instead of generic busy text.
    const { call: call3 } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'investigate', wait: 0 });
    const run3 = h.store.listRuns(call3)[0]!;
    h.start(run3);
    mode = 'unsupported';
    await expect(h.service.agentCall(caller, { call: call3, prompt: 'nudge', wait: 0 })).rejects.toMatchObject({
      code: 'CALL_BUSY',
      message: expect.stringContaining('does not support steering'),
    });
    mode = 'no_active_turn';
    await expect(h.service.agentCall(caller, { call: call3, prompt: 'nudge', wait: 0 })).rejects.toMatchObject({
      code: 'CALL_BUSY',
      message: expect.stringContaining('still starting its turn'),
    });
    mode = 'waiting';
    await expect(h.service.agentCall(caller, { call: call3, prompt: 'nudge', wait: 0 })).rejects.toMatchObject({
      code: 'CALL_BUSY',
      message: expect.stringContaining('waiting for user input'),
    });
    mode = 'failed';
    await expect(h.service.agentCall(caller, { call: call3, prompt: 'nudge', wait: 0 })).rejects.toMatchObject({
      code: 'STEER_FAILED',
      message: 'Steer rejected by CLI',
    });
  });

  it('steers background results into a busy caller with compact steerAnswerChars cap, ForegroundLease exclusion, and idle fallback', async () => {
    const steeredDeliveries: Array<{ sessionId: string; body: string; commandId: string }> = [];
    let callerSteerMode: 'steer' | 'failed' | 'unsupported' = 'steer';
    const h = open = harness([], {
      onSteer(sessionId, body, commandId, store) {
        if (callerSteerMode === 'unsupported') {
          steeredDeliveries.push({ sessionId, body, commandId });
          return { status: 'unavailable', reason: 'unsupported' };
        }
        const nativeSessionId = store.getSession(sessionId).nativeSessionId ?? `native-${sessionId}`;
        if (!store.getSession(sessionId).nativeSessionId) store.updateSession(sessionId, { nativeSessionId });
        const owner = store.listRuns(sessionId).findLast(item => item.native?.intent !== 'steer');
        const run = store.acceptNativeRun(
          sessionId,
          commandId,
          text(body),
          { mode: 'default' },
          undefined,
          { target: { nativeSessionId, turnId: `turn-${owner?.id ?? 'active'}` }, ownerRunId: owner?.id },
        );
        steeredDeliveries.push({ sessionId, body, commandId });
        if (callerSteerMode === 'failed') {
          const failed = seedNativeRun(store, run.id, ['queued'], { delivery: 'failed', stage: 'steer_rejected' }, { state: 'failed', error: 'Cannot steer' })!;
          return { status: 'failed', run: failed };
        }
        const sent = seedNativeRun(store, run.id, ['queued'], { delivery: 'input_sent', stage: 'steer_confirmation' }, { state: 'queued' })!;
        return { status: 'steered', run: sent };
      },
    });
    const caller = h.caller([{ backendId: 'codex' }]);

    // 1. Busy steerable caller receives a compact (<=4000-char answer + agent_read pointer) steer delivery for a 15KB answer.
    const { call: bigCall } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'audit', wait: 0 });
    const bigRun = h.store.listRuns(bigCall)[0]!;
    h.store.updateSession(caller.id, { state: 'running' });
    const hugeAnswer = 'X'.repeat(15_000);
    h.finish(bigRun, hugeAnswer);
    await vi.waitFor(() => expect(steeredDeliveries).toHaveLength(1));
    expect(steeredDeliveries[0]!.commandId).toBe(`call-${bigRun.id}-steer`);
    expect(steeredDeliveries[0]!.body).toContain('agent_read');
    expect(steeredDeliveries[0]!.body).toContain('offset: 4000');
    expect(steeredDeliveries[0]!.body.length).toBeLessThan(4_500);
    // Calling agent_wait afterward reports it was already delivered and does not queue a second message.
    await expect(h.service.agentWait(caller, { call: bigCall, wait: 0 })).resolves.toMatchObject({
      state: 'completed',
      note: expect.stringContaining('already sent'),
    });

    // 2. ForegroundLease exclusion: an active agent_wait prevents background steer from also injecting the same result.
    const { call: fgCall } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'check', wait: 0 });
    const fgRun = h.store.listRuns(fgCall)[0]!;
    const waiting = h.service.agentWait(caller, { call: fgCall, wait: 5 });
    h.finish(fgRun, 'Taken in foreground.');
    await expect(waiting).resolves.toMatchObject({ state: 'completed', answer: 'Taken in foreground.' });
    await h.settle();
    expect(steeredDeliveries.filter(item => item.commandId.includes(fgRun.id))).toHaveLength(0);
    expect(h.messages.filter(item => item.commandId.includes(fgRun.id))).toHaveLength(0);

    // 3. Failed steer does not advance delivered_at and falls back to normal queued delivery (`call-<runId>`) once caller is idle.
    callerSteerMode = 'failed';
    const { call: fallbackCall } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'fallback test', wait: 0 });
    const fallbackRun = h.store.listRuns(fallbackCall)[0]!;
    h.finish(fallbackRun, 'Recovered on idle.');
    await vi.waitFor(() => expect(steeredDeliveries.some(item => item.commandId === `call-${fallbackRun.id}-steer`)).toBe(true));
    expect(h.messages.filter(item => item.commandId === `call-${fallbackRun.id}`)).toHaveLength(0);
    // Settle the caller's active turn (and its attached steer runs) as it becomes idle.
    for (const run of h.store.listActiveRuns(caller.id)) seedRun(h.store, run.id, { state: 'completed' });
    h.store.updateSession(caller.id, { state: 'idle' });
    await vi.waitFor(() => expect(h.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ commandId: `call-${fallbackRun.id}`, text: expect.stringContaining('Recovered on idle.') }),
    ])));

    // 4. Caller holding an `uncertain` delivery is never steered; result waits until cleared and idle.
    callerSteerMode = 'steer';
    const uncertainCallerRun = h.store.acceptNativeRun(caller.id, crypto.randomUUID(), text('stuck'), { mode: 'default' });
    seedNativeRun(h.store, uncertainCallerRun.id, ['queued'], { delivery: 'uncertain', stage: 'confirmation' }, { state: 'interrupted' });
    h.store.updateSession(caller.id, { state: 'running' });
    const { call: heldCall } = await h.service.agentCall(caller, { agent: 'codex', prompt: 'wait for clear', wait: 0 });
    const heldRun = h.store.listRuns(heldCall)[0]!;
    h.finish(heldRun, 'Delivered after release.');
    await h.settle();
    expect(steeredDeliveries.filter(item => item.commandId.includes(heldRun.id))).toHaveLength(0);
    seedNativeRun(h.store, uncertainCallerRun.id, ['uncertain'], { queueReleasedAt: new Date().toISOString() });
    for (const run of h.store.listActiveRuns(caller.id)) seedRun(h.store, run.id, { state: 'completed' });
    h.store.updateSession(caller.id, { state: 'idle' });
    await vi.waitFor(() => expect(h.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ commandId: `call-${heldRun.id}`, text: expect.stringContaining('Delivered after release.') }),
    ])));
  });
});
