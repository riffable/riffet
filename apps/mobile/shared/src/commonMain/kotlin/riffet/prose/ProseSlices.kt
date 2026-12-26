package riffet.prose

import riffet.contracts.ANDROID_TEMPO_PROSE_PAGE_BLOCKS
import riffet.contracts.ANDROID_TEMPO_PROSE_PAGE_CELLS
import riffet.contracts.PROSE_BUDGET_CODE_SLICE_LINES

/** Offsets only. The timeline can keep these after the parsed document leaves its cache. */
internal data class ProseSlice(
    val blocks: IntRange,
    val start: Int,
    val rows: IntRange? = null,
    val codeChars: IntRange? = null,
)

/** Build alongside the document. Keep list/quote context and all character offsets document-relative. */
internal fun proseSlices(blocks: List<DisplayBlock>): List<ProseSlice> {
    if (blocks.size <= ANDROID_TEMPO_PROSE_PAGE_BLOCKS && blocks.none { it is DisplayBlock.Table || it is DisplayBlock.Code }) return emptyList()
    val slices = ArrayList<ProseSlice>()
    var first = 0
    fun flush(end: Int) {
        if (first < end) slices += ProseSlice(first until end, blocks[first].visUtf16Start)
        first = end
    }
    for ((index, block) in blocks.withIndex()) {
        if (index - first >= ANDROID_TEMPO_PROSE_PAGE_BLOCKS) flush(index)
        // Repeating a nested block's marker on every continuation would change its list semantics.
        if (block.listDepth != 0 || block.quoteDepth != 0) continue
        when (block) {
            is DisplayBlock.Table -> {
                val batch = (ANDROID_TEMPO_PROSE_PAGE_CELLS / block.columns.size.coerceAtLeast(1)).coerceAtLeast(1)
                if (block.rows.size <= batch) continue
                flush(index)
                // The parser emits one newline between rows, including empty rows. When a
                // page starts empty, reusing the prior start steals its search matches.
                var start = block.visUtf16Start
                for ((row, cells) in block.rows.withIndex()) {
                    if (row % batch == 0) {
                        slices += ProseSlice(index..index, start, row until minOf(row + batch, block.rows.size))
                    }
                    val last = cells.asReversed().firstNotNullOfOrNull { it.runs.lastOrNull() }
                    start = (last?.visUtf16End ?: start) + 1
                }
                first = index + 1
            }
            is DisplayBlock.Code -> {
                // A preview replaces the entire fence in place. Keep its toggle and its body together.
                if ((block.codeFlags and CodeFlags.HTML_SVG_PREVIEWABLE) != 0 || block.lang.lowercase() in setOf("html", "htm", "svg")) continue
                var line = 0
                var begin = 0
                var lineStart = 0
                var newline = block.code.indexOf('\n')
                while (newline >= 0) {
                    line++
                    if (line % PROSE_BUDGET_CODE_SLICE_LINES == 0) {
                        if (begin == 0) flush(index)
                        slices += ProseSlice(index..index, block.visUtf16Start + begin, lineStart until line, begin until newline)
                        begin = newline + 1
                        lineStart = line
                    }
                    newline = block.code.indexOf('\n', newline + 1)
                }
                if (begin > 0) {
                    slices += ProseSlice(index..index, block.visUtf16Start + begin, lineStart..line, begin until block.code.length)
                    first = index + 1
                }
            }
            else -> Unit
        }
    }
    flush(blocks.size)
    return if (slices.size > 1) slices else emptyList()
}
