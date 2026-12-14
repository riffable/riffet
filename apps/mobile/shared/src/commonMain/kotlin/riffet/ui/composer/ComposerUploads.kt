package riffet.ui.composer

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.ImageBitmap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.IO
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.Attachment
import riffet.ui.state.SessionStore
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.composer_attachment_uploading
import riffet_mobile.shared.generated.resources.composer_chat_attachment_limit
import riffet_mobile.shared.generated.resources.composer_attachments_limit

/** Completed items stay private until the whole selection succeeds. Retry restarts only the failed item. */
internal class UploadBatch(
    val picks: List<ChatPick>,
    val cancel: () -> Unit,
) {
    val attachments = mutableListOf<Attachment>()
    val thumbnails = mutableMapOf<String, ImageBitmap>()
    var current by mutableStateOf(picks.first())
    var sent by mutableLongStateOf(0L)
    var failed by mutableStateOf(false)

    suspend fun upload(store: SessionStore, projectId: String?, serverId: String) {
        while (attachments.size < picks.size) {
            currentCoroutineContext().ensureActive()
            check(store.serverOf(projectId).orEmpty() == serverId)
            val pick = picks[attachments.size]
            current = pick
            sent = 0L
            val result = withContext(Dispatchers.IO) {
                when (pick) {
                    is ChatPick.File -> pick.open().use { file ->
                        store.uploadFile(file, projectId) { sent = it }
                    }
                    is ChatPick.Image -> {
                        val image = pick.prepare()
                        check(image.bytes.size <= MAX_ATTACHMENT_BYTES)
                        check(store.serverOf(projectId).orEmpty() == serverId)
                        store.uploadAttachment(image, projectId).also { attachment ->
                            image.thumbnail?.let { thumbnails[attachment.id] = it }
                        }
                    }
                }
            }
            attachments += result
        }
    }
}

/** Disposing this draft, switching targets or removing a batch cancels the picker and upload effects. */
@Composable
internal fun rememberComposerUploads(
    store: SessionStore,
    draft: ComposerDraft,
    projectId: String?,
    serverId: String,
    enabled: Boolean,
    inlineOnly: Boolean,
    onError: (String?) -> Unit,
    onUploaded: (Map<String, ImageBitmap>) -> Unit,
): Pair<AttachmentPicker, UploadBatch?> = key(store, draft, projectId, serverId, enabled, inlineOnly) {
    var batch by remember { mutableStateOf<UploadBatch?>(null) }
    val busy = stringResource(Res.string.composer_attachment_uploading)
    val limit = stringResource(Res.string.composer_attachments_limit, MAX_ATTACHMENTS_PER_MESSAGE)
    val inlineLimit = stringResource(Res.string.composer_chat_attachment_limit)
    val picker = rememberChatPicker(onError) { picks ->
        when {
            !enabled || picks.isEmpty() -> Unit
            batch != null -> onError(busy)
            picks.size + draft.attachments.value.size > MAX_ATTACHMENTS_PER_MESSAGE -> onError(limit)
            inlineOnly && picks.any { it is ChatPick.File && it.size > MAX_ATTACHMENT_BYTES } -> onError(inlineLimit)
            else -> {
                onError(null)
                batch = UploadBatch(picks) { batch = null }
            }
        }
    }
    val active = batch
    if (active != null && !active.failed) LaunchedEffect(active) {
        try {
            active.upload(store, projectId, serverId)
            currentCoroutineContext().ensureActive()
            if (active !== batch) return@LaunchedEffect
            check(store.serverOf(projectId).orEmpty() == serverId)
            if (draft.attachments.value.size + active.attachments.size > MAX_ATTACHMENTS_PER_MESSAGE) {
                onError(limit)
            } else {
                draft.attachments.value += active.attachments
                onUploaded(active.thumbnails)
            }
            batch = null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            active.failed = true
        }
    }
    picker to active
}
