package riffet.ui.session

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.GitDeliveryPreviewFileRequest
import riffet.contracts.WorkflowAttempt
import riffet.contracts.WorkflowAttemptStatus
import riffet.contracts.WorkItemCommand
import riffet.contracts.WorkflowDeliveryList
import riffet.contracts.WorkflowRun
import riffet.contracts.WorkflowStatus
import riffet.core.FileDiff
import riffet.core.FileDiffHunk
import riffet.shared.RiffetApi
import riffet.shared.workflowDelivery
import riffet.shared.workflowDeliveryDiff
import riffet.shared.workflowMergePreview
import riffet.ui.design.GroupTitle
import riffet.ui.git.HistoryLoad
import riffet.ui.page.PaneRow
import riffet.ui.pickers.PickerPage
import riffet.ui.pickers.PickerPages
import riffet.ui.pickers.PickerSheetFrame
import riffet.ui.pickers.SheetInset
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.timeline.DiffBlock
import riffet_mobile.shared.generated.resources.*

private sealed class ReviewPage(val depth: Int) {
    data object Progress : ReviewPage(0)
    data object Runs : ReviewPage(1)
    data object Versions : ReviewPage(1)
    data class Files(val attemptId: String, val versionId: String, val baseId: String? = null) : ReviewPage(2)
    data class Preview(val files: Files) : ReviewPage(3)
    data class Diff(
        val files: Files, val path: String, val status: String,
        val preview: GitDeliveryPreviewFileRequest? = null,
    ) : ReviewPage(if (preview == null) 3 else 4)
}

private fun WorkflowRun.titleOf(attempt: WorkflowAttempt): String =
    plan.steps.find { it.id == attempt.stepId }?.title?.ifBlank { null } ?: attempt.stepId

/** A refresh may promote another run or replace a delivery. Never silently retarget a review. */
@Composable
internal fun WorkflowRunSheet(
    state: WorkflowSessionState,
    onOpenSession: (String) -> Boolean,
    onDismiss: () -> Unit,
) {
    val first = state.activeRun ?: return
    var runId by remember { mutableStateOf(first.id) }
    val run = state.runs.find { it.id == runId }
    var page by remember { mutableStateOf<ReviewPage>(ReviewPage.Progress) }
    val pages = rememberSaveableStateHolder()
    val overview = { page = ReviewPage.Progress }
    val versions = { page = ReviewPage.Versions }
    var missingSession by remember(page, runId) { mutableStateOf(false) }
    val open: (String) -> Unit = { missingSession = !onOpenSession(it) }
    PickerSheetFrame(onDismiss = onDismiss) {
        PickerPages(page, depth = { it.depth }) { shown ->
            when {
                shown == ReviewPage.Runs || run == null -> PickerPage(
                    title = stringResource(Res.string.wf_runs), fullHeight = true,
                    onBack = overview.takeIf { run != null },
                ) {
                    LazyColumn(contentPadding = PaddingValues(horizontal = SheetInset)) {
                        items(state.runs, key = { it.id }) { other ->
                            WorkflowRunCard(other, onOpen = { runId = other.id; overview() })
                        }
                    }
                }
                shown == ReviewPage.Progress -> pages.SaveableStateProvider(run.id) {
                    WorkflowProgressPage(
                        run, run.id in state.busyRunIds,
                        if (missingSession) stringResource(Res.string.wf_session_unavailable) else state.errors[run.id],
                        onAction = { missingSession = false; state.perform(run, it) },
                        onOpenSession = open,
                        onChooseRun = if (state.runs.size > 1) ({ page = ReviewPage.Runs }) else null,
                        onDeliveries = versions,
                    )
                }
                else -> {
                    val history = remember(run) { run.deliveryHistory() }
                    when (shown) {
                        ReviewPage.Versions -> pages.SaveableStateProvider("versions:" + run.id) {
                            PickerPage(stringResource(Res.string.wf_deliveries), onBack = overview, fullHeight = true) {
                                LazyColumn(contentPadding = PaddingValues(horizontal = SheetInset)) {
                                    if (history.isEmpty()) item { Unavailable() }
                                    items(history, key = { it.attempt.id + ":" + it.delivery.versionId }) { version ->
                                        val delivery = version.delivery
                                        PaneRow(
                                            title = run.titleOf(version.attempt),
                                            subtitle = delivery.versionId.take(8) + " · " + delivery.branch,
                                            value = when {
                                                !delivery.complete -> stringResource(Res.string.git_file_history_partial)
                                                version.readers.isNotEmpty() -> stringResource(Res.string.wf_read)
                                                version.onlyEarlierRead -> stringResource(Res.string.wf_earlier_read)
                                                else -> null
                                            },
                                            onClick = { page = ReviewPage.Files(version.attempt.id, delivery.versionId) },
                                        )
                                    }
                                }
                            }
                        }
                        is ReviewPage.Files -> pages.SaveableStateProvider(shown.toString()) {
                            PickerPage(
                                title = stringResource(Res.string.wf_deliveries),
                                subtitle = shown.range, onBack = versions, fullHeight = true,
                            ) {
                                Changes(state.api, run, history, shown, missingSession, open) { page = it }
                            }
                        }
                        is ReviewPage.Preview -> PickerPage(
                            title = stringResource(Res.string.wf_merge_preview),
                            subtitle = shown.files.versionId.take(8), onBack = { page = shown.files }, fullHeight = true,
                        ) {
                            MergePreview(state.api, run, history, shown.files) { page = it }
                        }
                        is ReviewPage.Diff -> PickerPage(
                            title = shown.path.substringAfterLast('/'),
                            subtitle = shown.preview?.let { it.targetBranch + " · " + it.targetHead.take(8) } ?: shown.files.range,
                            onBack = { page = if (shown.preview == null) shown.files else ReviewPage.Preview(shown.files) },
                            fullHeight = true,
                        ) {
                            VersionDiff(state.api, run, history, shown)
                        }
                        else -> Unit
                    }
                }
            }
        }
    }
}

private val ReviewPage.Files.range: String
    get() = listOfNotNull(baseId?.take(8), versionId.take(8)).joinToString(" → ")

private fun ReviewPage.Files.resolve(history: List<WorkflowVersion>): WorkflowVersion? {
    val version = history.find { it.delivery.versionId == versionId && it.attempt.id == attemptId } ?: return null
    if (baseId != null && history.none {
        it.delivery.versionId == baseId && it.delivery.base == version.delivery.base && it.attempt.stepId == version.attempt.stepId
    }) return null
    return version
}

@Composable
private fun Unavailable() {
    PaneRow(title = stringResource(Res.string.wf_delivery_unavailable), tone = LocalRiffetColors.current.danger)
}

@Composable
private fun ReaderRow(run: WorkflowRun, reader: WorkflowAttempt, versionId: String, open: (String) -> Unit) {
    val session = reader.sessionId.ifBlank { reader.sourceSessionId }
    PaneRow(
        title = run.titleOf(reader),
        subtitle = listOfNotNull(
            stringResource(Res.string.wf_read) + " " + versionId.take(8),
            if (reader.supersededAt != null) stringResource(Res.string.wf_superseded) else null,
            if (reader.reusedFrom != null) stringResource(Res.string.wf_reused) else null,
            reader.agent,
        ).joinToString(" · "),
        value = attemptStatusLabel(reader),
        onClick = session?.takeIf { it.isNotBlank() }?.let { id -> { open(id) } },
    )
}

@Composable
private fun Changes(
    api: RiffetApi, run: WorkflowRun, history: List<WorkflowVersion>, files: ReviewPage.Files,
    missingSession: Boolean, open: (String) -> Unit, navigate: (ReviewPage) -> Unit,
) {
    val current = files.resolve(history) ?: return Unavailable()
    val base = files.baseId?.let { id -> history.find { it.delivery.versionId == id } }
    var offset by rememberSaveable { mutableStateOf(0) }
    val inset = SheetInset
    DeliveryPageLoad(api, run, files, offset) { result, commands ->
        val complete = result.complete != false && result.delivery.complete && base?.delivery?.complete != false
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = inset)) {
            if (!complete) item { PaneRow(title = stringResource(Res.string.git_file_history_partial)) }
            if (current.onlyEarlierRead) item { PaneRow(title = stringResource(Res.string.wf_earlier_read)) }
            if (missingSession) item { PaneRow(title = stringResource(Res.string.wf_session_unavailable)) }
            for (version in listOfNotNull(base, current)) {
                items(version.readers) { ReaderRow(run, it, version.delivery.versionId, open) }
            }
            val previous = current.previous
            val read = current.lastRead
            if (read != null && read.versionId != files.baseId) item {
                PaneRow(
                    title = stringResource(Res.string.wf_compare_read), value = read.versionId.take(8),
                    onClick = { navigate(files.copy(baseId = read.versionId)) },
                )
            }
            if (previous != null && previous != read && previous.versionId != files.baseId) item {
                PaneRow(
                    title = stringResource(Res.string.wf_compare_previous), value = previous.versionId.take(8),
                    onClick = { navigate(files.copy(baseId = previous.versionId)) },
                )
            }
            if (base != null) item {
                PaneRow(title = stringResource(Res.string.wf_compare_start), value = current.delivery.base.take(8),
                    onClick = { navigate(files.copy(baseId = null)) })
            }
            if (base == null && current.canPreview(run)) item {
                PaneRow(title = stringResource(Res.string.wf_merge_preview), chevron = true, onClick = { navigate(ReviewPage.Preview(files)) })
            }
            if (commands.isNotEmpty()) {
                item { GroupTitle(stringResource(Res.string.wf_commands)) }
                items(commands) { command ->
                    PaneRow(
                        title = command.command,
                        value = command.exitCode?.let { stringResource(Res.string.term_history_exit_code, it) }
                            ?: when (command.result) {
                                "ok" -> stringResource(Res.string.wf_status_completed)
                                "failed" -> stringResource(Res.string.wf_status_failed)
                                else -> stringResource(Res.string.settings_unknown)
                            },
                        tone = if (command.result == "failed") LocalRiffetColors.current.danger else null,
                        onClick = { open(command.sessionId) },
                    )
                }
                item { GroupTitle(stringResource(Res.string.timeline_changed_files)) }
            }
            if (result.total == 0L && complete) item { PaneRow(title = stringResource(Res.string.git_file_history_same)) }
            items(result.files, key = { it.path }) { file ->
                PaneRow(
                    title = file.path.substringAfterLast('/'), subtitle = file.path.substringBeforeLast('/', "").ifBlank { null },
                    value = when {
                        file.complete == false -> stringResource(Res.string.git_file_history_partial)
                        file.binary == true -> stringResource(Res.string.git_binary)
                        else -> changeCounts(file.added, file.removed)
                    },
                    onClick = { navigate(ReviewPage.Diff(files, file.path, file.status)) },
                )
            }
            val next = offset + result.files.size
            if (next < result.total && next > offset) item {
                PaneRow(title = stringResource(Res.string.git_file_history_more_files), onClick = { offset = next })
            }
            if (offset > 0) item {
                PaneRow(title = stringResource(Res.string.git_file_history_first_page), onClick = { offset = 0 })
            }
        }
    }
}

/** Command evidence is returned only on page one. Retain it for this range, never across versions. */
@Composable
private fun DeliveryPageLoad(
    api: RiffetApi, run: WorkflowRun, files: ReviewPage.Files, offset: Int,
    content: @Composable (WorkflowDeliveryList, List<WorkItemCommand>) -> Unit,
) {
    val fallback = stringResource(Res.string.wf_delivery_unavailable)
    suspend fun load(start: Int) =
        api.workflowDelivery(run.projectId, run.id, files.attemptId, files.versionId, start, files.baseId)
    HistoryLoad(api, run.projectId, run.id, files, fallback = fallback, load = { load(0) }) { first ->
        if (first.delivery.versionId != files.versionId) return@HistoryLoad Unavailable()
        val commands = first.commands.orEmpty()
        if (offset == 0) content(first, commands)
        else HistoryLoad(offset, fallback = fallback, load = { load(offset) }) { more ->
            if (more.delivery.versionId == files.versionId) content(more, commands) else Unavailable()
        }
    }
}

private fun changeCounts(added: Long?, removed: Long?): String? =
    if (added == null && removed == null) null else "+${added ?: 0} −${removed ?: 0}"

private fun WorkflowVersion.canPreview(run: WorkflowRun) =
    delivery.complete && attempt.delivery?.versionId == delivery.versionId && attempt.reusedFrom == null &&
        attempt.status == WorkflowAttemptStatus.COMPLETED && attempt.supersededAt == null && run.status != WorkflowStatus.CANCELLED

@Composable
private fun MergePreview(
    api: RiffetApi, run: WorkflowRun, history: List<WorkflowVersion>, files: ReviewPage.Files,
    navigate: (ReviewPage) -> Unit,
) {
    val version = files.resolve(history)?.takeIf { it.canPreview(run) } ?: return Unavailable()
    HistoryLoad(api, run.projectId, run.id, files, fallback = stringResource(Res.string.wf_delivery_unavailable), load = {
        api.workflowMergePreview(run.projectId, run.id, files.attemptId, files.versionId, "merge", version.delivery.pending)
    }) { result ->
        if (result.versionId != files.versionId) return@HistoryLoad Unavailable()
        val tree = result.resultTree
        val inset = SheetInset
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = inset)) {
            item { PaneRow(title = result.targetBranch, value = result.targetHead.take(8)) }
            if (version.onlyEarlierRead) item { PaneRow(title = stringResource(Res.string.wf_earlier_read)) }
            if (result.conflicts.isNotEmpty()) {
                items(result.conflicts) { path ->
                    PaneRow(title = path, value = stringResource(Res.string.gitpr_conflicts), tone = LocalRiffetColors.current.danger)
                }
            } else if (tree == null) {
                item { Unavailable() }
            } else {
                if (result.filesTotal > result.files.size) item {
                    PaneRow(title = stringResource(Res.string.git_files_first, result.files.size, result.filesTotal.toInt()))
                }
                if (result.filesTotal == 0L) item { PaneRow(title = stringResource(Res.string.git_file_history_same)) }
                items(result.files, key = { it.path }) { file ->
                    PaneRow(
                        title = file.path.substringAfterLast('/'), subtitle = file.path.substringBeforeLast('/', "").ifBlank { null },
                        value = changeCounts(file.added, file.removed),
                        onClick = {
                            val target = GitDeliveryPreviewFileRequest(file.path, result.targetBranch, result.targetHead, tree)
                            navigate(ReviewPage.Diff(files, file.path, file.status, target))
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun VersionDiff(api: RiffetApi, run: WorkflowRun, history: List<WorkflowVersion>, page: ReviewPage.Diff) {
    val files = page.files
    val version = files.resolve(history) ?: return Unavailable()
    val fallback = stringResource(Res.string.wf_delivery_unavailable)
    val target = page.preview
    Column(Modifier.fillMaxSize().padding(horizontal = SheetInset)) {
        if (target == null) {
            HistoryLoad(api, run.projectId, run.id, page, fallback = fallback, load = {
                api.workflowDeliveryDiff(run.projectId, run.id, files.attemptId, files.versionId, page.path, files.baseId)
            }) { file ->
                when {
                    file.path != page.path || file.complete == false -> Unavailable()
                    file.binary -> PaneRow(title = stringResource(Res.string.git_binary))
                    else -> ReadOnlyDiff(page.status, file.before, file.after)
                }
            }
        } else if (version.canPreview(run)) {
            HistoryLoad(api, run.projectId, run.id, page, fallback = fallback, load = {
                api.workflowMergePreview(run.projectId, run.id, files.attemptId, files.versionId, "merge", version.delivery.pending, target)
            }) { preview ->
                val file = preview.fileDiff
                when {
                    preview.versionId != files.versionId || preview.targetHead != target.targetHead ||
                        preview.targetBranch != target.targetBranch || preview.resultTree != target.resultTree ||
                        file == null || file.path != page.path -> Unavailable()
                    file.kind == "binary" -> PaneRow(title = stringResource(Res.string.git_binary))
                    file.kind == "too-large" -> PaneRow(title = stringResource(Res.string.git_diff_truncated))
                    file.kind == "text" -> ReadOnlyDiff(page.status, file.before, file.after)
                    else -> Unavailable()
                }
            }
        } else Unavailable()
    }
}

@Composable
private fun ReadOnlyDiff(status: String, before: String?, after: String?) {
    if (before == null && after == null) return Unavailable()
    val file = remember(status, before, after) {
        FileDiff(null, status, false, listOf(FileDiffHunk(before.orEmpty(), after.orEmpty())))
    }
    DiffBlock(path = null, file = file, onOpenFile = { _, _ -> })
}
