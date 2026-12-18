import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexBackendAdapter, type CodexSessionRuntime, DatabaseSync, Journal, JournalLaneWriter, type NativeStatus, codexConfig, codexFlavor, pullLane, traexFlavor, prime, makeHarness, makeBinding, waitFor, hooksOf, unmaterializedHistory, missingCurrentRollout, emptyHistory, emptyLineage, emptyMetadata, fakeProbe } from '../../../../../tests/helpers/codex-backend-harness.js';
beforeEach(() => { vi.spyOn(codexConfig, 'probeAppServer').mockResolvedValue(fakeProbe); });
afterEach(() => { vi.restoreAllMocks(); });

describe('Codex native protocol controls', () => {

  it('keeps a newly created empty thread ready without hiding genuine or foreign history failures', async () => {
    const h = makeHarness();
    const endpoint = h.registerEndpoint('unix:///fake-codex-1.sock');
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    endpoint.setTurnsListError(unmaterializedHistory);
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const runtime = await (h.adapter as unknown as { ensureRuntime(...args: unknown[]): Promise<CodexSessionRuntime> }).ensureRuntime(h.host, h.session, h.project, h.profile);
      expect(h.adapter.status(h.host, h.session).history?.state).toBe('ready');
      now += 120_000;
      for (const error of [unmaterializedHistory, missingCurrentRollout(), emptyHistory, emptyLineage, emptyMetadata]) {
        endpoint.setTurnsListError(error);
        endpoint.setLegacyTurnsError(typeof error === 'string' ? error : undefined);
        expect((await prime(h)).status.history?.state).toBe('ready');
        expect((await runtime.turnsPage({ threadId: 'native-thread', limit: 3, sortDirection: 'desc' }))?.data).toEqual([]);
      }
      await expect(runtime.turnsPage({ threadId: 'foreign-thread', limit: 3, sortDirection: 'desc' })).rejects.toThrow('failed to load thread history');
      for (const error of ['permission denied', 'failed to read thread: thread-store internal error: failed to read session metadata for rollout /tmp/pending.jsonl',
        missingCurrentRollout('foreign-thread'), missingCurrentRollout('native-thread', -32603)]) {
        const message = typeof error === 'string' ? error : error.message;
        endpoint.setTurnsListError(error);
        endpoint.setLegacyTurnsError(message);
        expect((await prime(h)).status.history).toMatchObject({ state: 'error', message });
        await expect(runtime.turnsPage({ threadId: 'native-thread', limit: 3, sortDirection: 'desc' })).rejects.toThrow(message);
      }
      // codex-cli 0.166 answers every read of a new thread after the first under this name.
      endpoint.setTurnsListError('list_turns is not supported yet');
      endpoint.setLegacyTurnsError('list_turns is not supported yet');
      expect((await prime(h)).status.history?.state).toBe('ready');
      expect((await runtime.turnsPage({ threadId: 'native-thread', limit: 3, sortDirection: 'desc' }))?.data).toEqual([]);
    } finally { await h.adapter.close(h.host); }
  });

  it.each(['workbench', 'TUI'] as const)('bounds first-message history preparation from %s and automatically recovers', async (source) => {
    const h = makeHarness();
    const endpoint = h.registerEndpoint('unix:///fake-codex-1.sock');
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    endpoint.setTurnsListError(emptyMetadata);
    endpoint.setLegacyTurnsError(emptyMetadata);
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const runtime = await (h.adapter as unknown as { ensureRuntime(...args: unknown[]): Promise<CodexSessionRuntime> }).ensureRuntime(h.host, h.session, h.project, h.profile);
      const request = { threadId: 'native-thread', limit: 3, sortDirection: 'desc' as const };
      now += 600_000;
      if (source === 'workbench') await h.send('first-message');
      else h.transport!.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'turn-1' } });
      expect((await prime(h)).status.history?.state).toBe('loading');
      expect(await runtime.turnsPage(request)).toBeUndefined();
      endpoint.setTurnsListError(missingCurrentRollout());
      now += 30_000;
      h.transport!.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'turn-1' } });
      expect((await prime(h)).status.history?.state).toBe('loading');
      now += 30_001;
      expect((await prime(h)).status.history?.state).toBe('error');
      await expect(runtime.turnsPage(request)).rejects.toThrow('missing current rollout');

      endpoint.setTurnsListAvailable(true);
      endpoint.setTurns([{ id: 'turn-1', status: 'completed', items: [{ type: 'userMessage', id: 'user-first', content: [{ type: 'text', text: 'First message' }] }] }]);
      const recovered = (await prime(h)).status;
      expect(recovered.history?.state).toBe('ready');
      expect(recovered.notice).toBeUndefined();
      expect(recovered.noticeLevel).toBeUndefined();
      // A read of actual turns permanently ends new-thread grace, even within a later turn.
      endpoint.setTurnsListAvailable(false);
      h.transport!.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'turn-2' } });
      expect((await prime(h)).status.history?.state).toBe('error');
      await expect(runtime.turnsPage(request)).rejects.toThrow('missing current rollout');
    } finally { await h.adapter.close(h.host); }
  });

  it('reads a first turn still starting as pending, though codex-cli 0.166 names it an unsupported reader', async () => {
    const h = makeHarness();
    const endpoint = h.registerEndpoint('unix:///fake-codex-1.sock');
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      endpoint.setTurnsListError('paginated_threads is not supported yet');
      endpoint.setLegacyTurnsError('list_turns is not supported yet');
      await h.send('first-message');
      expect((await prime(h)).status.history?.state).toBe('loading');
      now += 60_001;
      expect((await prime(h)).status.history?.state).toBe('error');
    } finally { await h.adapter.close(h.host); }
  });

  it('does not infer empty history after recreating a runtime for an existing thread', async () => {
    const h = makeHarness();
    const endpoint = h.registerEndpoint('unix:///fake-codex-1.sock');
    endpoint.setTurnsListError(unmaterializedHistory);
    let restarted: CodexBackendAdapter | undefined;
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      await h.adapter.close(h.host);
      restarted = new CodexBackendAdapter(h.factory);
      await restarted.openOrResume(h.host, h.session, h.project, h.profile);
      expect(restarted.status(h.host, h.session).history?.state).toBe('error');
      const runtime = await (restarted as unknown as { ensureRuntime(...args: unknown[]): Promise<CodexSessionRuntime> }).ensureRuntime(h.host, h.session, h.project, h.profile);
      const request = { threadId: 'native-thread', limit: 3, sortDirection: 'desc' as const };
      await expect(runtime.turnsPage(request)).rejects.toThrow('not materialized');
      endpoint.setTurnsListError(emptyMetadata);
      endpoint.setLegacyTurnsError(emptyMetadata);
      expect((await prime({ ...h, adapter: restarted })).status.history?.state).toBe('error');
      await expect(runtime.turnsPage(request)).rejects.toThrow('is empty');
      endpoint.setTurnsListError(missingCurrentRollout());
      expect((await prime({ ...h, adapter: restarted })).status.history?.state).toBe('error');
      await expect(runtime.turnsPage(request)).rejects.toThrow('missing current rollout');
      endpoint.setTurnsListError('list_turns is not supported yet');
      endpoint.setLegacyTurnsError('list_turns is not supported yet');
      expect((await prime({ ...h, adapter: restarted })).status.history?.state).toBe('error');
      endpoint.setTurnsListAvailable(true);
      const recovered = (await prime({ ...h, adapter: restarted })).status;
      expect(recovered.history?.state).toBe('ready');
      expect(recovered.notice).toBeUndefined();
      expect(recovered.noticeLevel).toBeUndefined();
    } finally { await restarted?.close(h.host); await h.adapter.close(h.host); }
  });

  it.each([
    { rpcError: true, nativeStarted: false },
    { rpcError: false, nativeStarted: false },
    { rpcError: true, nativeStarted: true },
  ])('keeps rejected first input empty only without execution evidence ($rpcError, $nativeStarted)', async ({ rpcError, nativeStarted }) => {
    const h = makeHarness();
    const endpoint = h.registerEndpoint('unix:///fake-codex-1.sock');
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    endpoint.setTurnsListError(emptyMetadata);
    endpoint.setLegacyTurnsError(emptyMetadata);
    let release = () => {};
    let sending: Promise<unknown> | undefined;
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const runtime = await (h.adapter as unknown as { ensureRuntime(...args: unknown[]): Promise<CodexSessionRuntime> }).ensureRuntime(h.host, h.session, h.project, h.profile);
      const transport = h.transport!;
      const original = transport.request.bind(transport);
      let announce = () => {};
      const entered = new Promise<void>(resolve => { announce = resolve; });
      const wait = new Promise<void>(resolve => { release = resolve; });
      vi.spyOn(transport, 'request').mockImplementation(async (method, input) => {
        if (method !== 'turn/start') return original(method, input);
        announce();
        await wait;
        throw Object.assign(new Error('First input was not acknowledged'), rpcError ? { rpcError: true, rpcCode: -32600 } : {});
      });
      sending = h.send('rejected-first').catch(error => error);
      await entered;
      const request = { threadId: 'native-thread', limit: 3, sortDirection: 'desc' as const };
      expect((await prime(h)).status.history?.state).toBe('loading');
      expect(await runtime.turnsPage(request)).toBeUndefined();
      if (nativeStarted) transport.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'native-first' } });
      release();
      expect(await sending).toBeInstanceOf(Error);
      now += 60_001;
      if (rpcError && !nativeStarted) {
        expect((await prime(h)).status.history?.state).toBe('ready');
        expect((await runtime.turnsPage(request))?.data).toEqual([]);
      } else {
        expect((await prime(h)).status.history?.state).toBe('error');
        await expect(runtime.turnsPage(request)).rejects.toThrow('is empty');
      }
    } finally { release(); await sending; await h.adapter.close(h.host); }
  });

  it('does not let an older initialization read overwrite concurrently materialized history', async () => {
    const h = makeHarness();
    const endpoint = h.registerEndpoint('unix:///fake-codex-1.sock');
    endpoint.setTurnsListError(emptyMetadata);
    endpoint.setLegacyTurnsError(emptyMetadata);
    let release = () => {};
    let oldRead: ReturnType<typeof prime> | undefined;
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const runtime = await (h.adapter as unknown as { ensureRuntime(...args: unknown[]): Promise<CodexSessionRuntime> }).ensureRuntime(h.host, h.session, h.project, h.profile);
      const transport = h.transport!;
      transport.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'turn-1' } });
      const original = transport.request.bind(transport);
      let hold = true;
      let announce = () => {};
      const entered = new Promise<void>(resolve => { announce = resolve; });
      const wait = new Promise<void>(resolve => { release = resolve; });
      vi.spyOn(transport, 'request').mockImplementation(async (method, input) => {
        if (method === 'thread/turns/list' && hold) {
          hold = false;
          announce();
          await wait;
          throw new Error(emptyMetadata);
        }
        return original(method, input);
      });
      oldRead = prime(h);
      await entered;
      const request = { threadId: 'native-thread', limit: 3, sortDirection: 'desc' as const };
      const turns = [{ id: 'turn-1', status: 'inProgress', items: [{ type: 'userMessage', id: 'user-first', content: [{ type: 'text', text: 'First message' }] }] }];
      endpoint.setTurnsListAvailable(true);
      endpoint.setTurns(turns);
      expect((await runtime.turnsPage(request))?.data).toEqual(turns);
      release();
      expect((await oldRead).status.history?.state).not.toBe('error');
      // Only the request that started during initialization can tolerate its stale response.
      endpoint.setTurnsListAvailable(false);
      expect((await prime(h)).status.history?.state).toBe('error');
      await expect(runtime.turnsPage(request)).rejects.toThrow('is empty');
      endpoint.setTurnsListAvailable(true);
      expect((await prime(h)).status.history?.state).toBe('ready');
    } finally { release(); await oldRead; await h.adapter.close(h.host); }
  });

  it.each([
    { metadataError: emptyMetadata, initializing: true },
    { metadataError: unmaterializedHistory, initializing: true },
    { metadataError: emptyMetadata.replace('thread native-thread:', 'thread foreign-thread:'), initializing: false },
    { metadataError: 'permission denied', initializing: false },
  ])('classifies first-turn metadata lag without masking unrelated errors ($initializing: $metadataError)', async ({ metadataError, initializing }) => {
    const h = makeHarness();
    const endpoint = h.registerEndpoint('unix:///fake-codex-1.sock');
    endpoint.setTurnsListError(emptyMetadata);
    endpoint.setLegacyTurnsError(emptyMetadata);
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      endpoint.setTurnsListAvailable(true);
      endpoint.setTurns([{ id: 'turn-1', status: 'inProgress', items: [{ type: 'userMessage', id: 'user-first', content: [{ type: 'text', text: 'First message' }] }] }]);
      const transport = h.transport!;
      const original = transport.request.bind(transport);
      vi.spyOn(transport, 'request').mockImplementation(async (method, input) => {
        if (method === 'thread/read' && (input as { includeTurns?: boolean })?.includeTurns === false) throw new Error(metadataError);
        return original(method, input);
      });
      // The turn page and its subsequent metadata request belong to one initialization read.
      expect((await prime(h)).status.history?.state).toBe(initializing ? 'ready' : 'error');
      // A later read starts after real history was observed, so it cannot reuse initialization grace.
      expect((await prime(h)).status.history).toMatchObject({ state: 'error', message: metadataError });
    } finally { await h.adapter.close(h.host); }
  });

  it.each(['list_turns', 'paginated_threads'])('reads legacy history when %s is unavailable and preserves legacy read failures', async capability => {
    const h = makeHarness();
    const endpoint = h.registerEndpoint('unix:///fake-codex-1.sock');
    endpoint.setTurnsListError(`${capability} is not supported yet`);
    const turns = [{ id: 'turn-1', status: 'completed', items: [{ type: 'userMessage', id: 'user-first', content: [{ type: 'text', text: 'First message' }] }] }];
    endpoint.setTurns(turns);
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      expect(h.adapter.status(h.host, h.session).history?.state).toBe('ready');
      const runtime = await (h.adapter as unknown as { ensureRuntime(...args: unknown[]): Promise<CodexSessionRuntime> }).ensureRuntime(h.host, h.session, h.project, h.profile);
      expect((await runtime.turnsPage({ threadId: 'native-thread', limit: 3, sortDirection: 'desc' }))?.data).toEqual(turns);
      endpoint.setLegacyTurnsError('permission denied');
      expect((await prime(h)).status.history).toMatchObject({ state: 'error', message: 'permission denied' });
    } finally { await h.adapter.close(h.host); }
  });

  it('logs a history failure once per transition without leaking provider credentials', async () => {
    const h = makeHarness();
    const endpoint = h.registerEndpoint('unix:///fake-codex-1.sock');
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      endpoint.setTurnsListError('permission denied: Bearer very-secret-bearer-token-987');
      await prime(h);
      await prime(h);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenLastCalledWith('[codex-history]', JSON.stringify({
        sessionId: h.session.id, nativeThreadId: 'native-thread', backendId: 'codex', message: 'permission denied: Bearer [redacted]',
      }));
      endpoint.setTurnsListAvailable(true);
      expect((await prime(h)).status.history?.state).toBe('ready');
      endpoint.setTurnsListAvailable(false);
      await prime(h);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally { await h.adapter.close(h.host); }
  });

  it.each([codexFlavor, traexFlavor])('offers login after a structured $label authorization failure', async flavor => {
    const h = makeHarness({ flavor });
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      await h.send('cmd-unauthorized');
      h.transport!.finishTurn('turn-1', 'failed', { error: { message: 'Unauthorized', codexErrorInfo: 'unauthorized' } });
      const status = () => h.adapter.status(h.host, h.session);
      expect(status().requiredAction).toEqual({ reason: 'login', target: 'provider' });
      expect(status().notice).toContain(`${flavor.command} login`);
      h.transport!.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'turn-2', status: 'inProgress', items: [] } });
      expect(status().requiredAction).toBeUndefined();
    } finally { await h.adapter.close(h.host); }
  });

  it('keeps thread errors separate from history and clears only the recovered diagnostic', async () => {
    const h = makeHarness();
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      h.transport!.setThreadStatus('systemError');
      h.transport!.emitNativeNotification('thread/status/changed', { threadId: 'native-thread', status: { type: 'systemError' } });
      const threadError = h.adapter.status(h.host, h.session).notice;
      expect(threadError).toContain('thread-level system error');
      h.transport!.setTurnsListError('permission denied');
      expect((await prime(h)).status).toMatchObject({ notice: threadError, history: { state: 'error', message: 'permission denied' } });
      h.transport!.setTurnsListAvailable(true);
      expect((await prime(h)).status).toMatchObject({ notice: threadError, history: { state: 'ready' } });
      h.transport!.setSubagentThread('error-child', { turns: [{ id: 'child-turn', status: 'inProgress', items: [] }] });
      h.transport!.emitNativeNotification('item/started', { threadId: 'native-thread', turnId: 'parent-turn', item: { type: 'collabAgentToolCall', id: 'spawn-error-child', tool: 'spawnAgent', receiverThreadIds: ['error-child'], agentsStates: { 'error-child': { status: 'running' } } } });
      h.transport!.emitNativeNotification('turn/completed', { threadId: 'error-child', turn: { id: 'child-turn', status: 'completed', items: [] } });
      expect(h.adapter.status(h.host, h.session).notice).toBe(threadError);
      h.transport!.emitNativeNotification('model/loopDetectedRecovering', { threadId: 'native-thread' });
      expect(h.adapter.status(h.host, h.session).notice).toBe(threadError);
      h.transport!.emitNativeNotification('thread/status/changed', { threadId: 'native-thread', status: { type: 'idle' } });
      expect(h.adapter.status(h.host, h.session).notice).toBeUndefined();
      h.transport!.emitNativeNotification('model/loopDetectedRecovering', { threadId: 'native-thread' });
      const recovery = h.adapter.status(h.host, h.session).notice;
      expect(recovery).toContain('retrying');
      h.transport!.emitNativeNotification('thread/status/changed', { threadId: 'native-thread', status: { type: 'active' } });
      expect(h.adapter.status(h.host, h.session).notice).toBe(recovery);
      h.transport!.emitNativeNotification('thread/status/changed', { threadId: 'native-thread', status: { type: 'systemError' } });
      h.transport!.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'recovered-turn', status: 'inProgress', items: [] } });
      expect(h.adapter.status(h.host, h.session).notice).toBeUndefined();
    } finally { await h.adapter.close(h.host); }
  });

  it.each([codexFlavor, traexFlavor])('keeps $label’s unfinished turn through thread errors and idle reports until its own end arrives', async flavor => {
    const h = makeHarness({ flavor });
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      await h.send('thread-recovery');
      h.transport!.setTurns([{ id: 'turn-1', status: 'inProgress', items: [] }]);
      for (const type of ['systemError', 'idle'] as const) {
        h.transport!.setThreadStatus(type);
        h.transport!.emitNativeNotification('thread/status/changed', { threadId: 'native-thread', status: { type } });
        expect(h.adapter.status(h.host, h.session)).toMatchObject({ phase: 'busy', activeTurn: { turnId: 'turn-1' } });
        h.transport!.emitNativeNotification('item/agentMessage/delta', { threadId: 'native-thread', turnId: 'turn-1', itemId: 'answer', delta: 'Continuing.' });
        expect((await prime(h)).status).toMatchObject({ phase: 'busy', activeTurn: { turnId: 'turn-1' } });
      }
      const completed = { id: 'turn-1', status: 'completed', items: [] };
      h.transport!.setTurns([completed]);
      h.transport!.finishTurn('turn-1', 'completed', completed);
      expect(h.adapter.status(h.host, h.session).phase).toBe('idle');
      expect(h.adapter.status(h.host, h.session).activeTurn).toBeUndefined();
      h.transport!.emitNativeNotification('item/agentMessage/delta', { threadId: 'native-thread', turnId: 'turn-1', itemId: 'answer', delta: 'Late output.' });
      expect(h.adapter.status(h.host, h.session).phase).toBe('idle');
      expect(h.adapter.status(h.host, h.session).activeTurn).toBeUndefined();
    } finally { await h.adapter.close(h.host); }
  });

  it.each(['turn-first', 'thread-first'])('lets the current root failure own its error in %s notification order', async order => {
    const h = makeHarness();
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      await h.send('cmd-failed');
      const failed = {
        id: 'turn-1', status: 'failed', error: { message: 'Task runtime is unavailable' },
        items: [{ type: 'userMessage', id: 'failed-user', clientId: 'cmd-failed', content: [{ type: 'text', text: 'Inspect this project' }] }],
      };
      h.transport!.setTurns([failed]);
      h.transport!.setThreadStatus('systemError');
      const threadError = () => h.transport!.emitNativeNotification('thread/status/changed', { threadId: 'native-thread', status: { type: 'systemError' } });
      if (order === 'thread-first') {
        threadError();
        expect(h.adapter.status(h.host, h.session).notice).toContain('thread-level system error');
      }
      h.transport!.finishTurn(failed.id, 'failed', failed);
      if (order === 'turn-first') threadError();
      expect(h.adapter.status(h.host, h.session)).toMatchObject({ phase: 'idle' });
      expect(h.adapter.status(h.host, h.session).notice).toBeUndefined();
      expect(h.adapter.status(h.host, h.session).noticeLevel).toBeUndefined();
      // Recovered history can repeat both facts without projecting a second error channel.
      expect((await prime(h)).status.notice).toBeUndefined();
      h.transport!.emitNativeNotification('model/loopDetectedRecovering', { threadId: 'native-thread' });
      expect(h.adapter.status(h.host, h.session).notice).toContain('retrying');
    } finally { await h.adapter.close(h.host); }
  });

  it('tracks the current turn from a completed answer through a retry to its own end', async () => {
    const h = makeHarness();
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      await h.send('cmd-retrying');
      const transport = h.transport!;
      const native = { threadId: 'native-thread', turnId: 'turn-1' };
      const status = () => h.adapter.status(h.host, h.session);
      const answer = { type: 'agentMessage', id: 'first-answer', phase: 'final_answer', text: 'A complete answer.' };
      transport.emitNativeNotification('error', { threadId: native.threadId, willRetry: true, error: { message: 'Legacy provider retry' } });
      expect(status().notice).toBe('Legacy provider retry');
      expect(status().turnProgress).toBeUndefined();
      transport.emitNativeNotification('item/started', { ...native, item: { ...answer, text: '' } });
      expect(status().notice).toBeUndefined();
      expect(status().turnProgress).toBeUndefined();
      transport.emitNativeNotification('item/completed', { ...native, item: { ...answer, phase: null } });
      expect(status()).toMatchObject({
        phase: 'busy', turnProgress: { turnId: 'turn-1', kind: 'awaiting_turn_end' },
      });
      transport.emitNativeNotification('item/agentMessage/delta', { ...native, itemId: answer.id, delta: 'Replayed output' });
      expect(status().turnProgress?.kind).toBe('awaiting_turn_end');

      h.transport!.emitNativeNotification('error', {
        ...native,
        willRetry: true,
        error: { message: 'workspace routing discovery failed' },
      });
      expect(status()).toMatchObject({
        phase: 'busy',
        turnProgress: { turnId: 'turn-1', kind: 'retrying', detail: 'workspace routing discovery failed' },
        notice: 'workspace routing discovery failed',
        noticeLevel: 'warning',
      });
      transport.emitNativeNotification('item/completed', { ...native, item: answer });
      transport.emitNativeNotification('item/agentMessage/delta', { ...native, turnId: 'older-turn', itemId: 'older-answer', delta: 'Late output' });
      transport.finishTurn('older-turn', 'completed');
      transport.emitNativeNotification('turn/started', { threadId: native.threadId, turn: { id: 'older-turn' } });
      transport.finishTurn('older-cancelled-turn', 'interrupted');
      transport.emitNativeNotification('turn/started', { threadId: native.threadId, turn: { id: 'older-cancelled-turn' } });
      expect(status().activeTurn?.turnId).toBe('turn-1');
      expect(status().turnProgress?.kind).toBe('retrying');
      expect(status().notice).toBe('workspace routing discovery failed');

      // Non-retrying terminal errors are owned by turn/completed, not duplicated into the notice.
      transport.emitNativeNotification('item/agentMessage/delta', {
        ...native,
        itemId: 'msg-1',
        delta: 'Recovered',
      });
      expect(status().notice).toBeUndefined();
      expect(status().turnProgress).toBeUndefined();
      transport.emitNativeNotification('error', {
        ...native,
        willRetry: false,
        error: { message: 'terminal failure' },
      });
      expect(status().notice).toBeUndefined();
      transport.emitNativeNotification('item/completed', { ...native, item: { ...answer, id: 'msg-1', text: 'Recovered' } });
      expect(status().turnProgress?.kind).toBe('awaiting_turn_end');
      transport.emitNativeNotification('item/commandExecution/outputDelta', { ...native, itemId: 'running-command', delta: 'Output' });
      expect(status().turnProgress).toBeUndefined();
      transport.finishTurn('turn-1', 'completed');
      expect(status().turnProgress).toBeUndefined();
      transport.emitNativeNotification('error', { ...native, willRetry: true, error: { message: 'Late retry' } });
      expect(status().turnProgress).toBeUndefined();
      expect(status().notice).toBeUndefined();
    } finally { await h.adapter.close(h.host); }
  });

  it.each([
    { outcome: 'completed', invalidated: false },
    { outcome: 'interrupted', invalidated: false },
    { outcome: 'interrupted', invalidated: true },
  ] as const)('applies $outcome history with concurrent progress only while current (invalidated: $invalidated)', async ({ outcome, invalidated }) => {
    const h = makeHarness();
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      await h.send('history-outcome');
      const transport = h.transport!;
      transport.setTurnsListAvailable(true);
      transport.setThreadStatus('idle');
      transport.setTurns([{ id: 'turn-1', status: outcome, items: [] }]);
      const checkpoint = outcome === 'completed' ? 'thread/turns/list' : 'thread/read';
      const request = transport.request.bind(transport);
      let injected = false;
      let progressAtRead: NativeStatus['turnProgress'];
      transport.request = async (method, params) => {
        if (!injected && method === checkpoint) {
          injected = true;
          const ids = { threadId: 'native-thread', turnId: 'turn-1' };
          if (invalidated) {
            // A different lifecycle state invalidates this read even if the foreground and
            // visible connection return to exactly the snapshot from which the read started.
            transport.emitNativeNotification('thread/status/changed', { threadId: ids.threadId, status: { type: 'systemError' } });
            transport.emitNativeNotification('thread/status/changed', { threadId: ids.threadId, status: { type: 'active' } });
          }
          if (outcome === 'completed') {
            transport.emitNativeNotification('item/completed', {
              ...ids, item: { type: 'agentMessage', id: 'final-answer', phase: 'final_answer', text: 'Ready' },
            });
          } else {
            transport.emitNativeNotification('error', { ...ids, willRetry: true, error: { message: 'Retrying request' } });
          }
          progressAtRead = h.adapter.status(h.host, h.session).turnProgress;
          if (outcome === 'completed') {
            transport.emitNativeNotification('item/commandExecution/outputDelta', { ...ids, itemId: 'continued-tool', delta: 'More output' });
            expect(h.adapter.status(h.host, h.session).turnProgress).toBeUndefined();
          }
        }
        return await request(method, params);
      };
      const { status } = await prime(h);
      expect(injected).toBe(true);
      expect(progressAtRead?.kind).toBe(outcome === 'completed' ? 'awaiting_turn_end' : 'retrying');
      if (invalidated) {
        expect(status).toMatchObject({ phase: 'busy', activeTurn: { turnId: 'turn-1' } });
      } else {
        expect(status.phase).toBe('idle');
        expect(status.activeTurn).toBeUndefined();
        expect(status.turnProgress).toBeUndefined();
        expect(status.notice).toBeUndefined();
      }
    } finally { await h.adapter.close(h.host); }
  });

  it('holds progress from the verified writer until its binding is published', async () => {
    let entered!: () => void;
    let release!: () => void;
    const binding = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const h = makeHarness({
      runtimeHooks: hooksOf('acme.route', {
        backendId: 'codex',
        prepare: async () => undefined,
        recover: async () => ({
          id: 'existing-sidecar', launchEnv: {},
          bindNative: async () => { entered(); await wait; },
          detach: () => undefined, stop: async () => undefined,
        }),
      }),
    });
    const endpoint = 'unix:///progress-binding.sock';
    const owner = h.registerEndpoint(endpoint);
    owner.setThreadStatus('active');
    owner.setTurnsListAvailable(true);
    h.session.nativeRuntime = { ...makeBinding(h, endpoint), attachment: { hook: 'acme.route', id: 'existing-sidecar' } };
    const opening = h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    try {
      await Promise.race([binding, opening.then(() => { throw new Error('Opened without binding the verified writer'); })]);
      const transport = h.transport!;
      const ids = { threadId: 'native-thread', turnId: 'native-turn' };
      const answer = { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'Ready' };
      transport.emitNativeNotification('turn/started', { threadId: ids.threadId, turn: { id: ids.turnId } });
      transport.emitNativeNotification('item/completed', { ...ids, item: answer });
      expect(h.adapter.status(h.host, h.session).turnProgress).toBeUndefined();
      owner.setTurns([{ id: ids.turnId, status: 'inProgress', items: [answer] }]);
      release();
      await opening;
      expect(h.adapter.status(h.host, h.session)).toMatchObject({
        connection: { state: 'connected' },
        turnProgress: { turnId: ids.turnId, kind: 'awaiting_turn_end' },
      });
    } finally {
      release();
      await opening.catch(() => undefined);
      await h.adapter.close(h.host);
    }
  });

  it('does not assign a new thread error to a failed root turn from before recovery', async () => {
    const h = makeHarness();
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      await h.send('cmd-old-failure');
      const failed = {
        id: 'turn-1', status: 'failed', error: { message: 'Old failure' },
        items: [{ type: 'userMessage', id: 'old-user', clientId: 'cmd-old-failure', content: [{ type: 'text', text: 'Inspect this project' }] }],
      };
      h.transport!.setTurns([failed]);
      h.transport!.setThreadStatus('systemError');
      h.transport!.finishTurn(failed.id, 'failed', failed);
      expect((await prime(h)).status.notice).toBeUndefined();
      for (const recovery of ['idle', 'active'] as const) {
        h.transport!.emitNativeNotification('thread/status/changed', { threadId: 'native-thread', status: { type: recovery } });
        h.transport!.emitNativeNotification('thread/status/changed', { threadId: 'native-thread', status: { type: 'systemError' } });
        expect(h.adapter.status(h.host, h.session).notice).toContain('thread-level system error');
        // Re-reading a mapped historical failure must not claim this independent thread error.
        expect((await prime(h)).status.notice).toContain('thread-level system error');
      }
    } finally { await h.adapter.close(h.host); }
  });

  it.each([codexFlavor, traexFlavor])('keeps a live $label writer through preference-only profile edits', async flavor => {
    const h = makeHarness({ flavor });
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const owner = h.transport!;
      const binding = h.session.nativeRuntime;
      Object.assign(h.profile.config, { name: 'New display name', defaultModel: 'new-default', isDefault: true, enabledModels: ['new-default'] });
      await h.send('after-preference-edit');
      expect(h.transport).toBe(owner);
      expect(h.factoryCalls).toHaveLength(1);
      expect(owner.disposed).toBe(false);
      expect(owner.lastParams('turn/start')).toBeDefined();
      expect(h.session.nativeRuntime).toEqual(binding);
    } finally { await h.adapter.close(h.host); }
  });

  it.each([codexFlavor, traexFlavor])('migrates a legacy builtin $label binding after saving profile defaults', async flavor => {
    const h = makeHarness({ flavor });
    let restarted: CodexBackendAdapter | undefined;
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const owner = h.transport!;
      const nativeSessionId = h.session.nativeSessionId;
      h.session.nativeRuntime = makeBinding(h, owner.remoteAddress);
      const legacy = h.session.nativeRuntime.fingerprint;
      await h.adapter.close(h.host);
      Object.assign(h.profile.config, { id: 'local', backendId: flavor.id, name: flavor.profileName, defaultModel: 'new-default', isDefault: true });
      restarted = new CodexBackendAdapter(h.factory, flavor);
      const opened = await restarted.openOrResume(h.host, h.session, h.project, h.profile);
      expect(opened.status?.connection?.state).toBe('connected');
      expect(opened.nativeSessionId).toBe(nativeSessionId);
      expect(h.factoryCalls.at(-1)?.remoteAddress).toBe(owner.remoteAddress);
      expect(h.session.nativeRuntime?.address).toBe(owner.remoteAddress);
      expect(h.session.nativeRuntime?.fingerprint).toBe(codexConfig.runtimeFingerprintFor(h.project, h.profile, flavor));
      expect(h.session.nativeRuntime?.fingerprint).not.toBe(legacy);
      expect(owner.detached).toBe(true);
      expect(owner.disposed).toBe(false);
    } finally { await restarted?.close(h.host); await h.adapter.close(h.host); }
  });

  it('reconnects to the same persisted native writer after the web service closes', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const nativeSessionId = h.session.nativeSessionId;
    const binding = h.session.nativeRuntime!;
    const before = h.transport!;
    expect(binding.address).toBe(before.remoteAddress);
    expect(binding.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    await h.adapter.close(h.host);
    expect(before.detached).toBe(true);
    expect(before.disposed).toBe(false);

    const restarted = new CodexBackendAdapter(h.factory);
    const opened = await restarted.openOrResume(h.host, h.session, h.project, h.profile);
    expect(h.factoryCalls.at(-1)?.remoteAddress).toBe(binding.address);
    expect(opened.nativeSessionId).toBe(nativeSessionId);
    await restarted.close(h.host);
  });

  it.each(['ENOENT', 'ECONNREFUSED'])('starts a replacement only when the saved socket is unreachable with %s', async code => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.adapter.close(h.host);
    const savedBinding = h.session.nativeRuntime!;
    h.factoryErrors.push(Object.assign(new Error('Native socket is gone'), { code }));
    const restarted = new CodexBackendAdapter(h.factory);
    await restarted.openOrResume(h.host, h.session, h.project, h.profile);
    const reconnectCalls = h.factoryCalls.slice(1);
    expect(reconnectCalls.some(options => options.remoteAddress === savedBinding.address)).toBe(true);
    expect(reconnectCalls.some(options => options.remoteAddress === undefined)).toBe(true);
    expect(h.transport?.remoteAddress).toBe(h.session.nativeRuntime?.address);
    expect(h.transport?.remoteAddress).not.toBe(savedBinding.address);
    expect(h.transport?.lastParams('thread/resume')?.threadId).toBe('native-thread');
    await restarted.close(h.host);
  });

  it('recovers the same thread and sends once when reconnect races the old terminal cleanup', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const owner = h.transport!;
    h.setTerminalEndpoint(owner.remoteAddress);
    const terminal = await h.host.terminal.get(h.session.terminalId!);
    const stop = vi.spyOn(h.host.terminal, 'stop').mockImplementation(async () => {
      vi.spyOn(h.host.terminal, 'get').mockResolvedValue({ ...terminal, state: 'exited' });
    });
    let confirm!: (gone: boolean) => void;
    const confirmExit = vi.fn(() => new Promise<boolean>(resolve => { confirm = resolve; }));
    Object.assign(owner, { confirmProcessExit: confirmExit });
    owner.disconnect();
    h.factoryErrors.push(Object.assign(new Error('socket gone'), { code: 'ENOENT' }));
    const sending = expect(h.send('continue')).resolves.toBeUndefined();
    await vi.waitFor(() => expect(confirmExit).toHaveBeenCalledOnce());
    expect(stop).not.toHaveBeenCalled();
    expect(h.dispatchFences).toHaveLength(0);
    confirm(true);
    await sending;
    expect(stop).toHaveBeenCalledOnce();
    expect(h.factoryCalls.map(call => call.remoteAddress)).toEqual([undefined, owner.remoteAddress, undefined]);
    expect(h.transport!.lastParams('thread/resume')?.threadId).toBe('native-thread');
    expect(h.transport!.requestParams.filter(call => call.method === 'turn/start')).toHaveLength(1);
    expect(h.dispatchFences).toHaveLength(1);
    await h.adapter.close(h.host);
  });

  it.each(['alive', 'unverified', 'changed'])('blocks replacement when the owner is %s', async state => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const owner = h.transport!;
    h.setTerminalEndpoint(owner.remoteAddress);
    const stop = vi.spyOn(h.host.terminal, 'stop');
    if (state !== 'unverified') Object.assign(owner, { confirmProcessExit: async () => {
      if (state === 'changed') h.setTerminalEndpoint('unix:///another-owner.sock');
      return state === 'changed';
    } });
    owner.disconnect();
    h.factoryErrors.push(Object.assign(new Error('socket gone'), { code: 'ENOENT' }));
    await expect(h.send('continue')).rejects.toMatchObject({ code: 'NATIVE_ENDPOINT_CONFLICT', message: 'socket gone' });
    expect(stop).not.toHaveBeenCalled();
    expect(h.factoryCalls).toHaveLength(2);
    expect(h.dispatchFences).toHaveLength(0);
    await h.adapter.close(h.host);
  });

  it('keeps one cold history reader while the saved socket stays unreachable', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.adapter.close(h.host);
    const savedBinding = h.session.nativeRuntime!;
    let spawned = 0;
    const restarted = new CodexBackendAdapter(async options => {
      if (options.remoteAddress === savedBinding.address) throw Object.assign(new Error('Native socket is gone'), { code: 'ENOENT' });
      if (options.remoteAddress === undefined) spawned += 1;
      return await h.factory(options);
    });
    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = JournalLaneWriter.open(journal, h.session.id);
    const source = restarted.transcript(h.host, h.session, h.profile);
    // Each backstop read asks for a reader again; the dead binding must not look like a new owner.
    for (let pulls = 0; pulls < 3; pulls += 1) await pullLane(source, writer, new AbortController().signal);
    expect(spawned).toBe(1);
    expect(h.transport?.disposed).toBe(false);
    expect(h.session.nativeRuntime?.address).toBe(savedBinding.address);
    await restarted.close(h.host);
  });

  it('does not create another writer when an existing server rejects the protocol', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.adapter.close(h.host);
    const calls = h.factoryCalls.length;
    h.factoryErrors.push(new Error('Server is draining; retry after reconnecting'));
    const restarted = new CodexBackendAdapter(h.factory);
    await expect(restarted.openOrResume(h.host, h.session, h.project, h.profile)).rejects.toThrow('Server is draining');
    expect(h.factoryCalls).toHaveLength(calls + 1);
    expect(h.factoryCalls.at(-1)?.remoteAddress).toBe(h.session.nativeRuntime?.address);
    await restarted.close(h.host);
  });

  it('keeps a verified writer usable through profile edits and service restarts without relabelling its launch', async () => {
    const h = makeHarness();
    h.profile.config.apiEndpoint = 'https://old.example';
    h.profile.config.apiKey = 'old-test-key';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const binding = h.session.nativeRuntime;
    const owner = h.transport!;
    const previousProfile = structuredClone(h.profile);
    h.profile.config.apiEndpoint = 'https://new.example/v1';
    h.profile.config.apiKey = 'new-test-key';
    await h.send('after-api-edit');
    expect(h.transport).toBe(owner);
    expect(owner.disposed).toBe(false);
    expect(h.adapter.status(h.host, h.session)).toMatchObject({ profilePending: true, connection: { state: 'connected' } });
    expect(h.session.nativeRuntime).toEqual(binding);
    expect(h.adapter.status(h.host, h.session).activeTurn).toMatchObject({ nativeSessionId: 'native-thread', turnId: 'turn-1' });
    owner.finishTurn('turn-1', 'completed');
    await h.adapter.close(h.host);
    const restarted = new CodexBackendAdapter(h.factory);
    try {
      const opened = await restarted.openOrResume(h.host, h.session, h.project, h.profile);
      expect(opened.status).toMatchObject({ profilePending: true, connection: { state: 'connected' } });
      expect(h.transport?.remoteAddress).toBe(binding?.address);
      expect(h.transport?.lastParams('thread/resume')?.threadId).toBe('native-thread');
      expect(h.session.nativeRuntime).toEqual(binding);
      const restored = await restarted.openOrResume(h.host, h.session, h.project, previousProfile);
      expect(restored.status?.profilePending).toBeUndefined();
      expect(restored.status?.connection?.state).toBe('connected');
    } finally { await restarted.close(h.host); }
  });

  it('recovers an old binding after an API edit only with evidence of its original thread and workspace', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const binding = h.session.nativeRuntime!;
    delete binding.scopeFingerprint;
    await h.adapter.close(h.host);
    h.profile.config.apiEndpoint = 'https://changed.example/v1';
    const restarted = new CodexBackendAdapter(h.factory);
    try {
      // The fixture supplies no cwd; a live socket alone proves no workspace ownership.
      const unverified = await restarted.openOrResume(h.host, h.session, h.project, h.profile);
      expect(unverified.status?.connection?.state).toBe('conflict');
      expect(h.session.nativeRuntime).toBe(binding);
      const restoredProfile = { ...h.profile, config: { executable: h.profile.config.executable } };
      const restored = await restarted.openOrResume(h.host, h.session, h.project, restoredProfile);
      expect(restored.status?.connection?.state).toBe('connected');
      expect(restored.status?.notice).toBeUndefined();
    } finally { await restarted.close(h.host); }
    h.session.nativeRuntime = binding;
    h.setTerminalEndpoint(binding.address);
    const verified = new CodexBackendAdapter(h.factory);
    try {
      const opened = await verified.openOrResume(h.host, h.session, h.project, h.profile);
      expect(opened.status).toMatchObject({ profilePending: true, connection: { state: 'connected' } });
      expect(h.session.nativeRuntime?.fingerprint).toBe(binding.fingerprint);
      expect(h.session.nativeRuntime?.scopeFingerprint).toBeDefined();
    } finally { await verified.close(h.host); }
  });

  it('reuses a verified terminal after restart without probing or launching the edited CLI', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.setTerminalEndpoint(h.transport!.remoteAddress);
    await h.adapter.close(h.host);
    h.profile.config.executable = '/missing-new-cli';
    vi.mocked(codexConfig.probeAppServer).mockRejectedValue(new Error('new CLI unavailable'));
    const restarted = new CodexBackendAdapter(h.factory);
    try {
      const opened = await restarted.openOrResume(h.host, h.session, h.project, h.profile);
      expect(opened.status).toMatchObject({ profilePending: true, connection: { state: 'connected' } });
      expect(opened.terminalId).toBe(h.session.terminalId);
    } finally { await restarted.close(h.host); }
  });

  it('applies changed launch settings only on explicit restart and does not repeat a completed restart', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const owner = h.transport!;
    const fingerprint = h.session.nativeRuntime!.fingerprint;
    await h.send('before-restart');
    h.profile.config.apiEndpoint = 'https://new.example/v1';
    // The original process owns the socket. Once disposed, probing that durable binding fails.
    const dispose = owner.dispose.bind(owner);
    owner.dispose = async () => { await dispose(); h.factoryErrors.push(Object.assign(new Error('gone'), { code: 'ENOENT' })); };
    try {
      const gate = h.deferEndpointRequest(owner.remoteAddress, 'thread/loaded/list');
      const opening = h.adapter.openOrResume(h.host, h.session, h.project, h.profile, { restartFingerprint: fingerprint, restartAddress: owner.remoteAddress });
      await gate.entered;
      const concurrent = h.adapter.openOrResume(h.host, h.session, h.project, h.profile, { restartFingerprint: fingerprint, restartAddress: owner.remoteAddress });
      gate.release();
      await waitFor(() => owner.lastParams('turn/interrupt') ? true : undefined);
      expect(owner.disposed).toBe(false);
      owner.finishTurn('turn-1', 'interrupted');
      const [opened, alsoOpened] = await Promise.all([opening, concurrent]);
      expect(alsoOpened.nativeSessionId).toBe(opened.nativeSessionId);
      expect(owner.disposed).toBe(true);
      expect(opened.nativeSessionId).toBe('native-thread');
      expect(opened.status?.profilePending).toBeUndefined();
      expect(h.session.nativeRuntime?.fingerprint).toBe(codexConfig.runtimeFingerprintFor(h.project, h.profile, codexFlavor));
      expect(h.factoryCalls.at(-1)?.args).toContain('openai_base_url="https://new.example/v1"');
      const replacement = h.transport!;
      const calls = h.factoryCalls.length;
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile, { restartFingerprint: fingerprint, restartAddress: owner.remoteAddress });
      expect(h.factoryCalls).toHaveLength(calls);
      expect(replacement.disposed).toBe(false);
      // The same configuration can belong to a later process. A delayed request for the old
      // address must not stop it even when its launch fingerprint matches again.
      h.session.nativeRuntime!.fingerprint = fingerprint;
      await h.adapter.close(h.host);
      const sameConfigOwner = new CodexBackendAdapter(h.factory);
      try {
        const continued = await sameConfigOwner.openOrResume(h.host, h.session, h.project, h.profile, { restartFingerprint: fingerprint, restartAddress: owner.remoteAddress });
        expect(continued.status?.profilePending).toBe(true);
        expect(h.transport?.remoteAddress).toBe(replacement.remoteAddress);
        expect(h.transport?.disposed).toBe(false);
      } finally { await sameConfigOwner.close(h.host); }
    } finally { await h.adapter.close(h.host); }
  });

  it('does not interrupt or stop a backend if its binding changes while restart verifies ownership', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const owner = h.transport!;
    const binding = h.session.nativeRuntime!;
    await h.send('before-stale-restart');
    h.profile.config.apiEndpoint = 'https://changed.example';
    const gate = h.deferEndpointRequest(owner.remoteAddress, 'thread/loaded/list');
    try {
      const opening = h.adapter.openOrResume(h.host, h.session, h.project, h.profile, { restartFingerprint: binding.fingerprint, restartAddress: binding.address });
      const rejected = expect(opening).rejects.toMatchObject({ code: 'NATIVE_LAUNCH_ABORTED' });
      await gate.entered;
      const replacementBinding = { ...binding, address: 'unix:///replacement-owner.sock' };
      h.session.nativeRuntime = replacementBinding;
      gate.release();
      await rejected;
      expect(owner.lastParams('turn/interrupt')).toBeUndefined();
      expect(owner.disposed).toBe(false);
      expect(h.session.nativeRuntime).toEqual(replacementBinding);
      expect(h.factoryCalls).toHaveLength(1);
    } finally { gate.release(); await h.adapter.close(h.host); }
  });

  it('keeps the original binding when an explicitly restarted replacement cannot resume', async () => {
    const h = makeHarness({ resumeError: 'cannot resume' });
    // Start has no resume; only the replacement will fail.
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const owner = h.transport!;
    const binding = h.session.nativeRuntime!;
    h.profile.config.apiEndpoint = 'https://changed.example';
    const dispose = owner.dispose.bind(owner);
    owner.dispose = async () => { await dispose(); h.factoryErrors.push(Object.assign(new Error('gone'), { code: 'ECONNREFUSED' })); };
    try {
      await expect(h.adapter.openOrResume(h.host, h.session, h.project, h.profile, { restartFingerprint: binding.fingerprint, restartAddress: binding.address })).rejects.toThrow('cannot resume');
      expect(h.session.nativeRuntime).toEqual(binding);
      expect(h.session.nativeSessionId).toBe('native-thread');
      expect(h.transport?.lastParams('turn/start')).toBeUndefined();
    } finally { await h.adapter.close(h.host); }
  });

  it('does not reuse a binding from a different workspace even when its socket is reachable', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.adapter.close(h.host);
    h.project.cwd = '/different/workspace';
    const restarted = new CodexBackendAdapter(h.factory);
    try {
      const opened = await restarted.openOrResume(h.host, h.session, h.project, h.profile);
      expect(opened.status?.connection?.state).toBe('conflict');
    } finally { await restarted.close(h.host); }
  });

  it('detaches a borrowed endpoint after an active-writer resume failure without disposing it', async () => {
    const h = makeHarness();
    const binding = makeBinding(h, 'unix:///borrowed-active-writer.sock');
    h.session.nativeSessionId = 'native-thread';
    h.session.cursorSessionId = 'native-thread';
    h.session.nativeRuntime = binding;
    h.registerEndpoint(binding.address).setResumeError('thread already has an active writer');

    const adapter = new CodexBackendAdapter(h.factory);
    await expect(adapter.openOrResume(h.host, h.session, h.project, h.profile)).rejects.toThrow(/active writer/i);
    expect(h.transport?.remoteAddress).toBe(binding.address);
    expect(h.transport?.detached).toBe(true);
    expect(h.transport?.disposed).toBe(false);
    expect(h.session.nativeRuntime).toBe(binding);
    await adapter.close(h.host);
  });

  it('disposes an owned fallback after resume fails and keeps the previous endpoint binding', async () => {
    const h = makeHarness({ resumeError: 'thread already has an active writer' });
    const binding = makeBinding(h, 'unix:///stale-saved-endpoint.sock');
    h.session.nativeSessionId = 'native-thread';
    h.session.cursorSessionId = 'native-thread';
    h.session.nativeRuntime = binding;
    h.factoryErrors.push(Object.assign(new Error('saved socket is gone'), { code: 'ECONNREFUSED' }));

    await expect(h.adapter.openOrResume(h.host, h.session, h.project, h.profile)).rejects.toThrow(/active writer/i);
    expect(h.factoryCalls.some(options => options.remoteAddress === binding.address)).toBe(true);
    expect(h.factoryCalls.some(options => options.remoteAddress === undefined)).toBe(true);
    expect(h.transport?.remoteAddress).not.toBe(binding.address);
    expect(h.transport?.disposed).toBe(true);
    expect(h.transport?.detached).toBe(false);
    expect(h.session.nativeRuntime).toBe(binding);
    await h.adapter.close(h.host);
  });

  it('does not commit a fallback endpoint when resume confirms a different thread id', async () => {
    const h = makeHarness({ resumeThreadId: 'different-native-thread' });
    const binding = makeBinding(h, 'unix:///old-thread-owner.sock');
    h.session.nativeSessionId = 'native-thread';
    h.session.cursorSessionId = 'native-thread';
    h.session.nativeRuntime = binding;
    h.factoryErrors.push(Object.assign(new Error('saved socket is gone'), { code: 'ENOENT' }));

    await expect(h.adapter.openOrResume(h.host, h.session, h.project, h.profile)).rejects.toThrow(/different thread/i);
    expect(h.transport?.lastParams('thread/resume')?.threadId).toBe('native-thread');
    expect(h.transport?.disposed).toBe(true);
    expect(h.session.nativeRuntime).toBe(binding);
    expect(h.session.nativeSessionId).toBe('native-thread');
    await h.adapter.close(h.host);
  });

  it('prefers a verified terminal endpoint over the saved binding', async () => {
    const terminalEndpoint = 'unix:///terminal-owner.sock';
    const h = makeHarness({ terminalEndpoint });
    const binding = makeBinding(h, 'unix:///older-binding.sock');
    h.session.nativeSessionId = 'native-thread';
    h.session.cursorSessionId = 'native-thread';
    h.session.nativeRuntime = binding;
    const oldServer = h.registerEndpoint(binding.address);
    h.registerEndpoint(terminalEndpoint);

    const opened = await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    expect(opened.status?.connection?.state).toBe('connected');
    expect(h.factoryCalls[0]?.remoteAddress).toBe(terminalEndpoint);
    expect(h.transport?.remoteAddress).toBe(terminalEndpoint);
    expect(h.transport?.lastParams('thread/resume')?.threadId).toBe('native-thread');
    expect(oldServer.requestParams.some(request => request.method === 'thread/resume')).toBe(false);
    expect(h.session.nativeRuntime?.address).toBe(terminalEndpoint);
    await h.adapter.close(h.host);
  });

  it('reselects a changed verified terminal endpoint and writes only through the new owner', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const oldTransport = h.transport!;
    const newEndpoint = 'unix:///terminal-replaced-owner.sock';
    h.registerEndpoint(newEndpoint);
    h.setTerminalEndpoint(newEndpoint);

    await h.send('cmd-after-terminal-restart');
    expect(h.transport).not.toBe(oldTransport);
    expect(h.transport?.remoteAddress).toBe(newEndpoint);
    expect(h.transport?.lastParams('thread/resume')?.threadId).toBe('native-thread');
    expect(h.transport?.lastParams('turn/start')?.threadId).toBe('native-thread');
    expect(oldTransport.detached).toBe(true);
    expect(oldTransport.requestParams.some(request => request.method === 'thread/resume' || request.method === 'turn/start')).toBe(false);
    expect(h.session.nativeRuntime?.address).toBe(newEndpoint);
    expect(h.adapter.status(h.host, h.session).connection?.state).toBe('connected');
    await h.adapter.close(h.host);
  });

});

