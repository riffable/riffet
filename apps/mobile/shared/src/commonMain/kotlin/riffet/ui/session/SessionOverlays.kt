package riffet.ui.session

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.pluralStringResource
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.SessionGoal
import riffet.contracts.WorkflowRun
import riffet.ui.composer.GoalDock
import riffet.ui.composer.TodoDock
import riffet.ui.composer.TodoEntry
import riffet.ui.composer.TodoStatus
import riffet.ui.composer.goalStatusLabel
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.MaterialRole
import riffet.ui.design.cardEdge
import riffet.ui.design.floatingShadow
import riffet.ui.design.riffetMaterial
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.page.snackbarBottomBar
import riffet.ui.pickers.PickerOverlay
import riffet.ui.pickers.SheetInset
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.composer_goal
import riffet_mobile.shared.generated.resources.composer_todos
import riffet_mobile.shared.generated.resources.session_delegated_workflows_part
import riffet_mobile.shared.generated.resources.session_details
import riffet_mobile.shared.generated.resources.session_pending_confirmation_pill
import riffet_mobile.shared.generated.resources.wf_status_waiting

/**
 * Floating recall pill shown when a pending [riffet.ui.interaction.InteractionCard] at the tail of
 * the transcript has scrolled out of view. Tapping smoothly jumps back to the card.
 */
@Composable
internal fun PendingConfirmationPill(
    visible: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val motion = LocalRiffetMotion.current
    AnimatedVisibility(visible = visible, modifier = modifier, enter = motion.popIn(), exit = motion.popOut()) {
        val metrics = LocalInterfaceStyle.current.metrics
        val colors = LocalRiffetColors.current
        val typography = LocalRiffetTypography.current
        val label = stringResource(Res.string.session_pending_confirmation_pill)
        val interactionSource = remember { MutableInteractionSource() }
        Box(
            modifier = Modifier
                .heightIn(min = metrics.controlHeight)
                .clickable(
                    interactionSource = interactionSource,
                    indication = null,
                    onClickLabel = label,
                    role = Role.Button,
                    onClick = onClick,
                )
                .semantics { contentDescription = label },
            contentAlignment = Alignment.Center,
        ) {
            Row(
                modifier = Modifier
                    .heightIn(min = metrics.buttonHeight)
                    .floatingShadow(CircleShape, outlined = false)
                    .clip(CircleShape)
                    .riffetMaterial(MaterialRole.CONTROL, CircleShape, LocalRiffetSurfaces.current.floating, interactionSource)
                    .background(colors.warning.copy(alpha = 0.12f), CircleShape)
                    .border(metrics.hairlineWidth, colors.warning.copy(alpha = 0.45f), CircleShape)
                    .indication(interactionSource, LocalIndication.current)
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    RiffetIcons.Warning,
                    contentDescription = null,
                    tint = colors.warning,
                    modifier = Modifier.size(14.dp),
                )
                Text(
                    text = label,
                    style = typography.buttonSmall.copy(fontWeight = FontWeight.Medium),
                    color = colors.warning,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Icon(
                    RiffetIcons.ArrowDown,
                    contentDescription = null,
                    tint = colors.warning,
                    modifier = Modifier.size(14.dp),
                )
            }
        }
    }
}

/**
 * Isolated leaf reporting combined persistent bottom dock + above-dock floating overlay clearance
 * to [riffet.ui.page.LocalRiffetSnackbar] without recomposing the composer or timeline.
 */
@Composable
internal fun SnackbarClearance(height: Dp) {
    Box(Modifier.snackbarBottomBar(fixedHeight = height))
}

/** Leave the queue's controls in place. When progress would take a third row, share one
 * summary and keep the same cards accessible in the sheet. */
@Composable
internal fun SessionProgressDock(
    workflow: WorkflowRun?,
    goal: SessionGoal?,
    todos: List<TodoEntry>,
    hasQueue: Boolean,
    onWorkflow: () -> Unit,
) {
    if (workflow == null && goal == null && todos.isEmpty()) return
    val rows = (if (workflow != null) 1 else 0) + (if (goal != null) 1 else 0) +
        (if (todos.isNotEmpty()) 1 else 0) + (if (hasQueue) 1 else 0)
    val metrics = LocalInterfaceStyle.current.metrics
    var open by remember { mutableStateOf(false) }
    val cards: @Composable () -> Unit = {
        workflow?.let { WorkflowRunCard(it, onOpen = { open = false; onWorkflow() }) }
        goal?.let { GoalDock(it) }
        TodoDock(todos)
    }
    if (rows <= 2 && !open) {
        cards()
        return
    }
    val colors = LocalRiffetColors.current
    val waiting = remember(workflow) { !workflow?.waitingHumanSteps.isNullOrEmpty() }
    val blocked = goal?.status == "blocked"
    val completed = remember(todos) { todos.count { it.status == TodoStatus.COMPLETED } }
    val summary = listOfNotNull(
        if (waiting) stringResource(Res.string.wf_status_waiting)
        else if (workflow != null) pluralStringResource(Res.plurals.session_delegated_workflows_part, 1, 1) else null,
        if (goal != null && blocked) goalStatusLabel(goal) else if (goal != null) stringResource(Res.string.composer_goal) else null,
        if (todos.isNotEmpty()) stringResource(Res.string.composer_todos) + " $completed/${todos.size}" else null,
    ).joinToString(" · ")
    val shape = RoundedCornerShape(metrics.groupRadius)
    Row(
        Modifier.fillMaxWidth().heightIn(min = metrics.buttonHeight)
            .clip(shape).background(LocalRiffetSurfaces.current.card).cardEdge(shape)
            .clickable(role = Role.Button) { open = true }
            .padding(horizontal = metrics.controlInset),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
    ) {
        Icon(RiffetIcons.Layers, null, Modifier.size(metrics.smallIconSize), tint = if (waiting || blocked) colors.warning else colors.fg3)
        Text(summary, Modifier.weight(1f), style = LocalRiffetTypography.current.bodySmall, color = colors.fg,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
        Icon(RiffetIcons.ChevronRight, null, Modifier.size(metrics.smallIconSize), tint = colors.fg3)
    }
    if (open) PickerOverlay(title = stringResource(Res.string.session_details), onDismiss = { open = false }) {
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = SheetInset, vertical = metrics.controlInset),
            verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
        ) { cards() }
    }
}
