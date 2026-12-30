import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { crossCheck, progressFeed, type Ask, type ProgressTiming } from '../scripts/voice-probe/progress';

const facts = ['第一次下载失败。', '第二次已经通过。'];

async function read(ask: Ask, work = () => setImmediate('完成。')) {
  const heard: string[] = [];
  const timing: ProgressTiming = {};
  const feed = progressFeed(work, ask, '第二次呢？', facts, timing);
  await feed(rows => {
    for (const row of rows) if (row.kind === 'assistant') heard.push(row.text);
  }, new AbortController().signal);
  return { heard, timing };
}

it('publishes only the selected public fact while background work continues', async () => {
  const { heard, timing } = await read(async () => '2');
  expect(heard).toEqual([facts[1], facts[1] + '完成。']);
  expect(timing.selection).toBe('answered');
});

it('cancels a late selector without waiting for it or speaking its answer', async () => {
  let selector: AbortSignal | undefined;
  let release!: (answer: string) => void;
  const { heard, timing } = await read((_, __, signal) => {
    selector = signal;
    return new Promise(resolve => { release = resolve; });
  }, async () => '完成。');
  expect(selector?.aborted).toBe(true);
  release('1');
  await setImmediate();
  expect(heard).toEqual(['完成。']);
  expect(timing.selection).toBe('superseded');
});

it.each(['2. 原始日志', '0', '3', ''])('keeps malformed or unavailable foreground output out of the answer (%s)', async value => {
  const { heard } = await read(() => {
    if (!value) throw new Error('offline');
    return Promise.resolve(value);
  });
  expect(heard).toEqual(['完成。']);
});

it('rejects a fixed middle position but accepts the same public observation after renumbering', async () => {
  const rows = ['监控已恢复。', '告警已关闭。', '工单还在处理。'];
  const signal = new AbortController().signal;
  const prompt = '告警状态如何？';
  expect(await crossCheck(async () => '2', async () => '1')(prompt, rows, signal)).toBe('0');
  const choose = crossCheck(async (_, seen) => String(seen.indexOf(rows[1]!) + 1), async (question, candidates) => {
    expect(question).toBe(prompt);
    expect(candidates).toEqual([rows[1]]);
    return '1';
  });
  expect(await choose(prompt, rows, signal)).toBe('2');
});

it('treats a malformed second vote as an error, not a correct abstention', async () => {
  let calls = 0;
  const { heard, timing } = await read(crossCheck(async () => ++calls === 1 ? '0' : '1. 说明', async () => '1'));
  expect(calls).toBe(2);
  expect(timing.selection).toBe('error');
  expect(heard).toEqual(['完成。']);
});

it('lets the verifier reject a matching fact without supplying a replacement', async () => {
  const choose: Ask = async (_, rows) => String(rows.indexOf(facts[0]!) + 1);
  for (const vote of ['0', '2', '1. 额外内容']) {
    const { heard, timing } = await read(crossCheck(choose, async () => vote));
    expect(heard).toEqual(['完成。']);
    expect(timing.selection).toBe(vote === '0' ? 'abstained' : 'error');
  }
});
