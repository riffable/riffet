package riffet.contracts

import kotlinx.serialization.Serializable

/**
 * A question any conversation asked the owner with `ask_user` (docs/TASK-BOARD.md §7), outside a task:
 * the inbox's 要你回答 lists it, and the answer goes to that conversation as its next message.
 */
@Serializable
data class SessionQuestion(
    val id: String,
    val sessionId: String,
    val text: String,
    /** Choices the agent offered; the owner may still answer in their own words. */
    val options: List<String>? = null,
    val at: String,
    /** Who asked: the team member, else the conversation's title. */
    val senderName: String? = null,
)

/** `GET /api/inbox/questions`. */
@Serializable
data class SessionQuestionList(
    val questions: List<SessionQuestion> = emptyList(),
)

/** `POST /api/inbox/questions/:id/answer`. */
@Serializable
data class SessionQuestionAnswerRequest(
    val text: String,
    val commandId: String,
)

@Serializable
data class SessionQuestionAnswerResponse(
    val question: SessionQuestion,
)

/** `GET /api/inbox/notices`. */
@Serializable
data class InboxNoticeList(
    val notices: List<RiffetNotice> = emptyList(),
)

/** `POST /api/inbox/notices/:id/read`. */
@Serializable
data class InboxNoticeResponse(
    val notice: RiffetNotice,
)

/** `POST /api/inbox/notices/read-session`. */
@Serializable
data class InboxNoticeReadSessionRequest(
    val sessionId: String,
    val includeWaiting: Boolean = false,
)

/** `POST /api/inbox/notices/read-all` and `POST /api/inbox/notices/read-session`. */
@Serializable
data class InboxReadCountResponse(
    val count: Int = 0,
)
