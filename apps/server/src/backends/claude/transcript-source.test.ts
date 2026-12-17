import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NativeWorkbenchEvent, Run, Session } from '../../../../../packages/contracts/src/index.js';
import { ActivityLedger, activityOfEvent } from '../../journal/activity.js';
import { projectEvents } from '../../../../../packages/timeline/src/projectEvents.js';
import { ClaudeActivities, taskOutputPath } from './activity.js';
import { ClaudeSubagentDiscovery } from './subagents.js';
import { JournalLaneWriter, pullLane, turnMetaId } from '../../journal/ingest.js';
import { assertUnchanged, checkSession, rowsOf, runIngestContract, snapshot, visibleLanes, type IngestContractFixture } from '../../journal/ingest-contract.js';
import { Journal, laneKey } from '../../journal/journal.js';
import { TranscriptIngest } from '../../sync/ingest.js';
import * as transcriptFile from '../shared/transcript-file.js';
import { readClaudeShare } from './share-read.js';
import * as transcriptFiles from './transcript-files.js';
import { readClaudeImage } from './image-snapshots.js';
import { sessionToolImages, toolImageBlobHash } from '../../timeline/tool-images.js';
import { RETAIN_ENDED } from './lane-read.js';
import { readClaudeMeasurements } from './step-meter.js';
import { ClaudeTranscriptChanges, ClaudeTranscriptSource } from './transcript-source.js';

/** A Claude Code session file as the CLI writes it, with its subagents beside it in `<id>/subagents/`. */
class SessionFile {
  private clock = 0;
  constructor(readonly dir: string, readonly id: string) { writeFileSync(this.path, ''); }
  get path(): string { return join(this.dir, `${this.id}.jsonl`); }
  private at(): string { return new Date(Date.UTC(2026, 9, 20) + (this.clock += 1) * 1000).toISOString(); }

  write(...rows: Array<Record<string, unknown>>): this {
    appendFileSync(this.path, rows.map(row => `${JSON.stringify({ isSidechain: false, sessionId: this.id, timestamp: this.at(), ...row })}\n`).join(''));
    return this;
  }

  prompt(id: string, text = `question ${id}`, fields: Record<string, unknown> = {}): this {
    return this.write({ type: 'user', uuid: `u-${id}`, promptId: `p-${id}`, origin: { kind: 'human' }, message: { role: 'user', content: text }, ...fields });
  }

  call(id: string, name: string, input: Record<string, unknown>): this {
    return this.write({ type: 'assistant', uuid: `c-${id}`, message: { id: `m-c-${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }], stop_reason: 'tool_use' } });
  }

  result(id: string, content: unknown, toolUseResult: Record<string, unknown> = {}, error = false): this {
    return this.write({ type: 'user', uuid: `r-${id}`, toolUseResult, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(error ? { is_error: true } : {}) }] } });
  }

  answer(id: string): this {
    return this.write({ type: 'assistant', uuid: `a-${id}`, message: { id: `m-a-${id}`, role: 'assistant', content: [{ type: 'thinking', thinking: 'so' }, { type: 'text', text: `answer ${id}` }], stop_reason: 'end_turn' } });
  }

  duration(id: string): this { return this.write({ type: 'system', subtype: 'turn_duration', uuid: `d-${id}`, durationMs: 1000 }); }

  /** Claude's own request record: big, and nothing a transcript shows. */
  request(bytes: number): this { return this.write({ type: 'api-request', id: `req-${this.clock}`, body: 'x'.repeat(bytes) }); }

  turn(id: string, work: (file: this) => void = () => undefined): this {
    this.prompt(id);
    work(this);
    return this.answer(id).duration(id);
  }

  subagent(toolUseId: string, agentId: string): this {
    const root = join(this.dir, this.id, 'subagents');
    mkdirSync(root, { recursive: true });
    const row = (uuid: string, type: string, message: Record<string, unknown>) => JSON.stringify({ type, uuid, isSidechain: true, agentId, sessionId: this.id, timestamp: this.at(), message });
    writeFileSync(join(root, `agent-${agentId}.jsonl`), [
      row(`${agentId}-u`, 'user', { role: 'user', content: 'Look around' }),
      row(`${agentId}-c`, 'assistant', { id: `${agentId}-m1`, role: 'assistant', content: [{ type: 'tool_use', id: `${agentId}-read`, name: 'Read', input: { file_path: '/repo/a.ts' } }], stop_reason: 'tool_use' }),
      row(`${agentId}-r`, 'user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${agentId}-read`, content: 'file' }] }),
      row(`${agentId}-a`, 'assistant', { id: `${agentId}-m2`, role: 'assistant', content: [{ type: 'text', text: 'found it' }], stop_reason: 'end_turn' }),
    ].join('\n') + '\n');
    writeFileSync(join(root, `agent-${agentId}.meta.json`), JSON.stringify({ toolUseId, agentType: 'Explore', description: 'Explore' }));
    return this.call(toolUseId, 'Agent', { description: 'Explore', prompt: 'Look around', subagent_type: 'Explore' }).result(toolUseId, 'found it');
  }
}

const OUTPUT = '/private/tmp/claude-501/-repo/sess/tasks/bsh1.output';
const notice = (fields: string) => `<task-notification>\n${fields}\n</task-notification>`;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function shareOf(file: SessionFile, session = { id: 'wb', nativeSessionId: file.id, updatedAt: '' } as Session) {
  const locate = vi.spyOn(transcriptFiles, 'findClaudeTranscript').mockResolvedValue(file.path);
  try { return await readClaudeShare(session, file.dir); }
  finally { locate.mockRestore(); }
}

/** The static share of the same files gives each entity once, where it first appears. */
async function historyOrder(file: SessionFile): Promise<Record<string, string[]>> {
  const share = await shareOf(file);
  const ids = (events: NativeWorkbenchEvent[]) => [...new Set(events.filter(event => event.type !== 'run_completed' && event.type !== 'run_cancelled').map(event => event.nativeId))];
  return Object.fromEntries([['main', ids(share.events)], ...share.subagents.map(child => [`sub:${child.toolCallId}`, ids(child.events)])]);
}

function scenario() {
  const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-transcript-'));
  dirs.push(dir);
  const changes = new ClaudeTranscriptChanges();
  let main = new SessionFile(dir, '11111111-2222-4333-8444-555555555555');
  const source = () => new ClaudeTranscriptSource({
    sessionId: 'wb', nativeSessionId: () => main.id, locate: async id => id === main.id ? main.path : undefined, watch: wake => changes.on('wb', wake),
  });
  main
    .turn('t1', file => file.call('bash1', 'Bash', { command: 'ls', description: 'List files' }).result('bash1', 'a.ts'))
    .turn('plan', file => file
      .call('tc1', 'TaskCreate', { subject: 'Read notes' }).result('tc1', 'Task #1 created successfully: Read notes', { task: { id: '1', subject: 'Read notes' } })
      .call('tu1', 'TaskUpdate', { taskId: '1', status: 'in_progress' }).result('tu1', 'Updated task #1 status', { success: true, taskId: '1', statusChange: { from: 'pending', to: 'in_progress' } }))
    // A background command keeps running after its turn; its report comes later (`update`).
    .turn('bg', file => file.call('bsh', 'Bash', { command: 'make test', description: 'run tests', run_in_background: true })
      .result('bsh', `Command running in background with ID: bsh1. Output is being written to: ${OUTPUT}`, { backgroundTaskId: 'bsh1' }))
    // `/compact`: one bubble, a compaction that ends at its boundary, the summary and output folded into it.
    .prompt('compact', '/compact')
    .write({ type: 'system', subtype: 'compact_boundary', uuid: 'b1', compactMetadata: { trigger: 'manual', preTokens: 36965, postTokens: 1778, durationMs: 6000 } })
    .write({ type: 'user', uuid: 'sum', promptId: 'p-compact', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: 'This session is being continued from a previous conversation.' } })
    .write({ type: 'user', uuid: 'cmd', promptId: 'p-cmd', message: { role: 'user', content: '<command-name>/compact</command-name>\n <command-message>compact</command-message>\n <command-args></command-args>' } })
    .write({ type: 'user', uuid: 'out', promptId: 'p-compact', message: { role: 'user', content: '<local-command-stdout>Compacted (ctrl+o to see full summary)</local-command-stdout>' } })
    // 2.1.322 writes the boundary and summary before the command, without a preceding bare `/compact`, and dims its output.
    .write({ type: 'system', subtype: 'compact_boundary', uuid: 'b-late', compactMetadata: { trigger: 'manual' } })
    .write({ type: 'user', uuid: 'sum-late', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: 'This session is being continued after another compaction.' } })
    .write({ type: 'user', uuid: 'cmd-late', promptId: 'p-compact-late', message: { role: 'user', content: '<command-name>/compact</command-name>\n <command-message>compact</command-message>\n <command-args></command-args>' } })
    .write({ type: 'user', uuid: 'out-late', promptId: 'p-compact-late', message: { role: 'user', content: '<local-command-stdout>\u001b[2mCompacted (ctrl+o to see full summary)\u001b[22m\n\u001b[2mPreCompact [\'node\' \'hook-cli.mjs\'] completed successfully\u001b[22m</local-command-stdout>' } })
    // A local command ends with its output; a Monitor's queued event is one more state of its activity.
    .write({ type: 'user', uuid: 'cost', promptId: 'p-cost', message: { role: 'user', content: '<command-name>/cost</command-name>\n <command-message>cost</command-message>\n <command-args></command-args>' } })
    .write({ type: 'user', uuid: 'cost-out', promptId: 'p-cost', message: { role: 'user', content: '<local-command-stdout>Total cost: $0.12</local-command-stdout>' } })
    .turn('mon', file => file.call('mon', 'Monitor', { command: 'tail -f log', description: 'watch log' }).result('mon', 'ok', { taskId: 'bmon1' })
      .write({ type: 'queue-operation', operation: 'enqueue', content: notice('<task-id>bmon1</task-id>\n<summary>Monitor event: "watch log"</summary>\n<event>line 1</event>') }))
    // An older CLI writes no end for a turn before the next prompt.
    .prompt('old').answer('old')
    .turn('agent', file => file.subagent('tool-a1', 'agent-1'));
  // Past one pull, and mostly records no row shows, so the first import serves a tail window meanwhile.
  for (let index = 0; index < 10; index += 1) {
    main.request(300 * 1024).turn(`big${index}`, file => file.call(`read${index}`, 'Read', { file_path: `/repo/big${index}` }).result(`read${index}`, 'x'.repeat(450 * 1024)));
  }
  // The CLI is in the middle of writing a line.
  appendFileSync(main.path, '{"type":"assistant","uuid":"a-torn","mess');

  let order: Record<string, string[]> = {};
  const settle = async () => { order = await historyOrder(main); changes.emit('wb'); };
  let appended = 0;
  const fixture: IngestContractFixture = {
    scratch: true,
    source,
    order: () => order,
    append: async () => {
      appended += 1;
      if (appended === 1) appendFileSync(main.path, 'age":{"id":"m-torn","role":"assistant","content":[{"type":"text","text":"late"}],"stop_reason":"end_turn"}}\n');
      main.turn(`more${appended}`);
      await settle();
    },
    // The background command reports: its activity, read already, gets a new state.
    update: async () => {
      main.write({ type: 'user', uuid: 'n-bsh1', promptId: 'p-n', origin: { kind: 'task-notification' }, message: { role: 'user', content: notice(`<task-id>bsh1</task-id>\n<tool-use-id>bsh</tool-use-id>\n<output-file>${OUTPUT}</output-file>\n<status>failed</status>\n<summary>Background command "run tests" failed with exit code 2</summary>`) } })
        .answer('n').duration('n');
      await settle();
    },
    // Typed into the terminal and stopped there: the CLI's marker ends it.
    terminalTurn: async () => {
      main.prompt('typed').call('bash2', 'Bash', { command: 'sleep 100' }).result('bash2', "The user doesn't want to proceed with this tool use.", {}, true)
        .write({ type: 'user', uuid: 'stop', promptId: 'p-typed', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } });
      await settle();
    },
    subagent: async () => { main.turn('t-sub', file => file.subagent('tool-a2', 'agent-2')); await settle(); },
    changeIdentity: async () => { main = new SessionFile(dir, '99999999-2222-4333-8444-555555555555').turn('n1'); await settle(); },
  };
  return { fixture, settle, file: () => main, source, dir };
}

async function importAll(source: ClaudeTranscriptSource, journal: Journal): Promise<JournalLaneWriter> {
  const writer = JournalLaneWriter.open(journal, 'wb');
  for (let pulls = 0; !(await pullLane(source, writer, new AbortController().signal)).caughtUp; pulls += 1) expect(pulls).toBeLessThan(20);
  return writer;
}

describe('Claude transcript source', () => {
  it('restricts task output to Claude’s own task directories', () => {
    expect(taskOutputPath('/private/tmp/claude-501/-repo/sess/tasks/b1.output')).toBeDefined();
    expect(taskOutputPath('/tmp/claude-1000/p/s/tasks/b1.output')).toBeDefined();
    for (const bad of ['/etc/passwd', '/private/tmp/claude-501/../../etc/passwd', '/private/tmp/other/s/tasks/b1.output', '/private/tmp/claude-501/s/notes/b1.output', 'tasks/b1.output']) {
      expect(taskOutputPath(bad)).toBeUndefined();
    }
  });

  it('repairs an old image result and reads each version from its own transcript row', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'riffet-claude-read-images-'));
    dirs.push(configDir);
    const project = join(configDir, 'projects', 'project');
    mkdirSync(project, { recursive: true });
    const file = new SessionFile(project, '11111111-2222-4333-8444-555555555555');
    const path = join(configDir, 'tmp.png');
    const original = Buffer.alloc(48 * 1024, 1);
    const secondary = Buffer.from('second image');
    const replacement = Buffer.alloc(48 * 1024, 2);
    const largeSecondary = Buffer.alloc(48 * 1024, 3);
    const imageResult = (bytes: Buffer) => [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') } }];
    writeFileSync(path, original);
    file.turn('first', current => current.call('first-read', 'Read', { file_path: path }).result('first-read', [...imageResult(original), ...imageResult(secondary), ...imageResult(largeSecondary)]));
    const source = () => new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path });
    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = await importAll(source(), journal);
    const firstId = `claude:${file.id}:r-first-read:0`;
    const first = writer.event(firstId)!;
    const legacyCursor = JSON.parse(writer.cursor!);
    delete legacyCursor.imageSnapshots;
    // What a version that had only the file path wrote into the journal.
    writer.commit({ cursor: JSON.stringify(legacyCursor), reproject: true, events: [{
      ...first, data: { ...first.data, content: [
        { type: 'content', content: { type: 'image', path, mimeType: 'image/png' } },
        { type: 'content', content: { type: 'image', name: 'extra.png', mimeType: 'image/png', data: secondary.toString('base64') } },
        { type: 'content', content: { type: 'image', omitted: true, mimeType: 'image/png', bytes: largeSecondary.length } },
      ] },
    }] });

    const generation = writer.generation;
    writeFileSync(path, replacement);
    file.turn('second', current => current.call('second-read', 'Read', { file_path: path }).result('second-read', imageResult(replacement)));
    const upgraded = await importAll(source(), journal);
    expect(upgraded.generation).toBe(generation);
    const reference = (id: string, index = 0) => (upgraded.event(`claude:${file.id}:r-${id}-read:0`)?.data.content as Array<{ content: { snapshot: string } }>)[index]!.content.snapshot;
    const session = { id: 'wb', nativeSessionId: file.id } as Session;
    expect(upgraded.event(firstId)?.data.content).toEqual([
      { type: 'content', content: { type: 'image', path, mimeType: 'image/png', bytes: original.length, snapshot: reference('first') } },
      { type: 'content', content: { type: 'image', name: 'extra.png', mimeType: 'image/png', data: secondary.toString('base64') } },
      { type: 'content', content: { type: 'image', omitted: true, mimeType: 'image/png', bytes: largeSecondary.length, snapshot: reference('first', 2) } },
    ]);
    await expect(readClaudeImage(journal, session, configDir, reference('first'), original.length)).resolves.toEqual(original);
    await expect(readClaudeImage(journal, session, configDir, reference('first', 2), original.length)).resolves.toEqual(largeSecondary);
    rmSync(path);
    await expect(readClaudeImage(journal, session, configDir, reference('second'), replacement.length)).resolves.toEqual(replacement);
    await expect(readClaudeImage(journal, { ...session, id: 'other' }, configDir, reference('first'), original.length)).resolves.toBeUndefined();
    const settled = snapshot(journal, 'wb');
    await importAll(source(), journal);
    assertUnchanged(settled, snapshot(journal, 'wb'), 'image references after a restart');
  });

  it('shows browser_screenshot with trailing Claude image-source text and falls back to transcript snapshots for other MCP screenshots', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'riffet-claude-mcp-images-'));
    dirs.push(configDir);
    const project = join(configDir, 'projects', 'project');
    mkdirSync(project, { recursive: true });
    const file = new SessionFile(project, '22222222-3333-4444-8555-666666666666');
    const savedPath = join(configDir, 'attachment.bin');
    const screenshotBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(46 * 1024, 9)]);
    const deviceBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), Buffer.alloc(48 * 1024, 5)]);
    writeFileSync(savedPath, screenshotBytes);
    file.turn('mcp', current => current
      .call('shot', 'mcp__riffet__browser_screenshot', { tab: 't1' })
      .result('shot', [
        { type: 'text', text: JSON.stringify({ untrusted: true, tab: 't1', screenshot: savedPath }) },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: screenshotBytes.toString('base64') } },
        { type: 'text', text: '[Image: source: /tmp/claude/tool-results/mcp-riffet-blob-1.jpg]' },
      ])
      .call('obs', 'mcp__riffet__device_observe', { includeScreenshot: true })
      .result('obs', [
        { type: 'text', text: '{"device":{"id":"d1"},"result":{}}\nSoM overlay: 2 @eN boxes drawn on the screenshot.' },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: deviceBytes.toString('base64') } },
        { type: 'text', text: '[Image: source: /tmp/claude/tool-results/mcp-riffet-blob-2.jpg]' },
      ]));

    const source = new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path });
    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = JournalLaneWriter.open(journal, 'wb', sessionToolImages(journal, 'wb'));
    for (let pulls = 0; !(await pullLane(source, writer, new AbortController().signal)).caughtUp; pulls += 1) expect(pulls).toBeLessThan(20);

    const shotContent = (writer.event(`claude:${file.id}:r-shot:0`)?.data.content as Array<{ content: Record<string, unknown> }>).find(item => item.content.type === 'image')!.content;
    expect(shotContent).toMatchObject({ type: 'image', path: savedPath, name: 'screenshot.jpg', mimeType: 'image/jpeg', bytes: screenshotBytes.length });
    expect(String(shotContent.snapshot)).toMatch(/^blob:[0-9a-f]{64}$/);
    const shotBlob = journal.sessionBlob('wb', toolImageBlobHash(String(shotContent.snapshot))!)?.bytes();
    expect(shotBlob).toEqual(screenshotBytes);

    const obsContent = (writer.event(`claude:${file.id}:r-obs:0`)?.data.content as Array<{ content: Record<string, unknown> }>).find(item => item.content.type === 'image')!.content;
    expect(obsContent).toMatchObject({ type: 'image', omitted: true, mimeType: 'image/jpeg', bytes: deviceBytes.length });
    expect(typeof obsContent.snapshot).toBe('string');
    const session = { id: 'wb', nativeSessionId: file.id } as Session;
    await expect(readClaudeImage(journal, session, configDir, String(obsContent.snapshot), deviceBytes.length)).resolves.toEqual(deviceBytes);
    await expect(readClaudeImage(journal, { ...session, id: 'other' }, configDir, String(obsContent.snapshot), deviceBytes.length)).resolves.toBeUndefined();
  });

  it.each(['running', 'finished', 'stopped'] as const)('recovers a %s fork beyond an old cursor without reopening finished work or duplicating lanes', async (outcome) => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-fork-recovery-'));
    dirs.push(dir);
    const file = new SessionFile(dir, 'fork-session');
    const root = join(dir, file.id, 'subagents');
    mkdirSync(root, { recursive: true });
    const metaPath = join(root, 'agent-review.meta.json');
    writeFileSync(metaPath, JSON.stringify({ agentType: 'general-purpose', description: '/code-review high' }));
    writeFileSync(join(root, 'agent-review.jsonl'), `${JSON.stringify({ type: 'user', uuid: 'review-u', isSidechain: true, agentId: 'review', timestamp: '2026-10-20T00:00:04.000Z', message: { role: 'user', content: 'Review' } })}\n`);
    file.turn('review', file => file.call('skill', 'Skill', { skill: 'code-review', args: 'high' })
      .result('skill', 'Launched', { success: true, status: 'forked', background: true, commandName: 'code-review', agentId: 'review' }));
    file.turn('later', file => {
      if (outcome === 'stopped') file.call('stop', 'TaskStop', { task_id: 'review' }).result('stop', 'Stopped', { task_id: 'review' });
    });
    const journal = new Journal(new DatabaseSync(':memory:'));
    const source = () => new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path });
    // The previous adapter consumed these bytes but understood neither the activity nor the binding.
    const launched = vi.spyOn(ClaudeActivities.prototype, 'launched').mockReturnValue([]);
    const discover = vi.spyOn(ClaudeSubagentDiscovery.prototype, 'read').mockResolvedValue([]);
    let writer: JournalLaneWriter;
    try { writer = await importAll(source(), journal); } finally { launched.mockRestore(); discover.mockRestore(); }
    const before = journal.head('wb'), oldCursor = JSON.parse(writer!.cursor!);
    if (outcome === 'finished') writeFileSync(metaPath, JSON.stringify({ agentType: 'general-purpose', description: '/code-review high', finished: true }));
    expect(writer!.subagents).toEqual([]);

    const committed = snapshot(journal, 'wb');
    const commit = writer!.commit.bind(writer!);
    const failure = vi.spyOn(writer!, 'commit').mockImplementationOnce(batch => { commit(batch); throw new Error('fork recovery fault'); });
    const recovering = source();
    try { await expect(recovering.pull(writer!, new AbortController().signal)).rejects.toThrow('fork recovery fault'); }
    finally { failure.mockRestore(); }
    assertUnchanged(committed, snapshot(journal, 'wb'), 'failed fork recovery');
    expect(writer!.activities.get('claude:review')).toBeUndefined();
    // Retry on the very same writer, not a new writer whose empty memory would hide the bug.
    while (!(await pullLane(recovering, writer!, new AbortController().signal)).caughtUp) { /* drain */ }
    expect(writer.subagents).toEqual([{ toolCallId: 'skill', agentId: 'review', title: '/code-review high', subagentType: 'general-purpose' }]);
    expect(activityOfEvent(journal.entity('wb', 'claude:review')?.payload)).toMatchObject({ status: outcome === 'finished' ? 'completed' : outcome === 'stopped' ? 'stopped' : 'running', toolCallId: 'skill', task: { kind: 'agent' } });
    expect(journal.entity('wb', 'claude:review')?.turnId).toBe('p-review');
    expect(journal.head('wb').generation).toBe(before.generation);
    expect(JSON.parse(writer.cursor!)).toMatchObject({ f: oldCursor.f, o: oldCursor.o, s: { t: oldCursor.s.t } });
    const recovered = snapshot(journal, 'wb');
    await importAll(source(), journal);
    assertUnchanged(recovered, snapshot(journal, 'wb'), 'fork recovery after a restart');

    writeFileSync(metaPath, JSON.stringify({ agentType: 'general-purpose', description: '/code-review high', finished: true }));
    writer = await importAll(source(), journal);
    expect(activityOfEvent(journal.entity('wb', 'claude:review')?.payload)?.status).toBe(outcome === 'stopped' ? 'stopped' : 'completed');
    expect(rowsOf(journal, laneKey('wb', 'sub:skill')).find(row => row.kind === 'meta.turn_ended')?.payload).toMatchObject({ status: outcome === 'stopped' ? 'cancelled' : 'completed' });
    expect(writer.activities.live()).toEqual([]);
    const settled = snapshot(journal, 'wb');
    await importAll(source(), journal);
    assertUnchanged(settled, snapshot(journal, 'wb'), 'finished fork after a restart');
    checkSession(journal, 'wb');
  });

  it('discovers nested forks after a split result arrives and keeps them in their actual parent lane', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-nested-fork-'));
    dirs.push(dir);
    const file = new SessionFile(dir, 'nested-session').turn('parent', file => file.subagent('parent-call', 'parent'));
    const root = join(dir, file.id, 'subagents');
    writeFileSync(join(root, 'agent-review.meta.json'), JSON.stringify({ parentAgentId: 'parent', description: '/code-review high' }));
    const parent = join(root, 'agent-parent.jsonl');
    appendFileSync(parent, `${JSON.stringify({ type: 'assistant', uuid: 'nested-call', isSidechain: true, agentId: 'parent', timestamp: '2026-10-20T00:00:10.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'nested-skill', name: 'Skill', input: { skill: 'code-review' } }], stop_reason: 'tool_use' } })}\n`);
    const result = JSON.stringify({ type: 'user', uuid: 'nested-result', isSidechain: true, agentId: 'parent', timestamp: '2026-10-20T00:00:11.000Z',
      toolUseResult: { success: true, status: 'forked', background: true, agentId: 'review', commandName: 'code-review' },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'nested-skill', content: 'Launched' }] } });
    appendFileSync(parent, result.slice(0, 90));
    const source = new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path });
    const journal = new Journal(new DatabaseSync(':memory:'));
    await importAll(source, journal);
    expect(journal.entity(laneKey('wb', 'sub:parent-call'), 'meta:subagent:nested-skill')).toBeUndefined();
    appendFileSync(parent, `${result.slice(90)}\n`);
    await importAll(source, journal);
    expect(journal.entity('wb', 'meta:subagent:nested-skill')).toBeUndefined();
    expect(journal.entity(laneKey('wb', 'sub:parent-call'), 'meta:subagent:nested-skill')?.payload).toMatchObject({ agentId: 'review', lane: 'sub:nested-skill' });
    // The child file itself can arrive later than both metadata and the result.
    writeFileSync(join(root, 'agent-review.jsonl'), `${JSON.stringify({ type: 'assistant', uuid: 'review-answer', isSidechain: true, agentId: 'review', timestamp: '2026-10-20T00:00:12.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Reviewed' }], stop_reason: 'end_turn' } })}\n`);
    await importAll(source, journal);
    expect(rowsOf(journal, laneKey('wb', 'sub:nested-skill')).some(row => row.kind === 'agent_message_chunk')).toBe(true);
    const held = snapshot(journal, 'wb');
    await importAll(new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path }), journal);
    assertUnchanged(held, snapshot(journal, 'wb'), 'nested fork restart');
  });

  it('reads a forked conversation from after the history it copied, in the journal, a share and the usage ledger', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-inherited-'));
    dirs.push(dir);
    const priced = (id: string) => ({ type: 'assistant', uuid: `a-${id}`, message: { id: `m-a-${id}`, role: 'assistant', model: 'claude-test',
      content: [{ type: 'text', text: `answer ${id}` }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } } });
    const file = new SessionFile(dir, '22222222-3333-4444-8555-666666666666').prompt('old').write(priced('old')).duration('old');
    // Past a pull, so a first import would open a tail window inside the copy.
    for (let i = 0; i < 5; i += 1) file.request(1024 * 1024);
    const session = { id: 'wb', nativeSessionId: file.id, updatedAt: '', inheritedHistory: { nativeSessionId: file.id, bytes: statSync(file.path).size } } as Session;
    file.prompt('new').write(priced('new')).duration('new');
    const prompts = (text: string) => [text.includes('question old'), text.includes('question new')];

    const journal = new Journal(new DatabaseSync(':memory:'));
    const source = () => new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path,
      inheritedBytes: id => id === file.id ? session.inheritedHistory!.bytes : 0 });
    await importAll(source(), journal);
    expect(prompts(JSON.stringify(rowsOf(journal, 'wb')))).toEqual([false, true]);
    // A rebuild starts over at the same place.
    const held = snapshot(journal, 'wb');
    await importAll(source(), journal);
    assertUnchanged(held, snapshot(journal, 'wb'), 'inherited restart');

    expect(prompts(JSON.stringify((await shareOf(file, session)).events))).toEqual([false, true]);

    const steps = await readClaudeMeasurements(file.path, session);
    expect(steps.map(step => step.nativeMessageId)).toEqual([expect.stringContaining(':u-new:')]);
  });

  it('binds a fork to its issuing turn after a multi-pull import reaches the launch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-fork-import-'));
    dirs.push(dir);
    const file = new SessionFile(dir, 'large-session').turn('old');
    for (let i = 0; i < 5; i += 1) file.request(1024 * 1024);
    file.turn('review', file => file.call('skill', 'Skill', { skill: 'code-review' })
      .result('skill', 'Launched', { success: true, status: 'forked', background: true, agentId: 'review' }));
    file.turn('last');
    for (let i = 0; i < 5; i += 1) file.request(1024 * 1024);
    const root = join(dir, file.id, 'subagents');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'agent-review.meta.json'), JSON.stringify({ description: '/code-review' }));
    const journal = new Journal(new DatabaseSync(':memory:'));
    await importAll(new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path }), journal);
    expect(journal.entity('wb', 'meta:subagent:skill')?.turnId).toBe('p-review');
  });

  it.each(['rewrite', 'conflict'] as const)('retracts a fork after a confirmed %s, preserving it across incomplete evidence', async (change) => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-fork-invalid-'));
    dirs.push(dir);
    const file = new SessionFile(dir, 'invalid-session').prompt('main');
    const launch = (call: string) => file.call(call, 'Skill', { skill: 'code-review' })
      .result(call, 'Launched', { success: true, status: 'forked', background: true, agentId: 'review' });
    launch('first');
    const root = join(dir, file.id, 'subagents');
    mkdirSync(root, { recursive: true });
    const meta = join(root, 'agent-review.meta.json');
    writeFileSync(meta, JSON.stringify({ description: '/code-review' }));
    writeFileSync(join(root, 'agent-review.jsonl'), `${JSON.stringify({ type: 'user', uuid: 'review-u', agentId: 'review', isSidechain: true, timestamp: '2026-10-20T00:00:01.000Z', message: { role: 'user', content: 'Review' } })}\n`);
    const source = () => new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path });
    const journal = new Journal(new DatabaseSync(':memory:'));
    await importAll(source(), journal);
    writeFileSync(meta, '{');
    const refresh = () => importAll(source(), journal);
    let writer = await refresh();
    expect(writer.subagents).toHaveLength(1);
    writeFileSync(meta, JSON.stringify({ description: '/code-review' }));
    if (change === 'rewrite') {
      writeFileSync(file.path, `${JSON.stringify({ type: 'user', uuid: 'replacement', promptId: 'replacement', origin: { kind: 'human' }, timestamp: '2026-10-20T00:01:00.000Z', message: { role: 'user', content: 'New conversation' } })}\n`);
    } else launch('second');
    writer = await refresh();
    expect(writer.subagents).toEqual([]);
    expect(writer.activities.live()).toEqual([]);
    if (change === 'conflict') {
      expect(journal.entity('wb', 'meta:subagent:first')?.kind).toBe('tombstone');
      expect(journal.entity('wb', `claude:${file.id}:c-first:0`)?.kind).toBe('tool_call');
      expect(journal.entity('wb', `claude:${file.id}:r-first:0`)?.kind).toBe('tool_call_update');
    }
    expect((await shareOf(file)).subagents).toEqual([]);
    const held = snapshot(journal, 'wb');
    await importAll(source(), journal);
    assertUnchanged(held, snapshot(journal, 'wb'), 'invalid fork after restart');
  });

  it('keeps a turn running through a tool-use stream error, retries and an absorbed input across restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-stream-error-'));
    dirs.push(dir);
    const file = new SessionFile(dir, '11111111-2222-4333-8444-555555555555').prompt('original').call('first', 'Bash', {});
    const source = () => new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path });
    const journal = new Journal(new DatabaseSync(':memory:'));
    const refresh = () => importAll(source(), journal);
    await refresh();
    // Claude Code 2.1.322: the stream cuts after a tool call, then the CLI retries under the same prompt.
    const error = 'API Error: Connection lost mid-response. The response above may be incomplete.';
    file.write({ type: 'assistant', uuid: 'stream-error', isApiErrorMessage: true, apiError: 'connection_failed', streamCutCause: 'stale_connection',
      message: { id: 'm-stream-error', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: error }], stop_reason: 'tool_use' } });
    await refresh();
    expect(rowsOf(journal, 'wb').filter(row => row.kind === 'meta.turn_ended')).toEqual([]);
    file.result('first', 'Transient classifier failure', {}, true)
      .write({ type: 'queue-operation', operation: 'enqueue', content: 'continue' })
      .call('retry', 'Bash', {})
      .write({ type: 'queue-operation', operation: 'remove', content: 'continue', reason: 'absorbed_mid_turn' })
      .result('retry', 'done');
    let writer = await refresh();
    expect(source().activeTurn(writer)).toEqual({ turnId: 'p-original', promptId: 'p-original' });
    expect(rowsOf(journal, 'wb').filter(row => row.kind === 'meta.turn_started')).toHaveLength(1);
    expect(journal.entity('wb', `claude:${file.id}:c-retry:0`)?.turnId).toBe('p-original');
    expect(rowsOf(journal, 'wb').filter(row => JSON.stringify(row.payload).includes(error))).toHaveLength(1);

    writer = await refresh();
    expect(source().activeTurn(writer)?.promptId).toBe('p-original');
    expect((await shareOf(file)).events.filter(event => event.type === 'run_failed')).toEqual([]);
    file.answer('original').duration('original');
    await refresh();
    expect((await shareOf(file)).events.filter(event => event.type === 'run_completed')).toHaveLength(1);
    const ended = rowsOf(journal, 'wb').filter(row => row.kind === 'meta.turn_ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]?.payload).toEqual({ turnId: 'p-original', status: 'completed' });
  });

  it('keeps continuation ownership and the native prompt together through old cursor recovery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-continuation-'));
    dirs.push(dir);
    const file = new SessionFile(dir, '11111111-2222-4333-8444-555555555555').prompt('original').call('first', 'Bash', {});
    const source = () => new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path });
    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = await importAll(source(), journal);
    await source().endTurn(writer, 'cancelled', '2026-10-20T00:00:03.000Z', 'p-original');
    file.call('continued', 'Bash', {});
    await importAll(source(), journal);
    const continued = journal.entity('wb', `claude:${file.id}:c-continued:0`)!.payload as NativeWorkbenchEvent;
    expect(continued).toMatchObject({ runId: 'claude-turn:c-continued', nativeTurnId: 'claude-turn:c-continued' });
    expect(source().activeTurn(writer)).toEqual({ turnId: 'claude-turn:c-continued', promptId: 'p-original' });

    // Upgrade an already committed pre-fix cursor, without replaying the native file or its commands.
    const legacy = JSON.parse(writer.cursor!);
    delete legacy.s.t.p;
    delete legacy.s.t.a;
    writer.commit({ events: [], cursor: JSON.stringify(legacy) });
    expect(source().activeTurn(writer)).toEqual({ turnId: 'claude-turn:c-continued', promptId: 'p-original' });
    file.call('later', 'Bash', {});
    await importAll(source(), journal);
    expect(journal.entity('wb', `claude:${file.id}:c-later:0`)!.payload).toMatchObject({ runId: continued.runId, nativeTurnId: continued.nativeTurnId });
    expect(rowsOf(journal, 'wb').filter(row => row.kind === 'meta.turn_ended')).toHaveLength(1);
  });

  it('checks Stop ancestry and blocked hooks in the journal across restart', async () => {
    const { file, source, fixture } = scenario();
    const journal = new Journal(new DatabaseSync(':memory:'));
    await fixture.append();
    file().prompt('missing-stop').answer('missing-stop');
    await importAll(source(), journal);
    file().prompt('stop-boundary').answer('stop-boundary').write({ type: 'system', uuid: 'stop-summary', subtype: 'stop_hook_summary' });
    let writer = await importAll(source(), journal);
    expect(source().activeTurn(writer)).toBeUndefined();
    // No record of its end: dropped, not finished (T8).
    expect(writer.turnEndStatus('p-missing-stop')).toBe('interrupted');
    expect(writer.turnEndStatus('p-stop-boundary')).toBe('completed');

    file().prompt('next-after-stop').write({ type: 'system', uuid: 'old-duration', parentUuid: 'stop-summary', subtype: 'turn_duration' });
    writer = await importAll(source(), journal);
    expect(source().activeTurn(writer)?.promptId).toBe('p-next-after-stop');
    // A bounded parent cache must not assign an evicted old Stop's duration to this new prompt.
    for (let index = 0; index < 257; index += 1) file().write({ type: 'attachment', uuid: `between-${index}` });
    file().write({ type: 'system', uuid: 'evicted-duration', parentUuid: 'stop-summary', subtype: 'turn_duration' });
    await importAll(source(), journal);
    expect(source().activeTurn(writer)?.promptId).toBe('p-next-after-stop');
    file().write({ type: 'system', uuid: 'next-stop', parentUuid: 'between-256', subtype: 'stop_hook_summary' });
    await importAll(source(), journal);
    expect(source().activeTurn(writer)).toBeUndefined();

    file().prompt('blocked').answer('blocked').write({ type: 'user', uuid: 'feedback', isMeta: true,
      message: { role: 'user', content: 'Stop hook feedback:\nRun the checks first.' } });
    await importAll(source(), journal);
    file().write({ type: 'system', uuid: 'blocked-summary', subtype: 'stop_hook_summary' });
    writer = await importAll(source(), journal);
    expect(source().activeTurn(writer)?.promptId).toBe('p-blocked');
    file().write({ type: 'system', uuid: 'context-summary', subtype: 'stop_hook_summary', hookAdditionalContext: ['Keep working'] });
    await importAll(source(), journal);
    expect(writer.turnEndStatus('p-blocked')).toBeUndefined();
    file().answer('blocked-final').write({ type: 'system', uuid: 'final-summary', subtype: 'stop_hook_summary' });
    await importAll(source(), journal);
    const before = snapshot(journal, 'wb');
    file().duration('blocked');
    await importAll(source(), journal);
    expect(writer.turnEndStatus('p-blocked')).toBe('completed');
    assertUnchanged(before, snapshot(journal, 'wb'), 'late duration after Stop');
    checkSession(journal, 'wb');
  });

  it('shows a subagent\'s auto compaction as one compaction row, not its summary as a prompt', async () => {
    const { file, source, dir } = scenario();
    const root = join(dir, file().id, 'subagents');
    mkdirSync(root, { recursive: true });
    const sidechain = { isSidechain: true, agentId: 'long' };
    const child = new SessionFile(root, 'agent-long').prompt('child', 'Build the page', sidechain).answer('child');
    writeFileSync(join(root, 'agent-long.meta.json'), JSON.stringify({ toolUseId: 'long-call' }));
    const journal = new Journal(new DatabaseSync(':memory:'));
    await importAll(source(), journal);
    // Read in two passes, so the boundary's activity and the summary it waits for cross a cursor.
    child.write({ type: 'system', subtype: 'compact_boundary', uuid: 'cb', ...sidechain, compactMetadata: { trigger: 'auto', preTokens: 477494, postTokens: 11562, durationMs: 126229 } });
    await importAll(source(), journal);
    child.write({ type: 'user', uuid: 'cs', ...sidechain, isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.' } })
      .answer('after');
    await importAll(source(), journal);
    const key = laneKey('wb', 'sub:long-call');
    const compactions = rowsOf(journal, key).flatMap(row => activityOfEvent(row.payload) ?? []).filter(activity => activity.kind === 'compaction');
    expect(compactions.at(-1)).toMatchObject({ id: 'claude:compaction:cb', status: 'completed', compaction: { trigger: 'auto', preTokens: 477494, postTokens: 11562 }, detail: expect.stringContaining('continued from a previous conversation') });
    expect(new Set(compactions.map(activity => activity.id))).toEqual(new Set(['claude:compaction:cb']));
    const prompts = rowsOf(journal, key).filter(row => row.kind === 'user_message_chunk').map(row => JSON.stringify(row.payload));
    expect(prompts.some(text => text.includes('continued from a previous conversation'))).toBe(false);
    // The conversation's own lane knows nothing of it.
    expect(rowsOf(journal, 'wb').some(row => activityOfEvent(row.payload)?.id === 'claude:compaction:cb')).toBe(false);
  });

  it('records a child API failure as failed without treating a recoverable stream error as its end', async () => {
    const { file, source, dir } = scenario();
    const root = join(dir, file().id, 'subagents');
    mkdirSync(root, { recursive: true });
    const child = new SessionFile(root, 'agent-failed').prompt('child').call('before-error', 'Bash', {});
    const error = (id: string, stop: string) => ({ type: 'assistant', uuid: id, isSidechain: true, agentId: 'failed', isApiErrorMessage: true,
      message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error: connection failed' }], stop_reason: stop } });
    child.write(error('retryable', 'tool_use'));
    writeFileSync(join(root, 'agent-failed.meta.json'), JSON.stringify({ toolUseId: 'failed-call' }));
    const journal = new Journal(new DatabaseSync(':memory:'));
    await importAll(source(), journal);
    const key = laneKey('wb', 'sub:failed-call');
    expect(rowsOf(journal, key).filter(row => row.kind === 'meta.turn_ended')).toEqual([]);
    child.result('before-error', 'retry').write(error('terminal', 'stop_sequence'));
    await importAll(source(), journal);
    const ends = rowsOf(journal, key).filter(row => row.kind === 'meta.turn_ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]?.payload).toMatchObject({ status: 'failed', error: 'API Error: connection failed' });
    const childWriter = JournalLaneWriter.open(journal, 'wb').child('failed-call', 'failed');
    childWriter.turnEnded(String(ends[0]!.turnId), 'completed', ends[0]!.at);
    const legacy = JSON.parse(childWriter.cursor!);
    delete legacy.lifecycle;
    legacy.s.x = [['end', ends[0]!.turnId, 'completed', ends[0]!.at]];
    childWriter.commit({ events: [], cursor: JSON.stringify(legacy) });
    await importAll(source(), journal);
    expect(childWriter.turnEndStatus(String(ends[0]!.turnId))).toBe('failed');
    writeFileSync(join(root, 'agent-failed.meta.json'), JSON.stringify({ toolUseId: 'failed-call', finished: true }));
    const before = snapshot(journal, 'wb');
    await importAll(source(), journal);
    assertUnchanged(before, snapshot(journal, 'wb'), 'finished metadata after failure');
  });

  it.each(['running', 'completed', 'cancelled'])('repairs a legacy stream-error end and continuation while preserving a control-path stop: %s', async outcome => {
    const finished = outcome === 'completed';
    const cancelled = outcome === 'cancelled';
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-lifecycle-upgrade-'));
    dirs.push(dir);
    const file = new SessionFile(dir, '11111111-2222-4333-8444-555555555555').prompt('original').call('first', 'Bash', {});
    const source = () => new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path });
    const journal = new Journal(new DatabaseSync(':memory:'));
    let writer = await importAll(source(), journal);
    const error = 'API Error: Connection lost mid-response. The response above may be incomplete.';
    const at = '2026-10-20T00:00:03.000Z';
    file.write({ type: 'assistant', uuid: 'broken-stream', isApiErrorMessage: true, timestamp: at,
      message: { role: 'assistant', model: '<synthetic>', stop_reason: 'tool_use', content: [{ type: 'text', text: error }] } });
    await importAll(source(), journal);
    await source().endTurn(writer, 'failed', at, 'p-original');
    // The old implementation suppressed the error text and incorrectly closed the original turn.
    writer.turnEnded('p-original', 'failed', at, error);
    writer.commit({ events: [], retire: [`claude:${file.id}:broken-stream:0`], cursor: writer.cursor });
    file.call('retry', 'Bash', {});
    if (outcome !== 'running') file.result('retry', 'ok');
    if (finished) file.answer('original').duration('original');
    writer = await importAll(source(), journal);
    if (cancelled) await source().endTurn(writer, 'cancelled', '2026-10-20T00:00:08.000Z', 'p-original');
    const anonymous = 'claude-turn:c-retry';
    expect(journal.entity('wb', `claude:${file.id}:c-retry:0`)?.turnId).toBe(anonymous);
    const legacy = JSON.parse(writer.cursor!);
    delete legacy.lifecycle;
    if (finished) legacy.s.x = [['end', anonymous, 'completed', '2026-10-20T00:00:09.000Z']];
    writer.commit({ events: [], cursor: JSON.stringify(legacy) });
    const generation = writer.generation;
    if (outcome === 'running') {
      const beforeFailure = snapshot(journal, 'wb');
      const append = journal.append.bind(journal);
      const fail = vi.spyOn(journal, 'append').mockImplementation((sessionId, events, options) => {
        const result = append(sessionId, events, options);
        if (events.some(event => event.nativeId === `claude:${file.id}:c-retry:0`)) throw new Error('interrupted repair');
        return result;
      });
      await expect(importAll(source(), journal)).rejects.toThrow('interrupted repair');
      fail.mockRestore();
      assertUnchanged(beforeFailure, snapshot(journal, 'wb'), 'rollback interrupted repair');
      expect(writer.cursor).toBe(JSON.stringify(legacy));
    }
    writer = await importAll(source(), journal);
    expect(writer.generation).toBe(generation);
    expect(journal.entity('wb', `claude:${file.id}:c-retry:0`)?.turnId).toBe(cancelled ? anonymous : 'p-original');
    expect(journal.entity('wb', turnMetaId(anonymous, 'started'))?.kind).toBe(cancelled ? 'meta.turn_started' : 'tombstone');
    expect(writer.turnEndStatus('p-original')).toBe(cancelled ? 'failed' : finished ? 'completed' : undefined);
    expect(source().activeTurn(writer)?.promptId).toBe(finished || cancelled ? undefined : 'p-original');
    const before = snapshot(journal, 'wb');
    await importAll(source(), journal);
    assertUnchanged(before, snapshot(journal, 'wb'), 'restart after lifecycle repair');
    if (outcome === 'running') {
      file.result('retry', 'late result');
      await importAll(source(), journal);
      const call = journal.entity('wb', `claude:${file.id}:c-retry:0`)?.payload as NativeWorkbenchEvent;
      expect(journal.entity('wb', `claude:${file.id}:r-retry:0`)?.payload).toMatchObject({ runId: call.runId, nativeTurnId: call.nativeTurnId });
    }
  });

  it('advances the main tail while a legacy lifecycle scan is paused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-legacy-tail-'));
    dirs.push(dir);
    const file = new SessionFile(dir, '11111111-2222-4333-8444-555555555555').turn('original');
    const source = () => new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path });
    const database = new DatabaseSync(':memory:');
    const journal = new Journal(database);
    const ingest = new TranscriptIngest({ journal, source });
    await ingest.pullMainTail('wb');
    const writer = ingest.writer('wb');
    const legacy = JSON.parse(writer.cursor!);
    delete legacy.lifecycle;
    writer.commit({ events: [], cursor: JSON.stringify(legacy) });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const scanning = new Promise<void>(resolve => { entered = resolve; });
    const lines = transcriptFile.transcriptLines;
    let held = false;
    const scan = vi.spyOn(transcriptFile, 'transcriptLines').mockImplementation(async function* (...args) {
      if (!held && args[0] === file.path && args[1]?.end === legacy.o) {
        held = true;
        entered();
        await gate;
      }
      yield* lines(...args);
    });
    const off = ingest.follow('wb');
    try {
      await scanning;
      file.prompt('during-repair');
      await ingest.pullMainTail('wb');
      expect(writer.event(`claude:${file.id}:u-during-repair:0`)).toBeDefined();
      release();
      await ingest.read('wb');
      expect(JSON.parse(writer.cursor!).lifecycle).toBe(1);
    } finally {
      release();
      off();
      await ingest.read('wb');
      ingest.close();
      scan.mockRestore();
      database.close();
    }
  });

  it.each(['remove', 'dequeue'])('preserves external queue order across restart before associating an identical queued prompt: %s', async operation => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-queue-'));
    dirs.push(dir);
    const file = new SessionFile(dir, '11111111-2222-4333-8444-555555555555').prompt('original')
      .write({ type: 'queue-operation', operation: 'enqueue', content: 'same input' })
      .write({ type: 'queue-operation', operation: 'enqueue', content: 'same input', tracked: true });
    const removed: Array<string | undefined> = [];
    const source = () => new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path,
      hooks: { commandForUserMessage: message => message.uuid === 'u-external' ? 'riffet-command' : undefined, queuedInput: (row, position) => {
        if (row.operation === 'remove') removed.push(position.receipt?.commandId);
        return row.tracked === true ? [{ sequence: 0, sessionId: 'wb', runId: 'riffet-run', nativeId: 'queue-receipt',
          createdAt: row.timestamp as string, type: 'native_input_receipt', data: { commandId: 'riffet-command', content: { type: 'text', text: 'same input' } } }] : [];
      } },
    });
    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = await importAll(source(), journal);
    // Before queue entries carried their category, the cursor stored only the content key and receipt.
    const legacy = JSON.parse(writer.cursor!);
    for (const input of legacy.s.q) delete input.kind;
    writer.commit({ events: [], cursor: JSON.stringify(legacy) });
    file.write({ type: 'queue-operation', operation, content: 'same input', reason: 'absorbed_mid_turn' });
    if (operation === 'dequeue') file.prompt('external', 'same input');
    await importAll(source(), journal);
    expect(removed).toEqual(operation === 'remove' ? [undefined] : []);
    if (operation === 'dequeue') {
      expect((journal.entity('wb', `claude:${file.id}:u-external:0`)!.payload as NativeWorkbenchEvent).data).not.toHaveProperty('commandId');
    }
    file.write({ type: 'queue-operation', operation: 'dequeue' }).prompt('queued', 'same input');
    await importAll(source(), journal);
    expect(journal.entity('wb', `claude:${file.id}:u-queued:0`)!.payload).toMatchObject({ data: { commandId: 'riffet-command' } });
    const before = snapshot(journal, 'wb');
    await importAll(source(), journal);
    assertUnchanged(before, snapshot(journal, 'wb'), 'queued prompt after restart');
  });

  it.each(['orphaned enqueues', 'notification dequeue'] as const)('keeps a queued message paired with its Run across %s', async scenario => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-notification-queue-'));
    dirs.push(dir);
    const notification = (id: string) => notice(`<task-id>${id}</task-id><status>completed</status><summary>Background complete</summary>`);
    const file = new SessionFile(dir, '11111111-2222-4333-8444-555555555555').turn('original');
    const source = () => new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path,
      hooks: { queuedInput: row => row.tracked === true ? [{ sequence: 0, sessionId: 'wb', runId: 'riffet-run', nativeId: 'queue-receipt',
        createdAt: row.timestamp as string, type: 'native_input_receipt', data: { commandId: 'riffet-command', content: { type: 'text', text: 'human input' } } }] : [] } });
    const journal = new Journal(new DatabaseSync(':memory:'));
    if (scenario === 'orphaned enqueues') {
      file.write(
        { type: 'queue-operation', operation: 'enqueue', content: notification('orphan-1') },
        { type: 'queue-operation', operation: 'enqueue', content: notification('orphan-2') },
      );
    }
    file.write({ type: 'queue-operation', operation: 'enqueue', content: 'human input', tracked: true });
    if (scenario === 'notification dequeue') {
      file.write(
        { type: 'queue-operation', operation: 'enqueue', content: notification('background') },
        { type: 'queue-operation', operation: 'dequeue', content: notification('background') },
      );
    } else {
      file.write({ type: 'queue-operation', operation: 'dequeue' });
    }
    await importAll(source(), journal);
    if (scenario === 'notification dequeue') {
      file.prompt('notification', notification('background'), { origin: { kind: 'task-notification' } })
        .write({ type: 'queue-operation', operation: 'dequeue' });
    }
    file.prompt('human', 'human input');
    const writer = await importAll(source(), journal);
    expect(writer.event(`claude:${file.id}:u-human:0`)).toMatchObject({ data: { commandId: 'riffet-command' } });
  });

  it('holds the journal write contract, in the order the live view maps the same files', async () => {
    const { fixture, settle } = scenario();
    await settle();
    const report = await runIngestContract(fixture, { sessionId: 'wb' });
    expect(report.served.map(item => item.scratch)).toEqual([true, false]);
    expect(Object.keys(report.lanes).sort()).toEqual(['main']);
  });

  it('ends what a CLI that is gone left open, after what it wrote, and keeps it ended across reads and restarts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-exit-'));
    dirs.push(dir);
    const file = new SessionFile(dir, '11111111-2222-4333-8444-555555555555');
    let exited: string | undefined;
    const source = () => new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path, exited: () => exited });
    file.turn('t1').prompt('t2')
      .call('bsh', 'Bash', { command: 'make', run_in_background: true }).result('bsh', 'Command running in background with ID: bsh9.', { backgroundTaskId: 'bsh9' })
      .call('long', 'Bash', { command: 'sleep 100' });
    const journal = new Journal(new DatabaseSync(':memory:'));
    await importAll(source(), journal);
    const ended = (turnId: string) => rowsOf(journal, 'wb').find(row => row.kind === 'meta.turn_ended' && row.turnId === turnId);
    const activity = () => activityOfEvent(journal.entity('wb', 'claude:bsh9')?.payload);
    expect(ended('p-t2')).toBeUndefined();
    expect(activity()?.status).toBe('running');

    // The CLI wrote one more row and was found gone: that row is read first, then the turn and the task end as of then (G6).
    file.result('long', 'interrupted');
    exited = '2026-10-21T00:00:00.000Z';
    await importAll(source(), journal);
    const end = ended('p-t2');
    expect(end?.payload).toMatchObject({ status: 'interrupted' });
    expect(end!.seq).toBeGreaterThan(rowsOf(journal, 'wb').find(row => row.nativeId.includes('r-long'))!.seq);
    expect(activity()).toMatchObject({ status: 'unknown', endedAt: exited });
    checkSession(journal, 'wb');

    // Read again from the committed cursor, by the same reader or a restarted one: nothing new (G7).
    const before = snapshot(journal, 'wb');
    await importAll(source(), journal);
    assertUnchanged(before, snapshot(journal, 'wb'), 'a read after the exit');

    // Resumed: its rows open a turn of their own, and the abandoned task is not brought back by the mapping's state.
    exited = undefined;
    file.turn('t3');
    const writer = await importAll(source(), journal);
    expect(ended('p-t3')?.payload).toMatchObject({ status: 'completed' });
    expect(rowsOf(journal, 'wb').filter(row => row.kind === 'meta.turn_ended' && row.turnId === 'p-t2')).toHaveLength(1);
    expect(activity()?.status).toBe('unknown');
    expect(writer.activities.live()).toEqual([]);

    // The control path's end of a turn the CLI took back without a row: only that prompt's turn.
    file.prompt('t4');
    expect(await source().endTurn(writer, 'cancelled', '2026-10-22T00:00:00.000Z', 'p-other')).toBeUndefined();
    expect(await source().endTurn(writer, 'cancelled', '2026-10-22T00:00:00.000Z', 'p-t4')).toBe('p-t4');
    expect(ended('p-t4')?.payload).toMatchObject({ status: 'cancelled' });
    checkSession(journal, 'wb');
  });

  it('runs a compaction from its PreCompact hook and completes the same one at the boundary 2.1.322 writes later', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-precompact-'));
    dirs.push(dir);
    const file = new SessionFile(dir, '11111111-2222-4333-8444-555555555555').turn('t1');
    const source = () => new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path });
    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = await importAll(source(), journal);
    const id = 'claude:compaction:hook-1';
    const compactions = () => rowsOf(journal, 'wb').map(row => activityOfEvent(row.payload)).filter(activity => activity?.kind === 'compaction');
    await source().compactionHooked(writer, id, 'manual', '2026-10-20T00:00:10.000Z');
    // Heard twice (a retried delivery): still one compaction.
    await source().compactionHooked(writer, 'claude:compaction:hook-2', 'manual', '2026-10-20T00:00:11.000Z');
    expect(compactions().map(activity => [activity!.id, activity!.status])).toEqual([[id, 'running']]);

    // A restarted reader picks the compaction up from the cursor; the boundary, summary and command follow.
    file.write({ type: 'system', subtype: 'compact_boundary', uuid: 'b', compactMetadata: { trigger: 'manual', preTokens: 900, postTokens: 100 } })
      .write({ type: 'user', uuid: 'sum', promptId: 'p-c', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: 'This session is being continued.' } })
      .write({ type: 'user', uuid: 'cmd', promptId: 'p-c', message: { role: 'user', content: '<command-name>/compact</command-name>\n <command-message>compact</command-message>\n <command-args></command-args>' } })
      .write({ type: 'user', uuid: 'out', promptId: 'p-c', message: { role: 'user', content: '<local-command-stdout>\u001b[2mCompacted (ctrl+o to see full summary)\u001b[22m\n\u001b[2mPreCompact [\'node\' \'hook-cli.mjs\'] completed successfully\u001b[22m</local-command-stdout>' } });
    // If the failure hook arrives before a read, the boundary already on disk takes precedence.
    await source().settleCompactions(writer, [id], 'failed', '2026-10-20T00:00:12.000Z');
    expect(new Set(compactions().map(activity => activity!.id))).toEqual(new Set([id]));
    expect(compactions().at(-1)).toMatchObject({ status: 'completed', startedAt: '2026-10-20T00:00:10.000Z', compaction: { trigger: 'manual', preTokens: 900, postTokens: 100 } });

    const later = 'claude:compaction:hook-after-boundary';
    file.write({ type: 'system', subtype: 'compact_boundary', uuid: 'before-hook-write', compactMetadata: { trigger: 'manual' } });
    expect(await source().compactionHooked(writer, later, 'manual', '2026-10-20T00:00:07.500Z')).toBe('ended');
    expect(writer.activities.get(later)).toBeUndefined();

    const failed = 'claude:compaction:hook-failed';
    const next = 'claude:compaction:hook-next';
    const endedAt = '2026-10-20T00:00:14.000Z';
    await source().compactionHooked(writer, failed, 'manual', '2026-10-20T00:00:13.000Z');
    await source().settleCompactions(writer, [failed], 'failed', endedAt);
    await source().compactionHooked(writer, next, 'manual', '2026-10-20T00:00:15.000Z');
    await source().settleCompactions(writer, [failed], 'stopped', '2026-10-20T00:00:16.000Z');
    const reopened = await importAll(source(), journal);
    expect(reopened.activities.get(failed)).toMatchObject({ status: 'failed', endedAt });
    expect(reopened.activities.live()).toEqual([expect.objectContaining({ id: next, status: 'running' })]);
    checkSession(journal, 'wb');
  });

  it('replays compaction controls at their original offset when a restarted import promotes the main lane', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-compaction-scratch-'));
    dirs.push(dir);
    const earlier = new SessionFile(dir, 'earlier').turn('old').request(5 * 1024 * 1024);
    const file = new SessionFile(dir, 'current').turn('recent');
    const source = () => new ClaudeTranscriptSource({
      sessionId: 'wb', nativeSessionId: () => file.id, previousNativeSessionIds: () => [earlier.id],
      locate: async id => id === earlier.id ? earlier.path : file.path,
    });
    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = JournalLaneWriter.open(journal, 'wb');
    const failed = 'claude:compaction:scratch-failed';
    const completed = 'claude:compaction:scratch-completed';
    const active = 'claude:compaction:scratch-active';
    const status = (id: string) => (writer.scratch ?? writer).activities.get(id)?.status;
    const preceding = Array.from({ length: RETAIN_ENDED / 2 - 1 }, (_, index) => `claude:compaction:scratch-earlier-${index}`);
    for (const id of preceding) {
      await source().compactionHooked(writer, id, 'manual', '2026-10-20T00:00:03.010Z');
      await source().settleCompactions(writer, [id], 'failed', '2026-10-20T00:00:03.020Z');
    }
    await source().compactionHooked(writer, failed, 'manual', '2026-10-20T00:00:03.100Z');
    expect(writer.scratch?.activities.get(failed)?.status).toBe('running');
    await source().settleCompactions(writer, [failed], 'failed', '2026-10-20T00:00:03.200Z');

    // When the queued controls reach their limit, a stalled import preserves every accepted
    // control. A fresh source can advance the main lane and make room on retry.
    const stalled = source();
    vi.spyOn(stalled, 'pull').mockResolvedValueOnce({ caughtUp: false });
    const startCompleted = (reader: ClaudeTranscriptSource) => reader.compactionHooked(writer, completed, 'manual', '2026-10-20T00:00:03.300Z');
    await expect(startCompleted(stalled)).rejects.toThrow('did not reach its queued compaction controls');
    expect(status(completed)).toBeUndefined();
    await startCompleted(source());
    file.write({ type: 'system', subtype: 'compact_boundary', uuid: 'before-promotion', compactMetadata: { trigger: 'manual' } });
    await source().drain(writer);
    expect(status(completed)).toBe('completed');
    await source().compactionHooked(writer, active, 'auto', '2026-10-20T00:00:04.100Z', 'p-next');
    expect(status(active)).toBeUndefined(); // Still waiting for the native prompt.
    expect(writer.activities.live()).toEqual([]); // The main lane has yet to read any of these bytes.

    file.prompt('next');
    const reopened = await importAll(source(), journal);
    expect(reopened.scratch).toBeUndefined();
    expect(preceding.map(id => reopened.activities.get(id)?.status)).toEqual(preceding.map(() => 'failed'));
    expect(reopened.activities.get(failed)?.status).toBe('failed');
    expect(reopened.activities.get(completed)?.status).toBe('completed');
    expect(reopened.activities.get(active)?.status).toBe('running');
    expect(journal.locate('wb', active)?.turnId).toBe('p-next');

    file.write({ type: 'system', subtype: 'compact_boundary', uuid: 'after-promotion', compactMetadata: { trigger: 'auto' } });
    await source().drain(reopened);
    const compactions = rowsOf(journal, 'wb').flatMap(row => activityOfEvent(row.payload) ?? []).filter(activity => activity.kind === 'compaction');
    expect(compactions.map(activity => [activity.id, activity.status])).toEqual([
      ...preceding.flatMap(id => [[id, 'running'], [id, 'failed']]),
      [failed, 'running'], [failed, 'failed'], [completed, 'running'], [completed, 'completed'], [active, 'running'], [active, 'completed'],
    ]);
    const before = snapshot(journal, 'wb');
    await importAll(source(), journal);
    assertUnchanged(before, snapshot(journal, 'wb'), 'compaction controls after promotion');
  });

  it('places an automatic compaction heard before its prompt row in that prompt\'s turn, after the prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-precompact-auto-'));
    dirs.push(dir);
    const file = new SessionFile(dir, '11111111-2222-4333-8444-555555555555').turn('t1');
    const source = () => new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path });
    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = await importAll(source(), journal);
    const id = 'claude:compaction:hook-auto';
    const rows = () => rowsOf(journal, 'wb');
    const compactionRows = () => rows().filter(row => activityOfEvent(row.payload)?.kind === 'compaction');
    // The CLI compacts on submit before the prompt's row is on disk.
    await source().compactionHooked(writer, id, 'auto', '2026-10-20T00:00:10.000Z', 'p-t2');
    expect(compactionRows()).toEqual([]);

    file.prompt('t2');
    await importAll(source(), journal);
    const prompt = rows().find(row => row.kind === 'user_message_chunk' && row.turnId === 'p-t2')!;
    expect(compactionRows().map(row => [activityOfEvent(row.payload)!.id, activityOfEvent(row.payload)!.status, row.turnId, row.seq > prompt.seq]))
      .toEqual([[id, 'running', 'p-t2', true]]);

    file.write({ type: 'system', subtype: 'compact_boundary', uuid: 'b', compactMetadata: { trigger: 'auto', preTokens: 900, postTokens: 100 } }).answer('t2').duration('t2');
    await importAll(source(), journal);
    expect(new Set(compactionRows().map(row => activityOfEvent(row.payload)!.id))).toEqual(new Set([id]));
    expect(activityOfEvent(compactionRows().at(-1)!.payload)).toMatchObject({ status: 'completed', compaction: { trigger: 'auto' } });
    checkSession(journal, 'wb');
  });

  it('claims a /new in the next native transcript and closes terminal /clear independently', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-clear-'));
    dirs.push(dir);
    const first = new SessionFile(dir, '11111111-2222-4333-8444-555555555555').turn('old');
    const next = new SessionFile(dir, '22222222-2222-4333-8444-555555555555');
    const literal = new SessionFile(dir, '33333333-2222-4333-8444-555555555555');
    const last = new SessionFile(dir, '44444444-2222-4333-8444-555555555555');
    const content = '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>';
    next.prompt('new', content, { promptId: undefined, origin: undefined });
    literal.prompt('literal-new', content, { promptId: undefined, origin: undefined });
    last.prompt('terminal', content, { promptId: undefined, origin: undefined });
    const dispatchAt = Date.UTC(2026, 9, 20);
    const run: Run = {
      id: 'run-new-topic', commandId: 'new-topic', sessionId: 'wb', createdAt: '', updatedAt: '', state: 'completed', prompt: '/new',
      native: {
        backendId: 'claude', nativeSessionId: first.id, input: { text: '/new', attachmentIds: [], context: [] }, config: { mode: 'agent' },
        fingerprint: 'new-topic', attempt: 1, configRevision: 1, renderedText: '/clear', slashCommand: true,
        delivery: 'input_sent', timings: { dispatchAt, inputSentAt: dispatchAt + 2000 },
      },
    };
    const literalRun: Run = {
      id: 'run-literal-new', commandId: 'literal-new', sessionId: 'wb', createdAt: '', updatedAt: '', state: 'completed', prompt: '/new',
      native: {
        backendId: 'claude', nativeSessionId: next.id, input: { text: '/new', attachmentIds: [], context: [] }, config: { mode: 'agent' },
        fingerprint: 'literal-new', attempt: 1, configRevision: 1, renderedText: '/new', slashCommand: true,
        delivery: 'input_sent', timings: { dispatchAt, inputSentAt: dispatchAt + 2000 },
      },
    };
    const journal = new Journal(new DatabaseSync(':memory:'));
    const source = () => new ClaudeTranscriptSource({
      sessionId: 'wb', nativeSessionId: () => last.id, previousNativeSessionIds: () => [first.id, next.id, literal.id],
      locate: async id => [first, next, literal, last].find(file => file.id === id)?.path,
      hooks: { inputRuns: () => [run, literalRun], promptText: () => '/new' },
    });
    const writer = await importAll(source(), journal);
    const clears = rowsOf(journal, 'wb').filter(row => row.kind === 'user_message_chunk'
      && ((row.payload as NativeWorkbenchEvent).data.content as { text?: string })?.text === '/clear');
    expect(clears.map(({ payload }) => (payload as NativeWorkbenchEvent).data.commandId)).toEqual(['new-topic', 'literal-new', undefined]);
    for (const row of clears) expect(writer.turnEndStatus(row.turnId!)).toBe('completed');
    checkSession(journal, 'wb');
    const before = snapshot(journal, 'wb');
    await importAll(source(), journal);
    assertUnchanged(before, snapshot(journal, 'wb'), 're-read closed clear turns');
  });

  it('reads a `!` command as its own turn, ended by its output or by the answer to it, and claims the run it was sent by', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-shell-'));
    dirs.push(dir);
    const file = new SessionFile(dir, '11111111-2222-4333-8444-555555555555').turn('t1');
    // The send whose receipt never came (no prompt hook fires for a `!` command): only its row can confirm it.
    const run = { id: 'run-sent', commandId: 'riffet-command', sessionId: 'wb', state: 'interrupted', native: {
      backendId: 'claude', nativeSessionId: file.id, input: { text: '! kill 1', attachmentIds: [], context: [] }, renderedText: '! kill 1',
      delivery: 'uncertain', timings: { dispatchAt: Date.UTC(2026, 9, 20) },
    } } as unknown as Run;
    const receipts: NativeWorkbenchEvent[] = [];
    const source = new ClaudeTranscriptSource({
      sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path,
      hooks: { inputRuns: () => [run], inputReceipt: event => receipts.push(event) },
    });
    const user = (uuid: string, promptId: string, content: string, fields: Record<string, unknown> = {}) => ({ type: 'user', uuid, promptId, message: { role: 'user', content }, ...fields });
    // Typed into the terminal and not answered (before 2.1.322, or `respondToBashCommands` off): the CLI writes its caveat first.
    file.write(
      user('caveat', 'p-typed', '<local-command-caveat>Caveat: run directly in Claude Code</local-command-caveat>', { isMeta: true }),
      user('u-typed', 'p-typed', '<bash-input>ls</bash-input>'),
      user('o-typed', 'p-typed', '<bash-stdout>a</bash-stdout><bash-stderr></bash-stderr>'),
    );
    // Sent from here and answered: the output row is marked as the turn's input.
    run.native!.nativeInputBoundary = JSON.stringify({ type: 'claude-transcript', nativeSessionId: file.id, offset: statSync(file.path).size });
    file.write(
      user('u-sent', 'p-sent', '<bash-input> kill 1</bash-input>'),
      user('o-sent', 'p-sent', '<bash-stdout></bash-stdout><bash-stderr>no such process</bash-stderr>', { turnOrigin: 'human' }),
    ).answer('sent').duration('sent');
    const journal = new Journal(new DatabaseSync(':memory:'));
    await importAll(source, journal);
    const rows = rowsOf(journal, 'wb');
    const ended = (turnId: string) => rows.filter(row => row.kind === 'meta.turn_ended' && row.turnId === turnId).map(row => (row.payload as { status?: string }).status);
    expect(ended('p-typed')).toEqual(['completed']);
    expect(ended('p-sent')).toEqual(['completed']);
    expect(rows.filter(row => row.kind === 'user_message_chunk' && row.turnId !== 'p-t1').map(row => {
      const { content, commandId } = (row.payload as NativeWorkbenchEvent).data as { content: { text: string }; commandId?: string };
      return [row.turnId, content.text, commandId];
    })).toEqual([['p-typed', '!ls', undefined], ['p-sent', '! kill 1', 'riffet-command']]);
    expect(receipts).toMatchObject([{ type: 'native_input_receipt', runId: run.id, nativeTurnId: 'p-sent', data: { commandId: run.commandId } }]);
    const shells = rows.filter(row => activityOfEvent(row.payload)?.kind === 'local_command');
    expect(new Set(shells.map(row => row.turnId))).toEqual(new Set(['p-typed', 'p-sent']));
    const answer = rows.find(row => row.kind === 'agent_message_chunk' && row.nativeId.includes(':a-sent:'))!;
    expect(answer.turnId).toBe('p-sent');
    checkSession(journal, 'wb');
  });

  it('keeps the old fence and queue state when the prompt arrives after a task report', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-report-'));
    dirs.push(dir);
    const file = new SessionFile(dir, '11111111-2222-4333-8444-555555555555').turn('t1');
    const run = { id: 'run-sent', commandId: 'riffet-command', sessionId: 'wb', state: 'interrupted', native: {
      backendId: 'claude', nativeSessionId: file.id, input: { text: 'resume all tasks', attachmentIds: [], context: [] }, renderedText: 'resume all tasks',
      delivery: 'uncertain', timings: { dispatchAt: Date.UTC(2026, 9, 20) },
    } } as unknown as Run;
    const receipts: NativeWorkbenchEvent[] = [];
    const source = new ClaudeTranscriptSource({
      sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path,
      hooks: { inputRuns: () => [run], inputReceipt: event => receipts.push(event) },
    });
    run.native!.nativeInputBoundary = JSON.stringify({ type: 'claude-transcript', nativeSessionId: file.id, offset: statSync(file.path).size });
    // A resumed CLI reports a shell the previous process left behind, then takes the message just sent.
    const report = '<task-notification>\n<task-id>bsh1</task-id>\n<status>stopped</status>\n</task-notification>';
    file.request(5 * 1024 * 1024).write(
      { type: 'queue-operation', operation: 'enqueue', content: report },
      { type: 'queue-operation', operation: 'dequeue' },
      { type: 'user', uuid: 'u-report', promptId: 'p-report', origin: { kind: 'task-notification' }, queueTranscriptOnly: true, message: { role: 'user', content: report } },
      { type: 'queue-operation', operation: 'enqueue', content: 'resume all tasks' },
      { type: 'queue-operation', operation: 'dequeue', content: 'resume all tasks' },
    );
    const database = new DatabaseSync(':memory:');
    const journal = new Journal(database);
    try {
      await importAll(source, journal);
      expect(receipts).toEqual([]);
      file.write({ type: 'user', uuid: 'u-sent', promptId: 'p-sent', origin: { kind: 'human' }, message: { role: 'user', content: 'resume all tasks' } })
        .answer('sent').duration('sent');
      await importAll(source, journal);
    } finally { database.close(); }
    expect(receipts).toMatchObject([{ type: 'native_input_receipt', runId: run.id, nativeTurnId: 'p-sent', data: { commandId: run.commandId } }]);
  });

  it('settles a finished background subagent and an ended task from the files beside the transcript, once, across restarts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-settle-'));
    // Only a file under the CLI's own temporary directory is read as a task's output.
    const tasks = join(mkdtempSync('/tmp/claude-'), 'proj', 'tasks');
    dirs.push(dir, dirname(dirname(tasks)));
    mkdirSync(tasks, { recursive: true });
    const output = join(tasks, 'bsh1.output');
    const file = new SessionFile(dir, '11111111-2222-4333-8444-555555555555');
    const blobs: string[] = [];
    const source = () => new ClaudeTranscriptSource({
      sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path,
      hooks: { putBlob: text => { blobs.push(text); return `blob-${blobs.length}`; } },
    });
    const root = join(dir, file.id, 'subagents');
    mkdirSync(root, { recursive: true });
    const meta = (fields: Record<string, unknown>) => writeFileSync(join(root, 'agent-bg1.meta.json'), JSON.stringify({ toolUseId: 'agent1', agentType: 'Explore', description: 'Dig', requestShape: 'background', model: 'sonnet', ...fields }));
    meta({});
    writeFileSync(join(root, 'agent-bg1.jsonl'), `${JSON.stringify({ type: 'user', uuid: 'bg1-u', isSidechain: true, agentId: 'bg1', timestamp: '2026-10-20T00:00:01.000Z', message: { role: 'user', content: 'Dig' } })}\n`);
    file.prompt('t1')
      .call('agent1', 'Agent', { description: 'Dig', prompt: 'Dig', subagent_type: 'Explore', run_in_background: true })
      .result('agent1', 'Async agent launched', { isAsync: true, status: 'async_launched', agentId: 'bg1', description: 'Dig' })
      .call('bsh', 'Bash', { command: 'make', description: 'build', run_in_background: true })
      .result('bsh', `Command running in background with ID: bsh1. Output is being written to: ${output}`, { backgroundTaskId: 'bsh1' })
      .answer('t1').duration('t1');
    // More ended activities than a cursor remembers: the task that ends after them is still the one written.
    for (let index = 0; index < 18; index += 1) {
      file.write({ type: 'user', uuid: `cmd${index}`, promptId: `p-cmd${index}`, message: { role: 'user', content: '<command-name>/cost</command-name>\n <command-message>cost</command-message>\n <command-args></command-args>' } })
        .write({ type: 'user', uuid: `out${index}`, promptId: `p-cmd${index}`, message: { role: 'user', content: `<local-command-stdout>Total cost: $${index}</local-command-stdout>` } });
    }
    const journal = new Journal(new DatabaseSync(':memory:'));
    const live = source();
    await importAll(live, journal);
    const state = (id: string) => activityOfEvent(journal.entity('wb', id)?.payload);
    expect(state('claude:bg1')?.status).toBe('running');
    expect(journal.entity('wb', 'meta:subagent:agent1')?.payload).toMatchObject({ agentId: 'bg1', title: 'Dig', subagentType: 'Explore', model: 'sonnet' });
    const childKey = laneKey('wb', 'sub:agent1');
    const childBefore = journal.head(childKey);
    meta({ description: 'Dig deeper' });
    await importAll(live, journal);
    expect(journal.entity('wb', 'meta:subagent:agent1')?.payload).toMatchObject({ title: 'Dig deeper', subagentType: 'Explore', model: 'sonnet' });
    expect(journal.head(childKey)).toEqual(childBefore);

    // While the service is down the agent finishes and the command reports; a restarted reader settles both.
    writeFileSync(output, 'compiling\nall 12 targets built\n');
    meta({ finished: true });
    file.write({ type: 'user', uuid: 'n-bsh1', promptId: 'p-n', origin: { kind: 'task-notification' }, message: { role: 'user', content: notice(`<task-id>bsh1</task-id>\n<tool-use-id>bsh</tool-use-id>\n<output-file>${output}</output-file>\n<status>completed</status>\n<summary>Background command "build" completed (exit code 0)</summary>`) } })
      .answer('n').duration('n');
    await importAll(source(), journal);
    expect(state('claude:bg1')).toMatchObject({ status: 'completed', endedAt: expect.any(String) });
    expect(state('claude:bsh1')).toMatchObject({ status: 'completed', detail: 'compiling\nall 12 targets built', blobRef: 'blob-1' });
    checkSession(journal, 'wb');

    // The tail is read once: a later change of the file, a restart and a read again write nothing.
    writeFileSync(output, 'rewritten\n');
    const before = snapshot(journal, 'wb');
    const writer = await importAll(source(), journal);
    assertUnchanged(before, snapshot(journal, 'wb'), 'a restart after the settle');
    expect(blobs).toHaveLength(1);
    expect(writer.activities.live()).toEqual([]);
  });

  // Protocol/recovery guarantee: a reused task id needs a proven new launch, while old reports
  // and a restored cursor cannot revive a finished execution or terminate its replacement.
  it('keeps a relaunched background agent separate from replayed terminal states', () => {
    const stamp = (second: number) => new Date(Date.UTC(2026, 9, 20, 0, 0, second)).toISOString();
    let mapper = new ClaudeActivities('wb');
    const launch = (call: string, at: number, run: string) => mapper.launched(
      { name: 'Agent', input: { description: 'Review' } }, call,
      { isAsync: true, status: 'async_launched', agentId: 'a1' }, '', stamp(at), run,
    );
    const report = (call: string, at: number) => mapper.notified(
      { taskId: 'a1', toolUseId: call, status: 'failed', sourceStatus: 'failed', title: 'Review' }, stamp(at), 'notice',
    );
    const old = [...launch('call-1', 1, 'run-1'), ...report('call-1', 2)];
    mapper = ClaudeActivities.restore('wb', {}, JSON.parse(JSON.stringify(mapper.state())));
    expect(launch('call-1', 3, 'run-1')).toEqual([]);
    const [restarted] = launch('call-2', 4, 'run-2');
    expect(restarted?.runId).toBe('run-2');
    const current = mapper.get('claude:a1')!;
    expect(current).toMatchObject({ status: 'running', toolCallId: 'call-2', startedAt: stamp(4) });
    expect(current.endedAt).toBeUndefined();
    expect(current.durationMs).toBeUndefined();
    expect(report('call-1', 5)).toEqual([]);
    expect(launch('call-1', 1, 'run-1')).toEqual([]);

    // Both the writer's ledger and the event projection can receive an older terminal state again.
    const events = [...old, restarted!, old.at(-1)!].map((event, index) => ({ ...event, sequence: index + 1 }));
    const ledger = new ActivityLedger(() => undefined);
    for (const event of events) ledger.apply(activityOfEvent(event)!);
    expect(ledger.get('claude:a1')).toEqual(current);
    expect(activityOfEvent(projectEvents(events)[0])).toEqual(current);
    expect(report('call-2', 6)).toHaveLength(1);
    expect(mapper.get('claude:a1')?.status).toBe('failed');
  });

  it('ends each turn as Claude recorded it, and starts over when the file is replaced under the same name', async () => {
    const { fixture, file, source } = scenario();
    await fixture.append();
    await fixture.terminalTurn();
    // A turn whose API call failed for good: the CLI writes the error as an assistant row of its own, then the duration.
    const failure = 'Please run /login · API Error: 403 model not allowed';
    file().prompt('failed').write({
      type: 'assistant', uuid: 'e-failed', isApiErrorMessage: true, error: 'authentication_failed', apiErrorStatus: 403,
      message: { id: 'm-e-failed', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: failure }], stop_reason: 'stop_sequence' },
    }).duration('failed');
    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = await importAll(source(), journal);
    checkSession(journal, 'wb');
    const ends = Object.fromEntries(rowsOf(journal, 'wb').filter(row => row.kind === 'meta.turn_ended').map(row => [row.turnId, (row.payload as { status: string }).status]));
    expect(ends).toMatchObject({ 'p-t1': 'completed', 'p-compact': 'completed', 'p-compact-late': 'completed', 'p-cost': 'completed', 'p-typed': 'cancelled', 'p-failed': 'failed' });
    expect(ends['p-old']).toBe('interrupted');
    const failed = rowsOf(journal, 'wb').filter(row => row.turnId === 'p-failed');
    expect(failed.find(row => row.kind === 'meta.turn_ended')?.payload).toMatchObject({ error: failure });
    expect(failed.filter(row => JSON.stringify(row.payload).includes(failure))).toHaveLength(1);
    expect(Object.keys(visibleLanes(journal, 'wb')).sort()).toEqual(['main', 'sub:tool-a1']);

    const generation = writer.generation;
    writeFileSync(file().path, '');
    file().turn('rewritten');
    await importAll(source(), journal);
    expect(writer.generation).not.toBe(generation);
    const fresh = new Journal(new DatabaseSync(':memory:'));
    await importAll(source(), fresh);
    expect(visibleLanes(journal, 'wb')).toEqual(visibleLanes(fresh, 'wb'));
  });

  it('ignores non-error synthetic placeholder rows written on resume after an interrupted turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-synthetic-'));
    dirs.push(dir);
    const file = new SessionFile(dir, '11111111-2222-4333-8444-555555555555').prompt('interrupted');
    const source = () => new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path });
    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = await importAll(source(), journal);
    // Simulate a manual stop that closed the turn without a transcript interruption marker,
    // followed by Claude Code writing its synthetic placeholder on resume before the next prompt.
    await source().endTurn(writer, 'cancelled', '2026-11-22T10:14:32.000Z', 'p-interrupted');
    file.write({
      type: 'assistant', uuid: 'synthetic-placeholder', isApiErrorMessage: false,
      message: {
        id: 'm-synthetic', role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', stop_sequence: '',
        usage: { input_tokens: 0, output_tokens: 0 },
        content: [{ type: 'text', text: 'No response requested.' }],
      },
    });
    file.turn('next');
    await importAll(source(), journal);

    const mainRows = rowsOf(journal, 'wb');
    expect(mainRows.filter(row => JSON.stringify(row.payload).includes('No response requested.'))).toEqual([]);
    expect(mainRows.filter(row => row.kind === 'meta.turn_started').map(row => row.turnId)).toEqual(['p-interrupted', 'p-next']);
  });

  it('closes an open subagent lane from owner terminal activity without closing a re-woken round', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-sub-close-'));
    dirs.push(dir);
    const file = new SessionFile(dir, '11111111-2222-4333-8444-555555555555');
    const source = new ClaudeTranscriptSource({ sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path });
    const root = join(dir, file.id, 'subagents');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'agent-bg2.meta.json'), JSON.stringify({
      toolUseId: 'agent2', agentType: 'Explore', description: 'Check', requestShape: 'background', model: 'sonnet',
    }));
    const childFile = join(root, 'agent-bg2.jsonl');
    writeFileSync(childFile, `${JSON.stringify({
      type: 'user', uuid: 'bg2-u1', isSidechain: true, agentId: 'bg2',
      timestamp: '2026-10-20T00:00:01.000Z', message: { role: 'user', content: 'Check' },
    })}\n`);
    file.prompt('t1')
      .call('agent2', 'Agent', { description: 'Check', prompt: 'Check', subagent_type: 'Explore', run_in_background: true })
      .result('agent2', 'Async agent launched', { isAsync: true, status: 'async_launched', agentId: 'bg2', description: 'Check' })
      .answer('t1').duration('t1');

    const journal = new Journal(new DatabaseSync(':memory:'));
    await importAll(source, journal);
    const childKey = laneKey('wb', 'sub:agent2');
    const childEnds = () => rowsOf(journal, childKey).filter(row => row.kind === 'meta.turn_ended');
    expect(childEnds()).toEqual([]);

    // Owner receives terminal notification while the subagent file and `.meta.json` do not change.
    file.write({
      type: 'user', uuid: 'n-bg2', promptId: 'p-n2', origin: { kind: 'task-notification' },
      timestamp: '2026-10-20T00:00:10.000Z',
      message: { role: 'user', content: notice('<task-id>bg2</task-id>\n<tool-use-id>agent2</tool-use-id>\n<status>failed</status>\n<summary>Agent "Check" failed</summary>') },
    }).answer('n2').duration('n2');
    await importAll(source, journal);
    expect(childEnds().map(row => row.payload)).toEqual([
      expect.objectContaining({ turnId: 'claude-turn:bg2-u1', status: 'failed' }),
    ]);

    // A second execution wakes the same subagent (new round opens AFTER owner's prior endedAt).
    // Even before the owner ingests the SendMessage resume, the new open round must NOT be falsely closed.
    writeFileSync(childFile, `${JSON.stringify({
      type: 'user', uuid: 'bg2-u1', isSidechain: true, agentId: 'bg2',
      timestamp: '2026-10-20T00:00:01.000Z', message: { role: 'user', content: 'Check' },
    })}\n${JSON.stringify({
      type: 'user', uuid: 'bg2-u2', isSidechain: true, agentId: 'bg2',
      timestamp: '2026-10-20T00:00:20.000Z', message: { role: 'user', content: 'Check again' },
    })}\n`);
    await importAll(source, journal);
    expect(childEnds().map(row => (row.payload as { turnId: string }).turnId)).toEqual(['claude-turn:bg2-u1']);
    expect(journal.head(childKey)).toBeDefined();
  });

  it('ingests system:local_command /context rows as structured activities, closes turns, and attributes repeated sends by fence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-context-cmd-'));
    dirs.push(dir);
    const file = new SessionFile(dir, '11111111-2222-4333-8444-555555555555').turn('t1');
    const blobs = new Map<string, string>();
    const makeRun = (id: string, commandId: string, offset: number, dispatchAt: number) => ({
      id, commandId, sessionId: 'wb', state: 'completed',
      native: {
        backendId: 'claude', nativeSessionId: file.id,
        input: { text: '/context', attachmentIds: [], context: [] }, renderedText: '/context',
        slashCommand: true, delivery: 'input_sent',
        nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: file.id, offset }),
        timings: { dispatchAt, inputSentAt: dispatchAt + 5 },
      },
    }) as unknown as Run;
    const runs: Run[] = [];
    const source = new ClaudeTranscriptSource({
      sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path,
      hooks: {
        inputRuns: () => runs,
        putBlob: text => { const ref = `blob-${blobs.size + 1}`; blobs.set(ref, text); return ref; },
      },
    });
    const stdout = [
      ' \u001b[1mContext Usage\u001b[22m',
      '\u001b[38;5;244m⛀ ⛁\u001b[39m   gemini-4-neon',
      '⛁ ⛶   222.8k/922k tokens (24%)',
      '⛶ ⛶   Estimated usage by category',
      '⛶ ⛶   ⛁ System prompt: 1.7k tokens (0.2%)',
      '⛶ ⛶   ⛁ Messages: 195.1k tokens (21.2%)',
      '⛶ ⛶   ⛶ Free space: 666.2k (72.3%)',
      '⛶ ⛝   ⛝ Autocompact buffer: 33k tokens (3.6%)',
      '',
      'Auto-compact window: 922k tokens (default for an unrecognized model)',
      '',
      'MCP tools · /mcp',
      '└ mcp__riffet__agent_call: 284 tokens',
    ].join('\n');
    const writeContextSequence = (suffix: string, ts: string) => {
      file.write(
        {
          type: 'system', subtype: 'local_command', uuid: `cmd-${suffix}`, isMeta: false, timestamp: ts,
          content: '<command-name>/context</command-name>\n<command-message>context</command-message>\n<command-args></command-args>',
        },
        {
          type: 'system', subtype: 'local_command', uuid: `out-${suffix}`, parentUuid: `cmd-${suffix}`, isMeta: false, timestamp: ts,
          commandRun: { command: 'context', args: '' },
          content: `<local-command-stdout>${stdout}</local-command-stdout>`,
        },
        {
          type: 'user', uuid: `meta-${suffix}`, parentUuid: `out-${suffix}`, isMeta: true, timestamp: ts,
          message: { role: 'user', content: '## Context Usage\n\n**Model:** gemini-4-neon\n**Tokens:** 222.8k / 922k (24%)' },
        },
      );
    };

    const baseTime = Date.UTC(2026, 11, 15, 9, 18, 30);
    // First /context sent from Riffet
    runs.push(makeRun('run-ctx-1', 'cmd-ctx-1', statSync(file.path).size, baseTime));
    writeContextSequence('1', new Date(baseTime + 100).toISOString());
    // Second /context sent from Riffet immediately after
    runs.push(makeRun('run-ctx-2', 'cmd-ctx-2', statSync(file.path).size, baseTime + 500));
    writeContextSequence('2', new Date(baseTime + 600).toISOString());
    // Third /context typed directly in terminal (no Run)
    writeContextSequence('3', new Date(baseTime + 1000).toISOString());

    const journal = new Journal(new DatabaseSync(':memory:'));
    const writer = await importAll(source, journal);
    checkSession(journal, 'wb');

    const rows = rowsOf(journal, 'wb');
    const contextUsers = rows
      .filter(row => row.kind === 'user_message_chunk' && row.turnId !== 'p-t1')
      .map(row => {
        const data = (row.payload as NativeWorkbenchEvent).data as { content: { text: string }; commandId?: string };
        return [row.turnId, data.content.text, data.commandId];
      });
    expect(contextUsers).toEqual([
      ['claude-turn:cmd-1', '/context', 'cmd-ctx-1'],
      ['claude-turn:cmd-2', '/context', 'cmd-ctx-2'],
      ['claude-turn:cmd-3', '/context', undefined],
    ]);

    const ends = Object.fromEntries(
      rows.filter(row => row.kind === 'meta.turn_ended').map(row => [row.turnId, (row.payload as { status: string }).status]),
    );
    expect(ends).toMatchObject({
      'claude-turn:cmd-1': 'completed',
      'claude-turn:cmd-2': 'completed',
      'claude-turn:cmd-3': 'completed',
    });

    const contextActivities = rows
      .map(row => activityOfEvent(row.payload))
      .filter((activity): activity is NonNullable<typeof activity> => activity?.kind === 'local_command');
    expect(contextActivities).toHaveLength(3);
    for (const activity of contextActivities) {
      expect(activity.status).toBe('completed');
      expect(activity.blobRef).toBeDefined();
      expect(activity.command?.name).toBe('context');
      expect(activity.command?.result).toMatchObject({
        kind: 'context',
        context: {
          model: 'gemini-4-neon',
          used: 222_800,
          size: 922_000,
          percent: 24,
          estimated: true,
          autoCompact: { tokens: 922_000, note: 'default for an unrecognized model' },
        },
      });
      expect(activity.command?.result?.context?.categories).toHaveLength(4);
      expect(activity.command?.result?.context?.sections?.[0]?.items).toEqual([
        { name: 'mcp__riffet__agent_call', tokens: 284 },
      ]);
    }

    // Committed cursor strips command.result from ended local_command items while keeping the journal intact.
    const cursor = writer.cursor;
    expect(cursor).toBeTruthy();
    expect(cursor).not.toContain('"categories"');
  });

  it('isolates 0-byte slash-command fences from message and distinct slash-command fences at the same byte offset', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-claude-fence-iso-'));
    dirs.push(dir);
    const file = new SessionFile(dir, '11111111-2222-4333-8444-555555555555').turn('t1');
    const sharedOffset = statSync(file.path).size;
    const baseTime = Date.UTC(2026, 11, 15, 10, 18, 0);

    // 1. `/usage` ran at `sharedOffset` (writing 0 bytes while the Settings panel stayed open),
    //    followed by a normal conversation message dispatched at the exact same `sharedOffset`,
    //    AND a `/context` slash command also dispatched at `sharedOffset`.
    const usageRun = {
      id: 'run-usage', commandId: 'cmd-usage', sessionId: 'wb', state: 'completed',
      native: {
        backendId: 'claude', nativeSessionId: file.id,
        input: { text: '/usage', attachmentIds: [], context: [] }, renderedText: '/usage',
        slashCommand: true, delivery: 'input_sent',
        nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: file.id, offset: sharedOffset }),
        timings: { dispatchAt: baseTime, inputSentAt: baseTime + 20 },
      },
    } as unknown as Run;
    const contextRun = {
      id: 'run-ctx', commandId: 'cmd-ctx', sessionId: 'wb', state: 'completed',
      native: {
        backendId: 'claude', nativeSessionId: file.id,
        input: { text: '/context', attachmentIds: [], context: [] }, renderedText: '/context',
        slashCommand: true, delivery: 'input_sent',
        nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: file.id, offset: sharedOffset }),
        timings: { dispatchAt: baseTime + 100, inputSentAt: baseTime + 110 },
      },
    } as unknown as Run;
    const messageRun = {
      id: 'run-msg', commandId: 'cmd-msg', sessionId: 'wb', state: 'interrupted',
      native: {
        backendId: 'claude', nativeSessionId: file.id,
        input: { text: 'follow up after usage', attachmentIds: [], context: [] }, renderedText: 'follow up after usage',
        slashCommand: false, delivery: 'uncertain',
        nativeInputBoundary: JSON.stringify({ type: 'claude-transcript', nativeSessionId: file.id, offset: sharedOffset }),
        timings: { dispatchAt: baseTime + 200, inputSentAt: baseTime + 220 },
      },
    } as unknown as Run;

    const receipts: NativeWorkbenchEvent[] = [];
    const source = new ClaudeTranscriptSource({
      sessionId: 'wb', nativeSessionId: () => file.id, locate: async () => file.path,
      hooks: { inputRuns: () => [usageRun, contextRun, messageRun], inputReceipt: event => receipts.push(event) },
    });

    file.write(
      {
        type: 'system', subtype: 'local_command', uuid: 'u-usage', isMeta: false, timestamp: new Date(baseTime + 50).toISOString(),
        content: '<command-name>/usage</command-name>\n<command-args></command-args>',
      },
      {
        type: 'system', subtype: 'local_command', uuid: 'o-usage', parentUuid: 'u-usage', isMeta: false, timestamp: new Date(baseTime + 50).toISOString(),
        content: '<local-command-stdout>Settings dialog dismissed</local-command-stdout>',
      },
      {
        type: 'system', subtype: 'local_command', uuid: 'u-ctx', isMeta: false, timestamp: new Date(baseTime + 150).toISOString(),
        content: '<command-name>/context</command-name>\n<command-args></command-args>',
      },
      {
        type: 'user', uuid: 'u-msg', promptId: 'p-msg', origin: { kind: 'human' }, timestamp: new Date(baseTime + 250).toISOString(),
        message: { role: 'user', content: 'follow up after usage' },
      },
    ).answer('msg').duration('msg');

    const journal = new Journal(new DatabaseSync(':memory:'));
    await importAll(source, journal);
    checkSession(journal, 'wb');

    // Normal message gets its authoritative receipt despite sharing byte offset with `/usage` and `/context`.
    expect(receipts).toMatchObject([{
      type: 'native_input_receipt',
      runId: 'run-msg',
      data: { commandId: 'cmd-msg' },
    }]);

    // Both distinct slash commands pair cleanly with their own commandId at the same byte offset.
    const users = rowsOf(journal, 'wb')
      .filter(row => row.kind === 'user_message_chunk' && row.turnId !== 'p-t1')
      .map(row => {
        const data = (row.payload as NativeWorkbenchEvent).data as { content: { text: string }; commandId?: string };
        return [data.content.text, data.commandId];
      });
    expect(users).toEqual([
      ['/usage', 'cmd-usage'],
      ['/context', 'cmd-ctx'],
      ['follow up after usage', 'cmd-msg'],
    ]);
  });
});
