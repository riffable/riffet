import { expect, it, vi } from 'vitest';
import { CodexAppServer, type CodexAppServerOptions } from '../apps/server/src/backends/shared/codex-app-server.js';
import { openVisionModel } from '../scripts/probe-android-model.js';

vi.mock('../apps/server/src/backends/shared/codex-app-server.js', () => ({ CodexAppServer: { start: vi.fn() } }));

it.each(['test', 'test[fast=true,effort=medium]'])('routes %s and ignores a previous turn finishing while awaiting an id', async model => {
  let index = 0;
  vi.mocked(CodexAppServer.start).mockImplementation(async ({ onNotification }: CodexAppServerOptions) => {
    const complete = (threadId: string, id: string, delta: string) => {
      onNotification('item/agentMessage/delta', { threadId, turnId: id, delta });
      onNotification('turn/completed', { threadId, turn: { id, status: 'completed' } });
    };
    return {
      async request(method: string, params: object) {
        if (method === 'config/read') return { config: {} };
        expect(params).toMatchObject({ model: 'test' });
        if (method === 'thread/start') return { thread: { id: 'probe' } };
        if (method !== 'turn/start') throw Error(method);
        if (model === 'test') expect(params).not.toHaveProperty('serviceTier');
        else expect(params).toMatchObject({ serviceTier: 'priority', effort: 'medium' });
        if (index) complete('probe', String(index), 'stale');
        const id = String(++index);
        onNotification('turn/started', { threadId: 'probe', turn: { id } });
        complete('other', id, 'unrelated');
        complete('probe', id, 'decision-' + id);
        return { turn: { id } };
      },
      async dispose() {},
    } as unknown as CodexAppServer;
  });
  const client = await openVisionModel({ model, cwd: '.', instructions: '', outputSchema: {} });
  try {
    const signal = new AbortController().signal;
    expect(await client.decide('one', 'read', signal)).toBe('decision-1');
    expect(await client.decide('two', 'read', signal)).toBe('decision-2');
  } finally { await client.close(); }
});
