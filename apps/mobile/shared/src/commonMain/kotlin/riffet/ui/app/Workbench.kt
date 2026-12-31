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

import androidx.compose.foundation.background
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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.getString
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentMember
import riffet.contracts.Session
import riffet.shared.AppPreferences
import riffet.shared.CallDelivery
import riffet.shared.MemberRowMark
import riffet.shared.PreferenceKeys
import riffet.shared.RiffetApi
import riffet.shared.RiffetConnection
import riffet.shared.SessionUpdate
import riffet.shared.createAppPreferences
import riffet.shared.deliveryMember
import riffet.shared.deliveryWorktree
import riffet.shared.memberAvatarUrl
import riffet.shared.memberOf
import riffet.shared.memberSessions
import riffet.shared.rememberMemberTarget
import riffet.shared.sortTeamMembers
import riffet.ui.assistant.AssistantSetup
import riffet.ui.assistant.AssistantSheet
import riffet.ui.assistant.AssistantSheets
import riffet.ui.composer.LocalComposerDrafts
import riffet.ui.design.AdaptiveConversationMinWidth
import riffet.ui.design.AdaptiveDetailsWidth
import riffet.ui.design.AdaptiveDockedSidebarMinWidth
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.TempoCapability
import riffet.ui.design.TempoDeferred
import riffet.ui.focus.keyboardPadding
import riffet.ui.gesture.swipeSurface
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
import riffet.ui.pager.RiffetRetainedTabPager
import riffet.ui.pager.rememberRetainedTabPagerState
import riffet.ui.team.FreshMemberIntro
import riffet.ui.team.LocalMemberAvatarUrl
import riffet.ui.team.MemberEditPage
import riffet.ui.team.MemberPage
import riffet.ui.team.MemberPaneStandalone
import riffet.ui.team.TeamEmptyState
import riffet.ui.team.TeamTab
import riffet.ui.theme.LocalPageActive
import riffet.ui.theme.LocalPageInView
import riffet.ui.theme.LocalPageVisibility
import riffet.ui.theme.PageVisibility
import riffet.ui.theme.collectAsStateWhileShown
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
    val openUsageDetails = riffet.ui.pickers.LocalOpenUsageDetails.current
    val plugins = riffet.ui.agents.rememberPluginServer()?.plugins
    val drawerFigures = remember(api) { api?.let { DrawerFigures(it, createAppPreferences()) } }
    val prepared by store.listPresentation.collectAsStateWhileStarted()
    val list = prepared.list
    val session = navigation.session
    // Like PageHost, a session already present at mount has no source page to slide over.
    val initialVisit = remember(navigation) { navigation.visit.takeIf { session != null } }
    val drafts = LocalComposerDrafts.current
    val snackbar = LocalRiffetSnackbar.current

    RestoreWorkbenchNavigation(navigation, store, prepared, preferences)

    // Standing team members (docs/TEAM.md): 团队 shows the active member, or an empty state until one is created.
    val team = list.teamMembers
    val teamPage = navigation.teamPage
    val sessionMember = remember(session?.id, session?.agentMemberId, list.projects, team, list.objectServers) {
        session?.let { memberOf(it, list) }
    }
    // The member the 团队 tab rests on (mobile.md §9.12): the one last opened on this device, else the first in order.
    var teamMemberId by remember(preferences) { mutableStateOf(preferences.string(PreferenceKeys.TEAM_MEMBER)) }
    val teamCurrent = remember(team, prepared, teamMemberId) {
        team?.let { members ->
            val sorted = if (prepared.locale.isNotEmpty()) prepared.sortedTeamMembers
                else sortTeamMembers(members, list.settings?.teamMemberOrder)
            sorted.firstOrNull { it.id == teamMemberId } ?: sorted.firstOrNull()
        }
    }
    // Which conversation the tab shows for its member: the picked one else its newest, none while a new one is
    // being started; a conversation sent from the member's own page, until the list has it. Keyed by ownerId in
    // value rather than remember(teamCurrent?.id) so cross-member deep links keep their target conversation.
    var teamTopic by remember { mutableStateOf(TeamTopicSelection()) }
    val teamMain = remember(teamCurrent, prepared, teamTopic) {
        teamCurrent?.let { member ->
            val state = teamTopic.takeIf { it.ownerId == member.id } ?: TeamTopicSelection()
            if (state.newTopic) return@let null
            val picked = state.pickedId?.let { id ->
                val listed = prepared.sessionById(id)
                if (listed != null) listed.takeIf { it.archivedAt == null }
                else state.started?.takeIf { it.id == id && it.archivedAt == null }
            }
            picked ?: memberSessions(member, prepared.list).firstOrNull()
        }
    }
    val switchTeam: (AgentMember, Boolean) -> Unit = { member, newTopic ->
        teamMemberId = member.id
        preferences.setString(PreferenceKeys.TEAM_MEMBER, member.id)
        teamTopic = TeamTopicSelection(ownerId = member.id, newTopic = newTopic)
    }
    val switchMemberSession: (AgentMember, String?) -> Unit = { member, sessionId ->
        teamMemberId = member.id
        preferences.setString(PreferenceKeys.TEAM_MEMBER, member.id)
        teamTopic = TeamTopicSelection(ownerId = member.id, pickedId = sessionId)
    }
    val switchMember: (AgentMember) -> Unit = { switchTeam(it, false) }
    // Keep Workbench's top scope free of navigation.tab reads so swiping or tapping tabs never
    // recomposes the workbench tree or recreates tab lambdas. Tab-1 details & selection live in
    // BindAssistantTab and inside endDrawer (only composed while the drawer is open).
    val assistantSetup = remember(api, scope, (sessionMember ?: teamCurrent)?.id) {
        AssistantSetup(api, scope, (sessionMember ?: teamCurrent)?.id)
    }
    var assistantSheet by remember { mutableStateOf<AssistantSheet?>(null) }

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
    val openChildSession: (String, Session) -> Unit = { callerId, target ->
        focusManager.clearFocus()
        keyboard?.hide()
        if (navigation.pushSession(callerId, target)) {
            navigation.session?.let(::selectOpenedSession)
        }
    }
    val backFromSession: () -> Unit = {
        val tabSessionId = if (navigation.tab == HomeTab.ASSISTANT) teamMain?.id else null
        navigation.backFromSession(tabSessionId) { id -> store.list.value.sessions.firstOrNull { it.id == id } }
            ?.let(::selectOpenedSession)
    }

    ResolveWorkbenchRequest(navigation, store, prepared, switchMemberSession, openSession)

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
    LaunchedEffect(sessionController, session?.agent, session?.backendProfileId, session?.projectId) {
        val open = session ?: return@LaunchedEffect
        sessionController?.load(open.agent ?: "cursor", open.backendProfileId, open.projectId)
    }
    // One delete confirmation for the list's menu and the details drawer. A conversation removed here
    // or on another device closes its page (back to the list) and any confirmation for it.
    val deletion = rememberSessionDeletion(store, scope)
    val backAfterDeletion by rememberUpdatedState(backFromSession)
    LaunchedEffect(store, deletion, drafts) {
        store.removedSessions.collect { ids ->
            deletion.forget(ids)
            for (id in ids) drafts?.forget(id)
            val (topChanged, exposed) = navigation.pruneSessions(ids) { id ->
                store.list.value.sessions.firstOrNull { it.id == id }
            }
            if (topChanged) exposed?.let(::selectOpenedSession)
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

    val approvalHub = riffet.ui.agents.LocalPluginHub.current
    val approvalServers = remember(list.servers) { listOf("") + list.servers.filter { it.self != true && it.outbound && it.compatible }.map { it.id } }
    LaunchedEffect(installed, approvalHub, approvalServers) {
        installed.tempo.awaitContent()
        installed.tempo.work.checkpoint()
        approvalServers.forEach { approvalHub?.server(it)?.approvals?.ensureLoaded() }
        installed.inbox.ensureLoaded()
    }
    val waiting = prepared.badges
    val approvalsFlow = remember(approvalHub) { approvalHub?.allApprovals ?: kotlinx.coroutines.flow.MutableStateFlow(emptyList()) }
    val approvalCount by remember(approvalsFlow) { approvalsFlow.map { it.size }.distinctUntilChanged() }.collectAsState(approvalsFlow.value.size)
    // Compute inbox snapshot off the main thread so background session-list ticks never scan and sort
    // hundreds of sessions synchronously during Workbench composition.
    val inboxSnapshotFlow = remember(store, installed.inbox, approvalsFlow) {
        combine(store.listPresentation, installed.inbox.state, approvalsFlow) { pres, inbox, approvals ->
            riffet.ui.state.buildInboxSnapshot(pres.list, inbox, approvals, riffet.ui.state.InboxFilter.PENDING)
        }.distinctUntilChanged().flowOn(Dispatchers.Default)
    }
    // 新建任务's project, as the web's `lastTaskProject`.
    val homeProject = rememberHomeProject(list, navigation, preferences)
    val homeConfigs = rememberHomeConfigs(api, preferences)
    // The terminal import picker: the project it opens in, or none for every project.
    var importScope by remember { mutableStateOf<ImportScope?>(null) }
    var tabletSettings by remember { mutableStateOf(false) }
    var tabletSearch by remember { mutableStateOf(false) }
    var inlineSubagent by remember(session?.id ?: teamMain?.id) { mutableStateOf<SubagentTarget?>(null) }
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

    // One screen per session frame: switching starts a fresh transcript, folds and draft rather than
    // carrying the last session's over. [paned] drops the slide: beside the list it is not a page.
    val sessionPane: @Composable (Session, Boolean, PageBackState?, PageBackState?, Boolean) -> Unit = { open, paned, sessionPage, coverPage, isTop ->
        key(open.id) {
            val panes = LocalTabletPanes.current
            SwipeBackPage(
                canGoBack = isTop && !navigation.detailsOpen,
                onBack = backFromSession,
                mode = if (paned || panes != null || !isTop) PageSwipeMode.NONE else PageSwipeMode.FULL,
                state = sessionPage ?: rememberPageBackState(animateEntrance = !paned),
                cover = coverPage,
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
                    controller = if (isTop) sessionController else null,
                    context = store.context.collectAsState().value,
                    onOpenDetails = if (panes != null) onTabletDetails else ({ navigation.detailsOpen = true }),
                    onOpenMenu = if (panes?.sidebarDocked == false) openTabletMenu else null,
                    onOpenSession = { target -> openChildSession(open.id, target) },
                    onOpenSubagent = { target -> openSubagent(target, panes) },
                    onOpenTerminal = { id -> navigation.terminal = TerminalTarget(id, open.title) },
                    onOpenGit = { navigation.openGit(open) },
                    onOpenAgentSettings = if (api != null && open.agent != "chat" && !list.objectServers.containsKey(open.id)) ({
                        launchOnly -> navigation.pages.push(RiffetPage.AgentSettings(open, launchOnly))
                    }) else null,
                    onOpenFile = { path, line -> navigation.openFiles(open, path, line) },
                    onOpenVisualization = { path -> navigation.openFiles(open, path, visualization = true) },
                    focus = navigation.focus
                        ?.takeIf { it.sessionId == open.id }
                        ?.let { TimelineFocusTarget(it.sequence, it.token) },
                    presenter = installed.presenter,
                    onReading = installed.onReading,
                    marks = installed.marks,
                    member = null,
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
        TabSwipe(
            tabPager,
            tabSwipeScope,
            onSwitching = { load.tabSwitching(tabSwipeScope) },
            onMotionChange = { active -> load.setInteractiveMotion(tabSwipeScope, active) },
        )
    }
    SideEffect {
        tabSwipe.settle = tabSettle
        tabSwipe.minFlingVelocity = tabFlingVelocity
    }
    BindAssistantTab(
        installed = installed,
        navigation = navigation,
        savedZone = list.settings?.assistant?.timeZone,
        savedLocale = list.settings?.assistant?.locale,
        teamCurrentPresent = teamCurrent != null,
        teamPageOpen = teamPage != null,
        teamMain = teamMain,
        teamController = teamController,
        isSwiping = { tabSwipe.isSwiping || tabPager.isScrollInProgress },
    )
    LaunchedEffect(tabPager, load) {
        var wasScrolling = false
        snapshotFlow { tabPager.isScrollInProgress }.collectLatest { scrolling ->
            if (scrolling) {
                wasScrolling = true
                while (true) { // compose-pitfalls: allow bounded to active pager scroll gesture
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
        LocalHasTeam provides true,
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
            val hasInspector = session != null || (navigation.tab == HomeTab.ASSISTANT && teamPage == null && (teamMain != null || teamCurrent != null))
            if (layout.small || layout.tabletop != null && !layout.tablet || !hasInspector) false
            else { onTabletDetails(); true }
        }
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
        val teamCovering = teamPage != null
        val overTabs = covering || teamCovering
        // With the bottom bar, a horizontal drag moves between tabs and only 新会话 opens the drawer
        // with it (it has no tab before it); the rail keeps the drawer swipe on every tab.
        SideEffect { tabSwipe.enabled = !layout.tablet && !layout.small && !overTabs }
        // Hoisted so the tabs under a phone's session stack (and lower session frames under a pushed call) follow the slide.
        val sessionStack = navigation.sessionStack
        // A sibling replacement keeps the same depth. Only the first visit over the tabs enters.
        val rootVisit = if (covering) remember(navigation) { navigation.visit } else null
        val sessionPages = sessionStack.mapIndexed { index, open ->
            key(open.id) {
                rememberPageBackState(
                    animateEntrance = (index > 0 || navigation.visit == rootVisit && rootVisit != initialVisit) && !layout.tablet && !layout.small && layout.tabletop == null,
                )
            }
        }
        val sessionPage = sessionPages.firstOrNull()
        val teamPageState = teamPage?.let { page -> key(page) { rememberPageBackState(animateEntrance = true) } }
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
                    onUsage = { details ->
                        navigation.drawerOpen = false
                        navigation.downloadsOpen = false
                        val directory = plugins?.state?.value
                        if (details != null && openUsageDetails != null &&
                            (directory?.loaded != true || directory.plugins.any { it.id == details.pluginId && it.enabled })
                        ) {
                            openUsageDetails(details) { drawerFigures?.invalidate(details) }
                        } else {
                            navigation.statsOpen = true
                        }
                    },
                    onTerminalSessions = {
                        navigation.drawerOpen = false
                        importScope = ImportScope(null)
                    },
                    onPlugins = {
                        navigation.drawerOpen = false
                        navigation.pluginsOpen = true
                    },
                    operationScope = connectionScope,
                    connectionOperation = navigation.connectionOperation,
                    onAddServer = { navigation.drawerOpen = false; navigation.requestPairing() },
                    inboxContent = {
                        val inboxSnapshot by inboxSnapshotFlow.collectAsState(riffet.ui.state.InboxSnapshot())
                        riffet.ui.inbox.InboxDrawerPreview(
                            snapshot = inboxSnapshot,
                            active = navigation.drawerOpen,
                            onOpenInbox = {
                                navigation.drawerOpen = false
                                navigation.inboxOpen = true
                            },
                            onOpenSession = { target ->
                                navigation.drawerOpen = false
                                openSession(target)
                            },
                            onOpenSessionById = { id ->
                                navigation.drawerOpen = false
                                navigation.request(id)
                            },
                            onOpenApproval = { entry ->
                                navigation.drawerOpen = false
                                navigation.openApproval(entry.serverId, entry.approval.pluginId, entry.approval.id)
                            },
                        )
                    },
                    tabletSettings = if (layout.tablet) ({
                        navigation.drawerOpen = false
                        tabletSettings = true
                    }) else null,
                    tabletContent = if (layout.tablet) ({
                        val tabletInboxCount by remember(inboxSnapshotFlow) {
                            inboxSnapshotFlow.map { it.pendingCount }.distinctUntilChanged()
                        }.collectAsState(0)
                        TabletSidebarEntries(
                            teamRunning = remember(prepared.teamMemberRowStates) {
                                prepared.teamMemberRowStates.values.count { it.mark == MemberRowMark.RUNNING }
                            },
                            inboxCount = tabletInboxCount,
                            onNewSession = { navigation.openStart(null) },
                            onSearch = { tabletSearch = true },
                            onTeam = {
                                navigation.close()
                                navigation.tab = HomeTab.ASSISTANT
                                navigation.drawerOpen = false
                            },
                            onInbox = {
                                navigation.drawerOpen = false
                                navigation.inboxOpen = true
                            },
                        )
                        Box(Modifier.fillMaxWidth().weight(1f)) {
                            sessionList(true, true) {
                                WorkbenchProjectShortcuts(api, onFavorite = openDrawerFavorite)
                            }
                        }
                    }) else null,
                )
        }
        val endDrawer: @Composable () -> Unit = {
                val onTeam = teamCurrent != null && teamPage == null && navigation.tab == HomeTab.ASSISTANT && session == null
                val open = session ?: teamMain.takeIf { onTeam }
                val drawerController = if (session != null) sessionController else teamController.takeIf { onTeam }
                val detailsMember = if (session != null) sessionMember else teamCurrent.takeIf { onTeam }
                val memberEntries = memberPaneEntries(
                    installed, navigation, detailsMember, assistantSetup,
                    currentSessionId = session?.id ?: teamMain?.id?.takeIf { onTeam },
                    onSheet = { assistantSheet = it },
                    openSession = openSession,
                )
                val panes = LocalTabletPanes.current
                val close: (() -> Unit)? = if (panes?.detailsDocked == false) onTabletDetails else null
                val child = inlineSubagent.takeIf { panes?.detailsDocked == true && open != null }
                if (child != null && open != null) {
                    val back = { inlineSubagent = null }
                    androidx.compose.runtime.key(child.toolCallId) {
                        SubagentScreen(
                            store = store, target = child, project = list.projects.firstOrNull { it.id == open.projectId },
                            onBack = back, onReturnToSession = back, api = api,
                            onOpenFile = { path, line -> navigation.openFiles(open, path, line) },
                            onOpenVisualization = { path -> navigation.openFiles(open, path, visualization = true) },
                        )
                    }
                } else if (open != null) {
                    SessionDetailsPane(
                        store = store,
                        session = open,
                        project = list.projects.firstOrNull { it.id == open.projectId },
                        api = api,
                        controller = drawerController,
                        onOpenGit = { navigation.openGit(open) },
                        onOpenFiles = { navigation.openFiles(open) },
                        onOpenFile = { path, line -> navigation.openFiles(open, path, line) },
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
                        onOpenCall = { target -> openChildSession(open.id, target) },
                        member = memberEntries,
                        onClose = close,
                    )
                } else if (memberEntries != null && onTeam) {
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
                        fun canWarm() = load.canWarm && load.capabilities.isAllowed(TempoCapability.BACKGROUND_WARMUP) &&
                            installed.tempo.work.idle && !installed.tempo.pending &&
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
                    // On normal phones topHalf is null, short-circuiting before reading navigation.tab.
                    val tabBounds = if (topHalf != null && session == null && !(navigation.tab == HomeTab.ASSISTANT && teamMain != null)) {
                        Modifier.fillMaxWidth().height(topHalf).clipToBounds()
                    } else Modifier.fillMaxSize()
                    val opaquePage = pageColor().alpha == 1f
                    Box(tabBounds.then(if (overTabs) Modifier.clearAndSetSemantics { } else Modifier)
                        .coveredBy(
                            tabsCover,
                            opaqueCover = covering && !layout.tablet && layout.tabletop == null && opaquePage,
                        )
                        // The tabs' swipes, over the pages and the bar alike; the drawers are the surface outside.
                        .swipeSurface(tabSwipe)) {
                        val tabs = rememberSaveableStateHolder()
                        val mergedTabs = remember(homeProject != null, list.loaded, list.error == null, teamCurrent != null) {
                            buildSet {
                                if (homeProject != null || list.loaded && list.error == null) add(HomeTab.NEW_SESSION)
                                if (teamCurrent != null) add(HomeTab.ASSISTANT)
                            }
                        }
                        val onSelectTab: (HomeTab) -> Unit = remember(load, tabSwipeScope, tabSwipe, navigation) {
                            {
                                if (tabSwipe.select(it.ordinal)) {
                                    load.tabSwitching(tabSwipeScope)
                                    load.pulseInteractiveMotion(tabSwipeScope)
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
                            dockTab = null,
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
                                // Keep inactive tabs hidden from semantics without flipping all 3 inactive tabs on
                                // tabSwipe.isSwiping start/end, avoiding double accessibility tree rebuilds per swipe.
                                val hideSemantics by remember(pageActiveState) {
                                    derivedStateOf { !pageActiveState.value }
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
                                                HomeTab.ASSISTANT -> TempoDeferred(
                                                    capability = TempoCapability.DEFERRED_CONTENT,
                                                    active = { pageActiveState.value },
                                                    sticky = true,
                                                    placeholder = { Box(Modifier.fillMaxSize().background(pageColor())) },
                                                ) { if (team != null && teamCurrent != null) TeamTab(
                                                    store = store,
                                                    members = team,
                                                    current = teamCurrent,
                                                    root = teamMain,
                                                    onSwitch = switchTeam,
                                                    onPickTopic = { picked ->
                                                        teamTopic = TeamTopicSelection(ownerId = teamCurrent.id, pickedId = picked.id)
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
                                                            context = store.context.collectAsStateWhileShown().value,
                                                            onOpenDetails = if (layout.tablet) onTabletDetails else ({ navigation.detailsOpen = true }),
                                                            onOpenSession = { target -> openChildSession(main.id, target) },
                                                            onOpenSubagent = tabletSubagent,
                                                            onOpenTerminal = { id -> navigation.terminal = TerminalTarget(id, main.title) },
                                                            onOpenAgentSettings = if (api != null && main.agent != "chat" && !list.objectServers.containsKey(main.id)) ({
                                                                launchOnly -> navigation.pages.push(RiffetPage.AgentSettings(main, launchOnly))
                                                            }) else null,
                                                            onOpenFile = { path, line -> navigation.openFiles(main, path, line) },
                                                            onOpenVisualization = { path -> navigation.openFiles(main, path, visualization = true) },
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
                                                                teamTopic = TeamTopicSelection(ownerId = member.id, pickedId = made.id, started = made)
                                                            },
                                                            head = { FreshMemberIntro(member) },
                                                            onStarted = { backend, profile, model ->
                                                                scope.launch {
                                                                    val saved = runCatching { api?.rememberMemberTarget(member.id, backend, profile, model) }.getOrNull()
                                                                    if (saved != null) store.applyTeamMember(saved)
                                                                }
                                                            },
                                                        ) }
                                                    },
                                                ) else if (list.loaded) TeamEmptyState(
                                                    onNewMember = { navigation.teamPage = TeamPage.New },
                                                    onOpenMenu = if (layout.tablet) openTabletMenu.takeIf { panes?.sidebarDocked == false } else openMenu,
                                                ) else EmptyPane() }
                                                HomeTab.TASKS -> TempoDeferred(
                                                    capability = TempoCapability.DEFERRED_CONTENT,
                                                    active = { pageActiveState.value },
                                                    sticky = true,
                                                    placeholder = { Box(Modifier.fillMaxSize().background(pageColor())) },
                                                ) { if (layout.tablet) {
                                                    Box(Modifier.fillMaxSize()) {
                                                        EmptyPane()
                                                        if (panes?.sidebarDocked == false) PageBarAction(
                                                            RiffetIcons.Menu, stringResource(Res.string.session_open_sidebar), openTabletMenu,
                                                        )
                                                    }
                                                } else {
                                                    sessionList(false, false, null)
                                                } }
                                                HomeTab.SETTINGS -> if (!layout.tablet) TempoDeferred(
                                                    capability = TempoCapability.DEFERRED_CONTENT,
                                                    active = { pageActiveState.value },
                                                    sticky = true,
                                                    placeholder = { Box(Modifier.fillMaxSize().background(LocalRiffetSurfaces.current.groupedPage)) },
                                                ) { CompositionLocalProvider(LocalTabMenu provides openMenu) { settings() } }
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
                    val paned = layout.tablet || layout.small || layout.tabletop != null
                    if (paned) {
                        sessionPane(session, true, sessionPages.lastOrNull(), null, true)
                    } else {
                        val active = LocalPageActive.current
                        sessionStack.forEachIndexed { index, frame ->
                            val isTop = index == sessionStack.lastIndex
                            val liveFrame = if (isTop) session else prepared.sessionById(frame.id) ?: frame
                            CompositionLocalProvider(LocalPageActive provides (active && isTop)) {
                                sessionPane(liveFrame, false, sessionPages.getOrNull(index), sessionPages.getOrNull(index + 1), isTop)
                            }
                        }
                    }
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
                endEnabled = session != null || (teamPage == null && navigation.tab == HomeTab.ASSISTANT && (teamMain != null || teamCurrent != null)),
                startDrawer = startDrawer,
                endDrawer = endDrawer,
                content = stableBody,
            )
            if (tabletSettings) TabletSettingsSheet(onDismiss = { tabletSettings = false }, content = settings)
        } else if (layout.small || layout.tabletop != null) stableBody() else {
            // Isolated so tabSwipe.heading flips only update SideDrawers' enable flags, never AdaptiveWorkbench or stableBody.
            PhoneWorkbenchDrawers(
                navigation = navigation,
                tabSwipe = tabSwipe,
                closeLeft = closeLeft,
                closeRight = closeRight,
                covering = covering,
                overTabs = overTabs,
                hasTeamInspector = teamPage == null && (teamMain != null || teamCurrent != null),
                drawerBackTarget = drawerBackTarget,
                startDrawer = startDrawer,
                endDrawer = endDrawer,
                content = stableBody,
            )
        }
    }
    }

    if (LocalPageActive.current && renaming && session != null) {
        RenameSessionDialog(
            initial = session.title,
            onDismiss = { renaming = false },
            onConfirm = { title ->
                renaming = false
                if (title != session.title) sessionController?.update(SessionUpdate(title = title))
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

private data class TeamTopicSelection(
    val ownerId: String? = null,
    val pickedId: String? = null,
    val started: Session? = null,
    val newTopic: Boolean = false,
)

private class ImportScope(val projectId: String?)

/** A release faster than this turns the tab even on a short swipe (the pager's own fling threshold). */
private val TAB_FLING_VELOCITY = 400.dp
