package riffet.mobile.plugin

import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.Serializable

/** Pixel rectangle in screen coordinates. */
@Serializable
data class RectPx(val left: Int, val top: Int, val right: Int, val bottom: Int) {
    val width: Int get() = (right - left).coerceAtLeast(0)
    val height: Int get() = (bottom - top).coerceAtLeast(0)
    val centerX: Int get() = (left + right) / 2
    val centerY: Int get() = (top + bottom) / 2
    val isEmpty: Boolean get() = width == 0 || height == 0
}

/** Normalized 0..999 rectangle relative to the active display. */
@Serializable
data class RectNorm(val left: Int, val top: Int, val right: Int, val bottom: Int) {
    val width: Int get() = (right - left).coerceAtLeast(0)
    val height: Int get() = (bottom - top).coerceAtLeast(0)
    val centerX: Int get() = (left + right) / 2
    val centerY: Int get() = (top + bottom) / 2

    fun clamp(): RectNorm = RectNorm(
        left = left.coerceIn(0, 999),
        top = top.coerceIn(0, 999),
        right = right.coerceIn(0, 999),
        bottom = bottom.coerceIn(0, 999),
    )

    companion object {
        val FULL = RectNorm(0, 0, 999, 999)
    }
}

/** Current foreground app and Activity tracked from window state events. */
@Serializable
data class ForegroundPlace(
    val packageName: String,
    val activityName: String? = null,
    val windowId: Int = -1,
    val displayId: Int = 0,
    val updatedAtMs: Long = 0L,
)

/** Debounced host signals published over [SignalBus]. */
sealed interface HostSignal {
    val timestampMs: Long

    data class ActivityChanged(
        val place: ForegroundPlace,
        override val timestampMs: Long,
    ) : HostSignal

    data class ContentChanged(
        val packageName: String?,
        val activityName: String?,
        val windowId: Int,
        val changeTypes: Int,
        override val timestampMs: Long,
    ) : HostSignal

    data class ScreenLockChanged(
        val locked: Boolean,
        override val timestampMs: Long,
    ) : HostSignal

    data class UserTouch(
        override val timestampMs: Long,
    ) : HostSignal

    data class EmergencyStopped(
        val reason: String,
        override val timestampMs: Long,
    ) : HostSignal
}

/** Host signal stream backed by a single debounced Accessibility / system event pipeline. */
interface SignalBus {
    val signals: SharedFlow<HostSignal>
    val currentPlace: StateFlow<ForegroundPlace?>
    /** Recheck the active window before capture or input. The event stream can lag a transition. */
    fun activePlace(): ForegroundPlace? = currentPlace.value
    val locked: StateFlow<Boolean>
}

/**
 * Platform-neutral immutable UI node snapshot (safe to inspect in commonMain & tests, without
 * leaking recyclable Android `AccessibilityNodeInfo` handles).
 */
@Serializable
data class UiNode(
    val id: String,
    val packageName: String? = null,
    val className: String? = null,
    val text: String? = null,
    val desc: String? = null,
    val viewId: String? = null,
    val bounds: RectPx = RectPx(0, 0, 0, 0),
    val normBounds: RectNorm = RectNorm(0, 0, 0, 0),
    val clickable: Boolean = false,
    val longClickable: Boolean = false,
    val editable: Boolean = false,
    val scrollable: Boolean = false,
    val checkable: Boolean = false,
    val checked: Boolean = false,
    val enabled: Boolean = true,
    val visibleToUser: Boolean = true,
    val depth: Int = 0,
    val indexInParent: Int = 0,
    val childCount: Int = 0,
    val parentId: String? = null,
    val childIds: List<String> = emptyList(),
) {
    /** View resource id stripped of `<package>:id/` prefix when present. */
    val shortViewId: String?
        get() = viewId?.substringAfter(":id/", viewId)

    /** Simple class name without package prefix (e.g. `TextView`). */
    val simpleName: String?
        get() = className?.substringAfterLast('.')
}

/** Lightweight tree snapshot indexed by [UiNode.id] for fast selector evaluation and snapshots. */
@Serializable
data class UiTreeSnapshot(
    val place: ForegroundPlace?,
    val screenWidth: Int,
    val screenHeight: Int,
    val rootId: String?,
    val nodes: Map<String, UiNode>,
    val capturedAtMs: Long,
) {
    fun node(id: String?): UiNode? = id?.let(nodes::get)
    fun parentOf(node: UiNode): UiNode? = node.parentId?.let(nodes::get)
    fun childrenOf(node: UiNode): List<UiNode> = node.childIds.mapNotNull(nodes::get)
}

/**
 * Controlled node query port exposed to plugins with [HostPermission.NODES_QUERY].
 * Supports native `fastQuery` (findByViewId / findByText) before falling back to tree traversal.
 */
interface NodeQueryPort {
    /** Native fast lookup by fully-qualified view id (`pkg:id/foo`) or bare id (`foo`). */
    suspend fun findByViewId(viewId: String): List<UiNode>

    /** Native fast lookup by substring text (Android `findAccessibilityNodeInfosByText`). */
    suspend fun findByText(text: String): List<UiNode>

    /** Captures a bounded UI tree snapshot of the active app window (capped for safety/perf). */
    suspend fun captureActiveTree(maxNodes: Int = 2000, maxDepth: Int = 60): UiTreeSnapshot?
}
