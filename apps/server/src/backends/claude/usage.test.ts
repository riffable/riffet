import { DatabaseSync } from 'node:sqlite';
import { Journal } from '../../journal/journal.js';
import { TranscriptIngest } from '../../sync/ingest.js';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Project, RunMetrics, Session } from '../../../../../packages/contracts/src/index.js';
import type { UsageRecord } from '../../../../../packages/plugin-api/src/kit/stats.js';
import type { NativeBackendHost, NativeBackendProfileConfig } from '../types.js';
import { ClaudeBackendAdapter } from './index.js';

const nativeSessionId = '11111111-1111-4111-8111-111111111111';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function transcript(lines: unknown[]): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'claude-usage-'));
  dirs.push(dir);
  const root = join(dir, 'projects', 'demo');
  mkdirSync(root, { recursive: true });
  const file = join(root, `${nativeSessionId}.jsonl`);
  writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  return { dir, file };
}

describe('Claude usage ledger', () => {
  it('recovers metrics by native receipt after pending delivery is gone and keeps repeated CLI turns separate', async () => {
    const { dir, file } = transcript([
      { type: 'user', uuid: 'u1', timestamp: '2026-10-04T05:00:00.000Z', message: { role: 'user', content: 'same prompt' } },
      { type: 'assistant', uuid: 'a1', timestamp: '2026-10-04T05:00:02.000Z', message: { id: 'm1', role: 'assistant',
        content: [{ type: 'text', text: 'first answer' }], usage: { output_tokens: 90 } } },
      { type: 'assistant', isSidechain: true, uuid: 'child', timestamp: '2026-10-04T05:00:03.000Z', message: { id: 'child-m', role: 'assistant',
        content: [{ type: 'text', text: 'child answer' }], usage: { output_tokens: 9999 } } },
      { type: 'user', uuid: 'u2', timestamp: '2026-10-04T05:00:04.000Z', message: { role: 'user', content: 'same prompt' } },
      { type: 'assistant', uuid: 'a2', timestamp: '2026-10-04T05:00:06.000Z', message: { id: 'm2', role: 'assistant',
        content: [{ type: 'text', text: 'second answer' }], usage: { output_tokens: 180 } } },
    ]);
    utimesSync(file, new Date(0), new Date(0));
    const session = { id: 'claude-session', kind: 'native', backendId: 'claude', nativeSessionId, projectId: 'p' } as Session;
    const saved: Array<{ runId: string; metrics: RunMetrics }> = [];
    const host = {
      findRunIdByCommand: () => undefined,
      findRunIdByNativeMessage: (_sessionId: string, id: string) => id === `claude:${nativeSessionId}:u1:0` ? 'run-first' : undefined,
      saveRunMetrics: (runId: string, metrics: RunMetrics) => { saved.push({ runId, metrics }); },
    } as unknown as NativeBackendHost;
    const profile = { id: 'local', name: 'Claude', backendId: 'claude', config: { configDir: dir } } as NativeBackendProfileConfig;
    const result = await new ClaudeBackendAdapter().stored.usage!(host, session, profile);
    expect(saved.at(-1)).toMatchObject({ runId: 'run-first', metrics: { outputTokens: 90, durationMs: 2000, steps: 1, window: 'transcript' } });
    expect(result?.entries.map(entry => [entry.usage.stepId, entry.runId])).toEqual([['m1', 'run-first'], ['m2', undefined]]);
    expect(result?.entries[1]?.usage.nativeMessageId).toBe(`claude:${nativeSessionId}:u2:0`);
  });

  it('records settled main and subagent JSONL requests, ignores task-notification totals, and skips live tails', async () => {
    const usage: Array<{ sessionId: string; runId: string | undefined; usage: UsageRecord }> = [];
    const { dir, file } = transcript([
      { type: 'user', uuid: 'u1', timestamp: '2026-10-04T05:00:00.000Z', message: { role: 'user', content: 'go' } },
      {
        type: 'assistant', uuid: 'a1', timestamp: '2026-10-04T05:00:02.000Z',
        message: {
          id: 'msg_1', role: 'assistant', model: 'claude-sonnet-4-5',
          content: [
            { type: 'text', text: 'partial' },
            { type: 'tool_use', id: 'tool-1', name: 'Agent', input: { subagent_type: 'Explore', prompt: 'look' } },
          ],
          usage: { output_tokens: 10, input_tokens: 80, cache_creation_input_tokens: 5, cache_read_input_tokens: 10 },
        },
      },
      {
        type: 'assistant', uuid: 'a2', timestamp: '2026-10-04T05:00:03.000Z',
        message: {
          id: 'msg_1', role: 'assistant', model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'done' }],
          usage: { output_tokens: 50, input_tokens: 100, cache_creation_input_tokens: 30, cache_read_input_tokens: 20 },
        },
      },
      {
        type: 'user', uuid: 'n1', timestamp: '2026-10-04T05:00:06.000Z',
        message: {
          role: 'user',
          content: '<task-notification><tool-use-id>tool-1</tool-use-id><status>completed</status><summary>Agent "look" finished</summary><usage><subagent_tokens>900</subagent_tokens><duration_ms>3000</duration_ms></usage></task-notification>',
        },
      },
      {
        type: 'assistant', uuid: 'a3', timestamp: '2026-10-04T05:00:08.000Z',
        message: {
          id: 'msg_live', role: 'assistant', model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'still writing' }],
          usage: { output_tokens: 3, input_tokens: 999 },
        },
      },
    ]);
    const subDir = join(dir, 'projects', 'demo', nativeSessionId, 'subagents');
    mkdirSync(subDir, { recursive: true });
    const childMeta = join(subDir, 'agent-child1.meta.json');
    const childFile = join(subDir, 'agent-child1.jsonl');
    writeFileSync(childMeta, JSON.stringify({ agentType: 'Explore', toolUseId: 'tool-1', description: 'look', finished: false }));
    writeFileSync(childFile, [
      { type: 'user', isSidechain: true, agentId: 'child1', uuid: 'cu1', timestamp: '2026-10-04T05:00:03.100Z', message: { role: 'user', content: 'look' } },
      {
        type: 'assistant', isSidechain: true, agentId: 'child1', uuid: 'ca1a', timestamp: '2026-10-04T05:00:04.000Z',
        message: {
          id: 'child_msg_1', role: 'assistant', model: 'claude-sonnet-4-5',
          content: [{ type: 'tool_use', id: 'sub-tool-1', name: 'Read', input: { file_path: 'a.ts' } }],
          usage: { input_tokens: 1000, cache_read_input_tokens: 5000, cache_creation_input_tokens: 200, output_tokens: 15 },
        },
      },
      {
        type: 'assistant', isSidechain: true, agentId: 'child1', uuid: 'ca1b', timestamp: '2026-10-04T05:00:04.500Z',
        message: {
          id: 'child_msg_1', role: 'assistant', model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'reading' }],
          usage: { input_tokens: 1000, cache_read_input_tokens: 5000, cache_creation_input_tokens: 200, output_tokens: 40 },
        },
      },
      {
        type: 'assistant', isSidechain: true, agentId: 'child1', uuid: 'ca2', timestamp: '2026-10-04T05:00:05.000Z',
        message: {
          id: 'child_msg_live', role: 'assistant', model: 'claude-sonnet-4-5',
          content: [{ type: 'tool_use', id: 'sub-tool-2', name: 'Read', input: { file_path: 'b.ts' } }],
          usage: { input_tokens: 1200, cache_read_input_tokens: 9000, output_tokens: 25 },
        },
      },
    ].map(line => JSON.stringify(line)).join('\n') + '\n');
    const session = {
      id: 'session-claude', projectId: 'project-claude', kind: 'native', title: 'Claude', tags: [],
      state: 'running', mode: 'agent', backendId: 'claude', nativeSessionId, terminalId: 'term-1',
      createdAt: '', updatedAt: '',
    } as Session;
    const project = { id: 'project-claude', name: 'Project', cwd: '/repo', createdAt: '', updatedAt: '' } as Project;
    const profile = { id: 'local', backendId: 'claude', name: 'Claude', config: { configDir: dir } } as NativeBackendProfileConfig;
    const host = {
      getSession: () => session,
      getProject: () => project,
      updateSession: (_id: string, patch: Partial<Session>) => Object.assign(session, patch),
      setNativeSessionId: (_id: string, id: string | undefined) => { session.nativeSessionId = id; return session; },
      findRunIdByCommand: () => undefined,
      stats: {
        recordUsage: (sessionId: string, runId: string | undefined, record: UsageRecord) => { usage.push({ sessionId, runId, usage: record }); },
        observeEvents: () => undefined,
      },
      terminal: { get: async () => { throw new Error('no terminal'); }, screen: async () => undefined },
    } as unknown as NativeBackendHost;
    const adapter = new ClaudeBackendAdapter();
    const database = new DatabaseSync(':memory:');
    const journal = new Journal(database);
    const ingest = new TranscriptIngest({ journal, source: () => adapter.transcript(host, session, profile) });
    host.journal = journal;
    await ingest.drain(session.id);
    utimesSync(file, new Date(0), new Date(0));
    const unfinished = await adapter.stored.usage!(host, session, profile);
    expect(unfinished?.entries.map(entry => entry.usage.stepId)).toEqual(['msg_1', 'subagent:tool-1:child_msg_1']);
    expect(unfinished?.entries.some(item => item.usage.stepId === 'subagent:tool-1')).toBe(false);
    expect(unfinished?.entries.some(item => item.usage.inputTokens === 999)).toBe(false);
    expect(usage.some(item => item.usage.stepId === 'subagent:tool-1')).toBe(false);
    expect(usage.find(item => item.usage.stepId === 'subagent:tool-1:child_msg_1')?.usage).toMatchObject({
      agentKind: 'subagent',
      nativeSessionId: 'child1',
      subagentType: 'Explore',
      parentStepId: 'msg_1',
      model: 'claude-sonnet-4-5',
      inputTokens: 1000,
      cacheReadTokens: 5000,
      cacheWriteTokens: 200,
      outputTokens: 40,
      tokenSource: 'provider',
      window: 'transcript',
    });

    // Appending the child's final end_turn row settles child_msg_live and invalidates the backfill generation.
    appendFileSync(childFile, JSON.stringify({
      type: 'assistant', isSidechain: true, agentId: 'child1', uuid: 'ca2b', timestamp: '2026-10-04T05:00:05.500Z',
      message: {
        id: 'child_msg_live', role: 'assistant', model: 'claude-sonnet-4-5', stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'final answer' }],
        usage: { input_tokens: 1200, cache_read_input_tokens: 9000, output_tokens: 80 },
      },
    }) + '\n');
    await ingest.drain(session.id);
    const afterChild = await adapter.stored.usage!(host, session, profile, unfinished?.generation);
    expect(afterChild?.entries.map(entry => entry.usage.stepId)).toEqual(['msg_1', 'subagent:tool-1:child_msg_1', 'subagent:tool-1:child_msg_live']);
    expect(afterChild?.entries.find(entry => entry.usage.stepId === 'subagent:tool-1:child_msg_live')?.usage).toMatchObject({
      inputTokens: 1200,
      cacheReadTokens: 9000,
      outputTokens: 80,
    });
    expect(usage.find(item => item.usage.stepId === 'subagent:tool-1:child_msg_live')?.usage).toMatchObject({
      inputTokens: 1200,
      cacheReadTokens: 9000,
      outputTokens: 80,
    });

    appendFileSync(file, JSON.stringify({ type: 'system', subtype: 'turn_duration', timestamp: '2026-10-04T05:00:09.000Z' }) + '\n');
    await ingest.pullMainTail(session.id);
    const settled = await adapter.stored.usage!(host, session, profile, afterChild?.generation);
    expect(settled?.entries.map(entry => entry.usage.stepId)).toContain('msg_live');
    expect(usage.filter(item => item.usage.stepId === 'msg_live')).toHaveLength(1);
    ingest.close();
    database.close();
    await adapter.close();

    const parent = usage.find(item => item.usage.stepId === 'msg_1');
    expect(parent?.usage).toMatchObject({
      model: 'claude-sonnet-4-5',
      inputTokens: 100,
      cacheReadTokens: 20,
      cacheWriteTokens: 30,
      outputTokens: 50,
      tokenSource: 'provider',
      window: 'transcript',
    });
  });

  it('backfills nested and metadata-less subagent JSONLs with parent attribution', async () => {
    const { dir, file } = transcript([
      { type: 'user', uuid: 'u1', timestamp: '2026-10-04T05:00:00.000Z', message: { role: 'user', content: 'start' } },
      {
        type: 'assistant', uuid: 'a1', timestamp: '2026-10-04T05:00:01.000Z',
        message: {
          id: 'main_1', role: 'assistant', model: 'claude-sonnet-4-5',
          content: [{ type: 'tool_use', id: 'tool-parent', name: 'Agent', input: { subagent_type: 'general-purpose' } }],
          usage: { input_tokens: 100, cache_read_input_tokens: 400, output_tokens: 20 },
        },
      },
    ]);
    const subDir = join(dir, 'projects', 'demo', nativeSessionId, 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, 'agent-p1.meta.json'), JSON.stringify({ agentType: 'general-purpose', toolUseId: 'tool-parent', finished: true }));
    writeFileSync(join(subDir, 'agent-p1.jsonl'), [
      {
        type: 'assistant', isSidechain: true, agentId: 'p1', uuid: 'pa1', timestamp: '2026-10-04T05:00:02.000Z',
        message: {
          id: 'p_msg_1', role: 'assistant', model: 'claude-sonnet-4-5',
          content: [{ type: 'tool_use', id: 'tool-grandchild', name: 'Agent', input: { subagent_type: 'Explore' } }],
          usage: { input_tokens: 200, cache_read_input_tokens: 1000, output_tokens: 30 },
        },
      },
    ].map(line => JSON.stringify(line)).join('\n') + '\n');
    writeFileSync(join(subDir, 'agent-g1.meta.json'), JSON.stringify({ agentType: 'Explore', toolUseId: 'tool-grandchild', parentAgentId: 'p1', finished: true }));
    writeFileSync(join(subDir, 'agent-g1.jsonl'), [
      {
        type: 'assistant', isSidechain: true, agentId: 'g1', uuid: 'ga1', timestamp: '2026-10-04T05:00:03.000Z',
        message: {
          id: 'g_msg_1', role: 'assistant', model: 'claude-haiku-4-5', stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'found' }],
          usage: { input_tokens: 50, cache_read_input_tokens: 2000, output_tokens: 15 },
        },
      },
    ].map(line => JSON.stringify(line)).join('\n') + '\n');
    // Subagent JSONL without a .meta.json (e.g. internal compaction subagent)
    writeFileSync(join(subDir, 'agent-acompact-1.jsonl'), [
      {
        type: 'assistant', isSidechain: true, agentId: 'acompact-1', uuid: 'ca1', timestamp: '2026-10-04T05:00:04.000Z',
        message: {
          id: 'c_msg_1', role: 'assistant', model: 'claude-haiku-4-5', stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'summary' }],
          usage: { input_tokens: 300, cache_read_input_tokens: 5000, output_tokens: 90 },
        },
      },
    ].map(line => JSON.stringify(line)).join('\n') + '\n');
    utimesSync(file, new Date(0), new Date(0));

    const session = { id: 'claude-session', kind: 'native', backendId: 'claude', nativeSessionId, projectId: 'p' } as Session;
    const host = {
      findRunIdByCommand: () => undefined,
      findRunIdByNativeMessage: (_sessionId: string, id: string) => id === `claude:${nativeSessionId}:u1:0` ? 'run-1' : undefined,
      saveRunMetrics: () => undefined,
    } as unknown as NativeBackendHost;
    const profile = { id: 'local', name: 'Claude', backendId: 'claude', config: { configDir: dir } } as NativeBackendProfileConfig;
    const result = await new ClaudeBackendAdapter().stored.usage!(host, session, profile);
    expect(result?.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: 'run-1', usage: expect.objectContaining({ stepId: 'main_1', inputTokens: 100, cacheReadTokens: 400, outputTokens: 20 }) }),
      expect.objectContaining({ runId: 'run-1', usage: expect.objectContaining({ stepId: 'subagent:tool-parent:p_msg_1', agentKind: 'subagent', nativeSessionId: 'p1', subagentType: 'general-purpose', parentStepId: 'main_1', inputTokens: 200, cacheReadTokens: 1000, outputTokens: 30 }) }),
      expect.objectContaining({ runId: 'run-1', usage: expect.objectContaining({ stepId: 'subagent:tool-grandchild:g_msg_1', agentKind: 'subagent', nativeSessionId: 'g1', subagentType: 'Explore', parentStepId: 'subagent:tool-parent:p_msg_1', inputTokens: 50, cacheReadTokens: 2000, outputTokens: 15 }) }),
      expect.objectContaining({ usage: expect.objectContaining({ stepId: 'subagent:acompact-1:c_msg_1', agentKind: 'subagent', nativeSessionId: 'acompact-1', inputTokens: 300, cacheReadTokens: 5000, outputTokens: 90 }) }),
    ]));
  });
});
