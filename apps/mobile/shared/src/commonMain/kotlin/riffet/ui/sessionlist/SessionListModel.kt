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
 *    at all (and only under 全部 without a query) keeps its 暂无会话 row, the way to start one there.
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
    val live = visibleGroups(projects, sessions, "", false).flatMapTo(mutableSetOf()) { group -> group.sessions.map { it.id } }
    val owner = buildMap {
        visibleGroups(projects, sessions, "", true).forEach { group -> group.sessions.forEach { put(it.id, group.project.id) } }
    }
    fun keep(session: Session): Boolean =
        (session.id in live) != archived &&
            (scope == null || owner[session.id] == scope) &&
            when (filter) {
                SessionFilter.RUNNING -> isActiveSession(session)
                SessionFilter.WAITING -> needsYou(session)
                // The open conversation stays put while it is being read.
                SessionFilter.UNREAD -> session.id == openSessionId || isDoneUnseen(session)
                SessionFilter.ALL, SessionFilter.ARCHIVED -> true
            }
    fun lifted(matched: List<Session>): Pair<List<Session>, List<Session>> {
        val waiting = matched.filter { it.state == SessionState.WAITING }.sortedWith(::compareSessions)
        val running = matched.filter { isActiveSession(it) && it.state != SessionState.WAITING }.sortedWith(::compareSessions)
        val pinned = matched.filter { it.pinnedAt != null && !isActiveSession(it) }.sortedWith(::compareSessions)
        return (waiting + running) to pinned
    }

    return when (layout) {
        SidebarLayout.PROJECT -> {
            val groups = visibleGroups(projects, sessions, query, archived)
                .filter { scope == null || it.project.id == scope }
            val (live, pinned) = lifted(groups.flatMap { group -> group.sessions.filter(::keep) })
            val moved = (live + pinned).mapTo(mutableSetOf()) { it.id }
            val rest = groups.mapNotNull { group ->
                val remaining = group.sessions.filter { keep(it) && it.id !in moved }
                val keepEmpty = group.sessions.isEmpty() && filter == SessionFilter.ALL
                if (remaining.isEmpty() && !keepEmpty) null else group.copy(sessions = remaining)
            }
            SessionListContent(live, pinned, rest, emptyList())
        }
        SidebarLayout.TIME -> {
            val matched = timeBuckets(projects, sessions, query, archived, dayStartMillis).flatMap { it.sessions }.filter(::keep)
                .sortedWith(::compareSessions)
            val (live, pinned) = lifted(matched)
            val moved = (live + pinned).mapTo(mutableSetOf()) { it.id }
            SessionListContent(live, pinned, emptyList(), timeBands(matched.filter { it.id !in moved }, dayStartMillis))
        }
    }
}
