package riffet.ui.timeline

import com.mikepenz.markdown.model.State
import org.intellij.markdown.ast.ASTNode
import riffet.contracts.TEXT_CACHE_BYTES_PHONE
import riffet.core.TimelineItem
import riffet.ui.platform.CacheRegistry
import riffet.ui.platform.RegisteredCache
import kotlin.concurrent.atomics.AtomicReference
import kotlin.concurrent.atomics.ExperimentalAtomicApi

/** A live message replaces its own prefix. The text must also match before a row may use it. */
internal data class MarkdownRow(val session: String, val key: String) {
    constructor(item: TimelineItem) : this(item.event.sessionId, item.key)
}

internal class MarkdownDocumentParts(val text: String, val prepared: PreparedMarkdown?, val tail: String) {
    // Estimate retained UTF-16 strings and tree objects, charging shared strings conservatively.
    val weight = 128L + (text.length.toLong() + tail.length + (prepared?.source?.length ?: 0)) * 2L +
        (prepared?.segments?.sumOf { if (it is PreparedSegment.Text) it.weight else 128L } ?: 0L) +
        (prepared?.slices?.size ?: 0) * 128L
}

/** Charge an estimate once per new segment. Appending paragraphs reuses these weights too. */
internal fun treeWeight(state: State?): Long {
    val root = (state as? State.Success)?.node ?: return 0L
    val pending = ArrayDeque<ASTNode>()
    pending.add(root)
    var count = 0L
    while (pending.isNotEmpty()) {
        pending.addAll(pending.removeLast().children)
        count++
    }
    return count * 96L
}

/**
 * One cache shared by the presenter's synchronous preparation and the viewport's cancellable work.
 * Completed documents use their exact text. Streaming keys are short and stay fixed as text grows.
 * The other half of the phone text budget belongs to RendererShells.
 */
@OptIn(ExperimentalAtomicApi::class)
internal object MarkdownCache {
    private const val limit = TEXT_CACHE_BYTES_PHONE / 2
    private class Snapshot(
        val entries: Map<Any, MarkdownDocumentParts> = emptyMap(),
        val bytes: Long = 0L,
        val generation: Any = Any(),
    )
    private val snapshot = AtomicReference(Snapshot())

    init {
        CacheRegistry.register(RegisteredCache("markdown", limit, { snapshot.load().bytes }) { snapshot.store(Snapshot()) })
    }

    fun get(text: String, stream: MarkdownRow? = null): MarkdownDocumentParts? =
        snapshot.load().entries[stream ?: text]?.takeIf { it.text == text }

    /** Call on a background dispatcher. An older parse cannot undo clear or replace a newer result. */
    fun prepare(
        text: String,
        row: MarkdownRow? = null,
        streaming: Boolean = false,
        active: () -> Boolean = { true },
    ): MarkdownDocumentParts {
        val key: Any = if (streaming) requireNotNull(row) else text
        val before = snapshot.load()
        val held = before.entries[key]
        val retiring = if (!streaming && row != null) before.entries[row] else null
        val cached = held?.takeIf { it.text == text }
        if (cached != null && retiring == null) return cached
        val result = cached ?: if (streaming) {
            val prefix = splitStreamingMarkdown(text).settled
            val prepared = if (prefix.isBlank()) null else preparePrefix(prefix, held?.prepared)
            MarkdownDocumentParts(text, prepared, text.substring(prefix.length))
        } else MarkdownDocumentParts(text, prepareMarkdown(text), "")
        while (active()) {
            val current = snapshot.load()
            if (current.generation !== before.generation || current.entries[key] !== held) break
            val next = LinkedHashMap(current.entries)
            var bytes = current.bytes
            if (retiring != null && row != null && next[row] === retiring) {
                next.remove(row)
                bytes -= retiring.weight
            }
            if (cached == null) {
                bytes -= next.remove(key)?.weight ?: 0L
                if (result.weight <= limit) {
                    next[key] = result
                    bytes += result.weight
                }
            }
            val iterator = next.values.iterator()
            while (bytes > limit && iterator.hasNext()) {
                bytes -= iterator.next().weight
                iterator.remove()
            }
            if (snapshot.compareAndSet(current, Snapshot(next, bytes, current.generation))) break
        }
        return result
    }
}

/**
 * Only independent single lines with no Markdown syntax take the incremental path. Each paragraph
 * has its own AST and offsets, as with the existing image-separated segments. A rewrite, list,
 * reference or other ambiguous boundary uses the document parser. Final messages always parse whole.
 */
internal fun preparePrefix(
    source: String,
    previous: PreparedMarkdown?,
    parse: (String) -> State? = ::parseOffMainThread,
): PreparedMarkdown {
    if (source == previous?.source) return previous
    val start = when {
        previous == null -> 0
        previous.independentParagraphs && source.startsWith(previous.source) && source.startsWith("\n\n", previous.source.length) ->
            previous.source.length + 2
        else -> return prepareMarkdown(source, parse)
    }
    val added = source.substring(start).split("\n\n")
    if (added.any { paragraph ->
            paragraph.firstOrNull()?.isLetter() != true ||
                paragraph.any { !it.isLetterOrDigit() && it !in " ,!?，。！？、；：" }
        }) return prepareMarkdown(source, parse)
    val segments = previous?.segments.orEmpty() + added.map { PreparedSegment.Text(it, parse(it)) }
    return PreparedMarkdown(source, segments, independentParagraphs = true)
}
