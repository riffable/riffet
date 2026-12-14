package riffet.ui.state

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.withContext
import kotlin.coroutines.CoroutineContext
import riffet.cache.MAIN_LANE
import riffet.cache.TimelineCache
import riffet.cache.TimelineSnapshot
import riffet.contracts.CLIENT_WORK_BUDGET_NOTIFICATION_ROWS
import riffet.contracts.CLIENT_WORK_BUDGET_RECENT_SESSIONS
import riffet.contracts.Session
import riffet.contracts.SessionKind
import riffet.contracts.SyncMode
import riffet.core.timelineItem
import riffet.shared.RiffetApi
import riffet.shared.RiffetUnauthenticatedException
import riffet.shared.rejectsDevice
import riffet.shared.SyncCursor
import riffet.shared.syncChanges

/** A store's off-screen transcript updates. SessionLists owns the single pass and peer
 * identity, SessionSync owns the open lane. This reader never mutates the open lane. */
internal class SessionPrefetch(
    private val api: RiffetApi,
    private val cache: TimelineCache,
    private val core: StateStore,
    private val background: CoroutineContext,
    private val backgroundWork: BackgroundWork,
    private val unauthenticated: StateFlow<Boolean>,
    private val signedOut: () -> Unit,
) {
    private val window get() = cache.window

    suspend fun candidates(sessions: List<Session>, owners: Map<String, String>, offline: Set<String>): List<Session> =
        backgroundWork.run(BackgroundWork.Slice.PREFETCH_PLAN) {
            val compute: () -> List<Session> = {
                riffet.ui.sessionlist.recentSessions(sessions, CLIENT_WORK_BUDGET_RECENT_SESSIONS) { session ->
                    if (session.kind == SessionKind.NATIVE && session.archivedAt == null && owners[session.id] !in offline)
                        session.activityStamp() else null
                }
            }
            if (backgroundWork === BackgroundWork.Direct) withContext(background) { compute() } else compute()
        }

    suspend fun prefetch(session: Session, current: () -> Boolean) {
        val needed = backgroundWork.run(BackgroundWork.Slice.PREFETCH_READ) {
            current() && session.id != core.value.sessionId && cache.meta(session.id)?.activity != session.activityStamp()
        }
        if (needed) updateStored(session, current, backgroundWork)
    }

    private suspend fun updateStored(session: Session, current: () -> Boolean, work: BackgroundWork) {
        val epoch = core.value.epoch
        fun stale() = unauthenticated.value || !current() || core.value.epoch != epoch || session.id == core.value.sessionId
        if (stale()) return
        val target = api.forServer(api.serverOf(session.id))
        val read = work.run(BackgroundWork.Slice.PREFETCH_READ) {
            if (stale()) null else cache.readForPrefetch(session.id)
        } ?: return
        if (stale()) return
        val stored = read.stored
        val cursor = stored?.meta?.let { meta -> meta.lastSeq?.let { SyncCursor(meta.generation, it) } }
        // Network waits must not occupy a worker. Recheck the visit before building the result.
        val changes = try {
            withContext(background) { target.syncChanges(session.id, MAIN_LANE, cursor, window) }
        } catch (error: RiffetUnauthenticatedException) {
            // Linked responses preserve the peer's status. Only the entry can reject this device.
            if (error.rejectsDevice() && current()) signedOut()
            return
        }
        if (stale()) return
        val stamp = session.activityStamp()
        val snapshot = work.run(BackgroundWork.Slice.PREFETCH_BUILD) {
            if (stale()) return@run null
            val build: () -> TimelineSnapshot? = {
                val target = RowWindow(window)
                val delta = changes.mode == SyncMode.DELTA && stored != null && cursor != null && changes.generation == cursor.generation &&
                    (changes.from == null || changes.from == cursor.seq + 1)
                when {
                    delta -> {
                        target.install(stored.meta.generation, stored.rows, stored.meta.hasBefore, sizes = stored.sizes)
                        target.drain()
                        target.apply(changes.rows, changes.deletes.orEmpty(), seq = changes.to ?: changes.headSeq)
                        val (changed, deleted) = target.drain()
                        TimelineSnapshot(session.id, MAIN_LANE, changes.generation, changes.to ?: changes.headSeq, target.hasBefore, target.list, changed, deleted, activity = stamp, sizes = target.sizes())
                    }
                    changes.mode == SyncMode.SNAPSHOT -> {
                        target.install(changes.generation, changes.rows, changes.hasBefore ?: true)
                        TimelineSnapshot(session.id, MAIN_LANE, changes.generation, changes.headSeq, target.hasBefore, target.list, activity = stamp, sizes = target.sizes())
                    }
                    else -> null
                }
            }
            if (work === BackgroundWork.Direct) withContext(background) { build() } else build()
        } ?: return
        work.run(BackgroundWork.Slice.PREFETCH_SAVE) {
            if (!stale()) read.save(snapshot)
        }
    }

    suspend fun storedReply(session: Session, current: () -> Boolean): String? {
        try {
            // Notification text is foreground demand even when another page is scrolling.
            if (cache.meta(session.id)?.activity != session.activityStamp()) updateStored(session, current, BackgroundWork.Direct)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Throwable) {
            // The stored copy, if any, still says something.
        }
        if (!current()) return null
        val stored = cache.load(session.id) ?: return null
        return withContext(background) {
            latestReply(stored.rows.takeLast(CLIENT_WORK_BUDGET_NOTIFICATION_ROWS).mapNotNull { timelineItem(it, session.id) })
        }?.takeIf { current() }
    }
}
