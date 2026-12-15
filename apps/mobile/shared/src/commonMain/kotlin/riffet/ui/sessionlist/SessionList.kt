package riffet.ui.sessionlist

import riffet.ui.theme.EmphasisWeight

import riffet.ui.design.RiffetSearchField
import riffet.ui.design.ChipButton
import riffet.ui.design.Notice
import riffet.ui.design.ObjectRowHeight
import riffet.ui.design.NoticeKind
import riffet.ui.home.ServerBadgeInfo
import riffet.ui.home.ServerScopeKind
import riffet.ui.home.ServerScopeSheet
import riffet.ui.home.inServerScope
import riffet.ui.home.serverBadgeFor
import riffet.i18n.L10n
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.setValue


import riffet.ui.design.riffetMaterialSource
import riffet.ui.design.RiffetMaterialSourceContent
import riffet.ui.page.LocalTabContentBottomPadding
import riffet.ui.theme.warmTabViewport

import riffet.ui.design.LocalInterfaceStyle
import androidx.compose.animation.AnimatedVisibility
import riffet.ui.theme.animatePremultipliedColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyItemScope
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import riffet.ui.design.RiffetProgressIndicator as CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import riffet.ui.icons.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.graphicsLayer
import riffet.ui.pickers.PickerAnchor
import riffet.ui.pickers.pickerAnchor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.getString
import org.jetbrains.compose.resources.stringResource
import org.jetbrains.compose.resources.rememberResourceEnvironment
import riffet.cache.IndexHit
import riffet.cache.IndexRole
import riffet.contracts.NativeBackendId
import riffet.ui.plugins.shownTitle
import riffet.contracts.Project
import riffet.ui.theme.collectAsStateWhileShown
import riffet.contracts.Session
import riffet.contracts.SessionState
import riffet.shared.AppPreferences
import riffet.shared.PreferenceKeys
import riffet.shared.isQuickChat
import riffet.theme.RiffetColors
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.page.LocalTabChrome
import riffet.ui.page.PageBackHandler
import androidx.compose.foundation.layout.ime
import riffet.ui.page.PageBarAction
import riffet.ui.page.TabTopBar
import riffet.ui.page.plus
import riffet.ui.design.AgentAvatar
import riffet.ui.design.AvatarStatus
import riffet.ui.design.ChipItem
import riffet.ui.design.ChipRow
import riffet.ui.design.RiffetProgressIndicator
import riffet.ui.design.RiffetBreathingRing
import riffet.ui.design.TaskStatusIcon
import riffet.ui.design.taskStatusLabel
import riffet.contracts.WorkItemSummary
import androidx.compose.foundation.layout.offset
import riffet.ui.icons.AgentMark
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.RiffetDropdownMenu
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.pickers.RiffetMenuLabel
import riffet.ui.pickers.RiffetMenuSeparator
import riffet.ui.pickers.RiffetMenuText
import riffet.ui.session.RenameSessionDialog
import riffet.ui.session.backendName
import riffet.ui.state.SessionListPresentation
import riffet.ui.state.SessionStore
import riffet.ui.state.ConnectionView
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.timeline.instantMillis
import riffet.ui.timeline.localDayStart
import riffet.ui.timeline.rememberTickingNow
import riffet_mobile.shared.generated.resources.*
import riffet.ui.design.agentMarkTint
import androidx.compose.ui.graphics.isSpecified
import androidx.compose.ui.input.nestedscroll.nestedScroll

import riffet.ui.design.SearchReveal
import riffet.ui.design.rememberScrollSnapshot
import riffet.ui.design.rememberSearchRevealState
import riffet.ui.page.SearchRevealAction

/** Typing pauses this long before the message index is read. */
private const val SEARCH_DEBOUNCE_MILLIS = 150L

/** The cache returns at most this many messages (`TimelineCache.SEARCH_LIMIT`); reaching it means there are more. */
private const val SEARCH_SHOWN = 60

/** Past this row, a return to the top first jumps to [NEAR_ROW] so the glide stays short. */
private const val FAR_ROW = 15
private const val NEAR_ROW = 8

/** The lazy list's content types: rows of one type share their slots when they scroll. */
private const val ITEM_SEARCH = "search"
private const val ITEM_CHIPS = "chips"
private const val ITEM_SESSION = "session"
private const val ITEM_SECTION = "section"
private const val ITEM_PROJECT = "project"
private const val ITEM_EMPTY = "empty"
private const val ITEM_MORE = "more"
private const val ITEM_HIT = "hit"
private const val PROJECTLESS_GROUP_ID = "__projectless__"

/** A value kept by plain reference, so a fading surface can hold what it last showed. */
private class Held<T>(var value: T)

/** New rows fade in at their final positions; replaced filter results leave immediately. */
@Composable
private fun LazyItemScope.listItemMotion(): Modifier {
    val motion = LocalRiffetMotion.current
    val moving = LocalInterfaceStyle.current.components.lists.movingRows
    return Modifier.animateItem(fadeInSpec = motion.effects(), placementSpec = if (moving) motion.spatial() else null, fadeOutSpec = null)
}

/*
 * The 会话 tab: the conversation list as a full page, the Android form of the iPhone's
 * `SessionHomeView`. It used to be the workbench's left drawer (the web's `Sidebar.tsx` inside the
 * mobile `Dialog`); the rows, the two layouts and the archive rules are unchanged.
 *
 * Search and filters lead the list and scroll with it in every material. Once the field leaves
 * the viewport, the top bar offers a search action that brings it back.
 *
 * Long-press on a row opens a menu with the agent, the project, the last activity — above rename /
 * pin / archive.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionList(
    store: SessionStore,
    preferences: AppPreferences,
    selectedSessionId: String?,
    /** The drawer's project scope, a sidebar group id; null is every project. */
    scope: String?,
    onSelectSession: (Session) -> Unit,
    /** A message found by the search box: open its conversation at it. */
    onOpenHit: (IndexHit) -> Unit,
    /** A project header's +: the 新会话 tab in that project. */
    onNewSession: (Project) -> Unit,
    /** The filter menu's project scope; a project also becomes 新会话's. */
    onScope: (Project?) -> Unit,
    onOpenMenu: () -> Unit,
    onSessionAction: (SessionAction) -> Unit,
    /** The conversation whose deletion preview is loading; only its 删除… entry is disabled. */
    deletingId: String? = null,
    /** Opens a plugin's approval; its rows sit with the conversations waiting for you (plugin-clients.md §5.2). */
    onOpenApproval: ((riffet.ui.plugins.ServerApproval) -> Unit)? = null,
    /** Told whether approval rows are on the list (none under a project, a search or a state that hides them); false once it leaves. */
    onApprovalsShown: ((Boolean) -> Unit)? = null,
    modifier: Modifier = Modifier,
    sidebar: Boolean = false,
    startSearch: Boolean = false,
    onSearchStarted: () -> Unit = {},
    projectExtras: (@Composable () -> Unit)? = null,
) {
    val designMetrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val scheme = MaterialTheme.colorScheme
    val snackbar = LocalRiffetSnackbar.current

    var query by rememberSaveable { mutableStateOf("") }
    var searchFocused by remember { mutableStateOf(false) }
    var filterName by rememberSaveable { mutableStateOf(SessionFilter.ALL.name) }
    val filter = sessionFilter(filterName)
    // This is a device preference, like appearance: restore it before the first frame and keep it
    // across cold launches and server changes. Saved screen state alone cannot do that.
    var layoutName by remember(preferences) {
        mutableStateOf(sidebarLayout(preferences.string(PreferenceKeys.SIDEBAR_LAYOUT)).name)
    }
    val layout = if (sidebar) SidebarLayout.TIME else sidebarLayout(layoutName)
    var collapsedRaw by rememberSaveable { mutableStateOf("") }
    val collapsed = remember(collapsedRaw) { collapsedRaw.split(',').filter { it.isNotEmpty() }.toSet() }
    val trimmedQuery = query.trim()
    var filterCollapsed by remember(trimmedQuery) { mutableStateOf(emptySet<String>()) }
    var expandedProjectsRaw by rememberSaveable { mutableStateOf("") }
    val expandedProjects = remember(expandedProjectsRaw) { expandedProjectsRaw.split(',').filter { it.isNotEmpty() }.toSet() }
    var renameTargetId by rememberSaveable { mutableStateOf<String?>(null) }
    // Every server's open approvals, expired ones already out (the app shell asks each server to read its own).
    val hub = riffet.ui.agents.LocalPluginHub.current
    val allApprovals by remember(hub) { hub?.allApprovals ?: NoApprovals }.collectAsState()

    // The titles filter as typed; the messages come from the device's index, read once typing
    // pauses. Every stored transcript is searched, with or without a connection.
    var hits by remember(store, trimmedQuery) { mutableStateOf<List<IndexHit>>(emptyList()) }
    LaunchedEffect(store, trimmedQuery) {
        if (trimmedQuery.isEmpty()) return@LaunchedEffect
        delay(SEARCH_DEBOUNCE_MILLIS)
        hits = try {
            store.searchMessages(trimmedQuery)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Throwable) {
            emptyList()
        }
    }

    // New criteria start from the top, where matching sessions appear. Restore the browse position
    // after clearing a query.
    val searching = query.isNotBlank()
    val listState = rememberLazyListState()
    val coroutineScope = rememberCoroutineScope()
    var requestSearchFocus by remember { mutableStateOf(false) }
    val projectAnchor = if (sidebar) remember { PickerAnchor() } else null
    LaunchedEffect(startSearch) {
        if (startSearch) {
            requestSearchFocus = true
            listState.scrollToItem(0)
            onSearchStarted()
        }
    }
    var serverScope by rememberSaveable { mutableStateOf(ServerScopeKind.RELEVANT) }
    var serverScopePeerId by rememberSaveable { mutableStateOf<String?>(null) }
    var serverScopeSheet by remember { mutableStateOf(false) }
    val reselected = LocalTabChrome.current?.reselected ?: 0
    // Under an open conversation or beside the shown tab the list takes updates at a bounded rate (VisualWork.kt).
    val updates = key(store) { store.listPresentation.collectAsStateWhileShown() }
    val presentation = rememberScrollSnapshot(
        listState = listState,
        scopeKey = listOf(store, query, filterName, layoutName, scope, serverScope, serverScopePeerId, selectedSessionId,
            collapsedRaw, filterCollapsed, expandedProjectsRaw, reselected, requestSearchFocus),
        latest = { updates.value },
        publishWhileScrolling = SessionListPresentation::mustPublish,
    ).value
    val list = presentation.list
    val browseAnchor = remember { IntArray(2) }
    // Capture the browse position only while the search field is idle.
    val searchActive = searchFocused || query.isNotEmpty() || requestSearchFocus
    val searchingNow by rememberUpdatedState(searchActive)
    val searchReveal = rememberSearchRevealState(listState, pinned = searchActive)
    val barCovers by remember(listState) { derivedStateOf { listState.firstVisibleItemIndex > 0 || listState.firstVisibleItemScrollOffset > 0 } }
    LaunchedEffect(listState) {
        snapshotFlow { listState.firstVisibleItemIndex to listState.firstVisibleItemScrollOffset }
            .collect { (index, offset) ->
                if (!searchingNow && !requestSearchFocus) {
                    browseAnchor[0] = index
                    browseAnchor[1] = offset
                }
            }
    }
    val peerServers = remember(list.servers) {
        list.servers.filter { it.self != true && it.outbound && it.compatible }
    }
    val effectiveServerScope = if (peerServers.isEmpty()) ServerScopeKind.ALL
        else if (serverScope == ServerScopeKind.PEER && peerServers.none { it.id == serverScopePeerId }) ServerScopeKind.RELEVANT
        else serverScope
    val effectiveServerPeerId = serverScopePeerId.takeIf { effectiveServerScope == ServerScopeKind.PEER }
    val browseCriteria = listOf(filterName, scope.orEmpty(), layoutName, effectiveServerScope.name, effectiveServerPeerId.orEmpty()).joinToString("\u0000")
    var shownBrowseCriteria by rememberSaveable { mutableStateOf(browseCriteria) }
    val criteria = "$query\u0000$browseCriteria"
    var shownCriteria by rememberSaveable { mutableStateOf(criteria) }
    var shownSearching by rememberSaveable { mutableStateOf(searching) }
    LaunchedEffect(criteria) {
        if (criteria == shownCriteria) return@LaunchedEffect
        val browseChanged = browseCriteria != shownBrowseCriteria
        val leftSearch = shownSearching && !searching
        shownCriteria = criteria
        shownBrowseCriteria = browseCriteria
        shownSearching = searching
        if (leftSearch && !browseChanged) listState.scrollToItem(browseAnchor[0], browseAnchor[1])
        else listState.scrollToItem(0)
    }
    // Back leaves search before it leaves the tab. With the keyboard up the first back only puts it
    // away: the system delivers it to the app, not to the keyboard.
    val focusManager = LocalFocusManager.current
    val keyboard = androidx.compose.ui.platform.LocalSoftwareKeyboardController.current
    val ime = androidx.compose.foundation.layout.WindowInsets.ime
    val imeDensity = androidx.compose.ui.platform.LocalDensity.current
    PageBackHandler(enabled = searchActive, inline = true) {
        val keyboardUp = androidx.compose.runtime.snapshots.Snapshot.withoutReadObservation { ime.getBottom(imeDensity) } > 0
        if (keyboardUp) keyboard?.hide() else query = ""
        focusManager.clearFocus()
    }

    // Tapping the current tab again returns to the top; a long way down, jump near it first so the
    // glide stays short.
    var seenReselected by remember { mutableIntStateOf(reselected) }
    LaunchedEffect(reselected) {
        if (reselected == seenReselected) return@LaunchedEffect
        seenReselected = reselected
        if (listState.firstVisibleItemIndex > FAR_ROW) listState.scrollToItem(NEAR_ROW)
        listState.animateScrollToItem(0)
    }

    // Relative times move by the minute; one shared clock keeps every row from reading its own.
    val now = rememberTickingNow(active = true, intervalMillis = 60_000L)
    // Open approvals, as long as the list is not narrowed to something they are not: a project, a search, a state.
    val shownApprovals = remember(allApprovals, now, filter, scope, trimmedQuery, effectiveServerScope, effectiveServerPeerId) {
        if (scope != null || trimmedQuery.isNotEmpty() || (filter != SessionFilter.ALL && filter != SessionFilter.WAITING)) emptyList()
        else allApprovals.filter { entry ->
            val open = riffet.ui.timeline.instantMillis(entry.approval.expiresAt)?.let { it > now } ?: true
            // Narrowed to one server, only that server's approvals; the other scopes keep every server's, as they wait for you.
            val inScope = when (effectiveServerScope) {
                ServerScopeKind.LOCAL -> entry.serverId.isEmpty()
                ServerScopeKind.PEER -> entry.serverId == effectiveServerPeerId
                else -> true
            }
            open && inScope
        }
    }
    val approvalsShown = shownApprovals.isNotEmpty()
    LaunchedEffect(approvalsShown) { onApprovalsShown?.invoke(approvalsShown) }
    DisposableEffect(Unit) { onDispose { onApprovalsShown?.invoke(false) } }
    // The time bands share one "today", like the web's `timeline` memo, so a session cannot land in
    // 今天 while a recomposition mid-list puts a later one in 昨天. `dayStart` only moves when the
    // local day rolls over, which is exactly when the bands have to be rebuilt.
    val dayStart = localDayStart(now)
    val environment = rememberResourceEnvironment()
    val locale = L10n.locale
    val prepared = presentation.locale == locale
    val isDefaultServerScope = if (peerServers.isEmpty()) effectiveServerScope == ServerScopeKind.ALL
        else effectiveServerScope == ServerScopeKind.RELEVANT
    val useDefaultScope = prepared && selectedSessionId == null && isDefaultServerScope
    val scopedSessions = remember(
        useDefaultScope, presentation, list.sessions, list.projects, list.selfServerId,
        list.objectServers, effectiveServerScope, effectiveServerPeerId, selectedSessionId,
    ) {
        if (useDefaultScope) presentation.defaultScopedSessions
        else {
            val unlisted = if (prepared) presentation.defaultUnlistedIds
                else unlistedSessionIds(list.sessions, selectedSessionId, list.projects)
            list.sessions.filter { session ->
                session.id !in unlisted && (
                    session.id == selectedSessionId || effectiveServerScope == ServerScopeKind.ALL ||
                        inServerScope(session, effectiveServerScope, effectiveServerPeerId, list.selfServerId, list.objectServers)
                    )
            }
        }
    }
    val keptOpen = selectedSessionId.takeIf { filter == SessionFilter.UNREAD }
    val isDefaultCriteria = useDefaultScope && query.isBlank() && filter == SessionFilter.ALL && scope == null
    val useDefaultContent = isDefaultCriteria && (layout == SidebarLayout.PROJECT || dayStart == presentation.defaultTimeDayStart)
    val content = remember(
        useDefaultContent, presentation, list.projects, scopedSessions, query, filter, scope, layout, dayStart, environment, keptOpen,
    ) {
        if (useDefaultContent) {
            if (layout == SidebarLayout.PROJECT) presentation.defaultProjectContent
            else presentation.defaultTimeContent
        } else {
            sessionListContent(list.projects, scopedSessions, query, filter, scope, layout, dayStart, keptOpen)
        }
    }
    val useDefaultSummaries = useDefaultContent && layout == SidebarLayout.PROJECT
    val groupSummaries = remember(useDefaultSummaries, presentation, content.groups, selectedSessionId) {
        if (useDefaultSummaries) presentation.defaultProjectSummaries
        else content.groups.associate { group ->
            group.project.id to projectGroupSummary(group.sessions, selectedSessionId)
        }
    }
    val projectNames = remember(prepared, presentation, list.projects) {
        if (prepared) presentation.projectNames else list.projects.associate { it.id to it.name }
    }
    // Which server each project is on, the entry server's included: the project scope names it where two servers share a project name.
    val projectServerNames = remember(list.projects, list.objectServers, list.servers) {
        if (peerServers.isEmpty()) emptyMap()
        else {
            val selfName = riffet.ui.home.selfServerName(list)
            list.projects.mapNotNull { project ->
                val label = serverBadgeFor(project.id, list)?.label ?: selfName ?: return@mapNotNull null
                project.id to label
            }.toMap()
        }
    }
    val workItemsById = remember(prepared, presentation, list.workItems) {
        if (prepared) presentation.workItemsById else list.workItems?.associateBy { it.id }.orEmpty()
    }
    var scopeSheet by remember { mutableStateOf(false) }
    // The scope picks one sidebar group; only live ones are offered. Ordering every group is a full sort of the
    // list, so it is built only while a scope is shown or picked, not on every list update.
    val scopeGroups = remember(list.projects, scopedSessions, environment, scopeSheet, scope != null) {
        if (scopeSheet || scope != null) visibleGroups(list.projects, scopedSessions, "", false) else emptyList()
    }
    val scopes = remember(scopeGroups) { scopeGroups.map { it.project } }
    val scopeName = scope?.let { id -> scopes.firstOrNull { it.id == id }?.name }
    val serverScopeLabel = when (effectiveServerScope) {
        ServerScopeKind.RELEVANT -> null
        ServerScopeKind.ALL -> L10n.uiText("servers.scope.all")
        ServerScopeKind.LOCAL -> L10n.uiText("servers.scope.local")
        ServerScopeKind.PEER -> peerServers.firstOrNull { it.id == effectiveServerPeerId }?.name
    }

    // Every section renders the same row. A project group already says whose sessions these are,
    // so its rows name their agent instead; everywhere else a row names its project.
    val sessionRows: LazyListScope.(List<Session>, String?) -> Unit = { sessions, group ->
        items(sessions, key = { session -> session.id }, contentType = { ITEM_SESSION }) { session ->
            val sessionTask = session.workItemId?.let { workItemsById[it] }
            SessionRow(
                session = session,
                selected = session.id == selectedSessionId,
                projectName = group ?: projectNames[session.projectId],
                showProject = group == null,
                serverBadge = serverBadgeFor(session.id, list),
                serverId = list.objectServers[session.id].orEmpty(),
                task = sessionTask,
                now = now,
                modifier = listItemMotion(),
                onOpen = { onSelectSession(session) },
                onPin = { pinned -> onSessionAction(SessionAction.Pin(session, pinned)) },
                onRename = { renameTargetId = session.id },
                onArchive = { archived -> onSessionAction(SessionAction.Archive(session, archived)) },
                onTaskStatus = sessionTask?.let { item -> { status -> onSessionAction(SessionAction.UpdateTaskStatus(session, item.id, status)) } },
                onDelete = if (list.canDeleteSessions) ({ onSessionAction(SessionAction.Delete(session)) }) else null,
                deleteEnabled = deletingId == null,
                compact = sidebar,
            )
        }
    }

    // The rows of the list: browse shows the layout's groups or bands, results the same rows
    // narrowed by the query with the matching messages last.
    val listBody: LazyListScope.(SessionListContent, List<IndexHit>) -> Unit = { body, messageHits ->
        var firstSection = true
        // What needs you, then what is running: lifted out of every group and band, so neither is
        // ever below the fold. Each keeps the one row the rest of the list uses.
        val waiting = if (sidebar) emptyList() else body.live.filter { it.state == SessionState.WAITING }
        val running = if (sidebar) emptyList() else body.live.filter { it.state != SessionState.WAITING }
        // A plugin's approvals wait for you too, in the same section and count (plugin-clients.md §5.2).
        val approvals = shownApprovals
        if (waiting.isNotEmpty() || approvals.isNotEmpty()) {
            val first = firstSection; firstSection = false
            item(key = "section:waiting", contentType = ITEM_SECTION) { SectionLabel(stringResource(Res.string.session_band_waiting), listItemMotion(), first = first, count = waiting.size + approvals.size) }
            items(approvals, key = { "approval:${it.serverId}/${it.approval.key}" }, contentType = { ITEM_SESSION }) { entry ->
                ApprovalRow(entry, approvalServerBadge(entry.serverId, list), now, listItemMotion()) { onOpenApproval?.invoke(entry) }
            }
            sessionRows(waiting, null)
        }
        if (running.isNotEmpty()) {
            val first = firstSection; firstSection = false
            item(key = "section:active", contentType = ITEM_SECTION) { SectionLabel(stringResource(Res.string.session_band_running), listItemMotion(), first = first, count = running.size) }
            sessionRows(running, null)
        }
        if (body.pinned.isNotEmpty()) {
            val first = firstSection; firstSection = false
            item(key = "section:pinned", contentType = ITEM_SECTION) { SectionLabel(stringResource(Res.string.session_band_pinned), listItemMotion(), first = first, count = body.pinned.size.takeUnless { sidebar }) }
            sessionRows(body.pinned, null)
        }
        if (layout == SidebarLayout.TIME) {
            // No project rows and no collapse state, exactly like the web's time layout.
            val buckets = if (sidebar && body.live.isNotEmpty()) timeBands(body.live + body.buckets.flatMap { it.sessions }, dayStart) else body.buckets
            buckets.forEach { bucket ->
                val first = firstSection; firstSection = false
                // A translated band label must not replace the lazy item's identity.
                item(key = "bucket:${timeBucketKey(bucket.sessions.first(), dayStart)}", contentType = ITEM_SECTION) { TimeBucketLabel(bucket, dayStart, listItemMotion(), first = first, count = bucket.sessions.size.takeUnless { sidebar }) }
                sessionRows(bucket.sessions, null)
            }
        } else {
            body.groups.forEach { group ->
                val first = firstSection; firstSection = false
                val open = if (group.forceOpen) group.project.id !in filterCollapsed else group.project.id !in collapsed
                val canPin = group.project.system == null && group.project.id != PROJECTLESS_GROUP_ID
                item(key = "project:${group.project.id}", contentType = ITEM_PROJECT) {
                    ProjectHeader(
                        project = group.project,
                        open = open,
                        summary = groupSummaries[group.project.id] ?: ProjectGroupSummary(),
                        onToggle = {
                            if (group.forceOpen) {
                                filterCollapsed = if (group.project.id in filterCollapsed) filterCollapsed - group.project.id else filterCollapsed + group.project.id
                            } else {
                                collapsedRaw = toggleCollapsed(collapsedRaw, group.project.id)
                            }
                        },
                        onPin = if (canPin) ({ pinned ->
                            coroutineScope.launch {
                                try {
                                    store.setProjectPinned(group.project.id, pinned)
                                } catch (cancellation: CancellationException) {
                                    throw cancellation
                                } catch (failure: Throwable) {
                                    snackbar?.show(failure.message?.takeIf { it.isNotBlank() } ?: getString(Res.string.app_operation_failed))
                                }
                            }
                        }) else null,
                        onNewSession = if (group.project.system == "task-workspace") null else ({ onNewSession(group.project) }),
                        first = first,
                        modifier = listItemMotion(),
                    )
                }
                if (open) {
                    if (group.sessions.isEmpty()) {
                        item(key = "empty:${group.project.id}", contentType = ITEM_EMPTY) {
                            Text(
                                text = stringResource(Res.string.session_project_empty),
                                style = typography.subhead,
                                color = colors.fg3,
                                modifier = listItemMotion().padding(start = designMetrics.pageInset + designMetrics.controlInset / 3,
                                    top = designMetrics.controlInset / 3, bottom = designMetrics.controlInset),
                            )
                        }
                    }
                    val active = group.sessions.count { isActiveSession(it) }
                    val limit = maxOf(5, active)
                    val showAll = group.forceOpen || group.sessions.size <= limit || group.project.id in expandedProjects
                    val visibleSessions = if (showAll) {
                        group.sessions
                    } else {
                        val head = group.sessions.take(limit)
                        val current = selectedSessionId?.let { id -> group.sessions.firstOrNull { it.id == id } }
                        if (current != null && head.none { it.id == current.id }) head + current else head
                    }
                    val hiddenCount = group.sessions.size - visibleSessions.size
                    val canCollapse = !group.forceOpen && group.sessions.size > limit && group.project.id in expandedProjects
                    sessionRows(visibleSessions, group.project.name)
                    if (hiddenCount > 0 || canCollapse) {
                        item(key = "more:${group.project.id}", contentType = ITEM_MORE) {
                            Text(
                                text = if (hiddenCount > 0) stringResource(Res.string.session_expand_remaining, hiddenCount) else stringResource(Res.string.session_collapse_history),
                                style = typography.label,
                                color = colors.accent,
                                modifier = listItemMotion()
                                    .fillMaxWidth()
                                    .heightIn(min = designMetrics.controlHeight)
                                    .clickable(role = Role.Button) { expandedProjectsRaw = toggleCollapsed(expandedProjectsRaw, group.project.id) }
                                    .padding(start = TextColumnInset, end = designMetrics.pageInset,
                                        top = designMetrics.rowPadding * 7 / 8, bottom = designMetrics.rowPadding * 7 / 8),
                            )
                        }
                    }
                }
            }
        }
        if (messageHits.isNotEmpty()) {
            val first = firstSection; firstSection = false
            item(key = "section:hits", contentType = ITEM_SECTION) {
                SectionLabel(stringResource(Res.string.session_messages_count, if (messageHits.size >= SEARCH_SHOWN) "${messageHits.size}+" else "${messageHits.size}"), listItemMotion(), first = first)
            }
            items(messageHits, key = { hit -> "hit:${hit.sessionId}:${hit.sequence}" }, contentType = { ITEM_HIT }) { hit ->
                MessageHitRow(
                    hit = hit,
                    title = presentation.sessionById(hit.sessionId)?.shownTitle,
                    now = now,
                    modifier = listItemMotion(),
                    onOpen = { onOpenHit(hit) },
                )
            }
        }
    }

    val emptyMessage: @Composable ColumnScope.(Boolean) -> Unit = { searchEmpty ->
        val (title, body) = when {
            // With projects on screen the offline notice above the list already says it (one notice per page).
            list.error != null && list.projects.isEmpty() -> stringResource(Res.string.session_load_projects_failed) to
                if (list.unreachable) stringResource(Res.string.session_server_unreachable) else list.error.orEmpty()
            searchEmpty -> stringResource(Res.string.session_no_match) to null
            filter != SessionFilter.ALL || scope != null -> stringResource(Res.string.session_list_empty) to null
            layout == SidebarLayout.TIME && list.sessions.any { it.archivedAt != null && it.agent != "chat" } ->
                stringResource(Res.string.session_all_sessions_archived) to null
            layout == SidebarLayout.TIME -> stringResource(Res.string.session_no_sessions) to null
            list.projects.any { it.archivedAt != null && !it.isQuickChat } -> stringResource(Res.string.session_all_projects_archived) to null
            else -> stringResource(Res.string.session_no_projects) to null
        }
        Text(text = title, style = typography.row, color = scheme.onSurfaceVariant, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().padding(top = 48.dp))
        if (body != null) {
            Spacer(Modifier.height(8.dp))
            Text(text = body, style = typography.caption.copy(lineBreak = LineBreak.Heading), color = scheme.onSurfaceVariant, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp))
        }
    }

    val barTitle = scopeName ?: stringResource(Res.string.session_tab_sessions)
    val chips = SessionFilter.entries.map { option -> ChipItem(option.name, filterLabel(option)) }
    val header: @Composable () -> Unit = {
        TabTopBar(
            title = barTitle,
            onOpenMenu = onOpenMenu,
            prominent = true,
            // The scaffold paints the solid bar; no fill here, so no divider under it either.
            background = Color.Transparent,
            actions = {
                SearchRevealAction(searchReveal, stringResource(Res.string.session_search_placeholder), tint = colors.fg) {
                    coroutineScope.launch {
                        requestSearchFocus = true
                        listState.scrollToItem(0)
                    }
                }
                ListMenu(
                    serverScope = if (peerServers.isEmpty()) null else ServerScopeChoice(
                        value = serverScopeLabel ?: L10n.uiText("servers.scope.relevant"),
                        onOpen = { serverScopeSheet = true },
                    ),
                    layout = layout,
                    onSelectLayout = { choice ->
                        preferences.setString(PreferenceKeys.SIDEBAR_LAYOUT, choice.name)
                        layoutName = choice.name
                    },
                    onMarkAllSeen = {
                        coroutineScope.launch {
                            try {
                                store.markAllSeen()
                            } catch (cancellation: CancellationException) {
                                throw cancellation
                            } catch (failure: Throwable) {
                                store.reportListError(failure.message?.takeIf { it.isNotBlank() } ?: getString(Res.string.app_operation_failed))
                            }
                        }
                    },
                )
            },
        )

        // The banner keeps its text while it collapses.
        // Only a server known to be gone, or no network, makes the list offline (docs/MOBILE.md「连接状态」);
        // a failed read inside the settle window is not news. A read the server refused is.
        val listConnection by store.listConnection.collectAsState()
        val signedOut by store.unauthenticated.collectAsState()
        val gone = listConnection as? ConnectionView.Offline
        val noNetwork = listConnection as? ConnectionView.NoNetwork
        val refused = list.error != null && !list.unreachable
        val showOffline = list.projects.isNotEmpty() && (signedOut || gone != null || noNetwork != null || refused)
        // The lists still on screen are the device's copy; say how old, then why.
        val savedAt = gone?.syncedAt ?: noNetwork?.syncedAt
        val offlineNow = rememberTickingNow(active = showOffline && savedAt != null, intervalMillis = 60_000L)
        val offlineText = when {
            !showOffline -> null
            (signedOut || refused) && gone == null && noNetwork == null ->
                list.error?.takeIf { it.isNotBlank() } ?: L10n.uiText("auth.unauthenticated")
            savedAt == null -> if (noNetwork != null) stringResource(Res.string.session_no_network) else stringResource(Res.string.session_server_unreachable)
            noNetwork != null -> if (isJustNow(savedAt, offlineNow)) stringResource(Res.string.session_no_network_just_saved)
                else stringResource(Res.string.session_no_network_saved_age, relativeTimeLabel(savedAt, offlineNow))
            else -> if (isJustNow(savedAt, offlineNow)) stringResource(Res.string.session_offline_just_saved)
                else stringResource(Res.string.session_offline_saved_age, relativeTimeLabel(savedAt, offlineNow))
        }
        val offlineHeld = remember { Held("") }
        if (offlineText != null) offlineHeld.value = offlineText
        val offlineKind = if ((signedOut || refused) && gone == null && noNetwork == null) NoticeKind.ERROR else NoticeKind.WARNING
        // The page's one notice (mobile.md §9.8): what the list on screen is, and a way to try again.
        AnimatedVisibility(visible = showOffline, enter = motion.expandIn(), exit = motion.collapseOut()) {
            Notice(
                message = offlineHeld.value,
                kind = offlineKind,
                action = if (signedOut) null else stringResource(Res.string.session_retry),
                onAction = if (signedOut) null else ({ store.retryConnection() }),
                maxLines = 3,
                modifier = Modifier.padding(horizontal = designMetrics.pageInset, vertical = designMetrics.controlInset / 2),
            )
        }
    }

    val body: @Composable (PaddingValues) -> Unit = { chromeInsets ->
        PullToRefreshBox(
            isRefreshing = list.loading && list.loaded,
            onRefresh = { store.refresh() },
            modifier = Modifier.fillMaxSize(),
        ) {
            RiffetMaterialSourceContent {
                val tabBottomPadding = LocalTabContentBottomPadding.current
                val listContentPadding = remember(chromeInsets, designMetrics.controlInset, tabBottomPadding) {
                    chromeInsets.plus(bottom = designMetrics.controlInset + tabBottomPadding)
                }
                LazyColumn(
                    state = listState,
                    // Sidebar and search can open directly at a saved row.
                    modifier = Modifier.fillMaxSize().warmTabViewport(immediate = sidebar || searchActive).nestedScroll(searchReveal.connection)
                        .riffetMaterialSource(key = listState, enabled = riffet.ui.page.pageShowsGlass),
                    contentPadding = listContentPadding,
                ) {
                    if (!sidebar || searchActive) item(key = ITEM_SEARCH, contentType = ITEM_SEARCH) {
                        SearchReveal(searchReveal) {
                            SearchField(
                                query = query,
                                onQueryChange = { query = it },
                                onFocusChange = { focused ->
                                    searchFocused = focused
                                    if (focused) requestSearchFocus = false
                                },
                                requestFocus = requestSearchFocus,
                                reveal = { searchReveal.fraction },
                            )
                        }
                    }
                    item(key = ITEM_CHIPS, contentType = ITEM_CHIPS) {
                        if (sidebar) Box(Modifier.padding(horizontal = ListEdge, vertical = designMetrics.controlInset / 2)) {
                            ChipButton(label = scopeName ?: stringResource(Res.string.session_all_projects), active = scopeName != null,
                                modifier = Modifier.pickerAnchor(projectAnchor), onClick = { scopeSheet = true })
                        } else ChipRow(
                            items = chips,
                            selected = filterName,
                            onSelect = { filterName = it },
                            leading = {
                                ChipButton(label = scopeName ?: stringResource(Res.string.session_projects), active = scopeName != null,
                                    icon = RiffetIcons.Folder, onClick = { scopeSheet = true })
                            },
                            // The chips' boxes start on the marks' edge.
                            contentPadding = PaddingValues(start = ListEdge, end = ListEdge,
                                top = designMetrics.controlInset / 2, bottom = designMetrics.controlInset / 2),
                        )
                    }
                    when {
                        list.loading && !list.loaded -> item(key = "loading", contentType = ITEM_EMPTY) {
                            Box(listItemMotion().fillMaxWidth().padding(top = 48.dp), contentAlignment = Alignment.TopCenter) {
                                CircularProgressIndicator(modifier = Modifier.size(designMetrics.iconSize), strokeWidth = 2.5.dp)
                            }
                        }

                        searching && content.isEmpty && hits.isEmpty() ->
                            item(key = "none", contentType = ITEM_EMPTY) { Column(listItemMotion()) { emptyMessage(true) } }

                        searching -> listBody(content, hits)

                        content.isEmpty && shownApprovals.isEmpty() -> item(key = "none", contentType = ITEM_EMPTY) { Column(listItemMotion()) { emptyMessage(false) } }

                        else -> listBody(content, emptyList())
                    }
                }
            }
        }
    }

    if (sidebar) {
        Box(modifier.fillMaxSize()) {
            body(PaddingValues())
        }
    } else riffet.ui.page.RiffetPageScaffold(
        modifier = modifier,
        // Glass only once rows pass under the bar: at rest its blur reached past the bottom edge and smudged the
        // filter chips below into a grey band (DECISIONS 2026-12-05); a solid bar draws the same colour there.
        solidTopBar = !barCovers,
        topBar = { header() },
    ) { chromeInsets -> body(chromeInsets) }

    if (serverScopeSheet && peerServers.isNotEmpty()) {
        ServerScopeSheet(
            peers = peerServers,
            selectedScope = effectiveServerScope,
            selectedPeerId = effectiveServerPeerId,
            onSelect = { nextScope, peerId ->
                serverScope = nextScope
                serverScopePeerId = peerId
            },
            onDismiss = { serverScopeSheet = false },
        )
    }

    if (scopeSheet) {
        ProjectScopeSheet(
            groups = scopeGroups,
            selectedId = scope,
            onSelect = onScope,
            onDismiss = { scopeSheet = false },
            now = now,
            serverNames = projectServerNames,
            anchor = projectAnchor,
            extras = projectExtras,
        )
    }

    val renameSession = renameTargetId?.let { id -> list.sessions.firstOrNull { it.id == id } }
    if (renameSession != null) {
        RenameSessionDialog(
            initial = renameSession.title,
            onDismiss = { renameTargetId = null },
            onConfirm = { title ->
                renameTargetId = null
                if (title.isNotEmpty() && title != renameSession.title) onSessionAction(SessionAction.Rename(renameSession, title))
            },
        )
    }
}

/**
 * The search field: a filled 48dp pill with a leading glyph and a clear button once there is text.
 * The whole pill takes a tap; [onFocusChange] reports focus anywhere inside it.
 */
@Composable
private fun SearchField(
    query: String,
    onQueryChange: (String) -> Unit,
    onFocusChange: (Boolean) -> Unit,
    requestFocus: Boolean,
    reveal: () -> Float,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    RiffetSearchField(
        reveal = reveal,
        query = query,
        onQueryChange = onQueryChange,
        placeholder = stringResource(Res.string.session_search_placeholder),
        clearDescription = stringResource(Res.string.session_clear_search),
        onFocusChange = onFocusChange,
        requestFocus = requestFocus,
        modifier = Modifier.padding(start = metrics.pageInset, end = metrics.pageInset, bottom = metrics.controlInset / 3),
    )
}

/** A filter chip's label. */
@Composable
private fun filterLabel(option: SessionFilter): String = when (option) {
    SessionFilter.ALL -> stringResource(Res.string.session_filter_all)
    SessionFilter.RUNNING -> stringResource(Res.string.session_state_running)
    SessionFilter.WAITING -> stringResource(Res.string.session_band_waiting)
    SessionFilter.UNREAD -> stringResource(Res.string.session_filter_unread)
    SessionFilter.ARCHIVED -> stringResource(Res.string.session_archived)
}

/** The 服务器 entry of [ListMenu]: the current server scope, which opens the scope sheet. */
private class ServerScopeChoice(val value: String, val onOpen: () -> Unit)

/**
 * The app bar's menu: how the list is arranged, which servers it shows (with linked servers), and
 * mark all as seen. The project scope is the chip ahead of the filters.
 */
@Composable
private fun ListMenu(
    serverScope: ServerScopeChoice?,
    layout: SidebarLayout,
    onSelectLayout: (SidebarLayout) -> Unit,
    onMarkAllSeen: () -> Unit,
) {
    val colors = LocalRiffetColors.current
    // Not `rememberSaveable`: a saved `true` would reappear open after a rotation nobody asked for.
    var menuOpen by remember { mutableStateOf(false) }
    Box {
        PageBarAction(RiffetIcons.Ellipsis, stringResource(Res.string.session_display_options), onClick = { menuOpen = true }, tint = colors.fg)
        RiffetDropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }, modifier = Modifier.widthIn(min = 180.dp, max = 260.dp)) {
            RiffetMenuLabel(stringResource(Res.string.session_arrangement))
            LayoutChoice(
                label = stringResource(Res.string.session_group_by_project),
                selected = layout == SidebarLayout.PROJECT,
                onSelect = { onSelectLayout(SidebarLayout.PROJECT); menuOpen = false },
            )
            LayoutChoice(
                label = stringResource(Res.string.session_flat_by_time),
                selected = layout == SidebarLayout.TIME,
                onSelect = { onSelectLayout(SidebarLayout.TIME); menuOpen = false },
            )
            if (serverScope != null) {
                RiffetMenuSeparator()
                RiffetMenuItem(stringResource(Res.string.settings_group_server), value = serverScope.value, onClick = { menuOpen = false; serverScope.onOpen() })
            }
            RiffetMenuSeparator()
            // The trailing column already holds the layout check and the server value; an icon there would read as a third state.
            RiffetMenuItem(stringResource(Res.string.session_mark_all_seen), onClick = { onMarkAllSeen(); menuOpen = false })
        }
    }
}

/** One found message: whose and when above the matched words. */
@Composable
private fun MessageHitRow(hit: IndexHit, title: String?, now: Long, modifier: Modifier, onOpen: () -> Unit) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val who = when (hit.role) {
        IndexRole.USER -> stringResource(Res.string.session_hit_user)
        IndexRole.ASSISTANT -> "Agent"
        IndexRole.TOOL -> stringResource(Res.string.session_hit_tool)
    }
    val snippet = remember(hit, colors.accent) {
        buildAnnotatedString {
            append(hit.snippet)
            for (range in hit.highlights) {
                if (range.first < 0 || range.last >= hit.snippet.length) continue
                addStyle(SpanStyle(color = colors.accent, fontWeight = EmphasisWeight), range.first, range.last + 1)
            }
        }
    }
    val owner = title ?: stringResource(Res.string.session_hit_unlisted)
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onOpen)
            .padding(horizontal = metrics.pageInset + metrics.controlInset / 3,
                vertical = metrics.rowPadding * 5 / 8),
    ) {
        Text(
            text = listOfNotNull(owner, who, relativeTimeLabel(hit.createdAt, now)).joinToString(" · "),
            style = typography.caption,
            color = colors.fg3,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(text = snippet, style = typography.subhead, color = colors.fg, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

/** A session row's least height, its avatar, and the gap between the avatar and the text. */
private val RowHeight = 68.dp
private val AvatarSize = 44.dp
private val RowShape
    @Composable get() = RoundedCornerShape(LocalInterfaceStyle.current.rowRadius)

/** Where the text column starts: the row's 16dp inset, the avatar and the 12dp gap. */
private val TextColumnInset = 16.dp + AvatarSize + 12.dp

/** One 排列方式 row: the web's `DropdownMenuRadioItem`, down to the trailing check column. */
@Composable
private fun LayoutChoice(label: String, selected: Boolean, onSelect: () -> Unit) {
    val colors = LocalRiffetColors.current
    RiffetMenuItem(onClick = onSelect, showCheck = true, selected = selected) {
        Text(text = label, style = RiffetMenuText, color = colors.fg, modifier = Modifier.weight(1f))
    }
}

/**
 * One band's label in the time layout. The client groups bands with `timeBucketLabel` in the
 * source locale; that string is an opaque grouping key here, so re-apply the same rule to the
 * band's first session and pick a resource instead of matching Chinese text. Keep this in step
 * with `SidebarModel.timeBucketLabel`.
 */
@Composable
internal fun TimeBucketLabel(bucket: TimeBucket, dayStartMillis: Long, modifier: Modifier = Modifier, first: Boolean = false, count: Int? = null) {
    val session = bucket.sessions.firstOrNull() ?: return
    val text = when {
        session.pinnedAt != null -> stringResource(Res.string.session_band_pinned)
        isActiveSession(session) -> stringResource(Res.string.session_band_active)
        else -> {
            val day = 86_400_000L
            when (val at = instantMillis(activityAt(session))) {
                null -> stringResource(Res.string.session_band_earlier)
                else -> when {
                    at >= dayStartMillis -> stringResource(Res.string.session_band_today)
                    at >= dayStartMillis - day -> stringResource(Res.string.session_band_yesterday)
                    at >= dayStartMillis - 6 * day -> stringResource(Res.string.session_band_last_7_days)
                    at >= dayStartMillis - 29 * day -> stringResource(Res.string.session_band_last_30_days)
                    else -> stringResource(Res.string.session_band_earlier)
                }
            }
        }
    }
    SectionLabel(text, modifier, first = first, count = count)
}

/**
 * A list subheader: 待处理, 进行中, 置顶, the time bands and the message hits. A group title outranks
 * the rows under it (DECISIONS 2026-12-03), so it is the text colour at 600; the count is the third
 * tone at the times' edge.
 */
@Composable
private fun SectionLabel(text: String, modifier: Modifier = Modifier, first: Boolean = false, count: Int? = null) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val top = if (first) metrics.controlInset / 2 else metrics.sectionGap + metrics.controlInset / 3
    Row(
        modifier = modifier.fillMaxWidth().padding(start = ListEdge, end = ListEdge, top = top, bottom = metrics.controlInset / 3),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text = text, style = typography.footnote, color = colors.fg, fontWeight = EmphasisWeight, maxLines = 1,
            overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        if (count != null) Text(text = count.toString(), style = typography.caption.copy(fontFeatureSettings = "tnum"), color = colors.fg3, maxLines = 1)
    }
}

/** Where the list's marks, chips, section titles, counts and times line up, on both sides. */
private val ListEdge
    @Composable get() = LocalInterfaceStyle.current.metrics.let { it.pageInset + it.controlInset / 3 }

/** A project's subheader: the whole row folds it, long-press pins non-system projects, + starts a session there. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ProjectHeader(
    project: Project,
    open: Boolean,
    summary: ProjectGroupSummary,
    onToggle: () -> Unit,
    onPin: ((Boolean) -> Unit)?,
    onNewSession: (() -> Unit)?,
    first: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val designMetrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val haptics = LocalHapticFeedback.current
    val density = LocalDensity.current
    var menuOpen by remember { mutableStateOf(false) }
    val press = remember { floatArrayOf(Float.NaN, 0f, 0f) }
    val title = project.name
    val chevron by animateFloatAsState(if (open) 90f else 0f, motion.spatial(), label = "project-chevron")
    // The plain list reads as a column of titles: the fold mark follows the name, and only + keeps the end edge.
    val plain = LocalInterfaceStyle.current.components.lists.plainObjectMarks
    val foldLabel = if (open) stringResource(Res.string.session_collapse_named, title) else stringResource(Res.string.session_expand_named, title)
    val actionsLabel = stringResource(Res.string.session_project_actions)
    Box(
        modifier = modifier
            .fillMaxWidth()
            .onSizeChanged { press[2] = it.height.toFloat() }
            .pointerInput(Unit) {
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                    press[0] = down.position.x
                    press[1] = down.position.y
                }
            },
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .combinedClickable(
                    role = Role.Button,
                    onClick = onToggle,
                    onLongClickLabel = if (onPin != null) actionsLabel else null,
                    onLongClick = if (onPin != null) ({
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        menuOpen = true
                    }) else null,
                )
                // Plain: the name starts on the marks' edge and + ends on the times' edge.
                .padding(start = if (plain) ListEdge else designMetrics.pageInset + designMetrics.controlInset / 3,
                    end = if (plain) (ListEdge - (designMetrics.controlHeight - designMetrics.smallIconSize) / 2).coerceAtLeast(0.dp) else designMetrics.controlInset,
                    top = when {
                        first && plain && onNewSession != null -> 0.dp
                        first -> designMetrics.controlInset / 2
                        plain -> designMetrics.sectionGap / 2
                        else -> designMetrics.controlInset
                    }),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = title,
                    style = typography.footnote,
                    fontWeight = if (plain) FontWeight.Medium else null,
                    color = colors.fg3,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = !plain),
                )
                if (project.pinnedAt != null) {
                    Icon(
                        imageVector = RiffetIcons.Pin,
                        contentDescription = null,
                        tint = colors.fg4,
                        modifier = Modifier.padding(start = designMetrics.controlInset / 3).size(designMetrics.smallIconSize * 0.75f),
                    )
                }
                if (plain) Icon(RiffetIcons.ChevronRight, contentDescription = foldLabel, tint = colors.fg4,
                    modifier = Modifier.padding(start = designMetrics.controlInset / 3).size(designMetrics.smallIconSize * 0.875f).graphicsLayer { rotationZ = chevron })
            }
            if (project.archivedAt != null) {
                Text(text = stringResource(Res.string.session_archived), style = typography.caption, color = colors.fg3, modifier = Modifier.padding(horizontal = 8.dp))
            }
            if (!open) {
                CollapsedProjectStatus(summary = summary)
            }
            if (onNewSession != null) Box(
                modifier = Modifier.size(designMetrics.controlHeight).clip(RoundedCornerShape(LocalInterfaceStyle.current.controlRadius)).clickable(role = Role.Button, onClick = onNewSession),
                contentAlignment = Alignment.Center,
            ) {
                Icon(RiffetIcons.Plus, contentDescription = stringResource(Res.string.session_new_session_in, title), tint = colors.fg3, modifier = Modifier.size(designMetrics.smallIconSize))
            }
            if (!plain) Box(modifier = Modifier.size(32.dp), contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = RiffetIcons.ChevronRight,
                    contentDescription = foldLabel,
                    tint = colors.fg3,
                    modifier = Modifier.size(designMetrics.smallIconSize).graphicsLayer { rotationZ = chevron },
                )
            }
        }
        if (onPin != null) {
            val pinned = project.pinnedAt != null
            RiffetDropdownMenu(
                expanded = menuOpen,
                onDismissRequest = { menuOpen = false },
                offset = if (press[0].isNaN()) DpOffset(16.dp, (-8).dp) else with(density) {
                    DpOffset(press[0].toDp(), (press[1] - press[2]).toDp())
                },
                modifier = Modifier.widthIn(min = 180.dp, max = 248.dp),
            ) {
                RiffetMenuItem(
                    text = if (pinned) stringResource(Res.string.session_unpin) else stringResource(Res.string.session_pin_project),
                    icon = if (pinned) RiffetIcons.PinOff else RiffetIcons.Pin,
                    onClick = { menuOpen = false; onPin(!pinned) },
                )
            }
        }
    }
}

/** Collapsed project's most urgent status indicator: running > unread. */
@Composable
private fun CollapsedProjectStatus(summary: ProjectGroupSummary, modifier: Modifier = Modifier) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val countStyle = remember(typography) { typography.caption.copy(fontFeatureSettings = "tnum") }
    when {
        summary.runningCount > 0 -> {
            val label = stringResource(Res.string.session_state_running)
            Row(
                modifier = modifier
                    .padding(horizontal = metrics.controlInset / 2)
                    .semantics(mergeDescendants = true) {},
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                RiffetProgressIndicator(
                    modifier = Modifier.size(metrics.smallIconSize * 0.75f).semantics { contentDescription = label },
                    color = colors.fg3,
                    strokeWidth = metrics.hairlineWidth * 1.5f,
                )
                if (summary.runningCount > 1) {
                    Text(text = summary.runningCount.toString(), style = countStyle, color = colors.fg3, maxLines = 1)
                }
            }
        }
        summary.unreadCount > 0 -> {
            val label = stringResource(Res.string.session_filter_unread)
            Row(
                modifier = modifier
                    .padding(horizontal = metrics.controlInset / 2)
                    .semantics(mergeDescendants = true) {},
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Box(Modifier.size(6.dp).background(colors.accent, CircleShape).semantics { contentDescription = label })
                if (summary.unreadCount > 1) {
                    Text(text = summary.unreadCount.toString(), style = countStyle, color = colors.accent, maxLines = 1)
                }
            }
        }
    }
}

/**
 * One conversation: its avatar (the state rides on it), the title and the time above a line that
 * leads with the state in words and ends with where it runs. The selected row, in the two-pane
 * layout, takes a rounded fill inset from the page's edges.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun SessionRow(
    session: Session,
    selected: Boolean,
    now: Long,
    onOpen: () -> Unit,
    onPin: (Boolean) -> Unit,
    onRename: () -> Unit,
    onArchive: (Boolean) -> Unit,
    /** Updates the linked task's status; null when the session has no task. */
    onTaskStatus: ((String) -> Unit)? = null,
    /** Opens the delete confirmation; null when the server cannot delete. */
    onDelete: (() -> Unit)? = null,
    deleteEnabled: Boolean = true,
    /** Where the conversation lives: the long-press menu's header, and the detail line when [showProject]. */
    projectName: String? = null,
    /** False under a project's own heading, where the detail line names the agent instead. */
    showProject: Boolean = true,
    /** Has at least one saved reply (收藏). */
    marked: Boolean = false,
    /** Linked server badge for remote sessions; null for entry server sessions. */
    serverBadge: ServerBadgeInfo? = null,
    /** The linked server the conversation lives on ("" for the entry server): its Agent names and icons are that server's. */
    serverId: String = "",
    /** The 任务 this conversation works on (`Session.workItemId`): its status rides on the mark. */
    task: WorkItemSummary? = null,
    modifier: Modifier = Modifier,
    compact: Boolean = false,
) {
    val motion = LocalRiffetMotion.current
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val page = LocalRiffetSurfaces.current.page
    val haptics = LocalHapticFeedback.current
    var menuOpen by remember { mutableStateOf(false) }
    val archived = session.archivedAt != null
    Box(modifier = modifier.fillMaxWidth()) {
        // The long-pressed row keeps the selected fill while its action sheet is open. It fades to the
        // same grey at zero alpha: towards `Color.Transparent` (black) the row dips darker on the way out.
        val rowSelected = LocalRiffetSurfaces.current.rowSelected
        val container by animatePremultipliedColorAsState(
            targetValue = if (selected || menuOpen) rowSelected else rowSelected.copy(alpha = 0f),
            animationSpec = motion.effects(),
            label = "session-row-container",
        )
        // A failure is called out until it is seen; after that the conversation tells it, and the row
        // reads like any other (docs/design/DECISIONS.md 2026-11-17).
        val failedUnseen = session.state == SessionState.FAILED && !selected && isDoneUnseen(session)
        val word = when (session.state) {
            SessionState.RUNNING, SessionState.STARTING, SessionState.CANCELLING -> stringResource(Res.string.session_state_running)
            SessionState.WAITING -> stringResource(Res.string.session_waiting_for_you)
            SessionState.FAILED -> if (failedUnseen) stringResource(Res.string.session_failed) else null
            SessionState.IDLE, SessionState.INTERRUPTED, SessionState.ARCHIVED -> null
        }
        val wordColor = when (session.state) {
            SessionState.WAITING -> colors.warning
            SessionState.FAILED -> colors.danger
            else -> colors.fg3
        }
        val failure = session.error?.lineSequence()?.firstOrNull { it.isNotBlank() }?.trim()
        val backend = riffet.ui.agents.agentName(session.agent, serverId)
        // The plain row is one line: the mark says who, the row's end says how it stands. A second
        // line appears only for what the row cannot otherwise say: the project in a flat list, a failure.
        val plain = LocalInterfaceStyle.current.components.lists.plainObjectMarks
        val plainDetail = when {
            failedUnseen && failure != null -> failure
            showProject && projectName != null -> projectName
            else -> null
        }
        val running = session.state == SessionState.RUNNING || session.state == SessionState.STARTING || session.state == SessionState.CANCELLING
        val unseen = !selected && isDoneUnseen(session)
        // A failure says what failed; otherwise the project, or under its own heading the agent.
        val detail = when {
            failedUnseen && failure != null -> failure
            showProject && projectName != null -> projectName
            else -> backend
        }
        val subtitle = remember(word, wordColor, detail) {
            buildAnnotatedString {
                if (word != null) {
                    withStyle(SpanStyle(color = wordColor, fontWeight = FontWeight.Medium)) { append(word) }
                    append(" · ")
                }
                append(detail)
            }
        }
        val agent = session.agent ?: "cursor"
        val time = relativeTimeLabel(activityAt(session), now)
        val timeStyle = remember(typography) { typography.objectMeta.copy(fontFeatureSettings = "tnum") }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = metrics.controlInset * 2 / 3)
                .semantics { this.selected = selected }
                .clip(RowShape)
                .drawBehind { drawRect(container) }
                .combinedClickable(
                    role = Role.Tab,
                    onClick = onOpen,
                    onLongClickLabel = stringResource(Res.string.session_info_actions),
                    onLongClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        menuOpen = true
                    },
                )
                .heightIn(min = if (compact) metrics.rowHeight else if (plain) ObjectRowHeight else RowHeight)
                .padding(horizontal = if (plain) ListEdge - metrics.controlInset * 2 / 3 else metrics.controlInset * 2 / 3,
                    vertical = if (compact) 0.dp else if (plain) metrics.rowPadding / 4 else metrics.rowPadding * 5 / 8),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
        ) {
            if (compact) {
                riffet.ui.agents.AgentGlyph(agent, size = metrics.buttonIconSize, tint = avatarTint(agent, colors), serverId = serverId)
            } else if (plain) {
                SessionMark(session, task, running, cutout = container.compositeOver(page), runningLabel = word.orEmpty(), serverId = serverId)
            } else AgentAvatar(
                backendId = agent,
                tint = avatarTint(agent, colors),
                status = avatarStatus(session.state, failedUnseen),
                // The colour the status dot is cut out of: the page, or the selected row's fill on it.
                ring = container.compositeOver(page),
                size = AvatarSize,
            )
            Column(modifier = Modifier.weight(1f)) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = session.shownTitle,
                        style = if (compact) typography.row else typography.objectTitle,
                        fontWeight = if (plain && unseen) FontWeight.Medium else null,
                        color = if (selected) LocalRiffetSurfaces.current.selectedContent else if (archived) colors.fg2 else colors.fg,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f).alignByBaseline(),
                    )
                    if (marked) {
                        Icon(RiffetIcons.Bookmark, contentDescription = null, tint = colors.accent, modifier = Modifier.size(14.dp).alignBy { it.measuredHeight })
                    }
                    if (serverBadge != null) ServerBadgeMark(serverBadge, timeStyle)
                    if (unseen && !compact) {
                        val unread = stringResource(Res.string.session_filter_unread)
                        Box(Modifier.align(Alignment.CenterVertically).size(metrics.controlInset * 2 / 3).background(if (plain) colors.accent else colors.fg, CircleShape).semantics { contentDescription = unread })
                    }
                    if (compact && session.state == SessionState.WAITING && word != null) {
                        Text(word, style = typography.caption, fontWeight = FontWeight.Medium, color = colors.warning,
                            maxLines = 1, modifier = Modifier.alignByBaseline())
                    } else if (compact && running) {
                        RiffetProgressIndicator(Modifier.align(Alignment.CenterVertically).size(metrics.smallIconSize * 3 / 4),
                            strokeWidth = metrics.hairlineWidth)
                    } else if (time != null) {
                        Text(text = time, style = timeStyle, color = colors.fg3, maxLines = 1, modifier = Modifier.alignByBaseline())
                    }
                }
                if (compact) Unit
                else if (plain) StatusLine(rowStatus(session, task, failedUnseen, now), plainDetail ?: backend, Modifier.padding(top = metrics.hairlineWidth * 2))
                else Text(
                    text = subtitle,
                    style = typography.objectDetail,
                    color = colors.fg3,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = 2.dp),
                )
            }
        }
        if (menuOpen) SessionActionsSheet(
            session = session,
            serverId = serverId,
            task = task,
            projectName = projectName,
            now = now,
            onDismiss = { menuOpen = false },
            onRename = onRename,
            onPin = onPin,
            onArchive = onArchive,
            onTaskStatus = onTaskStatus,
            onDelete = onDelete,
            deleteEnabled = deleteEnabled,
        )
    }
}

/**
 * What a row's second line leads with, if anything. Only what needs you takes a colour ([tone]: the
 * word at 500 in it): waiting, an unseen failure, a task to review. The rest is grey.
 */
private class RowStatus(val word: String, val tone: Color? = null)

/**
 * Waiting, then an unseen failure, then the task's status, then how long it has run; a row that is
 * none of these has no word, only where it runs.
 */
@Composable
private fun rowStatus(session: Session, task: WorkItemSummary?, failedUnseen: Boolean, now: Long): RowStatus? {
    val colors = LocalRiffetColors.current
    val since = instantMillis(session.activeSince)
    return when {
        session.state == SessionState.WAITING -> RowStatus(stringResource(Res.string.session_waiting_for_you), colors.warning)
        failedUnseen -> RowStatus(stringResource(Res.string.session_failed), colors.danger)
        task != null -> RowStatus(stringResource(taskStatusLabel(task.status)), if (task.status == "review") colors.warning else null)
        isActiveSession(session) -> RowStatus(when {
            since == null -> stringResource(when (session.state) {
                SessionState.STARTING -> Res.string.session_state_starting
                SessionState.CANCELLING -> Res.string.session_state_cancelling
                else -> Res.string.session_state_running
            })
            isJustNow(since, now) -> stringResource(Res.string.session_running_just_started)
            else -> stringResource(Res.string.session_running_for, relativeTimeLabel(since, now))
        })
        else -> null
    }
}

/** A row's second line: the status word, then where it runs (or, for an unseen failure, why). */
@Composable
private fun StatusLine(status: RowStatus?, detail: String?, modifier: Modifier = Modifier) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val text = remember(status?.word, status?.tone, detail, colors) {
        buildAnnotatedString {
            if (status != null) withStyle(SpanStyle(color = status.tone ?: colors.fg3, fontWeight = if (status.tone != null) FontWeight.Medium else null)) { append(status.word) }
            if (!detail.isNullOrEmpty()) {
                if (status != null) withStyle(SpanStyle(color = colors.fg4)) { append(" · ") }
                append(detail)
            }
        }
    }
    Text(text = text, style = typography.objectDetail, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = modifier)
}

/**
 * A conversation's leading visual in the plain style: the bare Agent mark (28), a ring turning round the whole
 * mark while [running], and on its corner the task's status cut out of [cutout]. The list row and the row's action
 * sheet draw the same one.
 */
@Composable
internal fun SessionMark(session: Session, task: WorkItemSummary?, running: Boolean, cutout: Color, runningLabel: String, serverId: String = "") {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val agent = session.agent ?: "cursor"
    val markSize = metrics.iconSize + metrics.controlInset / 2
    Box(Modifier.size(markSize), contentAlignment = Alignment.Center) {
        // The ring sits outside the mark (28 + 4 on each side) and takes no layout, so a row keeps its geometry.
        // While running, omit the corner task badge so it never overlaps the turning ring; the row's status line
        // already states the task status in words.
        if (running) RiffetBreathingRing(
            modifier = Modifier.requiredSize(markSize + metrics.controlInset * 2 / 3).semantics { contentDescription = runningLabel },
            color = colors.fg3, strokeWidth = metrics.hairlineWidth * 2,
        )
        val glyphSize = if (running) markSize - metrics.controlInset / 3 else markSize
        riffet.ui.agents.AgentGlyph(agent, size = glyphSize, tint = avatarTint(agent, colors), serverId = serverId)
        if (task != null && !running) Box(
            Modifier.align(Alignment.BottomEnd)
                .offset(x = metrics.controlInset / 3 + metrics.hairlineWidth, y = metrics.controlInset / 3 + metrics.hairlineWidth)
                .size(metrics.smallIconSize + metrics.hairlineWidth * 2)
                .background(cutout, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            TaskStatusIcon(task.status, running = false, size = metrics.smallIconSize - metrics.hairlineWidth * 2, background = cutout)
        }
    }
}

/** What a row's avatar says about the conversation's state. */
private fun avatarStatus(state: SessionState, failedUnseen: Boolean): AvatarStatus = when (state) {
    SessionState.RUNNING, SessionState.STARTING, SessionState.CANCELLING -> AvatarStatus.RUNNING
    SessionState.WAITING -> AvatarStatus.WAITING
    SessionState.FAILED -> if (failedUnseen) AvatarStatus.FAILED else AvatarStatus.NONE
    SessionState.IDLE, SessionState.INTERRUPTED, SessionState.ARCHIVED -> AvatarStatus.NONE
}

/**
 * The avatar's tint, which also colours its disc: the mark's own colour, or a neutral for marks
 * that carry their artwork or have no brand colour (droid takes the foreground).
 */
private fun avatarTint(agent: String, colors: RiffetColors): Color =
    colors.agentMarkTint(agent)?.takeIf { it.isSpecified }
        ?: if (agent == "droid") colors.fg else colors.fg2

/** A linked server's mark in a row's title line: its name when there are several peers or it is offline, else the link glyph. */
@Composable
private fun RowScope.ServerBadgeMark(badge: ServerBadgeInfo, style: androidx.compose.ui.text.TextStyle) {
    val colors = LocalRiffetColors.current
    val tint = if (badge.offline) colors.danger else colors.fg3
    if (badge.multiPeer || badge.offline) {
        Text(
            text = if (badge.offline) "${badge.alias} · ${L10n.uiText("servers.offline")}" else badge.alias,
            style = style, color = tint, maxLines = 1, modifier = Modifier.alignByBaseline(),
        )
    } else {
        Icon(RiffetIcons.Link, contentDescription = badge.name, tint = tint, modifier = Modifier.size(13.dp).align(Alignment.CenterVertically))
    }
}

/** The badge of a linked server's approval, as [serverBadgeFor] draws a linked server's conversation; null for the entry server. */
private fun approvalServerBadge(serverId: String, list: riffet.ui.state.SessionListState): ServerBadgeInfo? {
    if (serverId.isEmpty()) return null
    val server = list.servers.firstOrNull { it.id == serverId } ?: return null
    val offline = list.linkedStatus[serverId] == riffet.contracts.LinkedServerStatus.OFFLINE || !server.online
    return ServerBadgeInfo(
        id = serverId, name = server.name, alias = server.alias?.takeIf { it.isNotBlank() } ?: server.name,
        label = if (offline) L10n.uiText("servers.offlineLabel", server.name) else server.name,
        offline = offline, multiPeer = list.servers.count { it.self != true } >= 2,
    )
}

private val NoApprovals: kotlinx.coroutines.flow.StateFlow<List<riffet.ui.plugins.ServerApproval>> =
    kotlinx.coroutines.flow.MutableStateFlow(emptyList())

private val NoPlugins: kotlinx.coroutines.flow.StateFlow<riffet.ui.plugins.PluginDirectoryState> =
    kotlinx.coroutines.flow.MutableStateFlow(riffet.ui.plugins.PluginDirectoryState())

/**
 * A plugin's approval among the conversations waiting for you: the plugin's mark where a conversation has its Agent's,
 * the approval's title, then 等待你 and the plugin's name, the time it was asked at the end. It only opens; the
 * actions are in the approval's page, where the whole text is read first (plugin-clients.md §4.5).
 */
@Composable
private fun ApprovalRow(entry: riffet.ui.plugins.ServerApproval, serverBadge: ServerBadgeInfo?, now: Long, modifier: Modifier, onOpen: () -> Unit) {
    val approval = entry.approval
    // The plugin's name and mark come from the server the approval is on.
    val server = riffet.ui.agents.rememberPluginServer(entry.serverId)
    val directory by remember(server) { server?.plugins?.state ?: NoPlugins }.collectAsState()
    LaunchedEffect(server) { server?.plugins?.ensureLoaded() }
    val plugin = directory.plugins.firstOrNull { it.id == approval.pluginId }
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val plain = LocalInterfaceStyle.current.components.lists.plainObjectMarks
    val time = relativeTimeLabel(approval.createdAt, now)
    val timeStyle = remember(typography) { typography.objectMeta.copy(fontFeatureSettings = "tnum") }
    val source = plugin?.shownTitle ?: approval.pluginLabel()
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = metrics.controlInset * 2 / 3)
            .clip(RowShape)
            .combinedClickable(role = Role.Button, onClick = onOpen)
            .heightIn(min = if (plain) ObjectRowHeight else RowHeight)
            .padding(horizontal = if (plain) ListEdge - metrics.controlInset * 2 / 3 else metrics.controlInset * 2 / 3,
                vertical = if (plain) metrics.rowPadding / 4 else metrics.rowPadding * 5 / 8),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
    ) {
        Box(Modifier.size(metrics.iconSize + metrics.controlInset / 2), contentAlignment = Alignment.Center) {
            riffet.ui.plugins.PluginMark(plugin, metrics.iconSize, tint = colors.fg2, serverId = entry.serverId)
        }
        Column(modifier = Modifier.weight(1f)) {
            Row(horizontalArrangement = Arrangement.spacedBy(metrics.controlInset)) {
                Text(approval.title, style = typography.objectTitle, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f).alignByBaseline())
                if (serverBadge != null) ServerBadgeMark(serverBadge, timeStyle)
                if (time != null) Text(time, style = timeStyle, color = colors.fg3, maxLines = 1, modifier = Modifier.alignByBaseline())
            }
            StatusLine(RowStatus(stringResource(Res.string.session_waiting_for_you), colors.warning), source, Modifier.padding(top = metrics.hairlineWidth * 2))
        }
    }
}
