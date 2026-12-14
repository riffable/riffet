package riffet.shared

import io.ktor.client.plugins.websocket.DefaultClientWebSocketSession
import io.ktor.client.plugins.websocket.webSocket
import io.ktor.client.request.header
import io.ktor.http.HttpHeaders
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import riffet.contracts.TerminalAppearance
import riffet.contracts.TERMINAL_NO_REPLIES_PROTOCOL
import riffet.contracts.TerminalCommandBlock
import riffet.contracts.TerminalInfo
import riffet.contracts.TerminalProcessSummary
import riffet.contracts.TerminalScrollbackRange
import riffet.contracts.TerminalSearchResult

// RiffetApi endpoints — terminals: shells and the live socket. Transport and auth rules: see RiffetApi.kt.

@Throws(Exception::class)
suspend fun RiffetApi.terminal(id: String): TerminalInfo = get("/api/terminals/${id.enc()}").decode()

@Throws(Exception::class)
suspend fun RiffetApi.patchTerminal(
    id: String, title: String? = null, clearTitle: Boolean = false, agentWritable: Boolean? = null,
): TerminalInfo = patch("/api/terminals/${id.enc()}", buildJsonObject {
    if (clearTitle) put("title", JsonNull)
    else title?.let { put("title", it) }
    agentWritable?.let { put("agentWritable", it) }
}).decode()

@Throws(Exception::class)
suspend fun RiffetApi.searchTerminal(id: String, query: String, maxMatches: Int? = null): TerminalSearchResult =
    get("/api/terminals/${id.enc()}/search", buildList {
        add("q" to query)
        maxMatches?.let { add("maxMatches" to it.toString()) }
    }).decode()

@Throws(Exception::class)
suspend fun RiffetApi.readTerminalScrollback(
    id: String, startRow: Int = 0, rowCount: Int = 200, mode: String = "plain", unwrap: Boolean = true,
): TerminalScrollbackRange = get("/api/terminals/${id.enc()}/scrollback", listOf(
    "startRow" to startRow.toString(),
    "rowCount" to rowCount.toString(),
    "mode" to mode,
    "unwrap" to unwrap.toString(),
)).decode()

@Serializable
private data class TerminalCommandsResponse(val blocks: List<TerminalCommandBlock>)

@Throws(Exception::class)
suspend fun RiffetApi.listTerminalCommands(id: String, limit: Int? = null): List<TerminalCommandBlock> =
    get("/api/terminals/${id.enc()}/commands", limit?.let { listOf("limit" to it.toString()) }.orEmpty())
        .decode<TerminalCommandsResponse>().blocks

@Throws(Exception::class)
suspend fun RiffetApi.terminalProcesses(id: String): TerminalProcessSummary =
    get("/api/terminals/${id.enc()}/processes").decode()

@Throws(Exception::class)
suspend fun RiffetApi.signalTerminal(id: String, signal: String, target: String) {
    post("/api/terminals/${id.enc()}/signal", buildJsonObject {
        put("signal", signal)
        put("target", target)
    })
}

/** A new persistent shell in the project's directory. */
@Throws(Exception::class)
suspend fun RiffetApi.createShellTerminal(projectId: String, title: String? = null): TerminalInfo =
    createShellTerminal(projectId = projectId, title = title, profileId = null, cwd = null)

/** A new persistent shell launched with an optional server profile or starting working directory. */
@Throws(Exception::class)
suspend fun RiffetApi.createShellTerminal(
    projectId: String,
    title: String?,
    profileId: String?,
    cwd: String?,
): TerminalInfo {
    val target = targetServerId ?: locator.serverOf(projectId)
    return forServer(target).post("/api/terminals", buildJsonObject {
        put("projectId", projectId)
        put("kind", "shell")
        title?.let { put("title", it) }
        profileId?.let { put("profileId", it) }
        cwd?.let { put("cwd", it) }
    }).decode<TerminalInfo>().also { locator.locateOne(it.id, target) }
}

/** This device's theme for the pane; the server may answer with a relaunched terminal of the same conversation. */
@Throws(Exception::class)
suspend fun RiffetApi.setTerminalAppearance(id: String, appearance: TerminalAppearance): TerminalInfo =
    post("/api/terminals/${id.enc()}/appearance", buildJsonObject {
        put("foreground", appearance.foreground)
        put("background", appearance.background)
    }).decode()

/** Stops the terminal's process; the server keeps the record as `exited`. */
@Throws(Exception::class)
suspend fun RiffetApi.closeTerminal(id: String): TerminalInfo = delete("/api/terminals/${id.enc()}").decode()

/** SIGINT to the pane's process, as the web's 中断 button does. */
@Throws(Exception::class)
suspend fun RiffetApi.interruptTerminal(id: String): TerminalInfo = post("/api/terminals/${id.enc()}/interrupt").decode()

/**
 * `WS /api/terminals/:id/ws` with the device token. Requests protocol 5 (protocol 4 binary data
 * frames plus host-only terminal query replies) while remaining compatible with protocol 3/4
 * servers; [block] runs for the life of the socket.
 */
@Throws(Exception::class)
suspend fun RiffetApi.terminalSocket(id: String, block: suspend DefaultClientWebSocketSession.() -> Unit) =
    terminalSocket(id, streamMode = "sync_paced", block = block)

@Throws(Exception::class)
suspend fun RiffetApi.terminalSocket(
    id: String,
    streamMode: String = "sync_paced",
    maxScrollbackRows: Int? = null,
    block: suspend DefaultClientWebSocketSession.() -> Unit,
) {
    val token = readToken()
    val socketUrl = baseUrl.replaceFirst(Regex("^http"), "ws") + resolvePath("/api/terminals/${id.enc()}/ws") + "?protocol=$TERMINAL_NO_REPLIES_PROTOCOL"
    http.webSocket(socketUrl, request = {
        url.parameters.append("streamMode", streamMode)
        maxScrollbackRows?.let { url.parameters.append("maxScrollbackRows", it.toString()) }
        if (!token.isNullOrEmpty()) header(HttpHeaders.Authorization, "Bearer $token")
        if (config.features.isNotEmpty()) header(FeaturesHeader, config.features.joinToString(","))
        pluginCapabilities(config)
    }) { block() }
}

@Throws(Exception::class)
suspend fun RiffetApi.terminals(): List<TerminalInfo> = get("/api/terminals").decode<List<TerminalInfo>>().also { terminals ->
    targetServerId?.let { locator.locate(terminals.map { terminal -> terminal.id }, it) }
}

/** [sessionsIfChanged] for `GET /api/terminals`. */
@Throws(Exception::class)
suspend fun RiffetApi.terminalsIfChanged(etag: String?): ConditionalList<TerminalInfo> = conditionalList("/api/terminals", etag)

/** Receipt for a terminal paste. Unknown must never be retried automatically. */
@Serializable
data class TerminalPasteReceipt(val requestId: String, val status: String)

@Throws(Exception::class)
suspend fun RiffetApi.pasteTerminalAttachments(
    id: String, clientId: String, epoch: Long, requestId: String, attachmentIds: List<String>, text: String? = null,
): TerminalPasteReceipt = post("/api/terminals/${id.enc()}/paste-attachments", buildJsonObject {
    put("clientId", clientId)
    put("epoch", epoch)
    put("requestId", requestId)
    text?.let { put("text", it) }
    put("attachmentIds", kotlinx.serialization.json.JsonArray(attachmentIds.map { kotlinx.serialization.json.JsonPrimitive(it) }))
}).decode()
