package riffet.ui.timeline

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import io.ktor.http.Url
import io.ktor.http.decodeURLPart

/** Minimum length for an unspaced non-URL ASCII token to receive soft break opportunities. */
internal const val LONG_TOKEN_THRESHOLD = 32

/** Character threshold above which an unrecognised bare URL collapses to a compact inline pill. */
internal const val LONG_URL_PILL_THRESHOLD = 72

/** Eight semantic categories for non-image file attachments (`docs/design/user-message-and-composer.md` §5.2). */
internal enum class FileCategory {
    PDF,
    DOC,
    CODE,
    SHEET,
    ARCHIVE,
    AUDIO,
    VIDEO,
    GENERIC,
}

internal enum class LinkPresentationMode {
    INLINE,
    PILL,
}

internal enum class LinkSourceKind {
    LARK_DOC,
    LARK_WIKI,
    LARK_SHEET,
    LARK_BASE,
    LARK_BOARD,
    LARK_SLIDES,
    LARK_MINUTES,
    LARK_DRIVE,
    GITHUB_PR,
    GITHUB_ISSUE,
    GITHUB_COMMIT,
    GITHUB_REPO,
    LINEAR,
    FIGMA,
    NOTION,
    WEB,
}

internal data class LinkPresentation(
    val mode: LinkPresentationMode,
    val kind: LinkSourceKind,
    val detail: String,
)

internal data class FormattedUserMessage(
    val text: AnnotatedString,
    val markedOffset: Int?,
)

private val CODE_FENCE_RE = Regex("^(`{3,}|~{3,})")
private val LARK_HOST_RE = Regex("(?:^|\\.)(?:larkoffice\\.com|feishu\\.cn|larksuite\\.com)$")
private val DIGITS_RE = Regex("^\\d+$")
private val NOTION_ID_SUFFIX_RE = Regex("-[0-9a-f]{32}$", RegexOption.IGNORE_CASE)

private val URL_BREAK_AFTER = setOf('/', '?', '&', '=', '#', '-', '_')
private val TOKEN_BREAK_AFTER = setOf('/', '_', '-', '.')

private val CODE_EXTS = setOf(
    "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rb", "go", "rs", "java", "kt", "kts", "swift",
    "c", "cc", "cpp", "h", "hpp", "cs", "php", "sh", "bash", "zsh", "sql", "json", "yaml", "yml",
    "toml", "xml", "html", "css", "scss", "less", "vue", "svelte", "gradle", "dockerfile", "env",
)
private val DOC_EXTS = setOf("md", "mdx", "txt", "rtf", "doc", "docx", "pages", "odt", "rst", "log")
private val SHEET_EXTS = setOf("csv", "tsv", "xls", "xlsx", "numbers", "ods")
private val ARCHIVE_EXTS = setOf("zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar")
private val AUDIO_EXTS = setOf("mp3", "wav", "m4a", "aac", "flac", "ogg", "opus")
private val VIDEO_EXTS = setOf("mp4", "mov", "webm", "mkv", "avi", "m4v")

/**
 * Extracts leading Markdown `> ` blockquote blocks from a user message, mirroring Web's `quotes.ts`.
 * If the entire message consists only of quotes (blank trailing body), returns `emptyList() to text`
 * so the original quote text stays visible in the bubble instead of disappearing.
 */
internal fun splitLeadingQuotes(text: String): Pair<List<String>, String> {
    if (text.isEmpty() || text[0] != '>') return emptyList<String>() to text
    val lines = text.split('\n')
    val quotes = ArrayList<String>()
    var index = 0
    while (index < lines.size && isBlockQuoteLine(lines[index])) {
        val block = ArrayList<String>()
        while (index < lines.size && isBlockQuoteLine(lines[index])) {
            block.add(stripBlockQuotePrefix(lines[index]))
            index += 1
        }
        quotes.add(block.joinToString("\n"))
        while (index < lines.size && lines[index].trim().isEmpty()) {
            index += 1
        }
    }
    if (quotes.isEmpty()) return emptyList<String>() to text
    val body = lines.subList(index, lines.size).joinToString("\n")
    if (body.isBlank()) return emptyList<String>() to text
    return quotes to body
}

private fun isBlockQuoteLine(rawLine: String): Boolean {
    val line = rawLine.trimEnd('\r')
    return line == ">" || line.startsWith("> ")
}

private fun stripBlockQuotePrefix(rawLine: String): String {
    val line = rawLine.trimEnd('\r')
    return when {
        line.startsWith("> ") -> line.substring(2)
        line.startsWith(">") -> line.substring(1)
        else -> line
    }
}

/** First non-empty, non-code-fence line of a quote, for its preview bar. */
internal fun quoteLabel(quote: String): String =
    quote.lineSequence()
        .map { it.trim() }
        .firstOrNull { it.isNotEmpty() && !CODE_FENCE_RE.containsMatchIn(it) }
        ?: quote.trim()

/** Lowercase extension without leading dot, or empty string for dotfiles / extensionless names. */
internal fun fileExtension(name: String): String {
    val base = name.substringAfterLast('/').substringAfterLast('\\')
    val dot = base.lastIndexOf('.')
    if (dot <= 0 || dot == base.lastIndex) return ""
    return base.substring(dot + 1).lowercase()
}

/**
 * Splits a filename into `(stem, ext)` where `ext` keeps its leading dot (e.g. `".pdf"`), so UI
 * layers can ellipsize `stem` without ever losing the extension.
 */
internal fun splitFilenameForDisplay(name: String): Pair<String, String> {
    val base = name.substringAfterLast('/').substringAfterLast('\\')
    val dot = base.lastIndexOf('.')
    if (dot <= 0 || dot == base.lastIndex || base.length - dot > 8) return base to ""
    return base.substring(0, dot) to base.substring(dot)
}

/** Classifies a non-image attachment into one of the 8 semantic file categories. */
internal fun classifyFileCategory(name: String, mimeType: String? = null): FileCategory {
    val ext = fileExtension(name)
    val mime = mimeType.orEmpty().lowercase().substringBefore(';').trim()
    return when {
        ext == "pdf" || mime == "application/pdf" -> FileCategory.PDF
        ext in SHEET_EXTS || mime.contains("spreadsheet") || mime == "text/csv" -> FileCategory.SHEET
        ext in ARCHIVE_EXTS || mime.contains("zip") || mime.contains("tar") || mime.contains("compressed") -> FileCategory.ARCHIVE
        ext in AUDIO_EXTS || mime.startsWith("audio/") -> FileCategory.AUDIO
        ext in VIDEO_EXTS || mime.startsWith("video/") -> FileCategory.VIDEO
        ext in CODE_EXTS || mime == "application/json" || mime.startsWith("text/javascript") -> FileCategory.CODE
        ext in DOC_EXTS || mime.startsWith("text/") || mime.contains("wordprocessing") || mime.contains("document") -> FileCategory.DOC
        else -> FileCategory.GENERIC
    }
}

/**
 * Splits a URL right after semantic separators (`/`, `?`, `&`, `=`, `#`, `-`, `_`) while keeping
 * `://` intact. Joining the returned list reproduces [url] verbatim.
 */
internal fun splitBreakableUrl(url: String): List<String> {
    if (url.isEmpty()) return emptyList()
    val segments = ArrayList<String>()
    var start = 0
    for (i in url.indices) {
        val ch = url[i]
        if (ch == '/' && i > 0 && url[i - 1] == ':' && i + 1 < url.length && url[i + 1] == '/') continue
        if (ch in URL_BREAK_AFTER && i + 1 < url.length) {
            segments.add(url.substring(start, i + 1))
            start = i + 1
        }
    }
    if (start < url.length) segments.add(url.substring(start))
    return segments
}

/** Splits a long identifier/path at `/`, `_`, `-`, `.` boundaries. Joining reproduces [token]. */
internal fun splitBreakableToken(token: String): List<String> {
    if (token.isEmpty()) return emptyList()
    val segments = ArrayList<String>()
    var start = 0
    for (i in token.indices) {
        if (token[i] in TOKEN_BREAK_AFTER && i + 1 < token.length) {
            segments.add(token.substring(start, i + 1))
            start = i + 1
        }
    }
    if (start < token.length) segments.add(token.substring(start))
    return segments
}

private fun shortTail(value: String, keep: Int = 8): String {
    val clean = value.trimEnd('/')
    if (clean.isEmpty()) return ""
    return if (clean.length <= keep) clean else "…${clean.takeLast(keep)}"
}

private fun safeDecodeUrlPart(value: String): String =
    runCatching { value.decodeURLPart() }.getOrDefault(value)

private val WWW_PREFIX_RE = Regex("^www\\.", RegexOption.IGNORE_CASE)

private fun compactWebUrl(parsed: Url): String {
    val host = parsed.host.replaceFirst(WWW_PREFIX_RE, "")
    val search = if (parsed.encodedQuery.isNotEmpty()) "?${parsed.encodedQuery}" else ""
    val hash = if (parsed.fragment.isNotEmpty()) "#${parsed.fragment}" else ""
    val rawPath = parsed.encodedPath.ifEmpty { "/" }
    val fullTail = "$rawPath$search$hash".trimEnd('/')
    if (fullTail.isEmpty() || fullTail == "/") return host
    if (host.length + fullTail.length <= 44) return "$host$fullTail"
    val parts = rawPath.split('/').filter { it.isNotEmpty() }
    val head = parts.firstOrNull()?.let { "/$it" }.orEmpty()
    val tail = if (fullTail.length > 12) fullTail.takeLast(12) else fullTail
    return if (head.isNotEmpty() && head.length <= 20 && !tail.startsWith(head)) {
        "$host$head/…$tail"
    } else {
        "$host/…$tail"
    }
}

/**
 * Classifies a bare URL into L1 ([LinkPresentationMode.INLINE]) or L2 ([LinkPresentationMode.PILL])
 * for known workplace sources (Lark/Feishu, GitHub, Linear, Figma, Notion) and URLs over 72 chars.
 */
internal fun classifyUserLink(href: String, rawText: String = href): LinkPresentation {
    val parsed = runCatching { Url(href) }.getOrNull()
        ?: return LinkPresentation(LinkPresentationMode.INLINE, LinkSourceKind.WEB, rawText)
    val host = parsed.host.lowercase()
    if (host.isEmpty()) {
        return LinkPresentation(LinkPresentationMode.INLINE, LinkSourceKind.WEB, rawText)
    }
    val segments = parsed.encodedPath.split('/').filter { it.isNotEmpty() }

    if (LARK_HOST_RE.containsMatchIn(host)) {
        val first = segments.firstOrNull()?.lowercase().orEmpty()
        val token = segments.getOrNull(1).orEmpty()
        val suffix = if (token.isNotEmpty()) shortTail(token, 6) else ""
        when (first) {
            "docx", "docs" -> return LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.LARK_DOC, suffix)
            "wiki" -> return LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.LARK_WIKI, suffix)
            "sheets" -> return LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.LARK_SHEET, suffix)
            "base" -> return LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.LARK_BASE, suffix)
            "board" -> return LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.LARK_BOARD, suffix)
            "slides" -> return LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.LARK_SLIDES, suffix)
            "minutes" -> return LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.LARK_MINUTES, suffix)
            "drive", "file" -> return LinkPresentation(
                LinkPresentationMode.PILL,
                LinkSourceKind.LARK_DRIVE,
                shortTail(segments.lastOrNull().orEmpty(), 6),
            )
        }
    }

    if (host == "github.com" && segments.size >= 2) {
        val owner = segments[0]
        val repo = segments[1]
        val section = segments.getOrNull(2)
        val id = segments.getOrNull(3)
        if (section == "pull" && id != null && DIGITS_RE.matches(id)) {
            return LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.GITHUB_PR, "$owner/$repo#$id")
        }
        if (section == "issues" && id != null && DIGITS_RE.matches(id)) {
            return LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.GITHUB_ISSUE, "$owner/$repo#$id")
        }
        if (section == "commit" && !id.isNullOrEmpty()) {
            return LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.GITHUB_COMMIT, "$owner/$repo@${id.take(7)}")
        }
        if (segments.size >= 4) {
            return LinkPresentation(
                LinkPresentationMode.PILL,
                LinkSourceKind.GITHUB_REPO,
                "$owner/$repo/${shortTail(segments.drop(3).joinToString("/"), 18)}",
            )
        }
    }

    if (host == "linear.app" && segments.size >= 3 && segments[1] == "issue") {
        return LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.LINEAR, segments[2])
    }

    if ((host == "figma.com" || host == "www.figma.com") && segments.size >= 2) {
        val label = segments.getOrNull(2)?.let { safeDecodeUrlPart(it).replace('-', ' ') }
            ?: shortTail(segments[1], 8)
        val capped = if (label.length > 28) "${label.take(27)}…" else label
        return LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.FIGMA, capped)
    }

    if (host == "notion.so" || host == "www.notion.so" || host.endsWith(".notion.site")) {
        val last = segments.lastOrNull().orEmpty()
        if (last.isNotEmpty()) {
            val cleaned = safeDecodeUrlPart(last)
                .replace(NOTION_ID_SUFFIX_RE, "")
                .replace('-', ' ')
                .trim()
            val label = cleaned.ifEmpty { shortTail(last, 8) }
            val capped = if (label.length > 28) "${label.take(27)}…" else label
            return LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.NOTION, capped)
        }
    }

    if (rawText.length > LONG_URL_PILL_THRESHOLD) {
        return LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.WEB, compactWebUrl(parsed))
    }

    return LinkPresentation(LinkPresentationMode.INLINE, LinkSourceKind.WEB, rawText)
}

/** Formats the compact display label for an L2 link pill. */
internal fun formatLinkPillLabel(
    presentation: LinkPresentation,
    larkSourceLabel: (LinkSourceKind) -> String = ::defaultLarkSourceLabel,
): String {
    val sourceLabel = when (presentation.kind) {
        LinkSourceKind.LARK_DOC,
        LinkSourceKind.LARK_WIKI,
        LinkSourceKind.LARK_SHEET,
        LinkSourceKind.LARK_BASE,
        LinkSourceKind.LARK_BOARD,
        LinkSourceKind.LARK_SLIDES,
        LinkSourceKind.LARK_MINUTES,
        LinkSourceKind.LARK_DRIVE -> larkSourceLabel(presentation.kind)
        LinkSourceKind.FIGMA -> "Figma"
        LinkSourceKind.NOTION -> "Notion"
        LinkSourceKind.LINEAR -> "Linear"
        else -> ""
    }
    return when {
        sourceLabel.isEmpty() -> presentation.detail
        presentation.detail.isEmpty() -> sourceLabel
        else -> "$sourceLabel · ${presentation.detail}"
    }
}

private fun defaultLarkSourceLabel(kind: LinkSourceKind): String = when (kind) {
    LinkSourceKind.LARK_DOC -> "Lark Doc"
    LinkSourceKind.LARK_WIKI -> "Lark Wiki"
    LinkSourceKind.LARK_SHEET -> "Lark Sheet"
    LinkSourceKind.LARK_BASE -> "Lark Base"
    LinkSourceKind.LARK_BOARD -> "Lark Board"
    LinkSourceKind.LARK_SLIDES -> "Lark Slides"
    LinkSourceKind.LARK_MINUTES -> "Lark Minutes"
    LinkSourceKind.LARK_DRIVE -> "Lark Drive"
    else -> ""
}

/**
 * Builds the rendered [AnnotatedString] for a user message body:
 * - L1 bare URLs keep their raw text (no zero-width characters) with underline link styling;
 * - L2 recognised/long URLs display a compact inline pill label while opening the original URL;
 * - [highlight] offsets from the original [text] are mapped accurately to the rendered output.
 */
internal fun buildUserMessageText(
    text: String,
    highlight: FindHighlight?,
    mark: Color,
    linkColor: Color,
    pillBg: Color,
    linkListener: LinkInteractionListener,
    larkSourceLabel: (LinkSourceKind) -> String = ::defaultLarkSourceLabel,
): FormattedUserMessage {
    val links = findBareUrls(text)
    val findStart = findOccurrenceOffset(text, highlight)
    val findEnd = if (findStart >= 0 && highlight != null) findStart + highlight.needle.length else -1
    if (links.isEmpty() && findStart < 0) {
        return FormattedUserMessage(AnnotatedString(text), null)
    }

    val inlineStyles = TextLinkStyles(
        style = SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline),
    )
    val pillStyles = TextLinkStyles(
        style = SpanStyle(color = linkColor, background = pillBg, fontWeight = FontWeight.Medium),
    )

    var mappedMarkStart = -1
    var mappedMarkEnd = -1
    fun recordMappedHighlight(origStart: Int, origEnd: Int, outStart: Int, outEnd: Int, exact: Boolean) {
        if (findStart < 0 || findEnd <= origStart || findStart >= origEnd) return
        val localStart = if (exact) outStart + (maxOf(findStart, origStart) - origStart) else outStart
        val localEnd = if (exact) outStart + (minOf(findEnd, origEnd) - origStart) else outEnd
        if (mappedMarkStart < 0 || localStart < mappedMarkStart) mappedMarkStart = localStart
        if (localEnd > mappedMarkEnd) mappedMarkEnd = localEnd
    }

    val annotated = buildAnnotatedString {
        var cursor = 0
        for (link in links) {
            if (link.start > cursor) {
                val outStart = length
                append(text.substring(cursor, link.start))
                recordMappedHighlight(cursor, link.start, outStart, length, exact = true)
            }
            val raw = text.substring(link.start, link.end)
            val presentation = classifyUserLink(link.url, raw)
            val outStart = length
            if (presentation.mode == LinkPresentationMode.PILL) {
                val label = formatLinkPillLabel(presentation, larkSourceLabel)
                append(label)
                val outEnd = length
                addLink(LinkAnnotation.Url(link.url, pillStyles, linkListener), outStart, outEnd)
                recordMappedHighlight(link.start, link.end, outStart, outEnd, exact = false)
            } else {
                append(raw)
                val outEnd = length
                addLink(LinkAnnotation.Url(link.url, inlineStyles, linkListener), outStart, outEnd)
                recordMappedHighlight(link.start, link.end, outStart, outEnd, exact = true)
            }
            cursor = link.end
        }
        if (cursor < text.length) {
            val outStart = length
            append(text.substring(cursor))
            recordMappedHighlight(cursor, text.length, outStart, length, exact = true)
        }
        if (mappedMarkStart >= 0 && mappedMarkEnd > mappedMarkStart) {
            addStyle(SpanStyle(background = mark), mappedMarkStart, mappedMarkEnd)
        }
    }

    return FormattedUserMessage(
        text = annotated,
        markedOffset = mappedMarkStart.takeIf { it >= 0 },
    )
}
