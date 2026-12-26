package riffet.prose

import kotlinx.serialization.json.Json
import riffet.contracts.PROSE_BUDGET_BLOCK_CACHE_BYTES
import riffet.contracts.PROSE_BUDGET_BLOCK_CACHE_ENTRIES
import riffet.contracts.PROSE_BUDGET_EXCERPT_RAW_CHARS
import riffet.contracts.PROSE_BUDGET_EXCERPT_VISIBLE_CHARS
import riffet.ui.platform.CacheRegistry
import riffet.ui.platform.RegisteredCache
import kotlin.concurrent.atomics.AtomicBoolean
import kotlin.concurrent.atomics.AtomicReference
import kotlin.concurrent.atomics.ExperimentalAtomicApi
import kotlin.math.max

/**
 * Platform-provided native bridge for `riffet-prose`.
 *
 * Android and JVM bind directly to `Java_riffet_prose_RiffetProseJni_native*`;
 * platforms without the native library report [isAvailable] = false so UI callers
 * gracefully fall back to the pure-Kotlin renderer.
 */
internal expect object ProseNativeBridge {
    val isAvailable: Boolean
    fun buildHash(): String?
    fun parse(input: ByteArray, flags: Int): ByteArray?
    fun highlight(lang: ByteArray, code: ByteArray): ByteArray?
    fun mathLayout(tex: ByteArray, displayMode: Int): ByteArray?
    fun visibleText(input: ByteArray): ByteArray?
    fun excerpt(input: ByteArray, maxVisible: Int, maxRaw: Int): ByteArray?
    fun sliceSelection(input: ByteArray, visStart: Int, visEnd: Int): ByteArray?
    fun streamNew(flags: Int): Long
    fun streamUpdate(handle: Long, input: ByteArray, isStreaming: Int): ByteArray?
    fun streamFree(handle: Long)
}

/** Lock-free bounded LRU document cache enforcing both entry-count and byte-size budgets. */
@OptIn(ExperimentalAtomicApi::class)
internal class ProseDocCache(
    val maxEntries: Int = PROSE_BUDGET_BLOCK_CACHE_ENTRIES,
    val maxBytes: Long = PROSE_BUDGET_BLOCK_CACHE_BYTES,
) {
    internal data class Key(val text: String, val flags: Int)
    private data class Entry(val doc: ProseDocument, val weightBytes: Long, val slices: List<ProseSlice>)
    private class Snapshot(val entries: Map<Key, Entry> = emptyMap(), val totalBytes: Long = 0L)

    private val state = AtomicReference(Snapshot())

    val size: Int get() = state.load().entries.size
    val totalBytes: Long get() = state.load().totalBytes

    fun get(text: String, flags: Int): ProseDocument? = state.load().entries[Key(text, flags)]?.doc

    fun slices(text: String, flags: Int): List<ProseSlice>? = state.load().entries[Key(text, flags)]?.slices

    fun put(text: String, flags: Int, doc: ProseDocument, weightBytes: Long) {
        val slices = proseSlices(doc.blocks)
        val safeWeight = weightBytes.coerceAtLeast(1L) + slices.size * 128L
        if (maxEntries <= 0 || safeWeight > maxBytes) return
        val key = Key(text, flags)
        while (true) {
            val current = state.load()
            val next = LinkedHashMap(current.entries)
            var bytes = current.totalBytes
            next.remove(key)?.let { bytes -= it.weightBytes }
            next[key] = Entry(doc, safeWeight, slices)
            bytes += safeWeight
            val iter = next.entries.iterator()
            while ((next.size > maxEntries || bytes > maxBytes) && iter.hasNext()) {
                val oldest = iter.next()
                bytes -= oldest.value.weightBytes
                iter.remove()
            }
            if (state.compareAndSet(current, Snapshot(next, bytes.coerceAtLeast(0L)))) break
        }
    }

    fun clear() {
        state.store(Snapshot())
    }
}

/** Conservative heap byte weight estimate for a cached [ProseDocument] and its source key. */
internal fun estimateProseDocumentBytes(markdown: String, doc: ProseDocument, wireBytes: Int = 0): Long {
    val keyBytes = markdown.length.toLong() * 2L
    val irFloor = doc.visibleText.length.toLong() * 4L + doc.blocks.size.toLong() * 128L
    val irBytes = max(wireBytes.toLong() * 2L, irFloor)
    return 256L + keyBytes + irBytes
}

/**
 * Cross-platform facade over the native `riffet-prose` Rust engine.
 *
 * Every entry point returns `null` (never throws on native unavailability, JNI errors, or malformed
 * payloads) so Compose UI code can seamlessly fall back whenever [isAvailable] is false.
 */
object ProseEngine {
    private val json = Json { ignoreUnknownKeys = true }

    internal val docCache = ProseDocCache(
        maxEntries = PROSE_BUDGET_BLOCK_CACHE_ENTRIES,
        maxBytes = PROSE_BUDGET_BLOCK_CACHE_BYTES,
    )

    init {
        CacheRegistry.register(RegisteredCache("prose", PROSE_BUDGET_BLOCK_CACHE_BYTES, { docCache.totalBytes }) { docCache.clear() })
    }

    val isAvailable: Boolean
        get() = runCatching { ProseNativeBridge.isAvailable }.getOrDefault(false)

    fun buildHash(): String? =
        if (!isAvailable) null else runCatching { ProseNativeBridge.buildHash() }.getOrNull()

    fun parse(markdown: String, flags: Int = ProseFlags.DEFAULT): ProseDocument? =
        parseWithWireSize(markdown, flags)?.first

    private fun parseWithWireSize(markdown: String, flags: Int): Pair<ProseDocument, Int>? {
        if (!isAvailable) return null
        val bytes = runCatching {
            ProseNativeBridge.parse(markdown.encodeToByteArray(), flags)
        }.getOrNull() ?: return null
        if (bytes.isEmpty()) return null
        val doc = runCatching { ProseWireReader.decodeProseDocument(bytes) }.getOrNull() ?: return null
        return doc to bytes.size
    }

    internal fun getCached(markdown: String, flags: Int = ProseFlags.DEFAULT): ProseDocument? =
        docCache.get(markdown, flags)

    internal fun cachedBytes(): Long = docCache.totalBytes

    internal fun cachedEntries(): Int = docCache.size

    /** Parses [markdown] with a lock-free byte- and entry-bounded LRU cache for scroll-recycling hits. */
    fun parseCached(markdown: String, flags: Int = ProseFlags.DEFAULT): ProseDocument? {
        if (!isAvailable) return null
        docCache.get(markdown, flags)?.let { return it }
        val (parsed, wireLen) = parseWithWireSize(markdown, flags) ?: return null
        val weight = estimateProseDocumentBytes(markdown, parsed, wireLen)
        docCache.put(markdown, flags, parsed, weight)
        return parsed
    }

    fun clearCache() {
        docCache.clear()
    }

    fun highlight(language: String, code: String): HighlightedLines? {
        if (!isAvailable) return null
        val bytes = runCatching {
            ProseNativeBridge.highlight(language.encodeToByteArray(), code.encodeToByteArray())
        }.getOrNull() ?: return null
        if (bytes.isEmpty()) return null
        return runCatching { ProseWireReader.decodeHighlightLines(bytes) }.getOrNull()
    }

    fun layoutMath(tex: String, displayMode: Boolean): MathScene? {
        if (!isAvailable) return null
        val bytes = runCatching {
            ProseNativeBridge.mathLayout(tex.encodeToByteArray(), if (displayMode) 1 else 0)
        }.getOrNull() ?: return null
        if (bytes.isEmpty()) return null
        return runCatching { ProseWireReader.decodeMathScene(bytes) }.getOrNull()
    }

    fun visibleText(markdown: String): String? {
        if (!isAvailable) return null
        val bytes = runCatching {
            ProseNativeBridge.visibleText(markdown.encodeToByteArray())
        }.getOrNull() ?: return null
        return runCatching { bytes.decodeToString() }.getOrNull()
    }

    fun excerpt(
        markdown: String,
        maxVisible: Int = PROSE_BUDGET_EXCERPT_VISIBLE_CHARS,
        maxRaw: Int = PROSE_BUDGET_EXCERPT_RAW_CHARS,
    ): ExcerptResult? {
        if (!isAvailable) return null
        val bytes = runCatching {
            ProseNativeBridge.excerpt(markdown.encodeToByteArray(), maxVisible, maxRaw)
        }.getOrNull() ?: return null
        if (bytes.isEmpty()) return null
        return runCatching { json.decodeFromString(ExcerptResult.serializer(), bytes.decodeToString()) }.getOrNull()
    }

    fun sliceSelection(markdown: String, visStart: Int, visEnd: Int): SelectionSlice? {
        if (!isAvailable) return null
        val bytes = runCatching {
            ProseNativeBridge.sliceSelection(markdown.encodeToByteArray(), visStart, visEnd)
        }.getOrNull() ?: return null
        if (bytes.isEmpty()) return null
        return runCatching { json.decodeFromString(SelectionSlice.serializer(), bytes.decodeToString()) }.getOrNull()
    }

    fun openStream(flags: Int = ProseFlags.DEFAULT): ProseStreamSession? {
        if (!isAvailable) return null
        val handle = runCatching { ProseNativeBridge.streamNew(flags) }.getOrNull() ?: 0L
        return if (handle == 0L) null else ProseStreamSession(handle)
    }
}

/**
 * Incremental O(tail) streaming parse session backed by a native Rust `StreamDoc` handle.
 * Call [close] when the session is disposed; closing is idempotent.
 */
@OptIn(ExperimentalAtomicApi::class)
class ProseStreamSession internal constructor(private val handle: Long) {
    private val closed = AtomicBoolean(false)

    val isClosed: Boolean get() = closed.load()

    fun update(markdown: String, isStreaming: Boolean): ProseDocument? {
        if (closed.load() || !ProseEngine.isAvailable) return null
        val bytes = runCatching {
            ProseNativeBridge.streamUpdate(
                handle = handle,
                input = markdown.encodeToByteArray(),
                isStreaming = if (isStreaming) 1 else 0,
            )
        }.getOrNull() ?: return null
        if (bytes.isEmpty()) return null
        return runCatching { ProseWireReader.decodeProseDocument(bytes) }.getOrNull()
    }

    fun close() {
        if (closed.compareAndSet(expectedValue = false, newValue = true)) {
            runCatching { ProseNativeBridge.streamFree(handle) }
        }
    }
}
