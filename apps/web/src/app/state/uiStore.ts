import { PANEL_TABS_BUDGET, type ExtensionKind, type NativeBackendId, type Run } from '@contracts';
import { sameContextReference, type PromptContextReference } from '@/lib/api';
import { MOBILE_LAYOUT_QUERY } from '@/lib/use-media-query';
import { readStored, writeStored } from '@/lib/utils';
import type { PreviewTarget } from '../panels/sidebarViews';
import { START_TAB, terminalOfTab, type PanelPlacement, type PanelPlacements } from '../panels/panelTabs';
import { createStore, resolve } from '@/lib/store';
import { STORAGE_KEYS } from './navStore';

/** The panel docked under the conversation: its height, dragged at its top edge. */
export const PANEL_HEIGHT_MIN = 160, PANEL_HEIGHT_MAX = 560, PANEL_HEIGHT_DEFAULT = 320;
/** The defaults are the widths the layout's breakpoints were drawn for. */
export const SIDEBAR_MIN = 208, SIDEBAR_MAX = 400, SIDEBAR_DEFAULT = 280;
export const PANEL_MIN = 320, PANEL_MAX = 720, PANEL_DEFAULT = 380;
/** A subagent's transcript opened beside the conversation rather than over it. */
export const SUBAGENT_MIN = 400, SUBAGENT_MAX = 760, SUBAGENT_DEFAULT = 480;
/** Whatever width was stored, the sidebar never takes more of the window than this. */
const SIDEBAR_SHARE = 0.4;
/** On tall portrait displays, let the panel docked under the conversation grow up to 60% of the viewport height. */
const PANEL_HEIGHT_SHARE = 0.6;

/** The tallest the panel docked under the conversation can be dragged in the current window. */
export function panelMaxHeight() {
  if (typeof window === 'undefined') return PANEL_HEIGHT_MAX;
  return Math.max(PANEL_HEIGHT_MAX, Math.round(window.innerHeight * PANEL_HEIGHT_SHARE));
}

/**
 * The narrowest window that docks the context panel beside the conversation (1200px, or 1024px with
 * the sidebar collapsed, at the default widths); every pixel either pane grows moves it as far.
 * Linear in both widths, so a limit for one pane is the window minus this with the other at 0.
 */
export function panelDockMinWidth(sidebarWidth: number | undefined, panelWidth: number) {
  return (sidebarWidth === undefined ? 1024 : 1200 + sidebarWidth - SIDEBAR_DEFAULT) + panelWidth - PANEL_DEFAULT;
}

/** The widest the sidebar can be dragged in the current window. */
export function sidebarMaxWidth() {
  return Math.min(SIDEBAR_MAX, Math.floor(window.innerWidth * SIDEBAR_SHARE));
}

/**
 * Pane widths reach the layout as CSS variables on the root, so a drag restyles the panes each
 * frame without rendering the workbench; the store only learns the width once the drag settles.
 */
export function paintPaneWidth(pane: 'sidebar' | 'panel' | 'panelHeight' | 'subagent', width: number) {
  const style = document.documentElement.style;
  if (pane === 'sidebar') style.setProperty('--sidebar-w', `min(${width}px, ${SIDEBAR_SHARE * 100}vw)`);
  else if (pane === 'panelHeight') style.setProperty('--panel-h', `${width}px`);
  else style.setProperty(pane === 'panel' ? '--panel-w' : '--subagent-w', `${width}px`);
}

/** Where a floating context panel sits in its container, and which container edges it stays attached to. */
export interface PanelFrame {
  x: number;
  y: number;
  w: number;
  h: number;
  /**
   * An attached edge keeps its inset when the container resizes; unattached frames are only clamped.
   * `window-left` / `window-top`: the window's own edge, beyond the container (over the sidebar, the tab strip).
   */
  ax?: 'left' | 'right' | 'window-left';
  ay?: 'top' | 'bottom' | 'window-top';
}

const PANEL_LAYOUT_KEY = 'riffet.panelLayout.v1';
const PLACEMENTS: readonly PanelPlacement[] = ['right', 'bottom', 'float'];
const placementOf = (value: unknown) => (PLACEMENTS.includes(value as PanelPlacement) ? value as PanelPlacement : undefined);

const PANEL_TABS_KEY = 'riffet.panelTabs.v1';
type SavedTabs = Record<string, { tabs: string[]; tab: string }>;

function storedTabs(): SavedTabs {
  try {
    const value = JSON.parse(readStored(PANEL_TABS_KEY) || '{}') as Record<string, { tabs?: unknown; tab?: unknown }>;
    const out: SavedTabs = {};
    for (const [project, entry] of Object.entries(value ?? {})) {
      const tabs = Array.isArray(entry?.tabs) ? entry.tabs.filter((key): key is string => typeof key === 'string').slice(-PANEL_TABS_BUDGET.tabsPerProject) : [];
      if (tabs.length) out[project] = { tabs, tab: typeof entry.tab === 'string' && tabs.includes(entry.tab) ? entry.tab : tabs[0]! };
    }
    return out;
  } catch { return {}; }
}

/**
 * The keys the panel used before its placement could change (12-12): a floating choice and frame, and
 * the old terminal dock's height. Read once into the new layout, then removed.
 */
const RETIRED_FLOAT_KEY = 'riffet.panelFloat', RETIRED_DOCK_KEY = 'riffet.dockHeight';
function retiredLayout(): string {
  const old = readStored(RETIRED_FLOAT_KEY);
  writeStored(RETIRED_FLOAT_KEY, undefined);
  writeStored(RETIRED_DOCK_KEY, undefined);
  if (!old) return '';
  try {
    const value = JSON.parse(old) as { floating?: unknown; frame?: unknown };
    const layout = JSON.stringify({ placement: value.floating === true ? { landscape: 'float', portrait: 'float' } : {}, frame: value.frame });
    writeStored(PANEL_LAYOUT_KEY, layout);
    return layout;
  } catch { return ''; }
}

function storedLayout(): { panelPlacement: PanelPlacements; panelFrame?: PanelFrame } {
  try {
    const value = JSON.parse(readStored(PANEL_LAYOUT_KEY) || retiredLayout() || '{}') as { placement?: { landscape?: unknown; portrait?: unknown }; frame?: Partial<PanelFrame> };
    const frame = value.frame;
    const valid = frame && [frame.x, frame.y, frame.w, frame.h].every((n) => typeof n === 'number' && Number.isFinite(n));
    const landscape = placementOf(value.placement?.landscape);
    const portrait = placementOf(value.placement?.portrait);
    return {
      panelPlacement: { ...(landscape ? { landscape } : {}), ...(portrait ? { portrait } : {}) },
      ...(valid ? { panelFrame: {
        x: frame.x!, y: frame.y!, w: frame.w!, h: frame.h!,
        ...(frame.ax === 'left' || frame.ax === 'right' || frame.ax === 'window-left' ? { ax: frame.ax } : {}),
        ...(frame.ay === 'top' || frame.ay === 'bottom' || frame.ay === 'window-top' ? { ay: frame.ay } : {}),
      } } : {}),
    };
  } catch { return { panelPlacement: {} }; }
}

function storedWidth(key: string, min: number, max: number, fallback: number) {
  const value = Number(readStored(key));
  return value ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
}

/** A specific provider action requested when opening 设置 › 模型提供商 (e.g. from a plugin's page). */
export type ProviderSettingsTarget =
  | { kind: 'edit'; backendId: NativeBackendId; profileId: string; token: number }
  | { kind: 'add'; backendId?: NativeBackendId; modelSource: string; token: number };

/** A prefilled rule draft requested when opening 设置 › 行为 › 对话规则 (e.g. from 模型提供商). */
export interface RuleSettingsTarget {
  name?: string;
  content?: string;
  models?: string[];
  agents?: NativeBackendId[];
  profiles?: string[];
  token: number;
}

export interface UiState {
  sidebarCollapsed: boolean;
  mobileSidebar: boolean;
  panelOpen: boolean;
  /** The context panel spans everything right of the sidebar, over the conversation. */
  panelFullscreen: boolean;
  /** Where the reader put the panel, per window orientation; unset takes the orientation's default (`resolvePlacement`). */
  panelPlacement: PanelPlacements;
  /** The floating panel's frame; unset until it has been moved, then it opens attached top-right. */
  panelFrame?: PanelFrame;
  previewTarget?: PreviewTarget;
  /** What the extensions page shows when it next opens from elsewhere, such as the 助理's home; `at` tells two requests apart. */
  extensionsFocus?: { projectId: string; backendId: NativeBackendId; kind: ExtensionKind; at: number };
  /**
   * The panel's open tabs, in order (`panelTabs.ts`): views by id, shells, the start page. A view not
   * offered now keeps its place and shows again when it is; a shell that has gone is dropped.
   */
  panelTabs: string[];
  /** The tab shown, one of `panelTabs`. */
  panelTab: string;
  /** The shell tab shown last, for ⌃` to go back to. */
  lastTerminalTab: string;
  /** The 会话信息 popover in the header; keyed by sessionId so split panes never open two popovers at once. */
  sessionInfoSessionId: string;
  /** Compatibility mirror of `Boolean(sessionInfoSessionId)`. */
  sessionInfoOpen: boolean;
  /** The height of the panel when docked under the conversation. */
  panelHeight: number;
  sidebarWidth: number;
  panelWidth: number;
  subagentWidth: number;
  /**
   * How the reader last chose to see a subagent: beside the conversation, or over it as a page.
   * Only the reader's own toggle writes it; a session too narrow for the column shows the page without changing it.
   */
  subagentSplit: boolean;
  /** A provider to open or pre-select for creation when 设置 › 模型提供商 mounts. */
  pendingProviderTarget?: ProviderSettingsTarget;
  /** A rule draft to pre-fill when 设置 › 行为 › 对话规则 mounts. */
  pendingRuleTarget?: RuleSettingsTarget;
  paletteOpen: boolean;
  searchOpen: boolean;
  /** Initial query/mode when opening ⌘K search from another surface (e.g. sidebar filter). */
  searchInitial?: { query?: string; mode?: 'title' | 'content'; scope?: string; serverFilter?: string; selectedKey?: string; token: number };
  addProjectOpen: boolean;
  /** The picker for conversations started in a terminal; `projectId` narrows it to one project's directory. */
  importSession?: { projectId?: string };
  collaboration?: import('../automations/workflows/navigation').CollaborationTarget;
  /** Native conversation currently visible in the flow editor. */
  flowChatSessionId?: string;
  /** Fallback browser for hosts whose native folder chooser cannot be driven. */
  sessionDirectoryOpen: boolean;
  /** The server that `DirectoryPicker` opens on (`''` is the entry server; undefined falls back to the current project's). */
  sessionDirectoryServer?: string;
  /** Composer references keyed by conversation; `''` belongs to the new-conversation page. */
  referencesBySession: Record<string, PromptContextReference[]>;
  /** Backward-compatible mirror of `referencesBySession['']`. */
  references: PromptContextReference[];
  creating: boolean;
  creatingWorktree: boolean;
  startingNativeId?: string;
  nativeRunSeed?: { sessionId: string; run: Run };
}

type Toggle = boolean | ((value: boolean) => boolean);
const phone = () => window.matchMedia(MOBILE_LAYOUT_QUERY).matches;

/** Panels, overlays and the transient state of in-flight actions. */
export function createUiStore() {
  const store = createStore<UiState>({
    sidebarCollapsed: readStored(STORAGE_KEYS.sidebar) === '1',
    mobileSidebar: false,
    panelOpen: false,
    panelFullscreen: false,
    ...storedLayout(),
    panelTabs: [],
    panelTab: '',
    lastTerminalTab: '',
    sessionInfoSessionId: '',
    sessionInfoOpen: false,
    panelHeight: Math.min(panelMaxHeight(), Math.max(PANEL_HEIGHT_MIN, Number(readStored(STORAGE_KEYS.panelHeight)) || PANEL_HEIGHT_DEFAULT)),
    sidebarWidth: storedWidth(STORAGE_KEYS.sidebarWidth, SIDEBAR_MIN, SIDEBAR_MAX, SIDEBAR_DEFAULT),
    panelWidth: storedWidth(STORAGE_KEYS.panelWidth, PANEL_MIN, PANEL_MAX, PANEL_DEFAULT),
    subagentWidth: storedWidth(STORAGE_KEYS.subagentWidth, SUBAGENT_MIN, SUBAGENT_MAX, SUBAGENT_DEFAULT),
    subagentSplit: readStored(STORAGE_KEYS.subagentPage) !== '1',
    paletteOpen: false,
    searchOpen: false,
    addProjectOpen: false,
    sessionDirectoryOpen: false,
    referencesBySession: { '': [] },
    references: [],
    creating: false,
    creatingWorktree: false,
  });
  let previewToken = 0;
  let providerTargetToken = 0;
  let ruleTargetToken = 0;
  let searchToken = 0;
  let layoutSaved = '';
  type PanelBucket = { open: boolean; tabs: string[]; tab: string };
  const emptyBucket = (): PanelBucket => ({ open: false, tabs: [], tab: '' });
  /**
   * Project-scoped panel state (changes, files, shells, start page), keyed by panel scope
   * (`projectId`, or `member:<memberId>:<projectId>` so a member bound to a project directory never
   * shares panel open state or tabs with regular conversations of that directory).
   */
  const panelByProject = new Map<string, PanelBucket>();
  /**
   * Session-scoped panel state for `instances: 'per-session'` sidebar views (e.g. browser, phone
   * screen), keyed by `sessionId`. Kept in memory per session and never persisted per project.
   */
  const panelBySession = new Map<string, PanelBucket>();
  let perSessionViews = new Set<string>();
  const isPerSession = (key: string) => perSessionViews.has(key);
  /** The scope and session whose panel is on screen, and every scope's project tabs kept in this browser. */
  let panelProject = '';
  let panelSession = '';
  let projectBucket: PanelBucket = emptyBucket();
  let sessionBucket: PanelBucket = emptyBucket();
  let savedTabs = storedTabs();
  let syncingPanel = false;

  const persistProjectTabs = () => {
    if (!panelProject) return;
    const kept = savedTabs[panelProject];
    const tabs = projectBucket.tabs.filter((key) => !isPerSession(key)).slice(-PANEL_TABS_BUDGET.tabsPerProject);
    const tab = tabs.includes(projectBucket.tab) ? projectBucket.tab : tabs[0] ?? '';
    const worth = tabs.some((key) => key !== START_TAB);
    if (worth ? kept && kept.tab === tab && kept.tabs.length === tabs.length && kept.tabs.every((key, index) => key === tabs[index]) : !kept) return;
    const { [panelProject]: _left, ...others } = savedTabs;
    // The scope written last goes to the end, so the oldest fall off first.
    const entries = Object.entries(worth ? { ...others, [panelProject]: { tabs, tab } } : others);
    savedTabs = Object.fromEntries(entries.slice(-PANEL_TABS_BUDGET.rememberedProjects));
    writeStored(PANEL_TABS_KEY, Object.keys(savedTabs).length ? JSON.stringify(savedTabs) : undefined);
  };

  const syncPanel = (extra?: Partial<UiState>) => {
    const projectTabs = projectBucket.tabs;
    const sessionTabs = panelSession ? sessionBucket.tabs : [];
    const panelTabs = [...projectTabs, ...sessionTabs];
    const projectOpen = projectBucket.open && projectTabs.length > 0;
    const sessionOpen = Boolean(panelSession) && sessionBucket.open && sessionTabs.length > 0;
    const panelOpen = projectOpen || sessionOpen;
    const panelTab = (panelSession && sessionBucket.tab && sessionTabs.includes(sessionBucket.tab))
      ? sessionBucket.tab
      : (projectBucket.tab && projectTabs.includes(projectBucket.tab))
        ? projectBucket.tab
        : (panelTabs[0] ?? '');
    syncingPanel = true;
    try {
      store.set({ panelOpen, panelTabs, panelTab, ...extra });
    } finally {
      syncingPanel = false;
    }
    persistProjectTabs();
  };

  const saveBuckets = () => {
    if (panelProject) {
      if (projectBucket.open || projectBucket.tabs.some((key) => key !== START_TAB)) {
        panelByProject.set(panelProject, { ...projectBucket, tabs: [...projectBucket.tabs] });
      } else {
        panelByProject.delete(panelProject);
      }
    }
    if (panelSession) {
      if (sessionBucket.open || sessionBucket.tabs.length > 0) {
        panelBySession.set(panelSession, { ...sessionBucket, tabs: [...sessionBucket.tabs] });
      } else {
        panelBySession.delete(panelSession);
      }
    }
  };

  let mirroredPanelTab = store.get().panelTab;
  store.subscribe(() => {
    const { panelTab } = store.get();
    if (panelTab === mirroredPanelTab) return;
    mirroredPanelTab = panelTab;
    if (syncingPanel) return;
    if (!panelTab) {
      projectBucket = { ...projectBucket, tab: '' };
      sessionBucket = { ...sessionBucket, tab: '' };
    } else if (isPerSession(panelTab)) {
      if (panelSession) sessionBucket = { ...sessionBucket, tab: panelTab };
    } else {
      projectBucket = { ...projectBucket, tab: panelTab };
      sessionBucket = { ...sessionBucket, tab: '' };
    }
    persistProjectTabs();
  });
  // Older callers still write `references` through the raw store. Keep that path mirrored into
  // the new-conversation bucket until every composer uses the session-aware actions.
  let mirroredReferences = store.get().references;
  store.subscribe(() => {
    const current = store.get();
    if (current.references === mirroredReferences) return;
    mirroredReferences = current.references;
    if (current.referencesBySession[''] !== current.references) {
      store.set({ referencesBySession: { ...current.referencesBySession, '': current.references } });
    }
  });
  store.subscribe(() => {
    const { panelTab, lastTerminalTab } = store.get();
    if (panelTab !== lastTerminalTab && terminalOfTab(panelTab)) store.set({ lastTerminalTab: panelTab });
  });
  store.subscribe(() => {
    const { panelPlacement, panelFrame } = store.get();
    const next = Object.keys(panelPlacement).length || panelFrame ? JSON.stringify({ placement: panelPlacement, frame: panelFrame }) : '';
    if (next === layoutSaved) return;
    layoutSaved = next;
    writeStored(PANEL_LAYOUT_KEY, next || undefined);
  });

  // Desktop panels can coexist. Phone surfaces are mutually exclusive. These are plain functions on
  // a stable object because file links and asynchronous terminal creation retain them across resizes.
  const actions = {
    setSessionInfoOpen(sessionId: string | undefined, open: boolean) {
      store.set({
        sessionInfoSessionId: open && sessionId ? sessionId : '',
        sessionInfoOpen: Boolean(open && sessionId),
      });
    },
    setMobileSidebar(next: Toggle) {
      const value = resolve(next, store.get().mobileSidebar);
      if (value) {
        projectBucket = { ...projectBucket, open: false };
        sessionBucket = { ...sessionBucket, open: false };
        syncPanel({ mobileSidebar: true });
      } else {
        store.set({ mobileSidebar: false });
      }
    },
    /** Registers sidebar view IDs declared `instances: 'per-session'` so they stay scoped per conversation and never persist per project. */
    setPerSessionViews(ids: Iterable<string>) {
      const next = new Set(ids);
      if (next.size === perSessionViews.size && [...next].every((id) => perSessionViews.has(id))) return;
      perSessionViews = next;
      // Prune any legacy persisted per-session view tabs from localStorage and cached project buckets.
      let savedChanged = false;
      const cleanedSaved: SavedTabs = {};
      for (const [scope, entry] of Object.entries(savedTabs)) {
        const tabs = entry.tabs.filter((key) => !isPerSession(key));
        if (tabs.length !== entry.tabs.length) savedChanged = true;
        if (tabs.length) {
          cleanedSaved[scope] = { tabs, tab: tabs.includes(entry.tab) ? entry.tab : tabs[0]! };
        }
      }
      if (savedChanged) {
        savedTabs = cleanedSaved;
        writeStored(PANEL_TABS_KEY, Object.keys(savedTabs).length ? JSON.stringify(savedTabs) : undefined);
      }
      for (const [scope, bucket] of panelByProject.entries()) {
        const tabs = bucket.tabs.filter((key) => !isPerSession(key));
        if (tabs.length === bucket.tabs.length) continue;
        if (tabs.length) panelByProject.set(scope, { open: bucket.open, tabs, tab: tabs.includes(bucket.tab) ? bucket.tab : tabs[0]! });
        else panelByProject.delete(scope);
      }
      const moved = projectBucket.tabs.filter((key) => isPerSession(key));
      if (moved.length) {
        const remaining = projectBucket.tabs.filter((key) => !isPerSession(key));
        const activeTab = store.get().panelTab;
        const wasOnMoved = isPerSession(activeTab);
        const wasOpen = projectBucket.open;
        projectBucket = {
          open: wasOpen && remaining.length > 0,
          tabs: remaining,
          tab: remaining.includes(projectBucket.tab) ? projectBucket.tab : remaining[0] ?? '',
        };
        if (panelSession && wasOpen) {
          const merged = [...new Set([...sessionBucket.tabs, ...moved])];
          sessionBucket = {
            open: true,
            tabs: merged,
            tab: wasOnMoved && merged.includes(activeTab) ? activeTab : sessionBucket.tab,
          };
        }
        syncPanel();
      }
    },
    /** Opening a panel with nothing in it shows the start page. */
    setPanelOpen(next: Toggle) {
      const value = resolve(next, store.get().panelOpen);
      if (!value) {
        projectBucket = { ...projectBucket, open: false };
        sessionBucket = { ...sessionBucket, open: false };
        syncPanel();
        return;
      }
      const hasProjectTabs = projectBucket.tabs.length > 0;
      const hasSessionTabs = Boolean(panelSession) && sessionBucket.tabs.length > 0;
      const activeIsSession = hasSessionTabs && Boolean(sessionBucket.tab) && sessionBucket.tabs.includes(sessionBucket.tab);
      if (!hasProjectTabs && !hasSessionTabs) {
        projectBucket = { open: true, tabs: [START_TAB], tab: START_TAB };
      } else if (activeIsSession) {
        sessionBucket = { ...sessionBucket, open: true };
      } else if (hasProjectTabs) {
        projectBucket = {
          ...projectBucket,
          open: true,
          tab: projectBucket.tabs.includes(projectBucket.tab) ? projectBucket.tab : projectBucket.tabs[0]!,
        };
      } else {
        sessionBucket = { ...sessionBucket, open: true, tab: sessionBucket.tabs[0]! };
      }
      syncPanel(phone() ? { mobileSidebar: false } : undefined);
    },
    /** Switches the active panel tab without opening or closing the panel. */
    selectPanelTab(key: string) {
      if (isPerSession(key)) {
        if (!panelSession) return;
        sessionBucket = { ...sessionBucket, tab: key };
      } else {
        projectBucket = { ...projectBucket, tab: key };
        sessionBucket = { ...sessionBucket, tab: '' };
      }
      syncPanel();
    },
    /**
     * Shows [key] in the panel: its tab when it has one; otherwise it takes the place of the start
     * page being shown, as a browser's new tab does, or opens a tab of its own at the end.
     */
    openPanelTab(key: string) {
      const { panelOpen, panelTab } = store.get();
      if (isPerSession(key)) {
        if (!panelSession) return;
        const already = sessionBucket.tabs.includes(key);
        if (!already && panelOpen && panelTab === START_TAB) {
          const remaining = projectBucket.tabs.filter((item) => item !== START_TAB);
          projectBucket = {
            open: projectBucket.open && remaining.length > 0,
            tabs: remaining,
            tab: remaining.includes(projectBucket.tab) ? projectBucket.tab : remaining[0] ?? '',
          };
        }
        const tabs = already ? sessionBucket.tabs : [...sessionBucket.tabs, key];
        sessionBucket = { open: true, tabs, tab: key };
        syncPanel(phone() ? { mobileSidebar: false } : undefined);
        return;
      }
      const tabs = projectBucket.tabs.includes(key) ? projectBucket.tabs
        : panelOpen && panelTab === START_TAB ? projectBucket.tabs.map((item) => (item === START_TAB ? key : item))
        : [...projectBucket.tabs, key];
      projectBucket = { open: true, tabs, tab: key };
      sessionBucket = { ...sessionBucket, tab: '' };
      syncPanel(phone() ? { mobileSidebar: false } : undefined);
    },
    /** The start page, focused when there already is one. */
    openStartTab() {
      const tabs = projectBucket.tabs.includes(START_TAB) ? projectBucket.tabs : [...projectBucket.tabs, START_TAB];
      projectBucket = { open: true, tabs, tab: START_TAB };
      sessionBucket = { ...sessionBucket, tab: '' };
      syncPanel(phone() ? { mobileSidebar: false } : undefined);
    },
    /**
     * The reader closes [key]'s tab: its neighbour shows; closing the last one closes the panel,
     * which opens on the start page next time. [shown] is the tabs on screen, since one for a view
     * not offered now keeps its place without showing.
     */
    closePanelTab(key: string, shown: readonly string[]) {
      const activeTab = store.get().panelTab;
      if (isPerSession(key)) {
        const tabs = sessionBucket.tabs.filter((item) => item !== key);
        sessionBucket = {
          open: sessionBucket.open && tabs.length > 0,
          tabs,
          tab: sessionBucket.tab === key ? '' : sessionBucket.tab,
        };
      } else {
        const tabs = projectBucket.tabs.filter((item) => item !== key);
        projectBucket = {
          open: projectBucket.open && tabs.length > 0,
          tabs,
          tab: projectBucket.tab === key ? (tabs[0] ?? '') : projectBucket.tab,
        };
      }
      const remaining = shown.filter((item) => item !== key);
      if (!remaining.length) {
        projectBucket = { open: false, tabs: projectBucket.tabs.filter((item) => item !== START_TAB), tab: '' };
        sessionBucket = { ...sessionBucket, open: false, tab: '' };
        syncPanel();
        return;
      }
      if (activeTab === key) {
        const index = shown.indexOf(key);
        const nextTab = remaining[Math.min(Math.max(0, index), remaining.length - 1)]!;
        if (isPerSession(nextTab) && panelSession) {
          sessionBucket = { ...sessionBucket, open: true, tab: nextTab };
        } else {
          projectBucket = { ...projectBucket, open: true, tab: nextTab };
          sessionBucket = { ...sessionBucket, tab: '' };
        }
      }
      syncPanel();
    },
    /**
     * Drops the tabs of shells that ended on their own (`exit`, closed on another device). A shown
     * one gives way to its neighbour; with nothing left the panel stays open on the start page, since
     * the reader did not close it.
     */
    dropTerminalTabs(live: ReadonlySet<string>, shown: readonly string[]) {
      const gone = projectBucket.tabs.filter((key) => { const id = terminalOfTab(key); return id !== undefined && !live.has(id); });
      if (!gone.length) return;
      const activeTab = store.get().panelTab;
      const tabs = projectBucket.tabs.filter((key) => !gone.includes(key));
      const remaining = shown.filter((key) => !gone.includes(key));
      projectBucket = {
        ...projectBucket,
        tabs,
        tab: gone.includes(projectBucket.tab) ? (tabs[0] ?? '') : projectBucket.tab,
      };
      if (!gone.includes(activeTab)) {
        if (!tabs.length) projectBucket = { ...projectBucket, open: false, tab: '' };
        syncPanel();
        return;
      }
      if (!remaining.length) {
        projectBucket = { open: true, tabs: [...tabs, START_TAB], tab: START_TAB };
        sessionBucket = { ...sessionBucket, tab: '' };
        syncPanel();
        return;
      }
      const index = shown.indexOf(activeTab);
      const nextTab = remaining[Math.min(Math.max(0, index), remaining.length - 1)]!;
      if (isPerSession(nextTab) && panelSession) {
        if (!tabs.length) projectBucket = { ...projectBucket, open: false, tab: '' };
        sessionBucket = { ...sessionBucket, open: true, tab: nextTab };
      } else {
        projectBucket = { ...projectBucket, open: true, tab: nextTab };
        sessionBucket = { ...sessionBucket, tab: '' };
      }
      syncPanel();
    },
    setPanelPlacement(orientation: 'landscape' | 'portrait', placement: PanelPlacement) {
      store.set((current) => ({ panelPlacement: { ...current.panelPlacement, [orientation]: placement }, panelFullscreen: false }));
    },
    setSidebarCollapsed(next: Toggle) { store.set({ sidebarCollapsed: resolve(next, store.get().sidebarCollapsed) }); },
    /** Switching between the phone and desktop layouts closes the phone's sidebar sheet. */
    layoutChanged() {
      store.set({ mobileSidebar: false });
    },
    /**
     * Switches the panel's project/member scope and active conversation together: project tabs
     * follow [nextScope], `per-session` tabs (browser, phone screen) follow [nextSessionId], and
     * phones close the sheet on any conversation change.
     */
    switchPanelContext(nextScope: string, nextSessionId: string) {
      if (panelProject === nextScope && panelSession === nextSessionId) return;
      const scopeChanged = panelProject !== nextScope;
      const sessionChanged = panelSession !== nextSessionId;
      saveBuckets();
      panelProject = nextScope;
      panelSession = nextSessionId;
      if (scopeChanged) {
        const restoredProject = nextScope ? panelByProject.get(nextScope) : undefined;
        const saved = nextScope ? savedTabs[nextScope] : undefined;
        const savedProjectTabs = (saved?.tabs ?? []).filter((key) => !isPerSession(key));
        projectBucket = restoredProject
          ? { open: restoredProject.open && !phone(), tabs: [...restoredProject.tabs], tab: restoredProject.tab }
          : {
            open: false,
            tabs: savedProjectTabs,
            tab: saved?.tab && savedProjectTabs.includes(saved.tab) ? saved.tab : savedProjectTabs[0] ?? '',
          };
      } else if (sessionChanged && phone()) {
        projectBucket = { ...projectBucket, open: false };
      }
      if (sessionChanged) {
        const restoredSession = nextSessionId ? panelBySession.get(nextSessionId) : undefined;
        sessionBucket = restoredSession
          ? { open: restoredSession.open && !phone(), tabs: [...restoredSession.tabs], tab: restoredSession.tab }
          : emptyBucket();
      } else if (scopeChanged && phone()) {
        sessionBucket = { ...sessionBucket, open: false };
      }
      syncPanel();
    },
    /** On a phone the panel covers the conversation, so moving to another one puts it away. */
    switchSession(nextSessionId?: string) {
      if (nextSessionId !== undefined) {
        actions.switchPanelContext(panelProject, nextSessionId);
        return;
      }
      if (phone()) {
        projectBucket = { ...projectBucket, open: false };
        sessionBucket = { ...sessionBucket, open: false };
        syncPanel();
      }
    },
    /**
     * Leaving a project scope stores its panel; the scope entered shows its own: open as it was
     * left in this tab of the browser, with the tabs it had (kept across reloads), closed if never opened.
     */
    switchProject(_previous: string, next: string) {
      actions.switchPanelContext(next, panelSession);
    },
    /** Primary file affordance: reveal the file in the right-hand context panel instead of leaving the app. */
    preview(path: string, line?: number) {
      previewToken += 1;
      store.set({ previewTarget: { path, ...(line === undefined ? {} : { line }), token: previewToken } });
      actions.openPanelTab('files');
    },
    referencesFor(sessionId: string) {
      return store.get().referencesBySession[sessionId] ?? [];
    },
    addReferenceFor(sessionId: string, reference: PromptContextReference) {
      store.set((current) => {
        const references = current.referencesBySession[sessionId] ?? [];
        if (references.some((item) => sameContextReference(item, reference))) return current;
        const next = [...references, reference];
        return {
          referencesBySession: { ...current.referencesBySession, [sessionId]: next },
          ...(sessionId === '' ? { references: next } : {}),
        };
      });
    },
    setReferencesFor(sessionId: string, next: PromptContextReference[] | ((value: PromptContextReference[]) => PromptContextReference[])) {
      store.set((current) => {
        const references = resolve(next, current.referencesBySession[sessionId] ?? []);
        return {
          referencesBySession: { ...current.referencesBySession, [sessionId]: references },
          ...(sessionId === '' ? { references } : {}),
        };
      });
    },
    clearReferencesFor(sessionId: string) {
      store.set((current) => {
        if (!(sessionId in current.referencesBySession) && (sessionId !== '' || !current.references.length)) return current;
        const referencesBySession = { ...current.referencesBySession };
        if (sessionId === '') referencesBySession[''] = [];
        else delete referencesBySession[sessionId];
        return { referencesBySession, ...(sessionId === '' ? { references: [] } : {}) };
      });
    },
    addReference(reference: PromptContextReference) {
      actions.addReferenceFor('', reference);
    },
    setReferences(next: PromptContextReference[] | ((value: PromptContextReference[]) => PromptContextReference[])) {
      actions.setReferencesFor('', next);
    },
    openSearch(initial?: Omit<NonNullable<UiState['searchInitial']>, 'token'>) {
      const seed = { ...initial, token: ++searchToken };
      store.set({ searchOpen: true, paletteOpen: false, mobileSidebar: false, searchInitial: seed });
    },
    openImportSession(projectId?: string) { store.set({ importSession: projectId ? { projectId } : {}, paletteOpen: false, searchOpen: false, searchInitial: undefined, mobileSidebar: false }); },
    openPalette() { store.set({ paletteOpen: true, searchOpen: false, searchInitial: undefined, mobileSidebar: false }); },
    /** Records a provider target to open or pre-select when 设置 › 模型提供商 mounts. */
    setProviderTarget(target: { kind: 'edit'; backendId: NativeBackendId; profileId: string } | { kind: 'add'; backendId?: NativeBackendId; modelSource: string }) {
      providerTargetToken += 1;
      store.set({ pendingProviderTarget: { ...target, token: providerTargetToken } });
    },
    clearProviderTarget(token?: number) {
      store.set((current) => token === undefined || current.pendingProviderTarget?.token === token ? { pendingProviderTarget: undefined } : current);
    },
    setRuleTarget(target: Omit<RuleSettingsTarget, 'token'>) {
      ruleTargetToken += 1;
      store.set({ pendingRuleTarget: { ...target, token: ruleTargetToken } });
    },
    clearRuleTarget(token?: number) {
      store.set((current) => token === undefined || current.pendingRuleTarget?.token === token ? { pendingRuleTarget: undefined } : current);
    },
  };
  return { ...store, ...actions };
}

export type UiStore = ReturnType<typeof createUiStore>;
