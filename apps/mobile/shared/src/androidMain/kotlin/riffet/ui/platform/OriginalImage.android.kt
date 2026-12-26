package riffet.ui.platform

import android.content.Context
import android.graphics.BitmapFactory
import android.webkit.MimeTypeMap
import androidx.compose.ui.graphics.ImageBitmap
import coil3.Image
import coil3.ImageLoader
import coil3.request.CachePolicy
import coil3.request.ImageRequest
import coil3.request.SuccessResult
import coil3.request.maxBitmapSize
import coil3.size.Scale
import coil3.size.Size
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import me.saket.telephoto.subsamplingimage.SubSamplingImageSource
import okio.Path.Companion.toOkioPath
import riffet.contracts.IMAGE_CACHE_PHONE_DECODED_BYTES
import riffet.contracts.FILE_BUDGET_INLINE_ATTACHMENT_BYTES
import kotlin.io.encoding.Base64
import riffet.shared.DownloadWriter
import riffet.shared.writeDownload
import java.io.File
import kotlin.math.sqrt

/** Shared scratch space for active readers. Clear leftovers from a killed process on first use. */
internal val viewerDirectory by lazy {
    File(riffet.shared.RiffetAndroid.requireContext().cacheDir, "image-viewer").apply {
        mkdirs()
        listFiles()?.forEach { it.delete() }
    }
}

internal class OriginalImage(
    private val file: File,
    val mime: String,
    val dimensions: String?,
    val bytes: Long,
    val tiles: SubSamplingImageSource?,
    val decoded: Image?,
) {
    suspend fun save(label: String): String = withContext(Dispatchers.IO) {
        val types = MimeTypeMap.getSingleton()
        val extension = types.getExtensionFromMimeType(mime) ?: "img"
        // Labels may be paths or arbitrary Markdown text. Only keep a file name matching the decoded format.
        val name = label.substringAfterLast('/').substringAfterLast('\\').takeIf {
            !it.startsWith('.') && it.none(Char::isISOControl) && types.getMimeTypeFromExtension(it.substringAfterLast('.', "").lowercase()) == mime
        } ?: "image-${System.currentTimeMillis()}.$extension"
        val saved = writeDownload(name, mime) { sink ->
            file.inputStream().buffered().use { input ->
                val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                while (true) {
                    currentCoroutineContext().ensureActive()
                    val read = input.read(buffer)
                    if (read < 0) break
                    sink.write(buffer, 0, read)
                }
            }
        }
        saved.location
    }
}

/** Called on IO. Scope the file to the caller, including cancellation during the very first read. */
internal suspend fun withOriginalImage(
    context: Context,
    loader: ImageLoader,
    url: String,
    preview: ImageBitmap?,
    scope: String?,
    progress: (Long, Long?) -> Unit,
    use: suspend (OriginalImage) -> Unit,
) = withContext(Dispatchers.IO) {
    suspend fun decode(file: File, reported: String?, commit: suspend () -> Unit) {
        currentCoroutineContext().ensureActive()
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.path, bounds)
        val mime = bounds.outMimeType ?: reported?.takeIf { it == "image/svg+xml" } ?: error("Invalid image")
        val dimensions = if (bounds.outWidth > 0 && bounds.outHeight > 0) "${bounds.outWidth} × ${bounds.outHeight}" else null
        val tiled = mime == "image/jpeg" || mime == "image/png" || mime == "image/webp"
        val tiles = if (tiled) SubSamplingImageSource.file(file.toOkioPath(), preview) else null
        // GIF, AVIF, SVG and other non-region formats stay on Coil with a bounded decode.
        val decoded = if (tiled) null else {
            val edge = sqrt(IMAGE_CACHE_PHONE_DECODED_BYTES / 4.0).toInt()
            val request = ImageRequest.Builder(context).data(file).size(edge, edge).scale(Scale.FIT)
                .maxBitmapSize(Size(edge, edge)).memoryCachePolicy(CachePolicy.DISABLED).build()
            (loader.execute(request) as? SuccessResult)?.image ?: error("Image decode failed")
        }
        if (dimensions != null) commit()
        use(OriginalImage(file, mime, dimensions, file.length(), tiles, decoded))
    }
    if (AndroidImageFiles.withOriginal(url, scope, progress, ::decode)) return@withContext
    val file = File.createTempFile("image-", null, viewerDirectory)
    try {
        val reported = file.outputStream().buffered().use { output ->
            if (url.startsWith("data:image/", ignoreCase = true)) {
                val comma = url.indexOf(',')
                check(comma > 0 && url.length - comma - 1 <= FILE_BUDGET_INLINE_ATTACHMENT_BYTES * 4 / 3)
                // Match Coil's DataUriFetcher. Decoding binary bytes as a UTF-8 string corrupts them.
                val header = url.substring(0, comma)
                require(header.endsWith(";base64", ignoreCase = true))
                output.write(Base64.decode(url, startIndex = comma + 1))
                header.substringAfter(':').substringBefore(';').lowercase()
            } else {
                fetchOriginalImage(url, DownloadWriter { bytes, offset, length -> output.write(bytes, offset, length) }, progress)
            }
        }
        decode(file, reported) {}
    } finally {
        file.delete()
    }
}
