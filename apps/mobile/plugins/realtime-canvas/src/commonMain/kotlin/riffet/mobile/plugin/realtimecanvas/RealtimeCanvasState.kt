package riffet.mobile.plugin.realtimecanvas

import riffet.contracts.REALTIME_CANVAS_BUDGET_MAX_INTENT_SEQ_LAG
import riffet.contracts.REALTIME_CANVAS_BUDGET_MAX_SLOTS

/** Result of attempting to apply an [L1TacticalIntent] against the current L0 sequence. */
sealed interface IntentApplyResult {
    data class Accepted(val intent: L1TacticalIntent, val currentSeq: Long) : IntentApplyResult
    data class Stale(
        val currentSeq: Long,
        val basedOnSeq: Long,
        val maxLag: Int,
        val reason: String,
    ) : IntentApplyResult
}

/**
 * Mutable session state machine for one active realtime canvas session.
 * All mutations must be serialized by the caller's mutex.
 */
class RealtimeCanvasState(
    val config: RealtimeSessionConfig,
    val leaseOwnerId: String,
    val startedAtMs: Long,
) {
    var phase: RealtimeSessionPhase = RealtimeSessionPhase.RUNNING
        private set
    var currentSeq: Long = 1L
        private set
    var lastHeartbeatMs: Long = startedAtMs
        private set
    var lastSummaryTrigger: String = "start"
        private set
    var lastSelfHpPct: Int? = null
        private set

    private val touchSlots = mutableSetOf<Int>()
    var activeIntent: L1TacticalIntent? = null
        private set
    var fallbackActive: Boolean = false
        private set
    var fallbackMode: String = "hold"
        private set
    var overrideReason: String? = null
        private set

    val activeTouchSlotCount: Int get() = touchSlots.size

    fun activeSlotsSnapshot(): Set<Int> = touchSlots.toSet()

    /**
     * Records an on-device L0 tick: advances sequence, updates active touch slots (clamped to
     * `0 until REALTIME_CANVAS_BUDGET_MAX_SLOTS`), and transitions an expired intent to fallback.
     */
    fun recordTick(
        nowMs: Long,
        trigger: String = "periodic",
        selfHpPct: Int? = lastSelfHpPct,
        slots: Set<Int>? = null,
    ): Long {
        currentSeq += 1L
        lastHeartbeatMs = nowMs
        lastSummaryTrigger = trigger
        if (selfHpPct != null) {
            lastSelfHpPct = selfHpPct.coerceIn(0, 100)
        }
        if (slots != null) {
            touchSlots.clear()
            for (slot in slots) {
                if (slot in 0 until REALTIME_CANVAS_BUDGET_MAX_SLOTS) {
                    touchSlots += slot
                }
            }
        }
        evaluateExpiry(nowMs)
        return currentSeq
    }

    /**
     * Atomically hot-swaps the active tactical intent after checking `based_on_seq` freshness.
     * Rejects intents that lag behind [currentSeq] by more than [maxSeqLag] or claim a future seq.
     */
    fun applyIntent(
        intent: L1TacticalIntent,
        nowMs: Long,
        maxSeqLag: Int = REALTIME_CANVAS_BUDGET_MAX_INTENT_SEQ_LAG,
    ): IntentApplyResult {
        if (intent.basedOnSeq > currentSeq) {
            return IntentApplyResult.Stale(
                currentSeq = currentSeq,
                basedOnSeq = intent.basedOnSeq,
                maxLag = maxSeqLag,
                reason = "based_on_seq (${intent.basedOnSeq}) is ahead of current seq ($currentSeq)",
            )
        }
        val lag = currentSeq - intent.basedOnSeq
        if (lag > maxSeqLag.toLong()) {
            return IntentApplyResult.Stale(
                currentSeq = currentSeq,
                basedOnSeq = intent.basedOnSeq,
                maxLag = maxSeqLag,
                reason = "based_on_seq (${intent.basedOnSeq}) lags current seq ($currentSeq) by $lag > max $maxSeqLag",
            )
        }
        activeIntent = intent.copy(acceptedAtMs = nowMs)
        fallbackActive = false
        fallbackMode = intent.fallbackOnExpire
        overrideReason = null
        lastHeartbeatMs = nowMs
        return IntentApplyResult.Accepted(activeIntent!!, currentSeq)
    }

    /** Re-evaluates TTL expiration at [nowMs] and flips to safe fallback when expired. */
    fun evaluateExpiry(nowMs: Long) {
        val current = activeIntent ?: return
        if (current.isExpired(nowMs)) {
            fallbackActive = true
            fallbackMode = current.fallbackOnExpire
            overrideReason = "intent_ttl_expired"
        }
    }

    /** Marks the session as paused/aborted due to anti-IAP handoff or stop, releasing all tracked slots. */
    fun transitionAndReleaseSlots(nextPhase: RealtimeSessionPhase, reason: String?): Int {
        phase = nextPhase
        overrideReason = reason
        fallbackActive = true
        val released = touchSlots.size
        touchSlots.clear()
        return released
    }

    /** Builds a compact `L0StateSummary v1` at [nowMs], guaranteed free of raw frame image data. */
    fun buildSummary(nowMs: Long): L0StateSummary {
        evaluateExpiry(nowMs)
        lastHeartbeatMs = nowMs
        val current = activeIntent
        val effectiveMode = when {
            phase != RealtimeSessionPhase.RUNNING -> fallbackMode
            current == null -> fallbackMode
            fallbackActive || current.isExpired(nowMs) -> fallbackMode
            else -> current.mode
        }
        val ttlRemMs = if (current == null || fallbackActive) 0L else current.remainingTtlMs(nowMs)
        return L0StateSummary(
            sessionId = config.sessionId,
            seq = currentSeq,
            timestampMs = nowMs,
            packageName = config.packageName,
            phase = phase,
            frameWidth = config.width,
            frameHeight = config.height,
            fps = config.fps,
            activeTouchSlots = touchSlots.size,
            trigger = lastSummaryTrigger,
            selfHpPct = lastSelfHpPct,
            intentId = current?.intentId,
            effectiveMode = effectiveMode,
            intentTtlRemMs = ttlRemMs,
            fallbackActive = fallbackActive,
            overrideReason = overrideReason,
        )
    }
}
