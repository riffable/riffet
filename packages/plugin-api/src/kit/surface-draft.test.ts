import { describe, expect, it } from 'vitest';
import { matchGridWrappedRows, matchScrolledTailOffset, matchWrappedRows, wipeOwnedComposer } from './surface-draft.js';
import { decodeSurfaceGrid, type CellGrid, type CellGridRow } from './surface-grid.js';
import type { SurfaceComposer } from './surface.js';

describe('matchWrappedRows', () => {
  it('matches wrapped rows across word-wrap spaces and explicit newlines while rejecting mismatches', () => {
    expect(matchWrappedRows(['hello', 'world'], 'hello world')).toBe(true);
    expect(matchWrappedRows(['line one', 'line two'], 'line one   \nline two')).toBe(true);
    expect(matchWrappedRows(['abcdef', 'ghij'], 'abcdefghij')).toBe(true);
    expect(matchWrappedRows(['hello', 'worl'], 'hello world')).toBe(false);
    expect(matchWrappedRows(['hello'], 'hello world')).toBe(false);
    expect(matchWrappedRows([], '')).toBe(false);
  });
});

describe('matchGridWrappedRows', () => {
  function gridWithSoftWrap(lines: readonly string[], cols: number, softWrappedRows: ReadonlySet<number>): CellGrid {
    const base = decodeSurfaceGrid(lines, { cols, rows: lines.length, styled: false });
    return {
      cols: base.cols,
      rows: base.rows,
      styleAvailable: base.styleAvailable,
      truncated: base.truncated,
      row(y): CellGridRow | undefined {
        const inner = base.row(y);
        if (!inner) return undefined;
        return { ...inner, softWrapped: softWrappedRows.has(y) };
      },
      cell: (x, y) => base.cell(x, y),
      rowText: y => base.rowText(y),
      styledRuns: y => base.styledRuns(y),
      plainText: () => base.plainText(),
    };
  }

  const composer = (cols: number, rows: number): SurfaceComposer => ({
    left: 0, right: cols, top: 0, bottom: rows,
    input: { left: 2, right: cols, top: 0, bottom: rows },
    continuationLeft: 2,
  });

  it('uses native softWrapped rows to join physical lines and rejects explicit newlines across soft wraps', () => {
    // Mid-word wrap: 8 editable cols per row ("abcdefgh" + "ij")
    const midWord = gridWithSoftWrap(['> abcdefgh', '  ij'], 10, new Set([0]));
    expect(matchGridWrappedRows(midWord, composer(10, 2), 'abcdefghij')).toBe(true);
    expect(matchGridWrappedRows(midWord, composer(10, 2), 'abcdefgh\nij')).toBe(false);

    // Trailing space preserved across soft-wrap boundary ("hello " + " world" -> "hello  world")
    const doubleSpace = gridWithSoftWrap(['> hello ', '   world'], 8, new Set([0]));
    expect(matchGridWrappedRows(doubleSpace, composer(8, 2), 'hello  world')).toBe(true);
    expect(matchGridWrappedRows(doubleSpace, composer(8, 2), 'hello world')).toBe(false);

    // Wide CJK wrap leaving 1 padding blank cell at the right edge of the soft-wrapped row
    const cjkWrap = gridWithSoftWrap(['> abcd ', '  界x'], 7, new Set([0]));
    expect(matchGridWrappedRows(cjkWrap, composer(7, 2), 'abcd界x')).toBe(true);

    // Mixed soft-wrap followed by an explicit newline
    const mixed = gridWithSoftWrap(['> abcdefgh', '  ij', '  second'], 10, new Set([0]));
    expect(matchGridWrappedRows(mixed, composer(10, 3), 'abcdefghij\nsecond')).toBe(true);
    expect(matchGridWrappedRows(mixed, composer(10, 3), 'abcdefghij second')).toBe(true);

    // Fallback to matchWrappedRows when softWrapped is absent (legacy tmux capture)
    const legacy = decodeSurfaceGrid(['> hello', '  world'], { cols: 10, rows: 2, styled: false });
    expect(matchGridWrappedRows(legacy, composer(10, 2), 'hello world')).toBe(true);
    expect(matchGridWrappedRows(legacy, composer(10, 2), 'hello\nworld')).toBe(true);
  });
});

describe('matchScrolledTailOffset', () => {
  it('locates the start offset backward across word wraps and newlines', () => {
    const text = 'hidden prefix\n\nfirst visible\nsecond   \nwrap one   wrap two';
    expect(matchScrolledTailOffset(['', 'first visible', 'second', 'wrap one', 'wrap two'], text)).toBe('hidden prefix\n'.length);
    expect(matchScrolledTailOffset(['wrap one', 'wrap two'], text)).toBe(text.indexOf('wrap one'));
  });

  it('rejects mismatches and a leading empty row not preceded by a newline', () => {
    expect(matchScrolledTailOffset(['', 'tail'], 'prefix tail')).toBeUndefined();
    expect(matchScrolledTailOffset(['wrong', 'tail'], 'prefix\ntail')).toBeUndefined();
    expect(matchScrolledTailOffset(['', 'tail'], 'tail')).toBeUndefined();
  });
});

describe('wipeOwnedComposer', () => {
  it('re-checks isEmpty, mayErase, and abortCheck before each key and stops on stall', async () => {
    const keys: string[] = [];
    const control = { keys: async (pressed: string[]) => { keys.push(...pressed); } };

    // Already empty: no keys pressed.
    await expect(wipeOwnedComposer({
      control,
      read: async () => ({ draftText: '' }),
      isEmpty: sample => !sample.draftText,
      mayErase: () => true,
      keyPauseMs: 0,
    })).resolves.toEqual({ cleared: true, aborted: false });
    expect(keys).toEqual([]);

    // Mid-sequence mayErase failure stops before the next key.
    let draft = 'ab';
    let owned = true;
    await expect(wipeOwnedComposer({
      control: {
        keys: async pressed => {
          keys.push(...pressed);
          draft = 'foreign';
          owned = false;
        },
      },
      read: async () => ({ draftText: draft }),
      isEmpty: sample => !sample.draftText,
      mayErase: () => owned,
      keyPauseMs: 0,
    })).resolves.toEqual({ cleared: false, aborted: false });
    expect(keys).toEqual(['C-u']);

    // Abort mid-sequence returns aborted: true.
    keys.length = 0;
    let aborted = false;
    await expect(wipeOwnedComposer({
      control: {
        keys: async pressed => {
          keys.push(...pressed);
          aborted = true;
        },
      },
      read: async () => ({ draftText: 'remaining' }),
      isEmpty: () => false,
      mayErase: () => true,
      abortCheck: () => aborted,
      keyPauseMs: 0,
    })).resolves.toEqual({ cleared: false, aborted: true });
    expect(keys).toEqual(['C-u']);

    // Stalled rounds stop after maxStalls instead of burning all maxRounds.
    keys.length = 0;
    await expect(wipeOwnedComposer({
      control,
      read: async () => ({ reading: { draftText: 'stuck' } }),
      isEmpty: () => false,
      mayErase: () => true,
      keys: ['C-u', 'BSpace'],
      keyPauseMs: 0,
      maxRounds: 10,
      maxStalls: 2,
    })).resolves.toEqual({ cleared: false, aborted: false });
    expect(keys).toEqual(['C-u', 'BSpace', 'C-u', 'BSpace']);
  });

  it('rejects C-c by default and wakes immediately when wake fires instead of waiting full afterKeyWaitMs', async () => {
    const control = { keys: async () => {} };
    await expect(wipeOwnedComposer({
      control,
      read: async () => ({ draftText: 'abc' }),
      isEmpty: s => !s.draftText,
      mayErase: () => true,
      keys: ['C-c'],
      keyPauseMs: 0,
    })).rejects.toThrow(/forbids C-c/i);

    await expect(wipeOwnedComposer({
      control,
      read: async () => ({ draftText: '' }),
      isEmpty: s => !s.draftText,
      mayErase: () => true,
      keys: ['C-c'],
      forbidCtrlC: false,
      keyPauseMs: 0,
    })).resolves.toEqual({ cleared: true, aborted: false });

    let draft = 'hello';
    let wakeListener: (() => void) | undefined;
    let unregistered = false;
    const startedAt = Date.now();
    const res = await wipeOwnedComposer({
      control: {
        keys: async () => {
          setTimeout(() => {
            draft = '';
            wakeListener?.();
          }, 5);
        },
      },
      read: async () => ({ draftText: draft }),
      isEmpty: s => !s.draftText,
      mayErase: () => true,
      wake: listener => {
        wakeListener = listener;
        return () => { unregistered = true; };
      },
      afterKeyWaitMs: 2_000,
    });
    expect(res).toEqual({ cleared: true, aborted: false });
    expect(unregistered).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(500);
  });
});
