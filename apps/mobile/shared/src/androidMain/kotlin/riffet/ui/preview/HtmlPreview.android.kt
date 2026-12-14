package riffet.ui.preview

import android.annotation.SuppressLint
import android.graphics.Color
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.net.Uri
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.platform.LocalContext
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewOutcomeReceiver
import androidx.webkit.WebViewStartUpConfig
import androidx.webkit.WebViewStartUpResult
import androidx.webkit.WebViewStartupException
import io.ktor.http.HttpHeaders
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import org.jetbrains.compose.resources.getString
import org.jetbrains.compose.resources.stringResource
import riffet.ui.theme.rememberVisualWorkVisibility
import riffet.ui.theme.visualWorkActive
import riffet.ui.theme.visualWorkVisibility
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.timeline_preview_failed
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.viewinterop.AndroidView
import riffet.ui.design.RiffetMaterialPlatformView
import java.io.ByteArrayInputStream
import java.io.SequenceInputStream
import riffet.ui.composer.newClientId

internal actual val htmlPreviewSupported: Boolean = true

@Composable
private fun PreviewFailed(onError: (String) -> Unit) {
    LaunchedEffect(Unit) { onError(getString(Res.string.timeline_preview_failed)) }
}

/**
 * A lazy row can leave the viewport while HTML or the process WebView provider loads.
 * Require a visible, idle window before each step. A mounted view survives subsequent drags.
 */
@Composable
internal fun SettledPreview(placeholder: Modifier, unavailable: @Composable () -> Unit, content: @Composable () -> Unit) {
    var mounted by remember { mutableStateOf(false) }
    if (mounted) {
        RiffetMaterialPlatformView(placeholder, content)
        return
    }
    var initialized by remember { mutableStateOf<Boolean?>(null) }
    if (initialized == false) {
        unavailable()
        return
    }
    val visibility = rememberVisualWorkVisibility()
    val settled = LocalListSettled.current
    val active = visualWorkActive(visibility.visible)
    val ready = active && settled.value
    val app = LocalContext.current.applicationContext
    LaunchedEffect(ready, initialized) {
        if (!ready) return@LaunchedEffect
        withFrameNanos { } // compose-pitfalls: allow one-frame yield before WebView warmup
        if (!settled.value || !visibility.visible) return@LaunchedEffect
        if (initialized == true) {
            mounted = true
            return@LaunchedEffect
        }
        // Only process context and this slot's result reach the framework callback.
        val config = WebViewStartUpConfig.Builder(Dispatchers.Default.asExecutor()).build()
        WebViewCompat.startUpWebView(app, config, object : WebViewOutcomeReceiver<WebViewStartUpResult, WebViewStartupException> {
            override fun onResult(result: WebViewStartUpResult) { initialized = true }
            override fun onError(error: WebViewStartupException) { initialized = false }
        })
    }
    Box(placeholder.visualWorkVisibility(visibility))
}

private val previewHosts = setOf("cdnjs.cloudflare.com", "cdn.jsdelivr.net", "esm.sh", "fonts.bunny.net", "fonts.googleapis.com", "fonts.gstatic.com", "unpkg.com")

/**
 * Pass a short, view-local URL to Chromium. Each request gets its own stream over the
 * immutable document bytes. Only this exact main-frame navigation can read it. The untrusted body
 * remains inside the existing sandboxed srcdoc, with its own opaque origin and CSP.
 */
private class GeneratedPreview(private val document: PreviewDocument.Generated) {
    val url = "https://${WebViewAssetLoader.DEFAULT_DOMAIN}/preview/${newClientId()}.html"

    var committed by mutableStateOf(false)

    // UI thread only. A new drag may begin while Chromium loads the page. Observe scrolling
    // only until the first draw, then leave the diagram painted for subsequent gestures.
    private var drawn = false

    fun canDraw(settled: State<Boolean>): Boolean {
        if (!drawn && committed && settled.value) drawn = true
        return drawn
    }

    fun response(): WebResourceResponse = WebResourceResponse(
        "text/html", "utf-8", 200, "OK",
        mapOf("Cache-Control" to "no-store", "Referrer-Policy" to "no-referrer"),
        document.renderer?.let { SequenceInputStream(document.prefix.inputStream(), it.bytes.inputStream()) }
            ?: document.prefix.inputStream(),
    )
}

@Composable
internal actual fun PlatformHtmlPreview(
    document: PreviewDocument,
    modifier: Modifier,
    onError: (String) -> Unit,
    onOpenDiagram: ((ImageBitmap, String) -> Unit)?,
) {
    if (document is PreviewDocument.Generated && document.diagramSource != null && onOpenDiagram != null) {
        DiagramPreview(document, modifier, onError, onOpenDiagram)
    } else {
        HtmlView(document, modifier, onError)
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
internal fun HtmlView(document: PreviewDocument, modifier: Modifier, onError: (String) -> Unit, picture: DiagramPicture? = null) {
    val reportError by rememberUpdatedState(onError)
    val failureMessage by rememberUpdatedState(stringResource(Res.string.timeline_preview_failed))
    val page = remember(document) { (document as? PreviewDocument.Generated)?.let(::GeneratedPreview) }
    val currentPage by rememberUpdatedState(page)
    val media = remember(document) {
        (document as? PreviewDocument.Media)?.let {
            AndroidPreviewMedia(it, "https://${WebViewAssetLoader.DEFAULT_DOMAIN}/preview/${newClientId()}/media")
        }
    }
    val currentMedia by rememberUpdatedState(media)
    DisposableEffect(media) { onDispose { media?.close() } }
    val currentPicture by rememberUpdatedState(picture)
    val settled = LocalListSettled.current
    SettledPreview(modifier, unavailable = { PreviewFailed(reportError) }) {
        LaunchedEffect(picture) { picture?.render() }
        AndroidView(
            modifier = if (page == null) modifier else modifier.drawWithContent {
                if (picture?.waiting != true && picture?.bitmap == null && page.canDraw(settled)) drawContent()
            },
            factory = { context ->
                WebView(context).apply {
                    // A wrap-content WebView gives the full-height srcdoc frame a zero CSS viewport.
                    layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                    setBackgroundColor(Color.TRANSPARENT)
                    settings.allowFileAccess = false
                    settings.allowContentAccess = false
                    settings.domStorageEnabled = false
                    settings.javaScriptCanOpenWindowsAutomatically = false
                    settings.setSupportMultipleWindows(false)
                    settings.cacheMode = WebSettings.LOAD_NO_CACHE
                    CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
                    webViewClient = object : WebViewClient() {
                        override fun onPageFinished(view: WebView, url: String) {
                            if (currentPage?.url == url) currentPicture?.receive(view)
                        }

                        override fun onPageCommitVisible(view: WebView, url: String) {
                            currentPage?.takeIf { it.url == url }?.committed = true
                        }

                        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                            request.url.scheme != "about" || request.url.schemeSpecificPart.substringBefore('#') !in setOf("blank", "srcdoc")

                        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                            val url = request.url
                            if (url.scheme in setOf("about", "data", "blob")) return null
                            val local = currentPage
                            if (local != null && request.isForMainFrame && request.method == "GET" && url.toString() == local.url) {
                                return local.response()
                            }
                            val player = currentMedia
                            if (player != null && request.method == "GET") {
                                if (request.isForMainFrame && url.toString() == player.pageUrl) return player.page()
                                if (!request.isForMainFrame && url.toString() == player.url) {
                                    val range = request.requestHeaders.entries.firstOrNull { it.key.equals(HttpHeaders.Range, ignoreCase = true) }?.value
                                    player.response(range)?.let { return it }
                                    view.post { if (currentMedia === player) reportError(failureMessage) }
                                }
                            }
                            if (local == null && player == null && url.scheme == "https" && url.host?.lowercase() in previewHosts && url.port in setOf(-1, 443) && url.userInfo == null) return null
                            return WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                        }

                        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                            if (request.isForMainFrame && (currentPage == null || request.url.toString() == currentPage?.url)) {
                                reportError(error.description.toString())
                            }
                        }
                    }
                }
            },
            update = { view ->
                if (view.tag !== document) {
                    view.tag = document
                    view.settings.javaScriptEnabled = document.interactive
                    when (document) {
                        is PreviewDocument.Generated -> view.loadUrl(checkNotNull(page).url)
                        is PreviewDocument.Inline -> view.loadDataWithBaseURL(null, document.html, "text/html", "utf-8", null)
                        is PreviewDocument.Media -> view.loadUrl(checkNotNull(media).pageUrl)
                    }
                }
            },
            onRelease = { view ->
                view.stopLoading()
                view.destroy()
            },
        )
    }
}

private fun Uri.isSiteOf(origin: Uri?): Boolean =
    origin != null && scheme == origin.scheme && host.equals(origin.host, ignoreCase = true) && port == origin.port &&
        path.orEmpty().contains("/api/file-sites/")

/** A project site served by the connected server; its address carries the only credential the page has. */
@SuppressLint("SetJavaScriptEnabled")
@Composable
internal actual fun PlatformSitePreview(url: String?, modifier: Modifier, onPage: (url: String, status: Int) -> Unit, onError: (String) -> Unit) {
    val reportPage by rememberUpdatedState(onPage)
    val reportError by rememberUpdatedState(onError)
    val origin = remember(url) { url?.let(Uri::parse) }
    val currentOrigin by rememberUpdatedState(origin)
    SettledPreview(modifier, unavailable = { PreviewFailed(reportError) }) { AndroidView(
        modifier = modifier,
        factory = { context ->
            WebView(context).apply {
                layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                settings.javaScriptEnabled = true
                settings.allowFileAccess = false
                settings.allowContentAccess = false
                settings.domStorageEnabled = false
                settings.javaScriptCanOpenWindowsAutomatically = false
                settings.setSupportMultipleWindows(false)
                settings.cacheMode = WebSettings.LOAD_NO_CACHE
                CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
                webViewClient = object : WebViewClient() {
                    /** The main-frame address the server last refused, and how; WebView may report it before or after the page starts. */
                    private var refused: Pair<String, Int>? = null

                    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                        !request.url.isSiteOf(currentOrigin)

                    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                        val target = request.url
                        if (target.scheme in setOf("about", "data", "blob")) return null
                        if (target.isSiteOf(currentOrigin)) return null
                        if (target.scheme == "https" && target.host?.lowercase() in previewHosts && target.port in setOf(-1, 443) && target.userInfo == null) return null
                        return WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                    }

                    override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
                        if (request.isForMainFrame) refused = request.url.toString() to errorResponse.statusCode
                    }

                    override fun onPageFinished(view: WebView, url: String) {
                        val status = refused?.takeIf { it.first == url }?.second ?: 200
                        refused = null
                        if (url.contains("/api/file-sites/")) reportPage(url, status)
                    }

                    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                        if (request.isForMainFrame) reportError(error.description.toString())
                    }
                }
            }
        },
        update = { view ->
            if (url != null && view.tag != url) {
                view.tag = url
                view.loadUrl(url)
            }
        },
        onRelease = { view ->
            view.stopLoading()
            view.destroy()
        },
    ) }
}
