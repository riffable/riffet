package riffet.ui.timeline

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.height
import io.ktor.http.encodeURLPathPart
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import org.intellij.markdown.ast.ASTNode
import org.intellij.markdown.ast.getTextInNode
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.isActive
import com.mikepenz.markdown.annotator.AnnotatorSettings
import com.mikepenz.markdown.annotator.annotatorSettings
import com.mikepenz.markdown.annotator.buildMarkdownAnnotatedString
import com.mikepenz.markdown.compose.Markdown
import com.mikepenz.markdown.compose.components.markdownComponents
import com.mikepenz.markdown.compose.extendedspans.ExtendedSpans
import com.mikepenz.markdown.compose.extendedspans.RoundedCornerSpanPainter
import com.mikepenz.markdown.compose.elements.MarkdownCodeBlock
import com.mikepenz.markdown.compose.elements.MarkdownCodeFence
import com.mikepenz.markdown.model.DefaultMarkdownColors
import com.mikepenz.markdown.model.DefaultMarkdownTypography
import com.mikepenz.markdown.model.MarkdownColors
import com.mikepenz.markdown.model.MarkdownAnnotator
import com.mikepenz.markdown.model.MarkdownTypography
import com.mikepenz.markdown.model.ReferenceLinkHandlerImpl
import com.mikepenz.markdown.model.State
import com.mikepenz.markdown.model.markdownAnnotator
import com.mikepenz.markdown.model.markdownDimens
import com.mikepenz.markdown.model.markdownExtendedSpans
import com.mikepenz.markdown.model.markdownPadding
import org.intellij.markdown.MarkdownElementTypes
import org.intellij.markdown.MarkdownTokenTypes
import org.intellij.markdown.parser.MarkdownParser
import org.jetbrains.compose.resources.stringResource
import riffet.prose.ProseEngine
import riffet.prose.ProseFlags
import riffet.theme.RiffetColors
import riffet.theme.RiffetRadius
import riffet.ui.preview.htmlPreviewSupported
import riffet_mobile.shared.generated.resources.*

/*
 * The markdown face of the transcript: `mikepenz/multiplatform-markdown-renderer`, wired to the
 * Riffet palette and to the app's own code-block treatment.
 *
 * Everything the library would otherwise decide is decided here, from the generated design tokens:
 *
 *  - colours come from `RiffetColors` — body text from the caller's `fg`/`fg2`, links `accent`,
 *    inline code and fenced code and table backgrounds `bgSubtle`, rules `line`, quote bars
 *    `lineStrong`;
 *  - type and block spacing come from `TimelineTheme.prose` (`ProseScale`): derived from the
 *    active theme's typography and metrics so reasoning and the answer keep one scale, headings
 *    step down cleanly to body size, and lists, quotes and headings are spaced by `ProseBlocks`;
 *  - a fenced block is the web's `.md pre`: a language header with a copy button over coloured,
 *    sideways-scrolling code (`MarkdownCodeBlockView`);
 *  - a table wraps its cells instead of ellipsising them, and still scrolls horizontally when it
 *    is wider than the phone;
 *  - an image on its own line is a real image (a project path through the image route), and a
 *    link to a project file opens the file panel.
 *
 * Colour and type are plain data in this library (`MarkdownColors` / `MarkdownTypography` are
 * interfaces, not composition locals), which is why nothing here goes through `MaterialTheme`: the
 * generated palette is the only source and `riffet/ui/theme/RiffetTheme.kt` is not touched.
 */

/**
 * Renders [text] as markdown at [style] (the transcript's body scale) and [color].
 *
 * The parse never runs on the UI thread. A transcript's presenter has normally parsed [text] before
 * the row first composes ([prepareTranscriptMarkdown]), so the first frame is already the parsed
 * one. Only on a miss does the row parse on `Dispatchers.Default` and stay plain until it lands —
 * the swap is a change of height, which is why the presenter's warmup exists.
 */
/** Maps a transcript row's [streaming] state onto the `riffet-prose` parser flags. */
internal fun proseFlagsFor(streaming: Boolean): Int =
    if (streaming) ProseFlags.DEFAULT or ProseFlags.STREAMING else ProseFlags.DEFAULT

@Composable
internal fun MarkdownBody(
    text: String,
    color: Color,
    style: TextStyle,
    codeStyle: TextStyle,
    modifier: Modifier = Modifier,
    streaming: Boolean = false,
) {
    if (ProseEngine.isAvailable) {
        val rendered = ProseMarkdownBody(
            text = text,
            color = color,
            style = style,
            codeStyle = codeStyle,
            modifier = modifier,
            flags = proseFlagsFor(streaming),
        )
        if (rendered) return
    }
    var prepared by remember(text) { mutableStateOf(cachedPreparedMarkdown(text)) }
    LaunchedEffect(text) {
        if (prepared != null) return@LaunchedEffect
        val next = withContext(Dispatchers.Default) { MarkdownCache.prepare(text, active = { isActive }).prepared } // compose-pitfalls: allow — a miss of the presenter's warmup
        prepared = next
    }
    if (prepared != null) PreparedMarkdownBody(prepared!!, color, style, codeStyle, modifier, streaming = streaming)
    else PlainBlocks(text = text, style = style, color = color, codeStyle = codeStyle, modifier = modifier, streaming = streaming, reserveImages = true)
}

/** A document ready to draw: fences closed, standalone images split out, every text part parsed. */
internal class PreparedMarkdown(
    val source: String,
    val segments: List<PreparedSegment>,
    val independentParagraphs: Boolean = false,
) {
    val slices = markdownSlices(segments)
}

internal sealed interface PreparedSegment {
    /** [state] is null when the parser refused [text]; it is then drawn by the plain renderer. */
    class Text(val text: String, val state: State?) : PreparedSegment {
        val weight = 128L + text.length * 2L + treeWeight(state)
    }
    class Image(val alt: String, val src: String) : PreparedSegment
    class Math(val tex: String, val display: Boolean) : PreparedSegment
    class Visualization(val path: String, val title: String?) : PreparedSegment
}

/**
 * Everything [MarkdownBody] does before drawing. It touches no composition state, so a streaming
 * row runs it on a background thread; [parse] is where the UI thread's cache comes in.
 */
internal fun prepareMarkdown(source: String, parse: (String) -> State? = ::parseOffMainThread): PreparedMarkdown {
    // `closeOpenFence` before the parse, not after: the renderer's fenced-code slice loses the tail
    // of an unterminated fence, and an unterminated fence is the normal shape mid-stream.
    val document = closeOpenFence(normaliseNewlines(source))
    // Math first, then standalone images, so a formula's own lines are never scanned as prose: each
    // splitter only ever sees `Text` segments from the one before it.
    val segments = splitVisualizationReferences(document).flatMap { segment ->
        if (segment is MarkdownSegment.Text) splitStandaloneImages(segment.text) else listOf(segment)
    }.flatMap { segment ->
        when (segment) {
            is MarkdownSegment.Text -> splitBlockMath(segment.text)
            else -> listOf(segment)
        }
    }
    if (segments.size == 1 && segments[0] is MarkdownSegment.Text) {
        return PreparedMarkdown(source, listOf(PreparedSegment.Text(document, parse(document))))
    }
    return PreparedMarkdown(
        source,
        segments.map { segment ->
            when (segment) {
                is MarkdownSegment.Text -> PreparedSegment.Text(segment.text, parse(segment.text))
                is MarkdownSegment.Image -> PreparedSegment.Image(segment.alt, segment.src)
                is MarkdownSegment.Math -> PreparedSegment.Math(segment.tex, segment.display)
                is MarkdownSegment.Visualization -> PreparedSegment.Visualization(segment.path, segment.title)
            }
        },
    )
}

internal fun cachedPreparedMarkdown(source: String): PreparedMarkdown? = MarkdownCache.get(source)?.prepared

@Composable
internal fun PreparedMarkdownBody(
    prepared: PreparedMarkdown,
    color: Color,
    style: TextStyle,
    codeStyle: TextStyle,
    modifier: Modifier = Modifier,
    streaming: Boolean = false,
    page: ProsePage? = null,
) {
    if (ProseEngine.isAvailable) {
        val rendered = ProseMarkdownBody(
            text = prepared.source,
            color = color,
            style = style,
            codeStyle = codeStyle,
            modifier = modifier,
            flags = proseFlagsFor(streaming),
        )
        if (rendered) return
    }
    val segments = prepared.segments
    val files = LocalFileAccess.current
    val system = LocalUriHandler.current
    // A link that names a file in the project opens it in the file panel, as on the web.
    val uriHandler = remember(files, system) {
        object : UriHandler {
            override fun openUri(uri: String) {
                val destination = markdownLinkDestination(uri)
                val codeFile = parseFileLinkUrl(destination)
                if (codeFile != null) {
                    files?.let { access -> access.filePath(access.resolve(codeFile.path))?.let { access.open(it, codeFile.line) } }
                    return
                }
                when (val target = markdownLinkTarget(destination)) {
                    is MarkdownLinkTarget.File -> {
                        if (files == null) {
                            if (isSafeExternalUrl(destination)) runCatching { system.openUri(destination) }
                        } else {
                            files.filePath(files.resolve(target.link.path))?.let { files.open(it, target.link.line) }
                        }
                    }
                    MarkdownLinkTarget.Web -> if (isSafeExternalUrl(destination)) runCatching { system.openUri(destination) }
                    MarkdownLinkTarget.Text -> Unit
                }
            }
        }
    }
    // Null for every row but the find target: only that row's parsed text is marked.
    val find = LocalFindHighlight.current
    val marks = remember(prepared, find) { find?.let { findMarks(prepared, it) } }
    CompositionLocalProvider(LocalUriHandler provides uriHandler) {
        val only = segments.singleOrNull()
        if (only is PreparedSegment.Text) {
            MarkdownDocument(only.text, only.state, color, style, codeStyle, modifier, marks?.getOrNull(0), page)
        } else {
            // The same rhythm the parsed blocks use: these segments are paragraphs that arrived apart.
            Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(TimelineTheme.prose.paragraph)) {
                segments.forEachIndexed { index, segment ->
                    when (segment) {
                        is PreparedSegment.Text -> MarkdownDocument(segment.text, segment.state, color, style, codeStyle, Modifier, marks?.getOrNull(index))
                        is PreparedSegment.Image -> MarkdownImage(segment.alt, segment.src)
                        is PreparedSegment.Math -> MathFormula(tex = segment.tex, display = segment.display, color = color, modifier = Modifier)
                        is PreparedSegment.Visualization -> {
                            val path = files?.filePath?.invoke(segment.path)
                            Text(
                                stringResource(
                                    Res.string.timeline_interactive_preview,
                                    segment.title ?: segment.path.substringAfterLast('/'),
                                ),
                                style = style,
                                color = if (path != null) TimelineTheme.colors.accent else color,
                                modifier = Modifier.fillMaxWidth().clickable(
                                    enabled = path != null,
                                    role = Role.Button,
                                    onClickLabel = stringResource(Res.string.timeline_open_interactive_preview),
                                ) { if (path != null) files.openVisualization(path) },
                            )
                        }
                    }
                }
            }
        }
    }
}

/** The web's `MarkdownImage`: a local path loads through the project's image route. */
@Composable
internal fun MarkdownImage(alt: String, src: String) {
    val files = LocalFileAccess.current
    val localPath = localImagePath(src)
    val path = localPath?.let { files?.filePath?.invoke(it) }
    if (htmlPreviewSupported && path?.substringAfterLast('.')?.lowercase() == "svg" && files != null) {
        ServerContentPreview("/api/projects/${files.projectId.encodeURLPathPart()}/file/raw", parameters = listOf("path" to path), modifier = Modifier.fillMaxWidth().height(320.dp))
        return
    }
    val source = when {
        src.startsWith("data:image/") -> ImageSource.DataUrl(src)
        path != null && files != null -> ImageSource.ProjectFile(files.projectId, path)
        src.startsWith("/api/") -> ImageSource.ServerPath(src)
        localPath == null -> ImageSource.Web(src)
        else -> null
    }
    val label = localPath ?: alt.ifEmpty { stringResource(Res.string.timeline_image) }
    if (source == null) {
        Text(label, style = TimelineTheme.type.caption, color = TimelineTheme.colors.fg3)
        return
    }
    FlexibleImage(
        source = source,
        label = label,
        maxHeight = 448.dp,
        onDownload = if (path != null && files?.canDownload == true) ({ files.download(path) }) else null,
    )
}

private val inlineCodeMentionPattern = Regex("`([^`\\n]{1,300})`")

@Composable
private fun MarkdownDocument(
    document: String,
    state: State?,
    color: Color,
    style: TextStyle,
    codeStyle: TextStyle,
    modifier: Modifier,
    /** Text leaves (by source offset) to draw with the find mark, as `[start, end)` within the leaf. */
    marks: Map<Int, Pair<Int, Int>>? = null,
    page: ProsePage? = null,
) {
    val colors = TimelineTheme.colors
    val prose = TimelineTheme.prose
    val files = LocalFileAccess.current
    if (state == null) {
        PlainBlocks(text = document, style = style, color = color, codeStyle = codeStyle, modifier = modifier)
        return
    }
    val candidateByRaw = remember(document, files) {
        if (files == null) emptyMap()
        else buildMap {
            for (match in inlineCodeMentionPattern.findAll(document)) {
                val raw = codeFileMention(match.groupValues[1])?.path ?: continue
                if (raw !in this) files.filePath(files.resolve(raw))?.let { put(raw, it) }
            }
        }
    }
    val previewable = rememberPreviewableFiles(files, remember(candidateByRaw) { candidateByRaw.values.distinct() })
    val resolvedFiles = remember(candidateByRaw, previewable) {
        buildMap { for ((raw, candidate) in candidateByRaw) previewable[candidate]?.let { put(raw, it) } }
    }
    val typography = remember(colors, prose, style) { markdownTypography(colors, prose, style) }
    // A step of ink rather than the palette's `bgSubtle`: markdown also sits on grouped pages and cards,
    // where that tone disappears.
    val chip = riffet.ui.design.LocalRiffetSurfaces.current.press
    val markdownColors = remember(colors, color, chip) { markdownColors(colors, color, chip) }
    val quoteColors = remember(colors, chip) { markdownColors(colors, colors.fg2, chip) }
    // The library's annotator is kept for everything but `**strong**` (Medium, since CJK at 600
    // reads as a smudge), safe `<br>` line-break tags, and inline code file mentions. Re-entering
    // the annotation for strong spans needs the settings the library builds inside `Markdown`, so
    // `success` hands them over before any text is annotated.
    val settings = remember { arrayOfNulls<AnnotatorSettings>(1) }
    val findMark = colors.warningSoft
    val citedCode = remember(prose) { prose.code.toSpanStyle().copy(color = Color.Unspecified) }
    val annotator = remember(marks, findMark, resolvedFiles, citedCode, colors.accent) {
        markdownAnnotator { content, child ->
            if (appendMemberMention(content, child, colors.accent)) return@markdownAnnotator true
            if (child.type == MarkdownTokenTypes.HTML_TAG) {
                val breaks = safeBreakNewlines(child.getTextInNode(content).toString())
                if (breaks != null) {
                    append(breaks)
                    return@markdownAnnotator true
                }
            }
            val marked = marks?.get(child.startOffset)
            if (marked != null && isMarkableLeaf(child.type)) {
                val leaf = child.getTextInNode(content).toString()
                append(leaf.substring(0, marked.first))
                withStyle(SpanStyle(background = findMark)) { append(leaf.substring(marked.first, marked.second)) }
                append(leaf.substring(marked.second))
                return@markdownAnnotator true
            }
            val current = settings[0]
            if (child.type == MarkdownElementTypes.CODE_SPAN && resolvedFiles.isNotEmpty() && current != null) {
                val code = child.children.filter { it.type != MarkdownTokenTypes.BACKTICK }
                    .joinToString("") { it.getTextInNode(content) }
                val target = codeFileMention(code)
                val resolvedPath = target?.let { resolvedFiles[it.path] }
                if (target != null && resolvedPath != null) {
                    // A cited file is a link: the accent marks it, in the code face.
                    val url = encodeFileLinkUrl(resolvedPath, target.line)
                    withLink(LinkAnnotation.Url(url, current.linkTextSpanStyle, current.linkInteractionListener)) {
                        withStyle(citedCode) { append(code) }
                    }
                    return@markdownAnnotator true
                }
            }
            if (child.type != MarkdownElementTypes.STRONG || current == null) return@markdownAnnotator false
            pushStyle(SpanStyle(fontWeight = FontWeight.Medium))
            buildMarkdownAnnotatedString(content = content, node = child, annotatorSettings = current)
            pop()
            true
        }
    }
    val components = remember(colors, prose, codeStyle, quoteColors, annotator, page) {
        transcriptComponents(prose, codeStyle, quoteColors, annotator, page)
    }
    // The web's inline code chip: rounded, and only as tall as the code, not the whole line box.
    val extendedSpans = markdownExtendedSpans {
        remember(prose) {
            val inset = ((prose.body.lineHeight.value - prose.code.fontSize.value) / 2f - 2f).coerceAtLeast(0f).sp
            ExtendedSpans(RoundedCornerSpanPainter(cornerRadius = 5.sp, padding = RoundedCornerSpanPainter.TextPaddingValues(), topMargin = inset, bottomMargin = inset))
        }
    }
    Markdown(
        state = state,
        colors = markdownColors,
        typography = typography,
        modifier = modifier.fillMaxWidth(),
        // Block spacing is `ProseBlocks`'; the library's own spacers stay at zero so nothing doubles it.
        padding = markdownPadding(
            block = 0.dp,
            list = 0.dp,
            listItemTop = 0.dp,
            listItemBottom = 0.dp,
            listIndent = 0.dp,
            // Unused: our own `CodeBlock` owns its padding and corners.
            codeBlock = PaddingValues(0.dp),
        ),
        dimens = markdownDimens(
            dividerThickness = 1.dp,
            codeBackgroundCornerSize = RiffetRadius.md,
            blockQuoteThickness = 2.dp,
            // `tableCellWidth` is the column width below which the table scrolls instead of
            // squeezing: three columns of 13sp text still fit a phone, a fourth scrolls.
            tableCellWidth = 104.dp,
            tableCellPadding = prose.tableCellHorizontal,
            tableCornerSize = RiffetRadius.lg,
        ),
        annotator = annotator,
        extendedSpans = extendedSpans,
        components = components,
        imageTransformer = remember { TranscriptImageTransformer() },
        // The library's `MarkdownSuccess` puts one spacer before every top-level child, the first
        // included, and spaces the parse's `EOL` nodes (a blank line) as blocks too. `ProseDocument`
        // spaces only blocks, only between two of them, by what they are.
        success = { success, successComponents, successModifier ->
            settings[0] = annotatorSettings()
            CompositionLocalProvider(LocalFindLeaves provides marks?.keys) {
                ProseDocument(success.node, success.content, successComponents, successModifier, page)
            }
        },
        // Unreachable: `state` above is only ever a `State.Success`. Spelled out rather than left
        // to the library's empty `Box`, so a future change to the parse cannot blank the text.
        error = { PlainBlocks(text = document, style = style, color = color, codeStyle = codeStyle) },
    )
}

/** The library's components with the transcript's lists, quotes, code blocks, tables and images. */
private fun transcriptComponents(
    prose: ProseScale,
    codeStyle: TextStyle,
    quoteColors: MarkdownColors,
    annotator: MarkdownAnnotator,
    page: ProsePage?,
) =
    markdownComponents(
        codeFence = { model ->
            MarkdownCodeFence(model.content, model.node, style = codeStyle) { code, language, _ ->
                MarkdownCodeBlockView(code = code, language = language, codeStyle = codeStyle)
            }
        },
        codeBlock = { model ->
            MarkdownCodeBlock(model.content, model.node, style = codeStyle) { code, language, _ ->
                MarkdownCodeBlockView(code = code, language = language, codeStyle = codeStyle)
            }
        },
        orderedList = { model -> ProseList(model.content, model.node, ordered = true) },
        unorderedList = { model -> ProseList(model.content, model.node, ordered = false) },
        blockQuote = { model -> ProseQuote(model.content, model.node, quoteColors) },
        table = { model ->
            TranscriptMarkdownTable(
                content = model.content,
                node = model.node,
                style = model.typography.table,
                cellPadding = PaddingValues(horizontal = prose.tableCellHorizontal, vertical = prose.tableCellVertical),
                annotator = annotator,
                page = page,
            )
        },
    )

private val SafeBreakBlock = Regex("""^(?:<br\s*/?>\s*)+$""", RegexOption.IGNORE_CASE)
private val SafeBreakTag = Regex("""<br\s*/?>""", RegexOption.IGNORE_CASE)

private val memberReference = Regex("mention:[A-Za-z0-9_-]{1,64}")

/** The parser already excludes code. The preceding @ is part of the previous text node. */
internal fun AnnotatedString.Builder.appendMemberMention(source: String, node: ASTNode, accent: Color): Boolean {
    if (node.type != MarkdownElementTypes.INLINE_LINK) return false
    val href = node.children.firstOrNull { it.type == MarkdownElementTypes.LINK_DESTINATION }
        ?.getTextInNode(source)?.toString()?.removeSurrounding("<", ">") ?: return false
    if (!href.startsWith("mention:", ignoreCase = true)) return false
    val label = node.children.firstOrNull { it.type == MarkdownElementTypes.LINK_TEXT }
        ?.getTextInNode(source)?.toString()?.removeSurrounding("[", "]").orEmpty()
    val start = length
    append(label)
    val at = node.startOffset - 1
    if (start > 0 && at >= 0 && source[at] == '@' && label.isNotBlank() && memberReference.matches(href)
        && node.getTextInNode(source).toString() == "[$label]($href)") {
        var before = at - 1
        while (before >= 0 && source[before] == '\\') before--
        if ((at - 1 - before) % 2 == 0 && source.getOrNull(at - 1) != '!') {
            addStyle(SpanStyle(color = accent, fontWeight = FontWeight.Medium), start - 1, length)
        }
    }
    return true
}

/** Returns `\n` per `<br>` when [rawHtml] contains only `<br>` tags, or null for any other HTML. */
internal fun safeBreakNewlines(rawHtml: String): String? {
    val trimmed = rawHtml.trim()
    if (trimmed.isEmpty() || !SafeBreakBlock.matches(trimmed)) return null
    val count = SafeBreakTag.findAll(trimmed).count().coerceAtLeast(1)
    return "\n".repeat(count)
}

/** Each background job owns its parser instance; no parser state crosses workers. */
internal fun parseOffMainThread(document: String): State? =
    runCatching { parseMarkdown(document, MarkdownParser(TranscriptMarkdownFlavour())) }.getOrNull()

private fun parseMarkdown(content: String, parser: MarkdownParser): State = State.Success(
    node = parser.buildMarkdownTreeFromString(content),
    content = content,
    // Reference-style link definitions are not pre-scanned (the library's `lookupLinkDefinition` is
    // internal), so `MarkdownElement` stores them as it walks. A definition used before it appears
    // is rendered literally by the library, which is the honest outcome for a rare construct.
    linksLookedUp = false,
    referenceLinkHandler = ReferenceLinkHandlerImpl(),
)

/** How much of the ink step an inline-code chip keeps: enough to back the code, too little to box it. */
private const val InlineCodeChip = 0.55f

/**
 * The palette half of the theme. Code, inline-code, link and table text take their colour from the
 * matching `MarkdownTypography` style below, not from here.
 */
private fun markdownColors(colors: RiffetColors, text: Color, chip: Color): MarkdownColors = DefaultMarkdownColors(
    text = text,
    codeBackground = chip,
    // The web's `.md :not(pre) > code`, a step quieter: the chip only backs the code, so a path-dense
    // paragraph (a long path wrapping, one piece of chip per line) does not read as a row of buttons.
    // It stays because the code face alone is not enough: where the system's monospace is a
    // proportional face (some OEM fonts), the chip is what tells code from the sentence.
    inlineCodeBackground = chip.copy(alpha = chip.alpha * InlineCodeChip),
    dividerColor = colors.line,
    tableBackground = chip,
)

/** One heading step, in Medium: size carries the rank, and CJK at 600 is too heavy. */
private fun heading(style: TextStyle, color: Color): TextStyle = style.copy(fontWeight = FontWeight.Medium, color = color)

/**
 * The type half of the theme, from `TimelineTheme.prose` (headings scaled above `body` across three
 * steps, with h4–h6 returning to body size, matching `docs/design/system/surfaces.md` §1.2).
 *
 * `base` is the caller's style — the answer's and the reasoning's own body, never a second scale.
 * Headings keep `fg` even inside reasoning, which is what the web does: `.md h1 { color: var(--fg) }`
 * outranks `.md-muted`.
 */
private fun markdownTypography(
    colors: RiffetColors,
    prose: ProseScale,
    base: TextStyle,
): MarkdownTypography = DefaultMarkdownTypography(
    h1 = heading(prose.h1, colors.fg),
    h2 = heading(prose.h2, colors.fg),
    h3 = heading(prose.h3, colors.fg),
    h4 = heading(prose.h4, colors.fg),
    h5 = heading(prose.h4, colors.fg),
    h6 = heading(prose.h4, colors.fg),
    text = base,
    code = prose.code.copy(color = colors.fg2),
    // In `fg-2` (surfaces.md §1.2), a step lighter than the sentence around it; the chip is drawn by the
    // rounded span painter.
    inlineCode = prose.code.copy(color = colors.fg2),
    // Only the quote *bar* would be drawn from this style; `ProseQuote` draws its own.
    quote = base.copy(color = colors.lineStrong),
    paragraph = base,
    ordered = base.copy(color = colors.fg3),
    bullet = base.copy(color = colors.fg3),
    list = base,
    // The web's `.md a` is accent with a `line-strong` underline. Compose draws an underline only in the
    // text's own colour, and a full-strength one under every file citation is a wall of rules, so
    // this stays colour-only (docs/design/system/surfaces.md §1.2「现状」).
    textLink = TextLinkStyles(style = SpanStyle(color = colors.accent)),
    // `.md table { font-size: 13px; line-height: 20px }`.
    table = prose.table,
)
