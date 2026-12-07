import { describe, expect, it } from 'vitest';
import { cachedHighlight, highlightCode, highlightLines, languageForFence } from './highlight';

describe('Web code highlighting', () => {
  it('escapes source markup and keeps every line of a multiline token self-contained', async () => {
    const source = '/* <img src=x onerror="alert(1)">\r\n& <script> */\r\n';
    const lines = await highlightLines(source, 'typescript');

    const completeSpans = /^(?:<span [^>]+>[^<]*<\/span>)+\r$/;
    expect(lines?.[0]).toMatch(completeSpans);
    expect(lines?.[1]).toMatch(completeSpans);
    expect(lines?.map((line) => line.replace(/<\/?span\b[^>]*>/g, ''))).toEqual([
      '/* &lt;img src=x onerror=&quot;alert(1)&quot;&gt;\r',
      '&amp; &lt;script&gt; */\r',
      '',
    ]);
    expect(await highlightCode(source, 'typescript')).toBe(lines!.join('\n'));
    expect(cachedHighlight(source, 'typescript')).toBe(lines!.join('\n'));
  });

  it('loads legacy fence aliases and falls back for unknown languages or oversized fences', async () => {
    const code = 'echo "hello"';

    expect(await highlightCode(code, languageForFence('bash title="test.sh"'))).toContain('<span ');
    expect(await highlightCode('FROM alpine', languageForFence('dockerfile'))).toBeDefined();
    expect(await highlightCode(code, 'constructor')).toBeUndefined();
    expect(await highlightCode('x'.repeat(100_001), 'typescript')).toBeUndefined();
  });
});
