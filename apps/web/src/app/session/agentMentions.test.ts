import { describe, expect, it } from 'vitest';
import { publishBackendLabels } from '@/lib/backends';
import { inlineMentionRanges, keepWrittenReferences } from './agentMentions';

describe('agent mentions in a draft', () => {
  it('stay matched to the label they were written with when the served Agent names change', () => {
    publishBackendLabels([{ backendId: 'bytedance.doubao', label: 'Doubao' }]);
    const text = '你后续用 @Doubao 会不会好一点';
    const references = [{ kind: 'agent' as const, backendId: 'bytedance.doubao' as const, label: 'Doubao' }];
    expect(inlineMentionRanges(text, references)).toEqual([{ index: 0, start: 5, end: 12 }]);

    // Another server's list no longer names this Agent, so its current name falls back elsewhere.
    publishBackendLabels([{ backendId: 'claude', label: 'Claude Code' }]);
    expect(inlineMentionRanges(text, references)).toEqual([{ index: 0, start: 5, end: 12 }]);
    expect(keepWrittenReferences(text, references)).toEqual(references);
  });
});
