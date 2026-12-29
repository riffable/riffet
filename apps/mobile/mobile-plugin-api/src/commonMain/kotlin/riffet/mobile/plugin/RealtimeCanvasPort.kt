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
    /** Select and enqueue synchronously with intent replacement. Wait for I/O replies outside
     * this callback. False stops the loop. Do not await the callback during startup. */
    val onFrame: suspend (RealtimeFrameStats, (RealtimeCanvasControl) -> Unit) -> Boolean,
    val onFailure: suspend () -> Unit = {},
)

/** Observations from the phone. No pixel data leaves the local frame loop. */
data class RealtimeFrameStats(
    val frameSeq: Long,
    val fps: Double,
    val activeSlots: Set<Int>,
    val meanLuma: Int,
)

/** Normalized 0..999 positions. Slot 0 tracks a hold, slot 1 taps at most once per intent. */
data class RealtimeCanvasControl(
    val intentId: String = "",
    val expiresAtMs: Long = 0L,
    val holdPoint: PointNorm? = null,
    val tapPoint: PointNorm? = null,
    val roi: RectNorm? = null,
    val minLuma: Int? = null,
)

/**
 * Optional host-provided transport for low-latency realtime canvas sessions (e.g. T2 `rawframe` +
 * 10-slot `mt_input`). Hosts that do not expose a live transport leave [MobilePluginHost.realtimeCanvas]
 * as `null` and cannot start a session.
 */
interface RealtimeCanvasPort {
    val available: Boolean

    /** Returns true only after validating the first frame and the input channel for [spec]. */
    suspend fun startSession(spec: RealtimeCanvasSessionSpec): Boolean

    /**
     * Finish input on [displayId] and return the confirmed number of released slots.
     * Throw if the transport cannot confirm release. The caller still closes the session.
     */
    suspend fun releaseAllTouches(displayId: Int = 0, cancel: Boolean = false): Int

    /** Stops the underlying frame/input transport for [displayId] after releasing touches. */
    suspend fun stopSession(displayId: Int = 0)
}
