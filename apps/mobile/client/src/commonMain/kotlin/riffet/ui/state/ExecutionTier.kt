package riffet.ui.state

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * Unified foreground/background execution mode for mobile clients.
 *
 * Hosts ([riffet.android.RiffetHost], [riffet.ios.IOSHost]) drive a single [ExecutionTierController],
 * and every UI poller, realtime stream, lease, and cache trimmer gates on this tier instead of
 * ad-hoc screen flags.
 */
enum class ExecutionTier {
    /** Active window/scene: full data plane, interactive polling, prewarm leases, and rendering. */
    FOREGROUND,

    /** Short grace window after leaving the foreground: stops rendering, polling, and prewarm while briefly keeping session streams for fast app switching. */
    BG_GRACE,

    /** Background past grace with an active watch reason (Android keep-alive): pauses full session data streams while keeping the lightweight control plane alive. */
    BG_WATCH,

    /** Background past grace with no watch reason: pauses all streams, pollers, retries, and trims caches so the OS can freeze or suspend the process cleanly. */
    BG_DORMANT,
    ;

    /** Interactive UI pollers, prewarm leases, stats/service monitors, and rendering. */
    val allowInteractiveWork: Boolean
        get() = this == FOREGROUND

    /** Full session data plane (SyncStream, Terminal WebSocket, Room SSE). */
    val allowSessionData: Boolean
        get() = this == FOREGROUND || this == BG_GRACE

    /** Lightweight control plane (ListsFeed, notifications, DeviceChannel). */
    val allowControlPlane: Boolean
        get() = this != BG_DORMANT

    val isBackground: Boolean
        get() = this != FOREGROUND
}

/**
 * Deterministic state machine governing transitions between [ExecutionTier] levels.
 *
 * Callers must invoke [setForeground] and [setBackgroundWatch] on the same single-threaded
 * dispatcher as [scope] (typically Main).
 */
class ExecutionTierController(
    private val scope: CoroutineScope,
    private val graceMillis: Long = DEFAULT_GRACE_MILLIS,
    private val immediateDormantWhenNoWatch: Boolean = false,
    initialForeground: Boolean = true,
) {
    private val _tier = MutableStateFlow(if (initialForeground) ExecutionTier.FOREGROUND else ExecutionTier.BG_DORMANT)
    val tier: StateFlow<ExecutionTier> = _tier.asStateFlow()

    private var foreground = initialForeground
    private var watchNeeded = false
    private var pendingDowngrade: Job? = null
    private var transitionToken = 0L

    fun setForeground(foreground: Boolean) {
        if (this.foreground == foreground) return
        this.foreground = foreground
        cancelPending()
        if (foreground) {
            _tier.value = ExecutionTier.FOREGROUND
            return
        }
        if (immediateDormantWhenNoWatch && !watchNeeded) {
            _tier.value = ExecutionTier.BG_DORMANT
            return
        }
        if (graceMillis <= 0L) {
            _tier.value = if (watchNeeded) ExecutionTier.BG_WATCH else ExecutionTier.BG_DORMANT
            return
        }
        _tier.value = ExecutionTier.BG_GRACE
        scheduleDowngrade {
            if (!this.foreground) {
                _tier.value = if (watchNeeded) ExecutionTier.BG_WATCH else ExecutionTier.BG_DORMANT
            }
        }
    }

    fun setBackgroundWatch(needed: Boolean) {
        if (watchNeeded == needed) return
        watchNeeded = needed
        if (foreground) return
        when (_tier.value) {
            ExecutionTier.FOREGROUND -> Unit
            // Grace timer reads the latest watchNeeded upon completion.
            ExecutionTier.BG_GRACE -> Unit
            ExecutionTier.BG_WATCH -> {
                if (needed) {
                    cancelPending()
                } else if (graceMillis <= 0L) {
                    cancelPending()
                    _tier.value = ExecutionTier.BG_DORMANT
                } else {
                    cancelPending()
                    // Alert-tail grace: allow a just-finished turn to fetch its reply and post alerts.
                    scheduleDowngrade {
                        if (!foreground && !watchNeeded) {
                            _tier.value = ExecutionTier.BG_DORMANT
                        }
                    }
                }
            }
            ExecutionTier.BG_DORMANT -> {
                if (needed) {
                    cancelPending()
                    _tier.value = ExecutionTier.BG_WATCH
                }
            }
        }
    }

    private fun cancelPending() {
        transitionToken++
        pendingDowngrade?.cancel()
        pendingDowngrade = null
    }

    private fun scheduleDowngrade(onExpire: () -> Unit) {
        val token = ++transitionToken
        pendingDowngrade = scope.launch {
            delay(graceMillis)
            if (transitionToken != token) return@launch
            pendingDowngrade = null
            onExpire()
        }
    }

    companion object {
        const val DEFAULT_GRACE_MILLIS = 15_000L
    }
}
