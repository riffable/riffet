package riffet.mobile.plugin.reflex

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ReflexRateLimiterTest {

    private fun rule(
        cdMs: Long = 1_000L,
        matchTimeMs: Long? = null,
        actionMaximum: Int? = null,
        id: String = "r1",
    ) = ReflexRule(
        id = id,
        name = "r",
        cdMs = cdMs,
        matchTimeMs = matchTimeMs,
        actionMaximum = actionMaximum,
    )

    @Test
    fun cooldownBlocksAndReleasesAtBoundary() {
        val limiter = ReflexRateLimiter()
        val r = rule(cdMs = 1_000L)
        limiter.onPageEnter("pkg|Act", nowMs = 0L)

        assertTrue(limiter.check(r, nowMs = 0L).allowed)
        limiter.recordAction("r1", nowMs = 0L)

        val blocked = limiter.check(r, nowMs = 999L)
        assertFalse(blocked.allowed)
        assertEquals(RateLimitReason.COOLDOWN, blocked.reason)
        assertEquals(1L, blocked.retryAfterMs)

        // Exactly at cd boundary -> allowed.
        assertTrue(limiter.check(r, nowMs = 1_000L).allowed)
    }

    @Test
    fun matchTimeWindowExpires() {
        val limiter = ReflexRateLimiter()
        val r = rule(matchTimeMs = 5_000L)
        limiter.onPageEnter("pkg|Splash", nowMs = 100L)

        assertTrue(limiter.check(r, nowMs = 5_100L).allowed) // elapsed == 5000
        val expired = limiter.check(r, nowMs = 5_101L)
        assertFalse(expired.allowed)
        assertEquals(RateLimitReason.MATCH_WINDOW, expired.reason)
    }

    @Test
    fun actionMaximumCapsActionsPerPage() {
        val limiter = ReflexRateLimiter()
        val r = rule(cdMs = 0L, actionMaximum = 2)
        limiter.onPageEnter("pkg|Act", nowMs = 0L)

        assertTrue(limiter.check(r, 0L).allowed); limiter.recordAction("r1", 0L)
        assertTrue(limiter.check(r, 10L).allowed); limiter.recordAction("r1", 10L)

        val capped = limiter.check(r, 20L)
        assertFalse(capped.allowed)
        assertEquals(RateLimitReason.ACTION_MAXIMUM, capped.reason)
        assertEquals(2, limiter.actionsOnCurrentPage("r1"))
    }

    @Test
    fun activityChangeResetsPageActionCount() {
        val limiter = ReflexRateLimiter()
        val r = rule(cdMs = 0L, actionMaximum = 1)

        limiter.onPageEnter("pkg|A", nowMs = 0L)
        assertTrue(limiter.check(r, 0L).allowed)
        limiter.recordAction("r1", 0L)
        assertFalse(limiter.check(r, 1L).allowed)

        // New activity -> fresh counter.
        limiter.onPageEnter("pkg|B", nowMs = 100L)
        assertTrue(limiter.check(r, 100L).allowed)
        limiter.recordAction("r1", 100L)
        assertEquals(1, limiter.actionsOnCurrentPage("r1"))

        // Re-entering the same key does not reset (same page stay).
        limiter.onPageEnter("pkg|B", nowMs = 150L)
        assertEquals(1, limiter.actionsOnCurrentPage("r1"))
    }

    @Test
    fun unlimitedWhenMaximumNullAndWindowNull() {
        val limiter = ReflexRateLimiter()
        val r = rule(cdMs = 0L)
        limiter.onPageEnter("p|a", 0L)
        repeat(50) { i ->
            assertTrue(limiter.check(r, i.toLong()).allowed)
            limiter.recordAction("r1", i.toLong())
        }
    }
}
