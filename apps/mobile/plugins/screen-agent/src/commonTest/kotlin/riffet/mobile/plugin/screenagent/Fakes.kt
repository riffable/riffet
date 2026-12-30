package riffet.mobile.plugin.screenagent

import riffet.mobile.plugin.ActResult
import riffet.mobile.plugin.Actuator
import riffet.mobile.plugin.ActuatorOp
import riffet.mobile.plugin.CapturedFrame
import riffet.mobile.plugin.ForegroundPlace
import riffet.mobile.plugin.HostSignal
import riffet.mobile.plugin.MobilePluginHost
import riffet.mobile.plugin.NodeQueryPort
import riffet.mobile.plugin.PluginStorage
import riffet.mobile.plugin.RectNorm
import riffet.mobile.plugin.SafetyGate
import riffet.mobile.plugin.SafetyVerdict
import riffet.mobile.plugin.ScreenArbiter
import riffet.mobile.plugin.SettleMode
import riffet.mobile.plugin.SignalBus
import riffet.mobile.plugin.UiNode
import riffet.mobile.plugin.UiTreeSnapshot
import riffet.mobile.plugin.VisionPipe
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow

const val TEST_PACKAGE = "com.example.demo"
const val TEST_ACTIVITY = "com.example.demo.MainActivity"
const val BLOCKED_PACKAGE = "com.secret.bank"

fun testNode(
    id: String,
    text: String? = null,
    desc: String? = null,
    className: String = "android.widget.TextView",
    viewId: String? = null,
    depth: Int = 0,
    indexInParent: Int = 0,
    bounds: RectNorm = RectNorm(100, 100, 300, 200),
    clickable: Boolean = false,
    longClickable: Boolean = false,
    editable: Boolean = false,
    scrollable: Boolean = false,
    checkable: Boolean = false,
    checked: Boolean = false,
    enabled: Boolean = true,
    visibleToUser: Boolean = true,
    parentId: String? = null,
    childIds: List<String> = emptyList(),
): UiNode = UiNode(
    id = id,
    packageName = TEST_PACKAGE,
    className = className,
    text = text,
    desc = desc,
    viewId = viewId,
    normBounds = bounds,
    clickable = clickable,
    longClickable = longClickable,
    editable = editable,
    scrollable = scrollable,
    checkable = checkable,
    checked = checked,
    enabled = enabled,
    visibleToUser = visibleToUser,
    depth = depth,
    indexInParent = indexInParent,
    childCount = childIds.size,
    parentId = parentId,
    childIds = childIds,
)

fun testSnapshot(
    nodes: List<UiNode>,
    rootId: String? = nodes.firstOrNull()?.id,
    packageName: String? = TEST_PACKAGE,
    activityName: String? = TEST_ACTIVITY,
    width: Int = 1080,
    height: Int = 2400,
): UiTreeSnapshot = UiTreeSnapshot(
    place = ForegroundPlace(packageName ?: "", activityName),
    screenWidth = width,
    screenHeight = height,
    rootId = rootId,
    nodes = linkedMapOf(*nodes.map { it.id to it }.toTypedArray()),
    capturedAtMs = 1_700_000_000_000L,
)

class FakeSignalBus(initial: ForegroundPlace? = ForegroundPlace(TEST_PACKAGE, TEST_ACTIVITY)) : SignalBus {
    private val placeFlow = MutableStateFlow(initial)
    override val currentPlace: StateFlow<ForegroundPlace?> = placeFlow
    override val locked: StateFlow<Boolean> = MutableStateFlow(false)
    override val signals: SharedFlow<HostSignal> = MutableSharedFlow(extraBufferCapacity = 8)

    fun setPlace(packageName: String?, activityName: String? = null) {
        placeFlow.value = ForegroundPlace(packageName ?: "", activityName, updatedAtMs = 1_700_000_001_000L)
    }
}

class FakeSafetyGate : SafetyGate {
    var stopped: Boolean = false
    var blockedPackages: Set<String> = emptySet()
    /** When non-null, only these packages pass the gate (owner allowlist). */
    var allowlist: Set<String>? = null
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
        if (packageName != null && packageName in blockedPackages) {
            return SafetyVerdict.deny("DEVICE_NOT_ALLOWED", "$packageName is blocked on this device")
        }
        val allow = allowlist
        val allowed = allow == null || (packageName != null && packageName in allow)
        if (!allowed) {
            return SafetyVerdict.deny("DEVICE_NOT_ALLOWED", "$packageName is outside the approved scope")
        }
        return SafetyVerdict.OK
    }

    override fun isStopped(): Boolean = stopped
    override fun triggerEmergencyStop(reason: String) {
        stopped = true
    }
}

class FakeNodeQueryPort : NodeQueryPort {
    val captures = mutableListOf<CaptureCall>()
    /** Returned by every capture when [queue] is empty. */
    var tree: UiTreeSnapshot? = null
    /** LIFO-ish queue: each capture pops the next snapshot first. */
    val queue = ArrayDeque<UiTreeSnapshot?>()
    var onCapture: (suspend (maxNodes: Int, maxDepth: Int) -> UiTreeSnapshot?)? = null

    data class CaptureCall(val maxNodes: Int, val maxDepth: Int)

    override suspend fun findByViewId(viewId: String): List<UiNode> = emptyList()
    override suspend fun findByText(text: String): List<UiNode> = emptyList()

    override suspend fun captureActiveTree(maxNodes: Int, maxDepth: Int): UiTreeSnapshot? {
        captures += CaptureCall(maxNodes, maxDepth)
        onCapture?.let { return it(maxNodes, maxDepth) }
        if (queue.isNotEmpty()) return queue.removeFirst()
        return tree
    }
}

class FakeVisionPipe : VisionPipe {
    var frame: CapturedFrame? = CapturedFrame(
        jpegBytes = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte(), 7),
        width = 320,
        height = 640,
        luma = null,
        timestampMs = 1_700_000_000_000L,
    )
    var stableFrame: CapturedFrame? = frame
    val captures = mutableListOf<Int>()
    var stableWaits = 0

    /** Scripted capture frames: each capture pops the next one first. */
    val captureQueue = ArrayDeque<CapturedFrame?>()

    /** When set, invoked on every capture after recording the call and before the queue. */
    var onCapture: (suspend (maxEdge: Int, includeJpeg: Boolean, includeLuma: Boolean) -> CapturedFrame?)? = null

    override suspend fun capture(maxEdge: Int, includeJpeg: Boolean, includeLuma: Boolean): CapturedFrame? {
        captures += maxEdge
        onCapture?.let { return it(maxEdge, includeJpeg, includeLuma) }
        if (captureQueue.isNotEmpty()) return captureQueue.removeFirst()
        return frame
    }

    override suspend fun waitFrameStable(
        roi: riffet.mobile.plugin.RectNorm,
        maxChangedRatio: Double,
        stableMs: Long,
        pollIntervalMs: Long,
        timeoutMs: Long,
    ): CapturedFrame? {
        stableWaits++
        return stableFrame
    }

    override suspend fun waitRoiChange(
        baseline: riffet.mobile.plugin.GrayFrame?,
        rois: List<RectNorm>,
        minChangedRatio: Double,
        stableAfterChangeMs: Long,
        pollIntervalMs: Long,
        timeoutMs: Long,
    ) = riffet.mobile.plugin.RoiChangeOutcome(changed = true)
}

class FakeActuator : Actuator {
    override var supportsGuardedTargets = false
    var browser: String? = null
    override fun supportsWebOrigin(packageName: String) = packageName == browser
    val ops = mutableListOf<ActuatorOp>()
    val settles = mutableListOf<SettleMode>()
    var result: ActResult = ActResult.success()
    var results: ArrayDeque<ActResult> = ArrayDeque()
    var onPerform: (suspend (ActuatorOp) -> Unit)? = null

    override suspend fun perform(
        op: ActuatorOp,
        settle: SettleMode,
        settleTimeoutMs: Long,
        settleRoi: RectNorm,
    ): ActResult {
        ops += op
        settles += settle
        onPerform?.invoke(op)
        return if (results.isNotEmpty()) results.removeFirst() else result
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

class FakeMobilePluginHost(
    initialPlace: ForegroundPlace? = ForegroundPlace(TEST_PACKAGE, TEST_ACTIVITY),
) : MobilePluginHost {
    override val pluginId: String = ScreenAgentPlugin.PLUGIN_ID
    override val signals: FakeSignalBus = FakeSignalBus(initialPlace)
    override val nodes: FakeNodeQueryPort = FakeNodeQueryPort()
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
