package riffet.mac

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull
import riffet.contracts.DeviceCapability
import riffet.shared.RiskCategory
import riffet.shared.ScreenNode
import riffet.shared.ScreenRead
import riffet.shared.ScreenWindow

/*
 * Pure types, bounded ceilings, AX tree pruning, and parameter/capability validation for Mac T1
 * device control (docs/guide/mac-scope.md §3.1, §5 #2; docs/DEVICES.md §3「协议（R3，T1）」).
 */

/** One accessibility element read from macOS (`MacAccessibility.swift`), bounds in display-relative points. */
class MacAxNode(
    val role: String,
    val title: String?,
    val desc: String?,
    val hint: String?,
    val identifier: String?,
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int,
    val clickable: Boolean,
    val longClickable: Boolean,
    val editable: Boolean,
    val scrollable: Boolean,
    val checkable: Boolean,
    val checked: Boolean,
    val selected: Boolean,
    val focused: Boolean,
    val enabled: Boolean,
    val secret: Boolean,
    val actions: List<String>,
    val children: List<MacAxNode>,
    val elementId: String? = null,
)

/** One macOS window returned by `MacAccessibility.swift`. */
class MacAxWindow(
    val id: Int,
    val type: String,
    val bundleId: String?,
    val appName: String?,
    val title: String?,
    val active: Boolean,
    val root: MacAxNode?,
)

/** One accessibility read of the target Mac display; coordinates are relative to ([originX], [originY]). */
class MacScreenRead(
    val windows: List<MacAxWindow>,
    val originX: Int,
    val originY: Int,
    val width: Int,
    val height: Int,
)

/** One installed GUI application bundle discovered by `MacDeviceService`. */
class MacInstalledApp(val bundleId: String, val name: String)

/** Outcome of launching an installed GUI application via `NSWorkspace`. */
class MacAppLaunchResult(
    val bundleId: String,
    val name: String,
    val foreground: Boolean,
    val frontBundleId: String?,
    val frontAppName: String?,
)

/** Validated keyboard shortcut ready for `CGEvent` dispatch. */
data class MacShortcut(val key: String, val modifiers: List<String>)

/** Bounded ceilings for macOS accessibility traversal and step execution (prevents OOM/stalls on large trees). */
object MacScreenBudget {
    const val MAX_NODES = 1500
    const val MAX_DEPTH = 40
    const val MAX_DEPTH_HARD = 80
    const val MAX_ACTIONS_PER_NODE = 16
    const val MAX_STEPS = 20
    const val MAX_TEXT_LENGTH = 5000
    const val MAX_APPS = 300
    const val MAX_SESSIONS = 8
    const val SETTLE_MILLIS = 150L
    const val POLL_MILLIS = 100L
    const val QUIET_MILLIS = 500L
    const val WAIT_STABLE_DEFAULT_MS = 3000
    const val WAIT_STABLE_MAX_MS = 10_000
    const val TYPED_MEMORY_MILLIS = 10 * 60_000L

    const val ACCESSIBILITY_MISSING_MESSAGE =
        "Accessibility permission is not granted for Riffet on this Mac. Open System Settings > Privacy & Security > Accessibility to allow it."
}

/** Deterministic tree pruning & normalization from [MacScreenRead] to shared [ScreenRead]. */
object MacScreenTree {
    fun toScreenRead(
        read: MacScreenRead,
        maxNodes: Int = MacScreenBudget.MAX_NODES,
        maxDepth: Int = MacScreenBudget.MAX_DEPTH,
    ): ScreenRead {
        val nodeCap = maxNodes.coerceIn(1, MacScreenBudget.MAX_NODES)
        val depthCap = maxDepth.coerceIn(1, MacScreenBudget.MAX_DEPTH_HARD)
        val remaining = intArrayOf(nodeCap)
        val windows = read.windows.map { window ->
            ScreenWindow(
                id = window.id,
                type = window.type,
                packageName = window.bundleId,
                title = window.title,
                active = window.active,
                root = window.root?.let { pruneNode(it, remaining, depthCap, depth = 0) },
            )
        }
        return ScreenRead(windows = windows, width = read.width.coerceAtLeast(1), height = read.height.coerceAtLeast(1))
    }

    fun prune(
        root: MacAxNode,
        maxNodes: Int = MacScreenBudget.MAX_NODES,
        maxDepth: Int = MacScreenBudget.MAX_DEPTH,
    ): ScreenNode {
        val remaining = intArrayOf(maxNodes.coerceIn(1, MacScreenBudget.MAX_NODES))
        return pruneNode(root, remaining, maxDepth.coerceIn(1, MacScreenBudget.MAX_DEPTH_HARD), depth = 0)
            ?: toScreenNode(root, emptyList())
    }

    private fun pruneNode(node: MacAxNode, remaining: IntArray, maxDepth: Int, depth: Int): ScreenNode? {
        if (remaining[0] <= 0) return null
        remaining[0] -= 1
        val children = if (depth < maxDepth && remaining[0] > 0) {
            buildList {
                for (child in node.children) {
                    if (remaining[0] <= 0) break
                    pruneNode(child, remaining, maxDepth, depth + 1)?.let(::add)
                }
            }
        } else {
            emptyList()
        }
        return toScreenNode(node, children)
    }

    private fun toScreenNode(node: MacAxNode, children: List<ScreenNode>): ScreenNode {
        val normalizedRole = node.role.trim().removePrefix("AX").lowercase().ifEmpty { "view" }
        val safeActions = node.actions.asSequence()
            .map(String::trim)
            .filter(String::isNotEmpty)
            .distinct()
            .take(MacScreenBudget.MAX_ACTIONS_PER_NODE)
            .toList()
        return ScreenNode(
            className = "ax.$normalizedRole",
            text = if (node.secret) null else node.title,
            desc = node.desc,
            hint = node.hint,
            resourceId = node.identifier,
            left = node.left,
            top = node.top,
            right = node.right,
            bottom = node.bottom,
            clickable = node.clickable,
            longClickable = node.longClickable,
            editable = node.editable,
            scrollable = node.scrollable,
            checkable = node.checkable,
            checked = node.checked,
            selected = node.selected,
            focused = node.focused,
            enabled = node.enabled,
            password = node.secret,
            actions = safeActions,
            children = children,
            handle = node.elementId,
        )
    }
}

/** Pure validation & capability filtering rules for Mac T1 (tested directly in `MacDeviceTest`). */
object MacT1Validation {
    private val BUNDLE_ID_PATTERN = Regex("^[A-Za-z][A-Za-z0-9_-]*(\\.[A-Za-z0-9_-]+)+$")
    private val REF_PATTERN = Regex("^@e\\d{1,6}$")
    private val MODIFIER_ALIASES = mapOf(
        "cmd" to "command",
        "command" to "command",
        "meta" to "command",
        "shift" to "shift",
        "opt" to "option",
        "option" to "option",
        "alt" to "option",
        "ctrl" to "control",
        "control" to "control",
    )
    private val ALLOWED_KEYS = setOf(
        "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m",
        "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z",
        "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
        "return", "enter", "tab", "space", "escape", "esc", "delete", "backspace", "forwarddelete",
        "left", "right", "up", "down", "home", "end", "pageup", "pagedown",
        "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
        "[", "]", "-", "=", "/", ",", ".", ";", "'", "\\", "`",
    )
    private val KEY_ALIASES = mapOf("enter" to "return", "esc" to "escape", "backspace" to "delete")

    /**
     * System-level lockout or launcher shortcuts that could lock the owner out, force-quit apps,
     * or open Spotlight to run arbitrary executables.
     */
    private val BLOCKED_SHORTCUTS = setOf(
        MacShortcut("escape", listOf("command", "option")), // Force Quit
        MacShortcut("q", listOf("command", "control")), // Lock Screen
        MacShortcut("q", listOf("command", "shift")), // Log Out
        MacShortcut("q", listOf("command", "option", "shift")), // Immediate Log Out
        MacShortcut("space", listOf("command")), // Spotlight
    )

    val T0 = setOf(
        DeviceCapability.NOTIFY,
        DeviceCapability.CLIPBOARD_READ,
        DeviceCapability.CLIPBOARD_WRITE,
        DeviceCapability.OPEN_URL,
        DeviceCapability.WINDOW_CAPTURE,
    )

    val T1 = setOf(
        DeviceCapability.SCREEN_OBSERVE,
        DeviceCapability.SCREEN_ACT,
        DeviceCapability.APP_LAUNCH,
    )

    /**
     * Computes the exact capabilities reported to the server:
     * - T0 requires `control == true`.
     * - T1 requires BOTH `control == true` AND `accessibilityGranted == true`.
     * - `riffet.appearance` is independent (controlled by foreground appearance switch).
     */
    fun filterCapabilities(
        reported: List<String>,
        control: Boolean,
        accessibilityGranted: Boolean,
        appearanceUsable: Boolean,
    ): List<String> {
        val result = mutableListOf<String>()
        if (control) {
            for (cap in reported) {
                if (cap in T0 && cap !in result) result += cap
                if (accessibilityGranted && cap in T1 && cap !in result) result += cap
            }
        }
        if (appearanceUsable) result += DeviceCapability.RIFFET_APPEARANCE
        return result
    }

    /** Validates a macOS bundle identifier (`com.apple.Safari`); rejects paths, whitespace or shell metacharacters. */
    fun validateBundleId(raw: String?): String? {
        val value = raw?.trim()?.takeIf { it.isNotEmpty() && it.length <= 255 } ?: return null
        if (!BUNDLE_ID_PATTERN.matches(value)) return null
        return value
    }

    /** Validates an installed GUI application display name; rejects any path separator, traversal or CLI flags. */
    fun validateAppName(raw: String?): String? {
        val value = raw?.trim()?.takeIf { it.isNotEmpty() && it.length <= 200 } ?: return null
        if (value.startsWith(".") || value.startsWith("-")) return null
        if (value.any { it == '/' || it == '\\' || it == ':' || it == '\u0000' || it == '\n' || it == '\r' }) return null
        if (".." in value) return null
        return value
    }

    fun validateRef(raw: String?): String? = raw?.takeIf { REF_PATTERN.matches(it) }

    fun validateWindowId(raw: JsonElement?): Long? {
        val primitive = raw as? JsonPrimitive ?: return null
        if (primitive.isString) return null
        return primitive.longOrNull?.takeIf { it in 1L..UInt.MAX_VALUE.toLong() }
    }

    /** Validates and canonicalizes a keyboard shortcut; returns null for unknown keys, unknown modifiers, or blocked combos. */
    fun validateShortcut(key: String?, modifiers: List<String>): MacShortcut? {
        val rawKey = key?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
        if (rawKey !in ALLOWED_KEYS) return null
        val canonicalKey = KEY_ALIASES[rawKey] ?: rawKey
        val canonicalMods = mutableListOf<String>()
        for (mod in modifiers) {
            val mapped = MODIFIER_ALIASES[mod.trim().lowercase()] ?: return null
            if (mapped !in canonicalMods) canonicalMods += mapped
        }
        canonicalMods.sort()
        val shortcut = MacShortcut(canonicalKey, canonicalMods)
        if (shortcut in BLOCKED_SHORTCUTS) return null
        return shortcut
    }

    /** Parses a combo string like `"cmd+shift+p"` into a validated [MacShortcut]. */
    fun parseShortcutCombo(combo: String?): MacShortcut? {
        val parts = combo?.split('+')?.map(String::trim)?.filter(String::isNotEmpty) ?: return null
        if (parts.isEmpty()) return null
        return validateShortcut(parts.last(), parts.dropLast(1))
    }

    /** Classifies sensitive shortcuts that require owner confirmation. */
    fun classifyShortcutRisk(shortcut: MacShortcut): RiskCategory? = when {
        shortcut.key == "delete" && "command" in shortcut.modifiers -> RiskCategory.DELETE
        shortcut.key == "forwarddelete" && "command" in shortcut.modifiers -> RiskCategory.DELETE
        shortcut.key == "return" && "command" in shortcut.modifiers -> RiskCategory.SEND
        shortcut.key == "q" && shortcut.modifiers == listOf("command") -> RiskCategory.DELETE
        else -> null
    }
}
