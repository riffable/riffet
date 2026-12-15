package riffet.ui.app

import riffet.ui.agents.AgentGlyph
import riffet.ui.page.DrawerValue
import riffet.ui.page.LocalPaneTopInset
import riffet.ui.page.PaneEnd
import riffet.ui.page.PaneIcon
import riffet.ui.page.PaneRow
import riffet.ui.page.PaneSection
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.page.PageBarAction

import riffet.ui.design.SkeletonBlock
import androidx.compose.foundation.layout.ColumnScope
import riffet.ui.design.AdaptiveSwitcherWidth
import riffet.ui.pickers.PickerAnchor
import riffet.ui.pickers.LocalPickerHost
import riffet.ui.pickers.RiffetDropdownMenu
import riffet.ui.pickers.SectionLabel
import riffet.ui.pickers.pickerAnchor
import riffet.ui.sessionlist.relativeTimeLabel
import riffet.ui.timeline.rememberTickingNow

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import org.jetbrains.compose.resources.getString
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentIds
import riffet.contracts.FolderFavorite
import riffet.contracts.MODEL_PICKER_BUDGET_STORED_MAX_AGE_MS
import riffet.contracts.MODEL_PICKER_BUDGET_STORED_SCOPES
import riffet.contracts.RiffetJson
import riffet.contracts.UsageWindow
import riffet.shared.AppPreferences
import riffet.shared.DownloadCenter
import riffet.shared.DownloadState
import riffet.shared.PairedServer
import riffet.shared.RiffetApi
import riffet.shared.RiffetConnection
import riffet.shared.RiffetUnauthenticatedException
import riffet.shared.agentUsage
import riffet.shared.backends
import riffet.shared.downloadsSupported
import riffet.shared.statsDashboard
import riffet.stats.StatsQuery
import riffet.stats.StatsRange
import riffet.stats.formatIsoUtc
import riffet.stats.statsQueryParameters
import riffet.stats.statsRangeBounds
import riffet.ui.design.Group
import riffet.ui.design.GroupInset
import riffet.ui.design.GroupRow
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.SidePaneRecentProjects
import riffet.ui.design.SidePaneServerDot
import riffet.ui.design.SidePaneServerHeight
import riffet.ui.design.SidePaneServerTop
import riffet.ui.design.SidePaneTilesTop
import riffet.ui.favorites.favoriteName
import riffet.ui.favorites.rememberFolderFavorites
import riffet.ui.home.projectsForServer
import riffet.ui.home.selfServerName
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.pairing.displayServerAddress
import riffet.ui.pickers.LOW_QUOTA_LEFT
import riffet.ui.pickers.PickerOverlay
import riffet.ui.pickers.RiffetMenuSeparator
import riffet.ui.pickers.planName
import riffet.ui.pickers.remainingPercent
import riffet.ui.pickers.tightestWindow
import riffet.ui.pickers.windowLeftLabel
import riffet.ui.session.backendName
import riffet.ui.sessionlist.activityAt
import riffet.ui.sessionlist.isRunningSession
import riffet.ui.sessionlist.visibleGroups
import riffet.ui.state.ConnectionView
import riffet.ui.state.SessionListState
import riffet.ui.state.SessionStore
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.design.Spinner
import riffet.ui.timeline.StatusDot
import riffet.ui.timeline.instantMillis
import riffet.ui.timeline.platformNowMillis
import riffet.ui.timeline.platformTimeZoneId
import riffet.ui.timeline.platformUtcOffsetMillis
import riffet_mobile.shared.generated.resources.*

/**
 * The navigation drawer (mobile.md §2.7「左侧栏」) on the right panel's ground: the grouped page with white cards, and the
 * connected server printed on the same soft paper as the panel's head, under the status bar too. On top, fixed: the
 * server, its state as a dot, and with other servers paired a key that opens the switcher. In the middle, scrolling:
 * 全部项目 and 收藏的文件夹 on one card, then 用量 (each Agent's tightest quota window and the last 30 days' sessions),
 * then the projects last worked in. At the foot, fixed on its own card: 下载, 终端会话 and 扩展.
 */
@Composable
internal fun WorkbenchDrawer(
    api: RiffetApi?,
    /** The connected server's projects and sessions; null before there is one. */
    store: SessionStore?,
    /** The quotas and the session count, kept per server across openings; null before there is a server. */
    figures: DrawerFigures?,
    connection: RiffetConnection,
    status: ConnectionView,
    /** A switched-to server, handed over like a fresh pairing. */
    onPaired: (RiffetApi) -> Unit,
    /** A paired server whose token was revoked: pairing again is the remedy. */
    onRepair: (String) -> Unit,
    onFavorite: (FolderFavorite) -> Unit,
    /** Starts a session in a project on the new-session page. */
    onProject: (String) -> Unit,
    onDownloads: () -> Unit,
    onStats: () -> Unit,
    onTerminalSessions: () -> Unit,
    onExtensions: () -> Unit,
    operationScope: CoroutineScope,
    connectionOperation: MutableState<String?>,
    onAddServer: (() -> Unit)? = null,
    tabletSettings: (() -> Unit)? = null,
    tabletContent: (@Composable ColumnScope.() -> Unit)? = null,
) {
    val topInset = LocalPaneTopInset.current
    // Not saveable: a reopened drawer starts at the top, not at an offset saved against content that arrives later.
    val scroll = remember { ScrollState(0) }
    val listSnapshot = store?.list?.collectAsState()?.value
    val selfName = listSnapshot?.let(::selfServerName)
    val linkedPeers = remember(listSnapshot?.servers) { listSnapshot?.servers.orEmpty().filter { it.self != true } }
    val linkedStatus = listSnapshot?.linkedStatus.orEmpty()
    if (tabletContent != null && tabletSettings != null) {
        Column(Modifier.fillMaxSize()) {
            Spacer(Modifier.height(topInset))
            ServerRow(api, selfName, connection, status, onPaired, onRepair, operationScope, connectionOperation,
                onAddServer = onAddServer, linkedPeers = linkedPeers, linkedStatus = linkedStatus, usage = { close ->
                    if (figures != null) Usage(figures) {
                        close()
                        onStats()
                    }
                })
            tabletContent()
            PaneRow(
                stringResource(Res.string.settings_title),
                leading = { PaneIcon(RiffetIcons.Settings) },
                trailing = {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        if (downloadsSupported) PageBarAction(RiffetIcons.Download, stringResource(Res.string.session_downloads), onDownloads)
                        if (api != null) {
                            PageBarAction(RiffetIcons.SquareTerminal, stringResource(Res.string.drawer_terminal_sessions), onTerminalSessions)
                            PageBarAction(RiffetIcons.Puzzle, stringResource(Res.string.settings_extensions), onExtensions)
                        }
                    }
                },
                onClick = tabletSettings,
            )
        }
        return
    }
    val metrics = LocalInterfaceStyle.current.metrics
    val surfaces = LocalRiffetSurfaces.current
    Column(Modifier.fillMaxSize()) {
        Spacer(Modifier.height(topInset))
        ServerRow(
            api = api,
            selfName = selfName,
            connection = connection,
            status = status,
            onPaired = onPaired,
            onRepair = onRepair,
            operationScope = operationScope,
            connectionOperation = connectionOperation,
            onAddServer = onAddServer,
            linkedPeers = linkedPeers,
            linkedStatus = linkedStatus,
        )
        Column(Modifier.fillMaxWidth().weight(1f).verticalScroll(scroll)) {
            Spacer(Modifier.height(SidePaneTilesTop.dp))
            if (api != null) Favorites(api, onFavorite)
            if (figures != null) Usage(figures, onStats)
            if (store != null) RecentProjects(store, onProject)
            PaneEnd()
            Spacer(Modifier.height(metrics.controlInset))
        }
        val downloads = downloadsSupported
        val canScrollDown by remember(scroll) { derivedStateOf { scroll.canScrollForward } }
        if (downloads || api != null) {
            if (canScrollDown) {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = GroupInset)
                        .height(metrics.hairlineWidth)
                        .background(surfaces.hairline),
                )
            }
            Group(Modifier.padding(top = metrics.controlInset, bottom = GroupInset)) {
                if (downloads) {
                    val downloading = DownloadCenter.shared.items.collectAsState().value.any { it.state == DownloadState.RUNNING }
                    PaneRow(
                        stringResource(if (downloading) Res.string.session_downloading else Res.string.session_downloads),
                        leading = { PaneIcon(RiffetIcons.Download) }, onClick = onDownloads,
                    )
                }
                if (api != null) {
                    PaneRow(stringResource(Res.string.drawer_terminal_sessions), leading = { PaneIcon(RiffetIcons.SquareTerminal) }, onClick = onTerminalSessions)
                    PaneRow(stringResource(Res.string.settings_extensions), leading = { PaneIcon(RiffetIcons.Puzzle) }, onClick = onExtensions)
                }
            }
        }
    }
}

/** The host's folder favourites as one row, listed in a sheet; nothing while there are none. */
@Composable
private fun Favorites(api: RiffetApi, onFavorite: (FolderFavorite) -> Unit) {
    var favoritesOpen by rememberSaveable { mutableStateOf(false) }
    val favorites = rememberFolderFavorites(api).byRecentUse
    if (favorites.isNotEmpty()) PaneSection {
        PaneRow(
            stringResource(Res.string.drawer_favorites), leading = { PaneIcon(RiffetIcons.Star) },
            trailing = { DrawerValue(favorites.size.toString()) }, onClick = { favoritesOpen = true },
        )
    }
    if (favoritesOpen && favorites.isNotEmpty()) PickerOverlay(title = stringResource(Res.string.drawer_favorites), onDismiss = { favoritesOpen = false }) {
        Group { FavoriteRows(favorites) { favoritesOpen = false; onFavorite(it) } }
    }
}

@Composable
private fun FavoriteRows(favorites: List<FolderFavorite>, onFavorite: (FolderFavorite) -> Unit) {
    favorites.forEach { favorite ->
        GroupRow(
            title = favoriteName(favorite),
            subtitle = favorite.path,
            leading = { PaneIcon(RiffetIcons.Folder) },
        ) { onFavorite(favorite) }
    }
}

/**
 * 用量: one row per Agent that reports a quota, then 统计. The last read for this server shows at once and the fresh one
 * replaces its figures in place; with nothing read yet the section is there from the start, 统计's value a skeleton
 * until the first read lands, so the sections under it do not move down. Gone when neither could be read.
 */
@Composable
private fun Usage(figures: DrawerFigures, onStats: () -> Unit) {
    LaunchedEffect(figures) { figures.refresh() }
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    val quotas = figures.quotas
    val sessions = figures.sessions
    val loadingSessions = figures.sessionsLoading && sessions == null
    PaneSection(stringResource(Res.string.drawer_usage)) {
        quotas.forEach { quota ->
            val left = remainingPercent(quota.window.usedPercent)
            // Only the figure speaks when a window runs low, as in the model picker.
            val tone = when {
                left <= 0 -> colors.danger
                left < LOW_QUOTA_LEFT -> colors.warning
                else -> null
            }
            val agent = AgentIds.builtin(quota.agent)?.let { backendName(it) } ?: quota.label
            PaneRow(
                listOfNotNull(agent, quota.plan).joinToString(" · "),
                leading = { AgentGlyph(quota.agent, metrics.iconSize) },
                trailing = { DrawerValue(windowLeftLabel(quota.window), phrase = true, color = tone, strong = tone != null) },
                onClick = onStats,
            )
        }
        PaneRow(
            stringResource(Res.string.session_stats), leading = { PaneIcon(RiffetIcons.Chart) },
            trailing = when {
                sessions != null -> ({ DrawerValue(stringResource(Res.string.drawer_stats_sessions, groupDigits(sessions)), phrase = true) })
                loadingSessions -> ({ SkeletonBlock(Modifier.width(metrics.controlHeight * 2).height(metrics.iconSize * 2 / 3)) })
                else -> null
            },
            chevron = sessions == null && !loadingSessions,
            onClick = onStats,
        )
    }
}

/** 最近项目: the projects on this server last worked in, newest first, each with what runs in it; a tap starts a session there. */
@Composable
private fun RecentProjects(store: SessionStore, onProject: (String) -> Unit) {
    val recent by produceState(remember(store) { recentProjects(store.list.value) }, store) {
        store.list.map(::recentProjects).distinctUntilChanged().flowOn(Dispatchers.Default).collect { value = it }
    }
    if (recent.isEmpty()) return
    val metrics = LocalInterfaceStyle.current.metrics
    PaneSection(stringResource(Res.string.drawer_recent_projects)) {
        recent.forEach { project ->
            PaneRow(
                project.name,
                leading = { PaneIcon(RiffetIcons.Folder) },
                trailing = if (project.running > 0) ({
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2)) {
                        Spinner(size = metrics.smallIconSize * 3 / 4)
                        DrawerValue(project.running.toString())
                    }
                }) else null,
                onClick = { onProject(project.id) },
            )
        }
    }
}

/** A project in 最近项目 and how many of its sessions run now. */
private data class RecentProject(val id: String, val name: String, val running: Int)

/** The connected server's projects with sessions, newest activity first, as the task list groups them (worktrees under their origin). */
private fun recentProjects(list: SessionListState): List<RecentProject> {
    val local = projectsForServer(list.projects, list.objectServers, "").mapTo(HashSet()) { it.id }
    return visibleGroups(list.projects, list.sessions, "", showArchived = false)
        .filter { it.project.id in local && it.sessions.isNotEmpty() }
        .map { group -> group to (group.sessions.maxOfOrNull { instantMillis(activityAt(it)) ?: 0L } ?: 0L) }
        .sortedByDescending { it.second }
        .take(SidePaneRecentProjects.toInt())
        .map { (group, _) -> RecentProject(group.project.id, group.project.name, group.sessions.count(::isRunningSession)) }
}

/** `1084` as `1,084`. */
private fun groupDigits(value: Long): String = value.toString().reversed().chunked(3).joinToString(",").reversed()

/** An Agent's quota as the drawer shows it: its tightest window. */
@Serializable
internal data class DrawerQuota(val agent: String, val label: String, val plan: String? = null, val window: UsageWindow)

/**
 * What 用量 shows for one server. The last successful read is kept on this device ([preferences]), so the drawer shows it
 * at once, before any request; [refresh] reads again (the drawer calls it each time it opens, nothing polls) and each
 * figure is replaced as its read lands. A failed read keeps what was there and says nothing.
 *
 * Stored per server address, at most [MODEL_PICKER_BUDGET_STORED_SCOPES] servers (least recently written dropped
 * first), and a read older than [MODEL_PICKER_BUDGET_STORED_MAX_AGE_MS] is not shown: the model picker's quota bounds.
 */
@Stable
internal class DrawerFigures(private val api: RiffetApi, private val preferences: AppPreferences) {
    @Serializable
    private class Stored(val server: String, val at: Long, val sessions: Long? = null, val quotas: List<DrawerQuota> = emptyList())

    private val server = api.baseUrl
    private val saved = stored().firstOrNull { it.server == server }
    var quotas by mutableStateOf(saved?.quotas.orEmpty())
        private set
    /** Sessions in the last 30 days, as the stats page's default range counts them. */
    var sessions by mutableStateOf(saved?.sessions)
        private set
    /** True only while a bounded stats read is actively in flight and no count is held yet. */
    var sessionsLoading by mutableStateOf(false)
        private set

    suspend fun refresh() {
        try {
            coroutineScope {
                launch {
                    if (sessions == null) sessionsLoading = true
                    try {
                        withTimeoutOrNull(STATS_READ_TIMEOUT_MS) { quietly { readSessions() } }?.let {
                            if (it != sessions) {
                                sessions = it
                                save()
                            }
                        }
                    } finally {
                        sessionsLoading = false
                    }
                }
                launch {
                    withTimeoutOrNull(QUOTAS_READ_TIMEOUT_MS) { quietly { readQuotas() } }?.let {
                        if (it != quotas) {
                            quotas = it
                            save()
                        }
                    }
                }
            }
        } finally {
            sessionsLoading = false
        }
    }

    private suspend fun readSessions(): Long {
        val now = platformNowMillis()
        val (from, to) = statsRangeBounds(StatsRange.MONTH, now, platformUtcOffsetMillis(now))
        val query = StatsQuery(formatIsoUtc(from), formatIsoUtc(to), platformTimeZoneId(), includeEstimated = true)
        return api.statsDashboard(statsQueryParameters(query)).summary.current.sessions
    }

    private suspend fun readQuotas(): List<DrawerQuota> = coroutineScope {
        api.backends()
            .filter { it.available && it.needsLogin != true && it.agent != "chat" }
            .map { entry ->
                async {
                    val account = quietly { api.agentUsage(entry.agent, global = true) }?.account ?: return@async null
                    tightestWindow(account)?.let { DrawerQuota(entry.agent, entry.label, planName(account), it) }
                }
            }
            .awaitAll()
            .filterNotNull()
    }

    private fun stored(): List<Stored> {
        val text = preferences.string(KEY) ?: return emptyList()
        val oldest = platformNowMillis() - MODEL_PICKER_BUDGET_STORED_MAX_AGE_MS
        return runCatching { RiffetJson.instance.decodeFromString<List<Stored>>(text) }.getOrNull().orEmpty().filter { it.at >= oldest }
    }

    private fun save() {
        val kept = stored().filter { it.server != server } + Stored(server, platformNowMillis(), sessions, quotas)
        preferences.setString(KEY, RiffetJson.instance.encodeToString(kept.takeLast(MODEL_PICKER_BUDGET_STORED_SCOPES)))
    }

    private companion object {
        const val KEY = "drawer-figures-v1"
        const val STATS_READ_TIMEOUT_MS = 4_000L
        const val QUOTAS_READ_TIMEOUT_MS = 12_000L
    }
}

/** [read], or null when it fails; cancellation still cancels. */
private suspend fun <T> quietly(read: suspend () -> T): T? = try {
    read()
} catch (cancellation: CancellationException) {
    throw cancellation
} catch (_: Throwable) {
    null
}

/**
 * The connected server on one line: its state as a dot in the rows' mark column, then its name, the one the new-session
 * page shows ([selfName], the host the server reports; the paired record's name until the list arrives). With other
 * servers paired, a key at the end (and the whole line) opens the switcher; alone, the line is only a label.
 */
@Composable
private fun ServerRow(
    api: RiffetApi?,
    selfName: String?,
    connection: RiffetConnection,
    status: ConnectionView,
    onPaired: (RiffetApi) -> Unit,
    onRepair: (String) -> Unit,
    operationScope: CoroutineScope,
    connectionOperation: MutableState<String?>,
    onAddServer: (() -> Unit)? = null,
    linkedPeers: List<riffet.contracts.ServerInfo> = emptyList(),
    linkedStatus: Map<String, riffet.contracts.LinkedServerStatus> = emptyMap(),
    usage: (@Composable (() -> Unit) -> Unit)? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val snackbar = LocalRiffetSnackbar.current
    val current = api?.baseUrl
    var servers by remember(connection) { mutableStateOf<List<PairedServer>>(emptyList()) }
    var picking by rememberSaveable { mutableStateOf(false) }
    var busy by connectionOperation
    LaunchedEffect(connection, current) {
        servers = try {
            connection.pairedServers()
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Throwable) {
            emptyList()
        }
    }
    val here = servers.firstOrNull { it.baseUrl == current }
    val others = servers.filter { it.baseUrl != current }.sortedByDescending { it.lastUsedAt }

    // The server's state, not the open conversation's (docs/MOBILE.md「连接状态」); only the exceptions are worded.
    val (tint, label) = when (status) {
        ConnectionView.Current -> colors.success to null
        ConnectionView.Syncing -> colors.fg3 to stringResource(Res.string.session_syncing)
        is ConnectionView.NoNetwork -> colors.fg3 to stringResource(Res.string.session_no_network)
        is ConnectionView.Offline -> colors.warning to stringResource(Res.string.session_offline)
        is ConnectionView.Disconnected -> colors.danger to (status.reason.takeIf { it.isNotBlank() && it.length <= 10 } ?: stringResource(Res.string.session_disconnected))
    }
    // Before any server there is no state to show.
    val dot = if (api == null) colors.fg4 else tint
    val tablet = riffet.ui.page.LocalTabletPanes.current != null
    val anchor = if (tablet) remember { PickerAnchor() } else null
    var failedServer by remember(connection, current) { mutableStateOf<String?>(null) }
    val switcher = tablet || others.isNotEmpty() || onAddServer != null || linkedPeers.isNotEmpty()
    Row(
        Modifier.fillMaxWidth().pickerAnchor(anchor)
            .padding(top = if (tablet) 0.dp else SidePaneServerTop.dp)
            .heightIn(min = if (tablet) metrics.barHeight else SidePaneServerHeight.dp)
            // The dot on the left edge of the cards' row icons, the name right after it; with server actions available,
            // a small chevron follows the name and a trailing `+` connects a new server in one tap.
            .padding(
                start = if (tablet) metrics.pageInset + metrics.controlInset / 3 else GroupInset + metrics.rowPadding,
                end = if (!tablet && onAddServer != null) GroupInset else if (tablet) metrics.pageInset + metrics.controlInset / 3 else GroupInset + metrics.rowPadding,
            ),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            Modifier.weight(1f)
                .heightIn(min = metrics.controlHeight)
                .then(if (switcher) Modifier.clickable(role = Role.Button, onClickLabel = stringResource(Res.string.settings_paired_servers)) { picking = true } else Modifier),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            StatusDot(dot, SidePaneServerDot.dp)
            Spacer(Modifier.width(metrics.controlInset / 2))
            Text(
                selfName ?: here?.displayName ?: current?.substringAfter("://")?.trimEnd('/') ?: "Riffet",
                style = type.barTitle, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false),
            )
            if (switcher) Icon(RiffetIcons.ChevronDown, contentDescription = null, tint = colors.fg3,
                modifier = Modifier.padding(start = metrics.controlInset / 3).size(metrics.smallIconSize))
            if (label != null) Text(label, style = type.bodySmall, color = colors.fg3, maxLines = 1, modifier = Modifier.padding(start = metrics.controlInset / 2))
        }
        if (!tablet && onAddServer != null) {
            PageBarAction(RiffetIcons.Plus, stringResource(Res.string.settings_pair_new_server), onAddServer, tint = colors.fg2)
        }
    }
    if (picking && switcher) {
        val rows: @Composable () -> Unit = {
            val now = if (tablet) rememberTickingNow(active = true, intervalMillis = 60_000L) else 0L
                (listOfNotNull(here) + others).forEach { server ->
                    val isCurrent = server.baseUrl == current
                    val switch: () -> Unit = {
                        if (isCurrent) picking = false
                        else if (busy == null) {
                            busy = server.origin
                            operationScope.launch {
                                try {
                                    onPaired(connection.switchServer(server.origin))
                                    picking = false
                                } catch (cancellation: CancellationException) {
                                    throw cancellation
                                } catch (_: RiffetUnauthenticatedException) {
                                    picking = false
                                    onRepair(server.baseUrl)
                                } catch (_: Throwable) {
                                    if (tablet) failedServer = server.origin
                                    snackbar?.show(getString(Res.string.settings_paired_connect_failed))
                                } finally {
                                    busy = null
                                }
                            }
                        }
                    }
                    val offline = tablet && (failedServer == server.origin || isCurrent && status is ConnectionView.Offline)
                    val lastOnline = if (isCurrent && status is ConnectionView.Offline) status.syncedAt ?: server.lastUsedAt else server.lastUsedAt
                    val subtitle = if (offline && lastOnline > 0L) {
                        stringResource(Res.string.tablet_server_last_online, relativeTimeLabel(lastOnline, now))
                    } else if (offline) stringResource(Res.string.session_offline) else displayServerAddress(server.baseUrl)
                    val surfaces = LocalRiffetSurfaces.current
                    GroupRow(
                        title = (if (isCurrent) selfName else null) ?: server.displayName, subtitle = subtitle,
                        leading = { PaneIcon(RiffetIcons.Monitor) },
                        trailing = when {
                            busy == server.origin -> ({ Spinner(size = metrics.smallIconSize) })
                            isCurrent -> ({ Icon(RiffetIcons.Check, null, tint = surfaces.primaryAction, modifier = Modifier.size(metrics.smallIconSize)) })
                            else -> null
                        },
                        enabled = busy == null, onClick = switch,
                    )
                }
        }
        if (tablet) {
            RiffetDropdownMenu(expanded = true, onDismissRequest = { picking = false }, anchor = anchor, panelWidth = AdaptiveSwitcherWidth) {
                SectionLabel(stringResource(Res.string.settings_group_server), strong = true)
                rows()
                if (onAddServer != null) {
                    RiffetMenuSeparator()
                    PaneRow(stringResource(Res.string.tablet_add_server), leading = { PaneIcon(RiffetIcons.Plus) },
                        onClick = { picking = false; onAddServer() })
                }
                usage?.invoke { picking = false }
            }
        } else PickerOverlay(title = stringResource(Res.string.settings_paired_servers), onDismiss = { picking = false }) {
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).navigationBarsPadding().padding(bottom = metrics.controlInset)) {
                Group {
                    rows()
                    if (onAddServer != null) {
                        if ((here != null || others.isNotEmpty()) && !LocalInterfaceStyle.current.components.lists.dividers) RiffetMenuSeparator()
                        GroupRow(
                            title = stringResource(Res.string.settings_pair_new_server),
                            leading = { Icon(RiffetIcons.Plus, null, tint = colors.accent, modifier = Modifier.size(metrics.iconSize)) },
                            titleColor = colors.accent,
                            onClick = { picking = false; onAddServer() },
                        )
                    }
                }
                if (linkedPeers.isNotEmpty()) {
                    Spacer(Modifier.height(metrics.controlInset))
                    PaneSection(stringResource(Res.string.settings_linked_servers)) {
                        linkedPeers.forEach { peer ->
                            val online = riffet.shared.ToolGroups.isServerOnline(peer, linkedStatus)
                            val dotColor = when {
                                !peer.compatible -> colors.danger
                                online -> colors.success
                                else -> colors.fg4
                            }
                            val statusText = when {
                                !peer.compatible -> stringResource(Res.string.settings_link_incompatible)
                                online -> stringResource(Res.string.settings_device_online)
                                else -> stringResource(Res.string.settings_device_offline)
                            }
                            PaneRow(
                                title = peer.alias?.takeIf { it.isNotBlank() } ?: peer.name,
                                leading = { PaneIcon(RiffetIcons.Monitor) },
                                trailing = {
                                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2)) {
                                        StatusDot(dotColor, SidePaneServerDot.dp)
                                        DrawerValue(statusText, phrase = true, color = if (!peer.compatible) colors.danger else null)
                                    }
                                },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun TabletSidebarEntries(teamRunning: Int, onNewSession: () -> Unit, onSearch: () -> Unit, onTeam: () -> Unit) {
    val metrics = LocalInterfaceStyle.current.metrics
    PaneRow(stringResource(Res.string.session_tab_new), leading = { PaneIcon(RiffetIcons.MessageSquarePlus) }, onClick = onNewSession)
    PaneRow(stringResource(Res.string.tablet_search), leading = { PaneIcon(RiffetIcons.Search) }, onClick = onSearch)
    PaneRow(stringResource(Res.string.team_tab), leading = { PaneIcon(RiffetIcons.Users) },
        trailing = if (teamRunning > 0) ({
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2)) {
                Spinner(size = metrics.smallIconSize * 3 / 4)
                DrawerValue(teamRunning.toString())
            }
        }) else null,
        onClick = onTeam,
    )
}

@Composable
internal fun WorkbenchProjectShortcuts(api: RiffetApi?, store: SessionStore, onFavorite: (FolderFavorite) -> Unit, onProject: (String) -> Unit) {
    val host = LocalPickerHost.current
    val favorites = if (api != null) rememberFolderFavorites(api).byRecentUse else emptyList()
    if (favorites.isNotEmpty()) {
        SectionLabel(stringResource(Res.string.drawer_favorites), strong = true)
        FavoriteRows(favorites) { favorite ->
            host?.dismiss?.invoke()
            onFavorite(favorite)
        }
    }
    RecentProjects(store) { project ->
        host?.dismiss?.invoke()
        onProject(project)
    }
}
