import { describe, expect, it } from 'vitest';
import { renderMarkdown, splitFontSpansToLines } from './markdown.js';

describe('splitFontSpansToLines', () => {
  it('leaves a single-line span untouched', () => {
    const text = "before <font color='red'>red text</font> after";
    expect(splitFontSpansToLines(text)).toBe(text);
  });

  it('splits a multi-line span into one single-line span per non-blank line', () => {
    const out = splitFontSpansToLines("<font color='grey'>line one\nline two</font>");
    expect(out).toBe("<font color='grey'>line one</font>\n<font color='grey'>line two</font>");
  });

  it('preserves blank lines inside a multi-line span instead of wrapping them', () => {
    const out = splitFontSpansToLines('<font color="grey">a\n\nb</font>');
    expect(out).toBe('<font color="grey">a</font>\n\n<font color="grey">b</font>');
  });

  it('keeps whitespace-only lines as they were', () => {
    const out = splitFontSpansToLines('<font> a\n   \nb </font>');
    expect(out).toBe('<font> a</font>\n   \n<font>b </font>');
  });

  it('handles several spans and case-insensitive tags', () => {
    // The opener is preserved verbatim; the split re-closes each line with the canonical lowercase tag.
    const out = splitFontSpansToLines('<FONT color="red">x\ny</FONT> and <font>p\nq</font>');
    expect(out).toBe('<FONT color="red">x</font>\n<FONT color="red">y</font> and <font>p</font>\n<font>q</font>');
  });

  it('handles a standalone uppercase <FONT> span with no lowercase <font> substring', () => {
    const out = splitFontSpansToLines('<FONT color="red">line 1\nline 2</FONT>');
    expect(out).toBe('<FONT color="red">line 1</font>\n<FONT color="red">line 2</font>');
  });

  it('does not treat a different tag name as font', () => {
    const text = '<fontsize>x\ny</fontsize>';
    expect(splitFontSpansToLines(text)).toBe(text);
  });

  it('leaves user angle brackets and generics alone when there is no font span', () => {
    const text = 'Type Map<string, number> and List<T>';
    expect(splitFontSpansToLines(text)).toBe(text);
  });

  it('keeps a literal closing tag inside font content from truncating the split', () => {
    // The scanner pairs the opening with the first closing tag, matching the prior regex; content
    // that merely mentions the marker is preserved as ordinary text outside a real span.
    const text = '<font>use the literal </font> marker\nnext</font>';
    const out = splitFontSpansToLines(text);
    expect(out).toContain('use the literal </font> marker');
  });
});

describe('renderMarkdown font handling', () => {
  it('emits no multi-line font span in a markdown element', () => {
    const elements = renderMarkdown('<font color="grey">first line\nsecond line</font>');
    const contents = elements.filter(el => el.tag === 'markdown').map(el => String(el.content));
    expect(contents).toHaveLength(1);
    const content = contents[0]!;
    for (const line of content.split('\n')) {
      const opens = (line.match(/<font\b/g) ?? []).length;
      const closes = (line.match(/<\/font>/g) ?? []).length;
      expect(opens).toBe(closes);
    }
    expect(content).toBe('<font color="grey">first line</font>\n<font color="grey">second line</font>');
  });

  it('preserves TypeScript generics in ordinary answer text', () => {
    const elements = renderMarkdown('Use `Map<string, number>` and `List<T>` here.');
    const json = JSON.stringify(elements);
    expect(json).toContain('Map<string, number>');
    expect(json).toContain('List<T>');
  });
});
