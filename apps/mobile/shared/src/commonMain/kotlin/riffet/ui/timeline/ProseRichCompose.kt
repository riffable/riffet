package riffet.ui.timeline

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.BaselineShift
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.isSpecified
import androidx.compose.ui.unit.sp
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.PROSE_BUDGET_CODE_SLICE_LINES
import riffet.prose.*
import riffet.theme.RiffetColors
import riffet.ui.design.AlertDialog
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.RiffetTextButton
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet_mobile.shared.generated.resources.*
import kotlin.math.max
import kotlin.math.min

/*
 * Native Compose SOTA rich-prose renderer powered by the `riffet-prose` Rust Flat IR.
 *
 * Owns document layout, external-URL safety, Marks/Find overlay helpers, and inline rich text
 * (`ProseInlineText` + `drawBehind` decoupled underlines, `<kbd>` capsules, `<sup>`/`<sub>`,
 * inline vector math, non-selectable citations). Block-level renderers live in `ProseRichBlocks.kt`.
 */

/** Lines per separately laid-out code piece, synced with `packages/contracts/src/budgets.ts`. */
internal const val PROSE_CODE_PIECE_LINES: Int = PROSE_BUDGET_CODE_SLICE_LINES

/** Approximate comfortable reading measure multiplier (`~40em`) when `constrainProseMeasure` is opted into. */
private const val PROSE_MEASURE_EM = 40f
private val PROSE_BULLETS = listOf("•", "◦", "▪")

/**
 * Strict scheme allowlist for external URLs dispatched to the OS browser / URI handler.
 * Blocks dangerous schemes (`intent://`, `content://`, `javascript:`, `riffet://`, `file://`, `data:`).
 */
internal fun isSafeExternalUrl(url: String): Boolean {
    val trimmed = url.trim()
    if (trimmed.isEmpty()) return false
    for (ch in trimmed) {
        if (ch.code < 0x20 || ch.code == 0x7F) return false
    }
    return when {
        trimmed.startsWith("https://", ignoreCase = true) -> trimmed.length > 8
        trimmed.startsWith("http://", ignoreCase = true) -> trimmed.length > 7
        trimmed.startsWith("mailto:", ignoreCase = true) -> trimmed.length > 7
        trimmed.startsWith("tel:", ignoreCase = true) -> trimmed.length > 4
        else -> false
    }
}

/** Counts display width units (full-width CJK / astral emoji = 2, half-width ASCII = 1). */
internal fun displayCharUnits(text: String): Int {
    var units = 0
    var i = 0
    while (i < text.length) {
        val ch = text[i]
        if (ch.isHighSurrogate() && i + 1 < text.length && text[i + 1].isLowSurrogate()) {
            units += 2
            i += 2
        } else {
            units += if (ch.code > 0x2E7F) 2 else 1
            i += 1
        }
    }
    return units
}

/** Computes a citation pill placeholder width in `sp` from full-width/half-width units. */
internal fun citationPillWidthSp(label: String): Float =
    (displayCharUnits(label) * 6.5f + 11f).coerceIn(18f, 140f)

/** Four-colour Marks highlight palette (`docs/MARKS.md`). */
enum class ProseMarkColor {
    YELLOW, GREEN, BLUE, RED;

    companion object {
        fun fromName(name: String?): ProseMarkColor = when (name?.lowercase()) {
            "green" -> GREEN
            "blue" -> BLUE
            "red" -> RED
            else -> YELLOW
        }
    }
}

/** One lossless overlay highlight span expressed in `ProseDocument.visibleText` UTF-16 offsets. */
@Immutable
data class ProseMarkSpan(
    val visStart: Int,
    val visEnd: Int,
    val color: ProseMarkColor = ProseMarkColor.YELLOW,
)

/** Optional per-row Marks overlays provided by the transcript host (non-static so only marked rows recompose). */
internal val LocalProseMarks = compositionLocalOf<List<ProseMarkSpan>> { emptyList() }

internal fun markOverlayColor(mark: ProseMarkColor, colors: RiffetColors): Color = when (mark) {
    ProseMarkColor.YELLOW -> colors.warningSoft
    ProseMarkColor.GREEN -> colors.successSoft
    ProseMarkColor.BLUE -> colors.accentSoft
    ProseMarkColor.RED -> colors.dangerSoft
}

internal data class OverlaidAnnotatedText(
    val annotated: AnnotatedString,
    val findLocalOffset: Int,
)

/** Computes the line `[top, bottom]` vertical span for [offset] inside [layout], or null if out of bounds. */
internal fun findLineSpan(layout: TextLayoutResult?, offset: Int): Pair<Float, Float>? {
    if (layout == null || offset !in 0 until layout.layoutInput.text.length) return null
    val line = layout.getLineForOffset(offset)
    return layout.getLineTop(line) to layout.getLineBottom(line)
}

/** Computes cumulative `visibleText` UTF-16 start offsets for `\n`-delimited lines in a code or diff block. */
internal inline fun buildLineVisStarts(start: Int, count: Int, lineLen: (Int) -> Int): IntArray =
    IntArray(count).also { arr ->
        var off = start
        for (i in 0 until count) {
            arr[i] = off
            off += lineLen(i) + 1
        }
    }

/**
 * Applies overlapping Marks and Find background spans onto [base] whose `visibleText` starts at [pieceVisStart].
 * Zero-allocation fast path when no highlight overlaps the slice.
 */
internal fun applyBlockOverlays(
    base: AnnotatedString,
    pieceVisStart: Int,
    findVisRange: IntRange?,
    markHighlights: List<ProseMarkSpan>,
    colors: RiffetColors,
): OverlaidAnnotatedText {
    val pieceLen = base.length
    if (pieceLen == 0) return OverlaidAnnotatedText(base, -1)
    val pieceVisEnd = pieceVisStart + pieceLen

    var findStart = -1
    var findEnd = -1
    if (findVisRange != null) {
        val ovStart = max(pieceVisStart, findVisRange.first)
        val ovEnd = min(pieceVisEnd, findVisRange.last + 1)
        if (ovEnd > ovStart) {
            findStart = (ovStart - pieceVisStart).coerceIn(0, pieceLen)
            findEnd = (ovEnd - pieceVisStart).coerceIn(findStart, pieceLen)
        }
    }

    var matchingMarks: ArrayList<Triple<Int, Int, Color>>? = null
    for (mark in markHighlights) {
        val ovStart = max(pieceVisStart, mark.visStart)
        val ovEnd = min(pieceVisEnd, mark.visEnd)
        if (ovEnd > ovStart) {
            val ls = (ovStart - pieceVisStart).coerceIn(0, pieceLen)
            val le = (ovEnd - pieceVisStart).coerceIn(ls, pieceLen)
            if (le > ls) {
                if (matchingMarks == null) matchingMarks = ArrayList(2)
                matchingMarks.add(Triple(ls, le, markOverlayColor(mark.color, colors)))
            }
        }
    }

    if (findStart < 0 && matchingMarks == null) return OverlaidAnnotatedText(base, -1)

    val merged = buildAnnotatedString {
        append(base)
        if (matchingMarks != null) {
            for ((ls, le, bg) in matchingMarks) addStyle(SpanStyle(background = bg), ls, le)
        }
        if (findStart >= 0 && findEnd > findStart) {
            addStyle(SpanStyle(background = colors.warningSoft), findStart, findEnd)
        }
    }
    return OverlaidAnnotatedText(merged, findStart)
}

/** Extracts the document's ordered heading table of contents directly from the Rust IR. */
internal fun extractHeadings(doc: ProseDocument): List<HeadingEntry> = doc.headings

/** Parses [text] through [ProseEngine] and renders [ProseRichDocument]; returns false if unavailable. */
@Composable
internal fun ProseMarkdownBody(
    text: String,
    color: Color,
    style: TextStyle,
    codeStyle: TextStyle,
    modifier: Modifier = Modifier,
    flags: Int = ProseFlags.DEFAULT,
    markHighlights: List<ProseMarkSpan> = emptyList(),
    onOpenFile: ((String, Int?) -> Unit)? = null,
    onOpenUrl: ((String) -> Unit)? = null,
): Boolean {
    if (!ProseEngine.isAvailable) return false
    val normalised = remember(text) { normaliseNewlines(text) }
    val doc = remember(normalised, flags) { ProseEngine.parseCached(normalised, flags) } ?: return false
    ProseRichDocument(doc, color, style, codeStyle, modifier, markHighlights, onOpenFile = onOpenFile, onOpenUrl = onOpenUrl)
    return true
}

@Immutable
internal data class ProseRenderEnv(
    val color: Color,
    val style: TextStyle,
    val codeStyle: TextStyle,
    val findVisRange: IntRange?,
    val markHighlights: List<ProseMarkSpan>,
    val constrainProseMeasure: Boolean,
    val onOpenFile: (String, Int?) -> Unit,
    val onOpenUrl: (String) -> Unit,
    val onOpenArtifact: (path: String, href: String) -> Unit,
    val onCitationClick: (InlineRun.Citation) -> Unit,
)

/** Renders a decoded [ProseDocument] with native Compose typography, vector math, tables, code, and rich blocks. */
@Composable
internal fun ProseRichDocument(
    doc: ProseDocument,
    color: Color,
    style: TextStyle,
    codeStyle: TextStyle,
    modifier: Modifier = Modifier,
    markHighlights: List<ProseMarkSpan> = emptyList(),
    constrainProseMeasure: Boolean = false,
    page: ProsePage? = null,
    onOpenFile: ((String, Int?) -> Unit)? = null,
    onOpenUrl: ((String) -> Unit)? = null,
) {
    val files = LocalFileAccess.current
    val uriHandler = LocalUriHandler.current
    val find = LocalFindHighlight.current
    val ambientMarks = LocalProseMarks.current
    val mergedMarks = remember(markHighlights, ambientMarks) {
        when {
            markHighlights.isEmpty() -> ambientMarks
            ambientMarks.isEmpty() -> markHighlights
            else -> markHighlights + ambientMarks
        }
    }
    val findVisRange = remember(doc.visibleText, find) {
        val at = findOccurrenceOffset(doc.visibleText, find)
        if (at >= 0 && find != null) at until (at + find.needle.length) else null
    }
    val openFile: (String, Int?) -> Unit = remember(onOpenFile, files, uriHandler) {
        { rawPath, line ->
            when {
                onOpenFile != null -> onOpenFile(rawPath, line)
                files != null -> files.filePath(files.resolve(rawPath))?.let { files.open(it, line?.takeIf { l -> l > 0 }) }
                isSafeExternalUrl(rawPath) -> runCatching { uriHandler.openUri(rawPath.trim()) }
            }
        }
    }
    val openUrl: (String) -> Unit = remember(onOpenUrl, uriHandler) {
        { rawUrl ->
            val safe = rawUrl.trim()
            if (isSafeExternalUrl(safe)) {
                if (onOpenUrl != null) onOpenUrl(safe) else runCatching { uriHandler.openUri(safe) }
            }
        }
    }
    val openArtifact: (String, String) -> Unit = remember(files, openFile, openUrl) {
        { path, href ->
            val resolved = path.takeIf { it.isNotBlank() }?.let { files?.filePath?.invoke(it) }
            when {
                resolved != null && files != null -> files.openVisualization(resolved)
                path.isNotBlank() -> openFile(path, null)
                href.isNotBlank() -> openUrl(href)
            }
        }
    }

    var activeCitation by remember { mutableStateOf<InlineRun.Citation?>(null) }

    val env = remember(
        color, style, codeStyle, findVisRange, mergedMarks, constrainProseMeasure, openFile, openUrl, openArtifact,
    ) {
        ProseRenderEnv(
            color, style, codeStyle, findVisRange, mergedMarks, constrainProseMeasure,
            openFile, openUrl, openArtifact, { activeCitation = it },
        )
    }

    // No `BoxWithConstraints` here: `Modifier.widthIn` in `ProseNestedBlock` caps wide viewports
    // without introducing a per-row `SubcomposeLayout` that slows down `LazyColumn` precomposition.
    ProseBlockList(blocks = doc.blocks, env = env, modifier = modifier.fillMaxWidth(), page = page)

    activeCitation?.let { citation ->
        CitationSourceDialog(
            citation = citation,
            onOpenUrl = { url -> activeCitation = null; openUrl(url) },
            onDismiss = { activeCitation = null },
        )
    }
}

@Composable
internal fun ProseBlockList(blocks: List<DisplayBlock>, env: ProseRenderEnv, modifier: Modifier = Modifier, page: ProsePage? = null) {
    val prose = TimelineTheme.prose
    Column(modifier) {
        for (index in page?.slice?.blocks ?: blocks.indices) {
            val block = blocks[index]
            val continuation = (page?.slice?.rows?.first ?: 0) > 0
            val prev = if (index > 0 && !continuation) blocks[index - 1] else null
            val gap = if (prev != null) proseGapBetween(prev, block, prose) else 0.dp
            val continuedQuoteDepth = if (prev != null) proseContinuedQuoteDepth(prev, block) else 0
            if (prev != null && continuedQuoteDepth == 0) Spacer(Modifier.height(gap))
            when {
                page?.slice?.rows != null && block is DisplayBlock.Table -> ProseSmartTable(block, env, page)
                page?.slice?.rows != null && block is DisplayBlock.Code -> ProseCodeBlock(block, env, page)
                else -> ProseNestedBlock(
                    block = block,
                    env = env,
                    topGapInsideQuote = if (continuedQuoteDepth > 0) gap else 0.dp,
                    continuedQuoteDepth = continuedQuoteDepth,
                )
            }
        }
    }
}

internal fun proseGapBetween(prev: DisplayBlock, cur: DisplayBlock, prose: ProseScale): Dp = when {
    cur is DisplayBlock.Heading -> prose.headingTop
    prev.quoteDepth > 0 && cur.quoteDepth > 0 && (cur.flags and BlockFlags.QUOTE_GROUP_START) != 0 -> prose.paragraph
    prev is DisplayBlock.Heading -> prose.headingBottom
    cur is DisplayBlock.Rule || prev is DisplayBlock.Rule -> prose.rule
    prev is DisplayBlock.Table -> prose.tableGap
    prev.listDepth == 0 && cur.listDepth > 0 && (prev.flags and BlockFlags.TIGHT_SPACING) != 0 -> prose.item * 2
    prev.listDepth > 0 && cur.listDepth > 0 -> when {
        (cur.flags and BlockFlags.LIST_GROUP_START) != 0 -> prose.paragraph
        cur.listMarkerKind == ListMarkerKind.None && cur.listDepth == prev.listDepth -> prose.itemBlock
        cur.listDepth > prev.listDepth -> prose.nestedList
        (cur.flags and BlockFlags.TIGHT_LIST_ITEM) != 0 ||
            (prev.listDepth == cur.listDepth && (prev.flags and BlockFlags.TIGHT_LIST_ITEM) != 0) -> prose.item * 2
        else -> prose.paragraph
    }
    else -> prose.paragraph
}

internal fun proseContinuedQuoteDepth(prev: DisplayBlock, cur: DisplayBlock): Int {
    if (prev.quoteDepth <= 0 || cur.quoteDepth <= 0 || (cur.flags and BlockFlags.QUOTE_GROUP_START) != 0) return 0
    val prevInside = (prev.flags and BlockFlags.QUOTE_INSIDE_LIST) != 0 && prev.listDepth > 0
    val curInside = (cur.flags and BlockFlags.QUOTE_INSIDE_LIST) != 0 && cur.listDepth > 0
    if (prevInside || curInside) {
        if (!prevInside || !curInside || prev.listDepth != cur.listDepth || cur.listMarkerKind != ListMarkerKind.None) return 0
    }
    return min(prev.quoteDepth, cur.quoteDepth)
}

/** Applies reading-measure separation (`WidthClass`), quote bars (`quoteDepth`), and hanging list markers (`listDepth`). */
@Composable
private fun ProseNestedBlock(
    block: DisplayBlock,
    env: ProseRenderEnv,
    topGapInsideQuote: Dp = 0.dp,
    continuedQuoteDepth: Int = 0,
) {
    val colors = TimelineTheme.colors
    val prose = TimelineTheme.prose
    val density = LocalDensity.current
    val widthMod = if (env.constrainProseMeasure && block.widthClass == WidthClass.Prose) {
        val bodyFont = if (env.style.fontSize.isSpecified) env.style.fontSize else 16.sp
        val maxMeasure = with(density) { bodyFont.toDp() * PROSE_MEASURE_EM }
        Modifier.widthIn(max = maxMeasure).fillMaxWidth()
    } else {
        Modifier.fillMaxWidth()
    }
    val effectiveEnv = if (block.quoteDepth > 0 && block !is DisplayBlock.Heading) env.copy(color = colors.fg2) else env
    val quoteInsideList = (block.flags and BlockFlags.QUOTE_INSIDE_LIST) != 0 && block.listDepth > 0 && block.quoteDepth > 0
    val quoteMod = if (block.quoteDepth > 0) {
        val barColor = colors.lineStrong
        val step = prose.quoteInset
        Modifier.drawBehind {
            val stroke = 2.dp.toPx()
            val stepPx = step.toPx()
            val topGapPx = topGapInsideQuote.toPx()
            for (q in 0 until block.quoteDepth) {
                val x = q * stepPx + stroke / 2f
                val startY = if (q < continuedQuoteDepth) 0f else topGapPx
                drawLine(barColor, Offset(x, startY), Offset(x, size.height), stroke)
            }
        }.padding(start = step * block.quoteDepth, top = topGapInsideQuote)
    } else Modifier

    val outerMod = if (quoteInsideList) widthMod else widthMod.then(quoteMod)
    Box(outerMod) {
        if (block.listDepth > 0) {
            val baseIndent = prose.listIndent * (block.listDepth - 1)
            val bodyQuoteMod = if (quoteInsideList) quoteMod else Modifier
            if (block.listMarkerKind != ListMarkerKind.None) {
                Row(Modifier.fillMaxWidth().padding(start = baseIndent)) {
                    Box(
                        modifier = Modifier.widthIn(min = prose.listIndent).padding(end = prose.markerGap),
                        contentAlignment = Alignment.TopEnd,
                    ) {
                        ProseListMarker(block, effectiveEnv.style)
                    }
                    Box(Modifier.weight(1f).then(bodyQuoteMod)) { ProseBlockBody(block, effectiveEnv) }
                }
            } else {
                Box(Modifier.fillMaxWidth().padding(start = prose.listIndent * block.listDepth).then(bodyQuoteMod)) {
                    ProseBlockBody(block, effectiveEnv)
                }
            }
        } else {
            ProseBlockBody(block, effectiveEnv)
        }
    }
}

@Composable
private fun ProseListMarker(block: DisplayBlock, baseStyle: TextStyle) {
    val colors = TimelineTheme.colors
    val prose = TimelineTheme.prose
    val markerStyle = baseStyle.copy(color = colors.fg3, fontFeatureSettings = "tnum")
    val minGlyphWidth = (prose.listIndent - prose.markerGap).coerceAtLeast(12.dp)
    when (block.listMarkerKind) {
        ListMarkerKind.Bullet -> {
            val glyph = PROSE_BULLETS[(block.listDepth - 1).coerceIn(0, PROSE_BULLETS.lastIndex)]
            Text(glyph, style = markerStyle, textAlign = TextAlign.Center, maxLines = 1, modifier = Modifier.widthIn(min = minGlyphWidth))
        }
        ListMarkerKind.Ordered -> Text(
            "${block.listOrder}.", style = markerStyle, textAlign = TextAlign.End,
            maxLines = 1, softWrap = false, modifier = Modifier.widthIn(min = minGlyphWidth),
        )
        ListMarkerKind.TaskChecked, ListMarkerKind.TaskUnchecked -> {
            val checked = block.listMarkerKind == ListMarkerKind.TaskChecked
            Box(Modifier.widthIn(min = minGlyphWidth).padding(top = 4.dp), contentAlignment = Alignment.Center) {
                Icon(
                    if (checked) RiffetIcons.CircleCheck else RiffetIcons.Circle,
                    contentDescription = null,
                    tint = if (checked) colors.accent else colors.fg4,
                    modifier = Modifier.size(15.dp),
                )
            }
        }
        ListMarkerKind.None -> Unit
    }
}

@Composable
private fun ProseBlockBody(block: DisplayBlock, env: ProseRenderEnv) {
    val colors = TimelineTheme.colors
    val prose = TimelineTheme.prose
    when (block) {
        is DisplayBlock.Prose -> ProseInlineText(block.runs, env.color, env.style, env)
        is DisplayBlock.Heading -> {
            val hStyle = when (block.level) {
                1 -> prose.h1; 2 -> prose.h2; 3 -> prose.h3; else -> prose.h4
            }.copy(fontWeight = FontWeight.Medium)
            ProseInlineText(block.runs, colors.fg, hStyle, env, modifier = Modifier.semantics { heading() })
        }
        is DisplayBlock.Code -> ProseCodeBlock(block, env)
        is DisplayBlock.Diff -> ProseDiffBlock(block, env)
        is DisplayBlock.Table -> ProseSmartTable(block, env)
        is DisplayBlock.MathBlock -> ProseMathBlockView(block, env)
        is DisplayBlock.Diagram -> ProseDiagramBlock(block, env.codeStyle)
        is DisplayBlock.Image -> MarkdownImage(block.alt, if (block.isLocal && block.localPath.isNotEmpty()) block.localPath else block.src)
        is DisplayBlock.Callout -> ProseCalloutBlock(block, env)
        is DisplayBlock.Details -> ProseDetailsBlock(block, env)
        is DisplayBlock.Tabs -> ProseTabsBlock(block, env)
        is DisplayBlock.Metrics -> ProseMetricsBlock(block)
        is DisplayBlock.Steps -> ProseStepsBlock(block, env)
        is DisplayBlock.Artifact -> ProseArtifactBlock(block, env)
        is DisplayBlock.QuoteChip -> ProseQuoteChipBlock(block, env)
        is DisplayBlock.Rule -> HorizontalDivider(thickness = 1.dp, color = colors.line)
        is DisplayBlock.FootnoteSection -> ProseFootnoteSectionBlock(block, env)
    }
}

// ---------------------------------------------------------------------------
// Inline Rich Text + Custom `drawBehind` Decorations
// ---------------------------------------------------------------------------

private data class LocalDecorRange(val start: Int, val end: Int)
private data class LocalMarkRange(val start: Int, val end: Int, val color: Color)

private class BuiltInlineText(
    val annotated: AnnotatedString,
    val inlineContent: Map<String, InlineTextContent>,
    val solidUnderlines: List<LocalDecorRange>,
    val dashedUnderlines: List<LocalDecorRange>,
    val kbdSpans: List<LocalDecorRange>,
    val mentionSpans: List<LocalDecorRange>,
    val overlayHighlights: List<LocalMarkRange>,
    val findLocalOffset: Int,
)

@Composable
internal fun ProseInlineText(
    runs: List<InlineRun>,
    color: Color,
    style: TextStyle,
    env: ProseRenderEnv,
    modifier: Modifier = Modifier,
    textAlign: TextAlign = TextAlign.Unspecified,
    softWrap: Boolean = true,
    maxLines: Int = Int.MAX_VALUE,
) {
    if (runs.isEmpty()) return
    val colors = TimelineTheme.colors
    val prose = TimelineTheme.prose
    val surfaces = LocalRiffetSurfaces.current
    val anchor = LocalFindAnchor.current
    val files = LocalFileAccess.current
    val candidateByRaw = remember(runs, files) {
        if (files == null) emptyMap()
        else buildMap {
            for (run in runs) {
                val raw = when (run) {
                    is InlineRun.Code -> run.filePath?.takeIf { it.isNotEmpty() } ?: codeFileMention(run.text)?.path
                    is InlineRun.Link -> if (run.linkKind == LinkKind.File) run.filePath?.takeIf { it.isNotEmpty() } ?: run.href else null
                    else -> null
                } ?: continue
                if (raw !in this) {
                    files.filePath(files.resolve(raw))?.let { put(raw, it) }
                }
            }
        }
    }
    val previewable = rememberPreviewableFiles(files, remember(candidateByRaw) { candidateByRaw.values.distinct() })
    val resolvedFiles = remember(candidateByRaw, previewable) {
        buildMap {
            for ((raw, candidate) in candidateByRaw) {
                previewable[candidate]?.let { put(raw, it) }
            }
        }
    }

    val built = remember(runs, color, style, colors, prose, surfaces, env, resolvedFiles) {
        buildInlineText(runs, color, style, colors, prose, env, resolvedFiles)
    }
    var layoutResult by remember(built.annotated) { mutableStateOf<TextLayoutResult?>(null) }
    val hasFind = built.findLocalOffset >= 0
    val findSpan: () -> Pair<Float, Float>? = remember(built.findLocalOffset) { { findLineSpan(layoutResult, built.findLocalOffset) } }

    val kbdFill = surfaces.card
    val kbdBorder = colors.lineStrong
    val underlineColor = colors.lineStrong
    val mentionFill = colors.accentSoft

    val hasDecorations = built.solidUnderlines.isNotEmpty() || built.dashedUnderlines.isNotEmpty() ||
        built.kbdSpans.isNotEmpty() || built.mentionSpans.isNotEmpty() || built.overlayHighlights.isNotEmpty()

    val decorMod = if (hasDecorations) {
        Modifier.drawBehind {
            val layout = layoutResult ?: return@drawBehind
            val textLen = layout.layoutInput.text.length
            if (textLen == 0) return@drawBehind

            val strokePx = 1.dp.toPx()
            val underlineOff = 2.5.dp.toPx()
            val dashEffect = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 2.dp.toPx()), 0f)
            val markRadius = CornerRadius(3.dp.toPx(), 3.dp.toPx())
            val chipRadius = CornerRadius(5.dp.toPx(), 5.dp.toPx())
            val codeInset = 2.dp.toPx()

            for (mark in built.overlayHighlights) {
                drawSpanPills(layout, mark.start, mark.end, textLen, mark.color, 1.dp.toPx(), 1.dp.toPx(), 2f, markRadius)
            }
            for (mention in built.mentionSpans) {
                drawSpanPills(layout, mention.start, mention.end, textLen, mentionFill, 2.dp.toPx(), codeInset, 4f, chipRadius)
            }

            val kbdPadX = 2.dp.toPx()
            val kbdPadY = 2.dp.toPx()
            val bevelPx = 1.dp.toPx()
            for (kbd in built.kbdSpans) {
                forEachLineSegment(layout, kbd.start, kbd.end, textLen) { l, r, top, bottom, _ ->
                    val rectTop = top + kbdPadY
                    val rectLeft = l - kbdPadX
                    val sz = Size((r - l) + kbdPadX * 2f, (bottom - top - kbdPadY * 2f - bevelPx).coerceAtLeast(6f))
                    drawRoundRect(kbdBorder, Offset(rectLeft, rectTop + bevelPx), sz, chipRadius)
                    drawRoundRect(kbdFill, Offset(rectLeft, rectTop), sz, chipRadius)
                    drawRoundRect(kbdBorder, Offset(rectLeft, rectTop), sz, chipRadius, style = Stroke(width = strokePx))
                }
            }
            for (u in built.solidUnderlines) {
                drawSpanUnderline(layout, u.start, u.end, textLen, underlineColor, underlineOff, strokePx, null)
            }
            for (u in built.dashedUnderlines) {
                drawSpanUnderline(layout, u.start, u.end, textLen, underlineColor, underlineOff, strokePx, dashEffect)
            }
        }
    } else Modifier

    Text(
        text = built.annotated,
        inlineContent = built.inlineContent,
        style = if (textAlign != TextAlign.Unspecified) style.copy(textAlign = textAlign) else style,
        color = color,
        softWrap = softWrap,
        maxLines = maxLines,
        overflow = TextOverflow.Clip,
        onTextLayout = { layoutResult = it },
        modifier = modifier.findAnchor(anchor, hasFind, findSpan).then(decorMod),
    )
}

private fun DrawScope.drawSpanPills(
    layout: TextLayoutResult, start: Int, end: Int, textLen: Int,
    color: Color, padX: Float, insetY: Float, minH: Float, radius: CornerRadius,
) {
    forEachLineSegment(layout, start, end, textLen) { l, r, top, bottom, _ ->
        drawRoundRect(color, Offset(l - padX, top + insetY), Size((r - l) + padX * 2f, (bottom - top - insetY * 2f).coerceAtLeast(minH)), radius)
    }
}

private fun DrawScope.drawSpanUnderline(
    layout: TextLayoutResult, start: Int, end: Int, textLen: Int,
    color: Color, offsetPx: Float, strokePx: Float, pathEffect: PathEffect?,
) {
    forEachLineSegment(layout, start, end, textLen) { l, r, _, bottom, baseline ->
        val y = min(baseline + offsetPx, bottom - strokePx * 0.5f)
        drawLine(color, Offset(l, y), Offset(r, y), strokeWidth = strokePx, pathEffect = pathEffect)
    }
}

/**
 * Splits `[start, end)` into per-line horizontal bounding segments using exact character bounding boxes
 * (`getBoundingBox(segStart)` and `getBoundingBox(safeLast)`). Avoids `getHorizontalPosition(segEnd)`
 * snapping to `0f` on the next line during no-space CJK or long-URL wrapping, and handles LTR/RTL cleanly.
 */
internal inline fun forEachLineSegment(
    layout: TextLayoutResult,
    start: Int,
    end: Int,
    textLen: Int,
    draw: (left: Float, right: Float, top: Float, bottom: Float, baseline: Float) -> Unit,
) {
    val s = start.coerceIn(0, textLen)
    val e = end.coerceIn(s, textLen)
    if (e <= s || textLen <= 0 || layout.lineCount <= 0) return
    val text = layout.layoutInput.text
    val firstLine = layout.getLineForOffset(s).coerceIn(0, layout.lineCount - 1)
    val lastLine = layout.getLineForOffset((e - 1).coerceAtLeast(s)).coerceIn(firstLine, layout.lineCount - 1)
    for (line in firstLine..lastLine) {
        val segStart = max(s, layout.getLineStart(line))
        val segEnd = min(e, layout.getLineEnd(line, visibleEnd = true))
        if (segEnd <= segStart) continue
        val rawLast = segEnd - 1
        val safeLast = if (
            rawLast > segStart && rawLast < text.length &&
            text[rawLast].isLowSurrogate() && text[rawLast - 1].isHighSurrogate()
        ) rawLast - 1 else rawLast
        if (segStart !in 0 until textLen || safeLast !in 0 until textLen) continue
        val firstBox = layout.getBoundingBox(segStart)
        val lastBox = if (safeLast == segStart) firstBox else layout.getBoundingBox(safeLast)
        val left = min(firstBox.left, lastBox.left)
        val right = max(firstBox.right, lastBox.right)
        if (right <= left) continue
        draw(left, right, layout.getLineTop(line), layout.getLineBottom(line), layout.getLineBaseline(line))
    }
}

private fun buildInlineText(
    runs: List<InlineRun>,
    bodyColor: Color,
    style: TextStyle,
    colors: RiffetColors,
    prose: ProseScale,
    env: ProseRenderEnv,
    resolvedFiles: Map<String, String>,
): BuiltInlineText {
    val inlineContent = LinkedHashMap<String, InlineTextContent>()
    val solidUnderlines = ArrayList<LocalDecorRange>()
    val dashedUnderlines = ArrayList<LocalDecorRange>()
    val kbdSpans = ArrayList<LocalDecorRange>()
    val mentionSpans = ArrayList<LocalDecorRange>()
    val overlayHighlights = ArrayList<LocalMarkRange>()
    var findLocalOffset = -1

    val bodyFontSp = if (style.fontSize.isSpecified) style.fontSize.value else 16f
    val smallScriptSize = (bodyFontSp * 0.75f).sp
    val kbdFontSize = (bodyFontSp * 0.85f).sp
    val codeSpanBase = prose.code.toSpanStyle()

    val annotated = buildAnnotatedString {
        var inlineIdSeq = 0

        fun recordOverlays(run: InlineRun, localStart: Int, localEnd: Int) {
            if (localEnd <= localStart) return
            val visStart = run.visUtf16Start
            val visEnd = run.visUtf16End
            if (visEnd <= visStart) return
            val localLen = localEnd - localStart
            for (mark in env.markHighlights) {
                val ovStart = max(visStart, mark.visStart)
                val ovEnd = min(visEnd, mark.visEnd)
                if (ovEnd > ovStart) {
                    val ls = localStart + (ovStart - visStart).coerceAtMost(localLen)
                    val le = localStart + (ovEnd - visStart).coerceAtMost(localLen)
                    if (le > ls) overlayHighlights.add(LocalMarkRange(ls, le, markOverlayColor(mark.color, colors)))
                }
            }
            env.findVisRange?.let { range ->
                val ovStart = max(visStart, range.first)
                val ovEnd = min(visEnd, range.last + 1)
                if (ovEnd > ovStart) {
                    val ls = localStart + (ovStart - visStart).coerceAtMost(localLen)
                    val le = localStart + (ovEnd - visStart).coerceAtMost(localLen)
                    if (le > ls) {
                        if (findLocalOffset < 0) findLocalOffset = ls
                        overlayHighlights.add(LocalMarkRange(ls, le, colors.warningSoft))
                    }
                }
            }
        }

        fun baseStyleSpan(runStyle: Int) = SpanStyle(
            fontWeight = if ((runStyle and InlineStyle.STRONG) != 0) FontWeight.Medium else null,
            fontStyle = if ((runStyle and InlineStyle.EMPHASIS) != 0) FontStyle.Italic else null,
            textDecoration = if ((runStyle and InlineStyle.STRIKETHROUGH) != 0) TextDecoration.LineThrough else null,
        )

        for (run in runs) {
            val styleSpan = baseStyleSpan(run.style)
            when (run) {
                is InlineRun.Text -> {
                    val start = length
                    withStyle(styleSpan) { append(run.text) }
                    recordOverlays(run, start, length)
                }
                is InlineRun.Code -> {
                    val mention = if (resolvedFiles.isNotEmpty()) codeFileMention(run.text) else null
                    val rawFile = run.filePath?.takeIf { it.isNotEmpty() } ?: mention?.path
                    val resolvedFile = rawFile?.let { resolvedFiles[it] }
                    val resolvedLine = run.fileLine.takeIf { it > 0 } ?: mention?.line
                    val start = length
                    if (resolvedFile != null) {
                        withLink(LinkAnnotation.Clickable("file:$resolvedFile") { env.onOpenFile(resolvedFile, resolvedLine) }) {
                            withStyle(styleSpan.merge(codeSpanBase.copy(color = bodyColor))) { append(run.text) }
                        }
                        dashedUnderlines.add(LocalDecorRange(start, length))
                    } else {
                        withStyle(styleSpan.merge(codeSpanBase.copy(color = colors.fg2))) { append(run.text) }
                    }
                    recordOverlays(run, start, length)
                }
                is InlineRun.Link -> {
                    val start = length
                    when (run.linkKind) {
                        LinkKind.File -> {
                            val rawPath = run.filePath?.takeIf { it.isNotEmpty() } ?: run.href
                            val targetPath = resolvedFiles[rawPath]
                            val targetLine = run.fileLine.takeIf { it > 0 }
                            if (targetPath != null) {
                                withLink(LinkAnnotation.Clickable("file:$targetPath") { env.onOpenFile(targetPath, targetLine) }) {
                                    withStyle(styleSpan.copy(color = colors.accent)) { append(run.text.ifEmpty { targetPath }) }
                                }
                                dashedUnderlines.add(LocalDecorRange(start, length))
                            } else {
                                withStyle(styleSpan) { append(run.text.ifEmpty { rawPath }) }
                            }
                        }
                        LinkKind.Web -> {
                            withLink(LinkAnnotation.Clickable("web:${run.href}") { env.onOpenUrl(run.href) }) {
                                withStyle(styleSpan.copy(color = colors.accent)) { append(run.text.ifEmpty { run.href }) }
                            }
                            solidUnderlines.add(LocalDecorRange(start, length))
                        }
                        LinkKind.Artifact -> {
                            val targetPath = run.filePath.orEmpty()
                            withLink(LinkAnnotation.Clickable("artifact:${run.href}") { env.onOpenArtifact(targetPath, run.href) }) {
                                withStyle(styleSpan.copy(color = colors.accent)) { append(run.text.ifEmpty { run.title.ifEmpty { run.href } }) }
                            }
                            solidUnderlines.add(LocalDecorRange(start, length))
                        }
                        LinkKind.Text -> withStyle(styleSpan) { append(run.text) }
                    }
                    recordOverlays(run, start, length)
                }
                is InlineRun.MathInline -> {
                    val scene = run.scene
                    if (scene != null && scene.supported && scene.width > 0f && (scene.ascent + scene.descent) > 0f) {
                        val id = "math_${inlineIdSeq++}"
                        val start = length
                        val mathOverlays = ArrayList<Color>(2)
                        if (run.visUtf16End > run.visUtf16Start) {
                            for (mark in env.markHighlights) {
                                if (min(run.visUtf16End, mark.visEnd) > max(run.visUtf16Start, mark.visStart)) {
                                    mathOverlays.add(markOverlayColor(mark.color, colors))
                                }
                            }
                            env.findVisRange?.let { range ->
                                if (min(run.visUtf16End, range.last + 1) > max(run.visUtf16Start, range.first)) {
                                    if (findLocalOffset < 0) findLocalOffset = start
                                    mathOverlays.add(colors.warningSoft)
                                }
                            }
                        }
                        val mathFontSp = bodyFontSp * 1.05f
                        val widthSp = max(scene.width * mathFontSp + 2f, mathFontSp * 0.5f)
                        val heightSp = max((scene.ascent + scene.descent) * mathFontSp + 2f, mathFontSp)
                        inlineContent[id] = InlineTextContent(Placeholder(widthSp.sp, heightSp.sp, PlaceholderVerticalAlign.TextCenter)) {
                            val hlMod = if (mathOverlays.isEmpty()) Modifier else Modifier.drawBehind {
                                val r = CornerRadius(3.dp.toPx(), 3.dp.toPx())
                                for (bg in mathOverlays) drawRoundRect(color = bg, cornerRadius = r)
                            }
                            Box(modifier = hlMod, contentAlignment = Alignment.Center) {
                                MathSceneCanvas(scene = scene, fontSize = mathFontSp.sp, color = bodyColor)
                            }
                        }
                        appendInlineContent(id, alternateText = run.tex.ifEmpty { "�" })
                    } else {
                        val start = length
                        withStyle(codeSpanBase.copy(color = colors.fg2)) { append(run.tex.ifEmpty { run.text }) }
                        recordOverlays(run, start, length)
                    }
                }
                is InlineRun.ImageInline -> {
                    val start = length
                    withStyle(styleSpan.copy(color = colors.fg3)) { append(run.alt.ifEmpty { run.localPath.ifEmpty { run.src } }) }
                    recordOverlays(run, start, length)
                }
                is InlineRun.Kbd -> {
                    append(" ")
                    val start = length
                    withStyle(styleSpan.merge(SpanStyle(fontFamily = prose.monoFamily, fontSize = kbdFontSize, fontWeight = FontWeight.Medium, color = colors.fg))) {
                        append(run.text)
                    }
                    kbdSpans.add(LocalDecorRange(start, length))
                    recordOverlays(run, start, length)
                    append(" ")
                }
                is InlineRun.Sup -> {
                    val start = length
                    withStyle(styleSpan.copy(baselineShift = BaselineShift.Superscript, fontSize = smallScriptSize)) { append(run.text) }
                    recordOverlays(run, start, length)
                }
                is InlineRun.Sub -> {
                    val start = length
                    withStyle(styleSpan.copy(baselineShift = BaselineShift.Subscript, fontSize = smallScriptSize)) { append(run.text) }
                    recordOverlays(run, start, length)
                }
                is InlineRun.Break -> append(if (run.hard) "\n" else " ")
                is InlineRun.FootnoteRef -> {
                    val start = length
                    withStyle(SpanStyle(color = colors.accent, baselineShift = BaselineShift.Superscript, fontSize = smallScriptSize, fontWeight = FontWeight.Medium)) {
                        append(run.text.ifEmpty { "[${run.index}]" })
                    }
                    recordOverlays(run, start, length)
                }
                is InlineRun.Citation -> {
                    val id = "cite_${inlineIdSeq++}"
                    val pillText = run.id.ifEmpty { run.label.take(6).ifEmpty { "1" } }
                    val pillWidthSp = citationPillWidthSp(pillText)
                    inlineContent[id] = InlineTextContent(Placeholder(pillWidthSp.sp, (bodyFontSp * 0.95f).sp, PlaceholderVerticalAlign.TextTop)) {
                        DisableSelection { CitationPill(pillText) { env.onCitationClick(run) } }
                    }
                    // Compose `appendInlineContent` asserts `alternateText.isNotEmpty()`; use U+200B as minimal non-visual placeholder.
                    appendInlineContent(id, alternateText = "​")
                }
                is InlineRun.Mention -> {
                    val start = length
                    withStyle(styleSpan.copy(color = colors.accent, fontWeight = FontWeight.Medium)) { append(run.text.ifEmpty { "@${run.target}" }) }
                    mentionSpans.add(LocalDecorRange(start, length))
                    recordOverlays(run, start, length)
                }
            }
        }
    }

    return BuiltInlineText(
        annotated, inlineContent, solidUnderlines, dashedUnderlines,
        kbdSpans, mentionSpans, overlayHighlights, findLocalOffset,
    )
}

@Composable
private fun CitationPill(label: String, onClick: () -> Unit) {
    val colors = TimelineTheme.colors
    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier.clip(CircleShape).background(colors.accentSoft).clickable(role = Role.Button, onClick = onClick).padding(horizontal = 4.dp, vertical = 1.dp),
    ) {
        Text(
            text = label,
            style = TimelineTheme.type.caption.copy(fontSize = 10.sp, lineHeight = 12.sp, fontWeight = FontWeight.Medium, fontFeatureSettings = "tnum"),
            color = colors.accent,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun CitationSourceDialog(
    citation: InlineRun.Citation,
    onOpenUrl: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TimelineTheme.colors
    val title = citation.label.ifEmpty { citation.id }
    val safeUrl = citation.url.trim().takeIf(::isSafeExternalUrl)
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title, maxLines = 2, overflow = TextOverflow.Ellipsis) },
        text = safeUrl?.let { url -> { Text(url, style = TimelineTheme.type.codeSmall, color = colors.fg2) } },
        confirmButton = {
            if (safeUrl != null) {
                RiffetTextButton(onClick = { onOpenUrl(safeUrl) }) {
                    Icon(RiffetIcons.ExternalLink, contentDescription = null, tint = colors.accent, modifier = Modifier.size(14.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(stringResource(Res.string.settings_open), maxLines = 1)
                }
            } else {
                RiffetTextButton(onClick = onDismiss) { Text(stringResource(Res.string.timeline_close)) }
            }
        },
        dismissButton = if (safeUrl != null) {
            { RiffetTextButton(onClick = onDismiss) { Text(stringResource(Res.string.timeline_close)) } }
        } else null,
    )
}
