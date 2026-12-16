import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../errors.js';
import { activityOfEvent } from '../../journal/activity.js';
import type { Run } from '../../../../../packages/contracts/src/index.js';
import * as codexConfig from './config.js';
import { codexFlavor, traexFlavor } from './flavors.js';
import { fakeProbe, makeHarness, waitFor } from '../../../../../tests/helpers/codex-backend-harness.js';
beforeEach(() => { vi.spyOn(codexConfig, 'probeAppServer').mockResolvedValue(fakeProbe); });
afterEach(() => { vi.restoreAllMocks(); });

describe('Codex skills', () => {
  const skills = [
    { name: 'dataviz', description: 'Charts', path: '/skills/dataviz/SKILL.md', scope: 'user', enabled: true },
    { name: 'arc:dev', description: 'Long description', interface: { shortDescription: 'Arc dev' }, path: '/plugins/arc/dev/SKILL.md', scope: 'user', enabled: true },
    { name: 'dataviz', description: 'Shadowed copy', path: '/other/dataviz/SKILL.md', scope: 'user', enabled: true },
    { name: 'off', description: 'Disabled', path: '/skills/off/SKILL.md', scope: 'user', enabled: false },
  ];

  it('hands every skill the text names to turn/start as a structured input item, wherever it sits', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.transport!.setSkills(skills);

    await h.send('cmd-skill', 'gpt-5-codex', 'on-request', 'chart this with /dataviz then ship it via /arc:dev, not /off or /usr/bin');
    const input = h.transport!.lastParams('turn/start')?.input as Array<Record<string, unknown>>;
    expect(input[0]).toMatchObject({ type: 'text', text: 'chart this with /dataviz then ship it via /arc:dev, not /off or /usr/bin' });
    // `/arc:dev,` is followed by punctuation, so only `/dataviz` is a token; the first path wins a shared name.
    expect(input.slice(1)).toEqual([{ type: 'skill', name: 'dataviz', path: '/skills/dataviz/SKILL.md' }]);
  });

  it('rejects an invoked skill before fencing or writing when the skill listing fails', async () => {
    const h = makeHarness();
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      await expect(h.send('cmd-no-skills', 'gpt-5-codex', 'on-request', '/dataviz chart this'))
        .rejects.toMatchObject({ code: 'NATIVE_SKILL_CATALOG_UNAVAILABLE' });
      expect(h.dispatchFences).toHaveLength(0);
      expect(h.transport!.lastParams('turn/start')).toBeUndefined();
      expect(h.transport!.lastParams('turn/steer')).toBeUndefined();
    } finally { await h.adapter.close(h.host); }
  });

  it('lists enabled skills once and reserves protocol names before exposing managed goals', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.transport!.setSkills([...skills, { name: 'goal', path: '/skills/goal/SKILL.md', enabled: true }]);
    const transport = h.transport!;
    const adapter = h.adapter as unknown as { withTransport: (project: unknown, profile: unknown, session: unknown, read: (client: unknown) => Promise<unknown>) => Promise<unknown> };
    adapter.withTransport = async (_project: unknown, _profile: unknown, _session: unknown, read: (client: unknown) => Promise<unknown>) => await read(transport);

    const enabled = [
      { name: 'dataviz', kind: 'skill', path: '/skills/dataviz/SKILL.md', description: 'Charts' },
      { name: 'arc:dev', kind: 'skill', path: '/plugins/arc/dev/SKILL.md', description: 'Arc dev' },
    ];
    try {
      const list = () => h.adapter.slashItems!(h.host, h.project, h.profile);
      expect(await list()).toEqual(enabled);
      const request = transport.request.bind(transport);
      vi.spyOn(transport, 'request').mockImplementation(async (method, params) =>
        method === 'experimentalFeature/list' ? { data: [{ name: 'goals', enabled: true }] } : request(method, params));
      expect(await list()).toEqual([
        expect.objectContaining({ name: 'goal', kind: 'command', goal: { maxLength: 4000 } }),
        ...enabled,
      ]);
    } finally { await h.adapter.close(h.host); }
  });

  it('keeps unknown inline endpoint prose usable during catalog failures while refusing known skill invocations', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.transport!.setSkills(skills);
    try {
      await h.send('known-skill', undefined, undefined, 'Use /dataviz here');
      h.transport!.finishTurn('turn-1', 'completed');
      h.transport!.setSkills(undefined);
      await h.send('endpoint-prose', undefined, undefined, 'Fix GET /health now');
      h.transport!.finishTurn('turn-2', 'completed');
      expect(h.transport!.lastParams('turn/start')?.input).toEqual([expect.objectContaining({ text: 'Fix GET /health now' })]);
      const fences = h.dispatchFences.length;
      await expect(h.send('missing-known-skill', undefined, undefined, 'Use /dataviz here')).rejects.toMatchObject({ code: 'NATIVE_SKILL_CATALOG_UNAVAILABLE' });
      expect(h.dispatchFences).toHaveLength(fences);
    } finally { await h.adapter.close(h.host); }
  });
});

describe('Codex native commands', () => {
  async function start(flavor = codexFlavor) {
    const h = makeHarness({ flavor });
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const transport = h.transport!;
    transport.enableNativeSettings();
    const emitted = vi.spyOn(h.host, 'emitEvent');
    const receipts = () => emitted.mock.calls.map(([, event]) => event).filter(event => event.type === 'native_input_receipt');
    const startTurn = (turnId: string) => transport.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: turnId } });
    const compaction = (turnId: string) => transport.emitNativeNotification('item/started', {
      threadId: 'native-thread', turnId, item: { type: 'contextCompaction', id: `compact-${turnId}` },
    });
    const writes = () => [...new Set([...transport.requestParams, ...(h.transport?.requestParams ?? [])])]
      .filter(({ method }) => ['thread/compact/start', 'review/start', 'turn/start', 'turn/steer'].includes(method));
    return { h, transport, receipts, startTurn, compaction, writes };
  }

  it('settles /goal on the RPC, leaves its autonomous turn unclaimed and ignores a stale goal read', async () => {
    const { h, transport, receipts, startTurn, writes } = await start();
    const request = transport.request.bind(transport);
    const threadId = 'native-thread';
    const active = { threadId, objective: 'Continue testing', status: 'active' };
    const paused = { ...active, status: 'paused' };
    const rpc = vi.spyOn(transport, 'request').mockImplementation(async (method, params) => {
      if (method === 'thread/goal/set') {
        if ((params as Record<string, unknown>).status === 'paused') return { goal: paused };
        startTurn('automatic');
        return { goal: active };
      }
      if (method === 'thread/goal/get') {
        transport.emitNativeNotification('thread/goal/cleared', { threadId });
        return { goal: paused };
      }
      if (method === 'thread/goal/clear') return { cleared: true };
      return request(method, params);
    });
    try {
      await expect(h.send('activate', undefined, undefined, '/goal Continue testing')).resolves.toEqual({ settled: true });
      expect(h.session.goal).toMatchObject({ objective: active.objective, status: 'active' });
      expect(h.adapter.status(h.host, h.session).activeTurn?.ownerRunId).toBeUndefined();
      await expect(h.send('pause', undefined, undefined, '/goal pause')).resolves.toEqual({ settled: true });
      expect(h.session.goal?.status).toBe('paused');
      await expect(h.send('read', undefined, undefined, '/goal')).resolves.toEqual({ settled: true });
      expect(h.session.goal).toBeUndefined();
      await expect(h.send('clear', undefined, undefined, '/goal clear')).resolves.toEqual({ settled: true });
      expect(rpc.mock.calls.filter(([method]) => method.startsWith('thread/goal/'))).toEqual([
        ['thread/goal/set', { threadId, status: 'active', objective: active.objective }],
        ['thread/goal/set', { threadId, status: 'paused' }],
        ['thread/goal/get', { threadId }],
        ['thread/goal/clear', { threadId }],
      ]);
      expect(h.dispatchFences).toHaveLength(4);
      expect(writes()).toHaveLength(0);
      expect(receipts()).toHaveLength(0);
    } finally { await h.adapter.close(h.host); }
  });

  it('does not activate an autonomous goal after a concurrent switch out of Plan', async () => {
    const { h, transport } = await start();
    const request = transport.request.bind(transport);
    const rpc = vi.spyOn(transport, 'request').mockImplementation(async (method, params) => {
      const result = await request(method, params);
      if (method === 'thread/settings/update') {
        const { sandboxPolicy, ...settings } = params as Record<string, unknown>;
        transport.emitNativeNotification('thread/settings/updated', { threadId: 'native-thread',
          threadSettings: { ...settings, sandboxPolicy, collaborationMode: { mode: 'default' } } });
      }
      return result;
    });
    try {
      await expect(h.send('plan-goal', undefined, undefined, '/goal run tests', 'plan')).rejects.toMatchObject({ code: 'NATIVE_COMMAND_CONFIG_UNVERIFIED' });
      expect(transport.lastParams('thread/settings/update')?.collaborationMode).toMatchObject({ mode: 'plan' });
      expect(rpc.mock.calls.some(([method]) => method === 'thread/goal/set')).toBe(false);
      expect(h.dispatchFences).toHaveLength(0);
    } finally { await h.adapter.close(h.host); }
  });

  it('surfaces a disabled goal feature as a command rejection without falling back to a message', async () => {
    const { h, transport, writes } = await start();
    const disabled = Object.assign(new Error('goals feature is disabled'), { rpcError: true, rpcCode: -32600 });
    const request = transport.request.bind(transport);
    vi.spyOn(transport, 'request').mockImplementation(async (method, params) => {
      if (method === 'thread/goal/set') throw disabled;
      return request(method, params);
    });
    try {
      await expect(h.send('resume', undefined, undefined, '/goal resume')).rejects.toBe(disabled);
      expect(h.host.emitEvent).toHaveBeenCalledWith(h.session.id, expect.objectContaining({
        type: 'native_input_rejected', data: expect.objectContaining({ commandId: 'resume', error: disabled.message }),
      }));
      expect(writes()).toHaveLength(0);
    } finally { await h.adapter.close(h.host); }
  });

  it('uses the native completion timestamp when a delayed compaction completion corrects interruption', async () => {
    const { h, transport, startTurn } = await start();
    const item = { type: 'contextCompaction', id: 'wire-timing' };
    try {
      startTurn('timing-turn');
      transport.emitNativeNotification('item/started', { threadId: 'native-thread', turnId: 'timing-turn', startedAtMs: 10_000, item });
      transport.finishTurn('timing-turn', 'interrupted');
      transport.emitNativeNotification('item/completed', { threadId: 'native-thread', turnId: 'timing-turn', completedAtMs: 30_000, item });
      const activity = h.host.journal!.activityEntities(h.session.id).map(entity => activityOfEvent(entity.payload)).find(value => value?.id === 'codex:compaction:wire-timing');
      expect(activity).toMatchObject({ status: 'completed', startedAt: new Date(10_000).toISOString(), endedAt: new Date(30_000).toISOString(), durationMs: 20_000 });
    } finally { await h.adapter.close(h.host); }
  });

  it.each(['before', 'after'] as const)('requires compact item proof %s the empty ACK and never sends a prompt', async order => {
    const { h, transport, receipts, startTurn, compaction, writes } = await start();
    const gate = h.deferEndpointRequest(transport.remoteAddress, 'thread/compact/start');
    let sending: Promise<unknown> | undefined;
    try {
      let settled = false;
      sending = h.send('compact', undefined, undefined, '/compact').then(() => { settled = true; }).catch(error => error);
      await gate.entered;
      expect(h.dispatchFences).toHaveLength(1);
      expect(transport.lastParams('thread/compact/start')).toEqual({ threadId: 'native-thread' });
      startTurn('compact-turn');
      expect(receipts()).toHaveLength(0);
      if (order === 'before') {
        compaction('compact-turn');
        expect(receipts()).toHaveLength(0);
      }
      gate.release();
      await new Promise<void>(resolve => setImmediate(resolve));
      if (order === 'after') {
        expect(settled).toBe(false);
        expect(receipts()).toHaveLength(0);
        compaction('compact-turn');
      }
      expect(await sending).toBeUndefined();
      expect(receipts()).toEqual([expect.objectContaining({
        runId: 'run-compact', nativeTurnId: 'compact-turn',
        data: expect.objectContaining({ commandId: 'compact', receiptKind: 'native_command', nativeSessionId: 'native-thread' }),
      })]);
      expect(writes().map(({ method }) => method)).toEqual(['thread/compact/start']);
      expect(h.adapter.status(h.host, h.session).activeTurn).toMatchObject({ turnId: 'compact-turn', ownerRunId: 'run-compact' });
    } finally { gate.release(); await h.adapter.close(h.host); await sending; }
  });

  it.each([
    { text: '/review', target: { type: 'uncommittedChanges' } },
    { text: '/review Check error handling and data isolation', target: { type: 'custom', instructions: 'Check error handling and data isolation' } },
  ])('reviews inline with the native target for $text and receipts the returned turn', async ({ text, target }) => {
    const { h, transport, receipts, startTurn, writes } = await start();
    transport.setReviewTurnId('returned-review');
    const gate = h.deferEndpointRequest(transport.remoteAddress, 'review/start');
    let sending: Promise<unknown> | undefined;
    try {
      sending = h.send('review', undefined, undefined, text).catch(error => error);
      await gate.entered;
      startTurn('unrelated-tui');
      expect(receipts()).toHaveLength(0);
      expect(h.adapter.status(h.host, h.session).activeTurn?.ownerRunId).toBeUndefined();
      gate.release();
      expect(await sending).toBeUndefined();
      expect(transport.lastParams('review/start')).toEqual({ threadId: 'native-thread', delivery: 'inline', target });
      expect(receipts()).toEqual([expect.objectContaining({
        runId: 'run-review', nativeTurnId: 'returned-review', data: expect.objectContaining({ commandId: 'review', receiptKind: 'native_command' }),
      })]);
      expect(writes().map(({ method }) => method)).toEqual(['review/start']);
      expect(h.adapter.status(h.host, h.session).activeTurn).toMatchObject({ turnId: 'unrelated-tui' });
      expect(h.adapter.status(h.host, h.session).activeTurn?.ownerRunId).toBeUndefined();
    } finally { gate.release(); await h.adapter.close(h.host); await sending; }
  });

  it.each([
    { name: 'attachment', extra: { attachmentIds: ['attachment'] } },
    { name: 'file context', extra: { context: [{ path: '/tmp/context.ts' }] } },
    { name: 'session reference', extra: { references: [{ kind: 'session' as const, sessionId: 'other-session' }] } },
  ])('rejects $name before a native command fence or write', async ({ extra }) => {
    const { h, transport, receipts, writes } = await start();
    const readAttachment = vi.spyOn(h.host, 'readAttachment');
    const commitDispatchFence = vi.fn(() => ({} as Run));
    try {
      await expect(h.adapter.send(h.host, {
        session: h.session, project: h.project, profile: h.profile, commandId: 'invalid', runId: 'run-invalid',
        input: { text: '/review', attachmentIds: [], context: [], ...extra }, config: { mode: 'code' },
        commitDispatchFence,
      })).rejects.toMatchObject({ code: 'NATIVE_COMMAND_ARGUMENTS' });
      expect(commitDispatchFence).not.toHaveBeenCalled();
      expect(readAttachment).not.toHaveBeenCalled();
      expect(receipts()).toHaveLength(0);
      expect(writes()).toHaveLength(0);
      expect(transport.lastParams('thread/settings/update')).toBeUndefined();
    } finally { await h.adapter.close(h.host); }
  });

  it('applies deferred thread permissions before a review that has no per-turn settings', async () => {
    const { h, transport, startTurn } = await start();
    try {
      startTurn('previous-turn');
      await h.adapter.configure(h.host, h.session, h.profile, { approval: 'read-only' });
      transport.finishTurn('previous-turn', 'completed');
      await h.send('review-restricted', 'gpt-5-codex', 'read-only', '/review');
      expect(transport.lastParams('thread/settings/update')).toMatchObject({ threadId: 'native-thread', model: 'gpt-5-codex', sandboxPolicy: { type: 'readOnly', networkAccess: false } });
      expect(transport.lastParams('thread/resume')).toEqual({ threadId: 'native-thread', excludeTurns: true });
      const writes = transport.requestParams.map(item => item.method);
      expect(writes.lastIndexOf('thread/resume')).toBeLessThan(writes.indexOf('review/start'));
      expect(transport.lastParams('review/start')).toMatchObject({ delivery: 'inline', target: { type: 'uncommittedChanges' } });
    } finally { await h.adapter.close(h.host); }
  });

  it('refuses a command when the native setter ACK leaves the previous broader permissions effective', async () => {
    const { h, transport, receipts, writes } = await start();
    transport.enableNativeSettings(true);
    transport.setThreadSettings({ model: 'gpt-5-codex', cwd: h.project.cwd, approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'dangerFullAccess' } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const sending = h.send('unverified', 'gpt-5-codex', 'read-only', '/review').catch(error => error);
    try {
      await vi.waitFor(() => expect(transport.lastParams('thread/settings/update')).toBeDefined());
      await vi.advanceTimersByTimeAsync(5_100);
      expect(await sending).toMatchObject({ code: 'NATIVE_COMMAND_CONFIG_UNVERIFIED' });
      expect(h.dispatchFences).toHaveLength(0);
      expect(receipts()).toHaveLength(0);
      expect(writes()).toHaveLength(0);
    } finally { vi.useRealTimers(); await h.adapter.close(h.host); }
  });

  it('waits for delayed settings application without resending the setter', async () => {
    const { h, transport } = await start();
    transport.enableNativeSettings(true);
    const request = transport.request.bind(transport);
    let reads = 0;
    vi.spyOn(transport, 'request').mockImplementation(async (method, params) => {
      if (method === 'thread/resume' && (params as Record<string, unknown>)?.excludeTurns && !('cwd' in (params as Record<string, unknown>)) && ++reads === 2) {
        transport.setThreadSettings({ model: 'gpt-5-codex', cwd: h.project.cwd, approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false } });
      }
      return request(method, params);
    });
    try {
      await h.send('delayed-settings', 'gpt-5-codex', 'read-only', '/review');
      expect(reads).toBe(2);
      expect(transport.requestParams.filter(item => item.method === 'thread/settings/update')).toHaveLength(1);
      expect(h.dispatchFences).toHaveLength(1);
    } finally { await h.adapter.close(h.host); }
  });

  it('rejects an observed permission tightening even when later readback reports the requested broad policy', async () => {
    const { h, transport, receipts, writes } = await start();
    const gate = h.deferEndpointRequest(transport.remoteAddress, 'thread/settings/update');
    const sending = h.send('conflicting-settings', 'gpt-5-codex', 'danger-full-access', '/review').catch(error => error);
    try {
      await gate.entered;
      transport.emitNativeNotification('thread/settings/updated', { threadId: 'native-thread', threadSettings: {
        model: 'gpt-5-codex', cwd: h.project.cwd, approvalPolicy: 'on-request', approvalsReviewer: 'user',
        sandboxPolicy: { type: 'readOnly', networkAccess: false }, activePermissionProfile: null,
      } });
      gate.release();
      expect(await sending).toMatchObject({ code: 'NATIVE_COMMAND_CONFIG_UNVERIFIED' });
      expect(h.dispatchFences).toHaveLength(0);
      expect(receipts()).toHaveLength(0);
      expect(writes()).toHaveLength(0);
    } finally { gate.release(); await h.adapter.close(h.host); }
  });

  it('verifies the profile model, effort and tier when the session has no model override', async () => {
    const { h, transport } = await start();
    h.profile.config.defaultModel = 'profile-model[effort=high,fast=true]';
    const fence = vi.fn(() => ({} as Run));
    try {
      await h.adapter.send(h.host, { session: h.session, project: h.project, profile: h.profile, runId: 'profile-run', commandId: 'profile-command',
        input: { text: '/review', attachmentIds: [], context: [] }, config: { mode: 'code', approval: 'read-only' }, commitDispatchFence: fence });
      expect(transport.lastParams('thread/settings/update')).toMatchObject({ model: 'profile-model', effort: 'high', serviceTier: 'priority' });
      expect(fence).toHaveBeenCalledWith(expect.objectContaining({ resolvedConfig: expect.objectContaining({ model: 'profile-model[effort=high,fast=true]', approval: 'read-only' }) }));
    } finally { await h.adapter.close(h.host); }
  });

  it.each([
    { flavor: codexFlavor, text: '/not-a-command' },
    { flavor: traexFlavor, text: '/compact' },
    { flavor: traexFlavor, text: '/review' },
    { flavor: traexFlavor, text: '/goal check' },
    { flavor: traexFlavor, text: '/model' },
  ])('rejects $flavor.label $text explicitly without passing it as text', async ({ flavor, text }) => {
    const { h, transport, receipts, writes } = await start(flavor);
    transport.setSkills([]);
    try {
      await expect(h.send('unsupported', undefined, undefined, text)).rejects.toMatchObject({ code: 'NATIVE_COMMAND_UNSUPPORTED' });
      expect(h.dispatchFences).toHaveLength(0);
      expect(receipts()).toHaveLength(0);
      expect(writes()).toHaveLength(0);
    } finally { await h.adapter.close(h.host); }
  });

  it.each(['timeout', 'disconnect'] as const)('does not replay or bind a later TUI turn after a compact %s following the write', async failure => {
    const { h, transport, receipts, writes } = await start();
    const gate = h.deferEndpointRequest(transport.remoteAddress, 'thread/compact/start');
    let sending: Promise<unknown> | undefined;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      sending = h.send('uncertain-compact', undefined, undefined, '/compact').catch(error => error);
      await gate.entered;
      expect(h.dispatchFences).toHaveLength(1);
      if (failure === 'disconnect') transport.disconnect();
      gate.release();
      await new Promise<void>(resolve => setImmediate(resolve));
      if (failure === 'timeout') await vi.advanceTimersByTimeAsync(10_001);
      expect(await sending).toBeInstanceOf(Error);
      expect(receipts()).toHaveLength(0);
      if (failure === 'disconnect') await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const latest = h.transport!;
      latest.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'later-tui' } });
      latest.emitNativeNotification('item/started', { threadId: 'native-thread', turnId: 'later-tui', item: { type: 'contextCompaction', id: 'later-compact' } });
      expect(receipts()).toHaveLength(0);
      expect(h.adapter.status(h.host, h.session).activeTurn).toMatchObject({ turnId: 'later-tui' });
      expect(h.adapter.status(h.host, h.session).activeTurn?.ownerRunId).toBeUndefined();
      expect(writes().map(({ method }) => method)).toEqual(['thread/compact/start']);
      expect(h.dispatchFences).toHaveLength(1);
    } finally { gate.release(); await h.adapter.close(h.host); await sending; vi.useRealTimers(); }
  });

  it('releases a command wait for Stop without claiming the unbound provider operation was cancelled', async () => {
    const { h, transport, receipts, startTurn, compaction, writes } = await start();
    const gate = h.deferEndpointRequest(transport.remoteAddress, 'thread/compact/start');
    let sending: Promise<unknown> | undefined;
    try {
      sending = h.send('pending-stop', undefined, undefined, '/compact').catch(error => error);
      await gate.entered;
      h.adapter.requestInterrupt(h.host, h.session);
      expect(await sending).toBeInstanceOf(Error);
      await expect(h.adapter.interrupt(h.host, h.session, h.profile)).rejects.toMatchObject({ code: 'NATIVE_INTERRUPT_UNCONFIRMED' });
      gate.release();
      startTurn('late-command');
      compaction('late-command');
      expect(receipts()).toHaveLength(0);
      expect(transport.lastParams('turn/interrupt')).toBeUndefined();
      expect(writes().map(item => item.method)).toEqual(['thread/compact/start']);
    } finally { gate.release(); await h.adapter.close(h.host); await sending; }
  });

  it('retains the unconfirmed Stop boundary from persisted command runs after reconnect', async () => {
    const { h, transport } = await start();
    h.host.listRuns = () => [{ id: 'uncertain-command', state: 'interrupted', commandId: 'uncertain', native: {
      delivery: 'uncertain', stage: 'confirmation', nativeSessionId: 'native-thread', input: { text: '/compact', attachmentIds: [], context: [] },
    } } as unknown as Run];
    try {
      await expect(h.adapter.interrupt(h.host, h.session, h.profile)).rejects.toMatchObject({ code: 'NATIVE_INTERRUPT_UNCONFIRMED' });
      expect(transport.lastParams('turn/interrupt')).toBeUndefined();
    } finally { await h.adapter.close(h.host); }
  });

  it('stops an explicitly targeted active turn while another command remains unbound', async () => {
    const { h, transport, startTurn } = await start();
    h.host.listRuns = () => [{ id: 'unbound', commandId: 'unbound', state: 'interrupted', native: { delivery: 'uncertain',
      nativeSessionId: 'native-thread', input: { text: '/review', attachmentIds: [], context: [] } } } as unknown as Run];
    startTurn('visible-turn');
    const request = transport.request.bind(transport);
    vi.spyOn(transport, 'request').mockImplementation(async (method, params) => {
      if (method === 'turn/interrupt') queueMicrotask(() => transport.finishTurn('visible-turn', 'interrupted'));
      return request(method, params);
    });
    try {
      await h.adapter.interrupt(h.host, h.session, h.profile, { expectedStop: { requestId: 'stop-visible', nativeSessionId: 'native-thread', turnId: 'visible-turn' } });
      expect(transport.lastParams('turn/interrupt')).toEqual({ threadId: 'native-thread', turnId: 'visible-turn' });
      expect(h.host.listRuns(h.session.id)[0]!.native!.delivery).toBe('uncertain');
    } finally { await h.adapter.close(h.host); }
  });

  it.each([false, true])('retries a named interrupt only while the original write guard holds (changed: %s)', async changed => {
    const { h, transport, startTurn } = await start();
    startTurn('visible-turn');
    const request = transport.request.bind(transport);
    const writes: unknown[] = [];
    vi.spyOn(transport, 'request').mockImplementation(async (method, params) => {
      if (method === 'turn/interrupt') {
        writes.push(params);
        if (writes.length === 1) throw Object.assign(new Error('no active turn to interrupt'), { rpcError: true, rpcCode: -32600 });
        queueMicrotask(() => transport.finishTurn('visible-turn', 'interrupted'));
      }
      return request(method, params);
    });
    const beforeWrite = vi.fn(() => {
      if (changed && writes.length) throw new AppError('NATIVE_STOP_TARGET_CHANGED', 'The original task changed before stopping', 409);
    });
    try {
      const operation = h.adapter.interrupt(h.host, h.session, h.profile, {
        expectedStop: { requestId: 'stop-visible', nativeSessionId: 'native-thread', turnId: 'visible-turn' }, beforeWrite,
      });
      if (changed) await expect(operation).rejects.toMatchObject({ code: 'NATIVE_STOP_TARGET_CHANGED' });
      else await operation;
      const target = { threadId: 'native-thread', turnId: 'visible-turn' };
      expect(writes).toEqual(changed ? [target] : [target, target]);
      expect(beforeWrite).toHaveBeenCalledTimes(2);
    } finally { await h.adapter.close(h.host); }
  });

  it('reports a definitive command RPC rejection without leaving an unbound operation', async () => {
    const { h, transport, receipts } = await start();
    const request = transport.request.bind(transport);
    vi.spyOn(transport, 'request').mockImplementation(async (method, params) => {
      if (method === 'review/start') throw Object.assign(new Error('method not found'), { rpcError: true, rpcCode: -32601 });
      return request(method, params);
    });
    const emitted = vi.mocked(h.host.emitEvent);
    try {
      await expect(h.send('rejected-review', undefined, undefined, '/review')).rejects.toMatchObject({ rpcError: true });
      expect(receipts()).toHaveLength(0);
      expect(emitted.mock.calls.map(([, event]) => event)).toContainEqual(expect.objectContaining({
        type: 'native_input_rejected', runId: 'run-rejected-review', data: expect.objectContaining({ commandId: 'rejected-review', receiptKind: 'native_command' }),
      }));
      await expect(h.adapter.interrupt(h.host, h.session, h.profile)).resolves.toBeUndefined();
    } finally { await h.adapter.close(h.host); }
  });

  it('does not claim compaction within an unrelated user turn', async () => {
    const { h, transport, receipts, startTurn, compaction, writes } = await start();
    const gate = h.deferEndpointRequest(transport.remoteAddress, 'thread/compact/start');
    let sending: Promise<unknown> | undefined;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      sending = h.send('compact', undefined, undefined, '/compact').catch(error => error);
      await gate.entered;
      startTurn('user-turn');
      transport.emitNativeNotification('item/started', { threadId: 'native-thread', turnId: 'user-turn', item: {
        type: 'userMessage', id: 'tui-user', content: [{ type: 'text', text: 'A separate TUI message' }],
      } });
      compaction('user-turn');
      transport.finishTurn('user-turn', 'completed');
      gate.release();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(receipts()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await sending).toBeInstanceOf(Error);
      expect(receipts()).toHaveLength(0);
      expect(h.adapter.status(h.host, h.session).activeTurn).toBeUndefined();
      expect(writes().map(({ method }) => method)).toEqual(['thread/compact/start']);
    } finally { gate.release(); await h.adapter.close(h.host); await sending; vi.useRealTimers(); }
  });

  it('does not bind a delayed compaction from an already ended unmapped turn', async () => {
    const { h, transport, receipts, startTurn, compaction } = await start();
    startTurn('old-native');
    transport.finishTurn('old-native', 'completed');
    const gate = h.deferEndpointRequest(transport.remoteAddress, 'thread/compact/start');
    let sending: Promise<unknown> | undefined;
    try {
      sending = h.send('new-command', undefined, undefined, '/compact').catch(error => error);
      await gate.entered;
      compaction('old-native');
      gate.release();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(receipts()).toHaveLength(0);
      startTurn('new-native');
      compaction('new-native');
      await sending;
      expect(receipts()).toEqual([expect.objectContaining({ nativeTurnId: 'new-native' })]);
    } finally { gate.release(); await h.adapter.close(h.host); await sending; }
  });

  it('continues processing a definitive RPC rejection after Stop releases the local wait', async () => {
    const { h, transport } = await start();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let refuse!: (error: Error) => void;
    const request = transport.request.bind(transport);
    vi.spyOn(transport, 'request').mockImplementation(async (method, params) => {
      if (method === 'review/start') { entered(); return new Promise((_resolve, reject) => { refuse = reject; }); }
      return request(method, params);
    });
    const sending = h.send('late-rejection', undefined, undefined, '/review').catch(error => error);
    try {
      await started;
      h.adapter.requestInterrupt(h.host, h.session);
      expect(await sending).toBeInstanceOf(Error);
      refuse(Object.assign(new Error('method not found'), { rpcError: true, rpcCode: -32601 }));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(vi.mocked(h.host.emitEvent).mock.calls.map(([, event]) => event)).toContainEqual(expect.objectContaining({
        type: 'native_input_rejected', data: expect.objectContaining({ commandId: 'late-rejection', receiptKind: 'native_command' }),
      }));
      await expect(h.adapter.interrupt(h.host, h.session, h.profile)).resolves.toBeUndefined();
    } finally { await h.adapter.close(h.host); }
  });

  it('keeps a compact unconfirmed when a second turn makes its item proof ambiguous before ACK', async () => {
    const { h, transport, receipts, startTurn, compaction, writes } = await start();
    const gate = h.deferEndpointRequest(transport.remoteAddress, 'thread/compact/start');
    let sending: Promise<unknown> | undefined;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      sending = h.send('ambiguous-compact', undefined, undefined, '/compact').catch(error => error);
      await gate.entered;
      startTurn('candidate-one');
      compaction('candidate-one');
      transport.finishTurn('candidate-one', 'completed');
      startTurn('candidate-two');
      compaction('candidate-two');
      gate.release();
      await new Promise<void>(resolve => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await sending).toBeInstanceOf(Error);
      expect(receipts()).toHaveLength(0);
      expect(h.adapter.status(h.host, h.session).activeTurn?.ownerRunId).toBeUndefined();
      expect(writes().map(({ method }) => method)).toEqual(['thread/compact/start']);
    } finally { gate.release(); await h.adapter.close(h.host); await sending; vi.useRealTimers(); }
  });

  it('binds a compact completed before ACK without claiming or reviving another turn', async () => {
    const { h, transport, receipts, startTurn, writes } = await start();
    const gate = h.deferEndpointRequest(transport.remoteAddress, 'thread/compact/start');
    let sending: Promise<unknown> | undefined;
    try {
      sending = h.send('fast-compact', undefined, undefined, '/compact').catch(error => error);
      await gate.entered;
      startTurn('fast-command');
      transport.finishTurn('fast-command', 'completed', { items: [{ type: 'contextCompaction', id: 'fast-item' }] });
      gate.release();
      expect(await sending).toBeUndefined();
      expect(receipts()).toEqual([expect.objectContaining({ runId: 'run-fast-compact', nativeTurnId: 'fast-command' })]);
      expect(h.adapter.status(h.host, h.session).activeTurn).toBeUndefined();
      expect(h.adapter.status(h.host, h.session).phase).toBe('idle');
      startTurn('next-tui');
      expect(h.adapter.status(h.host, h.session).activeTurn).toMatchObject({ turnId: 'next-tui' });
      expect(h.adapter.status(h.host, h.session).activeTurn?.ownerRunId).toBeUndefined();
      transport.finishTurn('next-tui', 'completed');
      expect(h.adapter.status(h.host, h.session).activeTurn).toBeUndefined();
      expect(receipts()).toHaveLength(1);
      expect(writes().map(({ method }) => method)).toEqual(['thread/compact/start']);
    } finally { gate.release(); await h.adapter.close(h.host); await sending; }
  });
});
