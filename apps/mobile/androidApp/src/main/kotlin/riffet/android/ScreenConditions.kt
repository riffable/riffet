package riffet.android

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import riffet.contracts.DEVICE_BUDGET_SCREEN_STEP_TIMEOUT_MS
import riffet.contracts.DEVICE_BUDGET_SCREEN_TARGET_CHARS
import riffet.contracts.DeviceErrorCode
import riffet.shared.RiskClassifier
import riffet.shared.ScreenElement
import riffet.shared.ScreenRead
import riffet.shared.ScreenRefs
import riffet.shared.ScreenSnapshot
import riffet.shared.normalizedScreenText

private const val MAX_INPUT_CHARS = 5000

/** A conditional call is decoded in full before even the optional opening tap is allowed. */
internal data class ScreenStep(
    val action: String,
    val ref: String? = null,
    val x: Int? = null,
    val y: Int? = null,
    val text: String? = null,
    val submit: Boolean = false,
    val direction: String? = null,
    val timeoutMs: Int? = null,
    val target: ScreenTarget? = null,
    val conditional: Boolean = false,
    val gestureField: ScreenElement? = null,
    val guard: ScreenGuard? = null,
    val reading: WatchedReading? = null,
    val observedLabel: String? = null,
)

private fun JsonObject.stringField(name: String, limit: Int): String? {
    if (name !in this) return null
    val value = get(name) as? JsonPrimitive
    require(value != null && value.isString && value.content.isNotBlank() && value.content.length <= limit)
    return value.content
}

internal fun conditionalSteps(args: JsonObject, raw: JsonArray, origin: ScreenSnapshot): List<ScreenStep> {
    require(args.keys.all { it == "snapshotId" || it == "steps" || it == "observe" })
    require(args.stringField("snapshotId", 100) != null)
    require("observe" !in args || args["observe"] == JsonPrimitive(true) || args["observe"] == JsonPrimitive(false))
    // Resolve the entire sequence against one delivered snapshot before sending any input.
    if ((raw.firstOrNull() as? JsonObject)?.get("action") == JsonPrimitive("tap_label")) {
        require(args["observe"] == JsonPrimitive(true))
        return raw.map { item ->
            require(item is JsonObject && item.keys == setOf("action", "label") && item["action"] == JsonPrimitive("tap_label"))
            val label = requireNotNull(item.stringField("label", DEVICE_BUDGET_SCREEN_TARGET_CHARS))
            val button = origin.labeledButton(label)
            ScreenStep("tap", ref = button.ref, conditional = true, observedLabel = label)
        }
    }
    val steps = raw.mapIndexed { index, item ->
        require(item is JsonObject)
        val action = requireNotNull(item.stringField("action", 16))
        if (index == 0 && (action == "tap" || action == "scroll")) {
            if (raw.size == 1) require(args["observe"] == JsonPrimitive(true))
            val ref = requireNotNull(item.stringField("ref", 8))
            require(ref.startsWith("@e") && ref.length > 2 && ref.drop(2).all { it in '0'..'9' })
            if (action == "scroll") {
                require(raw.size == 1 && item.keys == setOf("action", "ref", "direction"))
                val direction = item.stringField("direction", 4)
                require(direction == "up" || direction == "down")
                return@mapIndexed ScreenStep(action, ref = ref, direction = direction, conditional = true)
            }
            require(item.keys.all { it == "action" || it == "ref" || it == "method" })
            require("method" !in item || (raw.size > 1 && item["method"] == JsonPrimitive("gesture")))
            return@mapIndexed ScreenStep(action, ref = ref, conditional = true)
        }
        val input = action == "type_when"
        val tap = action == "tap_when"
        val change = action == "wait_change"
        require(input || action == "wait_for" || (tap && index < raw.lastIndex) || (change && index == raw.lastIndex))
        require(item.keys.all { it == "action" || it == "timeoutMs" || it == "target" ||
            (change && it == "identity") || (input && it == "text") || ((tap || input) && it == "guard") })
        if (change || "guard" in item) require(args["observe"] == JsonPrimitive(true))
        val timeout = item["timeoutMs"]?.let {
            require(it is JsonPrimitive && !it.isString)
            requireNotNull(it.intOrNull).also { ms -> require(ms in 1..DEVICE_BUDGET_SCREEN_STEP_TIMEOUT_MS) }
        } ?: 3000
        val target = item["target"]
        require(target is JsonObject && target.keys.all { it == "resourceId" || it == "label" || it == "focused" })
        val id = target.stringField("resourceId", DEVICE_BUDGET_SCREEN_TARGET_CHARS)
        val baseline = if (change) {
            require(target.keys == setOf("resourceId"))
            origin.observedControl(requireNotNull(id))
        } else null
        val reading = item.stringField("identity", 8)?.let { ref ->
            val first = (raw.first() as JsonObject)
            require(index == 1 && first["action"] == JsonPrimitive("tap") && "method" !in first)
            val button = requireNotNull(origin.byRef[first.stringField("ref", 8)])
            WatchedReading(requireNotNull(origin.byRef[ref]), requireNotNull(baseline), button)
                .also { it.check(origin, true) }
        }
        val guard = item["guard"]?.let {
            require(it is JsonObject && it.keys == setOf("resourceId", "label"))
            val watched = origin.observedControl(requireNotNull(it.stringField("resourceId", DEVICE_BUDGET_SCREEN_TARGET_CHARS)))
            val expected = if (tap && it["label"] == JsonPrimitive("")) "" else
                requireNotNull(it.stringField("label", DEVICE_BUDGET_SCREEN_TARGET_CHARS))
            require(watched.guardLabel() == expected)
            ScreenGuard(watched)
        }
        val label = target.stringField("label", DEVICE_BUDGET_SCREEN_TARGET_CHARS)
        require(id != null || (!input && label != null))
        require("focused" !in target || target["focused"] == JsonPrimitive(true))
        val text = if (input) {
            val value = item["text"]
            require(value is JsonPrimitive && value.isString && value.content.length <= MAX_INPUT_CHARS)
            value.content
        } else null
        ScreenStep(action, text = text, timeoutMs = timeout, conditional = true, guard = guard, reading = reading,
            target = ScreenTarget(id, label, input || "focused" in target, input, tap, baseline))
    }
    steps.last().reading?.let { return listOf(steps.first().copy(reading = it), steps.last()) }
    if ("method" !in (raw.first() as JsonObject)) return steps
    require(steps[1].action == "type_when")
    val field = origin.observedControl(requireNotNull(steps[1].target?.id))
    require(field.ref == steps.first().ref && field.editable)
    return listOf(steps.first().copy(gestureField = field, guard = steps[1].guard),
        steps[1].copy(gestureField = field)) + steps.drop(2)
}

internal class ConditionFailure(val code: String, override val message: String) : Exception(message)

private fun fullLabel(text: CharSequence?, description: CharSequence?, showingHint: Boolean): String? =
    text.takeUnless { showingHint }?.normalizedScreenText() ?: description?.normalizedScreenText()

private fun ScreenElement.fullLabel() = fullLabel(node.text, node.desc, node.showingHint)

// Normalization drops whitespace and hints. Neither proves that a control is empty.
private fun ScreenElement.guardLabel() =
    if (node.text.isNullOrEmpty() && node.desc.isNullOrEmpty()) "" else fullLabel()

/** Bind the plan to the caller's observation before the first side effect. */
private fun ScreenSnapshot.observedControl(id: String): ScreenElement {
    val window = checkedWindow(requireNotNull(foreground))
    return requireNotNull(elements.singleOrNull {
        it.windowId == window && it.resourceId == id
    }?.takeUnless { it.secret }) { "Expected one observed non-secret control" }
}

internal class ScreenGuard(private val seen: ScreenElement) {
    fun check(screen: ScreenSnapshot): ScreenElement {
        val window = screen.checkedWindow(requireNotNull(seen.packageName))
        val current = screen.elements.singleOrNull { it.windowId == window && it.resourceId == seen.resourceId }
        if (current == null || current.secret || current.key != seen.key || current.guardLabel() != seen.label ||
            current.lineBreaks != seen.lineBreaks) changed()
        return current
    }

    fun changed(): Nothing = throw ConditionFailure("GUARD_CHANGED", "The decision context changed; reconsider the action using a fresh observation")
}

/** Keep the action receipt and observation on one tree unless Android reported another change. */
internal inline fun ScreenRefs.actionReadback(
    requested: Boolean,
    failure: String?,
    captured: Pair<Long, ScreenSnapshot>?,
    revision: Long,
    read: () -> ScreenSnapshot?,
    allowed: (ScreenSnapshot) -> Boolean,
): ScreenSnapshot? {
    when (failure) {
        DeviceErrorCode.HANDOFF_REQUIRED, DeviceErrorCode.DENIED, DeviceErrorCode.STOPPED,
        DeviceErrorCode.LOCKED, DeviceErrorCode.NOT_ALLOWED -> {
            withheld()
            return null
        }
    }
    if (!requested) return null
    val saved = captured?.takeIf { (atRead, screen) ->
        failure == null && atRead == revision && screen.foreground != null &&
            screen.windows.any { it.type == "app" && it.active && !it.truncated }
    }?.second
    val current = saved ?: read()
    if (current != null && allowed(current)) return current
    withheld()
    return null
}

/** During launch the window list can briefly contain nothing except inactive system bars. */
internal suspend fun awaitLaunchWindows(
    changes: StateFlow<Long>,
    remainingMs: () -> Long,
    eventLagMs: Long,
    settled: suspend () -> Boolean = { true },
    read: suspend () -> ScreenRead?,
): Pair<Long, ScreenRead>? {
    while (remainingMs() > 0) {
        currentCoroutineContext().ensureActive()
        if (!settled() || remainingMs() <= 0) return null
        // Only changes during or after this read invalidate it. Waiting itself can span revisions.
        val revision = changes.value
        val screen = read() ?: return null
        val remaining = remainingMs()
        if (remaining <= 0) return null
        if (screen.windows.any { it.active || it.type != "system" }) return revision to screen
        withTimeoutOrNull(minOf(remaining, eventLagMs)) { changes.first { it != revision } }
    }
    return null
}

/** Launch only discloses the requested app. Ignore inactive system bars, never a chooser or another app. */
internal fun ScreenRefs.launchSnapshot(read: ScreenRead, pkg: String): ScreenSnapshot? {
    val target = read.windows.singleOrNull { it.type != "system" || it.active } ?: return null
    if (target.type != "app" || !target.active || target.packageName != pkg || target.truncated) return null
    val snapshot = snapshot(read.copy(windows = listOf(target)))
    return snapshot.takeIf {
        !it.windows.single().truncated && it.elements.isNotEmpty() && it.elements.none { node -> node.secret }
    }
}

/** The IME may move the viewport. A delta cannot attach added nodes to a window. */
internal fun ScreenSnapshot.focusedAfterLayout(previous: ScreenSnapshot, tapped: String?): Boolean {
    if (!keyboard || !sameWindows(previous) || tapped == null) return false
    val app = windows.singleOrNull { it.type == "app" } ?: return false
    if (!app.active || app.truncated || windows.any { it.active && it.id != app.id && it.type != "ime" }) return false
    val old = previous.byRef[tapped] ?: return false
    val field = byRef[tapped] ?: return false
    if (field.windowId != app.id || !old.editable || old.node.focused || !field.editable ||
        !field.node.focused || !field.node.enabled || old.resourceId == null || old.resourceId != field.resourceId ||
        old.secret || field.secret || field.textTruncated || old.text != field.text) return false
    if (elements.count { it.windowId == app.id && it.resourceId == field.resourceId } != 1) return false
    return elements.any { it.windowId == app.id && it.ref !in previous.byRef } ||
        previous.elements.any { it.windowId == app.id && it.ref !in byRef }
}

/** Non-conditional `type` without a ref can follow a WebView tap whose input focus arrives asynchronously. */
internal suspend fun <T> awaitFocusedInput(
    changes: StateFlow<Long>,
    remainingMs: () -> Long,
    pollMs: Long,
    probe: () -> T?,
): T? {
    probe()?.let { return it }
    while (true) {
        currentCoroutineContext().ensureActive()
        val remaining = remainingMs()
        if (remaining <= 0) return null
        val revision = changes.value
        withTimeoutOrNull(minOf(remaining, pollMs)) { changes.first { it != revision } }
        currentCoroutineContext().ensureActive()
        probe()?.let { return it }
    }
}

/** An accessibility event can wake us early after `type_when`, but never identifies the edited control. */
internal suspend fun awaitInputEcho(
    changes: StateFlow<Long>,
    initial: Long,
    remaining: () -> Long,
    origin: ScreenSnapshot,
    id: String,
    text: String,
    read: () -> ScreenSnapshot?,
): Pair<Long, ScreenSnapshot>? {
    val limit = remaining()
    if (limit <= 0) return null
    val version = withTimeoutOrNull(limit) { changes.first { it != initial } } ?: return null
    currentCoroutineContext().ensureActive()
    if (remaining() <= 0) return null
    val fresh = read() ?: return null
    currentCoroutineContext().ensureActive()
    if (changes.value != version || fresh.foreground != origin.foreground || fresh.foreground == null) return null
    fun input(page: ScreenSnapshot): ScreenElement? {
        val window = page.windows.singleOrNull { it.type == "app" } ?: return null
        if (page.windows.any { it.truncated || it.type !in setOf("app", "ime", "system") ||
                (it.active && it.type != "app" && it.type != "ime") } || !window.active || window.packageName != page.foreground ||
            page.elements.any { it.secret }) return null
        val f = page.elements.singleOrNull { it.windowId == window.id && it.resourceId == id } ?: return null
        return f.takeIf { it.editable && it.node.focused && it.node.enabled && !it.textTruncated &&
            it.parentRef == null && (page !== fresh || !it.node.showingHint) }
    }
    val old = input(origin) ?: return null
    val now = input(fresh) ?: return null
    if (old.windowId != now.windowId || old.ref != now.ref || old.key != now.key ||
        old.node.resourceId != now.node.resourceId || old.role != now.role ||
        old.hint != now.hint || old.desc != now.desc || now.text != text || now.node.text != text ||
        old.text == text) return null
    return version to fresh
}

/** A diff cannot place newly added controls into their windows. Ignore persistent system bars. */
internal fun ScreenSnapshot.replacedAppContent(previous: ScreenSnapshot, tapped: String? = null): Boolean {
    if (!sameWindows(previous)) return false
    val window = windows.singleOrNull { it.type != "system" || it.active } ?: return false
    if (window.type != "app" || !window.active || window.truncated) return false
    if (tapped != null) {
        if (tapped in byRef || previous.byRef[tapped]?.windowId != window.id) return false
    } else if (previous.elements.none { it.windowId == window.id && it.ref !in byRef }) {
        // A standalone wait has no tapped ref. Pure additions can keep their delta.
        return false
    }
    // Navigation can leave a toolbar in place. This selects a response format, not an action outcome.
    var added = 0
    var retained = 0
    for (element in elements) {
        if (element.windowId != window.id) continue
        if (element.ref in previous.byRef) retained++ else added++
    }
    return added > retained
}

internal fun ScreenSnapshot.checkedWindow(pkg: String): Int {
    val active = windows.singleOrNull { it.type == "app" && it.active }
    if (foreground != pkg || active == null || active.packageName != pkg || active.id != topAppWindow ||
        windows.any { it.type == "app" && it.id != active.id && it.packageName == pkg } ||
        windows.any { it.active && it.type != "app" && it.type != "ime" }) {
        throw ConditionFailure("SCREEN_CHANGED", "The app or active window changed; observe again")
    }
    if (active.truncated) throw ConditionFailure("SCREEN_CHANGED", "The active window was only partially read")
    return active.id
}

/** Confirmation needs one identifiable draft, including whitespace and text beyond the observation preview. */
internal fun ScreenSnapshot.sendDraft(expected: ScreenElement? = null): ScreenElement {
    val window = checkedWindow(requireNotNull(foreground))
    val field = elements.singleOrNull { it.windowId == window && it.editable }
    val text = field?.node?.text
    if (field == null || field.secret || field.node.showingHint || text == null || text.length > MAX_INPUT_CHARS || text.isBlank() ||
        (expected != null && (field.key != expected.key || text != expected.node.text))) {
        throw ConditionFailure("SCREEN_CHANGED", "Cannot verify the exact message to send")
    }
    return field
}

/** A read-only transition gap. Inspect roots before privacy filtering and truncation are combined. */
internal fun ScreenRead.awaitingAppRoot(): Boolean {
    val visible = windows.filterNot { it.type == "system" && !it.active }
    if (visible.isEmpty()) return true
    val app = visible.singleOrNull() ?: return false
    return app.type == "app" && app.active && app.packageName == null && app.root == null && !app.truncated
}

/** A single unreadable overlay permits one more preflight read, never a click through it. */
internal fun ScreenRead.pendingOverlay(pkg: String): Boolean {
    val visible = windows.filterNot { it.type == "system" && !it.active }
    if (visible.size != 2) return false
    val app = visible.singleOrNull { it.type == "app" } ?: return false
    return app.active && app.packageName == pkg && app.root != null && !app.truncated &&
        visible.any { it.type == "overlay" && !it.active && it.packageName == null && it.root == null && !it.truncated }
}

internal class ScreenTarget(
    val id: String?,
    private val label: String?,
    val focused: Boolean,
    private val input: Boolean,
    private val tap: Boolean = false,
    private val baseline: ScreenElement? = null,
) {
    fun matchesLabel(text: CharSequence?, description: CharSequence?, showingHint: Boolean): Boolean =
        label == null || label == fullLabel(text, description, showingHint)

    fun resolve(screen: ScreenSnapshot, pkg: String): ScreenElement? {
        val window = screen.checkedWindow(pkg)
        if (baseline != null && window != baseline.windowId) {
            throw ConditionFailure("SCREEN_CHANGED", "The observed window changed")
        }
        var found: ScreenElement? = null
        for (node in screen.elements) {
            if (node.windowId != window || node.packageName != pkg || (id != null && node.resourceId != id) ||
                (label != null && node.label != label)) continue
            if (node.secret) throw ConditionFailure(DeviceErrorCode.HANDOFF_REQUIRED, "Password fields require the owner")
            if (label != null && node.fullLabel() != label) continue
            if (focused && !node.node.focused) continue
            if (input && (!node.editable || !node.node.enabled)) continue
            if (found != null) throw ConditionFailure("TARGET_AMBIGUOUS", "More than one control matches; observe again")
            found = node
        }
        if (baseline != null && (found == null || found.label.isBlank() || found.label == baseline.label)) return null
        return found?.takeIf { !tap || (it.clickable && it.node.enabled) }
    }

    /** Recheck a match if an event arrived during the read. Two consecutive reads agreeing on
     * the unique target suffice even if unrelated animation keeps changing the revision. */
    suspend fun await(
        changes: StateFlow<Long>,
        remainingMs: () -> Long,
        read: () -> ScreenSnapshot?,
        pkg: String,
        finalReadLagMs: Long? = null,
    ): Pair<ScreenSnapshot, ScreenElement> {
        var previous: ScreenElement? = null
        while (remainingMs() > 0) {
            currentCoroutineContext().ensureActive()
            val revision = changes.value
            val screen = read()
            if (screen == null) {
                if (finalReadLagMs == null) throw ConditionFailure("SCREEN_CHANGED", "Missing app window")
                previous = null
                withTimeoutOrNull(minOf(finalReadLagMs, remainingMs())) { changes.first { it != revision } }
                continue
            }
            val node = resolve(screen, pkg)
            val remaining = remainingMs()
            if (remaining <= 0) break
            if (node != null && (changes.value == revision ||
                    (previous?.key == node.key && previous.label == node.label))) return screen to node
            previous = node
            withTimeoutOrNull(remaining) { changes.first { it != revision } } ?: break
        }
        throw ConditionFailure("TARGET_TIMEOUT", "The target was not ready before the deadline")
    }
}

internal fun checkedScrollArea(origin: ScreenSnapshot, current: ScreenSnapshot, step: ScreenStep): ScreenElement {
    val pkg = origin.foreground ?: throw ConditionFailure("SCREEN_CHANGED", "Missing foreground app")
    fun area(screen: ScreenSnapshot): ScreenElement {
        val window = screen.checkedWindow(pkg)
        val node = step.ref?.let(screen.byRef::get)
        if (node == null || node.windowId != window || !node.scrollable || node.packageName != pkg ||
            node.secret || node.editable || !node.node.enabled || node.node.checkable) {
            throw ConditionFailure("SCREEN_CHANGED", "Expected an available scroll container")
        }
        if (screen.elements.count { it.windowId == window && it.scrollable && it.key == node.key } != 1 ||
            (node.resourceId != null && screen.elements.count { it.windowId == window && it.scrollable && it.resourceId == node.resourceId } != 1)) {
            throw ConditionFailure("SCREEN_CHANGED", "The scroll container is ambiguous")
        }
        return node
    }
    val seen = area(origin)
    val now = area(current)
    if (now.key != seen.key || now.windowId != seen.windowId || now.bounds != seen.bounds ||
        now.node.className != seen.node.className || now.node.resourceId != seen.node.resourceId ||
        now.node.text != seen.node.text || now.node.desc != seen.node.desc) {
        throw ConditionFailure("SCREEN_CHANGED", "The observed scroll container changed")
    }
    return now
}

// Compare both sides: a child may have gained or lost its only line break.
internal fun ScreenSnapshot.sameLineBreaks(previous: ScreenSnapshot, ref: String): Boolean {
    fun ScreenSnapshot.hasChangedChild(other: ScreenSnapshot) = elements.any {
        it.parentRef == ref && it.lineBreaks.isNotEmpty() && other.byRef[it.ref]?.let { child ->
            child.parentRef == ref && child.lineBreaks == it.lineBreaks && child.text == it.text
        } != true
    }
    return byRef[ref]?.lineBreaks == previous.byRef[ref]?.lineBreaks &&
        !hasChangedChild(previous) && !previous.hasChangedChild(this)
}

internal fun ScreenSnapshot.labeledButton(label: String): ScreenElement {
    val pkg = foreground ?: throw ConditionFailure("SCREEN_CHANGED", "No foreground app")
    val window = checkedWindow(pkg)
    // The display can echo the last key. Only non-editable, directly clickable controls are keys.
    val button = elements.singleOrNull {
        it.packageName == pkg && it.windowId == window && it.clickable && !it.editable &&
            !it.secret && !it.textTruncated && it.label == label && it.fullLabel() == label
    }
    if (button == null || !button.node.enabled) {
        throw ConditionFailure("SCREEN_CHANGED", "Expected one enabled button with the exact label; observe again")
    }
    if (RiskClassifier.ofTap(button, this) != null) {
        throw ConditionFailure(DeviceErrorCode.NOT_ALLOWED, "Use a separate observed ref for a sensitive action")
    }
    return button
}

internal fun checkEntry(origin: ScreenSnapshot, current: ScreenSnapshot, step: ScreenStep) {
    val pkg = requireNotNull(origin.foreground)
    val previous = origin.byRef[step.ref]
    val node = current.byRef[step.ref]
    if (step.observedLabel != null && current.labeledButton(step.observedLabel).ref != step.ref) {
        throw ConditionFailure("SCREEN_CHANGED", "The button moved to a different control")
    }
    if (node == null || previous == null || !node.clickable || !node.node.enabled || node.secret ||
        node.windowId != current.checkedWindow(pkg) || node.windowId != origin.checkedWindow(pkg) ||
        node.packageName != pkg || previous.label != node.label || previous.key != node.key ||
        previous.node.checkable != node.node.checkable || (node.node.checkable && previous.node.checked != node.node.checked) ||
        current.innerText(node) != origin.innerText(previous) || !current.sameLineBreaks(origin, node.ref)) {
        throw ConditionFailure("SCREEN_CHANGED", "The observed control changed; observe again")
    }
    // A preference row can own a separate switch, even when its own label never changes.
    fun changedChild(a: ScreenSnapshot, b: ScreenSnapshot) = a.elements.any { child ->
        child.parentRef == node.ref && child.node.checkable && b.byRef[child.ref]?.let {
            it.parentRef == node.ref && it.node.checkable && it.node.checked == child.node.checked && it.key == child.key
        } != true
    }
    if (changedChild(origin, current) || changedChild(current, origin)) {
        throw ConditionFailure("SCREEN_CHANGED", "The observed control changed; observe again")
    }
    step.gestureField?.let { field ->
        field.checkInput(current, node)
        if (field.bounds != node.bounds || current.at(node.centerX, node.centerY)?.ref != node.ref) {
            throw ConditionFailure("SCREEN_CHANGED", "The observed field moved before the gesture")
        }
    }
}

// The keyboard can move an editor. Its path and resource id can also be reused by a new view.
// Compare Android node identity as well as the original, unnormalized contents.
internal fun ScreenElement.checkInput(screen: ScreenSnapshot, current: ScreenElement) {
    val live = current.node
    if (!editable || secret || !current.editable || current.secret || !live.enabled ||
        current.windowId != windowId || current.packageName != packageName || current.ref != ref ||
        screen.windows.any { it.id != windowId && (it.active || (it.type != "system" && it.type != "ime")) } ||
        current.key != key || current.parentRef != parentRef || node.handle == null || node.handle != live.handle ||
        screen.elements.count { it.windowId == windowId && it.resourceId == resourceId } != 1 ||
        !sameInput(live.text, live.showingHint, live.hint, live.desc)) {
        throw ConditionFailure("SCREEN_CHANGED", "The original input field changed")
    }
}

internal fun ScreenElement.sameInput(text: String?, showingHint: Boolean, hint: String?, desc: String?): Boolean {
    if (node.hint != hint || node.desc != desc || textTruncated) return false
    fun empty(value: String?, placeholder: Boolean) =
        value.isNullOrEmpty() || (placeholder && !hint.isNullOrBlank() && value == hint)
    if (empty(node.text, node.showingHint)) return empty(text, showingHint)
    return !node.showingHint && !showingHint && !node.text.isNullOrBlank() && node.text == text
}

/** Owned by exactly one tap and its terminal wait_change. No label-based retargeting. */
internal class WatchedReading(
    private val name: ScreenElement,
    private val initial: ScreenElement,
    private val button: ScreenElement,
) {
    private val identity = ScreenGuard(name)

    private fun changed(): Nothing = throw ConditionFailure("SCREEN_CHANGED", "The observed item changed")

    fun check(screen: ScreenSnapshot, beforeTap: Boolean): Pair<ScreenElement, ScreenElement> {
        val window = screen.checkedWindow(name.packageName ?: changed())
        if (screen.windows.any { it.id != window && (it.type != "system" || it.active) } ||
            screen.elements.any { it.secret }) changed()
        fun field(seen: ScreenElement): ScreenElement {
            val current = screen.byRef[seen.ref] ?: changed()
            if (current.windowId != window || current.packageName != name.packageName || current.key != seen.key ||
                current.parentRef != seen.parentRef || current.editable || current.textTruncated || !current.node.enabled ||
                current.label.isBlank() || current.fullLabel() != current.label || current.resourceId == null ||
                screen.elements.count { it.windowId == window && it.resourceId == current.resourceId } != 1) changed()
            return current
        }
        val owner = field(name)
        identity.check(screen)
        val value = field(initial)
        val parent = owner.parentRef?.let { screen.byRef[it] } ?: changed()
        if (owner.ref == value.ref || parent.ref != value.parentRef || !parent.clickable || !parent.node.enabled ||
            screen.elements.count { it.windowId == window && it.label == owner.label } != 1) changed()
        if (beforeTap) {
            val tap = field(button)
            if (!tap.clickable || tap.ref == owner.ref || tap.ref == value.ref || tap.label != button.label ||
                (tap.parentRef != null && tap.parentRef != parent.ref) || value.label != initial.label) changed()
        }
        return owner to value
    }

    fun verify(first: ScreenSnapshot, last: ScreenSnapshot) {
        val value = check(first, false).second.label
        if (value == initial.label || check(last, false).second.label != value) changed()
    }
}
