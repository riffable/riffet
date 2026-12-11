import { describe, expect, it } from 'vitest';
import { matchScrolledTailOffset, matchWrappedRows, wipeOwnedComposer } from './surface-draft.js';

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
});
