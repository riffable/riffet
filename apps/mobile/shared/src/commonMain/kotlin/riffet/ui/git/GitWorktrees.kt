package riffet.ui.git

import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.WorktreeInfo
import riffet.ui.design.EmptyState
import riffet.ui.design.RiffetTextButton
import riffet.ui.design.Spinner
import riffet.ui.files.tildePath
import riffet.ui.icons.RiffetIcons
import riffet.ui.settings.EditPage
import riffet.ui.settings.SettingsActionRow
import riffet.ui.settings.SettingsGroup
import riffet.ui.settings.SettingsPage
import riffet.ui.settings.SettingsValueRow
import riffet_mobile.shared.generated.resources.*

@Composable
internal fun WorktreesTab(worktrees: List<WorktreeInfo>?, onOpen: (WorktreeInfo) -> Unit, onNew: () -> Unit) {
    when {
        worktrees == null -> CenteredBox { Spinner(size = 20.dp) }

        worktrees.isEmpty() -> EmptyState(stringResource(Res.string.git_no_worktrees), actions = { RiffetTextButton(onClick = onNew) { Text(stringResource(Res.string.gitp_new_worktree)) } })

        else -> LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 16.dp)) {
            itemsIndexed(worktrees, key = { _, it -> it.path }) { index, worktree ->
                val isCurrent = worktree.current == true
                GitListRow(
                    first = index == 0,
                    last = index == worktrees.lastIndex,
                    icon = RiffetIcons.Branch,
                    title = worktree.branch ?: stringResource(Res.string.git_detached_head),
                    subtitle = tildePath(worktree.path),
                    monoSubtitle = true,
                    active = isCurrent,
                    statusLabel = if (isCurrent) stringResource(Res.string.git_history_current) else null,
                    onClick = { onOpen(worktree) },
                )
            }
        }
    }
}

/** A worktree: where it is, Start here, and Remove at the bottom. */
@Composable
internal fun GitWorktreePage(
    path: String,
    state: GitPanelState,
    controller: GitPanelController,
    onOpenWorktree: ((String) -> Unit)?,
    onBack: () -> Unit,
) {
    val worktree = state.worktrees?.firstOrNull { it.path == path }
    val missing = worktree == null && state.worktrees != null
    LaunchedEffect(missing) { if (missing) onBack() }
    var confirm by remember { mutableStateOf(false) }
    var mergeOpen by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val detached = stringResource(Res.string.git_detached_head)
    // Merge is only offered for the registered worktree project this panel is itself opened on: the
    // merge endpoint takes that project's id, so a plain listed directory can never be merged by path.
    val ownProject = controller.project
    val worktreeRef = ownProject?.worktree
    val isSelfWorktree = worktree != null && ownProject != null &&
        (worktree.current == true || sameWorktreePath(worktree.path, ownProject.cwd))
    val canMerge = worktreeRef != null && isSelfWorktree
    val mergeLabel = stringResource(Res.string.gitwm_title_origin)

    SettingsPage(title = worktree?.let { it.branch ?: detached } ?: "", onBack = onBack, actions = { if (state.busy) riffet.ui.page.PageBarProgress() }) {
        GitErrorBanner(state.error)
        if (worktree != null) {
            SettingsGroup(title = "") {
                SettingsValueRow(stringResource(Res.string.gitp_branch), worktree.branch ?: detached, mono = true)
                SettingsValueRow(stringResource(Res.string.git_head), worktree.head.take(8), mono = true)
                SettingsValueRow(stringResource(Res.string.gitp_path), tildePath(worktree.path), mono = true)
            }
            if (canMerge) SettingsGroup(title = "") {
                SettingsActionRow(title = mergeLabel, enabled = !state.busy, onClick = { mergeOpen = true })
            }
            if (onOpenWorktree != null && worktree.bare != true) SettingsGroup(title = "") {
                SettingsActionRow(title = stringResource(Res.string.git_start_here), enabled = !state.busy, onClick = { onOpenWorktree(worktree.path) })
            }
            if (worktree.bare != true) SettingsGroup(title = "") {
                SettingsActionRow(title = stringResource(Res.string.gitp_remove_worktree), danger = true, enabled = !state.busy, onClick = { confirm = true })
            }
            if (confirm) GitConfirm(
                title = stringResource(Res.string.gitp_remove_worktree_title, worktree.branch ?: detached),
                message = stringResource(Res.string.git_remove_worktree_body),
                confirmLabel = stringResource(Res.string.git_remove),
                onConfirm = { confirm = false; controller.requestRemove(worktree); controller.confirmRemove() },
                onDismiss = { confirm = false },
            )
            if (mergeOpen && canMerge) GitWorktreeMergeDialog(
                api = controller.projectApi,
                worktreeProjectId = controller.projectId,
                originProjectId = worktreeRef.originProjectId,
                branch = worktreeRef.branch,
                onDismiss = { mergeOpen = false },
                onMerged = { result ->
                    if (result.removedWorktree == true) onBack()
                    else scope.launch {
                        controller.refreshWorktrees()
                        controller.refreshStatus()
                    }
                },
            )
        }
    }
}

private fun sameWorktreePath(a: String, b: String): Boolean =
    a.trimEnd('/') == b.trimEnd('/')

/** A new worktree: the branch it is on and, optionally, what it starts from. */
@Composable
internal fun GitNewWorktreePage(state: GitPanelState, controller: GitPanelController, onBack: () -> Unit) {
    var branch by remember { mutableStateOf("") }
    var base by remember { mutableStateOf("") }
    // The create call reports success while it is still busy refreshing the list, so the guard
    // would refuse an ordinary back; leave as a confirmed save instead.
    val pageBack = riffet.ui.page.LocalPageBack.current
    EditPage(
        title = stringResource(Res.string.gitp_new_worktree),
        onBack = onBack,
        dirty = branch.isNotBlank() || base.isNotBlank(),
        busy = state.busy,
        canSave = branch.isNotBlank(),
        saveLabel = stringResource(Res.string.git_create),
        onSave = { controller.createWorktree(branch, base) { pageBack?.leaveConfirmed() ?: onBack() } },
    ) {
        GitErrorBanner(state.error)
        SettingsGroup(title = stringResource(Res.string.git_new_branch)) {
            riffet.ui.design.GroupField(value = branch, onValueChange = { branch = it }, enabled = !state.busy, mono = true)
        }
        SettingsGroup(title = stringResource(Res.string.git_base_optional)) {
            riffet.ui.design.GroupField(value = base, onValueChange = { base = it }, enabled = !state.busy, mono = true)
        }
    }
}
