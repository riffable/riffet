import { describe, expect, it } from 'vitest';
import { Compartment, EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { history, historyField } from '@codemirror/commands';
import { foldable } from '@codemirror/language';
import { codeFoldingExtension, computeFoldRange } from './codeFolding';
import { findColorsInLine } from './codeDecorations';
import { changeGutter, computeChangeHunks, readChangeHunks } from './codeGutters';
import { editorSessions } from './editorSessions';

function foldAtLine(doc: string, lineNumber: number, path?: string): { from: number; to: number } | null {
  const state = EditorState.create({
    doc,
    extensions: [codeFoldingExtension({ unfold: 'Unfold', ...(path ? { path } : {}) })],
  });
  const line = state.doc.line(lineNumber);
  return foldable(state, line.from, line.to);
}

describe('codeFolding', () => {
  describe('XML / HTML tag folding', () => {
    it('folds nested same-name XML tags with namespaces accurately', () => {
      const xml = [
        '<androidx.constraintlayout.widget.ConstraintLayout',
        '    xmlns:android="http://schemas.android.com/apk/res/android"',
        '    android:layout_width="match_parent">',
        '    <LinearLayout android:orientation="vertical">',
        '        <LinearLayout android:orientation="horizontal">',
        '            <TextView android:text="inner" />',
        '        </LinearLayout>',
        '    </LinearLayout>',
        '</androidx.constraintlayout.widget.ConstraintLayout>',
      ].join('\n');

      const state = EditorState.create({ doc: xml });

      // Outer namespaced tag (multi-line opening tag) folds up to outer closing tag.
      const outerRange = foldAtLine(xml, 1, 'layout/activity_main.xml');
      expect(outerRange).not.toBeNull();
      expect(outerRange!.from).toBe(state.doc.line(1).to);
      expect(state.doc.sliceString(outerRange!.to)).toBe('</androidx.constraintlayout.widget.ConstraintLayout>');

      // Outer LinearLayout matches line 8, skipping nested LinearLayout on lines 5..7.
      const outerLinear = foldAtLine(xml, 4, 'layout/activity_main.xml');
      expect(outerLinear).not.toBeNull();
      expect(state.doc.lineAt(outerLinear!.to).number).toBe(8);

      // Inner LinearLayout matches line 7.
      const innerLinear = foldAtLine(xml, 5, 'layout/activity_main.xml');
      expect(innerLinear).not.toBeNull();
      expect(state.doc.lineAt(innerLinear!.to).number).toBe(7);

      // Single-line self-closing TextView is not foldable.
      expect(foldAtLine(xml, 6, 'layout/activity_main.xml')).toBeNull();
    });

    it('folds multi-line self-closing attribute tags', () => {
      const xml = [
        '<ImageView',
        '    android:id="@+id/avatar"',
        '    android:layout_width="48dp"',
        '    android:layout_height="48dp" />',
        '<TextView android:text="ok" />',
      ].join('\n');

      const state = EditorState.create({ doc: xml });
      const range = foldAtLine(xml, 1, 'layout/item.xml');
      expect(range).not.toBeNull();
      expect(range!.from).toBe(state.doc.line(1).to);
      expect(state.doc.sliceString(range!.to, range!.to + 2)).toBe('/>');
    });

    it('restricts XML tag folding to markup extensions and skips non-tag lines without slicing', () => {
      const codeWithAngles = [
        'const a = foo<Bar>',
        '  + 1',
        '</Bar>',
      ].join('\n');
      expect(foldAtLine(codeWithAngles, 1, 'src/sample.ts')).toBeNull();
      expect(foldAtLine(codeWithAngles, 1, 'src/Sample.kt')).toBeNull();
      expect(foldAtLine(codeWithAngles, 1)).toBeNull();

      const jsx = [
        'return (',
        '  <Panel title="demo">',
        '    <span>ok</span>',
        '  </Panel>',
        ');',
      ].join('\n');
      const jsxRange = foldAtLine(jsx, 2, 'src/App.tsx');
      expect(jsxRange).not.toBeNull();

      const bareXml = [
        '<Panel>',
        '  <Item />',
        '</Panel>',
      ].join('\n');
      expect(foldAtLine(bareXml, 1)).not.toBeNull();
    });
  });

  describe('region folding', () => {
    it('folds // region and // #region including nested regions', () => {
      const code = [
        '// region Outer',
        '// #region Inner',
        'const a = 1;',
        '// #endregion',
        'const b = 2;',
        '// endregion',
      ].join('\n');

      const state = EditorState.create({ doc: code });
      const outer = foldAtLine(code, 1, 'sample.ts');
      expect(outer).toEqual({ from: state.doc.line(1).to, to: state.doc.line(6).to });

      const inner = foldAtLine(code, 2, 'sample.ts');
      expect(inner).toEqual({ from: state.doc.line(2).to, to: state.doc.line(4).to });
    });

    it('folds # region and <!-- region --> markers', () => {
      const py = ['# region Helpers', 'def f():', '    return 1', '# endregion'].join('\n');
      const pyState = EditorState.create({ doc: py });
      expect(foldAtLine(py, 1, 'a.py')).toEqual({ from: pyState.doc.line(1).to, to: pyState.doc.line(4).to });

      const html = ['<!-- region Header -->', '<header>Hi</header>', '<!-- endregion -->'].join('\n');
      const htmlState = EditorState.create({ doc: html });
      expect(foldAtLine(html, 1, 'a.html')).toEqual({ from: htmlState.doc.line(1).to, to: htmlState.doc.line(3).to });
    });
  });

  describe('parenthesis and bracket multi-line folding', () => {
    it('folds multi-line () parameter lists and [] arrays', () => {
      const kt = [
        'Column(',
        '    modifier = Modifier.fillMaxSize(),',
        '    verticalArrangement = Arrangement.Center,',
        ') {',
        '    Text("hello")',
        '}',
      ].join('\n');

      const ktState = EditorState.create({ doc: kt });
      const paren = foldAtLine(kt, 1, 'Screen.kt');
      expect(paren).not.toBeNull();
      expect(ktState.doc.sliceString(paren!.from - 1, paren!.from)).toBe('(');
      expect(ktState.doc.sliceString(paren!.to, paren!.to + 1)).toBe(')');
      expect(ktState.doc.lineAt(paren!.to).number).toBe(4);

      const json = [
        '{',
        '  "items": [',
        '    "alpha",',
        '    "beta"',
        '  ]',
        '}',
      ].join('\n');
      const jsonState = EditorState.create({ doc: json });
      const arr = foldAtLine(json, 2, 'data.json');
      expect(arr).not.toBeNull();
      expect(jsonState.doc.sliceString(arr!.from - 1, arr!.from)).toBe('[');
      expect(jsonState.doc.sliceString(arr!.to, arr!.to + 1)).toBe(']');
      expect(jsonState.doc.lineAt(arr!.to).number).toBe(5);
    });
  });

  describe('indentation block folding', () => {
    it('folds Python functions and nested blocks without trailing blank lines', () => {
      const py = [
        'def greet(name):',
        '    if name:',
        '        print(name)',
        '    return True',
        '',
        'def other():',
        '    pass',
      ].join('\n');

      const state = EditorState.create({ doc: py });
      const fnFold = foldAtLine(py, 1, 'app.py');
      expect(fnFold).toEqual({ from: state.doc.line(1).to, to: state.doc.line(4).to });

      const ifFold = foldAtLine(py, 2, 'app.py');
      expect(ifFold).toEqual({ from: state.doc.line(2).to, to: state.doc.line(3).to });

      // Brace-scoped files do not trigger indentation folding.
      expect(computeFoldRange(state, state.doc.line(1).from, state.doc.line(1).to, 'app.ts')).toBeNull();
    });

    it('folds YAML mappings by indentation', () => {
      const yml = [
        'services:',
        '  web:',
        '    image: node:22',
        '    ports:',
        '      - 3000:3000',
        'volumes:',
        '  data: {}',
      ].join('\n');

      const state = EditorState.create({ doc: yml });
      expect(foldAtLine(yml, 1, 'docker-compose.yml')).toEqual({ from: state.doc.line(1).to, to: state.doc.line(5).to });
      expect(foldAtLine(yml, 2, 'docker-compose.yml')).toEqual({ from: state.doc.line(2).to, to: state.doc.line(5).to });
      expect(foldAtLine(yml, 4, 'docker-compose.yml')).toEqual({ from: state.doc.line(4).to, to: state.doc.line(5).to });
    });
  });
});

describe('codeDecorations.findColorsInLine', () => {
  it('parses #RGB and #RRGGBB hex colors', () => {
    const matches = findColorsInLine('border: 1px solid #f0A; background: #1A2B3C;', 'styles.css');
    expect(matches).toEqual([
      { from: 18, to: 22, raw: '#f0A', cssColor: '#f0a' },
      { from: 36, to: 43, raw: '#1A2B3C', cssColor: '#1a2b3c' },
    ]);
  });

  it('interprets 8-digit hex as Android #AARRGGBB in .kt/.java/.xml files', () => {
    const xmlMatches = findColorsInLine('<color name="scrim">#801A2B3C</color>', 'res/values/colors.xml');
    expect(xmlMatches).toEqual([
      { from: 20, to: 29, raw: '#801A2B3C', cssColor: '#1a2b3c80' },
    ]);

    const ktMatches = findColorsInLine('val hex = "#FF112233"', 'Theme.kt');
    expect(ktMatches).toEqual([
      { from: 11, to: 20, raw: '#FF112233', cssColor: '#112233ff' },
    ]);
  });

  it('interprets 8-digit hex as CSS #RRGGBBAA in .css/.ts/.tsx/.html files', () => {
    const cssMatches = findColorsInLine('color: #1A2B3C80;', 'theme.css');
    expect(cssMatches).toEqual([
      { from: 7, to: 16, raw: '#1A2B3C80', cssColor: '#1a2b3c80' },
    ]);

    const tsxMatches = findColorsInLine("const tint = '#112233AA';", 'Card.tsx');
    expect(tsxMatches).toEqual([
      { from: 14, to: 23, raw: '#112233AA', cssColor: '#112233aa' },
    ]);
  });

  it('parses 0xAARRGGBB Kotlin/Java color literals and ignores non-colors', () => {
    const ktMatches = findColorsInLine('val brand = Color(0xFF1A2B3C) // #define not-a-color 0x123456789', 'Palette.kt');
    expect(ktMatches).toEqual([
      { from: 18, to: 28, raw: '0xFF1A2B3C', cssColor: '#1a2b3cff' },
    ]);

    const longMatch = findColorsInLine('val overlay = Color(0x80AABBCCL)', 'Palette.kt');
    expect(longMatch).toEqual([
      { from: 20, to: 30, raw: '0x80AABBCC', cssColor: '#aabbcc80' },
    ]);
  });
});

describe('codeGutters.computeChangeHunks', () => {
  it('computes added, modified, and deleted hunks with exact GitLineChange ranges', () => {
    const baseline = [
      'line 1',
      'line 2',
      'line 3',
      'line 4',
      'line 5',
      'line 6',
      'line 7',
      'line 8',
      'line 9',
      'line 10',
      'line 11',
    ].join('\n');

    const modifiedDoc = [
      'line 1',
      'line 2 updated',
      'line 3',
      'line 4',
      'line 4.5 added',
      'line 5',
      'line 6',
      'line 7',
      'line 8',
      'line 10',
      'line 11',
    ].join('\n');

    const hunks = computeChangeHunks(baseline, modifiedDoc);
    expect(hunks).toHaveLength(3);

    // 1. Modified line 2 (0-based [1, 2) -> [1, 2))
    expect(hunks[0]).toEqual({
      kind: 'modified',
      beforeLines: ['line 2'],
      afterLines: ['line 2 updated'],
      change: { before: [1, 2], after: [1, 2] },
      startLine: 2,
      endLine: 2,
    });

    // 2. Added line 5 (0-based [4, 4) -> [4, 5))
    expect(hunks[1]).toEqual({
      kind: 'added',
      beforeLines: [],
      afterLines: ['line 4.5 added'],
      change: { before: [4, 4], after: [4, 5] },
      startLine: 5,
      endLine: 5,
    });

    // 3. Deleted "line 9" (0-based [8, 9) -> [9, 9)), anchored on line 10 ("line 10")
    expect(hunks[2]).toEqual({
      kind: 'deleted',
      beforeLines: ['line 9'],
      afterLines: [],
      change: { before: [8, 9], after: [9, 9] },
      startLine: 10,
      endLine: 10,
    });
  });

  it('returns an empty list when baseline and document match', () => {
    expect(computeChangeHunks('a\nb\nc', 'a\r\nb\r\nc')).toEqual([]);
  });

  it('caches hunks in changeGutter StateField and exposes them via readChangeHunks', () => {
    const compartment = new Compartment();
    const state = EditorState.create({
      doc: 'a\nb modified\nc',
      extensions: [compartment.of(changeGutter('a\nb\nc'))],
    });
    expect(readChangeHunks(state)).toEqual([
      {
        kind: 'modified',
        beforeLines: ['b'],
        afterLines: ['b modified'],
        change: { before: [1, 2], after: [1, 2] },
        startLine: 2,
        endLine: 2,
      },
    ]);

    const reverted = state.update({ changes: { from: 2, to: 12, insert: 'b' } }).state;
    expect(readChangeHunks(reverted)).toEqual([]);

    const reconfigured = reverted.update({ effects: compartment.reconfigure(changeGutter('a\nx\nc')) }).state;
    expect(readChangeHunks(reconfigured)).toHaveLength(1);
    expect(readChangeHunks(reconfigured)[0]!.beforeLines).toEqual(['x']);

    const cleared = reconfigured.update({ effects: compartment.reconfigure(changeGutter(undefined)) }).state;
    expect(readChangeHunks(cleared)).toEqual([]);
  });
});

describe('editorSessions scroll preservation on detached DOM unmount', () => {
  it('preserves explicit pre-detach scroll offsets even when scrollDOM reports 0 after detachment', () => {
    const doc = 'line1\nline2\nline3\n';
    const state = EditorState.create({ doc, extensions: [history()] });
    const detachedView = {
      state,
      scrollDOM: { scrollTop: 0, scrollLeft: 0 },
    } as unknown as EditorView;

    const key = 'main:0\0proj-1\0src/Test.kt';
    editorSessions.save(key, detachedView, { history: historyField }, { scrollTop: 2480, scrollLeft: 16 });
    const restored = editorSessions.take(key, doc);
    expect(restored).toBeDefined();
    expect(restored?.scrollTop).toBe(2480);
    expect(restored?.scrollLeft).toBe(16);
  });
});
