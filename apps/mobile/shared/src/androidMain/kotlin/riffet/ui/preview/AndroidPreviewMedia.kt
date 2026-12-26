package riffet.ui.preview

import android.content.res.Resources
import android.text.TextUtils
import android.webkit.WebResourceResponse
import android.webkit.WebView
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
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
import riffet.shared.R
import riffet.shared.streamPreviewMedia
import riffet.ui.design.DesignMetrics
import riffet.ui.pickers.LocalPickerHost
import riffet.ui.pickers.OptionRow
import riffet.ui.pickers.PickerOverlay
import java.io.FilterInputStream
import java.io.InputStream
import java.util.UUID

private val playbackSpeeds = listOf("0.25", "0.5", "0.75", "1", "1.25", "1.5", "1.75", "2")

/** A local page can read only its own media URL. Network requests stay in the paired client. */
internal class AndroidPreviewMedia(
    private val document: PreviewDocument.Media,
    val url: String,
    private val resources: Resources,
    private val metrics: DesignMetrics,
) {
    val isVideo = isVideoPreview(document.path)
    val controlsHeight get() = metrics.controlHeight * 2
    private val scope = CoroutineScope(Dispatchers.IO)
    val pageUrl = url.removeSuffix("/media")

    private class SpeedRequest(val view: WebView, val current: String)
    private var speedRequest by mutableStateOf<SpeedRequest?>(null)

    fun onPlayerLink(view: WebView, link: String) {
        if (!isVideo || view.url != pageUrl) return
        val current = playbackSpeeds.firstOrNull { link == "$url/speed/$it" } ?: return
        speedRequest = SpeedRequest(view, current)
    }

    @Composable
    fun SpeedPicker() {
        val request = speedRequest ?: return
        PickerOverlay(title = resources.getString(R.string.host_video_speed), onDismiss = { speedRequest = null }) {
            val host = LocalPickerHost.current
            Column(Modifier.verticalScroll(rememberScrollState()).padding(bottom = metrics.rowPadding)) {
                playbackSpeeds.forEach { speed ->
                    OptionRow(
                        label = "$speed×",
                        selected = speed == request.current,
                        onClick = {
                            if (request.view.url == pageUrl && speed != request.current) {
                                request.view.evaluateJavascript("document.querySelector('video').playbackRate = $speed", null)
                            }
                            host?.dismiss?.invoke()
                        },
                    )
                }
            }
        }
    }

    fun page(): WebResourceResponse {
        val html = if (isVideo) videoPage() else """<!doctype html><html><head>
            <meta name="viewport" content="width=device-width,initial-scale=1">
            <meta name="referrer" content="no-referrer">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src $url; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
            <style>html,body{margin:0;height:100%;background:${document.background}}body{display:grid;place-items:center}audio{width:100%;max-height:100%}</style>
            </head><body><audio src="$url" controls preload="metadata" playsinline></audio></body></html>"""
        return WebResourceResponse("text/html", "utf-8", 200, "OK", mapOf("Cache-Control" to "no-store"), html.byteInputStream())
    }

    // Only the bundled player runs script. The media URL is generated locally and contains no file name.
    private fun videoPage(): String {
        fun label(id: Int) = TextUtils.htmlEncode(resources.getString(id))
        return resources.openRawResource(R.raw.preview_video).bufferedReader().use { it.readText() }
            .replace("{{nonce}}", UUID.randomUUID().toString())
            .replace("{{url}}", url)
            .replace("{{touch}}", metrics.controlHeight.value.toString())
            .replace("{{icon}}", metrics.buttonIconSize.value.toString())
            .replace("{{play}}", label(R.string.host_video_play))
            .replace("{{pause}}", label(R.string.host_video_pause))
            .replace("{{mute}}", label(R.string.host_video_mute))
            .replace("{{unmute}}", label(R.string.host_video_unmute))
            .replace("{{speed}}", label(R.string.host_video_speed))
            .replace("{{seek}}", label(R.string.host_video_seek))
            .replace("{{error}}", label(R.string.host_video_error))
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

    fun close() {
        speedRequest = null
        scope.cancel()
    }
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
