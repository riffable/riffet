import { describe, expect, it } from 'vitest';
import type { AgentHost, AgentRunRef } from '@riffet/plugin-api/experimental/agent';
import { CursorLiveReceipts } from './live-receipts.js';
import type { CursorLiveStep } from '../native/live.js';

function makeHost(runs: () => AgentRunRef[]) {
  const events: Array<{ type: string; runId?: string; nativeTurnId?: string; data: Record<string, unknown> }> = [];
  const host = {
    emitEvent: (_sessionId: string, event: never) => events.push(event),
    runs: { find: async () => runs() },
  } as unknown as AgentHost;
  return { host, events };
}

describe('CursorLiveReceipts', () => {
  // An uncertain send (confirmation timeout or runtime exit) submitted manually in the terminal
  // hours later or after a server restart must be claimed immediately from the live step, once.
  it('reconciles long-aged uncertain runs of any stage from live-tap updates without expiring', async () => {
    const sentAt = Date.now() - 6 * 60 * 60_000;
    let step: CursorLiveStep | undefined;
    let onWatch: ((chatId: string) => void) | undefined;
    const run: AgentRunRef = {
      id: 'run-1', sessionId: 's', commandId: 'cmd-1', state: 'interrupted',
      delivery: 'uncertain', stage: 'confirmation', nativeSessionId: 'chat',
      renderedText: 'build the architecture', dispatchAt: sentAt, inputSentAt: sentAt + 500,
    };
    const { host, events } = makeHost(() => [run]);
    const receipts = new CursorLiveReceipts({
      read: () => step,
      watch: cb => { onWatch = cb; return () => { onWatch = undefined; }; },
    });
    receipts.watch(chatId => (chatId === 'chat' ? { host, sessionId: 's' } : undefined));

    step = { turn: 'turn-1', at: new Date(sentAt + 5 * 60 * 60_000).toISOString(), prompt: 'build the architecture\n\n ' } as CursorLiveStep;
    onWatch?.('chat');
    await Promise.all([
      receipts.reconcile(host, 's', 'chat'),
      receipts.reconcile(host, 's', 'chat'),
    ]);
    expect(events).toMatchObject([{ type: 'native_input_receipt', runId: 'run-1', nativeTurnId: 'turn-1', data: { commandId: 'cmd-1' } }]);
  });

  it('does not assign a post-release identical prompt to an older released send or steal a bound turn', async () => {
    const sentAt = Date.now() - 10_000;
    const releasedAt = new Date(sentAt + 5_000).toISOString();
    let step: CursorLiveStep | undefined;
    let onWatch: ((chatId: string) => void) | undefined;
    const runs: AgentRunRef[] = [
      { id: 'run-old', sessionId: 's', commandId: 'cmd-old', state: 'interrupted', delivery: 'uncertain', stage: 'confirmation', nativeSessionId: 'chat', renderedText: 'continue', dispatchAt: sentAt, queueReleasedAt: releasedAt },
      { id: 'run-new', sessionId: 's', commandId: 'cmd-new', state: 'queued', delivery: 'input_sent', stage: 'confirmation', nativeSessionId: 'chat', renderedText: 'continue', dispatchAt: Date.parse(releasedAt) + 500 },
    ];
    const { host, events } = makeHost(() => runs);
    const receipts = new CursorLiveReceipts({
      read: () => step,
      watch: cb => { onWatch = cb; return () => { onWatch = undefined; }; },
    });
    receipts.watch(chatId => (chatId === 'chat' ? { host, sessionId: 's' } : undefined));

    step = { turn: 'turn-new', at: new Date(Date.parse(releasedAt) + 1_000).toISOString(), prompt: 'continue' } as CursorLiveStep;
    onWatch?.('chat');
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(events).toMatchObject([{ type: 'native_input_receipt', runId: 'run-new', nativeTurnId: 'turn-new', data: { commandId: 'cmd-new' } }]);

    // After a restart (empty in-memory `taken`), a turn already bound on a run is never claimed again.
    const fresh = new CursorLiveReceipts({ read: () => step, watch: () => () => {} });
    const boundHost = makeHost(() => [
      { ...runs[1]!, nativeTurnId: 'turn-new', nativeMessageId: 'request:turn-new', delivery: 'observed', state: 'running' },
      { id: 'run-later', sessionId: 's', commandId: 'cmd-later', state: 'queued', delivery: 'input_sent', nativeSessionId: 'chat', renderedText: 'continue', dispatchAt: Date.parse(releasedAt) + 900 },
    ]);
    await fresh.reconcile(boundHost.host, 's', 'chat');
    expect(boundHost.events).toHaveLength(0);
  });
});
