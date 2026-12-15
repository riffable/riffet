package riffet.ui.app

import riffet.ui.page.AdaptiveWorkbench
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.page.LocalTabMenu
import riffet.ui.page.LocalTabletPanes
import riffet.ui.page.PageBackHandler
import riffet.ui.page.PageBackState
import riffet.ui.page.PageBarAction
import riffet.ui.page.PageHost
import riffet.ui.page.PageSwipeMode
import riffet.ui.page.RegisterPageBackTarget
import riffet.ui.page.SwipeBackPage
import riffet.ui.page.TabComposerDock
import riffet.ui.page.TabletPanes
import riffet.ui.page.blockTouchesWhen
import riffet.ui.page.coverSystemBars
import riffet.ui.page.coveredBy
import riffet.ui.page.pageColor
import riffet.ui.page.rememberPageBackState
import riffet.ui.page.systemBarsPadding
import riffet.ui.page.traceFirstDraw

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.movableContentOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.getString
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentMember
import riffet.contracts.Project
import riffet.contracts.Session
import riffet.shared.AppPreferences
import riffet.shared.CallDelivery
import riffet.shared.MemberRowMark
import riffet.shared.PreferenceKeys
import riffet.shared.RiffetApi
import riffet.shared.RiffetConnection
import riffet.shared.SessionUpdate
import riffet.shared.archiveTeamMember
import riffet.shared.assistantMain
import riffet.shared.assistantProject
import riffet.shared.createAppPreferences
import riffet.shared.deleteTeamMember
import riffet.shared.deliveryMember
import riffet.shared.deliveryWorktree
import riffet.shared.isAssistant
import riffet.shared.memberAvatarUrl
import riffet.shared.memberMain
import riffet.shared.memberOf
import riffet.shared.memberSessions
import riffet.shared.rememberAssistant
import riffet.shared.rememberMemberTarget
import riffet.shared.reportAssistantTimeZone
import riffet.shared.setTeamMemberPinned
import riffet.shared.sortTeamMembers
import riffet.ui.assistant.AssistantEntries
import riffet.ui.assistant.AssistantSetup
import riffet.ui.assistant.AssistantSheet
import riffet.ui.assistant.AssistantSheets
import riffet.ui.composer.LocalComposerDrafts
import riffet.ui.design.AdaptiveConversationMinWidth
import riffet.ui.design.AdaptiveDetailsWidth
import riffet.ui.design.AdaptiveDockedSidebarMinWidth
import riffet.ui.focus.keyboardPadding
import riffet.ui.gesture.swipeSurface
import riffet.ui.home.AssistantHome
import riffet.ui.home.ProjectHome
import riffet.ui.home.rememberHomeConfigs
import riffet.ui.icons.RiffetIcons
import riffet.ui.session.RenameSessionDialog
import riffet.ui.session.SessionDeletionDialog
import riffet.ui.session.SessionDetailsPane
import riffet.ui.session.SessionScreen
import riffet.ui.session.SubagentScreen
import riffet.ui.session.SubagentTarget
import riffet.ui.session.rememberSessionDeletion
import riffet.ui.sessionlist.ExternalSessionPickerSheet
import riffet.ui.sessionlist.SessionAction
import riffet.ui.sessionlist.SessionList
import riffet.ui.sessionlist.visibleGroups
import riffet.ui.pager.RiffetRetainedTabPager
import riffet.ui.pager.rememberRetainedTabPagerState
import riffet.ui.team.FreshMemberIntro
import riffet.ui.team.LocalMemberAvatarUrl
import riffet.ui.team.MemberEditPage
import riffet.ui.team.MemberPage
import riffet.ui.team.MemberPaneEntries
import riffet.ui.team.MemberPaneStandalone
import riffet.ui.team.TeamTab
import riffet.ui.theme.LocalPageActive
import riffet.ui.theme.LocalPageInView
import riffet.ui.theme.LocalPageVisibility
import riffet.ui.theme.PageVisibility
import riffet.ui.theme.collectAsStateWhileStarted
import riffet.ui.timeline.LocalDeliveryMember
import riffet.ui.timeline.LocalDeliveryWorktree
import riffet.ui.timeline.TimelineFocusTarget
import riffet_mobile.shared.generated.resources.*

/**
 * The web's `Workbench` on a phone: the 新会话 / 任务 / 设置 tabs with the navigation drawer on the
 * left, and the open session over them with its details as the right drawer. From
 * the tablet breakpoint, the workbench docks its navigation and session panes when they fit.
 */
@Composable
internal fun Workbench(
    installed: InstalledWorkbench,
    load: TempoLoad,
    navigation: RiffetNavigation,
    preferences: AppPreferences,
    connectionScope: CoroutineScope,
    connection: RiffetConnection,
    onPaired: (RiffetApi) -> Unit,
    /** The 设置 tab's content. */
    settings: @Composable () -> Unit,
) {
    val store = installed.store
    val api: RiffetApi? = installed.api
    val scope = installed.scope
    // Navigation waits for a Compose frame; the host's write scope only carries Dispatchers.Main.
    val navigationScope = rememberCoroutineScope()
    // The drawer's 用量 for this server, starting from the last read kept on this device.
    val drawerFigures = remember(api) { api?.let { DrawerFigures(it, createAppPreferences()) } }
    val prepared by store.listPresentation.collectAsStateWhileStarted()
    val list = prepared.list
    val session = navigation.session
    // Like PageHost, a session already present at mount has no source page to slide over.
    val initialVisit = remember(navigation) { navigation.visit.takeIf { session != null } }
    val drafts = LocalComposerDrafts.current
    val snackbar = LocalRiffetSnackbar.current

    RestoreWorkbenchNavigation(navigation, store, prepared, preferences)

    // A server with team members (docs/TEAM.md) shows 团队 as a list of them; without any, the tab is the one assistant.
    val team = list.teamMembers
    val teamPage = navigation.teamPage
    val sessionMember = remember(session?.id, session?.agentMemberId, list.projects, team) {
        if (session != null && team != null) memberOf(session, list.projects, team) else null
    }
    // The member the 团队 tab rests on (mobile.md §9.12): the one last opened on this device, else the default.
    var teamMemberId by remember(preferences) { mutableStateOf(preferences.string(PreferenceKeys.TEAM_MEMBER)) }
    val teamCurrent = remember(team, prepared, teamMemberId) {
        team?.let { members ->
            val sorted = if (prepared.locale.isNotEmpty()) prepared.sortedTeamMembers
                else sortTeamMembers(members, list.settings?.teamMemberOrder)
            sorted.firstOrNull { it.id == teamMemberId } ?: sorted.firstOrNull { it.isDefault } ?: sorted.firstOrNull()
        }
    }
    // Which conversation the tab shows for it: a fresh member's picked topic else its newest, none while a new one is
    // being started; a conversation sent from the member's own page, until the list has it.
    var teamTopicId by remember { mutableStateOf<String?>(null) }
    var teamNewTopic by remember { mutableStateOf(false) }
    var teamStarted by remember { mutableStateOf<Session?>(null) }
    val teamMain = remember(teamCurrent, list.projects, list.sessions, teamTopicId, teamNewTopic, teamStarted) {
        teamCurrent?.let { member ->
            val picked = teamTopicId?.let { id -> prepared.sessionById(id) ?: teamStarted?.takeIf { it.id == id } }
            when {
                member.continuous -> memberMain(member, list.projects, list.sessions) ?: picked
                teamNewTopic -> null
                else -> picked ?: memberSessions(member, list.sessions).firstOrNull()
            }
        }
    }
    val switchTeam: (AgentMember, Boolean) -> Unit = { member, newTopic ->
        teamMemberId = member.id
        preferences.setString(PreferenceKeys.TEAM_MEMBER, member.id)
        teamTopicId = null
        teamStarted = null
        teamNewTopic = newTopic
    }
    val switchMember: (AgentMember) -> Unit = { switchTeam(it, false) }
    val legacyAssistant = rememberUpdatedState(team == null)
    val teamRoot = rememberUpdatedState(team != null && teamPage == null)
    val onTeamRoot by remember(navigation) { derivedStateOf { teamRoot.value && navigation.tab == HomeTab.ASSISTANT && navigation.session == null } }
    // The member the panel on the right speaks for: the open conversation's, else the one the 团队 tab rests on.
    val detailsMember = if (session != null) sessionMember else teamCurrent.takeIf { onTeamRoot }

    // The assistant's one long conversation, shown by its tab once it exists (docs/ASSISTANT.md §3).
    val assistantSetup = remember(api, scope, detailsMember?.id) { AssistantSetup(api, scope, detailsMember?.id) }
    val assistantProject = remember(list.projects) { assistantProject(list.projects) }
    var assistantStarted by remember { mutableStateOf<Session?>(null) }
    val assistantMain = remember(assistantProject, list.sessions, assistantStarted) {
        // A conversation just made shows before the project's own `mainSessionId` arrives.
        assistantMain(assistantProject, list.sessions)
            ?: assistantStarted?.let { made -> prepared.sessionById(made.id) ?: made }
                ?.takeIf { assistantProject != null && it.projectId == assistantProject.id && it.archivedAt == null }
    }
    // Derived reads of the tab here and below: a swipe between tabs recomposes this workbench only
    // when one of these answers changes, not on every tab.
    val onAssistantPage by remember(navigation) { derivedStateOf { legacyAssistant.value && navigation.tab == HomeTab.ASSISTANT && navigation.session == null } }
    // What the session info and the composer's pickers act on: the visit, the assistant's page, or the 团队 tab's.
    val active = session ?: assistantMain.takeIf { onAssistantPage } ?: teamMain.takeIf { onTeamRoot }
    var assistantSheet by remember { mutableStateOf<AssistantSheet?>(null) }
    BindAssistantTab(
        installed, navigation, assistantSetup, list.settings?.assistant?.timeZone,
        legacyAssistant = onAssistantPage,
        main = active.takeIf { onAssistantPage || onTeamRoot },
    )
    val assistantEntries = remember(assistantSetup) {
        AssistantEntries(assistantSetup, onSheet = { assistantSheet = it }, onAbilities = {
            navigation.detailsOpen = false
            navigation.abilitiesProject = null
            navigation.abilitiesOpen = true
        })
    }

    fun selectOpenedSession(target: Session) {
        val visit = navigation.visit
        navigationScope.launch {
            // Let the destination's first frame start before resetting the previous transcript.
            androidx.compose.runtime.withFrameNanos { } // compose-pitfalls: allow one-frame navigation yield
            if (navigation.visit == visit && !store.unauthenticated.value) store.select(target)
        }
    }
    val focusManager = androidx.compose.ui.platform.LocalFocusManager.current
    val keyboard = androidx.compose.ui.platform.LocalSoftwareKeyboardController.current
    val openSession: (Session) -> Unit = { target ->
        focusManager.clearFocus()
        keyboard?.hide()
        navigation.open(target)
        selectOpenedSession(target)
    }
    val backFromSession: () -> Unit = {
        val tabSessionId = if (navigation.tab == HomeTab.ASSISTANT) (teamMain ?: assistantMain)?.id else null
        navigation.backFromSession(tabSessionId) { id -> store.list.value.sessions.firstOrNull { it.id == id } }
            ?.let(::selectOpenedSession)
    }

    val memberEntries = memberPaneEntries(
        installed, navigation, detailsMember, assistantSetup,
        currentSessionId = session?.id ?: teamMain?.id?.takeIf { onTeamRoot },
        onSheet = { assistantSheet = it },
        openSession = openSession,
    )

    ResolveWorkbenchRequest(navigation, store, prepared, assistantMain, switchMember, openSession)

    // The session's catalog and its four writes, held here rather than in the screen below: the
    // details pane on the right shows the same 模型 / 权限 and issues the same writes, and one
    // controller is what keeps the two from fetching two catalogs and from disagreeing about
    // whether a write is in flight. Each tab root's controller is keyed on its own session id
    // (independent of tab selection) so leaving the tab does not flip `controller` to null and
    // force its `SessionScreen` to recompose.
    val sessionController = remember(api, session?.id) {
        if (api == null || session == null) null
        else store.sessionDetails(session.id, scope)
    }
    val teamController = remember(api, teamMain?.id) {
        if (api == null || teamMain == null) null
        else store.sessionDetails(teamMain.id, scope)
    }
    val assistantController = remember(api, assistantMain?.id) {
        if (api == null || assistantMain == null) null
        else store.sessionDetails(assistantMain.id, scope)
    }
    val controller = when {
        session != null -> sessionController
        onAssistantPage -> assistantController
        onTeamRoot -> teamController
        else -> null
    }
    LaunchedEffect(controller, active?.agent, active?.backendProfileId, active?.projectId) {
        val open = active ?: return@LaunchedEffect
        controller?.load(open.agent ?: "cursor", open.backendProfileId, open.projectId)
    }
    // One delete confirmation for the list's menu and the details drawer. A conversation removed here
    // or on another device closes its page (back to the list) and any confirmation for it.
    val deletion = rememberSessionDeletion(store, scope)
    val backAfterDeletion by rememberUpdatedState(backFromSession)
    LaunchedEffect(store, deletion, drafts) {
        store.removedSessions.collect { ids ->
            deletion.forget(ids)
            for (id in ids) drafts?.forget(id)
            if (navigation.session?.id in ids) backAfterDeletion()
        }
    }
    // The one rename dialog, opened from the details drawer.
    var renaming by remember(session?.id) { mutableStateOf(false) }
    val openMenu: () -> Unit = {
        navigation.detailsOpen = false
        navigation.drawerOpen = true
    }
    val openTabletMenu: () -> Unit = { navigation.drawerOpen = true }
    val drawerBackTarget = PageBackHandler(enabled = navigation.detailsOpen || navigation.drawerOpen) {
        navigation.backFromOverlay()
    }
    // Back on 新会话 or 设置 returns to 任务 first, as Material's bottom navigation does. This sits
    // at the page's own depth, so a settings section pushed over the tab still goes back first.
    val tabBack = rememberUpdatedState { navigation.tab = HomeTab.TASKS }
    val tabBackTarget = remember { TabBackTarget { tabBack.value() } }
    RegisterTabBackTarget(navigation, tabBackTarget)

    val waiting = prepared.badges
    // A plugin's open approvals wait for you with the conversations, on 任务's badge (plugin-clients.md §5.2).
    // Every server's: the entry server and each linked one this app reaches. The hub counts only those still open.
    val approvalHub = riffet.ui.agents.LocalPluginHub.current
    val approvalServers = remember(list.servers) { listOf("") + list.servers.filter { it.self != true && it.outbound && it.compatible }.map { it.id } }
    LaunchedEffect(installed, approvalHub, approvalServers) {
        installed.tempo.awaitContent()
        installed.tempo.work.checkpoint()
        approvalServers.forEach { approvalHub?.server(it)?.approvals?.ensureLoaded() }
    }
    val approvalCount by remember(approvalHub) { approvalHub?.openApprovalCount ?: kotlinx.coroutines.flow.MutableStateFlow(0) }.collectAsState()
    // 新建任务's project, as the web's `lastTaskProject`.
    val homeProject = rememberHomeProject(list, navigation, preferences)
    val homeConfigs = rememberHomeConfigs(api, preferences)
    // The terminal import picker: the project it opens in, or none for every project.
    var importScope by remember { mutableStateOf<ImportScope?>(null) }
    var tabletSettings by remember { mutableStateOf(false) }
    var tabletSearch by remember { mutableStateOf(false) }
    var inlineSubagent by remember(active?.id) { mutableStateOf<SubagentTarget?>(null) }
    val onTabletDetails: () -> Unit = {
        navigation.detailsOpen = !navigation.detailsOpen
        if (!navigation.detailsOpen) inlineSubagent = null
    }
    val openSubagent: (SubagentTarget, TabletPanes?) -> Unit = { target, panes ->
        if (panes?.canDockDetails == true) {
            inlineSubagent = target
            navigation.drawerOpen = false
            navigation.detailsOpen = true
        } else navigation.subagent = target
    }
    val sessionList: @Composable (Boolean, Boolean, (@Composable () -> Unit)?) -> Unit = { showSelection, sidebar, projectExtras ->
        SessionList(
            store = store,
            preferences = preferences,
            selectedSessionId = session?.id.takeIf { showSelection },
            scope = navigation.scope,
            onSelectSession = { selected ->
                if (sidebar) navigation.drawerOpen = false
                openSession(selected)
            },
            onOpenHit = { hit -> navigation.request(hit.sessionId, hit.sequence) },
            onNewSession = { project -> navigation.openStart(project.id) },
            onScope = { project ->
                navigation.scope = project?.id
                // A scoped list also points 新会话 at that project.
                if (project != null && project.system != "task-workspace") navigation.projectId = project.id
            },
            onOpenMenu = openMenu,
            onSessionAction = { action ->
                scope.launch {
                    try {
                        when (action) {
                            is SessionAction.Pin -> store.updateSession(action.session.id, SessionUpdate(pinned = action.pinned))
                            is SessionAction.Rename -> store.updateSession(action.session.id, SessionUpdate(title = action.title))
                            is SessionAction.Archive -> store.updateSession(action.session.id, SessionUpdate(archived = action.archived))
                            is SessionAction.UpdateTaskStatus -> store.updateWorkItemStatus(action.workItemId, action.status)
                            is SessionAction.Delete -> deletion.request(action.session)
                        }
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (failure: Throwable) {
                        store.reportListError(failure.message?.takeIf { it.isNotBlank() } ?: getString(Res.string.app_operation_failed))
                    }
                }
            },
            deletingId = deletion.preparing,
            onOpenApproval = { entry -> navigation.openApproval(entry.serverId, entry.approval.pluginId, entry.approval.id) },
            onApprovalsShown = { navigation.approvalsListed = it },
            sidebar = sidebar,
            startSearch = tabletSearch,
            onSearchStarted = { tabletSearch = false },
            projectExtras = projectExtras,
        )
    }

    // One screen per session: switching starts a fresh transcript, folds and draft rather than
    // carrying the last session's over. [paned] drops the slide: beside the list it is not a page.
    val sessionPane: @Composable (Session, Boolean, PageBackState?) -> Unit = { open, paned, sessionPage ->
        key(open.id) {
            val panes = LocalTabletPanes.current
            SwipeBackPage(
                canGoBack = !navigation.detailsOpen,
                onBack = backFromSession,
                mode = if (paned || panes != null) PageSwipeMode.NONE else PageSwipeMode.FULL,
                state = sessionPage ?: rememberPageBackState(animateEntrance = !paned),
                // A leftward swipe in a session opens its details drawer.
                passLeftward = true,
            ) { back ->
                SessionScreen(
                    store = store,
                    session = open,
                    writeScope = scope,
                    onBack = back,
                    project = list.projects.firstOrNull { it.id == open.projectId },
                    preferences = preferences,
                    api = api,
                    controller = sessionController,
                    context = store.context.collectAsState().value,
                    onOpenDetails = if (panes != null) onTabletDetails else ({ navigation.detailsOpen = true }),
                    onOpenMenu = if (panes?.sidebarDocked == false) openTabletMenu else null,
                    onOpenSession = openSession,
                    onOpenSubagent = { target -> openSubagent(target, panes) },
                    onOpenTerminal = { id -> navigation.terminal = TerminalTarget(id, open.title) },
                    onOpenGit = { navigation.panel = ProjectPanel.GIT },
                    onOpenAgentSettings = if (api != null && open.agent != "chat" && !list.objectServers.containsKey(open.id)) ({
                        launchOnly -> navigation.pages.push(RiffetPage.AgentSettings(open, launchOnly))
                    }) else null,
                    onOpenFile = { path, line ->
                        navigation.fileTarget = FileTarget(path, line)
                        navigation.panel = ProjectPanel.FILES
                    },
                    onOpenVisualization = { path ->
                        navigation.fileTarget = FileTarget(path, null, visualization = true)
                        navigation.panel = ProjectPanel.FILES
                    },
                    focus = navigation.focus
                        ?.takeIf { it.sessionId == open.id }
                        ?.let { TimelineFocusTarget(it.sequence, it.token) },
                    presenter = installed.presenter,
                    onReading = installed.onReading,
                    marks = installed.marks,
                    // Only a continuous member's main conversation is the member itself; its other conversations, and a
                    // fresh member's, keep their own titles, as on the iPhone.
                    member = remember(open.id, team, list.projects, list.sessions) {
                        team?.let { memberOf(open, list.projects, it) }?.takeIf { memberMain(it, list.projects, list.sessions)?.id == open.id }
                    },
                )
            }
        }
    }
    val cannotUseDirectory = stringResource(Res.string.session_cannot_use_directory)

    // The tabs are retained pages side by side: a drag slides them by the finger, a tap on the bar
    // snaps immediately without LazyLayout remeasure or offscreen alpha layers, and visited tabs
    // stay mounted asymmetrically without prematurely composing unvisited neighbours.
    val initialTab = remember(installed) { Snapshot.withoutReadObservation { navigation.tab.ordinal } }
    val tabPager = rememberRetainedTabPagerState(initialPage = initialTab, pageCount = HomeTab.entries.size)
    val tabSettle = riffet.ui.pager.rememberTabSettle()
    val tabFlingVelocity = with(androidx.compose.ui.platform.LocalDensity.current) { TAB_FLING_VELOCITY.toPx() }
    // A composition scope: the release's settle animation needs the frame clock.
    val tabSwipeScope = rememberCoroutineScope()
    LaunchedEffect(installed, navigation, tabPager) {
        snapshotFlow { navigation.tab.ordinal }.collect { ordinal ->
            tabPager.ensureMounted(ordinal)
        }
    }
    val tabSwipe = remember(tabPager, navigation, tabSwipeScope, load) {
        TabSwipe(tabPager, tabSwipeScope, onSwitching = { load.tabSwitching(tabSwipeScope) })
    }
    SideEffect {
        tabSwipe.settle = tabSettle
        tabSwipe.minFlingVelocity = tabFlingVelocity
    }
    LaunchedEffect(tabPager, load) {
        var wasScrolling = false
        snapshotFlow { tabPager.isScrollInProgress }.collectLatest { scrolling ->
            if (scrolling) {
                wasScrolling = true
                while (true) {
                    load.tabSwitching(this)
                    delay(120L)
                }
            } else if (wasScrolling) {
                wasScrolling = false
                load.tabSwitching(this)
            }
        }
    }

    val avatarUrl: (AgentMember) -> String? = remember(api) { { member -> api?.memberAvatarUrl(member) } }
    val deliveryResolver = remember(team, list.sessions, list.projects) {
        team?.let { members -> { delivery: CallDelivery -> deliveryMember(delivery, list.sessions, list.projects, members) } }
    }
    val deliveryRoot = remember(list.sessions, list.projects, list.objectServers) {
        { delivery: CallDelivery, callerId: String ->
            deliveryWorktree(delivery, callerId, list.sessions, list.projects, list.objectServers)?.cwd
        }
    }
    CompositionLocalProvider(
        LocalMemberAvatarUrl provides avatarUrl,
        LocalDeliveryMember provides deliveryResolver,
        LocalDeliveryWorktree provides deliveryRoot,
        LocalHasTeam provides (team != null),
    ) {
    AdaptiveWorkbench { layout ->
        AndroidShortcutAction(AndroidShortcut.newSession, stringResource(Res.string.session_new_session)) {
            if (layout.small) false else { navigation.openStart(null); true }
        }
        AndroidShortcutAction(AndroidShortcut.search, stringResource(Res.string.session_search_placeholder)) {
            if (layout.small) false else {
                if (layout.tablet) navigation.drawerOpen = true
                else { navigation.close(); navigation.tab = HomeTab.TASKS }
                tabletSearch = true
                true
            }
        }
        AndroidShortcutAction(AndroidShortcut.toggleInspector, stringResource(Res.string.session_info_actions)) {
            if (layout.small || layout.tabletop != null && !layout.tablet || active == null && memberEntries == null) false
            else { onTabletDetails(); true }
        }
        // Where the pages are heading: a right swipe while sliding back to 新会话 already opens the drawer.
        val onFirstTab by remember(tabSwipe) { derivedStateOf { tabSwipe.heading == HomeTab.NEW_SESSION.ordinal } }
        // `navigation.tab` waits for the pages to land, so quick swipes from 团队 to 设置 still read 团队 there;
        // the details panel of a tab root follows the heading, or a left swipe on 设置 would open 团队's.
        val onTeamTab by remember(tabSwipe) { derivedStateOf { tabSwipe.heading == HomeTab.ASSISTANT.ordinal } }
        val previous = remember { arrayOf(layout) }
        val prior = previous[0]
        val shrinking = layout.width < prior.width || layout.height < prior.height
        val detailsMin = AdaptiveDockedSidebarMinWidth.coerceAtLeast(AdaptiveDetailsWidth + AdaptiveConversationMinWidth)
        val closeLeft = layout.small || shrinking && navigation.drawerOpen
        val closeRight = layout.small || layout.tabletop != null && !layout.tablet ||
            shrinking && prior.tablet && prior.book == null && prior.width >= detailsMin &&
            (!layout.tablet || layout.book != null || layout.width < detailsMin)
        SideEffect {
            previous[0] = layout
            if (closeLeft && navigation.drawerOpen) navigation.drawerOpen = false
            if (closeRight && navigation.detailsOpen) {
                navigation.detailsOpen = false
                inlineSubagent = null
            }
        }
        val topHalf = with(LocalDensity.current) { layout.tabletop?.bounds?.top?.toDp() }
        // The conversation occupies one slot across all window sizes.
        val covering = session != null
        // The new-member form is a page over the tabs too.
        val teamCovering = teamPage != null && team != null
        val overTabs = covering || teamCovering
        // With the bottom bar, a horizontal drag moves between tabs and only 新会话 opens the drawer
        // with it (it has no tab before it); the rail keeps the drawer swipe on every tab.
        SideEffect { tabSwipe.enabled = !layout.tablet && !layout.small && !overTabs }
        // Hoisted so the tabs under a phone's session can follow its slide (see [coveredBy]).
        val sessionPage = session?.let { open -> key(open.id) {
            rememberPageBackState(animateEntrance = navigation.visit != initialVisit && !layout.tablet && !layout.small && layout.tabletop == null)
        } }
        val teamPageState = teamPage?.takeIf { team != null }?.let { page -> key(page) { rememberPageBackState(animateEntrance = true) } }
        val openDrawerFavorite: (riffet.contracts.FolderFavorite) -> Unit = { favorite ->
            navigation.drawerOpen = false
            val request = navigation.requestFavorite()
            fun acceptResult() = navigation.finishFavorite(request) && navigationScope.isActive && !store.unauthenticated.value
            scope.launch {
                val project = try {
                    store.openDirectory(favorite.path)
                } catch (cancellation: CancellationException) {
                    navigation.finishFavorite(request)
                    throw cancellation
                } catch (failure: Throwable) {
                    if (acceptResult()) {
                        snackbar?.show(failure.message?.takeIf { it.isNotBlank() } ?: cannotUseDirectory)
                    }
                    return@launch
                }
                if (acceptResult()) navigation.openStart(project.id)
            }
        }
        val startDrawer: @Composable () -> Unit = {
                val signedOut by store.unauthenticated.collectAsState()
                val rawStatus by store.listConnection.collectAsState()
                val needsRepairLabel = stringResource(Res.string.settings_paired_needs_repair)
                val drawerStatus = when {
                    signedOut -> riffet.ui.state.ConnectionView.Disconnected(needsRepairLabel)
                    list.error != null && !list.unreachable && rawStatus is riffet.ui.state.ConnectionView.Current ->
                        riffet.ui.state.ConnectionView.Disconnected(list.error.orEmpty())
                    else -> rawStatus
                }
                WorkbenchDrawer(
                    api = api,
                    store = store,
                    figures = drawerFigures,
                    connection = connection,
                    status = drawerStatus,
                    onPaired = onPaired,
                    onRepair = { address ->
                        navigation.drawerOpen = false
                        navigation.requestPairing(address)
                    },
                    onFavorite = openDrawerFavorite,
                    onDownloads = {
                        navigation.drawerOpen = false
                        navigation.statsOpen = false
                        navigation.downloadsOpen = true
                    },
                    onStats = {
                        navigation.drawerOpen = false
                        navigation.downloadsOpen = false
                        navigation.statsOpen = true
                    },
                    onProject = { projectId ->
                        navigation.drawerOpen = false
                        navigation.openStart(projectId)
                    },
                    onTerminalSessions = {
                        navigation.drawerOpen = false
                        importScope = ImportScope(null)
                    },
                    onExtensions = {
                        navigation.drawerOpen = false
                        navigation.extensionsOpen = true
                    },
                    operationScope = connectionScope,
                    connectionOperation = navigation.connectionOperation,
                    onAddServer = { navigation.drawerOpen = false; navigation.requestPairing() },
                    tabletSettings = if (layout.tablet) ({
                        navigation.drawerOpen = false
                        tabletSettings = true
                    }) else null,
                    tabletContent = if (layout.tablet) ({
                        TabletSidebarEntries(
                            teamRunning = remember(prepared.teamMemberRowStates) {
                                prepared.teamMemberRowStates.values.count { it.mark == MemberRowMark.RUNNING }
                            },
                            onNewSession = { navigation.openStart(null) },
                            onSearch = { tabletSearch = true },
                            onTeam = {
                                navigation.close()
                                navigation.tab = HomeTab.ASSISTANT
                                navigation.drawerOpen = false
                            },
                        )
                        Box(Modifier.fillMaxWidth().weight(1f)) {
                            sessionList(true, true) {
                                WorkbenchProjectShortcuts(api, store, onFavorite = openDrawerFavorite,
                                    onProject = { projectId -> navigation.openStart(projectId) })
                            }
                        }
                    }) else null,
                )
        }
        val endDrawer: @Composable () -> Unit = {
                val open = active
                val panes = LocalTabletPanes.current
                val close: (() -> Unit)? = if (panes?.detailsDocked == false) onTabletDetails else null
                val child = inlineSubagent.takeIf { panes?.detailsDocked == true && open != null }
                if (child != null && open != null) {
                    val back = { inlineSubagent = null }
                    androidx.compose.runtime.key(child.toolCallId) {
                        SubagentScreen(
                            store = store, target = child, project = list.projects.firstOrNull { it.id == open.projectId },
                            onBack = back, onReturnToSession = back, api = api,
                            onOpenFile = { path, line ->
                                navigation.fileTarget = FileTarget(path, line)
                                navigation.panel = ProjectPanel.FILES
                            },
                            onOpenVisualization = { path ->
                                navigation.fileTarget = FileTarget(path, null, visualization = true)
                                navigation.panel = ProjectPanel.FILES
                            },
                        )
                    }
                } else if (open != null) {
                    SessionDetailsPane(
                        store = store,
                        session = open,
                        project = list.projects.firstOrNull { it.id == open.projectId },
                        api = api,
                        controller = controller,
                        onOpenGit = { navigation.panel = ProjectPanel.GIT },
                        onOpenFiles = {
                            navigation.fileTarget = null
                            navigation.panel = ProjectPanel.FILES
                        },
                        onOpenFile = { path, line ->
                            navigation.fileTarget = FileTarget(path, line)
                            navigation.panel = ProjectPanel.FILES
                        },
                        onOpenTerminal = { id -> navigation.terminal = TerminalTarget(id, open.title) },
                        marks = installed.marks,
                        onRename = { renaming = true },
                        onFind = {
                            navigation.detailsOpen = false
                            store.find.open(null)
                        },
                        onDelete = if (list.canDeleteSessions && memberEntries == null) ({ deletion.request(open) }) else null,
                        deleteBusy = deletion.preparing != null,
                        onOpenSubagent = { entry ->
                            openSubagent(SubagentTarget(toolCallId = entry.toolCallId, name = entry.name), panes)
                        },
                        calls = prepared.calledSessionsOf(open.id),
                        onOpenCall = { target -> if (navigation.openCall(open.id, target)) selectOpenedSession(target) },
                        assistant = assistantEntries.takeIf { team == null && open.id == assistantMain?.id },
                        member = memberEntries,
                        onClose = close,
                    )
                } else if (memberEntries != null && onTeamRoot) {
                    MemberPaneStandalone(memberEntries, store, onClose = close)
                }
        }
        val body: @Composable () -> Unit = {
            val panes = LocalTabletPanes.current
            val tabletSubagent: (SubagentTarget) -> Unit = { target -> openSubagent(target, panes) }
            Box(Modifier.fillMaxSize().traceFirstDraw("workbench ${layout.windowWidth} x ${layout.windowHeight}; tablet=${layout.tablet}")) {
                if (layout.small) {
                    if (!covering) SmallWindowHome(store, list.sessions, onOpenSession = openSession)
                } else {
                    val tabsCover = (sessionPage.takeIf { covering } ?: teamPageState).takeIf { overTabs }
                    // Treat the covered tabs as in view whenever the covering page is sliding in or out
                    // (including back gestures), so KeyboardPadding and collectAsStateWhileShown stay in
                    // sync before the underlying tab is uncovered instead of snapping on the final frame.
                    val tabsUncovering by remember(tabsCover) {
                        derivedStateOf {
                            tabsCover != null && (tabsCover.dragging || tabsCover.settling || tabsCover.revealed > 0f || tabsCover.preview > 0f)
                        }
                    }
                    CompositionLocalProvider(
                        LocalPageActive provides (LocalPageActive.current && !overTabs),
                        LocalPageInView provides (LocalPageInView.current || (LocalPageActive.current && tabsUncovering)),
                    ) {
                    val activeTabs = riffet.ui.theme.visualWorkActive()
                    val ime = WindowInsets.ime
                    val density = LocalDensity.current
                    LaunchedEffect(installed, activeTabs, tabPager, ime, density, load) {
                        if (!activeTabs) return@LaunchedEffect
                        installed.tempo.awaitContent()
                        fun canWarm() = load.canWarm && installed.tempo.work.idle && !installed.tempo.pending &&
                            !tabPager.isScrollInProgress && !navigation.drawerOpen && !navigation.detailsOpen &&
                            ime.getBottom(density) == 0
                        while (tabPager.hasUnmountedPages()) {
                            // Let queued work drain before starting the spacing interval.
                            snapshotFlow { canWarm() }.first { it }
                            delay(riffet.contracts.ANDROID_TAB_WARM_INTERVAL_MS.toLong())
                            if (canWarm()) tabPager.mountNextNearest()
                        }
                    }
                    // Retain the tabs under a session; covered controls leave the accessibility tree.
                    val tabBounds = if (topHalf != null && active == null) Modifier.fillMaxWidth().height(topHalf).clipToBounds()
                        else Modifier.fillMaxSize()
                    val opaquePage = pageColor().alpha == 1f
                    Box(tabBounds.then(if (overTabs) Modifier.clearAndSetSemantics { } else Modifier)
                        .coveredBy(
                            tabsCover,
                            opaqueCover = covering && !layout.tablet && layout.tabletop == null && opaquePage,
                        )
                        // The tabs' swipes, over the pages and the bar alike; the drawers are the surface outside.
                        .swipeSurface(tabSwipe)) {
                        val tabs = rememberSaveableStateHolder()
                        val mergedTabs = remember(homeProject != null, list.loaded, list.error == null, team != null) {
                            buildSet {
                                if (homeProject != null || list.loaded && list.error == null) add(HomeTab.NEW_SESSION)
                                if (team != null) add(HomeTab.ASSISTANT)
                            }
                        }
                        val onSelectTab: (HomeTab) -> Unit = remember(load, tabSwipeScope, tabSwipe, navigation) {
                            {
                                if (tabSwipe.select(it.ordinal)) {
                                    load.tabSwitching(tabSwipeScope)
                                    navigation.tab = it
                                }
                            }
                        }
                        WorkbenchTabChrome(
                            navigation = navigation,
                            onTab = onSelectTab,
                            waiting = waiting.tasks + approvalCount,
                            teamWaiting = waiting.team,
                            rail = false,
                            // Without a team the assistant's composer folds the bar beside it.
                            dockTab = HomeTab.ASSISTANT.takeIf { !layout.tablet && team == null && assistantMain != null },
                            // The composer and bar are one dock wherever a tab root ends in a composer (mobile.md §1.1): 新会话
                            // (or its setup card) once the projects are known, and 团队's conversation or fresh member's page.
                            mergedTabs = mergedTabs,
                            position = { tabPager.position },
                            heading = { HomeTab.entries[tabSwipe.heading] },
                            isSwiping = { tabSwipe.isSwiping || tabPager.isScrollInProgress },
                        ) {
                            // The leaving tab stays composed while it is in view but no longer owns back or input.
                            val tabInsets = systemBarsPadding(includeDisplayCutout = false)
                            RiffetRetainedTabPager(
                                selected = { navigation.tab.ordinal },
                                onSelect = { navigation.tab = HomeTab.entries[it] },
                                state = tabPager,
                                // Include the system bars, then restore the safe area inside each page.
                                modifier = Modifier.coverSystemBars(tabInsets),
                            ) { page ->
                                val shown = HomeTab.entries[page]
                                // Touch follows where the pages are heading, not where they settled: the
                                // page a release is sliding to takes the next tap at once. A page sliding
                                // away keeps its controls out of reach without consuming, so a swipe that
                                // starts on it still reaches the drawers' arbiter. Read at hit time.
                                val parentActiveState = rememberUpdatedState(LocalPageActive.current)
                                val parentInViewState = rememberUpdatedState(LocalPageInView.current)
                                val pageActiveState = remember(navigation, shown) {
                                    derivedStateOf { parentActiveState.value && navigation.tab == shown }
                                }
                                val inViewState = remember(tabPager, page) {
                                    derivedStateOf { kotlin.math.abs(tabPager.position - page) < 1f }
                                }
                                val pageInViewState = remember(tabPager, tabSwipe, page, inViewState) {
                                    derivedStateOf {
                                        (parentActiveState.value || parentInViewState.value) && inViewState.value &&
                                            (tabSwipe.isSwiping || !tabPager.isScrollInProgress || page == tabSwipe.heading)
                                    }
                                }
                                val pageVisibility = remember(shown, pageActiveState, pageInViewState) {
                                    PageVisibility(activeState = pageActiveState, inViewState = pageInViewState)
                                }
                                val hideSemantics by remember(pageActiveState, tabSwipe) {
                                    derivedStateOf { !pageActiveState.value && !tabSwipe.isSwiping }
                                }
                                Box(Modifier.fillMaxSize().padding(tabInsets)
                                    .drawWithContent { if (inViewState.value) drawContent() }
                                    .focusProperties { canFocus = pageVisibility.active }
                                    .then(if (hideSemantics) Modifier.clearAndSetSemantics { } else Modifier)) {
                                    CompositionLocalProvider(
                                        LocalPageActive provides pageActiveState.value,
                                        LocalPageInView provides pageInViewState.value,
                                        LocalPageVisibility provides pageVisibility,
                                    ) {
                                        tabs.SaveableStateProvider(shown.name) {
                                            when (shown) {
                                                HomeTab.NEW_SESSION -> TabComposerDock(enabled = !layout.tablet, merged = true) {
                                                    val editor = navigation.linkDraft ?: drafts
                                                    key(editor) {
                                                        CompositionLocalProvider(LocalComposerDrafts provides editor) {
                                                            ProjectHome(
                                                                store = store,
                                                                api = api,
                                                                project = homeProject,
                                                                onSelectProject = { navigation.projectId = it.id },
                                                                configs = homeConfigs,
                                                                onOpenMenu = if (layout.tablet) openTabletMenu else openMenu,
                                                                onOpenSession = openSession,
                                                                onImportSession = { importScope = ImportScope(homeProject?.id) },
                                                                onOpenTerminal = { id, title -> navigation.terminal = TerminalTarget(id, title) },
                                                                onRepair = { navigation.requestPairing(api?.baseUrl) },
                                                            )
                                                        }
                                                    }
                                                }
                                                HomeTab.ASSISTANT -> if (team != null && teamCurrent != null) TeamTab(
                                                    store = store,
                                                    members = team,
                                                    current = teamCurrent,
                                                    root = teamMain,
                                                    onSwitch = switchTeam,
                                                    onPickTopic = { picked ->
                                                        teamTopicId = picked.id
                                                        teamNewTopic = false
                                                    },
                                                    onOpenDetails = if (layout.tablet) onTabletDetails else ({ navigation.detailsOpen = true }),
                                                    onOpenSession = openSession,
                                                    onNewMember = { navigation.teamPage = TeamPage.New },
                                                    onOpenMenu = if (layout.tablet) openTabletMenu else null,
                                                    conversation = { main, header ->
                                                        // A conversation opened over the tabs owns the transcript, so this page waits behind it.
                                                        if (session == null) TabComposerDock(enabled = !layout.tablet, merged = true) { SessionScreen(
                                                            store = store,
                                                            session = main,
                                                            writeScope = scope,
                                                            onBack = openMenu,
                                                            project = list.projects.firstOrNull { it.id == main.projectId },
                                                            preferences = preferences,
                                                            api = api,
                                                            controller = teamController,
                                                            context = store.context.collectAsState().value,
                                                            onOpenDetails = if (layout.tablet) onTabletDetails else ({ navigation.detailsOpen = true }),
                                                            onOpenSession = openSession,
                                                            onOpenSubagent = tabletSubagent,
                                                            onOpenTerminal = { id -> navigation.terminal = TerminalTarget(id, main.title) },
                                                            onOpenAgentSettings = if (api != null && main.agent != "chat" && !list.objectServers.containsKey(main.id)) ({
                                                                launchOnly -> navigation.pages.push(RiffetPage.AgentSettings(main, launchOnly))
                                                            }) else null,
                                                            onOpenFile = { path, line ->
                                                                navigation.fileTarget = FileTarget(path, line)
                                                                navigation.panel = ProjectPanel.FILES
                                                            },
                                                            onOpenVisualization = { path ->
                                                                navigation.fileTarget = FileTarget(path, null, visualization = true)
                                                                navigation.panel = ProjectPanel.FILES
                                                            },
                                                            focus = navigation.focus
                                                                ?.takeIf { it.sessionId == main.id }
                                                                ?.let { TimelineFocusTarget(it.sequence, it.token) },
                                                            presenter = installed.presenter,
                                                            onReading = installed.onReading,
                                                            marks = installed.marks,
                                                            member = teamCurrent,
                                                            header = header,
                                                        ) }
                                                    },
                                                    page = { member, header ->
                                                        TabComposerDock(enabled = !layout.tablet, merged = true) { MemberPage(
                                                            store = store,
                                                            api = api,
                                                            member = member,
                                                            project = list.projects.firstOrNull { it.id == member.projectId },
                                                            header = header,
                                                            // The first send stays on the tab: the page becomes the conversation it started.
                                                            onOpenSession = { made ->
                                                                store.refresh()
                                                                teamStarted = made
                                                                teamTopicId = made.id
                                                                teamNewTopic = false
                                                            },
                                                            head = if (member.continuous) null else ({ FreshMemberIntro(member) }),
                                                            onStarted = { backend, profile, model ->
                                                                scope.launch {
                                                                    val saved = runCatching { api?.rememberMemberTarget(member.id, backend, profile, model) }.getOrNull()
                                                                    if (saved != null) store.applyTeamMember(saved)
                                                                }
                                                            },
                                                        ) }
                                                    },
                                                ) else when {
                                                    // A conversation opened over the tabs owns the transcript, so this page waits behind it.
                                                    assistantMain != null -> if (session == null) key(assistantMain.id) {
                                                        TabComposerDock(enabled = true) { SessionScreen(
                                                            store = store,
                                                            session = assistantMain,
                                                            writeScope = scope,
                                                            onBack = openMenu,
                                                            onOpenMenu = if (layout.tablet) openTabletMenu else openMenu,
                                                            assistantPacks = assistantSetup.packs.orEmpty(),
                                                            project = assistantProject,
                                                            api = api,
                                                            controller = assistantController,
                                                            context = store.context.collectAsState().value,
                                                            onOpenDetails = if (layout.tablet) onTabletDetails else ({ navigation.detailsOpen = true }),
                                                            onOpenSession = openSession,
                                                            onOpenSubagent = tabletSubagent,
                                                            onOpenTerminal = { id -> navigation.terminal = TerminalTarget(id, assistantMain.title) },
                                                            onOpenAgentSettings = if (api != null && assistantMain.agent != "chat" && !list.objectServers.containsKey(assistantMain.id)) ({
                                                                launchOnly -> navigation.pages.push(RiffetPage.AgentSettings(assistantMain, launchOnly))
                                                            }) else null,
                                                            focus = navigation.focus
                                                                ?.takeIf { it.sessionId == assistantMain.id }
                                                                ?.let { TimelineFocusTarget(it.sequence, it.token) },
                                                            presenter = installed.presenter,
                                                            onReading = installed.onReading,
                                                            marks = installed.marks,
                                                        ) }
                                                    }
                                                    assistantProject != null -> AssistantHome(
                                                        store = store,
                                                        api = api,
                                                        project = assistantProject,
                                                        configs = homeConfigs,
                                                        entries = assistantEntries,
                                                        onOpenMenu = if (layout.tablet) openTabletMenu else openMenu,
                                                        onOpenSession = { made ->
                                                            assistantStarted = made
                                                            store.refresh()
                                                            navigationScope.launch {
                                                                androidx.compose.runtime.withFrameNanos { } // compose-pitfalls: allow one-frame selection yield
                                                                if (navigation.session == null) store.select(made)
                                                            }
                                                        },
                                                        onStarted = { backend, profile, model ->
                                                            scope.launch {
                                                                val saved = runCatching { api?.rememberAssistant(backend, profile, model) }.getOrNull()
                                                                if (saved != null) store.applyTeamMember(saved)
                                                            }
                                                        },
                                                    )
                                                    else -> EmptyPane()
                                                }
                                                HomeTab.TASKS -> if (layout.tablet) {
                                                    Box(Modifier.fillMaxSize()) {
                                                        EmptyPane()
                                                        if (panes?.sidebarDocked == false) PageBarAction(
                                                            RiffetIcons.Menu, stringResource(Res.string.session_open_sidebar), openTabletMenu,
                                                        )
                                                    }
                                                } else {
                                                    sessionList(false, false, null)
                                                }
                                                HomeTab.SETTINGS -> if (!layout.tablet) CompositionLocalProvider(LocalTabMenu provides openMenu) { settings() }
                                            }
                                        }
                                    }
                                    Spacer(Modifier.matchParentSize().blockTouchesWhen { !parentActiveState.value || tabSwipe.heading != page })
                                }
                            }
                        }
                    }
                    }
                }
                if (teamCovering && teamPage != null) CompositionLocalProvider(LocalPageActive provides (LocalPageActive.current && !covering)) {
                    Box(Modifier.fillMaxSize().keyboardPadding()) {
                        SwipeBackPage(
                            canGoBack = !covering && !navigation.detailsOpen,
                            onBack = { navigation.teamPage = null },
                            state = teamPageState ?: rememberPageBackState(animateEntrance = true),
                            cover = sessionPage.takeIf { covering },
                        ) { back ->
                            when (teamPage) {
                                TeamPage.New -> MemberEditPage(
                                    store = store,
                                    api = api,
                                    onBack = back,
                                    onCreated = { made ->
                                        switchMember(made)
                                        navigation.teamPage = null
                                    },
                                )
                            }
                        }
                    }
                }
                if (covering) Box(Modifier.fillMaxSize().keyboardPadding()) {
                    sessionPane(session, layout.tablet || layout.small || layout.tabletop != null, sessionPage)
                }
            }
        }
        val currentBody = rememberUpdatedState(body)
        val stableBody = remember { movableContentOf { currentBody.value() } }
        if (layout.tablet) {
            LaunchedEffect(navigation) {
                snapshotFlow { navigation.tab }.collect { current ->
                    if (current == HomeTab.SETTINGS) {
                        tabletSettings = true
                        navigation.tab = HomeTab.NEW_SESSION
                    }
                }
            }
            TabletWorkbenchPanes(
                startOpen = navigation.drawerOpen && !closeLeft,
                onStartOpenChange = { navigation.drawerOpen = it },
                endOpen = navigation.detailsOpen && !closeRight,
                onEndOpenChange = { navigation.detailsOpen = it; if (!it) inlineSubagent = null },
                endEnabled = active != null || memberEntries != null && onTeamRoot,
                startDrawer = startDrawer,
                endDrawer = endDrawer,
                content = stableBody,
            )
            if (tabletSettings) TabletSettingsSheet(onDismiss = { tabletSettings = false }, content = settings)
        } else if (layout.small || layout.tabletop != null) stableBody() else SideDrawers(
            startOpen = navigation.drawerOpen && !closeLeft,
            onStartOpenChange = { open ->
                if (open) navigation.detailsOpen = false
                navigation.drawerOpen = open
            },
            endOpen = navigation.detailsOpen && !closeRight,
            onEndOpenChange = { open ->
                if (open) navigation.drawerOpen = false
                navigation.detailsOpen = open
            },
            endEnabled = covering || onTeamTab && (active != null || memberEntries != null && onTeamRoot),
            startEnabled = !overTabs && onFirstTab,
            backSwipe = { navigation.backSwipeFor(drawerBackTarget) },
            startDrawer = startDrawer,
            endDrawer = endDrawer,
            content = stableBody,
        )
    }
    }

    if (LocalPageActive.current && renaming && session != null) {
        RenameSessionDialog(
            initial = session.title,
            onDismiss = { renaming = false },
            onConfirm = { title ->
                renaming = false
                if (title != session.title) controller?.update(SessionUpdate(title = title))
            },
        )
    }
    SessionDeletionDialog(deletion)
    AssistantSheets(assistantSetup, assistantSheet, onDismiss = { assistantSheet = null })
    importScope?.let { target ->
        if (api != null) ExternalSessionPickerSheet(
            api = api,
            store = store,
            projects = list.projects,
            projectId = target.projectId,
            onOpen = { imported ->
                navigation.tab = HomeTab.TASKS
                openSession(imported)
            },
            onDismiss = { importScope = null },
        )
    }
}

/** Isolated tab-back registration so flipping off/on TASKS does not recompose Workbench root. */
@Composable
private fun RegisterTabBackTarget(navigation: RiffetNavigation, target: TabBackTarget) {
    val offTasks by remember(navigation) { derivedStateOf { navigation.tab != HomeTab.TASKS } }
    RegisterPageBackTarget(target, enabled = offTasks)
}

/** Isolated tab-chrome wrapper so reading `navigation.tab` does not recompose Workbench body or pages. */
@Composable
private fun WorkbenchTabChrome(
    navigation: RiffetNavigation,
    onTab: (HomeTab) -> Unit,
    waiting: Int,
    teamWaiting: Int,
    rail: Boolean,
    dockTab: HomeTab?,
    mergedTabs: Set<HomeTab>,
    position: () -> Float,
    heading: () -> HomeTab,
    isSwiping: () -> Boolean,
    content: @Composable () -> Unit,
) {
    HomeShell(
        tab = navigation.tab,
        onTab = onTab,
        waiting = waiting,
        teamWaiting = teamWaiting,
        rail = rail,
        dockTab = dockTab,
        mergedTabs = mergedTabs,
        position = position,
        heading = heading,
        isSwiping = isSwiping,
        content = content,
    )
}

private class ImportScope(val projectId: String?)

/**
 * 新建任务's project: the one asked for, else the last used, else the busiest.
 */
@Composable
private fun rememberHomeProject(list: riffet.ui.state.SessionListState, navigation: RiffetNavigation, preferences: AppPreferences): Project? {
    val project: Project? = remember(list.projects, list.sessions, navigation.projectId) {
        homeProjectOf(list, navigation.projectId, preferences.string(PreferenceKeys.PROJECT))
    }
    LaunchedEffect(project?.id) {
        project?.id?.let { preferences.setString(PreferenceKeys.PROJECT, it) }
    }
    return project
}

/** The project the new-session page opens on: the one asked for, else the last used, else the busiest. */
private fun homeProjectOf(list: riffet.ui.state.SessionListState, requested: String?, saved: String?): Project? {
    val live = list.projects.filter { it.archivedAt == null && !it.isAssistant && it.system != "task-workspace" }
    return live.firstOrNull { it.id == requested }
        ?: live.firstOrNull { it.id == saved }
        ?: visibleGroups(live, list.sessions, "", false).firstOrNull()?.project
        ?: live.firstOrNull()
}

/** A release faster than this turns the tab even on a short swipe (the pager's own fling threshold). */
private val TAB_FLING_VELOCITY = 400.dp

/** The assistant and team roots share one selection. A queued frame can arrive after a new visit. */
@Composable
private fun BindAssistantTab(
    installed: InstalledWorkbench,
    navigation: RiffetNavigation,
    setup: AssistantSetup,
    savedZone: String?,
    legacyAssistant: Boolean,
    main: Session?,
) {
    // Packs may have changed in settings since the previous visit.
    if (legacyAssistant) LaunchedEffect(setup) { setup.loadPacks() }
    if (main == null) return
    val store = installed.store
    LaunchedEffect(store, main.id) {
        androidx.compose.runtime.withFrameNanos { } // compose-pitfalls: allow one-frame assistant selection yield
        if (navigation.tab != HomeTab.ASSISTANT || navigation.session != null || store.unauthenticated.value) return@LaunchedEffect
        if (store.selected.value?.id != main.id) store.select(main)
    }
    if (!legacyAssistant) return
    val zone = riffet.ui.timeline.platformTimeZoneId()
    if (savedZone != zone) LaunchedEffect(store, main.id, savedZone, zone) {
        runCatching { installed.api.reportAssistantTimeZone(zone) }.getOrNull()?.let(store::applySavedSettings)
    }
}

/** Writes finish on the installed server. Closing a panel also requires the same member and visit. */
@Composable
private fun memberPaneEntries(
    installed: InstalledWorkbench,
    navigation: RiffetNavigation,
    member: AgentMember?,
    setup: AssistantSetup,
    currentSessionId: String?,
    onSheet: (AssistantSheet) -> Unit,
    openSession: (Session) -> Unit,
): MemberPaneEntries? {
    val currentMemberId by rememberUpdatedState(member?.id)
    if (member == null) return null
    val store = installed.store
    val api = installed.api
    fun write(action: suspend () -> Unit) {
        installed.scope.launch {
            try {
                action()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                store.reportListError(failure.message?.takeIf { it.isNotBlank() } ?: getString(Res.string.app_operation_failed))
            }
        }
    }
    return MemberPaneEntries(
        member = member,
        setup = setup,
        onSheet = onSheet,
        onAbilities = {
            navigation.detailsOpen = false
            navigation.abilitiesProject = member.projectId
            navigation.abilitiesOpen = true
        },
        currentSessionId = currentSessionId,
        onOpenSession = { target ->
            navigation.detailsOpen = false
            if (target.id != currentSessionId) openSession(target)
        },
        onPin = { pinned -> write { store.applyTeamMember(api.setTeamMemberPinned(member.id, pinned)) } },
        onArchive = {
            val visit = navigation.visit
            write {
                store.applyTeamMember(api.archiveTeamMember(member.id))
                if (navigation.visit == visit && currentMemberId == member.id) navigation.detailsOpen = false
            }
        },
        onDelete = {
            val visit = navigation.visit
            write {
                api.deleteTeamMember(member.id)
                store.removeTeamMember(member.id)
                if (navigation.visit == visit && currentMemberId == member.id) {
                    navigation.detailsOpen = false
                    if (navigation.session?.agentMemberId == member.id) navigation.close()
                }
            }
        },
    )
}
