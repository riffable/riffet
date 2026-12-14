package riffet.ui.composer

import riffet.contracts.Attachment
import riffet.contracts.NativeBackendCapabilities
import riffet.contracts.NativeSlashCatalog
import riffet.contracts.NativeStatus
import riffet.contracts.NativeStatusPhase
import riffet.contracts.Run
import riffet.contracts.SessionControlSnapshot
import riffet.shared.PromptContextReference
import riffet.shared.fileReferences
import riffet.shared.sessionReferences

private val slashToken = Regex("""(^|\s)/([A-Za-z0-9][\w.:-]*)(?=\s|$)""")
private val leadingSlashToken = Regex("""^\s*/([A-Za-z0-9][\w.:-]*)(?=\s|$)""")
private const val STEER_CARRIER_OPEN = """<riffet-steer v="1" data=""""
private const val STEER_CARRIER_CLOSE = "</riffet-steer>"
private const val ATTACHMENT_PATH_OVERHEAD = 96
private const val SESSION_REF_WRAPPER_OVERHEAD = 48
private const val SESSION_REF_ITEM_OVERHEAD = 320

private fun isImageMime(mimeType: String?): Boolean =
    mimeType != null && mimeType.startsWith("image/", ignoreCase = true)

private fun isKnownCliCommand(name: String, capabilities: NativeBackendCapabilities): Boolean {
    val compact = capabilities.compactCommand?.removePrefix("/")?.trim()
    if (!compact.isNullOrEmpty() && compact == name) return true
    return capabilities.slashCommands?.any { it.name.removePrefix("/") == name } == true
}

/** Whether the active turn itself can currently accept a steer message (independent of draft contents). */
fun canSteerTurn(
    control: SessionControlSnapshot?,
    status: NativeStatus?,
    capabilities: NativeBackendCapabilities?,
    configSwitching: Boolean = false,
    uncertain: Boolean = false,
): Boolean {
    if (configSwitching || uncertain || status?.profilePending == true) return false
    val blockageReason = control?.blockage?.reason
    if (blockageReason == "config_pending" || blockageReason == "send_waiting_for_config") return false
    if (capabilities?.supportsSteer != true) return false
    if (control != null) return control.activeTurn?.canSteer == true
    return status?.activeTurn != null && status.phase == NativeStatusPhase.BUSY && status.interaction == null
}

private fun canSteerPayload(
    text: String,
    attachmentMimes: List<String?>,
    attachmentPaths: List<String?>,
    fileContextLengths: List<Int>,
    sessionReferenceExcerptLengths: List<Int>?,
    sessionReferenceCount: Int,
    capabilities: NativeBackendCapabilities?,
    slash: NativeSlashCatalog?,
    allowEmptyText: Boolean,
): Boolean {
    if (capabilities?.supportsSteer != true) return false
    val trimmed = text.trim()
    if (trimmed.isEmpty() && !allowEmptyText) return false
    if (trimmed.isNotEmpty() && slashSubmission(text, slash, capabilities) != SlashSubmission.MESSAGE) return false

    val steer = capabilities.steerCapabilities
    val attachmentPolicy = steer?.attachments ?: "all"
    if (attachmentMimes.isNotEmpty()) {
        if (attachmentPolicy == "none") return false
        if (attachmentPolicy == "files" && attachmentMimes.any { it.isNullOrEmpty() || isImageMime(it) }) return false
    }

    val skillsAllowed = steer?.skills ?: true
    if (trimmed.isNotEmpty()) {
        if (!skillsAllowed) {
            if (text.trimStart().startsWith("/") || slashToken.containsMatchIn(text)) return false
        } else {
            val leading = leadingSlashToken.find(text)?.groupValues?.get(1)
            if (leading != null && isKnownCliCommand(leading, capabilities)) return false
        }
    }

    val maxChars = steer?.maxChars
    if (maxChars != null) {
        if (text.contains(STEER_CARRIER_OPEN) || text.contains(STEER_CARRIER_CLOSE)) return false
        var estimated = text.length
        for (len in fileContextLengths) estimated += len
        if (attachmentPolicy == "files") {
            for (path in attachmentPaths) {
                estimated += if (!path.isNullOrEmpty()) 2 + path.length else ATTACHMENT_PATH_OVERHEAD
            }
        }
        if (!sessionReferenceExcerptLengths.isNullOrEmpty()) {
            estimated += SESSION_REF_WRAPPER_OVERHEAD
            for (len in sessionReferenceExcerptLengths) estimated += SESSION_REF_ITEM_OVERHEAD + len
        } else if (sessionReferenceCount > 0) {
            estimated += SESSION_REF_WRAPPER_OVERHEAD + sessionReferenceCount * SESSION_REF_ITEM_OVERHEAD
        }
        if (estimated > maxChars) return false
    }
    return true
}

/**
 * Whether a live composer draft can steer the active turn.
 * An empty text draft stays eligible until an unsupported attachment or reference is added so the
 * steer placeholder remains accurate while typing begins.
 */
fun canSteerDraft(
    text: String,
    attachments: List<Attachment>,
    pendingAttachmentMimes: List<String>,
    references: List<PromptContextReference>,
    capabilities: NativeBackendCapabilities?,
    slash: NativeSlashCatalog? = null,
): Boolean {
    val fileRefs = references.fileReferences().orEmpty()
    val sessionRefs = references.sessionReferences().orEmpty()
    val mimes = buildList<String?>(attachments.size + pendingAttachmentMimes.size) {
        for (item in attachments) add(item.mimeType)
        for (mime in pendingAttachmentMimes) add(mime.ifEmpty { null })
    }
    val paths = buildList(attachments.size + pendingAttachmentMimes.size) {
        for (item in attachments) add(item.path)
        repeat(pendingAttachmentMimes.size) { add(null) }
    }
    val contextLengths = fileRefs.map { ref ->
        2 + ref.path.length + (ref.line?.let { 1 + it.toString().length } ?: 0)
    }
    return canSteerPayload(
        text = text,
        attachmentMimes = mimes,
        attachmentPaths = paths,
        fileContextLengths = contextLengths,
        sessionReferenceExcerptLengths = null,
        sessionReferenceCount = sessionRefs.size,
        capabilities = capabilities,
        slash = slash,
        allowEmptyText = true,
    )
}

/** Fallback check for a queued run when server `control.inbox[].actions` is absent. */
fun canSteerQueuedRun(
    run: Run,
    capabilities: NativeBackendCapabilities?,
    slash: NativeSlashCatalog? = null,
): Boolean {
    val input = run.native?.input ?: return false
    val snapshots = run.native?.contextSnapshots
    val contextLengths = input.context.map { ref ->
        2 + ref.path.length + (ref.line?.let { 1 + it.toString().length } ?: 0)
    }
    return canSteerPayload(
        text = input.text,
        attachmentMimes = List(input.attachmentIds.size) { null },
        attachmentPaths = List(input.attachmentIds.size) { null },
        fileContextLengths = contextLengths,
        sessionReferenceExcerptLengths = snapshots?.map { it.excerpt.length },
        sessionReferenceCount = input.references?.size ?: 0,
        capabilities = capabilities,
        slash = slash,
        allowEmptyText = false,
    )
}
