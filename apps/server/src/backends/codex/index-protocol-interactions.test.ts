import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexAppServer, CodexBackendAdapter, type CodexSessionRuntime, CodexTurnMetering, DatabaseSync, Journal, JournalLaneWriter, type JsonRpcServerRequest, NO_SERVER_RESPONSE, type NativeBackendHost, type NativeControlMessage, type NativeInteractionResponse, type NativeStreamMessage, type RpcTurn, type Run, type RunMetrics, codexConfig, codexFlavor, join, mkdir, mkdtemp, nativeModelEffort, nativeModelFast, parseNativeModelSelection, pullLane, rm, rowsOf, tmpdir, traexFlavor, writeFile, prime, fakeProbe, FakeAppServer, makeHarness, makeBinding, waitFor } from '../../../../../tests/helpers/codex-backend-harness.js';
import { turnUsageOf } from './metering.js';
beforeEach(() => { vi.spyOn(codexConfig, 'probeAppServer').mockResolvedValue(fakeProbe); });
afterEach(() => { vi.restoreAllMocks(); });

describe('Codex native protocol controls', () => {
  it('does not resume the old binding when a changed terminal endpoint is unreachable', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const oldTransport = h.transport!;
    const binding = h.session.nativeRuntime!;
    h.setTerminalEndpoint('unix:///unreachable-terminal-owner.sock');
    const oldWriterCalls = oldTransport.requestParams.filter(request => ['thread/start', 'thread/resume', 'turn/start'].includes(request.method)).length;
    h.factoryErrors.push(Object.assign(new Error('terminal socket is gone'), { code: 'ECONNREFUSED' }));

    const opened = await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    expect(opened.status?.connection?.state).toBe('conflict');
    expect(h.session.nativeRuntime).toBe(binding);
    expect(h.transport?.remoteAddress).toBe(binding.address);
    expect(h.transport?.requestParams.filter(request => ['thread/start', 'thread/resume', 'turn/start'].includes(request.method))).toHaveLength(oldWriterCalls);
    await h.adapter.close(h.host);
  });

  it.each([codexFlavor, traexFlavor])('retries a transient $label endpoint lookup and reuses its proof when ensuring the TUI', async flavor => {
    const address = flavor.id === 'traex' ? 'ws://127.0.0.1:51688' : 'unix:///terminal-lookup-retry.sock';
    const h = makeHarness({ flavor, terminalEndpoint: address });
    h.session.nativeSessionId = 'native-thread';
    h.session.nativeRuntime = makeBinding(h, address);
    h.registerEndpoint(address);
    vi.mocked(codexConfig.probeAppServer).mockResolvedValue({ ...fakeProbe, unixSocket: true, remoteUnix: true, wsAuth: true, remoteWs: true });
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const factoryCalls = h.factoryCalls.length;
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 3_000);
    const lookup = vi.fn<NonNullable<NativeBackendHost['terminal']['inspectPane']>>().mockResolvedValueOnce(undefined).mockResolvedValue(h.paneFor(address));
    h.host.terminal.inspectPane = lookup;

    await h.send('cmd-lookup-retry');

    expect(lookup).toHaveBeenCalledTimes(2);
    expect(h.factoryCalls).toHaveLength(factoryCalls);
    expect(h.transport?.requestParams.filter(request => request.method === 'turn/start')).toHaveLength(1);
    expect(h.adapter.status(h.host, h.session).connection?.state).toBe('connected');
    await h.adapter.close(h.host);
  });

  it('blocks writes while a running terminal endpoint is unknown and recovers immediately when verified', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const current = h.transport!;
    const factoryCallCount = h.factoryCalls.length;
    const writerCallCount = current.requestParams.filter(request => ['thread/start', 'thread/resume', 'turn/start'].includes(request.method)).length;
    h.setTerminalEndpoint(undefined);

    await expect(h.send('cmd-terminal-unknown')).rejects.toMatchObject({ code: 'NATIVE_ENDPOINT_CONFLICT' });
    expect(h.factoryCalls).toHaveLength(factoryCallCount);
    expect(current.requestParams.filter(request => ['thread/start', 'thread/resume', 'turn/start'].includes(request.method))).toHaveLength(writerCallCount);
    // Not verified is not a different owner: writes wait, and the session reads as reconnecting.
    expect(h.adapter.status(h.host, h.session).connection?.state).toBe('reconnecting');

    h.setTerminalEndpoint(current.remoteAddress);
    await h.send('cmd-terminal-verified');
    expect(h.factoryCalls).toHaveLength(factoryCallCount);
    expect(current.requestParams.filter(request => request.method === 'turn/start')).toHaveLength(1);
    expect(h.adapter.status(h.host, h.session).connection?.state).toBe('connected');
    await h.adapter.close(h.host);
  });

  it.each([codexFlavor, traexFlavor])('waits for a $label terminal verification within the shared lookup deadline before writing', async flavor => {
    const h = makeHarness({ flavor });
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const current = h.transport!;
    const factoryCalls = h.factoryCalls.length;
    h.setTerminalEndpoint(current.remoteAddress);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const lookup = vi.fn<NonNullable<NativeBackendHost['terminal']['inspectPane']>>().mockImplementation(() =>
      new Promise(resolve => { setTimeout(() => resolve(h.paneFor(current.remoteAddress)), 4_750); }));
    h.host.terminal.inspectPane = lookup;
    const sending = h.send('cmd-slow-verification').catch(error => error);
    try {
      await vi.advanceTimersByTimeAsync(4_500);
      expect(current.requestParams.some(request => request.method === 'turn/start')).toBe(false);
      await vi.advanceTimersByTimeAsync(5_500);
      expect(await sending).toBeUndefined();
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(h.factoryCalls).toHaveLength(factoryCalls);
      expect(h.transport).toBe(current);
      expect(current.requestParams.filter(request => request.method === 'turn/start')).toHaveLength(1);
      expect(h.adapter.status(h.host, h.session).connection?.state).toBe('connected');
    } finally { vi.useRealTimers(); await h.adapter.close(h.host); }
  });

  it('rechecks an unverified read-only lookup when a send joins its in-flight runtime check', async () => {
    const h = makeHarness({ flavor: traexFlavor });
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const current = h.transport!;
    h.setTerminalEndpoint(current.remoteAddress);
    let release!: (processes: undefined) => void;
    let entered!: () => void;
    const checking = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<undefined>(resolve => { release = resolve; });
    const lookup = vi.fn<NonNullable<NativeBackendHost['terminal']['inspectPane']>>().mockImplementationOnce(() => { entered(); return pending; }).mockResolvedValue(h.paneFor(current.remoteAddress));
    h.host.terminal.inspectPane = lookup;
    const snapshot = prime(h);
    await checking;
    const send = h.send('cmd-joined-read');
    release(undefined);
    await Promise.all([snapshot, send]);

    expect(lookup).toHaveBeenCalledTimes(2);
    expect(current.requestParams.filter(request => request.method === 'turn/start')).toHaveLength(1);
    expect(h.transport).toBe(current);
    await h.adapter.close(h.host);
  });

  it('does not interrupt an old endpoint when joining a read that reused its cached verification', async () => {
    const address = 'ws://127.0.0.1:51688';
    const h = makeHarness({ flavor: traexFlavor, terminalEndpoint: address });
    h.session.nativeSessionId = 'native-thread';
    h.session.nativeRuntime = makeBinding(h, address);
    h.registerEndpoint(address);
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const current = h.transport!;
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 1_000);
    h.setTerminalEndpoint('ws://127.0.0.1:51689');

    const snapshot = prime(h);
    const interrupt = expect(h.adapter.interrupt(h.host, h.session, h.profile)).rejects.toMatchObject({ code: 'NATIVE_ENDPOINT_CONFLICT' });
    await Promise.all([snapshot, interrupt]);

    expect(current.requestParams.some(request => request.method === 'turn/interrupt')).toBe(false);
    expect(h.transport).toBe(current);
    await h.adapter.close(h.host);
  });

  it('serializes observer attachment and explicit open through the same resume gate', async () => {
    const h = makeHarness();
    h.session.nativeSessionId = 'native-thread';
    h.session.cursorSessionId = 'native-thread';
    const endpoint = 'unix:///observer-explicit-open-race.sock';
    const owner = h.registerEndpoint(endpoint);
    owner.setLoadedThreads(['native-thread']);
    h.session.nativeRuntime = makeBinding(h, endpoint);
    await prime(h);
    const gate = h.deferEndpointRequest(endpoint, 'thread/resume');

    const messages: NativeControlMessage[] = [];
    const unsubscribe = h.adapter.subscribe(h.host, h.session, h.profile, message => messages.push(message));
    await gate.entered;
    const explicitOpen = h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(owner.requestParams.filter(request => request.method === 'thread/resume')).toHaveLength(1);

    gate.release();
    const opened = await explicitOpen;
    expect(opened.status?.connection?.state).toBe('connected');
    expect(owner.requestParams.filter(request => request.method === 'thread/resume')).toHaveLength(1);
    expect(h.transport?.isOnline).toBe(true);
    expect(h.transport?.detached).toBe(false);
    expect(h.adapter.status(h.host, h.session).connection?.state).toBe('connected');
    unsubscribe();
    await h.adapter.close(h.host);
  });

  it('disposes its owned read-only server when closed before attachment', async () => {
    const h = makeHarness();
    h.session.nativeSessionId = 'native-thread';
    h.session.cursorSessionId = 'native-thread';

    await prime(h);
    const reader = h.transport!;
    expect(reader.requestParams.some(request => request.method === 'thread/resume' || request.method === 'thread/start')).toBe(false);
    await h.adapter.close(h.host);
    expect(reader.disposed).toBe(true);
    expect(reader.detached).toBe(false);
  });

  it('rejects a missing app-server executable without an unhandled child-process error', async () => {
    await expect(CodexAppServer.start({
      executable: '/riffet-test-missing-codex-executable', cwd: process.cwd(),
      onNotification: () => undefined,
      onServerRequest: async () => NO_SERVER_RESPONSE,
      onExit: () => undefined,
    })).rejects.toThrow('ENOENT');
  });

  it('preserves native model suffixes while peeling only the final workbench parameter block', () => {
    expect(parseNativeModelSelection('opus[1m]')).toEqual({ model: 'opus[1m]', params: {} });
    const mixed = parseNativeModelSelection('opus[1m][effort=high]');
    expect(mixed).toEqual({ model: 'opus[1m]', params: { effort: 'high' } });
    expect(nativeModelEffort(mixed)).toBe('high');
    expect(parseNativeModelSelection('gpt-6[reasoningEffort=high,fast=true]'))
      .toEqual({ model: 'gpt-6', params: { reasoningEffort: 'high', fast: 'true' } });
    // Fast is tri-state: absent means the catalog published no switch, so the tier must be inherited.
    expect(nativeModelFast(parseNativeModelSelection('gpt-6[reasoningEffort=high,fast=true]'))).toBe(true);
    expect(nativeModelFast(parseNativeModelSelection('gpt-6[fast=false]'))).toBe(false);
    expect(nativeModelFast(parseNativeModelSelection('gpt-6[reasoningEffort=high]'))).toBeUndefined();
  });

  it('answers a multi-question server request without confusing the web id with the native RPC id', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.transport!.queueServerRequest({
      id: 1,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'native-thread', turnId: 'turn-1', itemId: 'questions', isBlocking: true,
        questions: [
          { id: 'choice', header: 'Choice', question: 'Which options?', isOther: false, isSecret: false, multiSelect: true,
            options: [{ label: 'A', description: 'First' }, { label: 'B', description: 'Second' }] },
          { id: 'single', header: 'Single', question: 'Choose one or another answer', isOther: true, isSecret: false, multiSelect: false,
            options: [{ label: 'Yes' }, { label: 'No' }] },
          { id: 'name', header: 'Name', question: 'Anything else?', isOther: true, isSecret: false, multiSelect: false, options: null },
        ],
      },
    });
    await h.send('cmd-question');

    const first = await waitFor(() => h.adapter.interaction(h.host, h.session));
    expect(first?.requestId).toBe('1');
    expect(first?.questionIndex).toBe(1);
    expect(first?.multiple).toBe(true);
    const firstResponse: NativeInteractionResponse = {
      interactionId: first!.id, revision: first!.revision, requestId: 'web-request-1',
      action: 'answer', selectedIds: ['option:1', 'option:0'],
    };
    const invalidAnswers = [
      { selectedIds: ['option:9'] }, { selectedIds: ['option:0', 'option:0'] },
      { selectedIds: ['option:0'], otherText: 'Not permitted' }, { selectedIds: [] },
    ];
    for (const [index, invalid] of invalidAnswers.entries()) {
      const requestId = `invalid-multi-${index}`;
      await expect(h.adapter.respond(h.host, h.session, h.profile, { ...firstResponse, ...invalid, requestId }))
        .rejects.toMatchObject({ code: 'INVALID_NATIVE_INTERACTION' });
      expect(h.getReceipt(requestId)).toBeUndefined();
      expect(h.adapter.interaction(h.host, h.session)?.revision).toBe(first?.revision);
      expect(h.transport!.responses.has('1')).toBe(false);
    }
    const advanced = await h.adapter.respond(h.host, h.session, h.profile, firstResponse);
    expect(advanced.status).toBe('advanced');
    expect(first?.revision).toBe('1:0');
    expect(advanced.interaction?.revision).toBe('1:1');
    // RPC id 1 used to collide with its first advance, so a late old card under a fresh key
    // answered the second question. A retry key may replay its receipt, never advance twice.
    const stale = await h.adapter.respond(h.host, h.session, h.profile, { ...firstResponse, requestId: 'late-first-card' });
    expect(stale.status).toBe('uncertain');
    expect(h.adapter.interaction(h.host, h.session)?.revision).toBe('1:1');
    expect(h.transport!.responses.has('1')).toBe(false);
    expect(await h.adapter.respond(h.host, h.session, h.profile, firstResponse)).toEqual(advanced);
    await expect(h.adapter.respond(h.host, h.session, h.profile, { ...firstResponse, selectedIds: [] }))
      .rejects.toMatchObject({ code: 'NATIVE_INTERACTION_REQUEST_CONFLICT' });

    const second = advanced.interaction!;
    expect(second.questionIndex).toBe(2);
    for (const [index, invalid] of [
      { selectedIds: ['option:0', 'option:1'] }, { selectedIds: ['option:0'], otherText: 'Alternative' },
    ].entries()) {
      const requestId = `invalid-single-${index}`;
      await expect(h.adapter.respond(h.host, h.session, h.profile, {
        interactionId: second.id, revision: second.revision, requestId, action: 'answer', ...invalid,
      })).rejects.toMatchObject({ code: 'INVALID_NATIVE_INTERACTION' });
      expect(h.getReceipt(requestId)).toBeUndefined();
      expect(h.adapter.interaction(h.host, h.session)?.revision).toBe(second.revision);
    }
    const next = await h.adapter.respond(h.host, h.session, h.profile, {
      interactionId: second.id, revision: second.revision, requestId: 'web-single', action: 'answer', selectedIds: ['option:0'],
    });
    const last = next.interaction!;
    expect(next.status).toBe('advanced');
    expect(last.questionIndex).toBe(3);
    h.transport!.deferResolved();
    await h.adapter.respond(h.host, h.session, h.profile, {
      interactionId: last.id, revision: last.revision, requestId: 'web-request-2', action: 'answer', otherText: 'Free response',
    });
    const resolved = await waitFor(() => h.transport!.responses.get('1'));
    expect(resolved).toEqual({ answers: { choice: { answers: ['A', 'B'] }, single: { answers: ['Yes'] }, name: { answers: ['Free response'] } } });
    expect(h.transport!.legacyThreadReads).toBeGreaterThan(0);
    expect(h.adapter.interaction(h.host, h.session)?.revision).toBe(last.revision);
    await expect(h.adapter.respond(h.host, h.session, h.profile, {
      interactionId: last.id, revision: last.revision, requestId: 'invalid-question-after-candidate', action: 'answer', selectedIds: ['option:99'],
    })).rejects.toMatchObject({ code: 'INVALID_NATIVE_INTERACTION' });
    expect(h.getReceipt('invalid-question-after-candidate')).toBeUndefined();
    expect(h.transport!.responses.get('1')).toEqual(resolved);
    h.transport!.notifyResolved(1);
    expect((await h.adapter.respond(h.host, h.session, h.profile, {
      interactionId: last.id, revision: last.revision, requestId: 'web-request-2', action: 'answer', otherText: 'Free response',
    })).status).toBe('completed');
    await expect(h.adapter.respond(h.host, h.session, h.profile, {
      interactionId: last.id, revision: last.revision, requestId: 'web-request-2', action: 'answer', otherText: 'Changed answer',
    })).rejects.toMatchObject({ code: 'NATIVE_INTERACTION_REQUEST_CONFLICT' });
    await waitFor(() => h.adapter.interaction(h.host, h.session) === undefined ? true : undefined);
    const otherAdapter = new CodexBackendAdapter(async options => new FakeAppServer(options));
    expect(otherAdapter.status(h.host, h.session).phase).toBe('offline');
    await otherAdapter.close(h.host);
    expect(h.transport!.isOnline).toBe(true);
    await h.adapter.close(h.host);
    expect(h.transport!.isOnline).toBe(false);
  });

  it('shows async questions on the running turn and steers the answer in the envelope Codex reads', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.send('cmd-async');
    h.transport!.emitNativeNotification('item/completed', {
      threadId: 'native-thread', turnId: 'turn-1', startedAtMs: 3,
      item: {
        type: 'agentMessage', id: 'ask-item', text: 'Two quick checks.', delivery: 'async',
        questions: [{ title: 'Quota per day or week?', options: ['Per user', 'Per model'] }, { title: 'Timezone?', options: null }],
      },
    });

    const first = await waitFor(() => h.adapter.interaction(h.host, h.session));
    expect(first).toMatchObject({ message: 'Quota per day or week?', questionIndex: 1, questionCount: 2, allowOther: true });
    expect(first!.options.map(option => option.label)).toEqual(['Per user', 'Per model']);
    // Nothing blocks: the turn is still working while the card is up.
    expect(h.adapter.status(h.host, h.session)).toMatchObject({ phase: 'busy', activeTurnId: 'run-cmd-async', interaction: { id: first!.id } });

    const answer: NativeInteractionResponse = { interactionId: first!.id, revision: first!.revision, requestId: 'async-1', action: 'answer', selectedIds: ['option:1'] };
    const advanced = await h.adapter.respond(h.host, h.session, h.profile, answer);
    expect(h.transport!.lastParams('turn/steer')).toEqual({
      threadId: 'native-thread', expectedTurnId: 'turn-1',
      input: [{
        type: 'text', text_elements: [],
        text: '<send_user_message_question_reply>\n[{"answer":"Per model","question":"Quota per day or week?","questionItemId":"[\\"request_user_input_async\\",\\"ask-item\\",0]"}]\n</send_user_message_question_reply>',
      }],
    });
    expect(advanced).toMatchObject({ status: 'advanced', interaction: { message: 'Timezone?', questionIndex: 2 } });
    expect(await h.adapter.respond(h.host, h.session, h.profile, answer)).toEqual(advanced);
    expect(h.transport!.requestParams.filter(entry => entry.method === 'turn/steer')).toHaveLength(1);

    const second = advanced.interaction!;
    expect(await h.adapter.respond(h.host, h.session, h.profile, { interactionId: second.id, revision: second.revision, requestId: 'async-2', action: 'skip' }))
      .toEqual({ status: 'completed' });
    expect(h.adapter.interaction(h.host, h.session)).toBeUndefined();
    expect(h.transport!.requestParams.filter(entry => entry.method === 'turn/steer')).toHaveLength(1);
    await h.adapter.dispose(h.host, h.session.id);
  });

  // Ported from the v2 stream tests: the interaction and the status travel on the control path, the
  // transcript (the answered question, the failed turn) through `transcript()` into the journal.
  it('settles async questions answered elsewhere and drops them when their turn ends', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.send('cmd-async-elsewhere');
    const ask = (id: string, title: string) => h.transport!.emitNativeNotification('item/completed', {
      threadId: 'native-thread', turnId: 'turn-1', startedAtMs: 3,
      item: { type: 'agentMessage', id, text: '', delivery: 'async', questions: [{ title, options: ['Yes', 'No'] }] },
    });
    ask('first-ask', 'Keep the cache?');
    await waitFor(() => h.adapter.interaction(h.host, h.session)?.message === 'Keep the cache?' ? true : undefined);

    // Answered in the TUI: the reply settles the card without an answer from here.
    const reply = '<send_user_message_question_reply>\n[{"answer":"Yes","question":"Keep the cache?","questionItemId":"[\\"request_user_input_async\\",\\"first-ask\\",0]"}]\n</send_user_message_question_reply>';
    h.transport!.emitNativeNotification('item/completed', {
      threadId: 'native-thread', turnId: 'turn-1', startedAtMs: 4,
      item: { type: 'userMessage', id: 'tui-reply', content: [{ type: 'text', text: reply }] },
    });
    expect(h.adapter.interaction(h.host, h.session)).toBeUndefined();
    expect(h.transport!.requestParams.filter(entry => entry.method === 'turn/steer')).toHaveLength(0);

    ask('second-ask', 'Delete the logs?');
    await waitFor(() => h.adapter.interaction(h.host, h.session)?.message === 'Delete the logs?' ? true : undefined);
    h.transport!.finishTurn('turn-1', 'completed');
    expect(h.adapter.interaction(h.host, h.session)).toBeUndefined();
    expect(h.adapter.status(h.host, h.session).interaction).toBeUndefined();
    expect(h.adapter.status(h.host, h.session).activeTurnId).toBeUndefined();
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('rejects web secret answers and waits for turn/completed after cancellation without inventing an answer', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.transport!.queueServerRequest({
      id: 'ask-1', method: 'item/tool/requestUserInput',
      params: { threadId: 'native-thread', turnId: 'turn-1', itemId: 'question', isBlocking: true,
        questions: [{ id: 'q', header: 'Q', question: 'Token?', isOther: true, isSecret: true, multiSelect: false, options: null }] },
    });
    await h.send('cmd-cancel');
    const interaction = await waitFor(() => h.adapter.interaction(h.host, h.session));
    expect(interaction!.actions.map(action => action.id)).toEqual(['cancel']);
    expect(interaction!.allowOther).toBe(false);
    await expect(h.adapter.respond(h.host, h.session, h.profile, {
      interactionId: interaction!.id, revision: interaction!.revision, requestId: 'web-secret', action: 'answer', otherText: 'never-store-this-token',
    })).rejects.toMatchObject({ code: 'INVALID_NATIVE_INTERACTION' });
    expect(h.getReceipt('web-secret')).toBeUndefined();
    expect(h.transport!.responses.has('ask-1')).toBe(false);

    let finished = false;
    const cancel = h.adapter.respond(h.host, h.session, h.profile, {
      interactionId: interaction!.id, revision: interaction!.revision, requestId: 'web-cancel', action: 'cancel',
    }).then(result => { finished = true; return result; });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(finished).toBe(false);
    expect(h.transport!.requestParams.some(entry => entry.method === 'turn/interrupt')).toBe(true);
    expect(h.transport!.responses.has('ask-1')).toBe(false);

    h.transport!.finishTurn('turn-1');
    expect((await cancel).status).toBe('uncertain');
    expect(h.transport!.responses.has('ask-1')).toBe(false);
    await waitFor(() => h.adapter.interaction(h.host, h.session) === undefined ? true : undefined);
    expect(h.adapter.status(h.host, h.session).activeTurnId).toBeUndefined();
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('returns only published command decisions, including native amendment objects, without widening an empty list', async () => {
    const h = makeHarness({ flavor: traexFlavor });
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.send('native-decisions');
    const decisions = [
      { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['pnpm', 'test'] } },
      'cancel', 'accept',
      { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'registry.example', action: 'allow' } } },
      { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'blocked.example', action: 'deny' } } },
    ];
    for (const index of [0, 1, 3, 4]) {
      const nativeId = `native-decision-${index}`;
      h.transport!.resolveNativeRequest({ id: nativeId, method: 'item/commandExecution/requestApproval', params: {
        threadId: 'native-thread', turnId: 'turn-1', itemId: 'command', command: 'pnpm test --runInBand', availableDecisions: decisions,
      } });
      const interaction = await waitFor(() => h.adapter.interaction(h.host, h.session));
      expect(interaction!.actions.map(action => action.id)).toEqual(['decision:0', 'cancel', 'approve', 'decision:3', 'decision:4']);
      const response = { interactionId: interaction!.id, revision: interaction!.revision, requestId: `web-decision-${index}`,
        action: index === 1 ? 'cancel' : `decision:${index}` };
      if (index === 0) {
        // The persistent rule is the native prefix, not this invocation's full command.
        expect(interaction!.message).toContain('pnpm test --runInBand');
        expect(interaction!.actions[0]).toMatchObject({
          label: 'Allow and remember command prefix: pnpm test', shortLabel: 'Allow and remember',
          detail: 'Matching future commands will run without prompting.\n\nCommand prefix:\npnpm test',
        });
        expect(interaction!.actions[3]?.detail).toContain('registry.example');
        expect(interaction!.actions[4]?.detail).toContain('denied');
        for (const action of ['approveForSession', 'deny', 'decision:9']) {
          await expect(h.adapter.respond(h.host, h.session, h.profile, { ...response, requestId: `invalid-${action}`, action }))
            .rejects.toMatchObject({ code: 'INVALID_NATIVE_INTERACTION' });
          expect(h.getReceipt(`invalid-${action}`)).toBeUndefined();
          expect(h.transport!.responses.has(nativeId)).toBe(false);
        }
      }
      expect((await h.adapter.respond(h.host, h.session, h.profile, response)).status).toBe('completed');
      expect(h.transport!.responses.get(nativeId)).toEqual({ decision: decisions[index] });
    }
    h.transport!.resolveNativeRequest({ id: 'native-empty', method: 'item/commandExecution/requestApproval', params: {
      threadId: 'native-thread', turnId: 'turn-1', itemId: 'empty', availableDecisions: [],
    } });
    const empty = await waitFor(() => h.adapter.interaction(h.host, h.session));
    await expect(h.adapter.respond(h.host, h.session, h.profile, {
      interactionId: empty!.id, revision: empty!.revision, requestId: 'web-empty', action: 'approve',
    })).rejects.toMatchObject({ code: 'INVALID_NATIVE_INTERACTION' });
    expect(h.getReceipt('web-empty')).toBeUndefined();
    expect(h.transport!.responses.has('native-empty')).toBe(false);
    h.transport!.notifyResolved('native-empty');
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('requires a fresh one-time human command decision and rejects session or remembered grants', async () => {
    const h = makeHarness();
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      expect(h.factoryCalls[0]?.requiredHumanApproval).toBe(true);
      await h.send('human-command');
      const remembered = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['pnpm', 'publish'] } };
      for (const [index, availableDecisions] of [undefined, ['acceptForSession', remembered, 'accept', 'decline', 'cancel'], []].entries()) {
        const id = `human-${index}`;
        const pending = h.transport!.resolveNativeRequest({ id, method: 'item/commandExecution/requestApproval', params: {
          threadId: 'native-thread', turnId: 'turn-1', itemId: id, kind: 'humanCommand', command: 'pnpm publish', availableDecisions,
        } });
        const interaction = await waitFor(() => h.adapter.interaction(h.host, h.session));
        const response = { interactionId: interaction!.id, revision: interaction!.revision, requestId: `reply-${id}`, action: 'approve' };
        expect(interaction!.actions.map(action => action.id)).toEqual(index === 2 ? [] : ['approve', 'deny', 'cancel']);
        expect(h.transport!.responses.has(id)).toBe(false);
        for (const action of index === 2 ? ['approve'] : ['approveForSession', 'decision:1']) {
          await expect(h.adapter.respond(h.host, h.session, h.profile, { ...response, requestId: `invalid-${id}-${action}`, action }))
            .rejects.toMatchObject({ code: 'INVALID_NATIVE_INTERACTION' });
          expect(h.getReceipt(`invalid-${id}-${action}`)).toBeUndefined();
          expect(h.transport!.responses.has(id)).toBe(false);
        }
        if (index === 2) h.transport!.notifyResolved(id);
        else {
          expect((await h.adapter.respond(h.host, h.session, h.profile, response)).status).toBe('completed');
          expect(h.transport!.responses.get(id)).toEqual({ decision: 'accept' });
        }
        await pending;
      }
    } finally { await h.adapter.dispose(h.host, h.session.id); }
  });

  it('grants the requested permission scope with absent optional profiles omitted, never null or unrequested rights', async () => {
    const h = makeHarness({ flavor: traexFlavor });
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.send('grant-permissions');
    const fileSystem = { read: null, write: ['/approved-root'] };
    const cases = [
      { action: 'approveForSession', permissions: { network: null, fileSystem }, expected: { permissions: { fileSystem }, scope: 'session' } },
      { action: 'approve', permissions: { network: { enabled: true }, fileSystem: null }, expected: { permissions: { network: { enabled: true } }, scope: 'turn' } },
      { action: 'deny', permissions: { network: { enabled: true }, fileSystem }, expected: { permissions: {}, scope: 'turn' } },
    ];
    for (const [index, entry] of cases.entries()) {
      const nativeId = `grant-${index}`;
      h.transport!.resolveNativeRequest({ id: nativeId, method: 'item/permissions/requestApproval', params: {
        threadId: 'native-thread', turnId: 'turn-1', itemId: 'permissions', permissions: entry.permissions,
      } });
      const interaction = await waitFor(() => h.adapter.interaction(h.host, h.session));
      expect((await h.adapter.respond(h.host, h.session, h.profile, {
        interactionId: interaction!.id, revision: interaction!.revision, requestId: `web-grant-${index}`, action: entry.action,
      })).status).toBe('completed');
      expect(h.transport!.responses.get(nativeId)).toEqual(entry.expected);
    }
    await h.adapter.dispose(h.host, h.session.id);
  });

  it.each([codexFlavor, traexFlavor])('$label routes only associated child requests and resolves equal RPC ids in their exact thread', async flavor => {
    const h = makeHarness({ flavor });
    await h.send('child-owner');
    const transport = h.transport!;
    transport.setSubagentThread('known-child', { turns: [{ id: 'child-turn', status: 'inProgress', items: [] }] });
    transport.emitNativeNotification('item/started', { threadId: 'native-thread', turnId: 'turn-1', item: { type: 'collabAgentToolCall', id: 'spawn-child', tool: 'spawnAgent', receiverThreadIds: ['known-child'], agentsStates: { 'known-child': { status: 'running' } } } });
    transport.finishTurn('turn-1', 'completed');
    expect(h.adapter.status(h.host, h.session).phase).toBe('idle');
    const approval = (threadId: string): JsonRpcServerRequest => ({ id: 0, method: 'item/commandExecution/requestApproval', params: { threadId, turnId: threadId === 'native-thread' ? 'parent-wait' : 'child-turn', itemId: `${threadId}-approval`, command: 'sleep 1', availableDecisions: ['accept', 'cancel'] } });
    await expect(transport.resolveNativeRequest(approval('foreign-thread'))).rejects.toThrow('different');
    transport.emitNativeNotification('mode/changeRequested', { threadId: 'foreign-thread', turnId: 'foreign-turn', requestId: 'foreign-mode', targetMode: 'plan' });
    expect(h.adapter.interaction(h.host, h.session)).toBeUndefined();
    transport.deferResolved();
    const parentRequest = transport.resolveNativeRequest(approval('native-thread'));
    const parentCard = h.adapter.interaction(h.host, h.session)!;
    const childRequest = transport.resolveNativeRequest(approval('known-child'));
    const childCard = h.adapter.interaction(h.host, h.session)!;
    expect(childCard.request?.threadId).toBe('known-child');
    expect(childCard.requestId).not.toBe(parentCard.requestId);
    expect(h.adapter.status(h.host, h.session).phase).toBe('attention');
    const response = { interactionId: childCard.id, revision: childCard.revision, requestId: 'web-child-approval', action: 'approve' };
    const answering = h.adapter.respond(h.host, h.session, h.profile, response);
    await waitFor(() => transport.responses.get('0'));
    transport.notifyResolved(0, 'foreign-thread');
    expect(h.adapter.interaction(h.host, h.session)?.id).toBe(childCard.id);
    transport.notifyResolved(0, 'known-child');
    expect((await answering).status).toBe('completed');
    await childRequest;
    expect(h.adapter.interaction(h.host, h.session)?.id).toBe(parentCard.id);
    expect((await h.adapter.respond(h.host, h.session, h.profile, response)).status).toBe('completed');
    expect((await h.adapter.respond(h.host, h.session, h.profile, { interactionId: parentCard.id, revision: parentCard.revision, requestId: 'web-parent-approval', action: 'approve' })).status).toBe('completed');
    await parentRequest;
    transport.emitNativeNotification('turn/completed', { threadId: 'known-child', turn: { id: 'child-turn', status: 'completed' } });
    expect(h.adapter.status(h.host, h.session).phase).toBe('idle');
    expect(h.adapter.status(h.host, h.session).activeTurn).toBeUndefined();
    await h.adapter.close(h.host);
  });

  it('bounds owned-child empty-rollout initialization and reads committed history after live-owner unload without hiding other failures', async () => {
    const h = makeHarness({ flavor: traexFlavor });
    await h.send('history-child-owner');
    const runtime = await (h.adapter as unknown as { ensureRuntime(...args: unknown[]): Promise<CodexSessionRuntime> }).ensureRuntime(h.host, h.session, h.project, h.profile);
    const transport = h.transport!;
    transport.setTurnsListAvailable(true);
    transport.setTurns([{ id: 'turn-1', status: 'inProgress', items: [] }]);
    await prime(h);
    const committed = { id: 'child-turn', status: 'completed', items: [{ type: 'agentMessage', id: 'child-answer', text: 'COMMITTED_CHILD' }] };
    transport.setSubagentThread('history-child', { turns: [committed] });
    let failure: 'empty' | 'metadata-empty' | 'flush' | 'other' | undefined = 'empty';
    let failedThread = 'history-child';
    let legacyBroken = false;
    let legacyEmpty = false;
    let flushFailures = 0;
    let requestedPages: unknown[] = [];
    let legacyReads = 0;
    const original = transport.request.bind(transport);
    vi.spyOn(transport, 'request').mockImplementation(async (method, input) => {
      const args = input as { threadId?: string; includeTurns?: boolean };
      if (method === 'thread/turns/list' && args?.threadId === failedThread && failure) {
        requestedPages.push(input);
        if (failure === 'flush' && flushFailures-- <= 0) return original(method, input);
        if (failure === 'empty') throw new Error(`failed to read thread: thread-store internal error: rollout at /tmp/rollout-${failedThread}.jsonl is empty`);
        if (failure === 'metadata-empty') throw new Error(`failed to load thread history for thread ${failedThread}: thread-store internal error: failed to read session metadata /tmp/rollout-${failedThread}.jsonl: rollout at /tmp/rollout-${failedThread}.jsonl is empty`);
        if (failure === 'flush') throw new Error(`failed to flush live thread history before paginated read: thread ${failedThread} not found`);
        throw new Error('Corrupt child history');
      }
      if (method === 'thread/read' && args?.threadId === 'history-child' && args.includeTurns) {
        legacyReads += 1;
        if (legacyBroken) throw new Error('Persisted child history is missing');
        if (legacyEmpty) return { thread: { id: 'history-child', turns: [] } };
      }
      return original(method, input);
    });
    transport.emitNativeNotification('item/started', { threadId: 'native-thread', turnId: 'turn-1', item: { type: 'collabAgentToolCall', id: 'spawn-history-child', tool: 'spawnAgent', receiverThreadIds: ['history-child'], agentsStates: { 'history-child': { status: 'running' } } } });
    await new Promise(resolve => setTimeout(resolve, 0));
    const request = { threadId: 'history-child', limit: 3, sortDirection: 'desc' as const };
    expect(await runtime.turnsPage(request)).toBeUndefined();
    failure = 'metadata-empty';
    expect(await runtime.turnsPage(request)).toBeUndefined();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001);
    await expect(runtime.turnsPage(request)).rejects.toThrow('is empty');
    now.mockRestore();
    failedThread = 'native-thread';
    await expect(runtime.turnsPage({ ...request, threadId: failedThread })).rejects.toThrow('is empty');
    failedThread = 'foreign-thread';
    await expect(runtime.turnsPage({ ...request, threadId: failedThread })).rejects.toThrow('is empty');
    failedThread = 'history-child';
    failure = 'flush';
    const resetFlush = (failures = 2) => { flushFailures = failures; requestedPages = []; legacyReads = 0; };
    resetFlush(1);
    expect((await runtime.turnsPage({ ...request, cursor: 'native-cursor' }))?.data).toEqual([committed]);
    expect(requestedPages).toHaveLength(2);
    expect(requestedPages[1]).toEqual(requestedPages[0]);
    expect(legacyReads).toBe(0);
    // The complete-read path has exactly the same retry contract, not an earlier legacy shortcut.
    const readAll = () => (runtime as unknown as { history: { readAllTurns(threadId: string): Promise<{ turns: RpcTurn[] } | undefined> } }).history.readAllTurns('history-child');
    resetFlush(1);
    expect((await readAll())?.turns).toEqual([committed]);
    expect(requestedPages).toHaveLength(2);
    expect(requestedPages[1]).toEqual(requestedPages[0]);
    expect(legacyReads).toBe(0);
    resetFlush();
    expect((await runtime.turnsPage(request))?.data).toEqual([committed]);
    expect(legacyReads).toBe(1);
    resetFlush();
    expect((await readAll())?.turns).toEqual([committed]);
    legacyEmpty = true;
    resetFlush();
    await expect(runtime.turnsPage(request)).rejects.toThrow('failed to flush live thread history');
    resetFlush();
    await expect(readAll()).rejects.toThrow('failed to flush live thread history');
    resetFlush();
    await expect(runtime.turnsPage({ ...request, cursor: 'native-cursor' })).rejects.toThrow('failed to flush live thread history');
    expect(requestedPages[1]).toEqual(requestedPages[0]);
    expect(legacyReads).toBe(0);
    legacyEmpty = false;
    // Undefined/pending legacy results also cannot turn this exact flush error into success.
    for (const unavailable of [undefined, 'pending'] as const) {
      const legacy = vi.spyOn((runtime as unknown as { history: { readLegacyTurns(threadId: string): Promise<RpcTurn[] | 'pending' | undefined> } }).history, 'readLegacyTurns').mockResolvedValue(unavailable);
      resetFlush();
      await expect(runtime.turnsPage(request)).rejects.toThrow('failed to flush live thread history');
      resetFlush();
      await expect(readAll()).rejects.toThrow('failed to flush live thread history');
      legacy.mockRestore();
    }
    legacyBroken = true;
    resetFlush();
    await expect(runtime.turnsPage(request)).rejects.toThrow('Persisted child history is missing');
    legacyBroken = false;
    failure = 'other';
    await expect(runtime.turnsPage(request)).rejects.toThrow('Corrupt child history');
    failure = undefined;
    expect((await runtime.turnsPage(request))?.data).toEqual([committed]);
    transport.finishTurn('turn-1', 'completed');
    await h.adapter.close(h.host);
  });

  it('cancels the exact child turn and keeps child mode approval separate from the parent mode', async () => {
    const h = makeHarness({ flavor: traexFlavor });
    h.session.mode = 'plan';
    await h.send('child-mode-owner', 'GPT-5.5', 'on-request', 'Plan', 'plan');
    const transport = h.transport!;
    transport.setSubagentThread('known-child', { turns: [{ id: 'turn-1', status: 'inProgress', items: [] }] });
    transport.emitNativeNotification('item/started', { threadId: 'native-thread', turnId: 'turn-1', item: { type: 'collabAgentToolCall', id: 'spawn-child', tool: 'spawnAgent', receiverThreadIds: ['known-child'], agentsStates: { 'known-child': { status: 'running' } } } });
    transport.emitNativeNotification('turn/started', { threadId: 'known-child', turn: { id: 'turn-1' } });
    transport.deferResolved();
    const question = transport.resolveNativeRequest({ id: 'child-question', method: 'item/tool/requestUserInput', params: { threadId: 'known-child', turnId: 'turn-1', questions: [{ id: 'secret', isSecret: true, question: 'Secret?', options: null }] } });
    const card = h.adapter.interaction(h.host, h.session)!;
    let cancelled = false;
    const cancelling = h.adapter.respond(h.host, h.session, h.profile, { interactionId: card.id, revision: card.revision, requestId: 'web-child-cancel', action: 'cancel' }).then(result => { cancelled = true; return result; });
    await waitFor(() => transport.lastParams('turn/interrupt'));
    expect(transport.lastParams('turn/interrupt')).toEqual({ threadId: 'known-child', turnId: 'turn-1' });
    transport.finishTurn('turn-1', 'completed'); // The equal parent's id cannot complete the child waiter.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(cancelled).toBe(false);
    expect(h.adapter.interaction(h.host, h.session)?.id).toBe(card.id);
    transport.emitNativeNotification('turn/completed', { threadId: 'known-child', turn: { id: 'turn-1', status: 'interrupted' } });
    expect((await cancelling).status).toBe('uncertain');
    await question;
    const mode = (threadId: string) => ({ threadId, turnId: 'mode-turn', requestId: 'same-mode-id', targetMode: 'default' });
    transport.emitNativeNotification('mode/changeRequested', mode('native-thread'));
    const parentMode = h.adapter.interaction(h.host, h.session)!;
    transport.emitNativeNotification('mode/changeRequested', mode('known-child'));
    const childMode = h.adapter.interaction(h.host, h.session)!;
    expect(childMode.requestId).not.toBe(parentMode.requestId);
    const gate = h.deferEndpointRequest(transport.remoteAddress, 'mode/change/respond');
    const answering = h.adapter.respond(h.host, h.session, h.profile, { interactionId: childMode.id, revision: childMode.revision, requestId: 'web-child-mode', action: 'approve' });
    await gate.entered;
    expect(transport.lastParams('mode/change/respond')).toEqual({ threadId: 'known-child', requestId: 'same-mode-id', decision: 'approved' });
    transport.emitNativeNotification('thread/settings/updated', { threadId: 'known-child', threadSettings: { model: 'child-model', collaborationMode: { mode: 'default' } } });
    transport.emitNativeNotification('mode/changeResolved', { ...mode('known-child'), decision: 'approved' });
    gate.release();
    expect((await answering).status).toBe('completed');
    expect(h.session.mode).toBe('plan');
    expect(h.adapter.interaction(h.host, h.session)?.id).toBe(parentMode.id);
    transport.emitNativeNotification('mode/changeResolved', { ...mode('native-thread'), decision: 'rejected' });
    expect(h.session.mode).toBe('plan');
    expect(h.adapter.interaction(h.host, h.session)).toBeUndefined();
    await h.adapter.close(h.host);
  });

  it('validates MCP form candidates before receipts or RPC replies, preserving enums and decline/cancel', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.send('mcp-form');
    const schema = { type: 'object', required: ['color', 'targets'], properties: {
      color: { type: 'string', oneOf: [{ const: 'red', title: 'Red' }, { const: 'blue', title: 'Blue' }] },
      targets: { type: 'array', minItems: 1, items: { type: 'string', enum: ['staging', 'production'] } },
    } };
    h.transport!.resolveNativeRequest({ id: 'mcp-valid', method: 'mcpServer/elicitation/request', params: { threadId: 'native-thread', turnId: 'turn-1', mode: 'form', requestedSchema: schema } });
    const card = await waitFor(() => h.adapter.interaction(h.host, h.session));
    const answer = { interactionId: card!.id, revision: card!.revision, requestId: 'web-mcp-valid', action: 'answer' };
    for (const [index, invalid] of [{}, { selectedIds: ['unknown:0'] }, { otherText: '{' }, { otherText: '{"color":"green","targets":["staging"]}' }].entries()) {
      const requestId = `invalid-mcp-${index}`;
      await expect(h.adapter.respond(h.host, h.session, h.profile, { ...answer, ...invalid, requestId })).rejects.toMatchObject({ code: 'INVALID_NATIVE_INTERACTION' });
      expect(h.getReceipt(requestId)).toBeUndefined();
      expect(h.transport!.responses.has('mcp-valid')).toBe(false);
    }
    const valid = { ...answer, selectedIds: ['color:0', 'targets:0', 'targets:1'] };
    h.transport!.deferResolved();
    const answering = h.adapter.respond(h.host, h.session, h.profile, valid);
    await waitFor(() => h.transport!.responses.get('mcp-valid'));
    await expect(h.adapter.respond(h.host, h.session, h.profile, { ...answer, requestId: 'invalid-mcp-after-candidate', selectedIds: ['color:99'] })).rejects.toMatchObject({ code: 'INVALID_NATIVE_INTERACTION' });
    expect(h.getReceipt('invalid-mcp-after-candidate')).toBeUndefined();
    expect((await h.adapter.respond(h.host, h.session, h.profile, { ...valid, requestId: 'valid-mcp-new-key' })).status).toBe('uncertain');
    h.transport!.notifyResolved('mcp-valid');
    expect((await answering).status).toBe('completed');
    expect(h.transport!.responses.get('mcp-valid')).toEqual({ action: 'accept', content: { color: 'red', targets: ['staging', 'production'] }, _meta: null });
    expect((await h.adapter.respond(h.host, h.session, h.profile, valid)).status).toBe('completed');
    for (const action of ['decline', 'cancel']) {
      const id = `mcp-${action}`;
      h.transport!.resolveNativeRequest({ id, method: 'mcpServer/elicitation/request', params: { threadId: 'native-thread', turnId: 'turn-1', mode: 'form', requestedSchema: { type: 'object', properties: { nested: { type: 'object' } } } } });
      const unsupported = await waitFor(() => h.adapter.interaction(h.host, h.session));
      expect(unsupported!.actions.some(entry => entry.id === 'answer')).toBe(false);
      expect((await h.adapter.respond(h.host, h.session, h.profile, { interactionId: unsupported!.id, revision: unsupported!.revision, requestId: `web-${id}`, action })).status).toBe('completed');
      expect(h.transport!.responses.get(id)).toEqual({ action, content: null, _meta: null });
    }
    await h.adapter.close(h.host);
  });

  it('maps approval choices to the Codex response vocabulary and journals a failed turn with its reason redacted', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.transport!.queueServerRequest({
      id: 'approval-1', method: 'item/commandExecution/requestApproval',
      params: { threadId: 'native-thread', turnId: 'turn-1', itemId: 'command', command: 'git status', cwd: '/tmp/codex-protocol-smoke', kind: 'command' },
    });
    await h.send('cmd-approval');
    const interaction = await waitFor(() => h.adapter.interaction(h.host, h.session));
    expect(h.adapter.status(h.host, h.session)).toMatchObject({ phase: 'attention', activeTurn: { nativeSessionId: 'native-thread', turnId: 'turn-1' } });
    h.transport!.emitNativeNotification('error', {
      threadId: 'native-thread', turnId: 'turn-1', willRetry: true, error: { message: 'Provider retry during approval' },
    });
    // A TUI scan that cannot verify its endpoint blocks new writes, never the reply to a request this
    // socket holds; the answer reports completed once the provider says the request is resolved.
    h.setTerminalEndpoint(undefined);
    const answered = await h.adapter.respond(h.host, h.session, h.profile, {
      interactionId: interaction!.id, revision: interaction!.revision, requestId: 'web-approval', action: 'approveForSession',
    });
    expect(answered.status).toBe('completed');
    expect(h.adapter.status(h.host, h.session).turnProgress).toBeUndefined();
    h.setTerminalEndpoint(h.transport!.remoteAddress);
    const response = await waitFor(() => h.transport!.responses.get('approval-1'));
    expect(response).toEqual({ decision: 'acceptForSession' });
    await waitFor(() => h.adapter.interaction(h.host, h.session) === undefined ? true : undefined);

    const secret = `The selected model is unavailable: sk-codex-test-secret-123456789 Bearer very-secret-bearer-token-987 http://127.0.0.1:12345/${'a'.repeat(64)}/api/ide/v2/llm_raw_chat`;
    const failedTurn = {
      id: 'turn-1', status: 'failed', startedAt: 1, completedAt: 2, error: { message: secret },
      items: [{ type: 'userMessage', id: 'native-user-1', clientId: 'cmd-approval', content: [{ type: 'text', text: 'Inspect this project' }] }],
    };
    h.transport!.setThreadStatus('systemError');
    h.transport!.setTurns([failedTurn]);
    h.transport!.setTurnsListAvailable(true);
    h.transport!.finishTurn('turn-1', 'failed', { items: failedTurn.items, error: failedTurn.error });
    const status = h.adapter.status(h.host, h.session);
    expect(status.phase).toBe('idle');
    // Failed turns belong to durable turn metadata, not the current session notice.
    expect(status.notice).toBeUndefined();
    expect(status.noticeLevel).toBeUndefined();
    expect(JSON.stringify(status)).not.toContain('sk-codex-test-secret-123456789');

    // What the dispatcher settles the Run from: the turn's end mark in the journal, after the message.
    // (A journal of its own: without the service's ingest this harness's runtime still logs for itself.)
    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = JournalLaneWriter.open(journal, h.session.id);
    const source = h.adapter.transcript(h.host, h.session, h.profile);
    for (let pulls = 0; !(await pullLane(source, writer, new AbortController().signal)).caughtUp; pulls += 1) expect(pulls).toBeLessThan(20);
    const rows = rowsOf(journal, h.session.id);
    const message = rows.findIndex(row => row.kind === 'user_message_chunk' && row.turnId === 'turn-1');
    const ended = rows.findIndex(row => row.kind === 'meta.turn_ended' && row.turnId === 'turn-1');
    expect(message).toBeGreaterThanOrEqual(0);
    expect(ended).toBeGreaterThan(message);
    const error = (rows[ended]!.payload as { status: string; error?: string });
    expect(error.status).toBe('failed');
    expect(error.error).toContain('selected model is unavailable');
    for (const leaked of ['sk-codex-test-secret-123456789', 'very-secret-bearer-token-987', 'a'.repeat(64)]) expect(JSON.stringify(rows)).not.toContain(leaked);
    await h.adapter.dispose(h.host, h.session.id);
  });

  describe('context window', () => {
    async function listening(h: ReturnType<typeof makeHarness>) {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const messages: NativeControlMessage[] = [];
      const unsubscribe = h.adapter.subscribe(h.host, h.session, h.profile, message => messages.push(message));
      await waitFor(() => messages.some(message => message.type === 'status') ? true : undefined);
      const contexts = () => messages.flatMap(message => message.type === 'context' && message.context ? [message.context] : []);
      return { contexts, unsubscribe };
    }

    it('reports the context window the provider states, in the meter shape', async () => {
      const h = makeHarness();
      const { contexts, unsubscribe } = await listening(h);
      // `ThreadTokenUsage` is `{ total, last, modelContextWindow }`; `last.totalTokens` is the last
      // request's whole prompt plus its output, which is what the next request carries.
      h.transport!.emitNativeNotification('thread/tokenUsage/updated', {
        threadId: 'native-thread', turnId: 'turn-1',
        tokenUsage: {
          last: { cachedInputTokens: 27_648, inputTokens: 29_503, outputTokens: 2_166, totalTokens: 31_669 },
          total: { totalTokens: 99_640 },
          modelContextWindow: 486_400,
        },
      });
      expect(await waitFor(() => contexts()[0])).toEqual({
        used: 31_669,
        size: 486_400,
        breakdown: [
          { id: 'cached_input', label: '缓存输入', tokens: 27_648 },
          { id: 'input', label: '未缓存输入', tokens: 1_855 },
          { id: 'output', label: '输出', tokens: 2_166 },
        ],
      });
      unsubscribe();
      await h.adapter.dispose(h.host, h.session.id);
    });

    it('takes the window from the thread rollout when the provider states none', async () => {
      // A provider profile whose catalog does not say how wide the model's window is leaves
      // `modelContextWindow` null, and a resumed thread reports no usage at all until its next turn.
      // The rollout has the number Codex itself wrote, so the meter is drawn from it.
      const threadId = '01a11b9b-9b5d-7303-8091-b6e4d2afea96';
      const codexHome = await mkdtemp(join(tmpdir(), 'riffet-codex-'));
      try {
        const day = join(codexHome, 'sessions', '2026', '10', '09');
        await mkdir(day, { recursive: true });
        await writeFile(join(day, `rollout-2026-10-09T00-00-00-${threadId}.jsonl`), `${JSON.stringify({
          timestamp: new Date().toISOString(),
          type: 'event_msg',
          payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 29_503, output_tokens: 2_166, total_tokens: 31_669 }, model_context_window: 486_400 } },
        })}\n`);
        const h = makeHarness({ threadId, configDir: codexHome });
        const { contexts, unsubscribe } = await listening(h);
        h.transport!.emitNativeNotification('thread/tokenUsage/updated', {
          threadId, turnId: 'turn-1',
          tokenUsage: { last: { totalTokens: 33_000 }, total: { totalTokens: 120_000 } },
        });
        // The live frame's occupancy, the rollout's window: neither is dropped for the other.
        expect(await waitFor(() => contexts().find(context => context.size === 486_400 && context.used === 33_000)))
          .toEqual({ used: 33_000, size: 486_400, breakdown: [] });
        unsubscribe();
        await h.adapter.dispose(h.host, h.session.id);
      } finally { await rm(codexHome, { recursive: true, force: true }); }
    });

    it('records cache writes and fills the meter breakdown from thread/contextUsage', async () => {
      const h = makeHarness({ flavor: traexFlavor });
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      h.transport!.setContextUsage({ source: 'traeChatGateway', calibrated: false, categories: [{ kind: 'systemPrompt', tokens: 5_000 }, { kind: 'userMessages', tokens: 200 }, { kind: 'otherMessages', tokens: 0 }] });
      const { contexts, unsubscribe } = await listening(h);
      await h.send('cmd-usage', 'GPT-5.5');
      h.transport!.emitNativeNotification('thread/tokenUsage/updated', {
        threadId: 'native-thread', turnId: 'turn-1',
        tokenUsage: { last: { inputTokens: 1_200, cachedInputTokens: 200, cacheCreationInputTokens: 300, outputTokens: 40, totalTokens: 1_240 }, modelContextWindow: 272_000 },
      });
      h.transport!.finishTurn('turn-1', 'completed');
      const recorded = await waitFor(() => h.usage[0]);
      expect(recorded.usage).toMatchObject({ inputTokens: 1_000, cacheReadTokens: 200, cacheWriteTokens: 300 });
      expect(await waitFor(() => contexts().find(context => context.breakdown?.length))).toEqual({ used: 1_240, size: 272_000, breakdown: [
        { id: 'systemPrompt', label: 'System prompt', tokens: 5_000 },
        { id: 'userMessages', label: 'Your messages', tokens: 200 },
      ] });
      // When a later turn's occupancy moves, the previous turn's settled `contextUsage` breakdown
      // must not be overlaid on the new turn's reading.
      h.transport!.emitNativeNotification('thread/tokenUsage/updated', {
        threadId: 'native-thread', turnId: 'turn-2',
        tokenUsage: { last: { inputTokens: 8_000, cachedInputTokens: 6_000, outputTokens: 200, totalTokens: 8_200 }, modelContextWindow: 272_000 },
      });
      expect(await waitFor(() => contexts().find(context => context.used === 8_200))).toEqual({
        used: 8_200, size: 272_000,
        breakdown: [
          { id: 'cached_input', label: '缓存输入', tokens: 6_000 },
          { id: 'input', label: '未缓存输入', tokens: 2_000 },
          { id: 'output', label: '输出', tokens: 200 },
        ],
      });
      unsubscribe();
      await h.adapter.dispose(h.host, h.session.id);
    });
  });

  it('records settled Codex usage with cache subtracted from input, and not before the turn ends', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.send('cmd-usage');
    h.transport!.emitNativeNotification('thread/tokenUsage/updated', {
      threadId: 'native-thread', turnId: 'turn-1',
      tokenUsage: {
        last: { cachedInputTokens: 200, inputTokens: 1_200, outputTokens: 40, reasoningOutputTokens: 7, totalTokens: 1_240 },
      },
    });
    expect(h.usage).toEqual([]);
    h.transport!.finishTurn('turn-1', 'completed');
    const recorded = await waitFor(() => h.usage[0]);
    expect(recorded.sessionId).toBe(h.session.id);
    expect(recorded.runId).toBe('run-cmd-usage');
    expect(recorded.usage).toMatchObject({
      stepId: 'turn:turn-1',
      model: 'gpt-5-codex',
      inputTokens: 1_000,
      cacheReadTokens: 200,
      outputTokens: 40,
      reasoningTokens: 7,
      tokenSource: 'provider',
    });
    expect(recorded.usage.cacheWriteTokens).toBeUndefined();
    expect(recorded.usage.startedAt).toBeTypeOf('number');
    expect(recorded.usage.endedAt).toBeTypeOf('number');
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('does not meter the usage `thread/resume` repeats for a turn that already ended', () => {
    // A fresh runtime knows the old turn's run (restored from the store) but has no meter for it.
    const saved: RunMetrics[] = [];
    const emitted: NativeStreamMessage[] = [];
    const metering = new CodexTurnMetering({
      sessionId: 'session',
      host: { saveRunMetrics: (_id, metrics) => { saved.push(metrics); }, findRunIdByNativeMessage: () => undefined, stats: { recordUsage: () => undefined, observeEvents: () => undefined } },
      turnRun: () => ({ runId: 'run-old', createdAt: new Date(Date.now() - 86_400_000).toISOString() }),
      userMessageId: () => undefined,
      model: () => undefined,
      emit: message => { emitted.push(message); },
    });
    metering.noteTurnUsage('turn-old', { inputTokens: 1_200, outputTokens: 1_538, reasoningOutputTokens: 478 });
    expect(saved).toEqual([]);
    expect(emitted).toEqual([]);
  });

  it('ignores stale thread totals echoed under a new turnId after turn/started', () => {
    const baselines = new Map<string, Record<string, number>>();
    const lastTotal: Record<string, number> = {};
    const first = turnUsageOf(baselines, 'turn-1', {
      total: { inputTokens: 100, outputTokens: 100, reasoningOutputTokens: 0, totalTokens: 200 },
      last: { inputTokens: 100, outputTokens: 100, reasoningOutputTokens: 0, totalTokens: 200 },
    }, lastTotal);
    expect(first).toMatchObject({ outputTokens: 100, reasoningOutputTokens: 0 });
    // TRAE CLI echoes turn-1's totals under turn-2 before turn-2's first model request completes.
    const echoed = turnUsageOf(baselines, 'turn-2', {
      total: { inputTokens: 100, outputTokens: 100, reasoningOutputTokens: 0, totalTokens: 200 },
      last: { inputTokens: 100, outputTokens: 100, reasoningOutputTokens: 0, totalTokens: 200 },
    }, lastTotal);
    expect(echoed).toBeUndefined();
    const second = turnUsageOf(baselines, 'turn-2', {
      total: { inputTokens: 200, outputTokens: 220, reasoningOutputTokens: 60, totalTokens: 420 },
      last: { inputTokens: 100, outputTokens: 120, reasoningOutputTokens: 60, totalTokens: 220 },
    }, lastTotal);
    expect(second).toMatchObject({ inputTokens: 100, outputTokens: 120, reasoningOutputTokens: 60, totalTokens: 220 });
    const echoedThird = turnUsageOf(baselines, 'turn-3', {
      total: { inputTokens: 200, outputTokens: 220, reasoningOutputTokens: 60, totalTokens: 420 },
      last: { inputTokens: 100, outputTokens: 120, reasoningOutputTokens: 60, totalTokens: 220 },
    }, lastTotal);
    expect(echoedThird).toBeUndefined();
    const third = turnUsageOf(baselines, 'turn-3', {
      total: { inputTokens: 300, outputTokens: 270, reasoningOutputTokens: 60, totalTokens: 570 },
      last: { inputTokens: 100, outputTokens: 50, reasoningOutputTokens: 0, totalTokens: 150 },
    }, lastTotal);
    expect(third).toMatchObject({ inputTokens: 100, outputTokens: 50, reasoningOutputTokens: 0, totalTokens: 150 });
  });

});

