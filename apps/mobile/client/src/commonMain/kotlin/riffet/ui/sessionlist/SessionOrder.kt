package riffet.ui.sessionlist

import riffet.contracts.Session
import riffet.ui.timeline.instantMillis

/**
 * A list in [compareSessions] order, reading each session's timestamps once. Sorting thousands of
 * sessions with [compareSessions] parses two timestamps per comparison — and, from Swift, crosses the
 * bridge per comparison: 3000 sessions took ~400 ms on the iPhone's main thread. The order is the same,
 * and stable.
 */
fun sortSessions(sessions: List<Session>): List<Session> {
    class Keyed(val session: Session, val group: Int, val first: Long, val second: Long, val third: Long)
    fun time(value: String?): Long = instantMillis(value) ?: 0L
    return sessions.map { session ->
        val created = time(session.createdAt)
        when {
            // Pinned: latest pin first, then latest activity, then latest created.
            session.pinnedAt != null -> Keyed(session, 0, -time(session.pinnedAt), -time(activityAt(session)), -created)
            // Waiting on the reader ranks above running turns; ties stay stable by activeSince.
            needsYou(session) -> Keyed(session, 1, -time(session.activeSince ?: session.createdAt), -created, 0)
            // Other open turns: by when they became active, then created.
            isActiveSession(session) -> Keyed(session, 2, -time(session.activeSince ?: session.createdAt), -created, 0)
            // The rest: latest activity, then latest created.
            else -> Keyed(session, 3, -time(activityAt(session)), -created, 0)
        }
    }.sortedWith(compareBy<Keyed>({ it.group }, { it.first }, { it.second }, { it.third })).map { it.session }
}

/** Stable top-k for prefetch and launcher shortcuts. Null timestamps exclude
 * a candidate. The two callers intentionally use different fallback timestamps. */
fun recentSessions(sessions: List<Session>, limit: Int, stamp: (Session) -> String?): List<Session> {
    if (limit <= 0) return emptyList()
    val selected = ArrayList<Session>(limit)
    val times = ArrayList<String>(limit)
    for (session in sessions) {
        val time = stamp(session) ?: continue
        if (times.size == limit && time <= times.last()) continue
        val before = times.indexOfFirst { it < time }
        val at = if (before < 0) times.size else before
        if (times.size == limit) {
            times.removeAt(limit - 1)
            selected.removeAt(limit - 1)
        }
        times.add(at, time)
        selected.add(at, session)
    }
    return selected
}
