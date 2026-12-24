package riffet.ui.sessionlist

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.style.TextOverflow
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.Session
import riffet.contracts.SessionState
import riffet.contracts.WorkItemSummary
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.RiffetIconButton
import riffet.ui.design.taskStatusLabel
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.LocalPickerHost
import riffet.ui.pickers.PickerPages
import riffet.ui.pickers.PickerSheetFrame
import riffet.ui.pickers.RiffetMenuSeparator
import riffet.ui.pickers.SheetActionRow
import riffet.ui.pickers.SheetInset
import riffet.ui.session.backendName
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.*

/**
 * A conversation's actions, opened by a long press on its row (mobile.md §1.1「菜单与操作面板」): a
 * bottom sheet within one thumb's reach, not a popup anchored to the row. The header says which
 * conversation: its mark, the whole title, who runs it, where and when it last moved, and its task.
 * Then rename, pin, archive; delete stands apart at the end.
 */
@Composable
internal fun SessionActionsSheet(
    session: Session,
    /** The linked server the conversation lives on ("" for the entry server). */
    serverId: String = "",
    serverLabel: String?,
    task: WorkItemSummary?,
    projectName: String?,
    now: Long,
    onDismiss: () -> Unit,
    onRename: () -> Unit,
    onPin: (Boolean) -> Unit,
    onArchive: (Boolean) -> Unit,
    /** Updates the linked task's status; null when the session has no task or status edits are unavailable. */
    onTaskStatus: ((String) -> Unit)? = null,
    /** Opens the delete confirmation; null when the server cannot delete. */
    onDelete: (() -> Unit)?,
    deleteEnabled: Boolean,
) {
    PickerSheetFrame(onDismiss = onDismiss) {
        val host = LocalPickerHost.current
        val metrics = LocalInterfaceStyle.current.metrics
        val colors = LocalRiffetColors.current
        val typography = LocalRiffetTypography.current
        val surfaces = LocalRiffetSurfaces.current
        // Act first, then let the sheet slide away: the action never waits for the animation.
        val act: (() -> Unit) -> Unit = { action -> action(); host?.dismiss?.invoke() }
        val canEditTaskStatus = task != null && onTaskStatus != null
        var pickingTaskStatus by remember(session.id) { mutableStateOf(false) }
        val page = pickingTaskStatus && canEditTaskStatus
        PickerPages(page = page, depth = { if (it) 1 else 0 }) { showTaskStatus ->
            if (showTaskStatus && task != null && onTaskStatus != null) {
                TaskStatusPickerPage(
                    task = task,
                    onBack = { pickingTaskStatus = false },
                    onSelect = { status ->
                        act { if (status != task.status) onTaskStatus(status) }
                    },
                )
            } else Column(Modifier.fillMaxWidth()) {
                val running = session.state == SessionState.RUNNING || session.state == SessionState.STARTING || session.state == SessionState.CANCELLING
                val archived = session.archivedAt != null
                val pinned = session.pinnedAt != null
                val meta = listOfNotNull(riffet.ui.agents.agentName(session.agent, serverId), projectName, relativeTimeAgo(activityAt(session), now)).joinToString(" · ")
                // The sheet's header (mobile.md §2.5): the room the top corners take, then the object in the title's place,
                // its first line level with close in the header's one slot.
                val slot = metrics.barHeight - metrics.controlInset
                val density = LocalDensity.current
                val firstLine = with(density) { ((slot - typography.barTitle.lineHeight.toDp()) / 2).coerceAtLeast(0.dp) }
                val markTop = ((slot - metrics.iconSlot) / 2).coerceAtLeast(0.dp)
                Row(
                    Modifier.fillMaxWidth().padding(start = SheetInset, end = metrics.controlInset / 3, top = metrics.controlInset, bottom = metrics.controlInset / 2),
                    verticalAlignment = Alignment.Top,
                ) {
                    Column(Modifier.padding(top = markTop)) {
                        SessionMark(session, task, running, cutout = surfaces.floating, runningLabel = stringResource(Res.string.session_state_running), serverId = serverId)
                    }
                    Spacer(Modifier.width(metrics.controlInset))
                    Column(Modifier.weight(1f).padding(top = firstLine)) {
                        Text(session.shownTitle, style = typography.barTitle, color = colors.fg,
                            maxLines = 2, overflow = TextOverflow.Ellipsis)
                        if (serverLabel != null) Text(serverLabel, style = typography.subhead, color = colors.fg3)
                        Text(meta, style = typography.subhead, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(top = metrics.hairlineWidth * 2))
                        // Only show the task status line in the header when the editable action row below isn't shown.
                        if (task != null && onTaskStatus == null) Text(stringResource(Res.string.timeline_task_number, task.number.toInt()) + " · " + stringResource(taskStatusLabel(task.status)),
                            style = typography.subhead, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(top = metrics.hairlineWidth * 2))
                    }
                    RiffetIconButton(onClick = { host?.dismiss?.invoke() }, modifier = Modifier.size(slot)) {
                        Icon(RiffetIcons.Close, stringResource(Res.string.pickers_close), Modifier.size(metrics.iconSize), tint = colors.fg3)
                    }
                }
                Column(Modifier.weight(1f, fill = false).fillMaxWidth().verticalScroll(rememberScrollState())) {
                    if (task != null && onTaskStatus != null) {
                        TaskStatusActionRow(task = task, onClick = { pickingTaskStatus = true })
                    }
                    SheetActionRow(stringResource(Res.string.session_rename), RiffetIcons.Pencil, onClick = { act(onRename) })
                    SheetActionRow(
                        stringResource(if (pinned) Res.string.session_unpin else Res.string.session_pin),
                        if (pinned) RiffetIcons.PinOff else RiffetIcons.Pin,
                        onClick = { act { onPin(!pinned) } },
                    )
                    SheetActionRow(
                        stringResource(if (archived) Res.string.session_restore else Res.string.session_archive),
                        if (archived) RiffetIcons.ArchiveRestore else RiffetIcons.Archive,
                        onClick = { act { onArchive(!archived) } },
                    )
                    if (onDelete != null) {
                        RiffetMenuSeparator()
                        SheetActionRow(stringResource(Res.string.session_delete_menu), RiffetIcons.Trash, danger = true, enabled = deleteEnabled,
                            onClick = { act(onDelete) })
                    }
                    Spacer(Modifier.height(metrics.controlInset / 2))
                }
            }
        }
    }
}
