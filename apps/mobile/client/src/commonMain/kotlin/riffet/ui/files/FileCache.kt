package riffet.ui.files

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import riffet.contracts.CLIENT_WORK_BUDGET_FILE_CACHE_BYTES
import riffet.contracts.CLIENT_WORK_BUDGET_FILE_CACHE_ENTRIES
import riffet.contracts.FileEntry
import riffet.contracts.FilePreview
import riffet.shared.RiffetApi
import riffet.shared.preview
import riffet.shared.saveFile
import kotlin.concurrent.Volatile

/** A single installed store owns this LRU. Directory locations, listings and bodies share both limits. */
class FileCache {
    private enum class Kind { DIRECTORY, LISTING, PREVIEW }
    private data class Key(val server: String?, val project: String, val kind: Kind, val path: String)
    private class Item(val value: Any, val bytes: Long)
    private val items = LinkedHashMap<Key, Item>()
    private val peers = mutableMapOf<String, Any>()

    @Volatile
    var sizeBytes = 0L
        private set

    fun clear() {
        items.clear()
        sizeBytes = 0
    }

    /** Invalidate outstanding reads even if a link with this id is immediately added again. */
    fun forget(serverId: String) {
        peers.remove(serverId)
        items.keys.filter { it.server == serverId }.forEach(::remove)
    }

    private fun remove(key: Key) {
        sizeBytes -= items.remove(key)?.bytes ?: 0L
    }

    private fun read(key: Key): Any? {
        val item = items.remove(key) ?: return null
        items[key] = item
        return item.value
    }

    // Estimate retained UTF-16 payload instead of allocating encoded copies of multi-megabyte files.
    private fun put(key: Key, value: Any, payload: Long) {
        remove(key)
        val bytes = payload + 2L * (key.server.orEmpty().length + key.project.length + key.path.length)
        if (bytes > CLIENT_WORK_BUDGET_FILE_CACHE_BYTES) return
        while (items.size >= CLIENT_WORK_BUDGET_FILE_CACHE_ENTRIES || sizeBytes + bytes > CLIENT_WORK_BUDGET_FILE_CACHE_BYTES) {
            remove(items.keys.first())
        }
        items[key] = Item(value, bytes)
        sizeBytes += bytes
    }

    class Listing internal constructor(val entries: List<FileEntry>, internal val bytes: Long)

    /** Keep requests bound to the owner captured when the panel opened. Never fall back to the entry. */
    inner class Project internal constructor(private val source: RiffetApi, val id: String) {
        private val server = source.targetServerId ?: source.serverOf(id)
        private val peer = server?.let { peers.getOrPut(it) { Any() } }
        val api = source.forServer(server)
        private val supportLock = Mutex()
        private var writable: Boolean? = null
        private var writes = 0L

        internal fun checkOwner() {
            if ((server != null && peers[server] !== peer) || (source.targetServerId ?: source.serverOf(id)) != server) {
                throw CancellationException("File target changed")
            }
        }

        fun directory() = read(Key(server, id, Kind.DIRECTORY, "")) as? String ?: ""
        internal fun visit(path: String) = put(Key(server, id, Kind.DIRECTORY, ""), path, 2L * path.length)
        internal fun listing(path: String) = read(Key(server, id, Kind.LISTING, path)) as? Listing
        internal fun cache(path: String, listing: Listing) = put(Key(server, id, Kind.LISTING, path), listing, listing.bytes)
        fun cachedPreview(path: String) = read(Key(server, id, Kind.PREVIEW, path)) as? FilePreview

        private suspend fun accept(path: String, value: FilePreview): FilePreview {
            currentCoroutineContext().ensureActive()
            checkOwner()
            val bytes = 2L * (value.path.length + value.content.length + value.hash.length +
                value.image?.mimeType.orEmpty().length + value.render?.kind.orEmpty().length)
            put(Key(server, id, Kind.PREVIEW, path), value, bytes)
            return value
        }

        suspend fun preview(path: String): FilePreview {
            checkOwner()
            val before = writes
            val value = api.preview(id, path)
            if (before != writes) throw CancellationException("File saved during preview")
            return accept(path, value)
        }

        suspend fun save(base: FilePreview, content: String): FilePreview {
            checkOwner()
            val version = api.saveFile(id, base.path, content, base.hash)
            writes++
            return accept(base.path, base.copy(content = content, hash = version.hash, size = version.size, truncated = false))
        }

        /** The entry's bootstrap cannot answer for a linked server. Retry failures on the next visit. */
        suspend fun supportsWrite(): Boolean = supportLock.withLock {
            checkOwner()
            writable?.let { return@withLock it }
            try {
                val answer = api.bootstrap().protocol?.features?.contains("file-write-v1") == true
                checkOwner()
                answer.also { writable = it }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                false
            }
        }
    }

    fun project(api: RiffetApi, projectId: String) = Project(api, projectId)
}
