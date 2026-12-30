import { describe, expect, it } from 'vitest';
import {
  decodeVoiceBinaryFrame,
  encodeVoiceBinaryFrame,
  VOICE_FRAME_KIND,
  VOICE_PROTOCOL_VERSION,
  type VoiceBinaryHeader,
} from '../packages/contracts/src/voice.js';
import {
  analyzeVoicedWindows,
  endpointDelayMs,
  estimateSpokenChars,
  SentencePacer,
} from '../packages/voice/src/eou.js';

function pcm16(windows: readonly boolean[], sampleRate = 16_000, windowMs = 20): Uint8Array {
  const samplesPerWindow = Math.round((sampleRate * windowMs) / 1000);
  const out = new Uint8Array(windows.length * samplesPerWindow * 2);
  const view = new DataView(out.buffer);
  for (let w = 0; w < windows.length; w++) {
    for (let i = 0; i < samplesPerWindow; i++) {
      const sample = windows[w] ? (i % 2 ? 6_000 : -6_000) : 0;
      view.setInt16((w * samplesPerWindow + i) * 2, sample, true);
    }
  }
  return out;
}

function sentence(text: string, start = 0) {
  return { text, start, end: start + text.length };
}

describe('endpointDelayMs', () => {
  it('uses the short silence for complete Chinese and English sentences', () => {
    expect(endpointDelayMs('今天的结论已经明确。', 450, 2_200)).toBe(450);
    expect(endpointDelayMs('That should work!', 450, 2_200)).toBe(450);
    expect(endpointDelayMs('“可以。”', 450, 2_200)).toBe(450);
  });

  it('uses the long silence for unfinished tails and unclosed delimiters', () => {
    const unfinished = [
      '然后',
      '因为',
      '我先确认一下，',
      '如果',
      '（这个问题',
      'We should compare this because',
      'I think,',
    ];
    for (const text of unfinished) {
      expect(endpointDelayMs(text, 450, 2_200), text).toBe(2_200);
    }
  });
});

describe('SentencePacer', () => {
  it('emits the first sentence immediately even with a full client buffer', () => {
    const pacer = new SentencePacer(3_500, 240);
    pacer.push(sentence('第一句。', 0));
    pacer.push(sentence('第二句。', 4));

    expect(pacer.take(60_000, false)).toEqual(sentence('第一句。', 0));
  });

  it('holds later sentences above the low water mark but batches below it or when complete', () => {
    const pacer = new SentencePacer(3_500, 40);
    pacer.push(sentence('第一句。', 0));
    pacer.push(sentence('第二句。', 4));
    pacer.push(sentence('第三句。', 8));
    expect(pacer.take(0, false)?.text).toBe('第一句。');

    expect(pacer.take(10_000, false)).toBeUndefined();

    const drained = pacer.take(0, false);
    expect(drained).toMatchObject({ text: '第二句。 第三句。', start: 4, end: 12 });

    const complete = new SentencePacer(3_500, 40);
    complete.push(sentence('第一句。'));
    complete.push(sentence('第二句。'));
    complete.push(sentence('第三句。'));
    expect(complete.take(0, true)?.text).toBe('第一句。');
    expect(complete.take(10_000, true)?.text).toBe('第二句。 第三句。');
  });

  it('never joins a batch past maxBatchChars', () => {
    const pacer = new SentencePacer(3_500, 11);
    pacer.push(sentence('aa'));
    pacer.push(sentence('bbbbb'));
    pacer.push(sentence('ccccc'));
    pacer.push(sentence('ddddd'));

    expect(pacer.take(0, true)?.text).toBe('aa');
    expect(pacer.take(0, true)?.text).toBe('bbbbb ccccc');
    expect(pacer.take(0, true)?.text).toBe('ddddd');
    expect(pacer.take(0, true)).toBeUndefined();
  });
});

describe('voiced-window spoken cursor', () => {
  it('detects voiced 20 ms windows and does not advance through silent pauses', () => {
    const windows = [true, true, false, false, false, false, true, true, true, true];
    expect(analyzeVoicedWindows(pcm16(windows), 16_000)).toEqual(windows);

    const text = '一二三四五六七八九十甲乙'; // 12 UTF-16 chars
    const afterFirstBurst = estimateSpokenChars(text, windows, 40);
    const duringSilence = estimateSpokenChars(text, windows, 100);
    expect(afterFirstBurst).toBe(4);
    expect(duringSilence).toBe(afterFirstBurst);
  });

  it('snaps a mid-word Latin cut back to the preceding word boundary', () => {
    const text = 'hello world';
    const windows = Array.from({ length: 11 }, () => true);
    const spoken = estimateSpokenChars(text, windows, 160);
    expect(spoken).toBe(6);
    expect(text.slice(0, spoken)).toBe('hello ');
    expect(text.slice(0, spoken).trimEnd()).toBe('hello');
  });

  it('returns zero before playback and for empty input', () => {
    const windows = [true, true];
    expect(estimateSpokenChars('你好', windows, 0)).toBe(0);
    expect(estimateSpokenChars('你好', windows, -10)).toBe(0);
    expect(estimateSpokenChars('', windows, 100)).toBe(0);
    expect(estimateSpokenChars('你好', [], 100)).toBe(0);
  });
});

describe('voice binary frames', () => {
  const header: VoiceBinaryHeader = {
    version: VOICE_PROTOCOL_VERSION,
    kind: VOICE_FRAME_KIND.ttsDown,
    flags: 3,
    playbackGen: 0x01020304,
    seqOrTsMs: 0xa0b0c0d0,
  };

  it('round-trips the 12-byte little-endian header and payload', () => {
    const frame = encodeVoiceBinaryFrame(header, Uint8Array.of(9, 8, 7));
    expect(frame.byteLength).toBe(15);
    expect(Array.from(frame.subarray(0, 12))).toEqual([
      1, 2, 3, 0, 4, 3, 2, 1, 0xd0, 0xc0, 0xb0, 0xa0,
    ]);

    const decoded = decodeVoiceBinaryFrame(frame);
    expect(decoded?.header).toEqual(header);
    expect(Array.from(decoded!.payload)).toEqual([9, 8, 7]);

    const padded = new Uint8Array(frame.byteLength + 10);
    padded.set(frame, 5);
    const offsetFrame = padded.subarray(5, 5 + frame.byteLength);
    expect(decodeVoiceBinaryFrame(offsetFrame)?.header).toEqual(header);
    expect(Array.from(decodeVoiceBinaryFrame(offsetFrame)!.payload)).toEqual([9, 8, 7]);
  });

  it('rejects truncated frames, unsupported versions, and unknown kinds', () => {
    const frame = encodeVoiceBinaryFrame(header, Uint8Array.of(1));
    expect(decodeVoiceBinaryFrame(new Uint8Array())).toBeUndefined();
    expect(decodeVoiceBinaryFrame(frame.subarray(0, 11))).toBeUndefined();

    const badVersion = frame.slice();
    badVersion[0] = VOICE_PROTOCOL_VERSION + 1;
    expect(decodeVoiceBinaryFrame(badVersion)).toBeUndefined();

    const badKind = frame.slice();
    badKind[1] = 99;
    expect(decodeVoiceBinaryFrame(badKind)).toBeUndefined();
  });
});
