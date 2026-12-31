package riffet.ui.timeline

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onVisibilityChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.isSpecified
import androidx.compose.ui.unit.sp
import org.jetbrains.compose.resources.stringResource
import riffet.prose.*
import riffet.theme.RiffetCodeColors
import riffet.theme.RiffetColors
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.gesture.riffetHorizontalScroll
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.preview.htmlPreviewSupported
import riffet.ui.theme.LocalRiffetMotion
import riffet_mobile.shared.generated.resources.*
import kotlin.math.max
import kotlin.math.min

// ---------------------------------------------------------------------------
// Offline Vector Math (`MathSceneCanvas`) + Tier-2 Fallback
// ---------------------------------------------------------------------------

private class MeasuredMathGlyph(val xPx: Float, val yPx: Float, val layout: TextLayoutResult)

/**
 * Pure-Compose offline vector math renderer consuming Rust [MathScene] commands (`rules`, `paths`, `glyphs`).
 * Zero `AndroidView(WebView)` allocations; exact baseline placement via [TextMeasurer].
 */
@Composable
internal fun MathSceneCanvas(scene: MathScene, fontSize: TextUnit, color: Color, modifier: Modifier = Modifier) {
    val density = LocalDensity.current
    val monoFamily = TimelineTheme.prose.monoFamily
    val measurer = rememberTextMeasurer()
    val emPx = with(density) { (if (fontSize.isSpecified) fontSize else 16.sp).toPx() }.coerceAtLeast(8f)
    val totalHeightEm = (scene.ascent + scene.descent).coerceAtLeast(0.8f)
    val widthDp = with(density) { (scene.width.coerceAtLeast(0.4f) * emPx + 2f).toDp() }
    val heightDp = with(density) { (totalHeightEm * emPx + 2f).toDp() }

    val measuredGlyphs = remember(scene, emPx, color, monoFamily, density) {
        measureMathGlyphs(scene, emPx, color, monoFamily, measurer, density)
    }
    val vectorPaths = remember(scene, emPx) {
        scene.paths.mapNotNull { mp ->
            if (mp.points.size < 2) return@mapNotNull null
            val path = Path().apply {
                moveTo(mp.points[0].x * emPx, mp.points[0].y * emPx)
                for (i in 1 until mp.points.size) lineTo(mp.points[i].x * emPx, mp.points[i].y * emPx)
            }
            path to max(mp.strokeWidth * emPx, 1f)
        }
    }

    Canvas(modifier.size(width = widthDp, height = heightDp)) {
        for (rule in scene.rules) {
            drawRect(color, Offset(rule.x * emPx, rule.y * emPx), Size(max(rule.w * emPx, 1f), max(rule.h * emPx, 1f)))
        }
        for ((path, strokeWidth) in vectorPaths) {
            drawPath(path, color, style = Stroke(strokeWidth, cap = StrokeCap.Round, join = StrokeJoin.Round))
        }
        for (glyph in measuredGlyphs) {
            drawText(glyph.layout, color = color, topLeft = Offset(glyph.xPx, glyph.yPx - glyph.layout.firstBaseline))
        }
    }
}

private fun measureMathGlyphs(
    scene: MathScene, emPx: Float, color: Color, monoFamily: FontFamily, measurer: TextMeasurer, density: Density,
): List<MeasuredMathGlyph> = scene.glyphs.map { g ->
    val glyphFontSp = with(density) { (emPx * g.scale.coerceAtLeast(0.35f)).toSp() }
    val (family, weight, fontStyle) = when (g.style) {
        MathGlyphStyle.Roman, MathGlyphStyle.Operator -> Triple(FontFamily.Serif, FontWeight.Normal, FontStyle.Normal)
        MathGlyphStyle.Italic -> Triple(FontFamily.Serif, FontWeight.Normal, FontStyle.Italic)
        MathGlyphStyle.Bold, MathGlyphStyle.Blackboard -> Triple(FontFamily.Serif, FontWeight.Bold, FontStyle.Normal)
        MathGlyphStyle.BoldItalic -> Triple(FontFamily.Serif, FontWeight.Bold, FontStyle.Italic)
        MathGlyphStyle.Mono -> Triple(monoFamily, FontWeight.Normal, FontStyle.Normal)
    }
    val layout = measurer.measure(
        g.text,
        TextStyle(color = color, fontSize = glyphFontSp, fontFamily = family, fontWeight = weight, fontStyle = fontStyle),
        maxLines = 1,
        softWrap = false,
    )
    MeasuredMathGlyph(g.x * emPx, g.y * emPx, layout)
}

@Composable
internal fun ProseMathBlockView(block: DisplayBlock.MathBlock, env: ProseRenderEnv) {
    val colors = TimelineTheme.colors
    val anchor = LocalFindAnchor.current
    val hasFind = remember(block.visUtf16Start, block.visUtf16End, env.findVisRange) {
        val r = env.findVisRange
        r != null && block.visUtf16End > block.visUtf16Start && min(block.visUtf16End, r.last + 1) > max(block.visUtf16Start, r.first)
    }
    val overlayColors = remember(block.visUtf16Start, block.visUtf16End, env.markHighlights, hasFind, colors) {
        buildList {
            if (block.visUtf16End > block.visUtf16Start) {
                for (mark in env.markHighlights) {
                    if (min(block.visUtf16End, mark.visEnd) > max(block.visUtf16Start, mark.visStart)) {
                        add(markOverlayColor(mark.color, colors))
                    }
                }
                if (hasFind) add(colors.warningSoft)
            }
        }
    }
    val hlMod = if (overlayColors.isEmpty()) Modifier else Modifier.drawBehind {
        val radius = CornerRadius(4.dp.toPx(), 4.dp.toPx())
        for (bg in overlayColors) drawRoundRect(color = bg, cornerRadius = radius)
    }

    val scene = block.scene
    if (scene != null && scene.supported && scene.width > 0f) {
        val displayFontSize = if (env.style.fontSize.isSpecified) env.style.fontSize * 1.15f else 18.sp
        val scrollState = rememberScrollState()
        BoxWithConstraints(Modifier.fillMaxWidth().findAnchor(anchor, hasFind)) {
            Box(Modifier.fillMaxWidth().riffetHorizontalScroll(scrollState).padding(vertical = 8.dp)) {
                Box(Modifier.widthIn(min = this@BoxWithConstraints.maxWidth), contentAlignment = Alignment.Center) {
                    Box(hlMod.padding(horizontal = 4.dp, vertical = 2.dp)) {
                        MathSceneCanvas(scene = scene, fontSize = displayFontSize, color = env.color)
                    }
                }
            }
        }
    } else {
        MathFormula(block.tex, display = true, color = env.color, modifier = Modifier.fillMaxWidth().findAnchor(anchor, hasFind).then(hlMod))
    }
}

// ---------------------------------------------------------------------------
// Frameless Smart Damped Table (`ProseSmartTable`)
// ---------------------------------------------------------------------------

@Composable
internal fun ProseSmartTable(block: DisplayBlock.Table, env: ProseRenderEnv, page: ProsePage? = null) {
    val colCount = block.columns.size
    if (colCount == 0 || block.rows.isEmpty()) return

    val colors = TimelineTheme.colors
    val prose = TimelineTheme.prose
    val surfaces = LocalRiffetSurfaces.current
    val designMetrics = LocalInterfaceStyle.current.metrics
    val density = LocalDensity.current
    val tableStyle = prose.table.copy(fontFeatureSettings = "tnum")
    val emDp = with(density) { (if (tableStyle.fontSize.isSpecified) tableStyle.fontSize else 13.sp).toDp() }
    val padV = prose.tableCellVertical
    val padH = prose.tableCellHorizontal

    val colMinWidths = remember(block.columns, block.rows, emDp, padH) {
        block.columns.mapIndexed { idx, spec ->
            val hPad = when {
                colCount == 1 -> 0.dp
                idx == 0 || idx == colCount - 1 -> padH
                else -> padH * 2
            }
            when {
                // Rust `minEmX10` already includes border-box horizontal padding; do not double-add `hPad`.
                spec.minEmX10 > 0 -> emDp * (spec.minEmX10 / 10f)
                spec.isShort -> {
                    var maxUnits = 0
                    for (row in block.rows) {
                        val cell = row.getOrNull(idx) ?: continue
                        var units = 0
                        for (run in cell.runs) units += displayCharUnits(run.text)
                        if (units > maxUnits) maxUnits = units
                    }
                    (emDp * (maxUnits * 0.58f + 0.8f)).coerceAtLeast(56.dp) + hPad
                }
                else -> 96.dp + hPad
            }
        }
    }
    val totalMinWidth = remember(colMinWidths) { colMinWidths.fold(0.dp) { acc, w -> acc + w } }
    val scrollState = page?.horizontal ?: rememberScrollState()
    val fadeWidth = 28.dp
    val fadeColor = surfaces.page

    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val fillScale = if (totalMinWidth > 0.dp && totalMinWidth < maxWidth) maxWidth / totalMinWidth else 1f
        val resolvedWidths = colMinWidths.map { it * fillScale }
        val tableWidth = if (fillScale > 1f) maxWidth else totalMinWidth

        Box(
            modifier = Modifier.fillMaxWidth().drawWithContent {
                drawContent()
                val fadePx = fadeWidth.toPx().coerceAtMost(size.width * 0.25f)
                if (scrollState.value > 0) {
                    drawRect(Brush.horizontalGradient(listOf(fadeColor, fadeColor.copy(alpha = 0f)), 0f, fadePx), Offset.Zero, Size(fadePx, size.height))
                }
                if (scrollState.maxValue > 0 && scrollState.value < scrollState.maxValue) {
                    drawRect(Brush.horizontalGradient(listOf(fadeColor.copy(alpha = 0f), fadeColor), size.width - fadePx, size.width), Offset(size.width - fadePx, 0f), Size(fadePx, size.height))
                }
            },
        ) {
            Box(Modifier.riffetHorizontalScroll(scrollState)) {
                Column(Modifier.width(tableWidth)) {
                    for (rowIndex in page?.slice?.rows ?: block.rows.indices) {
                        val rowCells = block.rows[rowIndex]
                        val isHeader = rowIndex == 0
                        if (rowIndex > 1) HorizontalDivider(thickness = designMetrics.hairlineWidth, color = colors.line)
                        Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min)) {
                            for (col in 0 until colCount) {
                                val spec = block.columns[col]
                                val cell = rowCells.getOrNull(col)
                                val startPad = if (col == 0) 0.dp else padH
                                val endPad = if (col == colCount - 1) 0.dp else padH
                                val align = when (spec.align) {
                                    TableAlign.Center -> TextAlign.Center
                                    TableAlign.Right -> TextAlign.End
                                    else -> TextAlign.Start
                                }
                                val boxAlign = when (spec.align) {
                                    TableAlign.Center -> Alignment.TopCenter
                                    TableAlign.Right -> Alignment.TopEnd
                                    else -> Alignment.TopStart
                                }
                                Box(
                                    modifier = Modifier.width(resolvedWidths[col]).fillMaxHeight().padding(start = startPad, end = endPad, top = padV, bottom = padV),
                                    contentAlignment = boxAlign,
                                ) {
                                    if (cell != null && cell.runs.isNotEmpty()) {
                                        val shortCell = cell.isShort && spec.isShort
                                        ProseInlineText(
                                            runs = cell.runs,
                                            color = if (isHeader) colors.fg2 else env.color,
                                            style = if (isHeader) tableStyle.copy(fontWeight = FontWeight.Medium) else tableStyle,
                                            env = env,
                                            textAlign = align,
                                            softWrap = !shortCell,
                                            maxLines = if (shortCell) 1 else Int.MAX_VALUE,
                                        )
                                    }
                                }
                            }
                        }
                        if (isHeader) HorizontalDivider(thickness = 1.dp, color = colors.lineStrong)
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 14-Role Line-Sliced Code Block (`ProseCodeBlock`)
// ---------------------------------------------------------------------------

/** Maps a Rust `SyntaxRole` discriminant (`0..=16`) to the active Riffet code palette. */
internal fun syntaxRoleSpanStyle(
    role: SyntaxRole, italic: Boolean, colors: RiffetColors, codeColors: RiffetCodeColors,
): SpanStyle? {
    val tint: Color? = when (role) {
        SyntaxRole.Plain -> null
        SyntaxRole.Comment -> codeColors.comment
        SyntaxRole.Keyword -> codeColors.keyword
        SyntaxRole.String -> codeColors.string
        SyntaxRole.Number -> codeColors.number
        SyntaxRole.Constant -> codeColors.constant
        SyntaxRole.Declaration -> codeColors.declaration
        SyntaxRole.Type -> codeColors.type
        SyntaxRole.Property -> codeColors.property
        SyntaxRole.Namespace -> codeColors.namespace
        SyntaxRole.Tag -> codeColors.tag
        SyntaxRole.Attribute -> codeColors.attribute
        SyntaxRole.Annotation -> codeColors.annotation
        SyntaxRole.Escape -> codeColors.escape
        SyntaxRole.Heading -> codeColors.heading
        SyntaxRole.Punctuation -> colors.fg3
        SyntaxRole.Link -> colors.accent
    }
    val useItalic = italic || (role == SyntaxRole.Comment && codeColors.commentItalic)
    if (tint == null && !useItalic) return null
    return SpanStyle(color = tint ?: Color.Unspecified, fontStyle = if (useItalic) FontStyle.Italic else null)
}

/**
 * Builds one line-sliced highlighted [AnnotatedString] chunk, converting Rust UTF-8 [HighlightToken.byteLen]
 * spans into exact Kotlin UTF-16 character offsets (safe across CJK and astral emoji).
 */
internal fun buildHighlightedCodePiece(
    lines: List<String>,
    highlightLines: List<List<HighlightToken>>,
    startLine: Int,
    endLineExclusive: Int,
    colors: RiffetColors,
    codeColors: RiffetCodeColors,
): AnnotatedString = buildAnnotatedString {
    for (lineIdx in startLine until endLineExclusive) {
        if (lineIdx > startLine) append('\n')
        val lineText = lines[lineIdx]
        val lineStartChar = length
        append(lineText)
        val tokens = highlightLines.getOrNull(lineIdx) ?: continue
        if (tokens.isEmpty() || lineText.isEmpty()) continue

        var charPos = 0
        val lineLen = lineText.length
        for (tok in tokens) {
            if (tok.byteLen <= 0 || charPos >= lineLen) continue
            val tokStart = charPos
            var remainingBytes = tok.byteLen
            while (remainingBytes > 0 && charPos < lineLen) {
                val ch = lineText[charPos]
                if (ch.isHighSurrogate() && charPos + 1 < lineLen && lineText[charPos + 1].isLowSurrogate()) {
                    remainingBytes -= 4
                    charPos += 2
                } else {
                    val code = ch.code
                    remainingBytes -= when { code <= 0x7F -> 1; code <= 0x7FF -> 2; else -> 3 }
                    charPos += 1
                }
            }
            if (charPos > tokStart) {
                syntaxRoleSpanStyle(tok.role, tok.italic, colors, codeColors)?.let {
                    addStyle(it, lineStartChar + tokStart, lineStartChar + charPos)
                }
            }
        }
    }
}

@Composable
internal fun ProseCodeBlock(block: DisplayBlock.Code, env: ProseRenderEnv, page: ProsePage? = null) {
    val slice = page?.slice
    val colors = TimelineTheme.colors
    val codeColors = TimelineTheme.codeColors
    val designMetrics = LocalInterfaceStyle.current.metrics
    val anchor = LocalFindAnchor.current

    val files = LocalFileAccess.current
    val citePath = block.citePath?.takeIf { it.isNotBlank() }
    val citeCandidate = remember(citePath, files) {
        if (citePath == null || files == null) null else files.filePath(files.resolve(citePath))
    }
    val citePreviewable = rememberPreviewableFiles(files, remember(citeCandidate) { listOfNotNull(citeCandidate) })
    val resolvedCitePath = citeCandidate?.let { citePreviewable[it] }
    val label = if (citePath != null) "$citePath · L${block.citeStart}–${block.citeEnd}" else block.lang.ifBlank { "text" }.uppercase()
    val htmlPreviewable = htmlPreviewSupported &&
        ((block.codeFlags and CodeFlags.HTML_SVG_PREVIEWABLE) != 0 || block.lang.lowercase() in contentPreviewLanguages)
    var preview by remember(block.id) { mutableStateOf(false) }

    val chars = slice?.codeChars
    val first = chars == null || chars.first == 0
    val last = chars == null || chars.last == block.code.lastIndex
    val rawLines = remember(block.code, chars) {
        (if (chars == null) block.code else block.code.substring(chars)).split('\n')
    }
    val highlights = remember(block.highlightLines, slice) {
        val lines = block.highlightLines
        val rows = slice?.rows
        if (rows == null || lines.isEmpty()) lines else lines.subList(min(rows.first, lines.size), min(rows.last + 1, lines.size))
    }
    val lineVisStarts = remember(rawLines, block.visUtf16Start, chars) {
        buildLineVisStarts(block.visUtf16Start + (chars?.first ?: 0), rawLines.size) { rawLines[it].length }
    }
    val pieceCount = remember(rawLines.size) { ((rawLines.size - 1) / PROSE_CODE_PIECE_LINES) + 1 }
    val progressive = pieceCount > 3 && block.highlightLines.isNotEmpty()
    val visibleFlags = remember(pieceCount, progressive) { if (progressive) List(pieceCount) { mutableStateOf(it < 2) } else emptyList() }
    val lineStyle = if (env.codeStyle.lineHeight.isSpecified) env.codeStyle else env.codeStyle.copy(lineHeight = 20.sp)

    val edge = LocalInterfaceStyle.current.controlRadius
    val top = if (first) edge else 0.dp
    val bottom = if (last) edge else 0.dp
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(top, top, bottom, bottom)).background(LocalRiffetSurfaces.current.card)) {
        if (first) Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().height(36.dp).padding(start = 12.dp, end = 2.dp)) {
            Text(
                text = label,
                style = TimelineTheme.type.caption.copy(fontFamily = TimelineTheme.type.monoFamily, letterSpacing = if (citePath != null) 0.sp else 0.5.sp),
                color = if (resolvedCitePath != null) colors.accent else colors.fg3,
                maxLines = 1,
                overflow = if (citePath != null) TextOverflow.StartEllipsis else TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).then(
                    if (resolvedCitePath != null) Modifier.clickable(role = Role.Button) { env.onOpenFile(resolvedCitePath, block.citeStart.takeIf { it > 0 }) } else Modifier,
                ),
            )
            if (htmlPreviewable) {
                Chip(stringResource(if (preview) Res.string.timeline_source else Res.string.timeline_preview)) { preview = !preview }
            }
            CopyTextButton(block.code, stringResource(Res.string.timeline_copy_code), size = 34.dp)
        }
        if (first) Box(Modifier.fillMaxWidth().height(designMetrics.hairlineWidth).background(colors.lineSoft))
        if (htmlPreviewable && preview) {
            ServerContentPreview("/content-preview", source = block.code, language = block.lang.lowercase(), modifier = Modifier.fillMaxWidth().height(320.dp))
        } else {
            val verticalInset = 12.dp
            val scroll = page?.horizontal ?: rememberScrollState()
            val sharedWidth = page?.codeWidth
            // Every piece uses the widest measured content in this fence. Otherwise a shorter
            // piece entering the viewport clamps the shared scroll position back to its own end.
            val width = if (sharedWidth == null) Modifier else Modifier.layout { measurable, constraints ->
                val content = measurable.measure(constraints)
                if (content.width > sharedWidth.intValue) sharedWidth.intValue = content.width
                layout(sharedWidth.intValue, content.height) { content.placeRelative(0, 0) }
            }
            Column(
                Modifier.riffetHorizontalScroll(scroll).then(width).padding(horizontal = 14.dp).padding(
                    top = if (first) verticalInset else 0.dp,
                    bottom = if (last) verticalInset else 0.dp,
                ),
            ) {
                for (pieceIndex in 0 until pieceCount) {
                    val startLine = pieceIndex * PROSE_CODE_PIECE_LINES
                    val endLine = min(startLine + PROSE_CODE_PIECE_LINES, rawLines.size)
                    val pieceVisStart = lineVisStarts[startLine]
                    val shouldStyle = !progressive || visibleFlags[pieceIndex].value
                    val watchMod = if (!progressive) Modifier else Modifier.onVisibilityChanged(minFractionVisible = 0f) { shown ->
                        if (shown) {
                            for (i in max(0, pieceIndex - 1)..min(pieceIndex + 1, visibleFlags.lastIndex)) visibleFlags[i].value = true
                        }
                    }
                    val overlaid = remember(
                        rawLines, highlights, startLine, endLine, pieceVisStart,
                        shouldStyle, colors, codeColors, env.findVisRange, env.markHighlights,
                    ) {
                        val base = if (shouldStyle && highlights.isNotEmpty()) {
                            buildHighlightedCodePiece(rawLines, highlights, startLine, endLine, colors, codeColors)
                        } else AnnotatedString(rawLines.subList(startLine, endLine).joinToString("\n"))
                        applyBlockOverlays(base, pieceVisStart, env.findVisRange, env.markHighlights, colors)
                    }
                    var pieceLayout by remember(overlaid.annotated) { mutableStateOf<TextLayoutResult?>(null) }
                    val hasFind = overlaid.findLocalOffset >= 0
                    val findSpan: () -> Pair<Float, Float>? = remember(overlaid.findLocalOffset) { { findLineSpan(pieceLayout, overlaid.findLocalOffset) } }
                    Text(
                        text = overlaid.annotated,
                        style = lineStyle.prosePieceTrim(first && pieceIndex == 0, last && pieceIndex == pieceCount - 1),
                        color = colors.fg,
                        softWrap = false,
                        onTextLayout = { pieceLayout = it },
                        modifier = watchMod.findAnchor(anchor, hasFind, findSpan),
                    )
                }
            }
        }
    }
}

private fun TextStyle.prosePieceTrim(first: Boolean, last: Boolean): TextStyle {
    if (first && last) return this
    val trim = when {
        first -> LineHeightStyle.Trim.FirstLineTop
        last -> LineHeightStyle.Trim.LastLineBottom
        else -> LineHeightStyle.Trim.None
    }
    return copy(lineHeightStyle = LineHeightStyle((lineHeightStyle ?: LineHeightStyle.Default).alignment, trim))
}

// ---------------------------------------------------------------------------
// Rich Markdown Blocks: Diff, Diagram, Callout, Details, Tabs, Metrics, Steps,
// QuoteChip, Artifact, FootnoteSection
// ---------------------------------------------------------------------------

private data class DiffLinePalette(val rowBg: Color, val gutterBg: Color, val markerColor: Color, val strongBg: Color, val marker: String)

@Composable
internal fun ProseDiffBlock(block: DisplayBlock.Diff, env: ProseRenderEnv) {
    val colors = TimelineTheme.colors
    val designMetrics = LocalInterfaceStyle.current.metrics
    val anchor = LocalFindAnchor.current
    val shape = RoundedCornerShape(LocalInterfaceStyle.current.controlRadius)
    val baseCodeStyle = if (env.codeStyle.lineHeight.isSpecified) env.codeStyle else env.codeStyle.copy(lineHeight = 20.sp)
    val lineStyle = baseCodeStyle.copy(fontFeatureSettings = "tnum")
    val lineVisStarts = remember(block.lines, block.visUtf16Start) {
        buildLineVisStarts(block.visUtf16Start, block.lines.size) { block.lines[it].text.length }
    }

    val files = LocalFileAccess.current
    val diffCandidate = remember(block.path, files) {
        if (block.path.isBlank() || files == null) null else files.filePath(files.resolve(block.path))
    }
    val diffPreviewable = rememberPreviewableFiles(files, remember(diffCandidate) { listOfNotNull(diffCandidate) })
    val resolvedDiffPath = diffCandidate?.let { diffPreviewable[it] }

    Column(Modifier.fillMaxWidth().clip(shape).border(designMetrics.hairlineWidth, colors.line, shape)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.fillMaxWidth().heightIn(min = 36.dp).background(colors.bgSubtle).padding(horizontal = 10.dp),
        ) {
            if (block.path.isNotBlank()) {
                Text(
                    block.path, style = TimelineTheme.type.codeSmall, color = colors.fg2, maxLines = 1,
                    overflow = TextOverflow.StartEllipsis,
                    modifier = Modifier.weight(1f).then(
                        if (resolvedDiffPath != null) Modifier.clickable(role = Role.Button) { env.onOpenFile(resolvedDiffPath, null) } else Modifier,
                    ),
                )
            } else {
                Text("DIFF", style = TimelineTheme.type.caption.copy(fontFamily = TimelineTheme.type.monoFamily), color = colors.fg3, modifier = Modifier.weight(1f))
            }
            if (block.added > 0) Text("+${block.added}", style = TimelineTheme.type.codeSmall, color = colors.success)
            if (block.removed > 0) {
                Spacer(Modifier.width(6.dp))
                Text("−${block.removed}", style = TimelineTheme.type.codeSmall, color = colors.danger)
            }
        }
        Box(Modifier.fillMaxWidth().height(designMetrics.hairlineWidth).background(colors.line))
        val numberWidth = 36.dp
        val markerWidth = 16.dp
        val textStart = 4.dp
        val textEnd = 12.dp
        val renderLine: @Composable (Int) -> Unit = { idx ->
            val line = block.lines[idx]
            val (rowBg, gutterBg, markerColor, strongBg, marker) = when (line.kind) {
                ProseDiffLineKind.Add -> DiffLinePalette(colors.diffAdd, colors.diffAddGutter, colors.diffAddMarker, colors.diffAddStrong, "+")
                ProseDiffLineKind.Delete -> DiffLinePalette(colors.diffDel, colors.diffDelGutter, colors.diffDelMarker, colors.diffDelStrong, "−")
                ProseDiffLineKind.Hunk -> DiffLinePalette(colors.bgSubtle, colors.bgSubtle, colors.fg3, Color.Transparent, " ")
                ProseDiffLineKind.Meta, ProseDiffLineKind.Context -> DiffLinePalette(Color.Transparent, Color.Transparent, colors.fg4, Color.Transparent, " ")
            }
            val lineVisStart = lineVisStarts[idx]
            val overlaid = remember(line.text, line.wordSpans, strongBg, lineVisStart, env.findVisRange, env.markHighlights, colors) {
                val base = if (line.wordSpans.isEmpty() || strongBg == Color.Transparent) AnnotatedString(line.text) else buildAnnotatedString {
                    append(line.text)
                    for (span in line.wordSpans) {
                        val s = span.start.coerceIn(0, line.text.length)
                        val e = span.end.coerceIn(s, line.text.length)
                        if (e > s) addStyle(SpanStyle(background = strongBg), s, e)
                    }
                }
                applyBlockOverlays(base, lineVisStart, env.findVisRange, env.markHighlights, colors)
            }
            val lineNo = when (line.kind) {
                ProseDiffLineKind.Delete -> line.oldNo.takeIf { it > 0 }?.toString().orEmpty()
                ProseDiffLineKind.Add, ProseDiffLineKind.Context -> line.newNo.takeIf { it > 0 }?.toString().orEmpty()
                else -> ""
            }
            Row(
                modifier = Modifier.fillMaxWidth().background(rowBg).findAnchor(anchor, overlaid.findLocalOffset >= 0),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(lineNo, style = lineStyle, color = colors.fg4, textAlign = TextAlign.End, softWrap = false,
                    modifier = Modifier.width(numberWidth).background(gutterBg).padding(end = 6.dp))
                Text(marker, style = lineStyle, color = markerColor, textAlign = TextAlign.Center, softWrap = false,
                    modifier = Modifier.width(markerWidth).background(gutterBg))
                Text(
                    overlaid.annotated, style = lineStyle,
                    color = if (line.kind == ProseDiffLineKind.Hunk || line.kind == ProseDiffLineKind.Meta) colors.fg3 else colors.fg,
                    softWrap = false, modifier = Modifier.padding(start = textStart, end = textEnd),
                )
            }
        }
        if (block.lines.size > DIFF_EAGER_LINES) {
            val found = env.findVisRange?.first?.takeIf { it in block.visUtf16Start until block.visUtf16End }
            val findLine = found?.let { offset -> lineVisStarts.indexOfLast { it <= offset }.takeIf { it >= 0 } }
            LongDiffLines(
                lines = block.lines, style = lineStyle, gutter = numberWidth + markerWidth + textStart + textEnd,
                text = { it.text }, contentType = { it.kind }, findLine = findLine, row = renderLine,
            )
        } else {
            Box(
                propagateMinConstraints = true,
                modifier = Modifier.fillMaxWidth().heightIn(max = 320.dp)
                    .verticalScroll(rememberScrollState()).riffetHorizontalScroll(rememberScrollState()),
            ) {
                Column(Modifier.width(IntrinsicSize.Max).padding(vertical = 4.dp)) {
                    for (index in block.lines.indices) renderLine(index)
                }
            }
        }
    }
}

@Composable
internal fun ProseDiagramBlock(block: DisplayBlock.Diagram, codeStyle: TextStyle) {
    val colors = TimelineTheme.colors
    val designMetrics = LocalInterfaceStyle.current.metrics
    val shape = RoundedCornerShape(LocalInterfaceStyle.current.controlRadius)
    val canPreview = htmlPreviewSupported && block.engine.lowercase() in diagramLanguages
    var preview by remember(block.id, canPreview) { mutableStateOf(canPreview) }

    Column(Modifier.fillMaxWidth().clip(shape).background(LocalRiffetSurfaces.current.card)) {
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().height(36.dp).padding(start = 12.dp, end = 2.dp)) {
            Text(
                block.engine.ifBlank { "DIAGRAM" }.uppercase(),
                style = TimelineTheme.type.caption.copy(fontFamily = TimelineTheme.type.monoFamily, letterSpacing = 0.5.sp),
                color = colors.fg3, modifier = Modifier.weight(1f),
            )
            if (canPreview) {
                Chip(stringResource(if (preview) Res.string.timeline_source else Res.string.timeline_preview)) { preview = !preview }
            }
            CopyTextButton(block.source, stringResource(Res.string.timeline_copy_code), size = 34.dp)
        }
        Box(Modifier.fillMaxWidth().height(designMetrics.hairlineWidth).background(colors.lineSoft))
        if (canPreview && preview) {
            ServerContentPreview("/mermaid", source = block.source, language = block.engine.lowercase(), modifier = Modifier.fillMaxWidth().height(320.dp))
        } else {
            val diagramStyle = if (codeStyle.lineHeight.isSpecified) codeStyle else codeStyle.copy(lineHeight = 20.sp)
            Text(
                block.source, style = diagramStyle, color = colors.fg, softWrap = false,
                modifier = Modifier.riffetHorizontalScroll(rememberScrollState()).padding(horizontal = 14.dp, vertical = 12.dp),
            )
        }
    }
}

@Composable
internal fun ProseCalloutBlock(block: DisplayBlock.Callout, env: ProseRenderEnv) {
    val colors = TimelineTheme.colors
    val prose = TimelineTheme.prose
    val (accent, defaultTitle, icon) = when (block.tone) {
        CalloutTone.Note -> Triple(colors.accent, "Note", RiffetIcons.CircleAlert)
        CalloutTone.Tip -> Triple(colors.success, "Tip", RiffetIcons.CircleCheck)
        CalloutTone.Important -> Triple(colors.accent, "Important", RiffetIcons.CircleAlert)
        CalloutTone.Warning -> Triple(colors.warning, "Warning", RiffetIcons.Warning)
        CalloutTone.Caution -> Triple(colors.danger, "Caution", RiffetIcons.Error)
    }
    Column(
        modifier = Modifier.fillMaxWidth().drawBehind {
            val stroke = 2.dp.toPx()
            drawLine(accent, Offset(stroke / 2f, 0f), Offset(stroke / 2f, size.height), stroke)
        }.padding(start = prose.quoteInset),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Icon(icon, contentDescription = null, tint = accent, modifier = Modifier.size(15.dp))
            Text(block.title.ifBlank { defaultTitle }, style = env.style.copy(fontWeight = FontWeight.Medium), color = accent)
        }
        if (block.blocks.isNotEmpty()) ProseBlockList(block.blocks, env.copy(color = colors.fg2))
    }
}

@Composable
internal fun ProseDetailsBlock(block: DisplayBlock.Details, env: ProseRenderEnv) {
    val colors = TimelineTheme.colors
    val motion = LocalRiffetMotion.current
    val designMetrics = LocalInterfaceStyle.current.metrics
    val shape = RoundedCornerShape(LocalInterfaceStyle.current.controlRadius)
    var open by rememberSaveable(block.id) { mutableStateOf(block.openDefault) }

    Column(Modifier.fillMaxWidth().clip(shape).border(designMetrics.hairlineWidth, colors.line, shape)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.fillMaxWidth().clickable(role = Role.Button) { open = !open }.padding(horizontal = 12.dp, vertical = 10.dp),
        ) {
            Chevron(open = open, tint = colors.fg3)
            Box(Modifier.weight(1f)) {
                if (block.summary.isNotEmpty()) {
                    ProseInlineText(block.summary, colors.fg, env.style.copy(fontWeight = FontWeight.Medium), env)
                } else {
                    Text(stringResource(Res.string.timeline_more), style = env.style.copy(fontWeight = FontWeight.Medium), color = colors.fg2)
                }
            }
        }
        AnimatedVisibility(visible = open, enter = motion.expandIn(), exit = motion.collapseOut()) {
            Column(Modifier.fillMaxWidth()) {
                HorizontalDivider(thickness = designMetrics.hairlineWidth, color = colors.line)
                ProseBlockList(block.blocks, env, modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp))
            }
        }
    }
}

@Composable
internal fun ProseTabsBlock(block: DisplayBlock.Tabs, env: ProseRenderEnv) {
    if (block.tabs.isEmpty()) return
    val colors = TimelineTheme.colors
    val designMetrics = LocalInterfaceStyle.current.metrics
    var selected by rememberSaveable(block.id) { mutableIntStateOf(0) }
    val safeIndex = selected.coerceIn(0, block.tabs.lastIndex)

    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Column(Modifier.fillMaxWidth()) {
            Row(horizontalArrangement = Arrangement.spacedBy(16.dp), modifier = Modifier.fillMaxWidth().riffetHorizontalScroll(rememberScrollState())) {
                block.tabs.forEachIndexed { idx, tab ->
                    val active = idx == safeIndex
                    Box(
                        modifier = Modifier.clickable(role = Role.Tab) { selected = idx }.drawBehind {
                            if (active) {
                                val barH = 2.dp.toPx()
                                drawRect(colors.accent, Offset(0f, size.height - barH), Size(size.width, barH))
                            }
                        }.padding(vertical = 8.dp),
                    ) {
                        Text(
                            tab.label,
                            style = TimelineTheme.type.label.copy(fontWeight = if (active) FontWeight.Medium else FontWeight.Normal),
                            color = if (active) colors.fg else colors.fg3,
                            maxLines = 1, softWrap = false,
                        )
                    }
                }
            }
            HorizontalDivider(thickness = designMetrics.hairlineWidth, color = colors.line)
        }
        ProseBlockList(block.tabs[safeIndex].blocks, env, Modifier.fillMaxWidth())
    }
}

@Composable
internal fun ProseMetricsBlock(block: DisplayBlock.Metrics) {
    val colors = TimelineTheme.colors
    val surfaces = LocalRiffetSurfaces.current
    val designMetrics = LocalInterfaceStyle.current.metrics
    val shape = RoundedCornerShape(LocalInterfaceStyle.current.controlRadius)

    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (block.title.isNotBlank()) {
            Text(block.title, style = TimelineTheme.type.caption.copy(fontWeight = FontWeight.Medium), color = colors.fg3)
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
            for (item in block.items) {
                val toneColor = when (item.tone) {
                    MetricTone.Neutral -> colors.fg3
                    MetricTone.Accent -> colors.accent
                    MetricTone.Success -> colors.success
                    MetricTone.Warning -> colors.warning
                    MetricTone.Danger -> colors.danger
                }
                Column(
                    modifier = Modifier.widthIn(min = 104.dp).clip(shape).background(surfaces.card)
                        .border(designMetrics.hairlineWidth, colors.lineSoft, shape).padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(item.label, style = TimelineTheme.type.caption, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(item.value, style = TimelineTheme.prose.h3.copy(fontWeight = FontWeight.Medium, fontFeatureSettings = "tnum"), color = colors.fg, maxLines = 1, softWrap = false)
                    if (item.delta.isNotBlank()) {
                        Text(item.delta, style = TimelineTheme.type.caption.copy(fontFeatureSettings = "tnum"), color = toneColor, maxLines = 1, softWrap = false)
                    }
                }
            }
        }
    }
}

@Composable
internal fun ProseStepsBlock(block: DisplayBlock.Steps, env: ProseRenderEnv) {
    val colors = TimelineTheme.colors
    Column(Modifier.fillMaxWidth()) {
        block.items.forEachIndexed { idx, step ->
            val isLast = idx == block.items.lastIndex
            val dotColor = when (step.status) {
                StepStatus.Done -> colors.success
                StepStatus.Active -> colors.accent
                StepStatus.Pending -> colors.fg4
                StepStatus.Error -> colors.danger
            }
            Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min)) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.width(24.dp).fillMaxHeight()) {
                    Box(contentAlignment = Alignment.Center, modifier = Modifier.padding(top = 3.dp).size(16.dp)) {
                        when (step.status) {
                            StepStatus.Done -> Icon(RiffetIcons.CircleCheck, null, tint = dotColor, modifier = Modifier.size(15.dp))
                            StepStatus.Active -> StatusDot(color = dotColor, size = 8.dp)
                            StepStatus.Pending -> Icon(RiffetIcons.Circle, null, tint = dotColor, modifier = Modifier.size(14.dp))
                            StepStatus.Error -> Icon(RiffetIcons.CircleAlert, null, tint = dotColor, modifier = Modifier.size(15.dp))
                        }
                    }
                    if (!isLast) Box(Modifier.padding(top = 4.dp).width(1.5.dp).weight(1f).background(colors.lineStrong))
                }
                Spacer(Modifier.width(8.dp))
                Column(Modifier.weight(1f).padding(bottom = if (isLast) 0.dp else 12.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(step.title, style = env.style.copy(fontWeight = FontWeight.Medium), color = colors.fg)
                    if (step.detail.isNotEmpty()) ProseInlineText(step.detail, colors.fg2, TimelineTheme.type.bodySmall, env)
                }
            }
        }
    }
}

@Composable
internal fun ProseArtifactBlock(block: DisplayBlock.Artifact, env: ProseRenderEnv) {
    val colors = TimelineTheme.colors
    val surfaces = LocalRiffetSurfaces.current
    val designMetrics = LocalInterfaceStyle.current.metrics
    val shape = RoundedCornerShape(LocalInterfaceStyle.current.controlRadius)
    val label = block.title.ifBlank { block.path.substringAfterLast('/').ifBlank { block.href } }

    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier.fillMaxWidth().clip(shape).background(surfaces.card)
            .border(designMetrics.hairlineWidth, colors.line, shape)
            .clickable(role = Role.Button, onClickLabel = stringResource(Res.string.timeline_open_interactive_preview)) {
                env.onOpenArtifact(block.path, block.href)
            }
            .padding(horizontal = 12.dp, vertical = 10.dp),
    ) {
        Icon(RiffetIcons.AppWindow, contentDescription = null, tint = colors.accent, modifier = Modifier.size(16.dp))
        Text(
            stringResource(Res.string.timeline_interactive_preview, label),
            style = env.style.copy(fontWeight = FontWeight.Medium), color = colors.accent,
            maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
        )
        Icon(RiffetIcons.ExternalLink, contentDescription = null, tint = colors.fg3, modifier = Modifier.size(14.dp))
    }
}

@Composable
internal fun ProseQuoteChipBlock(block: DisplayBlock.QuoteChip, env: ProseRenderEnv) {
    val colors = TimelineTheme.colors
    val surfaces = LocalRiffetSurfaces.current
    val motion = LocalRiffetMotion.current
    val shape = RoundedCornerShape(LocalInterfaceStyle.current.controlRadius)
    var expanded by rememberSaveable(block.id) { mutableStateOf(false) }

    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier.clip(shape).background(surfaces.card).clickable(role = Role.Button) { expanded = !expanded }
                .padding(horizontal = 10.dp, vertical = 6.dp),
        ) {
            Icon(RiffetIcons.Reply, contentDescription = null, tint = colors.fg3, modifier = Modifier.size(13.dp))
            Text(
                block.preview.ifBlank { block.fullText }, style = TimelineTheme.type.caption, color = colors.fg2,
                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false),
            )
            Chevron(open = expanded, size = 12.dp, tint = colors.fg4)
        }
        AnimatedVisibility(visible = expanded, enter = motion.expandIn(), exit = motion.collapseOut()) {
            Box(
                modifier = Modifier.fillMaxWidth().drawBehind {
                    val stroke = 2.dp.toPx()
                    drawLine(colors.lineStrong, Offset(stroke / 2f, 0f), Offset(stroke / 2f, size.height), stroke)
                }.padding(start = TimelineTheme.prose.quoteInset),
            ) {
                if (block.runs.isNotEmpty()) ProseInlineText(block.runs, colors.fg2, TimelineTheme.type.bodySmall, env)
                else Text(block.fullText, style = TimelineTheme.type.bodySmall, color = colors.fg2)
            }
        }
    }
}

@Composable
internal fun ProseFootnoteSectionBlock(block: DisplayBlock.FootnoteSection, env: ProseRenderEnv) {
    if (block.items.isEmpty()) return
    val colors = TimelineTheme.colors
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        HorizontalDivider(thickness = 1.dp, color = colors.line)
        Spacer(Modifier.height(2.dp))
        for (item in block.items) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("[${item.index}]", style = TimelineTheme.type.caption.copy(fontFeatureSettings = "tnum"), color = colors.fg3, softWrap = false)
                Box(Modifier.weight(1f)) { ProseInlineText(item.runs, colors.fg2, TimelineTheme.type.bodySmall, env) }
            }
        }
    }
}
