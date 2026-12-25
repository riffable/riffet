package riffet.mobile.plugin

/**
 * Configuration passed to a host [RealtimeCanvasPort] when a realtime canvas session starts.
 * Pure Kotlin contract with zero Android API dependencies.
 */
data class RealtimeCanvasSessionSpec(
    val sessionId: String,
    val packageName: String,
    val width: Int,
    val height: Int,
    val fps: Int,
    val leaseMs: Int,
    val displayId: Int = 0,
)

/**
 * Optional host-provided transport for low-latency realtime canvas sessions (e.g. T2 `rawframe` +
 * 10-slot `mt_input`). Hosts that do not expose a live transport leave [MobilePluginHost.realtimeCanvas]
 * as `null`; `:plugins:realtime-canvas` still enforces safety, arbiter leases, state summaries, and
 * tactical intent lifecycle cleanly in offline / test hosts.
 */
interface RealtimeCanvasPort {
    val available: Boolean

    /** Starts or binds the underlying frame/input transport for [spec]. Returns `false` if unavailable. */
    suspend fun startSession(spec: RealtimeCanvasSessionSpec): Boolean

    /**
     * Immediately releases all active multi-touch pointer slots on [displayId].
     * Returns the number of slots released (0 when already idle).
     */
    suspend fun releaseAllTouches(displayId: Int = 0, cancel: Boolean = false): Int

    /** Stops the underlying frame/input transport for [displayId] after releasing touches. */
    suspend fun stopSession(displayId: Int = 0)
}
