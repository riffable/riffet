package riffet.ui.git

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import kotlinx.coroutines.CancellationException
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.FileHistoryRevision
import riffet.core.FileDiff
import riffet.core.FileDiffHunk
import riffet.shared.RiffetApi
import riffet.shared.fileHistory
import riffet.shared.inspectRevisionFile
import riffet.shared.revisionFiles
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetProgressIndicator
import riffet.ui.design.RiffetButton
import riffet.ui.page.PageMoreAction
import riffet.ui.page.PaneRow
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.sessionlist.relativeTimeAgo
import riffet.ui.settings.SettingsMessageBanner
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.timeline.DiffBlock
import riffet.ui.timeline.platformNowMillis
import riffet_mobile.shared.generated.resources.*

@Composable
internal fun GitFileHistory(
    api: RiffetApi,
    projectId: String,
    base: FileHistoryRevision?,
    onBaseChange: (FileHistoryRevision?) -> Unit,
    onOpen: (FileHistoryRevision) -> Unit,
) {
    var cursor by rememberSaveable { mutableStateOf<String?>(null) }
    val inset = LocalInterfaceStyle.current.metrics.pageInset
    HistoryLoad(api, projectId, cursor, load = { api.fileHistory(projectId, cursor) }) { page ->
        val now = remember(page) { platformNowMillis() }
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = inset)) {
            if (base != null) item {
                PaneRow(
                    title = stringResource(Res.string.git_file_history_from, base.sequence),
                    value = stringResource(Res.string.git_file_history_clear),
                    onClick = { onBaseChange(null) },
                )
            }
            items(page.revisions, key = { it.id }) { revision ->
                PaneRow(
                    title = stringResource(Res.string.git_file_history_version, revision.sequence),
                    subtitle = relativeTimeAgo(revision.createdAt, now),
                    value = if (revision.complete) null else stringResource(Res.string.git_file_history_partial),
                    onClick = { onOpen(revision) },
                    trailing = {
                        PageMoreAction { close ->
                            RiffetMenuItem(text = stringResource(Res.string.git_file_history_set_base), onClick = { close(); onBaseChange(revision) })
                        }
                    },
                )
            }
            if (page.revisions.isEmpty()) item { PaneRow(title = stringResource(Res.string.git_file_history_empty)) }
            page.nextCursor?.let { next -> item {
                PaneRow(title = stringResource(Res.string.git_file_history_older), onClick = { cursor = next })
            } }
            if (cursor != null) item {
                PaneRow(title = stringResource(Res.string.git_file_history_newest), onClick = { cursor = null })
            }
        }
    }
}

@Composable
internal fun GitRevisionFiles(api: RiffetApi, projectId: String, revisionId: String, baseId: String?, onOpen: (String) -> Unit) {
    var cursor by rememberSaveable { mutableStateOf<String?>(null) }
    val inset = LocalInterfaceStyle.current.metrics.pageInset
    HistoryLoad(api, projectId, revisionId, baseId, cursor, load = { api.revisionFiles(projectId, revisionId, baseId, cursor) }) { page ->
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = inset)) {
            if (!page.complete) item { PaneRow(title = stringResource(Res.string.git_file_history_partial)) }
            items(page.files, key = { it.path }) { file ->
                PaneRow(title = file.path, subtitleMono = true, chevron = true, onClick = { onOpen(file.path) })
            }
            if (page.files.isEmpty() && page.complete) item { PaneRow(title = stringResource(Res.string.git_file_history_same)) }
            page.nextCursor?.let { next -> item {
                PaneRow(title = stringResource(Res.string.git_file_history_more_files), onClick = { cursor = next })
            } }
            if (cursor != null) item {
                PaneRow(title = stringResource(Res.string.git_file_history_first_page), onClick = { cursor = null })
            }
        }
    }
}

@Composable
internal fun GitRevisionDiff(api: RiffetApi, projectId: String, revisionId: String, baseId: String?, path: String) {
    val inset = LocalInterfaceStyle.current.metrics.pageInset
    HistoryLoad(api, projectId, revisionId, baseId, path, load = { api.inspectRevisionFile(projectId, revisionId, baseId, path) }) { inspection ->
        val diff = inspection.diff
        var previewing by remember(inspection) { mutableStateOf(false) }
        var undoFinished by remember(inspection) { mutableStateOf(false) }
        if (previewing) {
            GitRevisionUndo(inspection, onClose = { previewing = false }, onFinished = { undoFinished = true })
            return@HistoryLoad
        }
        Column(Modifier.fillMaxSize().padding(horizontal = inset)) {
            when {
                !diff.complete -> PaneRow(title = stringResource(Res.string.git_file_history_unavailable))
                diff.binary -> PaneRow(title = stringResource(Res.string.git_binary))
                else -> {
                    if (diff.gap) PaneRow(title = stringResource(Res.string.git_file_history_gap))
                    if (inspection.canPreviewUndo && !undoFinished) {
                        RiffetButton(
                            text = stringResource(Res.string.git_file_history_preview_undo),
                            onClick = { previewing = true },
                            modifier = Modifier.align(Alignment.End),
                        )
                    }
                    val file = remember(diff) {
                        FileDiff(null, diff.status, false, listOf(FileDiffHunk(diff.before.orEmpty(), diff.after.orEmpty())))
                    }
                    DiffBlock(path = null, file = file, onOpenFile = { _, _ -> })
                }
            }
        }
    }
}

@Composable
internal fun <T> HistoryLoad(
    vararg identity: Any?,
    fallback: String = stringResource(Res.string.git_file_history_unavailable),
    load: suspend () -> T,
    content: @Composable (T) -> Unit,
) {
    var retry by remember { mutableStateOf(0) }
    key(*identity, retry) {
        val result by produceState<Result<T>?>(null) {
            value = try {
                Result.success(load())
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                Result.failure(error)
            }
        }
        val current = result
        if (current == null) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { RiffetProgressIndicator() }
        } else {
            current.fold(
                onSuccess = { content(it) },
                onFailure = { error ->
                    val inset = LocalInterfaceStyle.current.metrics.pageInset
                    Column(Modifier.padding(horizontal = inset)) {
                        SettingsMessageBanner((error as? riffet.shared.RiffetException)?.message ?: fallback, SettingsNoticeKind.ERROR)
                        PaneRow(title = stringResource(Res.string.git_refresh), onClick = { retry++ })
                    }
                },
            )
        }
    }
}
