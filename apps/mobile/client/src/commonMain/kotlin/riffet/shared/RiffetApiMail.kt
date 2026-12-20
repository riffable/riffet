package riffet.shared

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import riffet.contracts.MailDraft
import riffet.contracts.MailDraftInput
import riffet.contracts.MailDraftsResponse
import riffet.contracts.MailFoldersResponse
import riffet.contracts.MailLabelsResponse
import riffet.contracts.MailListPage
import riffet.contracts.MailListQuery
import riffet.contracts.MailMessage
import riffet.contracts.MailModifyInput
import riffet.contracts.MailSendResult
import riffet.contracts.MailState
import riffet.contracts.MailThread

// RiffetApi endpoints — unified mail workbench (`/api/mail`). Class B: stays on the owning server.

@Throws(Exception::class)
suspend fun RiffetApi.mailState(): MailState = get("/api/mail").decode()

@Throws(Exception::class)
suspend fun RiffetApi.mailFolders(accountId: String): MailFoldersResponse =
    get("/api/mail/accounts/${accountId.enc()}/folders").decode()

@Throws(Exception::class)
suspend fun RiffetApi.mailLabels(accountId: String): MailLabelsResponse =
    get("/api/mail/accounts/${accountId.enc()}/labels").decode()

@Throws(Exception::class)
suspend fun RiffetApi.mailMessages(accountId: String, query: MailListQuery = MailListQuery()): MailListPage =
    get("/api/mail/accounts/${accountId.enc()}/messages", query.pairs()).decode()

@Throws(Exception::class)
suspend fun RiffetApi.mailMessage(accountId: String, messageId: String, html: Boolean = true): MailMessage =
    get("/api/mail/accounts/${accountId.enc()}/messages/${messageId.enc()}", listOf("html" to if (html) "1" else "0")).decode()

@Throws(Exception::class)
suspend fun RiffetApi.mailThread(accountId: String, threadId: String, html: Boolean = true): MailThread =
    get("/api/mail/accounts/${accountId.enc()}/threads/${threadId.enc()}", listOf("html" to if (html) "1" else "0")).decode()

@Throws(Exception::class)
suspend fun RiffetApi.mailDrafts(accountId: String, limit: Int = 30, pageToken: String? = null): MailDraftsResponse =
    get(
        "/api/mail/accounts/${accountId.enc()}/drafts",
        buildList {
            add("limit" to limit.toString())
            pageToken?.takeIf { it.isNotBlank() }?.let { add("pageToken" to it) }
        },
    ).decode()

@Throws(Exception::class)
suspend fun RiffetApi.createMailDraft(accountId: String, input: MailDraftInput): MailDraft =
    post("/api/mail/accounts/${accountId.enc()}/drafts", wireBody(input)).decode()

@Throws(Exception::class)
suspend fun RiffetApi.updateMailDraft(accountId: String, draftId: String, input: MailDraftInput): MailDraft =
    patch("/api/mail/accounts/${accountId.enc()}/drafts/${draftId.enc()}", wireBody(input)).decode()

@Throws(Exception::class)
suspend fun RiffetApi.deleteMailDraft(accountId: String, draftId: String) {
    delete("/api/mail/accounts/${accountId.enc()}/drafts/${draftId.enc()}").discard()
}

@Throws(Exception::class)
suspend fun RiffetApi.modifyMailMessages(accountId: String, input: MailModifyInput) {
    post("/api/mail/accounts/${accountId.enc()}/messages/modify", wireBody(input)).discard()
}

@Throws(Exception::class)
suspend fun RiffetApi.trashMailMessages(accountId: String, messageIds: List<String>, confirmed: Boolean = true) {
    post(
        "/api/mail/accounts/${accountId.enc()}/messages/trash",
        buildJsonObject {
            put("messageIds", JsonArray(messageIds.map(::JsonPrimitive)))
            put("confirmed", confirmed)
        },
    ).discard()
}

@Throws(Exception::class)
suspend fun RiffetApi.sendMailDraft(accountId: String, draftId: String, confirmed: Boolean = true, sendTime: String? = null): MailSendResult =
    post(
        "/api/mail/accounts/${accountId.enc()}/drafts/${draftId.enc()}/send",
        buildJsonObject {
            put("confirmed", confirmed)
            sendTime?.takeIf { it.isNotBlank() }?.let { put("sendTime", it) }
        },
    ).decode()

@Throws(Exception::class)
suspend fun RiffetApi.respondMailReceipt(accountId: String, messageId: String, action: String, confirmed: Boolean = true) {
    post(
        "/api/mail/accounts/${accountId.enc()}/messages/${messageId.enc()}/receipt",
        buildJsonObject {
            put("action", action)
            put("confirmed", confirmed)
        },
    ).discard()
}

private fun MailListQuery.pairs(): List<Pair<String, String>> = buildList {
    folderId?.takeIf { it.isNotBlank() }?.let { add("folderId" to it) }
    labelId?.takeIf { it.isNotBlank() }?.let { add("labelId" to it) }
    query?.trim()?.takeIf { it.isNotEmpty() }?.let { add("query" to it) }
    if (from.isNotEmpty()) add("from" to from.joinToString(","))
    if (unreadOnly) add("unreadOnly" to "1")
    if (flaggedOnly) add("flaggedOnly" to "1")
    add("limit" to limit.toString())
    pageToken?.takeIf { it.isNotBlank() }?.let { add("pageToken" to it) }
}
