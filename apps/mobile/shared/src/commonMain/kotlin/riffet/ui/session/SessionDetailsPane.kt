package riffet.ui.session

import riffet.ui.agents.AgentGlyph
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.ui.Alignment
import riffet.ui.page.LocalPaneTopInset
import riffet.ui.page.PaneFootnote
import riffet.ui.page.PaneIdentity
import riffet.ui.page.PaneMoreSheet
import riffet.ui.page.PaneSheetGap
import riffet.ui.page.PaneStatus
import riffet.ui.page.PaneStatusMark
import riffet.ui.page.PaneTiles
import riffet.ui.design.SidePaneAvatar
import riffet.ui.design.SidePaneBarMark
import riffet.ui.design.SidePaneMark
import riffet.ui.design.SidePaneSheetMark
import riffet.ui.design.SidePaneTilesTop
import riffet.ui.pickers.SheetActionRow
import riffet.ui.design.Spinner
import riffet.ui.timeline.activityDuration
import riffet.ui.timeline.activityElapsedMs
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import org.jetbrains.compose.resources.StringResource
import riffet.contracts.AgentMember
import riffet.contracts.NativeActivity
import riffet.contracts.NativeBackendId
import riffet.contracts.Project
import riffet.contracts.Session
import riffet.contracts.SessionOutputDiff
import riffet.contracts.SessionState
import riffet.core.SubagentEntry
import riffet.core.SubagentState
import riffet.core.subagentEntries
import riffet.shared.isAssistant
import riffet.shared.nativeSetModel
import riffet.shared.RiffetApi
import riffet.shared.sessionOutputDiff
import riffet.shared.SessionLane
import riffet.shared.SessionUpdate
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.state.conversationStatus
import riffet.ui.state.supportsNativeTerminal
import riffet.ui.page.PageBackHandler
import riffet.ui.page.PaneAction
import riffet.ui.page.PaneActionBar
import riffet.ui.page.PaneEnd
import riffet.ui.page.PaneIcon
import riffet.ui.page.PaneRow
import riffet.ui.page.PaneSection
import riffet.ui.page.PaneGap
import riffet.ui.page.PaneHeader
import riffet.ui.page.PaneValueRow
import riffet.ui.design.ConfirmDialog
import riffet.ui.design.Group
import riffet.ui.design.GroupInset
import riffet.ui.design.GroupRow
import riffet.ui.design.GroupTitle
import riffet.ui.design.IconTile
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.RiffetTextButton
import riffet.ui.design.materialContentBackground
import riffet.ui.design.taskStatusLabel
import riffet.ui.icons.RiffetIcons
import riffet.ui.home.buildHomeServerOptions
import riffet.ui.pickers.modelLabel
import riffet.ui.pickers.optionLabelOf
import riffet.ui.settings.PageBanner
import riffet.ui.settings.SettingsActionRow
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.sessionlist.TaskStatusActionRow
import riffet.ui.sessionlist.TaskStatusSheet
import riffet.ui.sessionlist.activityAt
import riffet.ui.sessionlist.isRunningSession
import riffet.ui.sessionlist.needsYou
import riffet.ui.sessionlist.relativeTimeAgo
import riffet.ui.state.RiffetConnectionState
import riffet.ui.state.SessionStore
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.localizedAppearanceTitle
import riffet.ui.timeline.StatusDot
import riffet.ui.timeline.DiffBlock
import riffet.ui.timeline.activityDock
import riffet.ui.timeline.activityView
import riffet.ui.timeline.platformNowMillis
import riffet.ui.timeline.rememberTickingNow
import riffet.ui.timeline.timelineActivities
import riffet_mobile.shared.generated.resources.*

/**
 * 会话信息与操作: the workbench's **right drawer** (mobile.md §2.7).
 *
 * Top to bottom: an identity head ([PaneIdentity]: the Agent's mark, or a member's avatar, the whole title and one line
 * of state · model or the member's 职责, printed on a soft paper), a notice only for an exception, one row of
 * destination tiles (changes, files, terminal, find; a member's 记忆, 规则, 能力, 文件), the assistant's setup rows, the
 * member's conversations, what is running (up to three subagents or background tasks with their state, the rest one
 * level down; stopping is the row's long press there, and a button in the full list), the runtime extension's
 * actions, the facts, and a footnote of when it was made and last moved. Everything rarer (pin, rename, archive,
 * resume in a terminal, delete) is in the head's ⋯ sheet.
 *
 * ## Why this pane reads the store itself
 *
 * The workbench draws the drawer beside `SessionScreen`, not inside it, so it projects what it needs
 * from the [SessionStore] on its own: the live session (`selected`), and the subagent rows, which
 * are a fold over the timeline's tool calls. Only [SessionDetailController] is shared with the
 * screen — one catalog, one set of writes.
 */
@Composable
internal fun SessionDetailsPane(
    store: SessionStore,
    /** The session the workbench opened; the live copy below may be newer. */
    session: Session,
    project: Project?,
    api: RiffetApi?,
    controller: SessionDetailController?,
    onOpenGit: (() -> Unit)?,
    onOpenFiles: (() -> Unit)?,
    onOpenFile: ((path: String, line: Int?) -> Unit)? = null,
    /** Opens this session’s terminal, after an explicit start when needed. */
    onOpenTerminal: ((terminalId: String) -> Unit)?,
    marks: riffet.ui.state.SessionMarks? = null,
    onRename: () -> Unit,
    /** Opens 会话内查找 over the conversation; the host closes this drawer first. */
    onFind: (() -> Unit)?,
    onOpenSubagent: ((SubagentEntry) -> Unit)?,
    calls: List<Session>,
    onOpenCall: (Session) -> Unit,
    /** Opens the delete confirmation; null when the server cannot delete. */
    onDelete: (() -> Unit)? = null,
    /** The delete preview is loading. */
    deleteBusy: Boolean = false,
    modifier: Modifier = Modifier,
    /** The assistant's main conversation (docs/ASSISTANT.md §3.1): no code, directory or list actions; its setup rows instead. */
    assistant: riffet.ui.assistant.AssistantEntries? = null,
    /** A team member's conversation (docs/TEAM.md): the member heads the panel and its own tiles replace the session's. */
    member: riffet.ui.team.MemberPaneEntries? = null,
    onClose: (() -> Unit)? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    // A live `session` frame updates the session in place; fall back to the host's copy until then.
    val selected by store.selected.collectAsState()
    val current = selected?.takeIf { it.id == session.id } ?: session
    val subTasks = rememberSubTasks(store, current)
    val detail = controller?.state?.collectAsState()?.value
    val status by store.status.collectAsState()
    val connection by store.connection.collectAsState()
    val blockage by store.blockage.collectAsState()
    val outputs by store.outputs.collectAsState()
    var outputPath by remember(api, session.id) { mutableStateOf<String?>(null) }
    val context by store.context.collectAsState()
    val sessionMarks = marks?.bySession?.collectAsState()?.value?.get(current.id).orEmpty()
    var contextOpen by remember(current.id) { mutableStateOf(false) }
    val runtimeControl = status?.runtimeControl?.takeIf {
        blockage == null && selected?.id == current.id && current.archivedAt == null && connection is RiffetConnectionState.Live && !it.actions.isNullOrEmpty()
    }
    val runtimePending = detail?.runtimeActionPending == true
    val writeBlocked = detailWriteBlocked(api, detail, current)
    // A metadata write in flight disables the controls that would race it; the wait is not a notice.
    val writeBusy = detail?.actionBusy == true
    val state = stateLabel(current.state)
    // A quick chat has no checkout, terminal or permissions; its details are the model, tags and times.
    val quickChat = current.agent == "chat"
    val terminalScope = rememberCoroutineScope()
    val snackbar = LocalRiffetSnackbar.current
    val resumeFailed = stringResource(Res.string.session_resume_failed)
    val operationFailed = stringResource(Res.string.app_operation_failed)
    var openingTerminal by remember(current.id) { mutableStateOf(false) }
    var resumingCli by remember(current.id) { mutableStateOf(false) }
    var resumeOpen by remember(current.id) { mutableStateOf(false) }
    var moreOpen by remember(current.id) { mutableStateOf(false) }
    var taskStatusOpen by remember(current.id) { mutableStateOf(false) }
    var taskStatusBusy by remember(current.id) { mutableStateOf(false) }
    var deletingMember by remember(current.id) { mutableStateOf(false) }
    var scheduledMessages by remember(current.id, api) { mutableStateOf(false) }
    var sharing by remember(current.id, api) { mutableStateOf(false) }
    var forkHandoff by remember(current.id) { mutableStateOf<ForkHandoffMode?>(null) }
    var showAll by remember(current.id) { mutableStateOf<WorkKind?>(null) }
    val shownAll = showAll?.takeIf {
        when (it) {
            WorkKind.SUBAGENTS -> subTasks.subagents.isNotEmpty()
            WorkKind.TASKS -> subTasks.tasks.isNotEmpty()
            WorkKind.CALLS -> calls.isNotEmpty()
        }
    }
    PageBackHandler(enabled = shownAll != null) { showAll = null }
    // Anything in the assistant's directory is not code work: no changes, files or listing actions.
    val inAssistant = assistant != null || project?.isAssistant == true || (member != null && member.member.scope.kind != "project")
    val intended = detail?.intended(current) ?: current
    val modelName = detailModelLabel(detail, intended).takeIf { it.isNotBlank() }
    val approvalName = if (quickChat) null else detailApprovalLabel(detail, intended, stringResource(Res.string.pickers_approval_title))?.takeIf { it.isNotBlank() }
    val backendWire = current.agent ?: "cursor"
    val listState = store.list.collectAsState().value // compose-pitfalls: allow mounted only while details pane is open
    val agentServer = listState.objectServers[current.id].orEmpty()
    val callMembers = if (agentServer.isEmpty()) listState.teamMembers.orEmpty() else emptyList()
    val callUnavailable = when {
        calls.isEmpty() -> null
        api == null || listState.unreachable -> stringResource(Res.string.session_offline)
        agentServer.isEmpty() -> null
        else -> {
            val server = buildHomeServerOptions(listState).firstOrNull { it.id == agentServer }
            if (server == null) stringResource(Res.string.session_offline) else server.reason
        }
    }
    val task = current.workItemId?.let { id -> listState.workItems?.firstOrNull { it.id == id } }
    val agentLabel = riffet.ui.agents.agentName(current.agent, agentServer)
    val running = current.state == SessionState.RUNNING || current.state == SessionState.STARTING || current.state == SessionState.CANCELLING

    // The destinations, and where they go when a member's own tiles take the row.
    val terminalId = current.terminalId
    val tools = buildList {
        if (!quickChat && !inAssistant) {
            onOpenGit?.let { add(PaneAction(RiffetIcons.Branch, stringResource(Res.string.session_changes), onClick = it)) }
            onOpenFiles?.let { add(PaneAction(RiffetIcons.Folder, stringResource(Res.string.session_files), onClick = it)) }
        }
        // The agent's own terminal is the assistant's too: it is how a prompt that needs keys is answered.
        val canStartTerminal = api != null && writeBlocked == null && current.terminalHold == null &&
            supportsNativeTerminal(detail?.capabilities, current.backendId ?: NativeBackendId.CURSOR)
        if (!quickChat && onOpenTerminal != null && (terminalId != null || canStartTerminal)) {
            add(PaneAction(RiffetIcons.SquareTerminal, stringResource(Res.string.session_terminal), enabled = !openingTerminal) {
                if (terminalId != null) onOpenTerminal(terminalId)
                else if (api != null && !openingTerminal) {
                    openingTerminal = true
                    terminalScope.launch {
                        try {
                            val result = store.resumeSelected(current.id)
                            val started = result.session?.takeIf { it.id == current.id }
                            val id = started?.terminalId ?: result.terminal?.takeIf { it.sessionId == current.id }?.id
                            if (id != null && store.selected.value?.id == current.id) onOpenTerminal(id)
                            else if (id == null) snackbar?.show(resumeFailed)
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (failure: Throwable) {
                            snackbar?.show(failure.message ?: resumeFailed)
                        } finally { openingTerminal = false }
                    }
                }
            })
        }
        // Find reads the conversation itself, so it is here for a quick chat too, and open while archived.
        onFind?.let { add(PaneAction(RiffetIcons.Search, stringResource(Res.string.session_find), onClick = it)) }
    }

    Column(modifier = modifier.fillMaxHeight().background(
        materialContentBackground(LocalRiffetSurfaces.current.groupedPage),
    ).navigationBarsPadding()) {
        if (shownAll != null) {
            Spacer(Modifier.height(LocalPaneTopInset.current))
            PaneHeader(
                title = stringResource(shownAll.title),
                subtitle = if (shownAll == WorkKind.CALLS) callUnavailable ?: current.shownTitle else current.shownTitle,
                onBack = { showAll = null },
            )
            if (shownAll == WorkKind.CALLS) {
                LazyColumn(
                    Modifier.fillMaxWidth().weight(1f),
                    contentPadding = PaddingValues(start = GroupInset, end = GroupInset, bottom = metrics.sectionGap),
                ) {
                    items(calls, key = { it.id }) { call ->
                        CalledSessionRow(call, agentServer, callMembers, callUnavailable == null, onOpenCall)
                    }
                    item { PaneEnd() }
                }
            } else {
                Column(Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState())) {
                    if (shownAll == WorkKind.SUBAGENTS) SubagentSection(subTasks, store, onOpenSubagent, limit = null) {}
                    else TaskSection(subTasks.tasks, store, limit = null) {}
                    PaneEnd()
                }
            }
        } else {
            PaneIdentity(
                title = when {
                    member != null -> member.member.name
                    assistant != null -> stringResource(Res.string.assistant_title)
                    else -> current.shownTitle
                },
                subtitle = member?.member?.description?.takeIf { it.isNotBlank() }
                    ?: listOfNotNull(state.first, modelName ?: agentLabel.takeIf { assistant == null }).joinToString(" · "),
                markSize = if (member != null) SidePaneAvatar.dp else SidePaneMark.dp,
                mark = { if (member != null) riffet.ui.team.MemberPaneMark(member.member) else AgentGlyph(backendWire, SidePaneMark.dp) },
                barMark = { if (member != null) riffet.ui.team.MemberPaneMark(member.member, folded = true) else AgentGlyph(backendWire, SidePaneBarMark.dp) },
                onMore = { moreOpen = true },
                onClose = onClose,
                tint = null,
                modifier = Modifier.weight(1f),
            ) {
                // At most one notice, and only for an exception.
                val error = detail?.error
                if (error != null && controller != null) {
                    Box(Modifier.padding(start = metrics.pageInset, end = metrics.pageInset, top = SidePaneTilesTop.dp)) {
                        PageBanner(stringResource(Res.string.session_last_change_failed, error), SettingsNoticeKind.ERROR,
                            stringResource(Res.string.details_dismiss)) { controller.clearError() }
                    }
                } else if (writeBlocked != null) {
                    // Archived is the one block with a single safe remedy: restoring.
                    val restore = if (current.archivedAt != null && controller != null && !writeBusy) ({ controller.update(SessionUpdate(archived = false)) }) else null
                    Box(Modifier.padding(start = metrics.pageInset, end = metrics.pageInset, top = SidePaneTilesTop.dp)) {
                        PageBanner(writeBlocked, SettingsNoticeKind.INFO, restore?.let { stringResource(Res.string.session_restore) }, restore)
                    }
                }

                Spacer(Modifier.height(SidePaneTilesTop.dp))
                if (member != null) riffet.ui.team.MemberPaneTiles(member) else PaneTiles(tools)

                if (assistant != null) {
                    PaneGap()
                    riffet.ui.assistant.AssistantPaneRows(assistant)
                }
                if (member != null) riffet.ui.team.MemberPaneSessions(member, store)
                if (subTasks.subagents.isNotEmpty()) SubagentSection(subTasks, store, onOpenSubagent, limit = InlineWork) { showAll = WorkKind.SUBAGENTS }
                if (subTasks.tasks.isNotEmpty()) TaskSection(subTasks.tasks, store, limit = InlineWork) { showAll = WorkKind.TASKS }
                if (calls.isNotEmpty()) {
                    val running = remember(calls) { calls.count(::isRunningSession) }
                    PaneSection(
                        title = stringResource(Res.string.details_calls),
                        figure = callUnavailable ?: if (running > 0) stringResource(Res.string.details_running_of, running, calls.size) else calls.size.toString(),
                    ) {
                        calls.take(InlineWork).forEach { call ->
                            CalledSessionRow(call, agentServer, callMembers, callUnavailable == null, onOpenCall)
                        }
                        if (calls.size > InlineWork) PaneRow(
                            title = stringResource(Res.string.details_all, calls.size),
                            chevron = true,
                            onClick = { showAll = WorkKind.CALLS },
                        )
                    }
                }

                val outputItems = outputs?.items.orEmpty()
                if (!quickChat && !inAssistant && outputItems.isNotEmpty()) {
                    val totalOutputs = outputs?.total?.toInt() ?: outputItems.size
                    val colors = LocalRiffetColors.current
                    val diffStyle = LocalRiffetTypography.current.caption.copy(fontFeatureSettings = "tnum")
                    PaneSection(stringResource(Res.string.session_outputs), figure = totalOutputs.toString()) {
                        outputItems.take(5).forEach { file ->
                            val fileName = file.path.substringAfterLast('/')
                            val parent = file.path.substringBeforeLast('/', "").ifEmpty { null }
                            val hasDiff = file.added > 0 || file.removed > 0
                            PaneRow(
                                title = fileName,
                                subtitle = parent,
                                subtitleMono = true,
                                leading = { PaneIcon(RiffetIcons.FileText) },
                                value = if (hasDiff) null else file.status?.takeIf { it.isNotEmpty() },
                                trailing = if (hasDiff) ({
                                    val stats = buildAnnotatedString {
                                        if (file.added > 0) withStyle(SpanStyle(color = colors.success)) { append("+${file.added}") }
                                        if (file.removed > 0) {
                                            if (length > 0) append(" ")
                                            withStyle(SpanStyle(color = colors.danger)) { append("−${file.removed}") }
                                        }
                                    }
                                    Text(stats, style = diffStyle, maxLines = 1, softWrap = false)
                                }) else null,
                                onClick = {
                                    if (api != null && file.hasSnapshotDiff == true) outputPath = file.path
                                    else if (onOpenFile != null) onOpenFile(file.path, null)
                                    else onOpenGit?.invoke()
                                },
                            )
                        }
                        if (totalOutputs > 5 && onOpenGit != null) {
                            PaneRow(
                                title = stringResource(Res.string.session_outputs_more, totalOutputs),
                                tone = colors.accent,
                                chevron = true,
                                onClick = onOpenGit,
                            )
                        }
                    }
                }

                if (sessionMarks.isNotEmpty()) {
                    val clipboard = androidx.compose.ui.platform.LocalClipboardManager.current
                    val copiedLabel = stringResource(Res.string.plugin_copied)
                    PaneSection(stringResource(Res.string.session_marks), figure = sessionMarks.size.toString()) {
                        sessionMarks.take(5).forEach { mark ->
                            val snippet = mark.snapshot.text.lineSequence().firstOrNull { it.isNotBlank() }?.trim().orEmpty()
                            PaneRow(
                                title = snippet.ifEmpty { mark.snapshot.sessionTitle },
                                subtitle = mark.note?.takeIf { it.isNotBlank() },
                                leading = { PaneIcon(RiffetIcons.Bookmark) },
                                onClick = {
                                    clipboard.setText(androidx.compose.ui.text.AnnotatedString(mark.snapshot.text))
                                    snackbar?.show(copiedLabel)
                                },
                            )
                        }
                    }
                }

                if (runtimeControl != null) {
                    PaneGap()
                    PaneSection {
                        val accent = LocalRiffetColors.current.accent
                        runtimeControl.actions.orEmpty().forEach { action ->
                            PaneRow(
                                title = localizedAppearanceTitle(action.label),
                                subtitle = action.hint?.let { localizedAppearanceTitle(it) }?.takeIf { it.isNotEmpty() },
                                leading = { PaneIcon(RiffetIcons.Puzzle, accent) },
                                tone = accent,
                                enabled = controller != null && !runtimePending && action.disabled != true,
                            ) { controller?.runRuntimeAction(action, runtimeControl.revision) }
                        }
                    }
                }

                if (member != null) {
                    riffet.ui.team.MemberPaneFacts(member, store, model = modelName, approval = approvalName)
                } else {
                    val branch = project?.worktree?.branch?.removePrefix("refs/heads/")?.takeIf { it.isNotBlank() }
                    val workspace = project?.takeIf { !quickChat && !inAssistant }
                    val tags = current.tags.takeIf { it.isNotEmpty() && !inAssistant }
                    val shownContext = context?.takeUnless { quickChat }
                    if (task != null || workspace != null || approvalName != null || tags != null || shownContext != null) PaneSection(stringResource(Res.string.session_details)) {
                        task?.let { item ->
                            PaneRow(
                                title = stringResource(Res.string.timeline_task_number, item.number.toInt()),
                                leading = { PaneIcon(RiffetIcons.ListTodo) },
                                value = stringResource(taskStatusLabel(item.status)),
                                chevron = true,
                                enabled = api != null && !taskStatusBusy,
                                onClick = { taskStatusOpen = true },
                            )
                        }
                        workspace?.let {
                            PaneRow(
                                title = if (it.worktree != null) stringResource(Res.string.session_project_with_worktree, it.name) else it.name,
                                // Monospace only for what is code: the branch and the path.
                                subtitle = listOfNotNull(branch, tildePath(it.cwd)).joinToString(" · "),
                                subtitleMono = true,
                                leading = { PaneIcon(RiffetIcons.Folder) },
                            )
                        }
                        shownContext?.let { usage ->
                            PaneRow(
                                title = stringResource(Res.string.session_context),
                                leading = { riffet.ui.pickers.ContextGlyph(usage = usage, size = 18.dp) },
                                value = "${riffet.ui.pickers.percentOf(usage)}%",
                                onClick = { contextOpen = true },
                            )
                        }
                        approvalName?.let { PaneRow(stringResource(Res.string.session_permission), leading = { PaneIcon(RiffetIcons.Shield) }, value = it) }
                        tags?.let { PaneRow(stringResource(Res.string.session_tags), leading = { PaneIcon(RiffetIcons.Tag) }, value = it.joinToString(stringResource(Res.string.session_tag_separator))) }
                    }
                }

                val now = riffet.ui.timeline.rememberTickingNow(active = true)
                val created = relativeTimeAgo(current.createdAt, now)
                val active = relativeTimeAgo(activityAt(current), now)
                if (created != null) PaneFootnote(
                    if (active != null) stringResource(Res.string.details_created_active, created, active) else stringResource(Res.string.details_created, created),
                )
                PaneEnd()
            }
        }
    }

    if (contextOpen && context != null) {
        val compact = riffet.ui.composer.compactPrompt(detail?.capabilities, null)
        val canCompact = current.archivedAt == null && current.terminalHold == null && !quickChat && connection is RiffetConnectionState.Live
        riffet.ui.pickers.ContextBreakdownSheet(
            usage = context!!,
            onDismiss = { contextOpen = false },
            onCompact = if (canCompact && compact != null) ({
                terminalScope.launch { store.enqueueCompaction(current, compact) }
            }) else null,
        )
    }

    if (moreOpen) {
        val runs by store.runs.collectAsState()
        val interaction by store.interaction.collectAsState()
        val conversation = conversationStatus(
            session = current,
            status = status,
            connection = connection,
            runs = runs,
            interaction = interaction,
            reopening = resumingCli,
            supportsTerminal = supportsNativeTerminal(detail?.capabilities, current.backendId ?: NativeBackendId.CURSOR),
            requiresLiveTerminal = detail?.capabilities?.requiresLiveTerminal == true,
        )
        val canReopenCli = api != null && !quickChat && !conversation.live && !conversation.archived &&
            !conversation.starting && conversation.connectionNotice == null &&
            detail?.capabilities?.supportsResume == true
        val reopenCli: () -> Unit = {
            if (api != null && !resumingCli) {
                resumingCli = true
                terminalScope.launch {
                    try {
                        val stored = current.model
                        val catalogList = detail?.catalog.orEmpty()
                        if (!stored.isNullOrBlank() && catalogList.isNotEmpty() && current.archivedAt == null) {
                            val resolved = riffet.ui.pickers.resolveModelSelection(catalogList, stored)
                            val normalized = riffet.ui.pickers.catalogSelection(catalogList, resolved.model, resolved.params)
                            if (normalized.isNotBlank() && normalized != stored) {
                                try {
                                    api.forServer(api.serverOf(current.id)).nativeSetModel(current.id, normalized)
                                } catch (cancelled: CancellationException) {
                                    throw cancelled
                                } catch (_: Throwable) {
                                    // Non-fatal: let resumeSelected proceed with the existing model.
                                }
                            }
                        }
                        store.resumeSelected(current.id)
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (failure: Throwable) {
                        snackbar?.show(failure.message?.takeIf { it.isNotBlank() } ?: resumeFailed)
                    } finally {
                        resumingCli = false
                    }
                }
            }
        }
        val canResume = api != null && current.nativeSessionId != null && current.terminalHold == null && current.archivedAt == null && !quickChat && !inAssistant
        val editable = writeBlocked == null && !writeBusy
        val now = platformNowMillis()
        val meta = listOfNotNull(
            member?.member?.name ?: agentLabel,
            project?.name?.takeIf { !inAssistant },
            relativeTimeAgo(activityAt(current), now),
        ).joinToString(" · ")
        PaneMoreSheet(
            title = current.shownTitle,
            meta = meta,
            mark = { if (member != null) riffet.ui.team.MemberAvatar(member.member, SidePaneSheetMark.dp) else AgentGlyph(backendWire, SidePaneSheetMark.dp) },
            onDismiss = { moreOpen = false },
        ) { act ->
            if (api != null) {
                SheetActionRow(stringResource(Res.string.scheduled_messages_entry), RiffetIcons.Clock,
                    enabled = connection is RiffetConnectionState.Live, onClick = { act { scheduledMessages = true } })
            }
            if (task != null && api != null) {
                TaskStatusActionRow(task = task, enabled = !taskStatusBusy, onClick = { act { taskStatusOpen = true } })
            }
            if (!inAssistant) {
                val pinned = current.pinnedAt != null
                SheetActionRow(stringResource(Res.string.session_rename), RiffetIcons.Pencil, enabled = editable, onClick = { act(onRename) })
                SheetActionRow(stringResource(if (pinned) Res.string.session_unpin else Res.string.session_pin),
                    if (pinned) RiffetIcons.PinOff else RiffetIcons.Pin, enabled = editable,
                    onClick = { act { controller?.update(SessionUpdate(pinned = !pinned)) } })
            }
            val archived = current.archivedAt != null
            SheetActionRow(stringResource(if (archived) Res.string.session_restore else Res.string.session_archive),
                if (archived) RiffetIcons.ArchiveRestore else RiffetIcons.Archive,
                // Restoring is how an archived session becomes writable again.
                enabled = editable || archived,
                onClick = { act { controller?.update(SessionUpdate(archived = !archived)) } })
            if (canReopenCli) SheetActionRow(stringResource(Res.string.session_resume), RiffetIcons.Refresh, enabled = !resumingCli && writeBlocked == null, onClick = { act(reopenCli) })
            if (canResume) SheetActionRow(stringResource(Res.string.session_resume_title), RiffetIcons.SquareTerminal, onClick = { act { resumeOpen = true } })
            if (member != null) {
                riffet.ui.team.MemberSettingsRows(member, act)
                // A member's tiles are its own; the conversation's destinations are here instead.
                tools.forEach { tool -> SheetActionRow(tool.label, tool.icon, enabled = tool.enabled, onClick = { act(tool.onClick) }) }
                riffet.ui.team.MemberDeleteRow(member, act) { deletingMember = true }
            } else {
                // Fork/handoff start another conversation; the assistant's and archived ones do not offer them (web parity).
                if (api != null && !inAssistant && current.archivedAt == null) {
                    PaneSheetGap()
                    SheetActionRow(
                        stringResource(Res.string.fork_handoff_fork_entry), RiffetIcons.Branch,
                        onClick = { act { forkHandoff = ForkHandoffMode.FORK } },
                    )
                    // An already handed-off conversation keeps no second handoff entry.
                    if (current.handedOffTo == null) {
                        SheetActionRow(
                            stringResource(Res.string.fork_handoff_handoff_entry), RiffetIcons.ArrowRightLeft,
                            onClick = { act { forkHandoff = ForkHandoffMode.HANDOFF } },
                        )
                    }
                    SheetActionRow(
                        stringResource(Res.string.fork_handoff_share_entry), RiffetIcons.ExternalLink,
                        onClick = { act { sharing = true } },
                    )
                }
                if (onDelete != null) {
                    PaneSheetGap()
                    SheetActionRow(stringResource(Res.string.session_delete_menu), RiffetIcons.Trash, danger = true, enabled = !deleteBusy, onClick = { act(onDelete) })
                }
            }
        }
    }
    if (taskStatusOpen && task != null) {
        TaskStatusSheet(
            task = task, api = remember(api, agentServer) { api?.forServer(agentServer) },
            projectName = { id -> listState.projects.find { it.id == id }?.name },
            onDismiss = { taskStatusOpen = false },
            onSelect = { nextStatus ->
                if (nextStatus != task.status && !taskStatusBusy) {
                    taskStatusBusy = true
                    terminalScope.launch {
                        try {
                            store.updateWorkItemStatus(task.id, nextStatus)
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (failure: Throwable) {
                            snackbar?.show(failure.message?.takeIf { it.isNotBlank() } ?: operationFailed)
                        } finally {
                            taskStatusBusy = false
                        }
                    }
                }
            },
        )
    }
    if (member != null) riffet.ui.team.MemberDeleteDialog(member, deletingMember) { deletingMember = false }
    if (resumeOpen && api != null) TerminalResumeDialog(api = api, sessionId = current.id, onDismiss = { resumeOpen = false })
    if ((sharing || scheduledMessages) && api != null) {
        val target = remember(api, current.id, agentServer) { api.forServer(agentServer.ifEmpty { api.serverOf(current.id) }) }
        androidx.compose.runtime.key(target, current.id) {
            if (sharing) SessionShareSheet(target, current.id, current.title, onDismiss = { sharing = false })
            if (scheduledMessages) riffet.ui.composer.ScheduledMessagesSheet(target, current.id) { scheduledMessages = false }
        }
    }
    forkHandoff?.let { mode ->
        val actionApi = api
        if (actionApi != null) {
            ForkHandoffSheet(
                api = actionApi,
                serverId = agentServer.ifEmpty { actionApi.serverOf(current.id) },
                session = current,
                mode = mode,
                working = running,
                onDismiss = { forkHandoff = null },
                // Reuse the call-session route: the host closes the drawer and opens the created conversation.
                onLaunched = { launched ->
                    forkHandoff = null
                    store.applySession(launched)
                    onOpenCall(launched)
                },
            )
        }
    }

    outputPath?.let { path ->
        if (api != null) SessionOutputSheet(
            api = api, sessionId = session.id, path = path,
            onDismiss = { outputPath = null },
            onOpenGit = onOpenGit,
            onOpenFile = onOpenFile,
        )
    }
}

@Composable
private fun SessionOutputSheet(
    api: RiffetApi,
    sessionId: String,
    path: String,
    onDismiss: () -> Unit,
    onOpenGit: (() -> Unit)?,
    onOpenFile: ((String, Int?) -> Unit)?,
) {
    val response by produceState<Result<SessionOutputDiff?>?>(null, api, sessionId, path) {
        value = try {
            Result.success(api.sessionOutputDiff(sessionId, path))
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            Result.failure(failure)
        }
    }
    val diff = response?.getOrNull()
    val segments = diff?.displaySegments.orEmpty()
    var index by remember(api, sessionId, path) { mutableStateOf(0) }
    val segment = segments.getOrNull(index)
    PaneMoreSheet(
        title = path.substringAfterLast('/'),
        meta = path.substringBeforeLast('/', "").ifBlank { null },
        mark = { PaneIcon(RiffetIcons.FileText) },
        onDismiss = onDismiss,
    ) { act ->
        if (segments.size > 1) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                RiffetTextButton(onClick = { index-- }, enabled = index > 0) { Text(stringResource(Res.string.session_find_previous)) }
                Text("${index + 1} / ${segments.size}", style = LocalRiffetTypography.current.caption)
                RiffetTextButton(onClick = { index++ }, enabled = index + 1 < segments.size) { Text(stringResource(Res.string.session_find_next)) }
            }
        }
        val before = segment?.before
        val after = segment?.after
        when {
            response == null -> Spinner()
            segment?.binary == true -> PaneRow(title = stringResource(Res.string.git_binary))
            before != null && after != null -> DiffBlock(path, before, after, 0, 0) { selectedPath, line ->
                onOpenFile?.let { act { it(selectedPath, line) } }
            }
            else -> PaneRow(title = stringResource(Res.string.git_diff_failed))
        }
        if (diff?.incomplete == true && before != null) {
            PaneRow(title = stringResource(Res.string.session_output_partial))
        }
        if (onOpenGit != null) {
            PaneRow(title = stringResource(Res.string.session_changes), chevron = true, onClick = { act(onOpenGit) })
        } else if (onOpenFile != null && segment == null && response != null) {
            PaneRow(title = stringResource(Res.string.session_files), chevron = true, onClick = { act { onOpenFile(path, null) } })
        }
    }
}

/** The head's mark for a conversation: the Agent's own, with a small turning arc on its lower right while it runs. */
/*
 * The three values the details pane and the session screen both need, so the sidebar and the
 * composer can never disagree about what is writable or what the current model is called. They were
 * inline in `SessionScreen` until the details became a pane of its own.
 */

/** Every reason a write is unavailable, in one place so each control states the same thing. */
@Composable
internal fun detailWriteBlocked(api: RiffetApi?, detail: SessionDetailState?, session: Session): String? = when {
    api == null || detail == null -> stringResource(Res.string.session_write_no_api)
    session.archivedAt != null -> stringResource(Res.string.session_write_archived)
    else -> null
}

/** The catalog's own name for the model, falling back to the raw id it was configured with. */
internal fun detailModelLabel(detail: SessionDetailState?, session: Session): String =
    modelLabel(detail?.catalog.orEmpty(), session.model).ifEmpty { session.model.orEmpty() }

/** The backend's own label for the approval mode, resolved from the catalog it reported. */
internal fun detailApprovalLabel(detail: SessionDetailState?, session: Session, fallback: String): String? =
    session.approval?.let { id -> detail?.capabilities?.permissions?.let { optionLabelOf(it, id, fallback) } ?: id }


/** How many work items the first level lists before 「全部 N 个」. */
private const val InlineWork = 3

private enum class WorkKind(val title: StringResource) {
    SUBAGENTS(Res.string.details_subagents), TASKS(Res.string.details_tasks), CALLS(Res.string.details_calls),
}

@Composable
private fun CalledSessionRow(call: Session, serverId: String, members: List<AgentMember>, enabled: Boolean, onOpen: (Session) -> Unit) {
    val member = members.firstOrNull { it.id == call.agentMemberId }
    val name = member?.name ?: riffet.ui.agents.agentName(call.agent, serverId)
    val size = LocalInterfaceStyle.current.metrics.smallIconSize
    val waiting = needsYou(call)
    val running = isRunningSession(call)
    val failed = call.state == SessionState.FAILED
    PaneRow(
        title = call.shownTitle,
        titleLines = 2,
        subtitle = name,
        leading = {
            when {
                enabled && waiting -> StatusDot(LocalRiffetColors.current.warning, size / 2)
                enabled && running -> PaneStatusMark(PaneStatus.RUNNING)
                failed -> PaneStatusMark(PaneStatus.FAILED)
                member != null -> riffet.ui.team.MemberAvatar(member, size)
                else -> AgentGlyph(call.agent, size, serverId = serverId)
            }
        },
        value = when {
            !enabled -> null
            waiting -> stringResource(Res.string.session_waiting_for_you)
            running -> stringResource(Res.string.session_state_running)
            failed -> stringResource(Res.string.session_failed)
            else -> null
        },
        enabled = enabled,
        onClick = { onOpen(call) },
    )
}

/** The pane's work lists: the subagents, and the live background tasks that are not one of them. */
private class SubTasks(
    val subagents: List<SubagentEntry>,
    val activities: List<NativeActivity>,
) {
    val tasks: List<NativeActivity> = subagents.mapTo(HashSet()) { it.toolCallId }.let { owned ->
        activities.filter { it.toolCallId !in owned }
    }
}

/**
 * The store already publishes projected items with tool updates merged. The drawer only needs
 * subagent metadata, not another copy of the transcript's grouping and layout. Derive that metadata
 * off the UI thread, and collect only while the drawer is composed.
 */
@Composable
private fun rememberSubTasks(store: SessionStore, session: Session): SubTasks {
    // The window holds only the newest rows: a child spawned before it is named by the conversation's lanes.
    val partial = store.history.collectAsState().value?.hasMore == true
    LaunchedEffect(store, session.id, partial) { if (partial) store.refreshSubagentLanes() }
    val tasks by produceState(SubTasks(emptyList(), emptyList()), store, session.id) {
        value = SubTasks(emptyList(), emptyList())
        combine(store.timeline, store.subagents, store.status, store.subagentLanes) { timeline, stored, status, lanes ->
            val activities = activityDock(status?.activity, timelineActivities(timeline)).tasks
            val loaded = subagentEntries(timeline, stored)
            val earlier = lanes?.takeIf { it.sessionId == session.id }?.let { earlierSubagents(loaded, it.lanes, activities) }.orEmpty()
            // Keep the activity's stop capability on its single, retained subagent row.
            SubTasks(loaded + earlier, activities)
        }.flowOn(Dispatchers.Default).collect { value = it }
    }
    return tasks
}

/**
 * The children [lanes] names that the window does not, after the window's own (they started before it).
 * The lanes carry no times, so these keep the server's order; one still working has an activity.
 */
private fun earlierSubagents(loaded: List<SubagentEntry>, lanes: List<SessionLane>, activities: List<NativeActivity>): List<SubagentEntry> {
    val known = loaded.mapTo(HashSet()) { it.toolCallId }
    val working = activities.mapNotNullTo(HashSet()) { it.toolCallId }
    return lanes.mapNotNull { lane ->
        val id = lane.lane.removePrefix("sub:").takeIf { it.isNotBlank() } ?: lane.toolCallId?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
        if (id in known) return@mapNotNull null
        known += id
        val type = lane.subagentType?.trim()?.takeIf { it.isNotEmpty() }
        val name = lane.title?.trim()?.takeIf { it.isNotEmpty() } ?: type ?: "subagent"
        val isRunning = id in working || (lane.toolCallId != null && lane.toolCallId in working)
        SubagentEntry(id, name, detail = type?.takeIf { it != name }, state = if (isRunning) SubagentState.RUNNING else SubagentState.DONE)
    }
}

/** A running task the reader asked to stop, named in the confirmation. */
private class StopRequest(val task: NativeActivity, val name: String)

@Composable
private fun StopTaskDialog(request: StopRequest?, store: SessionStore, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    request ?: return
    ConfirmDialog(
        title = stringResource(Res.string.details_stop_title, request.name),
        message = activityView(request.task).stopWarning,
        confirmLabel = stringResource(Res.string.session_stop),
        danger = true,
        onDismiss = onDismiss,
        onConfirm = { onDismiss(); scope.launch { store.stopActivity(request.task.id) } },
    )
}

/** The one trailing control of a running item; the caller confirms before stopping. */
@Composable
private fun StopButton(onClick: () -> Unit) {
    val metrics = LocalInterfaceStyle.current.metrics
    RiffetTextButton(
        onClick = onClick,
        danger = true,
        contentPadding = PaddingValues(horizontal = metrics.controlInset / 2),
    ) {
        Text(stringResource(Res.string.session_stop), maxLines = 1, softWrap = false)
    }
}

/**
 * 子 Agent: most recently activated first, each opening its transcript. With a [limit] (the panel's first level), the
 * first few under a labelled block, each with its state in front and how long it has run at the end; a running one
 * stops on a long press, after a confirmation; then a 「全部 N 个」 row ([onAll]). Without, all of them with their
 * detail and a visible stop control (the second level).
 */
@Composable
private fun SubagentSection(tasks: SubTasks, store: SessionStore, onOpen: ((SubagentEntry) -> Unit)?, limit: Int?, onAll: () -> Unit) {
    val stopping by store.stoppingActivities.collectAsState()
    val byTool = remember(tasks.activities) { tasks.activities.associateBy { it.toolCallId } }
    var confirming by remember { mutableStateOf<StopRequest?>(null) }
    val now = rememberTickingNow(active = tasks.activities.isNotEmpty())
    val all = tasks.subagents
    val running = all.count { it.state == SubagentState.RUNNING }
    val shown = if (limit != null) all.take(limit) else all
    val stopLabel = stringResource(Res.string.session_stop)
    PaneSection(
        title = if (limit != null) stringResource(Res.string.details_subagents) else null,
        figure = if (limit == null) null else if (running > 0) stringResource(Res.string.details_running_of, running, all.size) else all.size.toString(),
    ) {
        shown.forEach { entry ->
            val task = byTool[entry.toolCallId]
            val view = task?.let { activityView(it, stopping = it.id in stopping, nowMillis = now) }
            val stop = if (task != null && view?.canStop == true) ({ confirming = StopRequest(task, entry.name) }) else null
            PaneRow(
                title = entry.name,
                titleLines = 2,
                subtitle = if (limit == null) entry.detail?.takeIf { it.isNotBlank() } else null,
                leading = {
                    PaneStatusMark(when (entry.state) {
                        SubagentState.RUNNING -> PaneStatus.RUNNING
                        SubagentState.FAILED -> PaneStatus.FAILED
                        SubagentState.DONE, SubagentState.UNKNOWN -> PaneStatus.DONE
                    })
                },
                value = (if (limit != null) task?.let { activityElapsedMs(it, now) }?.let(::activityDuration) else view?.stats).takeIf { stop == null || limit != null },
                trailing = if (limit == null && stop != null) ({ StopButton(stop) }) else null,
                onLongClick = if (limit != null) stop else null,
                onLongClickLabel = stopLabel.takeIf { limit != null && stop != null },
                onClick = onOpen?.let { { it(entry) } },
            )
        }
        if (limit != null && all.size > limit) PaneRow(stringResource(Res.string.details_all, all.size), chevron = true, onClick = onAll)
    }
    StopTaskDialog(confirming, store) { confirming = null }
}

/** 后台任务: what each runs and for how long; the first few (stopped on a long press) or all (with a stop control), as [SubagentSection]. */
@Composable
private fun TaskSection(tasks: List<NativeActivity>, store: SessionStore, limit: Int?, onAll: () -> Unit) {
    val stopping by store.stoppingActivities.collectAsState()
    var confirming by remember { mutableStateOf<StopRequest?>(null) }
    val now = rememberTickingNow(active = true)
    val shown = if (limit != null) tasks.take(limit) else tasks
    val stopLabel = stringResource(Res.string.session_stop)
    PaneSection(
        title = if (limit != null) stringResource(Res.string.details_tasks) else null,
        figure = if (limit != null) tasks.size.toString() else null,
    ) {
        shown.forEach { task ->
            val view = activityView(task, stopping = task.id in stopping, nowMillis = now)
            val name = view.subject ?: view.label
            val stop = if (view.canStop) ({ confirming = StopRequest(task, name) }) else null
            PaneRow(
                title = name,
                subtitle = view.stats,
                leading = { PaneStatusMark(PaneStatus.RUNNING) },
                trailing = if (limit == null && stop != null) ({ StopButton(stop) }) else null,
                onLongClick = if (limit != null) stop else null,
                onLongClickLabel = stopLabel.takeIf { limit != null && stop != null },
            )
        }
        if (limit != null && tasks.size > limit) PaneRow(stringResource(Res.string.details_all, tasks.size), chevron = true, onClick = onAll)
    }
    StopTaskDialog(confirming, store) { confirming = null }
}

/** The header's status dot: only the states worth a mark get a colour. */
@Composable
internal fun SessionStateDot(state: SessionState) {
    val colors = LocalRiffetColors.current
    val tint = when (state) {
        SessionState.RUNNING, SessionState.STARTING -> colors.accent
        SessionState.WAITING, SessionState.CANCELLING -> colors.warning
        SessionState.FAILED -> colors.danger
        else -> null
    }
    if (tint != null) StatusDot(color = tint, size = 7.dp)
}

@Composable
private fun stateLabel(state: SessionState): Pair<String?, Boolean> = when (state) {
    SessionState.RUNNING -> stringResource(Res.string.session_state_running) to true
    SessionState.STARTING -> stringResource(Res.string.session_state_starting) to true
    SessionState.WAITING -> stringResource(Res.string.session_waiting_for_you) to true
    SessionState.CANCELLING -> stringResource(Res.string.session_state_cancelling) to true
    SessionState.FAILED -> stringResource(Res.string.session_failed) to true
    SessionState.INTERRUPTED -> stringResource(Res.string.session_state_interrupted) to false
    SessionState.ARCHIVED -> stringResource(Res.string.session_archived) to false
    SessionState.IDLE -> stringResource(Res.string.session_state_idle) to false
}

@Composable
internal fun backendName(id: NativeBackendId?): String = when (id) {
    NativeBackendId.CODEX -> "Codex"
    NativeBackendId.CLAUDE -> "Claude Code"
    NativeBackendId.DSH -> "DSH"
    NativeBackendId.DROID -> "Droid"
    NativeBackendId.TRAEX -> "TRAE"
    NativeBackendId.PI -> "pi"
    NativeBackendId.ANTIGRAVITY -> "Antigravity"
    NativeBackendId.CHAT -> stringResource(Res.string.session_quick_chat)
    NativeBackendId.CURSOR, null -> "Cursor"
}

private val HOME_PREFIX_PATTERN = Regex("^/(?:Users|home)/[^/]+")

private fun tildePath(path: String): String =
    HOME_PREFIX_PATTERN.replace(path, "~")
