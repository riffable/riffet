import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentContext, AgentHost } from '@riffet/plugin-api/experimental/agent';
import * as droidHistory from './history.js';
import { readDroidShare } from './share-read.js';

const directories: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

const host = { view: { runIdOfMessage: () => undefined } } as unknown as AgentHost;
const historyContext = (cwd: string): AgentContext => ({
  session: { id: 'session', projectId: 'project', nativeSessionId: 'native-session', title: 'Droid session', state: 'idle', mode: 'agent' },
  project: { id: 'project', name: 'Project', cwd },
  profile: { id: 'local', name: 'Droid', config: {} },
});

describe('static Droid history', () => {
  it.each([
    ['corrupt committed record', '{broken}\n'],
    ['missing parent', `${JSON.stringify({ type: 'message', id: 'child', parentId: 'absent', timestamp: '2026-10-23T10:00:00Z', message: { id: 'child', role: 'user', content: [{ type: 'text', text: 'Question' }] }, seq: 1 })}\n`],
  ])('refuses %s without mutating a native runtime', async (_label, content) => {
    const directory = await mkdtemp(join(tmpdir(), 'riffet-share-droid-')); directories.push(directory);
    const file = join(directory, 'session.jsonl'); await writeFile(file, content);
    vi.spyOn(droidHistory, 'findDroidTranscript').mockResolvedValue(file);
    await expect(readDroidShare(host, historyContext(directory))).rejects.toMatchObject({ code: 'SHARE_HISTORY_UNAVAILABLE' });
  });

  it('reads the parent without opening unavailable child histories in messages-only mode', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'riffet-share-droid-')); directories.push(directory);
    const file = join(directory, 'session.jsonl');
    const row = (id: string, parentId: string, role: string, content: unknown[], seq: number) => JSON.stringify({ type: 'message', id, parentId, seq, timestamp: '2026-10-23T10:00:00Z', message: { role, content } });
    await writeFile(file, [
      row('user', '', 'user', [{ type: 'text', text: 'Question' }], 1),
      row('assistant', 'user', 'assistant', [{ type: 'tool_use', id: 'task', name: 'Task', input: { prompt: 'Investigate' } }], 2),
      row('result', 'assistant', 'user', [{ type: 'tool_result', tool_use_id: 'task', content: 'session_id: broken-child\n## Report\nResult' }], 3),
    ].join('\n') + '\n');
    const find = vi.spyOn(droidHistory, 'findDroidTranscript').mockImplementation(async id => id === 'native-session' ? file : undefined);
    const context = historyContext(directory);
    const reading = await readDroidShare(host, context, { messagesOnly: true });
    expect(reading.events.some(event => event.data.subagentResult)).toBe(true);
    expect(reading.subagents).toEqual([]);
    expect(find).toHaveBeenCalledTimes(1);
    expect((await readDroidShare(host, context)).warnings).toEqual(['子 Agent broken-child 的历史不可用']);
    const controller = new AbortController();
    find.mockImplementation(async id => {
      if (id !== 'native-session') controller.abort();
      return file;
    });
    await expect(readDroidShare(host, context, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});
