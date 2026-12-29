import { EventEmitter } from 'node:events';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Page } from 'playwright-core';
import { BROWSER_PLUGIN_BUDGET as budget } from '@contracts';
import type { AgentToolContext, PluginHost } from '@riffet/plugin-api';
import type { Tab } from './browsers.js';
import { inspect, trackDiagnostics } from './diagnostics.js';

const host = { error: (code: string, message: string) => new Error(`${code} ${message}`) } as PluginHost;
function setup(projectPath?: string) {
  const events = new EventEmitter();
  const page = Object.assign(events, { url: () => 'https://example.test/?token=private', title: async () => 'Page' }) as unknown as Page;
  const tab = { id: 't1', page, diagnostics: trackDiagnostics(page) } as Tab;
  const context: AgentToolContext = { sessionId: 's', callId: 'c', projectPath, signal: new AbortController().signal };
  const read = async (args: Record<string, unknown>) => {
    const result = await inspect(tab, args, context, host, {});
    const block = result.content[0]!;
    if (block.type !== 'text') throw Error('Expected text');
    return JSON.parse(block.text);
  };
  return { tab, events, read };
}

it('captures network timings without reading bodies, filters nested credentials and drops late responses across a handoff', async () => {
  const { tab, events, read } = setup();
  const request = {
    method: () => 'GET', url: () => 'https://example.test/path?code=private', headers: () => ({ authorization: 'private' }),
    resourceType: () => 'fetch', failure: () => null, sizes: async () => ({ responseBodySize: 100 }),
    timing: () => ({ startTime: 123, responseStart: 10, responseEnd: 42 }),
  };
  const response = {
    request: () => request, status: () => 200, headers: () => ({ 'content-type': 'application/json', 'set-cookie': 'private' }),
    body: vi.fn(async () => Buffer.from(JSON.stringify({ user: 'test', session: { id: 'private' }, tokens: ['private'], password: 'private' }))),
  };
  events.emit('request', request);
  events.emit('response', response);
  events.emit('requestfinished', request);
  const waterfall = await read({ kind: 'waterfall' });
  expect(waterfall.entries).toMatchObject([{ offsetMs: 0, durationMs: 42, timing: { responseStart: 10 } }]);
  expect(response.body).not.toHaveBeenCalled();
  const detail = await read({ kind: 'network', requestId: 'r1' });
  expect(detail.request.responseBody).toContain('"user":"test"');
  expect(JSON.stringify(detail)).not.toContain('private');
  events.emit('request', request);
  tab.diagnostics.setPaused(true);
  events.emit('request', request);
  await expect(read({ kind: 'network' })).rejects.toThrow('BROWSER_HANDOFF_PENDING');
  tab.diagnostics.setPaused(false);
  events.emit('response', response);
  events.emit('requestfinished', request);
  expect((await read({ kind: 'network' })).entries).toEqual([]);
});

it('limits a CPU profile to one tab, stops once on timeout and releases it on handoff', async () => {
  vi.useFakeTimers();
  try {
    const { tab, read } = setup();
    const calls: string[] = [];
    Object.assign(tab, { cdp: { send: async (name: string) => {
      calls.push(name);
      return name === 'Profiler.stop' ? { profile: { nodes: [], startTime: 0, endTime: 10 } } : {};
    } } });
    await read({ kind: 'trace', action: 'start' });
    await expect(read({ kind: 'trace', action: 'start' })).rejects.toThrow('previous trace');
    await vi.advanceTimersByTimeAsync(budget.traceDurationMs);
    tab.diagnostics.setPaused(true);
    expect(calls.filter(name => name === 'Profiler.stop')).toHaveLength(1);
    expect(calls).toContain('Profiler.disable');
    expect(tab.diagnostics.trace).toBeUndefined();
  } finally { vi.useRealTimers(); }
});

it('maps stack locations only through an explicitly supplied project map and refuses symlinks outside it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'diagnostic-map-'));
  const project = await mkdtemp(join(root, 'project-'));
  try {
    const { events, read } = setup(project);
    await writeFile(join(project, 'app.js.map'), JSON.stringify({ version: 3, sources: ['app.ts'], names: [], mappings: 'AAAA' }));
    await writeFile(join(root, 'external.map'), '{}');
    await symlink(join(root, 'external.map'), join(project, 'other.map'));
    events.emit('pageerror', { message: 'failed', stack: 'failed\n    at https://example.test/app.js?token=private:1:1' });
    const { entries } = await read({ kind: 'errors', sourceMap: 'app.js.map' });
    expect(entries[0].stack).toContain('app.ts:1:1');
    expect(entries[0].stack).not.toContain('private');
    await expect(read({ kind: 'errors', sourceMap: 'other.map' })).rejects.toThrow('INVALID_ARGUMENT');
  } finally { await rm(root, { recursive: true, force: true }); }
});
