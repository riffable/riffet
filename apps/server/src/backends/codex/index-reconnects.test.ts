import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JournalLaneWriter, pullLane } from '../../journal/ingest.js';
import { rowsOf } from '../../journal/ingest-contract.js';
import { activityOfEvent } from '../../journal/activity.js';
import type { Project, Session } from '../../../../../packages/contracts/src/index.js';
import type { NativeBackendHost, NativeBackendProfileConfig, NativeControlMessage } from '../types.js';
import type { CodexSessionRuntime } from './runtime.js';
import * as codexConfig from './config.js';
import { codexFlavor, traexFlavor } from './flavors.js';
import type { CodexTurns } from './turns.js';
import { prime, fakeProbe, makeHarness, makeBinding, waitFor } from '../../../../../tests/helpers/codex-backend-harness.js';
beforeEach(() => { vi.spyOn(codexConfig, 'probeAppServer').mockResolvedValue(fakeProbe); });
afterEach(() => { vi.restoreAllMocks(); });

describe('Codex reconnects', () => {
  const journalOfSession = (h: ReturnType<typeof makeHarness>) => () => rowsOf(h.host.journal!, h.session.id);
  const endMarks = (h: ReturnType<typeof makeHarness>, turnId: string) =>
    journalOfSession(h)().filter(row => row.kind === 'meta.turn_ended' && row.turnId === turnId);
  const terminalRuns = (h: ReturnType<typeof makeHarness>) =>
    journalOfSession(h)().filter(row => row.kind === 'run_completed' || row.kind === 'run_failed');

  it.each([codexFlavor, traexFlavor].flatMap(flavor => ['completed', 'failed', 'interrupted'].map(outcome => ({ flavor, outcome }))))('$flavor.label recovers a lost $outcome completion and starts the next ordinary turn', async ({ flavor, outcome }) => {
    const h = makeHarness({ flavor });
    try {
      await h.send('lost-completion');
      const interrupted = h.adapter.interrupt(h.host, h.session, h.profile);
      await waitFor(() => h.transport!.lastParams('turn/interrupt') ? true : undefined);
      h.transport!.setThreadStatus(outcome === 'interrupted' ? 'idle' : 'active');
      h.transport!.setTurns([{
        id: 'turn-1', status: outcome, startedAt: 1, completedAt: 2,
        items: [{ type: 'userMessage', id: flavor.id === 'traex' ? 'riffet-lost-completion' : 'user-lost', clientId: 'lost-completion', content: [{ type: 'text', text: 'Inspect this project' }] }],
      }]);
      await prime(h);
      await expect(interrupted).resolves.toBeUndefined();
      expect(h.adapter.status(h.host, h.session).phase).toBe(outcome === 'interrupted' || flavor.id === 'traex' ? 'idle' : 'busy');
      expect(h.adapter.status(h.host, h.session).activeTurn).toBeUndefined();
      expect(endMarks(h, 'turn-1')).toHaveLength(1);
      await h.send('next-after-lost');
      expect(h.transport!.requestParams.filter(request => request.method === 'turn/start')).toHaveLength(2);
      expect(h.transport!.lastParams('turn/steer')).toBeUndefined();
      expect(h.adapter.status(h.host, h.session)).toMatchObject({ phase: 'busy', activeTurn: { turnId: 'turn-2' } });
    } finally { await h.adapter.close(h.host); }
  });

  it.each([codexFlavor, traexFlavor])('$label recovers native work past a foreground end outside the routine tail', async flavor => {
    const h = makeHarness({ flavor });
    h.host.transcript = {} as NonNullable<NativeBackendHost['transcript']>;
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const transport = h.transport!;
      transport.setPagedTurns();
      transport.setThreadStatus('active');
      transport.setTurns([{ id: 'native-end', status: 'completed', items: [] }]);
      transport.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'native-end' } });
      transport.finishTurn('native-end', 'completed');
      await prime(h);
      const source = h.adapter.transcript(h.host, h.session, h.profile);
      const writer = JournalLaneWriter.open(h.host.journal!, h.session.id);
      const signal = new AbortController().signal;
      await pullLane(source, writer, signal);
      transport.setTurns([
        { id: 'native-end', status: 'completed', items: [] },
        { id: 'native-next-1', status: 'completed', items: [] },
        { id: 'native-next-2', status: 'completed', items: [] },
        { id: 'native-next-3', status: 'inProgress', items: [] },
      ]);
      await pullLane(source, writer, signal);
      await prime(h);
      expect(h.adapter.status(h.host, h.session)).toMatchObject({ phase: 'busy', activeTurn: { turnId: 'native-next-3' } });
      await h.send('after-tail-gap');
      expect(transport.lastParams('turn/start')).toBeUndefined();
      expect(transport.lastParams('turn/steer')).toMatchObject({ expectedTurnId: 'native-next-3' });
    } finally { await h.adapter.close(h.host); }
  });

  it.each([codexFlavor, traexFlavor])('$label reselects after model preparation and rejects a stale steer without waiting on a companion terminal', async flavor => {
    const h = makeHarness({ flavor });
    try {
      await h.send('before-terminal-await');
      const runtime = await (h.adapter as unknown as { ensureRuntime(...args: unknown[]): Promise<CodexSessionRuntime> }).ensureRuntime(h.host, h.session, h.project, h.profile);
      runtime.terminalId = 'fixture-terminal';
      const lookup = vi.spyOn(h.host.terminal, 'get');
      const sending = runtime.send({ runId: 'ordinary-run', commandId: 'ordinary-next', renderedText: 'Continue', input: [], config: { model: 'gpt-5-codex', mode: 'code' }, nativeSessionId: 'native-thread', commitDispatchFence: () => ({}) });
      h.transport!.finishTurn('turn-1', 'completed');
      await sending;
      expect(h.transport!.requestParams.filter(request => request.method === 'turn/start')).toHaveLength(2);
      expect(h.transport!.lastParams('turn/steer')).toBeUndefined();
      const target = runtime.steerTarget!;
      h.transport!.finishTurn('turn-2', 'completed');
      const steering = runtime.steer({ runId: 'explicit-run', commandId: 'explicit-next', renderedText: 'Steer', input: [], target, commitDispatchFence: () => ({}) });
      expect(lookup).not.toHaveBeenCalled();
      await expect(steering).rejects.toMatchObject({ code: 'STEER_TARGET_CHANGED' });
      expect(h.transport!.lastParams('turn/steer')).toBeUndefined();
    } finally { await h.adapter.close(h.host); }
  });

  it.each([codexFlavor, traexFlavor])('$label does not revive a fast completed or failed turn when its acknowledgement arrives', async flavor => {
    const h = makeHarness({ flavor });
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      for (const outcome of ['completed', 'failed'] as const) {
        const gate = h.deferEndpointRequest(h.transport!.remoteAddress, 'turn/start');
        const sending = h.send(`fast-${outcome}`);
        await gate.entered;
        const id = outcome === 'completed' ? 'turn-1' : 'turn-2';
        h.transport!.finishTurn(id, outcome, { error: { message: 'Fast provider failure' } });
        gate.release();
        await sending;
        expect(h.adapter.status(h.host, h.session).phase).toBe('idle');
        expect(h.adapter.status(h.host, h.session).activeTurn).toBeUndefined();
        expect(h.adapter.status(h.host, h.session).notice).toBeUndefined();
      }
      const gate = h.deferEndpointRequest(h.transport!.remoteAddress, 'turn/start');
      const sending = h.send('older-ack');
      await gate.entered;
      h.transport!.finishTurn('turn-3', 'completed');
      h.transport!.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'native-after-ack' } });
      gate.release();
      await sending;
      expect(h.adapter.status(h.host, h.session)).toMatchObject({ phase: 'busy', activeTurn: { turnId: 'native-after-ack' } });
      h.transport!.finishTurn('native-after-ack', 'completed');
      const endedGate = h.deferEndpointRequest(h.transport!.remoteAddress, 'turn/start');
      const olderSending = h.send('ack-before-newer-end');
      await endedGate.entered;
      h.transport!.finishTurn('turn-4', 'completed');
      h.transport!.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'newer-ended' } });
      h.transport!.finishTurn('newer-ended', 'completed');
      endedGate.release();
      await olderSending;
      // The old acknowledgement cannot move the newer native end fence backwards either.
      h.transport!.setTurns([{ id: 'newer-ended', status: 'inProgress', items: [] }]);
      await prime(h);
      await h.send('after-newer-end');
      expect(h.transport!.requestParams.filter(request => request.method === 'turn/start')).toHaveLength(5);
      expect(h.transport!.lastParams('turn/steer')).toBeUndefined();
    } finally { await h.adapter.close(h.host); }
  });

  it('binds a turn started during a pending send to the run only on its tag or the turn/start answer', async () => {
    const h = makeHarness();
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const runtime = await (h.adapter as unknown as { ensureRuntime(...args: unknown[]): Promise<CodexSessionRuntime> }).ensureRuntime(h.host, h.session, h.project, h.profile);
      const turns = (runtime as unknown as { turns: CodexTurns }).turns;
      // Another client's turn that starts while our turn/start is pending is not ours, whatever its arrival order.
      let gate = h.deferEndpointRequest(h.transport!.remoteAddress, 'turn/start');
      let sending = h.send('cmd-ours-1');
      await gate.entered;
      h.transport!.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'foreign-turn', items: [{ type: 'userMessage', id: 'typed-in-tui', content: [] }] } });
      expect(turns.turnRun('foreign-turn')).toBeUndefined();
      gate.release();
      await sending;
      expect(turns.turnRun('foreign-turn')).toBeUndefined();
      // Ours is bound by the answer to turn/start.
      expect(turns.turnRun('turn-1')?.runId).toBe('run-cmd-ours-1');
      h.transport!.finishTurn('turn-1', 'completed');
      h.transport!.finishTurn('foreign-turn', 'completed');
      // A turn whose user item carries our tag is bound as soon as it starts.
      gate = h.deferEndpointRequest(h.transport!.remoteAddress, 'turn/start');
      sending = h.send('cmd-ours-2');
      await gate.entered;
      h.transport!.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'tagged-turn', items: [{ type: 'userMessage', id: 'user-item', clientId: 'cmd-ours-2', content: [] }] } });
      expect(turns.turnRun('tagged-turn')?.runId).toBe('run-cmd-ours-2');
      gate.release();
      await sending;
    } finally { await h.adapter.close(h.host); }
  });

  it('requires a second list for a completed Codex command without an exit code and honors a real exit', async () => {
    const h = makeHarness();
    let unsubscribe = () => {};
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const transport = h.transport!;
      const terminal = { processId: 'codex-pty', itemId: 'codex-shell', command: 'sleep 120', cwd: h.project.cwd };
      transport.setTerminals([terminal]);
      const item = { type: 'commandExecution', id: terminal.itemId, processId: terminal.processId, command: terminal.command, status: 'completed' };
      transport.emitNativeNotification('item/completed', { threadId: 'native-thread', turnId: 'native-turn', item });
      unsubscribe = h.adapter.subscribe(h.host, h.session, h.profile, () => undefined);
      const lists = () => transport.requestParams.filter(request => request.method === 'thread/backgroundTerminals/list').length;
      await waitFor(() => lists() === 1 ? true : undefined);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(h.adapter.status(h.host, h.session).activity?.background).toBeUndefined();
      await waitFor(() => h.adapter.status(h.host, h.session).activity?.background === 1 ? true : undefined);
      expect(lists()).toBe(2);
      transport.emitNativeNotification('item/completed', { threadId: 'native-thread', turnId: 'native-turn', item: { ...item, exitCode: 0 } });
      await waitFor(() => h.adapter.status(h.host, h.session).activity?.background === undefined ? true : undefined);
      // The process is still listed, but its terminal item carries a real exit code.
      const activity = h.host.journal!.activityEntities(h.session.id).map(entity => activityOfEvent(entity.payload)).find(entry => entry?.id === 'codex:terminal:codex-pty');
      expect(activity?.status).toBe('completed');
    } finally { unsubscribe(); await h.adapter.close(h.host); }
  });

  it.each([codexFlavor, traexFlavor])('rejects a stale $id activity stop after another turn starts on the same child', async flavor => {
    const h = makeHarness({ flavor });
    try {
      await h.send('child-owner');
      const transport = h.transport!;
      transport.setSubagentThread('child', { turns: [{ id: 'first', status: 'inProgress', items: [] }] });
      transport.emitNativeNotification('item/completed', { threadId: 'native-thread', turnId: 'turn-1',
        item: { type: 'collabAgentToolCall', tool: 'spawnAgent', id: 'spawn', receiverThreadIds: ['child'], agentsStates: { child: { status: 'running' } } } });
      const childTurn = (method: string, id: string) => transport.emitNativeNotification(method, { threadId: 'child', turn: { id } });
      childTurn('turn/started', 'first');
      expect(h.adapter.status(h.host, h.session).activity?.background).toBe(1);
      childTurn('turn/completed', 'first');
      childTurn('turn/started', 'next');
      expect(h.adapter.status(h.host, h.session).activity?.background).toBe(1);
      await expect(h.adapter.stopActivity(h.host, h.session, h.profile, `${flavor.id}:agent:child:first`)).rejects.toMatchObject({ code: 'ACTIVITY_ENDED' });
      expect(transport.lastParams('turn/interrupt')).toBeUndefined();
    } finally { await h.adapter.close(h.host); }
  });

  it('keeps a running turn open when its socket drops and settles it over the recovered writer', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const binding = h.session.nativeRuntime!;
    await h.send('cmd-live');
    const first = h.transport!;
    expect(journalOfSession(h)().some(row => row.kind === 'meta.turn_started' && row.turnId === 'turn-1')).toBe(true);
    expect(endMarks(h, 'turn-1')).toHaveLength(0);

    // Losing the socket is not evidence that the provider ended the turn.
    first.emitNativeNotification('error', { threadId: 'native-thread', turnId: 'turn-1', willRetry: true, error: { message: 'Retrying the model request' } });
    expect(h.adapter.status(h.host, h.session).turnProgress?.kind).toBe('retrying');
    first.disconnect();
    expect(h.adapter.status(h.host, h.session).phase).toBe('offline');
    expect(h.adapter.status(h.host, h.session).turnProgress).toBeUndefined();
    expect(h.adapter.status(h.host, h.session).notice).toBeUndefined();
    expect(endMarks(h, 'turn-1')).toHaveLength(0);
    expect(terminalRuns(h)).toHaveLength(0);

    // The recovered connection is the saved writer, and the native process is kept running.
    first.setThreadStatus('active');
    first.setTurns([{
      id: 'turn-1', status: 'inProgress', startedAt: 1,
      items: [{ type: 'userMessage', id: 'user-live', clientId: 'cmd-live', content: [{ type: 'text', text: 'Inspect this project' }] }],
    }]);
    await prime(h);
    const second = h.transport!;
    expect(second).not.toBe(first);
    expect(second.remoteAddress).toBe(binding.address);
    expect(first.detached).toBe(true);
    expect(first.disposed).toBe(false);
    // A read while the turn is still running must not write its end.
    expect(endMarks(h, 'turn-1')).toHaveLength(0);
    expect(h.adapter.status(h.host, h.session).turnProgress).toBeUndefined();

    // Output and the turn's own end arrive on the recovered connection.
    const completed = {
      id: 'turn-1', status: 'completed', startedAt: 1, completedAt: 2,
      items: [
        { type: 'userMessage', id: 'user-live', clientId: 'cmd-live', content: [{ type: 'text', text: 'Inspect this project' }] },
        { type: 'agentMessage', id: 'answer-live', text: 'Recovered answer' },
      ],
    };
    second.setTurns([completed]);
    second.setThreadStatus('idle');
    second.emitNativeNotification('item/completed', {
      threadId: 'native-thread', turnId: 'turn-1', startedAtMs: 2, item: completed.items[1],
    });
    second.finishTurn('turn-1', 'completed', { items: completed.items });
    await waitFor(() => endMarks(h, 'turn-1').length ? true : undefined);

    expect(endMarks(h, 'turn-1')).toHaveLength(1);
    expect(journalOfSession(h)().some(row => row.kind === 'agent_message_chunk' && row.turnId === 'turn-1'
      && JSON.stringify(row.payload).includes('Recovered answer'))).toBe(true);
    expect(h.adapter.status(h.host, h.session).phase).toBe('idle');
    await h.adapter.close(h.host);
  });

  it('does not end a turn whose app-server died while the provider still reports it running', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.send('cmd-crash');
    const first = h.transport!;
    first.disconnect();
    expect(h.adapter.status(h.host, h.session).phase).toBe('offline');
    expect(endMarks(h, 'turn-1')).toHaveLength(0);
    expect(terminalRuns(h)).toHaveLength(0);

    // The recovered writer still owns the thread, which still says the turn is running.
    first.setThreadStatus('active');
    first.setTurns([{
      id: 'turn-1', status: 'inProgress', startedAt: 1,
      items: [{ type: 'userMessage', id: 'user-crash', clientId: 'cmd-crash', content: [{ type: 'text', text: 'Inspect this project' }] }],
    }]);
    await prime(h);
    await prime(h);
    expect(endMarks(h, 'turn-1')).toHaveLength(0);
    expect(terminalRuns(h)).toHaveLength(0);

    // When the provider finally reports the end, the recovery read settles it exactly once.
    first.setTurns([{
      id: 'turn-1', status: 'completed', startedAt: 1, completedAt: 2,
      items: [{ type: 'userMessage', id: 'user-crash', clientId: 'cmd-crash', content: [{ type: 'text', text: 'Inspect this project' }] }],
    }]);
    h.transport!.finishTurn('turn-1', 'completed', { items: [{
      type: 'userMessage', id: 'user-crash', clientId: 'cmd-crash', content: [{ type: 'text', text: 'Inspect this project' }],
    }] });
    await waitFor(() => endMarks(h, 'turn-1').length ? true : undefined);
    expect(endMarks(h, 'turn-1')).toHaveLength(1);
    await h.adapter.close(h.host);
  });

  it('keeps the pre-write fence when the connection dies mid-send and never replays the message', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const first = h.transport!;
    const binding = h.session.nativeRuntime!;
    const baseline = h.host.journal?.peek(h.session.id)?.lastSeq ?? 0;
    const gate = h.deferEndpointRequest(first.remoteAddress, 'turn/start');

    const sending = h.send('cmd-first').catch(error => error as Error);
    await gate.entered;
    // The fence is durable before the write reaches the provider.
    expect(h.dispatchFences).toEqual([{ baselineSequence: baseline }]);
    expect(first.requestParams.filter(request => request.method === 'turn/start')).toHaveLength(1);

    // The provider took the message, but its answer is lost with the socket.
    first.disconnect();
    gate.release();
    expect(await sending).toBeInstanceOf(Error);

    // Rebuilding resumes the saved writer; the message the fence covers is not sent again.
    // Both connections share the endpoint's request log, so count the writes made since the read.
    const startsBeforeRewrite = first.requestParams.filter(request => request.method === 'turn/start').length;
    await prime(h);
    const second = h.transport!;
    expect(second).not.toBe(first);
    expect(second.remoteAddress).toBe(binding.address);
    expect(second.requestParams.filter(request => request.method === 'turn/start')).toHaveLength(startsBeforeRewrite);
    expect(h.dispatchFences).toEqual([{ baselineSequence: baseline }]);

    // A different command still writes exactly once on the recovered connection.
    await h.send('cmd-second');
    const starts = second.requestParams.filter(request => request.method === 'turn/start');
    expect(starts).toHaveLength(startsBeforeRewrite + 1);
    expect(starts.at(-1)!.params.clientUserMessageId).toBe('cmd-second');
    expect(h.dispatchFences).toHaveLength(2);
    await h.adapter.close(h.host);
  });

  it('rebinds an existing subscriber to the recovered connection and ignores the dead socket afterwards', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const binding = h.session.nativeRuntime!;
    const messages: NativeControlMessage[] = [];
    const unsubscribe = h.adapter.subscribe(h.host, h.session, h.profile, message => messages.push(message));
    await waitFor(() => messages.some(message => message.type === 'status') ? true : undefined);
    await h.send('cmd-before');
    const first = h.transport!;
    first.disconnect();

    // The service's next read (a watch or a lane pull) reconnects and rebinds the same listeners.
    await prime(h);
    const second = h.transport!;
    expect(second).not.toBe(first);
    expect(second.remoteAddress).toBe(binding.address);
    messages.length = 0;
    second.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'turn-2' } });
    await waitFor(() => messages.some(message => message.type === 'status' && message.status.phase === 'busy') ? true : undefined);

    // A late completion on the dead connection is the old turn's; it cannot settle the new one.
    first.finishTurn('turn-1', 'completed');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(endMarks(h, 'turn-2')).toHaveLength(0);
    expect(h.adapter.status(h.host, h.session).phase).toBe('busy');
    expect(messages.filter(message => message.type === 'status').at(-1)?.status.phase).toBe('busy');

    // Output and the end of the new turn are delivered over the new connection.
    const turnTwo = {
      id: 'turn-2', status: 'completed', startedAt: 1, completedAt: 2,
      items: [{ type: 'agentMessage', id: 'answer-2', text: 'After reconnect' }],
    };
    second.setTurns([
      { id: 'turn-1', status: 'inProgress', startedAt: 1, items: [] },
      turnTwo,
    ]);
    second.emitNativeNotification('item/completed', {
      threadId: 'native-thread', turnId: 'turn-2', startedAtMs: 2, item: turnTwo.items[0],
    });
    second.finishTurn('turn-2', 'completed', { items: turnTwo.items });
    await waitFor(() => messages.some(message => message.type === 'status' && message.status.phase === 'idle') ? true : undefined);
    expect(journalOfSession(h)().some(row => row.kind === 'agent_message_chunk' && row.turnId === 'turn-2'
      && JSON.stringify(row.payload).includes('After reconnect'))).toBe(true);

    // The dead connection no longer reaches the subscriber.
    messages.length = 0;
    first.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'turn-3' } });
    first.finishTurn('turn-3', 'completed');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(messages).toEqual([]);
    expect(h.adapter.status(h.host, h.session).phase).toBe('idle');
    unsubscribe();
    await h.adapter.close(h.host);
  });

  it('does not reuse a pending runtime created for another profile', async () => {
    const h = makeHarness();
    h.session.nativeSessionId = 'native-thread';
    h.session.cursorSessionId = 'native-thread';
    const gate = h.deferNextFactory();
    const messages: NativeControlMessage[] = [];
    const unsubscribe = h.adapter.subscribe(h.host, h.session, h.profile, message => messages.push(message));
    const firstOptions = await gate.entered;
    expect(firstOptions.executable).toBe(h.profile.config.executable);

    const changedProfile: NativeBackendProfileConfig = {
      ...h.profile,
      config: { ...h.profile.config, executable: '/different-pending-profile-cli' },
    };
    const openingChangedProfile = h.adapter.openOrResume(h.host, h.session, h.project, changedProfile);
    gate.release();
    await waitFor(() => h.factoryCalls.some(options => options.executable === changedProfile.config.executable) ? true : undefined);
    const opened = await openingChangedProfile;

    // The runtime built for the first profile is not handed to the other one.
    expect(opened.status?.connection?.state).toBe('connected');
    expect(h.factoryCalls.some(options => options.executable === changedProfile.config.executable)).toBe(true);
    expect(h.transport?.lastParams('thread/resume')?.threadId).toBe('native-thread');
    expect(h.session.nativeRuntime?.address).toBe(h.transport?.remoteAddress);
    unsubscribe();
    await h.adapter.close(h.host);
  });

  it('reads cold stored history without taking writer ownership, then attaches when sending', async () => {
    const h = makeHarness();
    h.session.nativeSessionId = 'native-thread';
    h.session.cursorSessionId = 'native-thread';
    const endpoint = 'unix:///cold-thread-reader.sock';
    const reader = h.registerEndpoint(endpoint);
    reader.setTurns([{
      id: 'stored-turn', status: 'completed', startedAt: 1,
      items: [
        { type: 'userMessage', id: 'stored-user', clientId: 'stored-command', content: [{ type: 'text', text: 'Read stored history' }] },
        { type: 'agentMessage', id: 'stored-answer', text: 'This thread was already saved' },
      ],
    }]);
    h.session.nativeRuntime = makeBinding(h, endpoint);

    await prime(h);
    expect(journalOfSession(h)().some(row => row.kind === 'agent_message_chunk'
      && JSON.stringify(row.payload).includes('This thread was already saved'))).toBe(true);
    expect(h.adapter.status(h.host, h.session).connection?.state).toBe('disconnected');
    expect(h.transport?.requestParams.some(request => ['thread/start', 'thread/resume', 'turn/start'].includes(request.method))).toBe(false);

    // A send is what turns the reader into the writer.
    await h.send('cmd-after-cold-history');
    expect(h.transport?.lastParams('thread/resume')?.threadId).toBe('native-thread');
    expect(h.transport?.lastParams('thread/start')).toBeUndefined();
    expect(h.transport?.lastParams('turn/start')?.threadId).toBe('native-thread');
    expect(h.session.nativeRuntime?.address).toBe(h.transport?.remoteAddress);
    await h.adapter.close(h.host);
  });

  it('requires a fresh loaded-thread proof before an observer resumes a cached loaded owner', async () => {
    const h = makeHarness();
    h.session.nativeSessionId = 'native-thread';
    h.session.cursorSessionId = 'native-thread';
    const endpoint = 'unix:///observer-stale-loaded-proof.sock';
    const owner = h.registerEndpoint(endpoint);
    owner.setLoadedThreads(['native-thread']);
    h.session.nativeRuntime = makeBinding(h, endpoint);

    await prime(h);
    const loadedLists = () => owner.requestParams.filter(request => request.method === 'thread/loaded/list').length;
    expect(loadedLists()).toBeGreaterThanOrEqual(1);
    // The owner no longer says the thread is loaded: the cached yes must not resume it.
    owner.setLoadedThreads([]);

    const messages: NativeControlMessage[] = [];
    const unsubscribe = h.adapter.subscribe(h.host, h.session, h.profile, message => messages.push(message));
    await waitFor(() => messages.some(message => message.type === 'status') ? true : undefined);
    expect(loadedLists()).toBeGreaterThan(1);
    expect(owner.requestParams.some(request => request.method === 'thread/resume')).toBe(false);
    expect(h.adapter.status(h.host, h.session).connection?.state).toBe('disconnected');

    // New evidence of a loaded owner is what lets the observer attach.
    owner.setLoadedThreads(['native-thread']);
    const runtime = await (h.adapter as unknown as {
      ensureRuntime(host: NativeBackendHost, session: Session, project: Project, profile: NativeBackendProfileConfig): Promise<{ attachLoadedOwner(): Promise<void> }>;
    }).ensureRuntime(h.host, h.session, h.project, h.profile);
    await runtime.attachLoadedOwner();
    expect(owner.requestParams.filter(request => request.method === 'thread/resume')).toHaveLength(1);
    expect(h.adapter.status(h.host, h.session).connection?.state).toBe('connected');
    unsubscribe();
    await h.adapter.close(h.host);
  });
});

describe('Codex request generation windows', () => {
  async function metering() {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const messages: NativeControlMessage[] = [];
    const unsubscribe = h.adapter.subscribe(h.host, h.session, h.profile, message => messages.push(message));
    await waitFor(() => messages.some(message => message.type === 'status') ? true : undefined);
    return { h, messages, unsubscribe };
  }

  it('sums two one-second responses around a two-minute tool, preserving the real 122-second interval', async () => {
    const { h, messages, unsubscribe } = await metering();
    await h.send('cmd-window');
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const emit = (method: string, params: Record<string, unknown>) => h.transport!.emitNativeNotification(method, { threadId: 'native-thread', turnId: 'turn-1', ...params });
    try {
      emit('item/agentMessage/delta', { itemId: 'answer-1', delta: 'x'.repeat(400) });
      clock.mockReturnValue(start + 1_000);
      emit('item/agentMessage/delta', { itemId: 'answer-1', delta: 'x'.repeat(400) });
      emit('thread/tokenUsage/updated', { tokenUsage: { last: { outputTokens: 40 }, total: { outputTokens: 1_040 } } });
      emit('item/started', { item: { type: 'commandExecution', id: 'tool', command: 'sleep 120', status: 'inProgress' } });
      clock.mockReturnValue(start + 121_000);
      emit('item/completed', { item: { type: 'commandExecution', id: 'tool', command: 'sleep 120', status: 'completed', aggregatedOutput: '', exitCode: 0 } });
      emit('item/agentMessage/delta', { itemId: 'answer-2', delta: 'x'.repeat(400) });
      clock.mockReturnValue(start + 122_000);
      emit('item/agentMessage/delta', { itemId: 'answer-2', delta: 'x'.repeat(400) });
      const live = messages.flatMap(message => message.type === 'metrics' && message.metrics.live ? [message.metrics] : []).at(-1);
      expect(live).toMatchObject({ startedAt: start, endedAt: start + 122_000, durationMs: 2_000, window: 'stream' });
      emit('thread/tokenUsage/updated', { tokenUsage: { last: { outputTokens: 60 }, total: { outputTokens: 1_100 } } });
      // Repeated accounting and completion frames cannot add time or double the final tokens.
      clock.mockReturnValue(start + 132_000);
      emit('thread/tokenUsage/updated', { tokenUsage: { last: { outputTokens: 60 }, total: { outputTokens: 1_100 } } });
      h.transport!.finishTurn('turn-1', 'completed');
      h.transport!.finishTurn('turn-1', 'completed');
      const settled = messages.flatMap(message => message.type === 'metrics' && !message.metrics.live ? [message] : []).at(-1);
      expect(settled?.metrics).toMatchObject({ outputTokens: 100, tokens: 'provider', durationMs: 2_000, startedAt: start, endedAt: start + 122_000 });
      expect(settled?.run).toMatchObject({ outputTokens: 100, durationMs: 2_000, steps: 1 });
      expect(h.usage).toHaveLength(1);
      expect(h.usage[0]?.usage).toMatchObject({ stepId: 'turn:turn-1', outputTokens: 100, durationMs: 2_000, startedAt: start, endedAt: start + 122_000 });
    } finally {
      clock.mockRestore(); unsubscribe(); await h.adapter.dispose(h.host, h.session.id);
    }
  });

  it('uses an observed interval for an unstreamed tool-call request without counting its tool wait', async () => {
    const { h, messages, unsubscribe } = await metering();
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const emit = (method: string, params: Record<string, unknown>) => h.transport!.emitNativeNotification(method, { threadId: 'native-thread', turnId: 'external', ...params });
    try {
      h.transport!.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'external' } });
      clock.mockReturnValue(start + 1_000);
      emit('item/started', { item: { type: 'commandExecution', id: 'tool', command: 'sleep 120', status: 'inProgress' } });
      emit('thread/tokenUsage/updated', { tokenUsage: { last: { outputTokens: 40 }, total: { outputTokens: 40 } } });
      clock.mockReturnValue(start + 121_000);
      emit('item/completed', { item: { type: 'commandExecution', id: 'tool', command: 'sleep 120', status: 'completed', exitCode: 0 } });
      emit('item/agentMessage/delta', { itemId: 'answer', delta: 'x'.repeat(100) });
      clock.mockReturnValue(start + 122_000);
      emit('item/agentMessage/delta', { itemId: 'answer', delta: 'x'.repeat(100) });
      emit('thread/tokenUsage/updated', { tokenUsage: { last: { outputTokens: 60 }, total: { outputTokens: 100 } } });
      // A delayed tool item for this already-accounted request must not add another interval.
      clock.mockReturnValue(start + 132_000);
      emit('item/started', { item: { type: 'commandExecution', id: 'next-tool', command: 'pwd', status: 'inProgress' } });
      h.transport!.finishTurn('external', 'completed');
      expect(messages.flatMap(message => message.type === 'metrics' && !message.metrics.live ? [message.metrics] : []).at(-1))
        .toMatchObject({ outputTokens: 100, tokens: 'provider', durationMs: 2_000, window: 'observed', startedAt: start, endedAt: start + 122_000 });
    } finally {
      clock.mockRestore(); unsubscribe(); await h.adapter.dispose(h.host, h.session.id);
    }
  });

  it('excludes an explicit approval wait from the generation denominator', async () => {
    const { h, messages, unsubscribe } = await metering();
    await h.send('cmd-approval-window');
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const delta = (itemId: string) => h.transport!.emitNativeNotification('item/agentMessage/delta', { threadId: 'native-thread', turnId: 'turn-1', itemId, delta: 'x'.repeat(100) });
    try {
      delta('first'); clock.mockReturnValue(start + 1_000); delta('first');
      h.transport!.resolveNativeRequest({ id: 'approval-window', method: 'item/commandExecution/requestApproval',
        params: { threadId: 'native-thread', turnId: 'turn-1', itemId: 'command', command: 'git status', cwd: h.project.cwd, kind: 'command' } });
      clock.mockReturnValue(start + 121_000);
      h.transport!.notifyResolved('approval-window');
      delta('second'); clock.mockReturnValue(start + 122_000); delta('second');
      h.transport!.finishTurn('turn-1', 'completed');
      expect(messages.flatMap(message => message.type === 'metrics' && !message.metrics.live ? [message.metrics] : []).at(-1))
        .toMatchObject({ durationMs: 2_000, startedAt: start, endedAt: start + 122_000 });
    } finally {
      clock.mockRestore(); unsubscribe(); await h.adapter.dispose(h.host, h.session.id);
    }
  });

  it('includes an unstreamed answer completion after streamed reasoning, reporting the weaker observed window', async () => {
    const { h, messages, unsubscribe } = await metering();
    await h.send('cmd-mixed-delivery');
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const thinking = () => h.transport!.emitNativeNotification('item/reasoning/summaryTextDelta', { threadId: 'native-thread', turnId: 'turn-1', itemId: 'reasoning', summaryIndex: 0, delta: 'x'.repeat(200) });
    try {
      thinking(); clock.mockReturnValue(start + 1_000); thinking();
      clock.mockReturnValue(start + 5_000);
      h.transport!.emitNativeNotification('item/completed', { threadId: 'native-thread', turnId: 'turn-1', item: { type: 'agentMessage', id: 'answer', text: 'x'.repeat(200) } });
      h.transport!.finishTurn('turn-1', 'completed');
      expect(messages.flatMap(message => message.type === 'metrics' && !message.metrics.live ? [message.metrics] : []).at(-1))
        .toMatchObject({ outputTokens: 187, durationMs: 5_000, window: 'observed', startedAt: start, endedAt: start + 5_000 });
    } finally {
      clock.mockRestore(); unsubscribe(); await h.adapter.dispose(h.host, h.session.id);
    }
  });

  it('closes request spans at usage notifications even without a tool item', async () => {
    const { h, messages, unsubscribe } = await metering();
    await h.send('cmd-usage-boundary');
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const delta = (itemId: string) => h.transport!.emitNativeNotification('item/agentMessage/delta', { threadId: 'native-thread', turnId: 'turn-1', itemId, delta: 'x'.repeat(100) });
    try {
      delta('first'); clock.mockReturnValue(start + 1_000); delta('first');
      h.transport!.emitNativeNotification('thread/tokenUsage/updated', { threadId: 'native-thread', turnId: 'turn-1', tokenUsage: { last: { outputTokens: 40 }, total: { outputTokens: 40 } } });
      clock.mockReturnValue(start + 121_000); delta('second');
      clock.mockReturnValue(start + 122_000); delta('second');
      h.transport!.finishTurn('turn-1', 'completed');
      expect(messages.flatMap(message => message.type === 'metrics' && !message.metrics.live ? [message.metrics] : []).at(-1))
        .toMatchObject({ durationMs: 2_000, startedAt: start, endedAt: start + 122_000 });
    } finally {
      clock.mockRestore(); unsubscribe(); await h.adapter.dispose(h.host, h.session.id);
    }
  });

  it('measures an external TUI single chunk from turn/started and attaches its native user message', async () => {
    const { h, messages, unsubscribe } = await metering();
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      h.transport!.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'external' } });
      h.transport!.emitNativeNotification('item/completed', { threadId: 'native-thread', turnId: 'external', item: { type: 'userMessage', id: 'native-user', content: [{ type: 'text', text: 'from TUI' }] } });
      clock.mockReturnValue(start + 5_000);
      h.transport!.emitNativeNotification('item/agentMessage/delta', { threadId: 'native-thread', turnId: 'external', itemId: 'answer', delta: 'x'.repeat(400) });
      h.transport!.finishTurn('external', 'completed');
      const settled = messages.flatMap(message => message.type === 'metrics' && !message.metrics.live ? [message] : []).at(-1);
      expect(settled).toMatchObject({ nativeMessageId: 'native-thread:external:native-user:user', metrics: { window: 'observed', durationMs: 5_000, startedAt: start, endedAt: start + 5_000 } });
      expect(settled?.runId).toBeUndefined();
      expect(h.usage[0]).toMatchObject({ runId: undefined, usage: { nativeMessageId: 'native-thread:external:native-user:user', durationMs: 5_000, tokenSource: 'estimated' } });
    } finally {
      clock.mockRestore(); unsubscribe(); await h.adapter.dispose(h.host, h.session.id);
    }
  });

  it('fills unstreamed completed text once, then lets the provider correct its count without changing duration', async () => {
    const { h, messages, unsubscribe } = await metering();
    await h.send('cmd-completed-text');
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      // This native turn began before any text arrived; the completed item is one observed response.
      h.transport!.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'turn-1', startedAt: start / 1_000 } });
      clock.mockReturnValue(start + 5_000);
      const item = { type: 'agentMessage', id: 'complete-only', text: 'x'.repeat(4_000) };
      h.transport!.emitNativeNotification('item/completed', { threadId: 'native-thread', turnId: 'turn-1', item });
      clock.mockReturnValue(start + 6_000);
      h.transport!.emitNativeNotification('item/completed', { threadId: 'native-thread', turnId: 'turn-1', item });
      const provisional = messages.flatMap(message => message.type === 'metrics' ? [message.metrics] : []).at(-1);
      expect(provisional).toMatchObject({ tokens: 'estimated', outputTokens: 1_244, durationMs: 5_000, window: 'observed' });
      clock.mockReturnValue(start + 10_000);
      h.transport!.emitNativeNotification('thread/tokenUsage/updated', { threadId: 'native-thread', turnId: 'turn-1', tokenUsage: { last: { outputTokens: 40 }, total: { outputTokens: 40 } } });
      h.transport!.finishTurn('turn-1', 'completed', { items: [item] });
      h.transport!.finishTurn('turn-1', 'completed', { items: [item] });
      expect(messages.flatMap(message => message.type === 'metrics' && !message.metrics.live ? [message.metrics] : []).at(-1))
        .toMatchObject({ outputTokens: 40, tokens: 'provider', durationMs: 5_000, window: 'observed', endedAt: start + 5_000 });
      expect(h.usage).toHaveLength(1);
    } finally {
      clock.mockRestore(); unsubscribe(); await h.adapter.dispose(h.host, h.session.id);
    }
  });

  it('measures reasoning and answer in one request without double-counting reasoning channels or completed text', async () => {
    const { h, messages, unsubscribe } = await metering();
    await h.send('cmd-thinking-window');
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const emit = (method: string, params: Record<string, unknown>) => h.transport!.emitNativeNotification(method, { threadId: 'native-thread', turnId: 'turn-1', ...params });
    try {
      emit('item/reasoning/summaryTextDelta', { itemId: 'reasoning', summaryIndex: 0, delta: 'x'.repeat(200) });
      clock.mockReturnValue(start + 500);
      emit('item/reasoning/textDelta', { itemId: 'reasoning', contentIndex: 0, delta: 'x'.repeat(4_000) });
      emit('item/completed', { item: { type: 'reasoning', id: 'reasoning', summary: ['x'.repeat(200)], content: ['x'.repeat(4_000)] } });
      clock.mockReturnValue(start + 1_000);
      emit('item/agentMessage/delta', { itemId: 'answer', delta: 'x'.repeat(200) });
      emit('item/completed', { item: { type: 'agentMessage', id: 'answer', text: 'x'.repeat(200) } });
      h.transport!.finishTurn('turn-1', 'completed');
      expect(messages.flatMap(message => message.type === 'metrics' && !message.metrics.live ? [message.metrics] : []).at(-1))
        .toMatchObject({ outputTokens: 124, durationMs: 1_000, window: 'stream' });
    } finally {
      clock.mockRestore(); unsubscribe(); await h.adapter.dispose(h.host, h.session.id);
    }
  });

  it('includes encrypted reasoning time before a short streamed message and across unannounced exec tool completions', async () => {
    const { h, messages, unsubscribe } = await metering();
    await h.send('cmd-encrypted-reasoning');
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const emit = (method: string, params: Record<string, unknown>) => h.transport!.emitNativeNotification(method, { threadId: 'native-thread', turnId: 'turn-1', ...params });
    try {
      emit('turn/started', { turn: { id: 'turn-1', startedAt: start / 1_000 } });
      // Encrypted reasoning items have no summary/raw text deltas.
      clock.mockReturnValue(start + 20_000);
      emit('item/completed', { item: { type: 'reasoning', id: 'rs-1', summary: [] } });
      clock.mockReturnValue(start + 48_000);
      emit('item/completed', { item: { type: 'reasoning', id: 'rs-2', summary: [] } });
      // A short 2-second progress message streams at the end of the 50-second thinking block.
      emit('item/agentMessage/delta', { itemId: 'msg-1', delta: 'Checking files.' });
      clock.mockReturnValue(start + 50_000);
      emit('item/agentMessage/delta', { itemId: 'msg-1', delta: ' Now running exec.' });
      emit('item/completed', { item: { type: 'agentMessage', id: 'msg-1', text: 'Checking files. Now running exec.' } });
      // Code-mode exec emits item/completed for sub-commands without item/started, then reports usage.
      clock.mockReturnValue(start + 55_000);
      emit('item/completed', { item: { type: 'commandExecution', id: 'exec-1', command: 'ls', status: 'completed', durationMs: 5_000, exitCode: 0 } });
      clock.mockReturnValue(start + 58_000);
      emit('item/completed', { item: { type: 'commandExecution', id: 'exec-2', command: 'pwd', status: 'completed', durationMs: 3_000, exitCode: 0 } });
      clock.mockReturnValue(start + 60_000);
      emit('thread/tokenUsage/updated', { tokenUsage: { last: { outputTokens: 2_500, reasoningOutputTokens: 2_400 }, total: { outputTokens: 2_500, reasoningOutputTokens: 2_400 } } });
      // Duplicate usage notice with unchanged totals must not close the next thinking block early.
      clock.mockReturnValue(start + 70_000);
      emit('item/completed', { item: { type: 'reasoning', id: 'rs-3', summary: [] } });
      emit('thread/tokenUsage/updated', { tokenUsage: { last: { outputTokens: 2_500, reasoningOutputTokens: 2_400 }, total: { outputTokens: 2_500, reasoningOutputTokens: 2_400 } } });
      clock.mockReturnValue(start + 90_000);
      emit('item/completed', { item: { type: 'reasoning', id: 'rs-4', summary: [] } });
      emit('thread/tokenUsage/updated', { tokenUsage: { last: { outputTokens: 1_500, reasoningOutputTokens: 1_500 }, total: { outputTokens: 4_000, reasoningOutputTokens: 3_900 } } });
      h.transport!.finishTurn('turn-1', 'completed');
      const settled = messages.flatMap(message => message.type === 'metrics' && !message.metrics.live ? [message.metrics] : []).at(-1);
      // 50s for the first request + 30s (60s..90s) for the second request = 80s (~50 tok/s, not ~1000 tok/s).
      expect(settled).toMatchObject({ outputTokens: 4_000, durationMs: 80_000, window: 'observed' });
    } finally {
      clock.mockRestore(); unsubscribe(); await h.adapter.dispose(h.host, h.session.id);
    }
  });

  it('extends a short streamed delta to the observed request window when unstreamed tool args or reasoning follow', async () => {
    const { h, messages, unsubscribe } = await metering();
    await h.send('cmd-unstreamed-tail');
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const emit = (method: string, params: Record<string, unknown>) => h.transport!.emitNativeNotification(method, { threadId: 'native-thread', turnId: 'turn-1', ...params });
    try {
      emit('turn/started', { turn: { id: 'turn-1', startedAt: start / 1_000 } });
      // Model thinks for 4s without deltas, streams a 4ms message burst, then generates tool args for 6s.
      clock.mockReturnValue(start + 4_000);
      emit('item/agentMessage/delta', { itemId: 'msg-1', delta: 'Running ' });
      clock.mockReturnValue(start + 4_004);
      emit('item/agentMessage/delta', { itemId: 'msg-1', delta: 'tool.' });
      clock.mockReturnValue(start + 10_000);
      emit('item/started', { item: { type: 'commandExecution', id: 'tool-1', command: 'ls', status: 'inProgress' } });
      emit('thread/tokenUsage/updated', { tokenUsage: { last: { outputTokens: 500, reasoningOutputTokens: 300 }, total: { outputTokens: 500, reasoningOutputTokens: 300 } } });
      clock.mockReturnValue(start + 70_000);
      emit('item/completed', { item: { type: 'commandExecution', id: 'tool-1', command: 'ls', status: 'completed', exitCode: 0 } });
      h.transport!.finishTurn('turn-1', 'completed');
      const settled = messages.flatMap(message => message.type === 'metrics' && !message.metrics.live ? [message.metrics] : []).at(-1);
      expect(settled).toMatchObject({ outputTokens: 500, durationMs: 10_000, window: 'observed' });
    } finally {
      clock.mockRestore(); unsubscribe(); await h.adapter.dispose(h.host, h.session.id);
    }
  });

  it('does not charge an unannounced subAgentActivity wait to parent model generation', async () => {
    const { h, messages, unsubscribe } = await metering();
    await h.send('cmd-subagent-wait');
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const emit = (method: string, params: Record<string, unknown>) => h.transport!.emitNativeNotification(method, { threadId: 'native-thread', turnId: 'turn-1', ...params });
    try {
      emit('turn/started', { turn: { id: 'turn-1', startedAt: start / 1_000 } });
      clock.mockReturnValue(start + 10_000);
      emit('item/completed', { item: { type: 'reasoning', id: 'rs-1', summary: [] } });
      // Subagent runs for 20 minutes and delivers only item/completed without item/started.
      clock.mockReturnValue(start + 1_210_000);
      emit('item/completed', { item: { type: 'subAgentActivity', id: 'call-sub-1', kind: 'started', agentThreadId: 'child-1' } });
      emit('thread/tokenUsage/updated', { tokenUsage: { last: { outputTokens: 500, reasoningOutputTokens: 400 }, total: { outputTokens: 500, reasoningOutputTokens: 400 } } });
      h.transport!.finishTurn('turn-1', 'completed');
      const settled = messages.flatMap(message => message.type === 'metrics' && !message.metrics.live ? [message.metrics] : []).at(-1);
      expect(settled).toMatchObject({ outputTokens: 500, durationMs: 10_000, window: 'observed' });
    } finally {
      clock.mockRestore(); unsubscribe(); await h.adapter.dispose(h.host, h.session.id);
    }
  });
});
