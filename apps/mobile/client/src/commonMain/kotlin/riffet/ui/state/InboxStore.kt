package riffet.ui.state

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import riffet.contracts.AgentMember
import riffet.contracts.RiffetNotice
import riffet.contracts.Session
import riffet.contracts.SessionQuestion
import riffet.contracts.SessionState
import riffet.contracts.WorkflowAttempt
import riffet.contracts.WorkflowRun
import riffet.contracts.WorkflowStep
import riffet.shared.AppLog
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.answerInboxQuestion
import riffet.shared.deleteInboxNotice
import riffet.shared.dismissInboxQuestion
import riffet.shared.inboxNotices
import riffet.shared.inboxQuestions
import riffet.shared.markAllInboxNoticesRead
import riffet.shared.markInboxNoticeRead
import riffet.shared.markSessionInboxNoticesRead
import riffet.shared.memberOf
import riffet.ui.composer.newClientId
import riffet.ui.plugins.ServerApproval
import riffet.ui.sessionlist.activityAt
import riffet.ui.sessionlist.isDoneUnseen
import riffet.ui.timeline.instantMillis
import riffet.ui.timeline.platformNowMillis
import kotlin.time.Instant

/** Filter modes for the unified mobile inbox: unresolved items vs full view. */
enum class InboxFilter { PENDING, ALL }

/** Raw server-backed inbox state (questions + notices). Live sessions, reviews, and plugin approvals come from their stores. */
data class InboxState(
    val questions: List<SessionQuestion> = emptyList(),
    val notices: List<RiffetNotice> = emptyList(),
    val loaded: Boolean = false,
    val loading: Boolean = false,
    val error: String? = null,
    val answeringQuestionIds: Set<String> = emptySet(),
    val busyNoticeIds: Set<String> = emptySet(),
)

/** A workflow step needing an owner decision (`!step.agent && attempt.status == WAITING`) or participant input. */
data class WorkflowWaitingItem(
    val run: WorkflowRun,
    val step: WorkflowStep,
    val attempt: WorkflowAttempt,
    val isOwnerDecision: Boolean,
)

/** Extracts active human-decision and input-required steps across [runs] for the unified inbox. */
fun extractWorkflowWaitingItems(runs: List<WorkflowRun>): List<WorkflowWaitingItem> = buildList {
    for (run in runs) {
        if (run.status.isTerminal) continue
        for ((step, attempt) in run.waitingHumanSteps) {
            add(
                WorkflowWaitingItem(
                    run = run,
                    step = step,
                    attempt = attempt,
                    isOwnerDecision = step.isOwnerDecision,
                ),
            )
        }
    }
}

/** One session entry inside the inbox (waiting, review, failed/interrupted unseen, or recently completed unseen). */
data class InboxSessionEntry(
    val session: Session,
    val sourceLabel: String,
    val member: AgentMember? = null,
    val isTeam: Boolean = member != null,
    val serverId: String = "",
)

/** Unified feed item carrying resolved member/agent identity so both platforms render crisp SessionMark/MemberAvatar rows. */
sealed interface InboxEntry {
    val key: String
    val timestamp: String
    val actionRequired: Boolean

    data class WaitingSession(val entry: InboxSessionEntry) : InboxEntry {
        override val key: String get() = "waiting:${entry.session.id}"
        override val timestamp: String get() = activityAt(entry.session)
        override val actionRequired: Boolean get() = true
    }

    data class Question(
        val question: SessionQuestion,
        val member: AgentMember? = null,
        val agent: String? = null,
        val sourceLabel: String = "",
    ) : InboxEntry {
        override val key: String get() = "question:${question.id}"
        override val timestamp: String get() = question.at
        override val actionRequired: Boolean get() = true
    }

    data class Approval(val entry: ServerApproval, val serverName: String?) : InboxEntry {
        override val key: String get() = "approval:${entry.serverId}/${entry.approval.key}"
        override val timestamp: String get() = entry.approval.createdAt
        override val actionRequired: Boolean get() = true
    }

    data class ReviewSession(val entry: InboxSessionEntry) : InboxEntry {
        override val key: String get() = "review:${entry.session.id}"
        override val timestamp: String get() = activityAt(entry.session)
        override val actionRequired: Boolean get() = true
    }

    /** A workflow step waiting on owner verdict or participant input. */
    data class WorkflowWaiting(val item: WorkflowWaitingItem) : InboxEntry {
        override val key: String get() = "workflow:${item.run.id}:${item.attempt.id}"
        override val timestamp: String get() = item.attempt.createdAt.ifBlank { item.run.updatedAt }
        override val actionRequired: Boolean get() = true
    }

    /** A failed or interrupted conversation the reader has not opened yet. */
    data class FailedSession(val entry: InboxSessionEntry) : InboxEntry {
        override val key: String get() = "failed:${entry.session.id}"
        override val timestamp: String get() = activityAt(entry.session)
        override val actionRequired: Boolean get() = false
    }

    /** A recently completed conversation the reader has not opened yet. */
    data class CompletedSession(val entry: InboxSessionEntry) : InboxEntry {
        override val key: String get() = "done:${entry.session.id}"
        override val timestamp: String get() = activityAt(entry.session)
        override val actionRequired: Boolean get() = false
    }

    data class Notice(
        val notice: RiffetNotice,
        val member: AgentMember? = null,
        val agent: String? = null,
        val sessionTitle: String? = null,
    ) : InboxEntry {
        override val key: String get() = "notice:${notice.id}"
        override val timestamp: String get() = notice.createdAt
        override val actionRequired: Boolean get() = false
    }
}

/** Unified, deduplicated inbox view aggregated from sessions, questions, plugin approvals, work items, and notices. */
data class InboxSnapshot(
    /** Blocking / decision-required items: approvals, waiting sessions, questions, review tasks. */
    val actionItems: List<InboxEntry> = emptyList(),
    /** Non-blocking updates: failed/interrupted unseen sessions, unread/recent notices, and recently finished unseen sessions. */
    val updateItems: List<InboxEntry> = emptyList(),
    val waitingSessions: List<InboxSessionEntry> = emptyList(),
    val questions: List<SessionQuestion> = emptyList(),
    val approvals: List<ServerApproval> = emptyList(),
    val reviewSessions: List<InboxSessionEntry> = emptyList(),
    val notices: List<RiffetNotice> = emptyList(),
    val actionCount: Int = 0,
    val unreadNoticeCount: Int = 0,
    val unseenSessionCount: Int = 0,
    val pendingCount: Int = 0,
    /** Whether switching to [InboxFilter.ALL] reveals any items when [InboxFilter.PENDING] is empty. */
    val hasAllItems: Boolean = false,
) {
    val isEmpty: Boolean
        get() = actionItems.isEmpty() && updateItems.isEmpty()

    /** Top N most urgent pending items for the left-drawer inbox preview. */
    fun preview(limit: Int = 4): List<InboxEntry> = (actionItems + updateItems).take(limit)
}

private const val CALL_WAITING_PREFIX = "call-waiting:"
private const val RECENT_DONE_WINDOW_MS = 7L * 24 * 60 * 60 * 1000 // 7d window for idle done-unseen in Pending
private const val STALE_BROWSER_CONFIRM_MS = 15L * 60 * 1000 // 15m TTL for ephemeral browser action confirms once read

/** Number of update items rendered per scroll page in the full Inbox view. */
const val INBOX_PAGE_SIZE = 20

/**
 * Ephemeral browser confirmation prompts (`title == "Browser"`, `body` starting with `"The agent wants to "`)
 * are one-shot interaction prompts rather than lasting messages. Once read (or older than 15 minutes and read),
 * drop them so they do not crowd out genuine notices in `全部`.
 */
private fun isStaleBrowserConfirm(notice: RiffetNotice, nowMillis: Long): Boolean {
    if (notice.readAt == null) return false
    val title = notice.title?.trim() ?: return false
    if (!title.equals("Browser", ignoreCase = true) && !title.equals("Riffet Browser", ignoreCase = true)) return false
    val created = instantMillis(notice.createdAt) ?: return true
    return nowMillis - created > STALE_BROWSER_CONFIRM_MS
}

/**
 * 6-argument overload for Swift callers (SKIE does not export Kotlin default arguments).
 */
fun buildInboxSnapshot(
    list: SessionListState,
    inbox: InboxState,
    approvals: List<ServerApproval>,
    filter: InboxFilter,
    query: String,
    nowMillis: Long,
): InboxSnapshot = buildInboxSnapshot(
    list = list,
    inbox = inbox,
    approvals = approvals,
    filter = filter,
    query = query,
    nowMillis = nowMillis,
    waitingWorkflows = emptyList(),
)

/**
 * Projects all high-signal items needing the owner's attention into one ordered, deduplicated snapshot:
 * - Action items: plugin approvals, waiting sessions (project + team), `ask_user` questions, review tasks.
 * - Updates: failed/interrupted unseen sessions, unread/lasting notices, and recently completed unseen sessions.
 */
fun buildInboxSnapshot(
    list: SessionListState,
    inbox: InboxState,
    approvals: List<ServerApproval>,
    filter: InboxFilter,
    query: String = "",
    nowMillis: Long = platformNowMillis(),
    waitingWorkflows: List<WorkflowWaitingItem> = emptyList(),
): InboxSnapshot {
    val needle = query.trim().lowercase()
    val projectsById = list.projects.associateBy { it.id }
    val sessionsById = list.sessions.associateBy { it.id }
    val archivedProjects = list.projects.filter { it.archivedAt != null }.mapTo(HashSet()) { it.id }
    val teamMembers = list.teamMembers.orEmpty()
    val membersByName = teamMembers.associateBy { it.name.trim().lowercase() }
    val workItemsById = list.workItems.orEmpty().associateBy { it.id }
    val serverNamesById = list.servers.associate { it.id to it.name }

    fun resolveMember(session: Session?, senderName: String? = null): AgentMember? {
        if (teamMembers.isEmpty()) return null
        if (session != null && (session.id in list.objectServers || session.projectId in list.objectServers)) return null
        return session?.let { memberOf(it, list.projects, teamMembers) }
            ?: senderName?.trim()?.lowercase()?.let { membersByName[it] }
    }

    fun sessionEntry(session: Session): InboxSessionEntry {
        val member = resolveMember(session)
        val project = projectsById[session.projectId]
        val sourceLabel = member?.name ?: project?.name.orEmpty()
        return InboxSessionEntry(
            session = session,
            sourceLabel = sourceLabel,
            member = member,
            isTeam = member != null,
            serverId = list.serverOf(session.id),
        )
    }

    fun matchesSession(entry: InboxSessionEntry): Boolean =
        needle.isEmpty() ||
            entry.session.shownTitle.lowercase().contains(needle) ||
            entry.sourceLabel.lowercase().contains(needle)

    val liveSessions = list.sessions.filter { it.archivedAt == null && it.projectId !in archivedProjects }

    val allWaiting = liveSessions
        .filter { it.state == SessionState.WAITING }
        .sortedByDescending { instantMillis(activityAt(it)) ?: 0L }
        .map(::sessionEntry)
    val waitingIds = allWaiting.mapTo(HashSet()) { it.session.id }

    val allReviews = liveSessions
        .filter { session ->
            session.id !in waitingIds &&
                session.workItemId?.let { workItemsById[it]?.status == "review" } == true
        }
        .sortedByDescending { instantMillis(activityAt(it)) ?: 0L }
        .map(::sessionEntry)
    val actionSessionIds = HashSet<String>(waitingIds).apply { allReviews.forEach { add(it.session.id) } }

    // Unseen failed / interrupted conversations always surface as high-signal alerts.
    val allFailedUnseen = liveSessions
        .filter { session ->
            session.id !in actionSessionIds &&
                (session.state == SessionState.FAILED || session.state == SessionState.INTERRUPTED) &&
                isDoneUnseen(session)
        }
        .sortedByDescending { instantMillis(activityAt(it)) ?: 0L }
        .map(::sessionEntry)

    // Unseen completed conversations: Pending covers the recent 7d window; All exposes the full unseen backlog via pagination.
    val pendingDoneCutoff = nowMillis - RECENT_DONE_WINDOW_MS
    val allIdleUnseen = liveSessions
        .filter { session ->
            session.id !in actionSessionIds &&
                session.state == SessionState.IDLE &&
                isDoneUnseen(session)
        }
        .sortedByDescending { instantMillis(activityAt(it)) ?: 0L }

    val recentPendingDone = allIdleUnseen
        .filter { (instantMillis(activityAt(it)) ?: 0L) >= pendingDoneCutoff }
        .map(::sessionEntry)

    val shownDonePool = if (filter == InboxFilter.PENDING) {
        recentPendingDone
    } else {
        allIdleUnseen.map(::sessionEntry)
    }

    val sortedApprovals = approvals.sortedWith(
        compareBy<ServerApproval>(
            { it.approval.expiresAt == null },
            { it.approval.expiresAt?.let { raw -> runCatching { Instant.parse(raw).toEpochMilliseconds() }.getOrNull() } ?: Long.MAX_VALUE },
            { it.approval.createdAt },
        ),
    )

    val dedupedNotices = inbox.notices.filter { notice ->
        val key = notice.key
        if (key != null && key.startsWith(CALL_WAITING_PREFIX)) {
            val targetId = key.removePrefix(CALL_WAITING_PREFIX)
            targetId !in waitingIds
        } else {
            !isStaleBrowserConfirm(notice, nowMillis)
        }
    }

    val actionCount = allWaiting.size + inbox.questions.size + sortedApprovals.size + allReviews.size + waitingWorkflows.size
    val unreadNoticeCount = dedupedNotices.count { it.readAt == null }
    val unseenSessionCount = allFailedUnseen.size + recentPendingDone.size
    val pendingCount = actionCount + unreadNoticeCount + unseenSessionCount

    val shownWorkflows = waitingWorkflows.filter { item ->
        needle.isEmpty() ||
            item.run.plan.name.lowercase().contains(needle) ||
            item.step.title.lowercase().contains(needle)
    }

    val shownWaiting = allWaiting.filter(::matchesSession)
    val shownReviews = allReviews.filter(::matchesSession)
    val shownFailed = allFailedUnseen.filter(::matchesSession)
    val shownDone = shownDonePool.filter(::matchesSession)
    val shownQuestions = inbox.questions.filter { q ->
        needle.isEmpty() ||
            q.text.lowercase().contains(needle) ||
            q.senderName.orEmpty().lowercase().contains(needle) ||
            q.options.orEmpty().any { it.lowercase().contains(needle) }
    }
    val shownApprovals = sortedApprovals.filter { entry ->
        needle.isEmpty() ||
            entry.approval.title.lowercase().contains(needle) ||
            entry.approval.body.lowercase().contains(needle) ||
            entry.approval.pluginName.lowercase().contains(needle)
    }
    val shownNotices = dedupedNotices.filter { notice ->
        if (filter == InboxFilter.PENDING && notice.readAt != null) return@filter false
        if (needle.isEmpty()) return@filter true
        notice.title.orEmpty().lowercase().contains(needle) ||
            notice.body.lowercase().contains(needle) ||
            notice.senderName.orEmpty().lowercase().contains(needle)
    }

    val actionItems: List<InboxEntry> = buildList {
        shownApprovals.forEach { entry ->
            add(InboxEntry.Approval(entry, if (entry.serverId.isEmpty()) null else serverNamesById[entry.serverId]))
        }
        shownWorkflows.forEach { add(InboxEntry.WorkflowWaiting(it)) }
        shownWaiting.forEach { add(InboxEntry.WaitingSession(it)) }
        shownQuestions.forEach { q ->
            val session = sessionsById[q.sessionId]
            val member = resolveMember(session, q.senderName)
            val source = member?.name
                ?: q.senderName?.takeIf { it.isNotBlank() }
                ?: session?.let { projectsById[it.projectId]?.name }
                ?: ""
            add(InboxEntry.Question(question = q, member = member, agent = session?.agent, sourceLabel = source))
        }
        shownReviews.forEach { add(InboxEntry.ReviewSession(it)) }
    }.sortedWith(
        compareBy<InboxEntry>(
            { item ->
                when (item) {
                    is InboxEntry.Approval -> 0
                    is InboxEntry.WorkflowWaiting -> 1
                    is InboxEntry.WaitingSession -> 1
                    is InboxEntry.Question -> 1
                    is InboxEntry.ReviewSession -> 2
                    else -> 3
                }
            },
            { item ->
                // Approvals prioritize earliest expiry; other action items sort newest first.
                if (item is InboxEntry.Approval) {
                    item.entry.approval.expiresAt?.let { raw -> runCatching { Instant.parse(raw).toEpochMilliseconds() }.getOrNull() }
                        ?: Long.MAX_VALUE
                } else {
                    -(instantMillis(item.timestamp) ?: 0L)
                }
            },
            { item -> if (item is InboxEntry.Approval) item.entry.approval.createdAt else "" },
        ),
    )

    val updateItems: List<InboxEntry> = buildList {
        shownFailed.forEach { add(InboxEntry.FailedSession(it)) }
        shownNotices.forEach { notice ->
            val session = if (notice.sessionId.isNotBlank()) sessionsById[notice.sessionId] else null
            val member = resolveMember(session, notice.senderName)
            add(
                InboxEntry.Notice(
                    notice = notice,
                    member = member,
                    agent = session?.agent,
                    sessionTitle = session?.shownTitle,
                ),
            )
        }
        shownDone.forEach { add(InboxEntry.CompletedSession(it)) }
    }.sortedWith(
        compareBy<InboxEntry>(
            { item ->
                when (item) {
                    is InboxEntry.FailedSession -> 0
                    is InboxEntry.Notice -> if (item.notice.readAt == null) 1 else 3
                    is InboxEntry.CompletedSession -> 2
                    else -> 4
                }
            },
            { item -> -(instantMillis(item.timestamp) ?: 0L) },
        ),
    )

    val hasAllItems = actionCount > 0 || allFailedUnseen.isNotEmpty() || dedupedNotices.isNotEmpty() || allIdleUnseen.isNotEmpty()

    return InboxSnapshot(
        actionItems = actionItems,
        updateItems = updateItems,
        waitingSessions = shownWaiting,
        questions = shownQuestions,
        approvals = shownApprovals,
        reviewSessions = shownReviews,
        notices = shownNotices,
        actionCount = actionCount,
        unreadNoticeCount = unreadNoticeCount,
        unseenSessionCount = unseenSessionCount,
        pendingCount = pendingCount,
        hasAllItems = hasAllItems,
    )
}

/**
 * Shared client store for `/api/inbox/questions` and `/api/inbox/notices`.
 * Coalesces refreshes from SSE `inbox`/`notice` events and foreground resumes; degrades to empty on older servers (404).
 */
class InboxStore(
    private val api: RiffetApi,
    private val scope: CoroutineScope,
) {
    private val _state = MutableStateFlow(InboxState())
    val state: StateFlow<InboxState> = _state.asStateFlow()

    private var refreshJob: Job? = null
    private var refreshQueued = false

    fun ensureLoaded() {
        val current = _state.value
        if (!current.loaded && !current.loading) refresh()
    }

    fun refresh() {
        if (refreshJob?.isActive == true) {
            refreshQueued = true
            return
        }
        refreshJob = scope.launch {
            do {
                refreshQueued = false
                loadOnce()
            } while (refreshQueued)
        }
    }

    fun onStreamEvent() {
        refresh()
    }

    /** Optimistically inserts a pushed notice and triggers an authoritative refresh. */
    fun onNotice(notice: RiffetNotice) {
        _state.update { current ->
            val rest = current.notices.filterNot { it.id == notice.id }
            current.copy(notices = listOf(notice) + rest)
        }
        refresh()
    }

    fun answerQuestion(id: String, text: String) {
        val trimmed = text.trim()
        if (trimmed.isEmpty() || id in _state.value.answeringQuestionIds) return
        _state.update { it.copy(answeringQuestionIds = it.answeringQuestionIds + id, error = null) }
        scope.launch {
            try {
                api.answerInboxQuestion(id, trimmed, newClientId())
                _state.update { current ->
                    current.copy(
                        questions = current.questions.filterNot { it.id == id },
                        answeringQuestionIds = current.answeringQuestionIds - id,
                    )
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                AppLog.log("inbox", "answer question failed: ${failure.message}")
                _state.update {
                    it.copy(
                        answeringQuestionIds = it.answeringQuestionIds - id,
                        error = failure.message ?: "Failed to answer",
                    )
                }
            }
            refresh()
        }
    }

    fun dismissQuestion(id: String) {
        if (id in _state.value.answeringQuestionIds) return
        _state.update { it.copy(answeringQuestionIds = it.answeringQuestionIds + id, error = null) }
        scope.launch {
            try {
                api.dismissInboxQuestion(id)
                _state.update { current ->
                    current.copy(
                        questions = current.questions.filterNot { it.id == id },
                        answeringQuestionIds = current.answeringQuestionIds - id,
                    )
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                AppLog.log("inbox", "dismiss question failed: ${failure.message}")
                _state.update {
                    it.copy(
                        answeringQuestionIds = it.answeringQuestionIds - id,
                        error = failure.message ?: "Failed to dismiss",
                    )
                }
            }
            refresh()
        }
    }

    fun markNoticeRead(id: String) {
        val existing = _state.value.notices.firstOrNull { it.id == id } ?: return
        if (existing.readAt != null) return
        val nowIso = Instant.fromEpochMilliseconds(platformNowMillis()).toString()
        _state.update { current ->
            current.copy(
                notices = current.notices.map { if (it.id == id) it.copy(readAt = nowIso) else it },
                busyNoticeIds = current.busyNoticeIds + id,
            )
        }
        scope.launch {
            try {
                val updated = api.markInboxNoticeRead(id)
                _state.update { current ->
                    current.copy(
                        notices = current.notices.map { if (it.id == id) updated else it },
                        busyNoticeIds = current.busyNoticeIds - id,
                    )
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                AppLog.log("inbox", "mark notice read failed: ${failure.message}")
                _state.update { it.copy(busyNoticeIds = it.busyNoticeIds - id) }
                refresh()
            }
        }
    }

    fun markSessionNoticesRead(sessionId: String) {
        if (sessionId.isBlank()) return
        val hasUnread = _state.value.notices.any { it.sessionId == sessionId && it.readAt == null && it.kind != "waiting" }
        if (!hasUnread) return
        val nowIso = Instant.fromEpochMilliseconds(platformNowMillis()).toString()
        _state.update { current ->
            current.copy(
                notices = current.notices.map { notice ->
                    if (notice.sessionId == sessionId && notice.readAt == null && notice.kind != "waiting") {
                        notice.copy(readAt = nowIso)
                    } else notice
                },
            )
        }
        scope.launch {
            try {
                api.markSessionInboxNoticesRead(sessionId, includeWaiting = false)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                AppLog.log("inbox", "mark session notices read failed: ${failure.message}")
                refresh()
            }
        }
    }

    fun markAllNoticesRead() {
        val nowIso = Instant.fromEpochMilliseconds(platformNowMillis()).toString()
        _state.update { current ->
            current.copy(notices = current.notices.map { if (it.readAt == null) it.copy(readAt = nowIso) else it })
        }
        scope.launch {
            try {
                api.markAllInboxNoticesRead()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                AppLog.log("inbox", "mark all read failed: ${failure.message}")
                _state.update { it.copy(error = failure.message) }
            }
            refresh()
        }
    }

    fun deleteNotice(id: String) {
        _state.update { current ->
            current.copy(
                notices = current.notices.filterNot { it.id == id },
                busyNoticeIds = current.busyNoticeIds + id,
            )
        }
        scope.launch {
            try {
                api.deleteInboxNotice(id)
                _state.update { it.copy(busyNoticeIds = it.busyNoticeIds - id) }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                AppLog.log("inbox", "delete notice failed: ${failure.message}")
                _state.update { it.copy(busyNoticeIds = it.busyNoticeIds - id) }
                refresh()
            }
        }
    }

    fun clearError() {
        _state.update { it.copy(error = null) }
    }

    private suspend fun loadOnce() {
        _state.update { it.copy(loading = true) }
        try {
            val (questions, notices) = coroutineScope {
                val q = async { readOrEmptyOn404 { api.inboxQuestions() } }
                val n = async { readOrEmptyOn404 { api.inboxNotices() } }
                q.await() to n.await()
            }
            _state.update {
                it.copy(
                    questions = questions,
                    notices = notices,
                    loaded = true,
                    loading = false,
                    error = null,
                )
            }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (failure: Throwable) {
            AppLog.log("inbox", "refresh failed: ${failure.message}")
            _state.update {
                it.copy(
                    loading = false,
                    error = failure.message,
                )
            }
        }
    }

    private suspend fun <T> readOrEmptyOn404(block: suspend () -> List<T>): List<T> = try {
        block()
    } catch (http: RiffetHttpException) {
        if (http.status == 404) emptyList() else throw http
    }
}
