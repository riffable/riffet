package riffet.mobile.plugin.reflex

import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import riffet.mobile.plugin.Actuator
import riffet.mobile.plugin.ActuatorOp
import riffet.mobile.plugin.ActResult
import riffet.mobile.plugin.AppScope
import riffet.mobile.plugin.CapturedFrame
import riffet.mobile.plugin.ForegroundPlace
import riffet.mobile.plugin.HostSignal
import riffet.mobile.plugin.MobilePluginHost
import riffet.mobile.plugin.NodeQueryPort
import riffet.mobile.plugin.PluginStorage
import riffet.mobile.plugin.SafetyDecision
import riffet.mobile.plugin.SafetyGate
import riffet.mobile.plugin.SafetyVerdict
import riffet.mobile.plugin.ScreenArbiter
import riffet.mobile.plugin.UiNode
import riffet.mobile.plugin.UiTreeSnapshot
import riffet.mobile.plugin.VisionPipe
import riffet.mobile.plugin.RectNorm
import riffet.mobile.plugin.RectPx

class FakeSignalBus(initialPlace: ForegroundPlace? = null) : riffet.mobile.plugin.SignalBus {
    private val _signals = MutableSharedFlow<HostSignal>(extraBufferCapacity = 32)
    override val signals: SharedFlow<HostSignal> = _signals.asSharedFlow()
    private val _place = MutableStateFlow(initialPlace)
    override val currentPlace: StateFlow<ForegroundPlace?> = _place.asStateFlow()
    override val locked: StateFlow<Boolean> = MutableStateFlow(false).asStateFlow()

    fun emit(signal: HostSignal) {
        _signals.tryEmit(signal)
        if (signal is HostSignal.ActivityChanged) _place.value = signal.place
    }

    fun setPlace(place: ForegroundPlace?) {
        _place.value = place
    }
}

class FakeNodes : NodeQueryPort {
    var tree: UiTreeSnapshot? = null
    val viewIdHits = LinkedHashMap<String, List<UiNode>>()
    val textHits = LinkedHashMap<String, List<UiNode>>()
    val viewIdCalls = mutableListOf<String>()
    val textCalls = mutableListOf<String>()
    var captureCount = 0

    override suspend fun findByViewId(viewId: String): List<UiNode> {
        viewIdCalls += viewId
        return viewIdHits[viewId].orEmpty()
    }

    override suspend fun findByText(text: String): List<UiNode> {
        textCalls += text
        return textHits[text].orEmpty()
    }

    override suspend fun captureActiveTree(maxNodes: Int, maxDepth: Int): UiTreeSnapshot? {
        captureCount++
        return tree
    }
}

class FakeVision : VisionPipe {
    var frame: CapturedFrame? = CapturedFrame(
        jpegBytes = byteArrayOf(1, 2, 3, 4),
        width = 10,
        height = 20,
        luma = null,
        timestampMs = 1L,
    )
    var captureCount = 0

    override suspend fun capture(maxEdge: Int, includeJpeg: Boolean, includeLuma: Boolean): CapturedFrame? {
        captureCount++
        return frame
    }

    override suspend fun waitFrameStable(
        roi: RectNorm, maxChangedRatio: Double, stableMs: Long, pollIntervalMs: Long, timeoutMs: Long,
    ): CapturedFrame? = null

    override suspend fun waitRoiChange(
        baseline: riffet.mobile.plugin.GrayFrame?, rois: List<RectNorm>, minChangedRatio: Double,
        stableAfterChangeMs: Long, pollIntervalMs: Long, timeoutMs: Long,
    ): riffet.mobile.plugin.RoiChangeOutcome = riffet.mobile.plugin.RoiChangeOutcome(changed = false)
}

class FakeActuator : Actuator {
    val performed = mutableListOf<ActuatorOp>()
    var result: ActResult = ActResult.success()
    var delaySeen: Long? = null

    override suspend fun perform(
        op: ActuatorOp,
        settle: riffet.mobile.plugin.SettleMode,
        settleTimeoutMs: Long,
        settleRoi: RectNorm,
    ): ActResult {
        performed += op
        return result
    }
}

/** Safety gate that runs the real pure rules unless a test forces a verdict. */
class FakeSafetyGate(
    val blockedPackages: Set<String> = emptySet(),
    val scope: AppScope = AppScope.AllNonBlocked,
    var forced: SafetyVerdict? = null,
) : SafetyGate {
    data class Check(val pkg: String?, val activity: String?, val texts: List<String>, val label: String?)

    val checks = mutableListOf<Check>()
    var stopped = false

    override fun checkAction(
        packageName: String?,
        activityName: String?,
        visibleTexts: Iterable<String>,
        targetLabel: String?,
    ): SafetyVerdict {
        val texts = visibleTexts.toList()
        checks += Check(packageName, activityName, texts, targetLabel)
        return forced
            ?: riffet.mobile.plugin.PluginSafetyRules.evaluateAction(
                scope, blockedPackages, packageName, activityName, texts,
            )
    }

    override fun isStopped(): Boolean = stopped
    override fun triggerEmergencyStop(reason: String) {
        stopped = true
    }
}

class FakeStorage : PluginStorage {
    val map = LinkedHashMap<String, String>()
    override fun getString(key: String): String? = map[key]
    override fun putString(key: String, value: String?) {
        if (value == null) map.remove(key) else map[key] = value
    }
    override fun keys(): Set<String> = map.keys.toSet()
}

class FakeHost(
    override val signals: FakeSignalBus = FakeSignalBus(),
    override val nodes: FakeNodes = FakeNodes(),
    override val vision: FakeVision = FakeVision(),
    override val actuator: FakeActuator = FakeActuator(),
    override val arbiter: ScreenArbiter = ScreenArbiter(),
    override val safety: FakeSafetyGate = FakeSafetyGate(),
    override val storage: FakeStorage = FakeStorage(),
    var now: Long = 1_000L,
) : MobilePluginHost {
    override val pluginId: String = "reflex-test"
    override val clockMs: () -> Long = { now }
    val logs = mutableListOf<String>()
    override fun log(message: String) {
        logs += message
    }
}

/** Tiny tree builder that keeps parent/child ids consistent. */
class TreeBuilder {
    val nodes = LinkedHashMap<String, UiNode>()

    fun add(
        id: String,
        text: String? = null,
        desc: String? = null,
        viewId: String? = null,
        className: String? = "android.widget.TextView",
        clickable: Boolean = false,
        enabled: Boolean = true,
        visibleToUser: Boolean = true,
        depth: Int = 0,
        index: Int = 0,
        parent: String? = null,
        children: List<String> = emptyList(),
        width: Int = 100,
        height: Int = 50,
        left: Int = 0,
        top: Int = 0,
    ): UiNode {
        val node = UiNode(
            id = id,
            packageName = "com.demo.app",
            className = className,
            text = text,
            desc = desc,
            viewId = viewId,
            bounds = RectPx(left, top, left + width, top + height),
            normBounds = RectNorm(left / 2, top / 2, (left + width) / 2, (top + height) / 2),
            clickable = clickable,
            enabled = enabled,
            visibleToUser = visibleToUser,
            depth = depth,
            indexInParent = index,
            childCount = children.size,
            parentId = parent,
            childIds = children,
        )
        nodes[id] = node
        return node
    }

    fun snapshot(
        rootId: String? = "root",
        packageName: String = "com.demo.app",
        activityName: String = "MainActivity",
        capturedAt: Long = 1_000L,
    ): UiTreeSnapshot = UiTreeSnapshot(
        place = ForegroundPlace(packageName, activityName, displayId = 0, updatedAtMs = capturedAt),
        screenWidth = 1080,
        screenHeight = 1920,
        rootId = rootId,
        nodes = nodes,
        capturedAtMs = capturedAt,
    )
}

fun activityChanged(pkg: String, activity: String? = "MainActivity", ts: Long = 1_000L) =
    HostSignal.ActivityChanged(
        place = ForegroundPlace(pkg, activity, displayId = 0, updatedAtMs = ts),
        timestampMs = ts,
    )

fun contentChanged(pkg: String? = "com.demo.app", activity: String? = "MainActivity", ts: Long = 1_000L) =
    HostSignal.ContentChanged(
        packageName = pkg,
        activityName = activity,
        windowId = 1,
        changeTypes = 1,
        timestampMs = ts,
    )

fun assertVerdictAllowed(v: SafetyVerdict): Boolean = v.decision == SafetyDecision.ALLOW
