import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { WORKSPACE_PANE_BUDGET, type Session } from '@contracts';
import { apiFor } from '@/lib/api';
import { confirmDialog } from '@/lib/dialogs';
import { serverOfObject } from '@/lib/server-routing';
import { comparePinnedSessions, sortSessionsByActivity } from '@/lib/session-order';
import { createStore } from '@/lib/store';
import { toast } from '@/lib/toast';
import { errorMessage, isRecord, readStored, writeStored } from '@/lib/utils';
import { fileDrafts } from '../panels/fileDrafts';
import type { ListsStore } from '../state/listsStore';
import { NO_PAGE, type NavStore } from '../state/navStore';
import type { WorkbenchHandlers } from '../state/stores';
import type { UiStore } from '../state/uiStore';
import { isPageOpen, type TabEntry, type TabNewMode, type TabOpenMode, type TabStyle } from '../tabs/tabsStore';
import { activeCall, forgetActiveCall, readCallSplits, reconcileClosedCalls, rememberCall, restoreCall, showsCall, suspendCall } from './callSplits';
import {
  fileTabId,
  homeTabId,
  REVIEW_TAB_ID,
  sessionTabId,
  type DiffScope,
  type FileTabMode,
  type ResolvedSplitOrientation,
  type SplitOrientation,
  type WorkspacePane,
  type WorkspaceState,
  type WorkspaceTab,
} from './types';

const STORAGE = {
  workspace: 'riffet.workspace.v1',
  legacyTabs: 'riffet.sessionTabs.v1',
  style: 'riffet.sessionTabStyle',
  openMode: 'riffet.sessionTabOpen',
  newMode: 'riffet.sessionTabNew',
  splitOrientation: 'riffet.workspaceSplitOrientation',
} as const;

const DEFAULT_TAB_STYLE: TabStyle = 'off';
const DEFAULT_OPEN_MODE: TabOpenMode = 'preview';
const DEFAULT_NEW_MODE: TabNewMode = 'keep';
const DEFAULT_SPLIT_ORIENTATION: SplitOrientation = 'auto';
/** Canvas height/width ratio past which `auto` flips to a top/bottom split (covers 1080×1920, 1440×2560, tall halves). */
const PORTRAIT_SPLIT_RATIO = 1.15;

interface PersistedWorkspace {
  callSplits?: WorkspaceState['callSplits'];
  panes: WorkspacePane[];
  activePaneId: string;
  activeSessionPaneId: string;
}

interface ClosedTab {
  paneId: string;
  tab: WorkspaceTab;
  index: number;
}

export interface WorkspaceDeps {
  lists: ListsStore;
  nav: NavStore;
  ui: UiStore;
  handlers: WorkbenchHandlers;
  confirmDiscard?: (files: readonly { projectId: string; path: string }[]) => Promise<boolean>;
}

export interface SideOptions {
  paneId?: string;
  /** Source pane whose adjacent pane should receive a split/side open instead of reading `activePaneId`. */
  fromPaneId?: string;
  /** Prefer an existing adjacent pane. Files and reviews default to this. */
  side?: boolean;
  /** Explicitly open beside the source, creating a pane if necessary. */
  split?: boolean;
  keep?: boolean;
}

export interface OpenSessionOptions extends SideOptions {}

export interface OpenFileOptions extends SideOptions {
  projectId: string;
  path: string;
  view?: FileTabMode;
  diffScope?: DiffScope;
  sessionId?: string;
  preferSession?: boolean;
  outsideProject?: boolean;
  line?: number;
  column?: number;
}

export interface OpenReviewOptions extends Omit<SideOptions, 'keep'> {
  path?: string;
}

export type OpenFollowDiffOptions = OpenReviewOptions;

export interface PaneTabZones {
  pinned: WorkspaceTab[];
  normal: WorkspaceTab[];
}

function readStyle(): TabStyle {
  const value = readStored(STORAGE.style);
  return value === 'off' || value === 'inline' || value === 'strip' ? value : DEFAULT_TAB_STYLE;
}

function readOpenMode(): TabOpenMode {
  return readStored(STORAGE.openMode) === 'keep' ? 'keep' : DEFAULT_OPEN_MODE;
}

function readNewMode(): TabNewMode {
  return readStored(STORAGE.newMode) === 'preview' ? 'preview' : DEFAULT_NEW_MODE;
}

function readSplitOrientation(): SplitOrientation {
  const value = readStored(STORAGE.splitOrientation);
  return value === 'horizontal' || value === 'vertical' || value === 'auto' ? value : DEFAULT_SPLIT_ORIENTATION;
}

/**
 * Decides the effective split axis for a desktop workspace canvas of `width × height`.
 * In `auto` mode, portrait-shaped canvases (or canvases too narrow for side-by-side panes yet tall
 * enough for two stacked panes) split top/bottom so both conversation and code keep full width.
 */
export function resolveSplitOrientation(
  preference: SplitOrientation,
  width: number,
  height: number,
): ResolvedSplitOrientation {
  if (preference !== 'auto') return preference;
  if (width <= 0 || height <= 0) return 'horizontal';
  const fitsVertical = height >= WORKSPACE_PANE_BUDGET.minPaneHeightPx * 2;
  if (!fitsVertical) return 'horizontal';
  const fitsHorizontal = width >= WORKSPACE_PANE_BUDGET.minPaneWidthPx * 2;
  if (!fitsHorizontal || height >= width * PORTRAIT_SPLIT_RATIO) return 'vertical';
  return 'horizontal';
}

function readLegacyTabs(): TabEntry[] {
  try {
    const value: unknown = JSON.parse(readStored(STORAGE.legacyTabs));
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const tabs: TabEntry[] = [];
    for (const item of value) {
      if (!isRecord(item) || typeof item.sessionId !== 'string' || !item.sessionId || seen.has(item.sessionId)) continue;
      seen.add(item.sessionId);
      tabs.push({ sessionId: item.sessionId, preview: item.preview === true });
      if (tabs.length >= WORKSPACE_PANE_BUDGET.maxTabsPerPane) break;
    }
    let previewSeen = false;
    return tabs.map((tab) => {
      if (!tab.preview) return tab;
      if (previewSeen) return { ...tab, preview: false };
      previewSeen = true;
      return tab;
    });
  } catch {
    return [];
  }
}

function parseTab(value: unknown): WorkspaceTab | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.kind !== 'string') return undefined;
  const preview = value.preview === true;
  if (value.kind === 'session' && typeof value.sessionId === 'string' && value.sessionId) {
    return { id: sessionTabId(value.sessionId), kind: 'session', sessionId: value.sessionId, preview };
  }
  if (value.kind === 'file' && typeof value.projectId === 'string' && value.projectId && typeof value.path === 'string' && value.path) {
    const view = value.view === undefined ? 'code' : value.view === 'code' || value.view === 'diff' ? value.view : undefined;
    if (!view) return undefined;
    return {
      id: fileTabId(value.projectId, value.path),
      kind: 'file',
      projectId: value.projectId,
      path: value.path,
      view,
      ...(value.diffScope === 'session' || value.diffScope === 'git' ? { diffScope: value.diffScope } : {}),
      ...(typeof value.sessionId === 'string' && value.sessionId ? { sessionId: value.sessionId } : {}),
      ...(typeof value.preferSession === 'boolean' ? { preferSession: value.preferSession } : {}),
      ...(typeof value.outsideProject === 'boolean' ? { outsideProject: value.outsideProject } : {}),
      ...(typeof value.line === 'number' && Number.isFinite(value.line) ? { line: value.line } : {}),
      ...(typeof value.column === 'number' && Number.isFinite(value.column) ? { column: value.column } : {}),
      preview,
    };
  }
  if (value.kind === 'diff' && (value.mode === 'pinned' || value.mode === 'follow') && (value.scope === 'session' || value.scope === 'git')) {
    const projectId = typeof value.projectId === 'string' && value.projectId ? value.projectId : undefined;
    const sessionId = typeof value.sessionId === 'string' && value.sessionId ? value.sessionId : undefined;
    const path = typeof value.path === 'string' && value.path ? value.path : undefined;
    if (value.mode === 'follow') {
      return {
        id: REVIEW_TAB_ID,
        kind: 'review',
        scope: value.scope,
        ...(path ? { path } : {}),
        preview: false,
      };
    }
    if (!projectId || !path) return undefined;
    return {
      id: fileTabId(projectId, path),
      kind: 'file',
      projectId,
      path,
      view: 'diff',
      diffScope: value.scope,
      ...(sessionId ? { sessionId } : {}),
      ...(typeof value.outsideProject === 'boolean' ? { outsideProject: value.outsideProject } : {}),
      ...(typeof value.preferSession === 'boolean' ? { preferSession: value.preferSession } : {}),
      preview,
    };
  }
  if (value.kind === 'review' && (value.scope === 'session' || value.scope === 'git')) {
    const path = typeof value.path === 'string' && value.path ? value.path : undefined;
    return {
      id: REVIEW_TAB_ID,
      kind: 'review',
      scope: value.scope,
      ...(path ? { path } : {}),
      preview: false,
    };
  }
  if (value.kind === 'home' && typeof value.projectId === 'string') {
    return { id: value.id, kind: 'home', projectId: value.projectId, preview };
  }
  return undefined;
}

function normalizedWeights(panes: WorkspacePane[]): WorkspacePane[] {
  const values = panes.map((pane) => Number.isFinite(pane.weight) && pane.weight > 0 ? pane.weight : 1);
  const total = values.reduce((sum, value) => sum + value, 0);
  return panes.map((pane, index) => ({ ...pane, weight: values[index]! / total }));
}

/** The conversation a pane shows (its active tab, else the last one it showed), and no other conversation. */
function withOneSession(pane: WorkspacePane): WorkspacePane {
  const sessions = pane.tabs.filter((tab) => tab.kind === 'session');
  if (sessions.length < 2) return pane;
  const shown = sessions.find((tab) => tab.id === pane.activeTabId)
    ?? sessions.find((tab) => tab.id === pane.anchorTabId)
    ?? sessions.at(-1)!;
  return { ...pane, tabs: pane.tabs.filter((tab) => tab.kind !== 'session' || tab.id === shown.id) };
}

function normalizeState(state: WorkspaceState): WorkspaceState {
  let panes = state.panes.slice(0, WORKSPACE_PANE_BUDGET.maxPanes);
  if (!panes.length) panes = [{ id: 'pane-1', tabs: [], activeTabId: '', weight: 1 }];
  // Canvas-wide identities are unique regardless of which pane currently owns them.
  const seenTabIds = new Set<string>();
  const seenSessionIds = new Set<string>();
  let seenReview = false;
  panes = panes.map((pane) => {
    const tabs: WorkspaceTab[] = [];
    for (const tab of pane.tabs) {
      if (seenTabIds.has(tab.id)) continue;
      if (tab.kind === 'session' && seenSessionIds.has(tab.sessionId)) continue;
      if (tab.kind === 'review' && seenReview) continue;
      seenTabIds.add(tab.id);
      if (tab.kind === 'session') seenSessionIds.add(tab.sessionId);
      if (tab.kind === 'review') seenReview = true;
      tabs.push(tab);
      if (tabs.length >= WORKSPACE_PANE_BUDGET.maxTabsPerPane) break;
    }
    return tabs.length === pane.tabs.length ? pane : { ...pane, tabs };
  });
  // With the tab bar off there are no tabs to keep: a pane holds the conversation it shows and no other, so
  // nothing gathers out of sight and turns up when the canvas splits. Files and diffs keep their tabs; a pane
  // holding one shows its tab bar even then (`shouldShowPaneTabs`).
  if (state.tabStyle === 'off') panes = panes.map(withOneSession);
  if (panes.length > 1) {
    const nonempty = panes.filter((pane) => pane.tabs.length);
    panes = nonempty.length ? nonempty : [panes[0]!];
  }
  panes = normalizedWeights(panes.map((pane) => {
    const activeTabId = pane.tabs.some((tab) => tab.id === pane.activeTabId) ? pane.activeTabId : (pane.tabs[0]?.id ?? '');
    const anchorTabId = pane.anchorTabId && pane.tabs.some((tab) => tab.id === pane.anchorTabId && tab.kind === 'session')
      ? pane.anchorTabId
      : pane.tabs.find((tab) => tab.kind === 'session')?.id;
    return { ...pane, activeTabId, ...(anchorTabId ? { anchorTabId } : { anchorTabId: undefined }) };
  }));
  const activePaneId = panes.some((pane) => pane.id === state.activePaneId) ? state.activePaneId : panes[0]!.id;
  const active = panes.find((pane) => pane.id === activePaneId)!;
  const activeTab = active.tabs.find((tab) => tab.id === active.activeTabId);
  let activeSessionPaneId = state.activeSessionPaneId;
  if (activeTab?.kind === 'session') activeSessionPaneId = activePaneId;
  else {
    const held = panes.find((pane) => pane.id === activeSessionPaneId);
    const heldTab = held?.tabs.find((tab) => tab.id === held.activeTabId);
    if (heldTab?.kind !== 'session') {
      activeSessionPaneId = panes.find((pane) => pane.tabs.find((tab) => tab.id === pane.activeTabId)?.kind === 'session')?.id ?? activePaneId;
    }
  }
  // Closing either side or repurposing a pane ends this pairing. Only navigation suspends it.
  const call = activeCall(state);
  const callSplits = call && !showsCall(panes, call) ? forgetActiveCall(state) : state.callSplits;
  return { ...state, panes, activePaneId, activeSessionPaneId, callSplits };
}

function readWorkspace(): { state: WorkspaceState; migrated: boolean } {
  const tabStyle = readStyle();
  const openMode = readOpenMode();
  const newMode = readNewMode();
  const splitOrientation = readSplitOrientation();
  const raw = readStored(STORAGE.workspace);
  if (raw) {
    try {
      const value: unknown = JSON.parse(raw);
      if (isRecord(value) && Array.isArray(value.panes)) {
        const paneIds = new Set<string>();
        const sessionIds = new Set<string>();
        const panes: WorkspacePane[] = [];
        let migrated = false;
        for (const item of value.panes) {
          if (!isRecord(item) || typeof item.id !== 'string' || !item.id || paneIds.has(item.id)) continue;
          paneIds.add(item.id);
          const tabIds = new Set<string>();
          const migratedTabIds = new Map<string, string>();
          const tabs: WorkspaceTab[] = [];
          if (Array.isArray(item.tabs)) {
            for (const candidate of item.tabs) {
              const tab = parseTab(candidate);
              if (!tab) continue;
              if (isRecord(candidate) && typeof candidate.id === 'string') {
                migratedTabIds.set(candidate.id, tab.id);
                if (candidate.kind === 'diff' || (candidate.kind === 'file' && candidate.view === undefined) || candidate.id !== tab.id) {
                  migrated = true;
                }
              }
              if (tabIds.has(tab.id) || (tab.kind === 'session' && sessionIds.has(tab.sessionId))) {
                migrated = true;
                continue;
              }
              tabIds.add(tab.id);
              if (tab.kind === 'session') sessionIds.add(tab.sessionId);
              tabs.push(tab);
              if (tabs.length >= WORKSPACE_PANE_BUDGET.maxTabsPerPane) break;
            }
          }
          const activeTabId = typeof item.activeTabId === 'string'
            ? migratedTabIds.get(item.activeTabId) ?? item.activeTabId
            : '';
          const anchorTabId = typeof item.anchorTabId === 'string'
            ? migratedTabIds.get(item.anchorTabId) ?? item.anchorTabId
            : undefined;
          panes.push({
            id: item.id,
            tabs,
            activeTabId,
            weight: typeof item.weight === 'number' ? item.weight : 1,
            ...(anchorTabId ? { anchorTabId } : {}),
          });
          if (panes.length >= WORKSPACE_PANE_BUDGET.maxPanes) break;
        }
        return {
          state: normalizeState({
            tabStyle,
            openMode,
            newMode,
            splitOrientation,
            panes,
            callSplits: readCallSplits(value.callSplits),
            activePaneId: typeof value.activePaneId === 'string' ? value.activePaneId : '',
            activeSessionPaneId: typeof value.activeSessionPaneId === 'string' ? value.activeSessionPaneId : '',
            lastDiffPathBySession: {},
          }),
          migrated,
        };
      }
    } catch {
      // A malformed workspace is ignored; legacy tabs remain the safest fallback.
    }
  }
  const legacy = readLegacyTabs();
  const tabs: WorkspaceTab[] = legacy.map((tab) => ({ id: sessionTabId(tab.sessionId), kind: 'session', sessionId: tab.sessionId, preview: tab.preview }));
  const selected = tabs.find((tab) => tab.kind === 'session' && tab.sessionId === readStored('riffet.selectedSessionId'));
  const activeTabId = selected?.id ?? tabs[0]?.id ?? '';
  return {
    state: normalizeState({
      tabStyle,
      openMode,
      newMode,
      splitOrientation,
      callSplits: [],
      panes: [{ id: 'pane-1', tabs, activeTabId, weight: 1, ...(activeTabId ? { anchorTabId: activeTabId } : {}) }],
      activePaneId: 'pane-1',
      activeSessionPaneId: 'pane-1',
      lastDiffPathBySession: {},
    }),
    migrated: !raw && Boolean(readStored(STORAGE.legacyTabs)),
  };
}

function persistedWorkspace(state: WorkspaceState): PersistedWorkspace {
  const panes = state.panes.map((pane) => ({
    ...pane,
    tabs: pane.tabs.map((tab) => {
      if (tab.kind !== 'file' || tab.lineRequest === undefined) return tab;
      const { lineRequest: _, ...saved } = tab;
      return saved;
    }),
  }));
  return {
    panes, activePaneId: state.activePaneId, activeSessionPaneId: state.activeSessionPaneId,
    ...(state.callSplits.length ? { callSplits: state.callSplits } : {}),
  };
}

function serializedWorkspace(state: WorkspaceState): string {
  return JSON.stringify(persistedWorkspace(state));
}

function activeTabOf(pane: WorkspacePane | undefined): WorkspaceTab | undefined {
  return pane?.tabs.find((tab) => tab.id === pane.activeTabId);
}

function anchorTabOf(pane: WorkspacePane | undefined): WorkspaceTab | undefined {
  if (!pane?.anchorTabId) return undefined;
  return pane.tabs.find((tab) => tab.id === pane.anchorTabId && tab.kind === 'session');
}

export function activeSessionIdOf(state: WorkspaceState): string {
  const activePane = state.panes.find((pane) => pane.id === state.activePaneId);
  const active = activeTabOf(activePane);
  if (active?.kind === 'home') return '';
  if (active?.kind === 'session') return active.sessionId;
  const sessionPane = state.panes.find((pane) => pane.id === state.activeSessionPaneId);
  const sessionActive = activeTabOf(sessionPane);
  if (sessionActive?.kind === 'session') return sessionActive.sessionId;
  const activeAnchor = anchorTabOf(activePane);
  if (activeAnchor?.kind === 'session') return activeAnchor.sessionId;
  const sessionAnchor = anchorTabOf(sessionPane);
  if (sessionAnchor?.kind === 'session') return sessionAnchor.sessionId;
  for (const pane of state.panes) {
    const tab = activeTabOf(pane);
    if (tab?.kind === 'session') return tab.sessionId;
  }
  for (const pane of state.panes) {
    const tab = pane.tabs.find((item) => item.kind === 'session');
    if (tab?.kind === 'session') return tab.sessionId;
  }
  return '';
}

function sessionIdForTabFocus(state: WorkspaceState, paneId: string, tabId: string): string {
  const panes = state.panes.map((pane) => {
    if (pane.id !== paneId || !pane.tabs.some((tab) => tab.id === tabId)) return pane;
    const tab = pane.tabs.find((item) => item.id === tabId);
    return { ...pane, activeTabId: tabId, ...(tab?.kind === 'session' ? { anchorTabId: tabId } : {}) };
  });
  return activeSessionIdOf(normalizeState({ ...state, panes, activePaneId: paneId }));
}

function dirtyFilesOf(tabs: readonly WorkspaceTab[]): { projectId: string; path: string }[] {
  return tabs.flatMap((tab) =>
    tab.kind === 'file' && Boolean(fileDrafts.get(tab.projectId, tab.path))
      ? [{ projectId: tab.projectId, path: tab.path }]
      : []);
}

function defaultConfirmDiscard(files: readonly { projectId: string; path: string }[]): Promise<boolean> {
  return confirmDialog({
    title: files.length === 1
      ? i18n._(msg`放弃未保存的修改？`)
      : i18n._(msg`放弃 ${files.length} 个文件未保存的修改？`),
    ...(files.length === 1 ? { description: files[0]!.path } : {}),
    confirmLabel: i18n._(msg`放弃修改`),
    destructive: true,
  });
}

export function shouldShowPaneTabs(state: WorkspaceState, pane: WorkspacePane): boolean {
  return state.panes.length > 1 || pane.tabs.some((tab) => tab.kind === 'file' || tab.kind === 'review') || state.tabStyle !== 'off';
}

export function paneTabZones(tabs: readonly WorkspaceTab[], sessions: ReadonlyMap<string, Session>, isPrimaryPane: boolean): PaneTabZones {
  const pinned: { tab: WorkspaceTab; session: Session }[] = [];
  const normal: WorkspaceTab[] = [];
  for (const tab of tabs) {
    if (tab.kind !== 'session') {
      normal.push(tab);
      continue;
    }
    const session = sessions.get(tab.sessionId);
    if (!session || session.archivedAt) continue;
    if (isPrimaryPane && session.pinnedAt) pinned.push({ tab, session });
    else normal.push(tab);
  }
  pinned.sort((a, b) => comparePinnedSessions(a.session, b.session));
  return { pinned: pinned.map((item) => item.tab), normal };
}

export function createWorkspaceStore({ lists, nav, ui, handlers, confirmDiscard = defaultConfirmDiscard }: WorkspaceDeps) {
  const loaded = readWorkspace();
  const store = createStore<WorkspaceState>(loaded.state);
  const closedStack: ClosedTab[] = [];
  let pendingKeep = '';
  let launched: { sessionId: string; at: number } | undefined;
  let restoringVisit = false;

  const sessionMap = () => new Map(lists.get().sessions.map((session) => [session.id, session]));
  const sessionOf = (id: string) => lists.get().sessions.find((session) => session.id === id);
  const isMain = (id: string) => {
    const state = lists.get();
    if (state.projects.some((project) => project.mainSessionId === id)) return true;
    const session = state.sessions.find((item) => item.id === id);
    if (!session) return false;
    return Boolean(session.agentMemberId) || state.projects.some((project) => project.id === session.projectId && project.system === 'assistant');
  };
  const ofAssistant = (projectId: string) => lists.get().projects.some((project) => project.id === projectId && project.system === 'assistant');
  const paneOf = (paneId: string) => store.get().panes.find((pane) => pane.id === paneId);
  const tabLocation = (tabId: string) => {
    for (const pane of store.get().panes) {
      const tab = pane.tabs.find((candidate) => candidate.id === tabId);
      if (tab) return { pane, tab };
    }
    return undefined;
  };
  const sessionLocation = (sessionId: string) => {
    for (const pane of store.get().panes) {
      const tab = pane.tabs.find((candidate) => candidate.kind === 'session' && candidate.sessionId === sessionId);
      if (tab) return { pane, tab };
    }
    return undefined;
  };
  const reviewLocation = () => {
    for (const pane of store.get().panes) {
      const tab = pane.tabs.find((candidate) => candidate.kind === 'review');
      if (tab) return { pane, tab };
    }
    return undefined;
  };
  const nextPaneId = (panes: readonly WorkspacePane[]) => {
    const used = new Set(panes.map((pane) => pane.id));
    let index = 1;
    while (used.has(`pane-${index}`)) index += 1;
    return `pane-${index}`;
  };
  const rememberClosed = (paneId: string, tabs: readonly { tab: WorkspaceTab; index: number }[]) => {
    for (const item of tabs) closedStack.push({ paneId, ...item });
    if (closedStack.length > WORKSPACE_PANE_BUDGET.closedTabsKept) {
      closedStack.splice(0, closedStack.length - WORKSPACE_PANE_BUDGET.closedTabsKept);
    }
  };
  const update = (change: (state: WorkspaceState) => WorkspaceState | Partial<WorkspaceState>) => {
    store.set((state) => normalizeState({ ...state, ...change(state) }));
  };
  const leaveCall = (nextId: string) => {
    const state = store.get();
    const patch = suspendCall(state, nextId);
    if (patch) update(() => patch);
  };
  const restoreCaller = () => {
    const state = store.get();
    if (state.panes.length !== 1 || !state.callSplits.length) return;
    const tab = activeTabOf(state.panes[0]);
    if (tab?.kind !== 'session') return;
    const call = state.callSplits.find((item) => item.callerId === tab.sessionId);
    if (!call) return;
    const callee = sessionOf(call.calleeId);
    if (!callee || callee.archivedAt || isMain(call.calleeId)
      || callee.origin?.kind !== 'call' || callee.origin.sessionId !== call.callerId) return;
    update(() => restoreCall(state, call, nextPaneId(state.panes)));
  };
  const syncFocusedSession = () => {
    if (restoringVisit || isPageOpen(nav.get())) return;
    const state = store.get();
    const nextSessionId = activeSessionIdOf(state);
    const current = nav.get();
    if (nextSessionId) {
      const session = sessionOf(nextSessionId);
      if (!session || session.archivedAt || (current.projectId === session.projectId && current.sessionId === session.id)) return;
      void nav.navigate(() => nav.set({ ...nav.resolveSelection(session), ...NO_PAGE }));
      return;
    }
    const activeTab = activeTabOf(state.panes.find((pane) => pane.id === state.activePaneId));
    if (activeTab?.kind === 'home') {
      if (current.sessionId === '' && current.projectId === activeTab.projectId) return;
      void nav.navigate(() => nav.set({ projectId: activeTab.projectId, sessionId: '', memberId: '', ...NO_PAGE }));
      return;
    }
    if (current.sessionId === '') return;
    void nav.navigate(() => nav.set({ sessionId: '', memberId: '', ...NO_PAGE }));
  };
  const closeTabs = (
    paneId: string,
    closing: { tab: WorkspaceTab; index: number }[],
    change: (state: WorkspaceState) => Partial<WorkspaceState>,
  ) => {
    const closingTabs = closing.map(({ tab }) => tab);
    const commit = () => {
      rememberClosed(paneId, closing);
      const wasSingle = store.get().panes.length === 1;
      update((state) => reconcileClosedCalls({ ...state, ...change(state) }, paneId, closingTabs, sessionOf));
      if (wasSingle) restoreCaller();
      syncFocusedSession();
    };
    const dirty = dirtyFilesOf(closingTabs);
    if (dirty.length === 0) {
      commit();
      return;
    }
    void confirmDiscard(dirty).then((ok) => {
      if (!ok) return;
      for (const item of dirty) fileDrafts.drop(item.projectId, item.path);
      commit();
    });
  };
  const focus = (paneId: string, tabId?: string) => {
    const pane = paneOf(paneId);
    if (!pane) return;
    const target = tabId ? pane.tabs.find((tab) => tab.id === tabId) : undefined;
    const call = activeCall(store.get());
    const origin = call && target?.kind === 'session' ? sessionOf(target.sessionId)?.origin : undefined;
    const sibling = call && pane.activeTabId === sessionTabId(call.calleeId)
      && origin?.kind === 'call' && origin.sessionId === call.callerId;
    if (call && target?.kind === 'session' && !sibling) {
      leaveCall(target.sessionId);
      paneId = sessionLocation(target.sessionId)?.pane.id ?? paneId;
    }
    update((state) => ({
      panes: target ? state.panes.map((item) => item.id === paneId
        ? { ...item, activeTabId: target.id, ...(target.kind === 'session' ? { anchorTabId: target.id } : {}) }
        : item) : state.panes,
      activePaneId: paneId,
      ...(sibling && target?.kind === 'session' ? { callSplits: rememberCall(state, call.callerId, target.sessionId) } : {}),
    }));
    restoreCaller();
    syncFocusedSession();
  };
  const splitAfter = (paneId: string): string | undefined => {
    const state = store.get();
    if (state.panes.length >= WORKSPACE_PANE_BUDGET.maxPanes) return undefined;
    const at = state.panes.findIndex((pane) => pane.id === paneId);
    if (at < 0) return undefined;
    const id = nextPaneId(state.panes);
    const panes = [...state.panes];
    const source = panes[at]!;
    const half = source.weight / 2;
    panes[at] = { ...source, weight: half };
    panes.splice(at + 1, 0, { id, tabs: [], activeTabId: '', weight: half });
    // The new pane is intentionally empty until the caller inserts or moves its first tab.
    store.set({ panes });
    return id;
  };
  const targetPane = (options: SideOptions, kind: 'session' | 'file' | 'review'): string => {
    if (options.paneId && paneOf(options.paneId)) return options.paneId;
    const { panes, activePaneId, activeSessionPaneId } = store.get();
    if (!options.split && !(options.side ?? (kind !== 'session'))) {
      return kind === 'session' ? activeSessionPaneId : activePaneId;
    }
    const sourceId = options.fromPaneId && paneOf(options.fromPaneId)
      ? options.fromPaneId
      : kind === 'session' ? activePaneId : activeSessionPaneId;
    const at = panes.findIndex((pane) => pane.id === sourceId);
    const adjacent = panes[at + 1] ?? panes[at - 1];
    return adjacent?.id ?? (options.split ? splitAfter(sourceId) : undefined) ?? sourceId;
  };
  const insertTab = (paneId: string, tab: WorkspaceTab, activate = true): boolean => {
    let inserted = false;
    update((state) => {
      const panes = state.panes.map((pane) => {
        if (pane.id !== paneId) return pane;
        const existing = pane.tabs.find((item) => item.id === tab.id);
        if (existing) {
          inserted = true;
          const merged = { ...existing, ...tab, preview: existing.preview && tab.preview } as WorkspaceTab;
          return {
            ...pane,
            tabs: pane.tabs.map((item) => item.id === tab.id ? merged : item),
            ...(activate ? { activeTabId: tab.id } : {}),
            ...(activate && tab.kind === 'session' ? { anchorTabId: tab.id } : {}),
          };
        }
        let tabs = pane.tabs;
        const previewAt = tab.preview
          ? tabs.findIndex((item) => item.preview && !(item.kind === 'file' && fileDrafts.get(item.projectId, item.path)))
          : -1;
        if (previewAt >= 0) {
          rememberClosed(pane.id, [{ tab: tabs[previewAt]!, index: previewAt }]);
          tabs = tabs.map((item, index) => index === previewAt ? tab : item);
        } else {
          if (tabs.length >= WORKSPACE_PANE_BUDGET.maxTabsPerPane) return pane;
          tabs = [...tabs, tab];
        }
        inserted = true;
        return {
          ...pane,
          tabs,
          ...(activate ? { activeTabId: tab.id } : {}),
          ...(activate && tab.kind === 'session' ? { anchorTabId: tab.id } : {}),
        };
      });
      return inserted && activate ? { panes, activePaneId: paneId } : { panes };
    });
    if (inserted && activate && tab.kind === 'session') restoreCaller();
    syncFocusedSession();
    return inserted;
  };
  const takeLaunched = (sessionId: string) => {
    const hit = launched?.sessionId === sessionId && Date.now() - launched.at < 10_000;
    if (!hit) return false;
    launched = undefined;
    return store.get().newMode === 'keep';
  };
  const removeTabs = (predicate: (tab: WorkspaceTab) => boolean, remember = false) => {
    update((state) => ({
      panes: state.panes.map((pane) => {
        const removed = pane.tabs.flatMap((tab, index) => predicate(tab) ? [{ tab, index }] : []);
        if (!removed.length) return pane;
        if (remember) rememberClosed(pane.id, removed);
        const removedIds = new Set(removed.map((item) => item.tab.id));
        const tabs = pane.tabs.filter((tab) => !removedIds.has(tab.id));
        const oldActive = pane.tabs.findIndex((tab) => tab.id === pane.activeTabId);
        const activeTabId = removedIds.has(pane.activeTabId)
          ? (tabs[Math.min(oldActive, tabs.length - 1)] ?? tabs[Math.max(0, oldActive - 1)])?.id ?? ''
          : pane.activeTabId;
        return { ...pane, tabs, activeTabId };
      }),
    }));
  };
  const moveTab = (fromPaneId: string, tabId: string, toPaneId: string) => {
    const from = paneOf(fromPaneId);
    if (!from) return;
    if (from.tabs.length <= 1) {
      focus(fromPaneId, tabId);
      return;
    }
    if (fromPaneId === toPaneId || !paneOf(toPaneId)) {
      focus(toPaneId, tabId);
      return;
    }
    const tab = from.tabs.find((item) => item.id === tabId);
    if (!tab) return;
    const target = paneOf(toPaneId);
    if (!target || (!target.tabs.some((item) => item.id === tab.id) && target.tabs.length >= WORKSPACE_PANE_BUDGET.maxTabsPerPane)) return;
    update((state) => {
      const panes = state.panes.map((pane) => {
        if (pane.id === fromPaneId) {
          const at = pane.tabs.findIndex((item) => item.id === tabId);
          const tabs = pane.tabs.filter((item) => item.id !== tabId);
          const activeTabId = pane.activeTabId === tabId ? (tabs[Math.min(at, tabs.length - 1)] ?? tabs[at - 1])?.id ?? '' : pane.activeTabId;
          return { ...pane, tabs, activeTabId };
        }
        if (pane.id === toPaneId) {
          const existing = pane.tabs.find((item) => item.id === tab.id);
          if (existing) return { ...pane, activeTabId: existing.id, ...(existing.kind === 'session' ? { anchorTabId: existing.id } : {}) };
          if (pane.tabs.length >= WORKSPACE_PANE_BUDGET.maxTabsPerPane) return pane;
          return { ...pane, tabs: [...pane.tabs, tab], activeTabId: tab.id, ...(tab.kind === 'session' ? { anchorTabId: tab.id } : {}) };
        }
        return pane;
      });
      return { panes, activePaneId: toPaneId };
    });
    syncFocusedSession();
  };

  const openSessionTab = (sessionId: string, options: OpenSessionOptions): boolean => {
    const existing = sessionLocation(sessionId);
    if (existing) {
      if (options.keep && existing.tab.preview) actions.keepTab(existing.pane.id, existing.tab.id);
      if ((options.split || options.side || options.paneId) && existing.pane.tabs.length > 1) {
        moveTab(existing.pane.id, existing.tab.id, targetPane(options, 'session'));
      } else focus(existing.pane.id, existing.tab.id);
      return true;
    }
    const paneId = targetPane(options, 'session');
    const keep = options.keep === true || store.get().openMode === 'keep';
    return insertTab(paneId, { id: sessionTabId(sessionId), kind: 'session', sessionId, preview: !keep });
  };

  const actions = {
    focusPane(paneId: string) {
      focus(paneId);
    },
    focusTab(paneId: string, tabId: string) {
      focus(paneId, tabId);
    },
    stepPane(delta: 1 | -1) {
      const state = store.get();
      const at = state.panes.findIndex((pane) => pane.id === state.activePaneId);
      if (at < 0 || state.panes.length < 2) return;
      focus(state.panes[(at + delta + state.panes.length) % state.panes.length]!.id);
    },
    openSession(sessionId: string, options: OpenSessionOptions = {}): boolean {
      const session = sessionOf(sessionId);
      if (!session || session.archivedAt || isMain(sessionId)) return false;
      const state = store.get();
      const source = options.fromPaneId ? activeTabOf(paneOf(options.fromPaneId)) : undefined;
      // The call opener supplies the source pane. Room seats share that path, so verify the origin too.
      const automatic = options.split && source?.kind === 'session' && session.origin?.kind === 'call'
        && session.origin.sessionId === source.sessionId && (state.panes.length === 1 || activeCall(state));
      if (!options.split && !options.side) leaveCall(sessionId);
      else if (!automatic && activeCall(state)) store.set({ callSplits: forgetActiveCall(state) });
      const opened = openSessionTab(sessionId, options);
      if (opened && automatic) {
        const next = store.get();
        const callSplits = rememberCall(state, source.sessionId, sessionId);
        if (showsCall(next.panes, callSplits[0]!)) store.set({ callSplits });
      }
      return opened;
    },
    openFile(options: OpenFileOptions) {
      const id = fileTabId(options.projectId, options.path);
      const preview = !(options.keep || store.get().openMode === 'keep');
      const existing = tabLocation(id);
      const current = existing?.tab.kind === 'file' ? existing.tab : undefined;
      const nextTab: Extract<WorkspaceTab, { kind: 'file' }> = {
        ...current,
        id,
        kind: 'file',
        projectId: options.projectId,
        path: options.path,
        view: options.view ?? current?.view ?? 'code',
        ...(options.diffScope === undefined ? {} : { diffScope: options.diffScope }),
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options.preferSession === undefined ? {} : { preferSession: options.preferSession }),
        ...(options.outsideProject === undefined ? {} : { outsideProject: options.outsideProject }),
        ...(options.line === undefined ? {} : {
          line: options.line,
          lineRequest: (current?.lineRequest ?? 0) + 1,
        }),
        ...(options.line === undefined && options.column === undefined ? {} : { column: options.column }),
        preview: current ? current.preview && preview : preview,
      };
      if (existing && current) {
        update((state) => ({
          panes: state.panes.map((pane) => pane.id === existing.pane.id
            ? { ...pane, tabs: pane.tabs.map((tab) => tab.id === id ? nextTab : tab) }
            : pane),
        }));
        const targetId = options.paneId || (options.split && existing.pane.tabs.length > 1)
          ? targetPane(options, 'file')
          : existing.pane.id;
        if (targetId !== existing.pane.id) moveTab(existing.pane.id, id, targetId);
        else focus(existing.pane.id, id);
        return paneOf(targetId)?.activeTabId === id;
      }
      return insertTab(targetPane(options, 'file'), nextTab);
    },
    setFileView(paneId: string, tabId: string, view: FileTabMode) {
      update((state) => ({ panes: state.panes.map((pane) => pane.id === paneId
        ? { ...pane, tabs: pane.tabs.map((tab) => tab.id === tabId && tab.kind === 'file' ? { ...tab, view } : tab) }
        : pane) }));
    },
    setFileDiffScope(paneId: string, tabId: string, diffScope: DiffScope) {
      update((state) => ({ panes: state.panes.map((pane) => pane.id === paneId
        ? { ...pane, tabs: pane.tabs.map((tab) => tab.id === tabId && tab.kind === 'file' ? { ...tab, diffScope } : tab) }
        : pane) }));
    },
    openReview(options: OpenReviewOptions = {}) {
      const state = store.get();
      const existing = reviewLocation();
      if (existing) {
        if (options.path) actions.setReviewPath(existing.pane.id, existing.tab.id, options.path, activeSessionIdOf(state));
        if ((options.split || options.paneId) && existing.pane.tabs.length > 1) {
          const target = targetPane(options, 'review');
          moveTab(existing.pane.id, existing.tab.id, target);
        } else focus(existing.pane.id, existing.tab.id);
        return;
      }
      const sessionId = activeSessionIdOf(state);
      if (options.path && sessionId) {
        store.set((current) => ({ lastDiffPathBySession: { ...current.lastDiffPathBySession, [sessionId]: options.path! } }));
      }
      insertTab(targetPane(options, 'review'), {
        id: REVIEW_TAB_ID,
        kind: 'review',
        scope: 'session',
        ...(options.path ? { path: options.path } : {}),
        preview: false,
      });
    },
    openFollowDiff(options: OpenFollowDiffOptions = {}) {
      actions.openReview(options);
    },
    setReviewScope(paneId: string, tabId: string, scope: DiffScope) {
      update((state) => ({ panes: state.panes.map((pane) => pane.id === paneId
        ? { ...pane, tabs: pane.tabs.map((tab) => tab.id === tabId && tab.kind === 'review' ? { ...tab, scope } : tab) }
        : pane) }));
    },
    setReviewPath(paneId: string, tabId: string, path: string, activeSessionId?: string) {
      let remembered = activeSessionId;
      let changed = false;
      update((state) => ({
        panes: state.panes.map((pane) => {
          if (pane.id !== paneId) return pane;
          const current = pane.tabs.find((tab) => tab.id === tabId);
          if (current?.kind !== 'review') return pane;
          changed = true;
          remembered ??= activeSessionIdOf(state);
          return { ...pane, tabs: pane.tabs.map((tab) => tab.id === tabId ? { ...current, path } : tab) };
        }),
        ...(changed && remembered ? { lastDiffPathBySession: { ...state.lastDiffPathBySession, [remembered]: path } } : {}),
      }));
    },
    pinReviewFile(paneId: string, tabId: string, target: {
      projectId: string;
      path: string;
      sessionId?: string;
      preferSession?: boolean;
    }) {
      const review = paneOf(paneId)?.tabs.find((tab) => tab.id === tabId);
      if (review?.kind !== 'review') return;
      actions.openFile({
        ...target,
        view: 'diff',
        diffScope: review.scope,
        paneId,
        keep: true,
      });
    },
    splitCurrent(paneId = store.get().activePaneId) {
      const state = store.get();
      const source = state.panes.find((pane) => pane.id === paneId);
      const tab = activeTabOf(source);
      if (!source || !tab) return;
      if (tab.kind === 'review') return;
      if (source.tabs.length <= 1) return;
      const at = state.panes.findIndex((pane) => pane.id === paneId);
      const targetId = splitAfter(paneId) ?? state.panes[(at + 1) % state.panes.length]?.id;
      if (!targetId || targetId === paneId) return;
      moveTab(paneId, tab.id, targetId);
    },
    moveTabToPane(fromPaneId: string, tabId: string, toPaneId: string) {
      moveTab(fromPaneId, tabId, toPaneId);
    },
    closeTab(paneId: string, tabId: string) {
      const pane = paneOf(paneId);
      const at = pane?.tabs.findIndex((tab) => tab.id === tabId) ?? -1;
      if (!pane || at < 0) return;
      closeTabs(paneId, [{ tab: pane.tabs[at]!, index: at }], (state) => ({
        panes: state.panes.map((item) => {
          if (item.id !== paneId) return item;
          const tabs = item.tabs.filter((tab) => tab.id !== tabId);
          if (item.activeTabId !== tabId) return { ...item, tabs };
          const next = tabs[Math.min(at, tabs.length - 1)] ?? tabs[at - 1];
          return { ...item, tabs, activeTabId: next?.id ?? '' };
        }),
      }));
    },
    closePane(paneId: string) {
      const pane = paneOf(paneId);
      if (!pane) return;
      closeTabs(paneId, pane.tabs.map((tab, index) => ({ tab, index })), (state) => ({
        panes: state.panes.length === 1
          ? state.panes.map((item) => item.id === paneId ? { ...item, tabs: [], activeTabId: '', anchorTabId: undefined } : item)
          : state.panes.filter((item) => item.id !== paneId),
      }));
    },
    closeOtherTabs(paneId: string, tabId: string) {
      const pane = paneOf(paneId);
      if (!pane?.tabs.some((tab) => tab.id === tabId)) return;
      const sessions = sessionMap();
      const closing = pane.tabs.flatMap((tab, index) => {
        if (tab.id === tabId) return [];
        if (tab.kind === 'session' && sessions.get(tab.sessionId)?.pinnedAt) return [];
        return [{ tab, index }];
      });
      const closingIds = new Set(closing.map((item) => item.tab.id));
      closeTabs(paneId, closing, (state) => ({ panes: state.panes.map((item) => item.id === paneId
        ? { ...item, tabs: item.tabs.filter((tab) => !closingIds.has(tab.id)), activeTabId: tabId }
        : item), activePaneId: paneId }));
    },
    closeRightTabs(paneId: string, tabId: string) {
      const pane = paneOf(paneId);
      const at = pane?.tabs.findIndex((tab) => tab.id === tabId) ?? -1;
      if (!pane || at < 0) return;
      const sessions = sessionMap();
      const closing = pane.tabs.slice(at + 1).flatMap((tab, offset) =>
        tab.kind === 'session' && sessions.get(tab.sessionId)?.pinnedAt ? [] : [{ tab, index: at + 1 + offset }]);
      if (!closing.length) return;
      const ids = new Set(closing.map((item) => item.tab.id));
      closeTabs(paneId, closing, (state) => ({ panes: state.panes.map((item) => item.id === paneId
        ? { ...item, tabs: item.tabs.filter((tab) => !ids.has(tab.id)), ...(ids.has(item.activeTabId) ? { activeTabId: tabId } : {}) }
        : item) }));
    },
    reopenClosedTab(paneId?: string) {
      for (let closed = closedStack.pop(); closed; closed = closedStack.pop()) {
        if (closed.tab.kind === 'session') {
          const session = sessionOf(closed.tab.sessionId);
          if (!session || session.archivedAt || isMain(closed.tab.sessionId)) continue;
        }
        const existing = closed.tab.kind === 'session'
          ? sessionLocation(closed.tab.sessionId)
          : closed.tab.kind === 'review'
            ? reviewLocation()
            : tabLocation(closed.tab.id);
        if (existing) {
          focus(existing.pane.id, existing.tab.id);
          return;
        }
        const targetId = paneId && paneOf(paneId) ? paneId : paneOf(closed.paneId)?.id ?? store.get().activePaneId;
        const target = paneOf(targetId);
        if (!target || target.tabs.length >= WORKSPACE_PANE_BUDGET.maxTabsPerPane) continue;
        update((state) => ({
          panes: state.panes.map((pane) => {
            if (pane.id !== targetId) return pane;
            const index = Math.min(closed.index, pane.tabs.length);
            const tabs = [...pane.tabs];
            tabs.splice(index, 0, { ...closed.tab, preview: false } as WorkspaceTab);
            return { ...pane, tabs, activeTabId: closed.tab.id, ...(closed.tab.kind === 'session' ? { anchorTabId: closed.tab.id } : {}) };
          }),
          activePaneId: targetId,
        }));
        syncFocusedSession();
        return;
      }
    },
    keepTab(paneId: string, tabId: string) {
      update((state) => ({ panes: state.panes.map((pane) => pane.id === paneId
        ? { ...pane, tabs: pane.tabs.map((tab) => tab.id === tabId && tab.preview ? { ...tab, preview: false } : tab) }
        : pane) }));
    },
    resizePanes(weights: number[]) {
      const state = store.get();
      if (weights.length !== state.panes.length || weights.some((weight) => !Number.isFinite(weight) || weight <= 0)) return;
      const total = weights.reduce((sum, weight) => sum + weight, 0);
      store.set({
        callSplits: forgetActiveCall(state),
        panes: state.panes.map((pane, index) => ({ ...pane, weight: weights[index]! / total })),
      });
    },
    reorderPaneTabs(paneId: string, tabIds: string[]) {
      update((state) => ({
        panes: state.panes.map((pane) => {
          if (pane.id !== paneId || tabIds.length !== pane.tabs.length || new Set(tabIds).size !== tabIds.length) return pane;
          const byId = new Map(pane.tabs.map((tab) => [tab.id, tab]));
          if (!tabIds.every((id) => byId.has(id))) return pane;
          return { ...pane, tabs: tabIds.map((id) => byId.get(id)!) };
        }),
      }));
    },
    reorderPinnedSessions(ids: readonly string[]) {
      const pinned = lists.get().sessions.filter((session) => session.pinnedAt && !session.archivedAt).sort(comparePinnedSessions);
      const open = new Set(ids);
      let next = 0;
      const order = pinned.map((session) => open.has(session.id) ? ids[next++]! : session.id);
      if (next !== ids.length) return;
      const parts = new Map<string | undefined, string[]>();
      for (const id of order) {
        const server = serverOfObject(id);
        parts.set(server, [...(parts.get(server) ?? []), id]);
      }
      const rankOf = new Map([...parts.values()].flatMap((part) => part.map((id, rank) => [id, rank] as const)));
      const before = new Map(pinned.map((session) => [session.id, session]));
      const changed = order.flatMap((id) => {
        const session = before.get(id)!;
        const rank = rankOf.get(id)!;
        return session.pinRank === rank ? [] : [{ ...session, pinRank: rank }];
      });
      if (!changed.length) return;
      for (const session of changed) lists.upsertSession(session);
      Promise.all([...parts].map(([server, part]) => apiFor(server).setPinOrder(part)))
        .then((answers) => { for (const session of answers.flat()) lists.upsertSession(session); })
        .catch((error) => {
          for (const { id } of changed) {
            const current = sessionOf(id);
            if (current) lists.upsertSession({ ...current, pinRank: before.get(id)!.pinRank });
          }
          toast.error(errorMessage(error));
        });
    },
    setStyle(tabStyle: TabStyle) {
      // Turning the bar off closes every conversation but the one each pane shows (`normalizeState`).
      update(() => ({ tabStyle }));
      if (tabStyle !== 'off' && nav.get().sessionId) actions.openSession(nav.get().sessionId);
    },
    setOpenMode(openMode: TabOpenMode) {
      store.set({ openMode });
    },
    setNewMode(newMode: TabNewMode) {
      store.set({ newMode });
    },
    setSplitOrientation(splitOrientation: SplitOrientation) {
      store.set({ splitOrientation, callSplits: forgetActiveCall(store.get()) });
    },
    toggleSplitOrientation(currentResolved: ResolvedSplitOrientation) {
      actions.setSplitOrientation(currentResolved === 'vertical' ? 'horizontal' : 'vertical');
    },
    add(sessionId: string) {
      const session = sessionOf(sessionId);
      if (!session || session.archivedAt || isMain(sessionId)) return;
      const existing = sessionLocation(sessionId);
      if (existing) {
        actions.keepTab(existing.pane.id, existing.tab.id);
        return;
      }
      insertTab(store.get().activePaneId, { id: sessionTabId(sessionId), kind: 'session', sessionId, preview: false }, false);
    },
    keepOnOpen(sessionId: string) {
      const existing = sessionLocation(sessionId);
      if (existing) actions.keepTab(existing.pane.id, existing.tab.id);
      else if (nav.get().sessionId === sessionId) actions.openSession(sessionId, { keep: true });
      else pendingKeep = sessionId;
    },
    keep(sessionId: string) {
      const existing = sessionLocation(sessionId);
      if (existing) actions.keepTab(existing.pane.id, existing.tab.id);
    },
    activate(sessionId: string) {
      const session = sessionOf(sessionId);
      if (session && !session.archivedAt && !isMain(sessionId)) handlers.selectSession(session);
    },
    close(sessionId: string) {
      const existing = sessionLocation(sessionId);
      if (existing) actions.closeTab(existing.pane.id, existing.tab.id);
    },
    retire(ids: readonly string[]) {
      const gone = new Set(ids);
      const calls = store.get().callSplits;
      const remaining = calls.filter((call) => !gone.has(call.callerId) && !gone.has(call.calleeId));
      if (remaining.length !== calls.length) store.set({ callSplits: remaining });
      const selectedId = nav.get().sessionId;
      const selected = gone.has(selectedId) ? sessionOf(selectedId) : undefined;
      const projectId = selected?.projectId ?? nav.get().projectId;
      const siblings = sortSessionsByActivity(lists.get().sessions.filter((item) =>
        item.projectId === projectId && !item.agentMemberId && (item.id === selectedId || (!item.archivedAt && !gone.has(item.id)))));
      const at = siblings.findIndex((item) => item.id === selectedId);
      const next = selected && !selected.agentMemberId && !ofAssistant(projectId) ? siblings[at + 1] ?? siblings[at - 1] : undefined;
      for (let index = closedStack.length - 1; index >= 0; index -= 1) {
        const closed = closedStack[index]!;
        if (closed.tab.kind === 'session' && gone.has(closed.tab.sessionId)) {
          closedStack.splice(index, 1);
        } else if (closed.tab.kind === 'file' && closed.tab.sessionId && gone.has(closed.tab.sessionId)) {
          const tab = { ...closed.tab };
          delete tab.sessionId;
          delete tab.preferSession;
          if (tab.diffScope === 'session') tab.diffScope = 'git';
          closedStack[index] = { ...closed, tab };
        }
      }
      removeTabs((tab) => tab.kind === 'session' && gone.has(tab.sessionId));
      update((state) => {
        const lastDiffPathBySession = { ...state.lastDiffPathBySession };
        for (const id of gone) delete lastDiffPathBySession[id];
        return {
          panes: state.panes.map((pane) => ({
            ...pane,
            tabs: pane.tabs.map((tab) => {
              if (tab.kind !== 'file' || !tab.sessionId || !gone.has(tab.sessionId)) return tab;
              const detached = { ...tab };
              delete detached.sessionId;
              delete detached.preferSession;
              if (detached.diffScope === 'session') detached.diffScope = 'git';
              return detached;
            }),
          })),
          lastDiffPathBySession,
        };
      });
      for (const id of gone) ui.clearReferencesFor(id);
      if (gone.has(selectedId)) {
        if (next) handlers.selectSession(next);
        else nav.set({ projectId, sessionId: '', ...NO_PAGE });
      }
    },
    closeOthers(sessionId: string) {
      const existing = sessionLocation(sessionId);
      if (!existing) return;
      actions.closeOtherTabs(existing.pane.id, existing.tab.id);
      actions.activate(sessionId);
    },
    closeRight(sessionId: string) {
      const existing = sessionLocation(sessionId);
      if (!existing) return;
      actions.closeRightTabs(existing.pane.id, existing.tab.id);
      if (nav.get().sessionId !== sessionId && activeSessionIdOf(store.get()) === sessionId) actions.activate(sessionId);
    },
    reopen() {
      actions.reopenClosedTab();
    },
    reorderNormal(ids: readonly string[]) {
      const paneId = store.get().activePaneId;
      update((state) => ({
        panes: state.panes.map((pane, paneIndex) => {
          if (pane.id !== paneId) return pane;
          const zones = paneTabZones(pane.tabs, sessionMap(), paneIndex === 0);
          const normalSessions = zones.normal.filter((tab): tab is Extract<WorkspaceTab, { kind: 'session' }> => tab.kind === 'session');
          if (ids.length !== normalSessions.length || !ids.every((id) => normalSessions.some((tab) => tab.sessionId === id))) return pane;
          const byId = new Map(normalSessions.map((tab) => [tab.sessionId, tab]));
          let next = 0;
          return { ...pane, tabs: pane.tabs.map((tab) => normalSessions.includes(tab as Extract<WorkspaceTab, { kind: 'session' }>) ? byId.get(ids[next++]!)! : tab) };
        }),
      }));
    },
    reorderPinned(ids: readonly string[]) {
      actions.reorderPinnedSessions(ids);
    },
    step(delta: 1 | -1) {
      const state = store.get();
      const pane = state.panes.find((item) => item.id === state.activePaneId);
      if (!pane?.tabs.length) return;
      const zones = paneTabZones(pane.tabs, sessionMap(), state.panes[0]?.id === pane.id);
      const ordered = [...zones.pinned, ...zones.normal];
      const at = ordered.findIndex((tab) => tab.id === pane.activeTabId);
      const target = ordered[at < 0 ? (delta > 0 ? 0 : ordered.length - 1) : (at + delta + ordered.length) % ordered.length];
      if (target) focus(pane.id, target.id);
    },
    goTo(position: number) {
      const state = store.get();
      const pane = state.panes.find((item) => item.id === state.activePaneId);
      if (!pane) return;
      const zones = paneTabZones(pane.tabs, sessionMap(), state.panes[0]?.id === pane.id);
      const ordered = [...zones.pinned, ...zones.normal];
      const target = position >= 9 ? ordered.at(-1) : ordered[position - 1];
      if (target) focus(pane.id, target.id);
    },
  };

  let persisted = {
    workspace: serializedWorkspace(store.get()),
    tabStyle: store.get().tabStyle,
    openMode: store.get().openMode,
    newMode: store.get().newMode,
    splitOrientation: store.get().splitOrientation,
  };
  if (loaded.migrated) writeStored(STORAGE.workspace, persisted.workspace);
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (event) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      const all = event.key === null;
      if (all || event.key === STORAGE.workspace) {
        const next = readWorkspace().state;
        persisted.workspace = serializedWorkspace(next);
        store.set({
          panes: next.panes,
          callSplits: next.callSplits,
          activePaneId: next.activePaneId,
          activeSessionPaneId: next.activeSessionPaneId,
        });
        syncFocusedSession();
      }
      const preferences: Partial<WorkspaceState> = {};
      if (all || event.key === STORAGE.style) preferences.tabStyle = readStyle();
      if (all || event.key === STORAGE.openMode) preferences.openMode = readOpenMode();
      if (all || event.key === STORAGE.newMode) preferences.newMode = readNewMode();
      if (all || event.key === STORAGE.splitOrientation) preferences.splitOrientation = readSplitOrientation();
      if (Object.keys(preferences).length) {
        persisted = {
          ...persisted,
          ...(preferences.tabStyle ? { tabStyle: preferences.tabStyle } : {}),
          ...(preferences.openMode ? { openMode: preferences.openMode } : {}),
          ...(preferences.newMode ? { newMode: preferences.newMode } : {}),
          ...(preferences.splitOrientation ? { splitOrientation: preferences.splitOrientation } : {}),
        };
        store.set(preferences);
      }
    });
  }
  store.subscribe(() => {
    const state = store.get();
    const workspace = serializedWorkspace(state);
    if (workspace !== persisted.workspace) writeStored(STORAGE.workspace, workspace);
    if (state.tabStyle !== persisted.tabStyle) writeStored(STORAGE.style, state.tabStyle === DEFAULT_TAB_STYLE ? undefined : state.tabStyle);
    if (state.openMode !== persisted.openMode) writeStored(STORAGE.openMode, state.openMode === DEFAULT_OPEN_MODE ? undefined : state.openMode);
    if (state.newMode !== persisted.newMode) writeStored(STORAGE.newMode, state.newMode === DEFAULT_NEW_MODE ? undefined : state.newMode);
    if (state.splitOrientation !== persisted.splitOrientation) writeStored(STORAGE.splitOrientation, state.splitOrientation === DEFAULT_SPLIT_ORIENTATION ? undefined : state.splitOrientation);
    persisted = { workspace, tabStyle: state.tabStyle, openMode: state.openMode, newMode: state.newMode, splitOrientation: state.splitOrientation };
  });

  const clearPreviewHomeTabs = () => {
    update((state) => ({
      panes: state.panes.map((pane) => {
        if (!pane.tabs.some((tab) => tab.kind === 'home' && tab.preview)) return pane;
        const tabs = pane.tabs.filter((tab) => !(tab.kind === 'home' && tab.preview));
        if (!tabs.length) return pane;
        const activeTabId = tabs.some((tab) => tab.id === pane.activeTabId)
          ? pane.activeTabId
          : (pane.anchorTabId && tabs.some((tab) => tab.id === pane.anchorTabId) ? pane.anchorTabId : tabs[0]!.id);
        return { ...pane, tabs, activeTabId };
      }),
    }));
  };

  nav.captureVisit(() => {
    const current = store.get();
    const { projectId, sessionId } = nav.get();
    if (isPageOpen(nav.get()) || activeSessionIdOf(current) !== sessionId) return;
    const pane = paneOf(current.activePaneId);
    const active = activeTabOf(pane);
    if (active?.kind === 'home' && active.projectId !== projectId) return;
    return pane && { workspace: { paneId: pane.id, tabId: pane.activeTabId } };
  });

  const revealVisit = () => {
    const { projectId, sessionId, visit } = nav.get();
    if (isPageOpen(nav.get()) || (sessionId && isMain(sessionId))) return;
    leaveCall(sessionId);
    const saved = visit.state.workspace;
    const pane = saved && paneOf(saved.paneId);
    const savedTab = pane && saved.tabId ? pane.tabs.find((tab) => tab.id === saved.tabId) : undefined;
    if (pane && savedTab
      && (savedTab.kind !== 'home' || (!sessionId && savedTab.projectId === projectId))
      && sessionIdForTabFocus(store.get(), pane.id, savedTab.id) === sessionId) {
      focus(pane.id, savedTab.id);
      if (sessionId) clearPreviewHomeTabs();
      return;
    }
    if (!sessionId) {
      if (isPageOpen(nav.get())) return;
      update((state) => {
        const target = (pane && state.panes.find((item) => item.id === pane.id))
          ?? state.panes.find((item) => item.id === state.activePaneId)
          ?? state.panes[0];
        if (!target) return {};
        const id = homeTabId(target.id);
        const existing = target.tabs.find((tab) => tab.id === id);
        const homeTab: WorkspaceTab = { id, kind: 'home', projectId, preview: existing ? existing.preview : true };
        const tabs = existing
          ? target.tabs.map((tab) => (tab.id === id ? homeTab : tab))
          : [...target.tabs, homeTab].slice(-WORKSPACE_PANE_BUDGET.maxTabsPerPane);
        return {
          panes: state.panes.map((item) => (item.id === target.id ? { ...item, tabs, activeTabId: id } : item)),
          activePaneId: target.id,
        };
      });
      return;
    }
    if (activeSessionIdOf(store.get()) === sessionId) return;
    const keep = takeLaunched(sessionId) || pendingKeep === sessionId;
    pendingKeep = '';
    actions.openSession(sessionId, { keep, ...(pane && !sessionLocation(sessionId) ? { paneId: pane.id } : {}) });
    // Creating a new conversation from a home tab replaces that temporary home tab.
    if (activeSessionIdOf(store.get()) === sessionId) clearPreviewHomeTabs();
  };
  let lastVisit = nav.get().visit;
  let lastSession = nav.get().sessionId;
  nav.subscribe(() => {
    const { visit, sessionId } = nav.get();
    if (visit.id === lastVisit.id && sessionId === lastSession) return;
    lastVisit = visit;
    lastSession = sessionId;
    restoringVisit = true;
    try { revealVisit(); } finally { restoringVisit = false; }
  });

  let lastSeed = ui.get().nativeRunSeed;
  ui.subscribe(() => {
    const seed = ui.get().nativeRunSeed;
    if (seed === lastSeed) return;
    lastSeed = seed;
    if (seed) launched = { sessionId: seed.sessionId, at: Date.now() };
  });

  let pinnedBefore = new Set<string>();
  const onLists = () => {
    const { loaded: listsLoaded, status, sessions } = lists.get();
    if (!listsLoaded) return;
    const pinnedNow = new Set(sessions.filter((session) => session.pinnedAt).map((session) => session.id));
    const tabbed = new Set(store.get().panes.flatMap((pane) => pane.tabs.flatMap((tab) => tab.kind === 'session' ? [tab.sessionId] : [])));
    const unpinned = sessions.filter((session) => !session.pinnedAt && pinnedBefore.has(session.id) && tabbed.has(session.id)).map((session) => session.id);
    pinnedBefore = pinnedNow;
    const known = new Map(sessions.map((session) => [session.id, session]));
    const dropped = new Set<string>();
    for (const pane of store.get().panes) {
      for (const tab of pane.tabs) {
        if (tab.kind !== 'session') continue;
        const session = known.get(tab.sessionId);
        if (isMain(tab.sessionId) || (session ? Boolean(session.archivedAt) : status === 'fresh')) dropped.add(tab.sessionId);
      }
    }
    const calls = store.get().callSplits;
    const remaining = calls.filter(({ callerId, calleeId }) => [callerId, calleeId].every((id) => {
      const session = known.get(id);
      return session ? !session.archivedAt : status !== 'fresh';
    }));
    if (remaining.length !== calls.length) store.set({ callSplits: remaining });
    if (dropped.size) actions.retire([...dropped]);
    if (unpinned.length) {
      update((state) => ({
        panes: state.panes.map((pane) => {
          const moved = pane.tabs.filter((tab) => tab.kind === 'session' && unpinned.includes(tab.sessionId));
          return moved.length ? { ...pane, tabs: [...moved, ...pane.tabs.filter((tab) => !moved.includes(tab))] } : pane;
        }),
      }));
    }
    const selected = isPageOpen(nav.get()) ? '' : nav.get().sessionId;
    if (selected && !isMain(selected) && activeSessionIdOf(store.get()) !== selected) {
      actions.openSession(selected, { keep: takeLaunched(selected) });
      if (activeSessionIdOf(store.get()) === selected) clearPreviewHomeTabs();
    }
  };
  lists.subscribe(onLists);
  onLists();

  return { ...store, ...actions };
}

export type WorkspaceStore = ReturnType<typeof createWorkspaceStore>;
