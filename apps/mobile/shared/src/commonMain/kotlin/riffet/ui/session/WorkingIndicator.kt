package riffet.ui.session

import riffet.i18n.L10n
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.rememberSteppedTurn
import riffet.ui.theme.rememberVisualWorkVisibility
import riffet.ui.theme.visualWorkActive
import riffet.ui.theme.visualWorkVisibility

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.PlainTooltip
import androidx.compose.material3.TooltipAnchorPosition
import androidx.compose.material3.TooltipBox
import androidx.compose.material3.TooltipDefaults
import androidx.compose.material3.rememberTooltipState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.rememberResourceEnvironment
import org.jetbrains.compose.resources.pluralStringResource
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.Run
import riffet.contracts.OutputRate
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.outputRateTag
import riffet.ui.timeline.formatElapsed
import riffet.ui.timeline.instantMillis
import riffet.ui.timeline.rememberTickingNow
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_delegated_agents
import riffet_mobile.shared.generated.resources.session_delegated_both
import riffet_mobile.shared.generated.resources.session_delegated_workflows
import riffet_mobile.shared.generated.resources.session_delegated_workflows_part
import riffet_mobile.shared.generated.resources.session_delegated_agents_part
import riffet_mobile.shared.generated.resources.session_resuming
import riffet_mobile.shared.generated.resources.session_sending
import riffet_mobile.shared.generated.resources.session_working

/**
 * The bottom-of-transcript "正在处理" row: `NativeSession.tsx`'s `WorkingIndicator`.
 *
 * It is here rather than in the turn's own header because the two answer different questions. The
 * turn header (rendered by `riffet.ui.timeline.TurnProcessHeader`) says how long *this turn* has
 * been going; this row is the conversation-level "the CLI is working right now" signal, and it
 * carries the recent rolling output speed sampled by the server.
 *
 * The gate is the web's (`useSessionTranscript.ts`): the row shows for the whole running turn,
 * thinking included. The turn header scrolls away with its turn, so it cannot stand in for this row.
 *
 * The caller evaluates that gate and passes this row as the transcript's footer, so it sits under
 * the newest row and scrolls with it, as on the web.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun WorkingIndicator(
    run: Run?,
    outputRate: OutputRate?,
    stopping: Boolean = false,
    resuming: Boolean = false,
    sending: Boolean = false,
    compacting: Boolean = false,
    progressLabel: String? = null,
    /** False when an active TurnProcessHeader already states the running status; only the live speed is shown. */
    showLabel: Boolean = true,
    modifier: Modifier = Modifier,
) {
    val speed = outputRate?.takeUnless { stopping }?.let(::outputRateTag)
    if (!showLabel && speed == null) return
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val motion = LocalRiffetMotion.current
    val metrics = LocalInterfaceStyle.current.metrics
    val visibility = rememberVisualWorkVisibility()
    val animate = visualWorkActive(visibility.visible, decorative = true)
    // A liveness pulse uses the long motion role; reduced motion leaves a steady status dot.
    val pulseDuration = motion.LONG * 3
    // motion-loop: liveness pulse, in steps; animate is false under reduced motion
    val pulse = rememberSteppedTurn(showLabel && animate && pulseDuration > 0, periodMillis = pulseDuration * 2L)
    // Tabular figures, so the timer does not shimmer sideways as it counts.
    val elapsedStyle = remember(typography) { typography.caption.copy(fontFeatureSettings = "tnum") }
    // Ticks only while the row is on screen; a settled transcript holds no timer.
    val now = rememberTickingNow(active = showLabel, visible = visibility.visible)
    val started = instantMillis(run?.updatedAt)
    val seconds = if (started == null) 0L else ((now - started) / 1_000L).coerceAtLeast(0L)

    Row(
        modifier = modifier
            .visualWorkVisibility(visibility)
            .fillMaxWidth()
            .padding(top = 12.dp)
            .heightIn(min = metrics.smallIconSize + metrics.controlInset),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        rememberResourceEnvironment()
        var hasLeadingToken = false
        if (showLabel) {
            Spacer(
                Modifier
                    .size(6.dp)
                    .graphicsLayer {
                        // Out and back over one turn, 0.35 to full.
                        val turn = pulse?.floatValue ?: 0.5f
                        alpha = 0.35f + 0.65f * motion.Standard.transform(if (turn < 0.5f) turn * 2f else 2f - turn * 2f)
                    }
                    .clip(CircleShape)
                    .background(colors.fg3),
            )
            Spacer(Modifier.width(8.dp))
            val label = when {
                stopping -> L10n.uiText("activity.state.stopping")
                resuming -> stringResource(Res.string.session_resuming)
                sending -> stringResource(Res.string.session_sending)
                compacting -> L10n.uiText("activity.compaction.running")
                progressLabel != null -> progressLabel
                else -> stringResource(Res.string.session_working)
            }
            Text(text = label, style = typography.bodySmall, color = colors.fg2, maxLines = 1, overflow = TextOverflow.Ellipsis)
            hasLeadingToken = true
            if (!stopping && run != null && seconds > 0L) {
                Text(text = " · ", style = typography.caption, color = colors.fg4, maxLines = 1)
                Text(text = formatElapsed(seconds), style = elapsedStyle, color = colors.fg3, maxLines = 1)
            }
        }
        if (speed != null) {
            if (hasLeadingToken) {
                Text(text = " · ", style = typography.caption, color = colors.fg4, maxLines = 1)
            }
            TooltipBox(
                positionProvider = TooltipDefaults.rememberTooltipPositionProvider(TooltipAnchorPosition.Above),
                tooltip = { PlainTooltip { Text(speed.description) } },
                state = rememberTooltipState(),
            ) {
                Text(text = speed.label, style = typography.caption, color = if (speed.estimated) colors.fg4 else colors.fg3, maxLines = 1)
            }
        }
    }
}

/**
 * The footer once the turn has ended but delegated subagents or workflows are still running. It
 * keeps [WorkingIndicator]'s height and dot column, with a static fg4 dot and fg3 label: quiet,
 * not live. Tapping opens the session details, which list them.
 */
@Composable
internal fun DelegatedWorkIndicator(
    agents: Int,
    workflows: Int,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val agentsPart = if (agents > 0) pluralStringResource(Res.plurals.session_delegated_agents_part, agents, agents) else ""
    val workflowsPart = if (workflows > 0) pluralStringResource(Res.plurals.session_delegated_workflows_part, workflows, workflows) else ""
    val label = when {
        agents > 0 && workflows > 0 -> stringResource(Res.string.session_delegated_both, agentsPart, workflowsPart)
        agents > 0 -> pluralStringResource(Res.plurals.session_delegated_agents, agents, agents)
        else -> pluralStringResource(Res.plurals.session_delegated_workflows, workflows, workflows)
    }
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(top = 12.dp)
            .heightIn(min = metrics.smallIconSize + metrics.controlInset)
            .clickable(role = Role.Button, onClick = onClick),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Spacer(Modifier.size(6.dp).clip(CircleShape).background(colors.fg4))
        Spacer(Modifier.width(8.dp))
        Text(text = label, style = typography.bodySmall, color = colors.fg3, maxLines = 1)
    }
}
