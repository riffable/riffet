import { describe, expect, it } from 'vitest';
import { publishBackendLabels } from '@/lib/backends';
import { AGENT_PICKER_SLOT, inlineMentionRanges, keepWrittenReferences, mentionRanges, readRememberedAgentMentionModel, rememberAgentMentionModel, restoreAgentPickerSlots, stripAgentPickerSlots } from './agentMentions';

describe('agent mentions in a draft', () => {
  it('stay matched to the label they were written with when the served Agent names change', () => {
    publishBackendLabels([{ backendId: 'acme.helper', label: 'Helper' }]);
    const text = '你后续用 @Helper 会不会好一点';
    const references = [{ kind: 'agent' as const, backendId: 'acme.helper' as const, label: 'Helper' }];
    expect(inlineMentionRanges(text, references)).toEqual([{ index: 0, start: 5, end: 12 }]);

    // Another server's list no longer names this Agent, so its current name falls back elsewhere.
    publishBackendLabels([{ backendId: 'claude', label: 'Claude Code' }]);
    expect(inlineMentionRanges(text, references)).toEqual([{ index: 0, start: 5, end: 12 }]);
    expect(keepWrittenReferences(text, references)).toEqual(references);
  });

  it('includes the trailing picker slot inside the atomic range and strips it cleanly on submit', () => {
    const references = [{ kind: 'agent' as const, backendId: 'claude' as const, label: 'Claude Code' }];
    const draft = `@Claude Code${AGENT_PICKER_SLOT} hi`;
    expect(inlineMentionRanges(draft, references)).toEqual([{ index: 0, start: 0, end: 13 }]);
    expect(stripAgentPickerSlots(draft)).toBe('@Claude Code hi');
  });

  it('restores repeated Agent mentions at the end of a message without changing the sent text or team mentions', () => {
    const references = [
      { kind: 'agent' as const, backendId: 'claude' as const, label: 'Claude Code' },
      { kind: 'agent' as const, backendId: 'claude' as const, memberId: 'reviewer', label: 'Reviewer' },
    ];
    const sent = '@Claude Code 和 @Reviewer，最后交给 @Claude Code';
    const draft = restoreAgentPickerSlots(sent, references);
    expect(draft).toBe(`@Claude Code${AGENT_PICKER_SLOT} 和 @Reviewer，最后交给 @Claude Code${AGENT_PICKER_SLOT}`);
    expect(restoreAgentPickerSlots(draft, references)).toBe(draft);
    expect(stripAgentPickerSlots(draft)).toBe(sent);
  });

  it('keeps structured draft references matched when ASCII or IME text immediately precedes @', () => {
    const title = '排查会话封面图深浅模式不一致';
    const text = `出现了 le@${title}`;
    const references = [{ kind: 'session' as const, sessionId: 'sess-1', title, inline: true as const }];
    expect(inlineMentionRanges(text, references)).toEqual([{ index: 0, start: 6, end: 6 + 1 + title.length }]);
    expect(keepWrittenReferences(text, references)).toEqual(references);
    // Plain-text scanning without structured references still rejects email-like adjacency.
    expect(mentionRanges(text, [title])).toEqual([]);
  });

  it('remembers and validates the last picked provider & model per server and backend', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    };
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { localStorage: storage },
    });
    rememberAgentMentionModel(undefined, 'codex', { backendProfileId: 'work', model: 'gpt-6.2-sol[effort=high,fast=true]' });
    expect(readRememberedAgentMentionModel(undefined, 'codex')).toEqual({
      backendProfileId: 'work',
      model: 'gpt-6.2-sol[effort=high,fast=true]',
    });
    // Drops saved selection if the profile was removed from the backend catalog.
    expect(readRememberedAgentMentionModel(undefined, 'codex', [{
      backendId: 'codex',
      label: 'Codex',
      available: true,
      models: [],
      profiles: [{ id: 'default', backendId: 'codex', name: 'Default', isDefault: true }],
      capabilities: { backendId: 'codex', label: 'Codex', interactionTransport: 'protocol', supportsResume: true, supportsHistory: true, supportsModelSelection: true, supportsModeSelection: false, modes: [], supportsPermissionSelection: true, permissions: [], supportsInterrupt: true },
    }])).toBeUndefined();
  });
});
