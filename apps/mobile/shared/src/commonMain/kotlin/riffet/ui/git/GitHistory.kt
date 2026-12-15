package riffet.ui.git

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.GitCommit
import riffet.contracts.GitRefKind
import riffet.contracts.GitRefLabel
import riffet.contracts.GitStatus
import riffet.ui.design.AlertDialog
import riffet.ui.design.ChipButton
import riffet.ui.design.ChipItem
import riffet.ui.design.ChipRow
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetTextButton
import riffet.ui.design.Spinner
import riffet.ui.design.surfaces
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.RiffetDropdownMenu
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.pickers.RiffetMenuSeparator
import riffet.ui.sessionlist.relativeTimeAgo
import riffet.ui.settings.SettingsField
import riffet.ui.theme.EmphasisWeight
import riffet.ui.theme.LocalPageActive
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.formatDateTime
import riffet.ui.timeline.platformNowMillis
import riffet_mobile.shared.generated.resources.*

private val HistoryRowHeight = 56.dp

/** The History tab: the branch menu and the Current / All filter in one strip, then the commit list with its graph. */
@Composable
internal fun GitHistoryTab(
    state: GitHistoryState,
    history: GitHistoryController,
    status: GitStatus?,
    onCheckOutRemote: () -> Unit,
    onNewBranch: () -> Unit = {},
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val busy = state.busy
    val refs = state.refs
    var menu by remember { mutableStateOf(false) }
    // Not a repository: the Changes tab says so; there is no history to show.
    val lanes = remember(state.rows) { (state.rows.maxOfOrNull { it.width } ?: 1).coerceIn(1, GitMaxLanes) }
    val now = remember(state.commits) { platformNowMillis() }

    Column(Modifier.fillMaxSize()) {
        ChipRow(
            items = listOf(ChipItem("current", stringResource(Res.string.git_history_current)), ChipItem("all", stringResource(Res.string.git_history_all))),
            selected = if (state.all) "all" else "current",
            onSelect = { history.setAll(it == "all") },
            leading = {
                Box {
                    ChipButton(
                        label = refs?.head ?: status?.branch ?: stringResource(Res.string.git_head),
                        active = false,
                        onClick = { if (!busy) menu = true },
                        icon = RiffetIcons.Branch,
                        expanded = menu,
                    )
                    RiffetDropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                        refs?.branches?.forEach { branch ->
                            RiffetMenuItem(
                                onClick = { menu = false; history.switchTo(branch.name) },
                                selected = branch.current == true,
                                showCheck = true,
                                enabled = branch.elsewhere != true,
                            ) { Text(branch.name, style = typography.row, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis) }
                        }
                        val inlineRemotes = if (refs != null && refs.remoteCount <= GIT_REMOTES_IN_MENU) refs.remotes.take(GIT_REMOTES_IN_MENU) else emptyList()
                        if (inlineRemotes.isNotEmpty() && !refs?.branches.isNullOrEmpty()) RiffetMenuSeparator()
                        inlineRemotes.forEach { remote ->
                            RiffetMenuItem(onClick = { menu = false; history.checkOutRemote(remote.name) }) {
                                Text(remote.name, style = typography.row, color = colors.fg2, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        }
                        if (!refs?.branches.isNullOrEmpty() || inlineRemotes.isNotEmpty()) RiffetMenuSeparator()
                        RiffetMenuItem(
                            text = stringResource(Res.string.gitp_new_branch),
                            enabled = !busy,
                            onClick = { menu = false; onNewBranch() },
                        )
                        if (refs != null && refs.remoteCount > GIT_REMOTES_IN_MENU) {
                            RiffetMenuItem(text = stringResource(Res.string.git_checkout_remote), enabled = !busy, onClick = { menu = false; onCheckOutRemote() })
                        }
                    }
                }
            },
        )

        when {
            !state.loaded -> Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) { Spinner(size = 20.dp) }

            state.commits.isEmpty() -> Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                Text(stringResource(Res.string.git_no_commits), style = typography.row, color = colors.fg3)
            }

            else -> {
                val list = rememberLazyListState()
                // The next page is read when the last rows come into view.
                val nearEnd by remember { derivedStateOf { list.layoutInfo.let { it.totalItemsCount > 0 && (it.visibleItemsInfo.lastOrNull()?.index ?: 0) >= it.totalItemsCount - 15 } } }
                LaunchedEffect(nearEnd, state.commits.size, state.more) { if (nearEnd) history.loadMore() }
                LazyColumn(
                    Modifier.weight(1f),
                    state = list,
                    contentPadding = PaddingValues(start = metrics.groupInset, end = metrics.groupInset, top = 4.dp, bottom = 16.dp),
                ) {
                    itemsIndexed(state.commits, key = { _, commit -> commit.hash }) { index, commit ->
                        GitCommitRow(
                            commit = commit,
                            graph = state.rows.getOrNull(index),
                            lanes = lanes,
                            now = now,
                            first = index == 0,
                            last = index == state.commits.lastIndex,
                            onOpen = { history.openCommit(commit.hash) },
                        )
                    }
                    if (state.loadingMore) item(key = "loading") {
                        Box(Modifier.fillMaxWidth().padding(vertical = 16.dp), contentAlignment = Alignment.Center) { Spinner(size = 16.dp) }
                    }
                }
            }
        }
    }
}

@Composable
private fun GitCommitRow(
    commit: GitCommit,
    graph: riffet.shared.GitGraphRow?,
    lanes: Int,
    now: Long,
    first: Boolean,
    last: Boolean,
    onOpen: () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val current = commit.refs.any { it.current == true || it.kind == GitRefKind.HEAD }
    val ago = relativeTimeAgo(commit.date, now)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .listCard(first, last)
            .clickable(role = Role.Button, onClick = onOpen)
            .height(HistoryRowHeight)
            .padding(start = 12.dp, end = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (graph != null) {
            GitGraphCell(graph, lanes, HistoryRowHeight, first = first, last = last, current = current)
        } else {
            Spacer(Modifier.width(GitLaneWidth * lanes))
        }
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                commit.refs.take(2).forEach { ref ->
                    GitRefChip(ref)
                    Spacer(Modifier.width(4.dp))
                }
                Text(commit.subject, style = typography.bodySmall, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            }
            Text(
                text = listOfNotNull(commit.author.takeIf { it.isNotEmpty() }, ago).joinToString(" · "),
                style = typography.caption,
                color = colors.fg3,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Spacer(Modifier.width(8.dp))
        Icon(RiffetIcons.ChevronRight, contentDescription = null, tint = colors.fg4, modifier = Modifier.size(metrics.smallIconSize))
    }
    if (!last) ListDivider(start = 12.dp + GitLaneWidth * lanes + 10.dp)
}

/** A name on a commit: the checked-out branch stands out, tags and remotes recede. */
@Composable
private fun GitRefChip(ref: GitRefLabel) {
    val colors = LocalRiffetColors.current
    val s = surfaces
    val typography = LocalRiffetTypography.current
    val emphasised = ref.current == true || ref.kind == GitRefKind.HEAD
    Text(
        text = ref.name,
        style = if (emphasised) typography.monoSmall.copy(fontWeight = EmphasisWeight) else typography.monoSmall,
        color = if (emphasised) s.selectedContent else colors.fg3,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier
            .clip(RoundedCornerShape(4.dp))
            .background(if (emphasised) s.selected else colors.bgMuted)
            .padding(horizontal = 5.dp, vertical = 1.dp),
    )
}

/** A commit as a page: its message, who and when, the hash, and the files it changed (Copy Hash and New Branch from Here are in the bar). */
@Composable
internal fun GitCommitPage(
    hash: String,
    state: GitHistoryState,
    onOpenDiff: (String) -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val detail = state.detail?.takeIf { it.hash == hash }

    if (detail == null) {
        Box(Modifier.fillMaxSize().padding(vertical = 40.dp), contentAlignment = Alignment.TopCenter) { Spinner(size = 20.dp) }
    } else {
        val total = detail.filesTotal
        LazyColumn(
            Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = metrics.groupInset, end = metrics.groupInset, top = 4.dp, bottom = 16.dp),
        ) {
            item(key = "header") {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .listCard(first = true, last = true)
                        .padding(horizontal = metrics.rowPadding, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(detail.subject, style = typography.row.copy(fontWeight = EmphasisWeight), color = colors.fg)
                    if (detail.body.isNotBlank()) Text(detail.body.trim(), style = typography.bodySmall, color = colors.fg2)
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = listOfNotNull(detail.author.takeIf { it.isNotEmpty() }, formatDateTime(detail.date)).joinToString(" · "),
                            style = typography.caption,
                            color = colors.fg3,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        Text(detail.hash.take(8), style = typography.monoSmall, color = colors.fg3, maxLines = 1)
                    }
                }
                Spacer(Modifier.height(12.dp))
            }
            itemsIndexed(detail.files, key = { _, file -> file.path }) { index, file ->
                GitFileRow(
                    path = file.path,
                    originalPath = file.originalPath,
                    letter = file.status.take(1).uppercase().ifEmpty { "M" },
                    added = file.added,
                    removed = file.removed,
                    first = index == 0,
                    last = index == detail.files.lastIndex,
                    onOpen = { onOpenDiff(file.path) },
                    copyable = true,
                    onDiscard = null,
                    trailing = {},
                )
            }
            if (total != null && total > detail.files.size) item(key = "total") {
                Text(
                    text = stringResource(Res.string.git_files_first, detail.files.size, total),
                    style = typography.caption,
                    color = colors.fg3,
                    modifier = Modifier.fillMaxWidth().padding(vertical = 12.dp),
                    textAlign = TextAlign.Center,
                )
            }
        }
    }
}

/** A dialog asking for one line of text; a blank answer is allowed only when [required] is false. */
@Composable
internal fun GitTextPrompt(title: String, placeholder: String, confirm: String, onConfirm: (String) -> Unit, onDismiss: () -> Unit, required: Boolean = true) {
    var text by remember { mutableStateOf("") }
    val pageActive = LocalPageActive.current
    if (pageActive) riffet.ui.page.PageBackHandler { onDismiss() }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = { SettingsField(value = text, onValueChange = { text = it }, placeholder = placeholder, mono = true) },
        confirmButton = { RiffetTextButton(enabled = !required || text.isNotBlank(), onClick = { onConfirm(text.trim()) }) { Text(confirm) } },
        dismissButton = { RiffetTextButton(onClick = onDismiss) { Text(stringResource(Res.string.git_cancel)) } },
    )
}
