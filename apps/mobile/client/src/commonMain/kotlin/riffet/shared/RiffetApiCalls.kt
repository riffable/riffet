package riffet.shared

import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import kotlinx.serialization.Serializable
import riffet.contracts.AgentCall
import riffet.contracts.AgentCallListResponse
import riffet.contracts.LoadedExtensions
import riffet.contracts.MarkAnchor
import riffet.contracts.MarkQuote

/** Conditional result of `GET /api/sessions/:id/calls`: `calls == null` means HTTP 304 (unchanged). */
data class ConditionalAgentCalls(
    val calls: List<AgentCall>?,
    val etag: String?,
)

@Serializable
data class DiscussionCreateInput(
    val anchor: MarkAnchor,
    val quote: MarkQuote,
    val clientSessionId: String,
    val commandId: String,
    val text: String,
    val model: String? = null,
)

/**
 * `GET /api/sessions/:id/calls` with optional `If-None-Match` (docs/AGENT-CALLS.md §7).
 * Returns `calls = null` when the server answers 304 Not Modified.
 */
@Throws(Exception::class)
suspend fun RiffetApi.agentCalls(sessionId: String, etag: String? = null): ConditionalAgentCalls {
    val response = request(HttpMethod.Get, "/api/sessions/${sessionId.enc()}/calls", ifNoneMatch = etag)
    if (response.status == HttpStatusCode.NotModified) return ConditionalAgentCalls(null, etag)
    val payload = decodeDirect(response, AgentCallListResponse.serializer())
    return ConditionalAgentCalls(payload.calls, response.headers[HttpHeaders.ETag] ?: etag)
}

/** `POST /api/sessions/:id/discussions`: opens a side discussion anchored to an assistant answer. */
@Throws(Exception::class)
suspend fun RiffetApi.createDiscussion(sessionId: String, body: DiscussionCreateInput): NativeSessionCreateResult =
    post("/api/sessions/${sessionId.enc()}/discussions", wireBody(body)).decode()

/** `GET /api/backends/:id/loaded-extensions?sessionId=...` for live session MCP inspection (`/mcp`). */
@Throws(Exception::class)
suspend fun RiffetApi.loadedSessionExtensions(agentId: String, profileId: String?, sessionId: String): LoadedExtensions =
    get(
        "/api/backends/${agentId.enc()}/loaded-extensions",
        listOfNotNull(profileId?.let { "profileId" to it }, "sessionId" to sessionId),
        30_000,
    ).decode()
