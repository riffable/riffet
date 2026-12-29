package riffet.ui.state

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.takeWhile
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import riffet.contracts.TimelineRow

/** One resident lane owns its readers and blobs. All mutations use the lane's existing lock. */
internal class RowExpansions(private val rows: LaneRows, private val expansionBudget: Long) {
    /** Seq numbers can start over after a reset. The owning lane scopes both maps to this opening. */
    data class Preview(val generation: String, val key: String, val seq: Long, val rev: Long, val blob: TimelineRow.Truncated)
    private class Expansion(val result: Deferred<Boolean>, var readers: Int = 0)
    private val expanding = mutableMapOf<Preview, Expansion>()
    private val expanded = LinkedHashMap<Preview, TimelineRow>()
    private val readers = HashMap<String, Int>()

    fun prune() {
        if (expanded.isNotEmpty()) expanded.keys.retainAll { current(it) }
    }

    fun full(row: TimelineRow): TimelineRow? = if (expanded.isEmpty()) null else preview(row)?.let { expanded[it] }

    private fun preview(row: TimelineRow): Preview? {
        val blob = row.truncated ?: return null
        val generation = rows.window.generation ?: return null
        return Preview(generation, row.key, row.seq, row.rev, blob)
    }

    private fun current(version: Preview): Boolean =
        rows.window.row(version.key)?.let { preview(it) } == version

    private fun reuse(preview: Preview): Boolean {
        val full = expanded.remove(preview) ?: return false
        expanded[preview] = full
        return true
    }

    private fun rememberExpansion(preview: Preview, full: TimelineRow) {
        expanded[preview] = full
        trimExpanded(preview)
    }

    /** Readers of a given preview share the fetch and publication. The last reader can cancel it. */
    suspend fun expand(
        key: String,
        scope: CoroutineScope,
        lock: Mutex,
        active: () -> Boolean,
        fetch: suspend (TimelineRow, Preview) -> TimelineRow?,
        publish: suspend () -> Unit,
    ): Boolean {
        val (version, read) = lock.withLock {
            if (!active()) return false
            val row = rows.window.row(key) ?: return false
            val version = preview(row) ?: return false
            if (reuse(version)) return true
            version to expanding.getOrPut(version) {
                Expansion(scope.async(start = CoroutineStart.LAZY) {
                    val full = fetch(row, version) ?: return@async false
                    lock.withLock {
                        currentCoroutineContext().ensureActive()
                        if (!active() || !current(version) || rows.generationStale) return@async false
                        // After acceptance the visible window must match the cache, even if the
                        // last reader leaves while the projection is being built.
                        withContext(NonCancellable) {
                            rememberExpansion(version, full)
                            publish()
                        }
                        true
                    }
                })
            }.also { it.readers++ }
        }
        try {
            return read.result.await()
        } finally {
            withContext(NonCancellable) {
                lock.withLock {
                    if (--read.readers == 0 && expanding[version] === read) {
                        expanding.remove(version)
                        read.result.cancel()
                    }
                }
            }
        }
    }

    /** A mounted detail follows the current revision until its cell or lane goes away. */
    suspend fun follow(
        key: String, lock: Mutex, updates: Flow<*>, active: () -> Boolean,
        expand: suspend () -> Unit, onEviction: suspend () -> Unit,
    ) {
        lock.withLock {
            if (!active()) return
            hold(key)
        }
        try {
            updates.takeWhile { active() }.map {
                lock.withLock { rows.window.row(key)?.let(::preview) }
            }.distinctUntilChanged().collectLatest { version ->
                if (version != null) expand()
            }
        } finally {
            withContext(NonCancellable) {
                lock.withLock {
                    if (release(key) && active()) onEviction()
                }
            }
        }
    }

    fun cancelExpansions() {
        expanding.values.forEach { it.result.cancel() }
        expanding.clear()
    }

    private fun hold(key: String) {
        readers[key] = (readers[key] ?: 0) + 1
        rows.window.row(key)?.let(::preview)?.let(::reuse)
    }

    private fun release(key: String): Boolean {
        val count = readers.getValue(key)
        if (count == 1) readers.remove(key) else readers[key] = count - 1
        return trimExpanded()
    }

    // fitRow reports the full UTF-8 JSON size. Rows still visible in an open detail may exceed
    // the retention budget while in use. A one-shot reader keeps the latest result until the next.
    private fun trimExpanded(latest: Preview? = null): Boolean {
        var total = expanded.keys.sumOf { it.blob.bytes }
        if (total <= expansionBudget) return false
        val before = expanded.size
        val keys = expanded.keys.iterator()
        while (total > expansionBudget && keys.hasNext()) {
            val version = keys.next()
            if (version == latest || version.key in readers) continue
            total -= version.blob.bytes
            keys.remove()
        }
        return expanded.size != before
    }
}
