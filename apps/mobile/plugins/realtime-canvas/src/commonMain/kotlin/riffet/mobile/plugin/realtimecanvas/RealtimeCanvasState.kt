package riffet.mobile.plugin.realtimecanvas

import riffet.contracts.REALTIME_CANVAS_BUDGET_MAX_INTENT_SEQ_LAG
import riffet.contracts.REALTIME_CANVAS_BUDGET_MAX_INTENT_TTL_MS
import riffet.mobile.plugin.RealtimeCanvasControl
import riffet.mobile.plugin.RealtimeFrameStats
import kotlin.random.Random

/**
 * Owned by one start/stop interval under the plugin mutex. Frame numbers come from the transport.
 * Only observations issued to the controller advance seq. A fresh JS-safe base prevents a delayed
 * intent from an earlier start in the same conversation matching a new observation.
 */
class RealtimeCanvasState(
    val config: RealtimeSessionConfig,
    val leaseOwnerId: String,
    val windowId: Int?,
) {
    var currentSeq: Long = Random.nextLong(1L, 1L shl 52)
        private set
    private val observations = mutableMapOf<Long, Long>()
    private var lastControllerMs: Long? = null
    private var stats: RealtimeFrameStats? = null
    private var frameTimestampMs: Long? = null
    var activeIntent: L1TacticalIntent? = null
        private set
    var fallbackActive: Boolean = false
        private set
    val activeTouchSlotCount: Int get() = stats?.activeSlots?.size ?: 0

    // The frame stream stays busy after the conversation exits. Only the controller can renew.
    val idleTimeoutMs = REALTIME_CANVAS_BUDGET_MAX_INTENT_TTL_MS.toLong() + config.heartbeatMs

    fun idle(nowMs: Long): Boolean {
        val last = lastControllerMs ?: return false
        return nowMs - last !in 0L..idleTimeoutMs
    }

    fun issueObservation(nowMs: Long): Long {
        lastControllerMs = nowMs
        currentSeq++
        observations[currentSeq] = nowMs
        observations.remove(currentSeq - REALTIME_CANVAS_BUDGET_MAX_INTENT_SEQ_LAG - 1)
        return currentSeq
    }

    fun recordFrame(nowMs: Long, frame: RealtimeFrameStats): RealtimeCanvasControl {
        stats = frame
        frameTimestampMs = nowMs
        evaluateExpiry(nowMs)
        return if (fallbackActive) RELEASE else activeIntent?.control ?: RELEASE
    }

    /** Consume all outstanding observations on acceptance so a late cloud reply cannot override it. */
    fun applyIntent(intent: L1TacticalIntent, nowMs: Long): Boolean {
        val observed = observations[intent.basedOnSeq] ?: return false
        if (nowMs - observed !in 0L..REALTIME_CANVAS_BUDGET_MAX_INTENT_TTL_MS.toLong()) return false
        if (intent.intentId == activeIntent?.intentId) return false
        observations.clear()
        lastControllerMs = nowMs
        activeIntent = intent
        fallbackActive = false
        return true
    }

    fun evaluateExpiry(nowMs: Long) {
        val current = activeIntent ?: return
        if (current.isExpired(nowMs) || nowMs < current.acceptedAtMs) fallbackActive = true
    }

    fun buildSummary(nowMs: Long): L0StateSummary {
        evaluateExpiry(nowMs)
        val current = activeIntent
        val frame = stats
        return L0StateSummary(
            sessionId = config.sessionId,
            seq = issueObservation(nowMs),
            timestampMs = nowMs,
            packageName = config.packageName,
            phase = RealtimeSessionPhase.RUNNING,
            frameWidth = config.width,
            frameHeight = config.height,
            fps = frame?.fps ?: 0.0,
            frameSeq = frame?.frameSeq ?: 0L,
            meanLuma = frame?.meanLuma,
            frameTimestampMs = frameTimestampMs,
            activeTouchSlots = activeTouchSlotCount,
            trigger = if (frame == null) "start" else "periodic",
            intentId = current?.intentId,
            effectiveMode = if (fallbackActive) current?.fallbackOnExpire ?: "hold" else current?.mode ?: "hold",
            intentTtlRemMs = if (fallbackActive) 0L else current?.remainingTtlMs(nowMs) ?: 0L,
            fallbackActive = fallbackActive,
            overrideReason = if (fallbackActive) "intent_ttl_expired" else null,
        )
    }

    private companion object {
        val RELEASE = RealtimeCanvasControl()
    }
}
