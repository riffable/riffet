package riffet.mobile.plugin.reflex

/** Reason a reflex rule was withheld by the frequency state machine. */
enum class RateLimitReason {
    ALLOWED,
    COOLDOWN,
    MATCH_WINDOW,
    ACTION_MAXIMUM,
}

data class RateDecision(
    val allowed: Boolean,
    val reason: RateLimitReason,
    /** Milliseconds until the cooldown elapses (0 when not cooldown-blocked). */
    val retryAfterMs: Long = 0L,
) {
    companion object {
        val ALLOW = RateDecision(true, RateLimitReason.ALLOWED)
    }
}

/**
 * Per-rule anti-loop state machine.
 *
 * - `cdMs`: minimum spacing between two actions of the same rule.
 * - `matchTimeMs`: only fire within this window after entering the current page/activity.
 * - `actionMaximum`: cap on actions during one page stay; the counter resets on [onPageEnter].
 *
 * The clock is injectable so tests are deterministic.
 */
class ReflexRateLimiter(
    private val clock: () -> Long = { 0L },
) {
    private var currentPageKey: String? = null
    private var pageEnteredAt: Long = 0L
    private val actionsOnPage = LinkedHashMap<String, Int>()
    private val lastActionAt = LinkedHashMap<String, Long>()

    /** Called on every ActivityChanged. A new page resets the per-page action counters. */
    fun onPageEnter(pageKey: String, nowMs: Long = clock()) {
        if (pageKey != currentPageKey) {
            currentPageKey = pageKey
            pageEnteredAt = nowMs
            actionsOnPage.clear()
        }
    }

    /** Pure check: does the rule currently satisfy cooldown / window / maximum? */
    fun check(rule: ReflexRule, nowMs: Long = clock()): RateDecision {        val window = rule.matchTimeMs
        if (window != null && currentPageKey != null && nowMs - pageEnteredAt > window) {
            return RateDecision(false, RateLimitReason.MATCH_WINDOW)
        }

        val last = lastActionAt[rule.id]
        if (last != null) {
            val elapsed = nowMs - last
            if (elapsed < rule.cdMs) {
                return RateDecision(
                    allowed = false,
                    reason = RateLimitReason.COOLDOWN,
                    retryAfterMs = rule.cdMs - elapsed,
                )
            }
        }

        val maximum = rule.actionMaximum
        if (maximum != null && (actionsOnPage[rule.id] ?: 0) >= maximum) {
            return RateDecision(false, RateLimitReason.ACTION_MAXIMUM)
        }
        return RateDecision.ALLOW
    }

    /** Records a dispatched action: starts/restarts cooldown and increments the page counter. */
    fun recordAction(ruleId: String, nowMs: Long = clock()) {
        lastActionAt[ruleId] = nowMs
        actionsOnPage[ruleId] = (actionsOnPage[ruleId] ?: 0) + 1
    }

    /** Boolean convenience for [check]. */
    fun canFire(rule: ReflexRule, nowMs: Long = clock()): Boolean = check(rule, nowMs).allowed

    /**
     * Check-and-consume atomically for single-call sites: if the rule is currently allowed,
     * records the action and returns `true`. The plugin uses [check] + [recordAction] separately
     * so a blocked arbiter/safety gate does not consume the quota.
     */
    fun tryAcquire(rule: ReflexRule, nowMs: Long = clock()): Boolean {
        if (!check(rule, nowMs).allowed) return false
        recordAction(rule.id, nowMs)
        return true
    }

    /** ActivityChanged alias: reset per-page counters for a new `package|activity` key. */
    fun onActivityChanged(pageKey: String, nowMs: Long = clock()) = onPageEnter(pageKey, nowMs)

    /** ActivityChanged overload building the standard `package|activity` key. */
    fun onActivityChanged(packageName: String, activityName: String?, nowMs: Long = clock()) =
        onPageEnter("$packageName|${activityName ?: ""}", nowMs)

    fun actionsOnCurrentPage(ruleId: String): Int = actionsOnPage[ruleId] ?: 0

    fun lastActionAt(ruleId: String): Long? = lastActionAt[ruleId]

    fun currentPageKey(): String? = currentPageKey

    /** Test/reset helper. */
    fun reset() {
        currentPageKey = null
        pageEnteredAt = 0L
        actionsOnPage.clear()
        lastActionAt.clear()
    }
}
