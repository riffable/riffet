package riffet.ui.sessionlist

import riffet.contracts.Project
import riffet.contracts.Session
import riffet.contracts.SessionState

/**
 * The list page's filter chips, the iPhone's `HomeFilter`. 已归档 is the old 显示已归档 toggle: it
 * shows what the live list hides (archived sessions and those of archived projects), nothing else.
 * 未读 is what finished while nobody looked ([isDoneUnseen]), as on every client.
 */
enum class SessionFilter { ALL, RUNNING, WAITING, UNREAD, ARCHIVED }

/** The stored form of [SessionFilter]; anything unrecognized is 全部. */
fun sessionFilter(raw: String?): SessionFilter = SessionFilter.entries.firstOrNull { it.name == raw } ?: SessionFilter.ALL

/**
 * Per-group status counts shown on a collapsed project header; excludes the open conversation.
 * [SessionState.WAITING] sessions are already lifted into the top 待处理 section, so the collapsed
 * summary only reflects running and unread sessions hidden inside the group.
 */
data class ProjectGroupSummary(
    val runningCount: Int = 0,
    val unreadCount: Int = 0,
)

fun projectGroupSummary(sessions: List<Session>, openSessionId: String? = null): ProjectGroupSummary {
    var running = 0
    var unread = 0
    for (session in sessions) {
        if (session.id == openSessionId) continue
        when {
            isRunningSession(session) -> running++
            isDoneUnseen(session) -> unread++
        }
    }
    return ProjectGroupSummary(running, unread)
}

/** What the list page draws: the live card (waiting, then running) and 置顶 above the layout's own groups or bands. */
data class SessionListContent(
    /** Waiting sessions first, then running ones: the card at the top of the page. Pinned or not, they live here. */
    val live: List<Session>,
    val pinned: List<Session>,
    /** [SidebarLayout.PROJECT]: the remaining sessions by project. */
    val groups: List<ProjectGroup>,
    /** [SidebarLayout.TIME]: the remaining sessions in time bands. */
    val buckets: List<TimeBucket>,
) {
    val isEmpty: Boolean get() = live.isEmpty() && pinned.isEmpty() && groups.isEmpty() && buckets.isEmpty()
}

/**
 * The list page's rule, layered over the sidebar's: [visibleGroups] / [timeBuckets] decide what a
 * query matches and which archived projects take their sessions with them, exactly as before, so the
 * two layouts keep their different search scopes (cwd only in project groups). On top of that:
 *
 *  - [filter] keeps running / waiting / unread sessions (and [openSessionId] under unread), or
 *    only what the live list hides;
 *  - [scope] keeps one sidebar group — a worktree's sessions count for their original project;
 *  - waiting and running sessions are lifted into the live card, then pinned ones into 置顶, and a project
 *    whose sessions all moved up leaves no empty group behind. Only a project that has no session
 *    at all (and only under 全部 without a query) keeps its 还没有会话 row, the way to start one there.
 */
fun sessionListContent(
    projects: List<Project>,
    sessions: List<Session>,
    query: String,
    filter: SessionFilter,
    scope: String?,
    layout: SidebarLayout,
    dayStartMillis: Long,
    openSessionId: String? = null,
): SessionListContent {
    val archived = filter == SessionFilter.ARCHIVED
    // Both layouts already exclude archived projects and sessions in the normal view.
    // Only the archive needs to subtract live rows, and only a project scope needs owners.
    val exclude = if (archived) sidebarOwners(projects, sessions, showArchived = false).keys else emptySet()
    val owner = if (scope != null) sidebarOwners(projects, sessions, showArchived = true) else emptyMap()
    fun keep(session: Session): Boolean =
        session.id !in exclude &&
            (scope == null || owner[session.id] == scope) &&
            when (filter) {
                SessionFilter.RUNNING -> isActiveSession(session)
                SessionFilter.WAITING -> needsYou(session)
                // The open conversation stays put while it is being read.
                SessionFilter.UNREAD -> session.id == openSessionId || isDoneUnseen(session)
                SessionFilter.ALL, SessionFilter.ARCHIVED -> true
            }
    // [ordered]: [matched] is already in [compareSessions] order, which filtering keeps.
    fun lifted(matched: List<Session>, ordered: Boolean): Pair<List<Session>, List<Session>> {
        fun inOrder(part: List<Session>) = if (ordered) part else sortSessions(part)
        val waiting = inOrder(matched.filter { it.state == SessionState.WAITING })
        val running = inOrder(matched.filter { isActiveSession(it) && it.state != SessionState.WAITING })
        val pinned = inOrder(matched.filter { it.pinnedAt != null && !isActiveSession(it) })
        return (waiting + running) to pinned
    }

    return when (layout) {
        SidebarLayout.PROJECT -> {
            val groups = visibleGroups(projects, sessions, query, archived)
                .filter { scope == null || it.project.id == scope }
            val (live, pinned) = lifted(groups.flatMap { group -> group.sessions.filter(::keep) }, ordered = false)
            val moved = (live + pinned).mapTo(mutableSetOf()) { it.id }
            val rest = groups.mapNotNull { group ->
                val remaining = group.sessions.filter { keep(it) && it.id !in moved }
                val keepEmpty = group.sessions.isEmpty() && filter == SessionFilter.ALL
                if (remaining.isEmpty() && !keepEmpty) null else group.copy(sessions = remaining)
            }
            SessionListContent(live, pinned, rest, emptyList())
        }
        SidebarLayout.TIME -> {
            val matched = timelineSessions(projects, sessions, query, archived).filter(::keep)
            val (live, pinned) = lifted(matched, ordered = true)
            val moved = (live + pinned).mapTo(mutableSetOf()) { it.id }
            SessionListContent(live, pinned, emptyList(), timeBandsInOrder(matched.filter { it.id !in moved }, dayStartMillis))
        }
    }
}
