import { expect, it, vi } from 'vitest';
import { PlaybackInterruption } from '../packages/voice/src/interruption.js';
import { readContent } from '../packages/voice/src/content.js';
import { SpeechPlanner } from '../packages/voice/src/planner.js';
import { Playback } from '../packages/voice/src/playback.js';

function session() {
  const stop = vi.fn();
  const gate = new PlaybackInterruption({ playbackId: 1, stop, done: new Promise(() => {}) });
  function output(text: string, playbackId = 1) {
    gate.observe({ type: 'start', part: { playbackId, text, index: 0, start: 0, end: text.length, key: 'answer' } });
  }
  function spoken() {
    const input = gate.listen();
    input.frame(0.05);
    input.frame(0.05);
    return input;
  }
  return { gate, stop, output, spoken };
}

it('requires sustained voice and a confirmed request, never a rewritten partial or an acknowledgement', () => {
  const { gate, stop, output, spoken } = session();
  output('构建还在运行。');
  const noise = gate.listen();
  noise.frame(0.1);
  noise.frame(0);
  expect(noise.receive({ type: 'final', text: '停' })).toBe('quiet');
  const live = spoken();
  expect(live.receive({ type: 'partial', segments: [{ text: '停一下', final: false }] })).toBe('pending');
  expect(live.receive({ type: 'final', text: '不要停。' })).toBe('unknown');
  expect(spoken().receive({ type: 'final', text: '嗯嗯' })).toBe('backchannel');
  expect(stop).not.toHaveBeenCalled();
  const request = spoken();
  expect(request.receive({ type: 'partial', segments: [{ text: '先说最近一次。', final: true }] })).toBe('interrupt');
  request.receive({ type: 'final', text: '先说最近一次。' });
  expect(stop).toHaveBeenCalledTimes(1);
});

it('matches residual speech at onset and ignores late dictation events after replacement or cancellation', () => {
  const { output, spoken, stop } = session();
  output('请等一下。');
  output('有新的消息。');
  const echo = spoken();
  output('下一段。');
  expect(echo.receive({ type: 'final', text: '等一下' })).toBe('echo');
  const replaced = spoken();
  const cancelled = spoken();
  cancelled.cancel();
  const failed = spoken();
  failed.receive({ type: 'error', code: 'failed', message: '', retryable: false });
  for (const old of [replaced, cancelled, failed]) {
    expect(old.receive({ type: 'final', text: 'stop' })).toBe('ignored');
  }
  output('Hold on', 2);
  expect(spoken().receive({ type: 'final', text: 'Hold on!' })).toBe('interrupt');
  expect(stop).toHaveBeenCalledTimes(1);
});

it('only stops the original playback, even when its abort listener starts the next answer', async () => {
  let next: ReturnType<Playback<void>['start']> | undefined;
  let gate: PlaybackInterruption;
  const player = new Playback<void>({
    synthesize: async () => {},
    play(_, __, signal) {
      signal.addEventListener('abort', () => { next = player.start(() => undefined); });
      return new Promise(() => {});
    },
    observe(event) { gate?.observe(event); },
  });
  const rows = [{ key: 'answer', start: 0, end: 3, text: '你好。' }];
  const run = player.start(() => rows.shift());
  gate = new PlaybackInterruption(run);
  await Promise.resolve();
  const input = gate.listen();
  input.frame(0.1);
  input.frame(0.1);
  input.receive({ type: 'final', text: '等一下' });
  expect(await run.done).toBe('stopped');
  expect(input.receive({ type: 'final', text: '等一下' })).toBe('ignored');
  next!.finish();
  expect(await next!.done).toBe('completed');
});

it('releases an incremental text subscription on interruption without waiting for its producer', async () => {
  const played = vi.fn();
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  let detached!: AbortSignal;
  let producerFinished = false;
  const reading = readContent(async (push, signal) => {
    detached = signal;
    push([{ key: 'user-selected', streamable: true, text: '第一句。未提交' }]);
    await held;
    producerFinished = true;
    push([{ key: 'user-selected', streamable: true, text: '第一句。后台还在运行。' }]);
  }, new SpeechPlanner('adaptive'), {
    synthesize: async part => part.text,
    play: async (_, text) => { played(text); await held; },
  });
  await Promise.resolve();
  const input = reading.listen();
  input.frame(0.1);
  input.frame(0.1);
  expect(input.receive({ type: 'final', text: '等一下' })).toBe('interrupt');
  expect(detached.aborted).toBe(true);
  expect(await reading.done).toBe('stopped');
  expect(producerFinished).toBe(false);
  finish();
  await held;
  expect(producerFinished).toBe(true);
  expect(played.mock.calls).toEqual([['第一句。']]);
});
