@file:OptIn(kotlinx.cinterop.ExperimentalForeignApi::class)

package riffet.win

import kotlinx.cinterop.ByteVar
import kotlinx.cinterop.addressOf
import kotlinx.cinterop.alloc
import kotlinx.cinterop.memScoped
import kotlinx.cinterop.ptr
import kotlinx.cinterop.toCPointer
import kotlinx.cinterop.usePinned
import kotlinx.cinterop.value
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.IO
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import platform.windows.DWORDVar
import platform.windows.ReadFile
import riffet.contracts.Attachment
import riffet.contracts.FILE_BUDGET_ATTACHMENT_BYTES
import riffet.contracts.FILE_BUDGET_INLINE_ATTACHMENT_BYTES
import riffet.contracts.RiffetJson
import riffet.i18n.L10n
import riffet.ui.composer.UploadableAttachment
import riffet.ui.composer.UploadableFile

/** The C# caller holds an open, synchronous file handle for this dispatch only.
 * Read sequentially so no local path or bulk file data crosses the JSON bridge. */
private class PickedFile(args: JsonObject) : UploadableFile {
    override val name = args.getValue("name").jsonPrimitive.content
    override val mimeType = args.getValue("mimeType").jsonPrimitive.content
    override val size = args.getValue("size").jsonPrimitive.long
    private val handle = requireNotNull(args.getValue("handle").jsonPrimitive.long.toCPointer<ByteVar>())
    private var position = 0L

    override fun readChunk(offset: Long, count: Int): ByteArray? {
        if (offset != position || count < 0 || offset + count > size) return null
        val bytes = ByteArray(count)
        val success = memScoped {
            val read = alloc<DWORDVar>()
            bytes.usePinned { buffer ->
                ReadFile(handle, buffer.addressOf(0), count.toUInt(), read.ptr, null) != 0 &&
                    read.value.toInt() == count
            }
        }
        if (!success) return null
        position += count
        return bytes
    }
}

internal fun WinHost.uploadPickedFile(args: JsonObject): JsonElement {
    val sessionId = args["sessionId"]?.jsonPrimitive?.contentOrNull
    return storeCommand(args["baseUrl"]?.jsonPrimitive?.contentOrNull, sessionId) { store, _ ->
        val project = if (sessionId != null) requireNotNull(store.openSession.value.selected).projectId
            else args["projectId"]?.jsonPrimitive?.contentOrNull
        val file = PickedFile(args)
        val image = file.mimeType.startsWith("image/", ignoreCase = true)
        val limit = if (image) FILE_BUDGET_INLINE_ATTACHMENT_BYTES else FILE_BUDGET_ATTACHMENT_BYTES
        require(file.size in 0..limit) { L10n.uiText("composer.error.uploadFailed") }
        val record = if (image) {
            val payload = withContext(Dispatchers.IO) {
                check(file.size > 0) { L10n.uiText("composer.error.uploadFailed") }
                file.readChunk(0, file.size.toInt()) ?: error(L10n.uiText("composer.error.uploadFailed"))
            }
            store.uploadAttachment(object : UploadableAttachment {
                override val name = file.name
                override val mimeType = file.mimeType
                override val bytes = payload
                override val width: Int? = null
                override val height: Int? = null
            }, project)
        } else {
            store.uploadFile(file, project) {}
        }
        RiffetJson.instance.encodeToJsonElement(Attachment.serializer(), record)
    }
}

internal fun JsonObject.messageAttachments(): List<Attachment> =
    this["attachments"]?.jsonArray.orEmpty().map {
        RiffetJson.instance.decodeFromJsonElement(Attachment.serializer(), it)
    }
