import { describe, expect, it } from 'vitest';
import { prefersWide, shareExcerpt, shareScale } from './shareExcerpt';

describe('shareExcerpt', () => {
  it('keeps answers up to 12,000 non-whitespace characters untruncated even with formatting spaces', () => {
    const blocks = Array.from({ length: 12 }, (_, index) => {
      const heading = `${' '.repeat(40)}# S${String(index + 1).padStart(2, '0')}`; // 4 visible chars ("#S01")
      const body = '中'.repeat(996);
      return `${heading}\n\n${body}`; // 1,000 visible chars per block => 12,000 exact total
    });
    const text = blocks.join('\n\n\n');
    const result = shareExcerpt(text);
    expect(result.total).toBeUndefined();
    expect(result.source).toBe(text.trim());
  });

  it('prefers quote blank lines (>) as paragraph boundaries inside blockquotes', () => {
    const paraA = Array.from({ length: 180 }, () => `> ${'语'.repeat(50)}`).join('\n'); // 9,180 visible
    const paraB = Array.from({ length: 100 }, () => `> ${'段'.repeat(50)}`).join('\n'); // 5,100 visible
    const doc = `${paraA}\n>\n${paraB}`;
    const result = shareExcerpt(doc);
    expect(result.source).toBe(paraA);
  });

  it('prefers top-level block boundaries near the limit and computes consistent non-whitespace total', () => {
    const blockA = '段落甲。'.repeat(2350); // 9,400 visible chars
    const blockB = '段落乙。'.repeat(1000); // 4,000 visible chars (pushes total to 13,400)
    const result = shareExcerpt(`${blockA}\n\n${blockB}`);
    expect(result.source).toBe(blockA);
    expect(result.total).toBe(13_400);
  });

  it('keeps long non-atomic code blocks and closes tilde or multi-backtick fences cleanly', () => {
    const intro = 'Intro paragraph.\n\n';
    const nestedSnippet = '````markdown\nHere is a nested block:\n```ts\nconst nested = 1;\n```\n';
    const bodyLines = Array.from({ length: 400 }, (_, i) => `const item${i} = "${'x'.repeat(25)}";`).join('\n');
    const full = `${intro}${nestedSnippet}${bodyLines}\n\`\`\`\`\n\nTail paragraph.`;
    const result = shareExcerpt(full);
    expect(result.total).toBeGreaterThanOrEqual(12_000);
    expect(result.source).toContain('```ts\nconst nested = 1;\n```');
    expect(result.source.endsWith('\n````')).toBe(true);

    const tilde = `Intro.\n\n~~~~python\n${Array.from({ length: 450 }, (_, i) => `row_${i} = "${'y'.repeat(25)}"`).join('\n')}\n~~~~`;
    const tildeResult = shareExcerpt(tilde);
    expect(tildeResult.source.endsWith('\n~~~~')).toBe(true);
  });

  it('preserves blockquote and list continuation prefixes when closing an open fence', () => {
    const lines = Array.from({ length: 450 }, (_, i) => `> const v${i} = "${'a'.repeat(25)}";`).join('\n');
    const quoted = `> Intro\n>\n> \`\`\`ts\n${lines}\n> \`\`\``;
    const result = shareExcerpt(quoted);
    expect(result.source.endsWith('\n> ```')).toBe(true);
  });

  it('avoids splitting diagram fences and display math blocks when prior blocks exist', () => {
    const intro = '分析结论。'.repeat(1200); // 6,000 visible chars
    const mermaidLines = Array.from({ length: 300 }, (_, i) => `  Node${i}["Step ${'x'.repeat(20)}"] --> Node${i + 1}`).join('\n');
    const full = `${intro}\n\n\`\`\`mermaid\ngraph TD\n${mermaidLines}\n\`\`\``;
    const result = shareExcerpt(full);
    expect(result.source).toBe(intro);

    const mathBody = Array.from({ length: 300 }, (_, i) => `x_{${i}} = ${'a+'.repeat(15)}b`).join(' \\\\\n');
    const mathDoc = `${intro}\n\n$$\n\\begin{aligned}\n${mathBody}\n\\end{aligned}\n$$`;
    const mathResult = shareExcerpt(mathDoc);
    expect(mathResult.source).toBe(intro);
  });

  it('never cuts between a GFM table header and delimiter row, and never leaves a dangling heading', () => {
    const intro = '正文内容。'.repeat(1500); // 6,000 visible chars
    const rows = Array.from({ length: 300 }, (_, i) => `| row-${i} | ${'cell-'.repeat(5)} |`).join('\n');
    const doc = `${intro}\n\n| Name | Value |\n| --- | --- |\n${rows}`;
    const result = shareExcerpt(doc);
    expect(result.source).toContain('| Name | Value |\n| --- | --- |');
    expect(result.source).toContain('| row-0 |');

    const withHeading = `${'正文段落。'.repeat(2380)}\n\n## Trailing Section\n\n${'下文内容。'.repeat(400)}`;
    const headingResult = shareExcerpt(withHeading);
    expect(headingResult.source.endsWith('## Trailing Section')).toBe(false);
    expect(headingResult.source).toBe('正文段落。'.repeat(2380));
  });

  it('never splits UTF-16 surrogate pairs or inline links on single-line inputs and normalizes CRLF', () => {
    const emojis = '🚀'.repeat(12_500);
    const emojiResult = shareExcerpt(emojis);
    expect([...emojiResult.source]).toHaveLength(12_000);
    expect(emojiResult.source.endsWith('\uD83D')).toBe(false);
    expect(emojiResult.total).toBe(12_500);

    const prefix = 'a'.repeat(11_985);
    const linkCut = shareExcerpt(`${prefix} [documentation](https://example.com/very/long/path/that/overflows) tail`);
    expect(linkCut.source).toBe(prefix);

    const crlf = 'Line 1\r\n\r\nLine 2';
    expect(shareExcerpt(crlf).source).toBe('Line 1\n\nLine 2');
  });
});

describe('shareScale', () => {
  it('starts at 2× for portrait and 1.5× for wide when card dimensions fit within limits', () => {
    expect(shareScale(0, 0, false)).toBe(2);
    expect(shareScale(0, 0, true)).toBe(1.5);
    expect(shareScale(480, 1200, false)).toBe(2);
    expect(shareScale(720, 2000, true)).toBe(1.5);
  });

  it('scales down smoothly within MAX_PIXELS_TALL (16384) and MAX_PIXELS_AREA (12M)', () => {
    const narrowMid = shareScale(480, 7000, false);
    expect(narrowMid).toBe(1.88);
    expect(Math.floor(480 * narrowMid) * Math.floor(7000 * narrowMid)).toBeLessThanOrEqual(12_000_000);

    const wideMid = shareScale(720, 8000, true);
    expect(wideMid).toBe(1.44);
    expect(Math.floor(720 * wideMid) * Math.floor(8000 * wideMid)).toBeLessThanOrEqual(12_000_000);

    expect(shareScale(480, 16_384, false)).toBe(1);
    expect(shareScale(720, 16_384, true)).toBe(1);
  });

  it('drops cleanly below 1× without hitting 0 on ultra-tall spans', () => {
    const tallSpan = shareScale(480, 20_000, false);
    expect(tallSpan).toBe(0.81);
    expect(Math.floor(20_000 * tallSpan)).toBeLessThanOrEqual(16_384);
    expect(shareScale(480, 2_000_000, false)).toBe(0.01);
  });
});

describe('prefersWide', () => {
  it('tracks multi-backtick fences and tables outside fences accurately', () => {
    expect(prefersWide('````md\n```js\nshort()\n```\n````')).toBe(false);
    expect(prefersWide(`\`\`\`ts\n${'x'.repeat(61)}\n\`\`\``)).toBe(true);
    expect(prefersWide('| Col A | Col B |\n| --- | --- |\n| 1 | 2 |')).toBe(true);
  });
});
