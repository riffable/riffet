import { describe, expect, it } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { SearchQuery, search } from '@codemirror/search';
import { codeSearchTheme, countSearchMatches } from './CodeSearchBar';

describe('codeSearchTheme', () => {
  it('compiles cleanly into an EditorState alongside @codemirror/search', () => {
    const state = EditorState.create({
      doc: 'const a = 1;',
      extensions: [codeSearchTheme, search({ top: true, literal: true })],
    });
    expect(state.doc.toString()).toBe('const a = 1;');
  });
});

describe('countSearchMatches', () => {
  const doc = 'const foo = 1;\nconst FOO = foo + foobar;\n// foo';

  it('returns empty summary for blank query', () => {
    const state = EditorState.create({ doc });
    const summary = countSearchMatches(state, new SearchQuery({ search: '', literal: true }));
    expect(summary).toEqual({ total: 0, current: -1, capped: false });
  });

  it('counts matches and identifies the selected match index', () => {
    const secondStart = doc.indexOf('FOO');
    const state = EditorState.create({
      doc,
      selection: EditorSelection.single(secondStart, secondStart + 3),
    });
    const summary = countSearchMatches(state, new SearchQuery({ search: 'foo', literal: true }));
    expect(summary).toEqual({ total: 5, current: 1, capped: false });
  });

  it('respects caseSensitive and wholeWord options', () => {
    const state = EditorState.create({ doc });
    expect(
      countSearchMatches(state, new SearchQuery({ search: 'foo', caseSensitive: true, literal: true })).total,
    ).toBe(4);
    expect(
      countSearchMatches(state, new SearchQuery({ search: 'foo', caseSensitive: true, wholeWord: true, literal: true })).total,
    ).toBe(3);
  });

  it('reports invalid regular expressions without throwing', () => {
    const state = EditorState.create({ doc });
    const summary = countSearchMatches(state, new SearchQuery({ search: '(unclosed', regexp: true, literal: true }));
    expect(summary.total).toBe(0);
    expect(summary.current).toBe(-1);
    expect(summary.error).toBeTruthy();
  });

  it('caps large match counts at the given limit and handles zero-width regex safely', () => {
    const repeated = 'a\n'.repeat(20);
    const state = EditorState.create({ doc: repeated });
    const capped = countSearchMatches(state, new SearchQuery({ search: 'a', literal: true }), 5);
    expect(capped).toEqual({ total: 5, current: -1, capped: true });

    const zeroWidth = countSearchMatches(state, new SearchQuery({ search: '^', regexp: true, literal: true }), 10);
    expect(zeroWidth.total).toBeLessThanOrEqual(10);
    expect(zeroWidth.error).toBeUndefined();
  });
});
