package riffet.ui.composer

/** Long edge a picked image is reduced to before upload. */
const val MAX_UPLOAD_EDGE: Int = 2048

/** Inline images and legacy JSON uploads only. */
const val MAX_ATTACHMENT_BYTES = riffet.contracts.FILE_BUDGET_INLINE_ATTACHMENT_BYTES.toInt()

/** Each attempt reads sequentially on a worker, one chunk at a time. The caller owns the stream. */
interface UploadableFile {
    val name: String
    val mimeType: String
    val size: Long
    fun readChunk(offset: Long, count: Int): ByteArray?
}

/** Acknowledged bytes, delivered on the caller's coroutine dispatcher. */
fun interface UploadProgress {
    fun onProgress(sent: Long)
}

/** The bytes and metadata an upload needs, independent of how a host picked or previewed the file. */
interface UploadableAttachment {
    val name: String
    val mimeType: String
    val bytes: ByteArray
    val width: Int?
    val height: Int?
}
