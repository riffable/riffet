package riffet.ui.preview

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Base64
import android.webkit.WebView
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebMessagePortCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import coil3.BitmapImage
import coil3.asImage
import coil3.memory.MemoryCache
import java.security.MessageDigest
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import riffet.contracts.ANDROID_DIAGRAM_PICTURE_TIMEOUT_MS
import riffet.contracts.IMAGE_CACHE_PHONE_DECODED_BYTES
import riffet.contracts.IMAGE_DISPLAY_EDGE_PX_PHONE
import riffet.ui.platform.LocalImageScope
import riffet.ui.platform.rememberRiffetImageLoader

/** One visible block owns its return port. Never expose an application interface to a web frame. */
internal class DiagramPicture {
    private var port: WebMessagePortCompat? = null
    private var response: CompletableDeferred<WebMessageCompat?>? = CompletableDeferred()
    var bitmap by mutableStateOf<Bitmap?>(null)
        private set
    var waiting by mutableStateOf(true)
        private set

    fun receive(view: WebView) {
        val pending = response ?: return
        if (port != null || pending.isCompleted) return
        try {
            val format = if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER)) "png" else "data-url"
            val ports = WebViewCompat.createWebMessageChannel(view)
            port = ports[0]
            ports[0].setWebMessageCallback(object : WebMessagePortCompat.WebMessageCallbackCompat() {
                override fun onMessage(port: WebMessagePortCompat, message: WebMessageCompat?) {
                    pending.complete(message)
                }
            })
            WebViewCompat.postWebMessage(
                view, WebMessageCompat(format, arrayOf(ports[1])),
                Uri.parse("https://${WebViewAssetLoader.DEFAULT_DOMAIN}"),
            )
        } catch (_: RuntimeException) {
            pending.complete(null)
        }
    }

    // WebViews without ArrayBuffer support can only transfer strings. Accept just this PNG,
    // never a URL to load. Keep decoding and string copies out of the WebView callback.
    private fun WebMessageCompat.png(): ByteArray? {
        val limit = IMAGE_CACHE_PHONE_DECODED_BYTES / 8
        if (type == WebMessageCompat.TYPE_ARRAY_BUFFER) return arrayBuffer?.takeIf { it.size <= limit }
        val prefix = "data:image/png;base64,"
        val text = data ?: return null
        if (!text.startsWith(prefix) || text.length > prefix.length + ((limit + 2) / 3) * 4) return null
        return try {
            Base64.decode(text.substring(prefix.length), Base64.NO_WRAP).takeIf { it.size <= limit }
        } catch (_: IllegalArgumentException) {
            null
        }
    }

    suspend fun render() {
        try {
            val message = withTimeoutOrNull(ANDROID_DIAGRAM_PICTURE_TIMEOUT_MS.toLong()) { response?.await() } ?: return
            bitmap = withContext(Dispatchers.Default) { // compose-pitfalls: allow raster decoding keeps the preview's fixed height
                val data = message.png() ?: return@withContext null
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeByteArray(data, 0, data.size, bounds)
                if (bounds.outMimeType != "image/png" || bounds.outWidth !in 1..IMAGE_DISPLAY_EDGE_PX_PHONE ||
                    bounds.outHeight !in 1..IMAGE_DISPLAY_EDGE_PX_PHONE ||
                    bounds.outWidth * bounds.outHeight * 4L > IMAGE_CACHE_PHONE_DECODED_BYTES / 8) null
                else BitmapFactory.decodeByteArray(data, 0, data.size)?.also { it.prepareToDraw() }
            }
        } finally {
            waiting = false
            response?.cancel()
            response = null
            // A renderer process can disappear while the row is being disposed.
            try { port?.close() } catch (_: IllegalStateException) { /* Already closed. */ }
            port = null
        }
    }
}

/** Leave general HTML and SVG previews alone. A static diagram opens in the existing image viewer. */
@Composable
internal fun DiagramPreview(
    document: PreviewDocument.Generated,
    modifier: Modifier,
    onError: (String) -> Unit,
    open: (ImageBitmap, String) -> Unit,
) {
    val scope = LocalImageScope.current
    val cache = rememberRiffetImageLoader().memoryCache
    val density = LocalDensity.current.density
    var key by remember(document, scope, density) { mutableStateOf<MemoryCache.Key?>(null) }
    var saved by remember(document, scope, density) { mutableStateOf<Bitmap?>(null) }
    val picture = remember(document, scope, density) { DiagramPicture() }
    LaunchedEffect(document, scope, density) {
        if (cache == null || scope == null) return@LaunchedEffect
        val digest = withContext(Dispatchers.Default) { // compose-pitfalls: allow hash the private block prefix outside composition
            MessageDigest.getInstance("SHA-256").digest(document.prefix).toHexString()
        }
        val request = MemoryCache.Key("diagram:$scope:$density:$digest")
        saved = (cache[request]?.image as? BitmapImage)?.bitmap
        key = request
    }
    val rendered = picture.bitmap
    LaunchedEffect(rendered, key) {
        val entry = key
        if (entry != null && rendered != null) cache?.set(entry, MemoryCache.Value(rendered.asImage()))
    }
    val bitmap = saved ?: rendered
    when {
        bitmap != null -> {
            val image = remember(bitmap) { bitmap.asImageBitmap() }
            val label = checkNotNull(document.diagramSource)
            Image(image, label, modifier.clickable { open(image, label) },
                alignment = Alignment.TopStart, contentScale = ContentScale.Inside)
        }
        cache != null && scope != null && key == null -> Box(modifier)
        else -> HtmlView(document, modifier, onError, picture)
    }
}
