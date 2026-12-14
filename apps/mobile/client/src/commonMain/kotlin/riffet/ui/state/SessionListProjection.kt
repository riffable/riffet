package riffet.ui.state

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import riffet.contracts.AgentMember
import riffet.contracts.Project
import riffet.contracts.Session
import riffet.contracts.SessionState
import riffet.contracts.WorkItemSummary
import riffet.i18n.L10n
import riffet.shared.MemberRowState
import riffet.shared.callOriginSessionId
import riffet.shared.memberRowState
import riffet.shared.sortTeamMembers
import riffet.ui.home.ServerScopeKind
import riffet.ui.home.inServerScope
import riffet.ui.sessionlist.ProjectGroupSummary
import riffet.ui.sessionlist.SessionFilter
import riffet.ui.sessionlist.SessionListContent
import riffet.ui.sessionlist.SidebarLayout
import riffet.ui.sessionlist.activityAt
import riffet.ui.sessionlist.isDoneUnseen
import riffet.ui.sessionlist.isRunningSession
import riffet.ui.sessionlist.needsYou
import riffet.ui.sessionlist.projectGroupSummary
import riffet.ui.sessionlist.sessionListContent
import riffet.ui.sessionlist.unlistedSessionIds
import riffet.ui.timeline.localDayStart
import riffet.ui.timeline.instantMillis
import riffet.ui.timeline.platformNowMillis

private data class SessionPriority(
    val state: SessionState,
    val error: String?,
    val activeSince: String?,
    val unseenFailure: Boolean,
)

private val calledSessionOrder = compareByDescending<Session>(::needsYou)
    .thenByDescending(::isRunningSession)
    .thenByDescending { instantMillis(activityAt(it)) }
    .thenByDescending { instantMillis(it.createdAt) }

/** A list with only metadata changes or reordered rows keeps the displayed priority revision. */
internal fun Flow<SessionListState>.presentations(): Flow<SessionListPresentation> = flow {
    var previousSessions: List<Session>? = null
    var previousProjects: List<Project>? = null
    var previousWorkItems: List<WorkItemSummary>? = null
    var previousObjectServers: Map<String, String>? = null
    var previousSelfServerId: String? = null
    var previousHasPeers: Boolean? = null
    var previousLocale: String? = null
    var previousTeamMembers: List<AgentMember>? = null
    var previousTeamOrder: List<String>? = null

    var byId: Map<String, Session> = emptyMap()
    var callsByCaller: Map<String, List<Session>> = emptyMap()
    var waiting: Set<String> = emptySet()
    var active: List<Session> = emptyList()
    var priorities: Map<String, SessionPriority> = emptyMap()
    var criticalRevision = 0L

    var projectNames: Map<String, String> = emptyMap()
    var workItemsById: Map<String, WorkItemSummary> = emptyMap()
    var defaultUnlistedIds: Set<String> = emptySet()
    var defaultScopedSessions: List<Session> = emptyList()
    var defaultProjectContent = SessionListContent(emptyList(), emptyList(), emptyList(), emptyList())
    var defaultProjectSummaries: Map<String, ProjectGroupSummary> = emptyMap()
    var defaultTimeContent = SessionListContent(emptyList(), emptyList(), emptyList(), emptyList())
    var defaultTimeDayStart = Long.MIN_VALUE
    var sortedTeamMembers: List<AgentMember> = emptyList()
    var teamMemberRowStates: Map<String, MemberRowState> = emptyMap()

    collect { list ->
        val sessionsChanged = list.sessions !== previousSessions
        val projectsChanged = list.projects !== previousProjects
        val objectServersChanged = list.objectServers != previousObjectServers
        val selfServerChanged = list.selfServerId != previousSelfServerId
        val hasPeers = list.servers.any { it.self != true && it.outbound && it.compatible }
        val hasPeersChanged = hasPeers != previousHasPeers
        val locale = L10n.locale
        val localeChanged = locale != previousLocale
        val dayStart = localDayStart(platformNowMillis())
        val dayStartChanged = dayStart != defaultTimeDayStart

        if (sessionsChanged) {
            val nextById = HashMap<String, Session>(list.sessions.size)
            val nextWaiting = HashSet<String>()
            val nextActive = ArrayList<Session>()
            val nextPriorities = HashMap<String, SessionPriority>()
            for (session in list.sessions) {
                nextById.getOrPut(session.id) { session }
                val state = session.state
                if (state.active && session.archivedAt == null) nextActive += session
                if (state == SessionState.WAITING) nextWaiting += session.id
                if (state == SessionState.WAITING || state == SessionState.CANCELLING ||
                    state == SessionState.FAILED || state == SessionState.INTERRUPTED || session.error != null
                ) {
                    nextPriorities[session.id] = SessionPriority(
                        state, session.error, session.activeSince, state == SessionState.FAILED && isDoneUnseen(session),
                    )
                }
            }
            if (nextPriorities != priorities) {
                priorities = nextPriorities
                criticalRevision++
            }
            if (active != nextActive) active = nextActive
            if (nextWaiting != waiting) waiting = nextWaiting
            byId = nextById
        }
        if (projectsChanged) {
            projectNames = list.projects.associate { it.id to it.name }
        }
        if (sessionsChanged || objectServersChanged) {
            val calls = HashMap<String, MutableList<Session>>()
            for (target in list.sessions) {
                val callerId = target.callOriginSessionId ?: continue
                if (target.archivedAt == null && list.serverOf(target.id) == list.serverOf(callerId)) {
                    calls.getOrPut(callerId) { ArrayList() }.add(target)
                }
            }
            calls.values.forEach { it.sortWith(calledSessionOrder) }
            callsByCaller = calls
        }
        if (list.workItems !== previousWorkItems) {
            workItemsById = list.workItems?.associateBy { it.id }.orEmpty()
            previousWorkItems = list.workItems
        }
        if (sessionsChanged || projectsChanged) {
            defaultUnlistedIds = unlistedSessionIds(list.sessions, null, list.projects)
        }
        val scopeChanged = sessionsChanged || projectsChanged || objectServersChanged || selfServerChanged || hasPeersChanged
        if (scopeChanged) {
            val defaultServerScope = if (hasPeers) ServerScopeKind.RELEVANT else ServerScopeKind.ALL
            defaultScopedSessions = list.sessions.filter { session ->
                session.id !in defaultUnlistedIds && (
                    defaultServerScope == ServerScopeKind.ALL ||
                        inServerScope(session, defaultServerScope, null, list.selfServerId, list.objectServers)
                    )
            }
        }
        if (projectsChanged || scopeChanged || localeChanged) {
            defaultProjectContent = sessionListContent(
                projects = list.projects,
                sessions = defaultScopedSessions,
                query = "",
                filter = SessionFilter.ALL,
                scope = null,
                layout = SidebarLayout.PROJECT,
                dayStartMillis = 0L,
                openSessionId = null,
            )
            defaultProjectSummaries = defaultProjectContent.groups.associate { group ->
                group.project.id to projectGroupSummary(group.sessions, openSessionId = null)
            }
        }
        if (projectsChanged || scopeChanged || localeChanged || dayStartChanged) {
            defaultTimeContent = sessionListContent(
                projects = list.projects,
                sessions = defaultScopedSessions,
                query = "",
                filter = SessionFilter.ALL,
                scope = null,
                layout = SidebarLayout.TIME,
                dayStartMillis = dayStart,
                openSessionId = null,
            )
            defaultTimeDayStart = dayStart
        }
        val teamOrder = list.settings?.teamMemberOrder
        val teamChanged = list.teamMembers !== previousTeamMembers || teamOrder != previousTeamOrder
        if (teamChanged) {
            val members = list.teamMembers
            sortedTeamMembers = if (members.isNullOrEmpty()) emptyList()
            else sortTeamMembers(members, teamOrder)
            previousTeamMembers = members
            previousTeamOrder = teamOrder
        }
        if (teamChanged || projectsChanged || sessionsChanged || objectServersChanged) {
            val members = list.teamMembers
            teamMemberRowStates = if (sortedTeamMembers.isEmpty() || members == null) emptyMap()
            else sortedTeamMembers.associate { member ->
                member.id to memberRowState(member, list.projects, list.sessions, members, list.objectServers)
            }
        }

        previousSessions = list.sessions
        previousProjects = list.projects
        previousObjectServers = list.objectServers
        previousSelfServerId = list.selfServerId
        previousHasPeers = hasPeers
        previousLocale = locale

        val badges = if (waiting.isEmpty()) riffet.shared.WaitingCounts(0, 0)
        else riffet.shared.waitingCounts(list.sessions, list.projects, list.teamMembers != null)
        emit(
            SessionListPresentation(
                list = list,
                criticalSessionRevision = criticalRevision,
                waitingSessionIds = waiting,
                sessionsById = byId,
                callsByCaller = callsByCaller,
                activeSessions = active,
                badges = badges,
                projectNames = projectNames,
                workItemsById = workItemsById,
                defaultUnlistedIds = defaultUnlistedIds,
                defaultScopedSessions = defaultScopedSessions,
                defaultProjectContent = defaultProjectContent,
                defaultProjectSummaries = defaultProjectSummaries,
                defaultTimeContent = defaultTimeContent,
                defaultTimeDayStart = defaultTimeDayStart,
                sortedTeamMembers = sortedTeamMembers,
                teamMemberRowStates = teamMemberRowStates,
                locale = locale,
            ),
        )
    }
}

internal fun mergeDelta(held: List<Session>, changed: List<Session>, removed: List<String>): List<Session> {
    val byId = held.associateBy { it.id }
    val gone = removed.toHashSet()
    val replaced = changed.filter { it.id !in gone }.map { session -> byId[session.id]?.takeIf { it.updatedAt > session.updatedAt } ?: session }
    val replacedIds = replaced.mapTo(HashSet()) { it.id }
    return (held.filter { it.id !in gone && it.id !in replacedIds } + replaced).sortedByDescending { it.lastActivityAt ?: it.createdAt }
}

internal fun reconcileSessions(held: List<Session>, incoming: List<Session>): List<Session> {
    val byId = held.associateBy { it.id }
    return incoming.map { session -> byId[session.id]?.takeIf { it.updatedAt > session.updatedAt } ?: session }
}
