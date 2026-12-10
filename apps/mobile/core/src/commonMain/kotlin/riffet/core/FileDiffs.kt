package riffet.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/*
 * A tool call's diffs as one card per file: the port of `fileDiffs` and `fileDiffLines` in
 * packages/timeline/src/lineDiff.ts and apps/web/src/app/session/lineDiff.ts. The row's preview may
 * leave hunks out (`omittedHunks`) or cut one short (`clipped`); the card says so and counts the whole file.
 */

internal fun unchangedLines(count: Long) = DiffLine(DiffLineType.GAP, UiText.text("core.diff.unchangedLines", count), count = count)

private const val HUNK_BREAK = "⋯"

/** What a `diff` block did to its file; the port of `diffStatus` in packages/timeline/src/lineDiff.ts. */
fun diffStatus(block: JsonObject): String {
    str(block["status"])?.takeIf { it == "created" || it == "modified" || it == "deleted" }?.let { return it }
    when ((block["created"] as? JsonPrimitive)?.takeUnless { it.isString }?.content) {
        "true" -> return "created"
        "false" -> return "modified"
    }
    val partial = block["lineOffset"] is JsonPrimitive || block["newLineOffset"] is JsonPrimitive
    val before = (block["oldText"] as? JsonPrimitive)?.takeIf { it.isString }?.content.orEmpty()
    val after = jsString(block["newText"])
    return if (!partial && before.isEmpty() && after.isNotEmpty()) "created" else "modified"
}

data class FileDiffHunk(
    val before: String,
    val after: String,
    val lineOffset: Long? = null,
    val newLineOffset: Long? = null,
    val trailingLines: Long? = null,
    /** Only the hunk's first lines came (the row is a preview); the counts are the whole hunk's. */
    val clipped: Pair<Int, Int>? = null,
)

/** One count of lines added and removed, and of the hunks they came from when the preview left them out. */
data class DiffCounts(val added: Int, val removed: Int, val hunks: Int = 0)

/** A tool call's `diff` blocks for one file: what one diff card shows. The port of `FileDiff` in packages/timeline. */
data class FileDiff(
    val path: String?,
    val status: String,
    val binary: Boolean,
    val hunks: List<FileDiffHunk>,
    /** Hunks the row's preview left out (`omittedHunks`). */
    val omitted: DiffCounts? = null,
    /** Lines changed by blocks that carry counts but no text: a binary file, or a patch too large to keep. */
    val counted: DiffCounts? = null,
) {
    val before: String get() = hunks.joinToString("\n") { it.before }
    val after: String get() = hunks.joinToString("\n") { it.after }
}

internal fun count(element: JsonElement?): Int = (element as? JsonPrimitive)?.takeUnless { it.isString }?.content?.toDoubleOrNull()
    ?.takeIf { it.isFinite() }?.let { maxOf(0, it.toInt()) } ?: 0

/** The `diff` blocks of [contents] grouped by file, in first-appearance order, with the index each file's first block has. */
fun fileDiffs(contents: List<JsonObject>): List<Pair<Int, FileDiff>> {
    val files = LinkedHashMap<String, Pair<Int, FileDiff>>()
    contents.forEachIndexed { index, block ->
        if (str(block["type"]) != "diff") return@forEachIndexed
        val path = str(block["path"])?.takeIf { it.isNotEmpty() }
        val key = path ?: "\u0000$index"
        val (first, current) = files[key] ?: (index to FileDiff(path, diffStatus(block), false, emptyList()))
        var file = current
        if (file.status == "modified" && str(block["status"]) == "created") file = file.copy(status = "created")
        if ((block["binary"] as? JsonPrimitive)?.content == "true") file = file.copy(binary = true)
        val omittedHunks = count(block["omittedHunks"])
        val before = (block["oldText"] as? JsonPrimitive)?.takeIf { it.isString }?.content.orEmpty()
        val after = jsString(block["newText"])
        val hasCounts = block["added"] is JsonPrimitive || block["removed"] is JsonPrimitive
        file = when {
            omittedHunks > 0 -> file.copy(omitted = DiffCounts(
                (file.omitted?.added ?: 0) + count(block["added"]),
                (file.omitted?.removed ?: 0) + count(block["removed"]),
                (file.omitted?.hunks ?: 0) + omittedHunks,
            ))
            before.isEmpty() && after.isEmpty() -> if (!hasCounts) file else file.copy(counted = DiffCounts(
                (file.counted?.added ?: 0) + count(block["added"]),
                (file.counted?.removed ?: 0) + count(block["removed"]),
            ))
            else -> file.copy(hunks = file.hunks + FileDiffHunk(
                before = before,
                after = after,
                lineOffset = (block["lineOffset"] as? JsonPrimitive)?.content?.toDoubleOrNull()?.toLong(),
                newLineOffset = (block["newLineOffset"] as? JsonPrimitive)?.content?.toDoubleOrNull()?.toLong(),
                trailingLines = (block["trailingLines"] as? JsonPrimitive)?.content?.toDoubleOrNull()?.toLong(),
                clipped = if ((block["clipped"] as? JsonPrimitive)?.content == "true") count(block["added"]) to count(block["removed"]) else null,
            ))
        }
        files[key] = first to file
    }
    return files.values.toList()
}

/** Unchanged lines between two hunks of one file, by the old side; null when [next] does not say where it starts. */
fun linesBetweenHunks(previous: FileDiffHunk, next: FileDiffHunk): Long? {
    val start = next.lineOffset ?: return null
    val oldLines = if (previous.before.isEmpty()) 0 else previous.before.count { it == '\n' } + 1
    return maxOf(0L, start - (previous.lineOffset ?: 0L) - oldLines - (previous.trailingLines ?: 0L))
}

/**
 * The rows of one file's diff card, the port of `fileDiffLines` in apps/web/src/app/session/lineDiff.ts: each
 * hunk's lines with the unchanged lines between hunks as one gap row, and what the row's preview left out said at
 * the end. A hunk too large to align shows its old lines removed and its new lines added. The counts are the whole
 * file's, the parts that did not come included.
 */
fun fileDiffLines(file: FileDiff, context: Int = 3): LineDiff {
    val lines = mutableListOf<DiffLine>()
    var added = (file.omitted?.added ?: 0) + (file.counted?.added ?: 0)
    var removed = (file.omitted?.removed ?: 0) + (file.counted?.removed ?: 0)
    file.hunks.forEachIndexed { index, hunk ->
        val offset = hunk.lineOffset ?: 0L
        val newOffset = hunk.newLineOffset ?: offset
        val between = if (index == 0) offset else linesBetweenHunks(file.hunks[index - 1], hunk)
        if (between == null) lines.add(DiffLine(DiffLineType.GAP, HUNK_BREAK))
        val diff = lineDiff(hunk.before, hunk.after, context, offset, hunk.trailingLines ?: 0L, newOffset, between ?: 0L)
        if (diff != null) {
            lines.addAll(diff.lines)
        } else {
            if (between != null && between > 0) lines.add(unchangedLines(between))
            hunk.before.split("\n").forEachIndexed { line, text -> lines.add(DiffLine(DiffLineType.DEL, text, oldNo = offset + line + 1)) }
            hunk.after.split("\n").forEachIndexed { line, text -> lines.add(DiffLine(DiffLineType.ADD, text, newNo = newOffset + line + 1)) }
        }
        added += hunk.clipped?.first ?: diff?.added ?: hunk.after.split("\n").size
        removed += hunk.clipped?.second ?: diff?.removed ?: hunk.before.split("\n").size
        if (hunk.clipped != null) lines.add(DiffLine(DiffLineType.GAP, UiText.text("core.diff.clipped")))
    }
    file.omitted?.let { lines.add(DiffLine(DiffLineType.GAP, UiText.text("core.diff.omittedHunks", it.hunks))) }
    return LineDiff(lines = joinGaps(lines), added = added, removed = removed)
}

/**
 * Adjacent gap rows as one. Two counts of unchanged lines add up; beside a bare break (hunks that do not say where
 * they are) a count would join lines that may not be next to each other, so the break alone stands.
 */
private fun joinGaps(lines: List<DiffLine>): List<DiffLine> {
    val joined = mutableListOf<DiffLine>()
    fun bare(line: DiffLine) = line.type == DiffLineType.GAP && line.text == HUNK_BREAK
    fun counted(line: DiffLine) = line.type == DiffLineType.GAP && line.count != null
    for (line in lines) {
        val last = joined.lastOrNull()
        when {
            last == null || !((bare(last) || counted(last)) && (bare(line) || counted(line))) -> joined.add(line)
            bare(line) -> joined[joined.size - 1] = line
            counted(last) -> joined[joined.size - 1] = unchangedLines(last.count!! + line.count!!)
        }
    }
    return joined
}
