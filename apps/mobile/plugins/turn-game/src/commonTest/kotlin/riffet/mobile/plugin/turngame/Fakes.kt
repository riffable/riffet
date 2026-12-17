package riffet.mobile.plugin.turngame

import riffet.mobile.plugin.ActResult
import riffet.mobile.plugin.Actuator
import riffet.mobile.plugin.ActuatorOp
import riffet.mobile.plugin.AppScope
import riffet.mobile.plugin.CapturedFrame
import riffet.mobile.plugin.ForegroundPlace
import riffet.mobile.plugin.GrayFrame
import riffet.mobile.plugin.HostSignal
import riffet.mobile.plugin.MobilePluginHost
import riffet.mobile.plugin.NodeQueryPort
import riffet.mobile.plugin.PluginStorage
import riffet.mobile.plugin.RoiChangeOutcome
import riffet.mobile.plugin.SafetyGate
import riffet.mobile.plugin.SafetyVerdict
import riffet.mobile.plugin.ScreenArbiter
import riffet.mobile.plugin.SettleMode
import riffet.mobile.plugin.SignalBus
import riffet.mobile.plugin.UiTreeSnapshot
import riffet.mobile.plugin.VisionPipe
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow

const val HS_PACKAGE = "com.blizzard.wtcg.hearthstone"
const val HS_ACTIVITY = "com.blizzard.wtcg.hearthstone.MainActivity"
const val PAY_ACTIVITY = "com.blizzard.wtcg.hearthstone.RechargePayActivity"

fun testGrayFrame(width: Int = 32, height: Int = 18, seed: Int = 0): GrayFrame {
    val luma = ByteArray(width * height) { i -> ((i * 7 + seed * 13) and 0xFF).toByte() }
    return GrayFrame(width, height, luma, timestampMs = 1_700_000_000_000L + seed)
}

fun testCapturedFrame(
    width: Int = 32,
    height: Int = 18,
    seed: Int = 0,
    withJpeg: Boolean = true,
): CapturedFrame {
    val gray = testGrayFrame(width, height, seed)
    val jpeg = if (withJpeg) byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte(), seed.toByte()) else null
    return CapturedFrame(
        jpegBytes = jpeg,
        width = width,
        height = height,
        luma = gray,
        timestampMs = gray.timestampMs,
    )
}

class FakeSignalBus(initial: ForegroundPlace? = null) : SignalBus {
    private val placeFlow = MutableStateFlow(initial)
    override val currentPlace: StateFlow<ForegroundPlace?> = placeFlow
    override val locked: StateFlow<Boolean> = MutableStateFlow(false)
    override val signals: SharedFlow<HostSignal> = MutableSharedFlow(extraBufferCapacity = 8)

    fun setPlace(packageName: String?, activityName: String? = null) {
        placeFlow.value = ForegroundPlace(
            packageName = packageName ?: "",
            activityName = activityName,
            updatedAtMs = 1_700_000_001_000L,
        )
    }
}

class FakeSafetyGate : SafetyGate {
    var stopped: Boolean = false
    var blockedPackages: Set<String> = emptySet()
    var forcedVerdict: SafetyVerdict? = null
    val checks = mutableListOf<SafetyCheck>()

    data class SafetyCheck(val packageName: String?, val activityName: String?, val targetLabel: String?)

    override fun checkAction(
        packageName: String?,
        activityName: String?,
        visibleTexts: Iterable<String>,
        targetLabel: String?,
    ): SafetyVerdict {
        checks += SafetyCheck(packageName, activityName, targetLabel)
        forcedVerdict?.let { return it }
        // Faithful host kernel: device BLOCK list + anti-IAP surface detection. The plugin's own
        // owner allowlist is enforced separately by TurnGamePlugin.
        return riffet.mobile.plugin.PluginSafetyRules.evaluateAction(
            appScope = AppScope.AllNonBlocked,
            blockedPackages = blockedPackages,
            packageName = packageName,
            activityName = activityName,
            visibleTexts = visibleTexts,
        )
    }

    override fun isStopped(): Boolean = stopped
    override fun triggerEmergencyStop(reason: String) {
        stopped = true
    }
}

class FakeVisionPipe : VisionPipe {
    var frame: CapturedFrame? = testCapturedFrame(seed = 0)
    var stableFrame: CapturedFrame? = testCapturedFrame(seed = 2)
    var roiOutcome: RoiChangeOutcome = RoiChangeOutcome(changed = true, triggeredRoiIndex = 0)

    val captures = mutableListOf<CaptureCall>()
    val stableWaits = mutableListOf<StableCall>()
    val roiWaits = mutableListOf<RoiCall>()

    data class CaptureCall(val maxEdge: Int, val includeJpeg: Boolean, val includeLuma: Boolean)
    data class StableCall(val roi: riffet.mobile.plugin.RectNorm, val maxChangedRatio: Double, val stableMs: Long, val pollIntervalMs: Long, val timeoutMs: Long)
    data class RoiCall(val baseline: GrayFrame?, val rois: List<riffet.mobile.plugin.RectNorm>, val minChangedRatio: Double, val stableAfterChangeMs: Long, val pollIntervalMs: Long, val timeoutMs: Long)

    override suspend fun capture(maxEdge: Int, includeJpeg: Boolean, includeLuma: Boolean): CapturedFrame? {
        captures += CaptureCall(maxEdge, includeJpeg, includeLuma)
        return frame
    }

    override suspend fun waitFrameStable(
        roi: riffet.mobile.plugin.RectNorm,
        maxChangedRatio: Double,
        stableMs: Long,
        pollIntervalMs: Long,
        timeoutMs: Long,
    ): CapturedFrame? {
        stableWaits += StableCall(roi, maxChangedRatio, stableMs, pollIntervalMs, timeoutMs)
        return stableFrame
    }

    override suspend fun waitRoiChange(
        baseline: GrayFrame?,
        rois: List<riffet.mobile.plugin.RectNorm>,
        minChangedRatio: Double,
        stableAfterChangeMs: Long,
        pollIntervalMs: Long,
        timeoutMs: Long,
    ): RoiChangeOutcome {
        roiWaits += RoiCall(baseline, rois, minChangedRatio, stableAfterChangeMs, pollIntervalMs, timeoutMs)
        return roiOutcome
    }
}

class FakeActuator : Actuator {
    val ops = mutableListOf<ActuatorOp>()
    val settles = mutableListOf<SettleMode>()
    var result: ActResult = ActResult.success()
    var onPerform: (suspend (ActuatorOp) -> Unit)? = null

    override suspend fun perform(
        op: ActuatorOp,
        settle: SettleMode,
        settleTimeoutMs: Long,
        settleRoi: riffet.mobile.plugin.RectNorm,
    ): ActResult {
        ops += op
        settles += settle
        onPerform?.invoke(op)
        return result
    }
}

class FakeStorage : PluginStorage {
    val values = mutableMapOf<String, String>()
    override fun getString(key: String): String? = values[key]
    override fun putString(key: String, value: String?) {
        if (value == null) values.remove(key) else values[key] = value
    }
    override fun keys(): Set<String> = values.keys.toSet()
}

class FakeNodeQueryPort : NodeQueryPort {
    override suspend fun findByViewId(viewId: String) = emptyList<riffet.mobile.plugin.UiNode>()
    override suspend fun findByText(text: String) = emptyList<riffet.mobile.plugin.UiNode>()
    override suspend fun captureActiveTree(maxNodes: Int, maxDepth: Int): UiTreeSnapshot? = null
}

class FakeMobilePluginHost(
    initialPlace: ForegroundPlace? = ForegroundPlace(HS_PACKAGE, HS_ACTIVITY),
) : MobilePluginHost {
    override val pluginId: String = TurnGamePlugin.PLUGIN_ID
    override val signals: FakeSignalBus = FakeSignalBus(initialPlace)
    override val nodes: NodeQueryPort = FakeNodeQueryPort()
    override val vision: FakeVisionPipe = FakeVisionPipe()
    override val actuator: FakeActuator = FakeActuator()
    override val arbiter: ScreenArbiter = ScreenArbiter()
    override val safety: FakeSafetyGate = FakeSafetyGate()
    override val storage: FakeStorage = FakeStorage()
    override val clockMs: () -> Long = { 1_700_000_000_000L }
    val logs = mutableListOf<String>()
    override fun log(message: String) {
        logs += message
    }
}

data class UploadedFile(val name: String, val mimeType: String, val bytes: ByteArray, val width: Int?, val height: Int?) {
    override fun equals(other: Any?): Boolean = this === other
    override fun hashCode(): Int = System.identityHashCode(this)
}
