package riffet.ui.home

import androidx.compose.animation.core.AnimationSpec
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.spring
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.roundToInt
import kotlin.math.sign
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.PlaceDialBottom
import riffet.ui.design.PlaceDialCompactLabelGap
import riffet.ui.design.PlaceDialCompactSteps
import riffet.ui.design.PlaceDialDarkAlpha
import riffet.ui.design.PlaceDialLabelGap
import riffet.ui.design.PlaceDialStepWidth
import riffet.ui.design.PlaceDialSteps
import riffet.ui.design.PlaceSwipeFling
import riffet.ui.design.agentMarkTint
import riffet.ui.gesture.SwipeDirection
import riffet.ui.gesture.SwipeDrag
import riffet.ui.gesture.SwipeStart
import riffet.ui.gesture.SwipeSurface
import riffet.ui.gesture.SwipeVerdict
import riffet.ui.gesture.swipeSurface
import riffet.ui.icons.AgentMark
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.ModelPanelAgents
import riffet.ui.theme.EmphasisWeight
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetDarkTheme
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetTypography

/*
 * 画面's Agent dial (mobile.md §9.13): the available Agents' marks in a row above the composer, the selected one
 * centred and largest, each step away smaller and fainter; under it 「Agent · 模型 ⌄」 opens the model panel. A
 * sideways swipe turns it a step at a time, a tap on a neighbour turns to it. With the keyboard up the marks come
 * down a step in size; the dial keeps its height, so the composer under it is never measured again for a frame.
 */

/** The dial's height: the largest mark, the gap, the label line and the gap to the composer. */
private fun dialHeight(labelHeight: Float, density: Float): Int =
    ((PlaceDialSteps[0][1] + PlaceDialLabelGap + PlaceDialBottom) * density + labelHeight).roundToInt()

/**
 * The dial's turn: [offset] in px follows the finger (negative brings the next Agent in), a release lands on the
 * nearest step or one on in the fling's direction. Swipes it cannot turn (past either end) go on to the tabs and
 * the drawer, as 画面's own do.
 */
@Stable
private class DialTurn(private val scope: CoroutineScope) : SwipeSurface {
    var index by mutableIntStateOf(0)
    var offset by mutableFloatStateOf(0f)
    var count = 0
    var step = 1f
    var fling = 0f
    var settle: AnimationSpec<Float> = spring()
    var onLand: (Int) -> Unit = {}
    var moving = false
        private set
    private var job: Job? = null

    override fun decide(start: SwipeStart): SwipeVerdict {
        val next = index + if (start.direction == SwipeDirection.LEFT) 1 else -1
        if (count < 2 || next !in 0 until count) return SwipeVerdict.Pass
        return SwipeVerdict.Take {
            job?.cancel()
            moving = true
            object : SwipeDrag {
                override fun drag(delta: Float) {
                    offset = (offset + delta).coerceIn(-(count - 1 - index) * step, index * step)
                }

                // As the project pages: past 35% of a step or a fling turns it, otherwise it springs back.
                override fun release(velocity: Float) = turnTo(index + swipeLanding(offset, step, velocity, fling), velocity)

                override fun cancel() = turnTo(index, 0f)
            }
        }
    }

    fun turnTo(target: Int, velocity: Float = 0f) {
        val to = target.coerceIn(0, (count - 1).coerceAtLeast(0))
        job?.cancel()
        moving = true
        job = scope.launch {
            animate(offset, (index - to) * step, velocity, settle) { value, _ -> offset = value }
            if (to != index) {
                index = to
                offset = 0f
                onLand(to)
            }
            moving = false
        }
    }
}

@Composable
internal fun AgentDial(agents: ModelPanelAgents, agentName: String, model: String, enabled: Boolean, onOpen: () -> Unit) {
    val colors = LocalRiffetColors.current
    val dark = LocalRiffetDarkTheme.current
    val typography = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val screen = LocalDensity.current
    val fold = rememberNewSessionFold()
    val items = agents.items.filter { it.enabled }
    val selected = items.indexOfFirst { it.key == agents.selected }
    val scope = rememberCoroutineScope()
    val turn = remember { DialTurn(scope) }
    turn.count = items.size
    turn.step = with(screen) { PlaceDialStepWidth.dp.toPx() }
    turn.fling = with(screen) { PlaceSwipeFling.dp.toPx() }
    turn.settle = motion.settle()
    turn.onLand = { landed -> items.getOrNull(landed)?.let { agents.onSelect(it.key) } }
    LaunchedEffect(selected) { if (selected >= 0 && !turn.moving) turn.index = selected }
    // Away from the centre the marks fade by step; dark mode keeps the outer ones a little stronger to stay legible.
    val near = if (dark) PlaceDialDarkAlpha[0] else PlaceDialSteps[1][2]
    val far = if (dark) PlaceDialDarkAlpha[1] else PlaceDialSteps[2][2]
    val largest = PlaceDialSteps[0][1]
    Layout(
        modifier = Modifier.swipeSurface(turn),
        content = {
            items.forEachIndexed { i, item ->
                Spacer(
                    Modifier.clip(RoundedCornerShape(metrics.controlRadius))
                        .clickable(enabled = enabled, role = Role.Button) { if (i == turn.index) onOpen() else turn.turnTo(i) }
                        .semantics { contentDescription = item.label },
                )
                AgentMark(item.key.lowercase(), size = largest.dp, tint = colors.agentMarkTint(item.key) ?: colors.fg)
            }
            Row(
                Modifier.clip(RoundedCornerShape(metrics.controlRadius)).clickable(enabled = enabled, role = Role.Button, onClick = onOpen)
                    .padding(horizontal = metrics.controlInset / 2),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 3),
            ) {
                Text(agentName, style = typography.row, fontWeight = EmphasisWeight, color = colors.fg, maxLines = 1)
                Text("·", style = typography.row, color = colors.fg4)
                Text(model, style = typography.row, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                Icon(RiffetIcons.ChevronDown, contentDescription = null, tint = colors.fg3, modifier = Modifier.size(metrics.smallIconSize))
            }
        },
    ) { measurables, constraints ->
        val width = constraints.maxWidth
        val markPx = largest.dp.roundToPx()
        val hit = Constraints.fixed(PlaceDialStepWidth.dp.roundToPx(), markPx)
        val marks = items.indices.map { i -> measurables[2 * i].measure(hit) to measurables[2 * i + 1].measure(Constraints.fixed(markPx, markPx)) }
        val label = measurables.last().measure(Constraints(maxWidth = width))
        val height = dialHeight(label.height.toFloat(), density)
        layout(width, height) {
            val labelTop = height - PlaceDialBottom.dp.roundToPx() - label.height
            label.place((width - label.width) / 2, labelTop)
            marks.forEachIndexed { i, (target, mark) ->
                // Each part reads the keyboard and the turn while placing: a frame of either re-places, nothing more.
                val placeAt: () -> DialSpot = {
                    val f = fold.value()
                    val d = i - turn.index + turn.offset / turn.step
                    val rest = dialSpot(PlaceDialSteps, abs(d), near, far)
                    val compact = dialSpot(PlaceDialCompactSteps, abs(d), near, far)
                    val gap = lerp(PlaceDialLabelGap, PlaceDialCompactLabelGap, f) * density
                    val size = lerp(rest.size, compact.size, f)
                    DialSpot(sign(d) * lerp(rest.x, compact.x, f) * density, size, rest.alpha,
                        labelTop - gap - lerp(PlaceDialSteps[0][1], PlaceDialCompactSteps[0][1], f) * density / 2f)
                }
                mark.placeWithLayer(0, 0) {
                    val spot = placeAt()
                    translationX = width / 2f + spot.x - markPx / 2f
                    translationY = spot.centreY - markPx / 2f
                    scaleX = spot.size / largest
                    scaleY = spot.size / largest
                    alpha = spot.alpha
                }
                target.placeWithLayer(0, 0) {
                    val spot = placeAt()
                    translationX = width / 2f + spot.x - size.width / 2f
                    translationY = spot.centreY - size.height / 2f
                    // Far ones are not there to tap.
                    alpha = if (spot.alpha > 0.01f) 1f else 0f
                }
            }
        }
    }
}

/** A mark's place [x] (dp from the centre, or px once placed), its [size] in dp, its [alpha] and, once placed, its centre's y. */
private class DialSpot(val x: Float, val size: Float, val alpha: Float, val centreY: Float = 0f)

/** Where a mark [away] steps from the centre sits, between the listed steps; past the last it fades out on the same spacing. */
private fun dialSpot(steps: List<FloatArray>, away: Float, near: Float, far: Float): DialSpot {
    val alphas = floatArrayOf(steps[0][2], near, far, 0f)
    val k = floor(away).toInt().coerceAtMost(steps.size)
    val t = away - k
    fun x(n: Int) = if (n < steps.size) steps[n][0] else steps.last()[0] + (steps.last()[0] - steps[steps.size - 2][0]) * (n - steps.size + 1)
    fun s(n: Int) = steps[n.coerceAtMost(steps.lastIndex)][1]
    return DialSpot(lerp(x(k), x(k + 1), t), lerp(s(k), s(k + 1), t), lerp(alphas[k.coerceAtMost(3)], alphas[(k + 1).coerceAtMost(3)], t).coerceIn(0f, 1f))
}
