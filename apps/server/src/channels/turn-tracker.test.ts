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
