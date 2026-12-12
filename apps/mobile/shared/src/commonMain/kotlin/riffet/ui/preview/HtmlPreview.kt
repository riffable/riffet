package riffet.ui.preview

import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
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

/** Shows [document], built by [htmlPreviewDocument] or [htmlPreviewFrame] off the main thread. */
@Composable
internal expect fun PlatformHtmlPreview(document: String, interactive: Boolean, modifier: Modifier, onError: (String) -> Unit, generated: Boolean = false)

private const val previewResources = "data: blob: https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://esm.sh https://fonts.bunny.net https://fonts.googleapis.com https://fonts.gstatic.com https://unpkg.com"

/** Same opaque-frame contract as the Web and native iPhone preview, without an application origin. */
internal fun htmlPreviewDocument(source: String, interactive: Boolean, generated: Boolean = false): String =
    htmlPreviewFrame(htmlAttribute(source), interactive, generated)

/**
 * [htmlPreviewDocument] for a body already passed through [htmlAttribute]. Escaping is per
 * character, so a large body many previews share (a diagram renderer) is escaped once and reused.
 * Megabytes of string work: call it off the main thread.
 */
internal fun htmlPreviewFrame(escapedBody: String, interactive: Boolean, generated: Boolean = false): String {
    val resources = if (generated) "data: blob:" else previewResources
    val scripts = if (!interactive) "'none'" else if (generated) "'unsafe-inline' 'wasm-unsafe-eval' blob:" else "'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' $resources"
    val policy = "default-src 'none'; script-src $scripts; style-src 'unsafe-inline' $resources; img-src $resources; font-src $resources; media-src $resources; worker-src ${if (interactive) "blob:" else "'none'"}; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
    val childHead = "<!doctype html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"${htmlAttribute("$policy; frame-src 'none'")}\"><meta name=\"referrer\" content=\"no-referrer\"></head><body>"
    val head = "<!doctype html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"${htmlAttribute("$policy; frame-src 'self'")}\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"referrer\" content=\"no-referrer\"><style>html,body,iframe{margin:0;padding:0;border:0;width:100%;height:100%;background:transparent}iframe{display:block}</style></head><body><iframe sandbox=\"${if (interactive) "allow-scripts" else ""}\" referrerpolicy=\"no-referrer\" srcdoc=\""
    return buildString(escapedBody.length + 2048) {
        append(head)
        append(htmlAttribute(childHead))
        append(escapedBody)
        append(htmlAttribute("</body></html>"))
        append("\"></iframe></body></html>")
    }
}

/** One pass over [value]; most of a renderer bundle needs no escaping and is copied as is. */
internal fun htmlAttribute(value: String): String {
    val first = value.indexOfFirst { it == '&' || it == '"' || it == '<' || it == '>' }
    if (first < 0) return value
    val out = StringBuilder(value.length + value.length / 8)
    out.appendRange(value, 0, first)
    for (index in first until value.length) when (val char = value[index]) {
        '&' -> out.append("&amp;")
        '"' -> out.append("&quot;")
        '<' -> out.append("&lt;")
        '>' -> out.append("&gt;")
        else -> out.append(char)
    }
    return out.toString()
}

/**
 * Whether the list holding the preview has stopped scrolling. A preview starts its WebView and
 * loads its page only once the list settles: a fling past a dozen diagrams otherwise creates a
 * dozen WebViews and hands each megabytes of script on the main thread. Outside a list it is
 * always settled. The State itself never changes, so a static local is enough.
 */
internal val LocalListSettled = staticCompositionLocalOf<State<Boolean>> { mutableStateOf(true) }
