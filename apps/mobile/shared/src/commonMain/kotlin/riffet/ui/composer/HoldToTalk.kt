package riffet.ui.composer

import riffet.ui.gesture.horizontalSwipeChild
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.tween
import androidx.compose.animation.core.updateTransition
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.layout
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.Constraints
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import kotlin.math.roundToInt
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import org.jetbrains.compose.resources.stringResource
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.RiffetProgressIndicator
import riffet.ui.design.floatingShadow
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.*

// Hold to talk (docs/design/system/surfaces.md「语音输入（触屏）」): the composer's voice mode, the gesture on its bar, and the
// overlay a hold raises over the page.

/** How a hold on 按住说话 ended. */
internal enum class HoldEnd { Tap, Finish, Cancel, Interrupted }

/** Freeze the field under the finger until release, even as settled sentences reach the draft. */
internal data class HoldSession(val anchor: Rect, val draft: TextFieldValue, val cancelling: Boolean = false, val released: Boolean = false)

private val BUBBLE_GAP = 12.dp
/** How far the dome's middle rises above its sides. */
private val DOME_BOW = 24.dp

/** The dome: a shallow bow across the full width, its edge the line a finger crosses to slide away. */
private object DomeShape : Shape {
    override fun createOutline(size: Size, layoutDirection: LayoutDirection, density: Density): Outline {
        val bow = with(density) { DOME_BOW.toPx() }
        return Outline.Generic(Path().apply {
            moveTo(0f, bow)
            quadraticTo(size.width / 2, -bow, size.width, bow)
            lineTo(size.width, size.height)
            lineTo(0f, size.height)
            close()
        })
    }
}

/**
 * Recording starts on press; a release within [DictationGesture.TAP_MS] is a tap, one past [DictationGesture.CANCEL_DISTANCE_DP]
 * above the press point cancels. The composer handles a gesture interrupted by the system.
 */
internal fun Modifier.holdToTalk(enabled: Boolean, onPress: () -> Unit, onZone: (cancelling: Boolean) -> Unit, onEnd: (HoldEnd) -> Unit): Modifier =
    // Recording runs from the press: a sideways wobble while holding is not a tab or page swipe.
    horizontalSwipeChild { enabled }.pointerInput(enabled) {
        if (!enabled) return@pointerInput
        val cancelPx = DictationGesture.CANCEL_DISTANCE_DP.dp.toPx()
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false)
            down.consume()
            onPress()
            var cancelling = false
            var ended = false
            try {
                while (true) {
                    val change = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: break
                    if (!change.pressed) {
                        change.consume()
                        ended = true
                        onEnd(when {
                            cancelling -> HoldEnd.Cancel
                            change.uptimeMillis - down.uptimeMillis < DictationGesture.TAP_MS -> HoldEnd.Tap
                            else -> HoldEnd.Finish
                        })
                        break
                    }
                    val past = down.position.y - change.position.y > cancelPx
                    if (past != cancelling) { cancelling = past; onZone(past) }
                    change.consume()
                }
            } finally {
                if (!ended) onEnd(HoldEnd.Interrupted)
            }
        }
    }

/**
 * 按住 说话: filling the text area while the draft is empty ([tall]), as tall as the send button in the footer otherwise. While
 * the last sentence of a released hold is [finishing], a spinner stands in for the label.
 */
@Composable
internal fun HoldToTalkBar(
    pressed: Boolean, finishing: Boolean, enabled: Boolean, tall: Boolean,
    onPress: () -> Unit, onZone: (Boolean) -> Unit, onEnd: (HoldEnd) -> Unit,
    modifier: Modifier = Modifier,
    prominent: Boolean = false,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val surfaces = LocalRiffetSurfaces.current
    val label = stringResource(Res.string.composer_hold_to_talk)
    // The gesture outlives recompositions; it calls whatever the composer passed last.
    val press by rememberUpdatedState(onPress)
    val zone by rememberUpdatedState(onZone)
    val end by rememberUpdatedState(onEnd)
    val onTap = { press(); end(HoldEnd.Tap) }
    Box(
        modifier
            .fillMaxWidth()
            .holdToTalk(enabled, onPress = { press() }, onZone = { zone(it) }, onEnd = { end(it) })
            .then(if (tall) Modifier else Modifier.height(metrics.sendButtonSize))
            .clip(RoundedCornerShape(LocalInterfaceStyle.current.controlRadius))
            .background(if (pressed) surfaces.press else if (prominent) surfaces.primaryAction else colors.bgSubtle)
            // A screen reader cannot hold: activating the bar records hands-free, as a tap does.
            .semantics { onClick(label) { if (enabled) onTap(); enabled } },
        contentAlignment = Alignment.Center,
    ) {
        if (finishing) RiffetProgressIndicator(Modifier.size(16.dp), strokeWidth = 1.5.dp, color = colors.fg3)
        else Text(label, style = typography.body, color = if (prominent) surfaces.primaryActionContent
            else if (enabled) colors.fg2 else surfaces.disabledContent)
    }
}

/** Puts the popup over the whole window, so [HoldToTalkOverlay] can place the bubble against the composer it came from. */
private object WholeWindow : PopupPositionProvider {
    override fun calculatePosition(anchorBounds: IntRect, windowSize: IntSize, layoutDirection: LayoutDirection, popupContentSize: IntSize): IntOffset = IntOffset.Zero
}

/** The popup only draws a hold. Failures belong to the inline recording bar and must never own a window. */
@Composable
internal fun HoldToTalkOverlay(session: HoldSession?, state: DictationState) {
    if (state.phase == DictationPhase.Failed) return
    val motion = LocalRiffetMotion.current
    val transition = updateTransition(session != null, label = "hold")
    if (session == null && !transition.currentState) return
    val progress by transition.animateFloat(
        transitionSpec = { if (targetState) tween(motion.SHORT, easing = motion.EmphasizedDecelerate) else motion.short() },
        label = "holdProgress",
    ) { if (it) 1f else 0f }
    // Keep the last preview only through its fade, even if the controller already cleared the transcript.
    val last = remember { HoldFrame() }
    if (session != null) {
        last.session = session
        last.state = state
    }
    val frame = last.session ?: return
    Popup(popupPositionProvider = WholeWindow, properties = PopupProperties(focusable = false, clippingEnabled = false)) {
        HoldOverlay(frame, if (session != null) state else last.state) { progress }
    }
}

private class HoldFrame { var session: HoldSession? = null; var state = DictationState() }

@Composable
private fun HoldOverlay(session: HoldSession, state: DictationState, progress: () -> Float) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val surfaces = LocalRiffetSurfaces.current
    val density = LocalDensity.current
    BoxWithConstraints(Modifier.fillMaxSize().graphicsLayer { alpha = progress() }.background(surfaces.scrim)) {
        val inset = minOf(with(density) { session.anchor.left.toDp() }, maxWidth - with(density) { session.anchor.right.toDp() }).coerceAtLeast(0.dp)
        Column(
            Modifier.align(Alignment.BottomCenter).fillMaxWidth()
                .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top))
                .padding(top = BUBBLE_GAP),
            verticalArrangement = Arrangement.spacedBy(BUBBLE_GAP),
        ) {
            Bubble(state, session.cancelling, Modifier.weight(1f, fill = false)
                .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))
                .padding(horizontal = inset))
            Column(
                Modifier.fillMaxWidth()
                    .floatingShadow(DomeShape, lifted = true, outlined = false).clip(DomeShape)
                    .background(colors.bgPopover)
                    .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom + WindowInsetsSides.Horizontal))
                    .padding(top = DOME_BOW + BUBBLE_GAP, bottom = BUBBLE_GAP),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(BUBBLE_GAP),
            ) {
                Text(
                    stringResource(if (session.cancelling) Res.string.composer_hold_release_cancel else Res.string.composer_hold_hint),
                    style = typography.bodySmall, color = if (session.cancelling) colors.danger else colors.fg2, textAlign = TextAlign.Center,
                )
                Icon(RiffetIcons.Mic, contentDescription = null, tint = if (session.cancelling) colors.fg3 else colors.fg,
                    modifier = Modifier.size(28.dp))
            }
        }
    }
}

@Composable
private fun Bubble(state: DictationState, cancelling: Boolean, modifier: Modifier) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val shape = RoundedCornerShape(LocalInterfaceStyle.current.groupRadius)
    Column(
        modifier.fillMaxWidth()
            .floatingShadow(shape, lifted = true, outlined = false)
            .clip(shape)
            .background(colors.bgPopover)
            .background(if (cancelling) colors.dangerSoft else Color.Transparent)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(BUBBLE_GAP),
    ) {
        val liveInk = if (cancelling) colors.danger else colors.fg3
        val text = remember(state.written, state.live, liveInk) {
            buildAnnotatedString {
                append(state.written)
                if (state.live.isNotEmpty()) {
                    if (state.written.isNotEmpty() && needsSpace(state.written, state.live)) append(' ')
                    withStyle(SpanStyle(color = liveInk)) { append(state.live) }
                }
            }
        }
        if (text.isNotEmpty()) {
            // Measure the whole paragraph, then place its end against the meter on this very layout pass.
            // A recognizer can also shorten the last sentence. No scroll offset survives the replacement.
            val lines = remember { PreviewLines() }
            Text(text, style = typography.body, color = if (cancelling) colors.danger else colors.fg,
                onTextLayout = { lines.layout = it },
                modifier = Modifier.weight(1f, fill = false).semantics { liveRegion = LiveRegionMode.Polite }
                    .clipToBounds().layout { measurable, constraints ->
                        val paragraph = measurable.measure(constraints.copy(maxHeight = Constraints.Infinity))
                        val height = lines.tailHeight(paragraph.height, constraints.maxHeight)
                        layout(paragraph.width, height) { paragraph.placeRelative(0, height - paragraph.height) }
                    })
        }
        Layout(modifier = Modifier.fillMaxWidth(), content = {
            Levels(state.levels, liveInk)
            Text(dictationClock(state.elapsedMs), style = typography.caption.copy(fontFeatureSettings = "tnum"),
                maxLines = 1, color = if (state.elapsedMs >= DictationGesture.WARN_AT_MS) colors.warning else colors.fg3)
        }) { children, constraints ->
            // Keep the meter on the bubble’s centerline, even when the clock grows with the system font.
            val loose = constraints.copy(minWidth = 0, minHeight = 0)
            val clock = children[1].measure(loose)
            val width = constraints.maxWidth
            val room = (width - 2 * (clock.width + BUBBLE_GAP.roundToPx())).coerceAtLeast(0)
            val meter = children[0].measure(loose.copy(maxWidth = room))
            val height = maxOf(meter.height, clock.height)
            layout(width, height) {
                meter.placeRelative((width - meter.width) / 2, (height - meter.height) / 2)
                clock.placeRelative(width - clock.width, (height - clock.height) / 2)
            }
        }
    }
}

/** Use actual line boundaries, including font fallback and scaling. Only read during layout. */
private class PreviewLines {
    var layout: TextLayoutResult? = null

    fun tailHeight(height: Int, available: Int): Int {
        val text = layout ?: return minOf(height, available)
        for (first in (text.lineCount - 8).coerceAtLeast(0) until text.lineCount) {
            val visible = height - text.getLineTop(first).roundToInt()
            if (visible <= available) return visible
        }
        return 0
    }
}

/** One bar per recorded level. The meter stays the same width even on a wide screen. */
@Composable
internal fun Levels(levels: List<Float>, ink: Color, footerBars: Int? = null) {
    val barWidth = 2.dp
    val step = if (footerBars == null) 5.dp else 4.dp
    val bars = footerBars ?: DICTATION_LEVELS
    Canvas(Modifier.size(barWidth + step * (bars - 1), if (footerBars == null) 16.dp else 20.dp)) {
        val width = barWidth.toPx()
        val spacing = step.toPx()
        val count = minOf(bars, ((size.width - width) / spacing + 1).toInt())
        val start = (size.width - width - spacing * (count - 1)) / 2
        val gain = if (footerBars == null) (size.height - width) * 3f else 80.dp.toPx()
        for (index in 0 until count) {
            val level = levels.getOrNull(levels.size - count + index) ?: 0f
            val height = (width + level * gain).coerceAtMost(size.height)
            drawRoundRect(ink, topLeft = Offset(start + spacing * index, (size.height - height) / 2),
                size = Size(width, height), cornerRadius = CornerRadius(width / 2))
        }
    }
}
