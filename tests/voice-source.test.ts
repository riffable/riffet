import { describe, expect, it } from 'vitest';
import type { TimelineRow } from '../packages/contracts/src/index.js';
import { createPlanner, spokenReply } from '../packages/voice/src/planner.js';
import { SpeechConflict, SpeechSource } from '../packages/voice/src/source.js';

type Assistant = Extract<TimelineRow, { kind: 'assistant' }>;
const base = {
  key: 'a', turn: 'turn', rev: 1, seq: 1, pos: 1,
  event: { type: 'agent_message_chunk', data: {}, createdAt: '', lastAt: '', sourceIds: [] },
};
function answer(text: string, fields: Partial<Assistant> = {}): Assistant {
  return { ...base, kind: 'assistant', phase: 'final_answer', text, ...fields };
}

describe('spoken answer selection', () => {
  it('withholds unmarked rows until success and follows timeline order, even on replay', () => {
    const source = new SpeechSource('sentence');
    source.update(answer('回答。', { pos: 2, phase: undefined }));
    source.update(answer('旧进度。', { key: 'b', phase: undefined }));
    source.update(answer('后续进度。', { key: 'c', pos: 3, phase: 'commentary' }));
    source.update({ ...base, key: 'd', pos: 4, kind: 'thought', channel: 'thinking', text: '内部信息。' });
    source.update({ ...base, key: 'e', pos: 5, kind: 'tool', event: { ...base.event, data: { text: '原始输出。' } } });
    expect(source.take()).toBeUndefined();
    source.complete();
    expect(source.take()?.text).toBe('回答。');
    expect(source.take()).toBeUndefined();
  });

  it('uses a late final phase, commits only the submitted prefix and ignores stale revisions', () => {
    const source = new SpeechSource('sentence');
    source.update(answer('回答。旧尾句。', { phase: undefined }));
    expect(source.take()).toBeUndefined();
    source.update(answer('回答。旧尾句。', { rev: 2 }));
    expect(source.take()?.text).toBe('回答。');
    source.update(answer('回答。新尾句。', { rev: 3 }));
    source.update(answer('旧快照。', { rev: 2 }));
    source.update(answer('后续消息。', { key: 'b', pos: 2, phase: undefined }));
    source.complete();
    expect(source.take()?.text).toBe('新尾句。');
    expect(source.take()).toBeUndefined();
  });

  it('blocks an obsolete tail until the latest preview is expanded, even with the same revision', () => {
    const source = new SpeechSource('sentence');
    source.update(answer('已知。旧尾句。'));
    expect(source.take()?.text).toBe('已知。');
    const preview = answer('已', { rev: 2, truncated: { blobRef: 'row', bytes: 99 } });
    source.update(preview);
    source.update(answer('已知。旧尾句。'));
    expect(source.take()).toBeUndefined();
    source.update(answer('已知。新尾句。', { rev: 2 }));
    source.update(preview);
    expect(source.take()?.text).toBe('新尾句。');
    source.complete();
    expect(source.take()).toBeUndefined();
  });

  it.each([
    answer('不能排除。', { rev: 2 }),
    answer('可以排除。', { phase: 'commentary', rev: 2 }),
    answer('新的结论。', { key: 'b', pos: 2 }),
  ])('stops on a conflicting revision or a superseding answer %#', replacement => {
    const source = new SpeechSource('sentence');
    source.update(answer('可以排除。还有一项。'));
    expect(source.take()?.text).toBe('可以排除。');
    expect(() => source.update(replacement)).toThrow(SpeechConflict);
    expect(source.take()).toBeUndefined();
  });

  it('detects when a later link definition hides previously committed words', () => {
    const source = new SpeechSource('sentence');
    const initial = '见[报告][旧版本]。';
    source.update(answer(initial));
    expect(source.take()?.text).toContain('旧版本');
    const resolved = initial + '\n\n[旧版本]: https://example.org/';
    expect(() => source.update(answer(resolved, { rev: 2 }))).toThrow(SpeechConflict);
  });
});

describe('spoken sentence boundaries', () => {
  it('preserves source offsets and identical segmentation across chunked and whole replies', () => {
    const first = '📦 Node.js v22.21.0 返回 3.14。';
    const second = 'Build OK.';
    const tail = '这个方案可以……排除... 还需证据';
    const text = first + second + ' ' + tail;
    const streaming = new SpeechSource('sentence');
    const full = new SpeechSource('full');
    streaming.update(answer('📦 Node.js v22.'));
    expect(streaming.take()).toBeUndefined();
    streaming.update(answer(first + second, { rev: 2 }));
    const a = streaming.take();
    expect(a).toEqual({ key: 'a', text: first, start: 0, end: first.length });
    expect(streaming.take()).toBeUndefined();
    streaming.update(answer(text, { rev: 3 }));
    const b = streaming.take();
    expect(b?.text).toBe(second);
    expect(streaming.take()).toBeUndefined();
    streaming.complete();
    const c = streaming.take();
    expect(c?.text).toBe(tail);
    full.update(answer(text));
    expect(full.take()).toBeUndefined();
    full.complete();
    expect([full.take(), full.take(), full.take(), full.take()]).toEqual([a, b, c, undefined]);
  });

  it('never speaks fenced code or URLs, including partially arrived query strings and open fences', () => {
    const source = new SpeechSource('sentence');
    const prefix = '请看 https://example.org/a?';
    source.update(answer(prefix));
    expect(source.take()).toBeUndefined();
    const partial = prefix + 'q=hidden。\n~~~ts\nsecret(); // 隐藏。';
    source.update(answer(partial, { rev: 2 }));
    expect(source.take()?.text).toBe('请看。');
    expect(source.take()).toBeUndefined();
    const link = partial + '\n~~~\n[文档](https://example.org/a?';
    source.update(answer(link, { rev: 3 }));
    expect(source.take()).toBeUndefined();
    const text = link + 'x=1)已更新！\n```\n不朗读。';
    source.update(answer(text, { rev: 4 }));
    expect(source.take()?.text).toBe('文档已更新！');
    source.complete();
    expect(source.take()).toBeUndefined();
  });

  it('keeps the words after a delimited address without exposing links or splitting identifiers', () => {
    const text = '访问<https://example.org/a?q=hidden>后检查 [C#](https://example.org) 和 C++。'
      + '参见`https://example.org`后的 `_foo.bar`。再看 https://example.org/?q=*x*&token=hidden 。';
    expect(spokenReply(text)).toBe('访问后检查 C# 和 C++。参见后的 _foo.bar。再看。');
  });
});

describe('adaptive speech', () => {
  it('starts at a useful pause, then waits for a sentence while audio is available', () => {
    const source = new SpeechSource('adaptive');
    const first = '好的，三次构建都在编译阶段失败，';
    const next = '最近一次缺少依赖，';
    const tail = '还需补齐配置';
    source.update(answer('好的，'));
    expect(source.take()).toBeUndefined();
    source.update(answer(first + next, { rev: 2 }));
    expect(source.take()).toEqual({ key: 'a', text: first, start: 0, end: first.length });
    expect(source.take()).toBeUndefined();
    expect(source.take(2_000)).toBeUndefined();
    expect(source.take(80)).toEqual({ key: 'a', text: next, start: first.length, end: first.length + next.length });
    source.update(answer(first + next + tail, { rev: 3 }));
    expect(source.take(0)).toBeUndefined();
    source.complete();
    expect(source.take(0)?.text).toBe(tail);
    expect(source.take(0)).toBeUndefined();
  });

  it('prefers a full sentence when it arrives before the next clause needs to be submitted', () => {
    const source = new SpeechSource('adaptive');
    const first = '初步排查已完成。';
    const next = '最近一次缺少依赖，';
    source.update(answer(first + next));
    expect(source.take()?.text).toBe(first);
    expect(source.take(2_000)).toBeUndefined();
    const revised = '最近一次缺少配置，依赖齐全。';
    source.update(answer(first + revised, { rev: 2 }));
    expect(source.take(0)?.text).toBe(revised);
    expect(() => source.update(answer(first + next, { rev: 3 }))).toThrow(SpeechConflict);
  });

  it.each([
    '这个方案可以，', '昨天失败的原因并非依赖，', '虽然三次构建都失败了，',
    'If the build succeeds, ', 'The build did not fail, ', "We can’t deploy, ", 'Dr. Li', 'Use e.g. local paths',
    '构建通过了但是，', '本月实际支出为 ¥12,', '本月实际支出为 ¥12,345.67',
    '运行版本为 Node.js v22.21.', '最新构建见 https://example.org/v1?a=1,b=2',
    '请查看命令 `echo value, ', '请查看命令 `echo value, other!`',
    '执行步骤如下\n~~~ts\nconsole.log("内部内容，")',
  ])('waits on uncertain boundaries in %s', text => {
    const source = new SpeechSource('adaptive');
    source.update(answer(text));
    expect(source.take(0)).toBeUndefined();
  });

  it('resumes a confirmed cursor without skipping prefetched speech or reading an unmarked draft', () => {
    const first = '本月实际支出为 ¥12,345.67 元，';
    const source = new SpeechSource('adaptive');
    source.update(answer(first));
    expect(source.take()?.text).toBe(first);
    const played = source.cursor()!;
    source.update(answer(first + '待核对。', { rev: 2 }));
    expect(source.take()?.text).toBe('待核对。');

    const resumed = new SpeechSource('adaptive');
    resumed.resumeAfter(played);
    resumed.update(answer('过期内容。', { key: 'older', pos: 0, phase: undefined }));
    resumed.update(answer(first + '已经核对。', { rev: 3, phase: undefined }));
    expect(resumed.take(0)).toBeUndefined();
    resumed.complete();
    expect(resumed.take()?.text).toBe('已经核对。');
    expect(resumed.take()).toBeUndefined();
  });

  it('rejects missing, rewritten, and reinterpreted answers on resume', () => {
    const original = '见[报告][旧版本]。';
    const source = new SpeechSource('adaptive');
    source.update(answer(original));
    source.take();
    function resume() {
      const next = new SpeechSource('adaptive');
      next.resumeAfter(source.cursor()!);
      return next;
    }
    const missing = resume();
    missing.update(answer(original, { key: 'other' }));
    expect(missing.take()).toBeUndefined();
    expect(() => missing.complete()).toThrow(SpeechConflict);
    expect(() => resume().update(answer('已改写。'))).toThrow(SpeechConflict);
    expect(() => resume().update(answer(original + '\n\n[旧版本]: https://example.org'))).toThrow(SpeechConflict);
  });
});

it('keeps committed offsets in raw Markdown as the spoken measurement and unsubmitted tail change length', () => {
  const source = new SpeechSource('adaptive');
  const first = '接口耗时 315 ms，';
  source.update(answer(first + '日志'));
  expect(source.take(0)).toEqual({ key: 'a', start: 0, end: first.length, text: '接口耗时 315毫秒，' });
  source.update(answer(first + '峰值为 `128 MB`，耗时 1.20s。', { rev: 2 }));
  expect(source.take()).toMatchObject({ start: first.length, text: '峰值为 128 MB，耗时 1.20秒。' });
  expect(() => source.update(answer(first.replace('315', '3.15'), { rev: 3 }))).toThrow(SpeechConflict);
});

it('speaks byte rates in Chinese prose across emphasis and leaves ambiguous or literal values alone', () => {
  const first = '下行**1,024.50** KB/s，上行125 MB/s，耗时**315** ms。';
  const rest = '保留 `125 MB/s`、src/125MB/s、v2.5MB/s、125MB/s.txt、1,02 KB/s、125 Mb/s 和 10–20 MB/s。';
  const text = first + rest + 'Download 125 MB/s.';
  const expected = '下行每秒1024.50千字节，上行每秒125兆字节，耗时315毫秒。';
  expect(spokenReply(text)).toBe(expected + rest.replaceAll('`', '') + 'Download 125 MB/s.');
  const source = new SpeechSource('sentence');
  source.update(answer(text));
  expect(source.take()).toMatchObject({ text: expected, start: 0, end: first.length });
  expect(source.take()).toMatchObject({ text: rest.replaceAll('`', ''), start: first.length });
});

it('does not split provisional conditions or technical tokens when the requested part size changes', () => {
  const source = '如果版本 v2.5.0 没有通过，先别发布。刷新耗时 4 ms，内存占用 128MB。';
  const plan = createPlanner(source);
  expect(plan.next({ targetChars: 8, maxChars: 30 })).toBe('如果版本 v2.5.0 没有通过，先别发布。');
  expect(plan.next({ targetChars: 6, maxChars: 30 })).toBe('刷新耗时 4毫秒，');
  expect(plan.next({ targetChars: 28, maxChars: 30 })).toBe('内存占用 128兆字节。');
  expect(plan.next({ targetChars: 28, maxChars: 30 })).toBeUndefined();
});
