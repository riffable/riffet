import { describe, expect, it } from 'vitest';
import type { NativeActivity, NativeContextCommandResult } from '@contracts';
import { buildColoredCategories, buildContextGrid, hasStructuredCommandResult } from './CommandResults';

const sampleReport: NativeContextCommandResult = {
  model: 'gemini-4-neon',
  used: 222_800,
  size: 922_000,
  percent: 24,
  estimated: true,
  autoCompact: { tokens: 922_000, note: 'default for an unrecognized model' },
  categories: [
    { id: 'system_prompt', label: 'System prompt', tokens: 1_700, percent: 0.2, role: 'used' },
    { id: 'system_tools', label: 'System tools', tokens: 13_900, percent: 1.5, role: 'used' },
    { id: 'messages', label: 'Messages', tokens: 195_100, percent: 21.2, role: 'used' },
    { id: 'free_space', label: 'Free space', tokens: 666_200, percent: 72.3, role: 'free' },
    { id: 'autocompact_buffer', label: 'Autocompact buffer', tokens: 33_000, percent: 3.6, role: 'buffer' },
  ],
};

describe('CommandResults helpers', () => {
  it('detects structured command results safely', () => {
    const base: NativeActivity = {
      id: 'claude:local:1',
      kind: 'local_command',
      status: 'completed',
      title: '/context',
    };
    expect(hasStructuredCommandResult(base)).toBe(false);
    expect(hasStructuredCommandResult({ ...base, command: { name: 'context' } })).toBe(false);
    expect(hasStructuredCommandResult({ ...base, command: { name: 'context', result: { kind: 'context' } } })).toBe(false);
    expect(hasStructuredCommandResult({
      ...base,
      command: { name: 'context', result: { kind: 'context', context: sampleReport } },
    })).toBe(true);
    expect(hasStructuredCommandResult({
      ...base,
      command: { name: 'cost', result: { kind: 'cost', cost: { totalCostText: '$1.23', models: [] } } },
    })).toBe(true);
    expect(hasStructuredCommandResult({
      ...base,
      command: { name: 'cost', result: { kind: 'cost' } },
    })).toBe(false);
  });

  it('builds a deterministic 100-cell grid with soft sub-1% cells, free middle, and tail buffer', () => {
    const colored = buildColoredCategories(sampleReport);
    const cells = buildContextGrid(sampleReport, colored);
    expect(cells).toHaveLength(100);
    // First cell is system_prompt (0.18% < 0.5%) -> soft fill
    expect(cells[0]).toMatchObject({ id: 'system_prompt', role: 'used', soft: true });
    // Tail cells are autocompact_buffer (~3.6% -> 4 cells)
    expect(cells.slice(-4).every((cell) => cell.role === 'buffer' && cell.id === 'autocompact_buffer')).toBe(true);
    // Used cells precede free cells which precede buffer cells
    const firstFree = cells.findIndex((cell) => cell.role === 'free');
    const firstBuffer = cells.findIndex((cell) => cell.role === 'buffer');
    expect(firstFree).toBeGreaterThan(0);
    expect(firstBuffer).toBeGreaterThan(firstFree);
    expect(cells.slice(firstFree, firstBuffer).every((cell) => cell.role === 'free')).toBe(true);
  });

  it('never exceeds 100 cells even when categories exceed window size', () => {
    const overloaded: NativeContextCommandResult = {
      used: 250_000,
      size: 100_000,
      categories: [
        { id: 'messages', label: 'Messages', tokens: 240_000, role: 'used' },
        { id: 'autocompact_buffer', label: 'Autocompact buffer', tokens: 10_000, role: 'buffer' },
      ],
    };
    const cells = buildContextGrid(overloaded, buildColoredCategories(overloaded));
    expect(cells).toHaveLength(100);
    expect(cells.slice(-10).every((cell) => cell.role === 'buffer')).toBe(true);
    expect(cells.slice(0, 90).every((cell) => cell.role === 'used')).toBe(true);
  });
});
