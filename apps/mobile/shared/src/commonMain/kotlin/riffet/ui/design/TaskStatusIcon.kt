package riffet.ui.design

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import org.jetbrains.compose.resources.StringResource
import org.jetbrains.compose.resources.stringResource
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.rememberVisualWorkVisibility
import riffet.ui.theme.visualWorkActive
import riffet.ui.theme.visualWorkVisibility
import riffet_mobile.shared.generated.resources.*

/** Canonical task status order (`WORK_ITEM_STATUSES` in `packages/contracts/src/work-items.ts`). */
internal val WorkItemStatuses = listOf("todo", "doing", "review", "done", "watching", "cancelled")

/** A task's status word (`WorkItemStatus`), as the web's `useStatusLabel`. Unknown values read as 待办. */
internal fun taskStatusLabel(status: String): StringResource = when (status) {
    "doing" -> Res.string.assistant_trigger_task_doing
    "watching" -> Res.string.assistant_trigger_task_watching
    "review" -> Res.string.assistant_trigger_task_review
    "done" -> Res.string.task_status_done
    "cancelled" -> Res.string.assistant_trigger_task_cancelled
    else -> Res.string.assistant_trigger_task_todo
}

/**
 * A task's status (the web's `StatusIcon` in `work-items/parts.tsx`, drawn on the same 14-unit grid):
 * a ring that fills as the work advances, each status in its own colour. 待办 is a dashed grey ring,
 * 进行中 half filled in the accent, 暂缓 a centre dot, 待验收 three quarters in amber, 完成 a green
 * disc with the check cut out of it in [background], 已取消 a grey slash.
 *
 * [running]: a conversation of the task is running. The ring becomes an open arc that turns around
 * the still mark, so a row needs no second spinner; with animations off the arc stands still.
 */
@Composable
internal fun TaskStatusIcon(
    status: String,
    running: Boolean,
    size: Dp,
    modifier: Modifier = Modifier,
    /** What the 完成 check is cut out of: the surface the icon sits on. */
    background: Color = LocalRiffetSurfaces.current.page,
) {
    val colors = LocalRiffetColors.current
    val motion = LocalRiffetMotion.current
    val tone = when (status) {
        "doing" -> colors.accent
        "watching" -> colors.fg3
        "review" -> colors.warning
        "done" -> colors.success
        else -> colors.fg4
    }
    val word = stringResource(taskStatusLabel(status))
    val runningWord = stringResource(Res.string.session_state_running)
    val label = if (running) "$word · $runningWord" else word
    val visibility = rememberVisualWorkVisibility()
    val animated = visualWorkActive(visibility.visible, decorative = true) && motion.LONG > 0
    // motion-loop: the running ring is the row's activity spinner, in steps; animated is false under reduced motion
    val turn = rememberSteppedTurn(running && animated)
    Box(modifier.visualWorkVisibility(visibility).size(size).semantics { contentDescription = label }) {
        // The running arc turns as a layer: each step changes the layer's rotation only, so neither this icon nor the
        // row and page around it record their drawing again.
        if (running) Canvas(Modifier.matchParentSize().graphicsLayer { rotationZ = (turn?.floatValue ?: 0f) * 360f }) {
            val unit = this.size.minDimension / 14f
            // The web's dash 24 / 10.6 on r 5.5: an open arc of about 250 degrees, round at both ends.
            val sweep = 24f / (24f + 10.6f) * 360f
            val inset = (7f - 5.5f) * unit
            drawArc(tone, startAngle = -90f, sweepAngle = sweep, useCenter = false,
                topLeft = Offset(inset, inset), size = Size(11f * unit, 11f * unit),
                style = Stroke(1.25f * unit, cap = StrokeCap.Round))
        }
        Canvas(Modifier.matchParentSize()) {
            val unit = this.size.minDimension / 14f
            fun at(x: Float, y: Float) = Offset(x * unit, y * unit)
            val ringStroke = 1.25f * unit
            val ringRadius = 5.5f * unit
            when {
                running -> {}
                status == "done" -> {}
                status !in SolidRings ->
                    drawCircle(tone, ringRadius, center, style = Stroke(ringStroke,
                        pathEffect = PathEffect.dashPathEffect(floatArrayOf(1.4f * unit, 2f * unit))))
                else -> drawCircle(tone, ringRadius, center, style = Stroke(ringStroke))
            }
            when (status) {
                "doing" -> fill(tone, unit, startAngle = -90f, sweep = 180f)
                "watching" -> drawCircle(tone, 2f * unit, center)
                "review" -> fill(tone, unit, startAngle = -90f, sweep = 270f)
                "done" -> {
                    if (!running) drawCircle(tone, 6.1f * unit, center)
                    val check = Path().apply {
                        moveTo(4.5f * unit, 7.2f * unit)
                        lineTo(6.2f * unit, 8.9f * unit)
                        lineTo(9.6f * unit, 5.4f * unit)
                    }
                    drawPath(check, if (running) tone else background,
                        style = Stroke(1.3f * unit, cap = StrokeCap.Round, join = StrokeJoin.Round))
                }
                "cancelled" -> drawLine(tone, at(4.6f, 9.4f), at(9.4f, 4.6f), ringStroke, cap = StrokeCap.Round)
            }
        }
    }
}

/** The statuses with a solid ring; 待办 (and an unknown status) has the dashed one, 完成 none. */
private val SolidRings = setOf("doing", "watching", "review", "cancelled")

/** A wedge of the r 3.4 inner disc, clockwise from twelve o'clock. */
private fun DrawScope.fill(tone: Color, unit: Float, startAngle: Float, sweep: Float) {
    val radius = 3.4f * unit
    drawArc(tone, startAngle = startAngle, sweepAngle = sweep, useCenter = true,
        topLeft = Offset(center.x - radius, center.y - radius), size = Size(radius * 2, radius * 2))
}
