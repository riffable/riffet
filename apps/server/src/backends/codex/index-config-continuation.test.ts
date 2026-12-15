import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Journal } from '../../journal/journal.js';
import { JournalLaneWriter, pullLane } from '../../journal/ingest.js';
import { rowsOf } from '../../journal/ingest-contract.js';
import type { Project, Session } from '../../../../../packages/contracts/src/index.js';
import type { CodexAppServerOptions } from '../shared/codex-app-server.js';
import type { NativeBackendHost, NativeBackendProfileConfig } from '../types.js';
import { CodexBackendAdapter } from './index.js';
import * as codexConfig from './config.js';
import { codexFlavor, traexFlavor } from './flavors.js';
import { prime, fakeProbe, FakeAppServer, makeHarness, waitFor } from '../../../../../tests/helpers/codex-backend-harness.js';
beforeEach(() => { vi.spyOn(codexConfig, 'probeAppServer').mockResolvedValue(fakeProbe); });
afterEach(() => { vi.restoreAllMocks(); });

/**
 * The session record is the client's intent: a settings change must reach a live backend, and it
 * must survive as intent — never as a failed request — while the backend is not running. Codex keeps
 * the handle of a dead transport in its map on purpose (so a later reopen can dispose it), which is
 * why "a runtime object exists" cannot be read as "something can take the patch".
 */
describe('Codex configuration changes', () => {
  const MODEL = 'gpt-5.6-sol[effort=high]';

  it('echoes a model change instead of failing when the app-server handle is a zombie', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const zombie = h.transport!;
    zombie.disconnect();
    expect(h.adapter.status(h.host, h.session).phase).toBe('offline');
    const sent = zombie.requestParams.length;
    const factories = h.factoryCalls.length;

    // Switching the model to get out of a provider failure is the one action a reader must never be
    // refused: the driver answers with what it accepted so the caller can record it.
    await expect(h.adapter.configure(h.host, h.session, h.profile, { model: MODEL, approval: 'danger-full-access' }))
      .resolves.toEqual({ model: MODEL, approval: 'danger-full-access' });
    expect(zombie.requestParams).toHaveLength(sent);
    // Degrading to intent must not spawn a replacement behind the caller's back either: the rebuild
    // belongs to the next open/send, which reads the intent the caller just recorded.
    expect(h.factoryCalls).toHaveLength(factories);
  });

  it('applies the recorded model and approval when a send rebuilds the runtime', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const zombie = h.transport!;
    zombie.disconnect();
    const echoed = await h.adapter.configure(h.host, h.session, h.profile, { model: MODEL, approval: 'danger-full-access' });
    // What `NativeBackendService.configure` writes once the driver returns the echo.
    const record = h.host.updateSession(h.session.id, { model: echoed.model, approval: echoed.approval });

    await h.send('cmd-after-zombie', record.model!, record.approval!);
    expect(h.transport).not.toBe(zombie);
    // The rebuilt runtime resumes the existing thread on the recorded settings…
    expect(h.transport!.lastParams('thread/resume')).toMatchObject({
      model: 'gpt-5.6-sol', approvalPolicy: 'never', sandbox: 'danger-full-access', config: { model_reasoning_effort: 'high' },
    });
    // …and the turn carries them too, so a resumed thread is not the only thing that agrees.
    expect(h.transport!.lastParams('turn/start')).toMatchObject({ model: 'gpt-5.6-sol', approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } });
  });

  it('opens an existing thread on the configuration being applied, not on the runtime\'s stale snapshot', async () => {
    const h = makeHarness();
    // A subscription is how a session whose thread is already known gets an online runtime that has
    // not attached the thread yet — the state in which the applied settings still decide the open.
    h.session.nativeSessionId = 'native-thread';
    h.session.model = 'gpt-5-codex';
    const unsubscribe = h.adapter.subscribe(h.host, h.session, h.profile, () => undefined);
    await waitFor(() => h.adapter.status(h.host, h.session).phase === 'offline' && h.transport !== undefined ? true : undefined);
    expect(h.transport!.requestParams.some(request => ['thread/resume', 'thread/start', 'turn/start'].includes(request.method))).toBe(false);

    await h.adapter.configure(h.host, h.session, h.profile, { model: MODEL, approval: 'danger-full-access' });
    const opened = h.transport!.requestParams.find(request => request.method === 'thread/resume');
    expect(opened?.method).toBe('thread/resume');
    // The first request on the wire already carries the new settings; the explicit resume that
    // follows is what a reader adopting the open's response would otherwise have had to correct.
    expect(opened?.params).toMatchObject({ model: 'gpt-5.6-sol', approvalPolicy: 'never', sandbox: 'danger-full-access', config: { model_reasoning_effort: 'high' } });
    unsubscribe();
  });

  // An approval policy alone is not a permission: `never` inside the read-only sandbox Codex picks
  // for an untrusted project can neither write nor ask to, so every permission names its sandbox too.
  it.each([
    ['on-request', 'on-request', 'workspace-write', { type: 'workspaceWrite', writableRoots: [], networkAccess: false }],
    ['read-only', 'on-request', 'read-only', { type: 'readOnly', networkAccess: false }],
    ['danger-full-access', 'never', 'danger-full-access', { type: 'dangerFullAccess' }],
    ['unrestricted', 'never', 'danger-full-access', { type: 'dangerFullAccess' }],
    ['never', 'on-request', 'workspace-write', { type: 'workspaceWrite' }],
  ])('sends permission %s as approval %s with the %s sandbox', async (approval, approvalPolicy, sandbox, sandboxPolicy) => {
    const h = makeHarness();
    h.session.approval = approval;
    await h.send('cmd-permission', 'gpt-5-codex', approval);
    expect(h.transport!.lastParams('thread/start')).toMatchObject({ approvalPolicy, sandbox });
    expect(h.transport!.lastParams('turn/start')).toMatchObject({ approvalPolicy, sandboxPolicy });
  });

  it.each([codexFlavor, traexFlavor])('$label sends a plain turn without extra context', async flavor => {
    const h = makeHarness({ flavor });
    // The first turn establishes the native permission; the next one must not repeat it.
    await h.send('cmd-first');
    h.transport!.finishTurn('turn-1', 'completed');
    await h.send('cmd-plain');
    const plain = h.transport!.lastParams('turn/start')!;
    expect(plain.additionalContext).toBeUndefined();
    if (flavor.id === 'codex') expect(plain.sandboxPolicy).toMatchObject({ networkAccess: false });
    else {
      expect(plain).not.toHaveProperty('permissions'); // TRAE inherits its unchanged native profile.
      expect(plain).not.toHaveProperty('sandboxPolicy');
    }
  });

  it('records a legacy permission id as the preset it now runs as', async () => {
    const h = makeHarness();
    await expect(h.adapter.configure(h.host, h.session, h.profile, { approval: 'never' })).resolves.toEqual({ approval: 'on-request' });
    await expect(h.adapter.configure(h.host, h.session, h.profile, { approval: 'unrestricted' })).resolves.toEqual({ approval: 'danger-full-access' });
  });

  it('advertises only the presets', async () => {
    const h = makeHarness();
    expect((await h.adapter.capabilities(h.host, h.profile)).permissions.map(item => item.id)).toEqual(['on-request', 'dontAsk', 'read-only', 'danger-full-access']);
  });
});

describe('Codex provider continuation', () => {
  function providerSettings(transport: FakeAppServer, options: CodexAppServerOptions) {
    const source = options.args?.includes('model_providers.riffet.base_url="https://source.example/v1"');
    transport.setThreadSettings({ model: source ? 'gpt-5-codex' : 'gpt-5.6-sol' });
  }

  function continuationProfiles(h: ReturnType<typeof makeHarness>) {
    Object.assign(h.profile.config, { apiEndpoint: 'https://source.example/v1', apiKey: 'source-probe-key' });
    h.session.backendProfileId = h.profile.id;
    h.session.model = 'gpt-5-codex';
    const target: NativeBackendProfileConfig = {
      ...h.profile, id: 'gateway-b', name: 'Gateway B',
      config: { ...h.profile.config, apiEndpoint: 'https://target.example/v1', apiKey: 'target-probe-key' },
    };
    h.host.getProfile = session => session.backendProfileId === target.id ? target : h.profile;
    return target;
  }

  async function selectProvider(h: ReturnType<typeof makeHarness>, target: NativeBackendProfileConfig) {
    const result = await h.adapter.configure(h.host, h.session, target, { model: 'gpt-5.6-sol[effort=high]' });
    // NativeBackendService persists the desired selection before notifying the driver.
    h.host.bumpConfig(h.session.id, { backendProfileId: target.id, model: result.model });
    h.adapter.afterConfigure(h.host, h.session);
  }

  it('moves the verified idle writer to the selected gateway without changing its thread or journal generation', async () => {
    const h = makeHarness({ onTransport: providerSettings });
    const target = continuationProfiles(h);
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const owner = h.transport!;
      const threadId = h.session.nativeSessionId;
      const head = h.host.journal!.head(h.session.id);
      const updates = vi.spyOn(h.host, 'updateSession');
      const transcript = h.adapter.transcript(h.host, h.session, h.profile);
      await selectProvider(h, target);

      expect(h.session.nativeRuntime?.profileId).toBe(h.profile.id);
      expect(h.session.configPending).toBe(true);
      const desiredModel = h.session.model;
      h.host.updateSession(h.session.id, { model: 'deepseek-v4.1-flash' });
      const factories = h.factoryCalls.length;
      await expect(h.adapter.openOrResume(h.host, h.session, h.project, target))
        .rejects.toMatchObject({ code: 'NATIVE_PROFILE_SWITCH_MODEL' });
      expect(h.factoryCalls).toHaveLength(factories);
      expect(owner.disposed).toBe(false);
      expect(h.session.nativeRuntime?.profileId).toBe(h.profile.id);
      h.host.updateSession(h.session.id, { model: desiredModel });
      await h.adapter.openOrResume(h.host, h.session, h.project, target);

      expect(owner.disposed).toBe(true);
      expect(h.transport).not.toBe(owner);
      expect(h.session.nativeSessionId).toBe(threadId);
      expect(h.session.nativeRuntime).toMatchObject({ address: h.transport!.remoteAddress, profileId: target.id });
      expect(h.session.configPending).toBe(false);
      expect(updates.mock.calls.find(([, patch]) => patch.nativeRuntime?.profileId === target.id)?.[1])
        .toMatchObject({ configPending: false });
      expect(h.transport!.lastParams('thread/resume')).toMatchObject({ threadId, model: 'gpt-5.6-sol' });
      expect(h.transport!.requestParams.some(request => ['thread/start', 'thread/fork'].includes(request.method))).toBe(false);
      expect(h.factoryCalls.at(-1)?.args).toContain('model_providers.riffet.base_url="https://target.example/v1"');
      expect(h.host.journal!.head(h.session.id).generation).toBe(head.generation);

      // The source object predates the switch; ordinary target failures must use its actual key.
      h.transport!.setTurns([{ id: 'target-failed', status: 'failed', startedAt: 1, completedAt: 2,
        error: { message: `Gateway request rejected ${String(target.config.apiKey)}` },
        items: [{ type: 'userMessage', id: 'target-user', content: [{ type: 'text', text: 'Continue the conversation.' }] }],
      }]);
      h.transport!.setTurnsListAvailable(true);
      const journal = new Journal(new DatabaseSync(':memory:'));
      const writer = JournalLaneWriter.open(journal, h.session.id);
      for (let pulls = 0; !(await pullLane(transcript, writer, new AbortController().signal)).caughtUp; pulls += 1) expect(pulls).toBeLessThan(20);
      const rows = rowsOf(journal, h.session.id);
      const failed = rows.find(row => row.kind === 'meta.turn_ended' && row.turnId === 'target-failed');
      expect(failed?.payload).toMatchObject({ status: 'failed', error: 'Gateway request rejected [redacted]' });
      expect(JSON.stringify(rows)).not.toContain(target.config.apiKey);
    } finally { await h.adapter.close(h.host); }
  });

  it('keeps the old turn controllable while the gateway switch waits, then applies it after that turn settles', async () => {
    const h = makeHarness({ onTransport: providerSettings });
    const target = continuationProfiles(h);
    try {
      await h.send('before-provider-switch');
      const owner = h.transport!;
      await selectProvider(h, target);
      const factories = h.factoryCalls.length;
      await expect(h.adapter.configure(h.host, h.session, target, { model: 'deepseek-v4.1-flash' }))
        .rejects.toMatchObject({ code: 'NATIVE_PROFILE_SWITCH_MODEL' });
      expect(h.session.model).toBe('gpt-5.6-sol[effort=high]');
      expect(h.session.nativeRuntime?.profileId).toBe(h.profile.id);
      const waiting = await h.adapter.openOrResume(h.host, h.session, h.project, target);
      expect(waiting.status).toMatchObject({ phase: 'busy', connection: { state: 'connected' } });
      expect(h.factoryCalls).toHaveLength(factories);
      expect(owner.disposed).toBe(false);
      expect(h.session.nativeRuntime?.profileId).toBe(h.profile.id);

      const nextTarget = { ...target, id: 'gateway-c', name: 'Gateway C', config: { ...target.config, apiEndpoint: 'https://next-target.example/v1' } };
      h.host.getProfile = session => session.backendProfileId === nextTarget.id ? nextTarget
        : session.backendProfileId === target.id ? target : h.profile;
      await selectProvider(h, nextTarget);
      expect(h.session.backendProfileId).toBe(nextTarget.id);
      expect(h.session.nativeRuntime?.profileId).toBe(h.profile.id);
      const cancelled = await h.adapter.configure(h.host, h.session, h.profile, { model: 'gpt-5-codex' });
      h.host.bumpConfig(h.session.id, { backendProfileId: h.profile.id, model: cancelled.model });
      h.adapter.afterConfigure(h.host, h.session);
      expect(h.session.configPending).toBe(false);
      expect(h.session.nativeRuntime?.profileId).toBe(h.profile.id);
      expect(h.factoryCalls).toHaveLength(factories);
      expect(owner.disposed).toBe(false);
      await selectProvider(h, target);

      const interrupting = h.adapter.interrupt(h.host, h.session, target);
      await waitFor(() => owner.lastParams('turn/interrupt'));
      owner.finishTurn('turn-1', 'interrupted');
      await interrupting;
      await h.adapter.openOrResume(h.host, h.session, h.project, target);
      expect(owner.disposed).toBe(true);
      expect(h.session.nativeRuntime?.profileId).toBe(target.id);
      expect(h.session.nativeSessionId).toBe('native-thread');
      expect(h.session.configPending).toBe(false);
    } finally { await h.adapter.close(h.host); }
  });

  it('restores the original writer and retains pending intent when the target cannot resume the original thread', async () => {
    const sourceModel = 'gpt-5.6-luna';
    const h = makeHarness({ onTransport: (transport, options) => {
      if (options.args?.includes('model_providers.riffet.base_url="https://target.example/v1"')) transport.setResumeError('Target cannot resume this thread: target-probe-key');
      else transport.setThreadSettings({ model: sourceModel });
    } });
    const target = continuationProfiles(h);
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const owner = h.transport!;
      const threadId = h.session.nativeSessionId;
      const head = h.host.journal!.head(h.session.id);
      expect(h.adapter.status(h.host, h.session).model).toBeUndefined();
      // The terminal observer may still report the stopped pane during rollback.
      h.setTerminalEndpoint(owner.remoteAddress);
      await selectProvider(h, target);

      const switching = h.adapter.openOrResume(h.host, h.session, h.project, target);
      await expect(switching).rejects.toThrow('Target cannot resume this thread');
      await expect(switching).rejects.toMatchObject({ code: 'NATIVE_PROFILE_SWITCH_FAILED' });
      await expect(switching).rejects.not.toThrow(String(target.config.apiKey));
      expect(owner.disposed).toBe(true);
      expect(h.session).toMatchObject({ backendProfileId: target.id, nativeSessionId: threadId, configPending: true });
      expect(h.session.nativeRuntime).toMatchObject({ address: h.transport!.remoteAddress, profileId: h.profile.id });
      expect(h.session.terminalId).toBeUndefined();
      expect(h.transport!.lastParams('thread/resume')).toMatchObject({ threadId, model: sourceModel });
      expect(h.transport!.requestParams.some(request => ['thread/start', 'thread/fork', 'turn/start'].includes(request.method))).toBe(false);
      expect(h.adapter.status(h.host, h.session)).toMatchObject({ connection: { state: 'connected' }, noticeLevel: 'error' });
      expect(h.adapter.status(h.host, h.session).notice).not.toContain(target.config.apiKey);
      expect(h.host.journal!.head(h.session.id).generation).toBe(head.generation);
    } finally { await h.adapter.close(h.host); }
  });

  it('recovers the actual running provider after service restart while retaining the newer target selection', async () => {
    const h = makeHarness({ onTransport: providerSettings });
    const target = continuationProfiles(h);
    let restarted: CodexBackendAdapter | undefined;
    try {
      await h.send('before-pending-restart');
      const owner = h.transport!;
      owner.setThreadStatus('active');
      await selectProvider(h, target);
      const sourceBinding = h.session.nativeRuntime!;
      await h.adapter.close(h.host);
      restarted = new CodexBackendAdapter(h.factory);

      const reopened = await restarted.openOrResume(h.host, h.session, h.project, target);
      expect(reopened.nativeSessionId).toBe('native-thread');
      expect(reopened.status).toMatchObject({ phase: 'busy', connection: { state: 'connected' } });
      expect(h.session).toMatchObject({ backendProfileId: target.id, configPending: true });
      expect(h.session.nativeRuntime?.address).toBe(sourceBinding.address);
      expect(h.session.nativeRuntime?.profileId).toBe(h.profile.id);
      const recovery = h.factoryCalls.find(options => options.remoteAddress === sourceBinding.address);
      expect(recovery?.args).toContain('model_providers.riffet.base_url="https://source.example/v1"');
      expect(owner.disposed).toBe(false);
    } finally { await restarted?.close(h.host); await h.adapter.close(h.host); }
  });

  it.each([false, true])('recovers a persisted switch after the previous daemon is gone (target resume fails: %s)', async targetFails => {
    const connections: Array<{ transport: FakeAppServer; options: CodexAppServerOptions }> = [];
    const h = makeHarness({ onTransport: (transport, options) => {
      providerSettings(transport, options);
      connections.push({ transport, options });
      if (targetFails && options.args?.includes('model_providers.riffet.base_url="https://target.example/v1"')) {
        transport.setResumeError('The target cannot restore this thread');
      }
    } });
    const target = continuationProfiles(h);
    let restarted: CodexBackendAdapter | undefined;
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const sourceAddress = h.transport!.remoteAddress;
      await selectProvider(h, target);
      await h.adapter.close(h.host);
      h.factoryErrors.push(Object.assign(new Error('The saved daemon is gone'), { code: 'ENOENT' }));
      const firstRecovery = h.factoryCalls.length;
      restarted = new CodexBackendAdapter(h.factory);

      const reopening = restarted.openOrResume(h.host, h.session, h.project, target);
      if (targetFails) await expect(reopening).rejects.toMatchObject({ code: 'NATIVE_PROFILE_SWITCH_FAILED' });
      else expect((await reopening).nativeSessionId).toBe('native-thread');
      const recovery = h.factoryCalls.slice(firstRecovery);
      expect(recovery[0]?.remoteAddress).toBe(sourceAddress);
      expect(recovery.filter(options => options.remoteAddress === undefined)).toHaveLength(targetFails ? 3 : 2);
      const sourceConnections = connections.filter(({ options }) => options.remoteAddress === undefined
        && options.args?.includes('model_providers.riffet.base_url="https://source.example/v1"'));
      expect(sourceConnections[1]!.transport.requestParams.some(request => request.method === 'thread/resume')).toBe(false);
      if (targetFails) expect(sourceConnections[2]!.transport.lastParams('thread/resume'))
        .toMatchObject({ threadId: 'native-thread', model: 'gpt-5-codex' });
      expect(h.session.nativeRuntime).toMatchObject({ profileId: targetFails ? h.profile.id : target.id, address: h.transport!.remoteAddress });
      expect(h.session.configPending).toBe(targetFails);
      expect(h.transport!.lastParams('thread/resume')).toMatchObject({ threadId: 'native-thread', model: targetFails ? 'gpt-5-codex' : 'gpt-5.6-sol' });
      expect(sourceConnections.every(({ transport }) => transport.requestParams.filter(request => request.method === 'thread/resume')
        .every(request => request.params.model === 'gpt-5-codex'))).toBe(true);
      expect(h.transport!.requestParams.some(request => ['thread/start', 'thread/fork'].includes(request.method))).toBe(false);
    } finally { await restarted?.close(h.host); await h.adapter.close(h.host); }
  });

  it('does not recreate a writer when a queued provider switch acquires its lock after disposal and archival', async () => {
    const h = makeHarness({ onTransport: providerSettings });
    const target = continuationProfiles(h);
    let enter: () => void = () => undefined;
    let release: () => void = () => undefined;
    let finish: () => void = () => undefined;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const finished = new Promise<void>(resolve => { finish = resolve; });
    h.host.withDetachedSessionLock = async <T>(_id: string, operation: () => Promise<T> | T): Promise<T> => {
      enter();
      await gate;
      try { return await operation(); }
      finally { finish(); }
    };
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const owner = h.transport!;
      await selectProvider(h, target);
      await entered;
      const factories = h.factoryCalls.length;
      await h.adapter.dispose(h.host, h.session.id);
      h.session.archivedAt = new Date().toISOString();
      release();
      await finished;

      expect(owner.disposed).toBe(true);
      expect(h.factoryCalls).toHaveLength(factories);
      expect(h.session.nativeSessionId).toBe('native-thread');
      expect(h.session.nativeRuntime?.profileId).toBe(h.profile.id);
    } finally { release(); await h.adapter.close(h.host); }
  });
});

describe('Codex transcript identity across runtime rebuilds', () => {
  it.each([
    { flavor: codexFlavor, noAltScreen: true },
    { flavor: traexFlavor, noAltScreen: false },
  ])('$flavor.label keeps TUI lazy on open/send and launches it on demand without bypassing hook review', async ({ flavor, noAltScreen }) => {
    const shared = flavor.id === 'codex' ? { unixSocket: true, remoteUnix: true } : { wsAuth: true, remoteWs: true };
    const probe = vi.spyOn(codexConfig, 'probeAppServer').mockResolvedValue({
      ...fakeProbe, ...shared, appServer: true, noAltScreen,
    });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const h = makeHarness({ flavor });
    const launch = vi.fn(async () => {
      h.setTerminalEndpoint(h.transport!.remoteAddress);
      return { id: h.session.terminalId!, state: 'running' };
    });
    h.host.launchPty = launch as unknown as NativeBackendHost['launchPty'];
    const lookup = vi.spyOn(h.host.terminal, 'inspectPane');
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      await h.send('cmd-first-send');
      expect(launch).toHaveBeenCalledTimes(0);
      expect(h.factoryCalls).toHaveLength(1);
      expect(h.transport!.requestParams.filter(request => request.method === 'turn/start')).toHaveLength(1);
      expect(h.factoryCalls[0]!.args).not.toContain('--dangerously-bypass-hook-trust');

      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile, { attachTerminal: true });
      expect(launch).toHaveBeenCalledTimes(1);
      await h.send('cmd-second-send');
      expect(launch).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledWith(h.session.terminalId, h.session.id, expect.objectContaining({ deadline: expect.any(Number) }));
      const spec = (launch.mock.calls[0] as unknown as [Session, Project, { args: string[] }])[2];
      expect(spec.args).not.toContain('--dangerously-bypass-hook-trust');
      expect(spec.args).toContain('-c');
      expect(spec.args.includes('--no-alt-screen')).toBe(noAltScreen);
      expect(spec.args).toContain('native-thread');
    } finally {
      await h.adapter.close(h.host);
      probe.mockRestore();
    }
  });

  it('surfaces external untrusted hooks over the protocol and writes hooks.state or skips per session', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'riffet-codex-hook-review-'));
    let hooks = [
      {
        key: '/workspace/.codex/hooks.json:session_start:0:0',
        eventName: 'sessionStart',
        command: 'echo project-hook',
        source: 'project',
        sourcePath: '/workspace/.codex/hooks.json',
        enabled: true,
        currentHash: 'sha256:hash-v1',
        trustStatus: 'untrusted',
      },
    ];
    const batchWrites: Array<Record<string, unknown>> = [];
    const h = makeHarness({
      onTransport: transport => {
        const original = transport.request.bind(transport);
        transport.request = async <T = unknown>(method: string, params?: unknown): Promise<T> => {
          if (method === 'hooks/list') {
            return { data: [{ cwd: h.project.cwd, hooks: structuredClone(hooks) }] } as T;
          }
          if (method === 'config/batchWrite') {
            batchWrites.push(structuredClone(params as Record<string, unknown>));
            const edits = ((params as { edits?: Array<{ value?: Record<string, { trusted_hash?: string }> }> })?.edits) ?? [];
            for (const edit of edits) {
              for (const [key, entry] of Object.entries(edit.value ?? {})) {
                hooks = hooks.map(item => item.key === key && item.currentHash === entry.trusted_hash
                  ? { ...item, trustStatus: 'trusted' } : item);
              }
            }
            return {} as T;
          }
          return await original(method, params);
        };
      },
    });
    const adapter = new CodexBackendAdapter(h.factory, codexFlavor, undefined, { stateDir });
    try {
      const opened = await adapter.openOrResume(h.host, h.session, h.project, h.profile);
      expect(opened.status?.phase).toBe('attention');
      const card = opened.status?.interaction;
      expect(card).toMatchObject({
        transport: 'protocol',
        kind: 'confirmation',
        title: 'Hooks need review',
      });
      expect(card?.message).toContain('echo project-hook');
      expect(card?.actions.map(action => action.id)).toEqual(['trust_all', 'continue_untrusted']);

      // Deferring skips this exact (key, hash) for the session without writing hooks.state.
      const skipped = await adapter.respond(h.host, h.session, h.profile, {
        interactionId: card!.id, revision: card!.revision, requestId: 'req-skip', action: 'continue_untrusted',
      });
      expect(skipped).toEqual({ status: 'completed' });
      expect(batchWrites).toHaveLength(0);
      expect(adapter.status(h.host, h.session).phase).toBe('idle');
      expect(adapter.interaction(h.host, h.session)).toBeUndefined();

      // Reconnecting with the same unchanged hook stays skipped; changing its hash prompts again.
      h.transport!.disconnect();
      const reconnected = await adapter.openOrResume(h.host, h.session, h.project, h.profile);
      expect(reconnected.status?.phase).toBe('idle');

      hooks = [
        { ...hooks[0]!, currentHash: 'sha256:hash-v2', command: 'echo updated-hook', trustStatus: 'modified' },
        {
          key: '/system/hooks.json:pre_tool_use:0:0', eventName: 'preToolUse', command: 'echo managed-hook',
          source: 'system', sourcePath: '/system/hooks.json', enabled: true, currentHash: 'sha256:managed', trustStatus: 'managed',
        },
      ];
      h.transport!.disconnect();
      const updated = await adapter.openOrResume(h.host, h.session, h.project, h.profile);
      expect(updated.status?.phase).toBe('attention');
      const nextCard = updated.status!.interaction!;
      expect(nextCard.id).not.toBe(card!.id);
      expect(nextCard.message).toContain('echo updated-hook');

      // Trusting writes hooks.state via config/batchWrite and clears the card.
      const trusted = await adapter.respond(h.host, h.session, h.profile, {
        interactionId: nextCard.id, revision: nextCard.revision, requestId: 'req-trust', action: 'trust_all',
      });
      expect(trusted).toEqual({ status: 'completed' });
      expect(batchWrites).toEqual([{
        edits: [{
          keyPath: 'hooks.state',
          value: { '/workspace/.codex/hooks.json:session_start:0:0': { trusted_hash: 'sha256:hash-v2' } },
          mergeStrategy: 'upsert',
        }],
      }]);
      expect(adapter.status(h.host, h.session).phase).toBe('idle');

      // Only trusted and policy-managed hooks remain after reconnecting.
      h.transport!.disconnect();
      const resumed = await adapter.openOrResume(h.host, h.session, h.project, h.profile);
      expect(resumed.status?.phase).toBe('idle');
    } finally {
      await adapter.close(h.host);
      await h.adapter.close(h.host);
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it.each([codexFlavor, traexFlavor])('$label does not let an older thread read undo a turn started while that read was pending', async flavor => {
    const h = makeHarness({ flavor });
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.transport!.setTurns([{ id: 'old-ended', status: 'completed', items: [] }]);
    const gate = h.deferEndpointRequest(h.transport!.remoteAddress, 'thread/read');
    const reading = prime(h);
    await gate.entered;
    h.transport!.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'active-new' } });
    expect(h.adapter.status(h.host, h.session).phase).toBe('busy');
    gate.release();
    await reading;
    expect(h.adapter.status(h.host, h.session)).toMatchObject({ phase: 'busy', activeTurn: { turnId: 'active-new' } });
    // A later, bounded read still omitting the new target must not clear it either.
    h.transport!.setThreadStatus('active');
    await prime(h);
    expect(h.adapter.status(h.host, h.session)).toMatchObject({ phase: 'busy', activeTurn: { turnId: 'active-new' } });
    await h.adapter.dispose(h.host, h.session.id);
  });

});

/**
 * Codex's Fast mode is a service tier (`priority`), not a model variant, so these pin the two
 * halves of the contract: the catalog has to publish the switch, and a selection has to reach
 * `thread/start` / `turn/start` as `serviceTier`, with explicit `default` to turn it back off.
 */
describe('Codex Fast mode', () => {
  const fastModel = (overrides: Record<string, unknown> = {}) => ({
    model: 'gpt-5.6-sol',
    displayName: 'GPT-5.6 Sol',
    supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast responses with lighter reasoning' }],
    defaultReasoningEffort: 'low',
    serviceTiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' }],
    defaultServiceTier: 'priority',
    ...overrides,
  });

  it('publishes a Fast switch only for models that advertise a fast service tier', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.transport!.setModels([
      fastModel(),
      { model: 'gpt-5.2', displayName: 'GPT-5.2', supportedReasoningEfforts: [], serviceTiers: [] },
      { model: 'flex-only', displayName: 'Flex only', supportedReasoningEfforts: [], serviceTiers: [{ id: 'flex', name: 'Flex', description: 'Cheaper' }] },
    ]);

    const models = await h.adapter.listModels(h.host, h.project, h.profile, h.session);
    const fast = models.find(model => model.value === 'gpt-5.6-sol')!.configOptions.find(option => option.id === 'fast')!;
    // The web picker renders `id: 'fast'` with two boolean options as the Fast switch, so this
    // shape is the whole UI contract — no client change is needed to surface Codex Fast.
    expect(fast).toMatchObject({ name: 'Fast', category: 'model_config', type: 'select', currentValue: 'true' });
    expect(fast.options.map(option => option.value)).toEqual(['false', 'true']);
    // No tier at all, and a cheap-only tier, must not grow a switch labelled Fast.
    expect(models.find(model => model.value === 'gpt-5.2')!.configOptions.some(option => option.id === 'fast')).toBe(false);
    expect(models.find(model => model.value === 'flex-only')!.configOptions.some(option => option.id === 'fast')).toBe(false);
  });

  it('opens Fast off when the catalog default is not the fast tier', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.transport!.setModels([fastModel({ defaultServiceTier: null })]);

    const models = await h.adapter.listModels(h.host, h.project, h.profile, h.session);
    expect(models[0]!.configOptions.find(option => option.id === 'fast')!.currentValue).toBe('false');
  });

  it('sends the fast tier with a turn and explicit standard routing when Fast is off', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.transport!.setModels([fastModel()]);
    await h.adapter.listModels(h.host, h.project, h.profile, h.session);

    await h.send('cmd-fast', 'gpt-5.6-sol[effort=low,fast=true]');
    expect(h.transport!.lastParams('turn/start')?.serviceTier).toBe('priority');
    // A second submission while the first is still active is a steer, not a new turn.
    h.transport!.finishTurn('turn-1', 'completed');
    // `default` is Codex's "the reader chose no tier" sentinel. It has to be explicit: a profile
    // whose config.toml already sets `service_tier = "priority"` would otherwise stay fast while
    // the switch reads off.
    await h.send('cmd-standard', 'gpt-5.6-sol[effort=low,fast=false]');
    expect(h.transport!.lastParams('turn/start')?.serviceTier).toBe('default');
  });

  it('carries Fast through a model switch on an open thread', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.transport!.setModels([fastModel()]);
    await h.adapter.listModels(h.host, h.project, h.profile, h.session);

    await h.adapter.configure(h.host, h.session, h.profile, { model: 'gpt-5.6-sol[effort=low,fast=true]' });
    expect(h.transport!.lastParams('thread/resume')).toBeUndefined();
    expect(h.transport!.lastParams('thread/settings/update')).toMatchObject({
      threadId: 'native-thread', model: 'gpt-5.6-sol', effort: 'low', serviceTier: 'priority',
    });
  });

  it('switches off the conversation\'s MCP servers on the thread and leaves skills to the CLI', async () => {
    const h = makeHarness();
    h.host.updateSession(h.session.id, { extensionsOff: ['mcp:docs', 'skill:review', 'mcp:a.b', 'mcp:ghost'] });
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    // The CLI refuses a thread that names a server it does not have, so only reported names are switched off.
    expect(h.transport!.lastParams('thread/start')?.config ?? {}).not.toHaveProperty('mcp_servers.docs.enabled');
    h.transport!.setMcpServers(['docs']);
    h.transport!.disconnect();
    await h.send('cmd-off', 'gpt-5-codex');
    const config = h.transport!.lastParams('thread/resume')?.config;
    expect(config).toMatchObject({ 'mcp_servers.docs.enabled': false });
    expect(Object.keys(config as object).filter(key => key.startsWith('mcp_servers.'))).toEqual(['mcp_servers.docs.enabled']);
  });

  it('leaves the thread tier alone when the picker never offered Fast', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    expect(h.transport!.lastParams('thread/start')?.serviceTier).toBeUndefined();

    await h.send('cmd-plain', 'gpt-5-codex[effort=high]');
    const params = h.transport!.lastParams('turn/start');
    expect(params).toBeDefined();
    // Absent means "inherit": a session that predates the Fast switch keeps whatever tier its
    // own Codex config asks for, which is the whole point of not defaulting the param.
    expect(params!.serviceTier).toBeUndefined();
  });
});
