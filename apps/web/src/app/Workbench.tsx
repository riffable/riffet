import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isModelChatBackendId } from '@contracts';
import { Trans, useLingui } from '@lingui/react/macro';
import type { AgentMember, AppLocale, AttemptGroup, NativeBackendId, Session, StatsRunRow, Task, TerminalInfo, WorkItem } from '@contracts';
import { useLocale } from '@/lib/i18n';
import { focusTask } from '@/lib/tasks';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import { ResizeHandle } from '@/components/ui/resize-handle';
import { EmptyState, UnderlineTabs } from '@/components/ui/controls';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { IconSettings2 } from '@/components/icons';
import { MOBILE_LAYOUT_QUERY, useMediaQuery, useMobileViewport } from '@/lib/use-media-query';
import { BrandMark, LiveBrandMark } from '@/components/BrandMark';
import { RunnerGame } from '@/components/runner/RunnerGame';
import { api, type PromptContextReference } from '@/lib/api';
import { toast } from '@/lib/toast';
import { cn, errorMessage, writeStored } from '@/lib/utils';
import { sessionBackend } from '@/lib/backends';
import { parseSelection } from '@/lib/models';
import { sessionActivityAt } from '@/lib/session-order';
import { setDisplaySettings, useDisplaySettings, type SettingsPresentation } from '@/lib/display-settings';
import { useDocumentTitle } from '@/lib/document-title';
import type { HeaderSlots } from './Header';
import { NoProjects, NewSessionHome, NewSessionComposer } from './ProjectHome';
import { ConversationHostContext, type ConversationHost } from './conversationHost';
import { Sidebar, type SessionAction } from './Sidebar';
import { councilAttention } from './state/councilStore';
import { appendDraftQuote, creationDraftKey } from './session/composerDraft';
import { quoteIntoComposer } from './session/composerQuotes';
import { DEFAULT_SESSION_VIEW, SessionViewContext } from './session/sessionViewPrefs';
import { localizedText, usePlugins } from '@/lib/plugins';
import { useSidebarSessions } from './useSidebarSessions';
import { MobileSidebar } from './MobileSidebar';
import { AttemptGroupPage } from './session/Attempts';
import { SidebarPeekTrigger, useSidebarPeek } from './use-sidebar-peek';
import { useWorkbenchBootstrap } from './use-workbench-bootstrap';
import { useGlobalShortcuts } from './use-global-shortcuts';
import { useSecurityAlerts } from './use-security-alerts';
import { usePluginCommands } from './usePluginCommands';
import { openLinkedPage } from './openLinkedPage';
import { SIDEBAR_DESTINATION_META } from './sidebarDestinations';
import { useLinkedMember } from './team/linkedMember';
import { clearContext, useSessionActions } from './use-session-actions';
import { useProjectActions } from './use-project-actions';
import { useTerminalActions } from './use-terminal-actions';
import { useHomeServerOptions } from './useServerLabel';
import { settingsSections, type SettingsSection } from './settings/settingsSections';
import { SettingsSidebar } from './settings/SettingsSidebar';
import { runSettingsTransition } from '@/lib/view-transition';
import { createWorkbenchStores, StoresProvider, useCatalog, useLists, useNav, useSettings, useStores, useCouncil, useUi, useWorkItems, WorkbenchEffects } from './state/stores';
import { countWorkItemInbox } from './work-items/model';
import { NO_PAGE, STORAGE_KEYS, type NavPage, type SettingsDetail } from './state/navStore';
import { paintPaneWidth, panelDockMinWidth, SIDEBAR_DEFAULT, SIDEBAR_MIN, sidebarMaxWidth } from './state/uiStore';
import { WorkbenchHeader } from './WorkbenchHeader';
import { useSessionViews, setViewVisible } from './session/viewPrefs';
import { useSidebarViews } from './panels/useSidebarViews';
import { loadingPanel, PanelHost } from './WorkbenchPanels';
import type { PanelChrome } from './panels/PanelChrome';
import { panelContextKey, panelScopeKey } from './panels/panelTabs';
import { PanelPlacementContext, usePanelPlacement } from './panels/usePanelPlacement';
import { PageScaffold } from './PageScaffold';
import { PluginView } from '@/plugins/PluginView';
import { useViewCatalog } from '@/plugins/registry';
import { mainViewsIn } from '@/plugins/catalog';
import { linkedSupports, serverOfObject } from '@/lib/server-routing';
import { TabChromeContext } from './tabs/chrome';
import { TabBar } from './tabs/TabBar';
import { useTabs } from './tabs/useTabs';
import { FileDiffDialog } from './panels/FileDiffDialog';
import { SplitDirectionContext } from './workspace/OpenFileBesideButton';
import { WorkspaceCanvas } from './workspace/WorkspaceCanvas';
import { useWorkspace } from './workspace/useWorkspace';
import { activeSessionIdOf, type OpenFileOptions } from './workspace/workspaceStore';
import type { ResolvedSplitOrientation, WorkspacePane } from './workspace/types';
import { useDraftsGuard } from './panels/fileDrafts';
import { AppearanceBackdrop } from '@/components/appearance-backdrop';
import { WorkbenchOverlays } from './WorkbenchOverlays';
import { useInboxAlerts } from './useInboxAlerts';
import { ModelChatHomeInspector, useModelChatHome } from './useModelChatHome';
import { useWorkbenchPalette } from './workbenchPalette';
import { renderWorkbenchSession, type WorkbenchSessionShared } from './workbenchSession';
import { Onboarding } from './onboarding/Onboarding';
import { useFirstRun } from './onboarding/useFirstRun';
import { isAssistantProject, isQuickChatProject, regularProjects, resolveMemberLandingSession, sortProjectsByRecentUse } from '@/lib/project-family';
import { isStandingMemberBackend, memberChoice, sortTeamMembers, withAssistantDefaults } from './work-items/assistant';
import { CreateMemberDialog } from './team/CreateMemberDialog';
import { ImportMemberDialog } from './team/ImportMemberDialog';
import { MemberConfigDialog, type MemberConfigTab } from './team/MemberConfigDialog';
import type { MemberMemoryTarget } from './team/MemberMemory';
import { InboxAlertDock } from './work-items/InboxAlertDock';
import { confirmDialog } from '@/lib/dialogs';
const StatsPage = lazy(() => import('./stats/StatsPage').then((module) => ({ default: module.StatsPage })));
const InboxPage = lazy(() => import('./work-items/InboxPage').then((module) => ({ default: module.InboxPage })));
const WorkItemsPage = lazy(() => import('./work-items/WorkItemsPage').then((module) => ({ default: module.WorkItemsPage })));
const CollaborationPage = lazy(() => import('./automations/workflows/CollaborationPage'));
const AutomationsPage = lazy(() => import('./automations/AutomationsPage').then((module) => ({ default: module.AutomationsPage })));
const CouncilPage = lazy(() => import('./council/CouncilPage').then((module) => ({ default: module.CouncilPage })));
const ExtensionsPage = lazy(() => import('./extensions/ExtensionsPage').then((module) => ({ default: module.ExtensionsPage })));
const PluginsPage = lazy(() => import('./plugins/PluginsPage').then((module) => ({ default: module.PluginsPage })));
const MarksPage = lazy(() => import('./marks/MarksPage').then((module) => ({ default: module.MarksPage })));
const MailPage = lazy(() => import('./mail/MailPage').then((module) => ({ default: module.MailPage })));
const CodePage = lazy(() => import('./code/CodePage').then((module) => ({ default: module.CodePage })));
const DesignPage = lazy(() => import('./design/DesignPage').then((module) => ({ default: module.DesignPage })));
const SettingsPage = lazy(() => import('./settings/SettingsPage').then((module) => ({ default: module.SettingsPage })));
const SettingsDialog = lazy(() => import('./settings/SettingsPage').then((module) => ({ default: module.SettingsDialog })));

const pushError = (message: string) => toast.error(message);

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
  const { t, i18n } = useLingui();
  const { lists, nav, ui, tabs, workspace, catalog, settings: settingsStore, handlers, workItems } = useStores();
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
  const collaborationsOpen = useNav(state => state.collaborationsOpen);
  const collaborationProjectId = useNav(state => state.collaborationProjectId);
  const collaborationRunId = useNav(state => state.collaborationRunId);
  const collaborationDefId = useNav(state => state.collaborationDefId);
  const collaboration = useUi(state => state.collaboration);
  useEffect(() => {
    if (!collaborationsOpen && collaboration) ui.set({ collaboration: undefined });
  }, [collaborationsOpen, collaboration, ui]);
  const automationsOpen = useNav((state) => state.automationsOpen);
  const councilOpen = useNav((state) => state.councilOpen);
  const councilState = useCouncil((state) => councilAttention(state.items));
  const workItemSummaries = useWorkItems((state) => state.summaries);
  const workItemsSupported = useWorkItems((state) => state.supported);
  const extensionsOpen = useNav((state) => state.extensionsOpen);
  const extensionsMounted = useNav((state) => state.extensionsMounted);
  const marksOpen = useNav((state) => state.marksOpen);
  const mailOpen = useNav((state) => state.mailOpen);
  const codeOpen = useNav((state) => state.codeOpen);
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
  useEffect(() => { ui.layoutChanged(); }, [desktop, ui]);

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
    return [...memberProjects, ...regular];
  }, [regular, teamMembers, projects]);
  const project = projects.find((item) => item.id === selectedProjectId);
  const quickChat = isQuickChatProject(project);
  const homeTab: HomeTab = quickChat ? 'chat' : 'task';
  const session = sessions.find((item) => item.id === selectedSessionId && item.projectId === selectedProjectId);
  // Active team member: explicit nav selection, or inferred from the open session/assistant project.
  const activeMember = useMemo(() => {
    if (serverOfObject(project?.id) || serverOfObject(session?.id)) return undefined;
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
      return active.find((item) => item.projectId === project?.id);
    }
    return undefined;
  }, [teamMembers, selectedMemberId, session?.id, session?.agentMemberId, project]);
  const missingHome = routeKind === 'member' ? !activeMember || !project || Boolean(project.archivedAt)
    : routeKind === 'project' && (!project || Boolean(project.archivedAt));
  const [createMemberOpen, setCreateMemberOpen] = useState(nav.initialMemberDialog?.kind === 'create');
  const [importMemberFile, setImportMemberFile] = useState<File>();
  const [editingMemberId, setEditingMemberId] = useState(nav.initialMemberDialog?.kind === 'settings' ? nav.initialMemberDialog.id : undefined);
  const [editingMemberView, setEditingMemberView] = useState<{ tab?: MemberConfigTab; memoryTarget?: MemberMemoryTarget }>();
  const openMemberConfig = (memberId: string, tab?: MemberConfigTab, memoryTarget?: MemberMemoryTarget) => {
    setEditingMemberView({ tab, memoryTarget });
    setEditingMemberId(memberId);
  };
  const [customPanelSlot, setCustomPanelSlot] = useState<HTMLDivElement | null>(null);
  const [customPanelChrome, setCustomPanelChrome] = useState<PanelChrome>();
  const isModelChatSession = Boolean(
    session?.kind === 'native'
    && isModelChatBackendId(session.backendId)
    && session.origin?.kind !== 'discussion'
    && session.origin?.kind !== 'council',
  );
  const isModelChatHome = Boolean(quickChat && !session);
  const usesModelChatPanel = isModelChatSession || isModelChatHome;
  const modelChatPanelConfig = useMemo(() => (usesModelChatPanel ? {
    title: isModelChatSession ? t`参数、上下文与 Wire` : t`参数与上下文`,
    onSlot: setCustomPanelSlot,
    onChrome: setCustomPanelChrome,
  } : undefined), [usesModelChatPanel, isModelChatSession, t]);
  const editingMember = useMemo(() => editingMemberId ? teamMembers.find((item) => item.id === editingMemberId) : undefined, [teamMembers, editingMemberId]);
  const panelMemberId = serverOfObject(project?.id) ? '' : activeMember?.id ?? session?.agentMemberId ?? project?.agentMemberId ?? selectedMemberId;
  const panelScope = panelScopeKey(selectedProjectId, panelMemberId);
  const homeServerOptions = useHomeServerOptions();
  /** Only set when the reader picked a linked server that has no registered projects yet. */
  const [pickedServerId, setPickedServerId] = useState('');
  const homeServerId = activeMember || isAssistantProject(project)
    ? ''
    : project && !project.system
      ? (serverOfObject(project.id) ?? '')
      : (pickedServerId && homeServerOptions.some((item) => item.id === pickedServerId) ? pickedServerId : '');
  useEffect(() => { if (project && !project.system && pickedServerId) setPickedServerId(''); }, [project, pickedServerId]);
  useEffect(() => { if (pickedServerId && !homeServerOptions.some((item) => item.id === pickedServerId)) setPickedServerId(''); }, [pickedServerId, homeServerOptions]);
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
    return memberChoice(activeMember?.target, backends);
  }, [assistantHome, activeMember, backends]);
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
  const catalogKey = `${catalogServerId}@${catalogProject?.id ?? ''}:${catalogSession?.id ?? ''}:${catalogBackendId}:${catalogProfileId ?? 'default'}:${catalogSession?.nativeSessionId ?? ''}${isModelChatBackendId(catalogBackendId) ? `:${JSON.stringify(settings.quickChat?.presets)}` : ''}`;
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
  const perSessionPanelViews = useMemo(
    () => viewCatalog.filter((entry) => entry.location === 'sidebar' && entry.instances === 'per-session').map((entry) => entry.id),
    [viewCatalog],
  );
  useLayoutEffect(() => {
    ui.setPerSessionViews(perSessionPanelViews);
  }, [perSessionPanelViews, ui]);
  // The side panel is isolated per conversation (and per project/member home page when no session
  // is active); swapped before paint so switching conversations never flashes another session's panel.
  useLayoutEffect(() => {
    ui.switchPanelContext(panelScope, selectedSessionId);
  }, [panelScope, selectedSessionId, ui]);
  const mainViews = useMemo(() => mainViewsIn(viewCatalog), [viewCatalog]);
  const pluginsList = usePlugins();
  const mailProviders = useMemo(() => (pluginsList ?? []).filter((plugin) => plugin.enabled).flatMap((plugin) => plugin.declared?.mailProviders ?? []), [pluginsList]);
  const hasMailProvider = mailProviders.length > 0;
  const mailEntryLabel = useMemo(() => (
    mailProviders.length === 1
      ? (localizedText(mailProviders[0]!.title, [i18n.locale]) ?? t`邮箱`)
      : t`邮箱`
  ), [mailProviders, i18n.locale, t]);
  const codeHostingProviders = useMemo(() => (pluginsList ?? []).filter((plugin) => plugin.enabled).flatMap((plugin) => plugin.declared?.codeHostingProviders ?? []), [pluginsList]);
  const hasCodeHostingProvider = codeHostingProviders.length > 0;
  const codeEntryLabel = useMemo(() => (
    codeHostingProviders.length === 1
      ? (localizedText(codeHostingProviders[0]!.title, [i18n.locale]) ?? t`代码`)
      : t`代码`
  ), [codeHostingProviders, i18n.locale, t]);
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
  const pageOpen = settingsAsPage || pluginsOpen || statsOpen || inboxOpen || tasksOpen || collaborationsOpen || automationsOpen || councilOpen || extensionsOpen || marksOpen || mailOpen || codeOpen || designOpen || Boolean(mainViewId);
  /** Every page that covers the conversation, the attempts comparison included. */
  const anyPageOpen = pageOpen || Boolean(attemptsGroupId);
  const sidebarSelectedSessionId = anyPageOpen ? '' : session?.id ?? '';
  const sidebarSessions = useSidebarSessions(sidebarProjects, sessions, sidebarSelectedSessionId, t`未关联项目`, t`模型对话`);
  /** On the 助理 or a team member's page: with no overlay page open, never tabbed or listed in the sidebar. */
  const assistantPage = Boolean((activeMember || isAssistantProject(project)) && !anyPageOpen);
  const useWorkspaceCanvas = desktop && !missingHome && Boolean(session) && !anyPageOpen && !assistantPage && !Boolean(activeMember && project);
  const workspaceMultiPane = desktop && workspacePanes.length > 1;
  const workspaceHasNonSession = desktop && workspacePanes.some((pane) => pane.tabs.some((tab) => tab.kind !== 'session'));
  const stripTabs = tabbed && tabStyle === 'strip' && !workspaceMultiPane && !workspaceHasNonSession;
  const inlineTabs = tabbed && tabStyle === 'inline' && !anyPageOpen && !assistantPage && !useWorkspaceCanvas;
  // On the 助理 page the inline style has no tab bar to host the header's actions, so the header keeps its own row.
  const tabChrome = useMemo(() => (tabbed && (stripTabs || inlineTabs)) ? { actions: tabActions } : null, [tabbed, stripTabs, inlineTabs, tabActions]);
  useDocumentTitle(pageOpen ? undefined : assistantPage && session ? { ...session, title: activeMember?.name ?? t`个人助理` } : session, sidebarSessions.unreadCount, settingsOpen ? t`设置` : mainViewId ? (activeMainView?.title ?? t`插件`) : pluginsOpen ? t`插件中心` : extensionsOpen ? t`扩展管理` : statsOpen ? t`统计` : inboxOpen ? t`收件箱` : tasksOpen ? t`任务看板` : collaborationsOpen ? t`Agent 协作` : automationsOpen ? t`自动化` : councilOpen ? t`模型协作` : marksOpen ? t`收藏夹` : mailOpen ? mailEntryLabel : codeOpen ? codeEntryLabel : designOpen ? t`设计规范` : quickChat ? t`模型对话` : assistantPage ? (activeMember?.name ?? t`个人助理`) : project?.name);

  const upsertSession = lists.upsertSession;
  const upsertTerminal = lists.upsertTerminal;
  /** Docking beside the conversation needs a wide window and a single pane; otherwise the panel docks under it. */
  const canDockRight = wide && !workspaceMultiPane;
  const { placement: panelPlacement, orientation: panelOrientation } = usePanelPlacement(canDockRight);

  const openPage = useCallback((page: NavPage, drill = false) => {
    if (page === 'extensions' && nav.get().extensionsOpen && !nav.get().settingsOpen || page === 'plugins' && nav.get().pluginsOpen && !nav.get().settingsOpen) { ui.setMobileSidebar(false); return; }
    void nav.navigate(() => { nav.openPage(page); ui.setMobileSidebar(false); }, { history: drill || !anyPageOpen ? 'push' : 'replace' });
  }, [nav, ui, anyPageOpen]);
  const openSettingsAt = useCallback((section?: SettingsSection, detail?: SettingsDetail) => {
    if (section === 'integrations') { openPage('plugins', true); return; }
    if (section === 'design') { openPage('design', true); return; }
    if (section?.includes('/')) { void nav.navigate(() => nav.openPlugins(section.split('/')[0], section), { history: 'push' }); return; }
    if (!detail && nav.get().settingsOpen && section && section === nav.get().settingsSection) { ui.setMobileSidebar(false); return; }
    void nav.navigate(() => { ui.clearProviderTarget(); nav.openSettings(section, detail); ui.setMobileSidebar(false); }, { keepUnderlying: true, history: nav.get().settingsOpen && !detail ? 'replace' : 'push' });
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
  const { creationRestore, pendingCreations, recoverCreation, startNewSession, newSession, selectProject, selectNoProject, acknowledgeCreation, selectSession, openMessageHit, openMark, openLaunched, findSession, openSessionById, openImported, onAttemptsStarted, createNative, reopenNative, sessionAction } = useSessionActions({ setPickedServerId, serverFilter: sidebarSessions.serverFilter, loaded, project, session, sessions, terminals, nativeRunSeed, homeBackendId, homeProfileId, loadBootstrap });
  const openLinkedMember = useLinkedMember(sidebarSessions.serverFilter, selectSession);
  useGlobalShortcuts(desktop, newSession);
  // A new conversation that starts from a quote (a collaboration's conclusion): added to the new-session draft, kept with
  // what was already written there, and the reader says what to do with it.
  const draftSessionWithQuote = useCallback((quote: string) => {
    void startNewSession(serverId => {
      if (!appendDraftQuote(creationDraftKey(undefined, serverId), quote)) pushError(t`草稿无法保存到浏览器，刷新后会丢失`);
    });
  }, [startNewSession, t]);
  /** Where the task tab of the new-conversation page lands. */
  const taskTarget = projectlessTasks ? regular.find((item) => item.id === taskProjectId && !item.archivedAt) : lastTaskProject;
  const modelChatHome = useModelChatHome({ recentModel, auxiliaryChat: settings.auxiliaryModels?.chat, taskTarget, createNative });
  const pluginCommands = usePluginCommands({ project: quickChat ? undefined : project, sessionId: session?.id, openSession: openSessionById });
  const selectHomeTab = (tab: HomeTab) => {
    if (tab === homeTab) return;
    const target = tab === 'chat' ? quickChatProject : taskTarget;
    // These are two launch targets for one draft. Task references stay parked while chat is active.
    void nav.navigate(() => {
      nav.set({ projectId: target?.id ?? '', sessionId: '', ...NO_PAGE });
      ui.set({ previewTarget: undefined });
    });
  };
  /** Opens a standing team member: restores its last opened interactive conversation if still active, otherwise opens its latest. */
  const openMember = useCallback((member: AgentMember) => {
    const targetSession = resolveMemberLandingSession(member, sessions, {
      rememberedSessionId: nav.get().memberSessions[member.id],
    });
    void nav.navigate(() => {
      nav.set({ projectId: targetSession?.projectId ?? member.projectId, memberId: member.id, sessionId: targetSession?.id ?? '', ...NO_PAGE });
      ui.set({ previewTarget: undefined });
      ui.setMobileSidebar(false);
    });
  }, [sessions, nav, ui]);

  const openNewMemberSession = useCallback((member: AgentMember) => {
    void nav.navigate(() => {
      nav.set({ projectId: member.projectId, memberId: member.id, sessionId: '', ...NO_PAGE });
      ui.set({ previewTarget: undefined });
      ui.setMobileSidebar(false);
    });
  }, [nav, ui]);

  const deleteMember = useCallback((member: AgentMember) => {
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
        if (nav.get().memberId === member.id || activeMember?.id === member.id) newSession();
        toast.success(t`已删除「${member.name}」`);
      } catch (error) {
        toast.error(errorMessage(error, t`无法删除成员`));
      }
    })();
  }, [activeMember?.id, lists, nav, newSession, t]);

  /** Opens the first active team member for the plugin bridge (`navigation.openAssistant`). */
  const openAssistant = () => {
    const first = sortTeamMembers(teamMembers, settings.teamMemberOrder)[0];
    if (!first) return false;
    openMember(first);
    return true;
  };
  const hasActiveMember = Boolean(activeMember);
  const catalogLocale = useLocale();
  const appLocale: AppLocale = catalogLocale === 'en' || catalogLocale === 'pseudo' ? 'en' : 'zh-Hans';
  useEffect(() => { if (hasActiveMember) settingsStore.syncAssistantTimeZone(appLocale); }, [hasActiveMember, settings.assistant?.timeZone, settings.assistant?.locale, appLocale]);
  const { inboxAlerts, inboxUnreadCount, openNoticeFromAlert, markNoticeReadFromAlert, dismissInboxAlert, onUserMenuOpenChange } = useInboxAlerts({
    sessions, teamMembers, inboxOpen, anyPageOpen, settingsOpen, selectedSessionId, activeMember, notifications: settings.notifications, openSessionById, openPage,
  });
  const tasksAttentionCount = useMemo(() => (workItemSummaries ? countWorkItemInbox(workItemSummaries, sessions) : 0), [workItemSummaries, sessions]);
  /** 开始 on a 任务: its first conversation, with its assignee's defaults, while the reader stays on the board. */
  const startWorkItem = async (item: WorkItem): Promise<boolean> => {
    if (item.assignee.kind === 'owner') return false;
    const serverId = serverOfObject(item.id);
    const currentLink = lists.captureServer(serverId);
    // A member's (docs/TEAM.md §4.3), or one with prerequisites: the server opens the first conversation, or queues the task until they are done.
    if ((item.assignee.kind === 'member' || item.blockedBy?.length) && !sessions.some((entry) => entry.workItemId === item.id)) {
      try { return Boolean(await workItems.command(item.id, async (api) => (await api.startWorkItem(item.id)).item)); }
      catch (error) { toast.error(errorMessage(error, t`无法开始这个任务`)); return false; }
    }
    if (item.assignee.kind !== 'agent') return false;
    const target = item.projectId ? regular.find((entry) => entry.id === item.projectId && !entry.archivedAt) : undefined;
    if (item.projectId && !target) { toast.error(t`这个任务的项目已移除或归档`); return false; }
    if (!target && !(serverId ? linkedSupports(serverId, 'projectless-tasks') : projectlessTasks)) { toast.error(t`先为这个任务选一个项目`); return false; }
    // The server writes the first message: what the task is, what done means, what came before (docs/TASK-BOARD.md §6).
    // A provider removed since the task was planned: the agent's default, and its model with it.
    const taskBackends = serverId ? remoteBackendsMap[serverId] : backends;
    const run = ({ backendId, profileId, model }: { backendId: string; profileId?: string; model?: string }) =>
      taskBackends && profileId && !taskBackends.find((entry) => entry.backendId === backendId)?.profiles.some((profile) => profile.id === profileId) ? {} : { ...(profileId ? { backendProfileId: profileId } : {}), ...(model ? { model } : {}) };
    let prompt: string;
    try { prompt = (await api.workItemBrief(item.id)).text; }
    catch (error) { toast.error(errorMessage(error, t`无法开始这个任务`)); return false; }
    if (!currentLink()) return false;
    return Boolean(await createNative({ ...(target ? { projectId: target.id } : { projectless: true }), title: item.title, prompt, attachments: [], context: [], backendId: item.assignee.backendId, ...run(item.assignee), workItemId: item.id, follow: false }));
  };
  const { projectAction, addProject, startSessionInDirectory, startIsolatedDirectory, openWorktreeProject, onWorktreeMerged, chooseSessionDirectory } = useProjectActions({ project, loadBootstrap, selectProject });
  const openNewSessionOnServer = useCallback((targetServerId: string) => {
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
  }, [recentDirectories, selectProject, projectlessTasks, selectNoProject, chooseSessionDirectory, nav, ui]);
  const selectHomeServer = useCallback((targetServerId: string) => {
    if (targetServerId === homeServerId) return;
    openNewSessionOnServer(targetServerId);
  }, [homeServerId, openNewSessionOnServer]);
  /** Opens a plugin task from its details page: its project, then the sidebar view that lists that provider's tasks (as a command's `task` result does). */
  const openPluginTask = useCallback((task: Task) => {
    const target = projects.find((entry) => entry.id === task.projectId);
    if (!target) return;
    const view = viewCatalog.find((entry) => entry.location === 'sidebar' && entry.render?.kind === 'declarative' && entry.render.declaration.renderer?.provider === task.providerId);
    void selectProject(target, 'push').then((moved) => {
      if (!moved) return;
      focusTask(task.id);
      if (view) ui.openPanelTab(view.id);
    });
  }, [projects, viewCatalog, selectProject, ui]);
  const { createShell, openShell, toggleTerminal, closeTerminal } = useTerminalActions();
  const openTerminalOnServer = useCallback((targetServerId: string) => {
    const owned = recentDirectories.filter((item) => !item.archivedAt && (serverOfObject(item.id) ?? '') === targetServerId);
    if (owned.length > 0) {
      const target = owned[0]!;
      setPickedServerId('');
      void selectProject(target).then((moved) => {
        if (moved) void createShell({ projectId: target.id });
      });
      return;
    }
    openNewSessionOnServer(targetServerId);
  }, [recentDirectories, selectProject, createShell, openNewSessionOnServer]);
  /** The 助理's directory and quick chats have no shells. */
  const shellsAllowed = Boolean(project) && !quickChat && !isAssistantProject(project);
  const panelShells = useMemo(() => (shellsAllowed ? {
    onCreate: createShell,
    onChanged: upsertTerminal,
    onClose: (terminal: TerminalInfo, options?: { onClosing?: () => void }) => void closeTerminal(terminal, options),
  } : undefined), [shellsAllowed, createShell, upsertTerminal, closeTerminal]);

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

  const memberDraft = activeMember && !session && !anyPageOpen ? creationDraftKey(activeMember.id) : undefined;
  const addReference = useCallback((reference: PromptContextReference) => {
    const targetSessionId = memberDraft || (useWorkspaceCanvas ? activeWorkspaceSessionId : nav.get().sessionId);
    if (targetSessionId) ui.addReferenceFor(targetSessionId, reference);
    else ui.addReference(reference);
    if (window.matchMedia(MOBILE_LAYOUT_QUERY).matches) ui.setPanelOpen(false);
  }, [memberDraft, useWorkspaceCanvas, activeWorkspaceSessionId, nav, ui]);

  /**
   * Switches provider because a model belonging to it was chosen, so the model is saved in the
   * same write; `chooseBackend` deliberately clears the model instead, having no replacement.
   */
  const rememberMemberTarget = (target: { backendId: NativeBackendId; profileId?: string | null; model?: string | null }) => {
    if (!activeMember) return;
    void api.updateTeamMember(activeMember.id, { target }).then((member) => lists.upsertTeamMember(member), () => undefined);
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
  const rememberApproval = (approval: string) => {
    if (remoteHomeServerId || assistantHome || !approval) return;
    settingsStore.remember(homeBackendId, { approval });
  };

  // The stores, the notification click and the header reach these through the handlers bag.
  useEffect(() => {
    handlers.selectSession = selectSession;
    handlers.openSessionById = (id) => void openSessionById(id);
    handlers.reload = () => void loadBootstrap().catch(bootstrapFailed);
    handlers.sessionAction = (target, action) => void sessionAction(target, action);
    handlers.openMark = (id, history) => void openMark(id, history);
    handlers.openAssistant = openAssistant;
    handlers.openMemberConfig = openMemberConfig;
    // Where the project has no shells (the 个人助理, quick chat) ⌃` has nothing to show.
    handlers.toggleTerminal = shellsAllowed ? toggleTerminal : () => {};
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
        ui.openPanelTab(id);
        ui.setMobileSidebar(false);
      });
      return true;
    };
  });

  /** Stable per conversation, so the conversation's header memo is not rebuilt as the page re-renders. */
  const sessionHeaderId = session?.id;
  const renderSessionHeader = useMemo(() => (slots: HeaderSlots) => <WorkbenchHeader sessionId={sessionHeaderId} slots={slots} />, [sessionHeaderId]);

  /** Built when the palette opens, so the labels describe the workbench as it is then. */
  const paletteActions = useWorkbenchPalette({
    desktop, sidebarCollapsed, project, session, quickChat, pageOpen, anyPageOpen, attemptsGroupId,
    workItemsSupported: workItemsSupported || !sidebarSessions.includesEntry, workspaceMultiPane, activeSessionPaneId, mainViews, sidebarViews,
    pluginActions: () => pluginCommands.actions(),
    newSession, openMainView, openSettingsAt, sessionAction, onError: pushError,
    openPage: page => {
      if (!sidebarSessions.includesEntry && page in SIDEBAR_DESTINATION_META) void openLinkedPage(sidebarSessions.serverFilter, page);
      else openPage(page);
    },
  });

  // Hooks stay above the early return below: a first visit with nothing cached renders it once, then the full shell.
  const terminalQuoteTarget = memberDraft || (useWorkspaceCanvas && activeWorkspaceSessionId)
    || ((isModelChatSession || session?.kind === 'native') && session?.id) || creationDraftKey(undefined, remoteHomeServerId);
  const addTerminalQuote = useCallback((quote: string) => {
    if (!quoteIntoComposer(terminalQuoteTarget, quote) && !appendDraftQuote(terminalQuoteTarget, quote)) {
      pushError(t`草稿无法保存到浏览器，刷新后会丢失`);
    }
    if (window.matchMedia(MOBILE_LAYOUT_QUERY).matches) ui.setPanelOpen(false);
  }, [terminalQuoteTarget, ui, t]);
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
      onAddProject={() => {
        if (!sidebarSessions.includesEntry) void chooseSessionDirectory(sidebarSessions.serverFilter);
        else void nav.navigate(() => { ui.set({ addProjectOpen: true }); ui.setMobileSidebar(false); });
      }}
      onProjectAction={(target, action) => void projectAction(target, action)}
      onSessionAction={onSessionAction}
      onOpenSettings={openSettingsAt}
      onCustomizeSidebar={() => openSettingsAt('sidebar')}
      onOpenProfile={() => openSettingsAt('profile')}
      onOpenInbox={() => openPage('inbox')}
      onUserMenuOpenChange={onUserMenuOpenChange}
      inboxCount={inboxUnreadCount}
      onOpenStats={() => openPage('stats')}
      teamMembers={teamMembers}
      activeMemberId={anyPageOpen ? '' : activeMember?.id ?? ''}
      onSelectMember={openMember}
      onLinkedMember={openLinkedMember}
      onNewMemberSession={openNewMemberSession}
      onCreateMember={() => { setCreateMemberOpen(true); ui.setMobileSidebar(false); }}
      onEditMember={(member) => { openMemberConfig(member.id); ui.setMobileSidebar(false); }}
      onDeleteMember={deleteMember}
      {...(workItemsSupported ? { onOpenTasks: () => openPage('tasks'), tasksActive: tasksOpen, tasksCount: tasksAttentionCount } : {})}
      onOpenCollaborations={() => openPage('collaborations')}
      collaborationsActive={collaborationsOpen}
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
      {...(hasMailProvider ? { onOpenMail: () => openPage('mail'), mailLabel: mailEntryLabel, mailActive: mailOpen } : {})}
      {...(hasCodeHostingProvider ? { onOpenCode: () => openPage('code'), codeLabel: codeEntryLabel, codeActive: codeOpen } : {})}
      onOpenSearch={ui.openSearch}
      statsActive={statsOpen}
      automationsActive={automationsOpen}
      extensionsActive={extensionsOpen}
      marksActive={marksOpen}
      {...(listsState === 'fresh' ? {} : { stale: { mode: listsState, savedAt: listsSavedAt } })}
      {...(mobile ? { onClose: () => ui.setMobileSidebar(false) } : sidebarCollapsed ? { onPin: () => ui.setSidebarCollapsed(false) } : { onCollapse: () => ui.setSidebarCollapsed(true) })}
    />
  );

  /** What the page's conversation and every workspace pane's take the same way. */
  const sessionShared: WorkbenchSessionShared = {
    settings,
    sessions,
    projects,
    terminals,
    sessionReferences,
    focusMessage,
    nativeRunSeed,
    startingNativeId,
    sessionView,
    panelChrome: customPanelChrome,
    onSessionChanged: upsertSession,
    onTerminalChanged: upsertTerminal,
    rememberModel: (backendId, patch) => settingsStore.remember(backendId, patch),
    onReopen: (target) => void reopenNative(target),
    onLaunched: openLaunched,
    findSession,
    onOpenSession: openSessionById,
    onAttemptAdopted: onWorktreeMerged,
    onOpenAttemptGroup: openAttemptGroup,
    onPromoteToAgent: modelChatHome.promoteToAgent,
    onViewChange: (sessionId, view) => nav.set({ sessionView: { sessionId, view } }),
    onError: pushError,
  };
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
    onRememberApproval: rememberApproval,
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

  /** The new-conversation page, on its own or in a workspace pane. */
  const renderHome = () => {
    if (!project && !projectlessTasks && !homeServerId) {
      return <NoProjects onAddProject={() => ui.set({ addProjectOpen: true })} header={homeHeader} />;
    }
    return (
      <>
      <NewSessionHome
        key={memberDraft}
        {...composerProps}
        {...(memberDraft && {
          references: referencesBySession[memberDraft] ?? [],
          onReferencesChange: (next: PromptContextReference[]) => ui.setReferencesFor(memberDraft, next),
        })}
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
        onLinkedMember={openLinkedMember}
        onNewMemberSession={openNewMemberSession}
        onOpenMemberConfig={activeMember ? (tab) => openMemberConfig(activeMember.id, tab) : undefined}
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
        {...(quickChat ? modelChatHome.composerProps : {})}
      />
      {isModelChatHome && !anyPageOpen && customPanelSlot && (
        <ModelChatHomeInspector home={modelChatHome} slot={customPanelSlot} chrome={customPanelChrome} models={nativeCatalog} />
      )}
      </>
    );
  };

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
    onNewSessionOnServer: openNewSessionOnServer,
    onOpenTerminalOnServer: openTerminalOnServer,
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
      else ui.setProviderTarget(target); ui.setMobileSidebar(false); }, { keepUnderlying: true, history: 'push' }); }} commandActions={pluginCommands.actions()} rejectedKeybindings={pluginCommands.rejectedKeybindings} onOpenAppearance={() => openSettingsAt('appearance')} onOpenSettings={openSettingsAt} onOpenMail={() => openPage('mail')} onOpenCode={() => openPage('code')} onOpenTask={openPluginTask} selectedId={pluginId} selectedViewId={pluginViewId} initialTab={pluginDetailTab} projectId={project?.id} sessionId={session?.id}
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
          else ui.openPanelTab(view.id);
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
        title={activeMainView?.pluginId ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="quiet" className="min-w-0 max-w-full px-1.5 text-fg focus-visible:ring-inset">
                <span className="truncate">{activeMainView.title}</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={() => { void nav.navigate(() => nav.openPlugins(activeMainView.pluginId!), { history: 'push' }); }}>
                <IconSettings2 /><Trans>管理插件</Trans>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (activeMainView?.title ?? mainViewId)}
        meta={<div ref={setMainViewHeader} className="flex min-w-0 items-center gap-1" />}
        sidebarCollapsed={desktop && sidebarCollapsed}
        onClose={() => nav.back(() => nav.set({ mainViewId: '' }))}
        onOpenSidebar={openMobileSidebar}
        onExpandSidebar={expandSidebar}
        actions={<div ref={setMainViewHeaderActions} className="contents" />}
      >
        <div className="flex h-full min-h-0 flex-col">
          {activeMainView ? <PluginView entry={activeMainView} header={MainViewHeader} headerActions={MainViewHeaderActions} /> : <EmptyState title={t`这个插件视图当前不可用`} />}
        </div>
      </PageScaffold>
    );
  } else if (mailOpen) {
    content = (
      <MailPage
        title={mailEntryLabel}
        sidebarCollapsed={desktop && sidebarCollapsed}
        onClose={() => nav.back(() => nav.set({ mailOpen: false }))}
        onOpenSidebar={openMobileSidebar}
        onExpandSidebar={expandSidebar}
        onOpenPlugins={() => openPage('plugins')}
      />
    );
  } else if (codeOpen) {
    content = (
      <CodePage
        title={codeEntryLabel}
        sidebarCollapsed={desktop && sidebarCollapsed}
        onClose={() => nav.back(() => nav.set({ codeOpen: false }))}
        onOpenSidebar={openMobileSidebar}
        onExpandSidebar={expandSidebar}
        onOpenPlugins={() => openPage('plugins')}
      />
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
      // The specimens draw the defaults, whatever this reader chose for their own sessions.
      <SessionViewContext.Provider value={DEFAULT_SESSION_VIEW}>
        <DesignPage
          sidebarCollapsed={desktop && sidebarCollapsed}
          onClose={() => nav.back(() => nav.set({ designOpen: false }))}
          onOpenSidebar={openMobileSidebar}
          onExpandSidebar={expandSidebar}
        />
      </SessionViewContext.Provider>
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
  } else if (collaborationsOpen) {
    const close = () => nav.back(() => nav.set({ collaborationsOpen: false, collaborationProjectId: undefined, collaborationRunId: undefined, collaborationDefId: undefined }));
    content = <CollaborationPage key={collaboration?.visitId ?? 'library'}
      projectId={collaboration?.projectId ?? collaborationProjectId}
      sessionId={collaboration?.sessionId}
      runId={collaboration?.runId ?? collaborationRunId}
      definitionId={collaboration?.draft?.definition?.id ?? collaborationDefId}
      create={collaboration?.create}
      draft={collaboration?.draft}
      participants={collaboration?.participants}
      onUse={collaboration?.onUse ? plan => { collaboration.onUse?.(plan); close(); } : undefined}
      onClose={close} onOpenSession={openSessionById} onToggleSidebar={desktop ? expandSidebar : openMobileSidebar} />;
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
  } else if (session && (isModelChatSession || session.kind === 'native')) {
    content = renderWorkbenchSession(sessionShared, {
      session,
      modelChat: isModelChatSession,
      root: project?.cwd,
      catalog: { backend, models: nativeCatalog, continuations: currentCatalog?.entry.continuations, loading: catalogLoading, error: nativeCatalogError, retry: loadCatalog },
      backends: (catalogServerId ? remoteBackendsMap[catalogServerId] : undefined) ?? backends,
      references,
      onReferencesChange: ui.setReferences,
      onOpenPath: ui.preview,
      renderHeader: renderSessionHeader,
      panelSlot: customPanelSlot,
    });
  } else {
    content = renderHome();
  }

  const renderWorkspaceSession = (targetSession: Session, pane: WorkspacePane | undefined, isActivePane: boolean, isRightmostPane: boolean, siblingSessionId?: string, embed?: Parameters<ConversationHost['renderSession']>[1]) => {
    const targetProject = projects.find((item) => item.id === targetSession.projectId);
    const targetQuickChat = isModelChatBackendId(targetSession.backendId) || isQuickChatProject(targetProject);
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
    const headerKey = `${targetSession.id}:${targetSession.projectId}:${isRightmostPane ? '1' : '0'}`;
    let targetHeader = embed?.renderHeader ?? paneHeaderRenderers.current.get(headerKey);
    if (!targetHeader) {
      if (paneHeaderRenderers.current.size >= 8) paneHeaderRenderers.current.clear();
      targetHeader = (slots: HeaderSlots) => (
        <WorkbenchHeader sessionId={targetSession.id} projectId={targetSession.projectId} hidePanelToggle={!isRightmostPane} slots={slots} />
      );
      paneHeaderRenderers.current.set(headerKey, targetHeader);
    }
    if (!targetQuickChat && targetSession.kind !== 'native') {
      return <NoProjects onAddProject={() => ui.set({ addProjectOpen: true })} header={homeHeader} />;
    }
    const targetAssistant = isAssistantProject(targetProject);
    return renderWorkbenchSession(sessionShared, {
      session: targetSession,
      modelChat: targetQuickChat,
      root: targetProject?.cwd,
      catalog: { backend: targetBackend, models: targetModels, continuations: targetContinuations, loading: targetCatalogLoading, error: targetCatalogError, retry: targetRetryCatalog },
      backends: targetBackends,
      references: referencesBySession[targetSession.id] ?? [],
      onReferencesChange: (next) => ui.setReferencesFor(targetSession.id, next),
      onOpenPath: embed ? embed.onOpenPath : (path, line) => {
        if (workspaceMultiPane) {
          workspace.openFile({ projectId: targetSession.projectId, sessionId: targetSession.id, path, line, view: 'code' });
        } else ui.preview(path, line);
      },
      ...(embed || !pane ? {} : { onOpenCall: (id: string) => openSessionById(id, splitDirection ? { split: true, fromPaneId: pane.id } : undefined) }),
      ...(siblingSessionId ? { siblingSessionId } : {}),
      ...(targetAssistant || embed ? {} : {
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
      }),
      renderHeader: targetHeader,
      paneActive: isActivePane,
      panelSlot: isActivePane && !embed ? customPanelSlot : null,
    });
  };

  /** A plugin page's conversation (`UiKit.Conversation`): the pane rendering above, with that page's header and file opener. */
  const conversationHost: ConversationHost = {
    renderSession: (target, embed) => renderWorkspaceSession(target, undefined, true, true, undefined, embed),
    renderNewComposer: (target, onCreated) => {
      // The page's project, not the one the workbench shows: its own server's agents and defaults, and this
      // browser's own pick rather than a member's. The model list is the one the workbench has read.
      const server = serverOfObject(target.id) ?? '';
      const choice = server ? remoteHomeMap[server] : undefined;
      const targetBackendId = server ? (choice?.backendId ?? pickedBackendId) : pickedBackendId;
      const targetSettings = server ? remoteSettingsMap[server] : undefined;
      const targetProfileId = server ? (choice?.profileId ?? targetSettings?.nativeBackendDefaults?.[targetBackendId]?.profileId) : pickedProfileId;
      return (
      <NewSessionComposer
        {...composerProps}
        backends={server ? (remoteBackendsMap[server] ?? []) : backends}
        backendId={targetBackendId}
        {...(targetProfileId ? { profileId: targetProfileId } : {})}
        settings={targetSettings ? { ...targetSettings, composerEnterBehavior: settings.composerEnterBehavior, composerRunningBehavior: settings.composerRunningBehavior, composerSendLater: settings.composerSendLater } : settings}
        project={target}
        referenceProjectId={target.id}
        recentModel={recentModel}
        pinnedProject
        onSelectProject={() => {}}
        onSelectNoProject={undefined}
        onCreate={(input) => createNative({ ...input, projectId: target.id, follow: false, onAccepted: (created) => onCreated(created.id) })}
      />
      );
    },
  };

  // Phones already show the panel over the whole screen, so fullscreen is a desktop affordance.
  const panelMaximized = panelFullscreen && desktop;
  const mainContent = useWorkspaceCanvas ? (
    <WorkspaceCanvas
      visible={!panelMaximized}
      onSplitDirection={setSplitDirection}
      usesOuterStrip={stripTabs}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={expandSidebar}
      onNewSession={newSession}
      renderSession={renderWorkspaceSession}
      onError={pushError}
    />
  ) : content;

  const peeking = sidebarPeek.peek;
  // The first-run guide stands in for the whole window until it is finished or skipped (patterns §1.5).
  if (firstRun.open) return <Onboarding loadBootstrap={loadBootstrap} onSelectProject={selectProject} onSelectNoProject={selectNoProject} onFinish={firstRun.finish} />;
  return (
    // Clip, not hide: the context panel and sidebar wait off-screen before they slide in, and a
    // hidden overflow still scrolls, so a `scrollIntoView` inside them would shove the whole window.
    <SessionViewContext.Provider value={settings.sessionView ?? DEFAULT_SESSION_VIEW}>
    <ConversationHostContext.Provider value={conversationHost}>
    <PanelPlacementContext.Provider value={panelPlacement}>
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
                ? 'fixed inset-y-2 left-2 z-(--z-panel) overflow-hidden rounded-card bg-canvas shadow-peek animate-in fade-in-0 slide-in-from-left-3 duration-[var(--duration-base)] ease-[var(--ease-decelerate)]'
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
                  const docked = panelPlacement === 'right' && panelOpen && !pageOpen && (!quickChat || usesModelChatPanel);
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
      <div className={cn('flex min-h-0 min-w-0 flex-1', desktop && panelPlacement === 'bottom' && 'flex-col')}>
      <main
        // Settings as a page fills the panel with the grouped floor, which several palettes share with
        // the canvas; a hairline keeps the panel's edge readable there. The ring sits outside the
        // clipped box, so the rounded corners keep it.
        className={cn('relative flex min-w-0 flex-1 flex-col', desktop && 'mb-2 mr-2 overflow-hidden rounded-card bg-card', desktop && !stripTabs && 'mt-2', desktop && sidebarCollapsed && 'ml-2', desktop && settingsAsPage && 'ring-[0.5px] ring-line-strong')}
        aria-hidden={panelMaximized || undefined}
        inert={panelMaximized}
      >
        {inlineTabs && (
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
      </main>

      <SplitDirectionContext.Provider value={useWorkspaceCanvas ? splitDirection : undefined}>
        <PanelHost
          project={project}
          panelKey={panelContextKey(panelScope, selectedSessionId)}
          sessionId={session?.id}
          desktop={desktop}
          placement={panelPlacement}
          orientation={panelOrientation}
          canDockRight={canDockRight}
          shells={panelShells}
          pageOpen={pageOpen || (quickChat && !usesModelChatPanel)}
          belowTabStrip={stripTabs}
          customPanel={modelChatPanelConfig}
          onReference={addReference}
          onQuoteToChat={anyPageOpen || (selectedSessionId && !session) ? undefined : addTerminalQuote}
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

      <WorkbenchOverlays
        sidebarServerFilter={sidebarSessions.serverFilter}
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
        onImport={(file) => { setCreateMemberOpen(false); setImportMemberFile(file); }}
      />
      <ImportMemberDialog
        file={importMemberFile}
        projects={projects}
        onClose={() => setImportMemberFile(undefined)}
        onImported={(member) => {
          lists.upsertTeamMember(member);
          void loadBootstrap().then(() => openMember(member), () => openMember(member));
        }}
      />
      <MemberConfigDialog
        open={Boolean(editingMember)}
        member={editingMember}
        initialTab={editingMemberView?.tab}
        memoryTarget={editingMemberView?.memoryTarget}
        projects={projects}
        onOpenMemorySource={(source, signal) => openSessionById(source.sessionId, {
          focus: { messageId: source.messageId, runId: source.runId },
          signal,
          accepts: (target) => !serverOfObject(target.id)
            && nav.resolveSelection(target).memberId === editingMember?.id
            && (!source.projectId || target.projectId === source.projectId)
            && !target.archivedAt && target.state !== 'archived'
            && !(target.origin?.kind === 'channel' && target.origin.channel?.audience === 'public'),
        })}
        onClose={() => setEditingMemberId(undefined)}
        onUpdated={(updated) => lists.upsertTeamMember(updated)}
        onDeleted={(id) => {
          lists.removeTeamMember(id);
          nav.forgetMemberSession(id);
          if (nav.get().memberId === id || activeMember?.id === id) newSession();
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
    </PanelPlacementContext.Provider>
    </ConversationHostContext.Provider>
    </SessionViewContext.Provider>
  );
}
