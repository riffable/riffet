package riffet.ui.platform

import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.State
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import coil3.Extras
import coil3.intercept.Interceptor
import kotlinx.coroutines.flow.first
import kotlin.time.Clock
import androidx.compose.ui.layout.ContentScale
import coil3.ImageLoader
import coil3.PlatformContext
import coil3.SingletonImageLoader
import coil3.annotation.ExperimentalCoilApi
import coil3.compose.AsyncImagePainter
import coil3.compose.LocalPlatformContext
import coil3.compose.rememberAsyncImagePainter
import coil3.compose.setSingletonImageLoaderFactory
import coil3.compose.useExistingImageAsPlaceholder
import coil3.memory.MemoryCache
import coil3.network.ktor3.KtorNetworkFetcherFactory
import coil3.request.CachePolicy
import coil3.request.ImageRequest
import coil3.request.maxBitmapSize
import coil3.size.Precision
import coil3.size.Scale
import coil3.size.Size
import io.ktor.client.HttpClient
import io.ktor.client.plugins.HttpSend
import io.ktor.client.plugins.plugin
import io.ktor.client.request.get
import io.ktor.client.request.prepareGet
import io.ktor.http.contentLength
import riffet.shared.DownloadWriter
import riffet.shared.copyBody
import riffet.shared.DownloadProgressGate
import riffet.contracts.IMAGE_CACHE_PHONE_DISK_BYTES
import io.ktor.client.request.header
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpHeaders
import io.ktor.http.encodeURLParameter
import io.ktor.http.encodeURLPathPart
import io.ktor.http.isSuccess
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.decodeFromString
import org.jetbrains.compose.resources.getString
import riffet.contracts.Attachment
import riffet.contracts.IMAGE_CACHE_PHONE_DECODED_BYTES
import riffet.contracts.IMAGE_DISPLAY_EDGE_PX_PHONE
import riffet.contracts.RiffetJson
import riffet.shared.RiffetApi
import riffet.shared.activeServerBaseUrl
import riffet.shared.createDeviceTokenStore
import riffet.shared.createRiffetHttpClient
import riffet.shared.serverOrigin
import riffet.shared.tokenFor
import riffet.shared.transportUrl
import riffet.ui.state.lifecycleTrace
import riffet.ui.state.lifecycleTraceEnabled
import riffet_mobile.shared.generated.resources.*

/**
 * Where image requests get their base URL and bearer token.
 *
 * The default reads [DeviceTokenStore], the same source `RiffetApi` uses. A host that already holds
 * the live `RiffetConnection` may [install] the exact providers instead, which is the correct fix
 * on a platform whose token store is not process-wide.
 */
internal object RiffetImageAuth {
    @kotlin.concurrent.Volatile var imageFiles: Interceptor? = null
    @kotlin.concurrent.Volatile var memoryEpoch = Any()

    @kotlin.concurrent.Volatile private var apiProvider: (() -> RiffetApi?)? = null

    /** Replaces the platform-store default with the host's live source. */
    fun install(api: () -> RiffetApi?): () -> Unit {
        apiProvider = api
        return { if (apiProvider === api) apiProvider = null }
    }

    @kotlin.concurrent.Volatile private var storedBaseUrl: String? = null

    suspend fun baseUrl(): String? {
        val provider = apiProvider
        return if (provider != null) provider()?.baseUrl else createDeviceTokenStore().activeServerBaseUrl().also { storedBaseUrl = it }
    }

    /** What [baseUrl] would return, if that is known without suspending. */
    fun knownBaseUrl(): String? = apiProvider.let { if (it == null) storedBaseUrl else it()?.baseUrl }

    fun activeApi(): RiffetApi? = apiProvider?.invoke()

    /** Routes an `/api/...` path to the linked server that owns its object id, when applicable. */
    fun resolvePath(path: String): String = apiProvider?.let { it()?.resolvePath(path) } ?: path

    /** A host API controls both capabilities and authentication; standalone previews retain stored auth. */
    suspend fun headersFor(url: String): Map<String, String> {
        val provider = apiProvider
        if (provider != null) return provider()?.resourceHeaders(url).orEmpty()
        val origin = baseUrl()?.let(::serverOrigin) ?: return emptyMap()
        if (serverOrigin(url) != origin) return emptyMap()
        val token = createDeviceTokenStore().tokenFor(url)
        return if (token.isNullOrEmpty()) emptyMap() else mapOf(HttpHeaders.Authorization to "Bearer $token")
    }
}

/**
 * The subset of an attachment's upload metadata the transcript needs: the name, the MIME type and
 * the pixel size, all of which a CLI receipt can omit. Mirrors the web's `api.attachmentMetadata`.
 */
internal data class AttachmentMetadata(
    val name: String,
    val mimeType: String,
    val width: Long?,
    val height: Long?,
    val size: Long,
)

/**
 * `GET /api/attachments/{id}/metadata`, through [imageHttpClient] so it carries the bearer token.
 * Returns `null` on any failure — the caller keeps rendering whatever the receipt already provided,
 * exactly like the web's `.catch()` branch.
 */
internal suspend fun fetchAttachmentMetadata(id: String): AttachmentMetadata? {
    val base = RiffetImageAuth.baseUrl()?.takeIf { it.isNotBlank() } ?: return null
    val path = RiffetImageAuth.resolvePath("/api/attachments/${id.encodeURLPathPart()}/metadata")
    val response = runCatching {
        imageHttpClient.get("${base.trimEnd('/')}$path")
    }.getOrNull() ?: return null
    if (!response.status.isSuccess()) return null
    val attachment = runCatching {
        RiffetJson.instance.decodeFromString<Attachment>(response.bodyAsText())
    }.getOrNull() ?: return null
    return AttachmentMetadata(attachment.name, attachment.mimeType, attachment.width, attachment.height, attachment.size)
}

/** Fetch a server-owned preview through the same origin-checked bearer transport as images. */
internal suspend fun fetchServerPreview(path: String, parameters: List<Pair<String, String>> = emptyList()): String {
    require(path in setOf("/mermaid", "/content-preview") || path.startsWith("/api/attachments/") || (path.startsWith("/api/projects/") && path.endsWith("/file/raw")))
    val base = RiffetImageAuth.baseUrl()?.takeIf { it.isNotBlank() } ?: error(getString(Res.string.timeline_not_connected))
    val resolved = RiffetImageAuth.resolvePath(path)
    val query = parameters.joinToString("&") { (key, value) -> "${key.encodeURLParameter()}=${value.encodeURLParameter()}" }
    val response = imageHttpClient.get("${base.trimEnd('/')}$resolved${if (query.isEmpty()) "" else "?$query"}")
    check(response.status.isSuccess()) { getString(Res.string.timeline_preview_status_failed, response.status.value) }
    check(response.headers[HttpHeaders.ContentType]?.substringBefore(';')?.trim() == "text/html") { getString(Res.string.timeline_preview_not_html) }
    // Renderer pages are megabytes; decoding them on the caller's (main) dispatcher cost whole frames.
    return withContext(Dispatchers.Default) { response.bodyAsText() }  // compose-pitfalls: allow decoding a megabyte page; callers hold a fixed-size box
}

/**
 * The one HTTP client every image uses. It is the app's ordinary Ktor client — same engine, same
 * timeouts, same `Accept-Encoding: identity` escape hatch — with the bearer header added at send
 * time. Process-lifetime on purpose: Coil caches decoded images against the loader, and rebuilding
 * the client would drop that cache on every recomposition.
 */
private val imageHttpClient: HttpClient by lazy {
    createRiffetHttpClient().apply {
        plugin(HttpSend).intercept { request ->
            // Re-evaluate every send, including redirects: credentials and capabilities must
            // not follow a server resource to an external image host.
            request.headers.remove(HttpHeaders.Authorization)
            request.headers.remove("X-Riffet-Features")
            request.headers.remove("X-Riffet-Plugin-Capabilities")
            val url = request.url.buildString()
            RiffetImageAuth.headersFor(url).forEach { (name, value) -> request.header(name, value) }
            execute(request)
        }
    }
}

private val allowFetch = Extras.Key<State<Boolean>?>(null)

/** Let an existing bitmap paint immediately. A cold request waits with its painter, so leaving
 * composition also cancels the wait. The coordinator never replaces a running request. */
private fun interceptImages(cache: MemoryCache) = Interceptor { chain ->
    val request = chain.request
    val allowed = request.extras[allowFetch]
    if (allowed != null && !allowed.value) {
        val key = request.memoryCacheKey?.let { MemoryCache.Key(it, request.memoryCacheKeyExtras) }
        val value = key?.let { cache[it] }
        val expiry = value?.extras?.get("until") as? Long
        if (value == null || expiry != null && expiry <= Clock.System.now().toEpochMilliseconds()) {
            snapshotFlow { allowed.value }.first { it }
        }
    }
    RiffetImageAuth.imageFiles?.intercept(chain) ?: chain.proceed()
}

/**
 * Coil's process-wide loader, wired to [imageHttpClient], not one loader per image slot.
 *
 * `remember(context)` alone would still create a loader for every slot — a gallery of five photos
 * would get five independent memory caches.
 * The singleton is the right owner: on Android `SingletonImageLoader.get` builds it from
 * `context.applicationContext` (verified in `coil3/SingletonImageLoader_androidKt`), so caching it
 * process-wide cannot pin an Activity. The factory is idempotent, so recomposition is harmless.
 */
@OptIn(ExperimentalCoilApi::class)
@Composable
internal fun rememberRiffetImageLoader(): ImageLoader {
    setSingletonImageLoaderFactory { context ->
        val memory = MemoryCache.Builder().maxSizeBytes(IMAGE_CACHE_PHONE_DECODED_BYTES).weakReferencesEnabled(false).build()
        ImageLoader.Builder(context)
            .components {
                add(interceptImages(memory))
                add(KtorNetworkFetcherFactory(httpClient = { imageHttpClient }))
            }
            // Only the pairing-scoped interceptor may retain files. General network requests
            // (including external URLs, mutable paths and failures) have no disk cache.
            .diskCache(null)
            // Decoded bitmaps, capped at the phone budget instead of Coil's share of the heap.
            .memoryCache(memory)
            .build()
            .also { loader ->
                val cache = loader.memoryCache ?: return@also
                CacheRegistry.register(RegisteredCache("images", IMAGE_CACHE_PHONE_DECODED_BYTES, { cache.size }) {
                    RiffetImageAuth.memoryEpoch = Any()
                    cache.clear()
                })
            }
    }
    return SingletonImageLoader.get(LocalPlatformContext.current)
}

/** Unique per installed store, including A → B → A. No token is ever part of a cache key. */
internal val LocalImageScope = compositionLocalOf<String?> { null }

@OptIn(ExperimentalCoilApi::class)
internal fun riffetImageRequest(
    context: PlatformContext,
    url: String,
    scope: String?,
    width: Int,
    height: Int,
    crop: Boolean = false,
    viewer: Boolean = false,
    preview: Boolean = false,
): ImageRequest.Builder = ImageRequest.Builder(context).data(url).apply {
    val edge = IMAGE_DISPLAY_EDGE_PX_PHONE
    if (viewer) {
        // Separate the zoomable image from inline pixels even when Coil accepts inexact sizes.
        size(width, height)
        memoryCacheKeyExtra("riffet.viewer", "true")
    } else {
        size(width.coerceIn(1, edge), height.coerceIn(1, edge))
        maxBitmapSize(Size(edge, edge))
        precision(Precision.INEXACT)
    }
    scale(if (crop) Scale.FILL else Scale.FIT)
    // Coil keeps the full routed URL (peer and version included) as the resource key.
    memoryCacheKeyExtra("riffet.scope", scope)
    if (scope == null || !immutableResource(url)) {
        memoryCachePolicy(CachePolicy.DISABLED)
    } else {
        if (preview) useExistingImageAsPlaceholder(true)
        memoryCacheKey(url)
        memoryCacheKeyExtra("riffet.size", "$width:$height:$crop")
    }
}

/** Skip mutable project paths and avoid scanning inline data URLs for a route. */
private fun immutableResource(url: String): Boolean {
    if (url.startsWith("data:", ignoreCase = true)) return false
    val base = RiffetImageAuth.knownBaseUrl()?.trimEnd('/') ?: return false
    val prefix = "$base/api/"
    if (!url.startsWith(prefix)) return false
    val route = url.substring(prefix.length).substringBefore('?')
    if (route.startsWith("servers/")) return false
    return route.startsWith("owner/avatar/") || (route.endsWith("/avatar") && "?v=" in url) ||
        cacheableImageRoute(base, url)
}

@Composable
internal fun rememberRiffetPainter(
    url: String?,
    width: Int,
    height: Int,
    crop: Boolean = false,
    viewer: Boolean = false,
    allowLoad: Boolean = true,
    preview: Boolean = false,
): AsyncImagePainter {
    val allowed = rememberUpdatedState(allowLoad)
    val context = LocalPlatformContext.current
    val scope = LocalImageScope.current
    val request = remember(url, context, scope, width, height, crop, viewer, preview) {
        url?.let {
            riffetImageRequest(context, it, scope, width, height, crop, viewer, preview)
                .apply { extras[allowFetch] = allowed }.build()
        }
    }
    // Retain the painter across size changes only. The cache key includes the full routed URL
    // for immutable images, and is null for requests that never reuse a previous preview.
    val loader = rememberRiffetImageLoader()
    return androidx.compose.runtime.key(if (preview) scope else null, if (preview) request?.memoryCacheKey else null) {
        rememberAsyncImagePainter(
            model = request,
            imageLoader = loader,
            contentScale = if (crop) ContentScale.Crop else ContentScale.Fit,
        )
    }
}

/** Stream the original using the same auth and redirect checks as Coil. Never buffer a large reply. */
internal suspend fun fetchOriginalImage(
    url: String,
    output: DownloadWriter,
    progress: (Long, Long?) -> Unit,
    cacheLifetime: (Long) -> Unit = {},
): String? {
    require(url.startsWith("https://", true) || url.startsWith("http://", true))
    // A pinned connection upgrades the protocol and may follow a verified server route.
    // Only that exact transport destination can populate the paired origin's cache.
    val destination = io.ktor.http.Url(transportUrl(url))
    return imageHttpClient.prepareGet(url).execute { response ->
        check(response.status.value == 200)
        val length = response.contentLength()
        check(length == null || length in 1..IMAGE_CACHE_PHONE_DISK_BYTES)
        val gate = DownloadProgressGate()
        var written = 0L
        response.copyBody(DownloadWriter { bytes, offset, count ->
            written += count
            check(written <= IMAGE_CACHE_PHONE_DISK_BYTES)
            output.write(bytes, offset, count)
        }) { received, total ->
            if (received == 0L || gate.accepts(received, total)) progress(received, total)
        }
        check(written > 0 && (length == null || written == length))
        if (lifecycleTraceEnabled()) lifecycleTrace("image response routed=${response.call.request.url == destination} sized=${length != null}")
        if (response.call.request.url == destination && length != null && response.headers[HttpHeaders.ContentRange] == null) {
            val age = response.headers[HttpHeaders.Age]?.toLongOrNull()?.coerceAtLeast(0L) ?: 0L
            imageMaxAgeSeconds(response.headers.getAll(HttpHeaders.CacheControl).orEmpty())?.let {
                if (it > age) cacheLifetime(it - age)
            }
        }
        response.headers[HttpHeaders.ContentType]?.substringBefore(';')?.trim()?.lowercase()
    }
}

/** Reuse requires an explicit freshness interval. Never persist an uncacheable response. */
internal fun imageMaxAgeSeconds(headers: List<String>): Long? {
    var age: Long? = null
    for (part in headers.flatMap { it.split(',') }) {
        val directive = part.trim().lowercase()
        when (directive.substringBefore('=').trim()) {
            "no-cache", "no-store" -> return null
            "max-age" -> {
                if (age != null) return null
                age = directive.substringAfter('=').trim().toLongOrNull()?.takeIf { it > 0 } ?: return null
            }
        }
    }
    return age
}

private val capturedMedia = Regex("""sessions/[a-zA-Z0-9_-]+/media""")
private val capturedHash = Regex("""blob:[a-f0-9]{64}""")
private val immutableAttachment = Regex("""attachments/[a-fA-F0-9-]{36}""")

/** Only the entry server's versioned files. Unknown parameters can change the meaning of a URL. */
internal fun cacheableImageRoute(base: String, url: String): Boolean {
    val prefix = base.trimEnd('/') + "/api/"
    if (!url.startsWith(prefix) || '#' in url) return false
    val route = url.substring(prefix.length).substringBefore('?')
    val attachment = immutableAttachment.matches(route)
    if (!attachment && !capturedMedia.matches(route)) return false
    val params = try { io.ktor.http.Url(url).parameters } catch (_: IllegalArgumentException) { return false }
    if (params.names().any { it != "maxEdge" && (attachment || it != "snapshot") }) return false
    if ("maxEdge" in params && params.getAll("maxEdge")?.singleOrNull()?.toIntOrNull()?.let { it > 0 } != true) return false
    return attachment || params.getAll("snapshot")?.singleOrNull()?.matches(capturedHash) == true
}
