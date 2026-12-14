import { describe, expect, it } from 'vitest';
import { QueryStripper } from './query-stripper.js';

function feedByteByByte(stripper: QueryStripper, input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  const parts: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += 1) {
    const out = stripper.feedBytes(bytes.subarray(i, i + 1));
    if (out.length) parts.push(out);
  }
  return Buffer.concat(parts).toString('utf8');
}

describe('QueryStripper', () => {
  it('strips all allowlisted CSI, ENQ, DCS, and APC queries', () => {
    const queries = [
      '\x1b[c',
      '\x1b[0c',
      '\x1b[>c',
      '\x1b[>0c',
      '\x1b[=c',
      '\x1b[=0c',
      '\x1b[?c',
      '\x1b[5n',
      '\x1b[6n',
      '\x1b[?5n',
      '\x1b[?6n',
      '\x1b[?996n',
      '\x1bZ',
      '\x1b[2026$p',
      '\x1b[?2026$p',
      '\x1b[x',
      '\x1b[0x',
      '\x1b[1x',
      '\x05',
      '\x1b[>q',
      '\x1b[>0q',
      '\x1b[?u',
      '\x1b[11t',
      '\x1b[13t',
      '\x1b[14t',
      '\x1b[15t',
      '\x1b[16t',
      '\x1b[18t',
      '\x1b[19t',
      '\x1b[20t',
      '\x1b[21t',
      '\x1b[14;2t',
      '\x1bP$qm\x1b\\',
      '\x1bP+q544e\x1b\\',
      '\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\',
    ];

    for (const query of queries) {
      const whole = new QueryStripper();
      expect(whole.feed(`A${query}B`), `whole: ${JSON.stringify(query)}`).toBe('AB');

      const split = new QueryStripper();
      expect(feedByteByByte(split, `A${query}B`), `byte-by-byte: ${JSON.stringify(query)}`).toBe('AB');
    }
  });

  it('strips OSC 4/10/11/12/52 read queries with both BEL and ST terminators across chunks', () => {
    const cases = [
      '\x1b]4;0;?\x07',
      '\x1b]4;0;?\x1b\\',
      '\x1b]4;1;?;2;?\x07',
      '\x1b]10;?\x07',
      '\x1b]11;?\x1b\\',
      '\x1b]12;?\x07',
      '\x1b]10;?;?;?\x1b\\',
      '\x1b]52;c;?\x07',
      '\x1b]52;p;?\x1b\\',
      '\x1b]52;;?\x07',
    ];

    for (const seq of cases) {
      const s1 = new QueryStripper();
      expect(s1.feed(`X${seq}Y`), `whole: ${JSON.stringify(seq)}`).toBe('XY');
      const s2 = new QueryStripper();
      expect(feedByteByByte(s2, `X${seq}Y`), `byte-by-byte: ${JSON.stringify(seq)}`).toBe('XY');
    }
  });

  it('preserves setter pairs inside mixed OSC 4 and OSC 10..12 payloads while stripping ? queries', () => {
    const sBel = new QueryStripper();
    expect(sBel.feed('before\x1b]4;1;#ff0000;2;?;3;rgb:aa/bb/cc\x07after')).toBe(
      'before\x1b]4;1;#ff0000;3;rgb:aa/bb/cc\x07after',
    );

    const sSt = new QueryStripper();
    expect(feedByteByByte(sSt, 'before\x1b]4;1;#ff0000;2;?\x1b\\after')).toBe(
      'before\x1b]4;1;#ff0000\x1b\\after',
    );

    const sOsc10 = new QueryStripper();
    expect(feedByteByByte(sOsc10, '\x1b]10;#ffffff;?;#00ff00\x07')).toBe(
      '\x1b]10;#ffffff\x07\x1b]12;#00ff00\x07',
    );
  });

  it('handles OSC 4 trailing semicolons and odd parameter counts without leaking ? queries', () => {
    const stripCases = [
      '\x1b]4;0;?;\x07',
      '\x1b]4;0;?;\x1b\\',
      '\x1b]4;0;?;1\x07',
      '\x1b]4;?\x07',
    ];
    for (const seq of stripCases) {
      expect(new QueryStripper().feed(`A${seq}B`), `whole: ${JSON.stringify(seq)}`).toBe('AB');
      expect(feedByteByByte(new QueryStripper(), `A${seq}B`), `byte-by-byte: ${JSON.stringify(seq)}`).toBe('AB');
    }

    expect(new QueryStripper().feed('A\x1b]4;1;#ff0000;2;?;\x07B')).toBe('A\x1b]4;1;#ff0000\x07B');
    expect(feedByteByByte(new QueryStripper(), 'A\x1b]4;1;#ff0000;2;?;3\x1b\\B')).toBe('A\x1b]4;1;#ff0000\x1b\\B');
    expect(new QueryStripper().feed('A\x1b]4;1;#ff0000;?\x07B')).toBe('A\x1b]4;1;#ff0000\x07B');
    expect(new QueryStripper().feed('A\x1b]4;1;#ff0000;\x07B')).toBe('A\x1b]4;1;#ff0000;\x07B');
  });

  it('never strips OSC 52 writes, OSC 8/7/133, ?2026h/l, normal CSI/DCS/APC, or multi-byte UTF-8', () => {
    const preserved = [
      '\x1b]52;c;SGVsbG8gd29ybGQ=\x07',
      '\x1b]52;c;\x1b\\',
      '\x1b]8;;https://example.com\x07link\x1b]8;;\x07',
      '\x1b]7;file://host/Users/dev/project\x07',
      '\x1b]133;A\x07prompt\x1b]133;B\x07',
      '\x1b[?2026hframe\x1b[?2026l',
      '\x1b[Z',           // CBT back-tab (must not be confused with ESC Z DECID)
      '\x1b[2q',          // DECSCUSR cursor shape (not XTVERSION)
      '\x1b[u',           // restore cursor (not Kitty ?u query)
      '\x1b[>1u',         // Kitty push mode
      '\x1b[8;40;120t',   // XTWINOPS resize (not report query)
      '\x1b[38;2;255;0;128mcolored\x1b[0m',
      '\x1bPq#0;2;0;0;0\x1b\\',               // Sixel DCS
      '\x1b_Ga=T,f=32,s=1,v=1;AAAA\x1b\\',    // Kitty graphics transmit (a=T, not a=q)
      '中文🎉混合输出—with UTF-8 bytes including 0x9b: 你好世界🚀',
    ];

    for (const seq of preserved) {
      const s1 = new QueryStripper();
      expect(s1.feed(seq), `whole: ${JSON.stringify(seq)}`).toBe(seq);
      const s2 = new QueryStripper();
      expect(feedByteByByte(s2, seq), `byte-by-byte: ${JSON.stringify(seq)}`).toBe(seq);
    }
  });

  it('passes through sequences exceeding the 4 KiB buffer limit or pending timeout', () => {
    const oversize = `\x1b]52;c;${'A'.repeat(5000)}\x07`;
    const sOver = new QueryStripper({ maxBufferBytes: 4096 });
    expect(sOver.feed(oversize)).toBe(oversize);
    expect(sOver.bufferedBytes).toBe(0);

    let clock = 1000;
    const sTimeout = new QueryStripper({ pendingTimeoutMs: 200, now: () => clock });
    expect(sTimeout.feed('\x1b[?2026')).toBe('');
    expect(sTimeout.bufferedBytes).toBe(7);

    clock = 1250;
    expect(sTimeout.feed('hello')).toBe('\x1b[?2026hello');
    expect(sTimeout.bufferedBytes).toBe(0);
  });

  it('resets partial buffered state on snapshot boundaries', () => {
    const stripper = new QueryStripper();
    expect(stripper.feed('hi\x1b[?6')).toBe('hi');
    expect(stripper.bufferedBytes).toBeGreaterThan(0);

    stripper.reset();
    expect(stripper.bufferedBytes).toBe(0);
    // The trailing 'n' after reset must not combine with the discarded pre-snapshot prefix.
    expect(stripper.feed('n-fresh')).toBe('n-fresh');
  });
});
