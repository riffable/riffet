package riffet.ui.state

import kotlinx.coroutines.flow.FlowCollector
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine

/**
 * What a page shows about its connection (docs/MOBILE.md「连接状态」). Derived from [Reachability] and the
 * page's own stream, never stored: no single dial or read decides it, and a stream stopped on purpose
 * is not a failure.
 */
sealed interface ConnectionView {
    /** Nothing to say: the page is current. */
    data object Current : ConnectionView

    /** Connecting, reconnecting or catching up the device's copy; the server is not known to be gone. */
    data object Syncing : ConnectionView

    /** The device has no network; [syncedAt] is when what is on screen was last confirmed. */
    data class NoNetwork(val syncedAt: Long?) : ConnectionView

    /** Every address of the server was tried, past the settle window; [syncedAt] as for [NoNetwork]. */
    data class Offline(val syncedAt: Long?) : ConnectionView

    /** The server answers but this conversation's stream gave up; [reason] says why. */
    data class Disconnected(val reason: String) : ConnectionView
}

/** Whether the composer may send: an uncertain result is the outbox's to settle, a server known to be gone is not. */
val ConnectionView.canSend: Boolean
    get() = this is ConnectionView.Current || this is ConnectionView.Syncing

/** Whether retrying by hand means anything: the server is gone or the stream gave up. */
val ConnectionView.retryable: Boolean
    get() = this is ConnectionView.Offline || this is ConnectionView.Disconnected

/** The open conversation's view; with none open, the server's. */
fun conversationView(reachability: Reachability, connection: RiffetConnectionState, cachedAt: Long?, lastReachedAt: Long?): ConnectionView {
    val syncedAt = cachedAt ?: lastReachedAt
    return when {
        reachability == Reachability.NO_NETWORK -> ConnectionView.NoNetwork(syncedAt)
        reachability == Reachability.UNREACHABLE -> ConnectionView.Offline(syncedAt)
        connection is RiffetConnectionState.Failed -> ConnectionView.Disconnected(connection.reason)
        connection == RiffetConnectionState.Idle -> ConnectionView.Current
        connection == RiffetConnectionState.Live && cachedAt == null -> ConnectionView.Current
        else -> ConnectionView.Syncing
    }
}

/**
 * The session list's view: only a server known to be gone (or no network) turns the saved list into an
 * offline one. A read the server itself refused is reported by the list's own error.
 */
fun listView(reachability: Reachability, list: SessionListState, lastReachedAt: Long?): ConnectionView {
    val syncedAt = list.cachedAt ?: lastReachedAt
    return when (reachability) {
        Reachability.NO_NETWORK -> ConnectionView.NoNetwork(syncedAt)
        Reachability.UNREACHABLE -> ConnectionView.Offline(syncedAt)
        Reachability.CHECKING -> ConnectionView.Syncing
        // A refresh of a list already read is the pull-to-refresh's own to show.
        Reachability.REACHABLE -> if (list.cachedAt != null || !list.loaded) ConnectionView.Syncing else ConnectionView.Current
    }
}

/** A [StateFlow] over two others, recomputed on read; like [Projection], it emits only changes. */
internal class Derived<A, B, T>(
    private val a: StateFlow<A>,
    private val b: StateFlow<B>,
    private val derive: (A, B) -> T,
) : StateFlow<T> {
    override val value: T get() = derive(a.value, b.value)
    override val replayCache: List<T> get() = listOf(value)

    override suspend fun collect(collector: FlowCollector<T>): Nothing {
        var started = false
        var last: T? = null
        combine(a, b, derive).collect { next ->
            if (!started || last != next) {
                started = true
                last = next
                collector.emit(next)
            }
        }
        error("unreachable: StateFlow sources never complete")
    }
}
