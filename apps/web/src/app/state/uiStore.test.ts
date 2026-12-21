import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { panelScopeKey, START_TAB, terminalTab } from '../panels/panelTabs';
import { createUiStore } from './uiStore';

const BROWSER_VIEW = 'riffet.browser/panel';
const PHONE_SCREEN_VIEW = 'riffet.mobile-virtual-screen/panel';
const PANEL_TABS_KEY = 'riffet.panelTabs.v1';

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

describe('uiStore panel scoping (member vs regular project & per-session views)', () => {
  it('isolates panel open state and tabs between a member and a regular conversation in the same directory', () => {
    const ui = createUiStore();
    ui.setPerSessionViews([BROWSER_VIEW, PHONE_SCREEN_VIEW]);

    const memberScope = panelScopeKey('proj-1', 'member-qa');
    const regularScope = panelScopeKey('proj-1');
    expect(memberScope).toBe('member:member-qa:proj-1');
    expect(regularScope).toBe('proj-1');

    // Open side panel + Files + Browser inside the member conversation.
    ui.switchPanelContext(memberScope, 'sess-member-1');
    ui.openPanelTab('files');
    ui.openPanelTab(BROWSER_VIEW);
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['files', BROWSER_VIEW]);
    expect(ui.get().panelTab).toBe(BROWSER_VIEW);

    // Switch to a regular conversation in the SAME directory: panel must close and hide all member tabs.
    ui.switchPanelContext(regularScope, 'sess-regular-1');
    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTabs).toEqual([]);
    expect(ui.get().panelTab).toBe('');

    // Returning to the member conversation restores its open panel, Files, and Browser tab.
    ui.switchPanelContext(memberScope, 'sess-member-1');
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['files', BROWSER_VIEW]);
    expect(ui.get().panelTab).toBe(BROWSER_VIEW);

    // LocalStorage persists only the member's project-level tabs under memberScope, never Browser or regularScope.
    const stored = JSON.parse(storage.get(PANEL_TABS_KEY) || '{}') as Record<string, { tabs: string[]; tab: string }>;
    expect(stored[memberScope]).toEqual({ tabs: ['files'], tab: 'files' });
    expect(stored[regularScope]).toBeUndefined();
  });

  it('scopes per-session views (browser) per conversation within the same project', () => {
    const ui = createUiStore();
    ui.setPerSessionViews([BROWSER_VIEW]);

    // Session A opens only Browser (via Start tab replacement).
    ui.switchPanelContext('proj-1', 'sess-a');
    ui.openStartTab();
    expect(ui.get().panelTabs).toEqual([START_TAB]);
    ui.openPanelTab(BROWSER_VIEW);
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual([BROWSER_VIEW]);
    expect(ui.get().panelTab).toBe(BROWSER_VIEW);

    // Switching to Session B in the same project closes the panel and does not show Browser.
    ui.switchPanelContext('proj-1', 'sess-b');
    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTabs).toEqual([]);
    expect(ui.get().panelTab).toBe('');

    // Returning to Session A reopens Browser.
    ui.switchPanelContext('proj-1', 'sess-a');
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual([BROWSER_VIEW]);
    expect(ui.get().panelTab).toBe(BROWSER_VIEW);
  });

  it('keeps project tabs open across same-project conversations while hiding another session browser tab', () => {
    const ui = createUiStore();
    ui.setPerSessionViews([BROWSER_VIEW]);

    ui.switchPanelContext('proj-1', 'sess-a');
    ui.openPanelTab('files');
    ui.openPanelTab(BROWSER_VIEW);
    expect(ui.get().panelTabs).toEqual(['files', BROWSER_VIEW]);
    expect(ui.get().panelTab).toBe(BROWSER_VIEW);

    // Session B keeps the project's Files tab open, without Session A's Browser tab.
    ui.switchPanelContext('proj-1', 'sess-b');
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['files']);
    expect(ui.get().panelTab).toBe('files');

    // Returning to Session A restores both Files and Browser, focused on Browser.
    ui.switchPanelContext('proj-1', 'sess-a');
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['files', BROWSER_VIEW]);
    expect(ui.get().panelTab).toBe(BROWSER_VIEW);

    // Closing the project tab leaves only Browser; switching to Session B then closes the panel.
    ui.closePanelTab('files', ['files', BROWSER_VIEW]);
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual([BROWSER_VIEW]);
    expect(ui.get().panelTab).toBe(BROWSER_VIEW);

    ui.switchPanelContext('proj-1', 'sess-b');
    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTabs).toEqual([]);
  });

  it('prunes legacy persisted per-session view tabs from localStorage when catalog registers them', () => {
    storage.set(PANEL_TABS_KEY, JSON.stringify({
      'proj-1': { tabs: ['files', BROWSER_VIEW], tab: BROWSER_VIEW },
      'proj-2': { tabs: [BROWSER_VIEW], tab: BROWSER_VIEW },
    }));

    const ui = createUiStore();
    ui.switchPanelContext('proj-1', 'sess-1');
    ui.setPerSessionViews([BROWSER_VIEW]);

    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTabs).toEqual(['files']);
    expect(ui.get().panelTab).toBe('files');

    const stored = JSON.parse(storage.get(PANEL_TABS_KEY) || '{}') as Record<string, { tabs: string[]; tab: string }>;
    expect(stored['proj-1']).toEqual({ tabs: ['files'], tab: 'files' });
    expect(stored['proj-2']).toBeUndefined();
  });

  it('keeps shell terminal tabs project-scoped and unaffected by per-session isolation', () => {
    const ui = createUiStore();
    ui.setPerSessionViews([BROWSER_VIEW]);
    const shell = terminalTab('term-1');

    ui.switchPanelContext('proj-1', 'sess-a');
    ui.openPanelTab(shell);
    ui.openPanelTab(BROWSER_VIEW);
    ui.selectPanelTab(shell);

    ui.switchPanelContext('proj-1', 'sess-b');
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual([shell]);
    expect(ui.get().panelTab).toBe(shell);
  });

  it('ignores per-session view opens without an active session and does not reopen closed project tabs when reopening a session tab', () => {
    storage.set(PANEL_TABS_KEY, JSON.stringify({
      'proj-1': { tabs: ['files'], tab: 'files' },
    }));
    const ui = createUiStore();
    ui.setPerSessionViews([BROWSER_VIEW]);

    // On project home (no active session), opening a per-session view never leaks into project tabs.
    ui.switchPanelContext('proj-1', '');
    ui.openPanelTab(BROWSER_VIEW);
    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTabs).toEqual(['files']);

    // In Session A, opening Browser, closing panel, and reopening panel keeps project bucket closed.
    ui.switchPanelContext('proj-1', 'sess-a');
    ui.openPanelTab(BROWSER_VIEW);
    ui.setPanelOpen(false);
    ui.setPanelOpen(true);
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTab).toBe(BROWSER_VIEW);

    // Switching to Session B therefore keeps the panel closed instead of opening saved Files.
    ui.switchPanelContext('proj-1', 'sess-b');
    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTabs).toEqual(['files']);
  });
});
