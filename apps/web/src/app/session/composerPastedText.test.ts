import { describe, expect, it } from 'vitest';
import {
  countLines,
  createPastedTextCard,
  joinPastedTextCards,
  pastedTextTitle,
  shouldCollapsePasteToCard,
  updatePastedTextCard,
} from './composerPastedText';

describe('composerPastedText', () => {
  it('collapses long pastes (>= 12 lines or >= 600 chars) outside fullscreen only', () => {
    const elevenLines = Array.from({ length: 11 }, (_, i) => `line ${i + 1}`).join('\n');
    const twelveLines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n');
    const longSingleLine = 'a'.repeat(600);

    expect(shouldCollapsePasteToCard(elevenLines, { fullscreen: false })).toBe(false);
    expect(shouldCollapsePasteToCard(twelveLines, { fullscreen: false })).toBe(true);
    expect(shouldCollapsePasteToCard(longSingleLine, { fullscreen: false })).toBe(true);
    expect(shouldCollapsePasteToCard(twelveLines, { fullscreen: true })).toBe(false);
    expect(shouldCollapsePasteToCard(longSingleLine, { fullscreen: true })).toBe(false);
  });

  it('extracts a clean first-line title and counts lines accurately', () => {
    const card = createPastedTextCard('\n  Error: ECONNREFUSED 127.0.0.1:4337  \r\n  at connect\r\n', 'p1');
    expect(card.title).toBe('Error: ECONNREFUSED 127.0.0.1:4337');
    expect(card.lines).toBe(4);
    expect(card.bytes).toBeGreaterThan(20);
    expect(countLines('')).toBe(0);
    expect(pastedTextTitle('   \n\t\n')).toBe('');

    const updated = updatePastedTextCard(card, 'single line');
    expect(updated.lines).toBe(1);
    expect(updated.title).toBe('single line');
  });

  it('joins pasted text cards with the typed prompt body cleanly', () => {
    const c1 = createPastedTextCard('stack trace line 1\nline 2', 'c1');
    const c2 = createPastedTextCard('extra context', 'c2');
    expect(joinPastedTextCards([c1, c2], '帮我排查这个报错')).toBe('帮我排查这个报错\n\nstack trace line 1\nline 2\n\nextra context');
    expect(joinPastedTextCards([c1], '   ')).toBe('stack trace line 1\nline 2');
    expect(joinPastedTextCards([], 'hello')).toBe('hello');
  });
});
