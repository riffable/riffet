import { describe, expect, it } from 'vitest';
import { formatContextCommandSummary, parseClaudeContextCommand, parseTokenCount } from './context-command.js';

const REAL_TUI_OUTPUT = [
  ' \u001b[1mContext Usage\u001b[22m',
  '\u001b[38;5;244m⛀ \u001b[38;5;246m⛁ ⛀ ⛀ ⛀ ⛀ ⛀ ⛁ ⛁ ⛁\u001b[39m   gemini-4-neon',
  '⛁ ⛁ ⛁ ⛁ ⛁ ⛁ ⛁ ⛁ ⛁ ⛁   222.8k/922k tokens (24%)',
  '⛁ ⛁ ⛁ ⛁ ⛁ ⛁ ⛁ ⛁ ⛶ ⛶ ',
  '⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶   Estimated usage by category',
  '⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶   ⛁ System prompt: 1.7k tokens (0.2%)',
  '⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶   ⛁ System tools: 13.9k tokens (1.5%)',
  '⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶   ⛁ MCP tools: 6.2k tokens (0.7%)',
  '⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶   ⛁ MCP server instructions: 121 tokens (0.0%)',
  '⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛶   ⛁ Memory files: 1.3k tokens (0.1%)',
  '⛶ ⛶ ⛶ ⛶ ⛶ ⛶ ⛝ ⛝ ⛝ ⛝   ⛁ Skills: 4.6k tokens (0.5%)',
  '                      ⛁ Messages: 195.1k tokens (21.2%)',
  '                      ⛶ Free space: 666.2k (72.3%)',
  '                      ⛝ Autocompact buffer: 33k tokens (3.6%)',
  '',
  'Auto-compact window: 922k tokens (default for an unrecognized model)',
  '',
  'MCP tools · /mcp',
  '├ mcp__riffet__agent_call: 284 tokens',
  '└ mcp__riffet__terminal_wait: 105 tokens',
  '',
  'Memory files · /memory',
  '├ ~/.claude/CLAUDE.md: 898 tokens',
  '└ ~/.claude/projects/demo/memory/MEMORY.md: 362 tokens',
  '',
  'Skills · /skills',
  '',
  'User',
  '├ bytedcli: ~340 tokens',
  '└ lark-attendance: < 20 tokens',
  '',
  'Built-in',
  '├ dataviz: ~480 tokens',
  '└ init: ~20 tokens',
  '',
  ' Suggestions',
  ' ℹ File reads using 134.3k tokens (15%) → save ~40.3k',
  '   If you are re-reading files, consider referencing earlier reads. Use offset/limit for large files.',
].join('\n');

const MARKDOWN_OUTPUT = [
  '## Context Usage',
  '',
  '**Model:** claude-opus-5-5  ',
  '**Tokens:** 120.5k / 200k (60%)',
  '',
  '### Estimated usage by category',
  '',
  '| Category | Tokens | Percentage |',
  '|----------|--------|------------|',
  '| System prompt | 2.4k | 1.2% |',
  '| Messages | 118.1k | 59.1% |',
  '| Free space | 46.5k | 23.3% |',
  '| Autocompact buffer | 33k | 16.5% |',
  '',
  '### MCP Tools',
  '',
  '| Tool | Server | Tokens |',
  '|------|--------|--------|',
  '| agent_call | riffet | 284 |',
  '',
  '### Memory Files',
  '',
  '| Type | Path | Tokens |',
  '|------|------|--------|',
  '| User | ~/.claude/CLAUDE.md | 898 |',
].join('\n');

describe('parseClaudeContextCommand', () => {
  it('parses token counts with suffixes and commas', () => {
    expect(parseTokenCount('121')).toBe(121);
    expect(parseTokenCount('1,234')).toBe(1234);
    expect(parseTokenCount('222.8k')).toBe(222_800);
    expect(parseTokenCount('1.5M')).toBe(1_500_000);
    expect(parseTokenCount('bad')).toBeUndefined();
  });

  it('parses real Claude Code 2.1.293 ANSI TUI /context output', () => {
    const parsed = parseClaudeContextCommand(REAL_TUI_OUTPUT);
    expect(parsed).toBeDefined();
    expect(parsed!.model).toBe('gemini-4-neon');
    expect(parsed!.used).toBe(222_800);
    expect(parsed!.size).toBe(922_000);
    expect(parsed!.percent).toBe(24);
    expect(parsed!.estimated).toBe(true);
    expect(parsed!.autoCompact).toEqual({
      tokens: 922_000,
      note: 'default for an unrecognized model',
    });

    expect(parsed!.categories).toHaveLength(9);
    expect(parsed!.categories[0]).toEqual({
      id: 'system_prompt', label: 'System prompt', tokens: 1_700, percent: 0.2, role: 'used',
    });
    expect(parsed!.categories[7]).toEqual({
      id: 'free_space', label: 'Free space', tokens: 666_200, percent: 72.3, role: 'free',
    });
    expect(parsed!.categories[8]).toEqual({
      id: 'autocompact_buffer', label: 'Autocompact buffer', tokens: 33_000, percent: 3.6, role: 'buffer',
    });

    expect(parsed!.sections).toHaveLength(3);
    expect(parsed!.sections![0]).toEqual({
      id: 'mcp_tools',
      title: 'MCP tools',
      command: 'mcp',
      totalItems: 2,
      totalTokens: 389,
      items: [
        { name: 'mcp__riffet__agent_call', tokens: 284 },
        { name: 'mcp__riffet__terminal_wait', tokens: 105 },
      ],
    });
    expect(parsed!.sections![2]).toEqual({
      id: 'skills',
      title: 'Skills',
      command: 'skills',
      totalItems: 4,
      totalTokens: 840,
      items: [
        { name: 'bytedcli', tokens: 340, tokensText: '~340', group: 'User' },
        { name: 'lark-attendance', tokensText: '< 20', group: 'User' },
        { name: 'dataviz', tokens: 480, tokensText: '~480', group: 'Built-in' },
        { name: 'init', tokens: 20, tokensText: '~20', group: 'Built-in' },
      ],
    });

    expect(parsed!.suggestions).toEqual([
      {
        title: 'File reads using 134.3k tokens (15%)',
        savings: 'save ~40.3k',
        detail: 'If you are re-reading files, consider referencing earlier reads. Use offset/limit for large files.',
        tone: 'info',
      },
    ]);

    const summary = formatContextCommandSummary(parsed!);
    expect(summary).toContain('gemini-4-neon · 223k / 922k tokens (24%)');
    expect(summary).toContain('Messages: 195k (21.2%)');
  });

  it('parses Markdown fallback format', () => {
    const parsed = parseClaudeContextCommand(MARKDOWN_OUTPUT);
    expect(parsed).toBeDefined();
    expect(parsed!.model).toBe('claude-opus-5-5');
    expect(parsed!.used).toBe(120_500);
    expect(parsed!.size).toBe(200_000);
    expect(parsed!.percent).toBe(60);
    expect(parsed!.estimated).toBe(true);
    expect(parsed!.categories.map(c => [c.id, c.role])).toEqual([
      ['system_prompt', 'used'],
      ['messages', 'used'],
      ['free_space', 'free'],
      ['autocompact_buffer', 'buffer'],
    ]);
    expect(parsed!.sections).toEqual([
      {
        id: 'mcp_tools',
        title: 'MCP Tools',
        command: 'mcp',
        totalItems: 1,
        totalTokens: 284,
        items: [{ name: 'agent_call', group: 'riffet', tokens: 284 }],
      },
      {
        id: 'memory_files',
        title: 'Memory Files',
        command: 'memory',
        totalItems: 1,
        totalTokens: 898,
        items: [{ name: '~/.claude/CLAUDE.md', group: 'User', tokens: 898 }],
      },
    ]);
  });

  it('caps oversized sections while preserving totalItems and totalTokens', () => {
    const manyTools = Array.from({ length: 130 }, (_, i) => `├ tool_${i}: 10 tokens`).join('\n');
    const output = [
      'Context Usage',
      '⛁  claude-sonnet-5-5',
      '⛁  50k/200k tokens (25%)',
      '   Estimated usage by category',
      '   ⛁ MCP tools: 1.3k tokens (0.7%)',
      '   ⛶ Free space: 150k (75.0%)',
      '',
      'MCP tools · /mcp',
      manyTools,
    ].join('\n');
    const parsed = parseClaudeContextCommand(output);
    expect(parsed).toBeDefined();
    expect(parsed!.sections![0]!.items).toHaveLength(100);
    expect(parsed!.sections![0]!.totalItems).toBe(130);
    expect(parsed!.sections![0]!.totalTokens).toBe(1300);
  });

  it('returns undefined on unrecognized or malformed output', () => {
    expect(parseClaudeContextCommand('')).toBeUndefined();
    expect(parseClaudeContextCommand('Total cost: $0.12')).toBeUndefined();
    expect(parseClaudeContextCommand('Context Usage\nno tokens here')).toBeUndefined();
  });
});
