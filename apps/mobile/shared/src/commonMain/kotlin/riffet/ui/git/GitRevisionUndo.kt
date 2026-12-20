package riffet.ui.git

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.core.FileDiff
import riffet.core.FileDiffHunk
import riffet.shared.PreparedRevisionUndo
import riffet.shared.RevisionFileInspection
import riffet.shared.RiffetHttpException
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetButton
import riffet.ui.design.RiffetProgressIndicator
import riffet.ui.page.PaneRow
import riffet.ui.settings.SettingsMessageBanner
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.timeline.DiffBlock
import riffet_mobile.shared.generated.resources.*

@Composable
internal fun GitRevisionUndo(inspection: RevisionFileInspection, onClose: () -> Unit, onFinished: () -> Unit) {
    val metrics = LocalInterfaceStyle.current.metrics
    val scope = rememberCoroutineScope()
    val previewError = stringResource(Res.string.git_file_history_preview_unavailable)
    val unknown = stringResource(Res.string.git_file_history_undo_unknown)
    val undone = stringResource(Res.string.git_file_history_undone)
    val unrecorded = stringResource(Res.string.git_file_history_undone_unrecorded)
    val failed = stringResource(Res.string.git_file_history_undo_failed)
    val loaded by produceState<Result<PreparedRevisionUndo>?>(null, inspection) {
        value = try {
            Result.success(inspection.prepareUndo())
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            Result.failure(error)
        }
    }
    val prepared = loaded?.getOrNull()
    var applying by remember { mutableStateOf(false) }
    var sent by remember { mutableStateOf(false) }
    var previewReady by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf<Pair<String, SettingsNoticeKind>?>(null) }

    Column(Modifier.fillMaxSize().padding(horizontal = metrics.pageInset)) {
        PaneRow(title = stringResource(Res.string.git_file_history_undo_preview), subtitle = inspection.path)
        val loadError = loaded?.exceptionOrNull()
        if (loadError != null) SettingsMessageBanner((loadError as? RiffetHttpException)?.message ?: previewError, SettingsNoticeKind.ERROR)
        notice?.let { (message, kind) -> SettingsMessageBanner(message, kind) }
        Box(Modifier.weight(1f).fillMaxWidth()) {
            if (prepared != null) {
                val file = remember(prepared) {
                    val preview = prepared.preview
                    FileDiff(null, "modified", false, listOf(FileDiffHunk(preview.before, preview.after)))
                }
                DiffBlock(path = null, file = file, onOpenFile = { _, _ -> }, onDiffReady = { previewReady = true })
            } else if (loaded == null) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { RiffetProgressIndicator() }
            }
        }
        Row(
            Modifier.fillMaxWidth().padding(vertical = metrics.controlInset),
            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset, Alignment.End),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            RiffetButton(
                text = stringResource(if (sent) Res.string.details_dismiss else Res.string.git_cancel),
                enabled = !applying,
                onClick = onClose,
            )
            if (applying) RiffetProgressIndicator()
            else if (!sent && prepared != null) {
                RiffetButton(
                    text = stringResource(Res.string.git_undo),
                    enabled = previewReady,
                    danger = true,
                    onClick = {
                        if (previewReady && !sent) {
                            sent = true
                            applying = true
                            scope.launch {
                                try {
                                    val result = prepared.confirm()
                                    notice = when (result?.recorded) {
                                        true -> undone to SettingsNoticeKind.SUCCESS
                                        else -> if (result == null) unknown to SettingsNoticeKind.WARNING else unrecorded to SettingsNoticeKind.INFO
                                    }
                                    onFinished()
                                } catch (cancelled: CancellationException) {
                                    throw cancelled
                                } catch (error: Exception) {
                                    notice = ((error as? RiffetHttpException)?.message ?: failed) to SettingsNoticeKind.ERROR
                                } finally {
                                    applying = false
                                }
                            }
                        }
                    },
                )
            }
        }
    }
}
