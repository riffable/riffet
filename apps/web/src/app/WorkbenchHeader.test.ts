import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { START_TAB, terminalTab } from './panels/panelTabs';
import { createUiStore } from './state/uiStore';

vi.mock('./Header', () => ({ Header: () => null }));
vi.mock('./panels/useSidebarViews', () => ({ useSidebarViews: () => [] }));

import { togglePanelTab } from './WorkbenchHeader';

beforeEach(() => {
  vi.stubGlobal('window', {
    innerWidth: 1440,
    innerHeight: 900,
    matchMedia: () => ({ matches: false }),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('togglePanelTab', () => {
  it('closes and reopens on the last selected terminal tab instead of jumping to another tab', () => {
    const ui = createUiStore();
    const shell = terminalTab('term-3');
    ui.openPanelTab(shell);
    ui.openPanelTab('files');
    ui.set({ panelTab: shell });

    // Closing via the header panel button keeps the terminal tab selected.
    togglePanelTab(ui);
    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTab).toBe(shell);

    // Reopening via the header panel button restores the terminal tab.
    togglePanelTab(ui);
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTab).toBe(shell);
  });

  it('restores the last selected tab after closing the panel via setPanelOpen(false)', () => {
    const ui = createUiStore();
    const shell = terminalTab('term-3');
    ui.openPanelTab(shell);
    ui.openPanelTab('files');
    ui.set({ panelTab: shell });

    ui.setPanelOpen(false);
    togglePanelTab(ui);
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTab).toBe(shell);

    ui.set({ panelTab: 'files' });
    ui.setPanelOpen(false);
    togglePanelTab(ui);
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTab).toBe('files');
  });

  it('opens the start tab when no tabs exist and toggles explicit view tabs as before', () => {
    const ui = createUiStore();

    togglePanelTab(ui);
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTab).toBe(START_TAB);

    togglePanelTab(ui, 'files');
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTab).toBe('files');

    togglePanelTab(ui, 'files');
    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTab).toBe('files');
  });
});
