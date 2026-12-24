package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import kotlinx.coroutines.test.runTest
import riffet.contracts.RiffetJson
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RevisionUndoTest {
    private val json = headersOf(HttpHeaders.ContentType, ContentType.Application.Json.toString())
    private val diff = """{"path":"dir/a #.txt","status":"modified","before":"a","after":"b","complete":true,"parentId":"parent","beforeRef":{"mode":"100644"},"afterRef":{"mode":"100644"}}"""
    private val latest = """{"revisions":[{"id":"newest","createdAt":"2026-12-21T00:00:00Z","sequence":7,"complete":true}]}"""
    private val preview = """{"before":"b","after":"a","mode":"100644","expectedHash":"old-hash","resultHash":"new-hash"}"""

    @Test
    fun previewAndSingleConfirmationStayOnTheServerThatSuppliedTheDiff() = runTest {
        val seen = mutableListOf<HttpRequestData>()
        val locator = ObjectServerLocator()
        locator.locateOne("project", "owner")
        HttpClient(MockEngine { req ->
            seen += req
            val payload = when (seen.size) {
                1 -> diff
                2 -> latest
                3 -> preview
                4 -> """{"checkpointId":"checkpoint","count":1,"recorded":true}"""
                else -> error("Unexpected retry")
            }
            respond(payload, HttpStatusCode.OK, json)
        }) { installRiffetClient() }.use { client ->
            val api = RiffetApi(client, "http://127.0.0.1:9", locator = locator)
            val inspection = api.inspectRevisionFile("project", "historical", null, "dir/a #.txt")
            assertTrue(inspection.canPreviewUndo)
            locator.locateOne("project", "other")
            val prepared = inspection.prepareUndo()
            locator.locateOne("project", null)
            assertEquals(true, assertNotNull(prepared.confirm()).recorded)
            assertFailsWith<IllegalStateException> { prepared.confirm() }
        }
        val base = "/api/servers/owner/projects/project/changes"
        assertEquals(listOf("$base/historical/diff", base, "$base/historical/undo", "$base/historical/undo"), seen.map { it.url.encodedPath })
        assertEquals("dir/a #.txt", seen[0].url.parameters["path"])
        assertEquals(listOf(HttpMethod.Get, HttpMethod.Get, HttpMethod.Post, HttpMethod.Post), seen.map { it.method })
        val previewRequest = body(seen[2])
        val confirmedRequest = body(seen[3])
        assertEquals("newest", previewRequest["currentId"]?.jsonPrimitive?.content)
        assertEquals("true", previewRequest["preview"]?.jsonPrimitive?.content)
        assertNull(previewRequest["requestId"])
        assertEquals("newest", confirmedRequest["currentId"]?.jsonPrimitive?.content)
        assertEquals("old-hash", confirmedRequest["expectedHash"]?.jsonPrimitive?.content)
        assertEquals("new-hash", confirmedRequest["resultHash"]?.jsonPrimitive?.content)
        assertNotNull(confirmedRequest["requestId"]?.jsonPrimitive?.content)
    }

    @Test
    fun versionComparisonHasNoUndoAndAnUnconfirmedResultIsNeverResent() = runTest {
        var requests = 0
        HttpClient(MockEngine {
            when (++requests) {
                1, 2 -> respond(diff, HttpStatusCode.OK, json)
                3 -> respond(latest, HttpStatusCode.OK, json)
                4 -> respond(preview, HttpStatusCode.OK, json)
                5 -> respond("""{"error":{"code":"UNAVAILABLE","message":"Connection lost"}}""", HttpStatusCode.ServiceUnavailable, json)
                else -> error("Unexpected retry")
            }
        }) { installRiffetClient() }.use { client ->
            val api = RiffetApi(client, "http://127.0.0.1:9")
            val comparison = api.inspectRevisionFile("project", "historical", "base", "dir/a #.txt")
            assertFalse(comparison.canPreviewUndo)
            assertFailsWith<IllegalStateException> { comparison.prepareUndo() }
            val prepared = api.inspectRevisionFile("project", "historical", null, "dir/a #.txt").prepareUndo()
            assertNull(prepared.confirm())
            assertFailsWith<IllegalStateException> { prepared.confirm() }
            assertEquals(5, requests)
        }
    }

    @Test
    fun pathHistoryAndVersionWritesUseTheProjectOwnerAndKeepTheUndoSelection() = runTest {
        val seen = mutableListOf<HttpRequestData>()
        val locator = ObjectServerLocator()
        locator.locateOne("project", "owner")
        HttpClient(MockEngine { request ->
            seen += request
            val payload = when (seen.size) {
                1 -> """{"headId":"head","revisions":[{"id":"older","createdAt":"2026-12-21T00:00:00Z","sequence":7,"complete":true}]}"""
                2 -> diff.dropLast(1) + ""","hunks":[{"beforeStart":0,"beforeEnd":1,"afterStart":0,"afterEnd":1}]}"""
                3 -> preview
                4 -> """{"checkpointId":"checkpoint","count":1,"recorded":true}"""
                5 -> """{"checkpointId":"checkpoint","skipped":["dir/a #.txt"]}"""
                6 -> """{"id":"copy","name":"Copy","cwd":"/tmp/copy","createdAt":"2026-12-21T00:00:00Z","updatedAt":"2026-12-21T00:00:00Z"}"""
                else -> error("Unexpected request")
            }
            respond(payload, HttpStatusCode.OK, json)
        }) { installRiffetClient() }.use { client ->
            val api = RiffetApi(client, "http://127.0.0.1:9", locator = locator)
            val path = "dir/a #.txt"
            val history = api.fileHistory("project", "cursor", path)
            val head = assertNotNull(history.headId)
            assertEquals("head", head)
            assertEquals("older", history.revisions.single().id)
            val versionDiff = api.revisionFileDiff("project", head, null, path)
            assertEquals(1, versionDiff.hunks?.single()?.afterEnd)
            val proposed = api.previewRevisionUndo("project", head, path, head, hunk = 0)
            assertEquals(true, api.applyRevisionUndo("project", head, path, head, proposed, "undo-request", hunk = 0).recorded)
            assertEquals(listOf(path), api.recoverRevisionUndo("project", "checkpoint").skipped)
            assertEquals("copy", api.createHistoryProject("project", "older", "copy-request").id)
            assertNull(locator.serverOf("copy"))
        }
        val base = "/api/servers/owner/projects/project/changes"
        assertEquals(listOf(base, "$base/head/diff", "$base/head/undo", "$base/head/undo", "$base/recover", "$base/older/project"),
            seen.map { it.url.encodedPath })
        assertEquals("dir/a #.txt", seen[0].url.parameters["path"])
        assertEquals("cursor", seen[0].url.parameters["cursor"])
        assertEquals("0", body(seen[2])["hunk"]?.jsonPrimitive?.content)
        val confirmed = body(seen[3])
        assertEquals("0", confirmed["hunk"]?.jsonPrimitive?.content)
        assertEquals("old-hash", confirmed["expectedHash"]?.jsonPrimitive?.content)
        assertEquals("new-hash", confirmed["resultHash"]?.jsonPrimitive?.content)
        assertEquals("undo-request", confirmed["requestId"]?.jsonPrimitive?.content)
        assertEquals("checkpoint", body(seen[4])["checkpointId"]?.jsonPrimitive?.content)
        assertEquals("copy-request", body(seen[5])["requestId"]?.jsonPrimitive?.content)
    }

    private fun body(request: HttpRequestData) =
        RiffetJson.instance.parseToJsonElement((request.body as TextContent).text).jsonObject
}
