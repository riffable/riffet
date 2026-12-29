package riffet.shared

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.uuid.Uuid

private val WHITESPACE_PATTERN = Regex("\\s+")

/** Normalize as in an observation, but keep the full text so an exact match cannot accept a truncated prefix. */
fun CharSequence.normalizedScreenText(): String? =
    toString().replace(WHITESPACE_PATTERN, " ").trim().takeIf { it.isNotEmpty() }

// Keep the positions in the existing normalized string, never a second copy of the raw label.
private fun explicitBreaks(raw: String?): List<Int> {
    if (raw == null || ('\n' !in raw && '\r' !in raw)) return emptyList()
    val lines = WHITESPACE_PATTERN.replace(raw) { match ->
        if ('\n' in match.value || '\r' in match.value) "\n" else " "
    }.trim()
    return lines.indices.filter { lines[it] == '\n' }
}

/*
 * The screen as the agent sees it (docs/DEVICES.md §3「协议（R3，T1）」): windows of nodes with
 * stable `@eN` refs, bounds on a 0–999 grid, and a diff against the last observation sent. Pure, so
 * the platform only reads its accessibility tree into [ScreenNode]s. The format follows Mika's
 * `UiTreeJson` (Apache-2.0), flattened to the nodes worth naming.
 */

/** One accessibility node as the platform read it, bounds in pixels. [handle] is the platform's own object to act on. */
data class ScreenNode(
    val className: String? = null,
    val text: String? = null,
    val desc: String? = null,
    val hint: String? = null,
    val resourceId: String? = null,
    val left: Int = 0,
    val top: Int = 0,
    val right: Int = 0,
    val bottom: Int = 0,
    val clickable: Boolean = false,
    val longClickable: Boolean = false,
    val editable: Boolean = false,
    val scrollable: Boolean = false,
    val checkable: Boolean = false,
    val checked: Boolean = false,
    val selected: Boolean = false,
    val focused: Boolean = false,
    val enabled: Boolean = true,
    val password: Boolean = false,
    /** An empty field showing its hint as text. */
    val showingHint: Boolean = false,
    /** Platform action names available on this node (e.g. macOS AXPress / AXShowMenu). */
    val actions: List<String> = emptyList(),
    val children: List<ScreenNode> = emptyList(),
    val handle: Any? = null,
    val rowCount: Int? = null,
    val rowIndex: Int? = null,
    /** Platform input semantics marking navigation-only submit fields (e.g. Android URI/URL bars). */
    val submitNav: Boolean = false,
)

data class ScreenWindow(
    val id: Int,
    /** `app`, `ime`, `system`, `overlay` or `other`. */
    val type: String,
    val packageName: String?,
    val title: String? = null,
    val active: Boolean = false,
    val root: ScreenNode?,
    val truncated: Boolean = false,
)

/** One read of the main display; [windows] top first. */
data class ScreenRead(val windows: List<ScreenWindow>, val width: Int, val height: Int)

/** A node worth naming, as the agent sees it. [key] identifies it across reads; [label] is what it says. */
data class ScreenElement(
    val ref: String,
    val key: String,
    val windowId: Int,
    val packageName: String?,
    val role: String,
    val text: String?,
    val desc: String?,
    val hint: String?,
    val resourceId: String?,
    /** 0–999 grid: left, top, right, bottom. */
    val bounds: List<Int>,
    val centerX: Int,
    val centerY: Int,
    val parentRef: String?,
    val node: ScreenNode,
    val textTruncated: Boolean = false,
    private val includeLineBreaks: Boolean = false,
) {
    val clickable get() = node.clickable
    val editable get() = node.editable
    val scrollable get() = node.scrollable
    val secret get() = node.password

    /** What it says: its text, else its description. */
    val label: String get() = (text ?: desc ?: "").trim()

    val lineBreaks = if (!includeLineBreaks || text == null || textTruncated || editable || secret || node.showingHint) emptyList()
        else explicitBreaks(node.text)

    fun json(): JsonObject = buildJsonObject {
        if (lineBreaks.isNotEmpty()) put("lineBreaks", JsonArray(lineBreaks.map(::JsonPrimitive)))
        put("ref", ref)
        put("role", role)
        text?.let { put("text", it) }
        desc?.let { put("desc", it) }
        hint?.let { put("hint", it) }
        // An explicit false distinguishes a full editor value from a legacy, unknown preview.
        if (textTruncated || (editable && !secret && text != null)) put("textTruncated", textTruncated)
        resourceId?.let { put("resourceId", it) }
        put("bounds", JsonArray(bounds.map(::JsonPrimitive)))
        parentRef?.let { put("in", it) }
        if (node.clickable) put("clickable", true)
        if (node.longClickable) put("longClickable", true)
        if (node.editable) put("editable", true)
        if (node.scrollable) put("scrollable", true)
        if (!secret) {
            node.rowCount?.let { put("rowCount", it) }
            node.rowIndex?.let { put("rowIndex", it) }
        }
        if (node.checkable) put("checked", node.checked)
        if (node.selected) put("selected", true)
        if (node.focused) put("focused", true)
        if (!node.enabled) put("disabled", true)
        if (node.password) put("secret", true)
        if (node.actions.isNotEmpty()) put("actions", JsonArray(node.actions.map(::JsonPrimitive)))
    }
}

data class WindowView(val id: Int, val type: String, val packageName: String?, val title: String?, val active: Boolean, val truncated: Boolean = false)

/** A read with refs assigned. [foreground] is the package of the top app window. */
class ScreenSnapshot(
    val windows: List<WindowView>,
    val elements: List<ScreenElement>,
    val foreground: String?,
    val keyboard: Boolean,
    val width: Int,
    val height: Int,
) {
    val byRef: Map<String, ScreenElement> = elements.associateBy { it.ref }

    /** The top app window: a new one (another activity, a dialog) is a change of place. */
    val topAppWindow: Int? get() = windows.firstOrNull { it.type == "app" }?.id

    val hash: Long by lazy {
        var h = FNV_OFFSET
        // A window can change without a node diff, e.g. a partial read becomes complete.
        for (w in windows) h = fnv(h, "${w.id}|${w.type}|${w.packageName}|${w.active}|${w.truncated}|${w.title}")
        for (e in elements) h = fnv(h, e.json().toString())
        h
    }

    /** The deepest element under a grid point: clickable first, then any. */
    fun at(x: Int, y: Int): ScreenElement? {
        val hits = elements.filter { x in it.bounds[0]..it.bounds[2] && y in it.bounds[1]..it.bounds[3] }
        val window = hits.firstOrNull()?.windowId
        val top = hits.filter { it.windowId == window }
        return top.lastOrNull { it.clickable } ?: top.lastOrNull()
    }

    /** Text of the elements inside [element] (those naming it as their clickable ancestor). */
    fun innerText(element: ScreenElement): String =
        elements.filter { it.parentRef == element.ref }.mapNotNull { it.label.takeIf(String::isNotEmpty) }.joinToString(" ")

    // Node diffs cannot carry a change of window metadata, including read completeness.
    fun sameWindows(other: ScreenSnapshot): Boolean = windows == other.windows
}

/** What one action did, read off the trees before and after it. */
object ScreenEffect {
    const val DONE = "done"
    const val SMALL_CHANGE = "small_change"
    const val NO_EFFECT = "no_effect"
    const val PLACE_CHANGED = "place_changed"

    /** At most this many nodes changed is a small change. */
    const val SMALL = 3

    fun of(before: ScreenSnapshot, after: ScreenSnapshot): String {
        if (before.foreground != after.foreground || before.topAppWindow != after.topAppWindow) return PLACE_CHANGED
        if (before.hash == after.hash) return NO_EFFECT
        val old = before.elements.associate { it.key to it.json().toString() }
        val now = after.elements.associate { it.key to it.json().toString() }
        val changed = (old.keys + now.keys).count { old[it] != now[it] }
        return if (changed <= SMALL) SMALL_CHANGE else DONE
    }
}

/**
 * One conversation's view of the screen: refs that stay with a node across reads, and the last
 * observation it was sent, which a later `since` diffs against. Not thread-safe; the executor
 * serialises calls.
 */
class ScreenRefs(private val includeLineBreaks: Boolean = false) {
    private val refs = LinkedHashMap<String, String>()
    private var next = 1

    /** The last snapshot sent to the agent, and its id. */
    var sent: ScreenSnapshot? = null
        private set
    var sentId: String? = null
        private set

    /** Turns a read into a snapshot, reusing the ref of every node seen before. */
    fun snapshot(read: ScreenRead): ScreenSnapshot {
        val elements = mutableListOf<ScreenElement>()
        val views = read.windows.map { window ->
            val complete = window.root?.let { walk(window, it, "w${window.id}", null, read, elements, 0) } == true
            WindowView(window.id, window.type, window.packageName, window.title, window.active, window.truncated || !complete)
        }
        if (refs.size > MAX_REFS) {
            val live = elements.mapTo(HashSet()) { it.key }
            refs.keys.retainAll(live)
        }
        val foreground = read.windows.firstOrNull { it.type == "app" && it.active }?.packageName
            ?: read.windows.firstOrNull { it.type == "app" }?.packageName
        return ScreenSnapshot(views, elements, foreground, read.windows.any { it.type == "ime" }, read.width, read.height)
    }

    /** An incomplete window can still be observed, but cannot establish that a target is unique. */
    private fun walk(window: ScreenWindow, node: ScreenNode, path: String, clickableParent: String?, read: ScreenRead, out: MutableList<ScreenElement>, depth: Int): Boolean {
        if (out.size >= MAX_ELEMENTS || depth > MAX_DEPTH) return false
        val visibleText = node.text?.takeUnless { node.password }
        val text = visibleText?.takeUnless { node.showingHint }?.normalizedScreenText()
        val desc = node.desc?.normalizedScreenText()
        val hint = (node.hint ?: visibleText?.takeIf { node.showingHint })
            ?.takeIf { node.editable || text == null }?.normalizedScreenText()
        val kept = text != null || desc != null || node.clickable || node.longClickable || node.editable || node.scrollable || node.checkable ||
            (hint != null && node.editable) || node.actions.isNotEmpty() || node.rowCount != null || node.rowIndex != null
        var parent = clickableParent
        if (kept) {
            val key = "$path|${node.className}|${node.resourceId}"
            val ref = refs.getOrPut(key) { "@e${next++}" }
            val bounds = listOf(
                grid(node.left, read.width), grid(node.top, read.height),
                grid(node.right, read.width), grid(node.bottom, read.height),
            )
            out += ScreenElement(
                ref = ref, key = key, windowId = window.id, packageName = window.packageName,
                role = role(node.className), text = text?.take(TEXT_LIMIT), desc = desc?.take(TEXT_LIMIT), hint = hint?.take(TEXT_LIMIT),
                includeLineBreaks = includeLineBreaks,
                textTruncated = (text?.length ?: 0) > TEXT_LIMIT || (desc?.length ?: 0) > TEXT_LIMIT || (hint?.length ?: 0) > TEXT_LIMIT,
                resourceId = node.resourceId?.substringAfter(":id/")?.takeIf { it.isNotBlank() },
                bounds = bounds, centerX = (bounds[0] + bounds[2]) / 2, centerY = (bounds[1] + bounds[3]) / 2,
                parentRef = clickableParent, node = node,
            )
            if (node.clickable) parent = ref
        }
        var complete = true
        node.children.forEachIndexed { index, child ->
            if (out.size >= MAX_ELEMENTS) return false
            if (!walk(window, child, "$path/$index", parent, read, out, depth + 1)) complete = false
        }
        return complete
    }

    /** The observation for the agent: a diff when [since] is the last one sent and the windows held, else everything. Recorded as sent. */
    fun observe(snapshot: ScreenSnapshot, since: String?, extra: JsonObjectBuilder.() -> Unit = {}): JsonObject {
        val base = sent?.takeIf { since != null && since == sentId && it.sameWindows(snapshot) }
        val id = Uuid.random().toString()
        val previousId = sentId
        sent = snapshot
        sentId = id
        return buildJsonObject {
            put("untrusted", true)
            put("snapshotId", id)
            snapshot.foreground?.let { put("package", it) }
            extra()
            if (snapshot.keyboard) put("keyboard", true)
            if (base != null) {
                put("base", previousId!!)
                put("diff", diff(base, snapshot))
            } else {
                put("windows", windows(snapshot))
            }
        }
    }

    /** Forgets what was sent, e.g. when the screen is withheld (a blocked app). */
    fun withheld() {
        sent = null
        sentId = null
    }

    private companion object {
        const val MAX_REFS = 5000
        const val MAX_ELEMENTS = 1500
        const val MAX_DEPTH = 80
        const val TEXT_LIMIT = 300
    }
}

/** Pixels to the 0–999 grid and back; the inverse of each other up to rounding. */
fun grid(pixel: Int, size: Int): Int = if (size <= 1) 0 else min(999, max(0, (pixel * 999.0 / (size - 1)).roundToInt()))

fun pixel(grid: Int, size: Int): Int = if (size <= 1) 0 else min(size - 1, max(0, (grid * (size - 1) / 999.0).roundToInt()))

/** `android.widget.Button` → `button`. */
internal fun role(className: String?): String = className?.substringAfterLast('.')?.lowercase()?.takeIf { it.isNotEmpty() } ?: "view"

internal fun windows(snapshot: ScreenSnapshot): JsonArray = buildJsonArray {
    for (w in snapshot.windows) {
        val nodes = snapshot.elements.filter { it.windowId == w.id }
        // A window can obscure the app before its tree is readable. Keep its presence, not its title.
        val emptyLayer = nodes.isEmpty() && w.type != "app"
        if (emptyLayer && w.type == "system" && !w.active) continue
        add(buildJsonObject {
            put("id", w.id)
            put("type", w.type)
            put("truncated", w.truncated)
            if (!emptyLayer) {
                w.packageName?.let { put("package", it) }
                w.title?.takeIf { it.isNotBlank() }?.let { put("title", it) }
            }
            if (w.active) put("active", true)
            put("nodes", JsonArray(nodes.map { it.json() }))
        })
    }
}

internal fun diff(before: ScreenSnapshot, after: ScreenSnapshot): JsonObject {
    val old = before.elements.associate { it.ref to it.json() }
    val added = buildJsonArray { after.elements.filter { it.ref !in old }.forEach { add(it.json()) } }
    val changed = buildJsonArray { after.elements.filter { it.ref in old && old[it.ref] != it.json() }.forEach { add(it.json()) } }
    val removed = buildJsonArray { before.elements.filter { it.ref !in after.byRef }.forEach { add(JsonPrimitive(it.ref)) } }
    return buildJsonObject {
        put("added", added)
        put("changed", changed)
        put("removed", removed)
    }
}

private const val FNV_OFFSET = -0x340d631b7bdddcdbL
private const val FNV_PRIME = 0x100000001b3L

private fun fnv(seed: Long, value: String): Long {
    var h = seed
    for (c in value) {
        h = h xor c.code.toLong()
        h *= FNV_PRIME
    }
    // A separator, so "ab"+"c" and "a"+"bc" differ.
    return (h xor 0x1fL) * FNV_PRIME
}

/** A stable 64-bit FNV-1a hash as hex; for content matching, not for secrecy. */
fun contentHash(text: String): String = fnv(FNV_OFFSET, text.trim()).toULong().toString(16)
