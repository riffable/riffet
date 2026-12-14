import { describe, expect, it } from 'vitest';
import type { RowContent } from '../../../../packages/timeline/src/rows.js';
import { fitRow } from './budget.js';

const toolRow = (content: Record<string, unknown>[]) => ({
  key: 'tool:1', pos: 1, turn: 't', kind: 'tool',
  event: { type: 'tool_call', sourceIds: ['e'], createdAt: '', data: { sessionUpdate: 'tool_call_update', toolCallId: '1', status: 'completed', content } },
}) as unknown as RowContent;

const diffsOf = (row: RowContent) => (row.event.data.content as Record<string, unknown>[]).filter(item => item.type === 'diff');

describe('fitRow diffs', () => {
  it('keeps hunks whole, shows every file and counts what it leaves out', () => {
    // A command that rewrote one line in many places of many files: far over the diff allowance.
    const hunk = (file: number, at: number) => ({
      type: 'diff', path: `/repo/f${file}.ts`, status: 'modified', observed: true, lineOffset: at,
      oldText: `${'ctx '.repeat(60)}\nold call ${at}\n${'ctx '.repeat(60)}`, newText: `${'ctx '.repeat(60)}\nnew call ${at}\n${'ctx '.repeat(60)}`,
    });
    const content = Array.from({ length: 12 }, (_, file) => Array.from({ length: 6 }, (_, n) => hunk(file, n * 100))).flat();
    const fitted = fitRow(toolRow(content), 's', () => 'h').row;
    expect(fitted.truncated).toBeDefined();
    const diffs = diffsOf(fitted);
    for (const item of diffs) expect(item.omittedHunks || (item.oldText && item.newText)).toBeTruthy();
    for (let file = 0; file < 12; file += 1) {
      const own = diffs.filter(item => item.path === `/repo/f${file}.ts`);
      expect(own[0]).toMatchObject({ lineOffset: 0, oldText: content[file * 6]!.oldText });
      const shown = own.filter(item => !item.omittedHunks).length;
      const omitted = own.find(item => item.omittedHunks);
      expect(shown + Number(omitted?.omittedHunks ?? 0)).toBe(6);
      if (omitted) expect(omitted).toMatchObject({ added: omitted.omittedHunks, removed: omitted.omittedHunks, status: 'modified' });
    }
  });

  it('previews a hunk too large for the allowance by its first lines and keeps its counts', () => {
    const body = Array.from({ length: 3000 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n');
    const [item] = diffsOf(fitRow(toolRow([{ type: 'diff', path: '/repo/big.ts', oldText: '', newText: body, status: 'created' }]), 's', () => 'h').row);
    expect(item).toMatchObject({ clipped: true, added: 3000, removed: 0, status: 'created' });
    expect(body.startsWith(String(item!.newText))).toBe(true);
    expect(String(item!.newText).endsWith('x')).toBe(true);
  });

  it('previews a large file beside many small ones instead of leaving it out', () => {
    const body = Array.from({ length: 500 }, (_, i) => `line ${i} ${'y'.repeat(30)}`).join('\n');
    const small = Array.from({ length: 100 }, (_, n) => ({ type: 'diff', path: '/repo/small.ts', lineOffset: n * 50, oldText: `a${n} ${'z'.repeat(190)}`, newText: `b${n} ${'z'.repeat(190)}` }));
    const diffs = diffsOf(fitRow(toolRow([{ type: 'diff', path: '/repo/big.ts', oldText: '', newText: body, status: 'created', trailingLines: 9 }, ...small]), 's', () => 'h').row);
    const big = diffs.filter(item => item.path === '/repo/big.ts');
    expect(big).toHaveLength(1);
    expect(big[0]).toMatchObject({ clipped: true, added: 500 });
    expect(big[0]).not.toHaveProperty('trailingLines');
    expect(diffs.filter(item => item.path === '/repo/small.ts' && !item.omittedHunks).length).toBeGreaterThan(1);
  });
});
