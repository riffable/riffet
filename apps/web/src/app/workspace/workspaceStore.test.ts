import type { Session } from '@contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from '@/lib/store';
import type { ListsStore } from '../state/listsStore';
import type { NavStore } from '../state/navStore';
import type { WorkbenchHandlers } from '../state/stores';
import type { UiState, UiStore } from '../state/uiStore';
import { fileDrafts } from '../panels/fileDrafts';
import { activeSessionIdOf, createWorkspaceStore, resolveSplitOrientation, shouldShowPaneTabs } from './workspaceStore';
import { fileTabId, homeTabId, REVIEW_TAB_ID } from './types';

const storage = new Map<string, string>();

function session(id: string, projectId = 'project'): Session {
  return {
    id,
    projectId,
    kind: 'native',
    title: id,
    tags: [],
    state: 'idle',
    mode: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function called(id: string, caller = 'caller'): Session {
  return { ...session(id), origin: { kind: 'call', sessionId: caller } };
}

function dependencies(sessions = [session('one')], selected = sessions[0]?.id ?? '') {
  const listsBase = createStore({
    loaded: true,
    status: 'fresh' as const,
    sessions,
    projects: [{ id: 'project', system: undefined, mainSessionId: undefined }],
  });
  const lists = {
    ...listsBase,
    upsertSession(next: Session) {
      listsBase.set((current) => ({ sessions: current.sessions.map((item) => item.id === next.id ? next : item) }));
    },
  } as unknown as ListsStore;
  const navState = createStore({
    visit: { id: 'initial', state: {} },
    projectId: selected ? sessions.find((item) => item.id === selected)?.projectId ?? 'project' : 'project',
    sessionId: selected,
    pluginsOpen: false,
    statsOpen: false,
    tasksOpen: false,
    automationsOpen: false,
    councilOpen: false,
    marksOpen: false,
    designOpen: false,
    settingsOpen: false,
    extensionsOpen: false,
    mainViewId: '',
    attemptsGroupId: '',
  });
  const nav = {
    ...navState,
    captureVisit: vi.fn(),
    navigate: (change: () => void) => { change(); return Promise.resolve(true); },
    resolveSelection: (value: Session) => ({ projectId: value.projectId, sessionId: value.id, memberId: '' }),
  } as unknown as NavStore;
  const uiBase = createStore<Pick<UiState, 'nativeRunSeed'>>({});
  const ui = { ...uiBase, clearReferencesFor: vi.fn() } as unknown as UiStore;
  const handlers = {
    selectSession: vi.fn(),
    reload: vi.fn(),
    sessionAction: vi.fn(),
    openMark: vi.fn(),
    openAssistant: vi.fn(() => false),
    openMemberConfig: vi.fn(),
    openPluginView: vi.fn(() => false),
    toggleTerminal: vi.fn(),
    quoteInProject: vi.fn(() => false),
  } satisfies WorkbenchHandlers;
  return { lists, nav, ui, handlers };
}

function clearFileDrafts() {
  for (const path of fileDrafts.pathsOf('project')) fileDrafts.drop('project', path);
}

beforeEach(() => {
  storage.clear();
  clearFileDrafts();
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    addEventListener: vi.fn(),
  });
});

afterEach(() => {
  clearFileDrafts();
  vi.unstubAllGlobals();
});

describe('workspace invariants', () => {
  it('keeps only the shown conversation in each pane while the tab bar is off', () => {
    // Tabs gathered while the bar was on, or by an older version while it was off.
    storage.set('riffet.workspace.v1', JSON.stringify({
      panes: [{ id: 'pane-1', tabs: [
        { id: 'session:one', kind: 'session', sessionId: 'one', preview: false },
        { id: 'session:two', kind: 'session', sessionId: 'two', preview: true },
      ], activeTabId: 'session:two', weight: 1 }],
      activePaneId: 'pane-1', activeSessionPaneId: 'pane-1',
    }));
    const workspace = createWorkspaceStore(dependencies([session('one'), session('two'), session('three'), session('four')], 'two'));
    const sessionsIn = (index: number) => workspace.get().panes[index]!.tabs.flatMap((tab) => tab.kind === 'session' ? [tab.sessionId] : []);
    expect(sessionsIn(0)).toEqual(['two']);

    // Nothing gathers out of sight: a kept open replaces the conversation shown.
    workspace.keepOnOpen('three');
    workspace.openSession('three', { keep: true });
    expect(sessionsIn(0)).toEqual(['three']);

    // Opening beside it brings only that conversation, and the first pane keeps its one.
    workspace.openSession('four', { split: true, keep: true });
    expect(workspace.get().panes).toHaveLength(2);
    expect([sessionsIn(0), sessionsIn(1)]).toEqual([['three'], ['four']]);

    // Turning the bar on starts from what is shown; turning it off again closes the rest.
    workspace.setStyle('inline');
    workspace.openSession('one', { keep: true, paneId: workspace.get().panes[0]!.id });
    expect(sessionsIn(0)).toEqual(['three', 'one']);
    workspace.setStyle('off');
    expect(sessionsIn(0)).toEqual(['one']);
  });

  it('migrates legacy session tabs into the default pane', () => {
    storage.set('riffet.sessionTabStyle', 'inline');
    storage.set('riffet.sessionTabs.v1', JSON.stringify([
      { sessionId: 'one', preview: false },
      { sessionId: 'two', preview: true },
    ]));
    const workspace = createWorkspaceStore(dependencies([session('one'), session('two')]));

    expect(workspace.get().panes).toHaveLength(1);
    expect(workspace.get().panes[0]).toMatchObject({
      id: 'pane-1',
      tabs: [
        { id: 'session:one', sessionId: 'one', preview: false },
        { id: 'session:two', sessionId: 'two', preview: true },
      ],
    });
    expect(JSON.parse(storage.get('riffet.workspace.v1')!)).toMatchObject({ activePaneId: 'pane-1' });
  });

  it('migrates old pinned and follow diffs plus files without a view', () => {
    storage.set('riffet.workspace.v1', JSON.stringify({
      panes: [
        {
          id: 'pane-1',
          tabs: [
            {
              id: 'diff:pinned:old',
              kind: 'diff',
              mode: 'pinned',
              scope: 'session',
              projectId: 'project',
              sessionId: 'one',
              path: 'src/index.ts',
              preferSession: true,
              outsideProject: true,
              preview: true,
            },
            {
              id: 'file:old-id',
              kind: 'file',
              projectId: 'project',
              path: 'src/legacy.ts',
              preview: false,
            },
          ],
          activeTabId: 'diff:pinned:old',
          weight: 1,
        },
        {
          id: 'pane-2',
          tabs: [{
            id: 'diff:follow:pane-2',
            kind: 'diff',
            mode: 'follow',
            scope: 'git',
            path: 'src/follow.ts',
            preview: true,
          }],
          activeTabId: 'diff:follow:pane-2',
          weight: 1,
        },
      ],
      activePaneId: 'pane-2',
      activeSessionPaneId: 'pane-1',
    }));

    const workspace = createWorkspaceStore(dependencies([session('one')], ''));
    const tabs = workspace.get().panes.flatMap((pane) => pane.tabs);

    expect(tabs).toContainEqual({
      id: fileTabId('project', 'src/index.ts'),
      kind: 'file',
      projectId: 'project',
      path: 'src/index.ts',
      view: 'diff',
      diffScope: 'session',
      sessionId: 'one',
      preferSession: true,
      outsideProject: true,
      preview: true,
    });
    expect(tabs).toContainEqual({
      id: fileTabId('project', 'src/legacy.ts'),
      kind: 'file',
      projectId: 'project',
      path: 'src/legacy.ts',
      view: 'code',
      preview: false,
    });
    expect(tabs).toContainEqual({
      id: REVIEW_TAB_ID,
      kind: 'review',
      scope: 'git',
      path: 'src/follow.ts',
      preview: false,
    });
    expect(workspace.get().panes[1]!.activeTabId).toBe(REVIEW_TAB_ID);
    expect(storage.get('riffet.workspace.v1')).not.toContain('"kind":"diff"');
  });

  it('focuses an existing session normally and moves it instead of duplicating it for side opening', () => {
    storage.set('riffet.sessionTabStyle', 'inline');
    const workspace = createWorkspaceStore(dependencies([session('one'), session('two')]));
    workspace.add('two');
    workspace.openSession('two', { keep: true });
    workspace.openSession('one');
    expect(workspace.get().activePaneId).toBe('pane-1');

    workspace.openSession('one', { split: true });
    const locations = workspace.get().panes.flatMap((pane) =>
      pane.tabs.filter((tab) => tab.kind === 'session' && tab.sessionId === 'one').map(() => pane.id));
    expect(workspace.get().panes).toHaveLength(2);
    expect(locations).toHaveLength(1);
    expect(locations[0]).not.toBe('pane-1');
  });

  it('keeps one file in place when opening its diff and moves it only for an explicit split', () => {
    const workspace = createWorkspaceStore(dependencies());
    workspace.openFile({ projectId: 'project', path: 'src/index.ts', keep: true });
    expect(workspace.get().panes).toHaveLength(1);
    workspace.openFile({
      projectId: 'project',
      path: 'src/index.ts',
      view: 'diff',
      diffScope: 'session',
      sessionId: 'one',
      preferSession: true,
      line: 8,
      side: true,
      keep: true,
    });

    const files = workspace.get().panes.flatMap((pane) =>
      pane.tabs.flatMap((tab) => tab.kind === 'file' && tab.path === 'src/index.ts' ? [{ paneId: pane.id, tab }] : []));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      paneId: 'pane-1',
      tab: {
        id: fileTabId('project', 'src/index.ts'),
        view: 'diff',
        diffScope: 'session',
        sessionId: 'one',
        preferSession: true,
        line: 8,
      },
    });
    workspace.openFile({ projectId: 'project', path: 'src/index.ts', split: true });
    expect(workspace.get().panes.map((pane) => pane.activeTabId)).toEqual(['session:one', fileTabId('project', 'src/index.ts')]);
  });

  it('reissues the same file jump without persisting the request counter', () => {
    const workspace = createWorkspaceStore(dependencies());
    const file = { projectId: 'project', path: 'src/index.ts', line: 42 };
    const fileTab = () => workspace.get().panes.flatMap((pane) => pane.tabs).find((tab) => tab.kind === 'file');

    workspace.openFile({ ...file, column: 9, split: true });
    const first = fileTab();
    workspace.openFile({ ...file, column: 9 });
    expect(fileTab()?.lineRequest).not.toBe(first?.lineRequest);

    workspace.openFile(file);
    expect(fileTab()).toMatchObject({ line: 42 });
    expect(fileTab()?.column).toBeUndefined();
    expect(storage.get('riffet.workspace.v1')).not.toContain('"lineRequest"');
    const restored = createWorkspaceStore(dependencies()).get().panes.flatMap((pane) => pane.tabs).find((tab) => tab.kind === 'file');
    expect(restored).toMatchObject({ line: 42 });
  });

  it('keeps one review globally and pins its current file as a file diff without removing review', () => {
    const workspace = createWorkspaceStore(dependencies());
    workspace.openFile({ projectId: 'project', path: 'src/index.ts', paneId: 'pane-1', side: false, keep: true });
    workspace.focusTab('pane-1', 'session:one');
    workspace.openReview({ path: 'src/first.ts', split: true });
    workspace.openReview({ path: 'src/index.ts' });

    let reviews = workspace.get().panes.flatMap((pane) =>
      pane.tabs.flatMap((tab) => tab.kind === 'review' ? [{ paneId: pane.id, tab }] : []));
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ paneId: 'pane-2', tab: { id: REVIEW_TAB_ID, path: 'src/index.ts' } });
    expect(workspace.get().lastDiffPathBySession.one).toBe('src/index.ts');

    workspace.pinReviewFile('pane-2', REVIEW_TAB_ID, {
      projectId: 'project',
      path: 'src/index.ts',
      sessionId: 'one',
      preferSession: true,
    });

    const pane = workspace.get().panes.find((item) => item.id === 'pane-2')!;
    expect(pane.tabs.some((tab) => tab.kind === 'review')).toBe(true);
    expect(pane.tabs.filter((tab) => tab.kind === 'file')).toEqual([
      expect.objectContaining({
        id: fileTabId('project', 'src/index.ts'),
        view: 'diff',
        diffScope: 'session',
        sessionId: 'one',
        preferSession: true,
        preview: false,
      }),
    ]);
    expect(pane.activeTabId).toBe(fileTabId('project', 'src/index.ts'));

    workspace.openFollowDiff();
    reviews = workspace.get().panes.flatMap((item) =>
      item.tabs.flatMap((tab) => tab.kind === 'review' ? [{ paneId: item.id, tab }] : []));
    expect(reviews).toHaveLength(1);
    expect(workspace.get().panes.find((item) => item.id === 'pane-2')!.activeTabId).toBe(REVIEW_TAB_ID);
  });

  it('never grows beyond two panes or empties a lone tab when splitting', () => {
    const workspace = createWorkspaceStore(dependencies());
    workspace.splitCurrent();
    expect(workspace.get().panes.map((pane) => pane.activeTabId)).toEqual(['session:one']);

    workspace.openFile({ projectId: 'project', path: 'src/index.ts', keep: true });
    workspace.splitCurrent();
    expect(workspace.get().panes.map((pane) => pane.weight)).toEqual([0.5, 0.5]);

    workspace.splitCurrent();
    expect(workspace.get().panes).toHaveLength(2);
    workspace.focusPane('pane-1');
    workspace.splitCurrent('pane-1');
    expect(workspace.get().panes).toHaveLength(2);
    expect(workspace.get().panes[0]!.tabs).toHaveLength(1);
    expect(workspace.get().panes[0]!.tabs[0]).toMatchObject({ kind: 'session', sessionId: 'one' });
  });

  it('keeps session focus independent and reclaims an emptied file pane', () => {
    const deps = dependencies([session('one'), session('two')]);
    const workspace = createWorkspaceStore(deps);
    workspace.openFile({ projectId: 'project', path: 'src/index.ts', split: true });

    expect(workspace.get()).toMatchObject({ activePaneId: 'pane-2', activeSessionPaneId: 'pane-1' });
    expect(activeSessionIdOf(workspace.get())).toBe('one');
    const pane = workspace.get().panes[1]!;
    deps.nav.set({ sessionId: 'two' });
    expect(workspace.get().panes.map((item) => item.activeTabId)).toEqual(['session:two', pane.activeTabId]);
    workspace.closeTab(pane.id, pane.activeTabId);

    expect(workspace.get().panes).toHaveLength(1);
    expect(workspace.get().panes[0]!.weight).toBe(1);
  });

  it('keeps a dirty file tab when discard is cancelled and closes it after confirmation', async () => {
    const confirmDiscard = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const workspace = createWorkspaceStore({ ...dependencies(), confirmDiscard });
    const path = 'src/dirty.ts';
    const tabId = fileTabId('project', path);
    workspace.openFile({ projectId: 'project', path, paneId: 'pane-1', side: false });
    fileDrafts.set('project', path, { base: 'base', text: 'changed' });

    workspace.closeTab('pane-1', tabId);
    await Promise.resolve();

    expect(confirmDiscard).toHaveBeenLastCalledWith([{ projectId: 'project', path }]);
    expect(workspace.get().panes[0]!.tabs.some((tab) => tab.id === tabId)).toBe(true);
    expect(fileDrafts.get('project', path)).toBeDefined();

    workspace.closeTab('pane-1', tabId);
    await Promise.resolve();

    expect(workspace.get().panes[0]!.tabs.some((tab) => tab.id === tabId)).toBe(false);
    expect(fileDrafts.get('project', path)).toBeUndefined();
  });

  it('does not replace a dirty preview file when another preview opens', () => {
    const workspace = createWorkspaceStore(dependencies());
    workspace.openFile({ projectId: 'project', path: 'src/dirty.ts', paneId: 'pane-1', side: false });
    fileDrafts.set('project', 'src/dirty.ts', { base: 'base', text: 'changed' });

    workspace.openFile({ projectId: 'project', path: 'src/next.ts', paneId: 'pane-1', side: false });

    const paths = workspace.get().panes[0]!.tabs.flatMap((tab) => tab.kind === 'file' ? [tab.path] : []);
    expect(paths).toEqual(['src/dirty.ts', 'src/next.ts']);
  });

  it('restores a file tab in its original pane without submitting another navigation', () => {
    const deps = dependencies();
    const workspace = createWorkspaceStore(deps);
    workspace.openFile({ projectId: 'project', path: 'src/main.ts', split: true, keep: true });
    const filePane = workspace.get().activePaneId;
    const tabId = fileTabId('project', 'src/main.ts');
    workspace.focusPane('pane-1');
    const navigate = vi.spyOn(deps.nav, 'navigate');

    deps.nav.set({ visit: { id: 'restored', route: { kind: 'session', sessionId: 'one' }, state: { workspace: { paneId: filePane, tabId } } } });

    expect(workspace.get().activePaneId).toBe(filePane);
    expect(workspace.get().panes.find(pane => pane.id === filePane)?.activeTabId).toBe(tabId);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('falls back to the pane anchor when a file is active', () => {
    const workspace = createWorkspaceStore(dependencies());
    workspace.openFile({ projectId: 'project', path: 'src/index.ts', paneId: 'pane-1', side: false, keep: true });

    expect(workspace.get().panes).toHaveLength(1);
    expect(activeSessionIdOf(workspace.get())).toBe('one');
  });

  it('clears navigation when closing other tabs removes its background session', () => {
    const deps = dependencies();
    const workspace = createWorkspaceStore(deps);
    const tabId = fileTabId('project', 'src/index.ts');
    workspace.openFile({ projectId: 'project', path: 'src/index.ts', paneId: 'pane-1', side: false, keep: true });

    workspace.closeOtherTabs('pane-1', tabId);

    expect(deps.nav.get()).toMatchObject({ projectId: 'project', sessionId: '' });
  });

  it('does not move the only tab out of a pane for side opening', () => {
    const workspace = createWorkspaceStore(dependencies());
    workspace.openReview({ split: true });
    workspace.focusTab('pane-1', 'session:one');

    workspace.openSession('one', { split: true });

    expect(workspace.get().panes).toHaveLength(2);
    expect(workspace.get().panes[0]!.tabs).toEqual([
      expect.objectContaining({ kind: 'session', sessionId: 'one' }),
    ]);
  });

  it('keeps review in the only pane by default', () => {
    const workspace = createWorkspaceStore(dependencies());

    workspace.openReview();

    expect(workspace.get().panes).toHaveLength(1);
    expect(workspace.get().panes[0]!.tabs).toContainEqual(expect.objectContaining({ id: REVIEW_TAB_ID, kind: 'review' }));
  });

  it('shows pane tabs progressively', () => {
    const workspace = createWorkspaceStore(dependencies());
    const single = workspace.get();
    expect(shouldShowPaneTabs(single, single.panes[0]!)).toBe(false);

    workspace.openFile({ projectId: 'project', path: 'src/index.ts', split: true });
    const split = workspace.get();
    expect(split.panes.every((pane) => shouldShowPaneTabs(split, pane))).toBe(true);

    workspace.closePane(split.panes[1]!.id);
    workspace.openFile({ projectId: 'project', path: 'src/other.ts', paneId: 'pane-1', side: false });
    const file = workspace.get();
    expect(shouldShowPaneTabs(file, file.panes[0]!)).toBe(true);
  });

  it('retires deleted sessions but keeps their file tabs as Git diffs', () => {
    storage.set('riffet.sessionTabStyle', 'inline');
    const workspace = createWorkspaceStore(dependencies([session('one'), session('two')]));
    workspace.add('two');
    workspace.openFile({
      projectId: 'project',
      path: 'src/index.ts',
      view: 'diff',
      diffScope: 'session',
      sessionId: 'one',
      preferSession: true,
      side: true,
      keep: true,
    });
    workspace.retire(['one']);

    const tabs = workspace.get().panes.flatMap((pane) => pane.tabs);
    expect(tabs.some((tab) => tab.kind === 'session' && tab.sessionId === 'one')).toBe(false);
    expect(tabs.some((tab) => tab.kind === 'session' && tab.sessionId === 'two')).toBe(true);
    const file = tabs.find((tab) => tab.kind === 'file' && tab.path === 'src/index.ts');
    expect(file).toMatchObject({ kind: 'file', view: 'diff', diffScope: 'git' });
    expect(file && 'sessionId' in file).toBe(false);
    expect(file && 'preferSession' in file).toBe(false);
  });

  it('resolves split orientation automatically for portrait canvases and persists overrides', () => {
    // Portrait desktop canvases (1080×1920 with/without sidebar, 1440×2560) flip to top/bottom split.
    expect(resolveSplitOrientation('auto', 784, 1800)).toBe('vertical');
    expect(resolveSplitOrientation('auto', 1064, 1800)).toBe('vertical');
    expect(resolveSplitOrientation('auto', 1144, 2440)).toBe('vertical');
    // Narrow canvas unable to fit two 360px side-by-side panes still splits vertically when tall enough.
    expect(resolveSplitOrientation('auto', 680, 700)).toBe('vertical');
    // Landscape desktop canvases stay horizontal.
    expect(resolveSplitOrientation('auto', 1200, 820)).toBe('horizontal');
    expect(resolveSplitOrientation('auto', 900, 900)).toBe('horizontal');
    // Too short for two vertical panes falls back to horizontal.
    expect(resolveSplitOrientation('auto', 400, 480)).toBe('horizontal');
    // Explicit overrides always win over aspect ratio.
    expect(resolveSplitOrientation('horizontal', 784, 1800)).toBe('horizontal');
    expect(resolveSplitOrientation('vertical', 1440, 900)).toBe('vertical');

    const workspace = createWorkspaceStore(dependencies([session('one')]));
    expect(workspace.get().splitOrientation).toBe('auto');
    workspace.toggleSplitOrientation('vertical');
    expect(workspace.get().splitOrientation).toBe('horizontal');
    expect(storage.get('riffet.workspaceSplitOrientation')).toBe('horizontal');

    const reloaded = createWorkspaceStore(dependencies([session('one')]));
    expect(reloaded.get().splitOrientation).toBe('horizontal');
    reloaded.setSplitOrientation('auto');
    expect(storage.get('riffet.workspaceSplitOrientation')).toBeUndefined();
  });

  it('returns to the same session after visiting home without capturing home into the session visit', () => {
    const deps = dependencies([session('one')]);
    const workspace = createWorkspaceStore(deps);
    const readVisit = vi.mocked(deps.nav.captureVisit).mock.calls[0]?.[0];
    expect(readVisit).toBeTypeOf('function');

    deps.nav.set({
      sessionId: '',
      visit: { id: 'home', route: { kind: 'project', projectId: 'project' }, state: {} },
    });
    expect(workspace.get().panes[0]!.activeTabId).toBe(homeTabId('pane-1'));
    expect(activeSessionIdOf(workspace.get())).toBe('');
    expect(readVisit?.()).toEqual({ workspace: { paneId: 'pane-1', tabId: homeTabId('pane-1') } });

    deps.nav.set({
      sessionId: 'one',
      visit: { id: 'revisit-one', route: { kind: 'session', sessionId: 'one' }, state: {} },
    });
    expect(workspace.get().panes[0]!.activeTabId).toBe('session:one');
    expect(workspace.get().panes[0]!.tabs.some((tab) => tab.kind === 'home')).toBe(false);
    expect(activeSessionIdOf(workspace.get())).toBe('one');

    // Focusing a kept home tab while nav is still on session 'one' must not capture home into session 'one'.
    deps.nav.set({
      sessionId: '',
      visit: { id: 'home-kept', route: { kind: 'project', projectId: 'project' }, state: {} },
    });
    workspace.keepTab('pane-1', homeTabId('pane-1'));
    workspace.focusTab('pane-1', 'session:one');
    expect(deps.nav.get().sessionId).toBe('one');

    let capturedBeforeLeave: ReturnType<NonNullable<typeof readVisit>> = { workspace: { paneId: 'sentinel' } };
    vi.spyOn(deps.nav, 'navigate').mockImplementation((change) => {
      capturedBeforeLeave = readVisit?.();
      change();
      return Promise.resolve(true);
    });
    workspace.focusTab('pane-1', homeTabId('pane-1'));

    expect(capturedBeforeLeave).toBeUndefined();
    expect(deps.nav.get().sessionId).toBe('');
  });

  it('ignores mismatched saved home or session tabs when restoring history visits', () => {
    const deps = dependencies([session('one')]);
    const workspace = createWorkspaceStore(deps);

    deps.nav.set({
      sessionId: '',
      visit: { id: 'home', route: { kind: 'project', projectId: 'project' }, state: {} },
    });
    workspace.keepTab('pane-1', homeTabId('pane-1'));

    deps.nav.set({
      sessionId: 'one',
      visit: {
        id: 'stale-session-visit',
        route: { kind: 'session', sessionId: 'one' },
        state: { workspace: { paneId: 'pane-1', tabId: homeTabId('pane-1') } },
      },
    });
    expect(workspace.get().panes[0]!.activeTabId).toBe('session:one');

    deps.nav.set({
      sessionId: '',
      visit: {
        id: 'stale-home-visit',
        route: { kind: 'project', projectId: 'project' },
        state: { workspace: { paneId: 'pane-1', tabId: 'session:one' } },
      },
    });
    expect(workspace.get().panes[0]!.activeTabId).toBe(homeTabId('pane-1'));
  });

  it('recovers from home in split panes and on list refresh without disrupting active file or review tabs', () => {
    const deps = dependencies([session('one'), session('two')]);
    const workspace = createWorkspaceStore(deps);
    const fileId = fileTabId('project', 'src/index.ts');
    workspace.openFile({ projectId: 'project', path: 'src/index.ts', split: true, keep: true });

    // Home opened from the secondary file pane, then selecting the original session restores session focus and cleans preview home.
    deps.nav.set({
      sessionId: '',
      visit: { id: 'split-home', route: { kind: 'project', projectId: 'project' }, state: {} },
    });
    expect(workspace.get().panes[1]!.activeTabId).toBe(homeTabId('pane-2'));
    expect(activeSessionIdOf(workspace.get())).toBe('');

    deps.nav.set({
      sessionId: 'one',
      visit: { id: 'split-one', route: { kind: 'session', sessionId: 'one' }, state: {} },
    });
    expect(workspace.get().activePaneId).toBe('pane-1');
    expect(workspace.get().panes.map((pane) => pane.activeTabId)).toEqual(['session:one', fileId]);

    // List refreshes keep active file or review tabs in place when they belong to the selected session.
    workspace.closePane('pane-2');
    workspace.openFile({ projectId: 'project', path: 'src/index.ts', paneId: 'pane-1', side: false, keep: true });
    deps.lists.set({ sessions: [session('one'), session('two')] });
    expect(workspace.get().panes[0]!.activeTabId).toBe(fileId);

    workspace.openReview();
    deps.lists.set({ sessions: [session('one'), session('two')] });
    expect(workspace.get().panes[0]!.activeTabId).toBe(REVIEW_TAB_ID);

    // Persisted active home tab is replaced with the selected session on bootstrap/list load.
    storage.set('riffet.workspace.v1', JSON.stringify({
      panes: [{
        id: 'pane-1',
        tabs: [
          { id: 'session:one', kind: 'session', sessionId: 'one', preview: false },
          { id: homeTabId('pane-1'), kind: 'home', projectId: 'project', preview: true },
        ],
        activeTabId: homeTabId('pane-1'),
        anchorTabId: 'session:one',
        weight: 1,
      }],
      activePaneId: 'pane-1',
      activeSessionPaneId: 'pane-1',
    }));
    const reloaded = createWorkspaceStore(dependencies([session('one')], 'one'));
    expect(reloaded.get().panes[0]!.activeTabId).toBe('session:one');
    expect(reloaded.get().panes[0]!.tabs.some((tab) => tab.kind === 'home')).toBe(false);
  });

  it('opens called sessions beside a specified source pane and declines excluded sessions', () => {
    const memberCall: Session = { ...session('member-call'), agentMemberId: 'member-1' };
    const archivedCall: Session = { ...session('archived-call'), archivedAt: '2026-01-02T00:00:00.000Z' };
    const deps = dependencies([session('caller'), called('call-a'), called('call-b'), session('other'), memberCall, archivedCall]);
    const workspace = createWorkspaceStore(deps);

    // Single pane splits beside the caller pane and focuses the called session.
    expect(workspace.openSession('call-a', { split: true, fromPaneId: 'pane-1' })).toBe(true);
    expect(workspace.get().panes.map((pane) => pane.activeTabId)).toEqual(['session:caller', 'session:call-a']);
    expect(workspace.get().activePaneId).toBe('pane-2');

    // Even while pane-2 holds focus, opening a second call from pane-1 replaces pane-2 and keeps pane-1 intact.
    expect(workspace.openSession('call-b', { split: true, fromPaneId: 'pane-1' })).toBe(true);
    expect(workspace.get().panes.map((pane) => pane.activeTabId)).toEqual(['session:caller', 'session:call-b']);
    expect(workspace.get().panes[1]!.tabs.map((tab) => tab.id)).toEqual(['session:call-b']);

    // Member and archived calls return false so the caller can fall back to full-page navigation.
    expect(workspace.openSession('member-call', { split: true, fromPaneId: 'pane-1' })).toBe(false);
    expect(workspace.openSession('archived-call', { split: true, fromPaneId: 'pane-1' })).toBe(false);
    expect(workspace.get().panes.map((pane) => pane.activeTabId)).toEqual(['session:caller', 'session:call-b']);

    deps.nav.set({ sessionId: 'other' });
    expect(workspace.get().panes.map((pane) => pane.activeTabId)).toEqual(['session:other']);
    deps.nav.set({ sessionId: 'caller' });
    expect(workspace.get().panes.map((pane) => pane.activeTabId)).toEqual(['session:caller', 'session:call-b']);
    expect(activeSessionIdOf(workspace.get())).toBe('caller');

    workspace.closeTab('pane-2', 'session:call-b');
    deps.nav.set({ sessionId: 'other' });
    deps.nav.set({ sessionId: 'caller' });
    expect(workspace.get().panes).toHaveLength(1);
  });

  it('keeps automatic splits scoped to each caller across reload and retires hidden calls', () => {
    const sessions = [session('caller'), called('call'), session('other'), called('second', 'other')];
    const deps = dependencies(sessions);
    const workspace = createWorkspaceStore(deps);
    const beside = { split: true, fromPaneId: 'pane-1' };
    workspace.openSession('call', beside);
    deps.nav.set({ sessionId: 'other' });
    workspace.openSession('second', beside);

    const after = dependencies(sessions, 'second');
    const reloaded = createWorkspaceStore(after);
    after.nav.set({ sessionId: 'caller' });
    expect(reloaded.get().panes.map((pane) => pane.activeTabId)).toEqual(['session:caller', 'session:call']);
    after.lists.upsertSession({ ...called('second', 'other'), archivedAt: '2026-01-02T00:00:00.000Z' });
    after.lists.upsertSession(called('second', 'other'));
    after.nav.set({ sessionId: 'other' });
    expect(reloaded.get().panes.map((pane) => pane.activeTabId)).toEqual(['session:other']);
  });

  it('preserves manual panes when opening a call or taking over an automatic split', () => {
    const deps = dependencies([session('caller'), called('call'), session('other')]);
    const workspace = createWorkspaceStore(deps);
    workspace.openSession('other', { split: true, keep: true });
    workspace.openSession('call', { split: true, fromPaneId: 'pane-1' });
    deps.nav.set({ sessionId: 'other' });
    expect(workspace.get().panes.map((pane) => pane.activeTabId)).toEqual(['session:caller', 'session:other']);

    workspace.closePane('pane-2');
    workspace.openSession('call', { split: true, fromPaneId: 'pane-1' });
    workspace.resizePanes([3, 2]);
    deps.nav.set({ sessionId: 'other' });
    expect(workspace.get().panes.map((pane) => pane.weight)).toEqual([0.6, 0.4]);
  });

  it('keeps the remaining call scoped when closing a sibling and respects an explicit close after folding', () => {
    const deps = dependencies([session('caller'), called('first'), called('second'), session('other')]);
    const workspace = createWorkspaceStore(deps);
    workspace.setStyle('inline');
    workspace.setOpenMode('keep');
    const beside = { split: true, fromPaneId: 'pane-1' };
    workspace.openSession('first', beside);
    workspace.openSession('second', beside);
    workspace.closeTab('pane-2', 'session:second');
    expect(workspace.get().panes.map((pane) => pane.activeTabId)).toEqual(['session:caller', 'session:first']);

    deps.nav.set({ sessionId: 'other' });
    expect(workspace.get().panes.map((pane) => pane.activeTabId)).toEqual(['session:other']);
    workspace.closeTab('pane-1', 'session:first');
    deps.nav.set({ sessionId: 'caller' });
    expect(workspace.get().panes.map((pane) => pane.activeTabId)).toEqual(['session:caller']);
  });

  it('keeps tabs unique when switching out of an automatic split and back via tabs', () => {
    const deps = dependencies([session('caller'), called('call'), called('second'), session('other')]);
    const workspace = createWorkspaceStore(deps);
    workspace.setStyle('inline');
    workspace.setOpenMode('keep');
    workspace.openSession('other');
    workspace.openSession('caller');
    workspace.openSession('call', { split: true, fromPaneId: 'pane-1' });
    workspace.openSession('second', { split: true, fromPaneId: 'pane-1' });
    workspace.focusTab('pane-2', 'session:call');
    expect(workspace.get().panes.map((pane) => pane.activeTabId)).toEqual(['session:caller', 'session:call']);
    workspace.focusTab('pane-1', 'session:other');
    expect(workspace.get().panes).toHaveLength(1);
    expect(workspace.get().panes[0]!.tabs.map((tab) => tab.id)).toContain('session:call');
    workspace.focusTab('pane-1', 'session:caller');
    expect(workspace.get().panes.map((pane) => pane.activeTabId)).toEqual(['session:caller', 'session:call']);
    expect(workspace.get().panes.flatMap((pane) => pane.tabs)).toHaveLength(4);
  });
});
