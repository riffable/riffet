package riffet.ui.timeline

import riffet.ui.design.Spinner
import riffet.ui.preview.previewColorHex
import riffet.ui.preview.LocalListSettled
import riffet.ui.platform.RiffetImageAuth
import riffet.ui.platform.fetchServerPreview

import riffet.ui.design.LocalInterfaceStyle
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.unit.dp
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import org.jetbrains.compose.resources.getString
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.RiffetJson
import riffet.ui.preview.PlatformHtmlPreview
import riffet.ui.preview.PreviewDocument
import riffet.ui.preview.htmlPreviewDocument
import riffet.ui.preview.PreviewRenderer
import riffet.ui.platform.LocalImageScope
import riffet.ui.platform.CacheRegistry
import riffet.ui.platform.RegisteredCache
import riffet.contracts.TEXT_CACHE_BYTES_PHONE
import riffet.ui.settings.SettingsButton
import riffet.ui.theme.LocalRiffetColors
import riffet_mobile.shared.generated.resources.*

internal val contentPreviewLanguages = setOf("html", "htm", "svg")
internal val diagramLanguages = setOf("mermaid", "mmd")

/**
 * A renderer page (such as `/mermaid`) is the same for every block using it — the source
 * travels in the frame's hash — and is megabytes of script. Each block used to fetch, decode and
 * escape it again on the main thread whenever its row came back into view.
 * The last reader releases the shared fetch. Clearing starts a new cache generation immediately,
 * even when a fetch is in progress. Oversize results belong to the current readers only.
 */
internal object RendererShells {
    private const val limit = TEXT_CACHE_BYTES_PHONE / 2
    private class Pages(val generation: Any = Any(), val data: Map<String, PreviewRenderer> = emptyMap()) {
        val bytes = data.values.sumOf { it.bytes.size.toLong() }
    }
    private val pages = MutableStateFlow(Pages())
    private class Request(val result: Deferred<PreviewRenderer>, var readers: Int = 0)
    private val lock = Mutex()
    private val pending = mutableMapOf<Pair<Any, String>, Request>()

    init {
        CacheRegistry.register(RegisteredCache("renderer-pages", limit, { pages.value.bytes }) { pages.value = Pages() })
    }

    suspend fun get(scope: String?, path: String, load: suspend () -> String): PreviewRenderer {
        // Same identity as authenticated images. Reconnecting to the same address gets a fresh scope.
        if (scope == null) return withContext(Dispatchers.Default) { PreviewRenderer(load()) } // compose-pitfalls: allow unscoped previews bypass the shared cache
        val key = "$scope:$path"
        val (ticket, request) = lock.withLock {
            val snapshot = pages.value
            snapshot.data[key]?.let { return it }
            val generation = snapshot.generation
            val ticket = generation to key
            ticket to pending.getOrPut(ticket) {
                // The request is owned by all awaiting readers, independent of which arrived first.
                Request(CoroutineScope(Dispatchers.Default).async {
                    val encoded = PreviewRenderer(load())
                    if (encoded.bytes.size <= limit) lock.withLock {
                        // The last reader may have retired this request during the CPU-only encoding.
                        // Serialize publication with retirement so it cannot overwrite a later fetch.
                        ensureActive()
                        pages.update { current ->
                            if (current.generation !== generation) return@update current
                            val next = LinkedHashMap(current.data)
                            var bytes = current.bytes + encoded.bytes.size
                            while (bytes > limit) bytes -= next.remove(next.keys.first())!!.bytes.size
                            next[key] = encoded
                            Pages(generation, next)
                        }
                    }
                    encoded
                })
            }.also { it.readers++ }
        }
        try {
            return request.result.await()
        } finally {
            withContext(NonCancellable) { // compose-pitfalls: allow release the reader even when the preview leaves composition
                lock.withLock {
                    if (--request.readers == 0) {
                        pending.remove(ticket)
                        request.result.cancel()
                    }
                }
            }
        }
    }
}

/** The sandbox has no bridge, host origin or network access. Only the local parent can return a diagram image. */
@Composable
internal fun ServerContentPreview(path: String, source: String? = null, language: String? = null, modifier: Modifier = Modifier, parameters: List<Pair<String, String>> = emptyList()) {
    val scope = LocalImageScope.current
    val designMetrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    var html by remember(scope, path, source, language, colors, parameters) { mutableStateOf<PreviewDocument?>(null) }
    var failure by remember(scope, path, source, language, colors, parameters) { mutableStateOf<String?>(null) }
    var retry by remember { mutableStateOf(0) }
    val settled = LocalListSettled.current
    LaunchedEffect(scope, path, source, language, colors, parameters, retry) {
        html = null; failure = null
        snapshotFlow { settled.value }.first { it }
        val theme = listOf("scheme" to if (colors.bg.luminance() < 0.5f) "dark" else "light",
            "color" to previewColorHex(colors.fg), "background" to previewColorHex(colors.bg),
            "line" to previewColorHex(colors.line), "accent" to previewColorHex(colors.accent))
        try {
            html = if (source != null && language != null) {
                val api = RiffetImageAuth.activeApi()
                val shell = RendererShells.get(scope, path) {
                    val page = fetchServerPreview(path)
                    if (RiffetImageAuth.activeApi() !== api) throw CancellationException("renderer source changed")
                    page
                }
                if (RiffetImageAuth.activeApi() !== api) throw CancellationException("renderer source changed")
                withContext(Dispatchers.Default) { // compose-pitfalls: allow source encoding and HTML keep the same preview bounds
                    val fragment = (theme + listOf("source" to source, "language" to language)).joinToString("&") { (key, value) -> "${key.encodeURLParameter()}=${value.encodeURLParameter()}" }
                    val encoded = RiffetJson.instance.encodeToString("#" + fragment).replace("<", "\\u003c")
                    htmlPreviewDocument(
                        "<script>location.hash=$encoded;</script>", interactive = true, generated = true, renderer = shell,
                        diagramSource = source.takeIf { path == "/mermaid" && language in diagramLanguages },
                    )
                }
            } else {
                val page = fetchServerPreview(path, parameters + theme + ("render" to "preview"))
                withContext(Dispatchers.Default) { htmlPreviewDocument(page, interactive = true, generated = true) }  // compose-pitfalls: allow the preview box keeps its fixed 320dp while the page is built
            }
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (error: Throwable) { failure = error.message ?: getString(Res.string.timeline_preview_failed) }
    }
    val content = html
    val error = failure
    when {
        error != null -> Column(modifier.padding(designMetrics.rowPadding), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(error, color = colors.fg3)
            SettingsButton(stringResource(Res.string.timeline_retry), onClick = { retry++ })
        }
        content != null -> PlatformHtmlPreview(content, modifier, onError = { failure = it }, onOpenDiagram = rememberOpenDiagram())
        else -> Box(modifier.fillMaxSize(), contentAlignment = Alignment.Center) { Spinner() }
    }
}
