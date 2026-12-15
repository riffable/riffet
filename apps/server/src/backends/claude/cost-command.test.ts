import { describe, expect, it } from 'vitest';
import { formatCostCommandSummary, parseClaudeCostCommand } from './cost-command.js';

const FULL_COST_OUTPUT = [
  '\u001b[2mTotal cost:            $1.23 (at your organization\'s configured rates)\u001b[22m',
  'Total duration (API):  2m 15s',
  'Total duration (wall): 14m 3s',
  'Total code changes:    42 lines added, 1 line removed',
  'Usage by model:',
  '        claude-opus-5-5:  12.3k input, 4.5k output, 180.2k cache read, 21.4k cache write, 2 web search ($1.15)',
  '        claude-haiku-5-5:  850 input, 210 output, 0 cache read, 0 cache write ($0.0812)',
  'Prompt cache (main):   12 requests · 94% of input tokens from cache · no misses · warm (5m TTL, last activity 12s ago)',
  '',
  'Spend limit: $12.40 / $50.00 spent today (25%) · resets 00:00 UTC',
].join('\n');

describe('parseClaudeCostCommand', () => {
  it('parses full Claude Code /cost stdout with per-model breakdown, prompt cache, and spend limit', () => {
    const parsed = parseClaudeCostCommand(FULL_COST_OUTPUT);
    expect(parsed).toEqual({
      totalCostUsd: 1.23,
      totalCostText: '$1.23',
      note: "at your organization's configured rates",
      apiDuration: '2m 15s',
      wallDuration: '14m 3s',
      codeChanges: { added: 42, removed: 1 },
      models: [
        {
          model: 'claude-opus-5-5',
          inputTokens: 12_300,
          outputTokens: 4_500,
          cacheReadTokens: 180_200,
          cacheWriteTokens: 21_400,
          webSearchRequests: 2,
          costUsd: 1.15,
          costText: '$1.15',
        },
        {
          model: 'claude-haiku-5-5',
          inputTokens: 850,
          outputTokens: 210,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0.0812,
          costText: '$0.0812',
        },
      ],
      promptCache: '12 requests · 94% of input tokens from cache · no misses · warm (5m TTL, last activity 12s ago)',
      spendLimit: '$12.40 / $50.00 spent today (25%) · resets 00:00 UTC',
    });

    const summary = formatCostCommandSummary(parsed!);
    expect(summary).toContain('Total cost: $1.23 · API 2m 15s · wall 14m 3s');
    expect(summary).toContain('Code changes: +42 / -1');
    expect(summary).toContain('claude-opus-5-5 ($1.15)');
  });

  it('parses minimal single-line Total cost output', () => {
    expect(parseClaudeCostCommand('Total cost: $0.12')).toEqual({
      totalCostUsd: 0.12,
      totalCostText: '$0.12',
      models: [],
    });
  });

  it('returns undefined for subscription-only message or unrelated text', () => {
    expect(parseClaudeCostCommand('You are currently using your subscription to power your Claude Code usage')).toBeUndefined();
    expect(parseClaudeCostCommand('Context Usage')).toBeUndefined();
    expect(parseClaudeCostCommand('')).toBeUndefined();
  });
});
