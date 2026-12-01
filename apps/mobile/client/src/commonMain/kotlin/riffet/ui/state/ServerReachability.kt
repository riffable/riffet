package riffet.ui.state

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import riffet.contracts.REACHABILITY_MS_OFFLINE_RETRY
import riffet.contracts.REACHABILITY_MS_PROVEN_HOLD
import riffet.contracts.REACHABILITY_MS_SETTLE
import riffet.contracts.REACHABILITY_MS_SETTLE_RETRY
import riffet.shared.AppLog
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.ui.timeline.platformNowMillis

/** What is known about reaching the entry server (docs/MOBILE.md「连接状态」). */
enum class Reachability {
    /** The server answered since the last failure. */
    REACHABLE,

    /** Starting, back in front, on a new network, or a request failed: not yet a verdict. */
    CHECKING,

    /** Every known address was asked, past the settle window, and none answered. */
    UNREACHABLE,

    /** The device has no usable network. */
    NO_NETWORK,
}

/**
 * The one owner of "is the server there" for an installed store. Streams and reads report what
 * happened to them ([reached], [failed]); none of them decides on its own that the app is offline.
 * It keeps no timer of its own once offline: the streams' redials and the list poll report failures,
 * and each may ask for a probe at most every [REACHABILITY_MS_OFFLINE_RETRY].
 *
 * A failure starts a check: [probe] asks every known address of the server at once and moves the
 * route to one that answers. The server is [Reachability.UNREACHABLE] only once a probe failed and
 * [SETTLE_MILLIS] have passed since the app started, came back to the front, changed network or
 * first failed, so a first dial that loses a race with Wi-Fi or mDNS never reads as offline.
 * Recovering is immediate, and [recovered] tells every stream to redial now instead of waiting out
 * its backoff.
 *
 * While [paused] (the app is away and its streams were stopped on purpose) failures are not news and
 * the state is held as it was.
 */
class ServerReachability(
    private val scope: CoroutineScope,
    private val probe: suspend () -> Boolean,
    private val now: () -> Long = ::platformNowMillis,
    /** Called with [recovered]; for the owner, which then needs no collector of its own. */
    private val onRecovered: () -> Unit = {},
) {
    private val _state = MutableStateFlow(Reachability.CHECKING)
    val state: StateFlow<Reachability> = _state.asStateFlow()

    private val _recovered = MutableSharedFlow<Unit>(extraBufferCapacity = 1, onBufferOverflow = BufferOverflow.DROP_OLDEST)

    /** The server answered again after a failure: redial and re-read now. */
    val recovered: SharedFlow<Unit> = _recovered.asSharedFlow()

    /** When the server last answered anything; null before it first did in this process. */
    var lastReachedAt: Long? = null
        private set

    private var settleFrom = now()
    private var failedSince: Long? = null
    private var provenAt: Long? = null
    private var probedAt: Long? = null
    private var paused = false
    private var networkAvailable = true
    private var checking: Job? = null

    /** Something from the server arrived: a frame, a read, a proof. */
    fun reached() {
        val at = now()
        lastReachedAt = at
        val hadFailed = failedSince != null
        failedSince = null
        checking?.cancel()
        checking = null
        if (!networkAvailable) return
        move(Reachability.REACHABLE, "reached")
        if (hadFailed) {
            _recovered.tryEmit(Unit)
            onRecovered()
        }
    }

    /** A read or a dial failed at the network level; [what] is for the log. */
    fun failed(what: String) {
        if (paused || !networkAvailable) return
        val at = now()
        // A probe just proved the server there: this stream has a reason of its own, and its backoff handles it.
        if (_state.value == Reachability.REACHABLE && provenAt?.let { at - it < PROVEN_HOLD_MILLIS } == true) return
        if (failedSince == null) failedSince = at
        if (_state.value == Reachability.REACHABLE) move(Reachability.CHECKING, "failed $what")
        // Offline: the streams keep redialling on their own backoff, and each failure may ask again, not more often than this.
        if (_state.value == Reachability.UNREACHABLE && probedAt?.let { at - it < OFFLINE_RETRY_MILLIS } == true) return
        startChecking()
    }

    /** The platform's default network came or went. */
    fun network(available: Boolean) {
        if (available == networkAvailable) {
            if (available) settleFrom = now()
            return
        }
        networkAvailable = available
        checking?.cancel()
        checking = null
        if (!available) {
            move(Reachability.NO_NETWORK, "network lost")
            return
        }
        settleFrom = now()
        move(Reachability.CHECKING, "network back")
        if (!paused) startChecking()
    }

    /** The app left the front and its streams were stopped on purpose. */
    fun paused() {
        paused = true
        checking?.cancel()
        checking = null
    }

    /** The app is in front again; whatever was not known to answer is checked now. */
    fun resumed() {
        paused = false
        settleFrom = now()
        if (!networkAvailable) return
        if (_state.value != Reachability.REACHABLE) {
            move(Reachability.CHECKING, "resumed")
            startChecking()
        }
    }

    /** Retry, by hand: whatever backoff was running, every address is asked now. */
    fun retryNow() {
        if (!networkAvailable) return
        settleFrom = now()
        if (_state.value == Reachability.REACHABLE) return
        checking?.cancel()
        checking = null
        move(Reachability.CHECKING, "retry")
        startChecking()
    }

    private fun startChecking() {
        if (checking?.isActive == true) return
        checking = scope.launch { confirm() }
    }

    /**
     * Probes until the server answers or the settle window has passed; then says offline and stops.
     * It never schedules itself while offline: the next failure, network, return to the front or retry asks again.
     */
    private suspend fun confirm() {
        while (true) {
            probedAt = now()
            val answered = try {
                probe()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                AppLog.log(TAG, "probe failed ${failure::class.simpleName}: ${failure.message}")
                false
            }
            if (answered) {
                checking = null
                provenAt = now()
                reached()
                return
            }
            val windowFrom = maxOf(settleFrom, failedSince ?: settleFrom)
            if (now() - windowFrom < SETTLE_MILLIS) {
                delay(SETTLE_RETRY_MILLIS)
                continue
            }
            checking = null
            move(Reachability.UNREACHABLE, "no address answered")
            return
        }
    }

    private fun move(next: Reachability, reason: String) {
        val previous = _state.value
        if (previous == next) return
        _state.value = next
        AppLog.log(TAG, "$previous -> $next ($reason)")
    }

    companion object {
        private const val TAG = "reach"

        /** How long after a start, a return to the front, a new network or a first failure the app keeps trying before it says offline. */
        const val SETTLE_MILLIS = REACHABILITY_MS_SETTLE.toLong()
        private const val SETTLE_RETRY_MILLIS = REACHABILITY_MS_SETTLE_RETRY.toLong()
        private const val PROVEN_HOLD_MILLIS = REACHABILITY_MS_PROVEN_HOLD.toLong()

        /** Once offline, the least time between two probes that failures ask for. */
        private const val OFFLINE_RETRY_MILLIS = REACHABILITY_MS_OFFLINE_RETRY.toLong()
    }
}

/**
 * The probe when a host gives none: whether the installed address answers at all. A typed error is
 * still a Riffet server answering; it cannot move the route.
 */
internal suspend fun RiffetApi.answers(): Boolean = try {
    withTimeoutOrNull(PROBE_TIMEOUT_MILLIS) { authStatus(); true } ?: false
} catch (cancellation: CancellationException) {
    throw cancellation
} catch (http: RiffetHttpException) {
    http.code != null
} catch (_: Throwable) {
    false
}

private const val PROBE_TIMEOUT_MILLIS = 4_000L
