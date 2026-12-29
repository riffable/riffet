import { createContext, useContext, useEffect, useLayoutEffect, type ReactNode } from 'react';
import { isUnread, type AppSettings, type Session } from '@contracts';
import { api, type PromptContextReference } from '@/lib/api';
import { isMemberSession } from '@/lib/project-family';
import { sessionActivityAt } from '@/lib/session-order';
import { loadCachedLists } from '@/lib/list-cache';
import { serverOfObject } from '@/lib/server-routing';
import { onSessionsDeleted } from '@/lib/session-deletion';
import { writeStored } from '@/lib/utils';
import { createCatalogStore, type CatalogState } from './catalogStore';
import { createServerLists, type ServerListsState } from './serverLists';
import { createMarksStore, type MarksState } from './marksStore';
import { createApprovalsStore, type ApprovalsState } from './approvalsStore';
import { createCouncilStore, type CouncilState } from './councilStore';
import { createWorkItemsStore, type WorkItemsState, type WorkItemsStore } from './workItemsStore';
import { createNavStore, STORAGE_KEYS, type NavState } from './navStore';
import { createSettingsStore } from './settingsStore';
import { createUiStore, paintPaneWidth, PANEL_DEFAULT, PANEL_HEIGHT_DEFAULT, SIDEBAR_DEFAULT, SUBAGENT_DEFAULT, type UiState } from './uiStore';
import { createWorkspaceStore } from '../workspace/workspaceStore';
import { DiagramListsContext } from '@/lib/diagram-catalog';
import { useStore } from '@/lib/store';
import type { SessionAction } from '../Sidebar';
import type { MemberConfigTab } from '../team/MemberConfigDialog';
import type { MemberMemoryTarget } from '../team/MemberMemory';

/**
 * Callbacks the workbench re-binds every render. Stores and long-lived effects call through this
 * bag, so they always reach the current selection rules without re-subscribing.
 */
export interface WorkbenchHandlers {
  selectSession: (session: Session) => void;
  openSessionById: (id: string) => void;
  reload: () => void;
  sessionAction: (session: Session, action: SessionAction) => void;
  /** Locates a 收藏 and opens its conversation at the message. */
  openMark: (id: string, history?: 'replace' | 'push') => void;
  openAssistant: () => boolean;
  /** The member's settings, on [tab] (基础 when unset). */
  openMemberConfig: (memberId: string, tab?: MemberConfigTab, memoryTarget?: MemberMemoryTarget) => void;
  openPluginView: (id: string) => boolean;
  /** ⌃`: the shell used last in the panel, a new one when the project has none; from a shell, puts the panel away. */
  toggleTerminal: () => void;
  /** Puts a reference to a project file in a composer of that project: the conversation underneath when it is one, else a new conversation's. */
  quoteInProject: (projectId: string, reference: PromptContextReference) => boolean;
}

export const SEEN_REPORT_DELAY_MS = 1000;

/** One workbench's state, split by what changes together. */
export function createWorkbenchStores() {
  const handlers: WorkbenchHandlers = { selectSession: () => {}, openSessionById: () => {}, reload: () => {}, sessionAction: () => {}, openMark: () => {}, openAssistant: () => false, openMemberConfig: () => {}, openPluginView: () => false, toggleTerminal: () => {}, quoteInProject: () => false };
  const cached = loadCachedLists()?.bootstrap;
  // `lists` is only read once a catalog request has answered, by which point it exists.
  const catalog = createCatalogStore({ offline: () => lists.get().status !== 'fresh' });
  const settings = createSettingsStore(cached?.settings ?? {}, {
    onDefaultBackend: (backendId, profileId) => { catalog.setHome(backendId, profileId); writeStored(STORAGE_KEYS.backend, backendId); },
  });
  const nav = createNavStore(cached);
  const ui = createUiStore();
  let workItemsRef: WorkItemsStore | undefined;
  const lists = createServerLists({
    settings,
    selectedSessionId: () => nav.get().sessionId,
    handlers,
    workItems: {
      ticket: () => workItemsRef?.ticket() ?? 0,
      absorb: (summaries, revision, requestedTicket) => workItemsRef?.absorbBootstrap(summaries, revision, requestedTicket),
      summaries: () => workItemsRef?.get().summaries,
    },
  });
  nav.setSelectionSource(lists.get);
  let selectionLists = lists.get();
  lists.subscribe(() => {
    const next = lists.get();
    if (next.sessions === selectionLists.sessions && next.projects === selectionLists.projects && next.teamMembers === selectionLists.teamMembers) return;
    selectionLists = next;
    nav.reconcileSelection();
  });
  const marks = createMarksStore(lists);
  const workItems = createWorkItemsStore(lists, cached?.workItemSummaries, () => lists.refreshCache());
  workItemsRef = workItems;
  const approvals = createApprovalsStore(lists);
  const council = createCouncilStore(lists);
  const workspace = createWorkspaceStore({ lists, nav, ui, handlers });
  return { handlers, catalog, settings, nav, ui, lists, marks, workItems, approvals, council, workspace, tabs: workspace };
}

export type WorkbenchStores = ReturnType<typeof createWorkbenchStores>;

const StoresContext = createContext<WorkbenchStores | undefined>(undefined);

export function StoresProvider({ stores, children }: { stores: WorkbenchStores; children: ReactNode }) {
  return <StoresContext.Provider value={stores}><DiagramListsContext.Provider value={stores.lists}>{children}</DiagramListsContext.Provider></StoresContext.Provider>;
}

export function useStores(): WorkbenchStores {
  const stores = useContext(StoresContext);
  if (!stores) throw new Error('StoresProvider is missing');
  return stores;
}

/** Like `useStores`, but returns `undefined` outside a workbench provider (e.g. isolated specimens or unit tests). */
export function useOptionalStores(): WorkbenchStores | undefined {
  return useContext(StoresContext);
}

export const useLists = <S,>(selector: (state: ServerListsState) => S, isEqual?: (a: S, b: S) => boolean): S => useStore(useStores().lists, selector, isEqual);
export const useNav = <S,>(selector: (state: NavState) => S, isEqual?: (a: S, b: S) => boolean): S => useStore(useStores().nav, selector, isEqual);
export const useUi = <S,>(selector: (state: UiState) => S, isEqual?: (a: S, b: S) => boolean): S => useStore(useStores().ui, selector, isEqual);
export const useMarks = <S,>(selector: (state: MarksState) => S, isEqual?: (a: S, b: S) => boolean): S => useStore(useStores().marks, selector, isEqual);
export const useWorkItems = <S,>(selector: (state: WorkItemsState) => S, isEqual?: (a: S, b: S) => boolean): S => useStore(useStores().workItems, selector, isEqual);
export const useCatalog = <S,>(selector: (state: CatalogState) => S, isEqual?: (a: S, b: S) => boolean): S => useStore(useStores().catalog, selector, isEqual);
/** The server's settings; `{}` until they have loaded. */
export const useSettings = <S,>(selector: (settings: AppSettings) => S): S => useStore(useStores().settings, (state) => selector(state.settings));

/**
 * Connects the workbench to browser history and persists the selection and layout.
 * Renders nothing; these effects subscribe on their own so
 * the workbench does not re-render for them.
 */
export function WorkbenchEffects() {
  const { lists, nav, ui, tabs } = useStores();
  const loaded = useStore(lists, (state) => state.loaded);
  useLayoutEffect(() => nav.attachHistory(), [nav]);
  // A conversation the server deleted (here or on another device) leaves the tabs, the selection and the lists.
  useEffect(() => {
    return onSessionsDeleted((ids) => {
      tabs.retire(ids);
      lists.removeSessions(ids);
      nav.forgetMemberSessionsBySessionIds(ids);
    });
  }, [tabs, lists, nav]);
  const projectId = useStore(nav, (state) => state.projectId);
  const memberId = useStore(nav, (state) => state.memberId);
  const taskProjectId = useStore(nav, (state) => state.taskProjectId);
  const sessionId = useStore(nav, (state) => state.sessionId);
  const flowChatSessionId = useStore(ui, state => state.flowChatSessionId);
  const sidebarCollapsed = useStore(ui, (state) => state.sidebarCollapsed);
  const panelHeight = useStore(ui, (state) => state.panelHeight);
  const sidebarWidth = useStore(ui, (state) => state.sidebarWidth);
  const panelWidth = useStore(ui, (state) => state.panelWidth);
  const subagentWidth = useStore(ui, (state) => state.subagentWidth);
  const subagentSplit = useStore(ui, (state) => state.subagentSplit);

  // The conversation on screen while the window is visible and focused: what arrived in it is seen, on every device.
  // Activity comes in many small steps, so one report a second carries the latest.
  useEffect(() => {
    if (!loaded) return;
    let timer: number | undefined;
    const unseenOnScreen = () => {
      const state = nav.get();
      const visibleId = state.collaborationsOpen ? flowChatSessionId : state.sessionId;
      if (document.visibilityState !== 'visible' || !document.hasFocus() || !visibleId || state.settingsOpen || state.pluginsOpen || state.statsOpen || state.inboxOpen || state.tasksOpen || state.automationsOpen || state.councilOpen || state.extensionsOpen || state.marksOpen || state.designOpen || state.mainViewId || state.attemptsGroupId) return undefined;
      const session = lists.get().sessions.find((item) => item.id === visibleId);
      return session && isUnread(session) ? session : undefined;
    };
    const report = () => {
      timer = undefined;
      const session = unseenOnScreen();
      if (!session) return;
      // Only the seen mark: the rest of this copy may be older than a frame that arrived meanwhile.
      void api.markSessionSeen(session.id, sessionActivityAt(session)).then((seen) => {
        const current = lists.get().sessions.find((item) => item.id === seen.id);
        if (current && seen.seenActivityAt && !(Date.parse(current.seenActivityAt ?? '') >= Date.parse(seen.seenActivityAt))) lists.upsertSession({ ...current, seenActivityAt: seen.seenActivityAt });
      }, () => {});
    };
    const schedule = () => { if (timer === undefined && unseenOnScreen()) timer = window.setTimeout(report, SEEN_REPORT_DELAY_MS); };
    schedule();
    const unsubscribeLists = lists.subscribe(schedule);
    const unsubscribeNav = nav.subscribe(schedule);
    document.addEventListener('visibilitychange', schedule);
    window.addEventListener('focus', schedule);
    return () => { window.clearTimeout(timer); unsubscribeLists(); unsubscribeNav(); document.removeEventListener('visibilitychange', schedule); window.removeEventListener('focus', schedule); };
  }, [loaded, lists, nav, flowChatSessionId]);
  useEffect(() => { if (loaded) writeStored(STORAGE_KEYS.project, projectId); }, [loaded, projectId]);
  useEffect(() => { if (loaded) writeStored(STORAGE_KEYS.session, sessionId); }, [loaded, sessionId]);
  useEffect(() => { if (loaded && taskProjectId !== undefined) writeStored(STORAGE_KEYS.taskProject, JSON.stringify(taskProjectId)); }, [loaded, taskProjectId]);
  useEffect(() => {
    if (!loaded) return;
    const project = lists.get().projects.find((item) => item.id === projectId);
    if (project && !project.system && !project.archivedAt) nav.rememberProjectVisit(project.id);
  }, [loaded, projectId, sessionId, lists, nav]);
  useEffect(() => {
    if (!loaded || !sessionId) return;
    const sync = () => {
      if (nav.get().sessionId !== sessionId) return;
      const { linkedTeams, teamMembers, sessions } = lists.get();
      const serverId = serverOfObject(sessionId);
      if (serverId) {
        const session = sessions.find((item) => item.id === sessionId);
        const member = session && linkedTeams[serverId]?.find((item) => isMemberSession(item, session, serverId));
        if (member) nav.rememberMemberSession(member.id, sessionId, serverId);
        return;
      }
      if (!memberId) return;
      if (nav.get().memberSessions[memberId] === sessionId) return;
      const member = teamMembers.find((item) => item.id === memberId && !item.archivedAt);
      if (!member) return;
      const session = sessions.find((item) => item.id === sessionId);
      if (session && isMemberSession(member, session)) nav.rememberMemberSession(member.id, session.id);
    };
    sync();
    return lists.subscribe(sync);
  }, [loaded, memberId, sessionId, lists, nav]);
  useEffect(() => { writeStored(STORAGE_KEYS.sidebar, sidebarCollapsed ? '1' : undefined); }, [sidebarCollapsed]);
  useLayoutEffect(() => { paintPaneWidth('panelHeight', panelHeight); }, [panelHeight]);
  useEffect(() => { writeStored(STORAGE_KEYS.panelHeight, panelHeight === PANEL_HEIGHT_DEFAULT ? undefined : String(panelHeight)); }, [panelHeight]);
  // Before the first paint, which lays the panes out from these variables.
  useLayoutEffect(() => { paintPaneWidth('sidebar', sidebarWidth); }, [sidebarWidth]);
  useLayoutEffect(() => { paintPaneWidth('panel', panelWidth); }, [panelWidth]);
  useEffect(() => { writeStored(STORAGE_KEYS.sidebarWidth, sidebarWidth === SIDEBAR_DEFAULT ? undefined : String(sidebarWidth)); }, [sidebarWidth]);
  useEffect(() => { writeStored(STORAGE_KEYS.panelWidth, panelWidth === PANEL_DEFAULT ? undefined : String(panelWidth)); }, [panelWidth]);
  useLayoutEffect(() => { paintPaneWidth('subagent', subagentWidth); }, [subagentWidth]);
  useEffect(() => { writeStored(STORAGE_KEYS.subagentWidth, subagentWidth === SUBAGENT_DEFAULT ? undefined : String(subagentWidth)); }, [subagentWidth]);
  useEffect(() => { writeStored(STORAGE_KEYS.subagentPage, subagentSplit ? undefined : '1'); }, [subagentSplit]);

  return null;
}
export const useCouncil = <S,>(selector: (state: CouncilState) => S, isEqual?: (a: S, b: S) => boolean): S => useStore(useStores().council, selector, isEqual);
export const useApprovals = <S,>(selector: (state: ApprovalsState) => S, isEqual?: (a: S, b: S) => boolean): S => useStore(useStores().approvals, selector, isEqual);
