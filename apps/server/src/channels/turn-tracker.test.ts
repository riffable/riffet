import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Run, Session } from '../../../../packages/contracts/src/index.js';
import { runFailure } from '../errors.js';
import { run as nativeRun } from '../store/run-lifecycle-rows.js';
import type { Store } from '../store.js';
import { ChannelBindings } from './bindings.js';
import { ChannelModelPicker } from './model-picker.js';
import type { ChannelSharedState } from './shared.js';
import { anchorKey } from './senders.js';
import { ChannelTurnTracker } from './turn-tracker.js';
import type { ChannelAddress, ChannelConnection, ReplyAnchor, TurnView } from './types.js';

const address: ChannelAddress = { account: 'bot', chatId: 'group', chatType: 'group', threadKey: 'root' };
const anchor: ReplyAnchor = { messageId: 'group-question', inThread: true };
const messageId = 'original-turn-card';
const running = nativeRun({ state: 'running', delivery: 'observed', stage: 'executing', id: true, turn: true });
const interrupted = {
  ...nativeRun({ state: 'interrupted', delivery: 'cancelled', stage: 'turn_outcome_unknown', id: true, turn: true }),
  ...runFailure('RUN_OUTCOME_UNCONFIRMED', { reason: 'idle' }),
};
const failed = {
  ...nativeRun({ state: 'failed', delivery: 'failed', stage: 'provider_failed', id: true, turn: true }),
  error: `409 当前模型不可用，请切换模型。Bearer ${'demo0123'.repeat(4)}`,
};
const failedView = expect.objectContaining({
  runId: running.id, source: 'channel', status: 'failed',
  error: '409 当前模型不可用，请切换模型。Bearer [REDACTED:bearer]',
});

function fixture(meter?: { used: number; size: number }, lastPromptTokens = vi.fn<(run: Run) => number | undefined>()) {
  let current = running;
  const settings = new Map<string, string>();
  const bindings = new ChannelBindings({
    getSetting(key: string, fallback: unknown) { return settings.has(key) ? JSON.parse(settings.get(key)!) : fallback; },
    setSetting(key: string, value: unknown) { settings.set(key, JSON.stringify(value)); },
  } as Store);
  bindings.bind(address, false, running.sessionId);
  const session: Session = {
    id: running.sessionId, nativeSessionId: meter ? running.native?.nativeSessionId : undefined, projectId: 'project', kind: 'native', state: 'idle', title: 'Group question',
    tags: [], mode: 'agent', createdAt: running.createdAt, updatedAt: running.updatedAt,
  };

  function connect(pendingAnchor?: ReplyAnchor) {
    const finishing = vi.fn<(view: TurnView) => Promise<void>>().mockResolvedValue(undefined);
    const finishResumed = vi.fn<(view: TurnView) => Promise<void>>().mockResolvedValue(undefined);
    const openTurn = vi.fn<ChannelConnection['openTurn']>(async () => {
      let sent: string | undefined;
      return {
        update: () => undefined,
        async finish(view) { await finishing(view); sent = messageId; },
        state: () => ({ kind: 'feishu', data: { messageId: sent } }),
      };
    });
    const resumeTurn = vi.fn<ChannelConnection['resumeTurn']>(async (_address, state) => {
      if (state.data.messageId !== messageId) return undefined;
      return { update: () => undefined, finish: finishResumed, state: () => state };
    });
    const acknowledge = vi.fn<ChannelConnection['acknowledge']>().mockResolvedValue(undefined);
    const send = vi.fn<ChannelConnection['send']>().mockResolvedValue({ messageId: 'unexpected-notice' });
    const readMessage = vi.fn<NonNullable<ChannelConnection['readMessage']>>();
    const isBound = vi.fn((account: string, id: string) => account === address.account && id === 'ou_owner');
    const answer = vi.fn(() => 'Original answer');
    const connection = { openTurn, resumeTurn, acknowledge, send, readMessage } as unknown as ChannelConnection;
    const state = {
      deps: {
        store: { getRun: () => current, getSession: () => session, getNativeContext: () => meter },
        lastPromptTokens,
        ingest: { read: async () => undefined, follow: () => () => undefined },
        timeline: {
          ready: async () => undefined, subscribe: () => () => undefined,
          runTurn: (run: Run) => ({ runId: run.id, turn: 'original', startPos: 1 }),
          page: () => ({ rows: [] }), turnText: () => ({ answer: answer() }),
        },
        nativeBackends: { watchControl: () => ({ status: () => ({ phase: 'idle' }), context: () => meter, close: () => undefined }) },
      },
      bindings,
      identities: { isBound },
      runtimes: new Map([[address.account, { resumed: true, provider: { capabilities: {}, meta: { card: { mentionOnComplete: true } } } }]]),
      trackers: new Map(),
      follows: new Map(),
      refs: new Map(),
      anchors: new Map(pendingAnchor ? [
        [anchorKey(address, running.commandId), { anchor: pendingAnchor }],
        [anchorKey({ ...address, account: 'other' }, running.commandId), { anchor: { ...pendingAnchor, messageId: 'other-account' } }],
        [anchorKey({ ...address, chatId: 'other' }, running.commandId), { anchor: { ...pendingAnchor, messageId: 'other-chat' } }],
      ] : []),
      isClosed: () => false,
      connectionOf: () => connection,
      projectOf: () => undefined,
      addRef: () => 'stop',
      threadAnchor: () => undefined,
    } as unknown as ChannelSharedState;
    const tracker = new ChannelTurnTracker(state, new ChannelModelPicker(state, () => undefined));
    return {
      openTurn, resumeTurn, finishing, finishResumed, acknowledge, send, answer, readMessage, isBound,
      resume: () => tracker.resume(address.account, connection),
      follows: state.follows,
      change(run: Run) {
        current = { ...run, updatedAt: new Date().toISOString() };
        tracker.runChanged(current);
      },
    };
  }
  return { connect, bindings };
}

describe('ChannelTurnTracker terminal corrections', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date(running.updatedAt) }));
  afterEach(() => vi.useRealTimers());

  it.each([true, false])('keeps inline candidates separate from automatic footer mentions (%s)', async enabled => {
    const { bindings, connect } = fixture();
    bindings.setAccount({ id: address.account, kind: 'feishu', enabled: true, rules: { card: { mentionOnComplete: enabled } } });
    const live = connect(anchor);
    const from = (run: Run): Run => ({
      ...run, native: { ...run.native!, input: { ...run.native!.input,
        channelMessage: { ...address, senderId: 'ou_guest', senderName: 'Guest', senderRef: 'guest',
          initiatorId: 'ou_owner', initiatorName: '成员 c0ffee', initiatorRef: 'owner',
          mentions: [
            { id: 'ou_owner', name: 'Lee', ref: 'owner' }, { id: 'ou_other', name: 'Lee', ref: 'other' },
            { id: 'ou_a', name: 'A', ref: 'collision' }, { id: 'ou_b', name: 'B', ref: 'collision' },
          ] },
      } },
    });
    live.answer.mockReturnValue('Summary\n\n@Lee 确认按上面的方法更新文档吗？');
    live.change(from(running));
    live.change(from(nativeRun({ state: 'completed', delivery: 'observed', stage: 'completed', id: true, turn: true })));
    await vi.runAllTimersAsync();
    const view = live.finishing.mock.calls[0]![0];
    expect(view.mentionUserIds).toEqual(enabled ? ['ou_guest'] : undefined);
    expect(view.inlineMentions).toEqual([
      { id: 'ou_guest', name: 'Guest', ref: 'guest' },
      { id: 'ou_owner', name: '成员 c0ffee', ref: 'owner' },
      { id: 'ou_owner', name: 'Lee', ref: 'owner' },
      { id: 'ou_other', name: 'Lee', ref: 'other' },
    ]);
    expect(live.readMessage).not.toHaveBeenCalled();
    expect(live.isBound).not.toHaveBeenCalled();
  });

  it('keeps delivery receipts after a failed continuation even when the first card ID is unchanged', async () => {
    const { bindings, connect } = fixture();
    const live = connect(anchor);
    const data: Record<string, unknown> = { messageId };
    live.openTurn.mockResolvedValueOnce({
      update: () => undefined,
      state: () => ({ kind: 'feishu', data: { ...data } }),
      async finish() {
        data.mentioned = ['ou_sender'];
        throw new Error('continuation failed');
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      live.change(running);
      live.change(nativeRun({ state: 'completed', delivery: 'observed', stage: 'completed', id: true, turn: true }));
      await vi.runAllTimersAsync();
      expect(bindings.surfaces()[0]?.state.data.mentioned).toEqual(['ou_sender']);
    } finally { warn.mockRestore(); }
  });

  it('uses a measured prompt for a zero meter without inventing a percentage for an empty window', async () => {
    const lookup = vi.fn<(run: Run) => number | undefined>().mockReturnValueOnce(150);
    for (const used of [0, 0, 25]) {
      const live = fixture({ used, size: 1000 }, lookup).connect(anchor);
      live.change(running);
      await vi.advanceTimersByTimeAsync(1);
      live.change(nativeRun({ state: 'completed', delivery: 'observed', stage: 'completed', id: true, turn: true }));
      await vi.runAllTimersAsync();
      const footer = live.finishing.mock.calls[0]![0].footer;
      if (used) expect(footer.context).toEqual({ used, size: 1000 });
      else if (lookup.mock.calls.length === 1) expect(footer.context).toEqual({ used: 150, size: 1000 });
      else {
        expect(footer.context).toBeUndefined();
        expect(footer.contextPercent).toBeUndefined();
      }
    }
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('finishes only with the provider failure when it arrives 56 ms after inferred idle', async () => {
    const live = fixture().connect(anchor);
    live.change(running);
    live.change(interrupted);
    await vi.advanceTimersByTimeAsync(56);
    live.change(failed);
    await vi.runAllTimersAsync();

    expect(live.openTurn).toHaveBeenCalledExactlyOnceWith(address, failedView, anchor);
    expect(live.finishing).toHaveBeenCalledExactlyOnceWith(failedView);
    expect(live.acknowledge).toHaveBeenCalledExactlyOnceWith(anchor, 'failed');
  });

  it('corrects the original card after a restart and ignores duplicate run updates', async () => {
    const { connect, bindings } = fixture();
    const live = connect(anchor);
    live.change(running);
    live.change(interrupted);
    await vi.runAllTimersAsync();
    expect(live.finishing).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ runId: running.id, status: 'interrupted' }));
    expect(bindings.surfaces()).toEqual([expect.objectContaining({ runId: running.id, anchor, state: { kind: 'feishu', data: { messageId } } })]);

    const restored = connect();
    await restored.resume();
    expect(restored.finishResumed).not.toHaveBeenCalled();
    restored.change(failed);
    restored.change(failed);
    await vi.runAllTimersAsync();
    restored.change(failed);
    await vi.runAllTimersAsync();

    expect(restored.resumeTurn).toHaveBeenCalledExactlyOnceWith(address, { kind: 'feishu', data: { messageId } });
    expect(restored.finishResumed).toHaveBeenCalledExactlyOnceWith(failedView);
    expect(restored.acknowledge).toHaveBeenCalledExactlyOnceWith(anchor, 'failed');
    expect(bindings.surfaces()).toEqual([]);
    expect(restored.openTurn).not.toHaveBeenCalled();
    expect(restored.send).not.toHaveBeenCalled();
  });

  it('does not use a newer turn’s live context when correcting a previous turn', async () => {
    const live = fixture({ used: 25, size: 1000 }, vi.fn(() => 150)).connect(anchor);
    live.change(running);
    live.change(interrupted);
    await vi.runAllTimersAsync();
    live.change({ ...running, id: 'next' });
    await vi.advanceTimersByTimeAsync(1);
    expect(live.follows.get(running.sessionId)?.context?.used).toBe(25);
    live.change(failed);
    await vi.runAllTimersAsync();
    expect(live.finishResumed.mock.calls[0]![0].footer.context).toEqual({ used: 150, size: 1000 });
  });

  it('drops outstanding corrections when a chat is forgotten', async () => {
    const { connect, bindings } = fixture();
    const chat = bindings.touchChat(address.account, address.chatId, 'group');
    const live = connect(anchor);
    live.change(running);
    live.change(interrupted);
    await vi.runAllTimersAsync();
    expect(bindings.correction(running.id)).toBeDefined();
    bindings.removeChat(chat.key);
    live.change(failed);
    await vi.runAllTimersAsync();
    expect(live.resumeTurn).not.toHaveBeenCalled();
    expect(bindings.surfaces()).toEqual([]);
  });

  it('updates the original card by run after /new removes the session binding', async () => {
    const { connect, bindings } = fixture();
    const live = connect(anchor);
    live.change(running);
    live.change(interrupted);
    await vi.runAllTimersAsync();
    bindings.unbind(address, false);
    bindings.bind(address, false, 'replacement');
    live.change(nativeRun({ state: 'completed', delivery: 'observed', stage: 'completed', id: true, turn: true }));
    await vi.runAllTimersAsync();
    expect(live.finishResumed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'completed', sessionId: running.sessionId, answer: 'Original answer',
    }));
    expect(live.openTurn).toHaveBeenCalledTimes(1);
  });

  it('corrects the original card when the inferred finish is still in flight', async () => {
    const live = fixture().connect(anchor);
    let releaseFinish!: () => void;
    live.finishing.mockReturnValueOnce(new Promise<void>(resolve => { releaseFinish = resolve; }));
    live.change(running);
    live.change(interrupted);
    await vi.runAllTimersAsync();
    expect(live.finishing).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'interrupted' }));

    live.change(failed);
    releaseFinish();
    await vi.runAllTimersAsync();

    expect(live.resumeTurn).toHaveBeenCalledExactlyOnceWith(address, { kind: 'feishu', data: { messageId } });
    expect(live.finishResumed).toHaveBeenCalledExactlyOnceWith(failedView);
    expect(live.openTurn).toHaveBeenCalledTimes(1);
    expect(live.send).not.toHaveBeenCalled();
  });
});

describe('ChannelTurnTracker footer model & queued turn serialization', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-25T06:10:00.000Z') }));
  afterEach(() => vi.useRealTimers());

  function multiRunFixture() {
    const runs = new Map<string, Run>();
    const settings = new Map<string, string>();
    const bindings = new ChannelBindings({
      getSetting(key: string, fallback: unknown) { return settings.has(key) ? JSON.parse(settings.get(key)!) : fallback; },
      setSetting(key: string, value: unknown) { settings.set(key, JSON.stringify(value)); },
    } as Store);
    const session: Session = {
      id: 'session-q', projectId: 'project', kind: 'native', backendId: 'claude', state: 'running', title: 'Topic',
      model: 'gemini-4-neon[effort=high]', tags: [], mode: 'agent',
      createdAt: '2026-12-25T06:00:00.000Z', updatedAt: '2026-12-25T06:10:00.000Z',
    };
    bindings.bind(address, false, session.id);

    const events: string[] = [];
    const finishHooks = new Map<string, () => Promise<void>>();
    const finishedViews: TurnView[] = [];
    const openTurn = vi.fn<ChannelConnection['openTurn']>(async (_addr, view) => {
      events.push(`open:${view.runId}`);
      return {
        update: () => undefined,
        async finish(finalView) {
          events.push(`finish-start:${finalView.runId}`);
          await finishHooks.get(finalView.runId)?.();
          finishedViews.push(finalView);
          events.push(`finish-end:${finalView.runId}`);
        },
        state: () => ({ kind: 'feishu', data: { messageId: `card-${view.runId}` } }),
      };
    });
    const acknowledge = vi.fn<ChannelConnection['acknowledge']>().mockResolvedValue(undefined);
    const connection = { openTurn, resumeTurn: vi.fn(), acknowledge, send: vi.fn() } as unknown as ChannelConnection;
    let statusPhase: 'idle' | 'busy' = 'busy';
    const state = {
      deps: {
        store: {
          getRun: (id: string) => { const found = runs.get(id); if (!found) throw new Error('missing'); return found; },
          getSession: () => session,
          listActiveRuns: () => [...runs.values()].filter(item => item.state === 'queued' || item.state === 'running'),
          getNativeContext: () => undefined,
        },
        lastPromptTokens: () => undefined,
        ingest: { read: async () => undefined, follow: () => () => undefined },
        timeline: {
          ready: async () => undefined, subscribe: () => () => undefined,
          runTurn: (run: Run) => ({ runId: run.id, turn: run.id, startPos: 1 }),
          page: () => ({ rows: [] }), turnText: (_sid: string, turn: string) => ({ answer: `answer:${turn}` }),
        },
        nativeBackends: {
          status: () => ({ phase: statusPhase }),
          watchControl: () => ({ status: () => ({ phase: statusPhase }), context: () => undefined, close: () => undefined }),
          catalog: {
            entry: async () => ({
              label: 'Claude Code',
              models: [
                { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                { value: 'auto_model/sprout-beta', name: 'sprout-beta' },
              ],
            }),
          },
        },
      },
      bindings,
      identities: { isBound: () => true },
      runtimes: new Map([[address.account, { resumed: true, provider: { capabilities: { queuedAck: true }, meta: { card: { mentionOnComplete: false } } } }]]),
      trackers: new Map(),
      follows: new Map(),
      refs: new Map(),
      anchors: new Map(),
      modelNames: new Map(),
      isClosed: () => false,
      connectionOf: () => connection,
      projectOf: () => undefined,
      addRef: () => 'stop',
      threadAnchor: () => undefined,
    } as unknown as ChannelSharedState;
    const tracker = new ChannelTurnTracker(state, new ChannelModelPicker(state, () => undefined));
    return {
      session, runs, events, finishHooks, finishedViews, openTurn, acknowledge, state, tracker,
      setPhase(phase: 'idle' | 'busy') { statusPhase = phase; },
      put(run: Run, opts?: { anchor?: ReplyAnchor; queuedAck?: boolean }) {
        runs.set(run.id, run);
        if (opts?.anchor) state.anchors.set(anchorKey(address, run.commandId), { anchor: opts.anchor, ...(opts.queuedAck ? { queuedAck: true } : {}) });
        tracker.runChanged(run);
      },
    };
  }

  it('uses each turn’s resolved model and dispatch start time in the footer even after a session model switch', async () => {
    const h = multiRunFixture();
    const base = nativeRun({ state: 'running', delivery: 'observed', stage: 'executing', id: true, turn: true });
    const r1: Run = {
      ...base, id: 'r1', sessionId: h.session.id, commandId: 'm1',
      createdAt: '2026-12-25T06:10:00.000Z', updatedAt: '2026-12-25T06:10:00.000Z',
      native: { ...base.native!, config: { mode: 'agent', model: 'gemini-4-neon[effort=high]' }, resolvedConfig: { mode: 'agent', model: 'gemini-4-neon[effort=high]' } },
    };
    h.put(r1, { anchor: { messageId: 'm1', inThread: true } });
    await vi.advanceTimersByTimeAsync(500);

    // Mid-turn model switch marks session with the next model while r1 is still running on gemini-4-neon.
    h.session.model = 'auto_model/sprout-beta[context=default]';
    h.session.configPending = true;

    const r1Done = nativeRun({ state: 'completed', delivery: 'observed', stage: 'completed', id: true, turn: true });
    h.put({
      ...r1Done, id: 'r1', sessionId: h.session.id, commandId: 'm1',
      createdAt: '2026-12-25T06:10:00.000Z', updatedAt: '2026-12-25T06:10:30.000Z',
      native: { ...r1Done.native!, config: { mode: 'agent', model: 'gemini-4-neon[effort=high]' }, resolvedConfig: { mode: 'agent', model: 'gemini-4-neon[effort=high]' } },
    });
    await vi.runAllTimersAsync();

    expect(h.finishedViews[0]!.footer).toMatchObject({
      agent: 'Claude Code',
      model: 'Gemini 4 Neon',
      modelMarks: ['high'],
      elapsedMs: 30_000,
    });

    // Next turn waited 2 minutes in queue before dispatching and ran for 15 seconds on sprout-beta.
    h.session.configPending = false;
    const dispatchAt = Date.parse('2026-12-25T06:12:00.000Z');
    const r2Done = nativeRun({ state: 'completed', delivery: 'observed', stage: 'completed', id: true, turn: true });
    h.put({
      ...base, id: 'r2', sessionId: h.session.id, commandId: 'm2',
      createdAt: '2026-12-25T06:10:00.000Z', updatedAt: '2026-12-25T06:12:00.000Z',
      native: { ...base.native!, config: { mode: 'agent', model: 'gemini-4-neon[effort=high]' }, resolvedConfig: { mode: 'agent', model: 'auto_model/sprout-beta[context=default]' }, timings: { dispatchAt } },
    }, { anchor: { messageId: 'm2', inThread: true } });
    h.put({
      ...r2Done, id: 'r2', sessionId: h.session.id, commandId: 'm2',
      createdAt: '2026-12-25T06:10:00.000Z', updatedAt: '2026-12-25T06:12:15.000Z',
      native: { ...r2Done.native!, config: { mode: 'agent', model: 'gemini-4-neon[effort=high]' }, resolvedConfig: { mode: 'agent', model: 'auto_model/sprout-beta[context=default]' }, timings: { dispatchAt } },
    });
    await vi.runAllTimersAsync();

    expect(h.finishedViews[1]!.footer).toMatchObject({
      agent: 'Claude Code',
      model: 'sprout-beta',
      elapsedMs: 15_000,
    });
    expect(h.finishedViews[1]!.footer.modelMarks).toBeUndefined();
  });

  it('keeps queued turns off the surface and waits for the prior turn to finish finalizing before opening the next COT', async () => {
    const h = multiRunFixture();
    const runningBase = nativeRun({ state: 'running', delivery: 'observed', stage: 'executing', id: true, turn: true });
    const queuedBase = nativeRun({ state: 'queued', delivery: 'queued', stage: 'queued' });
    const doneBase = nativeRun({ state: 'completed', delivery: 'observed', stage: 'completed', id: true, turn: true });

    const r1: Run = { ...runningBase, id: 'r1', sessionId: h.session.id, commandId: 'm1' };
    const r2Queued: Run = { ...queuedBase, id: 'r2', sessionId: h.session.id, commandId: 'm2' };
    const m2Anchor: ReplyAnchor = { messageId: 'm2', inThread: true };

    h.put(r1, { anchor: { messageId: 'm1', inThread: true } });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.events).toEqual(['open:r1']);

    // A second message arrives while r1 is still running: it stays queued with no surface opened.
    h.put(r2Queued, { anchor: m2Anchor, queuedAck: true });
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.events).toEqual(['open:r1']);
    expect(h.openTurn).toHaveBeenCalledTimes(1);

    // r1 completes, but its final card/COT close takes time; meanwhile dispatch starts r2 300ms later.
    let releaseR1Finish!: () => void;
    h.finishHooks.set('r1', () => new Promise<void>(resolve => { releaseR1Finish = resolve; }));
    h.put({ ...doneBase, id: 'r1', sessionId: h.session.id, commandId: 'm1' });
    await vi.advanceTimersByTimeAsync(50);
    expect(h.events).toEqual(['open:r1', 'finish-start:r1']);

    h.put({ ...runningBase, id: 'r2', sessionId: h.session.id, commandId: 'm2' });
    await vi.advanceTimersByTimeAsync(1000);
    // r2 must NOT open its COT/surface while r1 is still finalizing its final answer card.
    expect(h.events).toEqual(['open:r1', 'finish-start:r1']);
    expect(h.acknowledge).not.toHaveBeenCalledWith(m2Anchor, 'received');

    // Once r1 finishes posting its final card, r2 upgrades its reaction and opens its COT strictly after r1.
    releaseR1Finish();
    await vi.runAllTimersAsync();
    expect(h.events).toEqual(['open:r1', 'finish-start:r1', 'finish-end:r1', 'open:r2']);
    expect(h.acknowledge).toHaveBeenCalledWith(m2Anchor, 'received');
  });
});
