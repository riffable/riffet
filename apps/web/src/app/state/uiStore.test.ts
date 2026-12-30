import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { panelContextKey, panelScopeKey, START_TAB, terminalTab } from '../panels/panelTabs';
import { createUiStore } from './uiStore';

const BROWSER_VIEW = 'riffet.browser/panel';
const PHONE_SCREEN_VIEW = 'riffet.mobile-virtual-screen/panel';
const PANEL_TABS_KEY = 'riffet.panelTabs.v2';
const LEGACY_PANEL_TABS_KEY = 'riffet.panelTabs.v1';

let storage: Map<string, string>;

beforeEach(() => {
  storage = new Map();
  const localStorageMock = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  };
  vi.stubGlobal('window', {
    innerWidth: 1440,
    innerHeight: 900,
    matchMedia: () => ({ matches: false }),
    localStorage: localStorageMock,
  });
  vi.stubGlobal('localStorage', localStorageMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('uiStore panel session isolation', () => {
  it('isolates panel open state and tabs between conversations in the same project', () => {
    const ui = createUiStore();
    ui.setPerSessionViews([BROWSER_VIEW, PHONE_SCREEN_VIEW]);
    const shell = terminalTab('term-1');

    // Open Files, Changes, Shell, and Browser inside Session A.
    ui.switchPanelContext('proj-1', 'sess-a');
    ui.openPanelTab('files');
    ui.openPanelTab('changes');
    ui.openPanelTab(shell);
    ui.openPanelTab(BROWSER_VIEW);
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['files', 'changes', shell, BROWSER_VIEW]);
    expect(ui.get().panelTab).toBe(BROWSER_VIEW);

    // Switching to Session B in the SAME project closes the panel and hides all of Session A's tabs.
    ui.switchPanelContext('proj-1', 'sess-b');
    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTabs).toEqual([]);
    expect(ui.get().panelTab).toBe('');

    // Session B opens its own independent tab.
    ui.openPanelTab('changes');
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['changes']);
    expect(ui.get().panelTab).toBe('changes');

    // Returning to Session A restores Session A's exact state.
    ui.switchPanelContext('proj-1', 'sess-a');
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['files', 'changes', shell, BROWSER_VIEW]);
    expect(ui.get().panelTab).toBe(BROWSER_VIEW);

    // Returning to Session B restores Session B's exact state.
    ui.switchPanelContext('proj-1', 'sess-b');
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['changes']);
    expect(ui.get().panelTab).toBe('changes');

    // LocalStorage persists each session separately without transient per-session views (browser).
    const stored = JSON.parse(storage.get(PANEL_TABS_KEY) || '{}') as Record<string, { tabs: string[]; tab: string }>;
    expect(stored['session:sess-a']).toEqual({ tabs: ['files', 'changes', shell], tab: 'files' });
    expect(stored['session:sess-b']).toEqual({ tabs: ['changes'], tab: 'changes' });
  });

  it('isolates member conversations, regular conversations, and project home pages in the same directory', () => {
    const ui = createUiStore();
    ui.setPerSessionViews([BROWSER_VIEW]);

    const memberScope = panelScopeKey('proj-1', 'member-qa');
    const regularScope = panelScopeKey('proj-1');
    expect(panelContextKey(memberScope, 'sess-member-1')).toBe('session:sess-member-1');
    expect(panelContextKey(regularScope, '')).toBe('home:proj-1');
    expect(panelContextKey(memberScope, '')).toBe('home:member:member-qa:proj-1');

    // Open panel on project home (no active session).
    ui.switchPanelContext(regularScope, '');
    ui.openPanelTab('files');
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['files']);

    // Entering a regular session in that project starts closed with its own panel state.
    ui.switchPanelContext(regularScope, 'sess-regular-1');
    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTabs).toEqual([]);

    // Opening in a member conversation stays isolated from both home and regular conversations.
    ui.switchPanelContext(memberScope, 'sess-member-1');
    ui.openPanelTab('changes');
    ui.openPanelTab(BROWSER_VIEW);
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['changes', BROWSER_VIEW]);

    ui.switchPanelContext(regularScope, 'sess-regular-1');
    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTabs).toEqual([]);

    // Returning to project home restores home's own open panel.
    ui.switchPanelContext(regularScope, '');
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['files']);
  });

  it('starts closed after reload while restoring saved tabs for that session and clears legacy v1 storage', () => {
    storage.set(LEGACY_PANEL_TABS_KEY, JSON.stringify({
      'proj-1': { tabs: ['files'], tab: 'files' },
    }));
    storage.set(PANEL_TABS_KEY, JSON.stringify({
      'session:sess-a': { tabs: ['files', BROWSER_VIEW], tab: BROWSER_VIEW },
      'session:sess-b': { tabs: [BROWSER_VIEW], tab: BROWSER_VIEW },
    }));

    const ui = createUiStore();
    expect(storage.has(LEGACY_PANEL_TABS_KEY)).toBe(false);

    ui.switchPanelContext('proj-1', 'sess-a');
    ui.setPerSessionViews([BROWSER_VIEW]);

    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTabs).toEqual(['files']);
    expect(ui.get().panelTab).toBe('files');

    const stored = JSON.parse(storage.get(PANEL_TABS_KEY) || '{}') as Record<string, { tabs: string[]; tab: string }>;
    expect(stored['session:sess-a']).toEqual({ tabs: ['files'], tab: 'files' });
    expect(stored['session:sess-b']).toBeUndefined();

    // Switching to Session B (only had transient browser tab) has no tabs and stays closed.
    ui.switchPanelContext('proj-1', 'sess-b');
    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTabs).toEqual([]);
  });

  it('ignores per-session view opens without an active session and exits fullscreen on session switch', () => {
    const ui = createUiStore();
    ui.setPerSessionViews([BROWSER_VIEW]);

    // On project home (no active session), opening a per-session view is ignored.
    ui.switchPanelContext('proj-1', '');
    ui.openPanelTab(BROWSER_VIEW);
    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTabs).toEqual([]);

    // In Session A, opening Start then Browser replaces Start and fullscreen resets on switch.
    ui.switchPanelContext('proj-1', 'sess-a');
    ui.openStartTab();
    expect(ui.get().panelTabs).toEqual([START_TAB]);
    ui.openPanelTab(BROWSER_VIEW);
    ui.set({ panelFullscreen: true });
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual([BROWSER_VIEW]);
    expect(ui.get().panelFullscreen).toBe(true);

    ui.switchPanelContext('proj-1', 'sess-b');
    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelFullscreen).toBe(false);
  });

  it('closes the panel on last-tab close, moves to neighbour on middle close, and keeps start tab when a live shell exits', () => {
    const ui = createUiStore();
    const shell = terminalTab('term-1');

    ui.switchPanelContext('proj-1', 'sess-a');
    ui.openPanelTab('files');
    ui.openPanelTab('changes');
    ui.openPanelTab(shell);
    expect(ui.get().panelTab).toBe(shell);

    // Closing the active last tab moves to its neighbour.
    ui.closePanelTab(shell, ['files', 'changes', shell]);
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['files', 'changes']);
    expect(ui.get().panelTab).toBe('changes');

    // Closing the remaining tabs closes the panel cleanly.
    ui.closePanelTab('changes', ['files', 'changes']);
    ui.closePanelTab('files', ['files']);
    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTabs).toEqual([]);

    // When a shell exits on its own as the only shown tab, the panel stays open on Start.
    ui.openPanelTab(shell);
    ui.dropTerminalTabs(new Set(), [shell]);
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual([START_TAB]);
    expect(ui.get().panelTab).toBe(START_TAB);
  });

  it('always closes the panel sheet on phone layout when switching between conversations', () => {
    vi.stubGlobal('window', {
      innerWidth: 390,
      innerHeight: 844,
      matchMedia: () => ({ matches: true }),
      localStorage: globalThis.localStorage,
    });
    const ui = createUiStore();

    ui.switchPanelContext('proj-1', 'sess-a');
    ui.openPanelTab('files');
    expect(ui.get().panelOpen).toBe(true);

    ui.switchPanelContext('proj-1', 'sess-b');
    expect(ui.get().panelOpen).toBe(false);

    // Returning to Session A on a phone does not unexpectedly cover the conversation with the sheet.
    ui.switchPanelContext('proj-1', 'sess-a');
    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTabs).toEqual(['files']);
  });

  it('isolates context references and session info popover per conversation and home draft', () => {
    const ui = createUiStore();
    const refA = { kind: 'file' as const, path: 'src/a.ts' };
    const refB = { kind: 'file' as const, path: 'src/b.ts' };
    const refDraft = { kind: 'file' as const, path: 'src/draft.ts' };

    ui.addReferenceFor('sess-a', refA);
    ui.addReferenceFor('sess-b', refB);
    ui.addReferenceFor('', refDraft);

    expect(ui.referencesFor('sess-a')).toEqual([refA]);
    expect(ui.referencesFor('sess-b')).toEqual([refB]);
    expect(ui.referencesFor('')).toEqual([refDraft]);
    expect(ui.get().references).toEqual([refDraft]);

    ui.clearReferencesFor('sess-a');
    expect(ui.referencesFor('sess-a')).toEqual([]);
    expect(ui.referencesFor('sess-b')).toEqual([refB]);
    expect(ui.referencesFor('')).toEqual([refDraft]);

    ui.setSessionInfoOpen('sess-a', true);
    expect(ui.get().sessionInfoOpen).toBe(true);
    expect(ui.get().sessionInfoSessionId).toBe('sess-a');

    ui.setSessionInfoOpen('sess-a', false);
    expect(ui.get().sessionInfoOpen).toBe(false);
    expect(ui.get().sessionInfoSessionId).toBe('');
  });
});
