package riffet.ui.stats

import riffet.ui.gesture.riffetHorizontalScroll
import kotlinx.coroutines.flow.first
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.ViewTabs
import riffet.ui.page.PageBarProgress
import riffet.ui.page.PageMoreAction
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.pickers.RiffetMenuSeparator
import riffet.ui.pickers.RiffetMenuText
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import riffet.ui.design.surfaces
import riffet.ui.page.pageColor
import riffet.ui.page.pageBackground
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.sizeIn
import riffet.ui.page.PageTopBar
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.AnimatedContent
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import riffet.ui.design.RiffetProgressIndicator as CircularProgressIndicator
import riffet.ui.icons.Icon
import riffet.ui.design.RiffetIconButton
import androidx.compose.material3.Text
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.foundation.selection.selectable
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet_mobile.shared.generated.resources.*
import riffet.cache.createLocalFiles
import riffet.contracts.StatsKeyInfo
import riffet.shared.StatsStreamSession
import riffet.shared.StreamConnection
import riffet.shared.RiffetApi
import riffet.stats.StatsRange
import riffet.stats.dashboardIsEmpty
import riffet.stats.defaultAgentOptions
import riffet.stats.formatLocalStamp
import riffet.stats.parseIsoInstant
import riffet.ui.pager.RiffetTabPager
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.settings.SettingsMessageBanner
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetPageMotion
import riffet.ui.icons.RiffetIcons
import riffet.ui.timeline.platformNowMillis
import riffet.ui.timeline.platformTimeZoneId
import riffet.ui.timeline.platformUtcOffsetMillis
import riffet.shared.statsStream

private enum class StatsTab(val id: String) {
    OVERVIEW("overview"),
    AGENTS("agents"),
    TIME("time"),
    PERFORMANCE("performance"),
}

private val StatsTab.label: String
    @Composable get() = when (this) {
        StatsTab.OVERVIEW -> stringResource(Res.string.stats_tab_overview)
        StatsTab.AGENTS -> stringResource(Res.string.stats_tab_agents)
        StatsTab.TIME -> stringResource(Res.string.stats_tab_time)
        StatsTab.PERFORMANCE -> stringResource(Res.string.stats_tab_performance)
    }

/**
 * Full-screen stats. Opened from the sidebar as [riffet.ui.app.RiffetApp]'s `Overlay.Stats`.
 * The stream is collected only while this page is composed, which is what "visible" means here.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun StatsScreen(
    api: RiffetApi,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val designMetrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val pageMotion = LocalRiffetPageMotion.current
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val scope = rememberCoroutineScope()
    val controller = remember(api) {
        StatsController(
            api = api,
            cache = riffet.stats.StatsDashboardCache(createLocalFiles()),
            scope = scope,
            zoneId = ::platformTimeZoneId,
            now = ::platformNowMillis,
            offset = ::platformUtcOffsetMillis,
        )
    }
    val stream = remember(api) { api.statsStream() }
    LaunchedEffect(controller) { controller.refresh() }
    val active = riffet.ui.theme.LocalPageActive.current
    riffet.ui.theme.InteractiveWorkEffect(stream, enabled = active) { collectStatsStream(stream, controller) }
    var tab by remember { mutableStateOf(StatsTab.OVERVIEW) }
    val state by controller.state.collectAsState()
    var pullRefreshing by remember { mutableStateOf(false) }
    var pullAttempt by remember { mutableStateOf(0) }
    LaunchedEffect(controller, pullAttempt) {
        if (pullAttempt == 0) return@LaunchedEffect
        kotlinx.coroutines.withTimeoutOrNull(300L) {
            controller.state.first { it.refreshing }
        }
        controller.state.first { !it.refreshing }
        pullRefreshing = false
    }
    val dashboard = state.dashboard
    val pageStates = rememberSaveableStateHolder()
    val pagerState = rememberPagerState { StatsTab.entries.size }
    val surface = surfaces
    val edgeRow = pageColor()
    val hasWallpaper = riffet.ui.theme.LocalAppearanceResources.current?.background != null
    val pullClearancePx = with(LocalDensity.current) { 56.dp.toPx() }

    riffet.ui.page.RiffetPageScaffold(modifier = modifier, topBar = {
        PageTopBar(title = stringResource(Res.string.stats_title), onBack = onBack) {
            if (state.refreshing && !pullRefreshing) PageBarProgress()
            PageMoreAction { close ->
                RiffetMenuItem(selected = state.includeEstimated, showCheck = true, onClick = controller::toggleEstimated) {
                    Text(stringResource(Res.string.stats_include_estimated), style = RiffetMenuText, color = colors.fg, modifier = Modifier.weight(1f))
                }
                RiffetMenuSeparator()
                RiffetMenuItem(text = stringResource(Res.string.stats_refresh), onClick = { close(); controller.refresh() }, enabled = !state.refreshing)
            }
        }
        if (state.offline && dashboard != null) {
            val stamp = dataStamp(dashboard.generatedAt)
            val error = state.error
            val message = if (error != null) {
                stringResource(Res.string.stats_offline_stale_error, error, stamp)
            } else {
                stringResource(Res.string.stats_offline_stale, stamp)
            }
            Box(Modifier.fillMaxWidth().padding(horizontal = designMetrics.pageInset, vertical = designMetrics.controlInset * 2 / 3)) {
                SettingsMessageBanner(message, SettingsNoticeKind.INFO)
            }
        } else if (dashboard == null && state.error != null) {
            Box(Modifier.fillMaxWidth().padding(horizontal = designMetrics.pageInset, vertical = designMetrics.controlInset * 2 / 3)) {
                SettingsMessageBanner(state.error ?: stringResource(Res.string.stats_load_failed), SettingsNoticeKind.ERROR)
            }
        }
        ViewTabs(
            labels = StatsTab.entries.map { it.label },
            selected = tab.ordinal,
            onSelect = { tab = StatsTab.entries[it] },
        )
        // The scope the figures cover (mobile.md §2.1 范围条): the period and the agents, each a pill
        // showing its value, so an empty or surprising page says which slice it is.
        val agentOptions = dashboard?.options?.backends?.takeIf { it.isNotEmpty() } ?: defaultAgentOptions()
        val chosenAgents = agentOptions.filter { it.key in state.backends }
        var rangeOpen by remember { mutableStateOf(false) }
        var agentsOpen by remember { mutableStateOf(false) }
        Row(
            Modifier.fillMaxWidth().riffetHorizontalScroll(rememberScrollState())
                .padding(
                    start = designMetrics.pageInset,
                    end = designMetrics.pageInset,
                    top = designMetrics.controlInset / 3,
                    bottom = designMetrics.controlInset * 2 / 3,
                ),
            horizontalArrangement = Arrangement.spacedBy(designMetrics.controlInset / 2),
        ) {
            Box {
                riffet.ui.design.ChipButton(state.range.label, active = false, onClick = { rangeOpen = true })
                riffet.ui.pickers.RiffetDropdownMenu(expanded = rangeOpen, onDismissRequest = { rangeOpen = false }) {
                    StatsRange.entries.forEach { range ->
                        RiffetMenuItem(selected = range == state.range, showCheck = true, onClick = { rangeOpen = false; controller.chooseRange(range) }) {
                            Text(range.label, style = RiffetMenuText, color = colors.fg, modifier = Modifier.weight(1f))
                        }
                    }
                }
            }
            Box {
                val agentsLabel = when (chosenAgents.size) {
                    0 -> stringResource(Res.string.statp_all_agents)
                    1 -> chosenAgents.first().label
                    else -> stringResource(Res.string.statp_agent_count, chosenAgents.size)
                }
                riffet.ui.design.ChipButton(agentsLabel, active = chosenAgents.isNotEmpty(), onClick = { agentsOpen = true })
                riffet.ui.pickers.RiffetDropdownMenu(expanded = agentsOpen, onDismissRequest = { agentsOpen = false }) {
                    agentOptions.forEach { agent ->
                        RiffetMenuItem(
                            selected = agent.key in state.backends,
                            showCheck = true,
                            onClick = { controller.toggleBackend(agent.key) },
                            leading = { Box(Modifier.size(6.dp).clip(CircleShape).background(colors.seriesColor(agent.agent ?: agent.key, null))) },
                        ) {
                            Text(agent.label, style = RiffetMenuText, color = colors.fg, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        }
    }) { chromeInsets ->
        // Loading, empty and loaded are different screens: they cross-fade, and refreshes within one
        // phase leave it alone. The pager's state is hoisted above, so it survives a phase change.
        val phase = when {
            dashboard == null && state.error == null -> StatsPhase.LOADING
            dashboard == null -> StatsPhase.BLANK
            dashboardIsEmpty(dashboard.summary, dashboard.series) -> StatsPhase.EMPTY
            else -> StatsPhase.CONTENT
        }
        AnimatedContent(phase, Modifier.fillMaxSize(), transitionSpec = { pageMotion.revealTransition() }, label = "stats-body") { shown ->
            when (shown) {
                StatsPhase.LOADING -> Box(Modifier.fillMaxSize().padding(chromeInsets)) { StatsSkeleton() }
                StatsPhase.BLANK -> Spacer(Modifier.fillMaxSize())
                StatsPhase.EMPTY -> Box(Modifier.fillMaxSize().padding(chromeInsets)) { StatsEmpty() }
                StatsPhase.CONTENT -> if (dashboard != null) {
                    val pull = rememberPullToRefreshState()
                    Box(Modifier.fillMaxSize()) {
                        PullToRefreshBox(
                            isRefreshing = pullRefreshing,
                            onRefresh = {
                                pullRefreshing = true
                                pullAttempt++
                                controller.refresh()
                            },
                            modifier = Modifier.fillMaxSize(),
                            state = pull,
                            contentAlignment = Alignment.TopCenter,
                            indicator = {
                                PullToRefreshDefaults.Indicator(
                                    state = pull,
                                    isRefreshing = pullRefreshing,
                                    containerColor = surface.floating,
                                    color = colors.fg3,
                                    modifier = Modifier.align(Alignment.TopCenter).padding(chromeInsets),
                                )
                            },
                        ) {
                            RiffetTabPager(
                                selected = tab.ordinal,
                                onSelect = { page -> StatsTab.entries.getOrNull(page)?.let { tab = it } },
                                pageCount = StatsTab.entries.size,
                                pagerState = pagerState,
                                modifier = Modifier.fillMaxSize().graphicsLayer {
                                    // Give the pull-to-refresh indicator clear breathing space above the top card.
                                    translationY = pull.distanceFraction.coerceIn(0f, 1.25f) * pullClearancePx
                                },
                            ) { page ->
                                pageStates.SaveableStateProvider(page) {
                                    when (StatsTab.entries[page]) {
                                        StatsTab.OVERVIEW -> OverviewPage(dashboard)
                                        StatsTab.AGENTS -> AgentsPage(dashboard)
                                        StatsTab.TIME -> TimePage(controller, dashboard)
                                        StatsTab.PERFORMANCE -> PerformancePage(controller, dashboard)
                                    }
                                }
                            }
                        }
                        if (!hasWallpaper && edgeRow.alpha >= 1f) {
                            Box(
                                Modifier
                                    .align(Alignment.TopCenter)
                                    .padding(chromeInsets)
                                    .fillMaxWidth()
                                    .height(10.dp)
                                    .background(
                                        Brush.verticalGradient(
                                            0f to edgeRow,
                                            0.5f to edgeRow.copy(alpha = 0.65f),
                                            1f to edgeRow.copy(alpha = 0f),
                                        ),
                                    ),
                            )
                        }
                    }
                }
            }
        }
    }
}

private enum class StatsPhase { LOADING, BLANK, EMPTY, CONTENT }

private fun dataStamp(generatedAt: String): String {
    val epoch = parseIsoInstant(generatedAt) ?: return generatedAt
    return formatLocalStamp(epoch, platformUtcOffsetMillis(epoch))
}

private suspend fun collectStatsStream(stream: StatsStreamSession, controller: StatsController) {
    kotlinx.coroutines.coroutineScope {
        launch {
            var dropped = false
            stream.connection.collect { state ->
                when (state) {
                    is StreamConnection.Reconnecting -> dropped = true
                    StreamConnection.Live -> if (dropped) {
                        dropped = false
                        controller.noteChanged()
                    }
                    StreamConnection.Connecting -> Unit
                }
            }
        }
        launch {
            stream.messages.collect { controller.noteChanged() }
        }
    }
}
