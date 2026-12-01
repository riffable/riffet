import { describe, expect, it, vi } from 'vitest';
import { STREAM_QUEUE_BYTES, STREAM_QUEUE_FRAMES, type CouncilDiscussion, type CouncilSeat, type CouncilSpeechRows, type CouncilStreamEvent, type TimelineRow } from '@contracts';
import { api } from '@/lib/api';
import { readableCouncilText, type SpeechRows } from './model';
import { followCouncilDiscussion } from './useCouncilDiscussion';

const seat = (id: string, model: string): CouncilSeat => ({
  id, role: 'debater', model: { backendId: 'codex', profileId: 'default', model }, profileName: 'Codex',
});
const seats = [seat('s1', 'gpt-6.2-sol'), seat('s2', 'claude-sonnet-5-5'), seat('s3', 'gpt-6.2-sol')];

it.each(['frames', 'bytes'])('recovers from council queue overflow by %s and replays row updates after the snapshot', async (limit) => {
  const id = 'discussion';
  const speech = { id: 'speech', seatId: 's1', round: 1, phase: 'opening', text: '', status: 'streaming', runId: 'run' } as const;
  const snapshot: CouncilDiscussion = {
    id, format: 'ld', title: 'Debate', topic: 'Topic', seats, maxRounds: 2, rhythm: 'auto', status: 'running', round: 1,
    createdAt: '', updatedAt: '', version: 1, speeches: [speech], supplements: [],
  };
  const row = (key: string, text: string): TimelineRow => ({
    kind: 'assistant', text, key, pos: 1, turn: 'turn', seq: 1, rev: 1,
    event: { type: 'assistant', data: {}, createdAt: '', lastAt: '', sourceIds: [] },
  });
  const read = vi.spyOn(api, 'councilSpeechRows');
  let finishOld!: (value: CouncilSpeechRows) => void;
  let finishNew!: (value: CouncilSpeechRows) => void;
  read.mockReturnValueOnce(new Promise((resolve) => { finishOld = resolve; }));
  read.mockReturnValueOnce(new Promise((resolve) => { finishNew = resolve; }));
  read.mockResolvedValue({ rows: [] });
  const sources: FakeEventSource[] = [];
  class FakeEventSource {
    constructor() { sources.push(this); }
    close = vi.fn();
    onmessage?: (event: { data: string }) => void;
    send(data: CouncilStreamEvent) { this.onmessage?.({ data: JSON.stringify(data) }); }
  }
  const tab = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
  vi.stubGlobal('document', tab);
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  let shown: CouncilDiscussion | undefined;
  let rows: SpeechRows = {};
  const connection = followCouncilDiscussion(id, {
    setDiscussion: (next) => { shown = typeof next === 'function' ? next(shown) : next; },
    setRows: (next) => { rows = typeof next === 'function' ? next(rows) : next; },
    setMissingId: vi.fn(), setRowLoads: vi.fn(),
  });
  try {
    const old = sources[0]!;
    old.send({ type: 'snapshot', discussion: snapshot });
    const oldSignal = read.mock.calls[0]![2];
    const event: CouncilStreamEvent = limit === 'bytes'
      ? { type: 'rows', discussionId: id, speechId: speech.id, upserts: [row('old', 'x'.repeat(STREAM_QUEUE_BYTES / 2))], deletes: [] }
      : { type: 'speech', discussionId: id, version: 1, speech };
    const count = limit === 'bytes' ? 0 : STREAM_QUEUE_FRAMES;
    for (let i = 0; i < count; i += 1) old.send(event);
    expect(old.close).not.toHaveBeenCalled();
    const ended = { ...speech, id: 'ended', status: 'done' } as const;
    old.send(limit === 'frames' ? { type: 'speech', discussionId: id, version: 1, speech: ended } : event);
    expect(old.close).toHaveBeenCalledOnce();
    expect(oldSignal?.aborted).toBe(true);
    expect(sources).toHaveLength(1);

    tab.visibilityState = 'visible';
    tab.dispatchEvent(new Event('visibilitychange'));
    const current = sources[1]!;
    current.send({ type: 'snapshot', discussion: { ...snapshot, version: 2, speeches: [speech, ended] } });
    old.send({ type: 'snapshot', discussion: snapshot });
    expect(shown?.version).toBe(2);
    expect(shown?.speeches[1]).toEqual(ended);
    if (limit === 'frames') expect(read).toHaveBeenCalledWith(id, ended.id, expect.any(AbortSignal));
    else expect(read).toHaveBeenCalledTimes(2);
    current.send({ type: 'rows', discussionId: id, speechId: speech.id, upserts: [row('latest', 'latest')], deletes: ['deleted'] });
    finishNew({ rows: [row('deleted', 'deleted')] });
    finishOld({ rows: [row('old', 'old')] });
    await Promise.resolve();
    expect(rows[speech.id]?.map(({ key }) => key)).toEqual(['latest']);
  } finally {
    connection.stop();
    read.mockRestore();
    vi.unstubAllGlobals();
  }
});
describe('readableCouncilText', () => {
  it('names historical speaker aliases consistently without repeating the model name', () => {
    const source = '- **[s1] gpt-6.2-sol：** 第一种说法\n- **[s2] claude-sonnet-5-5：** 第二种说法\n- [s3] gpt-6.2-sol.\n\ns1 和 s2 只论证了一半。s3 认为还不够。第二种比喻和 s1 几乎一样。';
    expect(readableCouncilText(source, seats)).toBe(
      '- **gpt-6.2-sol #1：** 第一种说法\n- **claude-sonnet-5-5：** 第二种说法\n- gpt-6.2-sol #2.\n\ngpt-6.2-sol #1 和 claude-sonnet-5-5 只论证了一半。gpt-6.2-sol #2 认为还不够。第二种比喻和 gpt-6.2-sol #1 几乎一样。',
    );
  });

  it('preserves Markdown links, code, math and unrelated uses of the same characters', () => {
    const literals = [
      '用 [s1] 作为正则表达式里的字符类。文献 [s2] 指出该定理有一个额外前提。',
      '我注意到 [s1] 这个字符类也能匹配数字。',
      '第二种拼写和 s2 几乎一样。',
      '<kbd>[s1] 提出</kbd>、<em>**[s2] 认为**</em>。',
      '`s1`、[s1](https://example.com/s1)、<https://example.com/s1>、https://example.com/s1。',
      '$s1$、\\(s1\\)、\\[s1 + 2\\]、s1 = 0.5、s1.txt、s1-stage、版本 s1。',
      '\\[s1]、[s2][ref]、[ref]。',
      '',
      '[ref]: https://example.com/s1',
      '',
      '```text',
      '[s1] and s2',
      '```',
    ].join('\n');
    expect(readableCouncilText(`[s1] 提出了一点。\n\n${literals}`, seats)).toBe(`gpt-6.2-sol #1 提出了一点。\n\n${literals}`);
  });

  it('keeps real speaker references next to literal markup and in historical questions', () => {
    const source = '<kbd>[s1] 认为</kbd><br> s2 认为还有分歧。\n\nI notice [s3] 用了另一个例子。';
    expect(readableCouncilText(source, seats)).toBe(
      '<kbd>[s1] 认为</kbd><br> claude-sonnet-5-5 认为还有分歧。\n\nI notice gpt-6.2-sol #2 用了另一个例子。',
    );
  });
});
