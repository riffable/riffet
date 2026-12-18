import { describe, expect, it } from 'vitest';
import {
  assistantInstructions,
  assistantPackFile,
  assistantPublicSystemPrompt,
  assistantRunBrief,
  assistantSystemPrompt,
  chatDiscussionInstructions,
  deviceObserveDescription,
  handoffRequest,
  handoffSummaryPrompt,
  historyCompactionPrompt,
  memberEnvironmentPart,
  promptLanguageLabel,
  quickChatSystemPrompt,
  rawPromptSource,
  riffetPackSkills,
  riffetSkills,
  screenRules,
  sessionReferencePart,
  taskVerifyBrief,
  titlePrompt,
  turnSummaryPrompt,
  workbenchAdminPrompt,
} from './index.js';
import { buildRiffetExtensions } from '../extensions/riffet-catalog.js';

describe('prompts bundle', () => {
  it('loads all 8 built-in assistant skills with matching frontmatter names and English descriptions', () => {
    const skills = riffetSkills('assistant');
    expect(skills.map(skill => skill.name)).toEqual([
      'briefing',
      'browser',
      'delegations',
      'phone',
      'progress',
      'reminders',
      'riffet',
      'tasks',
    ]);
    for (const skill of skills) {
      expect(skill.description.length).toBeGreaterThan(20);
      expect(/[一-鿿]/.test(skill.description)).toBe(false);
    }
  });

  it('provides bilingual assistant.md and pack.travel.memory seeds while keeping SKILL.md English', () => {
    expect(assistantInstructions('en')).toContain('# Personal Assistant');
    expect(assistantInstructions('zh')).toContain('# 个人助理');
    expect(assistantPackFile('pack.travel.memory.en')).toContain('# Travel');
    expect(assistantPackFile('pack.travel.memory.zh')).toContain('# 旅行');
    const [travel] = riffetPackSkills();
    expect(travel?.id).toBe('travel');
    expect(travel?.name).toBe('plan');
    expect(travel?.skillText).toContain('# Travel');
    expect(travel?.memoryFiles?.map(file => file.path)).toEqual(['memory.en.md', 'memory.zh.md']);
  });

  it('renders background run briefs with replyLanguage and falls back to English for legacy briefs', () => {
    const consolidateZh = assistantRunBrief('consolidate', {
      since: '2026-12-01 10:00',
      until: '2026-12-02 04:00',
      note: 'nightly consolidation',
      messages: '[2026-12-01 10:00] User: hi',
      userChars: 100,
      indexLines: 5,
      replyLanguage: promptLanguageLabel('zh'),
    });
    expect(consolidateZh).toContain('in Simplified Chinese');

    const superviseDefault = assistantRunBrief('supervise', {
      number: 7,
      title: 'Fix bug',
      status: 'doing',
      criteria: '1. Green',
      submission: '(no submission yet)',
      sessionId: 's1',
      agent: 'Claude Code',
      state: 'idle',
      stopNote: '',
      messages: '(no messages)',
    });
    expect(superviseDefault).toContain('in English');

    const delegationEn = assistantRunBrief('delegation', {
      goal: 'Watch release',
      attention: 'Major versions',
      trigger: '{}',
      until: 'until ended by the user',
      cursor: '(none yet)',
      reason: 'v2 released',
      payload: 'notes',
      replyLanguage: promptLanguageLabel('en'),
    });
    expect(delegationEn).toContain('in English');
  });

  it('renders internal B-class prompts in English and preserves required placeholders and rules', () => {
    expect(assistantSystemPrompt()).toContain('Reply in the same language the user writes in.');
    expect(assistantSystemPrompt()).toContain('## Said');
    expect(assistantSystemPrompt()).toContain('## Inferred');
    expect(assistantPublicSystemPrompt()).toContain('Reply in the same language the sender writes in.');
    expect(memberEnvironmentPart('head', { memberDir: '/m', userFile: '/u' })).toContain('/m');
    expect(workbenchAdminPrompt()).toContain('capability_find');
    expect(taskVerifyBrief({
      number: 12,
      title: 'Test',
      description: 'Desc',
      criteria: '1. Pass',
      summary: 'Done',
      claims: '1. met',
      files: '- a.ts',
      commands: '- pnpm test → exit code 0',
      versions: '(no readable versions)',
      coverage: 'Recorded snapshots are pinned.',
    })).toContain('`Verdict: pass`, `Verdict: fail`, or `Verdict: unclear`');
    expect(titlePrompt()).toContain('same language as the user\'s message');
    expect(turnSummaryPrompt()).toContain('40 Chinese characters or 80 Latin characters');
    expect(handoffSummaryPrompt()).toContain('in the user\'s language');
    expect(handoffRequest()).toBe('Write the handoff note.');
    expect(historyCompactionPrompt()).toContain('language of the conversation');
    expect(quickChatSystemPrompt()).toContain('reply in the user\'s language');
    expect(chatDiscussionInstructions({ snapshot: '{}', quote: '"hi"' })).toContain('Reply in the user\'s language.');
    expect(sessionReferencePart('head', {
      title: '"T"', agent: 'claude', project: '"P"', capturedAt: '2026-12-01', coverage: sessionReferencePart('partial'), path: '"/p"',
    })).toContain('Referenced session:');
    expect(deviceObserveDescription()).toContain('device_act');
    expect(screenRules('errors')).toContain('DEVICE_HANDOFF_REQUIRED');
  });

  it('exposes assistant rules and pack memory variants in buildRiffetExtensions', () => {
    const snapshot = buildRiffetExtensions({
      version: '0.15.0',
      selfName: 'Local',
      mcp: {
        serverName: 'riffet',
        core: [], agents: [], task: [], remote: [], device: [], screen: [], window: [], assistant: [], capabilities: [], plugins: [],
      },
      backends: [],
      plugins: [],
      devices: [],
      links: [],
      settings: {},
    });
    const rulesItem = snapshot.inventory.items.find(item => item.name === 'riffet:assistant-rules');
    expect(rulesItem).toBeDefined();
    expect(snapshot.details.get(rulesItem!.id)?.files.map(file => file.path)).toEqual([
      'riffet:rules/assistant.en.md',
      'riffet:rules/assistant.zh.md',
    ]);
    expect(rawPromptSource('assistant.en')).toContain('# Personal Assistant');
    const packItem = snapshot.inventory.items.find(item => item.name === 'riffet:pack/plan');
    expect(packItem).toBeDefined();
    expect(snapshot.details.get(packItem!.id)?.files.map(file => file.path)).toEqual([
      'riffet:pack/travel/SKILL.md',
      'riffet:pack/travel/memory.en.md',
      'riffet:pack/travel/memory.zh.md',
    ]);
  });
});
