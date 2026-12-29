package riffet.ui.sessionlist

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.TaskSubmission
import riffet.contracts.TaskSubmissionGroup
import riffet.contracts.WorkItemSummary
import riffet.shared.PreparedGroupUndo
import riffet.shared.RiffetApi
import riffet.shared.RiffetException
import riffet.shared.canUndo
import riffet.shared.prepareSubmissionUndo
import riffet.shared.taskSubmission
import riffet.ui.design.ConfirmDialog
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetButton
import riffet.ui.git.HistoryLoad
import riffet.ui.page.PaneFootnote
import riffet.ui.page.PaneRow
import riffet.ui.pickers.LocalPickerHost
import riffet.ui.pickers.PickerPage
import riffet.ui.pickers.PickerPages
import riffet.ui.pickers.PickerSheetFrame
import riffet.ui.pickers.SheetInset
import riffet.ui.settings.SettingsMessageBanner
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.timeline.DiffBlock
import riffet_mobile.shared.generated.resources.*

private sealed class TaskPage(val depth: Int) {
    data object Status : TaskPage(0)
    data object Delivery : TaskPage(1)
    data class Preview(val submission: TaskSubmission, val group: TaskSubmissionGroup) : TaskPage(2)
}

@Composable
internal fun TaskStatusSheet(
    task: WorkItemSummary,
    api: RiffetApi?,
    projectName: (String) -> String?,
    onSelect: (String) -> Unit,
    onDismiss: () -> Unit,
) = key(api, task.id) {
    var page by remember { mutableStateOf<TaskPage>(TaskPage.Status) }
    PickerSheetFrame(onDismiss = onDismiss) {
        val host = LocalPickerHost.current
        PickerPages(page, depth = { it.depth }) { shown ->
            when (shown) {
                TaskPage.Status -> TaskStatusPickerPage(
                    task = task,
                    onSelect = { status -> onSelect(status); host?.dismiss?.invoke() },
                    onDelivery = if (api != null) ({ page = TaskPage.Delivery }) else null,
                )
                TaskPage.Delivery -> if (api != null) PickerPage(
                    title = stringResource(Res.string.submission_title),
                    subtitle = stringResource(Res.string.timeline_task_number, task.number.toInt()),
                    onBack = { page = TaskPage.Status }, fullHeight = true,
                ) {
                    HistoryLoad(api, task.id, fallback = stringResource(Res.string.submission_unavailable), load = {
                        api.taskSubmission(task.id)
                    }) { submission ->
                        val inset = SheetInset
                        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = inset)) {
                            if (submission == null) {
                                item { PaneRow(title = stringResource(Res.string.submission_empty)) }
                            } else {
                                item { PaneFootnote(submission.summary) }
                                items(submission.evidence.fileGroups.orEmpty()) { group ->
                                    val canUndo = submission.canUndo(group)
                                    PaneRow(
                                        title = projectName(group.projectId) ?: group.projectId,
                                        subtitle = group.projectId.take(8),
                                        value = stringResource(if (canUndo) Res.string.git_file_history_preview_undo else Res.string.git_file_history_partial),
                                        enabled = canUndo,
                                        onClick = { page = TaskPage.Preview(submission, group) },
                                    )
                                }
                            }
                        }
                    }
                }
                is TaskPage.Preview -> if (api != null) {
                    val project = projectName(shown.group.projectId) ?: shown.group.projectId
                    PickerPage(
                        title = stringResource(Res.string.git_file_history_undo_preview), subtitle = project,
                        onBack = { page = TaskPage.Delivery }, fullHeight = true,
                    ) {
                        HistoryLoad(api, task.id, shown, fallback = stringResource(Res.string.git_file_history_preview_unavailable), load = {
                            api.prepareSubmissionUndo(task.id, shown.submission, shown.group)
                        }) { prepared ->
                            ConfirmSubmissionUndo(prepared, project)
                        }
                    }
                }
            }
        }
    }
}

/** A confirmation consumes the exact preview. Losing a receipt requires a fresh inspection. */
@Composable
private fun ConfirmSubmissionUndo(prepared: PreparedGroupUndo, project: String) {
    val scope = rememberCoroutineScope()
    val files = prepared.preview.files
    var confirming by remember(prepared) { mutableStateOf(false) }
    var sent by remember(prepared) { mutableStateOf(false) }
    var notice by remember(prepared) { mutableStateOf<Pair<String, SettingsNoticeKind>?>(null) }
    val undo = stringResource(Res.string.submission_undo)
    val inset = LocalInterfaceStyle.current.metrics
    Column(Modifier.fillMaxSize().padding(horizontal = SheetInset)) {
        LazyColumn(Modifier.weight(1f).fillMaxWidth()) {
            items(files, key = { it.path }) { file ->
                PaneRow(title = file.path.substringAfterLast('/'), subtitle = file.path.substringBeforeLast('/', "").ifBlank { null })
                DiffBlock(path = null, before = file.before, after = file.after, lineOffset = 0, trailingLines = 0, onOpenFile = { _, _ -> })
            }
        }
        notice?.let { (message, kind) -> SettingsMessageBanner(message, kind) }
        if (!sent) RiffetButton(
            text = undo, danger = true, modifier = Modifier.fillMaxWidth().padding(vertical = inset.controlInset),
            onClick = { confirming = true },
        )
    }
    if (confirming) {
        val unknown = stringResource(Res.string.git_file_history_undo_unknown)
        val undone = stringResource(Res.string.git_file_history_undone)
        val failed = stringResource(Res.string.git_file_history_undo_failed)
        ConfirmDialog(
            title = undo, confirmLabel = stringResource(Res.string.git_undo), danger = true, enabled = !sent,
            message = stringResource(Res.string.submission_confirm, project, files.size),
            onDismiss = { if (!sent) confirming = false },
            onConfirm = {
                if (!sent) {
                    sent = true
                    scope.launch {
                        notice = try {
                            if (prepared.confirm() == null) unknown to SettingsNoticeKind.WARNING
                            else undone to SettingsNoticeKind.SUCCESS
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (error: Exception) {
                            ((error as? RiffetException)?.message ?: failed) to SettingsNoticeKind.ERROR
                        }
                        confirming = false
                    }
                }
            },
        )
    }
}
