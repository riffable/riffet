package riffet.ui.preview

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
import riffet.shared.streamPreviewMedia
import java.io.FilterInputStream
import java.io.InputStream

private val audioExtensions = setOf("mp3", "m4a", "aac", "ogg", "oga", "opus", "wav", "flac")

/** A local page can read only its own media URL. Network requests stay in the paired client. */
internal class AndroidPreviewMedia(private val document: PreviewDocument.Media, val url: String) {
    private val scope = CoroutineScope(Dispatchers.IO)
    val pageUrl = url.removeSuffix("/media")

    fun page(): WebResourceResponse {
        val tag = if (document.path.substringAfterLast('.').lowercase() in audioExtensions) "audio" else "video"
        val html = """<!doctype html><html><head>
            <meta name="viewport" content="width=device-width,initial-scale=1">
            <meta name="referrer" content="no-referrer">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src $url; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
            <style>html,body{margin:0;height:100%;background:${document.background}}body{display:grid;place-items:center}video,audio{width:100%;max-height:100%}</style>
            </head><body><$tag src="$url" controls preload="metadata" playsinline></$tag></body></html>"""
        return WebResourceResponse("text/html", "utf-8", 200, "OK", mapOf("Cache-Control" to "no-store"), html.byteInputStream())
    }

    /** WebView calls on its request thread and closes the returned stream when it is done, including on seeks. */
    fun response(range: String?): WebResourceResponse? {
        val result = CompletableDeferred<WebResourceResponse?>()
        val request = scope.launch {
            try {
                document.api.streamPreviewMedia(document.projectId, document.path, range) { response ->
                    val closed = CompletableDeferred<Unit>()
                    val start = range?.substringAfter("bytes=", "")?.substringBefore('-')?.toLongOrNull()
                    val contentStart = response.headers[HttpHeaders.ContentRange]?.substringAfter("bytes ", "")?.substringBefore('-')?.toLongOrNull()
                    val skipped = start?.takeIf { response.status == HttpStatusCode.PartialContent.value && it == contentStart && it > 0 } ?: 0L
                    val length = response.headers[HttpHeaders.ContentLength]?.toLongOrNull() ?: 0L
                    val stream = WebViewMediaStream(response.body.toInputStream(), skipped, length, closed)
                    result.complete(WebResourceResponse(response.mimeType, null, response.status, response.reason,
                        response.headers + (HttpHeaders.CacheControl to "no-store"), stream))
                    closed.await()
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                result.complete(null)
            }
        }
        request.invokeOnCompletion { result.complete(null) }
        return runBlocking { result.await() }
    }

    fun close() { scope.cancel() }
}

/** Chromium's intercepted-stream loader seeks even on a 206. It may skip the offset locally, but reads always return server bytes. */
internal class WebViewMediaStream(
    input: InputStream,
    private var offset: Long,
    private val length: Long,
    private val closed: CompletableDeferred<Unit>,
) : FilterInputStream(input) {
    override fun available(): Int = (offset + length).takeIf { it in 1..Int.MAX_VALUE.toLong() }?.toInt() ?: 0

    override fun skip(count: Long): Long {
        if (count <= 0L) return 0L
        if (offset == 0L) return super.skip(count)
        val step = minOf(count, offset, Int.MAX_VALUE.toLong())
        offset -= step
        return step
    }

    override fun close() {
        try { super.close() } finally { closed.complete(Unit) }
    }
}
