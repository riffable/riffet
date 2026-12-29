package riffet.ui.platform

import coil3.SingletonImageLoader
import coil3.decode.DataSource
import coil3.disk.DiskCache
import coil3.intercept.Interceptor
import coil3.memory.MemoryCache
import coil3.request.CachePolicy
import coil3.request.ImageResult
import coil3.request.SuccessResult
import java.io.File
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okio.Path.Companion.toOkioPath
import okio.HashingSource
import okio.blackholeSink
import okio.buffer
import okio.source
import riffet.contracts.IMAGE_CACHE_PHONE_DISK_BYTES
import riffet.shared.DownloadWriter
import riffet.shared.RiffetAndroid
import riffet.shared.pairedDeviceId
import riffet.shared.RiffetApi
import riffet.ui.state.lifecycleTrace
import riffet.ui.state.lifecycleTraceEnabled

/** Originals and previews share the private file budget, but never a key. DiskCache hashes
 * the pairing id and full URL before writing. No credential or response header is persisted. */
internal object AndroidImageFiles {
    private val disk by lazy {
        DiskCache.Builder()
            .directory(File(RiffetAndroid.requireContext().cacheDir, "transcript-images").toOkioPath())
            .maxSizeBytes(IMAGE_CACHE_PHONE_DISK_BYTES)
            .build()
    }

    private val cleanup = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val writes = Mutex()
    private var clearing: Job? = null
    @Volatile private var current: Files? = null

    fun install(scope: String, api: RiffetApi, parent: CoroutineScope) {
        current = Files(scope, api, parent, clearing)
        RiffetImageAuth.imageFiles = Interceptor { chain -> intercept(chain) }
    }

    fun invalidate(scope: String, removed: List<String>) {
        val files = current?.takeIf { it.imageScope == scope } ?: return
        if (removed.isEmpty()) return
        val clear = clearFiles()
        files.invalidate(removed.toSet(), clear)
        clear.start()
    }

    fun release(scope: String) {
        val previous = current?.takeIf { it.imageScope == scope } ?: return
        current = null
        previous.cancel()
        clearFiles().start()
    }

    // File keys are hashed, and attachments have no session in their URL. Flush the shared
    // cache, fencing new reads behind this job without cancelling unrelated transfers.
    private fun clearFiles(): Job {
        val before = clearing
        return cleanup.launch(start = CoroutineStart.LAZY) {
            before?.join()
            writes.withLock {
                try { disk.clear() } catch (_: IOException) { /* A full or removed cache is a miss. */ }
            }
        }.also { clearing = it }
    }

    private suspend fun intercept(chain: Interceptor.Chain): ImageResult {
        val request = chain.request
        val url = request.memoryCacheKey ?: return chain.proceed()
        val scope = request.memoryCacheKeyExtras["riffet.scope"] ?: return chain.proceed()
        val files = current?.takeIf { it.imageScope == scope } ?: throw CancellationException()
        if (!cacheableImageRoute(files.api.baseUrl, url)) return chain.proceed()
        val cache = SingletonImageLoader.get(request.context).memoryCache
        files.memory = cache
        val epoch = RiffetImageAuth.memoryEpoch
        val key = MemoryCache.Key(url, request.memoryCacheKeyExtras)
        val cached = cache?.get(key)
        if (cached != null && (cached.extras["until"] as? Long ?: 0L) > System.currentTimeMillis()) {
            return SuccessResult(cached.image, request, DataSource.MEMORY_CACHE, key)
        }
        return files.read(url, { _, _ -> }) { entry ->
            // The default network fetcher writes before decode. Here both caches admit only
            // decoded successes, and a mutable or no-store response cannot reach either cache.
            val local = request.newBuilder().data(entry.file).memoryCachePolicy(CachePolicy.DISABLED).build()
            val result = chain.withRequest(local).proceed()
            if (result is SuccessResult) {
                entry.commit()
                if (current !== files) throw CancellationException()
                synchronized(files) {
                    if (entry.valid && entry.until > System.currentTimeMillis() && result.image.shareable && cache != null &&
                        epoch === RiffetImageAuth.memoryEpoch) {
                        cache[key] = MemoryCache.Value(result.image, mapOf("until" to entry.until))
                    }
                }
            } else entry.discard()
            result
        }
    }

    internal suspend fun withOriginal(
        url: String, scope: String?, progress: (Long, Long?) -> Unit,
        use: suspend (File, String?, suspend () -> Unit) -> Unit,
    ): Boolean {
        if (scope == null) return false
        val files = current?.takeIf { it.imageScope == scope } ?: throw CancellationException()
        if (!cacheableImageRoute(files.api.baseUrl, url)) return false
        files.read(url, progress) { entry ->
            try {
                use(entry.file, entry.mime, entry::commit)
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (error: Exception) {
                entry.discard()
                throw error
            }
        }
        return true
    }

    /** A visit holds one reference while decoding or viewing a file, including while it waits
     * for the download. Cancellation of a waiter cannot close another reader's snapshot. */
    private class Files(val imageScope: String, val api: RiffetApi, parent: CoroutineScope, @Volatile var ready: Job?) {
        private val pending = mutableMapOf<String, Transfer>()
        private val job = SupervisorJob(parent.coroutineContext[Job])
        private val scope = CoroutineScope(job + Dispatchers.IO)
        private val pairing = Mutex()
        private var deviceId: String? = null
        @Volatile var memory: MemoryCache? = null

        fun invalidate(removed: Set<String>, clear: Job) {
            val prefix = api.baseUrl.trimEnd('/') + "/api/sessions/"
            val stale = synchronized(pending) {
                synchronized(this) {
                    ready = clear
                    memory?.clear()
                }
                val urls = pending.keys.filter { it.startsWith(prefix) && it.substring(prefix.length).substringBefore('/') in removed }
                urls.mapNotNull { pending.remove(it) }
            }
            stale.forEach { it.result.cancel() }
        }

        fun cancel() {
            job.cancel()
            synchronized(this) { memory?.clear() }
        }

        private inner class Transfer(url: String) {
            private val generation = ready
            val listeners = mutableSetOf<(Long, Long?) -> Unit>()
            var close: (() -> Unit)? = null
            val result = scope.async(start = CoroutineStart.LAZY) {
                generation?.join()
                // A temporary token-store failure belongs to this read, not the installation.
                val device = pairing.withLock { deviceId ?: api.pairedDeviceId()?.also { deviceId = it } }
                val key = "$device\n$url"
                val cached = if (device != null) readDisk(key, generation) else null
                if (lifecycleTraceEnabled()) lifecycleTrace("image disk paired=${device != null} hit=${cached != null}")
                if (cached != null) {
                    close = cached::close
                    return@async cached
                }
                val file = File.createTempFile("image-", null, viewerDirectory)
                close = { file.delete() }
                var until = 0L
                val mime = file.outputStream().buffered().use { output ->
                    fetchOriginalImage(url, DownloadWriter { bytes, offset, size -> output.write(bytes, offset, size) },
                        progress = { count, total ->
                            synchronized(pending) { listeners.toList() }.forEach { it(count, total) }
                        },
                        cacheLifetime = { seconds ->
                            val now = System.currentTimeMillis()
                            if (seconds <= (Long.MAX_VALUE - now) / 1000) until = now + seconds * 1000
                        })
                }
                if (device == null) until = 0L
                val query = io.ktor.http.Url(url).parameters
                if ("maxEdge" !in query) {
                    query["snapshot"]?.removePrefix("blob:")?.let { check(file.digest() == it) }
                }
                Entry(this@Files, generation, key, file, mime, until)
            }
        }

        suspend fun <T> read(url: String, progress: (Long, Long?) -> Unit, use: suspend (Entry) -> T): T = withContext(Dispatchers.IO) {
            val listener = { count: Long, total: Long? -> progress(count, total) }
            val transfer = synchronized(pending) {
                pending.getOrPut(url) { Transfer(url) }.also { it.listeners.add(listener) }
            }
            try {
                val entry = transfer.result.await()
                if (current !== this@Files || synchronized(pending) { pending[url] !== transfer }) throw CancellationException()
                use(entry)
            } finally {
                val done = synchronized(pending) {
                    transfer.listeners.remove(listener)
                    transfer.listeners.isEmpty().also { if (it && pending[url] === transfer) pending.remove(url) }
                }
                if (done) {
                    transfer.result.cancel()
                    transfer.result.invokeOnCompletion { transfer.close?.invoke() }
                }
            }
        }

        private fun readDisk(key: String, generation: Job?): Entry? {
            val snapshot = try { disk.openSnapshot(key) } catch (_: IOException) { null } ?: return null
            try {
                val metadata = snapshot.metadata.toFile().readText()
                val until = metadata.substringBefore(' ').toLongOrNull() ?: 0L
                val data = snapshot.data.toFile()
                if (until > System.currentTimeMillis() && data.length() in 1..IMAGE_CACHE_PHONE_DISK_BYTES / 20 &&
                    data.digest() == metadata.substringAfter(' ')) {
                    return Entry(this, generation, key, data, null, until, snapshot)
                }
            } catch (_: IOException) { /* Evict an unreadable entry. */ }
            snapshot.close()
            try { disk.remove(key) } catch (_: IOException) { }
            return null
        }
    }

    private fun File.digest(): String = HashingSource.sha256(source()).use { input ->
        input.buffer().readAll(blackholeSink())
        input.hash.hex()
    }

    private class Entry(
        val files: Files, val generation: Job?, val key: String, val file: File, val mime: String?, val until: Long,
        val snapshot: DiskCache.Snapshot? = null,
    ) {
        private val committed = java.util.concurrent.atomic.AtomicBoolean(snapshot != null)
        val valid: Boolean get() = current === files && files.ready === generation
        fun close() { snapshot?.close() }
        fun discard() { if (committed.get() && valid) try { disk.remove(key) } catch (_: IOException) { } }

        suspend fun commit() {
            currentCoroutineContext().ensureActive()
            if (until <= System.currentTimeMillis() || file.length() > IMAGE_CACHE_PHONE_DISK_BYTES / 20 ||
                !valid || !committed.compareAndSet(false, true)) return
            writes.withLock {
                if (valid) store()
            }
        }

        private suspend fun store() {
            try {
                val editor = disk.openEditor(key) ?: return
                var finished = false
                try {
                    val target = editor.data.toFile()
                    file.inputStream().use { input -> target.outputStream().use { input.copyTo(it) } }
                    editor.metadata.toFile().writeText("$until ${target.digest()}")
                    currentCoroutineContext().ensureActive()
                    if (!valid) return
                    editor.commit()
                    finished = true
                    if (lifecycleTraceEnabled()) lifecycleTrace("image disk stored")
                } finally {
                    if (!finished) editor.abort()
                }
            } catch (_: IOException) { /* A valid temporary file still serves this reader. */ }
        }
    }
}
