package riffet.ui.timeline

import androidx.compose.foundation.ScrollState
import androidx.compose.runtime.MutableIntState
import androidx.compose.runtime.State as ComposeState
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import com.mikepenz.markdown.model.State
import kotlinx.coroutines.sync.Mutex
import org.intellij.markdown.MarkdownElementTypes
import org.intellij.markdown.flavours.gfm.GFMElementTypes
import org.intellij.markdown.flavours.gfm.GFMTokenTypes
import riffet.contracts.ANDROID_TEMPO_PROSE_PAGE_CELLS
import riffet.contracts.ANDROID_TEMPO_PROSE_PAGE_BLOCKS
import riffet.core.TimelineItem
import riffet.prose.ProseEngine
import riffet.prose.ProseSlice

/** Lightweight position in the original document. Never retain its AST in a list entry. */
internal class ProsePage(
    val index: Int,
    val slice: ProseSlice,
    val last: Boolean,
    val horizontal: ScrollState?,
    val codeWidth: MutableIntState?,
    val fallbackEnd: Int,
    val reload: Mutex?,
    private val match: ComposeState<Pair<FindHighlight, Int>?>,
    private val locate: (FindHighlight) -> Int,
) {
    /** The find effect resolves one occurrence for the entire message on a background dispatcher. */
    fun findPage(highlight: FindHighlight): Int = locate(highlight)

    fun matches(highlight: FindHighlight): Boolean {
        val result = match.value ?: return false
        return result.first == highlight && result.second == index
    }
}

/** Use the already prepared document. A cache miss follows the normal single-row loading path. */
internal fun assistantPages(item: TimelineItem.Assistant, streaming: Boolean): List<ProsePage> {
    // Never split a live streaming reply into volatile lazy pages: slice boundaries change as
    // chunks arrive, and a cache miss or stream completion would collapse pages back to page 0.
    if (streaming) return emptyList()
    val source = normaliseNewlines(item.text)
    val native = ProseEngine.isAvailable
    val flags = proseFlagsFor(streaming = false)
    val slices = when {
        native -> ProseEngine.docCache.slices(source, flags)
        else -> MarkdownCache.get(source)?.prepared?.slices
    }
    if (slices.isNullOrEmpty()) return emptyList()

    // A find walks lazy entries. Locate an occurrence in the full document once, even if it is
    // hundreds of pages down. Hold only the latest query and index for this layout.
    val match = mutableStateOf<Pair<FindHighlight, Int>?>(null)
    fun locate(highlight: FindHighlight): Int {
        val offset = if (native) {
            ProseEngine.parseCached(source, flags)?.let { findOccurrenceOffset(it.visibleText, highlight) }
        } else {
            var start: Int? = null
            MarkdownCache.prepare(source).prepared?.let { findMarks(it, highlight) { offset -> start = offset } }
            start
        }
        val target = if (offset == null || offset < 0) 0 else slices.indexOfLast { it.start <= offset }.coerceAtLeast(0)
        match.value = highlight to target
        return target
    }
    val reload = if (native) null else Mutex()
    var horizontal: ScrollState? = null
    var codeWidth: MutableIntState? = null
    return slices.mapIndexed { index, slice ->
        if (slice.rows?.first == 0) {
            horizontal = ScrollState(0)
            codeWidth = if (slice.codeChars != null) mutableIntStateOf(0) else null
        }
        ProsePage(
            index, slice, index == slices.lastIndex,
            horizontal.takeIf { slice.rows != null }, codeWidth.takeIf { slice.codeChars != null },
            slices.getOrNull(index + 1)?.start ?: source.length, reload, match, ::locate,
        )
    }
}

/** Kotlin Markdown retains a single parse tree for definitions, links and source offsets. */
internal fun markdownSlices(segments: List<PreparedSegment>): List<ProseSlice> {
    val state = (segments.singleOrNull() as? PreparedSegment.Text)?.state as? State.Success ?: return emptyList()
    val nodes = state.node.children
    // The Kotlin renderer registers link definitions as it draws. Keep a shared definition
    // and its readers under one Markdown instance.
    if (nodes.any { it.type == MarkdownElementTypes.LINK_DEFINITION }) return emptyList()
    if (nodes.size <= ANDROID_TEMPO_PROSE_PAGE_BLOCKS && nodes.none { it.type == GFMElementTypes.TABLE }) return emptyList()
    var first = 0
    var count = 0
    val slices = ArrayList<ProseSlice>()
    for ((index, node) in nodes.withIndex()) {
        if (node.type in SilentTypes) continue
        if (node.type == GFMElementTypes.TABLE) {
            val rows = node.children.filter { it.type == GFMElementTypes.HEADER || it.type == GFMElementTypes.ROW }
            val columns = rows.firstOrNull()?.children?.count { it.type == GFMTokenTypes.CELL } ?: 0
            val batch = (ANDROID_TEMPO_PROSE_PAGE_CELLS / columns.coerceAtLeast(1)).coerceAtLeast(1)
            if (rows.size > batch) {
                if (count > 0) slices += ProseSlice(first until index, nodes[first].startOffset)
                for (row in rows.indices step batch) {
                    slices += ProseSlice(index..index, rows[row].startOffset, row until minOf(row + batch, rows.size))
                }
                first = index + 1
                count = 0
                continue
            }
        }
        if (count == ANDROID_TEMPO_PROSE_PAGE_BLOCKS) {
            slices += ProseSlice(first until index, nodes[first].startOffset)
            first = index
            count = 0
        }
        count++
    }
    if (first == 0) return emptyList()
    if (count > 0) slices += ProseSlice(first until nodes.size, nodes[first].startOffset)
    return slices
}
