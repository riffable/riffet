package riffet.ui.git

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.jetbrains.compose.resources.getString
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.MergeResult
import riffet.shared.MergeBody
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.gitBranch
import riffet.shared.gitStatus
import riffet.shared.mergeWorktree
import riffet.ui.design.AlertDialog
import riffet.ui.design.RiffetSwitch
import riffet.ui.design.RiffetTextButton
import riffet.ui.design.RiffetTextField
import riffet.ui.design.SegmentedControl
import riffet.ui.design.Spinner
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.settings_load_failed_title
import riffet_mobile.shared.generated.resources.gitwm_conflict_hint
import riffet_mobile.shared.generated.resources.gitwm_conflict_title
import riffet_mobile.shared.generated.resources.gitwm_description
import riffet_mobile.shared.generated.resources.gitwm_done_merge
import riffet_mobile.shared.generated.resources.gitwm_done_nothing
import riffet_mobile.shared.generated.resources.gitwm_done_squash
import riffet_mobile.shared.generated.resources.gitwm_failed
import riffet_mobile.shared.generated.resources.gitwm_message
import riffet_mobile.shared.generated.resources.gitwm_message_merge_placeholder
import riffet_mobile.shared.generated.resources.gitwm_message_squash_placeholder
import riffet_mobile.shared.generated.resources.gitwm_merge
import riffet_mobile.shared.generated.resources.gitwm_more_files
import riffet_mobile.shared.generated.resources.gitwm_pending
import riffet_mobile.shared.generated.resources.gitwm_pending_hint
import riffet_mobile.shared.generated.resources.gitwm_pending_placeholder
import riffet_mobile.shared.generated.resources.gitwm_remove
import riffet_mobile.shared.generated.resources.gitwm_remove_hint
import riffet_mobile.shared.generated.resources.gitwm_strategy
import riffet_mobile.shared.generated.resources.gitwm_strategy_merge
import riffet_mobile.shared.generated.resources.gitwm_strategy_squash
import riffet_mobile.shared.generated.resources.gitwm_target_branch
import riffet_mobile.shared.generated.resources.gitwm_target_dirty
import riffet_mobile.shared.generated.resources.gitwm_title
import riffet_mobile.shared.generated.resources.gitwm_title_origin
import riffet_mobile.shared.generated.resources.git_cancel

/**
 * Merges a registered worktree project back into its origin, ported from `MergeDialog` in
 * `apps/web/src/app/panels/PublishSection.tsx`. The server owns every safety check: a dirty target,
 * an unfinished Git operation and a conflict all abort the merge and roll it back. This dialog only
 * collects the strategy, the optional messages and the removal switch, and presents the refusal.
 *
 * The caller must pass the worktree project's own id and the api selected for the server that owns
 * it; an arbitrary worktree directory has no merge endpoint.
 */
@Composable
internal fun GitWorktreeMergeDialog(
    api: RiffetApi,
    worktreeProjectId: String,
    originProjectId: String,
    branch: String,
    onDismiss: () -> Unit,
    onMerged: (MergeResult) -> Unit,
) {
    var strategy by remember { mutableStateOf(STRATEGY_SQUASH) }
    var message by remember { mutableStateOf("") }
    var pending by remember { mutableStateOf("") }
    var removeWorktree by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var dirty by remember { mutableStateOf(false) }
    var into by remember { mutableStateOf<String?>(null) }
    var conflicts by remember { mutableStateOf<List<String>?>(null) }
    var failure by remember { mutableStateOf<String?>(null) }

    val scope = rememberCoroutineScope()
    val snackbar = LocalRiffetSnackbar.current
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current

    LaunchedEffect(api, worktreeProjectId, originProjectId) {
        into = null
        failure = null
        try {
            val targetBranch = api.gitBranch(originProjectId).branch
            dirty = api.gitStatus(worktreeProjectId, fresh = true).entries.isNotEmpty()
            into = targetBranch
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Throwable) {
            failure = getString(Res.string.settings_load_failed_title)
        }
    }

    val targetFallback = stringResource(Res.string.gitwm_target_branch)
    val target = into ?: targetFallback
    val title = if (into != null) stringResource(Res.string.gitwm_title, into!!)
    else stringResource(Res.string.gitwm_title_origin)
    val description = stringResource(Res.string.gitwm_description, branch)
    val strategyLabel = stringResource(Res.string.gitwm_strategy)
    val squashLabel = stringResource(Res.string.gitwm_strategy_squash)
    val mergeLabel = stringResource(Res.string.gitwm_strategy_merge)
    val messageLabel = stringResource(Res.string.gitwm_message)
    val squashPlaceholder = stringResource(Res.string.gitwm_message_squash_placeholder, branch)
    val mergePlaceholder = stringResource(Res.string.gitwm_message_merge_placeholder, branch, target)
    val pendingLabel = stringResource(Res.string.gitwm_pending)
    val pendingHint = stringResource(Res.string.gitwm_pending_hint)
    val pendingPlaceholder = stringResource(Res.string.gitwm_pending_placeholder, branch)
    val removeTitle = stringResource(Res.string.gitwm_remove)
    val removeHint = stringResource(Res.string.gitwm_remove_hint)
    val mergeButton = stringResource(Res.string.gitwm_merge)
    val cancelLabel = stringResource(Res.string.git_cancel)
    val conflictTitle = stringResource(Res.string.gitwm_conflict_title)
    val conflictHint = stringResource(Res.string.gitwm_conflict_hint)

    fun submit() {
        if (busy || into == null) return
        busy = true
        conflicts = null
        failure = null
        scope.launch {
            try {
                val result = api.mergeWorktree(
                    worktreeProjectId,
                    MergeBody(
                        strategy = strategy,
                        message = message.trim().takeIf { it.isNotEmpty() },
                        // The server commits the worktree's pending changes first only when a message
                        // is given; an empty field falls back to the same WIP title the web uses.
                        commitPending = if (dirty) pending.trim().ifEmpty { "WIP on $branch" } else null,
                        removeWorktree = removeWorktree,
                    ),
                )
                val success = when {
                    !result.merged -> getString(Res.string.gitwm_done_nothing, result.into)
                    result.strategy == STRATEGY_SQUASH -> getString(Res.string.gitwm_done_squash, result.into)
                    else -> getString(Res.string.gitwm_done_merge, result.into)
                }
                snackbar?.show(success)
                onMerged(result)
                onDismiss()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                val paths = conflictPaths(error)
                if (paths != null) {
                    conflicts = paths
                } else if ((error as? RiffetHttpException)?.code == "MERGE_TARGET_DIRTY") {
                    failure = getString(Res.string.gitwm_target_dirty, target)
                } else {
                    failure = error.message?.takeIf { it.isNotBlank() } ?: getString(Res.string.gitwm_failed)
                }
            } finally {
                busy = false
            }
        }
    }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text(title) },
        confirmButton = {
            RiffetTextButton(onClick = { submit() }, enabled = !busy && into != null) {
                if (busy) Spinner(size = 18.dp) else Text(mergeButton)
            }
        },
        dismissButton = {
            RiffetTextButton(onClick = onDismiss, enabled = !busy) { Text(cancelLabel) }
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(description)

                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(strategyLabel, style = typography.caption, color = colors.fg3)
                    SegmentedControl(
                        options = listOf(squashLabel, mergeLabel),
                        selected = if (strategy == STRATEGY_SQUASH) 0 else 1,
                        onSelect = { strategy = if (it == 0) STRATEGY_SQUASH else STRATEGY_MERGE },
                        enabled = !busy,
                    )
                }

                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(messageLabel, style = typography.caption, color = colors.fg3)
                    RiffetTextField(
                        value = message,
                        onValueChange = { message = it },
                        placeholder = if (strategy == STRATEGY_SQUASH) squashPlaceholder else mergePlaceholder,
                        enabled = !busy,
                        singleLine = true,
                    )
                }

                if (dirty) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(pendingLabel, style = typography.caption, color = colors.fg3)
                        RiffetTextField(
                            value = pending,
                            onValueChange = { pending = it },
                            placeholder = pendingPlaceholder,
                            enabled = !busy,
                            singleLine = true,
                        )
                        Text(pendingHint, style = typography.caption, color = colors.fg3)
                    }
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(removeTitle, style = typography.label, color = colors.fg)
                        Text(removeHint, style = typography.caption, color = colors.fg3)
                    }
                    RiffetSwitch(checked = removeWorktree, onCheckedChange = { removeWorktree = it }, enabled = !busy)
                }

                val conflictList = conflicts
                if (conflictList != null) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(colors.danger.copy(alpha = 0.10f))
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(conflictTitle, style = typography.label, color = colors.danger)
                        Text(conflictHint, style = typography.caption, color = colors.fg2)
                        conflictList.take(CONFLICT_PATHS_SHOWN).forEach { path ->
                            Text(
                                path,
                                style = typography.monoSmall,
                                color = colors.fg2,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (conflictList.size > CONFLICT_PATHS_SHOWN) {
                            val more = stringResource(Res.string.gitwm_more_files, conflictList.size - CONFLICT_PATHS_SHOWN)
                            Text(more, style = typography.caption, color = colors.fg3)
                        }
                    }
                }

                failure?.let { Text(it, style = typography.caption, color = colors.danger) }
            }
        },
    )
}

/** The server lists the conflicting paths in `details.paths`; null means this is not a conflict refusal. */
private fun conflictPaths(error: Throwable): List<String>? {
    val http = error as? RiffetHttpException ?: return null
    if (http.code != "MERGE_CONFLICT") return null
    val details = http.details as? JsonObject ?: return emptyList()
    val paths = details["paths"] as? JsonArray ?: return emptyList()
    return paths.mapNotNull { element -> (element as? JsonPrimitive)?.content }
}

private const val STRATEGY_SQUASH = "squash"
private const val STRATEGY_MERGE = "merge"
private const val CONFLICT_PATHS_SHOWN = 8
