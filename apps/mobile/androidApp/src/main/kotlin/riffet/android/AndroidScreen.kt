package riffet.android

import android.graphics.Rect
import android.os.Build
import android.text.InputType
import android.util.DisplayMetrics
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import riffet.shared.ScreenNode
import riffet.shared.ScreenRead
import riffet.shared.ScreenWindow

/** Reads the main display's windows (`getWindows` lists only those) into [ScreenRead]; each node keeps its [AccessibilityNodeInfo] as the handle. */
internal object AndroidScreen {
    private const val MAX_NODES = 4000
    private const val MAX_DEPTH = 80

    fun read(service: RiffetAccessibilityService): ScreenRead {
        val (width, height) = size(service)
        val own = service.packageName
        val windows = runCatching { service.windows }.getOrNull().orEmpty()
            .sortedByDescending { it.layer }
            .mapNotNull { window ->
                val root = runCatching { window.root }.getOrNull()
                val packageName = root?.packageName?.toString()
                // Our own accessibility overlays are not part of what the owner sees as the screen.
                if (window.type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY && packageName == own) return@mapNotNull null
                val budget = WindowBudget()
                val tree = root?.let { node(it, budget, 0) }
                ScreenWindow(
                    id = window.id,
                    type = type(window.type),
                    packageName = packageName,
                    title = window.title?.toString(),
                    active = window.isActive,
                    root = tree,
                    truncated = budget.truncated,
                )
            }
        // No window list (the flag was refused): the active window alone.
        if (windows.isEmpty()) {
            val root = service.rootInActiveWindow ?: return ScreenRead(emptyList(), width, height)
            val budget = WindowBudget()
            val tree = node(root, budget, 0)
            return ScreenRead(listOf(ScreenWindow(root.windowId, "app", root.packageName?.toString(), null, true, tree, budget.truncated)), width, height)
        }
        return ScreenRead(windows, width, height)
    }

    private fun type(type: Int) = when (type) {
        AccessibilityWindowInfo.TYPE_APPLICATION -> "app"
        AccessibilityWindowInfo.TYPE_INPUT_METHOD -> "ime"
        AccessibilityWindowInfo.TYPE_SYSTEM -> "system"
        AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY -> "overlay"
        else -> "other"
    }

    private class WindowBudget {
        var remaining = MAX_NODES
        var truncated = false
    }

    @Suppress("DEPRECATION") // isChecked: the tri-state replacement is API 36 only.
    private fun node(info: AccessibilityNodeInfo, budget: WindowBudget, depth: Int): ScreenNode {
        budget.remaining--
        val rect = Rect().also(info::getBoundsInScreen)
        val children = buildList {
            for (index in 0 until info.childCount) {
                if (depth >= MAX_DEPTH || budget.remaining <= 0) {
                    budget.truncated = true
                    break
                }
                val child = runCatching { info.getChild(index) }.getOrNull()
                if (child == null) {
                    budget.truncated = true
                    continue
                }
                if (!child.isVisibleToUser) continue
                add(node(child, budget, depth + 1))
            }
        }
        return ScreenNode(
            className = info.className?.toString(),
            text = info.text?.toString(),
            desc = info.contentDescription?.toString(),
            hint = info.hintText?.toString(),
            resourceId = info.viewIdResourceName,
            left = rect.left, top = rect.top, right = rect.right, bottom = rect.bottom,
            clickable = info.isClickable,
            longClickable = info.isLongClickable,
            editable = info.isEditable,
            scrollable = info.isScrollable,
            actions = if (info.isScrollable && !info.isPassword) {
                info.actionList.mapNotNull { action ->
                    when (action.id) {
                        AccessibilityNodeInfo.ACTION_SCROLL_FORWARD -> "ACTION_SCROLL_FORWARD"
                        AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD -> "ACTION_SCROLL_BACKWARD"
                        AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_DOWN.id -> "ACTION_SCROLL_DOWN"
                        AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_UP.id -> "ACTION_SCROLL_UP"
                        else -> null
                    }
                }.distinct()
            } else emptyList(),
            checkable = info.isCheckable,
            checked = info.isChecked,
            selected = info.isSelected,
            focused = info.isFocused,
            enabled = info.isEnabled,
            password = info.isPassword,
            showingHint = info.isShowingHintText,
            children = children,
            handle = info,
            rowCount = if (info.isPassword) null else
                info.collectionInfo?.takeIf { it.columnCount == 1 && it.rowCount >= 0 }?.rowCount,
            rowIndex = if (info.isPassword) null else
                info.collectionItemInfo?.takeIf { it.columnIndex == 0 && it.columnSpan == 1 && it.rowSpan == 1 && it.rowIndex >= 0 }?.rowIndex,
            submitNav = info.isEditable && !info.isPassword && isUriInput(info.inputType),
        )
    }

    internal fun isUriInput(inputType: Int): Boolean =
        (inputType and InputType.TYPE_MASK_CLASS) == InputType.TYPE_CLASS_TEXT &&
            (inputType and InputType.TYPE_MASK_VARIATION) == InputType.TYPE_TEXT_VARIATION_URI

    @Suppress("DEPRECATION")
    fun size(service: RiffetAccessibilityService): Pair<Int, Int> {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val bounds = service.getSystemService(WindowManager::class.java).maximumWindowMetrics.bounds
            return bounds.width() to bounds.height()
        }
        val metrics = DisplayMetrics()
        service.getSystemService(WindowManager::class.java).defaultDisplay.getRealMetrics(metrics)
        return metrics.widthPixels to metrics.heightPixels
    }
}
