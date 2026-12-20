package riffet.contracts

import kotlinx.serialization.Serializable

/*
 * Unified mail contracts mirroring `packages/contracts/src/mail.ts`.
 * `system`, `status`, `mode`, `risk` and folder/label ids stay strings so a value
 * added by a newer server cannot fail decoding on an older mobile client.
 */

@Serializable
data class MailProviderCapabilities(
    val threads: Boolean? = null,
    val labels: Boolean? = null,
    val customFolders: Boolean? = null,
    val serverSearch: Boolean? = null,
    val scheduledSend: Boolean? = null,
    val readReceipt: Boolean? = null,
    val recall: Boolean? = null,
    val templates: Boolean? = null,
    val aliases: Boolean? = null,
    val watch: Boolean? = null,
)

@Serializable
data class MailProviderHints(
    val setup: Map<String, String>? = null,
    val loginCommand: String? = null,
)

@Serializable
data class MailAccount(
    val id: String,
    val providerId: String,
    val providerTitle: Map<String, String> = emptyMap(),
    val email: String = "",
    val displayName: String? = null,
    /** `ready`, `login_required` or `unavailable`. */
    val status: String = "ready",
    val statusMessage: String? = null,
    val capabilities: MailProviderCapabilities = MailProviderCapabilities(),
    val hints: MailProviderHints? = null,
    val syncedAt: String? = null,
)

@Serializable
data class MailFolder(
    val id: String,
    val name: String,
    /** `inbox`, `sent`, `draft`, `archive`, `trash` or `spam`. */
    val system: String? = null,
    /** `important` or `other`. */
    val category: String? = null,
    val parentId: String? = null,
    val unreadCount: Int? = null,
    val totalCount: Int? = null,
)

@Serializable
data class MailLabel(
    val id: String,
    val name: String,
    val system: String? = null,
    val unreadCount: Int? = null,
)

@Serializable
data class MailParticipant(
    val name: String? = null,
    val email: String = "",
)

@Serializable
data class MailAttachmentMeta(
    val id: String,
    val filename: String,
    val mimeType: String? = null,
    val sizeBytes: Long? = null,
    val inline: Boolean? = null,
    val cid: String? = null,
)

@Serializable
data class MailMessageSummary(
    val id: String,
    val threadId: String? = null,
    val accountId: String = "",
    val folderId: String? = null,
    val from: MailParticipant = MailParticipant(),
    val to: List<MailParticipant> = emptyList(),
    val cc: List<MailParticipant>? = null,
    val subject: String = "",
    val snippet: String = "",
    val date: String = "",
    val unread: Boolean = false,
    val flagged: Boolean = false,
    val hasAttachments: Boolean = false,
    val labels: List<String> = emptyList(),
    /** `warning` or `danger`. */
    val risk: String? = null,
    val riskMessage: String? = null,
    val readReceiptRequested: Boolean? = null,
    val webUrl: String? = null,
)

@Serializable
data class MailMessage(
    val id: String,
    val threadId: String? = null,
    val accountId: String = "",
    val folderId: String? = null,
    val from: MailParticipant = MailParticipant(),
    val to: List<MailParticipant> = emptyList(),
    val cc: List<MailParticipant>? = null,
    val bcc: List<MailParticipant>? = null,
    val replyTo: List<MailParticipant>? = null,
    val subject: String = "",
    val snippet: String = "",
    val date: String = "",
    val unread: Boolean = false,
    val flagged: Boolean = false,
    val hasAttachments: Boolean = false,
    val labels: List<String> = emptyList(),
    val risk: String? = null,
    val riskMessage: String? = null,
    val readReceiptRequested: Boolean? = null,
    val webUrl: String? = null,
    val bodyText: String? = null,
    val bodyHtml: String? = null,
    val attachments: List<MailAttachmentMeta> = emptyList(),
    val inReplyTo: String? = null,
    val references: List<String>? = null,
)

@Serializable
data class MailThread(
    val id: String,
    val accountId: String = "",
    val subject: String = "",
    val messages: List<MailMessage> = emptyList(),
)

@Serializable
data class MailDraft(
    val id: String,
    val accountId: String = "",
    val threadId: String? = null,
    val replyToMessageId: String? = null,
    /** `new`, `reply`, `reply_all` or `forward`. */
    val mode: String? = null,
    val from: String? = null,
    val to: List<MailParticipant> = emptyList(),
    val cc: List<MailParticipant>? = null,
    val bcc: List<MailParticipant>? = null,
    val subject: String = "",
    val bodyText: String? = null,
    val bodyHtml: String? = null,
    val updatedAt: String? = null,
    val webUrl: String? = null,
    val attachments: List<MailAttachmentMeta>? = null,
)

@Serializable
data class MailDraftInput(
    val mode: String? = null,
    val replyToMessageId: String? = null,
    val from: String? = null,
    val to: List<String>? = null,
    val cc: List<String>? = null,
    val bcc: List<String>? = null,
    val subject: String? = null,
    val body: String? = null,
    val plainText: Boolean? = null,
    val requestReceipt: Boolean? = null,
)

@Serializable
data class MailListPage(
    val messages: List<MailMessageSummary> = emptyList(),
    val nextPageToken: String? = null,
    val hasMore: Boolean = false,
)

@Serializable
data class MailModifyInput(
    val messageIds: List<String>,
    val addLabels: List<String>? = null,
    val removeLabels: List<String>? = null,
    val moveToFolder: String? = null,
)

@Serializable
data class MailSendResult(
    val messageId: String? = null,
    val threadId: String? = null,
    val scheduledAt: String? = null,
    val status: String = "sent",
)

@Serializable
data class MailProviderInfo(
    val id: String,
    val title: Map<String, String> = emptyMap(),
    val pluginId: String = "",
    val capabilities: MailProviderCapabilities = MailProviderCapabilities(),
    val hints: MailProviderHints? = null,
)

@Serializable
data class MailState(
    val providers: List<MailProviderInfo> = emptyList(),
    val accounts: List<MailAccount> = emptyList(),
)

@Serializable
data class MailFoldersResponse(val folders: List<MailFolder> = emptyList())

@Serializable
data class MailLabelsResponse(val labels: List<MailLabel> = emptyList())

@Serializable
data class MailDraftsResponse(
    val drafts: List<MailDraft> = emptyList(),
    val nextPageToken: String? = null,
    val hasMore: Boolean = false,
)

data class MailListQuery(
    val folderId: String? = null,
    val labelId: String? = null,
    val query: String? = null,
    val from: List<String> = emptyList(),
    val unreadOnly: Boolean = false,
    val flaggedOnly: Boolean = false,
    val limit: Int = 30,
    val pageToken: String? = null,
)

/** Format a participant as `Name <email>` or `email`. */
fun MailParticipant.display(): String {
    val cleanName = name?.trim().orEmpty()
    val cleanEmail = email.trim()
    return when {
        cleanName.isNotEmpty() && cleanEmail.isNotEmpty() -> "$cleanName <$cleanEmail>"
        cleanName.isNotEmpty() -> cleanName
        else -> cleanEmail
    }
}

/** Short sender label for list rows: prefers display name, falling back to email. */
fun MailParticipant.shortName(): String = name?.trim()?.takeIf { it.isNotEmpty() } ?: email.trim()
