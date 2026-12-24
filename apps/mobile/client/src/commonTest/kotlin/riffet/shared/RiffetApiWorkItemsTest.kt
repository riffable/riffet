package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockEngineConfig
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import riffet.contracts.WorkItemSummary
import riffet.ui.state.SessionStore
import kotlin.coroutines.EmptyCoroutineContext
import kotlin.test.Test
import kotlin.test.assertEquals

@OptIn(ExperimentalCoroutinesApi::class)
class RiffetApiWorkItemsTest {
    private val json = headersOf(HttpHeaders.ContentType, ContentType.Application.Json.toString())

    @Test
    fun convertSessionToWorkItemUsesSessionOwnerAndReturnsBothRecords() = runTest {
        val client = HttpClient(MockEngine { request ->
            assertEquals(HttpMethod.Post, request.method)
            assertEquals("/api/servers/peer/sessions/session%2F1/work-item", request.url.encodedPath)
            assertEquals("""{"workItemId":"new"}""", (request.body as TextContent).text)
            respond(
                """
                {
                  "session": {
                    "id":"session/1","projectId":"p","kind":"native","title":"Ship Android",
                    "tags":[],"state":"idle","mode":"agent","workItemId":"wi-1",
                    "createdAt":"2026-12-14T14:00:00.000Z","updatedAt":"2026-12-14T14:00:00.000Z"
                  },
                  "workItem": {"id":"wi-1","number":12,"title":"Ship Android","status":"todo"}
                }
                """.trimIndent(),
                HttpStatusCode.OK,
                json,
            )
        }) { installRiffetClient() }
        val api = RiffetApi(client, "http://127.0.0.1:9")
        api.locator.locateOne("session/1", "peer")

        try {
            val result = api.convertSessionToWorkItem("session/1")
            assertEquals("session/1", result.session.id)
            assertEquals("wi-1", result.session.workItemId)
            assertEquals(WorkItemSummary(id = "wi-1", number = 12, status = "todo"), result.workItem)
        } finally {
            client.close()
        }
    }

    @Test
    fun updateWorkItemStatusPatchesStatusAndFoldsIntoSessionStore() = runTest {
        val seen = mutableListOf<HttpRequestData>()
        val dispatcher = UnconfinedTestDispatcher(testScheduler)
        val client = HttpClient(MockEngine(MockEngineConfig().apply {
            this.dispatcher = dispatcher
            addHandler { request ->
                seen += request
                when (request.url.encodedPath) {
                    "/api/work-items/wi-1" -> respond(
                        """{"id":"wi-1","number":12,"title":"Ship Android","status":"review","updatedAt":"2026-12-14T14:00:00.000Z"}""",
                        HttpStatusCode.OK,
                        json,
                    )
                    else -> respond("{}", HttpStatusCode.NotFound, json)
                }
            }
        })) { installRiffetClient() }

        val api = RiffetApi(client, "http://127.0.0.1:9")
        val store = SessionStore(api, CoroutineScope(dispatcher), background = EmptyCoroutineContext)

        val updated = store.updateWorkItemStatus("wi-1", "review")
        assertEquals(WorkItemSummary(id = "wi-1", number = 12, status = "review"), updated)
        assertEquals(HttpMethod.Patch, seen.single().method)
        assertEquals("/api/work-items/wi-1", seen.single().url.encodedPath)
        assertEquals("""{"status":"review"}""", (seen.single().body as TextContent).text)
        assertEquals(listOf(WorkItemSummary(id = "wi-1", number = 12, status = "review")), store.list.value.workItems)
        client.close()
    }
}
