import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SERVER_BUDGET, SESSION_REFERENCE_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import * as droidHistory from '../droid/history.js';
import * as claudeFiles from '../claude/transcript-files.js';
import { readClaudeShare } from '../claude/share-read.js';
import { ClaudeSubagentDiscovery } from '../claude/subagents.js';
import { contextTranscriptRows, projectTranscript } from './context-transcript.js';
import { readDroidShare } from './share-read.js';
import { ClaudeBackendAdapter } from '../claude/index.js';
import { PiBackendAdapter } from '../pi/index.js';

const directories: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

describe('strict static Droid history', () => {
  it('projects the same saved fields when chunks split UTF-8, escapes, and ignored containers', async () => {
    const source = { unread: [{ message: 'ignored \\" } ]' }], body: '转写 📷\n "结束"', image: 'data:image/png;base64,large' };
    const bytes = Buffer.from(JSON.stringify(source) + '\n');
    const chunks = async function* () { for (const byte of bytes) yield Buffer.from([byte]); };
    const result = [];
    for await (const row of projectTranscript(chunks(), { body: true, image: 'url' })) result.push(row);
    expect(result).toMatchObject([{ row: { body: source.body }, line: 0 }]);
    expect(result[0]?.row).not.toHaveProperty('image');
  });

  it('reads only the committed native prefix and checks the byte budget before allocating', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'riffet-reference-read-')); directories.push(directory);
    const file = join(directory, 'history.jsonl');
    await writeFile(file, '{"saved":true}\n{"pending":');
    const signal = new AbortController().signal;
    const rows = async (maxBytes: number, signalOfRead = signal) => {
      const result = [];
      for await (const row of contextTranscriptRows(file, { saved: true }, { maxBytes, signal: signalOfRead })) result.push(row);
      return result;
    };
    expect(await rows(100)).toMatchObject([{ row: { saved: true }, line: 0 }]);
    await expect(rows(3)).rejects.toMatchObject({ code: 'SESSION_REFERENCE_UNAVAILABLE' });
    const stopped = new AbortController(); stopped.abort();
    await expect(rows(100, stopped.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('budgets retained fields and containers without charging unrelated JSON keys', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'riffet-projected-keys-')); directories.push(directory);
    const file = join(directory, 'history.jsonl');
    await writeFile(file, `${JSON.stringify({ saved: true, ['x'.repeat(75_000)]: { ignored: true } })}\n${JSON.stringify({ records: Array.from({ length: SERVER_BUDGET.transcriptIndexEntries + 1 }, () => ({})) })}\n`);
    const signal = new AbortController().signal;
    const selected = contextTranscriptRows(file, { saved: true, records: { '*': {} } }, { maxBytes: 128, signal });
    await expect(selected.next()).resolves.toMatchObject({ value: { row: { saved: true }, line: 0 } });
    await expect(selected.next()).rejects.toMatchObject({ code: 'SESSION_REFERENCE_TOO_LARGE' });
  });

  it('keeps Pi branch and role identity while ignoring oversized tool results and abandoned messages', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'riffet-reference-pi-')); directories.push(directory);
    const id = 'pi-context';
    const at = '2026-10-23T10:00:00Z';
    const large = 'x'.repeat(SESSION_REFERENCE_BUDGET.snapshotBytes + 1);
    const entries = [
      { type: 'session', id, cwd: directory, timestamp: at },
      { type: 'message', id: 'u', timestamp: at, message: { role: 'user', content: 'Question' } },
      { type: 'message', id: 'old', parentId: 'u', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: large }] } },
      { type: 'message', id: 'tool', parentId: 'u', timestamp: at, message: { content: [{ type: 'text', text: large }], role: 'toolResult' } },
      { type: 'message', id: 'a', parentId: 'tool', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'Answer' }] } },
    ];
    await writeFile(join(directory, `${id}.jsonl`), entries.map(row => JSON.stringify(row)).join('\n') + '\n');
    const adapter = new PiBackendAdapter();
    const events = await adapter.stored.context!({ getProject: () => ({ cwd: directory }) } as never,
      { id: 'session', nativeSessionId: id } as never, { config: { configDir: directory } } as never,
      { maxBytes: 1024, signal: new AbortController().signal });
    expect(events.map(event => event.data.content)).toEqual([{ type: 'text', text: 'Question' }, { type: 'text', text: 'Answer' }]);
  });

  it('associates each Claude response model with its own messages without exporting raw configuration', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'riffet-share-claude-')); directories.push(directory);
    const file = join(directory, 'session.jsonl');
    await writeFile(file, ['one', 'two'].flatMap((id, index) => [
      JSON.stringify({ type: 'user', uuid: `${id}-u`, timestamp: '2026-10-23T10:00:00Z', message: { role: 'user', content: `Question ${index}` } }),
      JSON.stringify({ type: 'assistant', uuid: `${id}-a`, timestamp: '2026-10-23T10:00:01Z', message: { model: `model-${index}`, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: `Answer ${index}` }], apiKey: 'secret' } }),
    ]).join('\n') + '\n');
    vi.spyOn(claudeFiles, 'findClaudeTranscript').mockResolvedValue(file);
    const result = await readClaudeShare({ id: 'session', nativeSessionId: 'native-session' } as never, directory, { messagesOnly: true });
    const answers = result.events.filter(event => event.type === 'agent_message_chunk');
    expect(answers.map(event => result.modelInfo?.[event.nativeId]?.model)).toEqual(['model-0', 'model-1']);
    expect(JSON.stringify(result)).not.toContain('secret');
    const adapter = new ClaudeBackendAdapter();
    const original = await readFile(file, 'utf8');
    await writeFile(file, original + [
      { message: { content: 'x'.repeat(SESSION_REFERENCE_BUDGET.snapshotBytes + 1) }, type: 'api-request-blob' },
      { type: 'user', uuid: 'summary', isCompactSummary: true, message: { role: 'user', content: 'Synthetic compaction summary' } },
      { type: 'user', uuid: 'output', message: { role: 'user', content: '<local-command-stdout>Local output</local-command-stdout>' } },
    ].map(row => JSON.stringify({ ...row, timestamp: '2026-10-23T10:01:00Z' })).join('\n') + '\n');
    const reference = await adapter.stored.context!({} as never, { id: 'session', nativeSessionId: 'native-session' } as never,
      { config: {} } as never, { maxBytes: 1024 * 1024, signal: new AbortController().signal });
    expect(reference.filter(event => event.type === 'user_message_chunk').map(event => (event.data.content as { text: string }).text)).toEqual(['Question 0', 'Question 1']);
  });

  it.each([
    ['corrupt committed record', '{broken}\n'],
    ['missing parent', `${JSON.stringify({ type: 'message', id: 'child', parentId: 'absent', timestamp: '2026-10-23T10:00:00Z', message: { id: 'child', role: 'user', content: [{ type: 'text', text: 'Question' }] }, seq: 1 })}\n`],
  ])('refuses %s without mutating a native runtime', async (_label, content) => {
    const directory = await mkdtemp(join(tmpdir(), 'riffet-share-droid-')); directories.push(directory);
    const file = join(directory, 'session.jsonl'); await writeFile(file, content);
    vi.spyOn(droidHistory, 'findDroidTranscript').mockResolvedValue(file);
    await expect(readDroidShare({ getProject: () => ({ cwd: directory }) } as never, { id: 'session', projectId: 'project', nativeSessionId: 'native-session' } as never)).rejects.toMatchObject({ code: 'SHARE_HISTORY_UNAVAILABLE' });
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
    const host = { getProject: () => ({ cwd: directory }), findRunIdByNativeMessage: () => undefined } as never;
    const session = { id: 'session', projectId: 'project', nativeSessionId: 'native-session' } as never;
    const reading = await readDroidShare(host, session, { messagesOnly: true });
    expect(reading.events.some(event => event.data.subagentResult)).toBe(true);
    expect(reading.subagents).toEqual([]);
    expect(find).toHaveBeenCalledTimes(1);
    expect((await readDroidShare(host, session)).warnings).toEqual(['子 Agent broken-child 的历史不可用']);
    const controller = new AbortController();
    find.mockImplementation(async id => {
      if (id !== 'native-session') controller.abort();
      return file;
    });
    await expect(readDroidShare(host, session, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('static Claude history', () => {
  const previous = '11111111-1111-4111-8111-111111111111';
  const current = '22222222-2222-4222-8222-222222222222';
  const lines = (rows: unknown[]) => rows.map(row => JSON.stringify(row) + '\n').join('');
  const prompt = (uuid: string, content: unknown) => ({ type: 'user', uuid, promptId: uuid, origin: { kind: 'human' }, message: { role: 'user', content } });
  const answer = (uuid: string, text: string, fields = {}) => ({
    type: 'assistant', uuid, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] }, ...fields,
  });
  async function fixture() {
    const configDir = await mkdtemp(join(tmpdir(), 'riffet-share-claude-'));
    directories.push(configDir);
    const projectDir = join(configDir, 'projects', '-project');
    await mkdir(projectDir, { recursive: true });
    const session = { id: 'session', updatedAt: '2026-10-23T10:00:00Z', nativeSessionId: current } as import('../../../../../packages/contracts/src/index.js').Session;
    return { configDir, projectDir, session, file: join(projectDir, `${current}.jsonl`) };
  }

  it('keeps earlier messages, tool bodies, end facts and child ownership in a complete share', async () => {
    const { configDir, projectDir, session, file } = await fixture();
    const oldFile = join(projectDir, `${previous}.jsonl`);
    const childRoot = join(projectDir, previous, 'subagents');
    const detail = '完整工具输出'.repeat(10_000);
    const previousRows = [
      prompt('old', 'First question'),
      { type: 'assistant', uuid: 'launch', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'agent-call', name: 'Agent', input: { description: 'Explore' } }] } },
      { type: 'user', uuid: 'result', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'agent-call', content: detail }] } },
      answer('old-answer', 'First answer'),
      { type: 'system', uuid: 'end-old', subtype: 'turn_duration', promptId: 'old' },
      answer('foreign', 'Foreign content', { agentId: 'stranger' }),
    ];
    await mkdir(childRoot, { recursive: true });
    await writeFile(oldFile, lines(previousRows));
    await writeFile(join(childRoot, 'agent-child.meta.json'), JSON.stringify({ toolUseId: 'agent-call', agentType: 'Explore' }));
    await writeFile(join(childRoot, 'agent-child.jsonl'), lines([
      answer('child-answer', 'Child answer', { agentId: 'child', isSidechain: true, promptId: 'old' }),
      answer('other-child', 'Other child content', { agentId: 'stranger', isSidechain: true }),
    ]));
    await writeFile(file, lines([
      prompt('next', 'Next question'),
      { type: 'user', uuid: 'stop-next', promptId: 'next', message: { role: 'user', content: '[Request interrupted by user]' } },
      { type: 'system', uuid: 'late-duration', subtype: 'turn_duration', promptId: 'next' },
    ]));
    session.previousNativeSessionIds = [previous];

    const full = await readClaudeShare(session, configDir);
    expect(full.events.filter(event => event.type === 'user_message_chunk').map(event => event.data.content)).toEqual([
      { type: 'text', text: 'First question' }, { type: 'text', text: 'Next question' },
    ]);
    expect(full.events.find(event => event.type === 'tool_call_update')?.data.content).toEqual([{ type: 'content', content: { type: 'text', text: detail } }]);
    expect(full.events.filter(event => event.type.startsWith('run_')).map(event => [event.nativeTurnId, event.type])).toEqual([
      ['old', 'run_completed'], ['next', 'run_cancelled'],
    ]);
    expect(full.subagents).toMatchObject([{ toolCallId: 'agent-call', agentId: 'child', subagentType: 'Explore',
      events: [{ type: 'agent_message_chunk', data: { content: { type: 'text', text: 'Child answer' } } }],
    }]);
    expect(full.subagents[0]?.events[0]?.nativeTurnId).toBeUndefined();
    expect(JSON.stringify(full)).not.toContain('Foreign content');

    const discover = vi.spyOn(ClaudeSubagentDiscovery.prototype, 'read');
    const reading = await readClaudeShare(session, configDir, { messagesOnly: true });
    expect(reading.subagents).toEqual([]);
    expect(reading.events.filter(event => event.type.endsWith('message_chunk'))).toEqual(full.events.filter(event => event.type.endsWith('message_chunk')));
    expect(reading.events.find(event => event.type === 'tool_call_update')?.data.content).toBeUndefined();
    expect(discover).not.toHaveBeenCalled();
    session.previousNativeSessionIds = [current, '33333333-3333-4333-8333-333333333333'];
    await expect(readClaudeShare(session, configDir)).rejects.toMatchObject({ code: 'SHARE_HISTORY_UNAVAILABLE' });
  });

  it('decodes the text alongside oversized inline media in a reading share', async () => {
    const { configDir, session, file } = await fixture();
    await writeFile(file, lines([prompt('question', [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(SERVER_BUDGET.transcriptLineBytes) } },
      { type: 'text', text: 'Describe this image.' },
    ])]));
    await expect(readClaudeShare(session, configDir)).rejects.toMatchObject({ code: 'SHARE_HISTORY_TOO_LARGE' });
    const reading = await readClaudeShare(session, configDir, { messagesOnly: true });
    expect(reading.events).toContainEqual(expect.objectContaining({
      type: 'user_message_chunk', data: expect.objectContaining({ content: { type: 'text', text: 'Describe this image.' } }),
    }));
  });

  it('retries a read that changes between the main and child histories', async () => {
    const { configDir, session, file } = await fixture();
    await writeFile(file, lines([prompt('first', 'First question')]));
    const discover = vi.spyOn(ClaudeSubagentDiscovery.prototype, 'read').mockImplementationOnce(async () => {
      await appendFile(file, lines([answer('answer', 'Stable answer')]));
      return [];
    });
    const share = await readClaudeShare(session, configDir);
    expect(discover).toHaveBeenCalledTimes(2);
    expect(share.events.at(-1)?.data.content).toEqual({ type: 'text', text: 'Stable answer' });
    discover.mockImplementation(async () => { await appendFile(file, '\n'); return []; });
    await expect(readClaudeShare(session, configDir)).rejects.toMatchObject({ code: 'SHARE_HISTORY_CHANGED' });
  });
});
