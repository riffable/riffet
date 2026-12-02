import { describe, expect, it, vi } from 'vitest';
import { WEB_STORAGE_BUDGET } from '@contracts';
import type { Bootstrap } from './api';
import { clearLegacyLocalStorage, localStorageUsage } from './cache-registry';
import { boundedLists, linkedListCache, parseCachedLists, serializeCachedLists } from './list-cache';

const bootstrap = (overrides: Partial<Bootstrap> = {}): Bootstrap => ({
  projects: [{ id: 'project-1' }],
  sessions: [{ id: 'session-1' }],
  terminals: [],
  settings: { defaultBackendId: 'codex' },
  csrfToken: 'live-token',
  ...overrides,
} as unknown as Bootstrap);

describe('list cache', () => {

  it('never writes the CSRF token to disk, and hands back an empty one to be replaced', () => {
    const raw = serializeCachedLists(bootstrap(), 1);
    expect(raw).not.toContain('live-token');
    expect(parseCachedLists(raw)?.bootstrap.csrfToken).toBe('');
  });

  it('preserves negotiated task capabilities through an offline reload', () => {
    const protocol = { version: 3, features: ['projectless-tasks'] };
    const cached = parseCachedLists(serializeCachedLists(bootstrap({ protocol }), 1));
    expect(cached?.bootstrap.protocol).toEqual(protocol);
  });

  it('drops malformed or absent storage instead of failing startup', () => {
    expect(parseCachedLists('{not json')).toBeUndefined();
    expect(parseCachedLists('')).toBeUndefined();
    expect(parseCachedLists('null')).toBeUndefined();
  });

  it('keeps open and session-linked work item summaries across reloads', () => {
    const data = bootstrap({
      sessions: [{ id: 'session-1', workItemId: 'w-done-linked' }] as Bootstrap['sessions'],
      workItemSummaries: [
        { id: 'w-doing', number: 1, status: 'doing' },
        { id: 'w-done-linked', number: 2, status: 'done' },
        { id: 'w-done-orphan', number: 3, status: 'done' },
      ],
    });
    const bounded = boundedLists(data);
    expect(bounded.workItemSummaries).toEqual([
      { id: 'w-doing', number: 1, status: 'doing' },
      { id: 'w-done-linked', number: 2, status: 'done' },
    ]);
    expect(parseCachedLists(serializeCachedLists(bounded, 1))?.bootstrap.workItemSummaries).toEqual(bounded.workItemSummaries);
  });

  it('keeps team members across reloads so the sidebar paints in place', () => {
    const teamMembers = [{
      id: 'default',
      name: '个人助理',
      scope: { kind: 'global' },
      sessionMode: 'continuous',
      capabilities: { workspace: true, taskBoard: true, delegations: true, memberCalls: true, externalTools: true, workbenchAdmin: true },
      memory: { consolidation: true },
      budget: { dailyRuns: 30 },
      projectId: 'assistant-project',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }] as Bootstrap['teamMembers'];
    const cached = parseCachedLists(serializeCachedLists(bootstrap({ teamMembers }), 1));
    expect(cached?.bootstrap.teamMembers).toEqual(teamMembers);
  });
});

it('fits linked lists around drafts, coalesces writes and cancels a retired store', () => {
  vi.useFakeTimers();
  const draft = 'x'.repeat(WEB_STORAGE_BUDGET.originBytes / 2 - 10_000);
  const values = new Map([['riffet.draft', draft], ['workan.lists', 'old'], ['workan.tabs', 'old']]);
  const storage = {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
    removeItem: (key: string) => values.delete(key),
  };
  vi.stubGlobal('window', { localStorage: storage, setTimeout, clearTimeout });
  const cache = linkedListCache('remote');
  try {
    clearLegacyLocalStorage();
    expect([...values.keys()]).toEqual(['riffet.draft']);
    const sessions = Array.from({ length: 80 }, (_, n) => ({
      id: String(n), createdAt: new Date(n).toISOString(), title: '测'.repeat(500), pinnedAt: n === 0 ? 'pinned' : undefined,
    })) as Bootstrap['sessions'];
    const data = bootstrap({ sessions });
    const key = 'riffet.lists.remote';
    cache.save(data);
    for (let i = 0; i < 10; i++) cache.refresh(data);
    vi.runAllTimers();
    const cached = parseCachedLists(values.get(key)!)!.bootstrap.sessions;
    expect(cached.map((item) => item.id)).toContain('0');
    expect(cached.length).toBeLessThan(sessions.length);
    expect(localStorageUsage().weight).toBeLessThanOrEqual(WEB_STORAGE_BUDGET.originBytes);
    expect(values.get('riffet.draft')).toBe(draft);
    cache.refresh(data);
    vi.runAllTimers();
    cache.refresh(bootstrap());
    cache.retire();
    vi.runAllTimers();
    expect(storage.setItem).toHaveBeenCalledTimes(1);
  } finally {
    cache.retire();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
