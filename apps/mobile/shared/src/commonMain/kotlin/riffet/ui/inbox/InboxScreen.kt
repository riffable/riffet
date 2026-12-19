package riffet.ui.inbox

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.isSpecified
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentMember
import riffet.contracts.Session
import riffet.contracts.SessionQuestion
import riffet.contracts.SessionState
import riffet.theme.RiffetColors
import riffet.ui.design.AgentAvatar
import riffet.ui.design.AvatarStatus
import riffet.ui.design.ChipItem
import riffet.ui.design.ChipRow
import riffet.ui.design.EmptyState
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.Notice
import riffet.ui.design.NoticeKind
import riffet.ui.design.ObjectRowHeight
import riffet.ui.design.RiffetMaterialSourceContent
import riffet.ui.design.RiffetProgressIndicator
import riffet.ui.design.RiffetSearchField
import riffet.ui.design.RiffetTextButton
import riffet.ui.design.SearchReveal
import riffet.ui.design.agentMarkTint
import riffet.ui.design.rememberSearchRevealState
import riffet.ui.design.riffetMaterialSource
import riffet.ui.home.serverBadgeFor
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.page.PageBarAction
import riffet.ui.page.PageTopBar
import riffet.ui.page.RiffetPageScaffold
import riffet.ui.page.SearchRevealAction
import riffet.ui.page.plus
import riffet.ui.pickers.RiffetDropdownMenu
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.plugins.PluginDirectoryState
import riffet.ui.plugins.PluginMark
import riffet.ui.plugins.ServerApproval
import riffet.ui.plugins.shownTitle
import riffet.ui.sessionlist.activityAt
import riffet.ui.sessionlist.relativeTimeLabel
import riffet.ui.state.INBOX_PAGE_SIZE
import riffet.ui.state.InboxEntry
import riffet.ui.state.InboxFilter
import riffet.ui.state.InboxStore
import riffet.ui.state.SessionListState
import riffet.ui.state.SessionStore
import riffet.ui.state.buildInboxSnapshot
import riffet.ui.team.MemberAvatar
import riffet.ui.theme.EmphasisWeight
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.collectAsStateWhileShown
import riffet.ui.timeline.rememberTickingNow
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.inbox_delete
import riffet_mobile.shared.generated.resources.inbox_empty_pending
import riffet_mobile.shared.generated.resources.inbox_empty_search
import riffet_mobile.shared.generated.resources.inbox_empty_title
import riffet_mobile.shared.generated.resources.inbox_filter_all
import riffet_mobile.shared.generated.resources.inbox_filter_pending
import riffet_mobile.shared.generated.resources.inbox_kind_approval
import riffet_mobile.shared.generated.resources.inbox_kind_done
import riffet_mobile.shared.generated.resources.inbox_kind_interrupted
import riffet_mobile.shared.generated.resources.inbox_kind_question
import riffet_mobile.shared.generated.resources.inbox_kind_review
import riffet_mobile.shared.generated.resources.inbox_mark_all_read
import riffet_mobile.shared.generated.resources.inbox_mark_read
import riffet_mobile.shared.generated.resources.inbox_search_placeholder
import riffet_mobile.shared.generated.resources.inbox_section_action
import riffet_mobile.shared.generated.resources.inbox_section_updates
import riffet_mobile.shared.generated.resources.inbox_source_agent
import riffet_mobile.shared.generated.resources.inbox_source_session
import riffet_mobile.shared.generated.resources.inbox_source_wakeup
import riffet_mobile.shared.generated.resources.inbox_tab
import riffet_mobile.shared.generated.resources.inbox_view_all
import riffet_mobile.shared.generated.resources.session_clear_search
import riffet_mobile.shared.generated.resources.session_display_options
import riffet_mobile.shared.generated.resources.session_failed
import riffet_mobile.shared.generated.resources.session_retry
import riffet_mobile.shared.generated.resources.session_waiting_for_you

private val EmptyPluginsFlow = MutableStateFlow(PluginDirectoryState())

/**
 * Full-page mobile Inbox pushed from the left drawer (or tablet sidebar):
 * mirrors [riffet.ui.sessionlist.SessionRow]'s crisp unboxed `SessionMark` / `MemberAvatar` / `PluginMark`,
 * Gmail/Douyin 2-3 line hierarchy, zero dividers, two clear filters (`未处理` / `全部`), swipe-to-triage,
 * and native bottom quick-reply / detail sheets.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun InboxScreen(
    store: SessionStore,
    inbox: InboxStore,
    onBack: () -> Unit,
    onOpenSession: (Session) -> Unit,
    onOpenSessionById: (String) -> Unit,
    onOpenApproval: (ServerApproval) -> Unit,
) {
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    val coroutineScope = rememberCoroutineScope()

    val list by store.list.collectAsStateWhileShown()
    val inboxState by inbox.state.collectAsStateWhileShown()
    val hub = riffet.ui.agents.LocalPluginHub.current
    val approvals by remember(hub) { hub?.allApprovals ?: MutableStateFlow(emptyList()) }.collectAsStateWhileShown()

    var filterName by rememberSaveable { mutableStateOf(InboxFilter.PENDING.name) }
    val filter = remember(filterName) { InboxFilter.entries.firstOrNull { it.name == filterName } ?: InboxFilter.PENDING }
    var query by rememberSaveable { mutableStateOf("") }
    var searchFocused by remember { mutableStateOf(false) }
    var requestSearchFocus by remember { mutableStateOf(false) }
    var menuOpen by remember { mutableStateOf(false) }
    var activeQuestionId by rememberSaveable { mutableStateOf<String?>(null) }
    var activeNoticeId by rememberSaveable { mutableStateOf<String?>(null) }

    val listState = rememberLazyListState()
    val searchReveal = rememberSearchRevealState(listState, pinned = searchFocused || requestSearchFocus || query.isNotEmpty())
    val now = rememberTickingNow(active = true, intervalMillis = 60_000L)

    LaunchedEffect(inbox) { inbox.ensureLoaded() }

    val snapshot = remember(list, inboxState, approvals, filter, query, now) {
        buildInboxSnapshot(list, inboxState, approvals, filter, query, nowMillis = now)
    }
    var visibleUpdates by rememberSaveable(filterName, query) { mutableIntStateOf(INBOX_PAGE_SIZE) }
    val shownUpdates = remember(snapshot.updateItems, visibleUpdates) { snapshot.updateItems.take(visibleUpdates) }
    val hasMoreUpdates = visibleUpdates < snapshot.updateItems.size

    LaunchedEffect(listState, hasMoreUpdates, snapshot.updateItems.size) {
        if (!hasMoreUpdates) return@LaunchedEffect
        snapshotFlow {
            val layout = listState.layoutInfo
            val lastVisible = layout.visibleItemsInfo.lastOrNull()?.index ?: 0
            lastVisible to layout.totalItemsCount
        }.collect { (lastVisible, total) ->
            if (total > 0 && lastVisible >= total - 5 && visibleUpdates < snapshot.updateItems.size) {
                visibleUpdates = (visibleUpdates + INBOX_PAGE_SIZE).coerceAtMost(snapshot.updateItems.size)
            }
        }
    }

    val pendingLabel = chipLabel(stringResource(Res.string.inbox_filter_pending), snapshot.pendingCount)
    val allLabel = stringResource(Res.string.inbox_filter_all)
    val chips = remember(pendingLabel, allLabel) {
        listOf(
            ChipItem(InboxFilter.PENDING.name, pendingLabel),
            ChipItem(InboxFilter.ALL.name, allLabel),
        )
    }

    val listEdge = metrics.pageInset
    val showSectionHeaders = snapshot.actionItems.isNotEmpty() && snapshot.updateItems.isNotEmpty()
    val canMarkAllRead = snapshot.unreadNoticeCount > 0 || snapshot.unseenSessionCount > 0

    RiffetPageScaffold(
        modifier = Modifier.fillMaxSize(),
        topBar = {
            PageTopBar(
                title = stringResource(Res.string.inbox_tab),
                onBack = onBack,
                actions = {
                    SearchRevealAction(searchReveal, stringResource(Res.string.inbox_search_placeholder), tint = colors.fg) {
                        coroutineScope.launch {
                            requestSearchFocus = true
                            listState.scrollToItem(0)
                        }
                    }
                    Box {
                        PageBarAction(RiffetIcons.Ellipsis, stringResource(Res.string.session_display_options), onClick = { menuOpen = true }, tint = colors.fg)
                        RiffetDropdownMenu(
                            expanded = menuOpen,
                            onDismissRequest = { menuOpen = false },
                            modifier = Modifier.widthIn(min = 180.dp, max = 260.dp),
                        ) {
                            RiffetMenuItem(
                                text = stringResource(Res.string.inbox_mark_all_read),
                                enabled = canMarkAllRead,
                                onClick = {
                                    menuOpen = false
                                    if (snapshot.unreadNoticeCount > 0) inbox.markAllNoticesRead()
                                    if (snapshot.unseenSessionCount > 0) {
                                        coroutineScope.launch {
                                            try {
                                                store.markAllSeen()
                                            } catch (cancellation: CancellationException) {
                                                throw cancellation
                                            } catch (_: Throwable) {
                                                // Error is reported by store.
                                            }
                                        }
                                    }
                                },
                            )
                        }
                    }
                },
            )
        },
    ) { chromeInsets ->
        PullToRefreshBox(
            isRefreshing = inboxState.loading && inboxState.loaded,
            onRefresh = {
                inbox.refresh()
                store.refresh()
                hub?.refreshAll()
            },
            modifier = Modifier.fillMaxSize(),
        ) {
            RiffetMaterialSourceContent {
                val contentPadding = remember(chromeInsets, metrics.controlInset) {
                    chromeInsets.plus(bottom = metrics.controlInset)
                }
                LazyColumn(
                    state = listState,
                    modifier = Modifier
                        .fillMaxSize()
                        .nestedScroll(searchReveal.connection)
                        .riffetMaterialSource(key = listState, enabled = riffet.ui.page.pageShowsGlass),
                    contentPadding = contentPadding,
                ) {
                    item(key = "inbox:search", contentType = "search") {
                        SearchReveal(searchReveal) {
                            RiffetSearchField(
                                reveal = { searchReveal.fraction },
                                query = query,
                                onQueryChange = { query = it },
                                placeholder = stringResource(Res.string.inbox_search_placeholder),
                                clearDescription = stringResource(Res.string.session_clear_search),
                                onFocusChange = { focused ->
                                    searchFocused = focused
                                    if (focused) requestSearchFocus = false
                                },
                                requestFocus = requestSearchFocus,
                                modifier = Modifier.padding(start = listEdge, end = listEdge, bottom = metrics.controlInset / 3),
                            )
                        }
                    }

                    item(key = "inbox:chips", contentType = "chips") {
                        ChipRow(
                            items = chips,
                            selected = filter.name,
                            onSelect = { filterName = it },
                            contentPadding = PaddingValues(
                                start = listEdge,
                                end = listEdge,
                                top = metrics.controlInset / 2,
                                bottom = metrics.controlInset / 2,
                            ),
                        )
                    }

                    if (inboxState.error != null) {
                        item(key = "inbox:error", contentType = "notice") {
                            Notice(
                                message = inboxState.error.orEmpty(),
                                kind = NoticeKind.ERROR,
                                action = stringResource(Res.string.session_retry),
                                onAction = { inbox.clearError(); inbox.refresh() },
                                maxLines = 3,
                                modifier = Modifier.padding(horizontal = listEdge, vertical = metrics.controlInset / 2),
                            )
                        }
                    }

                    when {
                        !inboxState.loaded && inboxState.loading && snapshot.isEmpty -> {
                            item(key = "inbox:loading", contentType = "empty") {
                                Box(Modifier.fillMaxWidth().padding(top = 64.dp), contentAlignment = Alignment.Center) {
                                    RiffetProgressIndicator(modifier = Modifier.size(metrics.iconSize), strokeWidth = 2.5.dp)
                                }
                            }
                        }

                        snapshot.isEmpty -> {
                            item(key = "inbox:empty", contentType = "empty") {
                                val hasHistory = snapshot.hasAllItems
                                val emptyTitle = when {
                                    query.isNotBlank() -> stringResource(Res.string.inbox_empty_search)
                                    filter == InboxFilter.PENDING && hasHistory -> stringResource(Res.string.inbox_empty_pending)
                                    else -> stringResource(Res.string.inbox_empty_title)
                                }
                                EmptyState(
                                    message = null,
                                    title = emptyTitle,
                                    icon = RiffetIcons.Inbox,
                                    fill = false,
                                    modifier = Modifier.padding(top = 56.dp),
                                    actions = if (query.isBlank() && filter == InboxFilter.PENDING && hasHistory) ({
                                        RiffetTextButton(onClick = { filterName = InboxFilter.ALL.name }) {
                                            Text(stringResource(Res.string.inbox_view_all))
                                        }
                                    }) else null,
                                )
                            }
                        }

                        else -> {
                            if (snapshot.actionItems.isNotEmpty()) {
                                if (showSectionHeaders) {
                                    item(key = "section:action", contentType = "section") {
                                        InboxSectionLabel(
                                            text = stringResource(Res.string.inbox_section_action),
                                            count = snapshot.actionItems.size,
                                            first = true,
                                        )
                                    }
                                }
                                items(snapshot.actionItems, key = { it.key }, contentType = { "row" }) { entry ->
                                    InboxActionRow(
                                        entry = entry,
                                        list = list,
                                        now = now,
                                        onOpenSession = onOpenSession,
                                        onOpenSessionById = onOpenSessionById,
                                        onOpenQuestion = { question -> activeQuestionId = question.id },
                                        onOpenApproval = onOpenApproval,
                                    )
                                }
                            }

                            if (snapshot.updateItems.isNotEmpty()) {
                                if (showSectionHeaders) {
                                    item(key = "section:updates", contentType = "section") {
                                        InboxSectionLabel(
                                            text = stringResource(Res.string.inbox_section_updates),
                                            count = snapshot.updateItems.size,
                                            first = snapshot.actionItems.isEmpty(),
                                        )
                                    }
                                }
                                items(shownUpdates, key = { it.key }, contentType = { "update-row" }) { entry ->
                                    when (entry) {
                                        is InboxEntry.Notice -> InboxNoticeSwipeRow(
                                            item = entry,
                                            now = now,
                                            onOpen = {
                                                val notice = entry.notice
                                                if (notice.readAt == null) {
                                                    if (notice.kind != "waiting" && notice.sessionId.isNotBlank()) {
                                                        inbox.markSessionNoticesRead(notice.sessionId)
                                                    } else {
                                                        inbox.markNoticeRead(notice.id)
                                                    }
                                                }
                                                if (notice.sessionId.isNotBlank()) onOpenSessionById(notice.sessionId)
                                                else activeNoticeId = notice.id
                                            },
                                            onMarkRead = { inbox.markNoticeRead(entry.notice.id) },
                                            onDelete = { inbox.deleteNotice(entry.notice.id) },
                                        )

                                        is InboxEntry.FailedSession -> InboxSessionUpdateRow(
                                            entry = entry.entry,
                                            list = list,
                                            now = now,
                                            statusWord = stringResource(
                                                if (entry.entry.session.state == SessionState.INTERRUPTED) Res.string.inbox_kind_interrupted
                                                else Res.string.session_failed,
                                            ),
                                            statusColor = if (entry.entry.session.state == SessionState.INTERRUPTED) colors.warning else colors.danger,
                                            preview = entry.entry.session.error?.lineSequence()?.firstOrNull { it.isNotBlank() }?.trim(),
                                            failedStatus = entry.entry.session.state == SessionState.FAILED,
                                            onOpen = { onOpenSession(entry.entry.session) },
                                        )

                                        is InboxEntry.CompletedSession -> InboxSessionUpdateRow(
                                            entry = entry.entry,
                                            list = list,
                                            now = now,
                                            statusWord = stringResource(Res.string.inbox_kind_done),
                                            statusColor = colors.fg3,
                                            preview = null,
                                            failedStatus = false,
                                            onOpen = { onOpenSession(entry.entry.session) },
                                        )

                                        else -> Unit
                                    }
                                }
                                if (hasMoreUpdates) {
                                    item(key = "inbox:more", contentType = "more") {
                                        Box(
                                            Modifier.fillMaxWidth().padding(vertical = metrics.rowPadding),
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            RiffetProgressIndicator(modifier = Modifier.size(metrics.smallIconSize), strokeWidth = 2.dp)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    val activeQuestion = activeQuestionId?.let { id -> inboxState.questions.firstOrNull { it.id == id } }
    if (activeQuestion != null) {
        QuestionQuickReplySheet(
            question = activeQuestion,
            busy = activeQuestion.id in inboxState.answeringQuestionIds,
            onDismiss = { activeQuestionId = null },
            onAnswer = { text ->
                inbox.answerQuestion(activeQuestion.id, text)
                activeQuestionId = null
            },
            onIgnore = {
                inbox.dismissQuestion(activeQuestion.id)
                activeQuestionId = null
            },
            onOpenSession = {
                val targetId = activeQuestion.sessionId
                activeQuestionId = null
                onOpenSessionById(targetId)
            },
        )
    }

    val activeNotice = activeNoticeId?.let { id -> inboxState.notices.firstOrNull { it.id == id } }
    if (activeNotice != null) {
        NoticeDetailSheet(
            notice = activeNotice,
            onDismiss = { activeNoticeId = null },
            onMarkRead = {
                inbox.markNoticeRead(activeNotice.id)
                activeNoticeId = null
            },
            onDelete = {
                inbox.deleteNotice(activeNotice.id)
                activeNoticeId = null
            },
        )
    }
}

private fun chipLabel(title: String, count: Int): String = if (count > 0) "$title $count" else title

@Composable
private fun InboxSectionLabel(text: String, count: Int, first: Boolean) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val top = if (first) metrics.controlInset / 2 else metrics.sectionGap + metrics.controlInset / 3
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = metrics.pageInset, end = metrics.pageInset, top = top, bottom = metrics.controlInset / 3),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = text,
            style = typography.footnote,
            color = colors.fg,
            fontWeight = EmphasisWeight,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Text(
            text = count.toString(),
            style = typography.caption.copy(fontFeatureSettings = "tnum"),
            color = colors.fg3,
            maxLines = 1,
        )
    }
}

@Composable
private fun InboxSessionUpdateRow(
    entry: riffet.ui.state.InboxSessionEntry,
    list: SessionListState,
    now: Long,
    statusWord: String,
    statusColor: Color,
    preview: String?,
    failedStatus: Boolean,
    onOpen: () -> Unit,
) {
    val colors = LocalRiffetColors.current
    val page = LocalRiffetSurfaces.current.page
    val session = entry.session
    val badge = remember(session.id, list) { serverBadgeFor(session.id, list) }
    val meta = listOfNotNull(
        entry.sourceLabel.takeIf { it.isNotBlank() },
        badge?.label,
    ).joinToString(" · ")
    InboxMessageRow(
        mark = {
            InboxSourceMark(
                member = entry.member,
                agent = session.agent,
                avatarStatus = if (failedStatus) AvatarStatus.FAILED else AvatarStatus.NONE,
                ring = page,
                serverId = entry.serverId,
                fallbackIcon = RiffetIcons.Message,
                fallbackTint = if (failedStatus) colors.danger else colors.fg2,
            )
        },
        primary = session.shownTitle,
        time = relativeTimeLabel(activityAt(session), now),
        badgeWord = statusWord,
        badgeColor = statusColor,
        secondary = meta,
        preview = preview,
        unread = true,
        showDot = true,
        onClick = onOpen,
    )
}

@Composable
private fun InboxActionRow(
    entry: InboxEntry,
    list: SessionListState,
    now: Long,
    onOpenSession: (Session) -> Unit,
    onOpenSessionById: (String) -> Unit,
    onOpenQuestion: (SessionQuestion) -> Unit,
    onOpenApproval: (ServerApproval) -> Unit,
) {
    val colors = LocalRiffetColors.current
    val page = LocalRiffetSurfaces.current.page
    when (entry) {
        is InboxEntry.WaitingSession -> {
            val session = entry.entry.session
            val badge = remember(session.id, list) { serverBadgeFor(session.id, list) }
            val meta = listOfNotNull(
                entry.entry.sourceLabel.takeIf { it.isNotBlank() },
                badge?.label,
            ).joinToString(" · ")
            InboxMessageRow(
                mark = {
                    InboxSourceMark(
                        member = entry.entry.member,
                        agent = session.agent,
                        avatarStatus = AvatarStatus.WAITING,
                        ring = page,
                        serverId = entry.entry.serverId,
                        fallbackIcon = RiffetIcons.Message,
                        fallbackTint = colors.warning,
                    )
                },
                primary = session.shownTitle,
                time = relativeTimeLabel(activityAt(session), now),
                badgeWord = stringResource(Res.string.session_waiting_for_you),
                badgeColor = colors.warning,
                secondary = meta,
                preview = null,
                unread = true,
                showDot = false,
                onClick = { onOpenSession(session) },
            )
        }

        is InboxEntry.Question -> {
            val q = entry.question
            val sender = entry.sourceLabel.takeIf { it.isNotBlank() } ?: stringResource(Res.string.inbox_source_session)
            InboxMessageRow(
                mark = {
                    InboxSourceMark(
                        member = entry.member,
                        agent = entry.agent,
                        avatarStatus = AvatarStatus.NONE,
                        ring = page,
                        serverId = "",
                        fallbackIcon = RiffetIcons.MessageQuestion,
                        fallbackTint = colors.accent,
                    )
                },
                primary = sender,
                time = relativeTimeLabel(q.at, now),
                badgeWord = stringResource(Res.string.inbox_kind_question),
                badgeColor = colors.accent,
                secondary = q.text.trim().replace('\n', ' '),
                preview = null,
                unread = true,
                showDot = true,
                onClick = { onOpenQuestion(q) },
            )
        }

        is InboxEntry.Approval -> {
            val approval = entry.entry.approval
            val server = riffet.ui.agents.rememberPluginServer(entry.entry.serverId)
            val directory by remember(server) { server?.plugins?.state ?: EmptyPluginsFlow }.collectAsState()
            LaunchedEffect(server) { server?.plugins?.ensureLoaded() }
            val plugin = directory.plugins.firstOrNull { it.id == approval.pluginId }
            val pluginTitle = plugin?.shownTitle ?: approval.pluginLabel()
            val header = listOfNotNull(pluginTitle.takeIf { it.isNotBlank() }, entry.serverName).joinToString(" · ")
            InboxMessageRow(
                mark = { InboxPluginMark(plugin = plugin, serverId = entry.entry.serverId) },
                primary = header.ifBlank { approval.title },
                time = relativeTimeLabel(approval.createdAt, now),
                badgeWord = stringResource(Res.string.inbox_kind_approval),
                badgeColor = colors.warning,
                secondary = approval.title,
                preview = approval.body.trim().replace('\n', ' ').takeIf { it.isNotEmpty() },
                unread = true,
                showDot = false,
                onClick = { onOpenApproval(entry.entry) },
            )
        }

        is InboxEntry.ReviewSession -> {
            val session = entry.entry.session
            val badge = remember(session.id, list) { serverBadgeFor(session.id, list) }
            val meta = listOfNotNull(
                entry.entry.sourceLabel.takeIf { it.isNotBlank() },
                badge?.label,
            ).joinToString(" · ")
            InboxMessageRow(
                mark = {
                    InboxSourceMark(
                        member = entry.entry.member,
                        agent = session.agent,
                        avatarStatus = AvatarStatus.NONE,
                        ring = page,
                        serverId = entry.entry.serverId,
                        fallbackIcon = RiffetIcons.Check,
                        fallbackTint = colors.accent,
                    )
                },
                primary = session.shownTitle,
                time = relativeTimeLabel(activityAt(session), now),
                badgeWord = stringResource(Res.string.inbox_kind_review),
                badgeColor = colors.accent,
                secondary = meta,
                preview = null,
                unread = true,
                showDot = false,
                onClick = { onOpenSession(session) },
            )
        }

        is InboxEntry.WorkflowWaiting -> {
            val wf = entry.item
            val targetSessionId = remember(wf.attempt.sessionId, wf.run.sessionId) {
                wf.attempt.sessionId.ifBlank { wf.run.sessionId.orEmpty() }
            }
            val targetSession = remember(targetSessionId, list.sessions) {
                if (targetSessionId.isNotBlank()) list.sessions.firstOrNull { it.id == targetSessionId } else null
            }
            InboxMessageRow(
                mark = {
                    InboxSourceMark(
                        member = null,
                        agent = wf.attempt.agent ?: wf.step.agent,
                        avatarStatus = AvatarStatus.WAITING,
                        ring = page,
                        serverId = "",
                        fallbackIcon = RiffetIcons.MessageQuestion,
                        fallbackTint = colors.warning,
                    )
                },
                primary = wf.step.title.ifBlank { wf.run.plan.name },
                time = relativeTimeLabel(entry.timestamp, now),
                badgeWord = stringResource(Res.string.session_waiting_for_you),
                badgeColor = colors.warning,
                secondary = wf.run.plan.name,
                preview = wf.attempt.output?.trim()?.replace('\n', ' ')?.takeIf { it.isNotEmpty() },
                unread = true,
                showDot = false,
                onClick = {
                    when {
                        targetSession != null -> onOpenSession(targetSession)
                        targetSessionId.isNotBlank() -> onOpenSessionById(targetSessionId)
                    }
                },
            )
        }

        else -> Unit
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun InboxNoticeSwipeRow(
    item: InboxEntry.Notice,
    now: Long,
    onOpen: () -> Unit,
    onMarkRead: () -> Unit,
    onDelete: () -> Unit,
) {
    val notice = item.notice
    val colors = LocalRiffetColors.current
    val page = LocalRiffetSurfaces.current.page
    val unread = notice.readAt == null

    val who = item.member?.name
        ?: notice.senderName?.takeIf { it.isNotBlank() }
        ?: item.sessionTitle?.takeIf { it.isNotBlank() }
        ?: if (notice.source == "wakeup") stringResource(Res.string.inbox_source_wakeup) else stringResource(Res.string.inbox_source_agent)
    val noticeTitle = notice.title?.trim()?.takeIf { it.isNotEmpty() && it != who }
    val bodySnippet = notice.body.trim().replace('\n', ' ').takeIf { it.isNotEmpty() }
    val secondary = noticeTitle ?: bodySnippet.orEmpty()
    val preview = if (noticeTitle != null) bodySnippet else null

    val fallbackIcon = when {
        notice.source == "wakeup" -> RiffetIcons.Clock
        notice.source == "terminal" -> RiffetIcons.Terminal
        notice.title?.contains("Browser", ignoreCase = true) == true -> RiffetIcons.Globe
        else -> RiffetIcons.Bell
    }

    val dismissState = rememberSwipeToDismissBoxState(
        confirmValueChange = { target ->
            when (target) {
                SwipeToDismissBoxValue.StartToEnd -> {
                    if (unread) onMarkRead()
                    false
                }
                SwipeToDismissBoxValue.EndToStart -> {
                    onDelete()
                    true
                }
                SwipeToDismissBoxValue.Settled -> false
            }
        },
    )

    SwipeToDismissBox(
        state = dismissState,
        enableDismissFromStartToEnd = unread,
        enableDismissFromEndToStart = true,
        backgroundContent = {
            val direction = dismissState.dismissDirection
            val bg = when (direction) {
                SwipeToDismissBoxValue.StartToEnd -> colors.accent.copy(alpha = 0.14f)
                SwipeToDismissBoxValue.EndToStart -> colors.danger.copy(alpha = 0.14f)
                SwipeToDismissBoxValue.Settled -> Color.Transparent
            }
            val align = if (direction == SwipeToDismissBoxValue.StartToEnd) Alignment.CenterStart else Alignment.CenterEnd
            val shape = RoundedCornerShape(LocalInterfaceStyle.current.rowRadius)
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(horizontal = LocalInterfaceStyle.current.metrics.controlInset * 2 / 3)
                    .clip(shape)
                    .background(bg)
                    .padding(horizontal = 20.dp),
                contentAlignment = align,
            ) {
                when (direction) {
                    SwipeToDismissBoxValue.StartToEnd -> Icon(RiffetIcons.Check, contentDescription = stringResource(Res.string.inbox_mark_read), tint = colors.accent, modifier = Modifier.size(20.dp))
                    SwipeToDismissBoxValue.EndToStart -> Icon(RiffetIcons.Trash, contentDescription = stringResource(Res.string.inbox_delete), tint = colors.danger, modifier = Modifier.size(20.dp))
                    SwipeToDismissBoxValue.Settled -> Unit
                }
            }
        },
    ) {
        InboxMessageRow(
            mark = {
                InboxSourceMark(
                    member = item.member,
                    agent = item.agent,
                    avatarStatus = AvatarStatus.NONE,
                    ring = page,
                    serverId = "",
                    fallbackIcon = fallbackIcon,
                    fallbackTint = if (unread) colors.accent else colors.fg2,
                )
            },
            primary = who,
            time = relativeTimeLabel(notice.createdAt, now),
            badgeWord = null,
            badgeColor = colors.fg3,
            secondary = secondary,
            preview = preview,
            unread = unread,
            showDot = unread,
            onClick = onOpen,
        )
    }
}

internal fun inboxAgentTint(agent: String, colors: RiffetColors): Color =
    colors.agentMarkTint(agent)?.takeIf { it.isSpecified }
        ?: if (agent == "droid") colors.fg else colors.fg2

@Composable
internal fun InboxSourceMark(
    member: AgentMember?,
    agent: String?,
    avatarStatus: AvatarStatus,
    ring: Color,
    serverId: String,
    fallbackIcon: ImageVector,
    fallbackTint: Color,
    slotSize: Dp? = null,
    glyphSize: Dp? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val plain = LocalInterfaceStyle.current.components.lists.plainObjectMarks
    val markSize = glyphSize ?: (metrics.iconSize + metrics.controlInset / 2)
    val boxSize = slotSize ?: (markSize + 4.dp)

    when {
        member != null -> MemberAvatar(member = member, size = boxSize)
        agent != null && plain -> Box(Modifier.size(boxSize), contentAlignment = Alignment.Center) {
            riffet.ui.agents.AgentGlyph(agent, size = markSize, tint = inboxAgentTint(agent, colors), serverId = serverId)
        }
        agent != null -> AgentAvatar(
            backendId = agent,
            tint = inboxAgentTint(agent, colors),
            status = avatarStatus,
            ring = ring,
            size = boxSize,
        )
        else -> Box(Modifier.size(boxSize), contentAlignment = Alignment.Center) {
            Icon(fallbackIcon, contentDescription = null, tint = fallbackTint, modifier = Modifier.size(markSize * 0.85f))
        }
    }
}

@Composable
private fun InboxPluginMark(
    plugin: riffet.shared.PluginDescriptor?,
    serverId: String,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val markSize = metrics.iconSize + metrics.controlInset / 2
    Box(Modifier.size(markSize + 4.dp), contentAlignment = Alignment.Center) {
        if (plugin != null) {
            PluginMark(plugin = plugin, size = metrics.iconSize, tint = colors.fg2, serverId = serverId)
        } else {
            Icon(RiffetIcons.Shield, contentDescription = null, tint = colors.warning, modifier = Modifier.size(metrics.iconSize))
        }
    }
}

@Composable
private fun InboxMessageRow(
    mark: @Composable () -> Unit,
    primary: String,
    time: String?,
    badgeWord: String?,
    badgeColor: Color,
    secondary: String,
    preview: String?,
    unread: Boolean,
    showDot: Boolean,
    onClick: () -> Unit,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val style = LocalInterfaceStyle.current
    val rowShape = remember(style.rowRadius) { RoundedCornerShape(style.rowRadius) }
    val timeStyle = remember(typography) { typography.objectMeta.copy(fontFeatureSettings = "tnum") }
    val outerHorizontal = metrics.controlInset * 2 / 3
    val innerHorizontal = (metrics.pageInset - outerHorizontal).coerceAtLeast(metrics.controlInset * 2 / 3)
    val threeLines = !preview.isNullOrBlank()

    val secondaryLine = remember(badgeWord, badgeColor, secondary) {
        buildAnnotatedString {
            if (badgeWord != null) {
                withStyle(SpanStyle(color = badgeColor, fontWeight = FontWeight.Medium)) { append(badgeWord) }
                if (secondary.isNotBlank()) append(" · ")
            }
            if (secondary.isNotBlank()) append(secondary)
        }
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = outerHorizontal)
            .clip(rowShape)
            .background(LocalRiffetSurfaces.current.page)
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = ObjectRowHeight)
            .padding(horizontal = innerHorizontal, vertical = if (threeLines) metrics.rowPadding * 3 / 4 else metrics.rowPadding * 5 / 8),
        verticalAlignment = if (threeLines) Alignment.Top else Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
    ) {
        Box(if (threeLines) Modifier.padding(top = 2.dp) else Modifier) {
            mark()
        }
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = primary,
                    style = typography.objectTitle,
                    fontWeight = if (unread) EmphasisWeight else FontWeight.Normal,
                    color = if (unread) colors.fg else colors.fg2,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (time != null) {
                    Text(
                        text = time,
                        style = timeStyle,
                        color = if (unread) colors.fg2 else colors.fg3,
                        maxLines = 1,
                    )
                }
                if (showDot) {
                    Box(Modifier.size(metrics.controlInset * 2 / 3).background(colors.accent, CircleShape))
                }
            }
            if (secondaryLine.isNotEmpty()) {
                Text(
                    text = secondaryLine,
                    style = typography.objectDetail,
                    color = if (threeLines && unread) colors.fg else if (threeLines) colors.fg2 else colors.fg3,
                    fontWeight = if (threeLines && unread) FontWeight.Medium else FontWeight.Normal,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (!preview.isNullOrBlank()) {
                Text(
                    text = preview,
                    style = typography.objectMeta,
                    color = colors.fg3,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}
