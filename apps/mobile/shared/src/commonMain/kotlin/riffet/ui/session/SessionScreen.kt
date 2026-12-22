package riffet.ui.session

import riffet.ui.design.JumpToLatest
import riffet.ui.page.RiffetPageScaffold
import riffet.ui.page.dropsWithScrollAway
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.WindowInsets

import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.page.LocalAdaptiveWorkbenchLayout
import riffet.ui.page.LocalTightTabletopDock
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import riffet.ui.page.PageBarAction
import riffet_mobile.shared.generated.resources.slash_btw
import riffet_mobile.shared.generated.resources.slash_fast
import riffet_mobile.shared.generated.resources.slash_question
import riffet.ui.composer.fastSelection
import riffet_mobile.shared.generated.resources.session_details
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.semantics.Role

import androidx.compose.material3.Text
import androidx.compose.ui.draw.clip
import riffet.contracts.Project
import riffet.ui.composer.ComposerSettings
import riffet.ui.pickers.extensionsPick
import riffet.ui.pickers.rememberExtensionsListed
import riffet.ui.pickers.rememberToolDevices
import riffet.ui.pickers.rememberPluginToolGroups
import riffet.ui.pickers.toolsOffered
import riffet.ui.pickers.toolsSummary
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import kotlinx.coroutines.delay
import androidx.compose.runtime.Composable
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import riffet.ui.timeline.FindLanding
import riffet.ui.timeline.TimelineEntry
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import riffet.ui.theme.collectAsStateWhileStarted
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp

import riffet.contracts.NativeBackendId
import riffet.contracts.NativeContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import riffet.contracts.NativeActivityKind
import riffet.contracts.RunStatus
import riffet.contracts.Session
import riffet.shared.SessionUpdate
import riffet.contracts.SessionState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import riffet.core.isTurnRunning
import riffet.ui.state.conversationStatus
import riffet.ui.state.supportsNativeTerminal
import riffet.shared.RiffetApi
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.page.LocalTabletPanes
import riffet.ui.design.AdaptiveReadingWidth
import riffet.ui.pickers.PickerAnchor
import riffet.ui.pickers.pickerAnchor
import riffet.shared.gitBranch
import androidx.compose.runtime.produceState
import riffet.ui.composer.Composer
import riffet.ui.composer.Reveal
import riffet.ui.feedback.FeedbackVisible
import riffet.ui.feedback.rememberFeedback
import riffet.i18n.L10n
import riffet.ui.agents.settingsLabel
import riffet.ui.pickers.sessionProviderGroups
import riffet.ui.icons.RiffetIcons
import riffet.ui.interaction.InteractionCard
import riffet.ui.focus.blurOnTap
import riffet.ui.design.EmptyState
import riffet.ui.design.RiffetButton
import riffet.ui.design.SkeletonBlock
import riffet.ui.state.SessionStore
import riffet.ui.state.SessionMarks
import riffet.ui.state.RiffetConnectionState
import androidx.compose.foundation.lazy.rememberLazyListState
import riffet.ui.timeline.FileAccess
import riffet.ui.timeline.TimelineFocusTarget
import riffet.ui.timeline.LocalFileAccess
import riffet.ui.timeline.resolveFileMention
import riffet.ui.timeline.conversationFiles
import riffet.ui.timeline.LocalMarkActions
import riffet.ui.timeline.MarkActions
import riffet.ui.timeline.LocalQuote
import riffet.ui.timeline.LocalRestoreNativeRun
import riffet.ui.timeline.LocalSessionReferenceStore
import riffet.ui.timeline.LocalSessionReferenceOpen
import riffet.ui.timeline.LocalRunRecoveryStore
import riffet.ui.composer.ComposerQuote
import riffet.ui.state.active
import riffet.ui.state.plainSummary
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import riffet.ui.haptics.rememberAppHaptics
import riffet.ui.interaction.LocalTerminalOpen
import riffet.ui.timeline.LocalSubagentOpen
import riffet.ui.timeline.ProcessFolds
import riffet.shared.DownloadCenter
import riffet.shared.downloadsSupported
import androidx.compose.runtime.CompositionLocalProvider

import riffet.ui.timeline.PENDING_INTERACTION_KEY
import riffet.ui.timeline.TimelineGrouping
import riffet.ui.timeline.TimelineLayout
import riffet.ui.timeline.TimelineRhythm

import riffet.ui.timeline.layoutTimeline
import riffet.ui.timeline.platformNowMillis
import riffet.ui.timeline.TimelineFollow
import riffet.ui.timeline.animateScrollToItemNear
import riffet.ui.timeline.TimelinePresenter
import riffet.ui.design.rememberScrollSnapshot
import riffet.ui.state.traced
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.visualWorkActive
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.LocalRiffetPageMotion
import org.jetbrains.compose.resources.stringResource
import org.jetbrains.compose.resources.rememberResourceEnvironment
import riffet_mobile.shared.generated.resources.session_resume_failed
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.pickers_approval_title
import riffet_mobile.shared.generated.resources.session_changes
import riffet_mobile.shared.generated.resources.session_context
import riffet_mobile.shared.generated.resources.session_connection_failed
import riffet_mobile.shared.generated.resources.session_info_actions
import riffet_mobile.shared.generated.resources.session_mark_failed
import riffet_mobile.shared.generated.resources.session_mode
import riffet_mobile.shared.generated.resources.session_no_messages
import riffet_mobile.shared.generated.resources.session_terminal
import riffet_mobile.shared.generated.resources.app_back
import riffet_mobile.shared.generated.resources.assistant_title
import riffet_mobile.shared.generated.resources.session_open_sidebar
import riffet_mobile.shared.generated.resources.session_permission
import riffet_mobile.shared.generated.resources.session_rename_session
import riffet_mobile.shared.generated.resources.session_retry
import riffet_mobile.shared.generated.resources.session_select_model
import riffet_mobile.shared.generated.resources.session_turn_image
import riffet_mobile.shared.generated.resources.session_turn_plan
import riffet_mobile.shared.generated.resources.session_turn_thought
import riffet_mobile.shared.generated.resources.session_turn_tool
import riffet_mobile.shared.generated.resources.session_turn_user
import riffet_mobile.shared.generated.resources.sq_help_title
import riffet_mobile.shared.generated.resources.sq_mcp_title
import riffet_mobile.shared.generated.resources.sq_skills_title
import riffet_mobile.shared.generated.resources.sq_usage_title

/**
 * The session view's shell: a top bar, the "agent is blocked on you" strip, and the transcript.
 *
 * The transcript itself is the other agent's entry point,
 * `riffet.ui.timeline.Timeline(layout, …)`, which owns the `LazyColumn`. This screen
 * deliberately does not wrap it in a second `LazyColumn`: nesting two vertical scroll containers is
 * a measure-time error, so `Timeline` is given a bounded `Box` that gets `fillMaxSize()`.
 *
 * Everything here reads [SessionStore]; the host owns which session is open.
 */
@Composable
fun SessionScreen(
    store: SessionStore,
    session: Session,
    /** Back to the session list: the header's leading button. */
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    project: Project? = null,
    /** Remembers the linked servers picked here for the conversation's project; null where nothing is kept. */
    preferences: riffet.shared.AppPreferences? = null,
    /**
     * Null when the host has no working connection to hand over. Every control that needs to write
     * to the server then renders **dimmed with the reason showing**, never as a button that looks
     * live and does nothing.
     */
    api: RiffetApi? = null,
    /**
     * The session's catalog and its four writes. Created and held by the workbench, because the
     * details pane beside this screen reads the same catalog and must agree with it about what is
     * in flight; see [SessionDetailController].
     */
    controller: SessionDetailController? = null,
    /** Context-window occupancy from the stream; null means the backend does not report it. */
    context: NativeContext? = null,
    /** Opens the details pane the workbench draws on the right. */
    onOpenDetails: () -> Unit = {},
    onOpenSession: ((Session) -> Unit)? = null,
    /** Opens a file the transcript names in the project's file panel, at a line when given. */
    onOpenFile: ((path: String, line: Int?) -> Unit)? = null,
    /** Opens an explicit visualization with its interactive HTML preview enabled. */
    onOpenVisualization: ((path: String) -> Unit)? = null,
    /** Opens a subagent's own transcript over this session (the web's sub-session page). */
    onOpenSubagent: ((SubagentTarget) -> Unit)? = null,
    /** Opens the session's terminal; used by interaction cards that must be answered there. */
    onOpenTerminal: ((terminalId: String) -> Unit)? = null,
    /** Opens the project's Git changes panel (e.g. from `/diff`). */
    onOpenGit: (() -> Unit)? = null,
    /** Opens settings on the server that owns the conversation. */
    onOpenAgentSettings: ((launchOnly: Boolean) -> Unit)? = null,
    /** A message to scroll to once, e.g. the search hit this screen was opened for. */
    focus: TimelineFocusTarget? = null,
    /** The store owns this projection even when Android recreates the Activity. */
    presenter: TimelinePresenter,
    onReading: (String) -> (() -> Unit),
    writeScope: CoroutineScope? = null,
    /** Saved replies (收藏); null on a host that has none. */
    marks: SessionMarks? = null,
    /**
     * The assistant tab's conversation (docs/ASSISTANT.md §3.1): the title is fixed, and the bar leads
     * with the menu (the page is a tab, not a visit) instead of a way back.
     */
    onOpenMenu: (() -> Unit)? = null,
    /** The assistant's capability packs, as chips above its composer. */
    assistantPacks: List<riffet.contracts.AssistantPack> = emptyList(),
    /** The team member this conversation belongs to (docs/TEAM.md): its avatar and name stand in the bar's title. */
    member: riffet.contracts.AgentMember? = null,
    /** A tab's own bar in place of the session's (the 团队 tab's, mobile.md §9.12), with its colour. */
    header: SessionHeader? = null,
) {
    val designMetrics = LocalInterfaceStyle.current.metrics
    val panes = LocalTabletPanes.current
    val tablet = panes != null
    val adaptive = LocalAdaptiveWorkbenchLayout.current
    val smallWindow = adaptive?.small == true
    val tabletop = adaptive?.tabletop != null
    val readingWidth = if (tablet) AdaptiveReadingWidth else designMetrics.contentMaxWidth
    val modelAnchor = remember { PickerAnchor() }.takeIf { tablet && adaptive?.fold == null }
    val projectLine = if (tablet && project != null) {
        val serverId = store.list.value.objectServers[project.id].orEmpty()
        val branch by androidx.compose.runtime.key(api, project.id, serverId, project.worktree?.branch) {
            produceState(project.worktree?.branch) {
                if (value == null && api != null) {
                    value = try {
                        api.forServer(serverId).gitBranch(project.id).branch
                    } catch (cancel: CancellationException) {
                        throw cancel
                    } catch (_: Exception) {
                        null
                    }
                }
            }
        }
        listOfNotNull(project.name, branch?.removePrefix("refs/heads/")?.takeIf { it.isNotBlank() }).joinToString(" · ")
    } else null
    val pageMotion = LocalRiffetPageMotion.current
    val selected by store.selected.collectAsState()
    // A plain local, not `by`: a delegated property cannot be smart-cast, and the failure branch
    // below needs `connection.reason` after checking the type.
    val connection = store.connection.collectAsState().value
    val connectionView = store.connectionView.collectAsState().value
    // OpenSessionState omits rolling output speed. Only WorkingFooter needs that feed.
    val openSession = store.openSession.collectAsState()
    val status by remember(openSession, session.id) {
        derivedStateOf { openSession.value.takeIf { it.sessionId == session.id }?.status }
    }
    val cachedAt by store.cachedAt.collectAsState()
    val runs by store.runs.collectAsState()
    val sendState by store.sendState.collectAsState()
    val interaction by store.interaction.collectAsState()
    val loadingHistory by store.loadingHistory.collectAsState()
    val loadingNewerHistory by store.loadingNewerHistory.collectAsState()
    val historyError by store.historyError.collectAsState()
    val newerHistoryError by store.newerHistoryError.collectAsState()
    val history by store.history.collectAsState()
    val hasNewerHistory by store.hasNewerHistory.collectAsState()
    val outline by store.outline.collectAsState()
    val colors = LocalRiffetColors.current

    // A live `session` frame updates the session in place; fall back to the host's copy until then.
    val current = selected?.takeIf { it.id == session.id } ?: session
    // Isolated in a leaf scope so tab visibility flips never recompose the entire SessionScreen.
    SessionReadingEffect(store, current.id, current.lastActivityAt, onReading)
    // What the reader last picked: a model or parameter change shows at once, before the server answers.
    val detail = controller?.state?.collectAsState()?.value
    val intended = detail?.intended(current) ?: current
    // A quick chat has no permissions, context meter or terminal; its modes are 对话 and the presets.
    val quickChat = current.agent == "chat"
    val serverState by remember(store, current.id) {
        store.list.map { list ->
            Triple(list.objectServers[current.id], list.servers, list.linkedStatus)
        }.distinctUntilChanged()
    }.collectAsState(initial = Triple(store.list.value.objectServers[current.id], store.list.value.servers, store.list.value.linkedStatus))
    val (ownerId, allServers, linkedStatus) = serverState
    val remoteSession = ownerId != null
    val roster = riffet.ui.agents.rememberAgentRoster(ownerId.orEmpty())

    var profileRestartTarget by remember(current.id) { mutableStateOf<riffet.contracts.SessionNativeRuntime?>(null) }
    var restartingProfile by remember(current.id) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    // Todos, goal, the visible rows, their grouping and the per-row speeds are computed together off
    // the main thread (`TimelinePresenter`, as on iOS and macOS); composition only lays them out.
    val presentationFeed = presenter.content.collectAsStateWhileStarted()
    // Rows arriving during the slide stay deferred until it ends. The presenter can still prepare
    // them off the main thread while the page animation has the UI frame budget.
    val entered = riffet.ui.page.LocalPageContentReady.current
    val haptics = rememberAppHaptics()
    var quote by remember(current.id) { mutableStateOf<ComposerQuote?>(null) }
    var restoreRun by remember(current.id) { mutableStateOf<riffet.contracts.Run?>(null) }
    val quoteMessage: (String) -> Unit = remember(haptics) {
        { text ->
            haptics.performHapticFeedback(HapticFeedbackType.ContextClick)
            quote = ComposerQuote(plainSummary(text, QUOTE_LIMIT), platformNowMillis())
        }
    }
    // The turn ending, failing or stopping to ask, felt while the reader watches it: the
    // notification for the same change is skipped for the session on screen.
    var lastState by remember(current.id) { mutableStateOf(current.state) }
    LaunchedEffect(current.state) {
        val before = lastState
        lastState = current.state
        when (current.state) {
            before -> Unit
            SessionState.IDLE -> if (before.active) haptics.performHapticFeedback(HapticFeedbackType.Confirm)
            SessionState.FAILED -> haptics.performHapticFeedback(HapticFeedbackType.Reject)
            SessionState.WAITING -> haptics.performHapticFeedback(HapticFeedbackType.GestureThresholdActivate)
            else -> Unit
        }
    }
    var sheet by remember { mutableStateOf<SessionSheet?>(null) }
    var toolsFromSettings by remember { mutableStateOf(true) }
    var contextOpen by remember { mutableStateOf(false) }
    var slashQuery by remember { mutableStateOf<SlashQueryKind?>(null) }

    // The controller is the workbench's (it also feeds the details pane beside this screen), so the
    // catalog is fetched once per session rather than once per surface that shows it.
    val writeBlocked = detailWriteBlocked(api, detail, current)
    // A metadata write in flight disables the setting rows and spins where their chevron goes.
    val writeBusy = detail?.actionBusy == true
    val running = remember(runs) { runs.lastOrNull { it.isTurnRunning() } }

    // The turn navigator and the transcript share one scroll state and one projection: the
    // presenter's grouping is laid out here and handed to `Timeline`.
    val listState = rememberLazyListState()
    // Hoisted from the transcript: 回到最新 reads it, and sending a message resumes it.
    val follow = remember(current.id) { TimelineFollow() }
    // 会话内查找: the bar replaces the top bar; the transcript only needs where it is landing, so typing
    // and counting do not recompose this screen.
    val findOpen by remember(store) { store.find.state.map { it.open }.distinctUntilChanged() }.collectAsState(false)
    val findLanding by remember(store) {
        store.find.state.map { s -> s.target?.takeIf { s.open }?.let { FindLanding(it.key, s.needle, it.nth, it.request) } }.distinctUntilChanged()
    }.collectAsState(null)
    var latestJump by remember(current.id) { mutableStateOf(0) }
    var activeFocus by remember(current.id) { mutableStateOf(focus) }
    var turnJumpToken by remember(current.id) { mutableStateOf(0L) }
    LaunchedEffect(focus) { activeFocus = focus }
    // The previous frame's presentation, layout and ticks are kept so covered stack frames keep
    // their rendered transcript and scroll position during swipe-back, and streamed chunks reuse layout.
    val previous = remember(current.id) { PreviousTimeline() }
    val presentation = rememberScrollSnapshot(
        listState = listState,
        scopeKey = listOf(presenter, current.id, activeFocus, findLanding?.request, latestJump, sendState.interrupting),
        latest = { previous.retain(presentationFeed.value?.takeIf { it.sessionId == current.id }, cached = cachedAt != null) },
        publishWhileScrolling = { shown, next ->
            shown?.loaded != next?.loaded || shown?.criticalRefreshRevision != next?.criticalRefreshRevision ||
                shown?.requestedRefreshRevision != next?.requestedRefreshRevision ||
                (shown?.grouping?.items.isNullOrEmpty() && !next?.grouping?.items.isNullOrEmpty())
        },
    ).value
    val loaded = presentation?.loaded == true
    val visible = presentation?.grouping?.items.orEmpty()
    // The last non-empty rows, for a transcript that is fading out after they went away.
    val lastRows = remember(current.id) { LastRows() }
    // Fold state outlives the lazy items it controls, so it lives here, one holder per session.
    val folds = remember(current.id) { ProcessFolds() }
    // The gaps are baked into the entries, so a new 会话间距 lays the transcript out again.
    val spacing = TimelineRhythm.scale
    val hasOlderHistory = history?.hasMore == true
    val grouping = presentation?.grouping.takeIf { entered }
    val layout = remember(grouping, entered, folds, folds.version, spacing, hasOlderHistory) {
        if (!entered) previous.layout ?: TimelineLayout(emptyList(), IntArray(0))
        else {
            val rows = grouping?.rows.orEmpty()
            traced("riffet.timeline.layout") {
                layoutTimeline(rows, previous.layout, folds::isOpen, hasOlderHistory = hasOlderHistory)
            }.also { previous.layout = it }
        }
    }
    val viewportKey = Triple(adaptive?.windowWidth, adaptive?.windowHeight, adaptive?.fold?.vertical)
    val priorViewport = remember(current.id) { arrayOf(viewportKey) }
    // The `pos` of the row at the reader's place, where find begins; read only when find asks.
    val layoutNow by rememberUpdatedState(layout)
    val readingPos: () -> String? = remember(listState) {
        {
            when (val entry = layoutNow.entries.getOrNull(listState.firstVisibleItemIndex)) {
                is TimelineEntry.Row -> when (val row = entry.row) {
                    is riffet.ui.timeline.TimelineRow.Single -> row.item.key
                    is riffet.ui.timeline.TimelineRow.Trigger -> row.notices.firstOrNull()?.key
                    is riffet.ui.timeline.TimelineRow.Process -> row.items.firstOrNull()?.key
                }
                is TimelineEntry.ProcessHeader -> entry.row.items.firstOrNull()?.key
                is TimelineEntry.ProcessChild -> entry.item.key
                is TimelineEntry.ToolRun -> entry.items.firstOrNull()?.key
                else -> null
            }
        }
    }
    // Ticks name grouped rows; the list scrolls by entry, so each tick is moved to its row's first
    // entry in the flattened layout.
    val turnLabels = TurnLabels(
        user = stringResource(Res.string.session_turn_user),
        thought = stringResource(Res.string.session_turn_thought),
        tool = stringResource(Res.string.session_turn_tool),
        plan = stringResource(Res.string.session_turn_plan),
        image = stringResource(Res.string.session_turn_image),
    )
    val queuedRunIds by remember(openSession, current.id) {
        derivedStateOf {
            openSession.value.takeIf { it.sessionId == current.id }?.queued?.mapTo(HashSet()) { it.id }.orEmpty()
        }
    }
    val sessionOutline = outline?.takeIf { it.sessionId == null || it.sessionId == current.id }
    val ticks = remember(grouping, entered, layout, turnLabels, sessionOutline, queuedRunIds, hasOlderHistory) {
        if (!entered) previous.ticks else {
            val rows = grouping?.rows.orEmpty()
            val active = grouping?.activeTurns.orEmpty()
            val outlined = sessionOutline?.takeIf { it.turns.isNotEmpty() }?.let {
                buildOutlineTurnTicks(it, rows, layout.rowStart, active, turnLabels, queuedRunIds, hasOlderHistory)
            }?.takeIf { list -> list.isNotEmpty() && (rows.isEmpty() || list.any { it.index >= 0 }) }
            val next = outlined ?: buildTurnTicks(rows, active, turnLabels).map { tick ->
                tick.copy(index = layout.rowStart.getOrElse(tick.index) { tick.index })
            }
            (previous.ticks.takeIf { it == next } ?: next).also { previous.ticks = it }
        }
    }
    // `derivedStateOf`, not `remember`: the value is a function of the scroll position, so it must
    // re-evaluate as the reader scrolls. `remember(ticks, listState)` would compute it once and the
    // navigator would never move (the underlying `listState` object never changes identity).
    // The web's `TurnRail` rules: at the live tail the last turn is current, otherwise the turn
    // whose row crosses a reading line just under the top. Unloaded outline turns carry `index = -1`.
    val readingLine = with(LocalDensity.current) { 96.dp.toPx() }
    val activeTurnIndex by remember(ticks, listState, readingLine, hasNewerHistory) {
        derivedStateOf {
            if (ticks.isEmpty()) return@derivedStateOf 0
            if (!hasNewerHistory && !listState.canScrollForward) return@derivedStateOf ticks.lastIndex
            val info = listState.layoutInfo
            val line = minOf(readingLine, (info.viewportEndOffset - info.viewportStartOffset) * 0.2f)
            val anchor = info.visibleItemsInfo.lastOrNull { it.offset <= line }?.index ?: listState.firstVisibleItemIndex
            val hit = ticks.indexOfLast { it.index in 0..anchor }
            if (hit >= 0) hit else ticks.indexOfFirst { it.index >= 0 }.coerceAtLeast(0)
        }
    }
    // Compaction has its own progress row; only fall back to the footer indicator when no running
    // compaction activity row is currently rendered in the transcript (matches web's `showsRunningCompaction`).
    val foreground by remember(openSession, current.id) {
        derivedStateOf {
            val snapshot = openSession.value
            snapshot.control?.activeTurn?.takeIf { snapshot.sessionId == current.id && snapshot.connection is RiffetConnectionState.Live }
        }
    }
    val stopping = sendState.interrupting || foreground?.phase == "stopping"
    val resumingTurn = running?.native?.standing?.status == RunStatus.RESUMING || running?.native?.stage == "resuming"
    val sendingTurn = !resumingTurn && (running?.native?.standing?.status == RunStatus.SENDING || running?.native?.stage == "sending")
    val serverCompacting = status?.activity?.compacting == true || presentation?.dock?.compacting == true
    val timelineCompacting = remember(layout) { showsRunningCompaction(layout.entries) }
    val timelineRunningProcess = remember(layout) { showsRunningProcess(layout.entries) }
    val compactingTurn = status?.activity?.compacting == true && !stopping && !timelineCompacting
    val workingVisible = stopping || resumingTurn || sendingTurn || compactingTurn ||
        (presentation?.showsWorking == true && !(serverCompacting && timelineCompacting) && !presentation.dock.compacting && interaction == null && foreground?.phase != "attention")
    val progressLabel = L10n.turnProgressTitle(foreground?.progress?.kind, current.agent?.let { roster.settingsLabel(it) })
    // Delegated work that outlives the turn; the presenter keeps it zero while the main agent works.
    val delegatedAgents = presentation?.delegatedAgents ?: 0
    val delegatedWorkflows = presentation?.delegatedWorkflows ?: 0

    val catalog = detail?.catalog.orEmpty()
    val providerGroups = remember(detail?.catalog, detail?.profiles, detail?.continuations, current.backendProfileId) {
        sessionProviderGroups(current.backendProfileId, catalog, detail?.profiles.orEmpty(), detail?.continuations.orEmpty())
    }
    val capabilities = detail?.capabilities
    // Tools the agent may use: phones, plugins and linked servers belong to local conversations only
    // (`docs/SERVER-LINKS.md §3`, preventing remote chaining); a called conversation cannot call further.
    val toolsSupported = !quickChat && current.archivedAt == null && capabilities?.supportsRiffetTools == true
    val localToolsSupported = toolsSupported && !remoteSession
    val callsOffered = toolsSupported && current.origin?.kind != "call"
    val allowServers = localToolsSupported
    val toolDevices = rememberToolDevices(api, enabled = localToolsSupported)
    val toolGroups = riffet.shared.ToolGroups.picks(intended.toolGroups)
    val pluginTools = rememberPluginToolGroups(api, enabled = localToolsSupported, value = toolGroups)
    val activeDevices = if (localToolsSupported) toolDevices else null
    val activePlugins = if (localToolsSupported) pluginTools else null
    val activeServers = if (allowServers) allServers else emptyList()
    val extensionsOff = riffet.shared.ExtensionsOff.clean(intended.extensionsOff)
    val extensions = extensionsPick(
        api, allowed = !quickChat && current.archivedAt == null, capabilities = capabilities, agent = current.agent,
        profileId = current.backendProfileId, projectId = current.projectId, off = extensionsOff,
        onChange = { controller?.setExtensionsOff(it) },
    )
    val extensionsListed = rememberExtensionsListed(extensions)
    val toolsShown = (toolsSupported && toolsOffered(
        devices = activeDevices,
        value = toolGroups,
        plugins = activePlugins,
        servers = activeServers,
        linkedStatus = linkedStatus,
        agents = callsOffered,
        allowServers = allowServers,
    )) || (extensions != null && extensionsListed != false)
    val currentModelLabel = detailModelLabel(detail, intended)
    val currentApprovalLabel = detailApprovalLabel(detail, intended, stringResource(Res.string.pickers_approval_title))

    // The instance stays put while the timeline streams (`LocalFileAccess` is static); a tap reads the latest rows.
    val latestRows = rememberUpdatedState(visible)
    val latestRoot = rememberUpdatedState(project?.cwd)
    // Downloads land on the downloads page (`DownloadCenter`): they outlive this screen, and the app
    // shows a short notice when one starts or ends.
    val fileAccess = remember(api, current.projectId, onOpenFile, onOpenVisualization) {
        api?.let {
            FileAccess(
                projectId = current.projectId,
                open = { path, line -> onOpenFile?.invoke(path, line) },
                openVisualization = { path ->
                    if (onOpenVisualization != null) onOpenVisualization(path) else onOpenFile?.invoke(path, null)
                },
                canDownload = downloadsSupported,
                download = { path -> DownloadCenter.shared.start(api, current.projectId, path) },
                downloadAttachment = { id, name -> DownloadCenter.shared.startAttachment(api, id, name) },
                resolve = { path -> resolveFileMention(path, conversationFiles(latestRows.value, latestRoot.value)) },
            )
        }
    }

    // `LocalSubagentOpen` is what makes the transcript's Task rows open the child's page: outside a
    // session (or inside a child page) it stays null and those rows unfold as they always did.
    val openSubagentPage: ((String, String) -> Unit)? = onOpenSubagent?.let { open ->
        { toolCallId, name -> open(SubagentTarget(toolCallId = toolCallId, name = name)) }
    }
    // The open transcript's marks stay current while it is on screen; its rows read them through
    // `LocalMarkActions`, so one instance serves the bubble menus and the bookmarks beside them.
    DisposableEffect(marks, current.id) {
        marks?.watch(current.id)
        onDispose { marks?.unwatch(current.id) }
    }
    val snackbar = LocalRiffetSnackbar.current
    val control by store.control.collectAsState()
    val blockage = control?.blockage?.takeIf { current.archivedAt == null && selected?.id == current.id }
    val blockagePending by store.blockageActionPending.collectAsState()
    var runtimeActionInFlight by remember(current.id) { mutableStateOf(false) }
    val runtimePending = detail?.runtimeActionPending == true
    val detailError = detail?.error
    LaunchedEffect(runtimePending, detailError) {
        if (runtimePending) {
            runtimeActionInFlight = true
        } else if (runtimeActionInFlight) {
            runtimeActionInFlight = false
            if (!detailError.isNullOrBlank()) {
                snackbar?.show(detailError)
                controller?.clearError()
            }
        }
    }
    if (profileRestartTarget != null) {
        ProfileRestartConfirmDialog(
            sessionTitle = current.shownTitle,
            onDismiss = { profileRestartTarget = null },
            onConfirm = {
                val binding = profileRestartTarget
                profileRestartTarget = null
                if (api != null && binding != null && !restartingProfile) {
                    restartingProfile = true
                    scope.launch {
                        try { store.restartSelected(current.id, binding.fingerprint, binding.address) }
                        catch (cancelled: CancellationException) { throw cancelled }
                        catch (failure: Throwable) { snackbar?.show(failure.message.orEmpty()) }
                        finally { restartingProfile = false }
                    }
                }
            },
        )
    }
    rememberResourceEnvironment()
    val conversation = conversationStatus(
        session = current,
        status = status,
        connection = connection,
        runs = runs,
        interaction = interaction,
        reopening = false,
        supportsTerminal = supportsNativeTerminal(detail?.capabilities, current.backendId ?: NativeBackendId.CURSOR),
        requiresLiveTerminal = detail?.capabilities?.requiresLiveTerminal == true,
    )
    val resumeFailed = stringResource(Res.string.session_resume_failed)
    var openingTerminal by remember(current.id) { mutableStateOf(false) }
    val canStartTerminal = api != null && current.archivedAt == null && current.terminalHold == null &&
        supportsNativeTerminal(detail?.capabilities, current.backendId ?: NativeBackendId.CURSOR)
    val openSessionTerminal: (() -> Unit)? = if (!quickChat && onOpenTerminal != null && (current.terminalId != null || canStartTerminal)) {
        {
            val existing = current.terminalId
            if (existing != null) onOpenTerminal(existing)
            else if (api != null && !openingTerminal) {
                openingTerminal = true
                scope.launch {
                    try {
                        val result = store.resumeSelected(current.id)
                        val id = result.session?.takeIf { it.id == current.id }?.terminalId
                            ?: result.terminal?.takeIf { it.sessionId == current.id }?.id
                        if (id != null && store.selected.value?.id == current.id) onOpenTerminal(id)
                        else if (id == null) snackbar?.show(resumeFailed)
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (failure: Throwable) {
                        snackbar?.show(failure.message?.takeIf { it.isNotBlank() } ?: resumeFailed)
                    } finally {
                        openingTerminal = false
                    }
                }
            }
        }
    } else {
        null
    }
    // Workbench-local `/` entries. The Composer merges them with the provider catalog through the
    // same ownership rules as the web (slashRouting.ts); the /help sheet reads this same list.
    val modelCmdDesc = stringResource(Res.string.session_select_model)
    val planCmdDesc = stringResource(Res.string.session_mode)
    val contextCmdDesc = stringResource(Res.string.session_context)
    val diffCmdDesc = stringResource(Res.string.session_changes)
    val terminalCmdDesc = stringResource(Res.string.session_terminal)
    val detailsCmdDesc = stringResource(Res.string.session_details)
    val renameCmdDesc = stringResource(Res.string.session_rename_session)
    val permissionsCmdDesc = stringResource(Res.string.session_permission)
    val usageCmdDesc = stringResource(Res.string.sq_usage_title)
    val mcpCmdDesc = stringResource(Res.string.sq_mcp_title)
    val skillsCmdDesc = stringResource(Res.string.sq_skills_title)
    val helpCmdDesc = stringResource(Res.string.sq_help_title)
    val permissionSupported = !quickChat &&
        capabilities?.supportsPermissionSelection == true && capabilities.permissions.isNotEmpty()
    val usageSupported = capabilities?.supportsUsage == true
    val mcpSupported = current.projectId != null && capabilities?.supportsMcpQuery == true
    val fastDescription = stringResource(Res.string.slash_fast)
    val btwDescription = stringResource(Res.string.slash_btw)
    val questionHint = stringResource(Res.string.slash_question)
    val canDiscuss = onOpenSession != null && capabilities?.supportsDiscussion == true &&
        current.origin?.kind != "discussion" && project?.system != "assistant"
    val canChangeFast = controller != null && capabilities?.supportsModelSelection == true &&
        remember(catalog, intended.model) { fastSelection(catalog, intended.model, "") != null }
    val workbenchSlashItems = remember(
        fastDescription, btwDescription, questionHint, canDiscuss, canChangeFast,
        quickChat, context != null, onOpenGit != null, openSessionTerminal != null, controller != null,
        permissionSupported, usageSupported, mcpSupported,
        modelCmdDesc, planCmdDesc, contextCmdDesc, diffCmdDesc, terminalCmdDesc, detailsCmdDesc, renameCmdDesc,
        permissionsCmdDesc, usageCmdDesc, mcpCmdDesc, skillsCmdDesc, helpCmdDesc,
    ) {
        buildList {
            if (canChangeFast) add(riffet.contracts.NativeSlashItem("fast", fastDescription, hint = "[on|off]"))
            if (canDiscuss) add(riffet.contracts.NativeSlashItem("btw", btwDescription, hint = questionHint))
            if (controller != null) add(riffet.contracts.NativeSlashItem("model", modelCmdDesc))
            if (!quickChat && controller != null) add(riffet.contracts.NativeSlashItem("plan", planCmdDesc))
            if (permissionSupported) add(riffet.contracts.NativeSlashItem("permissions", permissionsCmdDesc))
            if (context != null && !quickChat) add(riffet.contracts.NativeSlashItem("context", contextCmdDesc))
            if (usageSupported) add(riffet.contracts.NativeSlashItem("usage", usageCmdDesc))
            if (mcpSupported) add(riffet.contracts.NativeSlashItem("mcp", mcpCmdDesc))
            add(riffet.contracts.NativeSlashItem("skills", skillsCmdDesc))
            add(riffet.contracts.NativeSlashItem("help", helpCmdDesc))
            if (onOpenGit != null && !quickChat) add(riffet.contracts.NativeSlashItem("diff", diffCmdDesc))
            if (openSessionTerminal != null) add(riffet.contracts.NativeSlashItem("terminal", terminalCmdDesc))
            add(riffet.contracts.NativeSlashItem("status", detailsCmdDesc))
            if (controller != null) add(riffet.contracts.NativeSlashItem("rename", renameCmdDesc, hint = "<title>"))
        }
    }
    val markFailed = stringResource(Res.string.session_mark_failed)
    val marksBySession = marks?.bySession?.collectAsState()?.value
    val markActions = if (marks != null) {
        remember(marks, current.id, marksBySession) {
            MarkActions(
                marked = { item -> marks.messageMark(current.id, item) != null },
                toggle = { item, text ->
                    scope.launch {
                        try {
                            val saved = marks.messageMark(current.id, item)
                            if (saved != null) marks.delete(listOf(saved.id)) else marks.create(current.id, "message", item, text)
                        } catch (cancellation: CancellationException) {
                            throw cancellation
                        } catch (failure: Throwable) {
                            snackbar?.show(failure.message?.takeIf { it.isNotBlank() } ?: markFailed)
                        }
                    }
                },
            )
        }
    } else {
        null
    }
    val hasRequiredAction = current.archivedAt == null && status?.requiredAction?.let {
        (blockage == null || it.reason != "terminal") &&
            L10n.requiredActionTitle(it.reason, it.target, "") != null
    } == true
    val interactionCard = interaction?.takeUnless { (hasRequiredAction || blockage != null) && it.actions.isEmpty() }
    val visibleBlockage = blockage?.takeUnless { wait ->
        wait.operation == "release_input" && wait.target?.runId != null && wait.deadline == null &&
            wait.actions.isNotEmpty() && wait.actions.all { it.kind == "check-status" && it.token.isNotBlank() }
    }
    var composerLocalError by remember(current.id) { mutableStateOf<String?>(null) }
    val composerError = composerLocalError ?: sendState.error
    // Reading on moves the composer out of the way, in a tab with the bar under it (the shell's), else on its own.
    val scrollAway = riffet.ui.page.LocalScrollAway.current ?: riffet.ui.page.rememberScrollAway()
    val navigationBars = WindowInsets.navigationBars
    // Keep the composer and above-dock overlay pinned while a blockage or send error sits above the dock.
    // A pending InteractionCard lives inside the scrollable transcript tail, so scroll-away stays natural.
    ComposerStays(scrollAway, holding = composerError != null)
    LaunchedEffect(scrollAway, current.id) { scrollAway.show() }
    // Info is routine progress, not something to act on: it never becomes a banner. A missing level is a warning.
    val noticeState by remember(openSession, current.id) {
        derivedStateOf {
            val scoped = openSession.value.takeIf { it.sessionId == current.id }?.status
            scoped?.notice to scoped?.noticeLevel
        }
    }
    val (notice, noticeLevel) = noticeState
    var noticeDetail by remember(store, current.id) { mutableStateOf<Pair<String, SessionBanner>?>(null) }
    // `control` belongs to the single open lane and rides in the same atomic OpenSessionState as
    // sessionId; during the one-frame navigation hand-off that lane is still the previous session's,
    // so gate on this screen's lane to keep its fallback/approval warning from bleeding over.
    val laneControl = openSession.value.control?.takeIf { openSession.value.sessionId == current.id }
    val bannerSource = buildSessionBannerSource(
        current = current,
        selectedId = selected?.id,
        status = status,
        laneControl = laneControl,
        connection = connection,
        blockage = blockage,
        notice = notice,
        noticeLevel = noticeLevel,
        retryDetail = foreground?.progress?.retryDetail,
        apiAvailable = api != null,
        restartingProfile = restartingProfile,
        runtimePending = runtimePending,
        hasController = controller != null,
    )
    val feedbackVisible = sheet == null && !contextOpen && profileRestartTarget == null && noticeDetail == null
    // Every notice stays in the feedback source, so one that is only hidden is not read as resolved.
    // One is drawn per page (mobile.md §5): a live one before a resolved one, ranked by severity
    // (error, warning, info); among equals connection and history lead before runtime/profile info.
    val presentedBanners = rememberFeedback(store to current.id, bannerSource, visible = feedbackVisible)
        .filter { blockage == null || it.value.kind == "connection" || it.value.kind == "history" }
        .sortedWith(compareBy({ !it.current }, { noticeSeverity(it.value.tone) }))
        .take(1)
    var bannersEntered by remember(store, current.id) { mutableStateOf(false) }
    noticeDetail?.let { (key, banner) ->
        SessionNoticeDetailOverlay(
            key = key,
            banner = banner,
            bannerSource = bannerSource,
            onDismiss = { noticeDetail = null },
            onRetry = store::retry,
            onRestartProfile = { profileRestartTarget = current.nativeRuntime },
            onRunRuntimeAction = { action, revision -> controller?.runRuntimeAction(action, revision) },
        )
    }
    val truncatedKeys = store.truncatedRows.collectAsState()
    val truncatedRows = remember(store, truncatedKeys) { riffet.ui.timeline.TruncatedRows(truncatedKeys, store::expandRow) }
    val sessionApi = remember(api, ownerId) { api?.forServer(ownerId) }
    val liveConnection = connection is RiffetConnectionState.Live
    val sessionCalls = riffet.ui.timeline.rememberSessionAgentCalls(sessionApi, current.id, liveConnection)
    val callMembers by remember(store) {
        store.list.map { it.teamMembers.orEmpty() }.distinctUntilChanged()
    }.collectAsState(initial = store.list.value.teamMembers.orEmpty())
    val workflowState = rememberWorkflowSessionState(sessionApi, current.id, liveConnection, scope)
    var workflowSheetOpen by remember(current.id) { mutableStateOf(false) }
    val barCovers by remember(listState) { derivedStateOf { listState.canScrollBackward } }
    val remoteOffline by remember(store, current.id) {
        store.list.map { riffet.ui.home.serverBadgeFor(current.id, it)?.offline == true }.distinctUntilChanged()
    }.collectAsState(initial = riffet.ui.home.serverBadgeFor(current.id, store.list.value)?.offline == true)
    CompositionLocalProvider(
        LocalFileAccess provides fileAccess,
        LocalSubagentOpen provides openSubagentPage,
        riffet.ui.timeline.LocalTruncatedRows provides truncatedRows,
        riffet.ui.timeline.LocalAgentCalls provides sessionCalls,
        riffet.ui.timeline.LocalCallTeamMembers provides callMembers,
        riffet.ui.timeline.LocalOpenAgentCall provides onOpenSession?.let { open -> { id: String ->
            store.list.value.sessions.firstOrNull { it.id == id }?.let(open)
        } },
        LocalQuote provides quoteMessage,
        LocalSessionReferenceStore provides store,
        LocalSessionReferenceOpen provides onOpenSession?.let { open -> { id: String ->
            store.list.value.sessions.firstOrNull { it.id == id }?.let(open)
        } },
        LocalRunRecoveryStore provides store.takeIf { capabilities?.supportsRecovery == true },
        LocalRestoreNativeRun provides if (current.archivedAt == null) ({ run -> if (run.sessionId == current.id) restoreRun = run }) else null,
        riffet.ui.timeline.LocalRetryFailedRun provides if (current.archivedAt == null && current.terminalHold == null && !remoteOffline && connection is RiffetConnectionState.Live) ({ failedRun ->
            val retryPrompt = failedRun.prompt.trim()
            val retryAttachments = failedRun.native?.input?.attachmentIds.orEmpty().map {
                riffet.contracts.Attachment(id = it, name = it, mimeType = "application/octet-stream", size = 0L, path = "")
            }
            if (failedRun.sessionId == current.id && (retryPrompt.isNotEmpty() || retryAttachments.isNotEmpty())) {
                val retryFiles = failedRun.native?.input?.context?.map { riffet.shared.PromptContextReference(it.path, it.line) }.orEmpty()
                val retryRefs = failedRun.native?.input?.references?.map {
                    riffet.shared.PromptContextReference(kind = "session", sessionId = it.sessionId, fromRunId = it.fromRunId)
                }.orEmpty()
                (writeScope ?: scope).launch {
                    activeFocus = null
                    latestJump++
                    store.jumpToLatest()
                    follow.resume()
                    store.enqueue(retryPrompt, retryAttachments, retryFiles + retryRefs)
                }
            }
        }) else null,
        LocalTerminalOpen provides openSessionTerminal,
        riffet.ui.timeline.LocalFailureRecovery provides if (current.archivedAt == null && !remoteOffline) ({ target ->
            when (target) {
                "terminal" -> openSessionTerminal.takeIf { current.terminalId != null && connection is RiffetConnectionState.Live }
                "provider", "settings" -> onOpenAgentSettings?.let { open -> { open(target == "settings") } }
                else -> null
            }
        }) else null,
        LocalMarkActions provides markActions,
    ) {
        Box(
            modifier = modifier
                .fillMaxSize()
                // Ctrl+F from a hardware keyboard.
                .onPreviewKeyEvent { event ->
                    val find = event.type == KeyEventType.KeyDown && event.isCtrlPressed && event.key == Key.F
                    if (find && !findOpen) store.find.open(null)
                    find
                }
                // Tapping the conversation ends the composer's focus (and a text selection), as a
                // browser does; the composer dock keeps its own taps (`keepsFocusOnTap`).
                .blurOnTap(),
        ) {
            val latestViewportKey = rememberUpdatedState(viewportKey)
            val latestSheet = rememberUpdatedState(sheet)
            val latestLayout = rememberUpdatedState(layout)
            val scaffoldModifier = remember(priorViewport, follow, listState) {
                Modifier.fillMaxSize().layout { measurable, constraints ->
                    val currentViewport = latestViewportKey.value
                    if (priorViewport[0] != currentViewport) {
                        priorViewport[0] = currentViewport
                        Snapshot.withoutReadObservation {
                            if (!follow.following || latestSheet.value != null) {
                                val index = listState.firstVisibleItemIndex
                                val offset = listState.firstVisibleItemScrollOffset
                                val key = listState.layoutInfo.visibleItemsInfo.firstOrNull { it.index == index }?.key
                                val anchor = latestLayout.value.entries.indexOfFirst { it.key == key }
                                if (anchor >= 0) listState.requestScrollToItem(anchor, offset)
                            }
                        }
                    }
                    val viewport = measurable.measure(constraints)
                    layout(viewport.width, viewport.height) { viewport.place(0, 0) }
                }
            }
            val scaffoldDensity = LocalDensity.current
            var bottomBarHeight by remember(current.id) { mutableStateOf(0.dp) }
            var topNoticeHeight by remember(current.id) { mutableStateOf(0.dp) }
            var floatingAboveHeight by remember(current.id) { mutableStateOf(0.dp) }
            RiffetPageScaffold(
                modifier = scaffoldModifier,
                floatingBottomBar = true,
                scrollAway = scrollAway,
                bottomBarScrollsAway = true,
                splitConversation = tabletop,
                solidTopBar = !barCovers,
                topBarTint = header?.tint,
                glow = header?.glow,
                // A solid bar closes on a hairline once the transcript runs under it.
                // The transcript defers its rows itself, and the composer and its overlays stay in place.
                deferBody = false,
                topBar = {
                    // Fixed header only; session/connection/backend notices float in `overlay`
                    // so `chromePadding.top` never changes when notices appear or dismiss.
                    if (smallWindow && !findOpen) {
                        Row(
                            Modifier.fillMaxWidth().height(designMetrics.barHeight).padding(horizontal = designMetrics.controlInset / 2),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            PageBarAction(RiffetIcons.ArrowLeft, stringResource(Res.string.app_back), onBack)
                            Text(current.shownTitle, style = LocalRiffetTypography.current.barTitle, color = colors.fg,
                                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                        }
                    } else {
                        val serverBadge by remember(store, current.id) {
                            store.list.map { riffet.ui.home.serverBadgeFor(current.id, it) }.distinctUntilChanged()
                        }.collectAsState(initial = riffet.ui.home.serverBadgeFor(current.id, store.list.value))
                        if (findOpen) SessionFindBar(store.find, readingKey = readingPos) else if (header != null) header.content {
                            ConnectionIndicator(view = connectionView, onRetry = { store.retryConnection() })
                        } else SessionTopBar(
                            session = current,
                            connectionView = connectionView,
                            onBack = onBack,
                            onOpenMenu = onOpenMenu,
                            member = member,
                            onOpenDetails = onOpenDetails,
                            onRetry = { store.retryConnection() },
                            serverBadge = serverBadge,
                            projectLine = projectLine,
                        )
                    }
                },
                bottomBar = {
                    val tightDock = LocalTightTabletopDock.current
                    // Persistent dock only (measured in `chromePadding.bottom`): compact WorkflowRunCard + Composer.
                    // BlockageNotice and Composer errors float in `overlay`; InteractionCard lives at the transcript tail.
                    // A wide single pane (Pad, an unfolded phone) keeps the transcript's reading column.
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .wrapContentWidth()
                            .widthIn(max = readingWidth)
                            .onSizeChanged { bottomBarHeight = with(scaffoldDensity) { it.height.toDp() } }
                            // Inside a tab the bar sits under the composer.
                            .padding(bottom = riffet.ui.page.LocalTabContentBottomPadding.current),
                    ) {
                        workflowState?.activeRun?.let { activeRun ->
                            WorkflowRunCard(
                                run = activeRun,
                                onOpen = { workflowSheetOpen = true },
                                modifier = Modifier.padding(
                                    horizontal = designMetrics.pageInset,
                                    vertical = designMetrics.controlInset / 2,
                                ),
                            )
                        }
                        // The composer is always mounted, even while the stream is down: a draft is still useful,
                        // and the send button reports the disconnected state instead of disappearing.
                        Composer(
                            store = store,
                            session = current,
                            writeScope = writeScope,
                            packs = assistantPacks,
                            mentions = riffet.ui.composer.rememberMentionTargets(api, store, current),
                            api = api,
                            workbenchCommands = workbenchSlashItems,
                            openDiscussion = onOpenSession.takeIf { canDiscuss },
                            onWorkbenchCommand = { cmd, arg ->
                                when (cmd) {
                                    "fast" -> {
                                        val selection = if (canChangeFast) fastSelection(catalog, intended.model, arg) else null
                                        if (selection != null) controller?.setModel(selection)
                                        selection != null
                                    }
                                    "model" -> {
                                        sheet = if (detail != null) SessionSheet.Model else SessionSheet.Settings
                                        true
                                    }
                                    "plan" -> {
                                        val planOption = capabilities?.modes?.firstOrNull { it.id.equals("plan", ignoreCase = true) }
                                        if (arg.equals("off", ignoreCase = true)) {
                                            val defaultMode = capabilities?.modes?.firstOrNull { !it.id.equals("plan", ignoreCase = true) }?.id
                                            if (defaultMode != null && controller != null) controller.setMode(defaultMode)
                                        } else if (planOption != null && controller != null && arg.isEmpty()) {
                                            controller.setMode(planOption.id)
                                        } else {
                                            sheet = SessionSheet.Mode
                                        }
                                        true
                                    }
                                    "context" -> {
                                        if (context != null) { contextOpen = true; true } else false
                                    }
                                    "permissions" -> {
                                        if (permissionSupported) { sheet = SessionSheet.Approval; true } else false
                                    }
                                    "usage" -> {
                                        if (usageSupported) { slashQuery = SlashQueryKind.USAGE; true } else false
                                    }
                                    "mcp" -> {
                                        if (mcpSupported) { slashQuery = SlashQueryKind.MCP; true } else false
                                    }
                                    "skills" -> {
                                        slashQuery = SlashQueryKind.SKILLS
                                        true
                                    }
                                    "help" -> {
                                        slashQuery = SlashQueryKind.HELP
                                        true
                                    }
                                    "diff" -> {
                                        if (onOpenGit != null) { onOpenGit(); true } else false
                                    }
                                    "terminal" -> {
                                        if (openSessionTerminal != null) { openSessionTerminal(); true } else false
                                    }
                                    "status", "details" -> {
                                        onOpenDetails(); true
                                    }
                                    "rename" -> {
                                        if (arg.isNotBlank() && controller != null) {
                                            controller.update(SessionUpdate(title = arg))
                                            true
                                        } else {
                                            // Bare `/rename` without a title: open details pane rather than sending literal `/rename` to the provider.
                                            onOpenDetails()
                                            true
                                        }
                                    }
                                    else -> false
                                }
                            },
                            onOpenTerminal = openSessionTerminal,
                            toolsSummary = if (toolsShown) toolsSummary(toolGroups, if (extensions != null) extensionsOff else emptyList(), switches = extensions != null) else null,
                            onOpenTools = if (toolsShown) ({ toolsFromSettings = false; sheet = SessionSheet.Tools }) else null,
                            toolsEnabled = writeBlocked == null,
                            onLocalErrorChanged = { composerLocalError = it },
                            capabilities = capabilities,
                            // Durable sends auto-resume hibernated/offline runtimes on the server (matching web NativeSession.tsx).
                            acceptsMessages = !remoteOffline,
                            serverOffline = remoteOffline,
                            archived = current.archivedAt != null,
                            configSwitching = detail?.switching == true || conversation.starting,
                            settings = ComposerSettings(
                                label = currentModelLabel.ifEmpty { stringResource(Res.string.session_select_model) },
                                icon = null,
                                context = context.takeUnless { quickChat },
                                enabled = controller != null,
                                // The model panel, once the conversation's detail is there to fill it.
                                onOpen = { sheet = if (detail != null) SessionSheet.Model else SessionSheet.Settings },
                                loading = detail?.catalogLoading == true,
                                switching = detail?.switching == true,
                                error = detail?.catalogError != null,
                                anchorModifier = Modifier.pickerAnchor(modelAnchor),
                            ),
                            // The dock above the input card owns the plan rows the transcript hides.
                            todos = if (tightDock || smallWindow) emptyList() else presentation?.todos.orEmpty(),
                            goal = presentation?.goal.takeUnless { tightDock || smallWindow },
                            quote = quote,
                            restoreRun = restoreRun,
                            onRestoreHandled = { run -> if (restoreRun?.id == run.id) restoreRun = null },
                            background = presentation?.backgroundSubagents ?: 0,
                            // What the reader just sent is what they want to watch.
                            onSubmit = {
                                activeFocus = null
                                latestJump++
                                store.jumpToLatest()
                                follow.resume()
                            },
                        )
                    }
                },
                overlay = { chromePadding ->
                    // Above the recorded transcript, so their material frosts the rows beneath them.
                    // Top notices and above-dock overlays float without resizing `chromePadding`.
                    Box(Modifier.fillMaxSize().padding(chromePadding)) {
                        // Top floating overlay: session/connection/history/profile/runtime/startup notices + HistoryPill.
                        Column(
                            modifier = Modifier
                                .align(Alignment.TopCenter)
                                .widthIn(max = readingWidth)
                                .fillMaxWidth(),
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .onSizeChanged { topNoticeHeight = with(scaffoldDensity) { it.height.toDp() } },
                                horizontalAlignment = Alignment.CenterHorizontally,
                            ) {
                                if (!(smallWindow && !findOpen)) {
                                    WaitingStrip(
                                        session = current,
                                        roster = roster,
                                        status = status,
                                        blockage = blockage,
                                        scope = store to current.id,
                                        visible = feedbackVisible,
                                        cardShown = interactionCard != null,
                                        onOpenAgentSettings = onOpenAgentSettings,
                                        onSync = store::retry,
                                        floating = true,
                                    )
                                }
                                androidx.compose.runtime.key(store, current.id) {
                                    Reveal(presentedBanners.takeIf { it.isNotEmpty() }, onEnteredChanged = { bannersEntered = it }) { banners ->
                                        Column(
                                            Modifier.fillMaxWidth().padding(horizontal = designMetrics.pageInset, vertical = designMetrics.controlInset / 2),
                                            verticalArrangement = Arrangement.spacedBy(designMetrics.controlInset / 3),
                                        ) {
                                            banners.forEach { entry ->
                                                FeedbackVisible(entry, bannersEntered) {
                                                    SessionBannerNotice(
                                                        entry = entry,
                                                        bannerSource = bannerSource,
                                                        status = status,
                                                        onShowDetail = { detailKey, detailBanner -> noticeDetail = detailKey to detailBanner },
                                                        onRetry = store::retry,
                                                        onRestartProfile = { profileRestartTarget = current.nativeRuntime },
                                                        onRunRuntimeAction = { action, revision -> controller?.runRuntimeAction(action, revision) },
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            if (entered && visible.isNotEmpty()) {
                                HistoryPill(
                                    error = historyError ?: newerHistoryError,
                                    onRetry = {
                                        if (historyError != null) store.retryHistory() else store.retryNewerHistory()
                                    },
                                    modifier = Modifier.padding(top = 8.dp),
                                    syncing = cachedAt != null,
                                    loading = loadingHistory || loadingNewerHistory,
                                )
                            }
                        }

                        // Turn navigator at TopEnd when transcript is visible, below any top floating notices.
                        AnimatedVisibility(
                            visible = entered && visible.isNotEmpty(),
                            modifier = Modifier.align(Alignment.TopEnd).padding(top = topNoticeHeight + 4.dp, end = 8.dp),
                            enter = pageMotion.reveal(),
                            exit = pageMotion.conceal(),
                        ) {
                            TurnNavigator(
                                ticks = ticks,
                                activeIndex = activeTurnIndex,
                                onJump = { position ->
                                    ticks.getOrNull(position)?.let { tick ->
                                        follow.pause()
                                        if (tick.index >= 0 && tick.startLoaded) {
                                            activeFocus = null
                                            scope.launch { listState.animateScrollToItemNear(tick.index) }
                                        } else if (tick.pos != null) {
                                            // Delegate `store.jumpTo(pos)` exclusively to Timeline's focus effect so
                                            // only one `AROUND` request is fired and `focusLanding` fences re-anchoring.
                                            turnJumpToken += 1
                                            activeFocus = TimelineFocusTarget(tick.pos, turnJumpToken)
                                        }
                                    }
                                },
                                scrolling = listState.isScrollInProgress,
                            )
                        }

                        // Above-dock floating overlay: BlockageNotice + transient Composer error notices.
                        // Anchored above `chromePadding.bottom` and NEVER counted in `chromePadding.bottom`.
                        Column(
                            modifier = Modifier
                                .align(Alignment.BottomCenter)
                                .widthIn(max = readingWidth)
                                .fillMaxWidth()
                                .dropsWithScrollAway(scrollAway) { chromePadding.calculateBottomPadding().toPx() - navigationBars.getBottom(this) }
                                .onSizeChanged { floatingAboveHeight = with(scaffoldDensity) { it.height.toDp() } },
                        ) {
                            Reveal(visibleBlockage.takeIf { composerError == null }) { wait ->
                                androidx.compose.runtime.key(wait.id) {
                                    BlockageNotice(
                                        blockage = wait,
                                        pending = blockagePending,
                                        enabled = connection is RiffetConnectionState.Live,
                                        modifier = Modifier.padding(horizontal = designMetrics.pageInset, vertical = designMetrics.controlInset / 2),
                                        floating = true,
                                        terminalToken = control?.terminalBinding?.let { "${it.terminalId}:${it.terminalEpoch}" },
                                        onOpenTerminal = control?.terminalBinding?.let { binding -> onOpenTerminal?.let { open -> {
                                            if (store.control.value?.blockage == wait && store.control.value?.terminalBinding == binding) open(binding.terminalId)
                                        } } },
                                        onAction = { action -> scope.launch {
                                            try { store.runBlockageAction(wait, action) }
                                            catch (cancelled: CancellationException) { throw cancelled }
                                            catch (failure: Throwable) { snackbar?.show(failure.message.orEmpty()) }
                                        } },
                                    )
                                }
                            }
                            Reveal(composerError) { message ->
                                FloatingComposerErrorNotice(
                                    message = message,
                                    modifier = Modifier.padding(horizontal = designMetrics.pageInset, vertical = designMetrics.controlInset / 2),
                                )
                            }
                        }

                        // Bottom-end floating pills: offscreen confirmation recall pill + JumpToLatest.
                        // Offset upward by `floatingAboveHeight` so they never collide with BlockageNotice / errors.
                        AnimatedVisibility(
                            visible = entered && visible.isNotEmpty(),
                            modifier = Modifier
                                .align(Alignment.BottomEnd)
                                .padding(end = 8.dp, bottom = floatingAboveHeight + 4.dp)
                                // Down to the edge the composer left: the way back to it.
                                .dropsWithScrollAway(scrollAway) { chromePadding.calculateBottomPadding().toPx() - navigationBars.getBottom(this) },
                            enter = pageMotion.reveal(),
                            exit = pageMotion.conceal(),
                        ) {
                            val awayFromTail by remember(follow, listState, hasNewerHistory) {
                                derivedStateOf { (!follow.following && listState.canScrollForward) || hasNewerHistory }
                            }
                            val interactionOffscreen by remember(listState, follow, hasNewerHistory, scaffoldDensity) {
                                derivedStateOf {
                                    if (hasNewerHistory) true
                                    else if (follow.following) false
                                    else {
                                        val info = listState.layoutInfo
                                        val items = info.visibleItemsInfo
                                        val floatingAbovePx = with(scaffoldDensity) { floatingAboveHeight.roundToPx() }
                                        val unobstructedBottom = info.viewportEndOffset - info.afterContentPadding - floatingAbovePx
                                        items.isNotEmpty() && items.none { item ->
                                            unobstructedBottom > 0 &&
                                                item.key == PENDING_INTERACTION_KEY &&
                                                item.offset < unobstructedBottom &&
                                                item.offset + item.size > 0
                                        }
                                    }
                                }
                            }
                            val jumpToTail: () -> Unit = {
                                activeFocus = null
                                latestJump++
                                store.jumpToLatest()
                                follow.resume()
                                // Asked for the newest line / pending card: the composer comes back with it.
                                scrollAway.show()
                            }
                            Column(
                                horizontalAlignment = Alignment.End,
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                PendingConfirmationPill(
                                    visible = interactionCard != null && interactionOffscreen,
                                    onClick = jumpToTail,
                                )
                                JumpToLatest(
                                    visible = awayFromTail,
                                    unread = follow.unread,
                                    onClick = jumpToTail,
                                )
                            }
                        }

                        // Keep snackbars above both persistent bottomBar and any above-dock floating notices.
                        SnackbarClearance(height = bottomBarHeight + floatingAboveHeight)
                    }
                },
            ) { chromePadding ->
                // One fixed slot for five states. Deferred rows reveal once after the page settles;
                // other body changes follow the page motion. The hoisted list and follow state survive both.
                if (layout.entries.isNotEmpty()) {
                    lastRows.layout = layout
                    lastRows.tail = visible.lastOrNull()
                }
                val body = when {
                    connection is RiffetConnectionState.Failed && visible.isEmpty() -> TranscriptBody.FAILED
                    !loaded && visible.isEmpty() -> TranscriptBody.LOADING
                    visible.isEmpty() -> TranscriptBody.EMPTY
                    !entered -> TranscriptBody.ENTERING
                    else -> TranscriptBody.TRANSCRIPT
                }
                AnimatedContent(
                    targetState = body,
                    modifier = Modifier.fillMaxSize(),
                    // Fixed-size slot: in-place state reveals (loading/empty/transcript) always fade, never slide horizontally.
                    transitionSpec = { pageMotion.revealTransition() },
                    label = "transcript",
                ) { state ->
                    when (state) {
                        TranscriptBody.FAILED ->
                            TranscriptMessage(
                                modifier = Modifier.fillMaxSize().padding(chromePadding),
                                title = stringResource(Res.string.session_connection_failed),
                                body = (connection as? RiffetConnectionState.Failed)?.reason,
                                action = stringResource(Res.string.session_retry) to { store.retry() },
                            )

                        TranscriptBody.LOADING ->
                            Box(
                                modifier = Modifier.fillMaxSize().padding(chromePadding),
                                contentAlignment = Alignment.TopCenter,
                            ) {
                                // The stored transcript usually lands within a few frames: a placeholder shown at once
                                // only flashes while the page settles. It fades in if the load is still going.
                                // Counted from when the page is on screen: a tab kept composed behind another would have
                                // used up the wait and show the skeleton on the switch's first frame.
                                val onScreen = riffet.ui.theme.LocalPageActive.current || riffet.ui.theme.LocalPageInView.current
                                var slow by remember { mutableStateOf(false) }
                                LaunchedEffect(onScreen) {
                                    slow = false
                                    if (onScreen) { delay(SLOW_TRANSCRIPT_MILLIS); slow = true }
                                }
                                AnimatedVisibility(visible = slow, enter = fadeIn(riffet.ui.theme.LocalRiffetMotion.current.effects())) {
                                    TranscriptSkeleton(
                                        modifier = Modifier.fillMaxWidth().widthIn(max = readingWidth),
                                    )
                                }
                            }

                        TranscriptBody.EMPTY ->
                            Column(Modifier.fillMaxSize().padding(chromePadding)) {
                                TranscriptMessage(
                                    modifier = Modifier.weight(1f).fillMaxWidth(),
                                    title = stringResource(Res.string.session_no_messages),
                                )
                                interactionCard?.let { pending ->
                                    Box(Modifier.fillMaxWidth().wrapContentWidth().widthIn(max = readingWidth).fillMaxWidth()) {
                                        InteractionCard(
                                            interaction = pending,
                                            connected = connection is RiffetConnectionState.Live ||
                                                connection is RiffetConnectionState.Connecting,
                                            onRespond = { response ->
                                                haptics.performHapticFeedback(HapticFeedbackType.Confirm)
                                                store.respondInteraction(response)
                                            },
                                            onSync = { store.syncInteraction() },
                                            onExtend = { interactionId -> store.extendInteraction(interactionId) },
                                            onOpenTerminal = openSessionTerminal,
                                            compactDock = smallWindow,
                                        )
                                    }
                                }
                            }

                        TranscriptBody.ENTERING -> Box(Modifier.fillMaxSize())

                        TranscriptBody.TRANSCRIPT -> Box(modifier = Modifier.fillMaxSize()) {
                            // While this child leaves because the rows went away, it keeps the last rows it
                            // had: a list measured with none would reset the hoisted state to the top.
                            val shown = if (layout.entries.isNotEmpty()) layout else lastRows.layout ?: layout
                            val shownTail = visible.lastOrNull() ?: lastRows.tail
                            // Measured turn speed, so a turn header can report `tok/s` while it runs. The live
                            // map wins over the persisted one: a running turn's aggregate is fresher than the
                            // last `runs` snapshot.
                            val stoppingActivities by store.stoppingActivities.collectAsState()
                            val activityActions = remember(store, stoppingActivities) {
                                riffet.ui.timeline.ActivityActions(
                                    stopping = stoppingActivities,
                                    onStop = { id -> scope.launch { store.stopActivity(id) } },
                                    loadText = { blobRef -> store.activityText(blobRef) },
                                )
                            }
                            androidx.compose.runtime.CompositionLocalProvider(riffet.ui.timeline.LocalActivityActions provides activityActions) {
                            riffet.ui.timeline.Timeline(
                                // The same layout the ticks above were built from: the transcript must not
                                // re-project the timeline a second time for every streamed frame.
                                contentPadding = chromePadding,
                                layout = shown,
                                tail = shownTail,
                                onToggleProcess = folds::toggle,
                                // Lines stay readable on a wide single pane; narrower windows are unchanged.
                                modifier = Modifier.fillMaxSize().wrapContentWidth().widthIn(max = readingWidth).fillMaxWidth(),
                                root = project?.cwd,
                                // Per answer row, already resolved by the presenter: a metrics frame
                                // re-renders only the rows whose label changed.
                                speeds = presentation?.speeds.orEmpty(),
                                onOpenFile = { path, line -> onOpenFile?.invoke(path, line) },
                                // The turn navigator scrolls this same state, so a tap actually moves the transcript.
                                listState = listState,
                                footer = if (workingVisible) {
                                    {
                                        WorkingFooter(
                                            store = store,
                                            run = running,
                                            live = connection is RiffetConnectionState.Live,
                                            stopping = stopping,
                                            resuming = resumingTurn,
                                            sending = sendingTurn,
                                            compacting = compactingTurn,
                                            progressLabel = progressLabel,
                                            hasRunningProcess = timelineRunningProcess,
                                        )
                                    }
                                } else if (delegatedAgents + delegatedWorkflows > 0) {
                                    { DelegatedWorkIndicator(agents = delegatedAgents, workflows = delegatedWorkflows, onClick = onOpenDetails) }
                                } else {
                                    null
                                },
                                trailingContent = if (!hasNewerHistory) interactionCard?.let { pending ->
                                    {
                                        // Scheme A: pending approval/question card lives at the end of the
                                        // transcript rather than inflating `chromePadding.bottom` or covering prose.
                                        InteractionCard(
                                            interaction = pending,
                                            connected = connection is RiffetConnectionState.Live ||
                                                connection is RiffetConnectionState.Connecting,
                                            onRespond = { response ->
                                                haptics.performHapticFeedback(HapticFeedbackType.Confirm)
                                                store.respondInteraction(response)
                                            },
                                            onSync = { store.syncInteraction() },
                                            onExtend = { interactionId -> store.extendInteraction(interactionId) },
                                            onOpenTerminal = openSessionTerminal,
                                            compactDock = smallWindow,
                                            inTranscript = true,
                                        )
                                    }
                                } else null,
                                onReachTop = store::loadOlder,
                                reachTopKey = remember(loadingHistory, history?.hasMore, history?.cursor, historyError) {
                                    listOf(loadingHistory, history?.hasMore, history?.cursor, historyError)
                                },
                                focus = activeFocus,
                                find = findLanding,
                                follow = follow,
                                viewportHeld = sheet != null,
                                hasOlderHistory = hasOlderHistory,
                                hasNewerHistory = hasNewerHistory,
                                loadingNewerHistory = loadingNewerHistory,
                                onReachBottom = store::loadNewer,
                                reachBottomKey = remember(loadingNewerHistory, hasNewerHistory, newerHistoryError, visible.lastOrNull()?.key) {
                                    listOf(loadingNewerHistory, hasNewerHistory, newerHistoryError, visible.lastOrNull()?.key)
                                },
                                onReaderAtEndChanged = store::setReaderAtEnd,
                                onJumpToPos = store::jumpTo,
                                onFocusSettled = { settled -> if (activeFocus == settled) activeFocus = null },
                            )
                            }
                        }
                    }
                }
            }
    // The model picker overlays the scaffold in the same frame as the new viewport.
    sheet?.let { page ->
        SessionPickerSheet(
            page = page,
            toolsFromSettings = toolsFromSettings,
            modelAnchor = modelAnchor,
            current = current,
            intended = intended,
            quickChat = quickChat,
            remoteSession = remoteSession,
            ownerId = ownerId,
            project = project,
            preferences = preferences,
            api = api,
            store = store,
            controller = controller,
            detail = detail,
            capabilities = capabilities,
            context = context,
            providerGroups = providerGroups,
            writeBlocked = writeBlocked,
            writeBusy = writeBusy,
            currentApprovalLabel = currentApprovalLabel,
            toolsShown = toolsShown,
            toolGroups = toolGroups,
            activeDevices = activeDevices,
            activePlugins = activePlugins,
            activeServers = activeServers,
            linkedStatus = linkedStatus,
            callsOffered = callsOffered,
            allowServers = allowServers,
            extensions = extensions,
            extensionsOff = extensionsOff,
            onSelectSheet = { sheet = it },
            onOpenToolsFromSettings = { toolsFromSettings = true; sheet = SessionSheet.Tools },
            onOpenContext = { sheet = null; contextOpen = true },
        )
    }
        }
    }
    SessionAuxiliarySheets(
        contextOpen = contextOpen,
        context = context,
        capabilities = capabilities,
        current = current,
        remoteOffline = remoteOffline,
        quickChat = quickChat,
        connection = connection,
        store = store,
        writeScope = writeScope,
        scope = scope,
        onDismissContext = { contextOpen = false },
        onBackFromContext = { contextOpen = false; sheet = SessionSheet.Settings },
        slashQuery = slashQuery,
        api = api,
        ownerId = ownerId,
        workbenchSlashItems = workbenchSlashItems,
        detail = detail,
        onDismissSlashQuery = { slashQuery = null },
        workflowSheetOpen = workflowSheetOpen,
        workflowState = workflowState,
        onOpenSession = onOpenSession,
        onDismissWorkflowSheet = { workflowSheetOpen = false },
    )
}

/** How long a transcript may take to load before the page shows that it is loading. */
private const val SLOW_TRANSCRIPT_MILLIS = 400L

/**
 * The last frame's transcript projection, which the next frame is diffed against.
 *
 * Shared with `SubagentScreen`: a child transcript is projected the same way, and it pays the same
 * price for re-grouping every streamed chunk.
 */
internal class PreviousTimeline {
    var presentation: riffet.ui.timeline.TimelinePresentation? = null
    var presentationLive: Boolean = false
    var grouping: TimelineGrouping? = null
    var layout: TimelineLayout? = null
    var ticks: List<TurnTick> = emptyList()

    /**
     * Keeps the last rendered snapshot while a session is covered or re-subscribing after popping
     * back from a drilled-down session, preventing empty-loading flashes and stale-cache refolds.
     */
    fun retain(
        incoming: riffet.ui.timeline.TimelinePresentation?,
        cached: Boolean,
    ): riffet.ui.timeline.TimelinePresentation? {
        val prior = presentation
        if (incoming == null) return prior
        val hasPriorRows = prior != null && prior.loaded && prior.grouping.items.isNotEmpty()
        if (hasPriorRows && (!incoming.loaded || (presentationLive && cached))) return prior
        presentation = incoming
        if (incoming.loaded && !cached) presentationLive = true
        return incoming
    }
}

/**
 * The web's mobile `Header`: back to the list, then the session title — the title itself is the
 * button that opens 会话信息与操作, which the workbench now draws as its right drawer rather than as
 * a sheet over this screen. The model is not in the header; it lives in the composer's settings chip,
 * next to what it configures. Running state is the transcript's to show.
 */
@Composable
private fun SessionTopBar(
    session: Session,
    connectionView: riffet.ui.state.ConnectionView,
    onBack: () -> Unit,
    onOpenMenu: (() -> Unit)?,
    member: riffet.contracts.AgentMember?,
    onOpenDetails: () -> Unit,
    onRetry: () -> Unit,
    serverBadge: riffet.ui.home.ServerBadgeInfo? = null,
    projectLine: String? = null,
) {
    val colors = LocalRiffetColors.current
    val tablet = LocalTabletPanes.current != null
    val metrics = LocalInterfaceStyle.current.metrics
    Row(
        modifier = Modifier.fillMaxWidth()
            .height(if (tablet) metrics.barHeight + metrics.controlInset / 2 else metrics.barHeight)
            .padding(horizontal = if (tablet) metrics.pageInset else 4.dp)
            .padding(top = if (tablet) (metrics.barHeight - metrics.controlHeight).coerceAtLeast(0.dp) / 2 else 0.dp),
        verticalAlignment = if (tablet) Alignment.Top else Alignment.CenterVertically,
    ) {
        if (onOpenMenu != null) PageBarAction(icon = RiffetIcons.Menu, description = stringResource(Res.string.session_open_sidebar), onClick = onOpenMenu, tint = colors.fg)
        else if (!tablet) PageBarAction(icon = RiffetIcons.ArrowLeft, description = stringResource(Res.string.app_back), onClick = onBack, tint = colors.fg)
        if (tablet) Column(Modifier.weight(1f).padding(top = metrics.controlInset, start = metrics.controlInset / 2)) {
            val typography = LocalRiffetTypography.current
            Text(member?.name ?: session.shownTitle, style = typography.barTitle, color = colors.fg,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (!projectLine.isNullOrBlank()) Text(projectLine, style = typography.subhead, color = colors.fg3,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
        } else
        Box(
            modifier = Modifier
                .weight(1f)
                .height(48.dp)
                .clip(CircleShape)
                .clickable(role = Role.Button, onClick = onOpenDetails)
                .padding(start = 4.dp, end = 4.dp),
            contentAlignment = Alignment.CenterStart,
        ) {
            if (member != null) Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                riffet.ui.team.MemberAvatar(member, 28.dp)
                Text(
                    text = member.name,
                    style = LocalRiffetTypography.current.barTitle,
                    color = colors.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
            } else Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.Center) {
                Text(
                    text = if (onOpenMenu != null) stringResource(Res.string.assistant_title) else session.shownTitle,
                    // The conversation's name at the bar title's size (mobile.md §1.1), cut to one line; the details panel shows it whole.
                    style = LocalRiffetTypography.current.barTitle,
                    color = colors.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (serverBadge != null && onOpenMenu == null) {
                    Text(
                        text = serverBadge.label,
                        style = LocalRiffetTypography.current.caption,
                        color = if (serverBadge.offline) colors.danger else colors.fg3,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
        ConnectionIndicator(view = connectionView, onRetry = onRetry)
        // Last in the bar: unified info entry across phone, tablet and team conversation headers.
        PageBarAction(
            icon = RiffetIcons.Info,
            description = stringResource(Res.string.session_info_actions),
            onClick = onOpenDetails,
            tint = colors.fg2,
        )
    }
}

@Composable
internal fun TranscriptMessage(
    modifier: Modifier = Modifier,
    title: String,
    body: String? = null,
    action: Pair<String, () -> Unit>? = null,
) {
    EmptyState(
        message = body,
        title = title,
        modifier = modifier,
        actions = action?.let { (label, onClick) ->
            {
                RiffetButton(text = label, onClick = onClick, primary = true)
            }
        },
    )
}

/** Calm transcript-shaped skeleton shown while a slow initial transcript fetch is in flight. */
@Composable
private fun TranscriptSkeleton(modifier: Modifier = Modifier) {
    val metrics = LocalInterfaceStyle.current.metrics
    val bubbleShape = RoundedCornerShape(metrics.groupRadius)
    Column(
        modifier = modifier.padding(horizontal = TimelineRhythm.gutter, vertical = metrics.sectionGap),
        verticalArrangement = Arrangement.spacedBy(metrics.sectionGap),
    ) {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(metrics.controlInset)) {
            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
                SkeletonBlock(Modifier.fillMaxWidth(0.56f).height(40.dp), shape = bubbleShape)
            }
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SkeletonBlock(Modifier.fillMaxWidth(0.92f).height(14.dp))
                SkeletonBlock(Modifier.fillMaxWidth(0.84f).height(14.dp))
                SkeletonBlock(Modifier.fillMaxWidth(0.58f).height(14.dp))
            }
        }
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(metrics.controlInset)) {
            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
                SkeletonBlock(Modifier.fillMaxWidth(0.42f).height(36.dp), shape = bubbleShape)
            }
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SkeletonBlock(Modifier.fillMaxWidth(0.88f).height(14.dp))
                SkeletonBlock(Modifier.fillMaxWidth(0.70f).height(14.dp))
            }
        }
    }
}

private class LastRows {
    var layout: TimelineLayout? = null
    var tail: riffet.core.TimelineItem? = null
}

/** What the transcript's slot shows; a change of kind cross-fades. */
private enum class TranscriptBody { FAILED, LOADING, EMPTY, ENTERING, TRANSCRIPT }

/**
 * Mirrors web's `showsRunningCompaction`: inspects **rendered** entries (ignoring compaction rows
 * hidden inside a collapsed `Process` block) so the footer fallback only steps aside when an active
 * compaction row is actually visible on screen.
 */
private fun showsRunningCompaction(entries: List<riffet.ui.timeline.TimelineEntry>): Boolean {
    for (index in entries.indices.reversed()) {
        val item = when (val entry = entries[index]) {
            is riffet.ui.timeline.TimelineEntry.Row -> (entry.row as? riffet.ui.timeline.TimelineRow.Single)?.item
            is riffet.ui.timeline.TimelineEntry.ProcessChild -> entry.item
            else -> null
        }
        if (item is riffet.core.TimelineItem.Activity && item.activity.kind == NativeActivityKind.COMPACTION) {
            return item.activity.status.active
        }
    }
    return false
}

/** Whether the active turn already renders a running [riffet.ui.timeline.TurnProcessHeader]. */
private fun showsRunningProcess(entries: List<riffet.ui.timeline.TimelineEntry>): Boolean {
    for (index in entries.indices.reversed()) {
        val entry = entries[index]
        if (entry is riffet.ui.timeline.TimelineEntry.ProcessHeader && entry.row.running) return true
    }
    return false
}

/** The working line. It alone reads the status feed's output rate, so a rate frame recomposes only this. */
@Composable
private fun WorkingFooter(
    store: SessionStore,
    run: riffet.contracts.Run?,
    live: Boolean,
    stopping: Boolean,
    resuming: Boolean,
    sending: Boolean,
    compacting: Boolean,
    progressLabel: String?,
    hasRunningProcess: Boolean = false,
) {
    val feed = store.outputRate.collectAsStateWhileStarted()
    val rate = if (live && !stopping && !resuming && !sending && !compacting && progressLabel == null) feed.value else null
    val hasSpecificState = stopping || resuming || sending || compacting || progressLabel != null
    val showLabel = !hasRunningProcess || hasSpecificState
    // Avoid rendering a label-less orphan `tok/s` row when a running TurnProcessHeader already owns the status.
    if (!showLabel) return
    WorkingIndicator(
        run = run,
        outputRate = rate,
        stopping = stopping,
        resuming = resuming,
        sending = sending,
        compacting = compacting,
        progressLabel = progressLabel,
        showLabel = showLabel,
    )
}

/** How much of a message a quote carries into the draft. */
private const val QUOTE_LIMIT = 200

/**
 * A tab's own bar over a conversation (the 团队 tab's, mobile.md §9.12): [content] is the bar, given the
 * conversation's connection or resume control to place; [tint] and [glow] colour it as
 * [riffet.ui.page.RiffetPageScaffold] reads them.
 */
@androidx.compose.runtime.Stable
class SessionHeader internal constructor(
    internal val tint: (() -> androidx.compose.ui.graphics.Color)? = null,
    internal val glow: (() -> androidx.compose.ui.graphics.Color)? = null,
    internal val content: @Composable (status: @Composable () -> Unit) -> Unit,
)

/**
 * The composer stays while a question or a blockage waits above it; only the page shown pins it. Its own scope, so
 * the tab changing does not recompose the screen.
 */
@Composable
private fun ComposerStays(scrollAway: riffet.ui.page.ScrollAway, holding: Boolean) {
    val shown = riffet.ui.theme.LocalPageActive.current
    val key = remember { Any() }
    DisposableEffect(scrollAway, key, shown && holding) {
        scrollAway.pin(key, shown && holding)
        onDispose { scrollAway.pin(key, false) }
    }
}

/** Tracks active foreground reading and seen-marking without tying SessionScreen's root to LocalPageActive. */
@Composable
private fun SessionReadingEffect(
    store: SessionStore,
    sessionId: String,
    lastActivityAt: String?,
    onReading: (String) -> () -> Unit,
) {
    val shown = visualWorkActive()
    DisposableEffect(store, sessionId, shown, onReading) {
        val stop = if (shown) onReading(sessionId) else null
        onDispose { stop?.invoke() }
    }
    LaunchedEffect(store, sessionId, lastActivityAt, shown) {
        if (shown) store.markSeen(sessionId)
    }
}
