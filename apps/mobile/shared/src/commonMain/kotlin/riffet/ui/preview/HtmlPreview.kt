package riffet.ui.preview

import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Color
import riffet.shared.RiffetApi
import kotlin.math.roundToInt

/** `#rrggbb` for a colour the page can put on `color`. */
internal fun previewColorHex(color: Color): String {
    fun channel(value: Float): String = (value * 255f).roundToInt().coerceIn(0, 255).toString(16).padStart(2, '0')
    return "#" + channel(color.red) + channel(color.green) + channel(color.blue)
}

internal expect val htmlPreviewSupported: Boolean

/** Loads [url], a tokenised site address; reports each main-frame page that finished loading and its HTTP status. */
@Composable
internal expect fun PlatformSitePreview(url: String?, modifier: Modifier, onPage: (url: String, status: Int) -> Unit, onError: (String) -> Unit)

private val audioExtensions = setOf("mp3", "m4a", "aac", "ogg", "oga", "opus", "wav", "flac")

internal fun isVideoPreview(path: String): Boolean = path.substringAfterLast('.').lowercase() !in audioExtensions

/** Generated pages and file players use view-local WebView responses. */
internal sealed class PreviewDocument(val interactive: Boolean) {
    class Inline(val html: String, interactive: Boolean) : PreviewDocument(interactive)
    class Media(val api: RiffetApi, val projectId: String, val path: String, val background: String) : PreviewDocument(false)
    class Generated(
        val prefix: ByteArray,
        val renderer: PreviewRenderer?,
        interactive: Boolean,
        val diagramSource: String?,
    ) : PreviewDocument(interactive)
}

@Composable
internal expect fun PlatformHtmlPreview(
    document: PreviewDocument,
    modifier: Modifier,
    onError: (String) -> Unit,
    onOpenDiagram: ((ImageBitmap, String) -> Unit)? = null,
)

private const val previewResources = "data: blob: https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://esm.sh https://fonts.bunny.net https://fonts.googleapis.com https://fonts.gstatic.com https://unpkg.com"

private val frameEnd = htmlAttribute("</body></html>") + "\"></iframe></body></html>"

/** The renderer and closing markup are identical for all blocks. Encode once, then share read-only. */
internal class PreviewRenderer(source: String) {
    val bytes = htmlAttribute(source, frameEnd).encodeToByteArray()
}

/** Escape both pieces of srcdoc independently. No untrusted content precedes the child policy. */
internal fun htmlPreviewDocument(
    source: String,
    interactive: Boolean,
    generated: Boolean = false,
    renderer: PreviewRenderer? = null,
    diagramSource: String? = null,
): PreviewDocument {
    require(renderer == null || generated)
    require(diagramSource == null || (renderer != null && interactive))
    val resources = if (generated) "data: blob:" else previewResources
    val scripts = if (!interactive) "'none'" else if (generated) "'unsafe-inline' 'wasm-unsafe-eval' blob:" else "'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' $resources"
    val policy = "default-src 'none'; script-src $scripts; style-src 'unsafe-inline' $resources; img-src $resources; font-src $resources; media-src $resources; worker-src ${if (interactive) "blob:" else "'none'"}; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
    val childHead = "<!doctype html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"${htmlAttribute("$policy; frame-src 'none'")}\"><meta name=\"referrer\" content=\"no-referrer\"><style>html,body{background:transparent}</style></head><body>"
    val head = "<!doctype html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"${htmlAttribute("$policy; frame-src 'self'")}\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"referrer\" content=\"no-referrer\"><style>html,body,iframe{margin:0;padding:0;border:0;width:100%;height:100%;background:transparent}iframe{display:block}</style></head><body>${if (diagramSource != null) diagramPictureScript else ""}<iframe sandbox=\"${if (interactive) "allow-scripts" else ""}\" referrerpolicy=\"no-referrer\" srcdoc=\""
    val html = buildString(source.length + 2048) {
        append(head)
        append(htmlAttribute(childHead))
        append(htmlAttribute(source))
        if (renderer == null) append(frameEnd)
    }
    return if (generated) PreviewDocument.Generated(html.encodeToByteArray(), renderer, interactive, diagramSource)
    else PreviewDocument.Inline(html, interactive)
}

/** One pass over [value]; most of a renderer bundle needs no escaping and is copied as is. */
private fun htmlAttribute(value: String, suffix: String = ""): String {
    val first = value.indexOfFirst { it == '&' || it == '"' || it == '<' || it == '>' }
    if (first < 0) return if (suffix.isEmpty()) value else value + suffix
    val out = StringBuilder(value.length + value.length / 8)
    out.appendRange(value, 0, first)
    for (index in first until value.length) when (val char = value[index]) {
        '&' -> out.append("&amp;")
        '"' -> out.append("&quot;")
        '<' -> out.append("&lt;")
        '>' -> out.append("&gt;")
        else -> out.append(char)
    }
    return out.append(suffix).toString()
}

/**
 * Whether the list holding the preview has stopped scrolling. A preview starts its WebView and
 * loads its page only once the list settles: a fling past a dozen diagrams otherwise creates a
 * dozen WebViews and hands each megabytes of script on the main thread. Outside a list it is
 * always settled. The State itself never changes, so a static local is enough.
 */
internal val LocalListSettled = staticCompositionLocalOf<State<Boolean>> { mutableStateOf(true) }
