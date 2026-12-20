package riffet.ui.sessionlist

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.WorkItemSummary
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.TaskStatusIcon
import riffet.ui.design.WorkItemStatuses
import riffet.ui.design.taskStatusLabel
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.LocalPickerHost
import riffet.ui.pickers.OptionRow
import riffet.ui.pickers.PickerPage
import riffet.ui.pickers.PickerSheetFrame
import riffet.ui.pickers.SheetActionRow
import riffet.ui.pickers.sheetRowsFilled
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_task_status
import riffet_mobile.shared.generated.resources.timeline_task_number

/** One sheet row showing the task's current status and opening the status picker. */
@Composable
internal fun TaskStatusActionRow(
    task: WorkItemSummary,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val surfaces = LocalRiffetSurfaces.current
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val cutout = if (sheetRowsFilled) surfaces.card else surfaces.floating
    SheetActionRow(
        label = stringResource(Res.string.session_task_status),
        leading = { TaskStatusIcon(task.status, running = false, size = metrics.iconSize, background = cutout) },
        enabled = enabled,
        trailing = {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 3)) {
                Text(stringResource(taskStatusLabel(task.status)), style = typography.bodySmall, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Icon(RiffetIcons.ChevronRight, contentDescription = null, tint = colors.fg4, modifier = Modifier.size(metrics.smallIconSize))
            }
        },
        onClick = onClick,
    )
}

/**
 * Picks a task's status (`WorkItemStatus`), either as a sub-page of [SessionActionsSheet] (with [onBack])
 * or inside its own [TaskStatusSheet].
 */
@Composable
internal fun TaskStatusPickerPage(
    task: WorkItemSummary,
    onSelect: (String) -> Unit,
    onBack: (() -> Unit)? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val surfaces = LocalRiffetSurfaces.current
    val cutout = if (sheetRowsFilled) surfaces.card else surfaces.floating
    PickerPage(
        title = stringResource(Res.string.session_task_status),
        subtitle = stringResource(Res.string.timeline_task_number, task.number.toInt()),
        onBack = onBack,
    ) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).selectableGroup()) {
            WorkItemStatuses.forEach { status ->
                if (status == "watching") Spacer(Modifier.height(metrics.menuGroupGap * 2))
                OptionRow(
                    label = stringResource(taskStatusLabel(status)),
                    selected = task.status == status,
                    leading = {
                        TaskStatusIcon(
                            status = status,
                            running = false,
                            size = metrics.iconSize,
                            background = cutout,
                        )
                    },
                    onClick = { onSelect(status) },
                )
            }
            Spacer(Modifier.height(metrics.controlInset / 2))
        }
    }
}

/** Standalone bottom sheet for changing a conversation's linked task status. */
@Composable
internal fun TaskStatusSheet(
    task: WorkItemSummary,
    onSelect: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    PickerSheetFrame(onDismiss = onDismiss) {
        val host = LocalPickerHost.current
        TaskStatusPickerPage(
            task = task,
            onSelect = { status ->
                onSelect(status)
                host?.dismiss?.invoke()
            },
        )
    }
}
