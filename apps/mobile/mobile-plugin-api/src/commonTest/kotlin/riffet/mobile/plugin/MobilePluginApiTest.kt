package riffet.mobile.plugin

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TestTimeSource

class MobilePluginApiTest {

    @Test
    fun frameDiffDetectsRoiChangeAndIgnoresOutside() {
        val base = GrayFrame(100, 100, ByteArray(100 * 100) { 40.toByte() }, 1000L)
        val changed = GrayFrame(100, 100, ByteArray(100 * 100) { idx ->
            val x = idx % 100
            val y = idx / 100
            if (x in 80..95 && y in 40..55) 220.toByte() else 40.toByte()
        }, 1500L)

        // Outside ROI: zero change
        val outside = FrameDiff.compare(base, changed, RectNorm(0, 0, 500, 500))
        assertEquals(0.0, outside.changedRatio)

        // Inside changed ROI: high change ratio
        val inside = FrameDiff.compare(base, changed, RectNorm(800, 400, 959, 559))
        assertTrue(inside.changedRatio > 0.9, "Expected >0.9 changedRatio inside ROI, got ${inside.changedRatio}")
        assertTrue(inside.meanAbsDiff > 0.5)
    }

    @Test
    fun gestureFrameRejectsLateDispatchAndWindowChanges() {
        val clock = TestTimeSource()
        val place = ForegroundPlace("demo", windowId = 1)
        val frame = GestureFrame(place, clock.markNow() + 30.seconds) { true }
        assertNull(frame.rejection(place))
        assertEquals("FRAME_CHANGED", frame.rejection(place.copy(windowId = 2))?.code)
        clock += 30.seconds
        assertEquals("FRAME_EXPIRED", frame.rejection(place)?.code)
    }

    @Test
    fun gesturePlannerArcDragLiftsMidpointAndClampsBounds() {
        val stroke = GesturePlanner.arcDrag(
            from = PointNorm(500, 900),
            to = PointNorm(500, 400),
            arcHeight = -120,
            segments = 8,
            durationMs = 400L,
        )
        assertEquals(9, stroke.points.size)
        assertEquals(PointNorm(500, 900), stroke.points.first())
        assertEquals(PointNorm(500, 400), stroke.points.last())
        val mid = stroke.points[4]
        // Linear midpoint Y would be 650; with arcHeight -120 quadratic bezier midpoint lifts by 60 -> 590.
        assertTrue(mid.y < 620, "Expected arc midpoint lifted above 620, got ${mid.y}")
        assertTrue(stroke.points.all { it.x in 0..999 && it.y in 0..999 })
    }

    @Test
    fun screenArbiterBlocksReflexDuringExclusiveAndAllowsObstacleClear() = runTest {
        val arbiter = ScreenArbiter()
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()

        // 1. Exclusive without obstacle clear -> reflex immediately returns null
        val job1 = async {
            arbiter.withExclusiveLease("visual-sequence", allowObstacleClear = false) {
                entered.complete(Unit)
                release.await()
                "done"
            }
        }
        entered.await()
        val blocked = arbiter.tryWithReflexSlot("reflex", isObstacleClear = true, ruleTag = "ad:1") { "clicked" }
        assertNull(blocked)
        release.complete(Unit)
        val (res1, intervened1) = job1.await()
        assertEquals("done", res1)
        assertTrue(intervened1.isEmpty())

        // 2. Exclusive WITH obstacle clear -> ad-skip reflex runs and records intervention
        val entered2 = CompletableDeferred<Unit>()
        val release2 = CompletableDeferred<Unit>()
        val job2 = async {
            arbiter.withExclusiveLease("screen-agent", allowObstacleClear = true) {
                entered2.complete(Unit)
                release2.await()
                "step-ok"
            }
        }
        entered2.await()
        val cleared = arbiter.tryWithReflexSlot("reflex", isObstacleClear = true, ruleTag = "reflex:splash-skip") { "skipped" }
        assertEquals("skipped", cleared)
        // Non-obstacle rule still blocked
        val nonObstacle = arbiter.tryWithReflexSlot("reflex", isObstacleClear = false, ruleTag = "reflex:custom") { "nope" }
        assertNull(nonObstacle)
        release2.complete(Unit)
        val (res2, intervened2) = job2.await()
        assertEquals("step-ok", res2)
        assertEquals(listOf("reflex:splash-skip"), intervened2)

        // 3. Idle -> reflex succeeds cleanly
        val idleHit = arbiter.tryWithReflexSlot("reflex", isObstacleClear = false) { "idle-ok" }
        assertEquals("idle-ok", idleHit)
        assertEquals(null to null, arbiter.currentOwner())
    }

    @Test
    fun screenArbiterPersistentLeaseIsMutuallyExclusiveWithExclusiveAndReflex() = runTest {
        val arbiter = ScreenArbiter()
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()

        // While audit mode holds exclusive lease, realtime-canvas cannot acquire persistent lease
        val auditJob = async {
            arbiter.withExclusiveLease("screen-agent:s1", allowObstacleClear = true) {
                entered.complete(Unit)
                release.await()
                "audit-done"
            }
        }
        entered.await()
        assertFalse(arbiter.tryAcquireLease("realtime-canvas:s2"))
        // Cannot forcibly release a scoped withExclusiveLease
        assertFalse(arbiter.releaseLease("screen-agent:s1"))
        release.complete(Unit)
        assertEquals("audit-done", auditJob.await().first)

        // Now realtime-canvas acquires persistent lease; second caller and reflex are blocked
        assertTrue(arbiter.tryAcquireLease("realtime-canvas:s2"))
        assertEquals("realtime-canvas:s2", arbiter.activeOwner())
        assertFalse(arbiter.tryAcquireLease("realtime-canvas:s3"))
        assertNull(arbiter.tryWithReflexSlot("reflex", isObstacleClear = true) { "blocked" })
        // Wrong owner cannot release
        assertFalse(arbiter.releaseLease("realtime-canvas:s3"))
        // True owner releases cleanly
        assertTrue(arbiter.releaseLease("realtime-canvas:s2"))
        assertNull(arbiter.activeOwner())
        // Audit mode can re-acquire immediately afterwards
        val (res, _) = arbiter.withExclusiveLease("screen-agent:s1") { "audit-resumed" }
        assertEquals("audit-resumed", res)
    }

    @Test
    fun pluginSafetyRulesEnforceAllowlistBlocklistAndAntiIapFuse() {
        val gameScope = AppScope.Allowlist(setOf("com.blizzard.wtcg.hearthstone"))
        val blocked = setOf("com.eg.android.AlipayGphone")

        // Allowed game foreground
        assertTrue(
            PluginSafetyRules.evaluateAction(
                gameScope, blocked, "com.blizzard.wtcg.hearthstone", "com.blizzard.wtcg.hearthstone.HearthstoneActivity"
            ).allowed
        )

        // Out of scope app -> denied
        val outOfScope = PluginSafetyRules.evaluateAction(gameScope, blocked, "com.tencent.mm", "LauncherUI")
        assertFalse(outOfScope.allowed)
        assertEquals(SafetyDecision.DENY, outOfScope.decision)
        assertEquals("DEVICE_NOT_ALLOWED", outOfScope.code)

        // Blocked app even under AllNonBlocked -> denied
        val bankBlocked = PluginSafetyRules.evaluateAction(AppScope.AllNonBlocked, blocked, "com.eg.android.AlipayGphone", "Main")
        assertEquals(SafetyDecision.DENY, bankBlocked.decision)

        // IAP billing package overlay -> handoff to owner
        val playBilling = PluginSafetyRules.evaluateAction(gameScope, blocked, "com.android.vending", "BillingActivity")
        assertEquals(SafetyDecision.HANDOFF_OWNER, playBilling.decision)
        assertEquals("DEVICE_HANDOFF_REQUIRED", playBilling.code)

        // In-game top-up prompt text inside allowed game package -> handoff to owner!
        val iapPrompt = PluginSafetyRules.evaluateAction(
            gameScope,
            blocked,
            "com.blizzard.wtcg.hearthstone",
            "HearthstoneActivity",
            visibleTexts = listOf("购买奥术宝珠", "¥648.00", "立即支付"),
        )
        assertEquals(SafetyDecision.HANDOFF_OWNER, iapPrompt.decision)
        assertEquals("DEVICE_HANDOFF_REQUIRED", iapPrompt.code)
        assertNotNull(iapPrompt.reason)
    }
}
