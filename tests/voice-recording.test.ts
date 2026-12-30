import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { answer, replay } from '../scripts/voice-probe/input.js';
import { probe } from '../scripts/voice-probe/probe.js';
import { readRecording } from '../scripts/voice-probe/recording.js';

it('keeps a late final row even when the control queue delivers completion first, without reading history', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'voice-recording-'));
  const path = join(temp, 'stream.jsonl');
  const turn = { turn: 'turn', turnId: 't', startPos: 1, endPos: 2, at: '', preview: '', rows: 2 };
  const hello = {
    type: 'hello', protocol: 3, lane: 'main', mode: 'snapshot', generation: 'g', headSeq: 1,
    session: { id: 's', projectId: 'p', kind: 'native', title: '', tags: [], state: 'running', mode: '', createdAt: '', updatedAt: '' },
    runs: [], interaction: null, activities: [], status: { phase: 'busy' },
    outline: { turnCount: 1, turns: [{ ...turn, status: 'running' }] },
  };
  const snapshot = { type: 'snapshot', generation: 'g', part: 0, final: true, asOfSeq: 1, hasBefore: false,
    rows: [{ ...answer('历史消息。', 1), turn: 'previous' }] };
  const frames = [
    hello, snapshot,
    { type: 'rows', generation: 'g', from: 2, to: 2, upserts: [answer('尚未定稿。', 2)] },
    { type: 'outline', turnCount: 1, turns: [{ ...turn, status: 'completed' }] },
    { type: 'rows', generation: 'g', from: 3, to: 3, upserts: [answer('最终结果。', 3)] },
  ];
  const read = () => {
    writeFileSync(path, [JSON.stringify({ recording: 1, sessionId: 's' }),
      ...frames.map((f, t) => JSON.stringify({ t, type: f.type, data: JSON.stringify(f) }))].join('\n'));
    return readRecording(path, turn.turn);
  };
  try {
    const spoken: string[] = [];
    await probe('sentence', replay(read()), new AbortController().signal, {
      synthesize: async part => part.text,
      play: async (_, text) => { spoken.push(text); },
    });
    expect(spoken).toEqual(['最终结果。']);
    snapshot.rows[0]!.turn = turn.turn;
    expect(read).toThrow(/before the first answer/);
    hello.lane = 'sub:other';
    expect(read).toThrow(/main-lane/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
