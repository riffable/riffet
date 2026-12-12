import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  activeConversationRules,
  launchExtensionsOff,
  matchConversationRules,
  type ConversationRule,
} from '../../../../packages/contracts/src/index.js';
import { Store } from '../store.js';
import { seedRun } from '../store/testing.js';
import { SettingsService } from '../settings/index.js';
import { ConversationRulesService } from './service.js';
import { applicableExtensionsOff, extensionsOffList } from '../extensions/toggles.js';

describe('conversation rules', () => {
  let stateDir: string;
  let store: Store;
  let settings: SettingsService;
  let service: ConversationRulesService;

  beforeEach(() => {
    stateDir = mkdtempSync(path.join(os.tmpdir(), 'riffet-conv-rules-'));
    store = new Store(path.join(stateDir, 'workbench.db'));
    settings = new SettingsService({ stateDir });
    service = new ConversationRulesService({
      store,
      settings,
      resolveProfile: () => ({ id: 'gw', name: 'GW', backendId: 'claude', config: { defaultModel: 'gemini-2.5-pro' } }),
    });
  });

  afterEach(() => {
    store.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('matches model globs, scopes, and excludes extensionsOff rule entries', () => {
    const rules: ConversationRule[] = [
      { id: 'r1', name: 'Gemini Progress', content: 'Report progress every 3 tool turns.', match: { models: ['*gemini*'] } },
      { id: 'r2', name: 'Member Only', content: 'Member note', scope: 'member', match: {} },
      { id: 'r3', name: 'Disabled', content: 'Ignored', enabled: false, match: {} },
    ];
    const standard = { backendId: 'claude' as const, backendProfileId: 'gw', model: 'gemini-2.5-flash[effort=high]' };
    const matched = matchConversationRules(rules, standard, { project: { cwd: '/tmp/proj' } });
    expect(matched.map((r) => r.id)).toEqual(['r1']);
    expect(activeConversationRules(rules, { ...standard, extensionsOff: ['rule:r1'] }, { project: { cwd: '/tmp/proj' } })).toEqual([]);
    expect(matchConversationRules(rules, { ...standard, agentMemberId: 'default' }, { project: { cwd: '/tmp/proj' } }).map((r) => r.id)).toEqual(['r2']);
    expect(matchConversationRules(rules, standard, { project: { cwd: '/tmp/qc', system: 'quick-chat' } })).toEqual([]);
  });

  it('validates conversationRules in settings and preserves rule: in extensionsOff without affecting launch toggles', () => {
    const saved = settings.setSettings({
      conversationRules: [
        { id: 'progress', name: 'Progress', content: 'Always share plan first.', match: { models: ['*gemini*'], directories: ['~/repo'] }, scope: 'all' },
      ],
    });
    expect(saved.conversationRules).toHaveLength(1);
    expect(saved.conversationRules![0]!.match.directories).toEqual([path.join(os.homedir(), 'repo')]);

    const off = extensionsOffList(['mcp:docs', 'rule:progress', 'mcp:riffet', 'rule:progress']);
    expect(off).toEqual(['mcp:docs', 'rule:progress']);
    expect(applicableExtensionsOff(off, { mcp: false, skills: false })).toEqual(['rule:progress']);
    expect(launchExtensionsOff(off)).toEqual(['mcp:docs']);
  });

  it('injects delta rules once per native session, retries failed runs, and updates on model or toggle changes', async () => {
    settings.setSettings({
      conversationRules: [
        { id: 'gem', name: 'Gemini Sync', content: 'Output 1 sentence plan first.', match: { models: ['*gemini*'] } },
      ],
    });
    const project = store.createProject('/tmp/proj-rules', 'proj-rules');
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude', backendProfileId: 'gw', model: 'gemini-2.5-pro' });

    const run1 = store.acceptNativeRun(session.id, 'c1', { text: 'Check files', attachmentIds: [], context: [] }, { mode: 'agent', model: 'gemini-2.5-pro' });
    const out1 = await service.render(run1, run1.native!.input);
    expect(out1.text).toContain('<riffet_rules>');
    expect(out1.text).toContain('Output 1 sentence plan first.');

    // If run1 failed before delivery, run2 must still inject.
    seedRun(store, run1.id, { state: 'failed', native: { ...run1.native!, delivery: 'failed', stage: 'failed' } });
    const run2 = store.acceptNativeRun(session.id, 'c2', { text: 'Check files again', attachmentIds: [], context: [] }, { mode: 'agent', model: 'gemini-2.5-pro' });
    const out2 = await service.render(run2, run2.native!.input);
    expect(out2.text).toContain('Output 1 sentence plan first.');

    // Mark run2 observed on nativeSessionId 'n1'.
    store.updateSession(session.id, { nativeSessionId: 'n1' });
    seedRun(store, run2.id, { state: 'completed', native: { ...run2.native!, delivery: 'observed', stage: 'observed', nativeSessionId: 'n1' } });

    // Turn 3 with same rules: no duplicate injection.
    const run3 = store.acceptNativeRun(session.id, 'c3', { text: 'Next step', attachmentIds: [], context: [] }, { mode: 'agent', model: 'gemini-2.5-pro' });
    const out3 = await service.render(run3, run3.native!.input);
    expect(out3.text).toBe('Next step');

    // Steer and slash commands are never mutated.
    const steer = store.acceptNativeRun(session.id, 'c4', { text: 'Hurry up', attachmentIds: [], context: [] }, { mode: 'agent' }, undefined, { target: { nativeSessionId: 'n1', turnId: 't1' }, ownerRunId: run2.id });
    expect((await service.render(steer, steer.native!.input)).text).toBe('Hurry up');
    const slash = store.acceptNativeRun(session.id, 'c5', { text: '/compact', attachmentIds: [], context: [] }, { mode: 'agent' });
    expect((await service.render(slash, slash.native!.input)).text).toBe('/compact');

    // Switching off the rule mid-session notifies once, then stops injecting.
    store.updateSession(session.id, { extensionsOff: ['rule:gem'] });
    const run6 = store.acceptNativeRun(session.id, 'c6', { text: 'Continue', attachmentIds: [], context: [] }, { mode: 'agent', model: 'gemini-2.5-pro' });
    const out6 = await service.render(run6, run6.native!.input);
    expect(out6.text).toContain('Previous workbench rules no longer apply');
    seedRun(store, run6.id, { state: 'completed', native: { ...run6.native!, delivery: 'observed', stage: 'observed', nativeSessionId: 'n1' } });

    // Re-enabling and experiencing a compaction forces re-injection even on the same nativeSessionId.
    store.updateSession(session.id, { extensionsOff: undefined });
    const run7 = store.acceptNativeRun(session.id, 'c7', { text: 'Before compact', attachmentIds: [], context: [] }, { mode: 'agent', model: 'gemini-2.5-pro' });
    const out7 = await service.render(run7, run7.native!.input);
    expect(out7.text).toContain('Output 1 sentence plan first.');
    seedRun(store, run7.id, { state: 'completed', native: { ...run7.native!, delivery: 'observed', stage: 'observed', nativeSessionId: 'n1' } });

    const laterAt = new Date(Date.now() + 5_000).toISOString();
    store.journal.db.prepare(`INSERT INTO journal_events (session_id, seq, kind, native_id, rev, turn_id, at, digest, payload) VALUES (?, ?, 'session/update', ?, 1, 't-compact', ?, 'd1', ?)`).run(
      session.id,
      1,
      'claude:compaction:1',
      laterAt,
      JSON.stringify({ type: 'session/update', createdAt: laterAt, data: { sessionUpdate: 'activity', activity: { id: 'claude:compaction:1', kind: 'compaction', status: 'completed' } } }),
    );
    const run8 = store.acceptNativeRun(session.id, 'c8', { text: 'After compact', attachmentIds: [], context: [] }, { mode: 'agent', model: 'gemini-2.5-pro' });
    const out8 = await service.render(run8, run8.native!.input);
    expect(out8.text).toContain('Output 1 sentence plan first.');
    expect(service.activeBlock(session.id)).toContain('Output 1 sentence plan first.');
  });
});
