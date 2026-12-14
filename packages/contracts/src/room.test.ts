import { describe, expect, it } from 'vitest';
import type { AgentMention } from './run.js';
import { parseLeadingAgentMentions } from './room.js';

describe('parseLeadingAgentMentions', () => {
  const codex: AgentMention = { backendId: 'codex', label: 'Codex' };
  const claude: AgentMention = { backendId: 'claude', label: 'Claude Code' };
  const qa: AgentMention = { backendId: 'claude', memberId: 'qa', label: 'Riffet QA' };

  it('routes a single leading mention with stripped prompt', () => {
    const result = parseLeadingAgentMentions('@Codex 帮我看看这个方案有没有坑', [codex]);
    expect(result.leading).toEqual([codex]);
    expect(result.inline).toEqual([]);
    expect(result.prompt).toBe('帮我看看这个方案有没有坑');
  });

  it('supports multiple consecutive leading mentions and keeps inline mentions for agent_call', () => {
    const result = parseLeadingAgentMentions('@Claude Code @Codex：各自评估下，必要时问下 @Riffet QA', [claude, codex, qa]);
    expect(result.leading).toEqual([claude, codex]);
    expect(result.inline).toEqual([qa]);
    expect(result.prompt).toBe('各自评估下，必要时问下 @Riffet QA');
  });

  it('leaves mid-sentence mentions as inline agent_call grants', () => {
    const result = parseLeadingAgentMentions('你先改代码，改完请 @Codex 审查一下', [codex]);
    expect(result.leading).toEqual([]);
    expect(result.inline).toEqual([codex]);
    expect(result.prompt).toBe('你先改代码，改完请 @Codex 审查一下');
  });

  it('falls back to inline when nothing follows the leading mention', () => {
    const result = parseLeadingAgentMentions('@Codex   ', [codex]);
    expect(result.leading).toEqual([]);
    expect(result.inline).toEqual([codex]);
    expect(result.prompt).toBe('@Codex   ');
  });

  it('respects ASCII identifier boundaries after a mention', () => {
    const result = parseLeadingAgentMentions('@CodexPlus 帮我看看', [codex]);
    expect(result.leading).toEqual([]);
    expect(result.inline).toEqual([codex]);
  });
});
