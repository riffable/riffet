package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import io.ktor.sse.ServerSentEvent
import kotlinx.coroutines.test.runTest
import riffet.contracts.AgentIds
import riffet.contracts.AgentMention
import riffet.contracts.RoomSendRequest
import riffet.contracts.RoomStreamEvent
import riffet.contracts.RoomTurnStatus
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull

class RoomStreamDecodeTest {
    @Test
    fun decodesSnapshotTurnParticipantAndSkipsHeartbeatOrMalformedFrames() {
        val snapshotFrame = ServerSentEvent(
            event = "snapshot",
            data = """{"type":"snapshot","snapshot":{"participants":[],"turns":[]}}""",
        )
        val snapshot = assertIs<RoomStreamEvent.Snapshot>(decodeRoomStreamFrame(snapshotFrame))
        assertEquals(0, snapshot.snapshot.turns.size)

        val turnFrame = ServerSentEvent(
            event = "turn",
            data = """
                {
                  "type": "turn",
                  "turn": {
                    "id": "t1",
                    "roomSessionId": "r1",
                    "messageId": "m1",
                    "participantId": "p1",
                    "seatSessionId": "s1",
                    "seatRunId": "run1",
                    "backendId": "codex",
                    "speakerLabel": "Codex",
                    "userText": "@Codex check",
                    "userPrompt": "check",
                    "status": "running",
                    "createdAt": "2026-12-19T10:00:00Z"
                  }
                }
            """.trimIndent(),
        )
        val turn = assertIs<RoomStreamEvent.Turn>(decodeRoomStreamFrame(turnFrame))
        assertEquals("t1", turn.turn.id)
        assertEquals(RoomTurnStatus.RUNNING, turn.turn.status)

        val unknownFrame = ServerSentEvent(
            event = "reaction",
            data = """{"type":"reaction","emoji":"ok"}""",
        )
        val unknown = assertIs<RoomStreamEvent.Unknown>(decodeRoomStreamFrame(unknownFrame))
        assertEquals("reaction", unknown.type)

        assertNull(decodeRoomStreamFrame(ServerSentEvent(comments = "ping")))
        assertNull(decodeRoomStreamFrame(ServerSentEvent(event = "turn", data = "{broken")))
    }

    @Test
    fun preservesPluginAgentBackendIdInRoomAndCallsResponses() = runTest {
        val pluginBackend = "plugin.foo/agent"
        val jsonHeaders = headersOf(HttpHeaders.ContentType, ContentType.Application.Json.toString())
        val participantJson = """{"id":"p1","roomSessionId":"r1","seatSessionId":"s1","role":"guest","backendId":"$pluginBackend","label":"Foo"}"""
        val turnJson = """{"id":"t1","roomSessionId":"r1","messageId":"m1","participantId":"p1","seatSessionId":"s1","seatRunId":"run1","backendId":"$pluginBackend","speakerLabel":"Foo","userText":"@Foo hi","userPrompt":"hi","status":"running","createdAt":"2026-12-19T10:00:00Z"}"""
        val callsJson = """{"calls":[{"id":"c1","callerSessionId":"r1","backendId":"$pluginBackend","title":"Check","state":"working"}]}"""

        val http = HttpClient(MockEngine { request ->
            val body = when (request.url.encodedPath) {
                "/api/sessions/r1/room" -> """{"participants":[$participantJson],"turns":[$turnJson]}"""
                "/api/sessions/r1/room/send" -> """{"turns":[$turnJson]}"""
                "/api/sessions/r1/room/turns/t1/cancel" -> """{"turn":$turnJson}"""
                "/api/sessions/r1/calls" -> callsJson
                else -> error("unexpected path: ${request.url.encodedPath}")
            }
            respond(body, HttpStatusCode.OK, jsonHeaders)
        }) { installRiffetClient() }
        try {
            val config = RiffetClientConfig(features = listOf(AgentIds.PLUGIN_AGENTS_FEATURE))
            val api = RiffetApi(http, "http://127.0.0.1:9", config = config)

            val snapshot = api.sessionRoom("r1")
            assertEquals(pluginBackend, snapshot.participants.single().backendId)
            assertEquals(pluginBackend, snapshot.turns.single().backendId)

            val sent = api.sendRoomMessage(
                "r1",
                RoomSendRequest(
                    commandId = "cmd-1",
                    text = "hi",
                    targets = listOf(AgentMention(backendId = pluginBackend)),
                ),
            )
            assertEquals(pluginBackend, sent.turns.single().backendId)

            val cancelled = api.cancelRoomTurn("r1", "t1")
            assertEquals(pluginBackend, cancelled?.backendId)

            val calls = api.agentCalls("r1")
            assertEquals(pluginBackend, calls.calls?.single()?.backendId)
        } finally {
            http.close()
        }
    }
}
