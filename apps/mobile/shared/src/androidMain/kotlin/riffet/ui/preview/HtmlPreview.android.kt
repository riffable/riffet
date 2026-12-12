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
import androidx.compose.runtime.LaunchedEffect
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
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asExecutor
import org.jetbrains.compose.resources.getString
import riffet.ui.theme.rememberVisualWorkVisibility
import riffet.ui.theme.visualWorkActive
import riffet.ui.theme.visualWorkVisibility
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.timeline_preview_failed
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.viewinterop.AndroidView
import riffet.ui.design.RiffetMaterialPlatformView
import java.io.ByteArrayInputStream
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
        withFrameNanos { }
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
 * Pass a short, view-local URL to Chromium. The WebView request thread encodes the large
 * renderer document. Only this exact main-frame navigation can read it. The untrusted body
 * remains inside the existing sandboxed srcdoc, with its own opaque origin and CSP.
 */
private class GeneratedPreview(private val document: String) {
    val url = "https://${WebViewAssetLoader.DEFAULT_DOMAIN}/preview/${newClientId()}.html"

    fun response(): WebResourceResponse = WebResourceResponse(
        "text/html", "utf-8", 200, "OK",
        mapOf("Cache-Control" to "no-store", "Referrer-Policy" to "no-referrer"),
        ByteArrayInputStream(document.encodeToByteArray()),
    )
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
internal actual fun PlatformHtmlPreview(document: String, interactive: Boolean, modifier: Modifier, onError: (String) -> Unit, generated: Boolean) {
    val reportError by rememberUpdatedState(onError)
    val page = remember(generated, document) { if (generated) GeneratedPreview(document) else null }
    val currentPage by rememberUpdatedState(page)
    // WebView's first blank draw can synchronously initialise the graphics driver. Lay it
    // out at its final size immediately, but only draw the matching committed document.
    var committed by remember { mutableStateOf<String?>(null) }
    SettledPreview(modifier, unavailable = { PreviewFailed(reportError) }) { AndroidView(
        modifier = if (page == null) modifier else modifier.drawWithContent {
            if (committed == page.url) drawContent()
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
                    override fun onPageCommitVisible(view: WebView, url: String) {
                        if (url == currentPage?.url) committed = url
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
                        if (local == null && url.scheme == "https" && url.host?.lowercase() in previewHosts && url.port in setOf(-1, 443) && url.userInfo == null) return null
                        return WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                    }

                    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                        if (request.isForMainFrame) reportError(error.description.toString())
                    }
                }
            }
        },
        update = { view ->
            val key = page?.url ?: document
            if (view.tag != key) {
                view.tag = key
                view.settings.javaScriptEnabled = interactive
                if (page != null) view.loadUrl(page.url)
                else view.loadDataWithBaseURL(null, document, "text/html", "utf-8", null)
            }
        },
        onRelease = { view ->
            view.stopLoading()
            view.destroy()
        },
    ) }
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
