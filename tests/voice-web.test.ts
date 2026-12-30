import { SPEECH_OUTPUT_BUDGET as limit } from '../packages/contracts/src/budgets';
import { afterEach, expect, it, vi } from 'vitest';
import { readReply, holdReplySpeech } from '../apps/web/src/app/session/replySpeech';
import { speakLocal } from '../apps/web/src/app/session/localSpeech';

vi.mock('../apps/web/src/app/session/localSpeech', () => ({ speakLocal: vi.fn(async () => {}) }));

afterEach(() => vi.clearAllMocks());

it('reads only the selected prose with the voice supplied by the enabled plugin', async () => {
  const reader = readReply('先读这一轮。\n~~~js\nsecret()\n~~~\n参考[文档](https://example.org/secret)。', 'sample-voice')!;
  await reader.done;
  expect(vi.mocked(speakLocal).mock.calls.map(([text, , voice]) => [text, voice])).toEqual([
    ['先读这一轮。', 'sample-voice'], ['参考文档。', 'sample-voice'],
  ]);
});

it('keeps a late completion from advancing an old answer or taking over the microphone', async () => {
  let release!: () => void;
  vi.mocked(speakLocal).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const old = readReply('上一条。不能接着播。')!;
  const current = readReply('这一条。也要被听写打断。')!;
  expect(old.signal.aborted).toBe(true);
  release();
  const close = holdReplySpeech();
  try {
    expect(current.signal.aborted).toBe(true);
    expect(readReply('录音中。')).toBeUndefined();
    await Promise.all([old.done, current.done]);
  } finally { close(); }
  await readReply('下一条。')!.done;
  expect(vi.mocked(speakLocal).mock.calls.map(([text]) => text)).toEqual(['上一条。', '这一条。', '下一条。']);
});

it('does not send answer text when the entry selects the device', async () => {
  const query = vi.fn(async () => ({ engine: 'device' }));
  await readReply('设备朗读。', 'voice', query)!.done;
  expect(query).toHaveBeenCalledExactlyOnceWith({ op: 'open', mode: 'reply' }, expect.any(AbortSignal));
  expect(speakLocal).toHaveBeenCalledTimes(1);
});

it('writes one cleaned reply across transport boundaries, flushes once and reads through done', async () => {
  vi.stubGlobal('AudioContext', class {
    async resume() {}
    async close() {}
    currentTime = 0;
    createBuffer() { return { duration: 1, length: 1, getChannelData: () => new Float32Array(1) }; }
    createBufferSource() {
      return { connect() {}, disconnect() {}, start() { queueMicrotask(() => this.onended?.()); }, stop() {},
        onended: null as (() => void) | null };
    }
  });
  try {
    const id = 'answer';
    let reads = 0;
    const query = vi.fn(async ({ op }: Record<string, string>) => {
      if (op === 'open') return { engine: 'server', mode: 'reply', id };
      if (op === 'read') return { pcm: 'AAE=', done: ++reads === 2 };
      return {};
    });
    const prefix = '文'.repeat(limit.maxReplyChars / 2 - 1);
    const markdown = prefix + '😀。 See [docs](https://example.org/private). 耗时 315 ms。\n# 后续\n'
      + '> 先看\n> 说明  \n> 确认\n- A\n- B\n~~~\nsecret\n~~~\n结束';
    await readReply(markdown, undefined, query)!.done;
    expect(query.mock.calls.map(([params]) => params)).toEqual([
      { op: 'open', mode: 'reply' }, { op: 'write', id, text: prefix },
      { op: 'write', id, text: '😀。See docs. 耗时 315毫秒。\n\n后续\n\n先看 说明\n确认\n\nA\nB\n\n结束' }, { op: 'flush', id },
      { op: 'read', id }, { op: 'read', id }, { op: 'stop', id },
    ]);
  } finally { vi.unstubAllGlobals(); }
});

it('streams only prose to the selected model and drops queued and late audio on cancellation', async () => {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let arrived!: () => void;
  const reading = new Promise<void>(resolve => { arrived = resolve; });
  const start = vi.fn(), stop = vi.fn();
  vi.stubGlobal('AudioContext', class {
    currentTime = 0;
    async resume() {}
    async close() {}
    createBuffer() { return { duration: 1, length: 1, getChannelData: () => new Float32Array(1) }; }
    createBufferSource() { return { connect() {}, disconnect() {}, start, stop }; }
  });
  try {
    const query = vi.fn(async (params: Record<string, string>) => {
      if (params.op === 'open') return { engine: 'server', id: 'stream' };
      if (params.op === 'stop') return {};
      if (!params.text) { arrived(); await waiting; }
      return { pcm: 'AAE=', done: false };
    });
    const reader = readReply('先看[文档](https://example.org/private)。\n~~~\nsecret\n~~~\n再看结果。', undefined, query)!;
    await reading;
    expect(query.mock.calls[1][0]).toEqual({ op: 'read', id: 'stream', text: '先看文档。再看结果。' });
    reader.stop();
    expect(stop).toHaveBeenCalledTimes(1);
    release();
    await expect(reader.done).rejects.toThrow();
    expect(start).toHaveBeenCalledTimes(1);
    expect(query.mock.calls.at(-1)?.[0]).toEqual({ op: 'stop', id: 'stream' });
    expect(speakLocal).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

it.each(['stream', 'batch'])('paces legacy %s segments and waits for all playback receipts', async output => {
  const sources: { onended?: (() => void) | null }[] = [];
  vi.stubGlobal('AudioContext', class {
    currentTime = 0;
    async resume() {}
    async close() {}
    createBuffer() { return { duration: 1, length: 24000, getChannelData: () => new Float32Array(24000) }; }
    createBufferSource() {
      const source = { onended: null, connect() {}, disconnect() {}, start() {}, stop() {} };
      sources.push(source);
      return source;
    }
  });
  try {
    const texts: string[] = [];
    const query = vi.fn(async (params: Record<string, string>) => {
      if (params.op === 'open') return { engine: 'server', id: 'stream', capabilities: { output, maxSegmentChars: 40 } };
      if (params.op === 'stop') return {};
      if (params.text) texts.push(params.text);
      return { pcm: 'A'.repeat(64000), done: !params.text || texts.length > 1 };
    });
    const reader = readReply('上次耗时 315 ms，标识符 `315 ms`。\n~~~\nsecret\n~~~\n'
      + '我们先看配置。再看看日志。最后还需要核对结果。其余代码不用改。', undefined, query)!;
    await vi.waitFor(() => expect(sources.length).toBe(3));
    expect(texts).toEqual(output === 'stream'
      ? ['上次耗时 315毫秒，标识符 315 ms。我们先看配置。再看看日志。', '最后还需要核对结果。其余代码不用改。']
      : ['上次耗时 315毫秒，标识符 315 ms。', '我们先看配置。再看看日志。最后还需要核对结果。其余代码不用改。']);
    expect(query.mock.calls.some(([params]) => params.op === 'stop')).toBe(false);
    for (const source of sources) source.onended?.();
    await reader.done;
    expect(query.mock.calls.at(-1)?.[0]).toEqual({ op: 'stop', id: 'stream' });
  } finally { vi.unstubAllGlobals(); }
});
