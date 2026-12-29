package riffet.mobile.plugin.realtimecanvas

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import riffet.mobile.plugin.ActResult
import riffet.mobile.plugin.Actuator
import riffet.mobile.plugin.ActuatorOp
import riffet.mobile.plugin.AppScope
import riffet.mobile.plugin.CapturedFrame
import riffet.mobile.plugin.DeviceEventEnvelope
import riffet.mobile.plugin.EventPushPort
import riffet.mobile.plugin.ForegroundPlace
import riffet.mobile.plugin.GrayFrame
import riffet.mobile.plugin.HostSignal
import riffet.mobile.plugin.MobilePluginHost
import riffet.mobile.plugin.NodeQueryPort
import riffet.mobile.plugin.PluginCallContext
import riffet.mobile.plugin.PluginCallResult
import riffet.mobile.plugin.PluginSafetyRules
import riffet.mobile.plugin.PluginStorage
import riffet.mobile.plugin.RealtimeCanvasPort
import riffet.mobile.plugin.RealtimeCanvasSessionSpec
import riffet.mobile.plugin.RectNorm
import riffet.mobile.plugin.RoiChangeOutcome
import riffet.mobile.plugin.SafetyGate
import riffet.mobile.plugin.SafetyVerdict
import riffet.mobile.plugin.ScreenArbiter
import riffet.mobile.plugin.SettleMode
import riffet.mobile.plugin.SignalBus
import riffet.mobile.plugin.UiNode
import riffet.mobile.plugin.UiTreeSnapshot
import riffet.mobile.plugin.VisionPipe
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

private const val GAME_PKG = "space.ekza.omoba.beta"
private const val GAME_ACT = "space.ekza.omoba.beta.MainActivity"
private const val OTHER_PKG = "com.example.other"
private const val BANK_PKG = "com.eg.android.AlipayGphone"
private const val BILLING_PKG = "com.android.vending"

private class FakeSignalBus(initial: ForegroundPlace? = ForegroundPlace(GAME_PKG, GAME_ACT)) : SignalBus {
    private val placeFlow = MutableStateFlow(initial)
    private val signalFlow = MutableSharedFlow<HostSignal>(extraBufferCapacity = 16)
    override val currentPlace: StateFlow<ForegroundPlace?> = placeFlow
    override val locked: StateFlow<Boolean> = MutableStateFlow(false)
    override val signals: SharedFlow<HostSignal> = signalFlow

    fun setPlace(packageName: String, activityName: String? = null) {
        val place = ForegroundPlace(packageName, activityName, updatedAtMs = 1_700_000_001_000L)
        placeFlow.value = place
    }

    suspend fun emitSignal(signal: HostSignal) {
        if (signal is HostSignal.ActivityChanged) {
            placeFlow.value = signal.place
        }
        signalFlow.emit(signal)
    }
}

private class FakeSafetyGate(
    private val scopeProvider: () -> AppScope,
) : SafetyGate {
    var stopped: Boolean = false
    var blockedPackages: Set<String> = setOf(BANK_PKG)
    var nextVisibleTexts: List<String> = emptyList()

    override fun checkAction(
        packageName: String?,
        activityName: String?,
        visibleTexts: Iterable<String>,
        targetLabel: String?,
    ): SafetyVerdict {
        if (stopped) {
            return SafetyVerdict.deny(RealtimeCanvasErrors.STOPPED, "The owner pressed stop on the device")
        }
        val mergedTexts = buildList {
            addAll(visibleTexts)
            addAll(nextVisibleTexts)
        }
        return PluginSafetyRules.evaluateAction(
            appScope = scopeProvider(),
            blockedPackages = blockedPackages,
            packageName = packageName,
            activityName = activityName,
            visibleTexts = mergedTexts,
        )
    }

    override fun isStopped(): Boolean = stopped

    override fun triggerEmergencyStop(reason: String) {
        stopped = true
    }
}

private class FakeRealtimeCanvasPort : RealtimeCanvasPort {
    override var available: Boolean = true
    val startedSpecs = mutableListOf<RealtimeCanvasSessionSpec>()
    var releaseCalls = 0
    var stopCalls = 0
    var activeSlotsToReport = 0

    override suspend fun startSession(spec: RealtimeCanvasSessionSpec): Boolean {
        startedSpecs += spec
        return available
    }

    override suspend fun releaseAllTouches(displayId: Int, cancel: Boolean): Int {
        releaseCalls += 1
        val released = activeSlotsToReport
        activeSlotsToReport = 0
        return released
    }

    override suspend fun stopSession(displayId: Int) {
        stopCalls += 1
    }
}

private class FakeEventPushPort : EventPushPort {
    val events = mutableListOf<DeviceEventEnvelope>()
    override suspend fun push(event: DeviceEventEnvelope): Boolean {
        events += event
        return true
    }
}

private class FakeHost(
    plugin: RealtimeCanvasPlugin,
    val signalBus: FakeSignalBus = FakeSignalBus(),
    val safetyGate: FakeSafetyGate = FakeSafetyGate { plugin.manifest.appScope },
    override val arbiter: ScreenArbiter = ScreenArbiter(),
    val canvasPort: FakeRealtimeCanvasPort = FakeRealtimeCanvasPort(),
    val eventPushPort: FakeEventPushPort = FakeEventPushPort(),
) : MobilePluginHost {
    var nowMs: Long = 10_000L
    override val pluginId: String = plugin.manifest.id
    override val signals: SignalBus = signalBus
    override val safety: SafetyGate = safetyGate
    override val realtimeCanvas: RealtimeCanvasPort = canvasPort
    override val eventPush: EventPushPort = eventPushPort
    override val clockMs: () -> Long = { nowMs }
    override val storage: PluginStorage = object : PluginStorage {
        private val map = mutableMapOf<String, String>()
        override fun getString(key: String): String? = map[key]
        override fun putString(key: String, value: String?) {
            if (value == null) map.remove(key) else map[key] = value
        }
        override fun keys(): Set<String> = map.keys.toSet()
    }
    override val nodes: NodeQueryPort = object : NodeQueryPort {
        override suspend fun findByViewId(viewId: String): List<UiNode> = emptyList()
        override suspend fun findByText(text: String): List<UiNode> = emptyList()
        override suspend fun captureActiveTree(maxNodes: Int, maxDepth: Int): UiTreeSnapshot? = null
    }
    override val vision: VisionPipe = object : VisionPipe {
        override suspend fun capture(maxEdge: Int, includeJpeg: Boolean, includeLuma: Boolean): CapturedFrame? = null
        override suspend fun waitFrameStable(
            roi: RectNorm,
            maxChangedRatio: Double,
            stableMs: Long,
            pollIntervalMs: Long,
            timeoutMs: Long,
        ): CapturedFrame? = null
        override suspend fun waitRoiChange(
            baseline: GrayFrame?,
            rois: List<RectNorm>,
            minChangedRatio: Double,
            stableAfterChangeMs: Long,
            pollIntervalMs: Long,
            timeoutMs: Long,
        ): RoiChangeOutcome = RoiChangeOutcome(changed = false, timedOut = true)
    }
    override val actuator: Actuator = object : Actuator {
        override suspend fun perform(op: ActuatorOp, settle: SettleMode, settleTimeoutMs: Long, settleRoi: RectNorm): ActResult =
            ActResult.success()
    }
    override fun log(message: String) = Unit
}

private fun callCtx(
    op: String,
    args: JsonObject = JsonObject(emptyMap()),
    sessionId: String = "sess-1",
): PluginCallContext = PluginCallContext(
    callId = "call-$op",
    sessionId = sessionId,
    op = op,
    args = args,
    deadlineEpochMs = Long.MAX_VALUE,
    uploadFile = { _, _, _, _, _ -> "file-unused" },
)

private fun startArgs(
    pkg: String = GAME_PKG,
    width: Int = 480,
    height: Int = 270,
    fps: Int = 30,
    leaseMs: Int = 500,
    heartbeatMs: Int = 2000,
): JsonObject = buildJsonObject {
    put("packageName", pkg)
    put("width", width)
    put("height", height)
    put("fps", fps)
    put("leaseMs", leaseMs)
    put("heartbeatMs", heartbeatMs)
}

private fun intentArgs(
    intentId: String = "int-1",
    basedOnSeq: Long = 1L,
    ttlMs: Int = 4000,
    mode: String = "engage",
    aggression: Double = 0.7,
    retreatHp: Int = 25,
    fallbackOnExpire: String = "retreat",
    targetHint: String? = "mid_tower",
): JsonObject = buildJsonObject {
    put("intent_id", intentId)
    put("based_on_seq", basedOnSeq)
    put("ttl_ms", ttlMs)
    put("mode", mode)
    put("aggression", aggression)
    put("retreat_hp", retreatHp)
    put("fallback_on_expire", fallbackOnExpire)
    targetHint?.let { put("target_hint", it) }
}

class RealtimeCanvasPluginTest {

    @Test
    fun manifestDefaultsToDisabledWithEmptyAllowlistAndFiveOps() {
        val plugin = RealtimeCanvasPlugin()
        val m = plugin.manifest
        assertEquals("riffet.mobile.realtime-canvas", m.id)
        assertFalse(m.defaultEnabled)
        assertEquals(AppScope.Allowlist(emptySet()), m.appScope)
        assertEquals(setOf("start", "summary", "intent", "stop", "status"), m.ops)
    }

    @Test
    fun rejectsUnauthorizedAndBlockedPackages() = runTest {
        // Default empty allowlist refuses any package
        val emptyPlugin = RealtimeCanvasPlugin()
        val emptyHost = FakeHost(emptyPlugin)
        emptyPlugin.onActivate(emptyHost)
        val deniedEmpty = emptyPlugin.onRemoteCall(callCtx("start", startArgs(GAME_PKG)))
        assertIs<PluginCallResult.Error>(deniedEmpty)
        assertEquals(RealtimeCanvasErrors.NOT_ALLOWED, deniedEmpty.code)
        assertNull(emptyHost.arbiter.activeOwner())
        emptyPlugin.onDeactivate()

        // Non-empty allowlist still rejects unlisted and device-blocked packages
        val plugin = RealtimeCanvasPlugin(setOf(GAME_PKG, BANK_PKG))
        val host = FakeHost(plugin)
        plugin.onActivate(host)

        val deniedOther = plugin.onRemoteCall(callCtx("start", startArgs(OTHER_PKG)))
        assertIs<PluginCallResult.Error>(deniedOther)
        assertEquals(RealtimeCanvasErrors.NOT_ALLOWED, deniedOther.code)

        val deniedBank = plugin.onRemoteCall(callCtx("start", startArgs(BANK_PKG)))
        assertIs<PluginCallResult.Error>(deniedBank)
        assertEquals(RealtimeCanvasErrors.NOT_ALLOWED, deniedBank.code)
        assertNull(host.arbiter.activeOwner())
        plugin.onDeactivate()
    }

    @Test
    fun antiIapPaymentHardFuseReleasesTouchesAndLease() = runTest {
        val plugin = RealtimeCanvasPlugin(setOf(GAME_PKG))
        val host = FakeHost(plugin)
        plugin.onActivate(host)

        // Start succeeds on allowed game
        val started = plugin.onRemoteCall(callCtx("start", startArgs(GAME_PKG)))
        assertIs<PluginCallResult.Ok>(started)
        assertNotNull(host.arbiter.activeOwner())

        // Simulate active multi-touch slots during gameplay
        host.canvasPort.activeSlotsToReport = 2
        val seq = plugin.recordLoopTick(trigger = "combat", selfHpPct = 80, activeSlots = setOf(0, 1))
        assertEquals(2L, seq)

        // Payment billing overlay appears in foreground
        host.signalBus.setPlace(BILLING_PKG, "com.android.vending.billing.BillingActivity")
        val afterPayment = plugin.onRemoteCall(callCtx("summary"))
        assertIs<PluginCallResult.Error>(afterPayment)
        assertEquals(RealtimeCanvasErrors.HANDOFF, afterPayment.code)

        // Must immediately release touches, release arbiter lease, and push handoff event
        assertEquals(1, host.canvasPort.releaseCalls)
        assertEquals(1, host.canvasPort.stopCalls)
        assertNull(host.arbiter.activeOwner())
        assertEquals(1, host.eventPushPort.events.size)
        assertEquals("realtime.handoff", host.eventPushPort.events.single().kind)

        // Also test IAP prompt text inside the allowed game package itself
        host.signalBus.setPlace(GAME_PKG, GAME_ACT)
        host.safetyGate.nextVisibleTexts = listOf("首充礼包", "¥648.00", "立即支付")
        val startWithIap = plugin.onRemoteCall(callCtx("start", startArgs(GAME_PKG)))
        assertIs<PluginCallResult.Error>(startWithIap)
        assertEquals(RealtimeCanvasErrors.HANDOFF, startWithIap.code)
        assertNull(host.arbiter.activeOwner())
        plugin.onDeactivate()
    }

    @Test
    fun ownerEmergencyStopAbortsSessionAndReleasesLease() = runTest {
        val plugin = RealtimeCanvasPlugin(setOf(GAME_PKG))
        val host = FakeHost(plugin)
        plugin.onActivate(host)

        assertIs<PluginCallResult.Ok>(plugin.onRemoteCall(callCtx("start", startArgs(GAME_PKG))))
        host.canvasPort.activeSlotsToReport = 3
        plugin.recordLoopTick(activeSlots = setOf(0, 1, 2))

        // Owner presses emergency stop
        host.safetyGate.stopped = true
        val res = plugin.onRemoteCall(callCtx("intent", intentArgs(basedOnSeq = 2L)))
        assertIs<PluginCallResult.Error>(res)
        assertEquals(RealtimeCanvasErrors.STOPPED, res.code)
        assertEquals(1, host.canvasPort.releaseCalls)
        assertNull(host.arbiter.activeOwner())

        // Status reflects stopped & idle
        val status = assertIs<PluginCallResult.Ok>(plugin.onRemoteCall(callCtx("status")))
        assertEquals(false, (status.data["active"] as JsonPrimitive).booleanOrNull)
        assertEquals(true, (status.data["owner_stopped"] as JsonPrimitive).booleanOrNull)
        plugin.onDeactivate()
    }

    @Test
    fun mutuallyExclusiveWithAuditModeScreenArbiterLease() = runTest {
        val plugin = RealtimeCanvasPlugin(setOf(GAME_PKG))
        val arbiter = ScreenArbiter()
        val host = FakeHost(plugin, arbiter = arbiter)
        plugin.onActivate(host)

        // 1. Audit mode (screen-agent) holds exclusive lease -> realtime-canvas start must fail BUSY
        val auditEntered = CompletableDeferred<Unit>()
        val auditRelease = CompletableDeferred<Unit>()
        val auditJob = async {
            arbiter.withExclusiveLease("screen-agent:audit-1", allowObstacleClear = true) {
                auditEntered.complete(Unit)
                auditRelease.await()
                "audit-ok"
            }
        }
        auditEntered.await()

        val blockedStart = plugin.onRemoteCall(callCtx("start", startArgs(GAME_PKG)))
        assertIs<PluginCallResult.Error>(blockedStart)
        assertEquals(RealtimeCanvasErrors.BUSY, blockedStart.code)
        assertTrue(blockedStart.message.contains("screen-agent:audit-1"))

        auditRelease.complete(Unit)
        assertEquals("audit-ok", auditJob.await().first)

        // 2. Realtime-canvas acquires lease -> second session & reflex are blocked
        assertIs<PluginCallResult.Ok>(plugin.onRemoteCall(callCtx("start", startArgs(GAME_PKG), sessionId = "rt-1")))
        assertEquals("realtime-canvas:rt-1", arbiter.activeOwner())

        val duplicateStart = plugin.onRemoteCall(callCtx("start", startArgs(GAME_PKG), sessionId = "rt-2"))
        assertIs<PluginCallResult.Error>(duplicateStart)
        assertEquals(RealtimeCanvasErrors.BUSY, duplicateStart.code)

        val reflexBlocked = arbiter.tryWithReflexSlot("reflex", isObstacleClear = true) { "nope" }
        assertNull(reflexBlocked)

        // 3. Stop releases lease -> audit mode can acquire cleanly again
        val stopped = assertIs<PluginCallResult.Ok>(plugin.onRemoteCall(callCtx("stop"), ))
        assertEquals(true, (stopped.data["lease_released"] as JsonPrimitive).booleanOrNull)
        assertNull(arbiter.activeOwner())

        val (auditAgain, _) = arbiter.withExclusiveLease("screen-agent:audit-2") { "resumed" }
        assertEquals("resumed", auditAgain)
        plugin.onDeactivate()
    }

    @Test
    fun rejectsStaleIntentAndInvalidBounds() = runTest {
        val plugin = RealtimeCanvasPlugin(setOf(GAME_PKG))
        val host = FakeHost(plugin)
        plugin.onActivate(host)

        assertIs<PluginCallResult.Ok>(plugin.onRemoteCall(callCtx("start", startArgs(GAME_PKG))))
        // Advance seq from 1 -> 6 (lag of seq=1 is 5 > max 3)
        repeat(5) { plugin.recordLoopTick(selfHpPct = 90) }

        val stale = plugin.onRemoteCall(callCtx("intent", intentArgs(intentId = "old", basedOnSeq = 1L)))
        assertIs<PluginCallResult.Error>(stale)
        assertEquals(RealtimeCanvasErrors.STALE_INTENT, stale.code)

        val future = plugin.onRemoteCall(callCtx("intent", intentArgs(intentId = "future", basedOnSeq = 99L)))
        assertIs<PluginCallResult.Error>(future)
        assertEquals(RealtimeCanvasErrors.STALE_INTENT, future.code)

        // Fresh seq=4 (lag 2 <= 3) succeeds
        val fresh = plugin.onRemoteCall(callCtx("intent", intentArgs(intentId = "fresh", basedOnSeq = 4L)))
        assertIs<PluginCallResult.Ok>(fresh)
        assertEquals(true, (fresh.data["accepted"] as JsonPrimitive).booleanOrNull)

        // Invalid TTL, aggression, retreatHp, mode rejected with INVALID_ARGUMENT
        assertEquals(
            RealtimeCanvasErrors.INVALID_ARGUMENT,
            assertIs<PluginCallResult.Error>(plugin.onRemoteCall(callCtx("intent", intentArgs(basedOnSeq = 6L, ttlMs = 500)))).code,
        )
        assertEquals(
            RealtimeCanvasErrors.INVALID_ARGUMENT,
            assertIs<PluginCallResult.Error>(plugin.onRemoteCall(callCtx("intent", intentArgs(basedOnSeq = 6L, aggression = 1.5)))).code,
        )
        assertEquals(
            RealtimeCanvasErrors.INVALID_ARGUMENT,
            assertIs<PluginCallResult.Error>(plugin.onRemoteCall(callCtx("intent", intentArgs(basedOnSeq = 6L, retreatHp = 80)))).code,
        )
        assertEquals(
            RealtimeCanvasErrors.INVALID_ARGUMENT,
            assertIs<PluginCallResult.Error>(plugin.onRemoteCall(callCtx("intent", intentArgs(basedOnSeq = 6L, mode = "cheat")))).code,
        )
        plugin.onDeactivate()
    }

    @Test
    fun intentTtlExpiryAutomaticallyFallsBackToSafePolicy() = runTest {
        val plugin = RealtimeCanvasPlugin(setOf(GAME_PKG))
        val host = FakeHost(plugin)
        host.nowMs = 1_000L
        plugin.onActivate(host)

        assertIs<PluginCallResult.Ok>(plugin.onRemoteCall(callCtx("start", startArgs(GAME_PKG))))
        assertIs<PluginCallResult.Ok>(
            plugin.onRemoteCall(
                callCtx(
                    "intent",
                    intentArgs(
                        intentId = "push-1",
                        basedOnSeq = 1L,
                        ttlMs = 3_000,
                        mode = "engage",
                        fallbackOnExpire = "retreat",
                    ),
                ),
            ),
        )

        // Before expiry: active mode is "engage", ttl_rem_ms = 2000
        host.nowMs = 2_000L
        val before = assertIs<PluginCallResult.Ok>(plugin.onRemoteCall(callCtx("summary")))
        val beforeExec = before.data["summary"]!!.jsonObject["exec"]!!.jsonObject
        assertEquals("engage", (beforeExec["mode"] as JsonPrimitive).contentOrNull)
        assertEquals(2_000L, (beforeExec["ttl_rem_ms"] as JsonPrimitive).longOrNull)
        assertEquals(false, (beforeExec["fallback_active"] as JsonPrimitive).booleanOrNull)

        // Past expiry (1000 + 3000 = 4000): automatically degrades to fallback "retreat"
        host.nowMs = 4_500L
        val after = assertIs<PluginCallResult.Ok>(plugin.onRemoteCall(callCtx("summary")))
        val afterExec = after.data["summary"]!!.jsonObject["exec"]!!.jsonObject
        assertEquals("retreat", (afterExec["mode"] as JsonPrimitive).contentOrNull)
        assertEquals(0L, (afterExec["ttl_rem_ms"] as JsonPrimitive).longOrNull)
        assertEquals(true, (afterExec["fallback_active"] as JsonPrimitive).booleanOrNull)
        assertEquals("intent_ttl_expired", (afterExec["override"] as JsonPrimitive).contentOrNull)
        plugin.onDeactivate()
    }

    @Test
    fun fullLifecycleStartIntentSummaryStopProducesCompactImageFreeSummary() = runTest {
        val plugin = RealtimeCanvasPlugin(setOf(GAME_PKG))
        val host = FakeHost(plugin)
        plugin.onActivate(host)

        val started = assertIs<PluginCallResult.Ok>(plugin.onRemoteCall(callCtx("start", startArgs(GAME_PKG))))
        assertEquals(true, (started.data["started"] as JsonPrimitive).booleanOrNull)
        assertEquals(1L, (started.data["seq"] as JsonPrimitive).longOrNull)

        host.canvasPort.activeSlotsToReport = 2
        val seq = plugin.recordLoopTick(trigger = "combat", selfHpPct = 62, activeSlots = setOf(0, 1))
        assertEquals(2L, seq)

        val intentOk = assertIs<PluginCallResult.Ok>(
            plugin.onRemoteCall(callCtx("intent", intentArgs(intentId = "farm-1", basedOnSeq = 2L, mode = "farm"))),
        )
        assertEquals("farm-1", (intentOk.data["intent_id"] as JsonPrimitive).contentOrNull)

        val summaryRes = assertIs<PluginCallResult.Ok>(plugin.onRemoteCall(callCtx("summary")))
        val summaryObj = summaryRes.data["summary"]!!.jsonObject
        assertEquals(1, (summaryObj["schema_version"] as JsonPrimitive).intOrNull)
        assertEquals(2L, (summaryObj["seq"] as JsonPrimitive).longOrNull)
        assertEquals(62, (summaryObj["self_hp_pct"] as JsonPrimitive).intOrNull)
        assertEquals(2, (summaryObj["active_touch_slots"] as JsonPrimitive).intOrNull)
        // Must NEVER include raw image / base64 frame fields
        assertFalse("frame" in summaryObj)
        assertFalse("image" in summaryObj)
        assertFalse("jpegBase64" in summaryObj)
        val bytes = (summaryRes.data["bytes"] as JsonPrimitive).longOrNull!!
        assertTrue(bytes in 1..8192L, "Summary byte size should be compact, got $bytes")

        val stopped = assertIs<PluginCallResult.Ok>(plugin.onRemoteCall(callCtx("stop")))
        assertEquals(true, (stopped.data["stopped"] as JsonPrimitive).booleanOrNull)
        assertEquals(true, (stopped.data["was_active"] as JsonPrimitive).booleanOrNull)
        assertEquals(2, (stopped.data["released_slots"] as JsonPrimitive).intOrNull)
        assertEquals(true, (stopped.data["lease_released"] as JsonPrimitive).booleanOrNull)
        assertNull(host.arbiter.activeOwner())

        // Second stop is idempotent
        val stoppedAgain = assertIs<PluginCallResult.Ok>(plugin.onRemoteCall(callCtx("stop")))
        assertEquals(false, (stoppedAgain.data["was_active"] as JsonPrimitive).booleanOrNull)
        plugin.onDeactivate()
    }
}
