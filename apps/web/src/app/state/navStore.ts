import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { WEB_NAVIGATION_BUDGET, type AgentMember, type NativeBackendId, type Session } from '@contracts';
import type { ProjectRecord } from '@/lib/api';
import { backToPreviousPage, commitPageUrl, currentPageEntry, installHistory, isPageHistoryRestoring, type PageHistoryEntry } from '@/lib/overlay-navigation';
import { serverOfObject } from '@/lib/server-routing';
import { toast } from '@/lib/toast';
import { errorMessage, isRecord, newId, readStored, writeStored } from '@/lib/utils';
import type { StatsUiState } from '@/lib/stats-query';
import type { MessageFocus } from '../session/focus-message';
import { createStore } from '@/lib/store';
import { DEFAULT_SETTINGS_SECTION, resolveSettingsSection, type SettingsSection } from '../settings/settingsSections';
import { pageAddressUrl, readPageAddress, type DesignPlatform, type PageAddress, type PluginSubpage, type SettingsDetail } from './page-url';

export type { PluginSubpage, SettingsDetail } from './page-url';

export const STORAGE_KEYS = {
  project: 'riffet.selectedProjectId',
  projectVisits: 'riffet.projectVisits',
  taskProject: 'riffet.taskProject.v1',
  session: 'riffet.selectedSessionId',
  memberSessions: 'riffet.memberSessions.v1',
  sidebar: 'riffet.sidebarCollapsed',
  panelHeight: 'riffet.panelHeight',
  sidebarWidth: 'riffet.sidebarWidth.v1',
  panelWidth: 'riffet.panelWidth',
  subagentWidth: 'riffet.subagentWidth',
  subagentPage: 'riffet.subagentPage',
  backend: 'riffet.selectedBackend',
  settingsSection: 'riffet.settingsSection.v1',
  councilDiscussion: 'riffet.councilDiscussion.v1',
  councilAside: 'riffet.councilAside.v1',
};

/** 介绍, the plugin's own page (its settings), and 管理 with 诊断. */
export type PluginDetailTab = 'overview' | 'page' | 'management';

type ConversationRoute =
  | { kind: 'home' }
  | { kind: 'project'; projectId: string }
  | { kind: 'member'; memberId: string }
  | { kind: 'session'; sessionId: string; markId?: string };

type PageRoute =
  | { kind: 'inbox' | 'automations' | 'extensions' | 'marks' | 'mail' | 'code' }
  | { kind: 'collaborations'; projectId?: string; runId?: string; definitionId?: string }
  | { kind: 'council'; discussionId: string | null }
  | { kind: 'tasks'; taskId?: string }
  | { kind: 'stats'; filters: StatsUiState }
  | { kind: 'design'; platform: DesignPlatform; chapter: string }
  | { kind: 'view'; viewId: string }
  | { kind: 'plugins'; pluginId: string; viewId: string; tab?: PluginDetailTab; subpage?: PluginSubpage }
  | { kind: 'attempts'; groupId: string };

export type WorkbenchRoute = ConversationRoute | PageRoute
  | { kind: 'settings'; section: SettingsSection; mobileDetail: boolean; detail?: SettingsDetail; background?: { id: string; route: ConversationRoute | PageRoute } };

export interface VisitState {
  marks?: import('../marks/marksHelpers').MarksViewState;
  workspace?: { paneId: string; tabId?: string };
  transcript?: { sessionId: string; messageId?: string; offset?: number; following: boolean };
  search?: { query: string; mode: 'title' | 'content'; scope?: string; serverFilter?: string; selectedKey?: string };
  inbox?: { query: string; filter: 'unread' | 'all'; scrollTop?: number };
  taskBoard?: { query: string; projectId: string; filters: string[]; view: 'board' | 'list'; scrollTop: number; panelScrollTop?: number; /** Sections showing past their first rows: `inbox`, `watching`, `board:<status>`, `list:<status>`. */ expanded: string[] };
  settingsQuery?: string;
  settingsProviderBackend?: NativeBackendId;
  pluginsQuery?: string;
  pluginsScope?: string;
  pluginsGroup?: import('@contracts').PluginGroup;
  pluginProviderQuery?: string;
  pluginModelQuery?: string;
  sessionView?: { sessionId: string; view: SessionView };
  focusMessage?: { sessionId: string; focus: Omit<MessageFocus, 'quote'> };
}

export interface NavigationReturnTarget {
  route: WorkbenchRoute;
  /** The reader arrived here from session search (⌘K). */
  fromSearch?: boolean;
}

export interface NavigationVisit {
  id: string;
  route: WorkbenchRoute;
  state: VisitState;
  returnTo?: NavigationReturnTarget;
}

export interface NavState {
  visit: NavigationVisit;
  projectId: string;
  /** Standing team member currently open (`''` when viewing regular projects/sessions). */
  memberId: string;
  /** Undefined until restored, null is an explicit projectless task. Scoped by the server origin. */
  taskProjectId: string | null | undefined;
  /** Recent directory visits in this browser; quick chats do not replace the last task directory. */
  projectVisits: Record<string, number>;
  /** Last opened interactive conversation per team member in this browser. */
  memberSessions: Record<string, string>;
  sessionId: string;
  statsOpen: boolean;
  /** 独立收件箱页（`/inbox`）。 */
  inboxOpen: boolean;
  /** 任务 (docs/TASK-BOARD.md). */
  tasksOpen: boolean;
  taskId?: string;
  /** Agent 协作. */
  collaborationsOpen?: boolean;
  collaborationProjectId?: string;
  collaborationRunId?: string;
  collaborationDefId?: string;
  /** 自动化. */
  automationsOpen: boolean;
  /** 多模型讨论. */
  councilOpen: boolean;
  /** The selected local discussion. Null remembers the launch screen. */
  councilDiscussionId: string | null;
  councilAsideOpen: boolean;
  councilExpandedSpeeches: ReadonlySet<string>;
  extensionsOpen: boolean;
  marksOpen: boolean;
  mailOpen: boolean;
  codeOpen: boolean;
  /** The design system reference page (`/design`); independent of Settings so opening it keeps the main sidebar. */
  designOpen: boolean;
  /** The platform that the design system section shows; kept while closed, so reopening returns to it. */
  designPlatform: DesignPlatform;
  /** The design system section's chapter id; empty is its overview. */
  designChapter: string;
  /** The settings page; covers the active conversation or page without losing what was underneath. */
  settingsOpen: boolean;
  /** The active settings section (reflected in `/settings/<section>`). */
  settingsSection: SettingsSection;
  /** On phones, whether the section detail is open instead of the root category list. */
  settingsMobileDetail: boolean;
  settingsDetail?: SettingsDetail;
  /** Incremented on fresh entries or discarded drafts to remount stateful forms cleanly. */
  settingsVisit: number;
  pluginsOpen: boolean;
  pluginId: string;
  pluginViewId: string;
  /** The `main` plugin view showing as a top-level page; empty when none is. */
  mainViewId: string;
  pluginDetailTab?: PluginDetailTab;
  pluginSubpage?: PluginSubpage;
  /** Each explicit opening re-applies its destination, even when the same deep link is repeated. */
  pluginOpenRevision?: number;
  /** The parallel-attempt group whose comparison page is showing; empty when none is. */
  attemptsGroupId: string;
  /** The directory belongs to this workbench/login and survives visits to other pages. */
  extensionsMounted: boolean;
  statsState: StatsUiState;
  /** The message a search result asked to see, until the reader picks another conversation. */
  focusMessage?: { sessionId: string; focus: MessageFocus };
  /** The view a conversation opens in, when something other than its transcript asked for it. */
  sessionView?: { sessionId: string; view: SessionView };
}

/** The pages that cover the conversation. */
export type NavPage = 'stats' | 'inbox' | 'tasks' | 'collaborations' | 'automations' | 'council' | 'extensions' | 'marks' | 'mail' | 'code' | 'design' | 'plugins';

/** One way a conversation is shown, by view id: `chat`, `terminal`, or a plugin's `<pluginId>/<name>`. */
export type SessionView = string;

/** The conversation or project an address names (`page-url.ts`), and a 收藏 to locate in it. */
type DeepLink = { sessionId?: string; projectId?: string; markId?: string };
type Selection = { projectId: string; sessionId: string };
type SelectionLists = { projects: ProjectRecord[]; sessions: Session[]; teamMembers?: AgentMember[] };
type CouncilReadingPosition = { top: number; following: boolean };
type NavUpdate = Partial<NavState> | ((current: NavState) => Partial<NavState>);
type BeforeLeave = { confirm: () => Promise<boolean>; shouldBlock: () => boolean };

const VISITS_KEY = 'riffet.navigation-visits.v1';
let visitsReset = 0;

export function clearNavigationVisits(): void {
  visitsReset += 1;
  try { sessionStorage.removeItem(VISITS_KEY); } catch { /* Storage can be disabled. */ }
}

function readNavigationVisits(): { scope: string; visits: Map<string, VisitState> } {
  try {
    const saved = JSON.parse(sessionStorage.getItem(VISITS_KEY) ?? '{}');
    if (typeof saved.scope === 'string') return { scope: saved.scope, visits: new Map(Object.entries(saved.visits ?? {})) };
  } catch { /* Start with an empty cache. */ }
  return { scope: newId(), visits: new Map() };
}

function selectionOfSession(session: Session, lists: SelectionLists | undefined): Selection & { memberId: string } {
  if (serverOfObject(session.id) || serverOfObject(session.projectId)) return { projectId: session.projectId, sessionId: session.id, memberId: '' };
  const project = lists?.projects.find((item) => item.id === session.projectId);
  const memberId = session.agentMemberId ?? project?.agentMemberId
    ?? lists?.teamMembers?.find((item) => !item.archivedAt && item.scope.kind !== 'project' && item.projectId === session.projectId)?.id
    ?? '';
  return { projectId: session.projectId, sessionId: session.id, memberId };
}

function readProjectVisits(): Record<string, number> {
  try {
    const value: unknown = JSON.parse(readStored(STORAGE_KEYS.projectVisits));
    return isRecord(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] > 0)) : {};
  } catch { return {}; }
}

function readMemberSessions(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(readStored(STORAGE_KEYS.memberSessions));
    if (!isRecord(value)) return {};
    return Object.fromEntries(
      Object.entries(value)
        .filter((entry): entry is [string, string] => Boolean(entry[0]) && typeof entry[1] === 'string' && Boolean(entry[1]))
        .slice(-WEB_NAVIGATION_BUDGET.maxVisitSnapshots),
    );
  } catch { return {}; }
}

/** The startup link and the selection before bootstrap. */
export interface StartingLink { link: DeepLink; stored: Selection }

function deepLink({ sessionId, projectId, markId }: PageAddress): DeepLink | undefined {
  return sessionId || projectId ? { ...(sessionId ? { sessionId } : {}), ...(projectId ? { projectId } : {}), ...(markId ? { markId } : {}) } : undefined;
}

/** Closes every page that covers the conversation, for a destination that is a conversation or project. */
export const NO_PAGE = {
  statsOpen: false, inboxOpen: false, tasksOpen: false, collaborationsOpen: false, automationsOpen: false, councilOpen: false,
  marksOpen: false, mailOpen: false, codeOpen: false, designOpen: false, extensionsOpen: false, settingsOpen: false, pluginsOpen: false,
  mainViewId: '', attemptsGroupId: '', taskId: undefined, collaborationProjectId: undefined, collaborationRunId: undefined, collaborationDefId: undefined, settingsDetail: undefined, pluginSubpage: undefined,
} as const satisfies Partial<NavState>;

interface WorkbenchLocation {
  route: WorkbenchRoute;
  /** Conversation underneath a workbench page. The shareable URL names the foreground page. */
  conversation: ConversationRoute;
  /** Keeps a session's project available while its server is offline or still loading. */
  projectId: string;
  /** Where a pushed visit came from, so session views can offer an explicit return bar. */
  returnTo?: NavigationReturnTarget;
}

function conversationOf(state: NavState, previous = state.visit.route): ConversationRoute {
  if (state.sessionId) {
    if (previous.kind === 'session' && previous.sessionId === state.sessionId) return previous;
    return { kind: 'session', sessionId: state.sessionId };
  }
  if (state.memberId) return { kind: 'member', memberId: state.memberId };
  return state.projectId ? { kind: 'project', projectId: state.projectId } : { kind: 'home' };
}

function pageOf(state: NavState): PageRoute | undefined {
  if (state.mainViewId) return { kind: 'view', viewId: state.mainViewId };
  if (state.pluginsOpen) return { kind: 'plugins', pluginId: state.pluginId, viewId: state.pluginViewId, tab: state.pluginDetailTab, subpage: state.pluginSubpage };
  if (state.extensionsOpen) return { kind: 'extensions' };
  if (state.statsOpen) return { kind: 'stats', filters: state.statsState };
  if (state.marksOpen) return { kind: 'marks' };
  if (state.mailOpen) return { kind: 'mail' };
  if (state.codeOpen) return { kind: 'code' };
  if (state.designOpen) return { kind: 'design', platform: state.designPlatform, chapter: state.designChapter };
  if (state.attemptsGroupId) return { kind: 'attempts', groupId: state.attemptsGroupId };
  if (state.inboxOpen) return { kind: 'inbox' };
  if (state.tasksOpen) return { kind: 'tasks', taskId: state.taskId };
  if (state.collaborationsOpen) return { kind: 'collaborations', projectId: state.collaborationProjectId, runId: state.collaborationRunId, definitionId: state.collaborationDefId };
  if (state.automationsOpen) return { kind: 'automations' };
  if (state.councilOpen) return { kind: 'council', discussionId: state.councilDiscussionId };
}

function routeFlags(route: WorkbenchRoute): Partial<NavState> {
  switch (route.kind) {
    case 'tasks': return { tasksOpen: true, taskId: route.taskId };
    case 'stats': return { statsOpen: true, statsState: route.filters };
    case 'design': return { designOpen: true, designPlatform: route.platform, designChapter: route.chapter };
    case 'settings': return {
      ...(route.background ? routeFlags(route.background.route) : {}),
      settingsOpen: true, settingsSection: route.section, settingsMobileDetail: route.mobileDetail, settingsDetail: route.detail,
    };
    case 'plugins': return { pluginsOpen: true, pluginId: route.pluginId, pluginViewId: route.viewId, pluginDetailTab: route.tab, pluginSubpage: route.subpage };
    case 'view': return { mainViewId: route.viewId };
    case 'attempts': return { attemptsGroupId: route.groupId };
    case 'council': return { councilOpen: true, councilDiscussionId: route.discussionId };
    case 'extensions': return { extensionsOpen: true, extensionsMounted: true };
    case 'inbox': return { inboxOpen: true };
    case 'collaborations': return { collaborationsOpen: true, collaborationProjectId: route.projectId, collaborationRunId: route.runId, collaborationDefId: route.definitionId };
    case 'automations': return { automationsOpen: true };
    case 'marks': return { marksOpen: true };
    case 'mail': return { mailOpen: true };
    case 'code': return { codeOpen: true };
    default: return {};
  }
}

function locationOf(state: NavState, current: WorkbenchLocation): WorkbenchLocation {
  const conversation = conversationOf(state, current.conversation);
  const page = pageOf(state);
  const underlying = page ?? conversation;
  const previous = state.visit;
  const backgroundId = previous.route.kind === 'settings' ? previous.route.background?.id : previous.id;
  const route: WorkbenchRoute = state.settingsOpen ? {
    kind: 'settings',
    section: state.settingsSection,
    detail: state.settingsDetail,
    mobileDetail: state.settingsMobileDetail,
    ...(backgroundId ? { background: { id: backgroundId, route: underlying } } : {}),
  } : underlying;
  return { route, conversation, projectId: state.projectId };
}

function addressOf(route: WorkbenchRoute, stats: StatsUiState): PageAddress {
  switch (route.kind) {
    case 'home': return { stats };
    case 'project': return { projectId: route.projectId, stats };
    case 'member': return { memberId: route.memberId, stats };
    case 'session': return { sessionId: route.sessionId, markId: route.markId, stats };
    case 'view': return { page: 'view', mainViewId: route.viewId, stats };
    case 'attempts': return { page: 'attempts', attemptsGroupId: route.groupId, stats };
    case 'tasks': return { page: 'tasks', taskId: route.taskId, stats };
    case 'collaborations': return { page: 'collaborations', collaborationProjectId: route.projectId, collaborationRunId: route.runId, collaborationDefId: route.definitionId, stats };
    case 'plugins': return { page: 'plugins', pluginId: route.pluginId, pluginSubpage: route.subpage, stats };
    case 'settings': return { page: 'settings', settingsSection: route.section, settingsDetail: route.detail, stats };
    case 'design': return { page: 'design', designPlatform: route.platform, designChapter: route.chapter, stats };
    case 'stats': return { page: 'stats', stats: route.filters };
    default: return { page: route.kind, stats };
  }
}

function locationFromHistory(entry: PageHistoryEntry | undefined, scope: string): WorkbenchLocation | undefined {
  const payload = entry?.payload;
  if (!isRecord(payload) || payload.scope !== scope || !isRecord(payload.route) || !isRecord(payload.conversation)) return undefined;
  return payload as unknown as WorkbenchLocation;
}

function locationFromAddress(address: PageAddress, state: NavState, resumeSelection = false): WorkbenchLocation {
  const selected = conversationOf(state);
  const conversation: ConversationRoute = address.sessionId
    ? { kind: 'session', sessionId: address.sessionId, markId: address.markId }
    : address.memberId ? { kind: 'member', memberId: address.memberId }
      : address.projectId ? { kind: 'project', projectId: address.projectId }
        : address.page || resumeSelection ? selected : { kind: 'home' };
  const projectId = address.projectId ?? (
    address.memberId || (address.sessionId && address.sessionId !== state.sessionId) ? '' : state.projectId
  );
  let route: WorkbenchRoute = conversation;
  switch (address.page) {
    case 'inbox':
    case 'automations':
    case 'marks':
    case 'mail':
    case 'code':
    case 'extensions':
      route = { kind: address.page };
      break;
    case 'collaborations':
      route = { kind: 'collaborations', projectId: address.collaborationProjectId, runId: address.collaborationRunId, definitionId: address.collaborationDefId };
      break;
    case 'tasks': route = { kind: 'tasks', taskId: address.taskId }; break;
    case 'attempts': if (address.attemptsGroupId) route = { kind: 'attempts', groupId: address.attemptsGroupId }; break;
    case 'council': route = { kind: 'council', discussionId: state.councilDiscussionId }; break;
    case 'stats': route = { kind: 'stats', filters: address.stats }; break;
    case 'view': if (address.mainViewId) route = { kind: 'view', viewId: address.mainViewId }; break;
    case 'design': route = { kind: 'design', platform: address.designPlatform ?? 'web', chapter: address.designChapter ?? '' }; break;
    case 'plugins':
      route = { kind: 'plugins', pluginId: address.pluginId ?? '', viewId: '', subpage: address.pluginSubpage, ...(address.pluginSubpage?.kind === 'page' ? { tab: 'page' } : {}) };
      break;
    case 'settings': {
      if (address.settingsSection === 'design') {
        route = { kind: 'design', platform: 'web', chapter: '' };
        break;
      }
      const section = resolveSettingsSection(address.settingsSection);
      route = { kind: 'settings', section: section ?? state.settingsSection, mobileDetail: Boolean(section), detail: address.settingsDetail };
      break;
    }
  }
  return { route, conversation, projectId: conversation.kind === 'home' ? '' : projectId };
}

export interface NavigationOptions {
  history?: 'push' | 'replace';
  /** False when a push opens a brand-new conversation rather than drilling in from a source. */
  recordReturn?: boolean;
  keepUnderlying?: boolean;
  state?: Partial<VisitState>;
  transition?: (commit: () => void) => Promise<void>;
}

type CommitOptions = NavigationOptions & { inheritVisit?: boolean };

/**
 * What is selected and which page is showing, and the gate every change of destination goes through.
 * The page opens where the URL points, resolved against [cachedLists] (the local copy) when there is
 * one, so a reload paints the linked conversation before anything is fetched.
 */
export function createNavStore(cachedLists?: SelectionLists) {
  const address = readPageAddress(window.location);
  const storedSettingsSection = resolveSettingsSection(readStored(STORAGE_KEYS.settingsSection));
  const link = deepLink(address);
  const stored = { projectId: readStored(STORAGE_KEYS.project), sessionId: readStored(STORAGE_KEYS.session) };
  const { scope, visits } = readNavigationVisits();
  const resetAtOpen = visitsReset;
  const currentEntry = window.history ? currentPageEntry() : undefined;
  let selectionLists = () => cachedLists;
  const initial: NavState = {
    ...NO_PAGE,
    ...stored,
    memberId: '',
    visit: { id: currentEntry?.id ?? newId(), route: { kind: 'home' }, state: {} },
    taskProjectId: (() => {
      try { const value: unknown = JSON.parse(readStored(STORAGE_KEYS.taskProject)); return value === null || typeof value === 'string' ? value : undefined; }
      catch { return undefined; }
    })(),
    projectVisits: readProjectVisits(),
    memberSessions: readMemberSessions(),
    councilDiscussionId: readStored(STORAGE_KEYS.councilDiscussion) || null,
    councilAsideOpen: readStored(STORAGE_KEYS.councilAside) !== 'closed',
    councilExpandedSpeeches: new Set(),
    extensionsMounted: false,
    designPlatform: 'web',
    designChapter: '',
    settingsSection: storedSettingsSection ?? DEFAULT_SETTINGS_SECTION,
    settingsMobileDetail: false,
    settingsVisit: 0,
    pluginId: '',
    pluginViewId: '',
    statsState: address.stats,
  };

  function projectLocation(location: WorkbenchLocation, current: NavState, id: string): NavState {
    const { route, conversation } = location;
    const lists = selectionLists();
    const session = conversation.kind === 'session' ? lists?.sessions.find((item) => item.id === conversation.sessionId) : undefined;
    const member = conversation.kind === 'member' ? lists?.teamMembers?.find((item) => item.id === conversation.memberId) : undefined;
    const projectId = member?.projectId ?? (conversation.kind === 'project' ? conversation.projectId : location.projectId);
    const state = visits.get(id) ?? {};
    return {
      ...current,
      ...NO_PAGE,
      ...routeFlags(route),
      ...(session ? selectionOfSession(session, lists) : {
        projectId,
        sessionId: conversation.kind === 'session' ? conversation.sessionId : '',
        memberId: conversation.kind === 'member' ? conversation.memberId : '',
      }),
      visit: { id, route, state, ...(location.returnTo ? { returnTo: location.returnTo } : {}) },
      focusMessage: state.transcript ? undefined : state.focusMessage,
      sessionView: state.sessionView,
      settingsVisit: route.kind === 'settings' ? current.settingsVisit + 1 : current.settingsVisit,
      ...(route.kind === 'plugins' ? { pluginOpenRevision: (current.pluginOpenRevision ?? 0) + 1 } : {}),
    };
  }

  const restored = locationFromHistory(currentEntry, scope);
  let location = restored ?? locationFromAddress(address, initial, true);
  const opened = projectLocation(location, initial, initial.visit.id);
  const store = createStore<NavState>(opened);
  /**
   * The link is judged once, by the first bootstrap that gets the lists (an offline start keeps it
   * until then), and only if the reader is still where the page opened: a later reload, or one after
   * the reader moved on, must not yank them back to it.
   */
  const savedFocus = restored && (opened.visit.state.transcript || opened.visit.state.focusMessage);
  let startingLink: StartingLink | undefined = link && !savedFocus ? { link, stored } : undefined;
  let startingVisitId = opened.visit.id;
  let beforeLeave: BeforeLeave | undefined;
  let beforePluginLeave: BeforeLeave | undefined;
  let beforeCollaborationLeave: BeforeLeave | undefined;
  let beforeSettingsLeave: BeforeLeave | undefined;
  let pending = false;
  let navigationRevision = 0;
  let navigationController: AbortController | undefined;
  let explicitSelection = Boolean(link || address.memberId || restored);
  let councilReadingPosition: CouncilReadingPosition | undefined;
  let attached = false;
  let staged: NavState | undefined;
  const readers = new Set<() => Partial<VisitState> | undefined>();

  const get = () => staged ?? store.get();
  function beginNavigationIntent() {
    navigationController?.abort();
    navigationController = undefined;
    return ++navigationRevision;
  }

  function retainVisit(id: string, state: VisitState) {
    visits.delete(id);
    if (Object.keys(state).length) visits.set(id, state);
    while (visits.size > WEB_NAVIGATION_BUDGET.maxVisitSnapshots) {
      const first = visits.keys().next().value;
      if (first !== undefined) visits.delete(first);
    }
  }

  function readCurrentVisit() {
    const { visit, sessionView, focusMessage } = store.get();
    const state = { ...visit.state };
    if (sessionView) state.sessionView = sessionView;
    else delete state.sessionView;
    if (focusMessage) {
      const { quote: _quote, ...focus } = focusMessage.focus;
      state.focusMessage = { sessionId: focusMessage.sessionId, focus };
    } else delete state.focusMessage;
    for (const read of readers) Object.assign(state, read());
    return state;
  }

  function captureCurrent(state = readCurrentVisit()) {
    retainVisit(store.get().visit.id, state);
    saveVisitCache();
    return state;
  }

  function saveVisitCache() {
    if (resetAtOpen !== visitsReset) return;
    try { sessionStorage.setItem(VISITS_KEY, JSON.stringify({ scope, visits: Object.fromEntries(visits) })); }
    catch { /* Keep the in-memory copy. */ }
  }

  function writeLocation(next: WorkbenchLocation, state: NavState, mode: 'push' | 'replace', preserveEntry: boolean): string | undefined {
    if (!attached) return undefined;
    return commitPageUrl(mode, pageAddressUrl(addressOf(next.route, state.statsState)), { ...next, scope }, { preserveEntry }).id;
  }

  function publish(next: NavState, options: CommitOptions = {}, sourceVisit?: VisitState) {
    const current = store.get();
    const target = locationOf(next, location);
    const routeChanged = JSON.stringify(location.route) !== JSON.stringify(target.route);
    const selectionChanged = JSON.stringify(location.conversation) !== JSON.stringify(target.conversation);
    const locationChanged = routeChanged || selectionChanged || location.projectId !== target.projectId;
    const focusedJump = options.history === 'push' && Boolean((next.focusMessage && current.focusMessage !== next.focusMessage) || current.visit.state.search);
    if ((locationChanged || focusedJump) && attached && isPageHistoryRestoring()) return;
    const sameStatsPage = location.route.kind === 'stats' && target.route.kind === 'stats';
    const newVisit = (routeChanged && !sameStatsPage) || focusedJump;
    const source = newVisit ? captureCurrent(sourceVisit) : current.visit.state;
    const returnTo: NavigationReturnTarget | undefined = newVisit
      ? (options.history === 'push' && options.recordReturn !== false
        ? { route: location.route, ...(source.search ? { fromSearch: true } : {}) }
        : undefined)
      : location.returnTo;
    const resolvedTarget: WorkbenchLocation = returnTo ? { ...target, returnTo } : target;
    const id = locationChanged || focusedJump
      ? writeLocation(resolvedTarget, next, newVisit ? options.history ?? 'replace' : 'replace', !newVisit)
        ?? (newVisit ? newId() : current.visit.id)
      : current.visit.id;
    if (locationChanged || focusedJump || next.pluginOpenRevision !== current.pluginOpenRevision || next.councilDiscussionId !== current.councilDiscussionId) beginNavigationIntent();
    if (options.history && selectionChanged) explicitSelection = true;
    if (newVisit && (options.inheritVisit || options.state)) retainVisit(id, { ...(options.inheritVisit ? source : {}), ...options.state });
    const visit: NavigationVisit = routeChanged || newVisit
      ? { id, route: resolvedTarget.route, state: newVisit ? visits.get(id) ?? {} : current.visit.state, ...(returnTo ? { returnTo } : {}) }
      : current.visit;
    location = resolvedTarget;
    store.set({ ...next, ...NO_PAGE, ...routeFlags(resolvedTarget.route), visit });
  }

  function set(update: NavUpdate) {
    const current = get();
    const patch = typeof update === 'function' ? update(current) : update;
    const next = { ...current, ...patch };
    if ('sessionId' in patch || 'projectId' in patch || 'memberId' in patch) {
      const lists = selectionLists();
      const session = next.sessionId ? lists?.sessions.find((item) => item.id === next.sessionId) : undefined;
      if (session) Object.assign(next, selectionOfSession(session, lists));
      else if (serverOfObject(next.sessionId) || serverOfObject(next.projectId)) next.memberId = '';
      else if (next.sessionId !== current.sessionId && patch.memberId === undefined) next.memberId = '';
      else if (next.projectId !== current.projectId && patch.memberId === undefined && !next.sessionId) next.memberId = '';
    }
    if (staged) staged = next;
    else publish(next);
  }

  function guards(keepUnderlying?: boolean): BeforeLeave[] {
    const current = store.get();
    const active = current.settingsOpen && beforeSettingsLeave ? [beforeSettingsLeave] : [];
    if (!keepUnderlying) {
      if (current.collaborationsOpen && beforeCollaborationLeave) active.push(beforeCollaborationLeave);
      if (current.pluginsOpen && beforePluginLeave) active.push(beforePluginLeave);
      if (current.extensionsOpen && beforeLeave) active.push(beforeLeave);
    }
    return active.filter((guard) => guard.shouldBlock());
  }

  async function confirm(active: BeforeLeave[]): Promise<boolean> {
    try {
      for (const guard of active) if (!(await guard.confirm())) return false;
      return true;
    } catch (error) {
      toast.error(errorMessage(error, i18n._(msg`无法离开当前页面`)));
      return false;
    }
  }

  function traversalGuards(entry: PageHistoryEntry): BeforeLeave[] {
    const current = store.get().visit.route;
    const target = locationFromHistory(entry, scope)?.route;
    const backgroundId = current.kind === 'settings' ? current.background?.id : undefined;
    const keepBackground = Boolean(backgroundId && (backgroundId === entry.id || (target?.kind === 'settings' && backgroundId === target.background?.id)));
    return guards(keepBackground);
  }

  function reconcileSelection() {
    const { conversation } = location;
    const lists = selectionLists();
    const current = store.get();
    if (conversation.kind === 'session') {
      const session = lists?.sessions.find((item) => item.id === conversation.sessionId);
      if (!session) return;
      const selection = selectionOfSession(session, lists);
      location = { ...location, projectId: selection.projectId };
      store.set(selection);
    } else if (conversation.kind === 'member') {
      const projectId = lists?.teamMembers?.find((item) => item.id === conversation.memberId)?.projectId;
      if (projectId && projectId !== current.projectId) {
        location = { ...location, projectId };
        store.set({ projectId });
      }
    }
  }

  const actions = {
    beginNavigationIntent,
    getNavigationRevision: () => navigationRevision,
    navigationSignal: () => (navigationController ??= new AbortController()).signal,
    hasExplicitLocation: () => explicitSelection,
    resolveSelection: (session: Session) => selectionOfSession(session, selectionLists()),
    setSelectionSource(read: () => SelectionLists) {
      selectionLists = read;
      reconcileSelection();
    },
    reconcileSelection,
    getVisit: () => get().visit,
    readVisitState: (id: string) => visits.get(id),
    updateVisit(patch: Partial<VisitState>) {
      const { visit } = store.get();
      if (Object.entries(patch).every(([key, value]) => Object.is(visit.state[key as keyof VisitState], value))) return;
      const state = { ...visit.state, ...patch };
      retainVisit(visit.id, state);
      store.set({ visit: { ...visit, state } });
    },
    captureVisit(read: () => Partial<VisitState> | undefined) {
      readers.add(read);
      return () => { readers.delete(read); };
    },
    attachHistory() {
      attached = true;
      saveVisitCache();
      const dispose = installHistory({
        onBeforeTraverse() {
          beginNavigationIntent();
          captureCurrent();
        },
        blockTraverse: (entry) => traversalGuards(entry).length > 0,
        confirmTraverse: (entry) => confirm(traversalGuards(entry)),
        onTraverse(entry, url) {
          const target = locationFromHistory(entry, scope) ?? locationFromAddress(readPageAddress(new URL(url, window.location.href)), store.get());
          location = target;
          explicitSelection = true;
          store.set(projectLocation(target, store.get(), entry.id));
        },
      });
      const current = store.get();
      const id = writeLocation(location, current, 'replace', true);
      if (id && id !== current.visit.id) {
        if (startingVisitId === current.visit.id) startingVisitId = id;
        store.set({ visit: { ...current.visit, id } });
      }
      const save = () => captureCurrent();
      window.addEventListener('pagehide', save);
      return () => {
        attached = false;
        beginNavigationIntent();
        dispose();
        window.removeEventListener('pagehide', save);
      };
    },
    back(fallback?: () => void): boolean {
      beginNavigationIntent();
      if (attached && backToPreviousPage()) return true;
      if (fallback) void actions.navigate(fallback, { keepUnderlying: store.get().settingsOpen, inheritVisit: true });
      return false;
    },
    selectCouncilDiscussion(id: string | null) {
      if (store.get().councilDiscussionId === id) return;
      councilReadingPosition = undefined;
      writeStored(STORAGE_KEYS.councilDiscussion, id ?? undefined);
      set({ councilDiscussionId: id, councilExpandedSpeeches: new Set() });
    },
    setCouncilAsideOpen(open: boolean) {
      writeStored(STORAGE_KEYS.councilAside, open ? undefined : 'closed');
      set({ councilAsideOpen: open });
    },
    setCouncilSpeechExpanded(discussionId: string, speechId: string, expanded: boolean) {
      const { councilDiscussionId, councilExpandedSpeeches } = get();
      if (councilDiscussionId !== discussionId || councilExpandedSpeeches.has(speechId) === expanded) return;
      const next = new Set(councilExpandedSpeeches);
      if (expanded) next.add(speechId);
      else next.delete(speechId);
      set({ councilExpandedSpeeches: next });
    },
    /** Reading geometry only belongs to this workbench and the selected discussion. */
    getCouncilReadingPosition: () => councilReadingPosition,
    rememberCouncilReadingPosition(id: string, position: CouncilReadingPosition) {
      if (store.get().councilDiscussionId === id) councilReadingPosition = position;
    },
    rememberTaskProject(projectId: string | null) {
      writeStored(STORAGE_KEYS.taskProject, JSON.stringify(projectId));
      set({ taskProjectId: projectId });
    },
    rememberProjectVisit(projectId: string) {
      const projectVisits = Object.fromEntries(Object.entries({ ...get().projectVisits, [projectId]: Date.now() }).sort((a, b) => b[1] - a[1]).slice(0, 100));
      set({ projectVisits });
      writeStored(STORAGE_KEYS.projectVisits, JSON.stringify(projectVisits));
    },
    rememberMemberSession(memberId: string, sessionId: string, serverId?: string) {
      if (!memberId || !sessionId || serverOfObject(sessionId) !== serverId) return;
      const key = serverId ? `${serverId}:${memberId}` : memberId;
      const current = get().memberSessions;
      if (current[key] === sessionId) return;
      const entries = Object.entries(current).filter(([id]) => id !== key);
      entries.push([key, sessionId]);
      const memberSessions = Object.fromEntries(entries.slice(-WEB_NAVIGATION_BUDGET.maxVisitSnapshots));
      set({ memberSessions });
      writeStored(STORAGE_KEYS.memberSessions, JSON.stringify(memberSessions));
    },
    forgetMemberSession(memberId: string) {
      const current = get().memberSessions;
      if (!(memberId in current)) return;
      const entries = Object.entries(current).filter(([id]) => id !== memberId);
      const memberSessions = Object.fromEntries(entries);
      set({ memberSessions });
      writeStored(STORAGE_KEYS.memberSessions, entries.length ? JSON.stringify(memberSessions) : undefined);
    },
    forgetMemberSessionsBySessionIds(sessionIds: Iterable<string>) {
      const gone = new Set(sessionIds);
      if (!gone.size) return;
      const current = get().memberSessions;
      const entries = Object.entries(current).filter(([, sessionId]) => !gone.has(sessionId));
      if (entries.length === Object.keys(current).length) return;
      const memberSessions = Object.fromEntries(entries);
      set({ memberSessions });
      writeStored(STORAGE_KEYS.memberSessions, entries.length ? JSON.stringify(memberSessions) : undefined);
    },
    /** Hands the link over once, or nothing when the reader has left where the page opened at it. */
    takeStartingLink(): StartingLink | undefined {
      const start = startingLink;
      startingLink = undefined;
      return store.get().visit.id === startingVisitId ? start : undefined;
    },
    registerPluginBeforeLeave(confirm: (() => Promise<boolean>) | undefined, shouldBlock = () => true) {
      beforePluginLeave = confirm ? { confirm, shouldBlock } : undefined;
    },
    registerCollaborationBeforeLeave(confirm: (() => Promise<boolean>) | undefined, shouldBlock = () => true) {
      const guard = confirm ? { confirm, shouldBlock } : undefined;
      beforeCollaborationLeave = guard;
      return () => { if (beforeCollaborationLeave === guard) beforeCollaborationLeave = undefined; };
    },
    registerSettingsBeforeLeave(confirm: (() => Promise<boolean>) | undefined, shouldBlock = () => true) {
      const guard = confirm ? { confirm, shouldBlock } : undefined;
      beforeSettingsLeave = guard;
      return () => { if (beforeSettingsLeave === guard) beforeSettingsLeave = undefined; };
    },
    registerBeforeLeave(confirm: (() => Promise<boolean>) | undefined, shouldBlock = () => true) {
      beforeLeave = confirm ? { confirm, shouldBlock } : undefined;
    },
    /**
     * Every destination that changes the active editor context goes through this one gate. It asks
     * the open editor whether it may be left, so notification and long-lived async callbacks are
     * covered too. Pass `keepUnderlying: true` when opening settings on top of plugins/extensions.
     */
    async navigate(change: () => void, options: CommitOptions = {}): Promise<boolean> {
      if (pending || (attached && isPageHistoryRestoring())) return false;
      const revision = beginNavigationIntent();
      pending = true;
      try {
        const active = guards(options.keepUnderlying);
        if (active.length && !(await confirm(active))) return false;
        let moved = false;
        const commit = () => {
          if (revision !== navigationRevision || (attached && isPageHistoryRestoring())) return;
          const current = store.get();
          const sourceVisit = readCurrentVisit();
          staged = options.keepUnderlying ? current : { ...current, extensionsOpen: false };
          try {
            change();
            const next = staged;
            staged = undefined;
            publish(next, { history: 'replace', ...options }, sourceVisit);
            moved = true;
          } finally { staged = undefined; }
        };
        if (options.transition) await options.transition(commit);
        else commit();
        return moved;
      } catch (error) { toast.error(errorMessage(error, i18n._(msg`无法离开当前页面`))); return false; }
      finally { pending = false; }
    },
    /** The page header and browser-back handler already checked the guard. */
    closeExtensions() { set({ extensionsOpen: false }); },
    /** Opens settings over whatever is currently shown, keeping the underlying page or session intact. */
    openSettings(section?: SettingsSection, settingsDetail?: SettingsDetail) {
      const resolved = resolveSettingsSection(section);
      const current = get();
      const target = resolved ?? resolveSettingsSection(current.settingsSection) ?? DEFAULT_SETTINGS_SECTION;
      if (resolved) writeStored(STORAGE_KEYS.settingsSection, resolved);
      set({
        settingsOpen: true,
        settingsSection: target,
        settingsMobileDetail: Boolean(resolved),
        settingsDetail,
        settingsVisit: current.settingsOpen ? current.settingsVisit : current.settingsVisit + 1,
      });
    },
    setSettingsSection(section: SettingsSection, options?: { mobileDetail?: boolean; bumpVisit?: boolean }) {
      const current = get();
      if (resolveSettingsSection(section)) writeStored(STORAGE_KEYS.settingsSection, section);
      set({
        settingsSection: section,
        ...(current.settingsSection !== section || options?.mobileDetail === false ? { settingsDetail: undefined } : {}),
        ...(options?.mobileDetail !== undefined ? { settingsMobileDetail: options.mobileDetail } : {}),
        ...(options?.bumpVisit ? { settingsVisit: current.settingsVisit + 1 } : {}),
      });
    },
    /** Closes settings without disturbing the page or conversation underneath. */
    closeSettings() { set({ settingsOpen: false }); },
    setSettingsDetail(settingsDetail?: SettingsDetail) { set({ settingsDetail }); },
    openPage(page: NavPage) {
      set({
        ...NO_PAGE,
        ...(page === 'extensions' ? { extensionsMounted: true, extensionsOpen: true } : { [`${page}Open`]: true }),
        ...(page === 'plugins' ? { pluginId: '', pluginViewId: '' } : {}),
      });
    },
    openTaskDetail(taskId?: string) { set({ ...NO_PAGE, tasksOpen: true, taskId }); },
    openMainView(viewId: string) {
      set({ ...NO_PAGE, mainViewId: viewId });
    },
    openPlugins(pluginId = '', pluginViewId = '', pluginDetailTab: PluginDetailTab = pluginViewId ? 'page' : 'overview') {
      set({ ...NO_PAGE, pluginsOpen: true, pluginId, pluginViewId, pluginDetailTab, pluginOpenRevision: (get().pluginOpenRevision ?? 0) + 1 });
    },
    setPluginSubpage(pluginSubpage?: PluginSubpage) { set({ pluginSubpage }); },
    openAttemptsGroup(groupId: string) {
      set({ ...NO_PAGE, attemptsGroupId: groupId });
    },
  };
  return { ...store, get, set, ...actions, initialMemberDialog: address.memberDialog };
}

export type NavStore = ReturnType<typeof createNavStore>;
