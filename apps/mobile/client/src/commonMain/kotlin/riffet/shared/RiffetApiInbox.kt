package riffet.shared

import riffet.contracts.InboxNoticeList
import riffet.contracts.InboxNoticeReadSessionRequest
import riffet.contracts.InboxNoticeResponse
import riffet.contracts.InboxReadCountResponse
import riffet.contracts.RiffetNotice
import riffet.contracts.SessionQuestion
import riffet.contracts.SessionQuestionAnswerRequest
import riffet.contracts.SessionQuestionAnswerResponse
import riffet.contracts.SessionQuestionList

/** Open `ask_user` questions waiting for the owner (`GET /api/inbox/questions`). */
@Throws(Exception::class)
suspend fun RiffetApi.inboxQuestions(): List<SessionQuestion> =
    get("/api/inbox/questions").decode<SessionQuestionList>().questions

/** Sends the owner's answer to an open `ask_user` question (`POST /api/inbox/questions/:id/answer`). */
@Throws(Exception::class)
suspend fun RiffetApi.answerInboxQuestion(id: String, text: String, commandId: String): SessionQuestion =
    post(
        "/api/inbox/questions/${id.enc()}/answer",
        wireBody(SessionQuestionAnswerRequest(text = text, commandId = commandId)),
    ).decode<SessionQuestionAnswerResponse>().question

/** Dismisses an open `ask_user` question (`DELETE /api/inbox/questions/:id`). */
@Throws(Exception::class)
suspend fun RiffetApi.dismissInboxQuestion(id: String) {
    delete("/api/inbox/questions/${id.enc()}").discard()
}

/** Explicit user-facing notices (`GET /api/inbox/notices`), newest first. */
@Throws(Exception::class)
suspend fun RiffetApi.inboxNotices(): List<RiffetNotice> =
    get("/api/inbox/notices").decode<InboxNoticeList>().notices

/** Marks one notice read (`POST /api/inbox/notices/:id/read`). */
@Throws(Exception::class)
suspend fun RiffetApi.markInboxNoticeRead(id: String): RiffetNotice =
    post("/api/inbox/notices/${id.enc()}/read").decode<InboxNoticeResponse>().notice

/** Marks every notice read (`POST /api/inbox/notices/read-all`). */
@Throws(Exception::class)
suspend fun RiffetApi.markAllInboxNoticesRead(): Int =
    post("/api/inbox/notices/read-all").decode<InboxReadCountResponse>().count

/** Marks notices belonging to [sessionId] read (`POST /api/inbox/notices/read-session`). */
@Throws(Exception::class)
suspend fun RiffetApi.markSessionInboxNoticesRead(sessionId: String, includeWaiting: Boolean = false): Int =
    post(
        "/api/inbox/notices/read-session",
        wireBody(InboxNoticeReadSessionRequest(sessionId = sessionId, includeWaiting = includeWaiting)),
    ).decode<InboxReadCountResponse>().count

/** Removes one notice (`DELETE /api/inbox/notices/:id`). */
@Throws(Exception::class)
suspend fun RiffetApi.deleteInboxNotice(id: String) {
    delete("/api/inbox/notices/${id.enc()}").discard()
}
