package riffet.ui.state

import riffet.contracts.SPEECH_OUTPUT_BUDGET_MAX_REPLY_CHARS
import riffet.contracts.SPEECH_OUTPUT_BUDGET_MAX_SPOKEN_CHARS
import riffet.ui.timeline.Fence
import riffet.ui.timeline.closesFence
import riffet.ui.timeline.fenceOpener

private val address = Regex("""(?:https?://|ftp://|www\.)[^\s<>`。，！？；、]*""", RegexOption.IGNORE_CASE)
private val destination = Regex("""\]\([^)]*(?:\)|$)""")
private val tags = Regex("""<[^>]*(?:>|$)""")
private val spaces = Regex("""\s+""")
private val heading = Regex("""^#{1,6}[ \t]""")
private val listMarker = Regex("""^(?:[-+*]|[0-9]{1,9}[.)])[ \t]+""")
private val inline = Regex("""`[^`]*(?:`|$)""")
private val sentenceEnd = Regex("""[。！？!?]+[”’」』）"]*|\.(?=\s)|\n+""")
private val abbreviation = Regex("""(?:\b(?:dr|ms|mr|mrs|prof|vs|etc|fig|no|approx)|[a-z]\.[a-z])\.$""", RegexOption.IGNORE_CASE)

/** Only the selected, completed answer. Keep link labels and inline identifiers. */
internal fun speechSegments(text: String, structured: Boolean = false): List<String> {
    require(text.length <= SPEECH_OUTPUT_BUDGET_MAX_REPLY_CHARS)
    var fence: Fence? = null
    val filtered = buildString {
        for (line in text.lineSequence()) {
            val trimmed = line.trimStart(' ', '>', '\t')
            val open = fence
            if (open != null) {
                if (closesFence(trimmed, open)) fence = null
                continue
            }
            fence = fenceOpener(trimmed.drop(listMarker.find(trimmed)?.value?.length ?: 0))
            if (fence == null && !line.startsWith("    ") && !line.startsWith('\t')) {
                append(if (structured) line else heading.replaceFirst(trimmed, "")).append('\n')
            } else if (structured) append('\n')
        }
    }.replace(destination, "").mapSpans({ it.replace(tags, "") }, { it }).replace(address, "")
    val visible = if (structured) replyLines(filtered) else filtered.plainLine()
    // Keep inline identifiers audible without splitting on their punctuation.
    val prose = inline.replace(visible) { " ".repeat(it.value.length) }
    return buildList {
        var offset = 0
        var pause = ""
        fun appendPart(end: Int) {
            val segment = visible.substring(offset, end).trim()
            if (segment.any(Char::isLetterOrDigit)) {
                add(if (isEmpty()) segment else pause + segment)
                pause = ""
            }
            offset = end
        }
        for (match in sentenceEnd.findAll(prose)) {
            val end = match.range.last + 1
            if (match.value.startsWith('\n')) {
                appendPart(match.range.first)
                pause = match.value
                offset = end
                continue
            }
            if (match.value == "." && (prose.getOrNull(end - 2) == '.' ||
                    abbreviation.containsMatchIn(prose.substring(maxOf(0, end - 10), end)))) continue
            appendPart(end)
        }
        appendPart(visible.length)
    }
}

// Markdown syntax and speech substitutions apply only to prose. Keep code
// delimiters until sentence detection has skipped the punctuation inside.
private inline fun String.mapSpans(prose: (String) -> String, code: (String) -> String): String {
    if ('`' !in this) return prose(this)
    return buildString {
        var start = 0
        for (span in inline.findAll(this@mapSpans)) {
            append(prose(this@mapSpans.substring(start, span.range.first)))
            append(code(span.value))
            start = span.range.last + 1
        }
        append(prose(this@mapSpans.substring(start)))
    }
}

private fun String.plainLine() = mapSpans(
    prose = { it.filterNot { ch -> ch in "*[]>" } },
    code = { it },
).replace(spaces, " ").trim()

// Keep the strongest break between audible lines. A wrapped line stays in the same paragraph.
private fun replyLines(text: String) = buildString {
    var pending = ""
    var inList = false
    for (line in text.lineSequence()) {
        val trimmed = line.trimStart(' ', '>', '\t')
        val title = heading.containsMatchIn(trimmed)
        val marker = listMarker.find(trimmed)
        val hard = line.endsWith("  ") || line.endsWith('\\')
        val body = heading.replaceFirst(trimmed.drop(marker?.value?.length ?: 0), "").removeSuffix("\\").plainLine()
        if (body.isEmpty()) {
            pending = "\n\n"
            inList = false
            continue
        }
        if (isNotEmpty()) append(when {
            title || pending == "\n\n" || (marker != null && !inList) -> "\n\n"
            marker != null || pending == "\n" -> "\n"
            else -> " "
        })
        append(body)
        inList = marker != null || (inList && !title)
        pending = when {
            title -> "\n\n"
            hard -> "\n"
            else -> ""
        }
    }
}

private val han = Regex("[\u3400-\u4dbf\u4e00-\u9fff]")
private val quantity = Regex("""(^|[^A-Za-z0-9_.,/\\])([0-9][0-9,]*(?:\.[0-9]+)?)[ \t]*([KMGT]B(?:/s)?|ms|s|Hz|kHz|MHz|GHz)(?![A-Za-z0-9_/\\]|\.[A-Za-z])""")
private val units = mapOf("ms" to "毫秒", "s" to "秒", "KB" to "千字节", "MB" to "兆字节", "GB" to "吉字节",
    "TB" to "太字节", "Hz" to "赫兹", "kHz" to "千赫兹", "MHz" to "兆赫兹", "GHz" to "吉赫兹")
private val uncertain = Regex(
    """[不没未（(“「]|并非|如果|只要|除非|虽然|尽管|但是|然而|而是|\b(if|unless|although|though|while|but|however|because|when|never|no|not|without|cannot)\b|n['’]t\b|(可以|可能|应该|需要|因为|所以|而|但|却|的|是|…|\.)$""",
    RegexOption.IGNORE_CASE,
)

private fun spoken(sentence: String): String {
    val chinese = han.containsMatchIn(inline.replace(sentence, ""))
    fun prose(text: String) = if (!chinese) text else quantity.replace(text) {
        val (prefix, value, unit) = it.destructured
        val rate = unit.endsWith("/s")
        if (rate && prefix.isNotEmpty() && prefix[0] in "-+−–—~～") return@replace it.value
        if (',' in value) {
            val groups = value.substringBefore('.').split(',')
            if (groups.first().length !in 1..3 || groups.drop(1).any { group -> group.length != 3 }) return@replace it.value
        }
        prefix + (if (rate) "每秒" else "") + value.replace(",", "") + units.getValue(unit.removeSuffix("/s"))
    }
    return sentence.mapSpans(::prose) { it.trim('`') }
}

private fun Char.wordPart() = this in 'A'..'Z' || this in 'a'..'z' || this in '0'..'9' || this == '_' || this == '.'

// Target length is soft. The provider limit is hard. Keep a short subordinate clause with its conclusion.
private fun boundary(text: String, start: Int, target: Int, max: Int): Int {
    val end = minOf(start + max, text.length)
    var letters = 0
    var checkedClause = false
    var pause = -1
    var space = -1
    for (i in start until end) {
        val ch = text[i]
        if (ch.isLetterOrDigit()) letters++
        if (ch.isWhitespace()) space = i
        val after = text.getOrNull(i + 1)
        if (ch != '，' && ch != '；' && !((ch == ',' || ch == ';') && after == ' ')) continue
        pause = i + 1
        if (!checkedClause && letters >= 6 && pause >= start + target) {
            checkedClause = true
            if (ch == '，' && text[i - 1].isDigit() && after?.isDigit() == true) continue
            if (!uncertain.containsMatchIn(text.substring(start, i))) return pause
        }
    }
    if (end == text.length) return end
    if (pause > start) return pause
    if (space > start) return space
    var cut = end
    while (cut > start && text[cut - 1].wordPart() && text[cut].wordPart()) cut--
    if (cut == start) cut = end
    return if (text[cut].isLowSurrogate()) cut - 1 else cut
}

/** Same sentence/quantity policy as packages/voice/src/planner.ts. Only server speech is normalized. */
internal class SpokenPlan(sentences: List<String>) {
    private val parts = sentences.map(::spoken).also { require(it.sumOf(String::length) <= SPEECH_OUTPUT_BUDGET_MAX_SPOKEN_CHARS) }
    private fun separator(last: Char) = if (last in "。！？") "" else " "

    fun reply(): String = buildString {
        for (part in parts) {
            if (isNotEmpty() && !part.startsWith('\n')) append(separator(last()))
            append(part)
        }
        require(length <= SPEECH_OUTPUT_BUDGET_MAX_SPOKEN_CHARS)
    }

    private var index = 0
    private var offset = 0
    fun next(max: Int, target: Int): String? {
        if (index == parts.size) return null
        val first = parts[index]
        val end = boundary(first, offset, target, max)
        var part = first.substring(offset, end).trimEnd()
        offset = end
        while (offset < first.length && first[offset].isWhitespace()) offset++
        if (offset < first.length) return part
        offset = 0
        index++
        while (part.length < target && index < parts.size) {
            val join = separator(part.last())
            if (part.length + join.length + parts[index].length > max) break
            part += join + parts[index++]
        }
        return part
    }
}
