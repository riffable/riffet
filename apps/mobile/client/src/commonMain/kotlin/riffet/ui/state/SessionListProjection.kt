package riffet.ui.state

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import riffet.contracts.Session
import riffet.contracts.SessionState
import riffet.ui.sessionlist.isDoneUnseen

private data class SessionPriority(
    val state: SessionState,
    val error: String?,
    val activeSince: String?,
    val unseenFailure: Boolean,
)

/** A list with only metadata changes or reordered rows keeps the displayed priority revision. */
internal fun Flow<SessionListState>.presentations(): Flow<SessionListPresentation> = flow {
    var previousSessions: List<Session>? = null
    var byId: Map<String, Session> = emptyMap()
    var waiting: Set<String> = emptySet()
    var active: List<Session> = emptyList()
    var priorities: Map<String, SessionPriority> = emptyMap()
    var criticalRevision = 0L

    collect { list ->
        if (list.sessions !== previousSessions) {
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
            previousSessions = list.sessions
        }
        val badges = if (waiting.isEmpty()) riffet.shared.WaitingCounts(0, 0)
        else riffet.shared.waitingCounts(list.sessions, list.projects, list.teamMembers != null)
        emit(SessionListPresentation(list, criticalRevision, waiting, byId, active, badges))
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
