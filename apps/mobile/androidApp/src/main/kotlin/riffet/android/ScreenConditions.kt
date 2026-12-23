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
import riffet.shared.ScreenElement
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
    val gestureFieldId: String? = null,
    val guard: ScreenGuard? = null,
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
            (input && it == "text") || ((tap || input) && it == "guard") })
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
        ScreenStep(action, text = text, timeoutMs = timeout, conditional = true, guard = guard,
            target = ScreenTarget(id, label, input || "focused" in target, input, tap, baseline))
    }
    if ("method" !in (raw.first() as JsonObject)) return steps
    require(steps[1].action == "type_when")
    return listOf(steps.first().copy(gestureFieldId = requireNotNull(steps[1].target?.id), guard = steps[1].guard)) + steps.drop(1)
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
        if (current == null || current.secret || current.key != seen.key || current.guardLabel() != seen.label) changed()
        return current
    }

    fun changed(): Nothing = throw ConditionFailure("GUARD_CHANGED", "The decision context changed; reconsider the action using a fresh observation")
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
        read: () -> ScreenSnapshot,
        pkg: String,
    ): Pair<ScreenSnapshot, ScreenElement> {
        var previous: ScreenElement? = null
        while (remainingMs() > 0) {
            currentCoroutineContext().ensureActive()
            val revision = changes.value
            val screen = read()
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
        val node = screen.elements.singleOrNull { it.windowId == window && it.scrollable }
        if (node == null || node.ref != step.ref || node.packageName != pkg || node.secret || node.editable ||
            !node.node.enabled || node.node.checkable) {
            throw ConditionFailure("SCREEN_CHANGED", "Expected one available scroll container")
        }
        return node
    }
    val seen = area(origin)
    val now = area(current)
    if (now.key != seen.key || now.windowId != seen.windowId || now.bounds != seen.bounds ||
        now.node.text != seen.node.text || now.node.desc != seen.node.desc) {
        throw ConditionFailure("SCREEN_CHANGED", "The observed scroll container changed")
    }
    return now
}

internal fun checkEntry(origin: ScreenSnapshot, current: ScreenSnapshot, step: ScreenStep) {
    val pkg = requireNotNull(origin.foreground)
    val previous = origin.byRef[step.ref]
    val node = current.byRef[step.ref]
    if (node == null || previous == null || !node.clickable || !node.node.enabled || node.secret ||
        node.windowId != current.checkedWindow(pkg) || node.windowId != origin.checkedWindow(pkg) ||
        node.packageName != pkg || previous.label != node.label || previous.key != node.key ||
        current.innerText(node) != origin.innerText(previous)) {
        throw ConditionFailure("SCREEN_CHANGED", "The observed control changed; observe again")
    }
    if (step.gestureFieldId != null && (!previous.editable || !node.editable || previous.secret ||
            node.resourceId != step.gestureFieldId || previous.bounds != node.bounds ||
            current.at(node.centerX, node.centerY)?.ref != node.ref ||
            current.elements.count { it.windowId == node.windowId && it.resourceId == node.resourceId } != 1)) {
        throw ConditionFailure("SCREEN_CHANGED", "The observed field is no longer a unique gesture target")
    }
}
