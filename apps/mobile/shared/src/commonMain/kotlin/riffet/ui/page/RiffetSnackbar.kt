package riffet.ui.page

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Snackbar
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.findRootCoordinates
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalAccessibilityManager
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.dismiss
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.offset
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.roundToInt
import kotlin.math.sign
import kotlinx.coroutines.delay
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.RiffetTextButton
import riffet.ui.feedback.FeedbackTiming
import riffet.ui.feedback.feedbackNowMillis
import riffet.ui.gesture.SwipeDrag
import riffet.ui.gesture.SwipeVerdict
import riffet.ui.gesture.swipeSurface
import riffet.ui.theme.LocalPageActive
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.rememberVisualWorkVisibility
import riffet.ui.theme.visualWorkActive
import riffet.ui.theme.visualWorkVisibility

internal enum class SnackbarBehavior(val millis: Long) { Normal(5000L), Undo(8000L) }

/** One visible result per app shell. Each show has its own identity even when the text repeats. */
@Stable
internal class RiffetSnackbar(private val destination: () -> Any) {
    class Entry(
        val destination: Any,
        val pages: Map<PageStack<*>, Long>,
        val message: String,
        val actionLabel: String?,
        val behavior: SnackbarBehavior,
        val onAction: (() -> Unit)?,
    )

    private val nested = mutableStateMapOf<PageStack<*>, Unit>()
    fun attach(stack: PageStack<*>) { nested[stack] = Unit }
    fun detach(stack: PageStack<*>) { nested.remove(stack) }

    private fun Entry.isCurrentPage() = destination == this@RiffetSnackbar.destination() &&
        pages.all { (stack, id) -> stack in nested && stack.currentId == id }

    var current by mutableStateOf<Entry?>(null)
        private set
    private val bottomBars = mutableStateMapOf<Any, Int>()
    val bottomPadding: Int get() = bottomBars.values.maxOrNull() ?: 0

    fun show(
        message: String,
        actionLabel: String? = null,
        behavior: SnackbarBehavior = SnackbarBehavior.Normal,
        onAction: (() -> Unit)? = null,
    ) {
        val old = current
        if (old?.behavior == SnackbarBehavior.Undo && behavior == SnackbarBehavior.Normal && old.isCurrentPage()) return
        current = Entry(destination(), nested.keys.associateWith { it.currentId }, message, actionLabel, behavior, onAction)
    }

    fun interact() {
        if (current?.behavior == SnackbarBehavior.Normal) current = null
    }

    fun dismiss(entry: Entry, performAction: Boolean = false) {
        if (current !== entry) return
        current = null
        if (performAction && entry.isCurrentPage()) entry.onAction?.invoke()
    }

    fun staleEntry(): Entry? = current?.takeUnless { it.isCurrentPage() }

    fun bottomBar(owner: Any, height: Int?) {
        if (height == null) bottomBars.remove(owner) else bottomBars[owner] = height
    }
}

internal val LocalRiffetSnackbar = staticCompositionLocalOf<RiffetSnackbar?> { null }

/** Consume success notices once; covered pages must not replay them over the current page. */
@Composable
internal fun SnackbarNotice(message: String?, onConsumed: (String) -> Unit) {
    val snackbar = LocalRiffetSnackbar.current
    val active = LocalPageActive.current
    LaunchedEffect(snackbar, message, active) {
        if (snackbar != null && message != null && active) {
            snackbar.show(message)
            onConsumed(message)
        }
    }
}

/** Report the actual top edge, including any overlap between the keyboard, composer and tabs. */
@Composable
internal fun Modifier.snackbarBottomBar(): Modifier {
    val snackbar = LocalRiffetSnackbar.current ?: return this
    if (!LocalPageActive.current) return this
    val owner = remember { Any() }
    DisposableEffect(snackbar, owner) {
        onDispose { snackbar.bottomBar(owner, null) }
    }
    return onGloballyPositioned { coordinates ->
        val height = coordinates.findRootCoordinates().size.height - coordinates.positionInRoot().y.roundToInt()
        snackbar.bottomBar(owner, height.coerceAtLeast(0))
    }
}

@Composable
internal fun Modifier.aboveBottomBars(snackbar: RiffetSnackbar): Modifier {
    val ime = WindowInsets.ime
    val navigation = WindowInsets.navigationBars
    return layout { measurable, constraints ->
        // Scaffold has already reserved the navigation bar below this slot.
        val bottom = (maxOf(snackbar.bottomPadding, ime.getBottom(this)) - navigation.getBottom(this))
            .coerceIn(0, constraints.maxHeight)
        val child = measurable.measure(constraints.offset(vertical = -bottom))
        layout(child.width, child.height + bottom) { child.place(0, 0) }
    }
}

/** Only the content sibling sees these downs. The snackbar itself stays interactive. */
internal fun Modifier.dismissSnackbarOnTouch(snackbar: RiffetSnackbar): Modifier = pointerInput(snackbar) {
    awaitEachGesture {
        awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
        snackbar.interact()
    }
}

@Composable
internal fun StyleSnackbar(snackbar: RiffetSnackbar, entry: RiffetSnackbar.Entry, entered: Boolean) {
    val duration = entry.behavior.millis
    val recommended = LocalAccessibilityManager.current?.calculateRecommendedTimeoutMillis(
        duration, containsIcons = false, containsText = true, containsControls = entry.actionLabel != null,
    ) ?: duration
    val clock = remember(entry, recommended) { FeedbackTiming(recommended.toDouble()) }
    val visibility = rememberVisualWorkVisibility()
    var pressed by remember(entry) { mutableStateOf(false) }
    val active = visualWorkActive(visibility.visible)
    LaunchedEffect(clock, active, entered, pressed) {
        if (!active || !entered || pressed) return@LaunchedEffect
        clock.update(feedbackNowMillis(), true)
        try {
            delay(ceil(clock.remainingMillis).toLong())
            snackbar.dismiss(entry)
        } finally {
            clock.update(feedbackNowMillis(), false)
        }
    }

    val metrics = LocalInterfaceStyle.current.metrics
    val type = LocalRiffetTypography.current
    var offset by remember(entry) { mutableFloatStateOf(0f) }
    val density = LocalDensity.current.density
    Snackbar(
        modifier = Modifier
            .visualWorkVisibility(visibility)
            .graphicsLayer { translationX = offset }
            .semantics {
                liveRegion = LiveRegionMode.Polite
                dismiss { snackbar.dismiss(entry); true }
            }
            .pointerInput(entry) {
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                    pressed = true
                    try {
                        do {
                            val event = awaitPointerEvent(PointerEventPass.Initial)
                        } while (event.changes.any { it.pressed })
                    } finally {
                        pressed = false
                    }
                }
            }
            .swipeSurface { start ->
                SwipeVerdict.Take {
                    object : SwipeDrag {
                        override fun drag(delta: Float) { offset += delta }
                        override fun cancel() { offset = 0f }
                        override fun release(velocity: Float) {
                            val progress = abs(offset) / start.size.width
                            if (completesBackSwipe(progress, velocity * sign(offset) / density)) snackbar.dismiss(entry)
                            else cancel()
                        }
                    }
                }
            },
        shape = RoundedCornerShape(metrics.menuRadius),
        containerColor = LocalRiffetSurfaces.current.floating,
        contentColor = LocalRiffetColors.current.fg,
        action = entry.actionLabel?.let { label -> {
            key(entry) {
                RiffetTextButton(onClick = { snackbar.dismiss(entry, performAction = true) }) {
                    Text(label, style = type.button)
                }
            }
        } },
    ) { Text(entry.message, style = type.bodySmall) }
}
