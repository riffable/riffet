package riffet.ui.design

import riffet.ui.theme.LocalRiffetMotion
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.progressSemantics
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ProgressIndicatorDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.FloatState
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.withFrameMillis
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.rememberVisualWorkVisibility
import riffet.ui.theme.visualWorkActive
import riffet.ui.theme.visualWorkVisibility
import kotlinx.coroutines.delay
import riffet.contracts.ANDROID_INDICATOR_STEP_MS

/** Compact neutral indicator shared by pages, previews, and the transcript (riffet-style.md §4). */
@Composable
fun Spinner(size: Dp = 14.dp) {
    RiffetProgressIndicator(
        modifier = Modifier.size(size),
        color = LocalRiffetColors.current.fg3,
        strokeWidth = 1.5.dp,
    )
}

/** Full-page waits use the same 0.4 s threshold (mobile.md §5). Leaving the page cancels the delay. */
@Composable
internal fun rememberSlowLoading(active: Boolean): Boolean {
    val slow = remember(active) { mutableStateOf(false) }
    LaunchedEffect(active) {
        if (active) {
            delay(400L)
            slow.value = true
        }
    }
    return slow.value
}

/** A known fraction draws a static arc. Only indeterminate progress needs a frame clock. */
@Composable
internal fun RiffetProgressIndicator(
    modifier: Modifier = Modifier,
    color: Color = LocalRiffetColors.current.fg3,
    strokeWidth: Dp = progressStrokeWidth(),
    progress: Float? = null,
) {
    if (progress != null) {
        CircularProgressIndicator(
            progress = { progress }, modifier = modifier, color = color, strokeWidth = strokeWidth,
            trackColor = color.copy(alpha = color.alpha * 0.25f), strokeCap = StrokeCap.Round,
        )
        return
    }
    val metrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val visibility = rememberVisualWorkVisibility()
    val visibleModifier = modifier.visualWorkVisibility(visibility)
    val animated = visualWorkActive(visibility.visible, decorative = true) && motion.LONG > 0
    if (LocalInterfaceStyle.current.components.progress == ComponentBackend.MATERIAL) {
        // An open arc that turns in steps (rememberSteppedTurn) on its own layer, the same arc at rest. Material's own
        // indeterminate spinner grows and shrinks every frame, which kept the window redrawing at the display's rate
        // for as long as a conversation ran.
        // motion-loop: activity spinner; animated is false under reduced motion
        val turn = rememberSteppedTurn(animated)
        Box(visibleModifier.progressSemantics()) {
            // A closed ring read as finished, or as a frozen screen, while the page was not yet active.
            CircularProgressIndicator(progress = { 0.75f },
                modifier = Modifier.clearAndSetSemantics {}.graphicsLayer { rotationZ = (turn?.floatValue ?: 0f) * 360f },
                color = color, strokeWidth = strokeWidth, trackColor = Color.Transparent, strokeCap = StrokeCap.Round)
        }
        return
    }

    // Cupertino advances the opacity trail by whole spokes instead of sweeping an arc: twelve redraws a turn, on the
    // spinner's own layer, and no frame at all between spokes.
    // motion-loop: activity spinner; animated is false under reduced motion
    val turn = rememberSteppedTurn(animated, stepMillis = motion.LONG * 3 / 12L)
    Canvas(visibleModifier.progressSemantics().size(metrics.iconSize).graphicsLayer()) {
        val phase = ((turn?.floatValue ?: 0f) * 12f).toInt() % 12
        val radius = size.minDimension / 2f
        // Keep twelve spokes distinct even when a caller supplies Material's thick default.
        val width = strokeWidth.toPx().coerceIn(0f, radius / 5f)
        val start = Offset(center.x, center.y - radius * 0.45f)
        val end = Offset(center.x, center.y - radius + width / 2f)
        repeat(12) { index ->
            val age = (phase - index + 12) % 12
            rotate(index * 30f) {
                drawLine(
                    color = color.copy(alpha = color.alpha * (1f - age / 12f).coerceAtLeast(0.1f)),
                    start = start,
                    end = end,
                    strokeWidth = width,
                    cap = StrokeCap.Round,
                )
            }
        }
    }
}

/**
 * A running session's ring round its agent mark: an open arc that turns and, within each turn, grows from its middle and
 * shrinks back, so it never reads as a fixed ring. Same steps as [RiffetProgressIndicator] (one redraw per step, every
 * ring on screen in phase); the same arc at rest under reduced motion or off screen. iPhone: `TurningArc(breathing:)`.
 */
@Composable
internal fun RiffetBreathingRing(modifier: Modifier, color: Color, strokeWidth: Dp) {
    val visibility = rememberVisualWorkVisibility()
    val animated = visualWorkActive(visibility.visible, decorative = true) && LocalRiffetMotion.current.LONG > 0
    // motion-loop: running session ring; animated is false under reduced motion and off screen
    val turn = rememberSteppedTurn(animated)
    Canvas(modifier.visualWorkVisibility(visibility).progressSemantics().graphicsLayer()) {
        // At rest: the longest arc, centred at the bottom, as on iPhone.
        val t = turn?.floatValue ?: 0.5f
        // 0 → 1 → 0 over the turn, eased at both ends.
        val wave = (1f - kotlin.math.cos(t * 2f * kotlin.math.PI.toFloat())) / 2f
        val sweep = (BREATH_MIN + (BREATH_MAX - BREATH_MIN) * wave) * 360f
        val width = strokeWidth.toPx()
        val inset = width / 2f
        drawArc(color = color, startAngle = t * 360f - 90f - sweep / 2f, sweepAngle = sweep, useCenter = false,
            topLeft = Offset(inset, inset), size = androidx.compose.ui.geometry.Size(size.width - width, size.height - width),
            style = androidx.compose.ui.graphics.drawscope.Stroke(width = width, cap = StrokeCap.Round))
    }
}

/** The ring's arc at its shortest and longest, as shares of the circle (iPhone `TurningArc.breath`). */
private const val BREATH_MIN = 0.12f
private const val BREATH_MAX = 0.72f

@Composable
private fun progressStrokeWidth(): Dp {
    val style = LocalInterfaceStyle.current
    return when (style.components.progress) {
        ComponentBackend.MATERIAL -> if (style.metrics.isOverridden("hairlineWidth"))
            style.metrics.hairlineWidth * 8 else ProgressIndicatorDefaults.CircularStrokeWidth
        ComponentBackend.SHARED -> style.metrics.hairlineWidth * 4
    }
}

/**
 * How far a looping indicator is through its turn, 0 to 1, advanced in steps of at least [stepMillis] rather than every
 * frame. Each step redraws the window, so a turn that followed the display's refresh kept a 120 Hz screen redrawing for
 * as long as anything ran. The steps fall on shared boundaries of the frame clock: every running indicator on screen
 * moves in the same frame and stays in phase with the others. Null when not [animated].
 */
@Composable
internal fun rememberSteppedTurn(
    animated: Boolean,
    stepMillis: Long = ANDROID_INDICATOR_STEP_MS.toLong(),
    periodMillis: Long = LocalRiffetMotion.current.LONG * 3L,
): FloatState? {
    val turn = remember { mutableFloatStateOf(0f) }
    val step = stepMillis.coerceAtLeast(ANDROID_INDICATOR_STEP_MS.toLong())
    LaunchedEffect(animated, periodMillis, step) {
        if (!animated || periodMillis <= 0L) return@LaunchedEffect
        while (true) { // compose-pitfalls: allow stepped frame clock gated by caller visualWorkActive()
            val now = withFrameMillis { it } // compose-pitfalls: allow stepped turn clock throttled by ANDROID_INDICATOR_STEP_MS
            turn.floatValue = (now / step * step % periodMillis).toFloat() / periodMillis
            delay(step - now % step)
        }
    }
    return if (animated) turn else null
}
