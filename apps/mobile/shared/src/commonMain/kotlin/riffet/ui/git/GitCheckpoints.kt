package riffet.ui.git

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.Checkpoint
import riffet.contracts.CheckpointChangeKind
import riffet.ui.design.EmptyState
import riffet.ui.design.GroupRow
import riffet.ui.design.RiffetTextButton
import riffet.ui.design.Spinner
import riffet.ui.files.fileBasename
import riffet.ui.icons.RiffetIcons
import riffet.ui.settings.SettingsActionRow
import riffet.ui.settings.SettingsFootnote
import riffet.ui.settings.SettingsGroup
import riffet.ui.settings.SettingsPage
import riffet.ui.settings.SettingsValueRow
import riffet.ui.timeline.formatDateTime
import riffet_mobile.shared.generated.resources.*

@Composable
internal fun CheckpointsTab(checkpoints: List<Checkpoint>?, onOpen: (Checkpoint) -> Unit, onNew: () -> Unit) {
    when {
        checkpoints == null -> CenteredBox { Spinner(size = 20.dp) }

        checkpoints.isEmpty() -> EmptyState(stringResource(Res.string.git_no_checkpoints), actions = { RiffetTextButton(onClick = onNew) { Text(stringResource(Res.string.gitp_new_checkpoint)) } })

        else -> LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 16.dp)) {
            itemsIndexed(checkpoints, key = { _, it -> it.id }) { index, checkpoint ->
                val fileCount = gitFileCount(checkpoint.files.toInt())
                val excluded = checkpoint.excluded.takeIf { it.isNotEmpty() }?.let { stringResource(Res.string.git_excluded, it.size) }
                GitListRow(
                    first = index == 0,
                    last = index == checkpoints.lastIndex,
                    icon = RiffetIcons.Archive,
                    title = checkpoint.title,
                    subtitle = buildString {
                        formatDateTime(checkpoint.createdAt)?.let { append(it).append(" · ") }
                        append(fileCount)
                        if (excluded != null) append(" · ").append(excluded)
                    },
                    monoSubtitle = false,
                    onClick = { onOpen(checkpoint) },
                )
            }
        }
    }
}

/** A checkpoint: what it holds, what a restore would change, and Restore at the bottom. */
@Composable
internal fun GitCheckpointPage(id: String, state: GitPanelState, controller: GitPanelController, onBack: () -> Unit) {
    val checkpoint = state.checkpoints?.firstOrNull { it.id == id }
    val changes = state.changesByCheckpoint[id]
    val latest by rememberUpdatedState(state)
    val missing = checkpoint == null && state.checkpoints != null
    LaunchedEffect(missing) { if (missing) onBack() }
    // The list a restore is guarded by is read here, so the reader sees what the confirmation covers.
    LaunchedEffect(id, checkpoint != null, changes == null) {
        val target = checkpoint
        if (target != null && changes == null && latest.expandedCheckpoint != id) controller.toggleCheckpoint(target)
    }
    DisposableEffect(id) {
        onDispose {
            val open = latest.checkpoints?.firstOrNull { it.id == id }
            if (open != null && latest.expandedCheckpoint == id) controller.toggleCheckpoint(open)
        }
    }

    SettingsPage(title = checkpoint?.title ?: "", onBack = onBack, actions = { if (state.busy) riffet.ui.page.PageBarProgress() }) {
        GitErrorBanner(state.error)
        if (checkpoint != null) {
            SettingsGroup(title = "") {
                formatDateTime(checkpoint.createdAt)?.let { SettingsValueRow(stringResource(Res.string.gitp_created), it) }
                SettingsValueRow(stringResource(Res.string.gitp_files), gitFileCount(checkpoint.files.toInt()))
                if (checkpoint.excluded.isNotEmpty()) SettingsValueRow(stringResource(Res.string.gitp_excluded_label), "${checkpoint.excluded.size}")
            }
            SettingsGroup(title = stringResource(Res.string.gitp_changes_on_restore)) {
                when {
                    changes == null -> Box(Modifier.fillMaxWidth().padding(vertical = 16.dp), contentAlignment = Alignment.Center) { Spinner(size = 18.dp) }

                    changes.isEmpty() -> GroupRow(title = stringResource(Res.string.git_same_as_worktree))

                    else -> changes.take(GitChangeListCap).forEach { change ->
                        GroupRow(
                            title = fileBasename(change.path),
                            subtitle = change.path.substringBeforeLast('/', "").ifEmpty { null },
                            value = changeKindLabel(change.kind),
                        )
                    }
                }
            }
            if (changes != null && changes.size > GitChangeListCap) {
                SettingsFootnote(stringResource(Res.string.git_more_files, changes.size - GitChangeListCap))
            }
            SettingsGroup(title = "") {
                SettingsActionRow(
                    title = stringResource(Res.string.git_restore),
                    danger = true,
                    enabled = !state.busy && changes != null,
                    onClick = { controller.requestRestore(checkpoint) },
                )
            }
            state.pendingRestore?.takeIf { it.id == id }?.let { pending ->
                GitConfirm(
                    title = stringResource(Res.string.git_restore_title, pending.title),
                    message = stringResource(Res.string.git_restore_body),
                    confirmLabel = stringResource(Res.string.git_confirm_restore),
                    enabled = !state.busy,
                    onConfirm = controller::confirmRestore,
                    onDismiss = controller::cancelRestore,
                )
            }
        }
    }
}

private const val GitChangeListCap = 100

@Composable
private fun changeKindLabel(kind: CheckpointChangeKind): String = when (kind) {
    CheckpointChangeKind.ADDED -> stringResource(Res.string.git_change_added)
    CheckpointChangeKind.MODIFIED -> stringResource(Res.string.git_change_modified)
    CheckpointChangeKind.DELETED -> stringResource(Res.string.git_change_deleted)
}
