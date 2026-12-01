import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { MODEL_CHAT_DEFAULT_CONFIG, SETTING_DEFAULTS, WORKSPACE_PANE_BUDGET, type AgentMember, type AttemptGroup, type ModelChatConfig, type ModelChatConfigPatch, type ModelChatPinnedDoc, type NativeBackendId, type RiffetNotice, type Session, type StatsRunRow, type Task, type WorkItem } from '@contracts';
import { focusTask } from '@/lib/tasks';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import { ResizeHandle } from '@/components/ui/resize-handle';
import { EmptyState, UnderlineTabs } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { IconArchive, IconSquareKanban, IconBookmark, IconBot, IconBrain, IconCalendarClock, IconChartColumn, IconColumns2, IconFolder, IconGitCompare, IconMessagesSquare, IconPuzzle, IconMessageCirclePlus, IconMoon, IconPanelLeft, IconPencilLine, IconRows2, IconSettings, IconSquare, IconTerminal, IconWrench } from '@/components/icons';
import { MOBILE_LAYOUT_QUERY, useMediaQuery, useMobileViewport } from '@/lib/use-media-query';
import { BrandMark, LiveBrandMark } from '@/components/BrandMark';
import { RunnerGame } from '@/components/runner/RunnerGame';
import { runnerFits } from '@/components/runner/RunnerDock';
import { openRunner } from '@/components/runner/store';
import { api, type PromptContextReference } from '@/lib/api';
import { plainMarkdownText } from '@/lib/markdown-preview';
import { toast } from '@/lib/toast';
import { cn, errorMessage, writeStored } from '@/lib/utils';
import { isShellTerminal, sessionBackend } from '@/lib/backends';
import { parseSelection } from '@/lib/models';
import { sessionActivityAt } from '@/lib/session-order';
import { setThemeMode } from '@/lib/theme';
import { setDisplaySettings, useDisplaySettings, type SettingsPresentation } from '@/lib/display-settings';
import { useDocumentTitle } from '@/lib/document-title';
import type { PaletteAction } from './CommandPalette';
import { sendSessionCommand } from '@/lib/session-commands';
import type { HeaderSlots } from './Header';
import { NoProjects, NewSessionHome } from './ProjectHome';
import { Sidebar, type SessionAction } from './Sidebar';
import { councilAttention } from './state/councilStore';
import { readDraft, writeDraft } from './session/composerDraft';
import { joinQuotes, splitQuotes } from './session/quotes';
import { useSidebarSessions } from './useSidebarSessions';
import { MobileSidebar } from './MobileSidebar';
import { NativeSession } from './terminal/NativeSession';
import { ModelChatSession } from './model-chat/ModelChatSession';
import { ModelChatInspector } from './model-chat/ModelChatInspector';
import type { InspectorTab } from './model-chat/ModelChatTranscript';
import { estimateTextTokens, inferModelProtocol } from './model-chat/tree';
import { AttemptGroupPage } from './session/Attempts';
import { SessionFrame } from './session/sessionFrame';
import { SidebarPeekTrigger, useSidebarPeek } from './use-sidebar-peek';
import { useWorkbenchBootstrap } from './use-workbench-bootstrap';
import { useGlobalShortcuts } from './use-global-shortcuts';
import { useSecurityAlerts } from './use-security-alerts';
import { usePluginCommands } from './usePluginCommands';
import { clearContext, useSessionActions } from './use-session-actions';
import { useProjectActions } from './use-project-actions';
import { useTerminalActions } from './use-terminal-actions';
import { useHomeServerOptions } from './useServerLabel';
import { settingsSections, type SettingsSection } from './settings/settingsSections';
import { SettingsSidebar } from './settings/SettingsSidebar';
import { runSettingsTransition } from '@/lib/view-transition';
import { createWorkbenchStores, StoresProvider, useCatalog, useLists, useNav, useSettings, useStores, useApprovals, useCouncil, useUi, useWorkItems, WorkbenchEffects } from './state/stores';
import { countWorkItemInbox } from './work-items/model';
import { NO_PAGE, STORAGE_KEYS, type NavPage } from './state/navStore';
import { paintPaneWidth, panelDockMinWidth, SIDEBAR_DEFAULT, SIDEBAR_MIN, sidebarMaxWidth } from './state/uiStore';
import { togglePanelTab, WorkbenchHeader } from './WorkbenchHeader';
import { useSessionViews, setViewVisible } from './session/viewPrefs';
import { shownView, useSidebarViews } from './panels/useSidebarViews';
import { DockHost, loadingPanel, PanelHost, type CustomPanelChrome } from './WorkbenchPanels';
import { PageScaffold } from './PageScaffold';
import { PluginView } from '@/plugins/PluginView';
import { viewIcon } from '@/plugins/viewIcons';
import { useViewCatalog } from '@/plugins/registry';
import { mainViewsIn } from '@/plugins/catalog';
import { serverOfObject } from '@/lib/server-routing';
import { TabChromeContext } from './tabs/chrome';
import { TabBar } from './tabs/TabBar';
import { useTabs } from './tabs/useTabs';
import { FileDiffDialog } from './panels/FileDiffDialog';
import { SplitDirectionContext } from './workspace/OpenFileBesideButton';
import { WorkspaceCanvas } from './workspace/WorkspaceCanvas';
import { useWorkspace } from './workspace/useWorkspace';
import { activeSessionIdOf, resolveSplitOrientation, type OpenFileOptions } from './workspace/workspaceStore';
import type { ResolvedSplitOrientation, WorkspacePane } from './workspace/types';
import { useDraftsGuard } from './panels/fileDrafts';
import { AppearanceBackdrop } from '@/components/appearance-backdrop';
import { WorkbenchOverlays } from './WorkbenchOverlays';
import { Onboarding } from './onboarding/Onboarding';
import { useFirstRun } from './onboarding/useFirstRun';
import { isAssistantProject, isQuickChatProject, mainSessionIdOf, regularProjects, resolveMemberLandingSession, sessionsOfMember, sortProjectsByRecentUse } from '@/lib/project-family';
import { assistantChoice, DEFAULT_AGENT_MEMBER_ID, isStandingMemberBackend, memberChoice, withAssistantDefaults } from './work-items/assistant';
import { CreateMemberDialog } from './team/CreateMemberDialog';
import { MemberConfigDialog } from './team/MemberConfigDialog';
import { InboxAlertDock, type InboxAlertItem } from './work-items/InboxAlertDock';
import { MemberSessionSheet, MemberSessionSidebar } from './team/MemberSessionSidebar';
import { confirmDialog } from '@/lib/dialogs';
const StatsPage = lazy(() => import('./stats/StatsPage').then((module) => ({ default: module.StatsPage })));
const InboxPage = lazy(() => import('./work-items/InboxPage').then((module) => ({ default: module.InboxPage })));
const WorkItemsPage = lazy(() => import('./work-items/WorkItemsPage').then((module) => ({ default: module.WorkItemsPage })));
const AutomationsPage = lazy(() => import('./automations/AutomationsPage').then((module) => ({ default: module.AutomationsPage })));
const CouncilPage = lazy(() => import('./council/CouncilPage').then((module) => ({ default: module.CouncilPage })));
const ExtensionsPage = lazy(() => import('./extensions/ExtensionsPage').then((module) => ({ default: module.ExtensionsPage })));
const PluginsPage = lazy(() => import('./plugins/PluginsPage').then((module) => ({ default: module.PluginsPage })));
const MarksPage = lazy(() => import('./marks/MarksPage').then((module) => ({ default: module.MarksPage })));
const DesignPage = lazy(() => import('./design/DesignPage').then((module) => ({ default: module.DesignPage })));
const SettingsPage = lazy(() => import('./settings/SettingsPage').then((module) => ({ default: module.SettingsPage })));
const SettingsDialog = lazy(() => import('./settings/SettingsPage').then((module) => ({ default: module.SettingsDialog })));

const pushError = (message: string) => toast.error(message);

function resolveNoticeMember(notice: RiffetNotice, sessions: readonly Session[], members: readonly AgentMember[]): AgentMember | undefined {
  const active = members.filter((item) => !item.archivedAt);
  const source = notice.sessionId ? sessions.find((item) => item.id === notice.sessionId) : undefined;
  if (source?.agentMemberId) {
    const byId = active.find((item) => item.id === source.agentMemberId);
    if (byId) return byId;
  }
  if (source) {
    const byProject = active.find((item) => item.scope.kind !== 'project' && item.projectId === source.projectId);
    if (byProject) return byProject;
  }
  if (notice.senderName) {
    const byName = active.find((item) => item.name === notice.senderName);
    if (byName) return byName;
  }
  return undefined;
}

/**
 * The workbench's state lives in external stores (`./state`), created once per mount. This
 * component wires them to the server and to the pages; panels, dock and dialogs read their own
 * slices, so toggling one does not re-render the page.
 */
/** The new-conversation page's two targets: a task in a project, a quick chat. */
type HomeTab = 'task' | 'chat';

export function Workbench({ onLogout }: { onLogout?: () => void }) {
  const [stores] = useState(createWorkbenchStores);
  return <StoresProvider stores={stores}><WorkbenchShell onLogout={onLogout} /><WorkbenchEffects /></StoresProvider>;
}

function WorkbenchShell({ onLogout }: { onLogout?: (() => void) | undefined }) {
  const { t } = useLingui();
  const { lists, nav, ui, tabs, workspace, catalog, settings: settingsStore, handlers, workItems, approvals: approvalsStore } = useStores();
  const loaded = useLists((state) => state.loaded);
  const projectlessTasks = useLists((state) => state.projectlessTasks);
  const sessionReferences = useLists(state => state.sessionReferences);
  const taskProjectId = useNav((state) => state.taskProjectId);
  const projects = useLists((state) => state.projects);
  const sessions = useLists((state) => state.sessions);
  const terminals = useLists((state) => state.terminals);
  const teamMembers = useLists((state) => state.teamMembers);
  const listsState = useLists((state) => state.status);
  const listsSavedAt = useLists((state) => state.savedAt);
  const bootError = useLists((state) => state.bootError);
  const linkedStatus = useLists(state => state.linkedStatus);
  const bootUnreachable = useLists((state) => state.bootUnreachable);
  const firstRun = useFirstRun({ fresh: loaded && listsState === 'fresh', hasSessions: sessions.length > 0 });
  // Whole, because the new-conversation composer takes the settings object; it changes only on save.
  const settings = useSettings((value) => value);
  const selectedProjectId = useNav((state) => state.projectId);
  const selectedMemberId = useNav((state) => state.memberId);
  const routeKind = useNav(state => state.visit.route.kind);
  const projectVisits = useNav((state) => state.projectVisits);
  const selectedSessionId = useNav((state) => state.sessionId);
  const pluginsOpen = useNav((state) => state.pluginsOpen);
  const pluginId = useNav((state) => state.pluginId);
  const pluginViewId = useNav((state) => state.pluginViewId);
  const pluginDetailTab = useNav((state) => state.pluginDetailTab);
  const statsOpen = useNav((state) => state.statsOpen);
  const inboxOpen = useNav((state) => state.inboxOpen);
  const tasksOpen = useNav((state) => state.tasksOpen);
  const automationsOpen = useNav((state) => state.automationsOpen);
  const councilOpen = useNav((state) => state.councilOpen);
  const councilState = useCouncil((state) => councilAttention(state.items));
  const workItemSummaries = useWorkItems((state) => state.summaries);
  const workItemsSupported = useWorkItems((state) => state.supported);
  const extensionsOpen = useNav((state) => state.extensionsOpen);
  const extensionsMounted = useNav((state) => state.extensionsMounted);
  const marksOpen = useNav((state) => state.marksOpen);
  const designOpen = useNav((state) => state.designOpen);
  const settingsOpen = useNav((state) => state.settingsOpen);
  const settingsSection = useNav((state) => state.settingsSection);
  const mainViewId = useNav((state) => state.mainViewId);
  const attemptsGroupId = useNav((state) => state.attemptsGroupId);
  const sessionView = useNav((state) => state.sessionView);
  const statsState = useNav((state) => state.statsState);
  const focusMessage = useNav((state) => state.focusMessage);
  const sidebarCollapsed = useUi((state) => state.sidebarCollapsed);
  const mobileSidebar = useUi((state) => state.mobileSidebar);
  const memberSessionsPref = useUi((state) => state.memberSessionsOpen);
  const mobileMemberSessions = useUi((state) => state.mobileMemberSessions);
  const owner = useLists((state) => state.owner);
  const panelFullscreen = useUi((state) => state.panelFullscreen);
  const references = useUi((state) => state.references);
  const referencesBySession = useUi((state) => state.referencesBySession);
  const workspacePanes = useWorkspace((state) => state.panes);
  const [outputDiff, setOutputDiff] = useState<OpenFileOptions>();
  const [splitDirection, setSplitDirection] = useState<ResolvedSplitOrientation>();
  const activeSessionPaneId = useWorkspace((state) => state.activeSessionPaneId);
  const activeWorkspaceSessionId = useWorkspace(activeSessionIdOf);
  // Keep page-level unsaved-file reload guard active even when a dirty file tab is not mounted.
  useDraftsGuard();
  const paneHeaderRenderers = useRef(new Map<string, (slots: HeaderSlots) => ReactNode>());
  const extensionsFocus = useUi((state) => state.extensionsFocus);
  const pendingProviderTarget = useUi((state) => state.pendingProviderTarget);
  const creating = useUi((state) => state.creating);
  const creatingWorktree = useUi((state) => state.creatingWorktree);
  const startingNativeId = useUi((state) => state.startingNativeId);
  const nativeRunSeed = useUi((state) => state.nativeRunSeed);
  const backends = useCatalog((state) => state.backends);
  const pickedBackendId = useCatalog((state) => state.homeBackendId);
  // Until the first bootstrap hands it to the store (`initHome`), the agent's saved provider: the
  // first frames then read that provider's cached catalog instead of painting the default model.
  const storedHomeProfileId = useCatalog((state) => state.homeProfileId);
  const pickedProfileId = storedHomeProfileId ?? settings.nativeBackendDefaults?.[pickedBackendId]?.profileId;
  const catalogResult = useCatalog((state) => state.result);
  const profileCatalogs = useCatalog((state) => state.profileCatalogs);
  const nativeCatalogLoading = useCatalog((state) => state.loading);
  const nativeCatalogError = useCatalog((state) => state.error);
  const catalogLoadedKey = useCatalog((state) => state.loadedKey);
  const catalogRevision = useCatalog((state) => state.revision);
  const remoteBackendsMap = useCatalog((state) => state.remoteBackends);
  const remoteSettingsMap = useCatalog((state) => state.remoteSettings);
  const remoteHomeMap = useCatalog((state) => state.remoteHome);

  const desktop = !useMediaQuery(MOBILE_LAYOUT_QUERY);
  const { settingsPresentation } = useDisplaySettings();
  // Phones always use the full-page two-level drill-down; desktop respects the user's presentation preference.
  const settingsAsPage = settingsOpen && (!desktop || settingsPresentation === 'page');
  const settingsAsModal = settingsOpen && desktop && !settingsAsPage;
  const [settingsModalMounted, setSettingsModalMounted] = useState(settingsAsModal);
  useEffect(() => {
    if (settingsAsModal) setSettingsModalMounted(true);
  }, [settingsAsModal]);
  const tabStyle = useTabs((state) => state.style);
  const tabbed = desktop && tabStyle !== 'off';
  /** The slot at the right end of the tab bar, where the page header puts its actions once the bar has mounted. */
  const [tabActions, setTabActions] = useState<HTMLDivElement | null>(null);
  const sidebarWidth = useUi((state) => state.sidebarWidth);
  const panelDockMin = useUi((state) => panelDockMinWidth(state.sidebarCollapsed ? undefined : state.sidebarWidth, state.panelWidth));
  const wideViewport = useMediaQuery(`(min-width: ${panelDockMin}px)`);
  const wide = desktop && wideViewport;
  const sidebarPeek = useSidebarPeek(desktop && sidebarCollapsed);
  // A peek that ends just goes away: sliding it out would first snap the floating card to the docked
  // panel's full height, then sweep that across the conversation. Only ⌘B slides.
  const peeked = useRef(sidebarPeek.peek);
  const leavingPeek = peeked.current && !sidebarPeek.peek;
  useEffect(() => { peeked.current = sidebarPeek.peek; }, [sidebarPeek.peek]);
  useMobileViewport();
  useEffect(() => { ui.layoutChanged(desktop); }, [desktop, ui]);

  const regular = useMemo(() => regularProjects(projects), [projects]);
  const recentDirectories = useMemo(() => sortProjectsByRecentUse(regular, sessions, projectVisits), [regular, sessions, projectVisits]);
  const lastTaskProject = useMemo(() => recentDirectories.filter((item) => !item.archivedAt).sort((a, b) => (projectVisits[b.id] ?? 0) - (projectVisits[a.id] ?? 0))[0], [recentDirectories, projectVisits]);
  const quickChatProject = useMemo(
    () => projects.find((item) => isQuickChatProject(item) && !serverOfObject(item.id))
      ?? projects.find((item) => isQuickChatProject(item)),
    [projects],
  );
  // Model chats are first-class conversations listed alongside regular projects in the sidebar.
  const sidebarProjects = projects;
  const assistantProject = useMemo(
    () => projects.find((item) => isAssistantProject(item) && !item.archivedAt && (!item.agentMemberId || item.agentMemberId === DEFAULT_AGENT_MEMBER_ID))
      ?? projects.find((item) => isAssistantProject(item) && !item.archivedAt),
    [projects],
  );
  // Dedicated member directories have extensions of their own, reached from their page.
  const extensionProjects = useMemo(() => {
    const memberProjects: typeof regular = [];
    const seen = new Set<string>();
    for (const member of teamMembers) {
      if (member.archivedAt) continue;
      const owned = projects.find((item) => item.id === member.projectId && isAssistantProject(item) && !item.archivedAt);
      if (owned && !seen.has(owned.id)) {
        seen.add(owned.id);
        memberProjects.push({ ...owned, name: member.name });
      }
    }
    if (!memberProjects.length && assistantProject) memberProjects.push({ ...assistantProject, name: t`个人助理` });
    return [...memberProjects, ...regular];
  }, [regular, teamMembers, projects, assistantProject, t]);
  const project = projects.find((item) => item.id === selectedProjectId);
  const quickChat = isQuickChatProject(project);
  // The 助理 is one long conversation: once it exists, its page is that conversation (docs/ASSISTANT.md).
  const assistantMain = useMemo(() => {
    const id = mainSessionIdOf(assistantProject);
    const found = id ? sessions.find((item) => item.id === id && item.projectId === assistantProject?.id) : undefined;
    return found && !found.archivedAt ? found : undefined;
  }, [assistantProject, sessions]);
  const homeTab: HomeTab = quickChat ? 'chat' : 'task';
  const session = sessions.find((item) => item.id === selectedSessionId && item.projectId === selectedProjectId);
  // Active team member: explicit nav selection, or inferred from the open session/assistant project.
  const activeMember = useMemo(() => {
    const active = teamMembers.filter((item) => !item.archivedAt);
    if (selectedMemberId) return active.find((item) => item.id === selectedMemberId);
    if (session?.agentMemberId) {
      const owned = active.find((item) => item.id === session.agentMemberId);
      if (owned) return owned;
    }
    if (project?.agentMemberId) {
      const owned = active.find((item) => item.id === project.agentMemberId);
      if (owned) return owned;
    }
    if (isAssistantProject(project)) {
      return active.find((item) => item.projectId === project?.id)
        ?? active.find((item) => item.id === DEFAULT_AGENT_MEMBER_ID);
    }
    return undefined;
  }, [teamMembers, selectedMemberId, session?.agentMemberId, project]);
  const missingHome = routeKind === 'member' ? !activeMember || !project || Boolean(project.archivedAt)
    : routeKind === 'project' && (!project || Boolean(project.archivedAt));
  const [createMemberOpen, setCreateMemberOpen] = useState(false);
  const [editingMemberId, setEditingMemberId] = useState<string>();
  const [customPanelSlot, setCustomPanelSlot] = useState<HTMLDivElement | null>(null);
  const [customPanelChrome, setCustomPanelChrome] = useState<CustomPanelChrome>();
  const [homeChatConfig, setHomeChatConfig] = useState<ModelChatConfig>(() => ({ ...MODEL_CHAT_DEFAULT_CONFIG }));
  const [homeChatDocs, setHomeChatDocs] = useState<ModelChatPinnedDoc[]>([]);
  const [homeChatModel, setHomeChatModel] = useState('');
  const [homeInspectorTab, setHomeInspectorTab] = useState<InspectorTab>('params');
  const isModelChatSession = Boolean(
    session?.kind === 'native'
    && session.backendId === 'chat'
    && session.origin?.kind !== 'discussion'
    && session.origin?.kind !== 'council',
  );
  const isModelChatHome = Boolean(quickChat && !session);
  const usesModelChatPanel = isModelChatSession || isModelChatHome;
  const updateHomeChatConfig = useCallback(async (patch: ModelChatConfigPatch) => {
    const { pinnedDocs, summary: _summary, temperature, topP, thinkingBudget, ...rest } = patch;
    if (pinnedDocs !== undefined) setHomeChatDocs(pinnedDocs);
    if (Object.keys(rest).length > 0 || 'temperature' in patch || 'topP' in patch || 'thinkingBudget' in patch) {
      setHomeChatConfig((current) => {
        const next: ModelChatConfig = { ...current, ...rest };
        if ('temperature' in patch) {
          if (temperature === undefined || temperature === null) delete next.temperature;
          else next.temperature = temperature;
        }
        if ('topP' in patch) {
          if (topP === undefined || topP === null) delete next.topP;
          else next.topP = topP;
        }
        if ('thinkingBudget' in patch) {
          if (thinkingBudget === undefined || thinkingBudget === null) delete next.thinkingBudget;
          else next.thinkingBudget = thinkingBudget;
        }
        return next;
      });
    }
  }, []);
  const openHomeChatInspector = useCallback((tab: 'params' | 'context') => {
    setHomeInspectorTab(tab);
    ui.setPanelOpen(true);
  }, [ui]);
  const modelChatPanelConfig = useMemo(() => (usesModelChatPanel ? {
    title: isModelChatSession ? t`参数、上下文与 Wire` : t`参数与上下文`,
    onSlot: setCustomPanelSlot,
    onChrome: setCustomPanelChrome,
  } : undefined), [usesModelChatPanel, isModelChatSession, t]);
  const editingMember = useMemo(() => editingMemberId ? teamMembers.find((item) => item.id === editingMemberId) : undefined, [teamMembers, editingMemberId]);
  // Each conversation keeps its own side panel; swapped before paint so the one entered never shows the last one's.
  const panelSession = useRef(selectedSessionId);
  useLayoutEffect(() => {
    if (panelSession.current === selectedSessionId) return;
    ui.switchSession(panelSession.current, selectedSessionId);
    panelSession.current = selectedSessionId;
  }, [selectedSessionId, ui]);
  // The shell dock follows the project, not the conversation; swapped before paint like the panel.
  const dockProject = useRef(selectedProjectId);
  useLayoutEffect(() => {
    if (dockProject.current === selectedProjectId) return;
    ui.switchProject(dockProject.current, selectedProjectId);
    dockProject.current = selectedProjectId;
  }, [selectedProjectId, ui]);
  useEffect(() => { if (loaded) ui.keepSessionPanels(new Set(sessions.map((item) => item.id))); }, [loaded, sessions, ui]);
  const homeServerOptions = useHomeServerOptions();
  /** Only set when the reader picked a linked server that has no registered projects yet. */
  const [pickedServerId, setPickedServerId] = useState('');
  const homeServerId = activeMember || isAssistantProject(project)
    ? ''
    : project && !project.system
      ? (serverOfObject(project.id) ?? '')
      : (pickedServerId && homeServerOptions.some((item) => item.id === pickedServerId && item.usable) ? pickedServerId : '');
  useEffect(() => { if (project && !project.system && pickedServerId) setPickedServerId(''); }, [project, pickedServerId]);
  useEffect(() => { if (pickedServerId && !homeServerOptions.some((item) => item.id === pickedServerId && item.usable)) setPickedServerId(''); }, [pickedServerId, homeServerOptions]);
  // The 助理 or team member home composer starts with that member's own agent, model and approval.
  const assistantHome = Boolean((activeMember || isAssistantProject(project)) && !session);
  // On the new-session page targeting a linked server, the agent list, providers and read-only
  // defaults come from that server so the conversation starts with what can actually run there.
  const remoteHomeServerId = !session && !quickChat && !assistantHome ? homeServerId : '';
  useEffect(() => { if (remoteHomeServerId) void catalog.loadRemote(remoteHomeServerId); }, [remoteHomeServerId, catalog]);
  const remoteBackendsLoaded = !remoteHomeServerId || remoteBackendsMap[remoteHomeServerId] !== undefined;
  const remoteBackends = remoteHomeServerId ? (remoteBackendsMap[remoteHomeServerId] ?? []) : undefined;
  const remoteSettings = remoteHomeServerId ? remoteSettingsMap[remoteHomeServerId] : undefined;
  const remoteHomeChoice = remoteHomeServerId ? remoteHomeMap[remoteHomeServerId] : undefined;
  const assistantPick = useMemo(() => {
    if (!assistantHome) return undefined;
    if (activeMember) return memberChoice(activeMember.target, backends);
    return assistantChoice(settings.assistant, backends);
  }, [assistantHome, activeMember, settings.assistant, backends]);
  // The 助理 runs only on the agents that isolate it (docs/ASSISTANT.md §4).
  const homeBackends = useMemo(() => remoteBackends ?? (assistantHome ? backends.filter((entry) => isStandingMemberBackend(entry)) : backends), [remoteBackends, assistantHome, backends]);
  const homeBackendId = remoteHomeServerId ? (remoteHomeChoice?.backendId ?? pickedBackendId) : (assistantPick?.backendId ?? pickedBackendId);
  const homeProfileId = remoteHomeServerId
    ? (remoteHomeChoice?.profileId ?? remoteSettings?.nativeBackendDefaults?.[homeBackendId]?.profileId)
    : (assistantPick ? assistantPick.profileId : pickedProfileId);
  /** The model the composer opens with: under a linked server, its read-only defaults with this browser's composer UI prefs; under a member/助理, its own. */
  const composerSettings = useMemo(() => {
    if (remoteHomeServerId) {
      return remoteSettings
        ? { ...remoteSettings, composerEnterBehavior: settings.composerEnterBehavior, composerRunningBehavior: settings.composerRunningBehavior, composerSendLater: settings.composerSendLater }
        : settings;
    }
    return assistantPick ? withAssistantDefaults(settings, assistantPick, activeMember?.target?.permissionMode) : settings;
  }, [remoteHomeServerId, remoteSettings, settings, assistantPick, activeMember?.target?.permissionMode]);
  const sidebarViews = useSidebarViews(project, session?.id);
  const sessionViews = useSessionViews({ hasProject: Boolean(project), hasSession: Boolean(session), projectSystem: project?.system, capabilities: new Set() });
  const catalogProject = project;
  const catalogSession = session;
  const catalogServerId = catalogSession ? (serverOfObject(catalogSession.id) ?? '') : remoteHomeServerId;
  const catalogBackends = remoteBackends ?? backends;
  const catalogBackendId = catalogSession ? sessionBackend(catalogSession) : quickChat ? 'chat' : homeBackendId;
  const catalogProfileId = catalogSession ? catalogSession.backendProfileId : quickChat ? undefined : homeProfileId;
  const defaultProfileId = catalogBackends.find((entry) => entry.backendId === catalogBackendId)?.profiles.find((entry) => entry.isDefault)?.id ?? 'default';
  const recentModel = useMemo(() => {
    const preferred = quickChat ? settings.auxiliaryModels?.chat : undefined;
    const preferredValue = preferred ? `${preferred.backendId}:${preferred.profileId}:${preferred.model}` : '';
    let latest: Session | undefined;
    let matching: Session | undefined;
    for (const item of sessions) {
      if (!item.model || sessionBackend(item) !== catalogBackendId) continue;
      if (!catalogSession && !quickChat && (serverOfObject(item.id) ?? '') !== remoteHomeServerId) continue;
      if (!quickChat && (item.backendProfileId ?? defaultProfileId) !== (catalogProfileId ?? defaultProfileId)) continue;
      if (!latest || Date.parse(sessionActivityAt(item)) > Date.parse(sessionActivityAt(latest))) latest = item;
      if (preferredValue && parseSelection(item.model).model === preferredValue && (!matching || Date.parse(sessionActivityAt(item)) > Date.parse(sessionActivityAt(matching)))) matching = item;
    }
    return matching?.model ?? latest?.model;
  }, [sessions, quickChat, settings.auxiliaryModels?.chat, catalogSession, remoteHomeServerId, catalogBackendId, catalogProfileId, defaultProfileId]);
  const catalogKey = `${catalogServerId}@${catalogProject?.id ?? ''}:${catalogSession?.id ?? ''}:${catalogBackendId}:${catalogProfileId ?? 'default'}:${catalogSession?.nativeSessionId ?? ''}${catalogBackendId === 'chat' ? `:${JSON.stringify(settings.quickChat?.presets)}` : ''}`;
  // The key also moves when nothing a picker shows has (the first message writes the native id
  // back, a quick chat preset is saved). The last catalog of the same project, agent and provider
  // stays on screen until the new one lands, so a refresh never empties the pickers for a frame.
  // Catalogs can differ per session, so the hold never crosses from one session to another: only
  // within a session, or from the new-conversation composer to the session it just created.
  const catalogAgent = `${catalogServerId}@${catalogBackendId}:${catalogProfileId ?? 'default'}`;
  const catalogFamily = `${catalogProject?.id ?? ''}:${catalogAgent}`;
  const catalogSessionId = catalogSession?.id ?? '';
  const heldCatalog = useRef<{ family: string; agent: string; sessionId: string; result: NonNullable<typeof catalogResult> } | undefined>(undefined);
  if (catalogResult?.key === catalogKey) heldCatalog.current = { family: catalogFamily, agent: catalogAgent, sessionId: catalogSessionId, result: catalogResult };
  const held = heldCatalog.current;
  const holds = held?.family === catalogFamily && (held.sessionId === catalogSessionId || (!held.sessionId && nativeRunSeed?.sessionId === catalogSessionId));
  // A key the store has not loaded yet (another project, say) still has its last known catalog in
  // the cache; `load` would paint it, but only after this render has painted a frame of loading.
  const peekedCatalog = catalogResult?.key !== catalogKey && !holds && (catalogProject?.id || projectlessTasks || Boolean(remoteHomeServerId))
    ? catalog.peek({ projectId: catalogProject?.id ?? '', sessionId: catalogSessionId, backendId: catalogBackendId, profileId: catalogProfileId, ...(catalogServerId ? { serverId: catalogServerId } : {}) })
    : undefined;
  const currentCatalog = catalogResult?.key === catalogKey ? catalogResult : holds ? held.result : peekedCatalog ? { key: catalogKey, entry: peekedCatalog } : undefined;
  // A project with no catalog loaded or cached yet is unknown, not empty. Until its own lands, the
  // new-conversation composer resolves its model against the last catalog of the same agent and
  // provider, so the picker keeps saying which model it holds; it is still loading, so sending
  // waits for the real one. A session's own pickers never borrow another catalog, and a read that
  // failed says so on an empty picker rather than behind a borrowed list.
  const catalogLoading = !remoteBackendsLoaded || (!currentCatalog && (nativeCatalogLoading || catalogLoadedKey !== catalogKey));
  const standInCatalog = catalogLoading && !catalogSession && held?.agent === catalogAgent ? held.result.entry.models : undefined;
  const backend = currentCatalog ? currentCatalog.entry : catalogBackends.find((entry) => entry.backendId === catalogBackendId);
  const nativeCatalog = currentCatalog ? currentCatalog.entry.models : [];
  const viewCatalog = useViewCatalog();
  const mainViews = useMemo(() => mainViewsIn(viewCatalog), [viewCatalog]);
  const activeMainView = mainViewId ? mainViews.find((view) => view.id === mainViewId) : undefined;
  // A main view's own parts of the page header: scope after the title (`ViewProps.header`) and right-side actions (`ViewProps.headerActions`).
  const [mainViewHeader, setMainViewHeader] = useState<HTMLDivElement | null>(null);
  const MainViewHeader = useMemo(() => ({ children }: { children: ReactNode }) => (mainViewHeader ? createPortal(children, mainViewHeader) : null), [mainViewHeader]);
  const [mainViewHeaderActions, setMainViewHeaderActions] = useState<HTMLDivElement | null>(null);
  const MainViewHeaderActions = useMemo(() => ({ children }: { children: ReactNode }) => (mainViewHeaderActions ? createPortal(children, mainViewHeaderActions) : null), [mainViewHeaderActions]);
  const openAttemptGroup = (group: AttemptGroup) => {
    void nav.navigate(() => nav.openAttemptsGroup(group.id), { history: 'push' });
  };
  const openMainView = (viewId: string) => {
    void nav.navigate(() => { nav.openMainView(viewId); ui.setMobileSidebar(false); }, { history: 'push' });
  };
  const pageOpen = settingsAsPage || pluginsOpen || statsOpen || inboxOpen || tasksOpen || automationsOpen || councilOpen || extensionsOpen || marksOpen || designOpen || Boolean(mainViewId);
  /** Every page that covers the conversation, the attempts comparison included. */
  const anyPageOpen = pageOpen || Boolean(attemptsGroupId);
  const sidebarSelectedSessionId = anyPageOpen ? '' : session?.id ?? '';
  const sidebarSessions = useSidebarSessions(sidebarProjects, sessions, sidebarSelectedSessionId, t`未关联项目`, t`模型对话`);
  /** On the 助理 or a team member's page: with no overlay page open, never tabbed or listed in the sidebar. */
  const assistantPage = Boolean((activeMember || isAssistantProject(project)) && !anyPageOpen);
  const workspaceMultiPane = desktop && workspacePanes.length > 1;
  const workspaceHasNonSession = desktop && workspacePanes.some((pane) => pane.tabs.some((tab) => tab.kind === 'file' || tab.kind === 'review'));
  const stripTabs = tabbed && tabStyle === 'strip' && !workspaceMultiPane && !workspaceHasNonSession;
  // On the 助理 page the inline style has no tab bar to host the header's actions, so the header keeps its own row.
  const tabChrome = useMemo(() => (tabbed && stripTabs) ? { actions: tabActions } : null, [tabbed, stripTabs, tabActions]);
  useDocumentTitle(pageOpen ? undefined : assistantPage && session ? { ...session, title: activeMember?.name ?? t`个人助理` } : session, sidebarSessions.unreadCount, settingsOpen ? t`设置` : mainViewId ? (activeMainView?.title ?? t`插件`) : pluginsOpen ? t`插件` : extensionsOpen ? t`扩展管理` : statsOpen ? t`统计` : inboxOpen ? t`收件箱` : tasksOpen ? t`任务看板` : automationsOpen ? t`自动化` : councilOpen ? t`模型协作` : marksOpen ? t`收藏夹` : designOpen ? t`设计规范` : quickChat ? t`模型对话` : assistantPage ? (activeMember?.name ?? t`个人助理`) : project?.name);

  const upsertSession = lists.upsertSession;
  const upsertTerminal = lists.upsertTerminal;

  const openPage = useCallback((page: NavPage, drill = false) => {
    if (page === 'extensions' && nav.get().extensionsOpen && !nav.get().settingsOpen || page === 'plugins' && nav.get().pluginsOpen && !nav.get().settingsOpen) { ui.setMobileSidebar(false); return; }
    void nav.navigate(() => { nav.openPage(page); ui.setMobileSidebar(false); }, { history: drill || !anyPageOpen ? 'push' : 'replace' });
  }, [nav, ui, anyPageOpen]);
  const openSettingsAt = useCallback((section?: SettingsSection) => {
    if (section === 'integrations') { openPage('plugins', true); return; }
    if (section === 'design') { openPage('design', true); return; }
    if (section?.includes('/')) { void nav.navigate(() => nav.openPlugins(section.split('/')[0], section), { history: 'push' }); return; }
    if (nav.get().settingsOpen && section && section === nav.get().settingsSection) { ui.setMobileSidebar(false); return; }
    void nav.navigate(() => { ui.clearProviderTarget(); nav.openSettings(section); ui.setMobileSidebar(false); }, { keepUnderlying: true, history: nav.get().settingsOpen ? 'replace' : 'push' });
  }, [nav, ui, openPage]);
  useSecurityAlerts(openSettingsAt);
  const selectSettingsSection = useCallback(async (next: SettingsSection) => {
    if (next === 'design') {
      openPage('design', true);
      return;
    }
    const current = nav.get().settingsSection;
    if (next === current) return;
    const history = settingsSections.find(item => item.id === next)?.parent === current ? 'push' : 'replace';
    await nav.navigate(() => nav.setSettingsSection(next, { mobileDetail: true }), {
      keepUnderlying: true, history, state: { settingsQuery: nav.getVisit().state.settingsQuery },
      transition: commit => runSettingsTransition({ from: current, to: next, mobile: false }, commit),
    });
  }, [nav, openPage]);
  const closeSettings = useCallback(() => {
    nav.back(() => { nav.closeSettings(); ui.clearProviderTarget(); });
  }, [nav, ui]);
  const switchSettingsPresentation = useCallback((next: SettingsPresentation) => {
    void nav.navigate(() => { setDisplaySettings({ settingsPresentation: next }); }, { keepUnderlying: true });
  }, [nav]);
  const { loadBootstrap, bootstrapFailed, refreshBackends, homeProfilesKey, loadCatalog } = useWorkbenchBootstrap({ loaded, project: catalogProject, session: catalogSession, backends: catalogBackends, homeBackendId, homeProfileId, catalogRevision, catalogBackendId, catalogProfileId, catalogKey, ...(catalogServerId ? { catalogServerId } : {}) });
  // The same for the per-provider lists, while `loadProfiles` has not published this key yet.
  const profilesCurrent = profileCatalogs?.key === homeProfilesKey;
  const peekedProfiles = useMemo(() => {
    const profiles = catalogBackends.find((entry) => entry.backendId === homeBackendId)?.profiles ?? [];
    if (profilesCurrent || session || quickChat || (!project && !projectlessTasks && !remoteHomeServerId) || profiles.length < 2) return undefined;
    const entries = catalog.peekProfiles(project?.id ?? '', homeBackendId, profiles, remoteHomeServerId || undefined);
    return entries.length ? entries : undefined;
  }, [profilesCurrent, session, quickChat, project, projectlessTasks, remoteHomeServerId, catalogBackends, homeBackendId, catalog]);
  const { creationRestore, pendingCreations, recoverCreation, newSession, selectProject, selectNoProject, acknowledgeCreation, selectSession, openMessageHit, openMark, openLaunched, findSession, openSessionById, openImported, onAttemptsStarted, createNative, reopenNative, sessionAction } = useSessionActions({ loaded, project, session, sessions, terminals, nativeRunSeed, homeBackendId, homeProfileId, loadBootstrap });
  useGlobalShortcuts(desktop, newSession);
  // A new conversation that starts from a quote (a collaboration's conclusion): added to the new-session draft, kept with
  // what was already written there, and the reader says what to do with it.
  const draftSessionWithQuote = useCallback((quote: string) => {
    const key = 'riffet.draft.new:home';
    const draft = readDraft(key);
    const { quotes, body } = splitQuotes(draft.text);
    if (!writeDraft(key, { ...draft, text: joinQuotes([...quotes, quote], body) })) pushError(t`草稿无法保存到浏览器，刷新后会丢失`);
    newSession();
  }, [newSession, t]);
  const promoteModelChatToAgent = useCallback((payload: { prompt: string; title?: string; docs?: ModelChatPinnedDoc[] }) => {
    const key = 'riffet.draft.new:home';
    const draft = readDraft(key);
    const { quotes, body } = splitQuotes(draft.text);
    const docNotes = (payload.docs ?? [])
      .filter((doc) => doc.pinned && doc.text.trim())
      .map((doc) => `[${doc.name}]\n${doc.text.slice(0, 4_000)}`);
    const nextBody = [body.trim(), payload.prompt.trim(), ...docNotes].filter(Boolean).join('\n\n');
    if (!writeDraft(key, { ...draft, text: joinQuotes(quotes, nextBody) })) pushError(t`草稿无法保存到浏览器，刷新后会丢失`);
    const target = projectlessTasks ? regular.find((item) => item.id === taskProjectId && !item.archivedAt) : lastTaskProject;
    void nav.navigate(() => {
      nav.set({ projectId: target?.id ?? '', sessionId: '', ...NO_PAGE });
      ui.set({ previewTarget: undefined, mobileSidebar: false });
    });
    toast.success(t`已带入新建任务草稿`);
  }, [lastTaskProject, nav, projectlessTasks, regular, t, taskProjectId, ui]);
  const pluginCommands = usePluginCommands({ project: quickChat ? undefined : project, sessionId: session?.id, openSession: openSessionById });
  const selectHomeTab = (tab: HomeTab) => {
    if (tab === homeTab) return;
    const target = tab === 'chat' ? quickChatProject : projectlessTasks ? regular.find((item) => item.id === taskProjectId && !item.archivedAt) : lastTaskProject;
    // These are two launch targets for one draft. Task references stay parked while chat is active.
    void nav.navigate(() => {
      nav.set({ projectId: target?.id ?? '', sessionId: '', ...NO_PAGE });
      ui.set({ previewTarget: undefined });
    });
  };
  /** Opens a standing team member: restores its last opened interactive conversation if still active, otherwise falls back to main (`continuous`) or latest (`fresh`). */
  const openMember = useCallback((member: AgentMember) => {
    const memberProject = projects.find((item) => item.id === member.projectId);
    const targetSession = resolveMemberLandingSession(member, sessions, {
      rememberedSessionId: nav.get().memberSessions[member.id],
      fallbackMainSessionId: mainSessionIdOf(memberProject),
    });
    void nav.navigate(() => {
      nav.set({ projectId: targetSession?.projectId ?? member.projectId, memberId: member.id, sessionId: targetSession?.id ?? '', ...NO_PAGE });
      ui.set({ previewTarget: undefined });
      ui.setMobileSidebar(false);
    });
  }, [projects, sessions, nav, ui]);

  const openNewMemberSession = useCallback((member: AgentMember) => {
    void nav.navigate(() => {
      nav.set({ projectId: member.projectId, memberId: member.id, sessionId: '', ...NO_PAGE });
      ui.set({ previewTarget: undefined });
      ui.setMobileSidebar(false);
    });
  }, [nav, ui]);

  const deleteMember = useCallback((member: AgentMember) => {
    if (member.id === DEFAULT_AGENT_MEMBER_ID) return;
    void (async () => {
      if (!await confirmDialog({
        title: t`删除成员「${member.name}」？`,
        detail: t`保留历史会话记录，不再出现在团队列表中。`,
        confirmLabel: t`删除`,
        destructive: true,
      })) return;
      try {
        await api.deleteTeamMember(member.id);
        lists.removeTeamMember(member.id);
        nav.forgetMemberSession(member.id);
        if (nav.get().memberId === member.id) newSession();
        toast.success(t`已删除「${member.name}」`);
      } catch (error) {
        toast.error(errorMessage(error, t`无法删除成员`));
      }
    })();
  }, [lists, nav, newSession, t]);

  /** Its page: sidebar row, then the main conversation or, before there is one, the empty state (docs/ASSISTANT.md). */
  const openAssistant = () => {
    const defaultMember = teamMembers.find((item) => item.id === DEFAULT_AGENT_MEMBER_ID && !item.archivedAt);
    if (defaultMember) { openMember(defaultMember); return true; }
    if (!assistantProject) return false;
    void nav.navigate(() => {
      nav.set({ projectId: assistantProject.id, memberId: '', sessionId: assistantMain?.id ?? '', ...NO_PAGE });
      ui.set({ previewTarget: undefined });
      ui.setMobileSidebar(false);
    });
    return true;
  };
  // Legacy entry onto the single 助理 project with no member/session selected lands on its main conversation.
  // Explicit member navigation (`selectedMemberId` set) stays on the empty composer when opening a new topic.
  useEffect(() => {
    if (loaded && assistantMain && selectedProjectId === assistantMain.projectId && !selectedSessionId && !selectedMemberId) {
      nav.set({ sessionId: assistantMain.id });
    }
  }, [loaded, assistantMain, selectedProjectId, selectedSessionId, selectedMemberId, nav]);
  const onAssistantMain = Boolean(assistantMain && session?.id === assistantMain.id);
  useEffect(() => { if (onAssistantMain) settingsStore.syncAssistantTimeZone(); }, [onAssistantMain, settings.assistant?.timeZone]);
  const approvalsList = useApprovals((state) => state.approvals);
  const inboxNotices = useApprovals((state) => state.notices);
  const approvalsLoaded = useApprovals((state) => state.loaded);
  const [inboxAlerts, setInboxAlerts] = useState<InboxAlertItem[]>([]);
  const seenInboxRef = useRef<Set<string> | undefined>(undefined);

  const openNoticeFromAlert = useCallback((notice: RiffetNotice) => {
    if (!notice.readAt) void approvalsStore.markNoticeRead(notice.id);
    if (notice.sessionId) openSessionById(notice.sessionId);
    else openPage('inbox');
  }, [approvalsStore, openSessionById, openPage]);

  const markNoticeReadFromAlert = useCallback((notice: RiffetNotice) => {
    if (!notice.readAt) void approvalsStore.markNoticeRead(notice.id);
  }, [approvalsStore]);

  const dismissInboxAlert = useCallback((key: string) => {
    setInboxAlerts((current) => current.filter((item) => item.key !== key));
  }, []);

  const onUserMenuOpenChange = useCallback((open: boolean) => {
    if (open) setInboxAlerts([]);
  }, []);

  const isViewingNotice = useCallback((notice: RiffetNotice, member: AgentMember | undefined): boolean => {
    if (inboxOpen) return true;
    if (anyPageOpen) return false;
    if (selectedSessionId && notice.sessionId === selectedSessionId) return true;
    if (activeMember && activeMember.sessionMode === 'continuous' && member && activeMember.id === member.id) return true;
    return false;
  }, [inboxOpen, anyPageOpen, selectedSessionId, activeMember]);

  const inboxContextRef = useRef({
    sessions,
    teamMembers,
    inboxOpen,
    notifications: settings.notifications,
    isViewingNotice,
    openNoticeFromAlert,
    openPage,
  });
  inboxContextRef.current = {
    sessions,
    teamMembers,
    inboxOpen,
    notifications: settings.notifications,
    isViewingNotice,
    openNoticeFromAlert,
    openPage,
  };

  useEffect(() => {
    if (!approvalsLoaded) return;
    const keys = new Set([
      ...approvalsList.map((item) => `approval:${item.pluginId}:${item.id}`),
      ...inboxNotices.filter((item) => !item.readAt).map((item) => `notice:${item.id}`),
    ]);
    // Drop any floating alerts that have since been read, resolved, or deleted.
    setInboxAlerts((current) => {
      const next = current.filter((item) => keys.has(item.key));
      return next.length === current.length ? current : next;
    });

    const previous = seenInboxRef.current;
    seenInboxRef.current = keys;
    if (!previous) return;

    const ctx = inboxContextRef.current;
    const pushNativeNotification = (tag: string, body: string, onClick: () => void) => {
      if (ctx.notifications === true && 'Notification' in window && Notification.permission === 'granted') {
        try {
          const notification = new Notification('Riffet', { body, tag });
          notification.onclick = () => { window.focus(); onClick(); };
        } catch { /* ignore */ }
      }
    };

    const incoming: InboxAlertItem[] = [];
    for (const item of approvalsList) {
      const key = `approval:${item.pluginId}:${item.id}`;
      if (previous.has(key)) continue;
      if (!ctx.inboxOpen) incoming.push({ key, kind: 'approval', approval: item });
      if (!ctx.inboxOpen || document.visibilityState === 'hidden') {
        pushNativeNotification(key, item.title, () => ctx.openPage('inbox'));
      }
    }
    for (const notice of inboxNotices) {
      if (notice.readAt) continue;
      const key = `notice:${notice.id}`;
      if (previous.has(key)) continue;
      const member = resolveNoticeMember(notice, ctx.sessions, ctx.teamMembers);
      const suppressed = ctx.isViewingNotice(notice, member);
      if (!suppressed) incoming.push({ key, kind: 'notice', notice, ...(member ? { member } : {}) });
      if (!suppressed || document.visibilityState === 'hidden') {
        const summary = plainMarkdownText(notice.title || notice.body, { singleLine: true });
        const headline = [member?.name || notice.senderName, summary].filter(Boolean).join(' · ').slice(0, 120);
        pushNativeNotification(key, headline, () => ctx.openNoticeFromAlert(notice));
      }
    }
    if (incoming.length > 0) {
      // Latest arrival sits on top of the stack; older unread items peek behind it.
      setInboxAlerts((current) => {
        const incomingKeys = new Set(incoming.map((item) => item.key));
        return [...incoming.reverse(), ...current.filter((item) => !incomingKeys.has(item.key))];
      });
    }
  }, [approvalsLoaded, approvalsList, inboxNotices]);

  // Dismiss matching floating alerts as soon as the reader enters Inbox or the target conversation.
  useEffect(() => {
    setInboxAlerts((current) => {
      if (current.length === 0) return current;
      if (inboxOpen) return [];
      const next = current.filter((item) => item.kind !== 'notice' || !isViewingNotice(item.notice, item.member));
      return next.length === current.length ? current : next;
    });
  }, [inboxOpen, isViewingNotice]);
  const unreadNoticeCount = useMemo(() => inboxNotices.filter((item) => !item.readAt).length, [inboxNotices]);
  const inboxUnreadCount = approvalsList.length + unreadNoticeCount;
  const tasksAttentionCount = useMemo(() => (workItemSummaries ? countWorkItemInbox(workItemSummaries, sessions) : 0), [workItemSummaries, sessions]);
  /** 开始 on a 任务: its first conversation, with its assignee's defaults, while the reader stays on the board. */
  const startWorkItem = async (item: WorkItem): Promise<boolean> => {
    if (item.assignee.kind !== 'agent') return false;
    // With prerequisites the server decides: it opens the first conversation now, or queues the task until they are done.
    if (item.blockedBy?.length && !sessions.some((entry) => entry.workItemId === item.id)) {
      try { workItems.accept((await api.startWorkItem(item.id)).item); return true; }
      catch (error) { toast.error(errorMessage(error, t`无法开始这个任务`)); return false; }
    }
    const target = item.projectId ? regular.find((entry) => entry.id === item.projectId && !entry.archivedAt) : undefined;
    if (item.projectId && !target) { toast.error(t`这个任务的项目已移除或归档`); return false; }
    if (!target && !projectlessTasks) { toast.error(t`先为这个任务选一个项目`); return false; }
    // The server writes the first message: what the task is, what done means, what came before (docs/TASK-BOARD.md §6).
    // A provider removed since the task was planned: the agent's default, and its model with it.
    const run = ({ backendId, profileId, model }: { backendId: string; profileId?: string; model?: string }) =>
      profileId && !backends.find((entry) => entry.backendId === backendId)?.profiles.some((profile) => profile.id === profileId) ? {} : { ...(profileId ? { backendProfileId: profileId } : {}), ...(model ? { model } : {}) };
    let prompt: string;
    try { prompt = (await api.workItemBrief(item.id)).text; }
    catch (error) { toast.error(errorMessage(error, t`无法开始这个任务`)); return false; }
    return Boolean(await createNative({ ...(target ? { projectId: target.id } : { projectless: true }), title: item.title, prompt, attachments: [], context: [], backendId: item.assignee.backendId, ...run(item.assignee), workItemId: item.id, follow: false }));
  };
  const { projectAction, addProject, startSessionInDirectory, startIsolatedDirectory, openWorktreeProject, onWorktreeMerged, chooseSessionDirectory } = useProjectActions({ project, loadBootstrap, selectProject });
  const selectHomeServer = useCallback((targetServerId: string) => {
    if (targetServerId === homeServerId) return;
    const owned = recentDirectories.filter((item) => !item.archivedAt && (serverOfObject(item.id) ?? '') === targetServerId);
    if (owned.length > 0) {
      setPickedServerId('');
      void selectProject(owned[0]!);
      return;
    }
    if (!targetServerId) {
      setPickedServerId('');
      if (projectlessTasks) selectNoProject();
      else void chooseSessionDirectory('');
      return;
    }
    void nav.navigate(() => {
      clearContext(ui);
      nav.set({ projectId: '', sessionId: '', ...NO_PAGE });
      setPickedServerId(targetServerId);
      ui.set({ sessionDirectoryOpen: true, sessionDirectoryServer: targetServerId, mobileSidebar: false });
    });
  }, [homeServerId, recentDirectories, selectProject, projectlessTasks, selectNoProject, chooseSessionDirectory, nav, ui]);
  /** Opens a plugin task from its details page: its project, then the sidebar view that lists that provider's tasks (as a command's `task` result does). */
  const openPluginTask = useCallback((task: Task) => {
    const target = projects.find((entry) => entry.id === task.projectId);
    if (!target) return;
    const view = viewCatalog.find((entry) => entry.location === 'sidebar' && entry.render?.kind === 'declarative' && entry.render.declaration.renderer?.provider === task.providerId);
    void selectProject(target, 'push').then((moved) => {
      if (!moved) return;
      focusTask(task.id);
      if (view) { ui.set({ panelTab: view.id }); ui.setPanelOpen(true); }
    });
  }, [projects, viewCatalog, selectProject, ui]);
  const { createShell, openShell, closeTerminal } = useTerminalActions();

  // Stable, so the memoized sidebar rows and pages are not re-rendered by the shell's own renders.
  const onSessionAction = useCallback((target: Session, action: SessionAction) => handlers.sessionAction(target, action), [handlers]);
  const openMobileSidebar = useCallback(() => ui.setMobileSidebar(true), [ui]);
  /** A ⌘/Ctrl-click opens the conversation as a kept tab rather than a preview. */
  const selectFromSidebar = useCallback((target: Session, keep?: boolean) => {
    if (keep) tabs.keepOnOpen(target.id);
    selectSession(target);
  }, [tabs, selectSession]);
  const expandSidebar = useCallback(() => ui.setSidebarCollapsed(false), [ui]);
  const setStatsState = useCallback((next: typeof statsState) => nav.set({ statsState: next }), [nav]);
  const closeStats = useCallback(() => nav.back(() => nav.set({ statsOpen: false })), [nav]);
  const openStatsSession = useCallback((row: StatsRunRow) => {
    if (row.sessionId) openSessionById(row.sessionId);
  }, [openSessionById]);

  const addReference = useCallback((reference: PromptContextReference) => {
    const targetSessionId = activeWorkspaceSessionId || nav.get().sessionId;
    if (targetSessionId) ui.addReferenceFor(targetSessionId, reference);
    else ui.addReference(reference);
    if (window.matchMedia(MOBILE_LAYOUT_QUERY).matches) ui.setPanelOpen(false);
  }, [activeWorkspaceSessionId, nav, ui]);

  /**
   * Switches provider because a model belonging to it was chosen, so the model is saved in the
   * same write; `chooseBackend` deliberately clears the model instead, having no replacement.
   */
  const rememberMemberTarget = (target: { backendId: NativeBackendId; profileId?: string | null; model?: string | null }) => {
    if (activeMember) {
      void api.updateTeamMember(activeMember.id, { target }).then((member) => lists.upsertTeamMember(member), () => undefined);
      return;
    }
    settingsStore.rememberAssistant(target);
  };
  const chooseHomeProfile = (profileId: string, model: string) => {
    if (remoteHomeServerId) { catalog.setRemoteHomeProfile(remoteHomeServerId, profileId); return; }
    if (assistantHome) { rememberMemberTarget({ backendId: homeBackendId, profileId, model }); return; }
    catalog.setHomeProfile(profileId);
    settingsStore.remember(homeBackendId, { profileId, model });
  };
  /** `model` comes with an agent picked through one of its models; without one a new provider clears the old model. */
  const chooseBackend = (backendId: NativeBackendId, profileId?: string, model?: string) => {
    if (remoteHomeServerId) {
      catalog.setRemoteHome(remoteHomeServerId, backendId, profileId ?? remoteSettings?.nativeBackendDefaults?.[backendId]?.profileId);
      return;
    }
    if (assistantHome) { rememberMemberTarget({ backendId, profileId: profileId ?? null, model: model || null }); return; }
    catalog.setHome(backendId, profileId ?? settings.nativeBackendDefaults?.[backendId]?.profileId);
    writeStored(STORAGE_KEYS.backend, backendId);
    const savedProfile = settings.nativeBackendDefaults?.[backendId]?.profileId ?? backends.find((entry) => entry.backendId === backendId)?.profiles.find((entry) => entry.isDefault)?.id;
    settingsStore.remember(backendId, { ...(profileId ? { profileId } : {}), ...(model !== undefined ? { model } : profileId && profileId !== savedProfile ? { model: '' } : {}) }, true);
  };
  const rememberModel = (model: string) => {
    if (remoteHomeServerId) return;
    if (assistantHome) { rememberMemberTarget({ backendId: homeBackendId, profileId: homeProfileId ?? null, model: model || null }); return; }
    settingsStore.remember(homeBackendId, { model });
  };

  // The stores, the notification click and the header reach these through the handlers bag.
  useEffect(() => {
    handlers.selectSession = selectSession;
    handlers.reload = () => void loadBootstrap().catch(bootstrapFailed);
    handlers.sessionAction = (target, action) => void sessionAction(target, action);
    handlers.openMark = (id, history) => void openMark(id, history);
    handlers.openAssistant = openAssistant;
    handlers.openMemberConfig = (memberId) => setEditingMemberId(memberId);
    handlers.quoteInProject = (projectId, reference) => {
      const target = projects.find((item) => item.id === projectId);
      if (!target) return false;
      // The conversation under the page reads its project's files; one of another project cannot, so a new conversation takes the reference there.
      const move = session?.projectId === projectId ? nav.navigate(() => nav.set({ ...NO_PAGE })) : selectProject(target);
      void move.then((moved) => {
        if (!moved) return;
        if (session?.projectId === projectId) ui.addReferenceFor(session.id, reference);
        else ui.addReference(reference);
      });
      return true;
    };
    handlers.openPluginView = (id) => {
      if (mainViews.some((view) => view.id === id && !view.unavailable)) { openMainView(id); return true; }
      if (!project || quickChat || serverOfObject(project.id) || !sidebarViews.some((view) => view.id === id && !view.unavailable)) return false;
      void nav.navigate(() => {
        nav.set({ ...NO_PAGE, extensionsOpen: false });
        ui.set({ panelTab: id });
        ui.setPanelOpen(true);
        ui.setMobileSidebar(false);
      });
      return true;
    };
  });

  /** Stable per conversation, so the conversation's header memo is not rebuilt as the page re-renders. */
  const sessionHeaderId = session?.id;
  const renderSessionHeader = useMemo(() => (slots: HeaderSlots) => <WorkbenchHeader sessionId={sessionHeaderId} slots={slots} />, [sessionHeaderId]);

  const activeMemberSessions = useMemo(
    () => (activeMember ? sessionsOfMember(activeMember, sessions) : []),
    [activeMember, sessions],
  );

  // Hooks stay above the early return below: a first visit with nothing cached renders it once, then the full shell.
  const useWorkspaceCanvas = desktop && !missingHome && (!selectedSessionId || Boolean(session)) && !anyPageOpen && !assistantPage && !Boolean(activeMember && project);
  useEffect(() => {
    if (!useWorkspaceCanvas || (outputDiff && outputDiff.sessionId !== selectedSessionId)) setOutputDiff(undefined);
  }, [useWorkspaceCanvas, selectedSessionId, outputDiff]);

  if (!loaded) {
    return (
      <main className="flex h-dvh flex-col items-center justify-center gap-4 bg-bg px-6 text-center">
        {bootError ? (
          <>
            {/* Unreachable, the page keeps retrying by itself; meanwhile the horse runs, as the browser's dinosaur does. */}
            {!bootUnreachable && <BrandMark className="size-9 text-fg" />}
            <div className="flex max-w-sm flex-col gap-1"><p className="text-base font-medium text-fg"><Trans>无法加载工作台</Trans></p><p className="text-sm text-fg-3">{bootError}</p></div>
            <Button onClick={() => void loadBootstrap().catch(bootstrapFailed)}><Trans>重试</Trans></Button>
            {bootUnreachable && <RunnerGame globalKeys className="mt-6 max-w-2xl" />}
          </>
        ) : <LiveBrandMark fixed="run" className="size-12 text-fg" />}
      </main>
    );
  }

  const sidebar = (mobile: boolean) => (
    <Sidebar
      sessionList={sidebarSessions}
      projects={sidebarProjects}
      onSelectNoProject={projectlessTasks ? selectNoProject : undefined}
      sessions={sessions}
      selectedProjectId={anyPageOpen ? '' : selectedProjectId}
      selectedSessionId={sidebarSelectedSessionId}
      backend={backend}
      onSelectProject={selectProject}
      onSelectSession={selectFromSidebar}
      onNewSession={newSession}
      onAddProject={() => { void nav.navigate(() => { ui.set({ addProjectOpen: true }); ui.setMobileSidebar(false); }); }}
      onProjectAction={(target, action) => void projectAction(target, action)}
      onSessionAction={onSessionAction}
      onOpenSettings={openSettingsAt}
      onCustomizeSidebar={() => openSettingsAt('sidebar')}
      onOpenProfile={() => openSettingsAt('profile')}
      onOpenInbox={() => openPage('inbox')}
      onUserMenuOpenChange={onUserMenuOpenChange}
      inboxCount={inboxUnreadCount}
      onOpenStats={() => openPage('stats')}
      {...(assistantProject && listsState !== 'syncing' && !teamMembers.length ? { onOpenAssistant: openAssistant, assistantActive: assistantPage, ...(assistantMain ? { assistantSession: assistantMain } : {}) } : {})}
      teamMembers={teamMembers}
      activeMemberId={anyPageOpen ? '' : activeMember?.id ?? ''}
      onSelectMember={openMember}
      onNewMemberSession={openNewMemberSession}
      onCreateMember={() => { setCreateMemberOpen(true); ui.setMobileSidebar(false); }}
      onEditMember={(member) => { setEditingMemberId(member.id); ui.setMobileSidebar(false); }}
      onDeleteMember={deleteMember}
      {...(workItemsSupported ? { onOpenTasks: () => openPage('tasks'), tasksActive: tasksOpen, tasksCount: tasksAttentionCount } : {})}
      onOpenAutomations={() => openPage('automations')}
      onOpenCouncil={() => openPage('council')}
      councilActive={councilOpen}
      {...(councilState ? { councilState } : {})}
      onOpenExtensions={() => openPage('extensions')}
      onOpenPlugins={() => openPage('plugins')}
      pluginsActive={pluginsOpen}
      mainViews={mainViews}
      activeMainViewId={mainViewId}
      onOpenMainView={openMainView}
      onOpenMarks={() => openPage('marks')}
      onOpenSearch={ui.openSearch}
      statsActive={statsOpen}
      automationsActive={automationsOpen}
      extensionsActive={extensionsOpen}
      marksActive={marksOpen}
      {...(listsState === 'fresh' ? {} : { stale: { mode: listsState, savedAt: listsSavedAt } })}
      {...(mobile ? { onClose: () => ui.setMobileSidebar(false) } : sidebarCollapsed ? { onPin: () => ui.setSidebarCollapsed(false) } : { onCollapse: () => ui.setSidebarCollapsed(true) })}
    />
  );

  const nativeTerminal = session?.kind === 'native' ? terminals.find((item) => item.id === session.terminalId) ?? terminals.find((item) => item.sessionId === session.id && !isShellTerminal(item)) : undefined;
  const homeCatalogState = { catalog: standInCatalog ?? nativeCatalog, catalogLoading, catalogError: nativeCatalogError };
  /** What every new-conversation composer shares: the project page's. */
  const composerProps = {
    directories: recentDirectories,
    settings: composerSettings,
    backends: homeBackends,
    backendId: homeBackendId,
    profileId: homeProfileId,
    backend,
    profileCatalogs: profileCatalogs?.key === homeProfilesKey ? profileCatalogs.entries : peekedProfiles,
    onBackendChange: chooseBackend,
    onProfileChange: chooseHomeProfile,
    ...homeCatalogState,
    onRetryCatalog: loadCatalog,
    onAgentPickerOpen: () => { void catalog.recheckBackends(remoteHomeServerId); },
    onRefreshCatalog: () => {
      const projectId = project?.id ?? '';
      const profiles = backend?.profiles ?? [];
      if ((projectId || projectlessTasks || Boolean(remoteHomeServerId)) && profiles.length > 1) void catalog.loadProfiles(projectId, homeBackendId, profiles, homeProfilesKey, true, remoteHomeServerId || undefined);
      void loadCatalog();
    },
    busy: creating,
    references,
    sessionReferences,
    referenceSessions: sessions,
    onOpenReferenceSession: openSessionById,
    onReferencesChange: ui.setReferences,
    onCreate: createNative,
    onCreationPersisted: acknowledgeCreation,
    creationRestore,
    pendingCreations,
    onRecoverCreation: recoverCreation,
    onSelectNoProject: projectlessTasks ? selectNoProject : undefined,
    onError: pushError,
    onRememberModel: rememberModel,
  };

  // The 助理's empty state is its page, not the new-session page: its header is the 助理 title row.
  const homeHeader = <WorkbenchHeader center={quickChatProject && !assistantPage && <UnderlineTabs
    value={homeTab}
    onChange={selectHomeTab}
    ariaLabel={t`新建会话`}
    className="h-9"
    options={[
      { value: 'task' as const, label: t`新建任务` },
      ...(quickChatProject ? [{ value: 'chat' as const, label: t`模型对话` }] : []),
    ]}
  />} />;

  const sharedSettingsProps = {
    project: quickChat ? undefined : project,
    settings,
    onClose: closeSettings,
    onSelectSection: selectSettingsSection,
    onSwitchPresentation: switchSettingsPresentation,
    onRefreshBackends: async () => { await refreshBackends(); await loadCatalog(); },
    onSettingsChanged: settingsStore.applySaved,
    onLogout: onLogout ? () => { void nav.navigate(onLogout); } : undefined,
    onError: pushError,
    ...(pendingProviderTarget ? { providerTarget: pendingProviderTarget } : {}),
    onProviderTargetHandled: (token: number) => ui.clearProviderTarget(token),
  };

  let content: ReactNode;
  if (settingsAsPage) {
    content = (
      <SettingsPage
        {...sharedSettingsProps}
        desktop={desktop}
        sidebarCollapsed={desktop && sidebarCollapsed}
        onExpandSidebar={expandSidebar}
        onOpenSidebar={openMobileSidebar}
      />
    );
  } else if (pluginsOpen) {
    content = <PluginsPage availableViewIds={[...sidebarViews, ...sessionViews, ...mainViews].map(view => view.id)} onOpenModels={() => openSettingsAt('providers')} onOpenProviderSettings={(target) => { void nav.navigate(() => { nav.openSettings('providers');
      if (target.kind === 'edit') nav.setSettingsDetail({ kind: 'provider', backendId: target.backendId, profileId: target.profileId });
      else ui.setProviderTarget(target); ui.setMobileSidebar(false); }, { keepUnderlying: true, history: 'push' }); }} commandActions={pluginCommands.actions()} rejectedKeybindings={pluginCommands.rejectedKeybindings} onOpenAppearance={() => openSettingsAt('appearance')} onOpenSettings={openSettingsAt} onOpenTask={openPluginTask} selectedId={pluginId} selectedViewId={pluginViewId} initialTab={pluginDetailTab} projectId={project?.id} sessionId={session?.id}
      onSelect={(id, tab = 'overview') => nav.set({ pluginId: id, pluginViewId: '', pluginDetailTab: tab })}
      onClose={() => nav.back(() => nav.set({ pluginsOpen: false }))}
      onBeforeLeaveChange={nav.registerPluginBeforeLeave}
      sidebarCollapsed={desktop && sidebarCollapsed}
      onOpenSidebar={openMobileSidebar}
      onExpandSidebar={expandSidebar}
      onOpenFeature={(view) => {
        if (mainViews.some((entry) => entry.id === view.id)) { openMainView(view.id); return; }
        void nav.navigate(() => {
          nav.set({ pluginsOpen: false });
          if (view.locations.includes('session-view') && session) { setViewVisible(view.id, true); nav.set({ sessionView: { sessionId: session.id, view: view.id } }); }
          else { ui.set({ panelTab: view.id }); ui.setPanelOpen(true); }
        }, { history: 'push' });
      }} />;
  } else if (extensionsOpen) {
    content = null;
  } else if (statsOpen) {
    content = (
      <StatsPage
        state={statsState}
        sidebarCollapsed={desktop && sidebarCollapsed}
        onStateChange={setStatsState}
        onClose={closeStats}
        onOpenSidebar={openMobileSidebar}
        onExpandSidebar={expandSidebar}
        onOpenSession={openStatsSession}
      />
    );
  } else if (mainViewId) {
    content = (
      <PageScaffold
        column="none"
        divided
        title={activeMainView?.title ?? mainViewId}
        meta={<div ref={setMainViewHeader} className="flex min-w-0 items-center gap-1" />}
        sidebarCollapsed={desktop && sidebarCollapsed}
        onClose={() => nav.back(() => nav.set({ mainViewId: '' }))}
        onOpenSidebar={openMobileSidebar}
        onExpandSidebar={expandSidebar}
        actions={
          <>
            <div ref={setMainViewHeaderActions} className="contents" />
            {activeMainView?.pluginId && (
              <Tip label={t`管理插件`}>
                <Button
                  size="icon-sm"
                  variant="quiet"
                  aria-label={t`管理插件`}
                  onClick={() => { void nav.navigate(() => nav.openPlugins(activeMainView.pluginId!), { history: 'push' }); }}
                >
                  <IconPuzzle />
                </Button>
              </Tip>
            )}
          </>
        }
      >
        <div className="flex h-full min-h-0 flex-col">
          {activeMainView ? <PluginView entry={activeMainView} header={MainViewHeader} headerActions={MainViewHeaderActions} /> : <EmptyState title={t`这个插件视图当前不可用`} />}
        </div>
      </PageScaffold>
    );
  } else if (marksOpen) {
    content = (
      <MarksPage
        projects={projects}
        backends={backends}
        sidebarCollapsed={desktop && sidebarCollapsed}
        onClose={() => nav.back(() => nav.set({ marksOpen: false }))}
        onOpenSidebar={openMobileSidebar}
        onExpandSidebar={expandSidebar}
        onOpenMark={(id) => void openMark(id)}
        onOpenMarkFile={(mark) => void openMark(mark.id).then((moved) => { if (moved && mark.asset?.path) ui.preview(mark.asset.path); })}
      />
    );
  } else if (designOpen) {
    content = (
      <DesignPage
        sidebarCollapsed={desktop && sidebarCollapsed}
        onClose={() => nav.back(() => nav.set({ designOpen: false }))}
        onOpenSidebar={openMobileSidebar}
        onExpandSidebar={expandSidebar}
      />
    );
  } else if (attemptsGroupId) {
    content = (
      <AttemptGroupPage
        groupId={attemptsGroupId}
        findSession={findSession}
        onOpenSession={openSessionById}
        onAdopted={onWorktreeMerged}
        onError={pushError}
        onClose={() => nav.back(() => nav.set({ attemptsGroupId: '' }))}
      />
    );
  } else if (inboxOpen) {
    content = (
      <InboxPage
        sidebarCollapsed={desktop && sidebarCollapsed}
        onClose={() => nav.back(() => nav.set({ inboxOpen: false }))}
        onOpenSidebar={openMobileSidebar}
        onExpandSidebar={expandSidebar}
        onOpenSession={openSessionById}
      />
    );
  } else if (tasksOpen) {
    content = (
      <WorkItemsPage
        projects={regular}
        sessions={sessions}
        backends={backends}
        sidebarCollapsed={desktop && sidebarCollapsed}
        onClose={() => nav.back(() => nav.set({ tasksOpen: false }))}
        onOpenSidebar={openMobileSidebar}
        onExpandSidebar={expandSidebar}
        onOpenSession={openSessionById}
        onStart={startWorkItem}
      />
    );
  } else if (automationsOpen) {
    content = (
      <AutomationsPage
        projects={regular}
        project={project && !project.system ? project : undefined}
        sessions={sessions}
        backends={backends}
        enterBehavior={settings.composerEnterBehavior}
        sidebarCollapsed={desktop && sidebarCollapsed}
        onClose={() => nav.back(() => nav.set({ automationsOpen: false }))}
        onOpenSidebar={openMobileSidebar}
        onExpandSidebar={expandSidebar}
        onOpenSession={openSessionById}
        onError={pushError}
      />
    );
  } else if (councilOpen) {
    content = (
      <CouncilPage
        projects={recentDirectories}
        backends={backends}
        sidebarCollapsed={desktop && sidebarCollapsed}
        onClose={() => nav.back(() => nav.set({ councilOpen: false }))}
        onOpenSidebar={openMobileSidebar}
        onExpandSidebar={expandSidebar}
        onDraftSession={draftSessionWithQuote}
        onOpenTasks={() => openPage('tasks', true)}
        onOpenProviderSettings={() => openSettingsAt('providers')}
      />
    );
  } else if (missingHome) {
    content = <EmptyState title={routeKind === 'project' ? t`项目不可用` : t`会话不可用`} />;
  } else if (selectedSessionId && !session) {
    const ownerServer = serverOfObject(selectedSessionId) || serverOfObject(selectedProjectId);
    const availability = ownerServer ? linkedStatus[ownerServer] : listsState;
    content = availability === 'syncing' ? loadingPanel
      : <EmptyState title={availability === 'fresh' ? t`该会话已不存在` : t`无法连接 Riffet 服务器`} />;
  } else if ((!project && !projectlessTasks && !homeServerId) || (selectedSessionId && !project)) {
    content = <NoProjects onAddProject={() => ui.set({ addProjectOpen: true })} header={homeHeader} />;
  } else if (isModelChatSession && session) {
    content = (
      <SessionFrame sessionId={session.id}>
        <ModelChatSession
          session={session}
          catalog={backend}
          catalogLoading={homeCatalogState.catalogLoading}
          catalogError={nativeCatalogError}
          onRetryCatalog={loadCatalog}
          onSessionChanged={upsertSession}
          onPromoteToAgent={promoteModelChatToAgent}
          onError={pushError}
          renderHeader={renderSessionHeader}
          onOpenSession={openSessionById}
          enterBehavior={settings.composerEnterBehavior}
          panelSlot={customPanelSlot}
          panelChrome={customPanelChrome}
        />
      </SessionFrame>
    );
  } else if (session?.kind === 'native') {
    // The frame stays across conversations; `SessionFrame` mounts each one afresh under its id.
    content = (
      <SessionFrame sessionId={session.id}>
        <NativeSession
          session={session}
          {...(focusMessage?.sessionId === session.id ? { focus: focusMessage.focus } : {})}
          initialRun={nativeRunSeed?.sessionId === session.id ? nativeRunSeed.run : undefined}
          terminal={nativeTerminal}
          root={project?.cwd}
          reopening={startingNativeId === session.id}
          sendingInitial={false}
          catalog={nativeCatalog}
          {...(currentCatalog?.entry.continuations ? { continuations: currentCatalog.entry.continuations } : {})}
          backendCapabilities={backend?.capabilities}
          catalogLoading={homeCatalogState.catalogLoading}
          catalogError={nativeCatalogError}
          onRetryCatalog={loadCatalog}
          onReopen={() => void reopenNative(session)}
          onTerminalChanged={upsertTerminal}
          onSessionChanged={upsertSession}
          {...(serverOfObject(session.id) ? {} : { onRememberModel: (model: string) => settingsStore.remember(sessionBackend(session), { model, ...(session.backendProfileId ? { profileId: session.backendProfileId } : {}) }) })}
          onError={pushError}
          notificationsEnabled={settings.notifications === true}
          enterBehavior={settings.composerEnterBehavior}
          runningBehavior={settings.composerRunningBehavior}
          sendLaterEnabled={settings.composerSendLater ?? SETTING_DEFAULTS.composerSendLater}
          sessionReferences={sessionReferences}
          referenceSessions={sessions}
          referenceProjects={projects}
          references={references}
          onReferencesChange={ui.setReferences}
          onOpenPath={ui.preview}
          renderHeader={renderSessionHeader}
          onLaunched={openLaunched}
          backends={backends}
          findSession={findSession}
          onOpenSession={openSessionById}
          onAttemptAdopted={onWorktreeMerged}
          onOpenAttemptGroup={openAttemptGroup}
          {...(sessionView?.sessionId === session.id ? { initialView: sessionView.view } : {})}
          onViewChange={(view) => nav.set({ sessionView: { sessionId: session.id, view } })}
        />
      </SessionFrame>
    );
  } else {
    const homeChatTokenBreakdown = {
      systemTokens: homeChatConfig.bareMode ? 0 : estimateTextTokens(homeChatConfig.systemPrompt),
      pinnedDocsTokens: homeChatDocs.filter((doc) => doc.pinned).reduce((sum, doc) => sum + (doc.tokens || estimateTextTokens(doc.text)), 0),
      summaryTokens: 0,
      historyTokens: 0,
      totalTokens: (homeChatConfig.bareMode ? 0 : estimateTextTokens(homeChatConfig.systemPrompt))
        + homeChatDocs.filter((doc) => doc.pinned).reduce((sum, doc) => sum + (doc.tokens || estimateTextTokens(doc.text)), 0),
      budget: homeChatConfig.contextBudget,
      includedTurnIds: [],
      droppedTurnIds: [],
    };
    const homeChatProtocol = inferModelProtocol(
      homeChatModel
      || recentModel
      || (settings.auxiliaryModels?.chat
        ? `${settings.auxiliaryModels.chat.backendId}:${settings.auxiliaryModels.chat.profileId}:${settings.auxiliaryModels.chat.model}`
        : undefined),
    );
    content = (
      <>
      <NewSessionHome
        {...composerProps}
        serverId={homeServerId}
        serverOptions={homeServerOptions}
        onSelectServer={selectHomeServer}
        onOpenLinksSettings={() => openSettingsAt('links')}
        backendId={quickChat ? 'chat' : homeBackendId}
        profileId={quickChat ? undefined : homeProfileId}
        profileCatalogs={quickChat ? undefined : composerProps.profileCatalogs}
        recentModel={recentModel}
        project={project}
        member={activeMember}
        onOpenMemberConfig={activeMember ? () => setEditingMemberId(activeMember.id) : undefined}
        referenceProjectId={quickChat ? taskProjectId ?? '' : project?.id ?? ''}
        sessions={sessions.filter((item) => project ? item.projectId === project.id : projects.some((target) => target.id === item.projectId && target.system === 'task-workspace'))}
        onSelectProject={selectProject}
        onChooseDirectory={() => void chooseSessionDirectory(homeServerId)}
        onOpenDirectory={(path) => void startSessionInDirectory(path)}
        onCreateWorktree={project && !project.system ? () => void startIsolatedDirectory() : undefined}
        isolating={creatingWorktree}
        onOpenShell={() => void openShell()}
        onAttemptsStarted={onAttemptsStarted}
        onOpenAttemptGroup={openAttemptGroup}
        onSelectSession={selectSession}
        onSessionAction={onSessionAction}
        header={homeHeader}
        {...(quickChat ? {
          modelChatConfig: homeChatConfig,
          modelChatDocs: homeChatDocs,
          onUpdateModelChatConfig: updateHomeChatConfig,
          onOpenModelChatPanel: openHomeChatInspector,
          onActiveModelChange: setHomeChatModel,
          onCreate: async (input) => {
            const ok = await createNative(input);
            if (ok) {
              setHomeChatConfig({ ...MODEL_CHAT_DEFAULT_CONFIG });
              setHomeChatDocs([]);
            }
            return ok;
          },
        } : {})}
      />
      {isModelChatHome && !anyPageOpen && customPanelSlot && createPortal(
        <ModelChatInspector
          hideWire
          tab={homeInspectorTab}
          onTabChange={setHomeInspectorTab}
          chrome={customPanelChrome}
          config={homeChatConfig}
          protocol={homeChatProtocol}
          pinnedDocs={homeChatDocs}
          summary=""
          tokenBreakdown={homeChatTokenBreakdown}
          turns={[]}
          nodes={[]}
          models={nativeCatalog}
          selectedWireId={undefined}
          onSelectWireId={() => undefined}
          wireCache={{}}
          wireLoadingId={undefined}
          onLoadWire={async () => undefined}
          onUpdateConfig={updateHomeChatConfig}
          onSetTurnFlags={async () => undefined}
        />,
        customPanelSlot,
      )}
      </>
    );
  }

  const renderWorkspaceSession = (targetSession: Session, _pane: WorkspacePane, isActivePane: boolean, isRightmostPane: boolean) => {
    const targetProject = projects.find((item) => item.id === targetSession.projectId);
    const targetQuickChat = targetSession.backendId === 'chat' || isQuickChatProject(targetProject);
    const targetServerId = serverOfObject(targetSession.id) ?? '';
    const targetBackends = (targetServerId ? remoteBackendsMap[targetServerId] : undefined) ?? backends;
    const targetBackendId = sessionBackend(targetSession);
    const isPrimaryCatalog = catalogSession?.id === targetSession.id;
    const peekedTargetEntry = isPrimaryCatalog
      ? currentCatalog?.entry
      : catalog.peek({
          projectId: targetSession.projectId,
          sessionId: targetSession.id,
          backendId: targetBackendId,
          profileId: targetSession.backendProfileId,
          ...(targetServerId ? { serverId: targetServerId } : {}),
        });
    const targetBackend = peekedTargetEntry ?? targetBackends.find((entry) => entry.backendId === targetBackendId);
    const targetModels = peekedTargetEntry ? peekedTargetEntry.models : (targetBackend?.models ?? []);
    const targetContinuations = peekedTargetEntry?.continuations;
    const targetCatalogLoading = isPrimaryCatalog ? homeCatalogState.catalogLoading : false;
    const targetCatalogError = isPrimaryCatalog ? nativeCatalogError : '';
    const targetRetryCatalog = () => {
      if (isPrimaryCatalog) {
        loadCatalog();
        return;
      }
      void catalog.load({
        projectId: targetSession.projectId,
        sessionId: targetSession.id,
        backendId: targetBackendId,
        profileId: targetSession.backendProfileId,
        ...(targetServerId ? { serverId: targetServerId } : {}),
        key: `${targetServerId}@${targetSession.projectId}:${targetSession.id}:${targetBackendId}:${targetSession.backendProfileId ?? 'default'}:${targetSession.nativeSessionId ?? ''}`,
      });
    };
    const targetTerminal = targetSession.kind === 'native'
      ? terminals.find((item) => item.id === targetSession.terminalId) ?? terminals.find((item) => item.sessionId === targetSession.id && !isShellTerminal(item))
      : undefined;
    const headerKey = `${targetSession.id}:${targetSession.projectId}:${isRightmostPane ? '1' : '0'}`;
    let targetHeader = paneHeaderRenderers.current.get(headerKey);
    if (!targetHeader) {
      if (paneHeaderRenderers.current.size >= 8) paneHeaderRenderers.current.clear();
      targetHeader = (slots: HeaderSlots) => (
        <WorkbenchHeader sessionId={targetSession.id} projectId={targetSession.projectId} hidePanelToggle={!isRightmostPane} slots={slots} />
      );
      paneHeaderRenderers.current.set(headerKey, targetHeader);
    }
    if (targetQuickChat) {
      return (
        <SessionFrame sessionId={targetSession.id}>
          <ModelChatSession
            session={targetSession}
            catalog={targetBackend}
            catalogLoading={targetCatalogLoading}
            catalogError={targetCatalogError}
            onRetryCatalog={targetRetryCatalog}
            onSessionChanged={upsertSession}
            onPromoteToAgent={promoteModelChatToAgent}
            onError={pushError}
            renderHeader={targetHeader}
            paneActive={isActivePane}
            onOpenSession={openSessionById}
            enterBehavior={settings.composerEnterBehavior}
            panelSlot={isActivePane ? customPanelSlot : null}
            panelChrome={customPanelChrome}
          />
        </SessionFrame>
      );
    }
    if (targetSession.kind !== 'native') {
      return <NoProjects onAddProject={() => ui.set({ addProjectOpen: true })} header={homeHeader} />;
    }
    const targetReferences = referencesBySession[targetSession.id] ?? [];
    const targetAssistant = isAssistantProject(targetProject);
    return (
      <SessionFrame sessionId={targetSession.id}>
        <NativeSession
          session={targetSession}
          {...(focusMessage?.sessionId === targetSession.id ? { focus: focusMessage.focus } : {})}
          initialRun={nativeRunSeed?.sessionId === targetSession.id ? nativeRunSeed.run : undefined}
          terminal={targetTerminal}
          root={targetProject?.cwd}
          reopening={startingNativeId === targetSession.id}
          sendingInitial={false}
          catalog={targetModels}
          {...(targetContinuations ? { continuations: targetContinuations } : {})}
          backendCapabilities={targetBackend?.capabilities}
          catalogLoading={targetCatalogLoading}
          catalogError={targetCatalogError}
          onRetryCatalog={targetRetryCatalog}
          onReopen={() => void reopenNative(targetSession)}
          onTerminalChanged={upsertTerminal}
          onSessionChanged={upsertSession}
          {...(targetServerId ? {} : { onRememberModel: (model: string) => settingsStore.remember(targetBackendId, { model, ...(targetSession.backendProfileId ? { profileId: targetSession.backendProfileId } : {}) }) })}
          onError={pushError}
          notificationsEnabled={settings.notifications === true}
          enterBehavior={settings.composerEnterBehavior}
          runningBehavior={settings.composerRunningBehavior}
          sendLaterEnabled={settings.composerSendLater ?? SETTING_DEFAULTS.composerSendLater}
          sessionReferences={sessionReferences}
          referenceSessions={sessions}
          referenceProjects={projects}
          references={targetReferences}
          onReferencesChange={(next) => ui.setReferencesFor(targetSession.id, next)}
          onOpenPath={(path: string, line?: number) => {
            if (workspaceMultiPane) {
              workspace.openFile({ projectId: targetSession.projectId, sessionId: targetSession.id, path, line, view: 'code' });
            } else ui.preview(path, line);
          }}
          {...(targetAssistant ? {} : {
            onOpenOutputDiff: (output) => {
              const file = {
                projectId: targetSession.projectId,
                sessionId: targetSession.id,
                path: output.path,
                preferSession: output.hasSnapshotDiff === true,
                outsideProject: output.outsideProject === true,
              };
              if (workspaceMultiPane) workspace.openFile({ ...file, view: 'diff', diffScope: file.preferSession ? 'session' : 'git' });
              else setOutputDiff(file);
            },
            onOpenFollowDiff: () => workspace.openReview({ split: true }),
          })}
          paneActive={isActivePane}
          renderHeader={targetHeader}
          onLaunched={openLaunched}
          backends={targetBackends}
          findSession={findSession}
          onOpenSession={openSessionById}
          onAttemptAdopted={onWorktreeMerged}
          onOpenAttemptGroup={openAttemptGroup}
          {...(sessionView?.sessionId === targetSession.id ? { initialView: sessionView.view } : {})}
          onViewChange={(view) => nav.set({ sessionView: { sessionId: targetSession.id, view } })}
        />
      </SessionFrame>
    );
  };

  const renderHomeContent = () => {
    if (!project && !projectlessTasks && !homeServerId) {
      return <NoProjects onAddProject={() => ui.set({ addProjectOpen: true })} header={homeHeader} />;
    }
    const homeChatTokenBreakdown = {
      systemTokens: homeChatConfig.bareMode ? 0 : estimateTextTokens(homeChatConfig.systemPrompt),
      pinnedDocsTokens: homeChatDocs.filter((doc) => doc.pinned).reduce((sum, doc) => sum + (doc.tokens || estimateTextTokens(doc.text)), 0),
      summaryTokens: 0,
      historyTokens: 0,
      totalTokens: (homeChatConfig.bareMode ? 0 : estimateTextTokens(homeChatConfig.systemPrompt))
        + homeChatDocs.filter((doc) => doc.pinned).reduce((sum, doc) => sum + (doc.tokens || estimateTextTokens(doc.text)), 0),
      budget: homeChatConfig.contextBudget,
      includedTurnIds: [],
      droppedTurnIds: [],
    };
    const homeChatProtocol = inferModelProtocol(
      homeChatModel
      || recentModel
      || (settings.auxiliaryModels?.chat
        ? `${settings.auxiliaryModels.chat.backendId}:${settings.auxiliaryModels.chat.profileId}:${settings.auxiliaryModels.chat.model}`
        : undefined),
    );
    return (
      <>
      <NewSessionHome
        {...composerProps}
        serverId={homeServerId}
        serverOptions={homeServerOptions}
        onSelectServer={selectHomeServer}
        onOpenLinksSettings={() => openSettingsAt('links')}
        backendId={quickChat ? 'chat' : homeBackendId}
        profileId={quickChat ? undefined : homeProfileId}
        profileCatalogs={quickChat ? undefined : composerProps.profileCatalogs}
        recentModel={recentModel}
        project={project}
        member={activeMember}
        onOpenMemberConfig={activeMember ? () => setEditingMemberId(activeMember.id) : undefined}
        referenceProjectId={quickChat ? taskProjectId ?? '' : project?.id ?? ''}
        sessions={sessions.filter((item) => project ? item.projectId === project.id : projects.some((target) => target.id === item.projectId && target.system === 'task-workspace'))}
        onSelectProject={selectProject}
        onChooseDirectory={() => void chooseSessionDirectory(homeServerId)}
        onOpenDirectory={(path) => void startSessionInDirectory(path)}
        onCreateWorktree={project && !project.system ? () => void startIsolatedDirectory() : undefined}
        isolating={creatingWorktree}
        onOpenShell={() => void openShell()}
        onAttemptsStarted={onAttemptsStarted}
        onOpenAttemptGroup={openAttemptGroup}
        onSelectSession={selectSession}
        onSessionAction={onSessionAction}
        header={homeHeader}
        {...(quickChat ? {
          modelChatConfig: homeChatConfig,
          modelChatDocs: homeChatDocs,
          onUpdateModelChatConfig: updateHomeChatConfig,
          onOpenModelChatPanel: openHomeChatInspector,
          onActiveModelChange: setHomeChatModel,
          onCreate: async (input) => {
            const ok = await createNative(input);
            if (ok) {
              setHomeChatConfig({ ...MODEL_CHAT_DEFAULT_CONFIG });
              setHomeChatDocs([]);
            }
            return ok;
          },
        } : {})}
      />
      {isModelChatHome && !anyPageOpen && customPanelSlot && createPortal(
        <ModelChatInspector
          hideWire
          tab={homeInspectorTab}
          onTabChange={setHomeInspectorTab}
          chrome={customPanelChrome}
          config={homeChatConfig}
          protocol={homeChatProtocol}
          pinnedDocs={homeChatDocs}
          summary=""
          tokenBreakdown={homeChatTokenBreakdown}
          turns={[]}
          nodes={[]}
          models={nativeCatalog}
          selectedWireId={undefined}
          onSelectWireId={() => undefined}
          wireCache={{}}
          wireLoadingId={undefined}
          onLoadWire={async () => undefined}
          onUpdateConfig={updateHomeChatConfig}
          onSetTurnFlags={async () => undefined}
        />,
        customPanelSlot,
      )}
      </>
    );
  };

  const showMemberShell = Boolean(activeMember && !missingHome && !anyPageOpen && project);
  const desktopMemberSessionsOpen = showMemberShell && desktop && (memberSessionsPref ?? (activeMember!.sessionMode === 'fresh' || activeMemberSessions.length > 1));

  const mainContent = useWorkspaceCanvas ? (
    <WorkspaceCanvas
      onSplitDirection={setSplitDirection}
      usesOuterStrip={stripTabs}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={expandSidebar}
      onNewSession={newSession}
      renderSession={renderWorkspaceSession}
      renderHome={() => renderHomeContent()}
      onError={pushError}
    />
  ) : showMemberShell && activeMember ? (
    <div className="flex min-h-0 min-w-0 flex-1">
      {desktopMemberSessionsOpen && (
        <MemberSessionSidebar
          member={activeMember}
          sessions={activeMemberSessions}
          allSessions={sessions}
          teamMembers={teamMembers}
          owner={owner}
          activeSessionId={session?.id ?? ''}
          onSelectSession={selectSession}
          onNewSession={() => openNewMemberSession(activeMember)}
          onCollapse={() => ui.set({ memberSessionsOpen: false })}
        />
      )}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {content}
      </div>
      {!desktop && (
        <MemberSessionSheet
          open={mobileMemberSessions}
          onOpenChange={(open) => ui.set({ mobileMemberSessions: open })}
          member={activeMember}
          sessions={activeMemberSessions}
          allSessions={sessions}
          teamMembers={teamMembers}
          owner={owner}
          activeSessionId={session?.id ?? ''}
          onSelectSession={selectSession}
          onNewSession={() => openNewMemberSession(activeMember)}
        />
      )}
    </div>
  ) : content;

  const shownTab = () => shownView(sidebarViews, ui.get().panelTab)?.id;
  const panelShows = (tab: string) => ui.get().panelOpen && shownTab() === tab;
  const composerShown = !attemptsGroupId && !pageOpen && Boolean(project) && !session?.archivedAt;
  /** Built when the palette opens, so the labels describe the workbench as it is then. */
  const paletteActions = (): PaletteAction[] => [
    { id: 'new-session', label: t`新建会话`, keywords: 'new conversation', icon: <IconMessageCirclePlus className="size-4 shrink-0 text-fg-3" />, run: newSession },
    ...(assistantProject ? [{ id: 'open-assistant', label: t`打开个人助理`, keywords: 'assistant', icon: <IconBot className="size-4 shrink-0 text-fg-3" />, run: openAssistant }] : []),
    // i18n-ignore: search keywords in both languages, not interface text
    { id: 'open-stats', label: t`打开统计`, keywords: 'stats statistics 统计 用量', icon: <IconChartColumn className="size-4 shrink-0 text-fg-3" />, run: () => openPage('stats') },
    // i18n-ignore: search keywords in both languages, not interface text
    ...(workItemsSupported ? [{ id: 'open-work-items', label: t`打开任务看板`, keywords: 'tasks board kanban inbox 任务 看板 收件箱', icon: <IconSquareKanban className="size-4 shrink-0 text-fg-3" />, run: () => openPage('tasks') }] : []),
    // i18n-ignore: search keywords in both languages, not interface text
    { id: 'open-automations', label: t`打开自动化`, keywords: 'automations templates schedules cron 模板 定时', icon: <IconCalendarClock className="size-4 shrink-0 text-fg-3" />, run: () => openPage('automations') },
    // i18n-ignore: search keywords in both languages, not interface text
    { id: 'open-council', label: t`打开模型协作`, keywords: 'council debate prism insight 模型协作 讨论 辩论 审阅', icon: <IconMessagesSquare className="size-4 shrink-0 text-fg-3" />, run: () => openPage('council') },
    // i18n-ignore: search keywords in both languages, not interface text
    { id: 'open-marks', label: t`打开收藏夹`, keywords: 'marks bookmarks highlights saved 收藏 收藏夹 高亮 书签', icon: <IconBookmark className="size-4 shrink-0 text-fg-3" />, run: () => openPage('marks') },
    { id: 'open-plugins', label: t`管理插件`, keywords: 'plugins install packages', icon: <IconPuzzle className="size-4 shrink-0 text-fg-3" />, run: () => openPage('plugins') },
    ...mainViews.map((view) => {
      const Icon = viewIcon(view);
      return { id: `open-view:${view.id}`, label: view.title, keywords: `plugin view ${view.id} ${view.title}`, icon: <Icon className="size-4 shrink-0 text-fg-3" />, run: () => openMainView(view.id) };
    }),
    // i18n-ignore: search keywords in both languages, not interface text
    { id: 'open-extensions', label: t`打开扩展管理`, keywords: 'extensions skills mcp plugins hooks rules commands 拓展 扩展 管理', icon: <IconWrench className="size-4 shrink-0 text-fg-3" />, run: () => openPage('extensions') },
    // i18n-ignore: search keywords in both languages, not interface text
    { id: 'toggle-sidebar', label: desktop ? (sidebarCollapsed ? t`展开侧栏` : t`收起侧栏`) : t`打开侧栏`, keywords: 'sidebar 侧栏', icon: <IconPanelLeft className="size-4 shrink-0 text-fg-3" />, run: () => { if (desktop) ui.setSidebarCollapsed((value) => !value); else ui.setMobileSidebar((value) => !value); } },
    // i18n-ignore: search keywords in both languages, not interface text
    ...(quickChat || isAssistantProject(project) ? [] : [{ id: 'toggle-terminal', label: ui.get().dockOpen ? t`隐藏终端` : t`显示终端`, keywords: 'terminal 终端', icon: <IconTerminal className="size-4 shrink-0 text-fg-3" />, run: () => { void nav.navigate(() => ui.setDockOpen((value) => !value)); } }]),
    ...(project && !quickChat && !pageOpen ? [
      // i18n-ignore: search keywords in both languages, not interface text
      ...(sidebarViews.some((view) => view.id === 'changes') ? [{ id: 'toggle-changes', label: panelShows('changes') ? t`收起变更面板` : t`打开变更面板`, keywords: 'git diff changes panel 变更 改动 差异', icon: <IconGitCompare className="size-4 shrink-0 text-fg-3" />, run: () => togglePanelTab(ui, 'changes', shownTab()) }] : []),
      // i18n-ignore: search keywords in both languages, not interface text
      ...(sidebarViews.some((view) => view.id === 'files') ? [{ id: 'toggle-files', label: panelShows('files') ? t`收起文件面板` : t`打开文件面板`, keywords: 'files explorer panel 文件 目录', icon: <IconFolder className="size-4 shrink-0 text-fg-3" />, run: () => togglePanelTab(ui, 'files', shownTab()) }] : []),
    ] : []),
    // i18n-ignore: search keywords in both languages, not interface text
    ...(!pageOpen && !attemptsGroupId && !session?.archivedAt && runnerFits() ? [{ id: 'open-runner', label: t`黑马跑酷`, keywords: 'game runner horse dino 游戏 小游戏 跑酷 黑马', icon: <BrandMark forceDefault className="size-4 shrink-0 text-fg-3" />, takesFocus: true, run: () => openRunner() }] : []),
    // i18n-ignore: search keywords in both languages, not interface text
    { id: 'toggle-color-mode', label: t`切换浅色 / 深色`, keywords: 'theme dark light appearance 主题 明暗 深色 浅色', icon: <IconMoon className="size-4 shrink-0 text-fg-3" />, run: () => setThemeMode(document.documentElement.classList.contains('dark') ? 'light' : 'dark') },
    ...(desktop && !anyPageOpen && !assistantPage ? [
      // i18n-ignore: search keywords in both languages, not interface text
      { id: 'pane-split', label: t`分屏打开当前标签`, keywords: 'split pane right bottom 分屏 拆分 窗格 上下 左右', icon: <IconColumns2 className="size-4 shrink-0 text-fg-3" />, run: () => workspace.splitCurrent() },
      ...(workspaceMultiPane ? (() => {
        const mainEl = document.querySelector<HTMLElement>('[data-workspace-orientation]');
        const width = mainEl?.clientWidth ?? window.innerWidth;
        const height = mainEl?.clientHeight ?? window.innerHeight;
        const currentOrientation = resolveSplitOrientation(workspace.get().splitOrientation, width, height);
        const isVertical = currentOrientation === 'vertical';
        const canToggle = isVertical
          ? width >= WORKSPACE_PANE_BUDGET.minPaneWidthPx * 2
          : height >= WORKSPACE_PANE_BUDGET.minPaneHeightPx * 2;
        return [
          ...(canToggle ? [
            // i18n-ignore: search keywords in both languages, not interface text
            { id: 'pane-toggle-orientation', label: isVertical ? t`切换为左右分屏` : t`切换为上下分屏`, keywords: 'split orientation vertical horizontal portrait landscape 分屏 方向 上下 左右 竖屏 横屏', icon: isVertical ? <IconColumns2 className="size-4 shrink-0 text-fg-3" /> : <IconRows2 className="size-4 shrink-0 text-fg-3" />, run: () => workspace.toggleSplitOrientation(currentOrientation) },
          ] : []),
          ...(workspace.get().splitOrientation !== 'auto' ? [
            // i18n-ignore: search keywords in both languages, not interface text
            { id: 'pane-reset-orientation', label: t`分屏方向：跟随窗口`, keywords: 'split orientation auto reset portrait landscape 分屏 自动 方向 竖屏', icon: <IconColumns2 className="size-4 shrink-0 text-fg-3" />, run: () => workspace.setSplitOrientation('auto') },
          ] : []),
        ];
      })() : []),
      // i18n-ignore: search keywords in both languages, not interface text
      { id: 'open-follow-diff', label: t`并排跟随会话改动`, keywords: 'follow diff review outputs 联动 审阅 产出 差异 跟随', icon: <IconGitCompare className="size-4 shrink-0 text-fg-3" />, run: () => workspace.openFollowDiff({ split: true }) },
    ] : []),
    // i18n-ignore: search keywords in both languages, not interface text
    ...(session && !session.archivedAt ? [{ id: 'focus-composer', label: t`聚焦输入框`, keywords: 'composer input focus 输入 消息', icon: <IconPencilLine className="size-4 shrink-0 text-fg-3" />, takesFocus: true, run: () => {
      const scope = (activeSessionPaneId ? document.querySelector(`[data-pane-id="${activeSessionPaneId}"]`) : null) ?? document;
      scope.querySelector<HTMLTextAreaElement>('textarea[data-composer-input]')?.focus();
    } }] : []),
    // Opens the composer's model list; `ModelPicker` has no handle on it other than its trigger.
    // i18n-ignore: search keywords in both languages, not interface text
    ...(composerShown ? [{ id: 'choose-model', label: t({ message: '选择模型', context: 'workbench-choose-model-action' }), keywords: 'model 模型 切换', icon: <IconBrain className="size-4 shrink-0 text-fg-3" />, takesFocus: true, run: () => {
      const scope = (activeSessionPaneId ? document.querySelector(`[data-pane-id="${activeSessionPaneId}"]`) : null) ?? document.querySelector('main') ?? document;
      const trigger = scope.querySelector<HTMLButtonElement>('button[data-model-picker]:not(:disabled)');
      trigger?.focus();
      trigger?.click();
    } }] : []),
    // i18n-ignore: search keywords in both languages, not interface text
    ...(session && ['starting', 'running', 'waiting'].includes(session.state) ? [{ id: 'stop-run', label: t`停止当前运行`, keywords: 'stop cancel interrupt 停止 中断', icon: <IconSquare className="size-4 shrink-0 text-fg-3" />, run: () => { if (!sendSessionCommand(session.id, 'stop')) void api.cancelSession(session.id).catch((error) => pushError(errorMessage(error, t({ message: '无法停止', context: 'workbench-stop-failed' })))); } }] : []),
    // i18n-ignore: search keywords in both languages, not interface text
    ...(session ? [{ id: 'archive-session', label: session.archivedAt ? t`恢复当前会话` : t`归档当前会话`, keywords: 'archive restore 归档 恢复', icon: <IconArchive className="size-4 shrink-0 text-fg-3" />, run: () => void sessionAction(session, 'archive') }] : []),
    ...pluginCommands.actions(),
    { id: 'open-settings', label: t`打开设置`, keywords: 'settings preferences', icon: <IconSettings className="size-4 shrink-0 text-fg-3" />, run: () => openSettingsAt() },
    // The palette and the settings navigation list the same pages, matching section keywords too.
    // i18n-ignore: search keywords in both languages, not interface text
    ...settingsSections.map(({ id, label, keywords, icon: Icon }) => ({ id: `settings:${id}`, label: t`设置：${label}`, keywords: `settings 设置 ${label} ${keywords}`, icon: <Icon className="size-4 shrink-0 text-fg-3" />, run: () => openSettingsAt(id) })),
  ];

  // Phones already show the panel over the whole screen, so fullscreen is a desktop affordance.
  const panelMaximized = panelFullscreen && desktop;
  const peeking = sidebarPeek.peek;
  // The first-run guide stands in for the whole window until it is finished or skipped (patterns §1.5).
  if (firstRun.open) return <Onboarding loadBootstrap={loadBootstrap} onSelectProject={selectProject} onSelectNoProject={selectNoProject} onFinish={firstRun.finish} />;
  return (
    // Clip, not hide: the context panel and sidebar wait off-screen before they slide in, and a
    // hidden overflow still scrolls, so a `scrollIntoView` inside them would shove the whole window.
    <div className={cn('workbench-viewport relative flex h-dvh overflow-clip text-fg', desktop ? 'bg-canvas' : 'bg-bg')}>
      <AppearanceBackdrop placement="underlay" />
      {desktop && (
        // ⌘B reserves the sidebar's room in one layout pass and slides the sidebar over it, like the
        // context panel: animating this width reflowed the conversation every frame and crossed the
        // session's own layout step mid-way. The conversation slides its columns to the new axis
        // itself (`useSessionLayout`).
        <aside
          className={cn('shrink-0', sidebarCollapsed ? 'w-0' : 'w-(--sidebar-w)')}
          aria-hidden={(sidebarCollapsed && !peeking) || undefined}
          inert={sidebarCollapsed && !peeking}
        >
          <div
            ref={sidebarPeek.panelRef}
            {...(peeking ? sidebarPeek.panelProps : {})}
            className={cn(
              'flex w-(--sidebar-w)',
              peeking
                ? 'fixed inset-y-2 left-2 z-(--z-panel) overflow-hidden rounded-xl bg-canvas shadow-peek animate-in fade-in-0 slide-in-from-left-3 duration-[var(--duration-base)] ease-[var(--ease-decelerate)]'
                : cn('absolute inset-y-0 left-0 z-(--z-panel) transition-[translate] duration-[var(--duration-slow)] ease-out-soft', sidebarCollapsed ? '-translate-x-full bg-canvas' : 'translate-x-0', leavingPeek && 'transition-none'),
            )}
          >
            {settingsAsPage ? (
              <SettingsSidebar
                section={settingsSection}
                onSelect={(next) => void selectSettingsSection(next)}
                onClose={closeSettings}
                {...(sidebarCollapsed ? { onPin: () => ui.setSidebarCollapsed(false) } : { onCollapse: () => ui.setSidebarCollapsed(true) })}
              />
            ) : sidebar(false)}
            {!sidebarCollapsed && !peeking && (
              <ResizeHandle
                axis="x"
                grow={1}
                value={sidebarWidth}
                min={SIDEBAR_MIN}
                // A docked context panel keeps its place: the sidebar stops before the window would
                // have to turn the panel into an overlay.
                max={() => {
                  const { panelOpen, panelWidth } = ui.get();
                  const docked = wide && panelOpen && !pageOpen && (!quickChat || usesModelChatPanel);
                  return Math.min(sidebarMaxWidth(), docked ? window.innerWidth - panelDockMinWidth(0, panelWidth) : Infinity);
                }}
                label={t`调整侧栏宽度`}
                onPreview={(width) => paintPaneWidth('sidebar', width)}
                onChange={(width) => ui.set({ sidebarWidth: width })}
                onReset={() => ui.set({ sidebarWidth: SIDEBAR_DEFAULT })}
                onCollapse={() => {
                  ui.setSidebarCollapsed(true);
                  // It slides away at the drag's minimum, then takes back its width out of sight.
                  window.setTimeout(() => paintPaneWidth('sidebar', ui.get().sidebarWidth), 300);
                }}
                // Level with the conversation's card, not the window's edges.
                className={cn('absolute bottom-2 -right-1 w-2', stripTabs ? 'top-11' : 'top-2')}
              />
            )}
          </div>
        </aside>
      )}
      {desktop && sidebarCollapsed && <div aria-hidden className="fixed inset-y-0 left-0 z-(--z-panel) w-2" {...sidebarPeek.edgeProps} />}
      {!desktop && (
        <MobileSidebar open={mobileSidebar} onOpenChange={ui.setMobileSidebar}>
          {sidebar(true)}
        </MobileSidebar>
      )}

      <SidebarPeekTrigger.Provider value={desktop && sidebarCollapsed ? sidebarPeek.triggerProps : null}>
      <TabChromeContext.Provider value={tabChrome}>
      {/* Stay unpositioned so PanelHost's absolute frame sizes against .workbench-viewport (and animates with the sidebar). */}
      <div className="flex min-w-0 flex-1 flex-col">
      {stripTabs && (
        // Stats, tasks, marks and extensions carry their own expand button under the strip.
        <TabBar variant="strip" activeId={anyPageOpen || assistantPage ? '' : session?.id ?? ''} sidebarCollapsed={sidebarCollapsed && !pageOpen} onExpandSidebar={expandSidebar} onNewSession={newSession} actionsRef={setTabActions} />
      )}
      <div className="flex min-h-0 min-w-0 flex-1">
      <main
        className={cn('relative flex min-w-0 flex-1 flex-col', desktop && 'mb-2 mr-2 overflow-hidden rounded-xl bg-card', desktop && !stripTabs && 'mt-2', desktop && sidebarCollapsed && 'ml-2')}
        aria-hidden={panelMaximized || undefined}
        inert={panelMaximized}
      >
        {tabbed && tabStyle === 'inline' && !anyPageOpen && !assistantPage && !useWorkspaceCanvas && (
          <TabBar variant="inline" activeId={session?.id ?? ''} sidebarCollapsed={sidebarCollapsed} onExpandSidebar={expandSidebar} onNewSession={newSession} actionsRef={setTabActions} />
        )}
        {/* Scoped to the conversation/home region so a bad row cannot take the sidebar or the
            terminal dock down with it, and so switching sessions clears the failure. */}
        {extensionsMounted && <div className={cn('min-h-0 flex-1 flex-col', extensionsOpen && !settingsAsPage ? 'flex' : 'hidden')} aria-hidden={(!extensionsOpen || settingsAsPage) || undefined} inert={!extensionsOpen || settingsAsPage}>
          <ErrorBoundary resetKey={String(extensionsOpen)}><Suspense fallback={loadingPanel}><ExtensionsPage
            active={extensionsOpen}
            projects={extensionProjects}
            backends={backends}
            initialBackend={catalogBackendId}
            focus={extensionsFocus}
            sidebarCollapsed={desktop && sidebarCollapsed}
            onClose={() => nav.back(nav.closeExtensions)}
            onOpenSidebar={openMobileSidebar}
            onExpandSidebar={expandSidebar}
            onError={pushError}
            onBeforeLeaveChange={nav.registerBeforeLeave}
          /></Suspense></ErrorBoundary>
        </div>}
        <ErrorBoundary resetKey={`${project?.id ?? ''}:${session?.id ?? ''}`}>
          <Suspense fallback={loadingPanel}>{mainContent}</Suspense>
        </ErrorBoundary>
        <DockHost mode="desktop" show={desktop && Boolean(project) && !pageOpen && !quickChat && !isAssistantProject(project)} onCreate={createShell} onChanged={upsertTerminal} onClose={(terminal) => void closeTerminal(terminal)} onError={pushError} />
      </main>

      <SplitDirectionContext.Provider value={useWorkspaceCanvas ? splitDirection : undefined}>
        <PanelHost
          project={project}
          sessionId={session?.id}
          desktop={desktop}
          wide={wide}
          pageOpen={pageOpen || (quickChat && !usesModelChatPanel)}
          belowTabStrip={stripTabs}
          splitActive={workspaceMultiPane}
          customPanel={modelChatPanelConfig}
          onReference={addReference}
          onOpenWorktree={(path) => void openWorktreeProject(path)}
          onWorktreeMerged={onWorktreeMerged}
          onError={pushError}
        />
        {useWorkspaceCanvas && outputDiff && outputDiff.sessionId === selectedSessionId && (
          <FileDiffDialog {...outputDiff} onOpenPath={ui.preview} onClose={() => setOutputDiff(undefined)} />
        )}
      </SplitDirectionContext.Provider>
      </div>
      </div>
      </TabChromeContext.Provider>
      </SidebarPeekTrigger.Provider>
      <DockHost mode="mobile" show={!desktop && Boolean(project) && !pageOpen && !quickChat && !isAssistantProject(project)} onCreate={createShell} onChanged={upsertTerminal} onClose={(terminal) => void closeTerminal(terminal)} onError={pushError} />

      <WorkbenchOverlays
        addProject={addProject}
        paletteActions={paletteActions}
        startSessionInDirectory={startSessionInDirectory}
        onSelectSession={(target) => { void selectSession(target, 'push'); }}
        onSelectProject={selectProject}
        onOpenMessage={openMessageHit}
        onImported={openImported}
        onError={pushError}
      />
      <CreateMemberDialog
        open={createMemberOpen}
        projects={projects}
        onClose={() => setCreateMemberOpen(false)}
        onCreated={(member) => {
          lists.upsertTeamMember(member);
          void loadBootstrap().then(() => openMember(member), () => openMember(member));
        }}
      />
      <MemberConfigDialog
        open={Boolean(editingMember)}
        member={editingMember}
        projects={projects}
        onClose={() => setEditingMemberId(undefined)}
        onUpdated={(updated) => lists.upsertTeamMember(updated)}
        onDeleted={(id) => {
          lists.removeTeamMember(id);
          nav.forgetMemberSession(id);
          if (nav.get().memberId === id) newSession();
        }}
      />
      {settingsModalMounted && !settingsAsPage && (
        <Suspense fallback={null}>
          <SettingsDialog open={settingsAsModal} {...sharedSettingsProps} />
        </Suspense>
      )}
      {pluginCommands.dialogs}
      <InboxAlertDock
        items={inboxAlerts}
        inboxCount={inboxUnreadCount}
        desktop={desktop}
        sidebarFooterVisible={desktop && !sidebarCollapsed && !settingsAsPage}
        onDismiss={dismissInboxAlert}
        onOpenNotice={openNoticeFromAlert}
        onMarkNoticeRead={markNoticeReadFromAlert}
        onOpenInbox={() => openPage('inbox')}
      />
      <AppearanceBackdrop placement="overlay" />
    </div>
  );
}
