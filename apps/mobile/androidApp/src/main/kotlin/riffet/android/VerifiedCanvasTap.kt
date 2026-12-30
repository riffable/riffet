package riffet.android

import android.graphics.Rect
import android.view.accessibility.AccessibilityNodeInfo
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import riffet.contracts.DeviceErrorCode
import riffet.mobile.plugin.ActResult
import riffet.mobile.plugin.ForegroundPlace
import riffet.mobile.plugin.GestureFrame
import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.SafetyGate
import riffet.shared.RiskClassifier
import riffet.shared.ScreenElement
import riffet.shared.ScreenNode
import riffet.shared.ScreenRead
import riffet.shared.ScreenRefs
import riffet.shared.ScreenSnapshot
import riffet.shared.pixel

// “Back”, “Close” and a generic “Confirm” cannot establish that a tap will leave a session.
private val exitLabels = setOf(
    "离桌", "确认离桌", "本手结束后离桌", "本轮结束后退出", "返回大厅", "结束练习", "退出练习", "离开房间",
    "leave table", "confirm leave", "leave after this hand", "leave after this round", "return to lobby", "end practice", "exit practice", "leave room",
)

private fun handoff(): Nothing = throw ConditionFailure(
    DeviceErrorCode.HANDOFF_REQUIRED, "The phone cannot verify a unique, visible control for this action. Ask the owner to take over.",
)

internal fun browserAddressId(pkg: String): String? = when (pkg) {
    "com.android.chrome" -> "$pkg:id/url_bar"
    "com.sec.android.app.sbrowser" -> "$pkg:id/location_bar_edit_text"
    else -> null
}

// Reject labels from web content, even if a page supplied the same id as the browser toolbar.
private fun ScreenNode.containsNative(target: ScreenNode): Boolean =
    className?.contains("WebView", ignoreCase = true) != true && (this === target || children.any { it.containsNative(target) })

internal fun ScreenSnapshot.verifiedAddress(
    read: ScreenRead, place: ForegroundPlace, host: String, point: PointNorm,
): ScreenElement {
    val active = checkedWindow(place.packageName)
    if (place.windowId != active || place.displayId != 0 || keyboard) handoff()
    val id = browserAddressId(place.packageName) ?: handoff()
    val bar = elements.singleOrNull { it.windowId == active && it.node.resourceId == id } ?: handoff()
    val root = read.windows.singleOrNull { it.id == active }?.root ?: handoff()
    val node = bar.node
    if (!root.containsNative(node) || bar.textTruncated || bar.secret || !node.enabled || node.editable ||
        node.showingHint || node.focused || node.children.isNotEmpty() ||
        (node.className != "android.widget.EditText" && node.className != "android.widget.TextView") ||
        (pixel(point.x, width) in node.left until node.right && pixel(point.y, height) in node.top until node.bottom)) handoff()
    val url = node.text?.takeUnless { '…' in it }?.let(::webAddress) ?: handoff()
    if (url.scheme != "https" || url.host.lowercase() != host || (url.port != -1 && url.port != 443)) handoff()
    return bar
}

private fun ScreenElement.exact(label: String): Boolean =
    label.isNotBlank() && !editable && !secret && !textTruncated && !node.showingHint && node.enabled &&
        this.label == label && listOfNotNull(node.text, node.desc).all { it.isBlank() || it.trim() == label }

/** Empty only for an explicitly scoped, node-free canvas. Otherwise return the live nodes to recheck. */
internal fun ScreenSnapshot.verifiedTargets(frame: GestureFrame, point: PointNorm, place: ForegroundPlace): List<ScreenElement> {
    val active = checkedWindow(place.packageName)
    if (place.windowId != active || windows.any { it.id != active && it.type != "system" } ||
        elements.any { it.windowId == active && it.secret }) handoff()
    fun marker(label: String): ScreenElement {
        val node = elements.singleOrNull { it.windowId == active && (it.text == label || it.desc == label) }
        return node?.takeIf { it.exact(label) } ?: handoff()
    }

    frame.visualRegion?.let { area ->
        if (frame.exitOnly || point.x !in area.left..area.right || point.y !in area.top..area.bottom) handoff()
        // An address bar outside the canvas is common. A control anywhere inside it requires
        // the normal semantic checks, even if the operator chose an empty pixel beside it.
        val covered = elements.any {
            val (left, top, right, bottom) = it.bounds
            left <= area.right && right >= area.left && top <= area.bottom && bottom >= area.top
        }
        if (!covered) {
            val entry = frame.entryLabel
            if (entry != null) {
                if (frame.pageLabel != null || frame.roundLabel != null || entry.isBlank() || RiskClassifier.ofName(entry) != null) handoff()
            } else if (frame.roundLabel.isNullOrBlank() || frame.pageLabel.isNullOrBlank()) handoff()
            return emptyList()
        }
    }
    val page = frame.pageLabel?.let(::marker)
    val round = frame.roundLabel
    val entry = frame.entryLabel
    val x = pixel(point.x, width)
    val y = pixel(point.y, height)
    val hits = elements.filter {
        it.windowId == active && x in it.node.left until it.node.right && y in it.node.top until it.node.bottom
    }
    if (hits.any { it.editable || it.node.checkable || RiskClassifier.ofTap(it, this) != null ||
            it.desc?.let(RiskClassifier::ofName) != null }) handoff()
    if (round != null) {
        if (page == null || frame.exitOnly || entry != null || frame.pageLabel == round) handoff()
        // A history list can contain the requested number as well as a later, live one.
        val prefix = round.dropLastWhile { it in '0'..'9' }
        fun conflicts(text: String?): Boolean = text != null && text != round && text.startsWith(prefix) &&
            text.length > prefix.length && text.drop(prefix.length).all { it in '0'..'9' }
        if (prefix.isBlank() || prefix == round || elements.any {
                it.windowId == active && (conflicts(it.text) || conflicts(it.desc))
            }) handoff()
        return listOf(page, marker(round))
    }
    if (frame.exitOnly == (entry != null) || (entry != null && page != null)) handoff()
    val button = hits.singleOrNull { it.clickable } ?: handoff()
    val label = entry ?: button.label.takeIf { it.lowercase() in exitLabels } ?: handoff()
    if (button === page || !button.exact(label) || button.node.children.isNotEmpty() || button.node.longClickable ||
        button.scrollable || button.parentRef != null || labeledButton(label) !== button ||
        hits.any { it !== button && it.label.isNotBlank() }) handoff()
    return listOfNotNull(page, button)
}

internal suspend fun RiffetAccessibilityService.performVerifiedTap(
    frame: GestureFrame, point: PointNorm, place: ForegroundPlace, safety: SafetyGate,
): ActResult {
    frame.rejection(place)?.let { return it }
    val read = AndroidScreen.read(this)
    val snapshot = ScreenRefs().snapshot(read)
    val matches = try {
        snapshot.verifiedTargets(frame, point, place)
    } catch (failure: ConditionFailure) {
        return ActResult.failure(DeviceErrorCode.HANDOFF_REQUIRED, failure.message)
    }
    if (matches.isEmpty()) {
        val x = pixel(point.x, snapshot.width)
        val y = pixel(point.y, snapshot.height)
        if (!canTouchWindow(place.windowId, Rect(x, y, x + 1, y + 1), snapshot)) {
            return ActResult.failure("FRAME_CHANGED", "The canvas is covered")
        }
    }
    val button = matches.lastOrNull()?.takeIf { frame.roundLabel == null }
    val texts = snapshot.elements.flatMap { listOfNotNull(it.text, it.desc) }
    for (element in matches) {
        val node = element.node.handle as? AccessibilityNodeInfo
        if (node == null || !element.matchesLiveNode() || !node.isEnabled || node.isClickable != element.clickable ||
            node.className?.toString() != element.node.className || node.childCount != element.node.children.size ||
            !canTouchNode(node, element, snapshot, tap = point)) {
            return ActResult.failure("FRAME_CHANGED", "A required control is no longer visible")
        }
    }
    if (RiffetAccessibilityService.instance.value !== this) {
        return ActResult.failure(DeviceErrorCode.CAPABILITY_MISSING, "The accessibility service changed")
    }
    val verdict = safety.checkAction(place.packageName, place.activityName, texts, button?.label ?: frame.entryLabel)
    if (!verdict.allowed) return ActResult.failure(verdict.code ?: DeviceErrorCode.NOT_ALLOWED, verdict.reason ?: "Unsafe action")
    frame.webHost?.let { host ->
        val bar = try {
            snapshot.verifiedAddress(read, place, host, point)
        } catch (_: ConditionFailure) {
            return ActResult.failure(DeviceErrorCode.HANDOFF_REQUIRED, "The native address bar cannot confirm this HTTPS origin")
        }
        val live = bar.node.handle as? AccessibilityNodeInfo
        if (live == null || !bar.matchesLiveNode() || live.isFocused || live.isAccessibilityFocused || !live.isEnabled ||
            live.className?.toString() != bar.node.className || live.childCount != 0 || !canTouchNode(live, bar, snapshot, point)) {
            return ActResult.failure(DeviceErrorCode.HANDOFF_REQUIRED, "The browser address bar changed")
        }
    }
    frame.rejection(activePlaceNow())?.let { return it }
    currentCoroutineContext().ensureActive()
    val ok = if (button != null) {
        // Never click a parent or inject coordinates if the named control disappeared or declined the click.
        clickNode(button.node.handle as AccessibilityNodeInfo)
    } else {
        tap(pixel(point.x, snapshot.width).toFloat(), pixel(point.y, snapshot.height).toFloat(), 40L)
    }
    return if (ok) ActResult.success() else ActResult.failure(DeviceErrorCode.FAILED, "The device did not accept the tap")
}
