package riffet.ui.session

import riffet.ui.design.JumpToLatest
import riffet.ui.page.RiffetPageScaffold
import riffet.ui.page.dropsWithScrollAway
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.WindowInsets

import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.page.LocalAdaptiveWorkbenchLayout
import riffet.ui.page.LocalTightTabletopDock
import riffet.ui.page.TabletopInputModal
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.material3.MaterialTheme
import riffet.ui.design.floatingShadow
import riffet.ui.page.PageBarAction
import androidx.compose.foundation.background
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.layout.heightIn
import riffet_mobile.shared.generated.resources.slash_btw
import riffet_mobile.shared.generated.resources.slash_fast
import riffet_mobile.shared.generated.resources.slash_question
import riffet.ui.composer.fastSelection
import riffet_mobile.shared.generated.resources.session_details
import riffet_mobile.shared.generated.resources.pickers_close
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import riffet.ui.design.AlertDialog
import riffet.ui.design.ConfirmDialog
import riffet.ui.design.RiffetProgressIndicator as CircularProgressIndicator
import riffet.ui.icons.Icon
import androidx.compose.ui.semantics.Role

import riffet.ui.design.RiffetTextField as OutlinedTextField
import androidx.compose.material3.Text
import riffet.ui.design.RiffetTextButton as TextButton
import androidx.compose.ui.draw.clip
import riffet.contracts.Project
import riffet.ui.composer.ComposerSettings
import riffet.ui.pickers.SendSettingRow
import riffet.ui.pickers.SendSettingsPage
import riffet.ui.pickers.ToolsPickerPage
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
import riffet.contracts.NativeStatus
import riffet.contracts.NativeStatusPhase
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
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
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
import riffet.ui.feedback.FeedbackValue
import riffet.ui.feedback.VisibleFeedback
import riffet.ui.feedback.FeedbackVisible
import riffet.ui.feedback.rememberFeedback
import riffet.i18n.L10n
import riffet.ui.agents.settingsLabel
import riffet.ui.pickers.ApprovalPickerPage
import riffet.ui.pickers.ContextBreakdownSheet
import riffet.ui.pickers.ModePickerPage
import riffet.ui.pickers.ModelPickerPages
import riffet.ui.pickers.sessionProviderGroups
import riffet.ui.pickers.PickerSheet
import riffet.ui.pickers.optionLabelOf
import riffet.ui.icons.RiffetIcons
import riffet.ui.interaction.InteractionCard
import riffet.ui.focus.blurOnTap
import riffet.ui.design.EmptyState
import riffet.ui.design.Notice
import riffet.ui.design.RiffetButton
import riffet.ui.design.RiffetIconButton
import riffet.ui.design.SkeletonBlock
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.state.SessionStore
import riffet.ui.state.sessionIsWaiting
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
import riffet.ui.theme.localizedAppearanceTitle
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.LocalRiffetPageMotion
import org.jetbrains.compose.resources.stringResource
import org.jetbrains.compose.resources.rememberResourceEnvironment
import riffet_mobile.shared.generated.resources.confirm_restart_session_title
import riffet_mobile.shared.generated.resources.session_profile_restart_title
import riffet_mobile.shared.generated.resources.session_profile_restart_effect
import riffet_mobile.shared.generated.resources.session_profile_restart
import riffet_mobile.shared.generated.resources.session_profile_pending
import riffet_mobile.shared.generated.resources.session_resume_failed
import riffet_mobile.shared.generated.resources.session_restore
import riffet_mobile.shared.generated.resources.timeline_interaction_answer_in_terminal
import riffet_mobile.shared.generated.resources.session_last_change_failed
import riffet_mobile.shared.generated.resources.pickers_catalog_failed
import riffet_mobile.shared.generated.resources.pickers_retry
import riffet_mobile.shared.generated.resources.session_state_starting
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.pickers_approval_title
import riffet_mobile.shared.generated.resources.pickers_tools_next_launch
import riffet_mobile.shared.generated.resources.pickers_tools_title
import riffet_mobile.shared.generated.resources.session_cancel
import riffet_mobile.shared.generated.resources.session_changes
import riffet_mobile.shared.generated.resources.session_context
import riffet_mobile.shared.generated.resources.session_history_sync_failed
import riffet_mobile.shared.generated.resources.session_connection_failed
import riffet_mobile.shared.generated.resources.session_info_actions
import riffet_mobile.shared.generated.resources.session_mark_failed
import riffet_mobile.shared.generated.resources.session_mode
import riffet_mobile.shared.generated.resources.session_model
import riffet_mobile.shared.generated.resources.session_model_fallback
import riffet_mobile.shared.generated.resources.session_no_messages
import riffet_mobile.shared.generated.resources.session_not_set
import riffet_mobile.shared.generated.resources.session_terminal
import riffet_mobile.shared.generated.resources.app_back
import riffet_mobile.shared.generated.resources.assistant_title
import riffet_mobile.shared.generated.resources.session_open_sidebar
import riffet_mobile.shared.generated.resources.session_permission
import riffet_mobile.shared.generated.resources.session_rename_session
import riffet_mobile.shared.generated.resources.session_retry
import riffet_mobile.shared.generated.resources.session_save
import riffet_mobile.shared.generated.resources.session_select_model
import riffet_mobile.shared.generated.resources.session_title
import riffet_mobile.shared.generated.resources.session_turn_image
import riffet_mobile.shared.generated.resources.session_turn_plan
import riffet_mobile.shared.generated.resources.session_turn_thought
import riffet_mobile.shared.generated.resources.session_turn_tool
import riffet_mobile.shared.generated.resources.session_turn_user
import riffet_mobile.shared.generated.resources.session_waiting_for_you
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
    // Waiting, the interaction card and errors read directly from the store. The rows and docks
    // share a snapshot, so the turn rail and footer always describe the rows that are on screen.
    val presentation = rememberScrollSnapshot(
        listState = listState,
        scopeKey = listOf(presenter, current.id, activeFocus, findLanding?.request, latestJump, sendState.interrupting),
        latest = { presentationFeed.value?.takeIf { it.sessionId == current.id } },
        publishWhileScrolling = { shown, next ->
            shown?.loaded != next?.loaded || shown?.criticalRefreshRevision != next?.criticalRefreshRevision ||
                shown?.requestedRefreshRevision != next?.requestedRefreshRevision ||
                (shown?.grouping?.items.isNullOrEmpty() && !next?.grouping?.items.isNullOrEmpty())
        },
    ).value
    val loaded = presentation?.loaded == true
    val visible = presentation?.grouping?.items.orEmpty()
    // The previous frame's layout and ticks are kept so a chunk only rebuilds the rows it touched and
    // hands the list the same instances for the rest.
    val previous = remember(current.id) { PreviousTimeline() }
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
        ConfirmDialog(
            title = stringResource(Res.string.confirm_restart_session_title, current.shownTitle),
            message = stringResource(Res.string.session_profile_restart_effect),
            confirmLabel = stringResource(Res.string.session_profile_restart),
            danger = true,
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
    ComposerStays(scrollAway, holding = visibleBlockage != null || composerError != null)
    LaunchedEffect(scrollAway, current.id) { scrollAway.show() }
    val connectionMessage = status?.connection?.takeIf { it.state == "failed" || it.state == "conflict" }?.let {
        it.message ?: stringResource(Res.string.session_connection_failed)
    }
    val historyMessage = status?.history?.takeIf { it.state == "error" }?.let {
        it.message ?: stringResource(Res.string.session_history_sync_failed)
    }?.takeIf { it != connectionMessage }
    // Info is routine progress, not something to act on: it never becomes a banner. A missing level is a warning.
    val noticeState by remember(openSession, current.id) {
        derivedStateOf {
            val scoped = openSession.value.takeIf { it.sessionId == current.id }?.status
            scoped?.notice to scoped?.noticeLevel
        }
    }
    val (notice, noticeLevel) = noticeState
    val nativeNotice = (notice ?: foreground?.progress?.retryDetail)
        ?.takeIf { blockage == null && it.isNotBlank() && noticeLevel != "info" && it != connectionMessage && it != historyMessage }
    var noticeDetail by remember(store, current.id) { mutableStateOf<Pair<String, SessionBanner>?>(null) }
    val profilePendingText = stringResource(Res.string.session_profile_pending)
    val profileRestartLabel = stringResource(Res.string.session_profile_restart)
    val profileBanner = if (blockage == null && status?.profilePending == true && current.archivedAt == null) {
        FeedbackValue(
            "profile",
            SessionBanner(
                kind = "profile",
                text = profilePendingText,
                tone = SettingsNoticeKind.INFO,
                actionLabel = profileRestartLabel.takeIf { api != null && current.nativeRuntime != null && !restartingProfile },
            ),
        )
    } else {
        null
    }
    val runtimeBanner = status?.runtimeControl?.takeIf {
        blockage == null && selected?.id == current.id && current.archivedAt == null && connection is RiffetConnectionState.Live
    }?.let { control ->
        val runtimeNotice = control.notice ?: return@let null
        val tone = runtimeNotice.tone
        val label = runtimeNotice.label?.let { localizedAppearanceTitle(it) }?.takeIf { it.isNotBlank() }
        val detailText = runtimeNotice.detail?.takeIf { it.isNotBlank() }
        val title = label?.takeIf { tone == "danger" && detailText != null }
        val body = if (title != null) detailText!! else label ?: detailText ?: return@let null
        val action = runtimeNotice.action?.takeIf { !runtimePending && tone != "progress" && it.disabled != true && controller != null }
        val actionLabel = action?.let { localizedAppearanceTitle(it.label).takeIf(String::isNotBlank) }
        FeedbackValue(
            "runtime:${control.owner}:${control.revision}:$tone:${title.orEmpty()}:$body",
            SessionBanner(
                kind = "runtime",
                text = body,
                tone = if (tone == "danger") SettingsNoticeKind.ERROR else SettingsNoticeKind.INFO,
                title = title,
                actionLabel = actionLabel,
                runtimeRevision = control.revision,
                runtimeAction = action,
            ),
        )
    }
    // `control` belongs to the single open lane and rides in the same atomic OpenSessionState as
    // sessionId; during the one-frame navigation hand-off that lane is still the previous session's,
    // so gate on this screen's lane to keep its fallback/approval warning from bleeding over.
    val laneControl = openSession.value.control?.takeIf { openSession.value.sessionId == current.id }
    val fallbackNotice = (status?.modelFallback ?: laneControl?.modelFallback)?.let { fb ->
        val text = fb.reason?.takeIf { it.isNotBlank() } ?: stringResource(Res.string.session_model_fallback, fb.model)
        FeedbackValue("fallback:${fb.model}:$text", SessionBanner("notice", text, SettingsNoticeKind.WARNING))
    }
    val approvalWarningNotice = (status?.approvalWarning ?: laneControl?.approvalWarning)?.values?.firstOrNull { it.isNotBlank() }?.let { warn ->
        FeedbackValue("approvalWarn:$warn", SessionBanner("notice", warn, SettingsNoticeKind.WARNING))
    }
    val bannerSource = listOfNotNull(
        connectionMessage?.let { FeedbackValue("connection:$it", SessionBanner("connection", it, SettingsNoticeKind.WARNING)) },
        historyMessage?.let { FeedbackValue("history:$it", SessionBanner("history", it, SettingsNoticeKind.WARNING)) },
        nativeNotice?.let { FeedbackValue("notice:$it", SessionBanner("notice", it, if (noticeLevel == "error") SettingsNoticeKind.ERROR else SettingsNoticeKind.WARNING)) },
        fallbackNotice,
        approvalWarningNotice,
        profileBanner,
        runtimeBanner,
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
    @Composable fun banner(entry: VisibleFeedback<SessionBanner>) {
        rememberResourceEnvironment()
        val liveEntry = if (entry.current) bannerSource.firstOrNull { it.key == entry.key }?.value else null
        val live = liveEntry != null
        val shown = liveEntry ?: entry.value
        val recovered = !live && when (shown.kind) {
            "connection" -> status?.connection?.state == "connected"
            "history" -> status?.history?.state == "ready"
            else -> false
        }
        var overflow by remember(entry.key) { mutableStateOf(false) }
        val floating = shown.kind == "notice"
        val detailsLabel = stringResource(Res.string.session_details)
        val retryLabel = stringResource(Res.string.session_retry)
        val text = if (recovered) L10n.uiText("feedback.recovered") + " · " + shown.text else shown.text
        val actionText = when {
            overflow -> detailsLabel
            !live || floating -> null
            shown.kind == "connection" || shown.kind == "history" -> retryLabel
            else -> shown.actionLabel
        }
        val onAction: (() -> Unit)? = when {
            overflow -> ({ noticeDetail = entry.key to shown })
            !live || floating -> null
            shown.kind == "connection" || shown.kind == "history" -> ({ if (bannerSource.any { it.key == entry.key }) store.retry() })
            shown.kind == "profile" -> ({ profileRestartTarget = current.nativeRuntime })
            shown.kind == "runtime" -> ({
                val action = shown.runtimeAction
                val revision = shown.runtimeRevision
                if (action != null && revision != null) controller?.runRuntimeAction(action, revision)
            })
            else -> null
        }
        Notice(
            message = text,
            kind = if (!live) SettingsNoticeKind.INFO else shown.tone,
            title = shown.title,
            action = actionText,
            onAction = onAction,
            background = LocalRiffetSurfaces.current.floating,
            modifier = Modifier.floatingShadow(RoundedCornerShape(designMetrics.groupRadius)),
            maxLines = 3,
            onOverflow = { overflow = it },
        )
    }
    noticeDetail?.let { (key, banner) ->
        riffet.ui.pickers.PickerOverlay(title = stringResource(Res.string.session_details), onDismiss = { noticeDetail = null }) {
            SelectionContainer {
                Column(
                    Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState()).padding(horizontal = riffet.ui.pickers.SheetInset),
                    verticalArrangement = Arrangement.spacedBy(designMetrics.controlInset / 2),
                ) {
                    banner.title?.let { Text(it, style = LocalRiffetTypography.current.label, color = colors.fg) }
                    Text(banner.text)
                }
            }
            val liveBanner = bannerSource.firstOrNull { it.key == key }?.value
            if (liveBanner != null && liveBanner.kind != "notice") {
                val detailActionLabel = when (liveBanner.kind) {
                    "connection", "history" -> stringResource(Res.string.session_retry)
                    else -> liveBanner.actionLabel
                }
                if (detailActionLabel != null) {
                    riffet.ui.design.GroupRow(
                        title = detailActionLabel,
                        titleColor = LocalRiffetColors.current.accent,
                        onClick = {
                            when (liveBanner.kind) {
                                "connection", "history" -> store.retry()
                                "profile" -> profileRestartTarget = current.nativeRuntime
                                "runtime" -> {
                                    val action = liveBanner.runtimeAction
                                    val revision = liveBanner.runtimeRevision
                                    if (action != null && revision != null) controller?.runRuntimeAction(action, revision)
                                }
                            }
                            noticeDetail = null
                        },
                    )
                }
            }
        }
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
                                            banners.forEach { entry -> FeedbackVisible(entry, bannersEntered) { banner(entry) } }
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
                            Reveal(visibleBlockage) { wait ->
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
        // The model panel is the root; 更多设置 opens the rest a level down, and each of those a level further.
        TabletopInputModal {
        PickerSheet(
            page = page,
            onDismiss = { sheet = null },
            depth = { if (it == SessionSheet.Tools && !toolsFromSettings) 0 else it.ordinal },
            anchor = modelAnchor,
            embedAnchored = true,
        ) { shown ->
            when (shown) {
                SessionSheet.Settings -> {
                    // One notice, the most actionable first: a failed restore, why writes are blocked, then a
                    // catalog that could not be read. Each carries its one safe remedy.
                    val archived = current.archivedAt != null
                    val restore = if (archived && controller != null && detail?.actionBusy != true) {
                        stringResource(Res.string.session_restore) to { controller.update(SessionUpdate(archived = false)) }
                    } else {
                        null
                    }
                    val changeError = detail?.error?.takeIf { archived }
                    val catalogError = detail?.catalogError?.takeIf { writeBlocked == null }
                    SendSettingsPage(
                        notice = when {
                            changeError != null -> stringResource(Res.string.session_last_change_failed, changeError)
                            writeBlocked != null -> writeBlocked
                            catalogError != null -> stringResource(Res.string.pickers_catalog_failed, catalogError)
                            else -> null
                        },
                        noticeKind = if (changeError != null || (writeBlocked == null && catalogError != null)) SettingsNoticeKind.ERROR else SettingsNoticeKind.INFO,
                        noticeAction = when {
                            changeError != null || writeBlocked != null -> restore
                            catalogError != null && controller != null -> stringResource(Res.string.pickers_retry) to {
                                controller.retryCatalog(current.agent ?: "cursor", current.backendProfileId, current.projectId)
                            }
                            else -> null
                        },
                        context = context.takeUnless { quickChat },
                        // The breakdown is a sheet of its own (it has no page form), so this one steps aside for it.
                        onOpenContext = { sheet = null; contextOpen = true },
                        onBack = if (detail != null) ({ sheet = SessionSheet.Model }) else null,
                        rows = buildList {
                            // A quick chat can switch between 对话 and its presets; only a backend with a single
                            // mode has nothing to offer.
                            capabilities?.modes?.takeIf { modes -> if (quickChat) modes.size > 1 else modes.isNotEmpty() }?.let { modes ->
                                add(SendSettingRow(label = stringResource(Res.string.session_mode), value = optionLabelOf(modes, intended.mode, stringResource(Res.string.session_mode)), enabled = writeBlocked == null && !writeBusy) { sheet = SessionSheet.Mode })
                            }
                            if (!quickChat) {
                                capabilities?.permissions?.takeIf { it.isNotEmpty() }?.let {
                                    add(
                                        SendSettingRow(
                                            label = stringResource(Res.string.session_permission),
                                            value = currentApprovalLabel ?: stringResource(Res.string.session_not_set),
                                            enabled = writeBlocked == null && !writeBusy,
                                        ) { sheet = SessionSheet.Approval },
                                    )
                                }
                            }
                            if (toolsShown) {
                                add(
                                    SendSettingRow(
                                        label = stringResource(Res.string.pickers_tools_title),
                                        value = toolsSummary(toolGroups, if (extensions != null) extensionsOff else emptyList(), switches = extensions != null),
                                        icon = RiffetIcons.Puzzle,
                                        enabled = writeBlocked == null,
                                    ) { toolsFromSettings = true; sheet = SessionSheet.Tools },
                                )
                            }
                        },
                    )
                }

                SessionSheet.Model -> if (controller != null && detail != null) {
                    ModelPickerPages(
                        catalog = detail.catalog,
                        catalogLoading = detail.catalogLoading,
                        catalogError = detail.catalogError,
                        // The newest pick, not the session: a parameter changed while the last write is still in
                        // flight must build on it, or the earlier change is overwritten.
                        selection = intended.model ?: "",
                        disabledReason = writeBlocked ?: "".takeIf { writeBusy },
                        onSelect = { controller.setModel(it) },
                        // Fast / Max / the thinking level keep the sheet open, as the web's `onParamChange` does.
                        onParamChange = { controller.setModel(it) },
                        // A quick chat leaves out only its mode, and only when it has more than one.
                        onMore = if (!quickChat || (capabilities?.modes?.size ?: 0) > 1) ({ sheet = SessionSheet.Settings }) else null,
                        onRetryCatalog = { controller.retryCatalog(current.agent ?: "cursor", current.backendProfileId, current.projectId) },
                        loadUsage = { controller.usage(current.agent ?: "cursor") },
                        usageScopeKey = "${api?.baseUrl}|${ownerId.orEmpty()}|${current.backendId}|${current.id}|${current.backendProfileId.orEmpty()}",
                        usageServerId = ownerId.orEmpty(),
                        usageAvailable = if (ownerId == null) !store.list.value.unreachable else linkedStatus[ownerId] != riffet.contracts.LinkedServerStatus.OFFLINE,
                        usageRevision = store.list.value.backendRevision,
                        groups = providerGroups,
                        activeProfileId = current.backendProfileId,
                        onSelectChoice = { profileId, selection ->
                            if (profileId == current.backendProfileId) controller.setModel(selection) else controller.switchProfile(profileId, selection)
                        },
                    )
                }

                SessionSheet.Mode -> if (controller != null) capabilities?.let { caps ->
                    ModePickerPage(
                        options = caps.modes,
                        value = intended.mode,
                        currentLabel = optionLabelOf(caps.modes, intended.mode, stringResource(Res.string.session_mode)),
                        disabledReason = writeBlocked ?: "".takeIf { writeBusy },
                        onSelect = { controller.setMode(it) },
                        onBack = { sheet = SessionSheet.Settings },
                    )
                }

                SessionSheet.Tools -> if (controller != null) {
                    ToolsPickerPage(
                        value = toolGroups,
                        devices = activeDevices,
                        plugins = activePlugins,
                        servers = activeServers,
                        linkedStatus = linkedStatus,
                        agents = callsOffered,
                        allowServers = allowServers,
                        onChange = { next ->
                            // Only a change of the machines is remembered: switching a plugin here says nothing about them.
                            val servers = { groups: List<String> -> groups.filter { it.startsWith(riffet.shared.ToolGroups.SERVER_PREFIX) } }
                            if (!remoteSession && servers(next) != servers(toolGroups)) preferences?.let { saved ->
                                val scope = if (project?.system == "task-workspace") riffet.shared.ToolGroups.PROJECTLESS_SCOPE else current.projectId
                                saved.setString(
                                    riffet.shared.PreferenceKeys.TOOL_SERVERS,
                                    riffet.shared.ToolGroups.encodeServers(saved.string(riffet.shared.PreferenceKeys.TOOL_SERVERS), scope, next),
                                )
                            }
                            controller.setToolGroups(next)
                        },
                        extensions = extensions,
                        footnote = stringResource(Res.string.pickers_tools_next_launch).takeIf { current.terminalId != null || current.nativeSessionId != null },
                        error = detail?.error,
                        enabled = writeBlocked == null,
                        onBack = if (toolsFromSettings) ({ sheet = SessionSheet.Settings }) else null,
                    )
                }

                SessionSheet.Approval -> if (controller != null) capabilities?.let { caps ->
                    ApprovalPickerPage(
                        options = caps.permissions,
                        value = intended.approval ?: "",
                        currentLabel = optionLabelOf(caps.permissions, intended.approval ?: "", stringResource(Res.string.pickers_approval_title)),
                        disabledReason = writeBlocked ?: "".takeIf { writeBusy },
                        onSelect = { controller.setApproval(it) },
                        onBack = { sheet = SessionSheet.Settings },
                    )
                }
            }
        }
        }
    }
        }
    }
    if (contextOpen && context != null) {
        val compact = riffet.ui.composer.compactPrompt(capabilities, null)
        val canCompact = current.archivedAt == null && current.terminalHold == null && !remoteOffline && !quickChat && connection is RiffetConnectionState.Live
        ContextBreakdownSheet(
            usage = context,
            onDismiss = { contextOpen = false },
            onBack = { contextOpen = false; sheet = SessionSheet.Settings },
            onCompact = if (canCompact && compact != null) ({
                (writeScope ?: scope).launch {
                    store.enqueueCompaction(current, compact)
                }
            }) else null,
        )
    }
    slashQuery?.let { kind ->
        SlashQuerySheet(
            kind = kind,
            session = current,
            // Read from the server that owns this conversation, like the project branch fetch.
            api = api?.forServer(ownerId),
            extraCommands = workbenchSlashItems,
            modelCatalog = detail?.catalog.orEmpty(),
            onDismiss = { slashQuery = null },
        )
    }
    if (workflowSheetOpen) {
        workflowState?.activeRun?.let { activeRun ->
            WorkflowRunSheet(
                run = activeRun,
                busy = activeRun.id in workflowState.busyRunIds,
                error = workflowState.error,
                onAction = { action -> workflowState.perform(activeRun, action) },
                onOpenSession = { targetId ->
                    workflowSheetOpen = false
                    store.list.value.sessions.firstOrNull { it.id == targetId }?.let { target ->
                        onOpenSession?.invoke(target)
                    }
                },
                onDismiss = { workflowSheetOpen = false },
            )
        }
    }
}

/** How long a transcript may take to load before the page shows that it is loading. */
private const val SLOW_TRANSCRIPT_MILLIS = 400L

/** The pages of the composer's one sheet, by depth: the model panel, its 更多设置, and what those rows open. */
private enum class SessionSheet { Model, Settings, Mode, Approval, Tools }

/**
 * The last frame's transcript projection, which the next frame is diffed against.
 *
 * Shared with `SubagentScreen`: a child transcript is projected the same way, and it pays the same
 * price for re-grouping every streamed chunk.
 */
internal class PreviousTimeline {
    var grouping: TimelineGrouping? = null
    var layout: TimelineLayout? = null
    var ticks: List<TurnTick> = emptyList()
}

/** The one rename dialog, shared by the details drawer and the list row menu. */
@Composable
fun RenameSessionDialog(initial: String, onDismiss: () -> Unit, onConfirm: (String) -> Unit) {
    var text by remember { mutableStateOf(initial) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(text = stringResource(Res.string.session_rename_session)) },
        text = {
            OutlinedTextField(
                value = text,
                onValueChange = { text = it },
                singleLine = true,
                label = { Text(text = stringResource(Res.string.session_title)) },
                modifier = Modifier.fillMaxWidth(),
            )
        },
        confirmButton = {
            TextButton(onClick = { onConfirm(text.trim()) }, enabled = text.isNotBlank()) { Text(text = stringResource(Res.string.session_save)) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(text = stringResource(Res.string.session_cancel)) }
        },
    )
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

/**
 * The single most useful thing a phone can show: the agent has stopped and needs the human. A
 * waiting session state and an `attention` status are the two ways the server expresses that, and
 * an interaction carries the question that is actually being asked.
 *
 * One fact in one place (mobile.md §5): while the question is on its card above the composer
 * ([cardShown]), the card is where it is read and answered, and this strip stays away. It shows
 * only for a wait the app cannot answer, with the way to the terminal.
 */
@Composable
private fun WaitingStrip(
    session: Session,
    /** The roster of the server the conversation lives on, for the Agent's name. */
    roster: riffet.shared.AgentRoster,
    status: NativeStatus?,
    blockage: riffet.contracts.SessionBlockage?,
    scope: Any,
    visible: Boolean,
    cardShown: Boolean,
    onOpenAgentSettings: ((Boolean) -> Unit)?,
    onSync: () -> Unit,
    floating: Boolean = false,
) {
    val requiredAction = status?.requiredAction?.takeIf { session.archivedAt == null && !cardShown &&
        (blockage == null || it.reason != "terminal") }
    val requiredLabel = requiredAction?.let {
        L10n.requiredActionTitle(it.reason, it.target, roster.settingsLabel(session.agent ?: "cursor"))
    }
    val startupLabel = status?.notice?.takeIf { blockage == null && status.phase == NativeStatusPhase.STARTING && status.noticeLevel == "info" && it.isNotBlank() }?.let(L10n::startupNotice)
    val label = requiredLabel ?: startupLabel
    // Live status wins over the session snapshot, which can still say WAITING after an answer.
    val waiting = session.archivedAt == null && !cardShown && (label != null || blockage == null && sessionIsWaiting(status?.phase, session.state))
    val interaction = status?.interaction
    val terminal = LocalTerminalOpen.current
    val openTerminal = terminal.takeIf {
        if (requiredLabel != null) requiredAction.target == "terminal" && status.phase != NativeStatusPhase.OFFLINE
        else status != null && interaction == null
    }
    val openSettings = onOpenAgentSettings?.takeIf { requiredLabel != null && (requiredAction.target == "settings" || requiredAction.target == "provider") }
    val agentSettings = requiredAction?.target == "settings"
    val action = when {
        openTerminal != null -> (if (label == null) stringResource(Res.string.timeline_interaction_answer_in_terminal) else L10n.openTerminalLabel()) to openTerminal
        openSettings != null -> L10n.requiredSettingsLabel(agentSettings) to { openSettings(agentSettings) }
        startupLabel != null -> L10n.startupSyncLabel() to onSync
        else -> null
    }
    // The heading already says the agent is waiting; the line under it only carries the question.
    val text = if (requiredLabel != null) {
        L10n.requiredActionDetail(requiredAction.target, action != null, status.phase == NativeStatusPhase.ATTENTION && status.queue?.next != null)
    } else interaction?.message?.takeIf { it.isNotBlank() } ?: interaction?.title?.takeIf { it.isNotBlank() }
    val key = "waiting:${requiredAction?.reason ?: interaction?.id.orEmpty()}:${text.orEmpty()}"
    val source = if (waiting) listOf(FeedbackValue(key, WaitingContent(label, text))) else emptyList()
    val entries = rememberFeedback(scope, source, visible)
        .filter { blockage == null || requiredLabel != null && it.key == key }
    var entered by remember(scope) { mutableStateOf(false) }
    androidx.compose.runtime.key(scope) {
        Reveal(entries.takeIf { it.isNotEmpty() }, onEnteredChanged = { entered = it }) { retained ->
            Column {
                retained.forEach { entry ->
                    val current = entry.current && waiting && entry.key == key
                    FeedbackVisible(entry, entered) {
                        WaitingRow(entry.value, action.takeIf { current }, current, floating = floating)
                    }
                }
            }
        }
    }
}

private data class WaitingContent(val label: String?, val text: String?)

@Composable
private fun WaitingRow(content: WaitingContent, action: Pair<String, () -> Unit>?, current: Boolean, floating: Boolean = false) {
    val metrics = LocalInterfaceStyle.current.metrics
    val surfaces = LocalRiffetSurfaces.current
    val fallbackTitle = stringResource(Res.string.session_waiting_for_you)
    val heading = if (current || content.label != null) content.label ?: fallbackTitle else null
    val message = content.text ?: heading ?: fallbackTitle
    val title = if (content.text != null) heading else null
    Box(Modifier.fillMaxWidth().padding(horizontal = metrics.pageInset, vertical = metrics.controlInset / 2)) {
        Notice(
            message = message,
            title = title,
            kind = if (current) SettingsNoticeKind.WARNING else SettingsNoticeKind.INFO,
            action = action?.first,
            onAction = action?.second,
            background = if (floating) surfaces.floating else surfaces.card,
            modifier = if (floating) Modifier.floatingShadow(RoundedCornerShape(metrics.groupRadius)) else Modifier,
            maxLines = 3,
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

private data class SessionBanner(
    val kind: String,
    val text: String,
    val tone: SettingsNoticeKind,
    val title: String? = null,
    val actionLabel: String? = null,
    val runtimeRevision: String? = null,
    val runtimeAction: riffet.contracts.NativeRuntimeAction? = null,
)

private fun noticeSeverity(kind: SettingsNoticeKind): Int = when (kind) {
    SettingsNoticeKind.ERROR -> 0
    SettingsNoticeKind.WARNING -> 1
    SettingsNoticeKind.INFO -> 2
    SettingsNoticeKind.SUCCESS -> 3
}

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
    if (!showLabel && rate == null) return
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
