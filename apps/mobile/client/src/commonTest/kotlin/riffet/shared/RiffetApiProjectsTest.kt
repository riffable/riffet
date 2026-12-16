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
import io.ktor.utils.io.toByteArray
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import riffet.contracts.FILE_BUDGET_ATTACHMENT_CHUNK_BYTES
import riffet.ui.composer.UploadableFile
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.assertFailsWith

@OptIn(ExperimentalCoroutinesApi::class)

/**
 * The project/directory endpoints the phone needs to bind a directory nobody registered before.
 * The web already had these; this pins the wire shapes the mobile client now sends, because a typo
 * in a JSON key here fails at runtime on a phone, not at compile time.
 */
class RiffetApiProjectsTest {

    private val jsonHeaders = headersOf(io.ktor.http.HttpHeaders.ContentType, ContentType.Application.Json.toString())

    @Test
    fun mediaRangesUseTheProjectServerAndReturnThePartialBody() = runTest {
        val engine = MockEngine { request ->
            assertEquals("/api/servers/peer/projects/project/file/raw", request.url.encodedPath)
            assertEquals("/files/clip.mp4", request.url.parameters["path"])
            assertEquals("bytes=2-5", request.headers[HttpHeaders.Range])
            assertEquals("Bearer token", request.headers[HttpHeaders.Authorization])
            respond("data", HttpStatusCode.PartialContent, headersOf(
                HttpHeaders.ContentRange to listOf("bytes 2-5/10"), HttpHeaders.ContentType to listOf("video/mp4"),
            ))
        }
        val client = HttpClient(engine) { installRiffetClient() }
        try {
            val locator = ObjectServerLocator().apply { locateOne("project", "peer") }
            val api = RiffetApi(client, "http://127.0.0.1:9", tokenProvider = { "token" }, locator = locator)
            api.streamPreviewMedia("project", "/files/clip.mp4", "bytes=2-5") { response ->
                assertEquals(HttpStatusCode.PartialContent.value, response.status)
                assertEquals("bytes 2-5/10", response.headers[HttpHeaders.ContentRange])
                assertEquals("data", response.body.toByteArray().decodeToString())
            }
        } finally {
            client.close()
        }
    }

    private fun bodyOf(request: HttpRequestData): String = (request.body as TextContent).text

    private fun project(id: String = "p1", cwd: String = "/tmp/one", archivedAt: String? = null): String =
        """{"id":"$id","name":"one","cwd":"$cwd","createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z"${archivedAt?.let { ""","archivedAt":"$it"""" } ?: ""}}"""

    private class Video(override val size: Long) : UploadableFile {
        override val name = "片 +.mp4"
        override val mimeType = "video/mp4"
        var read = 0L
        override fun readChunk(offset: Long, count: Int): ByteArray {
            check(offset == read && count <= FILE_BUDGET_ATTACHMENT_CHUNK_BYTES)
            read += count
            return ByteArray(count)
        }
    }

    @Test
    fun uploadPinsThePeerUntilTheFinalAcknowledgementOrAbort() = runTest {
        val chunk = FILE_BUDGET_ATTACHMENT_CHUNK_BYTES
        val video = Video(chunk + 1)
        // Pin the mock engine and every decode hop to this test scheduler so the abort's
        // withTimeout(3s) cannot be advanced by a different clock and request records never
        // race across dispatchers.
        val dispatcher = UnconfinedTestDispatcher(testScheduler)
        val seen = mutableListOf<HttpRequestData>()
        val seenLock = Mutex()
        // Deterministic barrier: the abort request is published by the handler itself, so the
        // assertion waits on the event instead of guessing `seen.last()` after the failure.
        val abortRequest = CompletableDeferred<HttpRequestData>()
        val locator = ObjectServerLocator()
        locator.locateOne("proj", "peer")
        val engine = MockEngine(MockEngineConfig().apply {
            this.dispatcher = dispatcher
            addHandler { request ->
                seenLock.withLock { seen += request }
                locator.forgetServer("peer")
                when {
                    request.headers["X-Riffet-Upload-Abort"] == "1" -> {
                        abortRequest.complete(request)
                        respond("", HttpStatusCode.NoContent)
                    }
                    request.headers["X-Riffet-Upload-Offset"] == "0" -> respond("""{"offset":$chunk}""")
                    else -> respond("""{"id":"a","name":"clip","path":"clip","size":${video.size},"mimeType":"video/mp4"}""")
                }
            }
        })
        val client = HttpClient(engine) { installRiffetClient() }
        val api = RiffetApi(client, "http://127.0.0.1:9", locator = locator, parseContext = dispatcher)
        try {
            val progress = mutableListOf<Long>()
            val attachment = api.uploadFile(video, "proj") { progress += it }
            assertEquals(listOf(chunk, video.size), progress)
            assertEquals("peer", api.serverOf(attachment.id))
            val firstUpload = seenLock.withLock { seen.toList() }
            assertEquals(listOf(chunk, 1L), firstUpload.map { it.body.contentLength })
            assertEquals("%E7%89%87%20%2B.mp4", firstUpload.first().headers["X-Riffet-File-Name"])
            locator.locateOne("proj", "peer")
            val cancelled = Video(chunk + 1)
            assertFailsWith<CancellationException> {
                api.uploadFile(cancelled, "proj") { throw CancellationException("cancel") }
            }
            val abort = abortRequest.await()
            assertEquals(chunk, cancelled.read)
            assertEquals("1", abort.headers["X-Riffet-Upload-Abort"])
            val all = seenLock.withLock { seen.toList() }
            assertEquals(4, all.size)
            assertTrue(all.all { it.url.encodedPath == "/api/servers/peer/projects/proj/attachments" })
            val ids = all.map { it.headers["X-Riffet-Upload-Id"] }
            assertEquals(ids[0], ids[1])
            assertEquals(ids[2], ids[3])
            assertTrue(ids[0] != ids[2])
        } finally {
            client.close()
        }
    }

    @Test
    fun aWrongFinalSizeAbortsWithoutPublishingTheAttachment() = runTest {
        val dispatcher = UnconfinedTestDispatcher(testScheduler)
        val seen = mutableListOf<HttpRequestData>()
        val seenLock = Mutex()
        val abortRequest = CompletableDeferred<HttpRequestData>()
        val engine = MockEngine(MockEngineConfig().apply {
            this.dispatcher = dispatcher
            addHandler { request ->
                val count = seenLock.withLock {
                    seen += request
                    seen.size
                }
                if (request.headers["X-Riffet-Upload-Abort"] == "1") {
                    abortRequest.complete(request)
                    respond("", HttpStatusCode.NoContent)
                } else if (count == 1) {
                    respond("""{"id":"a","name":"clip","path":"clip","size":1,"mimeType":"video/mp4"}""")
                } else respond("", HttpStatusCode.NoContent)
            }
        })
        val client = HttpClient(engine) { installRiffetClient() }
        try {
            val api = RiffetApi(client, "http://127.0.0.1:9", targetServerId = "peer", parseContext = dispatcher)
            assertFailsWith<IllegalStateException> { api.uploadFile(Video(0), null) { throw AssertionError() } }
            val abort = abortRequest.await()
            val snapshot = seenLock.withLock { seen.toList() }
            assertEquals(0L, snapshot.first().body.contentLength)
            assertEquals("1", abort.headers["X-Riffet-Upload-Abort"])
            assertEquals(null, api.serverOf("a"))
        } finally {
            client.close()
        }
    }

    @Test
    fun unsupportedBinaryUploadFallsBackToInlineOnceWithoutReopeningTheFile() = runTest {
        val seen = mutableListOf<HttpRequestData>()
        val engine = MockEngine { request ->
            seen += request
            if (seen.size == 1) respond("", HttpStatusCode.UnsupportedMediaType)
            else respond("""{"id":"a","name":"clip","path":"clip","size":3,"mimeType":"video/mp4"}""")
        }
        val client = HttpClient(engine) { installRiffetClient() }
        try {
            val api = RiffetApi(client, "http://127.0.0.1:9")
            api.uploadFile(Video(3), null) {}
            assertEquals(2, seen.size)
            assertTrue(seen.all { it.url.encodedPath == "/api/attachments" })
            assertTrue(bodyOf(seen.last()).contains(""""dataBase64":"AAAA""""))
        } finally {
            client.close()
        }
    }

    @Test
    fun createProjectPostsTheDirectoryAndDecodesTheProject() = runTest {
        val seen = mutableListOf<HttpRequestData>()
        val engine = MockEngine { request ->
            seen += request
            respond(project(), HttpStatusCode.OK, jsonHeaders)
        }
        val client = HttpClient(engine) { installRiffetClient() }
        val api = RiffetApi(client, "http://127.0.0.1:9")

        val created = api.createProject(cwd = "/home/ana/workspace")

        val request = seen.single()
        assertEquals(HttpMethod.Post, request.method)
        assertEquals("/api/projects", request.url.encodedPath)
        assertEquals("""{"cwd":"/home/ana/workspace"}""", bodyOf(request))
        assertEquals("one", created.name)
        assertEquals("/tmp/one", created.cwd)
        client.close()
    }

    @Test
    fun createProjectCarriesAnExplicitNameAndUpdateProjectRestoresIt() = runTest {
        val seen = mutableListOf<HttpRequestData>()
        val engine = MockEngine { request ->
            seen += request
            respond(
                if (request.method == HttpMethod.Patch) project(archivedAt = null) else project(archivedAt = "2026-02-02T00:00:00.000Z"),
                HttpStatusCode.OK,
                jsonHeaders,
            )
        }
        val client = HttpClient(engine) { installRiffetClient() }
        val api = RiffetApi(client, "http://127.0.0.1:9")

        val archived = api.createProject(cwd = "/tmp/one", name = "One")
        assertEquals("2026-02-02T00:00:00.000Z", archived.archivedAt)
        assertEquals("""{"cwd":"/tmp/one","name":"One"}""", bodyOf(seen[0]))

        val restored = api.updateProject(archived.id, archived = false)
        val patch = seen[1]
        assertEquals(HttpMethod.Patch, patch.method)
        assertEquals("/api/projects/p1", patch.url.encodedPath)
        assertEquals("""{"archived":false}""", bodyOf(patch))
        assertEquals(null, restored.archivedAt)

        api.updateProject(archived.id, name = null, tags = null, archived = null, pinned = true)
        assertEquals("""{"pinned":true}""", bodyOf(seen[2]))
        client.close()
    }

    @Test
    fun browseOmitsAnAbsentPathAndDecodesHiddenDirectories() = runTest {
        val seen = mutableListOf<HttpRequestData>()
        val engine = MockEngine { request ->
            seen += request
            respond(
                """{"path":"/home/ana","home":"/home/ana","entries":[{"name":".config","kind":"directory","hidden":true},{"name":"workspace","kind":"directory","hidden":false}]}""",
                HttpStatusCode.OK,
                jsonHeaders,
            )
        }
        val client = HttpClient(engine) { installRiffetClient() }
        val api = RiffetApi(client, "http://127.0.0.1:9")

        val home = api.browse()
        assertEquals("""{}""", bodyOf(seen[0]))
        assertEquals("/home/ana", home.path)
        // The root has no parent; the field must be absent rather than empty.
        assertEquals(null, home.parent)
        assertTrue(home.entries.first().hidden)
        assertEquals("workspace", home.entries.last().name)

        api.browse("/home/ana/workspace")
        assertEquals("""{"path":"/home/ana/workspace"}""", bodyOf(seen[1]))
        client.close()
    }
}
