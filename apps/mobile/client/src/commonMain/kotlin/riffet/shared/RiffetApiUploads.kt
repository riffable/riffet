package riffet.shared

import io.ktor.client.request.header
import io.ktor.client.request.setBody
import io.ktor.http.ContentType
import io.ktor.http.HttpMethod
import io.ktor.http.contentType
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.IO
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlin.io.encoding.Base64
import kotlin.uuid.Uuid
import riffet.contracts.Attachment
import riffet.contracts.FILE_BUDGET_ATTACHMENT_BYTES
import riffet.contracts.FILE_BUDGET_ATTACHMENT_CHUNK_BYTES
import riffet.contracts.FILE_BUDGET_INLINE_ATTACHMENT_BYTES
import riffet.i18n.L10n
import riffet.ui.composer.UploadProgress
import riffet.ui.composer.UploadableFile

/** One fresh upload per attempt. Pin the route through the last acknowledgement or abort. */
internal suspend fun RiffetApi.uploadFile(file: UploadableFile, projectId: String?, progress: UploadProgress): Attachment {
    val size = file.size
    val type = file.mimeType.substringBefore(';').trim().lowercase().ifEmpty { "application/octet-stream" }
    require(size in 0..FILE_BUDGET_ATTACHMENT_BYTES && !type.startsWith("image/")) { uploadFailure() }
    val name = file.name.encodeURLParameter()
    val target = targetServerId ?: serverOf(projectId)
    val path = resolveServerPath(attachmentPath(projectId), targetServerId = target)
    val id = Uuid.random().toString()
    var offset = 0L

    suspend fun post(bytes: ByteArray, abort: Boolean = false) = requestResolved(HttpMethod.Post, path) {
        contentType(ContentType.Application.OctetStream)
        header("X-Riffet-Upload-Id", id)
        header("X-Riffet-Upload-Offset", offset.toString())
        header("X-Riffet-Upload-Size", size.toString())
        header("X-Riffet-File-Name", name)
        header("X-Riffet-File-Type", type)
        if (abort) header("X-Riffet-Upload-Abort", "1")
        setBody(bytes)
    }

    var pending = false
    try {
        while (true) {
            currentCoroutineContext().ensureActive()
            val bytes = withContext(Dispatchers.IO) { file.readPart(offset, size) }
            pending = true
            val response = try {
                post(bytes)
            } catch (e: RiffetHttpException) {
                if (offset != 0L || e.status != 415 || size > FILE_BUDGET_INLINE_ATTACHMENT_BYTES) throw e
                pending = false
                // Only an old server's explicit refusal permits a bounded JSON retry.
                withContext(Dispatchers.IO) {
                    val body = file.inlineBody(bytes, size, type)
                    requestResolved(HttpMethod.Post, path, body = wireBody(body))
                }
            }
            val next = offset + bytes.size
            if (!pending || next == size) {
                val attachment = response.decode<Attachment>()
                check(attachment.size == size) { uploadFailure() }
                currentCoroutineContext().ensureActive()
                pending = false
                locator.locateOne(attachment.id, target)
                progress.onProgress(size)
                return attachment
            }
            check(response.decode<JsonObject>()["offset"]?.jsonPrimitive?.longOrNull == next) { uploadFailure() }
            offset = next
            progress.onProgress(offset)
        }
    } finally {
        if (pending) withContext(NonCancellable) {
            // Cleanup is best-effort. Never replace the original failure or cancellation.
            runCatching { withTimeout(3_000L) { post(ByteArray(0), abort = true).discard() } }
        }
    }
}

private fun uploadFailure() = L10n.uiText("composer.error.uploadFailed")

private fun UploadableFile.readPart(offset: Long, total: Long): ByteArray {
    val count = minOf(FILE_BUDGET_ATTACHMENT_CHUNK_BYTES, total - offset).toInt()
    if (count == 0) return ByteArray(0)
    return readChunk(offset, count)?.takeIf { it.size == count } ?: error(uploadFailure())
}

private suspend fun UploadableFile.inlineBody(first: ByteArray, total: Long, type: String): UploadAttachmentRequest {
    val bytes = if (total == first.size.toLong()) first else first.copyOf(total.toInt())
    var offset = first.size
    while (offset < total) {
        currentCoroutineContext().ensureActive()
        val part = readPart(offset.toLong(), total)
        part.copyInto(bytes, offset)
        offset += part.size
    }
    return UploadAttachmentRequest(name, type, Base64.encode(bytes))
}
