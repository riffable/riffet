import { describe, expect, it } from 'vitest';
import { decodeSurfaceGrid } from './surface-grid.js';

const indexed = (value: number) => ({ kind: 'indexed', value });
const rgb = (r: number, g: number, b: number) => ({ kind: 'rgb', r, g, b });

describe('decodeSurfaceGrid', () => {
  it('carries the SGR pen across physical rows and resets each attribute independently', () => {
    const grid = decodeSurfaceGrid([
      '\x1b[31;47;1;2;4:3;7mAB',
      'C\x1b[22;24;27;39;49mD\x1b[91;104mE\x1b[mF\x1b[32mG\x1b[0mH',
    ], { cols: 8, rows: 2, styled: true });
    const active = { fg: indexed(1), bg: indexed(7), bold: true, dim: true, underline: true, inverse: true };
    const reset = { fg: 'default', bg: 'default', bold: false, dim: false, underline: false, inverse: false };
    expect(grid.cell(0, 0)?.style).toEqual(active);
    expect(grid.styledRuns(1)).toEqual([
      { start: 0, end: 1, style: active },
      { start: 1, end: 2, style: reset },
      { start: 2, end: 3, style: { ...reset, fg: indexed(9), bg: indexed(12) } },
      { start: 3, end: 4, style: reset },
      { start: 4, end: 5, style: { ...reset, fg: indexed(2) } },
      { start: 5, end: 8, style: reset },
    ]);
    expect(grid.plainText()).toBe('AB\nCDEFGH');
  });

  it('decodes indexed and RGB colors in both SGR syntaxes', () => {
    const grid = decodeSurfaceGrid([
      '\x1b[38;5;214;48:5:19mA\x1b[38:2::1:2:3;48;2;4;5;6mB\x1b[38:2:7:8:9;48;5;23;4;58;2;1;2;7mC\x1b[4:0mD',
    ], { cols: 4, rows: 1, styled: true });
    expect(grid.cell(0, 0)?.style).toMatchObject({ fg: indexed(214), bg: indexed(19) });
    expect(grid.cell(1, 0)?.style).toMatchObject({ fg: rgb(1, 2, 3), bg: rgb(4, 5, 6) });
    expect(grid.cell(2, 0)?.style).toMatchObject({ fg: rgb(7, 8, 9), bg: indexed(23), underline: true, bold: false, dim: false, inverse: false });
    expect(grid.cell(3, 0)?.style.underline).toBe(false);
  });

  it('discards OSC hyperlinks and unterminated control strings without exposing payloads', () => {
    const grid = decodeSurfaceGrid([
      'a\x1b]8;;hidden\x1b\\b\x1b]8;;\x07c\u009d52;hidden',
      'still-hidden\u009cd\x1b]unterminated',
    ], { cols: 5, rows: 2, styled: true });
    expect(grid.plainText()).toBe('abc\nd');
    expect(grid.cell(0, 1)?.char).toBe('d');
  });

  it('maps CJK and combining characters to physical columns and leaves trailing columns blank', () => {
    const grid = decodeSurfaceGrid([
      'A\x1b[32m界\u0301e\u0301B',
      'A\u{20000}B',
      '\u3248\u{1d360}C',
    ], { cols: 8, rows: 3, styled: true });
    expect(grid.row(0)).toEqual({ text: 'A界́éB' });
    expect(grid.cell(1, 0)).toMatchObject({ char: '界́', width: 2, continuation: false, style: { fg: indexed(2) } });
    expect(grid.cell(2, 0)).toMatchObject({ char: '', width: 0, continuation: true, style: { fg: indexed(2) } });
    expect(grid.cell(3, 0)).toMatchObject({ char: 'é', width: 1 });
    expect(grid.cell(4, 0)?.char).toBe('B');
    expect(grid.cell(7, 0)).toMatchObject({ char: ' ', width: 1, style: { fg: 'default' } });
    expect(grid.cell(1, 1)).toMatchObject({ char: '\u{20000}', width: 2 });
    expect(grid.cell(3, 1)?.char).toBe('B');
    expect(grid.cell(0, 2)?.width).toBe(1);
    expect(grid.cell(1, 2)?.width).toBe(2);
  });

  it('marks uncertain geometry for tabs, charset shifts and emoji sequences', () => {
    const grid = decodeSurfaceGrid([
      'A\tB',
      'A\x0eB\x0fC',
      'A\u{1f469}\u200d\u{1f4bb}B',
      'A\u2764\ufe0fB',
      'A界B',
    ], { cols: 12, rows: 5, styled: false });
    expect([0, 1, 2, 3, 4].map(y => grid.row(y)?.geometryUnknown)).toEqual([true, true, true, true, undefined]);
    expect(grid.rowText(0)).toBe('A\tB');
    expect(grid.rowText(1)).toBe('ABC');
  });

  it('decodes plain text with default cell style and no style runs', () => {
    const grid = decodeSurfaceGrid(['\x1b[31mhi\x1b[0m  '], { cols: 4, rows: 1, styled: false });
    expect(grid.styleAvailable).toBe(false);
    expect(grid.rowText(0)).toBe('hi  ');
    expect(grid.cell(0, 0)?.style.fg).toBe('default');
    expect(grid.styledRuns(0)).toEqual([]);
  });

  it('bounds a 1000 by 1000 grid and reports the missing cells', () => {
    const line = 'x'.repeat(1000);
    const grid = decodeSurfaceGrid(Array<string>(1000).fill(line), { cols: 1000, rows: 1000, styled: true, maxCells: 1_000_000 });
    expect(grid).toMatchObject({ cols: 1000, rows: 1000, truncated: true });
    expect(grid.cell(999, 249)?.char).toBe('x');
    expect(grid.cell(0, 250)).toBeUndefined();
    expect(grid.row(999)).toBeUndefined();
    const partial = decodeSurfaceGrid(['12345', '界234'], { cols: 5, rows: 2, styled: false, maxCells: 6 });
    expect(partial.truncated).toBe(true);
    expect(partial.cell(0, 1)).toBeUndefined();
  });

  it('bounds nonprinting input and omits cells without capture evidence', () => {
    const input = '\x1b]8;;' + 'x'.repeat(1024 * 1024);
    const grid = decodeSurfaceGrid([input, 'x'], { cols: 3, rows: 2, styled: true });
    expect(grid.truncated).toBe(true);
    expect(grid.plainText()).toBe('');
    expect(grid.cell(0, 0)).toBeUndefined();
    expect(grid.row(1)).toBeUndefined();

    const sgrFlood = decodeSurfaceGrid(['a' + '\x1b[31m'.repeat(20_000), 'b'], { cols: 3, rows: 2, styled: true });
    expect(sgrFlood.truncated).toBe(true);
    expect(sgrFlood.cell(0, 0)?.char).toBe('a');
    expect(sgrFlood.cell(1, 0)).toBeUndefined();
    expect(sgrFlood.row(1)).toBeUndefined();

    const longPen = decodeSurfaceGrid(['A\x1b[' + '1;'.repeat(70) + '31mB'], { cols: 2, rows: 1, styled: true });
    expect(longPen.truncated).toBe(true);
    expect(longPen.cell(1, 0)).toBeUndefined();

    const missing = decodeSurfaceGrid(['a'], { cols: 3, rows: 2, styled: true });
    expect(missing.truncated).toBe(true);
    expect(missing.row(1)).toBeUndefined();
  });

  it('treats Neutral trigram/digram glyphs as width 1 and marks single-row overflow without truncating the whole grid', () => {
    const grid = decodeSurfaceGrid(['☰⚊A', 'abcdef', 'ok'], { cols: 4, rows: 3, styled: false });
    expect(grid.truncated).toBe(false);
    expect(grid.row(0)).toEqual({ text: '☰⚊A' });
    expect(grid.cell(0, 0)).toMatchObject({ char: '☰', width: 1 });
    expect(grid.cell(1, 0)).toMatchObject({ char: '⚊', width: 1 });
    expect(grid.cell(2, 0)).toMatchObject({ char: 'A', width: 1 });
    expect(grid.row(1)).toEqual({ text: 'abcd', geometryUnknown: true });
    expect(grid.row(2)).toEqual({ text: 'ok' });
  });
});
