import { describe, expect, it } from 'vitest';
import type { PluginHost } from '@riffet/plugin-api';
import { toolGroup } from './tools.js';

describe('code-studio MCP tools', () => {
  it('reports code_find truncation via more/note and rejects non-boolean code_grep flags', async () => {
    const requestedLimits: number[] = [];
    const mockHost = {
      error: (code: string, message: string, statusCode = 400) => Object.assign(new Error(message), { code, statusCode }),
      code: {
        status: async () => ({ state: 'ready', files: 1, done: 1, symbols: 1 }),
        search: async () => ({ items: [], index: { state: 'ready', files: 1, done: 1, symbols: 1 } }),
        definition: async () => ({ locations: [] }),
        references: async () => ({ locations: [], complete: true }),
        outline: async () => ({ path: 'a.ts', items: [] }),
        findFiles: async (_id: string, _q: string, options?: { path?: string; limit?: number }) => {
          requestedLimits.push(options?.limit ?? 0);
          const all = [
            { path: 'a.ts', name: 'a.ts', kind: 'file' as const },
            { path: 'b.ts', name: 'b.ts', kind: 'file' as const },
            { path: 'c.ts', name: 'c.ts', kind: 'file' as const },
          ];
          return all.slice(0, options?.limit ?? all.length);
        },
        grep: async () => ({ hits: [], more: false }),
      },
    } as unknown as PluginHost;

    const group = toolGroup(mockHost);
    const ctx = { callId: 'c1', sessionId: 's1', projectId: 'p1', signal: new AbortController().signal };
    const textOf = (res: Awaited<ReturnType<typeof group.call>>) => {
      const first = res.content[0];
      if (!first || first.type !== 'text') throw new Error('expected text result');
      return JSON.parse(first.text) as Record<string, unknown>;
    };

    const truncated = textOf(await group.call(ctx, 'code_find', { query: 'ts', limit: 2 }));
    expect(requestedLimits[0]).toBe(3);
    expect(truncated).toMatchObject({ count: 2, more: true, items: ['file a.ts', 'file b.ts'] });
    expect(truncated.note).toBeTruthy();

    const exact = textOf(await group.call(ctx, 'code_find', { query: 'ts', limit: 3 }));
    expect(requestedLimits[1]).toBe(4);
    expect(exact).toEqual({ count: 3, more: false, items: ['file a.ts', 'file b.ts', 'file c.ts'] });

    await expect(group.call(ctx, 'code_grep', { query: 'foo', caseSensitive: 'true' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(group.call(ctx, 'code_grep', { query: 'foo', word: 1 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(group.call(ctx, 'code_grep', { query: 'foo', regex: 'false' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
