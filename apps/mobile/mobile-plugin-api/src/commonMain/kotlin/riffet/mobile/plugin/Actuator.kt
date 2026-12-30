package riffet.mobile.plugin

import kotlinx.serialization.Serializable
import kotlin.time.TimeMark

/** How the actuator waits after executing an operation. */
enum class SettleMode(val wire: String) {
    /** Return immediately after gesture dispatch (continuous/action game input). */
    NONE("none"),

    /** Fixed sleep of [Actuator.perform]'s settleTimeoutMs (deterministic cadence). */
    DELAY("delay"),

    /** Wait for AccessibilityEvent quiet window (standard Android UI apps). */
    A11Y_QUIET("a11y_quiet"),

    /** Wait for pixel frames to stop changing via [VisionPipe] (games / Canvas / Unity). */
    FRAME_STABLE("frame_stable"),
    ;

    companion object {
        fun of(wire: String?): SettleMode = entries.firstOrNull { it.wire == wire } ?: NONE
    }
}

/** System-level navigation and shade actions supported by AccessibilityService. */
enum class GlobalNavAction(val wire: String) {
    BACK("back"),
    HOME("home"),
    RECENTS("recents"),
    NOTIFICATIONS("notifications"),
    QUICK_SETTINGS("quick_settings"),
    ;

    companion object {
        fun of(wire: String?): GlobalNavAction? = entries.firstOrNull { it.wire == wire }
    }
}

/** Point on the 0..999 normalized display grid. */
@Serializable
data class PointNorm(val x: Int, val y: Int) {
    fun clamp(): PointNorm = PointNorm(x.coerceIn(0, 999), y.coerceIn(0, 999))
}

/** One finger stroke in a multi-touch or curved gesture. */
@Serializable
data class StrokeSpec(
    val points: List<PointNorm>,
    val startDelayMs: Long = 0L,
    val durationMs: Long = 100L,
)

/**
 * Pure Kotlin gesture geometry helpers for curved drags (a hand lifting a target to a destination).
 */
object GesturePlanner {
    /**
     * Generates a quadratic Bezier drag path from [from] to [to] lifted vertically by [arcHeight]
     * (negative moves upward on screen, matching pulling a card up out of a bottom hand).
     */
    fun arcDrag(
        from: PointNorm,
        to: PointNorm,
        arcHeight: Int = -80,
        segments: Int = 10,
        durationMs: Long = 380L,
    ): StrokeSpec {
        val start = from.clamp()
        val end = to.clamp()
        val steps = segments.coerceIn(2, 32)
        val ctrlX = (start.x + end.x) / 2.0
        val ctrlY = ((start.y + end.y) / 2.0 + arcHeight).coerceIn(0.0, 999.0)
        val pts = (0..steps).map { i ->
            val t = i.toDouble() / steps.toDouble()
            val inv = 1.0 - t
            val x = inv * inv * start.x + 2 * inv * t * ctrlX + t * t * end.x
            val y = inv * inv * start.y + 2 * inv * t * ctrlY + t * t * end.y
            PointNorm(x.toInt().coerceIn(0, 999), y.toInt().coerceIn(0, 999))
        }
        return StrokeSpec(points = pts, durationMs = durationMs.coerceIn(50L, 3000L))
    }

    /** Straight swipe/drag stroke between two normalized points. */
    fun linearDrag(from: PointNorm, to: PointNorm, durationMs: Long = 300L): StrokeSpec =
        StrokeSpec(points = listOf(from.clamp(), to.clamp()), durationMs = durationMs.coerceIn(40L, 3000L))
}

/** Revalidate the source frame after host safety checks, immediately before input dispatch. */
class GestureFrame(
    private val expectedPlace: ForegroundPlace,
    private val expiresAt: TimeMark,
    val exitOnly: Boolean = false,
    val entryLabel: String? = null,
    val roundLabel: String? = null,
    val pageLabel: String? = null,
    /** Explicit image-only area within expectedPlace. Never applies to exit controls. */
    val visualRegion: RectNorm? = null,
    /** If set, the host must verify the active browser's HTTPS origin at dispatch. */
    val webHost: String? = null,
    private val isCurrent: () -> Boolean,
) {
    fun rejection(activePlace: ForegroundPlace?): ActResult? = when {
        !isCurrent() -> ActResult.failure("DEVICE_NOT_ALLOWED", "The plugin activation ended")
        expiresAt.hasPassedNow() -> ActResult.failure("FRAME_EXPIRED", "Capture a fresh frame for this session")
        activePlace != expectedPlace -> ActResult.failure("FRAME_CHANGED", "The active window changed before input")
        else -> null
    }
}

/** Atomic action primitives executed through the host [Actuator] (subject to [SafetyGate]). */
sealed interface ActuatorOp {
    data class TapPoint(
        val point: PointNorm,
        val holdMs: Long = 40L,
        val targetLabel: String? = null,
        val frame: GestureFrame? = null,
    ) : ActuatorOp

    data class LongPressPoint(
        val point: PointNorm,
        val holdMs: Long = 650L,
        val targetLabel: String? = null,
    ) : ActuatorOp

    data class DragStroke(
        val stroke: StrokeSpec,
        val targetLabel: String? = null,
        val frame: GestureFrame? = null,
    ) : ActuatorOp

    data class MultiTouch(
        val strokes: List<StrokeSpec>,
        val targetLabel: String? = null,
    ) : ActuatorOp

    /** Clicks a node resolved via [NodeQueryPort] by its snapshot [nodeId] or falls back to [fallbackPoint]. */
    data class ClickNode(
        val nodeId: String,
        val fallbackPoint: PointNorm? = null,
        val targetLabel: String? = null,
    ) : ActuatorOp

    /** Sets text on the focused or specified node; preserves and restores user clipboard if paste fallback is used. */
    data class SetText(
        val text: String,
        val nodeId: String? = null,
        val submit: Boolean = false,
    ) : ActuatorOp

    data class GlobalAction(val action: GlobalNavAction) : ActuatorOp

    data class LaunchApp(val packageName: String) : ActuatorOp

    data class OpenDeepLink(val uri: String, val packageName: String? = null) : ActuatorOp
}

/** Result of a single [Actuator.perform] invocation. */
data class ActResult(
    val ok: Boolean,
    val code: String? = null,
    val message: String? = null,
    val intervenedBy: List<String> = emptyList(),
) {
    companion object {
        fun success(intervenedBy: List<String> = emptyList()) = ActResult(ok = true, intervenedBy = intervenedBy)
        fun failure(code: String, message: String) = ActResult(ok = false, code = code, message = message)
    }
}

/** Host-owned action execution port shared by all mobile plugins. */
interface Actuator {
    /** Opt in only when the host verifies entry, exit and round constraints at dispatch. */
    val supportsGuardedTargets: Boolean get() = false

    /** Whether the host recognizes this browser's native address control. */
    fun supportsWebOrigin(packageName: String): Boolean = false

    suspend fun perform(
        op: ActuatorOp,
        settle: SettleMode = SettleMode.NONE,
        settleTimeoutMs: Long = 1500L,
        settleRoi: RectNorm = RectNorm.FULL,
    ): ActResult
}
