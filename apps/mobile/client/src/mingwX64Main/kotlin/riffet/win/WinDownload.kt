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
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import platform.windows.DWORDVar
import platform.windows.WriteFile
import riffet.contracts.FILE_BUDGET_ATTACHMENT_BYTES
import riffet.contracts.FILE_BUDGET_PREVIEW_EMBEDDED_IMAGE_BYTES
import riffet.core.TimelineItem
import riffet.shared.DownloadWriter
import riffet.shared.downloadAttachment

/** The picker owns the destination. Only a borrowed handle to an empty staging file crosses the bridge. */
internal fun WinHost.downloadUserAttachment(args: JsonObject): JsonObject {
    val sessionId = args.getValue("sessionId").jsonPrimitive.content
    val attachmentId = args.getValue("attachmentId").jsonPrimitive.content
    val preview = args.getValue("preview").jsonPrimitive.boolean
    val limit = if (preview) FILE_BUDGET_PREVIEW_EMBEDDED_IMAGE_BYTES else FILE_BUDGET_ATTACHMENT_BYTES
    val handle = requireNotNull(args.getValue("handle").jsonPrimitive.long.toCPointer<ByteVar>())
    return storeCommand(args.getValue("baseUrl").jsonPrimitive.content, sessionId) { store, server ->
        val opened = store.openSession.value
        val file = store.timeline.value.asSequence().filterIsInstance<TimelineItem.User>()
            .flatMap { it.attachments.asSequence() }
            .firstOrNull { !it.id.isNullOrBlank() && it.id == attachmentId } ?: error("会话中找不到此附件。")
        val target = server.forServer(store.serverOf(sessionId))
        fun current() = sessionStore(sessionId) === store && api === server &&
            store.openSession.value.epoch == opened.epoch && !store.unauthenticated.value
        var expected: Long? = null
        var written = 0L
        val result = withContext(Dispatchers.IO) {
            target.downloadAttachment(attachmentId, file.name, onProgress = { _, total ->
                if (total != null) check(total in 0..limit) { "附件超过大小限制。" }
                expected = total
            }) { _, _ ->
                DownloadWriter { bytes, offset, count ->
                    check(current()) { "会话已切换。" }
                    check(written + count <= limit) { "附件超过大小限制。" }
                    val ok = memScoped {
                        val out = alloc<DWORDVar>()
                        bytes.usePinned { buffer ->
                            WriteFile(handle, buffer.addressOf(offset), count.toUInt(), out.ptr, null) != 0 &&
                                out.value.toInt() == count
                        }
                    }
                    check(ok) { "无法写入附件。" }
                    written += count
                }
            }
        }
        check(current() && written == result.size && (expected == null || written == expected)) { "附件下载未完成。" }
        buildJsonObject { put("size", written) }
    }
}
