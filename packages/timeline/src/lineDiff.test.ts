import { describe, expect, it } from 'vitest';
import { bufferLineDelta, logicalLines, myersEditDistance, textLineDelta } from './lineDiff.js';

describe('lineDiff (linear-space Myers textLineDelta & bufferLineDelta)', () => {
  it('matches git diff --numstat semantics for empty, single-newline, and CRLF inputs', () => {
    expect(logicalLines('')).toEqual([]);
    expect(logicalLines('\n')).toEqual(['']);
    expect(logicalLines('\r\n')).toEqual(['']);
    expect(logicalLines('a\nb\n')).toEqual(['a', 'b']);
    expect(logicalLines('a\r\nb\r\n')).toEqual(['a', 'b']);

    expect(textLineDelta('', '')).toEqual({ added: 0, removed: 0 });
    expect(textLineDelta('', '\n')).toEqual({ added: 1, removed: 0 });
    expect(textLineDelta('\n', '')).toEqual({ added: 0, removed: 1 });
    expect(textLineDelta('a\nb\nc\n', 'a\r\nb\r\nc\r\n')).toEqual({ added: 0, removed: 0 });
    expect(textLineDelta('a\nb\nc\n', 'a\nx\ny\nc\n')).toEqual({ added: 2, removed: 1 });
  });

  it('computes exact line deltas on 5,000-line files with scattered edits that previously hit the O(nm) cap', () => {
    const beforeLines = Array.from({ length: 5_000 }, (_, i) => `line-${i}`);
    const afterLines = [...beforeLines];
    afterLines[10] = 'changed-10';
    afterLines.splice(2_500, 2, 'inserted-a', 'inserted-b', 'inserted-c');
    afterLines[4_990] = 'changed-4990';

    const result = textLineDelta(`${beforeLines.join('\n')}\n`, `${afterLines.join('\n')}\n`);
    expect(result).toEqual({ added: 5, removed: 4 });
    expect(result.estimated).toBeUndefined();
  });

  it('bounds worst-case Myers work on adversarial disjoint inputs and marks estimated', () => {
    const a = Array.from({ length: 9_000 }, (_, i) => `a-${i}`);
    const b = Array.from({ length: 9_000 }, (_, i) => `b-${i}`);
    expect(myersEditDistance(a, b, 100, 10_000)).toBeNull();
    const res = textLineDelta(`${a.join('\n')}\n`, `${b.join('\n')}\n`);
    expect(res).toEqual({ added: 9_000, removed: 9_000, estimated: true });
  });

  it('rejects oversized, binary (NUL), and invalid UTF-8 buffers in bufferLineDelta', () => {
    const enc = new TextEncoder();
    expect(bufferLineDelta(enc.encode('a\nb\n'), enc.encode('a\nc\n'), 1024)).toEqual({ added: 1, removed: 1 });
    expect(bufferLineDelta(enc.encode('0123456789'), enc.encode('x'), 5)).toBeUndefined();
    expect(bufferLineDelta(new Uint8Array([0x61, 0x00, 0x62]), enc.encode('a'))).toBeUndefined();
    expect(bufferLineDelta(new Uint8Array([0xff, 0xfe]), enc.encode('a'))).toBeUndefined();
  });
});
