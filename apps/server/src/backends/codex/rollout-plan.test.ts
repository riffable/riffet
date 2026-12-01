import { describe, expect, it } from 'vitest';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureTranscriptFile } from '../shared/transcript-file.js';
import { compactionProjection, lastRolloutCompaction, readLatestRolloutValue } from './rollout-records.js';
import { occupancyProjection, parseRolloutContext } from './rollout-usage.js';
import { normalizePlanEntries, parseRolloutPlan, readRolloutPlan } from './rollout-plan.js';

const row = (type: string, timestamp: string, payload: Record<string, unknown>, ordinal?: number) => JSON.stringify({
  type, timestamp, ...(ordinal === undefined ? {} : { ordinal }), payload,
});

describe('Codex rollout plans', () => {
  it('recovers the latest successful update_plan call with its turn and source position', () => {
    const content = [
      row('event_msg', '2026-10-10T10:00:00.000Z', { type: 'task_started', turn_id: 'turn-1' }),
      row('response_item', '2026-10-10T10:01:00.000Z', {
        type: 'function_call', name: 'update_plan', call_id: 'plan-1',
        arguments: JSON.stringify({ plan: [{ step: 'Old snapshot', status: 'in_progress' }] }),
      }, 4),
      row('response_item', '2026-10-10T10:01:01.000Z', { type: 'function_call_output', call_id: 'plan-1', output: 'Plan updated' }),
      row('response_item', '2026-10-10T10:02:00.000Z', {
        type: 'function_call', name: 'update_plan', call_id: 'plan-2',
        arguments: JSON.stringify({ plan: [
          { step: 'Finished task', status: 'completed' },
          { step: 'Current task', status: 'in_progress' },
          { step: 'Later task', status: 'pending' },
        ] }),
      }, 7),
      row('response_item', '2026-10-10T10:02:01.000Z', { type: 'function_call_output', call_id: 'plan-2', output: 'Plan updated' }),
      row('response_item', '2026-10-10T10:03:00.000Z', {
        type: 'function_call', name: 'update_plan', call_id: 'plan-3',
        arguments: JSON.stringify({ plan: [{ step: 'Rejected task', status: 'completed' }] }),
      }, 10),
      row('response_item', '2026-10-10T10:03:01.000Z', { type: 'function_call_output', call_id: 'plan-3', output: 'Error: invalid plan' }),
      row('response_item', '2026-10-10T10:04:00.000Z', {
        type: 'function_call', name: 'update_plan', call_id: 'plan-unpaired',
        arguments: JSON.stringify({ plan: [{ step: 'Unpaired task', status: 'completed' }] }),
      }, 13),
      row('event_msg', '2026-10-10T10:05:00.000Z', { type: 'task_complete', turn_id: 'turn-1' }),
    ].join('\n');

    expect(parseRolloutPlan(content)).toEqual({
      entries: [
        { content: 'Finished task', status: 'completed' },
        { content: 'Current task', status: 'in_progress' },
        { content: 'Later task', status: 'pending' },
      ],
      timestamp: '2026-10-10T10:02:00.000Z',
      ordinal: 7,
      callId: 'plan-2',
      turnId: 'turn-1',
    });
  });

  it('recovers plans, summary and earlier occupancy through a 65 MiB replacement history', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'riffet-rollout-plan-'));
    try {
      const path = join(dir, 'rollout.jsonl');
      const at = '2026-10-10T10:01:00.000Z';
      const call = row('response_item', at, { type: 'function_call', name: 'update_plan', call_id: 'plan', arguments: { plan: [{ step: 'Save plan', status: 'completed' }] } });
      const output = row('response_item', at, { type: 'function_call_output', call_id: 'plan', output: 'Plan updated' });
      const occupancy = row('event_msg', at, { type: 'token_count', info: { last_token_usage: { total_tokens: 50 }, model_context_window: 100 } });
      await writeFile(path, `${occupancy}\n${row('event_msg', at, { type: 'task_started', turn_id: 'turn' })}\n{"type":"compacted","timestamp":"${at}","payload":{"replacement_history":[{"data":"`);
      const image = Buffer.alloc(1024 * 1024, 'A');
      for (let chunk = 0; chunk < 65; chunk += 1) await appendFile(path, image);
      await appendFile(path, `"}],"message":"Summary after inline media"}}\n${call}\n${output.slice(0, 20)}`);
      const first = await readRolloutPlan(path, await captureTranscriptFile(path));
      expect(first.snapshot).toBeUndefined();
      await appendFile(path, `${output.slice(20)}\n`);
      const second = await readRolloutPlan(path, await captureTranscriptFile(path), first);
      expect(second.snapshot).toMatchObject({ entries: [{ content: 'Save plan', status: 'completed' }], callId: 'plan', turnId: 'turn' });
      expect(await readLatestRolloutValue(path, '"compacted"', 1024 * 1024, compactionProjection, lastRolloutCompaction)).toEqual({ message: 'Summary after inline media', timestamp: at });
      expect(await readLatestRolloutValue(path, '"token_count"', 1024 * 1024, occupancyProjection, parseRolloutContext)).toEqual({ used: 50, size: 100 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps an explicit empty snapshot and maps app-server status casing', () => {
    expect(normalizePlanEntries([])).toEqual([]);
    expect(normalizePlanEntries([{ step: 'Valid', status: 'pending' }, { step: 'Bad row' }])).toBeUndefined();
    expect(normalizePlanEntries([
      { step: 'Working', status: 'inProgress' },
      { step: 'Done', status: 'completed' },
      { step: 'Waiting', status: 'pending' },
    ])).toEqual([
      { content: 'Working', status: 'in_progress' },
      { content: 'Done', status: 'completed' },
      { content: 'Waiting', status: 'pending' },
    ]);
  });

  it('reads TRAE CLI history_mutation rows like response items, through a compaction', () => {
    const mutation = (timestamp: string, operation: string, items: Array<Record<string, unknown>>) => JSON.stringify({ type: 'history_mutation', timestamp, payload: { version: 1, operation, items } });
    const content = [
      row('event_msg', '2026-10-12T08:00:00.000Z', { type: 'task_started', turn_id: 'turn-1' }),
      mutation('2026-10-12T08:00:01.000Z', 'append', [{ type: 'function_call', name: 'update_plan', call_id: 'p1', arguments: JSON.stringify({ plan: [{ step: 'Read', status: 'in_progress' }] }) }]),
      mutation('2026-10-12T08:00:02.000Z', 'append', [{ type: 'function_call_output', call_id: 'p1', output: 'Plan updated' }]),
      mutation('2026-10-12T08:00:03.000Z', 'replace', [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'summary' }] }]),
    ].join('\n');
    expect(parseRolloutPlan(content)).toEqual({ entries: [{ content: 'Read', status: 'in_progress' }], timestamp: '2026-10-12T08:00:01.000Z', callId: 'p1', turnId: 'turn-1' });
  });

  it('builds the todo list from TaskCreate and TaskUpdate, in task order, only from calls that succeeded', () => {
    const call = (id: string, name: string, args: Record<string, unknown>, at: string) => row('response_item', at, { type: 'function_call', name, call_id: id, arguments: JSON.stringify(args) });
    const output = (id: string, text: string, at: string) => row('response_item', at, { type: 'function_call_output', call_id: id, output: text });
    const content = [
      row('event_msg', '2026-10-12T09:00:00.000Z', { type: 'task_started', turn_id: 'turn-7' }),
      call('c1', 'TaskCreate', { subject: 'First' }, '2026-10-12T09:00:01.000Z'),
      call('c2', 'TaskCreate', { subject: 'Second' }, '2026-10-12T09:00:01.000Z'),
      output('c2', 'Task 2 created (status: pending).', '2026-10-12T09:00:02.000Z'),
      output('c1', 'Task 1 created (status: pending).', '2026-10-12T09:00:02.000Z'),
      call('u1', 'TaskUpdate', { taskId: '1', status: 'completed' }, '2026-10-12T09:00:03.000Z'),
      output('u1', 'Task 1 updated (status: completed).', '2026-10-12T09:00:04.000Z'),
      call('u2', 'TaskUpdate', { taskId: '2', status: 'in_progress' }, '2026-10-12T09:00:05.000Z'),
      output('u2', 'Error: task not found', '2026-10-12T09:00:06.000Z'),
    ].join('\n');
    expect(parseRolloutPlan(content)).toEqual({
      entries: [{ content: 'First', status: 'completed' }, { content: 'Second', status: 'pending' }],
      timestamp: '2026-10-12T09:00:03.000Z', callId: 'u1', turnId: 'turn-7',
    });
  });
});
