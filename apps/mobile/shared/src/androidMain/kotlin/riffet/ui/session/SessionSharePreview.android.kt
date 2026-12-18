package riffet.ui.session

import android.annotation.SuppressLint
import android.view.ViewGroup
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import androidx.webkit.WebViewAssetLoader
import riffet.shared.RiffetApi
import riffet.shared.streamShareFile
import riffet.ui.preview.AndroidSiteTransport
import java.io.ByteArrayInputStream

@SuppressLint("SetJavaScriptEnabled")
@Composable
internal actual fun SessionSharePreview(
    api: RiffetApi,
    draftId: String,
    reloadToken: Int,
    modifier: Modifier,
    onLoaded: () -> Unit,
    onError: (String) -> Unit,
) {
    val root = "https://${WebViewAssetLoader.DEFAULT_DOMAIN}/"
    val targetUrl = root + "index.html"
    val transport = remember(api, draftId) {
        AndroidSiteTransport { request, read ->
            api.streamShareFile(draftId, request.url.pathSegments, request.requestHeaders["Range"], read)
        }
    }
    DisposableEffect(transport) { onDispose { transport.close() } }
    val callbacks = remember { SessionShareWebCallbacks(onLoaded, onError) }

    AndroidView(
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
                webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                        !request.url.toString().startsWith(root)

                    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                        if (!request.url.toString().startsWith(root) || request.method != "GET") {
                            WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                        } else transport.response(request) { message ->
                            if (request.isForMainFrame) callbacks.fail(message)
                        }

                    override fun onPageFinished(view: WebView, pageUrl: String) {
                        if (pageUrl == targetUrl || pageUrl.endsWith("/index.html")) callbacks.loaded()
                    }

                    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                        if (request.isForMainFrame) callbacks.fail(error.description?.toString().orEmpty())
                    }
                }
            }
        },
        update = { view ->
            val key = "$draftId#$reloadToken"
            if (view.tag != key) {
                view.tag = key
                callbacks.reset()
                view.loadUrl(targetUrl)
            }
        },
        onRelease = { view ->
            view.stopLoading()
            view.destroy()
        },
    )
}

private class SessionShareWebCallbacks(
    private val onLoaded: () -> Unit,
    private val onError: (String) -> Unit,
) {
    @Volatile private var settled = false
    fun reset() { settled = false }
    fun loaded() { if (!settled) { settled = true; onLoaded() } }
    fun fail(message: String) { if (!settled) { settled = true; onError(message) } }
}
