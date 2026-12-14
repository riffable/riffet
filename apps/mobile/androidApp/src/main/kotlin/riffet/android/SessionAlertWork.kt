package riffet.android

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import riffet.contracts.SessionState

/** Main-only. A notification slot has at most one pending read. User replies and
 * approvals have their own lifetime and are never cancelled along with a read. */
internal class SessionAlertWork {
    private class Read(val state: SessionState, val job: Job)
    private val pending = mutableMapOf<Pair<String, String>, Read>()
    val isEmpty get() = pending.isEmpty()

    fun <T> submit(
        scope: CoroutineScope,
        origin: String,
        id: String,
        state: SessionState,
        load: suspend () -> T,
        publish: (T) -> Unit,
    ) {
        val key = origin to id
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            ensureActive()
            val read = Read(state, coroutineContext.job)
            pending.put(key, read)?.job?.cancel()
            try {
                val result = load()
                ensureActive()
                if (pending[key] === read) {
                    pending.remove(key)
                    publish(result)
                }
            } finally {
                if (pending[key] === read) pending.remove(key)
            }
        }
    }

    fun cancel(origin: String, id: String) {
        pending.remove(origin to id)?.job?.cancel()
    }

    fun reconcile(origin: String, states: Map<String, SessionState>) {
        // Cancellation may synchronously run a finally block that changes pending.
        for ((source, id) in pending.keys.toList()) {
            if (source == origin && states[id] != pending[source to id]?.state) cancel(source, id)
        }
    }
}
