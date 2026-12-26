package riffet.ui.state

import riffet.contracts.AgentMember
import riffet.contracts.AppSettings
import riffet.contracts.Attachment
import riffet.contracts.InboxEntry
import riffet.contracts.NativeContext
import riffet.contracts.NativeHistoryState
import riffet.contracts.NativeInteraction
import riffet.contracts.NativeStatus
import riffet.contracts.NativeStatusPhase
import riffet.contracts.SessionControlSnapshot
import riffet.contracts.LinkedServerStatus
import riffet.contracts.Project
import riffet.contracts.Run
import riffet.contracts.ServerInfo
import riffet.contracts.Session
import riffet.contracts.SessionState
import riffet.contracts.TurnOutlineV3
import riffet.contracts.WorkItemSummary
import riffet.core.StoredSubagent
import riffet.core.TimelineItem
import riffet.shared.MemberRowState
import riffet.shared.memberRowState
import riffet.shared.memberSessions
import riffet.ui.home.ServerScopeKind
import riffet.ui.home.inServerScope
import riffet.ui.sessionlist.ProjectGroupSummary
import riffet.ui.sessionlist.SessionListContent

/** The project/session list, from `GET /api/bootstrap` or, until that answers, from the device. */
data class SessionListState(
    val projects: List<Project> = emptyList(),
    val sessions: List<Session> = emptyList(),
    /** Server-wide defaults (backend, model, approval) the home composer starts from. */
    val settings: AppSettings? = null,
    /** A provider write invalidates the retained home page's catalog without recreating its draft. */
    val backendRevision: Long = 0L,
    val loading: Boolean = false,
    /** True once a load has finished, successfully or not; distinguishes "loading" from "empty". */
    val loaded: Boolean = false,
    val error: String? = null,
    /**
     * The last load never reached a response (DNS, TCP, TLS or a timeout). [error] keeps the transport's own text for a
     * client that maps it (iOS reads `NSURLErrorDomain` codes); a client that cannot says the server is unreachable.
     */
    val unreachable: Boolean = false,
    /** When the lists shown were saved on the device; null once the server has answered. */
    val cachedAt: Long? = null,
    /** The server deletes conversations (`session-delete-v1`); learned from the bootstrap. */
    val canDeleteSessions: Boolean = false,
    /** Task summaries, matched to conversations by `Session.workItemId`; null when unknown or the server has no task board. */
    val workItems: List<WorkItemSummary>? = null,
    /** Standing team members, archived ones left out (docs/TEAM.md); null until a server with team members answers. */
    val teamMembers: List<AgentMember>? = null,
    /** This entry server's stable id (`server-links-v1`); null on older servers. */
    val selfServerId: String? = null,
    /** This server first, then its linked peers (`server-links-v1`); empty when unlinked or on older servers. */
    val servers: List<ServerInfo> = emptyList(),
    /** Reachability of each linked peer's lists read through the entry server. */
    val linkedStatus: Map<String, LinkedServerStatus> = emptyMap(),
    /** Object id (`projectId` / `sessionId` / `terminalId`) → owning linked `serverId`; entry objects are absent. */
    val objectServers: Map<String, String> = emptyMap(),
    /** A local list action has been applied, so its result can be displayed mid-scroll. */
    val localListRevision: Long = 0L,
    /** Each negotiated peer's team and its visible work objects, keyed by server id. */
    private val linkedTeam: Map<String, LinkedTeamList> = emptyMap(),
) {
    /** O(1) lookup without bridging [objectServers] to a Swift Dictionary (ios-performance.md). */
    fun serverOf(objectId: String): String = objectServers[objectId].orEmpty()

    fun hasObjectServers(): Boolean = objectServers.isNotEmpty()

    /** O(1) lookup without bridging [linkedStatus] to a Swift Dictionary. */
    fun linkedStatusOf(serverId: String): LinkedServerStatus? = linkedStatus[serverId]

    /** Null until a peer supplies its roster. An empty list is a supported peer with no members. */
    fun linkedTeamMembersOf(serverId: String): List<AgentMember>? = linkedTeam[serverId]?.members

    /** Uses the selected project when in scope, otherwise the member's current default project. */
    fun linkedMemberProjectId(serverId: String, memberId: String, projectId: String?): String? {
        val team = linkedTeam[serverId] ?: return null
        val member = team.members.firstOrNull { it.id == memberId } ?: return null
        return (team.projects.allowedLinkedMemberProject(member, projectId)
            ?: team.projects.allowedLinkedMemberProject(member, member.projectId))?.id
    }

    fun linkedMemberSessions(serverId: String, memberId: String, relevantOnly: Boolean): List<Session> {
        val team = linkedTeam[serverId] ?: return emptyList()
        val member = team.members.firstOrNull { it.id == memberId } ?: return emptyList()
        return memberSessions(member, linkedSessions(team, relevantOnly))
    }

    fun linkedMemberRowState(serverId: String, memberId: String, relevantOnly: Boolean): MemberRowState? {
        val team = linkedTeam[serverId] ?: return null
        val member = team.members.firstOrNull { it.id == memberId } ?: return null
        return memberRowState(member, team.projects, linkedSessions(team, relevantOnly), team.members)
    }

    private fun linkedSessions(team: LinkedTeamList, relevantOnly: Boolean): List<Session> =
        if (relevantOnly) team.sessions.filter { inServerScope(it, ServerScopeKind.RELEVANT, null, this) } else team.sessions
}

@ConsistentCopyVisibility
data class LinkedTeamList internal constructor(
    internal val members: List<AgentMember>,
    internal val projects: List<Project>,
    internal val sessions: List<Session>,
)

private val EMPTY_SESSION_LIST_CONTENT = SessionListContent(emptyList(), emptyList(), emptyList(), emptyList())

/** A task list snapshot with its scroll priorities and lookups prepared on the background dispatcher. */
class SessionListPresentation internal constructor(
    val list: SessionListState,
    val criticalSessionRevision: Long = 0L,
    val waitingSessionIds: Set<String> = emptySet(),
    private val sessionsById: Map<String, Session> = emptyMap(),
    private val callsByCaller: Map<String, List<Session>> = emptyMap(),
    val activeSessions: List<Session> = emptyList(),
    val badges: riffet.shared.WaitingCounts = riffet.shared.WaitingCounts(0, 0),
    val projectNames: Map<String, String> = emptyMap(),
    val workItemsById: Map<String, WorkItemSummary> = emptyMap(),
    val defaultUnlistedIds: Set<String> = emptySet(),
    val defaultScopedSessions: List<Session> = emptyList(),
    val defaultProjectContent: SessionListContent = EMPTY_SESSION_LIST_CONTENT,
    val defaultProjectSummaries: Map<String, ProjectGroupSummary> = emptyMap(),
    val defaultTimeContent: SessionListContent = EMPTY_SESSION_LIST_CONTENT,
    val defaultTimeDayStart: Long = Long.MIN_VALUE,
    val sortedTeamMembers: List<AgentMember> = emptyList(),
    val teamMemberRowStates: Map<String, MemberRowState> = emptyMap(),
    val locale: String = "",
) {
    fun sessionById(sessionId: String): Session? = sessionsById[sessionId]

    fun calledSessionsOf(callerId: String): List<Session> = callsByCaller[callerId].orEmpty()

    /** O(1) lookups without bridging Kotlin Maps to Swift Dictionaries on every render pass. */
    fun projectNameOf(projectId: String): String? = projectNames[projectId]

    fun workItemOf(workItemId: String): WorkItemSummary? = workItemsById[workItemId]

    fun projectSummaryOf(projectId: String): ProjectGroupSummary? = defaultProjectSummaries[projectId]

    fun teamMemberRowStateOf(memberId: String): MemberRowState? = teamMemberRowStates[memberId]

    fun hasOtherWaitingMember(memberId: String): Boolean =
        teamMemberRowStates.any { (id, state) -> id != memberId && state.mark == riffet.shared.MemberRowMark.WAITING }

    fun mustPublish(next: SessionListPresentation): Boolean =
        criticalSessionRevision != next.criticalSessionRevision ||
            list.localListRevision != next.list.localListRevision ||
            list.loading != next.list.loading ||
            list.loaded != next.list.loaded ||
            list.error != next.list.error ||
            list.unreachable != next.list.unreachable ||
            list.cachedAt != next.list.cachedAt ||
            (list.projects.isEmpty() && next.list.projects.isNotEmpty()) ||
            (list.sessions.isEmpty() && next.list.sessions.isNotEmpty())
}

/** The lifecycle of the one native stream this store holds open. */
sealed interface RiffetConnectionState {
    /** No session is open. */
    data object Idle : RiffetConnectionState

    /** A stream was started and no frame has arrived yet. */
    data object Connecting : RiffetConnectionState

    /** Frames are arriving; the transcript is authoritative. */
    data object Live : RiffetConnectionState

    /** The previous connection died and a new one is being attempted; reported by the transport. */
    data object Reconnecting : RiffetConnectionState

    data class Failed(val reason: String) : RiffetConnectionState
}

/**
 * The composer's own in-progress state, separate from the run list.
 *
 * [pendingRunIds] is one-at-a-time action guarding (a "立即发送" press disables the row until the
 * server answers); [sending]/[interrupting] stop a second submit while the first is unresolved;
 * [error]/[notice] are the two lines the composer shows under the input.
 */
data class ComposerSendState(
    val sending: Boolean = false,
    val interrupting: Boolean = false,
    val pendingRunIds: Set<String> = emptySet(),
    val error: String? = null,
    val notice: String? = null,
)

/** A queued message moved back into the input by [SessionStore.takeBackQueued]. */
class QueuedDraft(
    val text: String,
    val attachments: List<Attachment>,
    val context: List<riffet.shared.PromptContextReference> = emptyList(),
)

/** The open conversation's turns as hello and `outline` frames report them, oldest first. */
data class SyncOutlineState(val turnCount: Long, val turns: List<TurnOutlineV3>, val sessionId: String? = null)

/** A subagent's lane as its page draws it; see [SessionStore.lane]. */
data class LaneView(
    val toolCallId: String,
    val items: List<TimelineItem> = emptyList(),
    /** The lane's first snapshot (or delta) has arrived; an empty lane can be real. */
    val loaded: Boolean = false,
    val hasBefore: Boolean = false,
    val hasAfter: Boolean = false,
    val loading: Boolean = false,
    val loadingOlder: Boolean = false,
    val loadingNewer: Boolean = false,
    val error: String? = null,
    val transcriptRevision: Long = 0,
    val olderError: String? = null,
    val newerError: String? = null,
)

/** The open session's dialog and effective wait, from the same stream snapshot. */
data class SessionInteractionState(
    val sessionId: String?,
    val interaction: NativeInteraction?,
    val phase: NativeStatusPhase?,
    val waiting: Boolean,
)

/** The summary fills in until the stream first reports a phase. */
fun sessionIsWaiting(phase: NativeStatusPhase?, summaryState: SessionState?): Boolean =
    phase?.let { it == NativeStatusPhase.ATTENTION } ?: (summaryState == SessionState.WAITING)

/**
 * The open session's live state as one value, derived from the store's single state, so a host that
 * renders these together never draws a mix of two moments (one session's runs under another's
 * status). [sessionId] names the session the stream is open on; every other field belongs to it.
 * [epoch] changes whenever the open conversation does, so two reads can be checked for consistency.
 *
 * Not included: the transcript ([SessionStore.timeline]) and [SessionStore.outputRate], which change
 * many times a second; [status] here carries no `outputRate`.
 */
data class OpenSessionState(
    val sessionId: String? = null,
    val selected: Session? = null,
    val interaction: NativeInteraction? = null,
    val queued: List<Run> = emptyList(),
    val uncertain: List<Run> = emptyList(),
    val runs: List<Run> = emptyList(),
    val status: NativeStatus? = null,
    /**
     * The server's control snapshot. Null until a hello or `control` frame; the composer then keeps
     * its own rules for stop, steer, and the queue.
     */
    val control: SessionControlSnapshot? = null,
    val blockageActionPending: Boolean = false,
    /** The foreground has a turn or needs attention. */
    val working: Boolean = false,
    val connection: RiffetConnectionState = RiffetConnectionState.Idle,
    val epoch: Int = 0,
    /** True once the open session has received its first snapshot (stored or live). */
    val loaded: Boolean = false,
    val sendState: ComposerSendState = ComposerSendState(),
    val history: NativeHistoryState? = null,
    val loadingHistory: Boolean = false,
    val historyError: String? = null,
    /** When the transcript on screen was last confirmed by the server, while it is still the stored copy. */
    val cachedAt: Long? = null,
    val context: NativeContext? = null,
    val subagents: List<StoredSubagent> = emptyList(),
    val canStopStartingRun: Boolean = false,
) {
    /** Foreground stop the server allows. Null when no snapshot has arrived. */
    val canStop: Boolean? get() = control?.let { it.activeTurn?.canStop == true }

    /** Foreground steer the server allows. Null when no snapshot has arrived. */
    val canSteer: Boolean? get() = control?.let { it.activeTurn?.canSteer == true }

    /** Whether any queued entry may interrupt the foreground and send. Null when no snapshot has arrived. */
    val canSendNow: Boolean? get() = control?.capabilities?.canSendNow

    /** Actions for one queued entry. Null when no snapshot has arrived; empty when that entry is not queued. */
    fun actionsForQueued(runId: String, commandId: String = runId): List<String>? =
        control?.let { queuedActions(it, runId, commandId) }
}

/**
 * Actions the server allows for the queued inbox entry matching [runId] or [commandId].
 * Empty when the entry is absent or is `sending` (a direct send is never a queue row).
 */
fun queuedActions(control: SessionControlSnapshot, runId: String, commandId: String): List<String> =
    control.inbox.firstOrNull { entry ->
        entry.placement == "queued" && entry.matches(runId, commandId)
    }?.actions ?: emptyList()

/** True when [control] lists [action] for that queued entry. */
fun allowsQueuedAction(control: SessionControlSnapshot, runId: String, commandId: String, action: String): Boolean =
    action in queuedActions(control, runId, commandId)

private fun InboxEntry.matches(runId: String, commandId: String): Boolean {
    if (id.isNotEmpty() && (id == runId || id == commandId)) return true
    if (this.commandId.isNotEmpty() && (this.commandId == commandId || this.commandId == runId)) return true
    return false
}
