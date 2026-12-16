import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activityOfEvent } from '../../journal/activity.js';
import type { NativeDispatchBinding } from '../types.js';
import type { CodexSessionRuntime } from './runtime.js';
import * as codexConfig from './config.js';
import { codexFlavor, traexFlavor } from './flavors.js';
import { prime, fakeProbe, makeHarness, makeBinding, waitFor } from '../../../../../tests/helpers/codex-backend-harness.js';
beforeEach(() => { vi.spyOn(codexConfig, 'probeAppServer').mockResolvedValue(fakeProbe); });
afterEach(() => { vi.restoreAllMocks(); });

describe('TRAE CLI flavor', () => {
  const traex = () => makeHarness({ flavor: traexFlavor });

  it.each(['list first', 'backgrounded first'])('keeps a detached preview active after the native foreground ends (%s)', async order => {
    const h = traex();
    let unsubscribe = () => {};
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const transport = h.transport!;
      const terminal = { processId: '52007', itemId: 'preview-shell', command: 'npm run preview', cwd: h.project.cwd };
      transport.setTerminals([terminal], { outcome: 'terminationRequested' });
      transport.setThreadStatus('active');
      const item = { type: 'commandExecution', id: terminal.itemId, processId: terminal.processId, command: terminal.command, status: 'backgrounded', exitCode: 0 };
      transport.setTurns([{ id: 'native-tui', status: 'inProgress', items: [] }]);
      transport.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'native-tui' } });
      transport.emitNativeNotification('item/started', { threadId: 'native-thread', turnId: 'native-tui', item: { ...item, status: 'inProgress', exitCode: null } });
      const lists = () => transport.requestParams.filter(request => request.method === 'thread/backgroundTerminals/list').length;
      if (order === 'list first') {
        unsubscribe = h.adapter.subscribe(h.host, h.session, h.profile, () => undefined);
        await waitFor(() => lists() === 1 ? true : undefined);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(h.adapter.status(h.host, h.session).activity?.background).toBeUndefined();
      }
      transport.emitNativeNotification('item/completed', { threadId: 'native-thread', turnId: 'native-tui', item });
      if (order !== 'list first') unsubscribe = h.adapter.subscribe(h.host, h.session, h.profile, () => undefined);
      await waitFor(() => h.adapter.status(h.host, h.session).activity?.background === 1 ? true : undefined);
      // Explicit detachment needs one list, not two post-completion observations.
      expect(lists()).toBe(order === 'list first' ? 2 : 1);
      transport.setTurns([
        { id: 'old-turn', status: 'inProgress', items: [] },
        { id: 'native-tui', status: 'completed', items: [item, { type: 'agentMessage', id: 'native-answer', text: 'Preview is ready' }] },
      ]);
      transport.finishTurn('native-tui', 'completed');
      transport.emitNativeNotification('thread/status/changed', { threadId: 'native-thread', status: { type: 'active', activeFlags: [] } });
      await prime(h);
      expect(h.adapter.status(h.host, h.session)).toMatchObject({ phase: 'idle', activity: { background: 1 } });
      expect(h.adapter.status(h.host, h.session).activeTurn).toBeUndefined();
      // No command mapping exists for the TUI turn. A read ending before its live end must not
      // regress the foreground fence, then revive it from a late same-turn inProgress copy.
      transport.setTurns([{ id: 'old-turn', status: 'completed', items: [] }]);
      await prime(h);
      transport.setTurns([{ id: 'native-tui', status: 'inProgress', items: [item] }]);
      await prime(h);
      expect(h.adapter.status(h.host, h.session)).toMatchObject({ phase: 'idle', activity: { background: 1 } });
      await h.send('next-ordinary');
      expect(transport.requestParams.filter(request => request.method === 'turn/start')).toHaveLength(1);
      expect(transport.lastParams('turn/steer')).toBeUndefined();
      // The old history window cannot clear this new run, and its completion does not end the preview.
      await prime(h);
      expect(h.adapter.status(h.host, h.session)).toMatchObject({ phase: 'busy', activeTurn: { turnId: 'turn-1' }, activity: { background: 1 } });
      transport.finishTurn('turn-1', 'completed');
      expect(h.adapter.status(h.host, h.session).activity?.background).toBe(1);
      const activityId = 'traex:terminal:52007';
      const gate = h.deferEndpointRequest(transport.remoteAddress, 'thread/backgroundTerminals/stop');
      const first = h.adapter.stopActivity(h.host, h.session, h.profile, activityId);
      await gate.entered;
      const second = h.adapter.stopActivity(h.host, h.session, h.profile, activityId);
      gate.release();
      await expect(Promise.all([first, second])).resolves.toEqual([expect.objectContaining({ status: 'stopped' }), expect.objectContaining({ status: 'stopped' })]);
      expect(transport.requestParams.filter(request => request.method === 'thread/backgroundTerminals/stop')).toHaveLength(1);
      const persisted = () => h.host.journal!.activityEntities(h.session.id).map(entity => activityOfEvent(entity.payload)).find(activity => activity?.id === activityId);
      expect(persisted()?.status).toBe('stopped');
      const before = lists();
      transport.setTerminals([terminal]);
      transport.emitNativeNotification('item/completed', { threadId: 'native-thread', turnId: 'native-tui', item });
      await waitFor(() => lists() > before ? true : undefined);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(h.adapter.status(h.host, h.session).activity?.background).toBeUndefined();
      expect(persisted()?.status).toBe('stopped');
    } finally { unsubscribe(); await h.adapter.close(h.host); }
  });

  it('keeps provisional or unknown foreground work busy and a rejected send cannot erase a native end', async () => {
    const h = traex();
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const transport = h.transport!;
      transport.setThreadStatus('active');
      await prime(h);
      expect(h.adapter.status(h.host, h.session).phase).toBe('busy');
      transport.setTurns([{ id: 'native-new', status: 'interrupted', items: [] }]);
      await prime(h);
      expect(h.adapter.status(h.host, h.session).phase).toBe('busy');
      transport.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'native-new' } });
      await prime(h);
      expect(h.adapter.status(h.host, h.session)).toMatchObject({ phase: 'busy', activeTurn: { turnId: 'native-new' } });
      transport.finishTurn('native-new', 'completed');
      await prime(h);
      expect(h.adapter.status(h.host, h.session).phase).toBe('idle');
      const request = transport.request.bind(transport);
      transport.request = async (method, params) => {
        if (method === 'turn/start') throw new Error('rejected before starting');
        return await request(method, params);
      };
      await expect(h.send('rejected')).rejects.toThrow('rejected before starting');
      transport.emitNativeNotification('thread/status/changed', { threadId: 'native-thread', status: { type: 'active', activeFlags: [] } });
      expect(h.adapter.status(h.host, h.session).phase).toBe('idle');
    } finally { await h.adapter.close(h.host); }
  });

  it.each([
    ['on-request', 'on-request', 'user', ':workspace'],
    ['auto-review', 'on-request', 'auto_review', ':workspace'],
    ['danger-full-access', 'never', 'user', ':danger-full-access'],
    ['read-only', 'on-request', 'user', ':read-only'],
  ])('uses native TRAE permission profile and reviewer for %s', async (approval, approvalPolicy, approvalsReviewer, id) => {
    const h = traex();
    h.session.approval = approval;
    await h.send('permission-turn', 'probe-model', approval);
    const expected = { approvalPolicy, approvalsReviewer, permissions: { type: 'profile', id } };
    expect(h.transport!.lastParams('thread/start')).toMatchObject(expected);
    expect(h.transport!.lastParams('turn/start')).toMatchObject(expected);
    expect(h.transport!.lastParams('thread/start')).not.toHaveProperty('sandbox');
    expect(h.transport!.lastParams('turn/start')).not.toHaveProperty('sandboxPolicy');
    h.transport!.finishTurn('turn-1', 'completed');
    await h.adapter.configure(h.host, h.session, h.profile, { approval });
    expect(h.transport!.lastParams('thread/settings/update')).toMatchObject(expected);
    expect(h.transport!.lastParams('thread/settings/update')).not.toHaveProperty('sandboxPolicy');
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('adopts native permission changes once and keeps partial configuration in the same mode', async () => {
    const h = traex();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const settings = { approvalPolicy: 'on-request', approvalsReviewer: 'guardian_subagent', activePermissionProfile: { id: ':workspace', modifications: [] } };
    h.transport!.emitNativeNotification('thread/settings/updated', { threadId: 'another-thread', threadSettings: settings });
    expect(h.session.approval).toBe('on-request');
    h.transport!.emitNativeNotification('thread/settings/updated', { threadId: 'native-thread', threadSettings: settings });
    h.transport!.emitNativeNotification('thread/settings/updated', { threadId: 'native-thread', threadSettings: settings });
    expect(h.session.approval).toBe('auto-review');
    expect(h.host.bumpConfig).toHaveBeenCalledOnce();
    expect(h.session.configRevision).toBe(1);
    // A previously prepared dispatch must not restore the old Full Access snapshot.
    await h.send('native-auto', 'probe-model', 'danger-full-access');
    expect(h.adapter.status(h.host, h.session).approval).toBe('auto-review');
    expect(h.transport!.lastParams('turn/start')).not.toHaveProperty('permissions');
    // A settings update can target the next turn without resuming or interrupting the running one.
    const narrowed = { approvalPolicy: 'on-request', approvalsReviewer: 'user', activePermissionProfile: { id: ':read-only', modifications: [] } };
    h.transport!.setSettingsUpdateResponse(narrowed);
    await h.adapter.configure(h.host, h.session, h.profile, { model: 'next-model' });
    expect(h.session.approval).toBe('read-only');
    expect(h.host.bumpConfig).toHaveBeenCalledTimes(2);
    // A later notification outranks an older response, even when it repeats the recorded mode.
    h.transport!.setSettingsUpdateResponse({ approvalPolicy: 'never', approvalsReviewer: 'user', activePermissionProfile: { id: ':danger-full-access', modifications: [] } });
    const gate = h.deferEndpointRequest(h.transport!.remoteAddress, 'thread/settings/update');
    const configuring = h.adapter.configure(h.host, h.session, h.profile, { model: 'next-model' });
    await gate.entered;
    h.transport!.emitNativeNotification('thread/settings/updated', { threadId: 'native-thread', threadSettings: narrowed });
    gate.release();
    await configuring;
    expect(h.session.approval).toBe('read-only');
    expect(h.host.bumpConfig).toHaveBeenCalledTimes(2);
    expect(h.transport!.lastParams('thread/settings/update')).toMatchObject({ model: 'next-model' });
    expect(h.transport!.lastParams('thread/settings/update')).not.toHaveProperty('permissions');
    expect(h.transport!.lastParams('thread/settings/update')).not.toHaveProperty('approvalsReviewer');
    expect(h.transport!.lastParams('thread/resume')).toBeUndefined();
    expect(h.transport!.lastParams('turn/interrupt')).toBeUndefined();
    await h.adapter.dispose(h.host, h.session.id);
  });

  it.each(['read-only', 'danger-full-access'])('keeps newer native permissions when an explicit %s update reply arrives later', async reported => {
    const h = traex();
    const endpoint = h.registerEndpoint('unix:///trae-permission-resume.sock');
    endpoint.setLoadedThreads(['native-thread']);
    endpoint.setThreadSettings({ approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: {
      type: 'workspaceWrite', networkAccess: true, writableRoots: [], excludeTmpdirEnvVar: false, excludeSlashTmp: false,
    }, activePermissionProfile: null });
    h.session.nativeSessionId = 'native-thread';
    h.session.nativeRuntime = makeBinding(h, endpoint.remoteAddress);
    await prime(h);
    const unsubscribe = h.adapter.subscribe(h.host, h.session, h.profile, () => undefined);
    await waitFor(() => h.session.approval === 'auto-review' ? true : undefined);
    expect(h.session.approval).toBe('auto-review');
    const requested = reported === 'read-only' ? 'danger-full-access' : 'read-only';
    const nativeSettings = (mode: string) => ({ approvalPolicy: mode === 'read-only' ? 'on-request' : 'never', approvalsReviewer: 'user',
      activePermissionProfile: { id: mode === 'read-only' ? ':read-only' : ':danger-full-access', modifications: [] },
    });
    h.transport!.setSettingsUpdateResponse(nativeSettings(requested));
    const gate = h.deferEndpointRequest(endpoint.remoteAddress, 'thread/settings/update');
    const change = h.adapter.configure(h.host, h.session, h.profile, { approval: requested });
    await gate.entered;
    h.transport!.emitNativeNotification('thread/settings/updated', { threadId: 'native-thread', threadSettings: nativeSettings(reported) });
    expect(h.session.approval).toBe('auto-review');
    expect(h.host.bumpConfig).toHaveBeenCalledOnce();
    gate.release();
    const configured = await change;
    expect(configured.approval).toBe(reported);
    // The service persists the driver's effective configuration before releasing the outer lock.
    h.host.bumpConfig(h.session.id, { approval: configured.approval });
    expect(h.adapter.status(h.host, h.session).approval).toBe(reported);
    expect(h.transport!.lastParams('thread/settings/update')).toMatchObject({ approvalsReviewer: 'user', permissions: { id: nativeSettings(requested).activePermissionProfile.id } });
    await h.send('after-permission-update', 'probe-model', requested);
    expect(h.transport!.lastParams('turn/start')).not.toHaveProperty('permissions');
    expect(h.adapter.status(h.host, h.session).approval).toBe(reported);
    unsubscribe();
    await h.adapter.dispose(h.host, h.session.id);
  });

  it.each(['open', 'observer'])('does not restore stale permissions from a delayed %s resume response', async action => {
    const h = traex();
    const endpoint = h.registerEndpoint(`unix:///trae-${action}-permission-race.sock`);
    endpoint.setLoadedThreads(['native-thread']);
    endpoint.setThreadSettings({ approvalPolicy: 'never', approvalsReviewer: 'user', activePermissionProfile: { id: ':danger-full-access', modifications: [] } });
    h.session.nativeSessionId = 'native-thread';
    h.session.nativeRuntime = makeBinding(h, endpoint.remoteAddress);
    h.session.approval = 'danger-full-access';
    const gate = h.deferEndpointRequest(endpoint.remoteAddress, 'thread/resume');
    const unsubscribe = action === 'observer' ? h.adapter.subscribe(h.host, h.session, h.profile, () => undefined) : undefined;
    const opening = action === 'open' ? h.adapter.openOrResume(h.host, h.session, h.project, h.profile) : undefined;
    await gate.entered;
    h.transport!.emitNativeNotification('thread/settings/updated', { threadId: 'native-thread', threadSettings: {
      approvalPolicy: 'on-request', approvalsReviewer: 'user', activePermissionProfile: { id: ':read-only', modifications: [] },
    } });
    gate.release();
    await opening;
    await waitFor(() => h.adapter.status(h.host, h.session).connection?.state === 'connected' ? true : undefined);
    expect(h.session.approval).toBe('read-only');
    expect(h.host.bumpConfig).toHaveBeenCalledOnce();
    await h.send('after-resume-permission', 'probe-model', 'danger-full-access');
    expect(h.transport!.lastParams('turn/start')).not.toHaveProperty('permissions');
    expect(h.adapter.status(h.host, h.session).approval).toBe('read-only');
    unsubscribe?.();
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('adopts a later native change when a pending permission turn is acknowledged', async () => {
    const h = traex();
    h.session.approval = 'read-only';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.session.configPending = true;
    const gate = h.deferEndpointRequest(h.transport!.remoteAddress, 'turn/start');
    const sending = h.send('pending-permission-race', 'probe-model', 'read-only');
    await gate.entered;
    h.transport!.emitNativeNotification('thread/settings/updated', { threadId: 'native-thread', threadSettings: {
      approvalPolicy: 'never', approvalsReviewer: 'user', activePermissionProfile: { id: ':danger-full-access', modifications: [] },
    } });
    gate.release();
    await sending;
    expect(h.session.configPending).toBe(false);
    expect(h.session.approval).toBe('danger-full-access');
    expect(h.adapter.status(h.host, h.session).approval).toBe('danger-full-access');
    h.transport!.finishTurn('turn-1', 'completed');
    await h.send('after-pending-permission-race', 'probe-model', 'read-only');
    expect(h.transport!.lastParams('turn/start')).not.toHaveProperty('permissions');
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('fences settings observed during model preparation without a companion terminal lookup', async () => {
    const h = traex();
    h.session.approval = 'danger-full-access';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const runtime = await (h.adapter as unknown as { ensureRuntime(...args: unknown[]): Promise<CodexSessionRuntime> }).ensureRuntime(h.host, h.session, h.project, h.profile);
    runtime.terminalId = 'permission-terminal';
    const terminalRead = vi.spyOn(h.host.terminal, 'get');
    const fences: NativeDispatchBinding[] = [];
    const sending = runtime.send({ runId: 'permission-run', commandId: 'permission-command', renderedText: 'Inspect', input: [{ type: 'text', text: 'Inspect' }],
      config: { model: 'probe-model', mode: 'default', approval: 'danger-full-access' }, nativeSessionId: 'native-thread',
      commitDispatchFence: binding => { if (binding) fences.push(binding); },
    });
    h.transport!.emitNativeNotification('thread/settings/updated', { threadId: 'native-thread', threadSettings: {
      approvalPolicy: 'on-request', approvalsReviewer: 'user', activePermissionProfile: { id: ':read-only', modifications: [] },
      collaborationMode: { mode: 'plan' },
    } });
    await sending;
    expect(terminalRead).not.toHaveBeenCalled();
    expect(fences[0]).not.toHaveProperty('terminalId');
    expect(fences[0]?.resolvedConfig?.approval).toBe('read-only');
    expect(fences[0]?.resolvedConfig?.mode).toBe('plan');
    expect(h.transport!.lastParams('turn/start')?.collaborationMode).toMatchObject({ mode: 'plan' });
    expect(h.transport!.lastParams('turn/start')).not.toHaveProperty('permissions');
    expect(h.session.approval).toBe('read-only');
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('reports the effective Codex sandbox without rewriting the selected preset', async () => {
    const recorded = JSON.parse(readFileSync(new URL('./fixtures/rpc/0.172.0/permission-readback.json', import.meta.url), 'utf8')) as Array<{ requested: string; settings: Record<string, unknown> }>;
    const readOnly = recorded.find(row => row.requested === 'read-only')!.settings;
    const h = makeHarness({ onTransport: transport => transport.setThreadSettings(readOnly) });
    h.session.approval = 'danger-full-access';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    expect(h.adapter.status(h.host, h.session).approval).toBe('read-only');
    const report = (threadSettings: Record<string, unknown>) => h.transport!.emitNativeNotification('thread/settings/updated', { threadId: 'native-thread', threadSettings });
    for (const { requested, settings } of recorded) {
      report(settings);
      expect(h.adapter.status(h.host, h.session).approval).toBe(requested);
    }
    report(readOnly);
    expect(h.adapter.status(h.host, h.session).approval).toBe('read-only');
    report({ model: 'another-model' });
    expect(h.adapter.status(h.host, h.session).approval).toBe('read-only');
    report({ ...readOnly, sandboxPolicy: { type: 'readOnly', networkAccess: true } });
    expect(h.adapter.status(h.host, h.session).approval).toBe('custom');
    const gate = h.deferEndpointRequest(h.transport!.remoteAddress, 'turn/start');
    const sending = h.send('turn-override', 'next-model', 'danger-full-access');
    await gate.entered;
    report({ model: 'next-model' });
    gate.release();
    await sending;
    expect(h.adapter.status(h.host, h.session).approval).toBeUndefined();
    h.transport!.finishTurn('turn-1', 'completed');

    const nextGate = h.deferEndpointRequest(h.transport!.remoteAddress, 'turn/start');
    const next = h.send('later-readback', 'next-model', 'danger-full-access');
    await nextGate.entered;
    report(readOnly);
    report({ model: 'next-model' });
    nextGate.release();
    await next;
    expect(h.adapter.status(h.host, h.session).approval).toBe('read-only');
    expect(h.session.approval).toBe('danger-full-access');
    expect(h.host.bumpConfig).not.toHaveBeenCalled();
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('updates live Codex thread permissions through thread/settings/update without resuming', async () => {
    const h = makeHarness({
      onTransport: transport => {
        transport.enableNativeSettings();
        transport.setThreadSettings({
          model: 'gpt-5-codex', cwd: h.project.cwd, approvalPolicy: 'on-request', approvalsReviewer: 'user',
          sandbox: { type: 'readOnly', networkAccess: false }, reasoningEffort: 'medium', serviceTier: null, activePermissionProfile: null,
        });
        transport.setResumeError('no rollout found for thread id native-thread');
      },
    });
    h.session.approval = 'read-only';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    expect(h.adapter.status(h.host, h.session).approval).toBe('read-only');

    await h.adapter.configure(h.host, h.session, h.profile, { approval: 'danger-full-access' });
    expect(h.transport!.lastParams('thread/resume')).toBeUndefined();
    expect(h.transport!.lastParams('thread/settings/update')).toMatchObject({
      threadId: 'native-thread', approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'dangerFullAccess' },
    });
    expect(h.adapter.status(h.host, h.session).approval).toBe('danger-full-access');

    // A model-only switch must leave the thread's active permissions untouched.
    await h.adapter.configure(h.host, h.session, h.profile, { model: 'gpt-5.6-sol[effort=high]' });
    const modelOnly = h.transport!.lastParams('thread/settings/update')!;
    expect(modelOnly).toMatchObject({ threadId: 'native-thread', model: 'gpt-5.6-sol', effort: 'high' });
    for (const field of ['approvalPolicy', 'approvalsReviewer', 'sandboxPolicy']) expect(modelOnly).not.toHaveProperty(field);

    // When `thread/settings/update` acknowledges `{}` before `thread/settings/updated` arrives,
    // clear the stale pre-switch readback until the authoritative notification lands.
    h.transport!.enableNativeSettings(true);
    h.transport!.setThreadSettings({
      model: 'gpt-5.6-sol', cwd: h.project.cwd, approvalPolicy: 'never', approvalsReviewer: 'user',
      sandbox: { type: 'dangerFullAccess' }, reasoningEffort: 'high', serviceTier: null, activePermissionProfile: null,
    });
    await h.adapter.configure(h.host, h.session, h.profile, { approval: 'read-only' });
    expect(h.adapter.status(h.host, h.session).approval).toBeUndefined();
    h.transport!.emitNativeNotification('thread/settings/updated', {
      threadId: 'native-thread',
      threadSettings: { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly', networkAccess: false }, activePermissionProfile: null },
    });
    expect(h.adapter.status(h.host, h.session).approval).toBe('read-only');
    await h.adapter.dispose(h.host, h.session.id);
  });

  it.each([
    { activePermissionProfile: { id: ':workspace', modifications: [{ type: 'additionalWritableRoot', path: '/extra' }] } },
    { activePermissionProfile: null, sandboxPolicy: { type: 'workspaceWrite', networkAccess: false, writableRoots: [], excludeTmpdirEnvVar: false, excludeSlashTmp: false } },
  ])('preserves customized native permissions through model changes and ordinary turns: %j', async customization => {
    const h = traex();
    h.session.approval = 'danger-full-access';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.transport!.emitNativeNotification('thread/settings/updated', { threadId: 'native-thread', threadSettings: {
      approvalPolicy: 'on-request', approvalsReviewer: 'user', ...customization,
    } });
    expect(h.session.approval).toBe('danger-full-access');
    expect(h.adapter.status(h.host, h.session).approval).toBe('custom');
    expect(h.host.bumpConfig).not.toHaveBeenCalled();
    await h.adapter.configure(h.host, h.session, h.profile, { model: 'next-model' });
    const settings = h.transport!.lastParams('thread/settings/update')!;
    for (const field of ['permissions', 'permissionProfile', 'approvalPolicy', 'approvalsReviewer', 'sandboxPolicy']) expect(settings).not.toHaveProperty(field);
    await h.send('preserve-custom', 'next-model', h.session.approval!);
    const params = h.transport!.lastParams('turn/start')!;
    for (const field of ['permissions', 'permissionProfile', 'approvalPolicy', 'approvalsReviewer', 'sandboxPolicy']) expect(params).not.toHaveProperty(field);
    h.transport!.finishTurn('turn-1', 'completed');
    await h.adapter.configure(h.host, h.session, h.profile, { approval: 'read-only' });
    expect(h.transport!.lastParams('thread/settings/update')).toMatchObject({ permissions: { id: ':read-only' }, approvalsReviewer: 'user' });
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('keeps an offline permission switch pending until a turn applies it after native attachment', async () => {
    const h = traex();
    const endpoint = h.registerEndpoint('unix:///trae-pending-permission.sock');
    endpoint.setLoadedThreads(['native-thread']);
    endpoint.setThreadSettings({ approvalPolicy: 'never', approvalsReviewer: 'user', activePermissionProfile: { id: ':danger-full-access', modifications: [] } });
    h.session.nativeSessionId = 'native-thread';
    h.session.nativeRuntime = makeBinding(h, endpoint.remoteAddress);
    const configured = await h.adapter.configure(h.host, h.session, h.profile, { approval: 'read-only' });
    Object.assign(h.session, configured);
    expect(h.session.configPending).toBe(true);
    const unsubscribe = h.adapter.subscribe(h.host, h.session, h.profile, () => undefined);
    await waitFor(() => h.adapter.status(h.host, h.session).connection?.state === 'connected' ? true : undefined);
    expect(h.session.approval).toBe('read-only');
    await h.send('pending-permission', 'probe-model', h.session.approval!);
    expect(h.transport!.lastParams('turn/start')).toMatchObject({ approvalPolicy: 'on-request', approvalsReviewer: 'user', permissions: { id: ':read-only' } });
    expect(h.session.configPending).toBe(false);
    expect(h.session.approval).toBe('read-only');
    unsubscribe();
    await h.adapter.dispose(h.host, h.session.id);
  });

  it.each([codexFlavor, traexFlavor])('publishes advertised Standard/Max contexts only for TRAE models ($id)', async flavor => {
    const h = makeHarness({ flavor });
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.transport!.setModels([
      { model: 'openrouter-4o', supportedReasoningEfforts: [{ reasoningEffort: 'max', description: 'Max reasoning' }], businessMetadata: { variants: {
        standard_key: 'openrouter-4o__dev', standard_context_window: 200_000,
        max_key: 'openrouter-4o__max', max_context_window: 1_000_000,
      } } },
      { model: 'standard-only', businessMetadata: { variants: { standard_key: 'standard-only__dev', max_key: null } } },
      { model: 'no-metadata' },
    ]);
    const models = await h.adapter.listModels(h.host, h.project, h.profile, h.session);
    const context = models[0]!.configOptions.find(option => option.id === 'context');
    if (flavor.id === 'traex') {
      expect(context).toMatchObject({ category: 'model_config', currentValue: 'standard', options: [
        { value: 'standard', name: 'Standard · 200K' }, { value: 'max', name: 'Max · 1M' },
      ] });
    } else expect(context).toBeUndefined();
    expect(models[0]!.configOptions.find(option => option.id === 'effort')?.options[0]?.value).toBe('max');
    expect(models.slice(1).every(model => model.configOptions.every(option => option.id !== 'context'))).toBe(true);
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('carries Max through native creation, resume and turns, and clears it atomically when changing models', async () => {
    const h = traex();
    h.session.model = 'openrouter-4o[context=max,effort=high]';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    expect(h.transport!.lastParams('thread/start')).toMatchObject({ model: 'openrouter-4o', config: {
      model_backend_variant: 'max', model_reasoning_effort: 'high',
    } });

    await h.adapter.configure(h.host, h.session, h.profile, { model: 'openrouter-4o[context=standard,effort=high]', mode: 'plan', approval: 'read-only' });
    expect(h.transport!.lastParams('thread/resume')).toBeUndefined();
    expect(h.transport!.lastParams('thread/settings/update')).toMatchObject({ model: 'openrouter-4o', modelBackendVariant: 'standard', effort: 'high',
      approvalPolicy: 'on-request', approvalsReviewer: 'user', permissions: { type: 'profile', id: ':read-only' },
      collaborationMode: { mode: 'plan', settings: { model: 'openrouter-4o', reasoning_effort: 'high' } },
    });
    await h.send('max-turn', 'openrouter-4o[context=max,effort=max]', 'read-only', 'Plan it', 'plan');
    expect(h.transport!.lastParams('turn/start')).toMatchObject({ model: 'openrouter-4o', modelBackendVariant: 'max', effort: 'max',
      collaborationMode: { mode: 'plan', settings: { model: 'openrouter-4o', reasoning_effort: 'max' } },
    });
    h.transport!.finishTurn('turn-1', 'completed');
    await h.adapter.configure(h.host, h.session, h.profile, { model: 'gpt-5.2' });
    expect(h.transport!.lastParams('thread/settings/update')).toMatchObject({ model: 'gpt-5.2', modelBackendVariant: 'standard', effort: null });
    await h.send('plain-turn', 'gpt-5.2');
    expect(h.transport!.lastParams('turn/start')).toMatchObject({ model: 'gpt-5.2', modelBackendVariant: 'standard' });
    await h.adapter.dispose(h.host, h.session.id);

    const resumed = traex();
    resumed.session.nativeSessionId = 'saved-trae-thread';
    resumed.session.model = 'openrouter-4o[context=max]';
    await resumed.adapter.openOrResume(resumed.host, resumed.session, resumed.project, resumed.profile);
    expect(resumed.transport!.lastParams('thread/resume')).toMatchObject({ threadId: 'saved-trae-thread', model: 'openrouter-4o', config: { model_backend_variant: 'max' } });
    await resumed.adapter.dispose(resumed.host, resumed.session.id);
  });

  it('rejects an invalid TRAE context before fencing a native submission', async () => {
    const h = traex();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await expect(h.send('invalid-context', 'openrouter-4o[context=1m]')).rejects.toMatchObject({ code: 'INVALID_NATIVE_MODEL' });
    expect(h.dispatchFences).toHaveLength(0);
    expect(h.transport!.lastParams('turn/start')).toBeUndefined();
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('maps Codex Plan and Agent to the same native settings on the live thread and the next turn', async () => {
    vi.mocked(codexConfig.probeAppServer).mockResolvedValue({ ...fakeProbe, version: 'codex-cli 0.177.3' });
    const h = makeHarness();
    try {
      expect(await h.adapter.capabilities(h.host, h.profile)).toMatchObject({ supportsModeSelection: true, modes: [{ id: 'agent' }, { id: 'plan' }] });
      const model = 'gpt-5.4[effort=high]';
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      for (const [mode, native, turn] of [['plan', 'plan', 1], ['agent', 'default', 2]] as const) {
        expect(await h.adapter.configure(h.host, h.session, h.profile, { mode, model })).toMatchObject({ mode });
        const settings = { mode: native, settings: { model: 'gpt-5.4', reasoning_effort: 'high' } };
        expect(h.transport!.lastParams('thread/settings/update')?.collaborationMode).toEqual(settings);
        await h.send('cmd-' + mode, model, 'on-request', 'Inspect it', mode);
        expect(h.transport!.lastParams('turn/start')?.collaborationMode).toEqual(settings);
        h.transport!.finishTurn('turn-' + turn, 'completed');
      }
      h.transport!.serverUserAgent = undefined;
      await expect(h.send('old-process', model, 'on-request', 'Plan it', 'plan')).rejects.toMatchObject({ code: 'NATIVE_MODE_UNSUPPORTED' });
      expect(h.dispatchFences).toHaveLength(2);
    } finally { await h.adapter.close(h.host); }
  });

  it('states a chosen collaboration mode with each turn, and leaves an unchosen one alone', async () => {
    const h = traex();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.send('cmd-plan', 'GPT-5.5', 'on-request', 'Plan it', 'plan');
    expect(h.transport!.lastParams('turn/start')!.collaborationMode).toEqual({ mode: 'plan', settings: { model: 'GPT-5.5', reasoning_effort: null } });
    h.transport!.finishTurn('turn-1', 'completed');
    await h.send('cmd-code', 'GPT-5.5');
    expect(h.transport!.lastParams('turn/start')).not.toHaveProperty('collaborationMode');
    expect(await h.adapter.capabilities(h.host, h.profile)).toMatchObject({ supportsModeSelection: true, modes: [{ id: 'default' }, { id: 'plan' }] });
    await h.adapter.dispose(h.host, h.session.id);
    // With the CLI default selected, start returns the real model at top level. A mode-only
    // configuration must use it, not silently drop collaborationMode or invent a model.
    const defaultModel = traex();
    defaultModel.registerEndpoint('unix:///fake-codex-1.sock').setThreadSettings({ model: 'cli-default-model' });
    await defaultModel.adapter.openOrResume(defaultModel.host, defaultModel.session, defaultModel.project, defaultModel.profile);
    await defaultModel.adapter.configure(defaultModel.host, defaultModel.session, defaultModel.profile, { mode: 'plan' });
    expect(defaultModel.transport!.lastParams('thread/start')).toMatchObject({ model: null });
    expect(defaultModel.transport!.lastParams('thread/settings/update')).toMatchObject({ collaborationMode: { mode: 'plan', settings: { model: 'cli-default-model' } } });
    expect(defaultModel.transport!.lastParams('thread/settings/update')).not.toHaveProperty('model');
    await defaultModel.adapter.close(defaultModel.host);
  });

  it.each(['before the RPC returns', 'after the confirmation timeout'])('confirms a mode change resolved %s', async resolution => {
    const h = traex();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.send('cmd-plan', 'GPT-5.5', 'on-request', 'Plan it', 'plan');
    h.transport!.emitNativeNotification('item/completed', {
      threadId: 'native-thread', turnId: 'turn-1', startedAtMs: 2,
      item: { type: 'plan', id: 'turn-1-plan', text: '# Add hello.txt\n\n1. Create it.' },
    });
    h.transport!.emitNativeNotification('mode/changeRequested', {
      threadId: 'native-thread', turnId: 'turn-1', requestId: 'req-7', targetMode: 'default', reason: 'Plan is ready',
      allowedPrompts: [{ tool: 'Bash', prompt: 'run tests' }],
    });
    const card = await waitFor(() => h.adapter.interaction(h.host, h.session));
    expect(card).toMatchObject({ kind: 'plan', requestId: 'mode:req-7' });
    expect(card!.message).toContain('# Add hello.txt');
    expect(card!.message).toContain('- Bash: run tests');
    const response = { interactionId: card!.id, revision: card!.revision, requestId: 'web-mode', action: 'approve' } as const;
    const resolved = { threadId: 'native-thread', turnId: 'turn-1', requestId: 'req-7', targetMode: 'default', decision: 'approved' };
    const gate = resolution === 'before the RPC returns' ? h.deferEndpointRequest(h.transport!.remoteAddress, 'mode/change/respond') : undefined;
    const answering = h.adapter.respond(h.host, h.session, h.profile, response);
    if (gate) {
      await gate.entered;
      h.transport!.emitNativeNotification('mode/changeResolved', resolved);
      h.transport!.finishTurn('turn-1', 'completed');
      gate.release();
    }
    const result = await answering;
    expect(result.status).toBe(gate ? 'completed' : 'uncertain');
    expect(h.transport!.lastParams('mode/change/respond')).toEqual({ threadId: 'native-thread', requestId: 'req-7', decision: 'approved' });
    if (!gate) {
      expect((await h.adapter.respond(h.host, h.session, h.profile, { ...response, requestId: 'web-mode-retry', action: 'deny' })).status).toBe('uncertain');
      expect(h.transport!.requestParams.filter(entry => entry.method === 'mode/change/respond')).toHaveLength(1);
      h.transport!.emitNativeNotification('mode/changeResolved', resolved);
    }
    expect(h.adapter.interaction(h.host, h.session)).toBeUndefined();
    expect(h.getReceipt('web-mode')?.result.status).toBe('completed');
    expect(h.session.mode).toBe('default');
    expect((await h.adapter.respond(h.host, h.session, h.profile, response)).status).toBe('completed');
    expect(h.transport!.requestParams.filter(entry => entry.method === 'mode/change/respond')).toHaveLength(1);
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('requires complete mode resolution identity and handles native rejection and cancellation without a web reply', async () => {
    const h = traex();
    h.session.mode = 'plan';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.send('mode-identity', 'GPT-5.5', 'on-request', 'Plan it', 'plan');
    for (const decision of ['rejected', 'cancelled']) {
      const params = { threadId: 'native-thread', turnId: 'turn-1', requestId: `native-${decision}`, targetMode: 'default' };
      h.transport!.emitNativeNotification('mode/changeRequested', params);
      const card = await waitFor(() => h.adapter.interaction(h.host, h.session));
      if (decision === 'rejected') {
        const resolved = { ...params, decision };
        const invalid = [
          { ...resolved, threadId: undefined }, { ...resolved, threadId: 'other-thread' },
          { ...resolved, turnId: undefined }, { ...resolved, turnId: 'other-turn' },
          { ...resolved, requestId: 'other-request' }, { ...resolved, targetMode: undefined },
          { ...resolved, targetMode: 'plan' }, { ...resolved, decision: undefined }, { ...resolved, decision: 'accepted' },
        ];
        for (const notification of invalid) {
          h.transport!.emitNativeNotification('mode/changeResolved', notification);
          expect(h.adapter.interaction(h.host, h.session)?.id).toBe(card!.id);
          expect(h.session.mode).toBe('plan');
        }
      }
      h.transport!.emitNativeNotification('mode/changeResolved', { ...params, decision });
      expect(h.adapter.interaction(h.host, h.session)).toBeUndefined();
      expect(h.session.mode).toBe('plan');
    }
    expect(h.transport!.requestParams.filter(entry => entry.method === 'mode/change/respond')).toHaveLength(0);
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('expires NoPending mode requests as uncertain, removes the card, and never retries the obsolete native request', async () => {
    const h = traex();
    h.session.mode = 'default';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.send('mode-expired', 'GPT-5.5');
    h.transport!.setModeChangeError(Object.assign(new Error('No pending mode change found for request_id: expired-request'), { rpcCode: -32600, rpcError: true }));
    h.transport!.emitNativeNotification('mode/changeRequested', { threadId: 'native-thread', turnId: 'turn-1', requestId: 'expired-request', targetMode: 'plan' });
    const card = await waitFor(() => h.adapter.interaction(h.host, h.session));
    const response = { interactionId: card!.id, revision: card!.revision, requestId: 'web-expired', action: 'approve' };
    const result = await h.adapter.respond(h.host, h.session, h.profile, response);
    expect(result.status).toBe('uncertain');
    expect(h.getReceipt('web-expired')?.result).toEqual(result);
    expect(h.adapter.interaction(h.host, h.session)).toBeUndefined();
    expect(h.session.mode).toBe('default');
    expect(await h.adapter.respond(h.host, h.session, h.profile, response)).toEqual(result);
    expect((await h.adapter.respond(h.host, h.session, h.profile, { ...response, requestId: 'another-expired-retry' })).status).toBe('uncertain');
    expect(h.transport!.requestParams.filter(entry => entry.method === 'mode/change/respond')).toHaveLength(1);
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('does not resend a timed-out mode response under a new request id and confirms only the original choice on late resolution', async () => {
    const h = traex();
    h.session.mode = 'plan';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const params = { threadId: 'native-thread', turnId: 'turn-1', requestId: 'transport-timeout', targetMode: 'default' };
    h.transport!.emitNativeNotification('mode/changeRequested', params);
    const card = await waitFor(() => h.adapter.interaction(h.host, h.session));
    h.transport!.setModeChangeError(Object.assign(new Error('mode/change/respond timed out'), { code: 'ETIMEDOUT' }));
    const response = { interactionId: card!.id, revision: card!.revision, requestId: 'web-timeout', action: 'approve' };
    expect((await h.adapter.respond(h.host, h.session, h.profile, response)).status).toBe('uncertain');
    expect(h.adapter.interaction(h.host, h.session)?.id).toBe(card!.id);
    const retry = { ...response, requestId: 'web-timeout-retry', action: 'deny' };
    expect((await h.adapter.respond(h.host, h.session, h.profile, retry)).status).toBe('uncertain');
    expect(h.transport!.requestParams.filter(entry => entry.method === 'mode/change/respond')).toHaveLength(1);
    expect(h.getReceipt(response.requestId)?.result.status).toBe('uncertain');
    expect(h.getReceipt(retry.requestId)?.result.status).toBe('uncertain');
    h.transport!.emitNativeNotification('mode/changeResolved', { ...params, decision: 'approved' });
    expect(h.adapter.interaction(h.host, h.session)).toBeUndefined();
    expect((await h.adapter.respond(h.host, h.session, h.profile, response)).status).toBe('completed');
    expect((await h.adapter.respond(h.host, h.session, h.profile, retry)).status).toBe('uncertain');
    expect(h.transport!.requestParams.filter(entry => entry.method === 'mode/change/respond')).toHaveLength(1);
    await h.adapter.dispose(h.host, h.session.id);
  });

  it.each([
    ['approve', 'approved', 'completed'], ['deny', 'rejected', 'completed'], ['cancel', 'cancelled', 'completed'],
    ['approve', 'rejected', 'uncertain'],
  ])('keeps the actual native %s/%s receipt when resolution races an RPC error (%s)', async (action, decision, expected) => {
    const h = traex();
    h.session.mode = 'plan';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.send('mode-error-race', 'GPT-5.5', 'on-request', 'Plan it', 'plan');
    const params = { threadId: 'native-thread', turnId: 'turn-1', requestId: 'race-request', targetMode: 'default' };
    h.transport!.emitNativeNotification('mode/changeRequested', params);
    const card = await waitFor(() => h.adapter.interaction(h.host, h.session));
    h.transport!.setModeChangeError(Object.assign(new Error('mode/change/respond failed after native resolution'), { rpcCode: -32600, rpcError: true }));
    const gate = h.deferEndpointRequest(h.transport!.remoteAddress, 'mode/change/respond');
    const response = { interactionId: card!.id, revision: card!.revision, requestId: 'web-race', action };
    const answering = h.adapter.respond(h.host, h.session, h.profile, response);
    await gate.entered;
    h.transport!.emitNativeNotification('mode/changeResolved', { ...params, decision });
    // ExitPlanMode can resolve and complete its turn before the RPC returns.
    h.transport!.finishTurn('turn-1', 'completed');
    gate.release();
    const result = await answering;
    expect(result.status).toBe(expected);
    expect(h.getReceipt('web-race')?.result).toEqual(result);
    expect(h.adapter.interaction(h.host, h.session)).toBeUndefined();
    expect(h.session.mode).toBe(decision === 'approved' ? 'default' : 'plan');
    expect(await h.adapter.respond(h.host, h.session, h.profile, response)).toEqual(result);
    expect(h.transport!.requestParams.filter(entry => entry.method === 'mode/change/respond')).toHaveLength(1);
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('does not confirm a mode candidate from turn completion alone before the RPC succeeds', async () => {
    const h = traex();
    h.session.mode = 'plan';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.send('mode-turn-only', 'GPT-5.5', 'on-request', 'Plan it', 'plan');
    h.transport!.emitNativeNotification('mode/changeRequested', { threadId: 'native-thread', turnId: 'turn-1', requestId: 'turn-only', targetMode: 'default' });
    const card = await waitFor(() => h.adapter.interaction(h.host, h.session));
    const gate = h.deferEndpointRequest(h.transport!.remoteAddress, 'mode/change/respond');
    const answering = h.adapter.respond(h.host, h.session, h.profile, {
      interactionId: card!.id, revision: card!.revision, requestId: 'web-turn-only', action: 'approve',
    });
    await gate.entered;
    h.transport!.finishTurn('turn-1', 'completed');
    expect(h.getReceipt('web-turn-only')?.result.status).toBe('uncertain');
    expect(h.session.mode).toBe('plan');
    gate.release();
    expect((await answering).status).toBe('uncertain');
    expect(h.getReceipt('web-turn-only')?.result.status).toBe('uncertain');
    await h.adapter.dispose(h.host, h.session.id);
  }, 10_000);

  it.each(['before candidate', 'before native application', 'after native application'])('orders approved mode resolution against settings %s by candidate baseline or actual readback', async timing => {
    const h = traex();
    h.session.mode = 'plan';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const settings = { threadId: 'native-thread', threadSettings: { model: 'new-native-model', collaborationMode: { mode: 'plan' } } };
    h.transport!.emitNativeNotification('thread/settings/updated', settings);
    const params = { threadId: 'native-thread', turnId: 'turn-1', requestId: 'ordered-mode', targetMode: 'default' };
    h.transport!.emitNativeNotification('mode/changeRequested', params);
    expect(h.session.mode).toBe('plan'); // Requested is not applied.
    const card = h.adapter.interaction(h.host, h.session)!;
    if (timing === 'before candidate') h.transport!.emitNativeNotification('thread/settings/updated', settings);
    const candidateGate = h.deferEndpointRequest(h.transport!.remoteAddress, 'mode/change/respond');
    const answering = h.adapter.respond(h.host, h.session, h.profile, { interactionId: card.id, revision: card.revision, requestId: 'web-ordered-mode', action: 'approve' });
    await candidateGate.entered;
    if (timing !== 'before candidate') h.transport!.emitNativeNotification('thread/settings/updated', settings);
    const expected = timing === 'after native application' ? 'plan' : 'default';
    h.transport!.setSettingsUpdateResponse({ model: 'new-native-model', collaborationMode: { mode: expected } });
    const readbackGate = timing === 'before native application' ? h.deferEndpointRequest(h.transport!.remoteAddress, 'thread/settings/update') : undefined;
    h.transport!.emitNativeNotification('mode/changeResolved', { ...params, decision: 'approved' });
    candidateGate.release();
    expect((await answering).status).toBe('completed');
    let nextTurn: ReturnType<typeof h.send> | undefined;
    if (readbackGate) {
      await readbackGate.entered;
      nextTurn = h.send('mode-next-turn', 'new-native-model', 'on-request', 'Continue', h.session.mode);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(h.transport!.lastParams('turn/start')).toBeUndefined();
      readbackGate.release();
    }
    await waitFor(() => h.session.mode === expected ? true : undefined);
    expect(h.getReceipt('web-ordered-mode')?.result.status).toBe('completed');
    const readbacks = h.transport!.requestParams.filter(request => request.method === 'thread/settings/update');
    expect(readbacks).toEqual(timing === 'before candidate' ? [] : [{ method: 'thread/settings/update', params: { threadId: 'native-thread' } }]);
    await (nextTurn ?? h.send('mode-next-turn', 'new-native-model', 'on-request', 'Continue', h.session.mode));
    expect(h.transport!.lastParams('turn/start')?.collaborationMode).toMatchObject({ mode: expected, settings: { model: 'new-native-model' } });
    await h.adapter.close(h.host);
  });

  it('does not let an older mode resolution overwrite a newer identical native settings observation', async () => {
    const h = traex();
    h.session.mode = 'plan';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const settings = { threadId: 'native-thread', threadSettings: { collaborationMode: { mode: 'plan' } } };
    h.transport!.emitNativeNotification('thread/settings/updated', settings);
    const params = { threadId: 'native-thread', turnId: 'turn-1', requestId: 'stale-mode', targetMode: 'default' };
    h.transport!.emitNativeNotification('mode/changeRequested', params);
    h.transport!.emitNativeNotification('thread/settings/updated', settings);
    h.transport!.emitNativeNotification('mode/changeResolved', { ...params, decision: 'approved' });
    expect(h.adapter.interaction(h.host, h.session)).toBeUndefined();
    expect(h.session.mode).toBe('plan');
    await h.adapter.dispose(h.host, h.session.id);
  });

  it.each([false, true])('adopts an observer resume top-level mode/model without overwriting a raced settings observation (%s)', async raced => {
    const h = traex();
    h.session.mode = 'default';
    h.session.nativeSessionId = 'native-thread';
    const endpoint = 'unix:///mode-observer-resume.sock';
    const owner = h.registerEndpoint(endpoint);
    owner.setLoadedThreads(['native-thread']);
    owner.setThreadSettings({ model: 'native-default-model', collaborationMode: { mode: 'plan' } });
    h.session.nativeRuntime = makeBinding(h, endpoint);
    await prime(h);
    const runtime = await (h.adapter as unknown as { ensureRuntime(...args: unknown[]): Promise<CodexSessionRuntime> }).ensureRuntime(h.host, h.session, h.project, h.profile);
    const gate = h.deferEndpointRequest(endpoint, 'thread/resume');
    const attaching = runtime.attachLoadedOwner();
    await gate.entered;
    if (raced) h.transport!.emitNativeNotification('thread/settings/updated', { threadId: 'native-thread', threadSettings: { model: 'newer-native-model', collaborationMode: { mode: 'default' } } });
    gate.release();
    await attaching;
    expect(h.session.mode).toBe(raced ? 'default' : 'plan');
    const model = raced ? 'newer-native-model' : 'native-default-model';
    const configured = await h.adapter.configure(h.host, h.session, h.profile, { mode: 'plan' });
    expect(h.transport!.lastParams('thread/settings/update')).toMatchObject({ collaborationMode: { mode: 'plan', settings: { model } } });
    expect(h.transport!.lastParams('thread/settings/update')).not.toHaveProperty('model');
    expect(configured.mode).toBe('plan');
    await h.adapter.close(h.host);
  });

  it('returns newer mode observations from configure and preserves explicit selection through legacy empty replies', async () => {
    const h = traex();
    h.session.mode = 'plan';
    h.session.model = 'GPT-5.5';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const notification = { threadId: 'native-thread', threadSettings: { collaborationMode: { mode: 'plan' } } };
    h.transport!.emitNativeNotification('thread/settings/updated', notification);
    h.transport!.setSettingsUpdateResponse({ collaborationMode: { mode: 'default' } });
    const gate = h.deferEndpointRequest(h.transport!.remoteAddress, 'thread/settings/update');
    const configuring = h.adapter.configure(h.host, h.session, h.profile, { mode: 'default' });
    await gate.entered;
    h.transport!.emitNativeNotification('thread/settings/updated', notification);
    gate.release();
    const result = await configuring;
    expect(result.mode).toBe('plan');
    expect(h.session.mode).toBe('plan');
    // The service persists configure's return, so it too must retain the observed mode.
    h.host.bumpConfig(h.session.id, { mode: result.mode });
    await h.send('after-mode-race', 'GPT-5.5', 'on-request', 'Continue', h.session.mode);
    expect(h.transport!.lastParams('turn/start')?.collaborationMode).toMatchObject({ mode: 'plan' });
    // The published rolling-upgrade contract tolerates an empty settings reply. Without a
    // newer observation, the old remembered Plan mode must not overwrite this explicit choice.
    h.transport!.setSettingsUpdateResponse(null);
    const legacy = await h.adapter.configure(h.host, h.session, h.profile, { mode: 'default' });
    expect(h.transport!.lastParams('thread/settings/update')?.collaborationMode).toMatchObject({ mode: 'default' });
    expect(legacy.mode).toBe('default');
    h.host.bumpConfig(h.session.id, { mode: legacy.mode });
    expect(h.session.mode).toBe('default');
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('leaves unknown mode targets to the native terminal without sending a web decision or adopting an invalid mode', async () => {
    const h = traex();
    h.session.mode = 'plan';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const params = { threadId: 'native-thread', turnId: 'turn-1', requestId: 'unknown-mode', targetMode: 'future-mode' };
    h.transport!.emitNativeNotification('mode/changeRequested', params);
    const card = await waitFor(() => h.adapter.interaction(h.host, h.session));
    expect(card!.actions).toEqual([]);
    await expect(h.adapter.respond(h.host, h.session, h.profile, {
      interactionId: card!.id, revision: card!.revision, requestId: 'web-unknown-mode', action: 'approve',
    })).rejects.toMatchObject({ code: 'INVALID_NATIVE_INTERACTION' });
    expect(h.getReceipt('web-unknown-mode')).toBeUndefined();
    expect(h.transport!.requestParams.filter(entry => entry.method === 'mode/change/respond')).toHaveLength(0);
    h.transport!.emitNativeNotification('mode/changeResolved', { ...params, decision: 'approved' });
    expect(h.adapter.interaction(h.host, h.session)).toBeUndefined();
    expect(h.session.mode).toBe('plan');
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('shows a provider queue position while the turn waits and clears it when the queue lets go', async () => {
    const h = traex();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    await h.send('cmd-queued', 'GPT-5.5');
    h.transport!.emitNativeNotification('queue/status', { threadId: 'native-thread', turnId: 'turn-1', state: 'queued', position: 335, message: null });
    expect(h.adapter.status(h.host, h.session).notice).toBe('Waiting in the TRAE CLI queue (position 335).');
    expect(h.adapter.status(h.host, h.session).noticeLevel).toBe('info');
    // An exhausted daily quota keeps the turn alive at lower priority; the notice must name that
    // reason instead of reporting ordinary queue contention.
    h.transport!.emitNativeNotification('queue/status', { threadId: 'native-thread', turnId: 'turn-1', state: 'queued', position: null, message: null, modelQuotaLowPriority: true });
    expect(h.adapter.status(h.host, h.session).notice).toBe('Daily quota is used up; this request is running at low priority.');
    expect(h.adapter.status(h.host, h.session).noticeLevel).toBe('info');
    h.transport!.emitNativeNotification('queue/status', { threadId: 'native-thread', turnId: 'turn-1', state: 'ready', position: null });
    expect(h.adapter.status(h.host, h.session).notice).toBeUndefined();
    expect(h.adapter.status(h.host, h.session).noticeLevel).toBeUndefined();
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('refuses an endpoint or API key, which this CLI has no use for', async () => {
    const h = traex();
    const profile = { ...h.profile, config: { ...h.profile.config, apiEndpoint: 'https://example.com' } };
    expect(await h.adapter.available(h.host, profile)).toMatchObject({ available: false, reason: expect.stringContaining('TRAE account') });
  });

});
