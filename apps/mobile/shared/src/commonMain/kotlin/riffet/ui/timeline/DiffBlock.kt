package riffet.ui.timeline

import riffet.ui.preview.highlightCode
import riffet.ui.preview.isHighlightable
import riffet.ui.preview.languageForPath
import riffet.ui.gesture.riffetHorizontalScroll
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.LocalInterfaceStyle
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import riffet.ui.focus.SelectableText
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import riffet.core.LineDiff
import riffet.theme.RiffetCodeColors
import riffet.theme.RiffetColors
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.rememberResourceEnvironment
import org.jetbrains.compose.resources.stringResource
import riffet.core.DiffLine
import riffet.core.DiffLineType
import riffet.core.FileDiff
import riffet.core.FileDiffHunk
import riffet.core.fileDiffLines
import riffet_mobile.shared.generated.resources.*

/*
 * Ported from `DiffView` in apps/web/src/app/session/Timeline.tsx.
 *
 * The colours are the four diff roles, used for what they are: `diffAdd` / `diffDel` are line
 * backgrounds, and the `…Strong` pair tints the marker gutter so the change stands out at a
 * glance even on a small screen. The `+n / −n` summary is *text*, so it uses `success` / `danger`,
 * exactly as the web does — a translucent background colour is unreadable as type.
 *
 * `lineDiff` returns null when the two sides are too large to diff cheaply. That is not a failure:
 * it means "here is the file instead of a diff", and the fallback below shows `after` whole.
 */

private val LINE_NUMBER_WIDTH = 32.dp
private val MARKER_WIDTH = 14.dp

/** Edits up to this many characters are diffed in the composing frame. */
private const val SYNC_DIFF_CHARS = 8_000

/** Diffs up to this many lines compose every line; longer ones only the lines in view. */
internal const val DIFF_EAGER_LINES = 120

/** Lines measured, longest first, for a long diff's width: tabs and wide characters can make a shorter line wider. */
private const val DIFF_WIDEST_MEASURED = 8

/** One diff line's height in `codeBlock`, for the placeholder a large diff shows while it is worked out. */
private val DIFF_LINE_HEIGHT = 20.dp

/** [diff] is null when the file came with no text: a binary file, or a patch too large to keep. */
private class PreparedDiff(val diff: LineDiff?, val highlighted: List<AnnotatedString>?) {
    companion object {
        fun of(file: FileDiff, language: String?, colors: RiffetColors, codeColors: RiffetCodeColors): PreparedDiff {
            val diff = if (file.hunks.isNotEmpty() || file.omitted != null) fileDiffLines(file) else null
            val highlighted = if (diff != null && isHighlightable(language)) diff.lines.map { highlightCode(it.text, language, colors, codeColors) } else null
            return PreparedDiff(diff, highlighted)
        }
    }
}

/** One edit as a diff card; a file with no old text is shown as made by it. */
@Composable
internal fun DiffBlock(
    path: String?,
    before: String,
    after: String,
    lineOffset: Long,
    trailingLines: Long,
    onOpenFile: (String, Int?) -> Unit,
) {
    val file = remember(path, before, after, lineOffset, trailingLines) {
        FileDiff(path, if (before.isEmpty()) "created" else "modified", false, listOf(FileDiffHunk(before, after, lineOffset.takeIf { it != 0L }, trailingLines = trailingLines.takeIf { it != 0L })))
    }
    DiffBlock(path, file, onOpenFile)
}

/** One file's changes in a tool call (`FileDiffView` on the web): its hunks in one card, the unchanged lines between them folded. */
@Composable
internal fun DiffBlock(
    path: String?,
    file: FileDiff,
    onOpenFile: (String, Int?) -> Unit,
    onDiffReady: (() -> Unit)? = null,
) {
    val before = file.before
    val after = file.after
    val designMetrics = LocalInterfaceStyle.current.metrics
    val colors = TimelineTheme.colors
    val environment = rememberResourceEnvironment()
    val language = path?.let(::languageForPath)
    val codeColors = TimelineTheme.codeColors
    // The LCS is up to a million cells and every line is highlighted: a small edit is drawn in the
    // first frame, a large one is worked out off the main thread behind a block of its final height.
    val small = before.length + after.length <= SYNC_DIFF_CHARS
    val inFrame = remember(file, environment, language, colors, codeColors) {
        if (small) PreparedDiff.of(file, language, colors, codeColors) else null
    }
    var worked by remember(file, environment, language, colors, codeColors) { mutableStateOf<PreparedDiff?>(null) }
    LaunchedEffect(file, environment, language, colors, codeColors) {
        if (!small) worked = withContext(Dispatchers.Default) { PreparedDiff.of(file, language, colors, codeColors) }  // compose-pitfalls: allow a large edit, opened by the reader, shows a block of its height while it is worked out
    }
    val prepared = inFrame ?: worked
    val diff = prepared?.diff
    if (diff != null && onDiffReady != null) LaunchedEffect(diff) { onDiffReady() }
    val shape = RoundedCornerShape(LocalInterfaceStyle.current.controlRadius)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .border(designMetrics.hairlineWidth / 2, colors.line, shape),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = designMetrics.controlHeight)
                .background(colors.bgSubtle)
                .padding(start = 10.dp, end = 10.dp),
        ) {
            if (path != null) {
                Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = path,
                        style = TimelineTheme.type.codeSmall,
                        color = colors.fg2,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .weight(1f, fill = false)
                            .clickable(role = Role.Button) { onOpenFile(path, null) },
                    )
                    CopyTextButton(path, stringResource(Res.string.timeline_copy_path), size = 30.dp)
                    FileDownloadButton(path, size = 30.dp)
                }
            } else {
                Text(
                    text = stringResource(Res.string.timeline_changed_files),
                    style = TimelineTheme.type.label,
                    color = colors.fg3,
                    modifier = Modifier.weight(1f),
                )
            }
            val added = diff?.added ?: file.counted?.added ?: 0
            val removed = diff?.removed ?: file.counted?.removed ?: 0
            if (added > 0) {
                Text("+$added", style = TimelineTheme.type.codeSmall, color = colors.success)
            }
            if (removed > 0) {
                Spacer(Modifier.width(6.dp))
                Text("−$removed", style = TimelineTheme.type.codeSmall, color = colors.danger)
            }
            if (file.status == "created" || file.status == "deleted") {
                Spacer(Modifier.width(6.dp))
                Text(stringResource(if (file.status == "created") Res.string.timeline_new_file else Res.string.timeline_deleted_file), style = TimelineTheme.type.caption, color = colors.fg3)
            }
        }
        Box(Modifier.fillMaxWidth().height(designMetrics.hairlineWidth).background(colors.line))
        val ready = prepared
        if (ready == null) {
            val lines = before.count { it == '\n' } + after.count { it == '\n' } + 2
            Box(Modifier.fillMaxWidth().height(minOf(320.dp, DIFF_LINE_HEIGHT * lines + 8.dp)))
        } else if (diff == null) {
            if (file.binary || file.counted != null) {
                Text(
                    text = stringResource(if (file.binary) Res.string.files_binary else Res.string.timeline_diff_not_kept),
                    style = TimelineTheme.type.caption,
                    color = colors.fg3,
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                )
            }
        } else {
            // Long lines scroll sideways rather than wrapping: a wrapped diff line loses the
            // column alignment that makes it readable. Every row is as wide as the widest (the
            // web's `min-w-max`), so the add/delete backgrounds run edge to edge. The height is
            // capped like the web's `max-h-80`, with its own bounded scroll.
            val highlighted = ready.highlighted
            BoxWithConstraints(Modifier.fillMaxWidth()) {
                val viewport = maxWidth
                if (diff.lines.size <= DIFF_EAGER_LINES) {
                    Box(
                        Modifier
                            .heightIn(max = 320.dp)
                            .verticalScroll(rememberScrollState())
                            .riffetHorizontalScroll(rememberScrollState()),
                    ) {
                        // The diff lines are one container rather than one per line, so a hunk can be
                        // selected and copied whole. It sits inside the block's scroll boxes and inside
                        // the tool row, so nothing here touches `LazyColumn` composition. The Column
                        // goes *inside* it: SelectionContainer stacks its children like a Box.
                        SelectableText {
                            Column(
                                Modifier
                                    .widthIn(min = viewport)
                                    .width(IntrinsicSize.Max)
                                    .padding(vertical = 4.dp),
                            ) {
                                diff.lines.forEachIndexed { index, line -> DiffLineRow(line, highlighted?.get(index)) }
                            }
                        }
                    }
                } else {
                    SelectableText {
                        LongDiffLines(
                            lines = diff.lines,
                            style = TimelineTheme.type.codeBlock,
                            gutter = LINE_NUMBER_WIDTH * 2 + MARKER_WIDTH + 20.dp,
                            text = { if (it.type == DiffLineType.GAP) null else it.text },
                            highlighted = highlighted,
                            contentType = { it.type },
                        ) { index -> DiffLineRow(diff.lines[index], highlighted?.get(index)) }
                    }
                }
            }
        }
    }
}

/** Tool edits and fenced diffs share bounded vertical scrolling and one width for all line backgrounds. */
@Composable
internal fun <L> LongDiffLines(
    lines: List<L>,
    style: TextStyle,
    gutter: Dp,
    text: (L) -> String?,
    contentType: (L) -> Any,
    highlighted: List<AnnotatedString>? = null,
    findLine: Int? = null,
    row: @Composable (Int) -> Unit,
) {
    val measurer = rememberTextMeasurer(cacheSize = 0)
    val density = LocalDensity.current
    val textWidth = remember(lines, highlighted, style, density) {
        lines.indices.filter { text(lines[it]) != null }
            .sortedByDescending { text(lines[it])?.length }.take(DIFF_WIDEST_MEASURED)
            .maxOfOrNull { index ->
                val value = highlighted?.get(index) ?: AnnotatedString(text(lines[index]).orEmpty())
                measurer.measure(value, style, softWrap = false, maxLines = 1, density = density).size.width
            } ?: 0
    }
    val rowWidth = gutter + with(density) { textWidth.toDp() }
    val state = rememberLazyListState()
    LaunchedEffect(findLine) { if (findLine != null) state.scrollToItem(findLine) }
    BoxWithConstraints(Modifier.fillMaxWidth().heightIn(max = 320.dp)) {
        val width = maxOf(rowWidth, maxWidth)
        Box(Modifier.riffetHorizontalScroll(rememberScrollState())) {
            LazyColumn(
                state = state,
                modifier = Modifier.width(width),
                contentPadding = PaddingValues(vertical = 4.dp),
            ) {
                items(lines.size, contentType = { contentType(lines[it]) }) { index -> row(index) }
            }
        }
    }
}

@Composable
private fun DiffLineRow(line: DiffLine, highlighted: AnnotatedString?) {
    val colors = TimelineTheme.colors
    if (line.type == DiffLineType.GAP) {
        Row(
            Modifier
                .fillMaxWidth()
                .background(colors.bgSubtle)
                .padding(horizontal = 10.dp, vertical = 3.dp),
        ) {
            Text(line.text, style = TimelineTheme.type.caption, color = colors.fg3)
        }
        return
    }
    val background = when (line.type) {
        DiffLineType.ADD -> colors.diffAdd
        DiffLineType.DEL -> colors.diffDel
        else -> Color.Transparent
    }
    val markerBackground = when (line.type) {
        DiffLineType.ADD -> colors.diffAddStrong
        DiffLineType.DEL -> colors.diffDelStrong
        else -> Color.Transparent
    }
    val marker = when (line.type) {
        DiffLineType.ADD -> "+"
        DiffLineType.DEL -> "−"
        else -> " "
    }
    val markerColor = when (line.type) {
        DiffLineType.ADD -> colors.success
        DiffLineType.DEL -> colors.danger
        else -> colors.fg4
    }
    Row(Modifier.fillMaxWidth().background(background)) {
        LineNumber(if (line.type == DiffLineType.ADD) null else line.oldNo)
        LineNumber(if (line.type == DiffLineType.DEL) null else line.newNo)
        Box(Modifier.width(MARKER_WIDTH).background(markerBackground), contentAlignment = Alignment.Center) {
            Text(marker, style = TimelineTheme.type.codeBlock, color = markerColor)
        }
        Text(
            text = highlighted?.takeIf { it.isNotEmpty() } ?: AnnotatedString(line.text.ifEmpty { " " }),
            style = TimelineTheme.type.codeBlock,
            color = colors.fg,
            softWrap = false,
            modifier = Modifier.padding(start = 4.dp, end = 16.dp),
        )
    }
}

@Composable
private fun LineNumber(value: Long?) {
    Text(
        text = value?.toString() ?: "",
        style = TimelineTheme.type.codeBlock,
        color = TimelineTheme.colors.fg4,
        textAlign = TextAlign.End,
        maxLines = 1,
        modifier = Modifier.width(LINE_NUMBER_WIDTH).padding(end = 6.dp),
    )
}
