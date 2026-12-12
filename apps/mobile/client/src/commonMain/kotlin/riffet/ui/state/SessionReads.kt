package riffet.ui.state

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import kotlin.coroutines.CoroutineContext
import riffet.contracts.Bootstrap
import riffet.contracts.Session
import riffet.shared.RiffetApi
import riffet.shared.sessionsIfChanged
import riffet.shared.sessionsSince

/**
 * A single server's session reads. The host poll and list pushes share one in-flight read.
 * A push while reading replaces the pending revision, including a lower one after a restart.
 * A missing revision is a real request, even if the preceding read answered 304.
 */
internal class SessionReads(
    private val scope: CoroutineScope,
    private val api: RiffetApi,
    private val background: CoroutineContext,
    private val enabled: () -> Boolean,
    private val bootstrap: () -> Job?,
    private val held: () -> List<Session>,
    private val onFailure: (Throwable) -> Unit,
    private val onAnswer: (List<Session>?, List<String>) -> Unit,
) {
    private var active: Deferred<Result<Unit>>? = null
    private var pending = false
    private var revision: Long? = null

    private var issued = 0L
    private var applied = 0L
    private var etag: String? = null
    private var delta = false

    fun begin() = ++issued

    fun acceptBootstrap(read: Long, value: Bootstrap): Boolean {
        if (read <= applied) return false
        applied = read
        delta = value.protocol?.features?.contains("list-delta") == true
        etag = value.revisions?.sessions?.let { "W/\"$it\"" }
        return true
    }

    fun invalidate() {
        etag = null
        applied = begin()
    }

    private fun matches(value: Long?) = value != null && etag == "W/\"$value\""

    fun changed(value: Long?) {
        if (!enabled() || !scope.isActive) return
        if (active != null) {
            pending = true
            revision = value
        } else if (!matches(value)) {
            start(pushed = true, value)
        }
    }

    suspend fun poll() {
        if (!enabled() || !scope.isActive) return
        val task = active ?: start(pushed = false, null)
        try {
            task.await().getOrThrow()
        } catch (cancelled: CancellationException) {
            // Unlinking this peer must not cancel the host's poll of the other peers.
            currentCoroutineContext().ensureActive()
            if (enabled() && scope.isActive) throw cancelled
        }
    }

    private fun start(pushed: Boolean, requested: Long?): Deferred<Result<Unit>> {
        val task = scope.async(start = CoroutineStart.LAZY) {
            try {
                runCatching {
                    val refresh = bootstrap()
                    if (refresh != null) {
                        refresh.join()
                        if (!pushed || matches(requested)) return@runCatching
                    }
                    // One retry if a local write overtook the answer.
                    repeat(2) { if (!enabled() || read()) return@runCatching }
                }
            } finally {
                if (active === coroutineContext[Job]) {
                    active = null
                    if (pending) {
                        pending = false
                        changed(revision)
                    }
                }
            }
        }
        active = task
        task.start()
        return task
    }

    fun cancel() {
        invalidate()
        pending = false
        active?.cancel()
        active = null
    }

    /** Null sessions is a 304 or revision-only response. A null answer is an obsolete delta. */
    private class Answer(val etag: String?, val sessions: List<Session>? = null, val removed: List<String> = emptyList())

    private suspend fun read(): Boolean {
        val read = begin()
        val before = held()
        val validator = etag
        val since = if (delta) validator?.removePrefix("W/")?.trim('"')?.toLongOrNull() else null
        val answer = try {
            withContext(background) { fetch(before, validator, since) }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Throwable) {
            if (enabled() && read > applied) onFailure(error)
            throw error
        }
        if (!enabled()) return true
        if (answer == null || read <= applied || answer.sessions != null && held() !== before) return false
        applied = read
        etag = answer.etag
        onAnswer(answer.sessions, answer.removed)
        return true
    }

    /** Capture the input and validator together. Reconcile, sort and find removals off the owner. */
    private suspend fun fetch(before: List<Session>, validator: String?, since: Long?): Answer? {
        fun full(fresh: List<Session>, next: String?): Answer {
            val present = fresh.mapTo(HashSet()) { it.id }
            val removed = before.mapNotNull { it.id.takeUnless(present::contains) }
            return Answer(next, reconcileSessions(before, fresh), removed)
        }
        if (since == null) {
            val answer = api.sessionsIfChanged(validator)
            return answer.items?.let { full(it, answer.etag) } ?: Answer(validator)
        }
        val answer = api.sessionsSince(since, validator) ?: return Answer(validator)
        val change = answer.delta
        if (change.full == true) return full(change.sessions, answer.etag)
        if (change.revision < since) return null
        val removed = change.removed.orEmpty()
        if (change.sessions.isEmpty() && removed.isEmpty()) return Answer(answer.etag)
        val known = if (removed.isEmpty()) emptyList() else {
            val ids = removed.toHashSet()
            before.mapNotNull { it.id.takeIf(ids::contains) }
        }
        return Answer(answer.etag, mergeDelta(before, change.sessions, removed), known)
    }
}
