package riffet.ui.preview

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.utils.io.jvm.javaio.toInputStream
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import riffet.shared.streamFileSite
import java.io.ByteArrayInputStream

/** Proxies same-origin `/api/file-sites/` requests from [PlatformSitePreview] through `:client`'s pinned transport. */
internal class AndroidSiteTransport {
    private val scope = CoroutineScope(Dispatchers.IO)

    fun response(request: WebResourceRequest, onError: (String) -> Unit): WebResourceResponse? {
        val method = request.method.uppercase()
        if (method != "GET" && method != "HEAD") return emptyResponse(405, "Method Not Allowed")
        val url = request.url.toString()
        val requestHeaders = request.requestHeaders.orEmpty()
        val range = requestHeaders.entries.firstOrNull { it.key.equals(HttpHeaders.Range, ignoreCase = true) }?.value

        val result = CompletableDeferred<WebResourceResponse?>()
        val job = scope.launch {
            try {
                streamFileSite(
                    url = url,
                    method = method,
                    requestHeaders = requestHeaders,
                    mainFrame = request.isForMainFrame,
                ) { response ->
                    if (method == "HEAD" || response.status == HttpStatusCode.NoContent.value || response.status == HttpStatusCode.NotModified.value) {
                        result.complete(WebResourceResponse(response.mimeType, response.encoding, response.status, response.reason, response.headers, ByteArrayInputStream(ByteArray(0))))
                    } else {
                        val closed = CompletableDeferred<Unit>()
                        val start = range?.substringAfter("bytes=", "")?.substringBefore('-')?.toLongOrNull()
                        val contentStart = response.headers[HttpHeaders.ContentRange]?.substringAfter("bytes ", "")?.substringBefore('-')?.toLongOrNull()
                        val skipped = start?.takeIf { response.status == HttpStatusCode.PartialContent.value && it == contentStart && it > 0 } ?: 0L
                        val length = response.headers[HttpHeaders.ContentLength]?.toLongOrNull() ?: 0L
                        val stream = WebViewMediaStream(response.body.toInputStream(), skipped, length, closed)
                        result.complete(WebResourceResponse(response.mimeType, response.encoding, response.status, response.reason, response.headers, stream))
                        closed.await()
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Throwable) {
                onError(error.message.orEmpty())
                result.complete(emptyResponse(502, "Bad Gateway"))
            }
        }
        job.invokeOnCompletion { result.complete(null) }
        return runBlocking { result.await() }
    }

    fun close() {
        scope.cancel()
    }
}

private fun emptyResponse(status: Int, reason: String): WebResourceResponse =
    WebResourceResponse("text/plain", "utf-8", status, reason, emptyMap(), ByteArrayInputStream(ByteArray(0)))
