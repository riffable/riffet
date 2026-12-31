package riffet.ui.composer

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalDensity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import riffet.contracts.FILE_BUDGET_ATTACHMENT_BYTES
import riffet.shared.R
import riffet.shared.AppLanguages
import riffet.shared.RiffetAndroid
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Android attachment picker and image downscaler.
 *
 * `OpenMultipleDocuments` accepts every ordinary file, including archives and documents,
 * and gives a stable, readable URI whose
 * `DISPLAY_NAME` can be shown on the chip.
 *
 * Downscaling is documented on the `expect` declaration in commonMain; the short version is that a
 * decoded modern photo at full size can exhaust a low-end heap and its bytes base64-encode past the
 * server's limit, so the image is sampled during decode and re-encoded at [MAX_UPLOAD_EDGE].
 */
@Composable
actual fun rememberAttachmentPicker(onError: (String) -> Unit, onPicked: (List<PickedAttachment>) -> Unit): AttachmentPicker =
    rememberPicker(onError, onPicked, ActivityResultContracts.PickVisualMedia.ImageOnly) { context, uri ->
        readPickedAttachment(context, uri)
    }

@Composable
internal actual fun rememberChatPicker(onError: (String) -> Unit, onPicked: (List<ChatPick>) -> Unit): AttachmentPicker {
    val edge = with(LocalDensity.current) { ComposerImageTileSize.roundToPx().coerceAtLeast(1) }
    return rememberPicker(onError, onPicked, ActivityResultContracts.PickVisualMedia.ImageAndVideo) { context, uri ->
        chatPick(context, uri, edge)
    }
}

@Composable
private fun <T> rememberPicker(
    onError: (String) -> Unit,
    onPicked: (List<T>) -> Unit,
    mediaType: ActivityResultContracts.PickVisualMedia.VisualMediaType,
    read: suspend (Context, Uri) -> T,
): AttachmentPicker {
    val context = RiffetAndroid.requireContext()
    val scope = rememberCoroutineScope()
    val latest = rememberUpdatedState(onPicked)
    val latestError = rememberUpdatedState(onError)
    val receive: (List<Uri>) -> Unit = receive@{ uris ->
        if (uris.isEmpty()) return@receive
        if (uris.size > MAX_ATTACHMENTS_PER_MESSAGE) {
            latestError.value(AppLanguages.localize(context).getString(R.string.host_attachment_batch_limit, MAX_ATTACHMENTS_PER_MESSAGE))
            return@receive
        }
        scope.launch {
            try {
                // Refuse the whole selection if a single file is unreadable or over the limit.
                val picked = withContext(Dispatchers.IO) { uris.map { read(context, it) } }
                latest.value(picked)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                latestError.value(error.message ?: AppLanguages.localize(context).getString(R.string.host_attachment_read_failed))
            }
        }
    }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { receive(it) }
    // The system photo picker: the photo library by date, no file manager on the way.
    val media = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(MAX_ATTACHMENTS_PER_MESSAGE)) { receive(it) }
    return remember(launcher, media) {
        object : AttachmentPicker {
            override val available: Boolean = true

            override fun launch() = launcher.launch(
                arrayOf("*/*"),
            )

            override fun launchMedia() = media.launch(PickVisualMediaRequest(mediaType))
        }
    }
}

private val mimePattern = Regex("^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$")

private fun mimeType(context: Context, uri: Uri): String {
    val type = context.contentResolver.getType(uri).orEmpty().substringBefore(';').trim().lowercase()
    return type.takeIf(mimePattern::matches) ?: "application/octet-stream"
}

private suspend fun chatPick(context: Context, uri: Uri, thumbnailEdge: Int): ChatPick {
    val resolver = context.contentResolver
    val type = mimeType(context, uri)
    val columns = arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
    val metadata = resolver.query(uri, columns, null, null, null)?.use { cursor ->
        if (!cursor.moveToFirst()) return@use null
        val name = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        val size = cursor.getColumnIndex(OpenableColumns.SIZE)
        (if (name >= 0) cursor.getString(name) else null) to
            (if (size >= 0 && !cursor.isNull(size)) cursor.getLong(size).takeIf { it >= 0 } else null)
    }
    val name = metadata?.first ?: "attachment"
    val size = metadata?.second
    val image = type.startsWith("image/")
    val limit = if (image) MAX_ATTACHMENT_BYTES.toLong() else FILE_BUDGET_ATTACHMENT_BYTES
    fun checkSize(size: Long) {
        require(size <= limit) {
            val message = if (image) R.string.host_attachment_too_large else R.string.host_file_too_large
            AppLanguages.localize(context).getString(message, name)
        }
    }
    if (size != null) checkSize(size)
    if (image) return ChatPick.Image(name) { readPickedAttachment(context, uri, name, type, thumbnailEdge) }
    // Cloud providers can omit SIZE. Count a bounded stream without making a private copy.
    val length = size?.takeIf { it > 0 } ?: requireNotNull(resolver.openInputStream(uri)).use { input ->
        val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
        var total = 0L
        while (true) {
            currentCoroutineContext().ensureActive()
            val count = input.read(buffer)
            if (count < 0) break
            total += count
            checkSize(total)
        }
        total
    }
    return ChatPick.File(name, length) { UriReader(context, uri, name, type, length) }
}

/** Reopen only on a new attempt. A provider may return a pipe that cannot seek. */
private class UriReader(
    context: Context,
    uri: Uri,
    override val name: String,
    override val mimeType: String,
    override val size: Long,
) : ChatPick.Reader {
    private val input = DataInputStream(requireNotNull(context.contentResolver.openInputStream(uri)))
    private var position = 0L

    override fun readChunk(offset: Long, count: Int): ByteArray {
        check(offset == position)
        val bytes = ByteArray(count)
        input.readFully(bytes)
        position += count
        if (position == size) check(input.read() == -1)
        return bytes
    }

    override fun close() = input.close()
}

private class PreparedImage(
    val bytes: ByteArray,
    val mimeType: String,
    val width: Int,
    val height: Int,
    val thumbnail: ImageBitmap?,
)

/** Only images and terminal paste retain the bounded inline representation. */
private fun readPickedAttachment(
    context: Context,
    uri: Uri,
    name: String = displayName(context, uri) ?: "attachment",
    mimeType: String = mimeType(context, uri),
    thumbnailEdge: Int? = null,
): PickedAttachment {
    val resolver = context.contentResolver
    val raw = resolver.openInputStream(uri)?.use { input ->
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        var total = 0
        while (true) {
            val count = input.read(buffer, 0, minOf(buffer.size, MAX_ATTACHMENT_BYTES + 1 - total))
            if (count < 0) break
            total += count
            if (total > MAX_ATTACHMENT_BYTES) {
                throw IllegalArgumentException(AppLanguages.localize(context).getString(R.string.host_attachment_too_large, name))
            }
            output.write(buffer, 0, count)
        }
        output.toByteArray()
    } ?: throw IllegalArgumentException(AppLanguages.localize(context).getString(R.string.host_attachment_unreadable, name))
    if (mimeType.startsWith("image/")) {
        downscaleImage(raw, mimeType, thumbnailEdge)?.let { prepared ->
            return PickedAttachment(
                name = name,
                mimeType = prepared.mimeType,
                bytes = prepared.bytes,
                width = prepared.width,
                height = prepared.height,
                thumbnail = prepared.thumbnail,
            )
        }
    }
    return PickedAttachment(name, mimeType, raw)
}

private fun displayName(context: Context, uri: Uri): String? = runCatching {
    context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) cursor.getString(0) else null
    }
}.getOrNull()

/**
 * Decode with `inSampleSize` (so the full-size bitmap is never materialised), scale the long edge
 * to [MAX_UPLOAD_EDGE], and re-encode. Returns null when the bytes are not a decodable bitmap, in
 * which case the caller keeps the original file.
 */
private fun downscaleImage(raw: ByteArray, mimeType: String, thumbnailEdge: Int?): PreparedImage? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(raw, 0, raw.size, bounds)
    val sourceWidth = bounds.outWidth
    val sourceHeight = bounds.outHeight
    if (sourceWidth <= 0 || sourceHeight <= 0) return null

    // Halve until the sampled long edge is still at least the target, then scale exactly below.
    var sample = 1
    while (max(sourceWidth, sourceHeight) / (sample * 2) >= MAX_UPLOAD_EDGE) sample *= 2
    val decoded = runCatching {
        BitmapFactory.decodeByteArray(raw, 0, raw.size, BitmapFactory.Options().apply { inSampleSize = sample })
    }.getOrNull() ?: return null
    val upright = applyExifOrientation(decoded, raw)

    val longEdge = max(upright.width, upright.height)
    fun fit(edge: Int): Bitmap {
        if (longEdge <= edge) return upright
        val ratio = edge.toFloat() / longEdge
        return Bitmap.createScaledBitmap(
            upright,
            (upright.width * ratio).roundToInt().coerceAtLeast(1),
            (upright.height * ratio).roundToInt().coerceAtLeast(1),
            true,
        )
    }
    val scaled = fit(MAX_UPLOAD_EDGE)
    fun fitThumbnail(edge: Int): Bitmap {
        // The composer tile is a square with ContentScale.Crop, so size by the short edge (capped on
        // the long edge for extreme panoramas/scrolling screenshots) to avoid upscaling tall images.
        val shortEdge = min(scaled.width, scaled.height)
        val scaledLong = max(scaled.width, scaled.height)
        if (shortEdge <= edge && scaledLong <= edge * 4) return scaled
        val ratio = minOf(edge.toFloat() / shortEdge, (edge * 4).toFloat() / scaledLong)
        if (ratio >= 1f) return scaled
        return Bitmap.createScaledBitmap(
            scaled,
            (scaled.width * ratio).roundToInt().coerceAtLeast(1),
            (scaled.height * ratio).roundToInt().coerceAtLeast(1),
            true,
        )
    }

    val output = ByteArrayOutputStream()
    // PNG keeps transparency for screenshots; everything else becomes JPEG, which is where the
    // size actually falls from megabytes to a few hundred KiB.
    val format = if (mimeType == "image/png") Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG
    if (!scaled.compress(format, 85, output)) return null
    return PreparedImage(
        bytes = output.toByteArray(),
        mimeType = if (format == Bitmap.CompressFormat.PNG) "image/png" else "image/jpeg",
        width = scaled.width,
        height = scaled.height,
        // Match the 64dp square composer tile at native pixel density while keeping batches bounded.
        thumbnail = thumbnailEdge?.let { fitThumbnail(it).asImageBitmap() },
    )
}

/** Re-encoding strips EXIF metadata, so bake camera orientation into pixels before scaling/uploading. */
private fun applyExifOrientation(bitmap: Bitmap, raw: ByteArray): Bitmap {
    val orientation = runCatching {
        ByteArrayInputStream(raw).use {
            ExifInterface(it).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
        }
    }.getOrNull() ?: ExifInterface.ORIENTATION_NORMAL
    val matrix = Matrix().apply {
        when (orientation) {
            ExifInterface.ORIENTATION_ROTATE_90 -> postRotate(90f)
            ExifInterface.ORIENTATION_ROTATE_180 -> postRotate(180f)
            ExifInterface.ORIENTATION_ROTATE_270 -> postRotate(270f)
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> postScale(-1f, 1f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> postScale(1f, -1f)
            ExifInterface.ORIENTATION_TRANSPOSE -> { postRotate(90f); postScale(-1f, 1f) }
            ExifInterface.ORIENTATION_TRANSVERSE -> { postRotate(270f); postScale(-1f, 1f) }
            else -> return bitmap
        }
    }
    return runCatching { Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true) }.getOrDefault(bitmap)
}

actual suspend fun readClipboardAttachments(): List<PickedAttachment> {
    val context = RiffetAndroid.requireContext()
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
    val clip = clipboard.primaryClip ?: return emptyList()
    val uris = (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri }.distinct()
    require(uris.size <= MAX_ATTACHMENTS_PER_MESSAGE) { AppLanguages.localize(context).getString(R.string.host_attachment_batch_limit, MAX_ATTACHMENTS_PER_MESSAGE) }
    val thumbnailEdge = (ComposerImageTileSize.value * context.resources.displayMetrics.density).roundToInt().coerceAtLeast(1)
    return withContext(Dispatchers.IO) { uris.map { readPickedAttachment(context, it, thumbnailEdge = thumbnailEdge) } }
}
