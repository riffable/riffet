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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.GitDiff
import riffet.contracts.GitLineChange
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.Spinner
import riffet.ui.design.surfaces
import riffet.ui.files.gitStaged
import riffet.ui.files.gitUnstaged
import riffet.ui.files.tildePath
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.settings.SettingsMessageBanner
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.theme.EmphasisWeight
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.CodeBlock
import riffet.ui.timeline.DiffBlock
import riffet_mobile.shared.generated.resources.*

private val HunkHeaderRegex = Regex("""^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)""")

private sealed interface DiffDisplayRow {
    data class Hunk(val range: String, val context: String, val change: GitLineChange?) : DiffDisplayRow
    data class ChunkActions(val change: GitLineChange, val label: String) : DiffDisplayRow
    data class Line(val sign: Char, val text: String, val oldLine: Int?, val newLine: Int?) : DiffDisplayRow
}

private data class PreparedPatch(
    val rows: List<DiffDisplayRow>,
    val added: Int,
    val removed: Int,
    val maxLineNumber: Int,
)

private fun preparePatch(raw: List<GitPatchRow>): PreparedPatch {
    if (raw.isEmpty()) return PreparedPatch(emptyList(), 0, 0, 0)
    val out = ArrayList<DiffDisplayRow>(raw.size)
    var added = 0
    var removed = 0
    var maxLine = 0
    var i = 0
    while (i < raw.size) {
        val start = i
        if (raw[i] is GitPatchRow.Hunk) i++
        while (i < raw.size && raw[i] !is GitPatchRow.Hunk) i++
        val segment = raw.subList(start, i)
        val hunk = segment.firstOrNull() as? GitPatchRow.Hunk
        val match = hunk?.let { HunkHeaderRegex.find(it.text) }
        var oldNo = match?.groupValues?.get(1)?.toIntOrNull() ?: -1
        var newNo = match?.groupValues?.get(3)?.toIntOrNull() ?: -1

        var singleChange: GitLineChange? = null
        var actionCount = 0
        for (item in segment) {
            if (item is GitPatchRow.Actions) {
                actionCount++
                singleChange = item.change
            }
        }
        val tuckIntoHunk = hunk != null && actionCount == 1
        if (hunk != null) {
            val range = if (match != null) {
                val oldStart = match.groupValues[1]
                val oldCount = match.groupValues[2]
                val newStart = match.groupValues[3]
                val newCount = match.groupValues[4]
                val oldPart = if (oldCount.isEmpty()) oldStart else "$oldStart,$oldCount"
                val newPart = if (newCount.isEmpty()) newStart else "$newStart,$newCount"
                "@@ -$oldPart +$newPart @@"
            } else {
                hunk.text
            }
            val context = match?.groupValues?.get(5)?.trim().orEmpty()
            out += DiffDisplayRow.Hunk(range, context, if (tuckIntoHunk) singleChange else null)
        }
        for (item in segment) {
            when (item) {
                is GitPatchRow.Hunk -> Unit
                is GitPatchRow.Actions -> if (!tuckIntoHunk) {
                    out += DiffDisplayRow.ChunkActions(item.change, formatChunkRange(item.change))
                }
                is GitPatchRow.Line -> {
                    val o: Int?
                    val n: Int?
                    when (item.sign) {
                        '+' -> {
                            o = null
                            n = if (newNo >= 0) newNo++ else null
                            added++
                        }
                        '-' -> {
                            o = if (oldNo >= 0) oldNo++ else null
                            n = null
                            removed++
                        }
                        '\\' -> {
                            o = null
                            n = null
                        }
                        else -> {
                            o = if (oldNo >= 0) oldNo++ else null
                            n = if (newNo >= 0) newNo++ else null
                        }
                    }
                    if (o != null && o > maxLine) maxLine = o
                    if (n != null && n > maxLine) maxLine = n
                    out += DiffDisplayRow.Line(item.sign, item.text, o, n)
                }
            }
        }
    }
    return PreparedPatch(out, added, removed, maxLine)
}

private fun formatChunkRange(change: GitLineChange): String {
    val afterStart = change.after.getOrNull(0)
    val afterEnd = change.after.getOrNull(1)
    if (afterStart != null && afterEnd != null && afterEnd > afterStart) {
        val first = afterStart + 1
        return if (afterEnd == first) "L$first" else "L$first–$afterEnd"
    }
    val beforeStart = change.before.getOrNull(0)
    val beforeEnd = change.before.getOrNull(1)
    if (beforeStart != null && beforeEnd != null && beforeEnd > beforeStart) {
        val first = beforeStart + 1
        return if (beforeEnd == first) "L$first" else "L$first–$beforeEnd"
    }
    return ""
}

/** A file's diff as a page: a compact metadata/action bar and the changed runs with inline hunk actions. */
@Composable
internal fun GitDiffPage(
    target: GitDiffTarget,
    state: GitPanelState,
    controller: GitPanelController,
    onOpenFile: ((String, Int?) -> Unit)?,
    reviewStore: GitReviewStore? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val s = surfaces
    val typography = LocalRiffetTypography.current
    val busy = state.busy
    val diff = state.diff
    // The file's side the status says it has; the target's own copy is as old as the page.
    val entry = target.entry?.let { opened -> state.status?.entries?.firstOrNull { it.path == opened.path } ?: opened }
    val staged = state.diffStaged
    val both = entry != null && gitStaged(entry) && entry.worktree != " "
    val rawRows = state.diffRows.orEmpty()
    val prepared = remember(rawRows) { preparePatch(rawRows) }
    val added = if (rawRows.isNotEmpty()) prepared.added.toLong() else entry?.added
    val removed = if (rawRows.isNotEmpty()) prepared.removed.toLong() else entry?.removed

    // Inline review belongs to the working tree's own changes; base/commit comparisons are read-only.
    val reviewEnabled = reviewStore != null && target.entry != null && target.base == null && target.commit == null
    var editorTarget by remember { mutableStateOf<GitReviewTarget?>(null) }
    var reviewListOpen by remember { mutableStateOf(false) }
    val reviewScope = rememberCoroutineScope()
    val snackbar = LocalRiffetSnackbar.current
    val reviewCount = reviewStore?.drafts?.size ?: 0
    val reviewSentText = stringResource(
        if (reviewCount == 1) Res.string.git_review_sent_one else Res.string.git_review_sent_other,
        reviewCount.coerceAtLeast(1),
    )
    val reviewFailedText = stringResource(Res.string.git_review_send_failed)
    val openReviewEditor: (String, Int, String) -> Unit = { path, line, quote ->
        val store = reviewStore
        if (store != null) {
            val existing = store.draftAt(path, line, quote)
            editorTarget = GitReviewTarget(path, line, quote, existing?.id, existing?.body ?: "")
        }
    }
    val sendReviews: () -> Unit = {
        val store = reviewStore
        val sessionId = controller.sessionId
        if (store != null && sessionId != null && !store.sending) {
            reviewScope.launch {
                val sent = store.send(controller.projectApi, sessionId, reviewFailedText)
                if (sent) snackbar?.show(reviewSentText)
            }
        }
    }

    val statsText = buildAnnotatedString {
        if (added != null && added > 0) withStyle(SpanStyle(color = colors.success)) { append("+$added") }
        if (removed != null && removed > 0) {
            if (length > 0) append(" ")
            withStyle(SpanStyle(color = colors.danger)) { append("−$removed") }
        }
    }

    Column(Modifier.fillMaxSize()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (both) {
                CompactSideSwitch(
                    staged = staged,
                    onSelect = controller::showDiffSide,
                )
                Spacer(Modifier.weight(1f))
            } else {
                Text(
                    text = tildePath(target.path),
                    style = typography.monoSmall,
                    color = colors.fg3,
                    maxLines = 1,
                    overflow = TextOverflow.StartEllipsis,
                    modifier = Modifier.weight(1f),
                )
            }
            if (statsText.isNotEmpty()) {
                Text(
                    text = statsText,
                    style = typography.monoSmall.copy(fontFeatureSettings = "tnum"),
                    maxLines = 1,
                )
            }
            if (entry != null && !staged && gitUnstaged(entry)) {
                DiffChipAction(
                    label = stringResource(Res.string.git_stage),
                    onClick = { controller.stage(listOf(entry.path)) },
                    enabled = !busy,
                    prominent = true,
                )
            }
            if (entry != null && staged && gitStaged(entry)) {
                DiffChipAction(
                    label = stringResource(Res.string.git_unstage),
                    onClick = { controller.unstage(listOf(entry.path)) },
                    enabled = !busy,
                    prominent = true,
                )
            }
        }
        Box(Modifier.fillMaxWidth().height(metrics.hairlineWidth).background(s.hairline))
        when {
            diff == null && state.diffLoading -> Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) { Spinner(size = 20.dp) }
            diff == null -> Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                Text(stringResource(Res.string.git_diff_failed), style = typography.row, color = colors.fg3)
            }
            else -> Box(Modifier.weight(1f).fillMaxWidth()) {
                DiffBody(
                    diff = diff,
                    prepared = prepared,
                    staged = staged,
                    busy = busy,
                    onChunk = controller::applyChunk,
                    onOpenFile = onOpenFile,
                    reviewStore = reviewStore,
                    reviewEnabled = reviewEnabled,
                    onOpenEditor = openReviewEditor,
                )
            }
        }
        GitReviewBar(
            store = reviewStore,
            sessionId = controller.sessionId,
            onOpenList = { reviewListOpen = true },
            onSend = sendReviews,
        )
    }

    editorTarget?.let { target ->
        GitReviewEditorDialog(
            target = target,
            onSave = { body ->
                reviewStore?.upsert(target, body)
                editorTarget = null
            },
            onDismiss = { editorTarget = null },
        )
    }
    if (reviewListOpen && reviewStore != null) {
        GitReviewListDialog(
            store = reviewStore,
            onEdit = { draft ->
                reviewListOpen = false
                editorTarget = GitReviewTarget(draft.path, draft.line, draft.quote, draft.id, draft.body)
            },
            onDismiss = { reviewListOpen = false },
        )
    }
}

@Composable
private fun CompactSideSwitch(
    staged: Boolean,
    onSelect: (Boolean) -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val s = surfaces
    val typography = LocalRiffetTypography.current
    val trackShape = RoundedCornerShape(metrics.controlRadius)
    val pillShape = RoundedCornerShape((metrics.controlRadius - 2.dp).coerceAtLeast(4.dp))
    Row(
        modifier = Modifier
            .clip(trackShape)
            .background(s.press)
            .padding(2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        val options = listOf(false to stringResource(Res.string.git_diff_unstaged), true to stringResource(Res.string.git_diff_staged))
        options.forEach { (isStaged, label) ->
            val selected = staged == isStaged
            Box(
                modifier = Modifier
                    .minimumInteractiveComponentSize()
                    .heightIn(min = 28.dp)
                    .clip(pillShape)
                    .background(if (selected) s.floating else Color.Transparent)
                    .clickable(role = Role.Tab) { onSelect(isStaged) }
                    .padding(horizontal = 10.dp, vertical = 4.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = label,
                    style = if (selected) typography.caption.copy(fontWeight = EmphasisWeight) else typography.caption,
                    color = if (selected) colors.fg else colors.fg3,
                    maxLines = 1,
                )
            }
        }
    }
}

@Composable
private fun DiffChipAction(
    label: String,
    onClick: () -> Unit,
    enabled: Boolean,
    danger: Boolean = false,
    prominent: Boolean = false,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val s = surfaces
    val typography = LocalRiffetTypography.current
    val shape = RoundedCornerShape(metrics.selectionRadius)
    val background = when {
        !enabled -> s.press.copy(alpha = 0.5f)
        danger -> colors.dangerSoft
        prominent -> s.selected
        else -> s.press
    }
    val foreground = when {
        !enabled -> s.disabledContent
        danger -> colors.danger
        prominent -> s.selectedContent
        else -> colors.fg
    }
    Box(
        modifier = Modifier
            .minimumInteractiveComponentSize()
            .heightIn(min = 32.dp)
            .clip(shape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(vertical = 2.dp),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .heightIn(min = 26.dp)
                .clip(shape)
                .background(background)
                .padding(horizontal = 10.dp, vertical = 3.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = label,
                style = typography.caption.copy(fontWeight = EmphasisWeight),
                color = foreground,
                maxLines = 1,
            )
        }
    }
}

@Composable
private fun DiffBody(
    diff: GitDiff,
    prepared: PreparedPatch,
    staged: Boolean,
    busy: Boolean,
    onChunk: (action: String, change: GitLineChange) -> Unit,
    onOpenFile: ((String, Int?) -> Unit)?,
    reviewStore: GitReviewStore?,
    reviewEnabled: Boolean,
    onOpenEditor: (path: String, line: Int, quote: String) -> Unit,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current

    when {
        diff.binary -> Column(Modifier.fillMaxSize().padding(horizontal = 12.dp, vertical = 8.dp)) {
            Text(stringResource(Res.string.git_binary), style = typography.caption, color = colors.fg3)
            Spacer(Modifier.height(6.dp))
            CodeBlock(text = diff.patch.ifBlank { stringResource(Res.string.git_binary) })
        }

        // A server that sent no patch still has the two sides to compare.
        prepared.rows.isEmpty() -> Column(Modifier.fillMaxSize().padding(horizontal = 12.dp, vertical = 8.dp)) {
            if (diff.truncated == true) {
                SettingsMessageBanner(stringResource(Res.string.git_diff_truncated), SettingsNoticeKind.INFO)
                Spacer(Modifier.height(8.dp))
            }
            DiffBlock(
                path = null,
                before = diff.before,
                after = diff.after,
                lineOffset = 0,
                trailingLines = 0,
                onOpenFile = { path, line -> onOpenFile?.invoke(path, line) },
            )
        }

        else -> {
            // Kept across a reload after a stage or a discard: the list is the same instance, so its scroll stays.
            val list = rememberLazyListState()
            val hasNumbers = prepared.maxLineNumber > 0
            val digits = prepared.maxLineNumber.toString().length.coerceAtLeast(2)
            val fontScale = LocalDensity.current.fontScale.coerceAtLeast(1f)
            val numColWidth = ((digits * 7 + 6).dp * fontScale)
            LazyColumn(Modifier.fillMaxSize(), state = list, contentPadding = PaddingValues(bottom = 20.dp)) {
                if (diff.truncated == true) item(key = "truncated") {
                    Box(Modifier.padding(horizontal = 12.dp, vertical = 6.dp)) {
                        SettingsMessageBanner(stringResource(Res.string.git_diff_truncated), SettingsNoticeKind.INFO)
                    }
                }
                itemsIndexed(prepared.rows, contentType = { _, row -> row::class }) { index, row ->
                    when (row) {
                        is DiffDisplayRow.Hunk -> DiffHunkStrip(
                            row = row,
                            first = index == 0,
                            staged = staged,
                            busy = busy,
                            onChunk = onChunk,
                        )

                        is DiffDisplayRow.ChunkActions -> DiffChunkActionStrip(
                            row = row,
                            staged = staged,
                            busy = busy,
                            onChunk = onChunk,
                        )

                        is DiffDisplayRow.Line -> DiffPatchLineRow(
                            row = row,
                            hasNumbers = hasNumbers,
                            numColWidth = numColWidth,
                            reviewPath = diff.path,
                            reviewEnabled = reviewEnabled,
                            reviewStore = reviewStore,
                            onOpenEditor = onOpenEditor,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun DiffHunkStrip(
    row: DiffDisplayRow.Hunk,
    first: Boolean,
    staged: Boolean,
    busy: Boolean,
    onChunk: (action: String, change: GitLineChange) -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val s = surfaces
    val typography = LocalRiffetTypography.current
    val headerText = if (row.context.isEmpty()) row.range else "${row.range} ${row.context}"
    Column(Modifier.fillMaxWidth()) {
        if (!first) Box(Modifier.fillMaxWidth().height(metrics.hairlineWidth).background(s.hairline))
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.bgSubtle)
                .heightIn(min = 34.dp)
                .padding(start = 10.dp, end = 8.dp, top = 2.dp, bottom = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                text = headerText,
                style = typography.monoSmall,
                color = colors.fg3,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            row.change?.let { change ->
                if (staged) {
                    DiffChipAction(
                        label = stringResource(Res.string.git_unstage),
                        onClick = { onChunk("unstage", change) },
                        enabled = !busy,
                    )
                } else {
                    DiffChipAction(
                        label = stringResource(Res.string.git_stage),
                        onClick = { onChunk("stage", change) },
                        enabled = !busy,
                    )
                    DiffChipAction(
                        label = stringResource(Res.string.git_discard),
                        onClick = { onChunk("discard", change) },
                        enabled = !busy,
                        danger = true,
                    )
                }
            }
        }
        Box(Modifier.fillMaxWidth().height(metrics.hairlineWidth).background(s.hairline))
    }
}

@Composable
private fun DiffChunkActionStrip(
    row: DiffDisplayRow.ChunkActions,
    staged: Boolean,
    busy: Boolean,
    onChunk: (action: String, change: GitLineChange) -> Unit,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(colors.bgSubtle.copy(alpha = 0.55f))
            .heightIn(min = 32.dp)
            .padding(start = 10.dp, end = 8.dp, top = 1.dp, bottom = 1.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = row.label,
            style = typography.monoSmall.copy(fontFeatureSettings = "tnum"),
            color = colors.fg3,
            maxLines = 1,
            modifier = Modifier.weight(1f),
        )
        if (staged) {
            DiffChipAction(
                label = stringResource(Res.string.git_unstage),
                onClick = { onChunk("unstage", row.change) },
                enabled = !busy,
            )
        } else {
            DiffChipAction(
                label = stringResource(Res.string.git_stage),
                onClick = { onChunk("stage", row.change) },
                enabled = !busy,
            )
            DiffChipAction(
                label = stringResource(Res.string.git_discard),
                onClick = { onChunk("discard", row.change) },
                enabled = !busy,
                danger = true,
            )
        }
    }
}

@Composable
private fun DiffPatchLineRow(
    row: DiffDisplayRow.Line,
    hasNumbers: Boolean,
    numColWidth: Dp,
    reviewPath: String,
    reviewEnabled: Boolean,
    reviewStore: GitReviewStore?,
    onOpenEditor: (path: String, line: Int, quote: String) -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val s = surfaces
    val typography = LocalRiffetTypography.current
    // A replacement can have the same old and new line number. Keep both remarks distinct.
    val quote = "${row.sign}${row.text}"
    val anchorLine = row.newLine ?: row.oldLine
    val reviewLocked = reviewStore?.sending == true
    val draft = if (reviewEnabled && !reviewLocked && anchorLine != null) reviewStore?.draftAt(reviewPath, anchorLine, quote) else null
    val background = when (row.sign) {
        '+' -> colors.diffAdd
        '-' -> colors.diffDel
        else -> Color.Transparent
    }
    val gutterBackground = when (row.sign) {
        '+' -> colors.diffAddGutter
        '-' -> colors.diffDelGutter
        else -> colors.bgSubtle.copy(alpha = 0.45f)
    }
    val marker = when (row.sign) {
        '+' -> "+"
        '-' -> "−"
        else -> " "
    }
    val markerColor = when (row.sign) {
        '+' -> colors.diffAddMarker
        '-' -> colors.diffDelMarker
        else -> colors.fg4
    }
    val gutterPadStart = 6.dp
    val gutterGap = 4.dp
    val gutterPadEnd = 6.dp
    val gutterTotalWidth = if (hasNumbers) gutterPadStart + numColWidth + gutterGap + numColWidth + gutterPadEnd else 0.dp
    val hairline = s.hairline
    val hairlineWidth = metrics.hairlineWidth
    val numberStyle = remember(typography.monoSmall) { typography.monoSmall.copy(fontFeatureSettings = "tnum") }

    Column(Modifier.fillMaxWidth()) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(background)
            .drawBehind {
                if (hasNumbers) {
                    val gw = gutterTotalWidth.toPx()
                    drawRect(gutterBackground, topLeft = Offset.Zero, size = Size(gw, size.height))
                    val stroke = hairlineWidth.toPx()
                    drawLine(hairline, Offset(gw - stroke / 2f, 0f), Offset(gw - stroke / 2f, size.height), strokeWidth = stroke)
                }
            }
            .padding(vertical = 1.dp),
        verticalAlignment = Alignment.Top,
    ) {
        if (hasNumbers) {
            Spacer(Modifier.width(gutterPadStart))
            Text(
                text = row.oldLine?.toString() ?: "",
                style = numberStyle,
                color = colors.fg3,
                textAlign = TextAlign.End,
                maxLines = 1,
                softWrap = false,
                modifier = Modifier.width(numColWidth),
            )
            Spacer(Modifier.width(gutterGap))
            Text(
                text = row.newLine?.toString() ?: "",
                style = numberStyle,
                color = colors.fg3,
                textAlign = TextAlign.End,
                maxLines = 1,
                softWrap = false,
                modifier = Modifier.width(numColWidth),
            )
            Spacer(Modifier.width(gutterPadEnd))
        }
        Text(
            text = marker,
            style = typography.monoSmall,
            color = markerColor,
            textAlign = TextAlign.Center,
            maxLines = 1,
            softWrap = false,
            modifier = Modifier.width(18.dp),
        )
        Text(
            text = row.text.ifEmpty { " " },
            style = typography.monoSmall,
            color = if (row.sign == '\\') colors.fg3 else colors.fg,
            modifier = Modifier.weight(1f).padding(end = 4.dp),
        )
        if (reviewEnabled && reviewStore != null && anchorLine != null) {
            val line = anchorLine
            GitReviewLineButton(
                hasDraft = draft != null,
                enabled = !reviewLocked,
            ) {
                if (!reviewLocked) onOpenEditor(reviewPath, line, quote)
            }
            Spacer(Modifier.width(2.dp))
        }
    }
        draft?.let { item ->
            GitReviewInlineCard(
                draft = item,
                startIndent = gutterTotalWidth + 18.dp,
                onEdit = { if (!reviewLocked) onOpenEditor(item.path, item.line, item.quote) },
                onRemove = { reviewStore?.remove(item.id) },
            )
        }
    }
}
