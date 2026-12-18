import { describe, expect, it } from 'vitest';
import { sameConcreteClaudeModel } from './models.js';

describe('sameConcreteClaudeModel gateway naming', () => {
  it('treats relay alias and concrete dated id as one model', () => {
    // The flux-relay profile configures the Anthropic-route alias; the CLI reports the upstream's
    // concrete YYMMDD id with dashes and no protocol suffix.
    expect(sameConcreteClaudeModel(
      'deepseek-v4.1-flash-1214-claude[context=default,effort=high]',
      'deepseek-v4-1-flash-261214',
    )).toBe(true);
  });

  it('matches MMDD and YYMMDD snapshots against YYYYMMDD', () => {
    expect(sameConcreteClaudeModel('seed-code-pro-0903-claude', 'seed-code-pro-260903')).toBe(true);
    expect(sameConcreteClaudeModel('seed-code-pro-20260903', 'seed-code-pro-0903')).toBe(true);
  });

  it('normalizes dots, underscores and namespaces', () => {
    expect(sameConcreteClaudeModel('opensource/deepseek_v4_1_flash', 'deepseek-v4.1-flash')).toBe(true);
  });

  it('strips only the Anthropic route suffix, not codex/openai family names', () => {
    expect(sameConcreteClaudeModel('deepseek-v4.1-flash-1214-claude', 'deepseek-v4-1-flash-261214')).toBe(true);
    // `gpt-5-codex` is a distinct coding model: the `-codex` suffix must survive so a real downgrade is not hidden.
    expect(sameConcreteClaudeModel('gpt-5-codex', 'gpt-5')).toBe(false);
    expect(sameConcreteClaudeModel('gpt-5-codex-claude', 'gpt-5-codex')).toBe(true);
  });

  it('keeps distinct versions and non-date build numbers apart', () => {
    expect(sameConcreteClaudeModel('claude-opus-5-5', 'claude-opus-5')).toBe(false);
    expect(sameConcreteClaudeModel('gpt-4o-2024', 'gpt-4o-2025')).toBe(false);
  });

  it('does not strip impossible calendar tokens', () => {
    expect(sameConcreteClaudeModel('foo-0231', 'foo')).toBe(false);
    expect(sameConcreteClaudeModel('foo-260230', 'foo')).toBe(false);
    // Leap-year-aware: 2024 is a leap year, 2026 is not.
    expect(sameConcreteClaudeModel('foo-240229', 'foo')).toBe(true);
    expect(sameConcreteClaudeModel('foo-260229', 'foo')).toBe(false);
  });

  it('still detects a real cross-family downgrade', () => {
    // A genuine substitution changes the model line, not just the spelling/snapshot.
    expect(sameConcreteClaudeModel('neon', 'deepseek-v4-1-flash-261214')).toBe(false);
    expect(sameConcreteClaudeModel('deepseek-v4-pro-claude', 'deepseek-v4-1-flash-261214')).toBe(false);
    expect(sameConcreteClaudeModel('deepseek-v4-flash', 'deepseek-v4-pro')).toBe(false);
    expect(sameConcreteClaudeModel('glm-5.3', 'glm-5.3-flash')).toBe(false);
  });

  it('treats different date snapshots of one line as the same model', () => {
    // The comparator already ignores 8-digit snapshots; short relay dates follow the same policy.
    expect(sameConcreteClaudeModel('deepseek-v4-1-flash-1214', 'deepseek-v4-1-flash-0301')).toBe(true);
  });
});
