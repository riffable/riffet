package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import riffet.contracts.RiffetJson
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class RiffetApiTerminalsTest {
    private val jsonHeaders = headersOf(HttpHeaders.ContentType, ContentType.Application.Json.toString())

    @Test fun patchesTitleClearTitleAndAgentWritable() = runTest {
        val requests = mutableListOf<HttpRequestData>()
        val http = HttpClient(MockEngine { request ->
            requests += request
            respond(
                """{"id":"t1","projectId":"p1","title":"Shell","customTitle":"API","kind":"shell","state":"running","persistent":true,"epoch":1,"cols":80,"rows":24,"createdAt":"2026-12-18T00:00:00Z","agentWritable":true}""",
                headers = jsonHeaders,
            )
        }) { installRiffetClient() }
        try {
            val api = RiffetApi(http, "http://mac:8080")
            val renamed = api.patchTerminal("t/1", title = "API", agentWritable = true)
            assertEquals("API", renamed.customTitle)
            assertEquals(true, renamed.agentWritable)
            api.patchTerminal("t/1", clearTitle = true)

            assertEquals(HttpMethod.Patch, requests[0].method)
            assertEquals("/api/terminals/t%2F1", requests[0].url.encodedPath)
            val firstBody = RiffetJson.instance.parseToJsonElement((requests[0].body as TextContent).text).jsonObject
            assertEquals("API", firstBody["title"]?.jsonPrimitive?.content)
            assertTrue(firstBody["agentWritable"]?.jsonPrimitive?.boolean == true)

            val secondBody = RiffetJson.instance.parseToJsonElement((requests[1].body as TextContent).text).jsonObject
            assertEquals(JsonNull, secondBody["title"])
            assertFalse(secondBody.containsKey("agentWritable"))
        } finally { http.close() }
    }

    @Test fun signalsProcessesAndDecodesCounts() = runTest {
        val requests = mutableListOf<HttpRequestData>()
        val http = HttpClient(MockEngine { request ->
            requests += request
            if (request.method == HttpMethod.Get) respond(
                """{"terminalId":"term 1","alive":true,"rootPid":42,"totalRssBytes":1024,"processCount":1,"processes":[{"pid":42,"ppid":1,"pgid":42,"start":"start","name":"sh","rssBytes":1024,"elapsedSec":0.5}],"listeningPorts":[],"complete":true,"sampledAt":123}""",
                headers = jsonHeaders,
            ) else respond("""{"signaled":2,"failed":1,"targetPids":[101,102]}""", headers = jsonHeaders)
        }) { installRiffetClient() }
        try {
            val api = RiffetApi(http, "http://mac:8080").forServer("peer")
            assertEquals(42L, api.terminalProcesses("term 1").processes.single().pid)
            assertEquals("/api/servers/peer/terminals/term%201/processes", requests.single().url.encodedPath)
            val result = api.signalTerminal("term 1", signal = "SIGTERM", target = "tree")
            val seen = requests.single { it.method == HttpMethod.Post }
            assertEquals("/api/servers/peer/terminals/term%201/signal", seen.url.encodedPath)
            val body = RiffetJson.instance.parseToJsonElement((seen.body as TextContent).text).jsonObject
            assertEquals("SIGTERM", body["signal"]?.jsonPrimitive?.content)
            assertEquals("tree", body["target"]?.jsonPrimitive?.content)
            assertEquals(2, result.signaled)
            assertEquals(1, result.failed)
            assertEquals(listOf(101L, 102L), result.targetPids)
        } finally { http.close() }
    }

    @Test fun managesRecordingAndSnapshots() = runTest {
        val requests = mutableListOf<HttpRequestData>()
        val castBytes = "{\"version\":2}\n".encodeToByteArray()
        val http = HttpClient(MockEngine { request ->
            requests += request
            when {
                request.url.encodedPath.endsWith("/recording/download") -> respond(
                    content = castBytes,
                    headers = headersOf(
                        HttpHeaders.ContentType to listOf("application/x-asciicast"),
                        HttpHeaders.ContentLength to listOf(castBytes.size.toString()),
                    ),
                )
                request.url.encodedPath.endsWith("/recording") -> respond(
                    """{"active":${request.method != HttpMethod.Delete},"fileName":"shell.cast","bytesWritten":128,"eventsWritten":4}""",
                    headers = jsonHeaders,
                )
                request.url.encodedPath.endsWith("/snapshot") -> respond(
                    """{"terminalId":"t1","savedAt":"2026-12-18T00:00:00Z","cwd":"/tmp","cols":100,"rows":30,"bytes":512}""",
                    headers = jsonHeaders,
                )
                else -> error("Unexpected path ${request.url.encodedPath}")
            }
        }) { installRiffetClient() }
        try {
            val api = RiffetApi(http, "http://mac:8080")
            assertTrue(api.terminalRecording("t1").active)
            assertTrue(api.startTerminalRecording("t1").active)
            val stopped = api.stopTerminalRecording("t1")
            assertFalse(stopped.active)
            assertEquals("shell.cast", stopped.fileName)
            assertContentEquals(castBytes, api.downloadTerminalRecording("t1"))
            val saved = api.saveTerminalSnapshot("t1")
            assertEquals(512L, saved.bytes)
            assertEquals(100, api.terminalSnapshot("t1").cols)

            assertEquals(
                listOf(
                    HttpMethod.Get to "/api/terminals/t1/recording",
                    HttpMethod.Post to "/api/terminals/t1/recording",
                    HttpMethod.Delete to "/api/terminals/t1/recording",
                    HttpMethod.Get to "/api/terminals/t1/recording/download",
                    HttpMethod.Post to "/api/terminals/t1/snapshot",
                    HttpMethod.Get to "/api/terminals/t1/snapshot",
                ),
                requests.map { it.method to it.url.encodedPath },
            )
            assertFailsWith<RiffetNetworkException> {
                api.downloadTerminalRecording("t1", maxBytes = 4L)
            }
        } finally { http.close() }
    }
}
