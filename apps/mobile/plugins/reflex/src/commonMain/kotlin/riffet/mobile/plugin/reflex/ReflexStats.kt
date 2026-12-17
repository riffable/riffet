package riffet.mobile.plugin.reflex

import kotlinx.serialization.Serializable

/** Outcome categories recorded for the `stats` op. */
object ReflexOutcome {
    const val HIT = "hit"
    const val BLOCKED_ARBITER = "blocked_arbiter"
    const val BLOCKED_SAFETY = "blocked_safety"
    const val BLOCKED_LIMIT = "blocked_limit"
    const val ACTION_FAILED = "action_failed"
    const val ERROR = "error"
}

@Serializable
data class ReflexEvent(
    val tsMs: Long,
    val ruleId: String,
    val outcome: String,
    val reason: String? = null,
    val packageName: String? = null,
    val activityName: String? = null,
    val viaFastQuery: Boolean = false,
)

@Serializable
data class ReflexRuleCounter(
    val hits: Int = 0,
    val blockedArbiter: Int = 0,
    val blockedSafety: Int = 0,
    val blockedLimit: Int = 0,
    val failed: Int = 0,
)

@Serializable
data class ReflexStatsData(
    val totalHits: Int = 0,
    val totalActions: Int = 0,
    val blockedArbiter: Int = 0,
    val blockedSafety: Int = 0,
    val blockedLimit: Int = 0,
    val failed: Int = 0,
    val perRule: Map<String, ReflexRuleCounter> = emptyMap(),
    val events: List<ReflexEvent> = emptyList(),
)

/** Bounded in-memory hit/block log with per-rule counters. */
class ReflexStatsRecorder(private val maxEvents: Int = 200) {
    private val events = ArrayDeque<ReflexEvent>()
    private val counters = LinkedHashMap<String, ReflexRuleCounter>()

    @Volatile var totalHits: Int = 0
        private set
    @Volatile var totalActions: Int = 0
        private set
    @Volatile var blockedArbiter: Int = 0
        private set
    @Volatile var blockedSafety: Int = 0
        private set
    @Volatile var blockedLimit: Int = 0
        private set
    @Volatile var failed: Int = 0
        private set

    fun record(event: ReflexEvent) {
        events.addLast(event)
        while (events.size > maxEvents) events.removeFirst()
        val c = counters.getOrPut(event.ruleId) { ReflexRuleCounter() }
        counters[event.ruleId] = when (event.outcome) {
            ReflexOutcome.HIT -> {
                totalHits++
                totalActions++
                c.copy(hits = c.hits + 1)
            }
            ReflexOutcome.BLOCKED_ARBITER -> {
                blockedArbiter++
                c.copy(blockedArbiter = c.blockedArbiter + 1)
            }
            ReflexOutcome.BLOCKED_SAFETY -> {
                blockedSafety++
                c.copy(blockedSafety = c.blockedSafety + 1)
            }
            ReflexOutcome.BLOCKED_LIMIT -> {
                blockedLimit++
                c.copy(blockedLimit = c.blockedLimit + 1)
            }
            ReflexOutcome.ACTION_FAILED -> {
                failed++
                c.copy(failed = c.failed + 1)
            }
            else -> c
        }
    }

    fun snapshot(): ReflexStatsData = ReflexStatsData(
        totalHits = totalHits,
        totalActions = totalActions,
        blockedArbiter = blockedArbiter,
        blockedSafety = blockedSafety,
        blockedLimit = blockedLimit,
        failed = failed,
        perRule = counters.toMap(),
        events = events.toList(),
    )

    fun reset() {
        events.clear()
        counters.clear()
        totalHits = 0
        totalActions = 0
        blockedArbiter = 0
        blockedSafety = 0
        blockedLimit = 0
        failed = 0
    }
}
