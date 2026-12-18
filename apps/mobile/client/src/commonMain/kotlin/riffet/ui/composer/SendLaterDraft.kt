package riffet.ui.composer

import riffet.contracts.Attachment
import riffet.shared.PromptContextReference
import riffet.shared.RiffetApi
import riffet.shared.createFollowUp

/** One composer owns the ID until the server acknowledges this specific scheduled message. */
class SendLaterDraft {
    private data class Request(
        val sessionId: String, val prompt: String, val at: String, val timeZone: String,
        val attachmentIds: List<String>, val context: List<PromptContextReference>,
    )

    private var pending: Pair<Request, String>? = null

    @Throws(Exception::class)
    suspend fun schedule(
        api: RiffetApi, sessionId: String, prompt: String, at: String, timeZone: String,
        attachments: List<Attachment>, context: List<PromptContextReference>,
    ) {
        val request = Request(sessionId, prompt, at, timeZone, attachments.map { it.id }, context)
        val attempt = pending?.takeIf { it.first == request } ?: (request to newClientId())
        pending = attempt
        api.createFollowUp(sessionId, prompt, at, timeZone, attachments, context, attempt.second)
        if (pending === attempt) pending = null
    }
}
