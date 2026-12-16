import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Run } from '../../../../../packages/contracts/src/index.js';
import type { NativeBackendHost, NativeControlMessage, NativeDispatchBinding } from '../types.js';
import { CodexSubagents } from './subagents.js';
import type { RpcTurn } from './types.js';
import * as codexConfig from './config.js';
import { fakeProbe, makeHarness, waitFor } from '../../../../../tests/helpers/codex-backend-harness.js';
beforeEach(() => { vi.spyOn(codexConfig, 'probeAppServer').mockResolvedValue(fakeProbe); });
afterEach(() => { vi.restoreAllMocks(); });

describe('explicit in-flight steering', () => {
  async function start() {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const messages: NativeControlMessage[] = [];
    const unsubscribe = h.adapter.subscribe(h.host, h.session, h.profile, message => messages.push(message));
    await waitFor(() => messages.some(message => message.type === 'status') ? true : undefined);
    await h.send('owner', 'original-model', 'read-only');
    const fences: NativeDispatchBinding[] = [];
    const steer = async (commandId: string, target = { nativeSessionId: 'native-thread', turnId: 'turn-1' }, text = 'Use the same words') => {
      await h.adapter.steer(h.host, {
        session: h.session, project: h.project, profile: h.profile,
        commandId, runId: `run-${commandId}`, config: { model: 'next-model', mode: 'plan', approval: 'danger-full-access' },
        input: { text, attachmentIds: [], context: [] }, target,
        commitDispatchFence: binding => { fences.push(binding!); return {} as Run; },
      });
    };
    const echo = (commandId: string) => h.transport!.emitNativeNotification('item/completed', {
      threadId: 'native-thread', turnId: 'turn-1',
      item: { id: `item-${commandId}`, type: 'userMessage', clientId: commandId, content: [{ type: 'text', text: 'Use the same words' }] },
    });
    const cleanup = async () => { unsubscribe(); await h.adapter.close(h.host); };
    return { ...h, latestTransport: () => h.transport!, messages, fences, steer, echo, cleanup };
  }

  it('rechecks the target after attachments finish loading', async () => {
    const h = await start();
    try {
      h.host.readAttachment = async () => {
        h.transport!.finishTurn('turn-1', 'completed');
        return { attachment: { mimeType: 'image/png', path: '/tmp/image.png' }, data: Buffer.alloc(0) } as Awaited<ReturnType<NativeBackendHost['readAttachment']>>;
      };
      await expect(h.adapter.steer(h.host, {
        session: h.session, project: h.project, profile: h.profile, runId: 'run-late', commandId: 'late',
        config: { mode: 'code' }, input: { text: 'image', attachmentIds: ['image'], context: [] },
        target: { nativeSessionId: 'native-thread', turnId: 'turn-1' },
        commitDispatchFence: binding => { h.fences.push(binding!); return {} as Run; },
      })).rejects.toMatchObject({ code: 'STEER_TARGET_CHANGED' });
      expect(h.fences).toHaveLength(0);
    } finally { await h.cleanup(); }
  });

  it('distinguishes explicit provider rejection from a transport failure', async () => {
    const h = await start();
    try {
      h.transport!.setSteerError('expected turn does not match active turn');
      await expect(h.steer('rejected')).rejects.toMatchObject({ code: 'STEER_TARGET_CHANGED' });
      h.transport!.setSteerError(undefined);
      const request = h.transport!.request.bind(h.transport!);
      h.transport!.request = async (method, params) => {
        if (method === 'turn/steer') throw new Error('socket closed after write');
        return await request(method, params);
      };
      await expect(h.steer('unknown')).rejects.toThrow('socket closed after write');
    } finally { await h.cleanup(); }
  });

  it('does not spawn a provider when a cold steering request has no existing endpoint', async () => {
    const h = makeHarness();
    h.session.nativeSessionId = 'native-thread';
    await expect(h.adapter.steer(h.host, {
      session: h.session, project: h.project, profile: h.profile, commandId: 'cold', runId: 'run-cold',
      config: { mode: 'code' }, input: { text: 'hello', attachmentIds: [], context: [] },
      target: { nativeSessionId: 'native-thread', turnId: 'turn-1' }, commitDispatchFence: () => ({} as Run),
    })).rejects.toMatchObject({ code: 'STEER_TARGET_CHANGED' });
    expect(h.factoryCalls).toHaveLength(0);
    await h.adapter.close(h.host);
  });

  it.each([
    ['codex-cli 0.159.9', false], [undefined, false],
  ])('gates the capability and actual steer before writing for CLI version %s', async (version, supported) => {
    const h = await start();
    try {
      vi.mocked(codexConfig.probeAppServer).mockResolvedValue({ ...fakeProbe, version });
      expect((await h.adapter.capabilities(h.host, h.profile)).supportsSteer).toBe(supported);
      if (supported) {
        await h.steer('version-check');
        expect(h.fences).toHaveLength(1);
      } else {
        await expect(h.steer('version-check')).rejects.toMatchObject({ code: 'STEER_UNSUPPORTED' });
        expect(h.fences).toHaveLength(0);
        expect(h.transport!.requestParams.some(entry => entry.method === 'turn/steer')).toBe(false);
      }
    } finally { await h.cleanup(); }
  });

  it.each(['riffet/0.159.9 (old process)', undefined])('refuses steering to an old or unidentified Codex process despite a new installed CLI (%s)', async serverUserAgent => {
    const h = await start();
    try {
      vi.mocked(codexConfig.probeAppServer).mockResolvedValue({ ...fakeProbe, version: 'codex-cli 0.167.2' });
      h.transport!.serverUserAgent = serverUserAgent;
      h.transport!.emitNativeNotification('thread/status/changed', { threadId: 'native-thread', status: { type: 'active' } });
      expect(h.adapter.status(h.host, h.session).activeTurn).toBeUndefined();
      await expect(h.steer('old-process')).rejects.toMatchObject({ code: 'STEER_UNSUPPORTED' });
      expect(h.fences).toHaveLength(0);
      expect(h.transport!.requestParams.some(entry => entry.method === 'turn/steer')).toBe(false);
      expect(h.transport!.disposed).toBe(false);
      expect(h.adapter.ownedForegroundTurn(h.session)).toEqual({ nativeSessionId: 'native-thread', turnId: 'turn-1', ownerRunId: 'run-owner' });
      h.transport!.finishTurn('turn-1', 'completed');
      expect(h.adapter.ownedForegroundTurn(h.session)).toBeUndefined();
      h.transport!.emitNativeNotification('turn/started', { threadId: 'native-thread', turn: { id: 'external' } });
      expect(h.adapter.ownedForegroundTurn(h.session)).toBeUndefined();
    } finally { await h.cleanup(); }
  });

  it('rejects a CLI control command before writing', async () => {
    const text = '/clear';
    const h = await start();
    try {
      await expect(h.steer('command', undefined, text)).rejects.toMatchObject({ code: 'STEER_REJECTED' });
      expect(h.fences).toHaveLength(0);
      expect(h.transport!.requestParams.some(entry => entry.method === 'turn/steer')).toBe(false);
    } finally { await h.cleanup(); }
  });

  it('uses the native enabled-skills directory while preserving prose and file paths', async () => {
    const h = await start();
    try {
      h.transport!.setSkills([{ name: 'inspect', path: '/skills/inspect/SKILL.md', enabled: true }]);
      await h.steer('skill', undefined, '/inspect check this carefully');
      expect(h.transport!.lastParams('turn/steer')!.input).toContainEqual({ type: 'skill', name: 'inspect', path: '/skills/inspect/SKILL.md' });
      h.transport!.setSkills(undefined);
      await h.steer('path', undefined, '/usr/bin/env is the executable to inspect');
      await h.steer('prose', undefined, 'Explain what /model changes');
      await expect(h.steer('known-inline', undefined, 'Use /inspect here')).rejects.toMatchObject({ code: 'STEER_REJECTED' });
      expect(h.fences).toHaveLength(3);
    } finally { await h.cleanup(); }
  });

});

describe('Codex subagent control state', () => {
  const childTurn = (id: string, status = 'completed'): RpcTurn => ({ id, status, items: [{ type: 'agentMessage', id: `${id}-answer`, text: 'done' }] });
  const spawnTurn = (id: string, child: string): RpcTurn => ({
    id: 'parent-1', status: 'completed',
    items: [{
      type: 'collabAgentToolCall', id, tool: 'spawnAgent', receiverThreadIds: [child], prompt: 'Review the runtime',
      status: 'completed', agentsStates: { [child]: { status: 'completed' } },
    }],
  });
  const followUpTurn = (id: string, child: string): RpcTurn => ({
    id: 'parent-2', status: 'completed',
    items: [{
      type: 'collabAgentToolCall', id, tool: 'sendInput', receiverThreadIds: [child], prompt: 'Continue the review',
      status: 'completed', agentsStates: { [child]: { status: 'running' } },
    }],
  });

  function tracker(childTurns: RpcTurn[], threadStatus?: 'idle' | 'active') {
    const frames: Array<{ running?: boolean }> = [];
    const subagents = new CodexSubagents({
      readTurns: async () => childTurns,
      readThread: async () => ({ id: 'child-thread', status: { type: threadStatus } }),
      projectChildItem: () => [],
      emit: frame => frames.push(frame),
    });
    return { subagents, frames };
  }

  it('keeps a live follow-up running over a history read that still stops at the previous turn', async () => {
    const childTurns = [childTurn('child-1')];
    const { subagents, frames } = tracker(childTurns);
    subagents.note([spawnTurn('spawn-1', 'child-thread')]);
    await subagents.refresh();
    const watch = subagents.get('spawn-1')!;
    expect(watch.running).toBe(false);

    subagents.note([followUpTurn('follow-1', 'child-thread')], true);
    expect(watch.running).toBe(true);
    // The old spawn's history copy must not settle the claim the live follow-up just made.
    subagents.note([spawnTurn('spawn-1', 'child-thread')]);
    await subagents.refresh();
    expect(watch.running).toBe(true);

    childTurns.push(childTurn('child-2', 'inProgress'));
    await subagents.refresh();
    expect(watch.running).toBe(true);

    childTurns[1] = childTurn('child-2');
    await subagents.refresh();
    expect(watch.running).toBe(false);
    expect(frames.some(frame => frame.running === true)).toBe(true);
    expect(frames.at(-1)?.running).toBe(false);
  });

  it('does not settle a follow-up when the boundary turn it named finishes', async () => {
    const childTurns = [childTurn('child-1', 'inProgress')];
    let threadStatus: 'idle' | 'active' | undefined = 'active';
    const subagents = new CodexSubagents({
      readTurns: async () => childTurns,
      readThread: async () => ({ id: 'child-thread', status: { type: threadStatus } }),
      projectChildItem: () => [],
      emit: () => {},
    });
    subagents.note([spawnTurn('spawn-1', 'child-thread')]);
    await subagents.refresh();
    const watch = subagents.get('spawn-1')!;
    expect(watch.running).toBe(true);

    // The follow-up names the in-progress turn as its boundary; that turn is not the new work.
    subagents.note([followUpTurn('follow-1', 'child-thread')], true);
    await subagents.refresh();
    expect(watch.running).toBe(true);

    // The boundary turn finishes before the follow-up's own turn is written. Its completion must
    // not settle the claim: only a turn newer than the boundary proves the follow-up started.
    childTurns[0] = childTurn('child-1');
    await subagents.refresh();
    expect(watch.running).toBe(true);

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    threadStatus = 'idle';
    await subagents.refresh();
    expect(watch.running).toBe(false);
  });

  it('recovers an unreadable child from ordered parent shutdown history without settling a newer claim', async () => {
    let childTurns: RpcTurn[] | undefined = [childTurn('child-1', 'inProgress')];
    const { subagents, frames } = (() => {
      const frames: Array<{ running?: boolean }> = [];
      const subagents = new CodexSubagents({ readTurns: async () => childTurns, readThread: async () => undefined, projectChildItem: () => [], emit: frame => frames.push(frame) });
      return { subagents, frames };
    })();
    subagents.note([spawnTurn('spawn-1', 'child-thread')]);
    await subagents.refresh();
    const watch = subagents.get('spawn-1')!;
    expect(watch.running).toBe(true);
    childTurns = undefined;
    const shutdown: RpcTurn = { id: 'parent-stop', items: [{ type: 'collabAgentToolCall', id: 'shutdown-1', tool: 'closeAgent', receiverThreadIds: ['child-thread'], agentsStates: { 'child-thread': { status: 'shutdown' } } }] };
    subagents.note([shutdown]);
    childTurns = [childTurn('child-1', 'inProgress')];
    await subagents.refresh(); // Same execution becoming readable must retain shutdown evidence.
    expect(watch.running).toBe(true);
    childTurns = undefined;
    await subagents.refresh();
    expect(watch.running).toBe(false);
    expect(frames.at(-1)?.running).toBe(false);
    expect(watch.settledTurn?.id).toBe('child-1');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    childTurns = [childTurn('child-1'), childTurn('child-native-new', 'inProgress')];
    await subagents.refresh();
    expect(watch.running).toBe(true);
    childTurns = undefined;
    subagents.note([shutdown]);
    await subagents.refresh();
    expect(watch.running).toBe(true); // The retained end fence protects newer native child work.
    subagents.note([followUpTurn('follow-new', 'child-thread')], true);
    subagents.note([shutdown]); // Older parent read lacks the new follow-up's ordered claim.
    await subagents.refresh();
    expect(watch.running).toBe(true);
    subagents.note([followUpTurn('follow-new', 'child-thread'), shutdown]);
    await subagents.refresh();
    expect(watch.running).toBe(false);
    childTurns = [childTurn('child-1', 'inProgress')];
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    await subagents.refresh();
    expect(watch.running).toBe(false); // The late old child turn cannot reopen its settled claim.

    // A terminal can also become obsolete before it ever settles. Bind its C1 boundary so a
    // successful read of C2 invalidates it; repeated parent snapshots cannot rebind it to C2.
    childTurns = [childTurn('old-1', 'inProgress')];
    const recovering = new CodexSubagents({ readTurns: async () => childTurns, readThread: async () => undefined, projectChildItem: () => [], emit: () => {} });
    recovering.note([spawnTurn('spawn-2', 'child-thread')]);
    await recovering.refresh();
    recovering.note([shutdown]);
    childTurns = [childTurn('old-1'), childTurn('new-2', 'inProgress')];
    await recovering.refresh();
    expect(recovering.get('spawn-2')!.running).toBe(true);
    childTurns = undefined;
    recovering.note([shutdown]);
    await recovering.refresh();
    expect(recovering.get('spawn-2')!.running).toBe(true);
    expect(recovering.get('spawn-2')!.settledTurn).toBeUndefined();
  });

  it('restarts the wait for a different follow-up claim', async () => {
    const childTurns = [childTurn('child-1')];
    const subagents = new CodexSubagents({
      readTurns: async () => childTurns,
      readThread: async () => ({ id: 'child-thread', status: { type: 'idle' } }),
      projectChildItem: () => [],
      emit: () => {},
    });
    subagents.note([spawnTurn('spawn-1', 'child-thread')]);
    await subagents.refresh();
    const watch = subagents.get('spawn-1')!;
    const base = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(base);
    subagents.note([followUpTurn('follow-1', 'child-thread')], true);
    // The second follow-up is new work: it names its own boundary and starts its own wait.
    now.mockReturnValue(base + 31_000);
    subagents.note([followUpTurn('follow-2', 'child-thread')], true);
    await subagents.refresh();
    expect(watch.running).toBe(true);

    now.mockReturnValue(base + 62_000);
    await subagents.refresh();
    expect(watch.running).toBe(false);
  });

  it.each<[string, () => RpcTurn]>([
    ['spawn', () => ({
      id: 'parent-5', status: 'completed',
      items: [{
        type: 'collabAgentToolCall', id: 'spawn-1', tool: 'spawnAgent', receiverThreadIds: ['child-thread'],
        prompt: 'Review the runtime', status: 'completed', agentsStates: { 'child-thread': { status: 'running' } },
      }],
    })],
    ['activity start', () => ({
      id: 'parent-4', status: 'completed',
      items: [{ type: 'subAgentActivity', id: 'subagent-activity:spawn-1', kind: 'started', agentThreadId: 'child-thread' }],
    })],
    ['follow-up', () => followUpTurn('follow-1', 'child-thread')],
  ])('does not reopen a settled child from a late %s copy', async (_kind, copy) => {
    const subagents = new CodexSubagents({
      readTurns: async () => [],
      readThread: async () => ({ id: 'child-thread', status: { type: 'idle' } }),
      projectChildItem: () => [],
      emit: () => {},
    });
    subagents.note([spawnTurn('spawn-1', 'child-thread')]);
    await subagents.refresh();
    const watch = subagents.get('spawn-1')!;
    subagents.note([followUpTurn('follow-1', 'child-thread')], true);
    expect(watch.running).toBe(true);
    subagents.note([{
      id: 'parent-3', status: 'completed',
      items: [{ type: 'subAgentActivity', id: 'activity-1', kind: 'interrupted', agentThreadId: 'child-thread' }],
    }], true);
    expect(watch.running).toBe(false);

    // The settled claim's own late `running` copy is history; it must not restart the child, and
    // it must not leave a status that an empty history read revives.
    subagents.note([copy()], true);
    expect(watch.running).toBe(false);
    await subagents.refresh();
    expect(watch.running).toBe(false);
  });

  it('settles a passed follow-up when its call reports a terminal state', async () => {
    const childTurns = [childTurn('child-1')];
    const subagents = new CodexSubagents({
      readTurns: async () => childTurns,
      readThread: async () => ({ id: 'child-thread', status: { type: 'active' } }),
      projectChildItem: () => [],
      emit: () => {},
    });
    subagents.note([spawnTurn('spawn-1', 'child-thread')]);
    await subagents.refresh();
    const watch = subagents.get('spawn-1')!;
    subagents.note([followUpTurn('follow-1', 'child-thread')], true);
    childTurns.push(childTurn('child-2', 'inProgress'));
    await subagents.refresh();
    expect(watch.running).toBe(true);
    expect(watch.awaiting).toBeUndefined();

    // The same call's terminal copy is real news; a settled claim must still end the child.
    subagents.note([{
      id: 'parent-2', status: 'completed',
      items: [{
        type: 'collabAgentToolCall', id: 'follow-1', tool: 'sendInput', receiverThreadIds: ['child-thread'],
        status: 'completed', agentsStates: { 'child-thread': { status: 'interrupted' } },
      }],
    }], true);
    expect(watch.running).toBe(false);
    await subagents.refresh();
    expect(watch.running).toBe(false); // Same child-2 inProgress history cannot undo the terminal.

    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    childTurns.push(childTurn('child-3', 'inProgress'));
    await subagents.refresh();
    expect(watch.running).toBe(true); // Ordered new native work remains allowed.
    childTurns[2] = childTurn('child-3');
    await subagents.refresh();
    expect(watch.running).toBe(false); // The older child-2 inProgress cannot revive the newest end.
    now.mockReturnValue(Date.now() + 31_000);
    subagents.note([followUpTurn('follow-2', 'child-thread')], true);
    await subagents.refresh();
    expect(watch.running).toBe(true); // A different live claim also opens new work.
  });

  it('keeps a live signal that arrives while the child history is being read', async () => {
    const childTurns = [childTurn('child-1')];
    let release: (() => void) | undefined;
    let reads = 0;
    const subagents = new CodexSubagents({
      readTurns: async () => {
        reads += 1;
        if (reads === 1) await new Promise<void>(resolve => { release = resolve; });
        return childTurns;
      },
      readThread: async () => undefined,
      projectChildItem: () => [],
      emit: () => {},
    });
    subagents.note([spawnTurn('spawn-1', 'child-thread')]);
    const refresh = subagents.refresh();
    subagents.note([followUpTurn('follow-1', 'child-thread')], true);
    release!();
    await refresh;
    expect(reads).toBe(2);
    expect(subagents.get('spawn-1')!.running).toBe(true);

    let nativeReads = 0;
    let releaseNative!: () => void;
    const nativeFrames: Array<{ reset: boolean; events: unknown[] }> = [];
    const nativeTracker = new CodexSubagents({
      readTurns: async () => {
        nativeReads += 1;
        if (nativeReads === 2) {
          await new Promise<void>(resolve => { releaseNative = resolve; });
          return [childTurn('native-c1')]; // Frozen old terminal read raced by C2 start.
        }
        if (nativeReads === 1) return [childTurn('native-c1', 'inProgress')];
        if (nativeReads === 3) return [childTurn('native-c1')]; // Retry still lags the live C2.
        if (nativeReads === 4 || nativeReads === 7) return [];
        if (nativeReads === 6) return [childTurn('native-c1')];
        return [childTurn('native-c1'), childTurn('native-c2', nativeReads === 5 ? 'inProgress' : 'completed')];
      },
      readThread: async () => undefined,
      projectChildItem: (item, turn, threadId) => [{ sequence: 0, sessionId: 'child-fence-session', type: 'agent_message_chunk',
        nativeId: `${threadId}:${turn.id}:${item.id}`, nativeTurnId: turn.id, data: { content: { type: 'text', text: item.text } }, createdAt: '2026-10-31T00:00:00.000Z' }],
      emit: frame => nativeFrames.push(frame),
    });
    nativeTracker.note([spawnTurn('native-spawn', 'native-child')]);
    await nativeTracker.refresh();
    expect(nativeTracker.get('native-spawn')!.running).toBe(true);
    const pendingRead = nativeTracker.refresh();
    nativeTracker.noteTurn('native-child', 'native-c2', false);
    releaseNative();
    await pendingRead;
    expect(nativeReads).toBe(3);
    expect(nativeTracker.get('native-spawn')!.running).toBe(true);
    expect(nativeTracker.get('native-spawn')!.lastTurnId).toBe('native-c2');
    await nativeTracker.refresh(); // Empty retry window also cannot settle the missing C2 target.
    expect(nativeTracker.get('native-spawn')!.running).toBe(true);
    await nativeTracker.refresh();
    expect(nativeTracker.get('native-spawn')!.running).toBe(true);
    const nativeWatch = nativeTracker.get('native-spawn')!;
    const body = nativeWatch.events;
    const sentTail = nativeWatch.sentTailId;
    const published = nativeFrames.length;
    expect(body.some(event => event.nativeTurnId === 'native-c2')).toBe(true);
    await nativeTracker.refresh(); // Old C1 window after C2 body was read must not roll it back.
    await nativeTracker.refresh(); // Nor may an empty window erase it with a reset snapshot.
    expect(nativeWatch.events).toBe(body);
    expect(nativeWatch.sentTailId).toBe(sentTail);
    expect(nativeFrames).toHaveLength(published);
    const revision = nativeWatch.signalRevision;
    nativeTracker.noteTurn('native-child', 'native-c2', false);
    expect(nativeWatch.signalRevision).toBe(revision);
    await nativeTracker.refresh(); // C2's actual history terminal now proves its end.
    expect(nativeTracker.get('native-spawn')!.running).toBe(false);
    nativeTracker.noteTurn('native-child', 'native-c2', true);
    nativeTracker.noteTurn('native-child', 'native-c2', false);
    expect(nativeTracker.get('native-spawn')!.running).toBe(false);
  });

  it('keeps a live terminal that arrives while the child\'s own descendants are being read', async () => {
    const nested = (id: string, child: string): RpcTurn => ({
      id: 'child-1', status: 'inProgress',
      items: [
        { type: 'agentMessage', id: 'child-1-answer', text: 'working' },
        { type: 'collabAgentToolCall', id, tool: 'spawnAgent', receiverThreadIds: [child], prompt: 'Nested', status: 'completed' },
      ],
    });
    let reads = 0;
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const descendantReading = new Promise<void>(resolve => { started = resolve; });
    const subagents = new CodexSubagents({
      readTurns: async threadId => {
        if (threadId === 'child-b') {
          started!();
          await new Promise<void>(resolve => { release = resolve; });
          return [childTurn('b-1')];
        }
        reads += 1;
        // The copy this sync started from still calls the child's turn running; the live terminal
        // that lands during the descendant read outranks it, and the re-read shows it finished.
        return reads === 1 ? [nested('nested-1', 'child-b')] : [childTurn('child-1')];
      },
      readThread: async () => undefined,
      projectChildItem: () => [],
      emit: () => {},
    });
    subagents.note([{
      id: 'parent-1', status: 'completed',
      items: [{
        type: 'collabAgentToolCall', id: 'spawn-1', tool: 'spawnAgent', receiverThreadIds: ['child-a'], prompt: 'Review',
        status: 'completed', agentsStates: { 'child-a': { status: 'running' } },
      }],
    }], true);
    expect(subagents.get('spawn-1')!.running).toBe(true);
    const refresh = subagents.refresh();
    await descendantReading;
    subagents.note([{
      id: 'parent-3', status: 'completed',
      items: [{ type: 'subAgentActivity', id: 'activity-1', kind: 'completed', agentThreadId: 'child-a' }],
    }], true);
    release!();
    await refresh;
    expect(reads).toBe(2);
    expect(subagents.get('spawn-1')!.running).toBe(false);
  });

  it('does not trust a stale follow-up claim past its grace once the thread is idle', async () => {
    const childTurns = [childTurn('child-1')];
    let threadStatus: 'idle' | 'active' | undefined;
    const subagents = new CodexSubagents({
      readTurns: async () => childTurns,
      readThread: async () => ({ id: 'child-thread', status: { type: threadStatus } }),
      projectChildItem: () => [],
      emit: () => {},
    });
    subagents.note([spawnTurn('spawn-1', 'child-thread')]);
    await subagents.refresh();
    const watch = subagents.get('spawn-1')!;
    subagents.note([followUpTurn('follow-1', 'child-thread')], true);
    // The item's started and completed copies are one claim and must not extend the wait.
    subagents.note([followUpTurn('follow-1', 'child-thread')], true);
    await subagents.refresh();
    expect(watch.running).toBe(true);

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    // A thread read that fails or cannot name a state is not evidence that the work ended.
    await subagents.refresh();
    expect(watch.running).toBe(true);

    threadStatus = 'idle';
    await subagents.refresh();
    expect(watch.running).toBe(false);
  });

  it('keeps a newest interrupted turn running while the thread itself is active', async () => {
    const childTurns = [childTurn('child-1', 'interrupted')];
    const { subagents } = tracker(childTurns, 'active');
    subagents.note([spawnTurn('spawn-1', 'child-thread')]);
    await subagents.refresh();
    expect(subagents.get('spawn-1')!.running).toBe(true);

    // An interrupted turn older than the newest one never reopens the child.
    childTurns.push(childTurn('child-2'));
    await subagents.refresh();
    expect(subagents.get('spawn-1')!.running).toBe(false);
  });
});

describe('Codex streamed text', () => {
  const delta = (h: ReturnType<typeof makeHarness>, itemId: string, text: string) =>
    h.transport!.emitNativeNotification('item/agentMessage/delta', { threadId: 'native-thread', turnId: 'turn-1', itemId, delta: text });

  async function streaming() {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const messages: NativeControlMessage[] = [];
    const unsubscribe = h.adapter.subscribe(h.host, h.session, h.profile, message => messages.push(message));
    await waitFor(() => messages.some(message => message.type === 'status') ? true : undefined);
    await h.send('cmd-stream');
    return { h, messages, unsubscribe };
  }

  it('settles a turn of several model requests on the whole turn, not its last request', async () => {
    const { h, messages, unsubscribe } = await streaming();
    delta(h, 'answer-1', 'Looking at ');
    await new Promise(resolve => setTimeout(resolve, 15));
    // An earlier turn already spent 1000 output tokens on this thread.
    h.transport!.emitNativeNotification('thread/tokenUsage/updated', {
      threadId: 'native-thread', turnId: 'turn-1',
      tokenUsage: { last: { outputTokens: 135 }, total: { outputTokens: 1_135 } },
    });
    delta(h, 'answer-1', 'the project.');
    h.transport!.emitNativeNotification('thread/tokenUsage/updated', {
      threadId: 'native-thread', turnId: 'turn-1',
      tokenUsage: { last: { outputTokens: 2_166 }, total: { outputTokens: 3_301 } },
    });
    const live = messages.flatMap(message => message.type === 'metrics' && message.metrics.live ? [message.metrics] : []);
    // The provider count lags the stream until the turn ends, so a live rate never reads it.
    expect(live.every(metrics => metrics.tokens === 'estimated')).toBe(true);

    h.transport!.finishTurn('turn-1', 'completed');
    const settled = await waitFor(() => messages
      .flatMap(message => message.type === 'metrics' ? [message] : [])
      .find(message => !message.metrics.live));
    expect(settled.metrics).toMatchObject({ outputTokens: 2_301, tokens: 'provider' });

    unsubscribe();
    await h.adapter.dispose(h.host, h.session.id);
  });
});
