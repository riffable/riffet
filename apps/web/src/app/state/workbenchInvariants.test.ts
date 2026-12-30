import type { Session } from '@contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from '@/lib/store';
import { panelScopeKey, terminalTab } from '../panels/panelTabs';
import { createWorkspaceStore } from '../workspace/workspaceStore';
import { sessionTabId } from '../workspace/types';
import type { ListsStore } from './listsStore';
import { clearNavigationVisits, createNavStore, NO_PAGE } from './navStore';
import type { WorkbenchHandlers } from './stores';
import { createUiStore } from './uiStore';

const BROWSER_VIEW = 'riffet.browser/panel';

const history = vi.hoisted(() => ({
  installHistory: vi.fn(),
  commitPageUrl: vi.fn(),
  currentPageEntry: vi.fn(),
  backToPreviousPage: vi.fn(),
  isPageHistoryRestoring: () => false,
}));

vi.mock('@/lib/overlay-navigation', () => history);

let storage: Map<string, string>;

function makeSession(id: string, projectId = 'proj-1', extra: Partial<Session> = {}): Session {
  return {
    id,
    projectId,
    kind: 'native',
    title: id,
    tags: [],
    state: 'idle',
    mode: '',
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    ...extra,
  };
}

function createWorkbenchHarness(sessions: Session[]) {
  const listsBase = createStore({
    loaded: true,
    status: 'fresh' as const,
    sessions,
    projects: [{ id: 'proj-1', system: undefined, mainSessionId: undefined }],
  });
  const lists = {
    ...listsBase,
    upsertSession(next: Session) {
      listsBase.set((current) => ({ sessions: current.sessions.map((item) => (item.id === next.id ? next : item)) }));
    },
  } as unknown as ListsStore;

  const nav = createNavStore();
  nav.setSelectionSource(() => ({ sessions: listsBase.get().sessions, projects: listsBase.get().projects as never[], teamMembers: [] }));
  const ui = createUiStore();
  ui.setPerSessionViews([BROWSER_VIEW]);

  // Mirrors Workbench.tsx's layout effect syncing uiStore panel context whenever nav selection changes.
  const syncPanelFromNav = () => {
    const { projectId, sessionId, memberId } = nav.get();
    const activeSession = sessions.find((item) => item.id === sessionId);
    const scope = panelScopeKey(projectId || activeSession?.projectId || '', activeSession?.agentMemberId || memberId || undefined);
    ui.switchPanelContext(scope, sessionId);
  };
  nav.subscribe(syncPanelFromNav);

  const handlers = {
    selectSession: (value: Session) => {
      nav.set({ ...NO_PAGE, ...nav.resolveSelection(value) });
      syncPanelFromNav();
    },
    openSessionById: (id: string) => {
      const target = listsBase.get().sessions.find((item) => item.id === id);
      if (target) handlers.selectSession(target);
    },
    reload: vi.fn(),
    sessionAction: vi.fn(),
    openMark: vi.fn(),
    openAssistant: vi.fn(() => false),
    openMemberConfig: vi.fn(),
    openPluginView: vi.fn(() => false),
    toggleTerminal: vi.fn(),
    quoteInProject: vi.fn(() => false),
  } satisfies WorkbenchHandlers;

  const workspace = createWorkspaceStore({ lists, nav, ui, handlers });

  return { lists, nav, ui, workspace, handlers, syncPanelFromNav };
}

beforeEach(() => {
  vi.resetAllMocks();
  storage = new Map();
  const localStorageMock = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  };
  vi.stubGlobal('window', {
    innerWidth: 1440,
    innerHeight: 900,
    location: { pathname: '/', search: '', hash: '' },
    matchMedia: () => ({ matches: false }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    localStorage: localStorageMock,
  });
  vi.stubGlobal('localStorage', localStorageMock);
  clearNavigationVisits();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('workbench user-facing invariants', () => {
  it('keeps side panel, tabs, and references strictly isolated when switching conversations in the same project', () => {
    const sessA = makeSession('sess-a', 'proj-1');
    const sessB = makeSession('sess-b', 'proj-1');
    const { ui, handlers } = createWorkbenchHarness([sessA, sessB]);
    const shell = terminalTab('term-a');

    // User opens Session A, expands the side panel with Files + Shell + Browser, and adds a reference.
    handlers.selectSession(sessA);
    ui.openPanelTab('files');
    ui.openPanelTab(shell);
    ui.openPanelTab(BROWSER_VIEW);
    ui.addReferenceFor('sess-a', { kind: 'file', path: 'src/a.ts' });

    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['files', shell, BROWSER_VIEW]);
    expect(ui.get().panelTab).toBe(BROWSER_VIEW);

    // User switches to Session B in the same project: panel must be closed and Session A's state must not leak.
    handlers.selectSession(sessB);
    expect(ui.get().panelOpen).toBe(false);
    expect(ui.get().panelTabs).toEqual([]);
    expect(ui.referencesFor('sess-b')).toEqual([]);

    // User opens Changes and adds a different reference in Session B.
    ui.openPanelTab('changes');
    ui.addReferenceFor('sess-b', { kind: 'file', path: 'src/b.ts' });
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['changes']);

    // Returning to Session A restores Session A's exact panel and references.
    handlers.selectSession(sessA);
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['files', shell, BROWSER_VIEW]);
    expect(ui.get().panelTab).toBe(BROWSER_VIEW);
    expect(ui.referencesFor('sess-a')).toEqual([{ kind: 'file', path: 'src/a.ts' }]);
  });

  it('suspends automatic call split and isolates side panels when switching away from a caller conversation', () => {
    const caller = makeSession('sess-caller', 'proj-1');
    const callee = makeSession('sess-callee', 'proj-1', { origin: { kind: 'call', sessionId: 'sess-caller' } });
    const other = makeSession('sess-other', 'proj-1');
    const { ui, workspace, handlers } = createWorkbenchHarness([caller, callee, other]);

    handlers.selectSession(caller);
    workspace.openSession(caller.id);
    ui.openPanelTab('files');
    const callerPaneId = workspace.get().panes[0]!.id;

    // Opening a called conversation from the caller splits into two panes automatically.
    expect(workspace.openSession(callee.id, { split: true, fromPaneId: callerPaneId })).toBe(true);
    expect(workspace.get().panes).toHaveLength(2);

    // Switching to an unrelated conversation collapses the automatic split and keeps its own panel closed.
    handlers.selectSession(other);
    workspace.openSession(other.id);
    expect(workspace.get().panes).toHaveLength(1);
    expect(ui.get().panelOpen).toBe(false);

    // Returning to the caller restores both the automatic call split and the caller's own side panel.
    handlers.selectSession(caller);
    workspace.openSession(caller.id);
    expect(workspace.get().panes).toHaveLength(2);
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['files']);
  });

  it('enforces single-instance tabs across split panes and clears references only when a conversation is deleted', () => {
    const sessA = makeSession('sess-a', 'proj-1');
    const sessB = makeSession('sess-b', 'proj-1');
    const { lists, ui, workspace, handlers } = createWorkbenchHarness([sessA, sessB]);

    handlers.selectSession(sessA);
    workspace.openSession(sessA.id, { keep: true });
    workspace.openSession(sessB.id, { split: true, keep: true });
    ui.addReferenceFor(sessA.id, { kind: 'file', path: 'src/a.ts' });
    ui.addReferenceFor(sessB.id, { kind: 'file', path: 'src/b.ts' });

    // Opening Session B again in the first pane moves it rather than duplicating it.
    const [left, right] = workspace.get().panes;
    expect(left && right).toBeTruthy();
    const tabIdB = sessionTabId(sessB.id);
    workspace.openSession(sessB.id, { keep: true, paneId: left!.id });
    const totalOccurrences = () => workspace.get().panes.flatMap((pane) => pane.tabs).filter((tab) => tab.id === tabIdB).length;
    expect(totalOccurrences()).toBe(1);

    // Merely closing Session B's tab keeps its pending reference in case the user reopens it.
    const ownerPane = workspace.get().panes.find((pane) => pane.tabs.some((tab) => tab.id === tabIdB))!;
    workspace.closeTab(ownerPane.id, tabIdB);
    expect(ui.referencesFor(sessB.id)).toEqual([{ kind: 'file', path: 'src/b.ts' }]);

    // Reopening Session B and then deleting it from the server list closes its tab and clears its references only.
    workspace.openSession(sessB.id, { keep: true });
    lists.set({ sessions: [sessA] });
    expect(totalOccurrences()).toBe(0);
    expect(ui.referencesFor(sessB.id)).toEqual([]);
    expect(ui.referencesFor(sessA.id)).toEqual([{ kind: 'file', path: 'src/a.ts' }]);
  });

  it('preserves a conversation panel and references across an overlay page round-trip', async () => {
    const sessA = makeSession('sess-a', 'proj-1');
    const { nav, ui, handlers } = createWorkbenchHarness([sessA]);

    handlers.selectSession(sessA);
    ui.openPanelTab('changes');
    ui.addReferenceFor('sess-a', { kind: 'file', path: 'src/keep.ts' });

    await nav.navigate(() => nav.openPage('stats'));
    expect(nav.get().statsOpen).toBe(true);

    handlers.selectSession(sessA);
    expect(nav.get().statsOpen).toBe(false);
    expect(ui.get().panelOpen).toBe(true);
    expect(ui.get().panelTabs).toEqual(['changes']);
    expect(ui.referencesFor('sess-a')).toEqual([{ kind: 'file', path: 'src/keep.ts' }]);
  });
});
