package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockEngineConfig
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.Url
import io.ktor.http.headersOf
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlin.coroutines.EmptyCoroutineContext
import riffet.cache.InMemoryLocalFiles
import riffet.cache.TimelineCache
import riffet.contracts.AgentMemberAvatar
import riffet.contracts.AgentMemberScope
import riffet.contracts.LINKED_TEAM_FEATURE
import riffet.contracts.LinkedServerStatus
import riffet.contracts.LinkedTeamMember
import riffet.contracts.NativeBackendId
import riffet.contracts.ServerInfo
import riffet.contracts.Session
import riffet.contracts.SessionKind
import riffet.contracts.SessionOrigin
import riffet.contracts.SessionState
import riffet.ui.composer.InMemoryOutboxStore
import riffet.ui.composer.OutboxEntry
import riffet.ui.home.ServerScopeKind
import riffet.ui.home.buildHomeServerOptions
import riffet.ui.home.inServerScope
import riffet.ui.state.SessionStore
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class LinkedServerRoutingTest {
    @Test
    fun peerBrowserAddressComesOnlyFromTheEntryAndUsesLoopbackOnlyLocally() = runTest {
        var requests = 0
        HttpClient(MockEngine { request ->
            requests++
            assertEquals("GET", request.method.value)
            assertEquals("entry.test", request.url.host)
            assertEquals("/api/links", request.url.encodedPath)
            respond(
                """{"links":[
                    {"webUrl":"https://missing-id.test/"},
                    {"serverId":"direct","localWebUrl":"http://peer.localhost:35800/","webUrl":"https://peer.test/prefix/"},
                    {"serverId":"relay","localWebUrl":"http://relay.localhost:35801/"},
                    {"serverId":"invalid-local","localWebUrl":"//invalid.test/","webUrl":"https://valid.test/"},
                    {"serverId":"relative","webUrl":"/settings"},
                    {"serverId":"empty-host","webUrl":"http:///settings"},
                    {"serverId":"wrong-scheme","webUrl":"ws://peer.test/"},
                    {"serverId":"userinfo","webUrl":"https://user@example.test/"},
                    {"serverId":"query","webUrl":"https://peer.test/?token=x"},
                    {"serverId":"fragment","webUrl":"https://peer.test/#token=x"}
                ]}""",
                HttpStatusCode.OK,
                headersOf(HttpHeaders.ContentType, ContentType.Application.Json.toString()),
            )
        }) { installRiffetClient() }.use { client ->
            val api = RiffetApi(client, "http://entry.test", targetServerId = "already-targeted")
            assertEquals("http://peer.localhost:35800/", api.linkedServerWebAddress("direct", entryIsLocal = true))
            assertEquals("https://peer.test/prefix/", api.linkedServerWebAddress("direct", entryIsLocal = false))
            assertNull(api.linkedServerWebAddress("relay", entryIsLocal = false))
            assertEquals("https://valid.test/", api.linkedServerWebAddress("invalid-local", entryIsLocal = true))
            listOf("missing", "relative", "empty-host", "wrong-scheme", "userinfo", "query", "fragment").forEach { id ->
                assertNull(api.linkedServerWebAddress(id, entryIsLocal = true))
            }
            assertNull(api.linkedServerWebAddress("", entryIsLocal = true))
            assertEquals(11, requests)
        }
    }


    @Test
    fun turnOutputsRequireTheRequestedScope() = runTest {
        var matched = true
        val http = HttpClient(MockEngine { request ->
            assertEquals("main", request.url.parameters["lane"])
            assertEquals("run:turn", request.url.parameters["turn"])
            val scope = if (matched) ""","scope":{"lane":"main","turn":"run:turn"}""" else ""
            if (request.url.encodedPath == "/api/v3/sessions/session/outputs/diff") {
                assertEquals("a.txt", request.url.parameters["path"])
                return@MockEngine respond("""{"path":"a.txt","before":"x","after":"y","source":"recorded","status":"modified"$scope}""")
            }
            assertEquals("/api/v3/sessions/session/outputs", request.url.encodedPath)
            respond("""{"items":[{"path":"a.txt","added":3,"removed":1,"created":false}],"total":1$scope}""")
        }) { installRiffetClient() }
        try {
            val api = RiffetApi(http, "http://entry")
            val outputs = api.sessionOutputsForTurn("session", "main", "run:turn")
            assertEquals("a.txt", outputs?.items?.single()?.path)
            assertEquals(1L, outputs?.total)
            assertEquals("y", api.sessionOutputDiff("session", "a.txt", "main", "run:turn")?.after)
            matched = false
            assertNull(api.sessionOutputDiff("session", "a.txt", "main", "run:turn"))
            assertNull(api.sessionOutputsForTurn("session", "main", "run:turn"))
        } finally { http.close() }
    }

    @Test
    fun selectedFilesCannotExpandToOtherFilesOnAnOlderServer() = runTest {
        var calls = 0
        val http = HttpClient(MockEngine { request ->
            calls++
            val body = Json.parseToJsonElement(request.body.toByteArray().decodeToString()).jsonObject
            assertEquals(JsonPrimitive(true), body["preview"])
            assertEquals(Json.parseToJsonElement("""["a.txt"]"""), body.getValue("source").jsonObject["paths"])
            respond("""{"fingerprint":"checked","files":[
                {"path":"b.txt","before":"new","after":"old","expectedHash":"new","resultHash":"old","mode":"100644"}
            ]}""")
        }) { installRiffetClient() }
        try {
            val api = RiffetApi(http, "http://entry")
            assertFailsWith<RiffetHttpException> {
                api.prepareSelectedUndo("project", "revision", "head", listOf("a.txt"))
            }
            assertEquals(1, calls)
        } finally { http.close() }
    }

    @Test
    fun submissionUndoRejectsPartialPreviewsAndConfirmsJustOnceOnTheTaskServer() = runTest {
        val locator = ObjectServerLocator()
        val first = """{"path":"a","before":"new","after":"old","expectedHash":"1","resultHash":"2","mode":"100644"}"""
        val second = first.replace(""""a"""", """"b"""")
        var requests = 0
        val http = HttpClient(MockEngine { request ->
            if (++requests == 1) {
                assertEquals("/api/servers/peer/work-items", request.url.encodedPath)
                respond("""{"items":[{"id":"item","submission":{"id":"submitted","summary":"abc","snapshotState":"complete",
                  "evidence":{"fileGroups":[{"projectId":"project","files":[{"path":"a"},{"path":"b"}]}]}}}]}""")
            } else {
                assertEquals("/api/servers/peer/projects/project/changes/undo", request.url.encodedPath)
                val body = Json.parseToJsonElement(request.body.toByteArray().decodeToString()).jsonObject
                assertEquals(Json.parseToJsonElement("""{"kind":"submission","workItemId":"item","submissionId":"submitted"}"""), body["source"])
                when (requests) {
                    2 -> respond("""{"files":[$first],"fingerprint":"partial"}""")
                    3 -> respond("""{"files":[$first,$second],"fingerprint":"whole"}""")
                    4 -> {
                        assertEquals(JsonPrimitive("whole"), body["fingerprint"])
                        respond("""{"checkpointId":"saved","count":2}""")
                    }
                    else -> error("repeated confirmation")
                }
            }
        }) { installRiffetClient() }
        try {
            val api = RiffetApi(http, "http://entry", locator = locator).forServer("peer")
            val submission = assertNotNull(api.taskSubmission("item"))
            val group = submission.evidence.fileGroups!!.single()
            assertFalse(submission.copy(snapshotState = "partial").canUndo(group))
            assertFailsWith<RiffetHttpException> { api.prepareSubmissionUndo("item", submission, group) }
            val preview = api.prepareSubmissionUndo("item", submission, group)
            locator.locateOne("project", "other")
            assertEquals("saved", preview.confirm()?.checkpointId)
            assertFailsWith<IllegalStateException> { preview.confirm() }
            assertEquals(4, requests)
        } finally { http.close() }
    }

    @Test
    fun groupUndoConfirmsOnThePreviewServerAfterOwnershipChanges() = runTest {
        val locator = ObjectServerLocator()
        locator.locate(listOf("project"), "preview-peer")
        val source = Json.parseToJsonElement("""{"kind":"turn","sessionId":"session","lane":"sub:worker","turn":"turn"}""")
        var calls = 0
        val http = HttpClient(MockEngine { request ->
            assertEquals(io.ktor.http.HttpMethod.Post, request.method)
            assertEquals("/api/servers/preview-peer/projects/project/changes/undo", request.url.encodedPath)
            val body = Json.parseToJsonElement(request.body.toByteArray().decodeToString()).jsonObject
            assertEquals(source, body["source"])
            when (++calls) {
                1 -> {
                    assertEquals(JsonPrimitive(true), body["preview"])
                    respond("""{"fingerprint":"checked","files":[
                        {"path":"a.txt","before":"new","after":"old","expectedHash":"new","resultHash":"old","mode":"100644"},
                        {"path":"b.txt","before":"new","after":"old","expectedHash":"new","resultHash":"old","mode":"100644"}
                    ]}""")
                }
                2 -> {
                    assertEquals(JsonPrimitive("checked"), body["fingerprint"])
                    assertTrue((body["requestId"] as JsonPrimitive).content.isNotBlank())
                    respond("""{"checkpointId":"backup","count":2}""")
                }
                else -> error("Unexpected group undo request")
            }
        }) { installRiffetClient() }
        try {
            val api = RiffetApi(http, "http://entry", locator = locator)
            val undo = api.prepareTurnUndo("project", "session", "sub:worker", "turn")
            assertEquals(listOf("a.txt", "b.txt"), undo.preview.files.map { it.path })
            locator.forgetServer("preview-peer")
            locator.locate(listOf("project"), "other-peer")
            assertEquals("backup", undo.confirm()?.checkpointId)
        } finally { http.close() }
    }

    @Test
    fun routesPathAndQueryByLocatedObjectAndExplicitServer() {
        val locator = ObjectServerLocator()
        locator.locate(listOf("proj-remote", "sess-remote"), "peer-1")

        assertEquals(
            "/api/servers/peer-1/projects/proj-remote/files",
            resolveServerPath("/api/projects/proj-remote/files", locator = locator),
        )
        assertEquals(
            "/api/servers/peer-1/v3/sessions/sess-remote/sync",
            resolveServerPath("/api/v3/sessions/sess-remote/sync", locator = locator),
        )
        assertEquals(
            "/api/servers/peer-1/backends/claude/catalog",
            resolveServerPath("/api/backends/claude/catalog", query = listOf("projectId" to "proj-remote"), locator = locator),
        )
        assertEquals(
            "/api/servers/peer-2/browse",
            resolveServerPath("/api/browse", targetServerId = "peer-2", locator = locator),
        )
        assertEquals(
            "/api/projects/local-proj/files",
            resolveServerPath("/api/projects/local-proj/files", locator = locator),
        )
        // Already-addressed paths pass through unchanged.
        assertEquals(
            "/api/servers/peer-1/projects",
            resolveServerPath("/api/servers/peer-1/projects", targetServerId = "peer-2", locator = locator),
        )

        locator.forgetServer("peer-1")
        locator.locate(listOf("late-task"), "peer-1", "proj-remote")
        assertNull(locator.serverOf("late-task"))
        assertNull(locator.serverOf("proj-remote"))
    }

    @Test
    fun mergesLinkedPeerListsAndRoutesDirectoryAndSessionCreation() = runTest {
        val dispatcher = UnconfinedTestDispatcher(testScheduler)
        val storeScope = CoroutineScope(dispatcher)
        val paths = mutableListOf<String>()
        var failEntrySeen = false
        val seenRequests = mutableMapOf<String, MutableList<JsonElement>>()
        val editing = CompletableDeferred<Unit>()
        val releaseEdit = CompletableDeferred<Unit>()
        val copying = CompletableDeferred<Unit>()
        val releaseCopy = CompletableDeferred<Unit>()
        val jsonHeaders = headersOf(HttpHeaders.ContentType, ContentType.Application.Json.toString())

        val engine = MockEngine(MockEngineConfig().apply {
            this.dispatcher = dispatcher
            addHandler { request ->
            val path = request.url.encodedPath
            paths += "${request.method.value} $path"
            when ("${request.method.value} $path") {
                "GET /api/servers/peer-1/work-items" -> respond(
                    """{"items":[{"id":"task-remote","number":12,"status":"doing"}]}""",
                    HttpStatusCode.OK, jsonHeaders,
                )
                "POST /api/servers/peer-1/sessions/s-remote/work-item" -> respond(
                    """
                    {
                      "session":{"id":"s-remote","projectId":"p-remote","kind":"native","backendId":"claude","title":"Remote task","workItemId":"task-converted","tags":[],"mode":"agent","state":"idle","createdAt":"2026-11-20T01:00:00Z","updatedAt":"2026-11-20T02:00:00Z"},
                      "workItem":{"id":"task-converted","number":13,"status":"todo"}
                    }
                    """.trimIndent(),
                    HttpStatusCode.OK, jsonHeaders,
                )
                "PATCH /api/servers/peer-1/work-items/task-remote" -> respond(
                    """{"id":"task-remote","number":12,"status":"review"}""",
                    HttpStatusCode.OK, jsonHeaders,
                )
                "GET /api/servers" -> respond("""{"servers":[]}""", HttpStatusCode.OK, jsonHeaders)
                "PATCH /api/servers/peer-1/sessions/s-remote" -> {
                    editing.complete(Unit)
                    releaseEdit.await()
                    respond(
                        """{"id":"s-remote","projectId":"p-remote","kind":"native","backendId":"claude","title":"Late edit","tags":[],"mode":"agent","state":"idle","createdAt":"2026-11-20T01:00:00Z","updatedAt":"2026-11-20T02:00:00Z"}""",
                        HttpStatusCode.OK, jsonHeaders,
                    )
                }
                "GET /api/bootstrap" -> respond(
                    """
                    {
                      "serverId": "self-1",
                      "servers": [
                        {"id":"self-1","name":"My Mac","self":true,"online":true,"compatible":true,"inbound":true,"outbound":true},
                        {"id":"peer-1","name":"Devbox","alias":"dev","online":true,"compatible":true,"inbound":false,"outbound":true}
                      ],
                      "projects": [
                        {"id":"p-local","name":"local-app","cwd":"/Users/me/local","createdAt":"2026-11-20T00:00:00Z","updatedAt":"2026-11-20T00:00:00Z"}
                      ],
                      "sessions": [],
                      "workItemSummaries": [{"id":"task-local","number":12,"status":"todo"}],
                      "terminals": [],
                      "settings": {}
                    }
                    """.trimIndent(),
                    HttpStatusCode.OK,
                    jsonHeaders,
                )
                "GET /api/servers/peer-1/bootstrap" -> respond(
                    """
                    {
                      "projects": [
                        {"id":"p-remote","name":"remote-app","cwd":"/srv/remote","createdAt":"2026-11-20T00:00:00Z","updatedAt":"2026-11-20T00:00:00Z"},
                        {"id":"p-remote-sys","name":"Assistant","cwd":"/srv/sys","system":"assistant","createdAt":"2026-11-20T00:00:00Z","updatedAt":"2026-11-20T00:00:00Z"}
                      ],
                      "sessions": [
                        {"id":"s-remote","projectId":"p-remote","kind":"native","backendId":"claude","title":"Remote task","tags":[],"mode":"agent","state":"idle","createdAt":"2026-11-20T01:00:00Z","updatedAt":"2026-11-20T01:00:00Z"},
                        {"id":"s-remote-sys","projectId":"p-remote-sys","kind":"native","backendId":"claude","title":"Peer assistant","tags":[],"mode":"agent","state":"idle","createdAt":"2026-11-20T01:00:00Z","updatedAt":"2026-11-20T01:00:00Z"}
                      ],
                      "workItemSummaries": [{"id":"task-remote","number":12,"status":"todo"}],
                      "revisions": {"sessions":1,"projects":1,"terminals":1,"workItems":1},
                      "terminals": [],
                      "settings": {}
                    }
                    """.trimIndent(),
                    HttpStatusCode.OK,
                    jsonHeaders,
                )
                "POST /api/sessions/seen", "POST /api/servers/peer-1/sessions/seen" -> {
                    val body = Json.parseToJsonElement(request.body.toByteArray().decodeToString())
                    seenRequests.getOrPut(path) { mutableListOf() }.add(body)
                    if (failEntrySeen && path == "/api/sessions/seen") {
                        return@addHandler respond("{}", HttpStatusCode.ServiceUnavailable, jsonHeaders)
                    }
                    val ids = body.jsonObject["sessionIds"]
                    respond("""{"sessionIds":${ids ?: "[]"}}""", HttpStatusCode.OK, jsonHeaders)
                }
                "POST /api/servers/peer-1/sessions/s-remote/native/send" -> respond(
                    """{"id":"r-window","sessionId":"s-remote","commandId":"cmd-window","prompt":"reply","state":"running","createdAt":"2026-11-20T03:00:00Z","updatedAt":"2026-11-20T03:00:00Z"}""",
                    HttpStatusCode.OK, jsonHeaders,
                )
                "POST /api/servers/peer-1/projects" -> respond(
                    """{"id":"p-remote-new","name":"new-repo","cwd":"/srv/new-repo","createdAt":"2026-11-20T02:00:00Z","updatedAt":"2026-11-20T02:00:00Z"}""",
                    HttpStatusCode.OK,
                    jsonHeaders,
                )
                "POST /api/servers/peer-1/projects/p-remote/changes/v1/project" -> {
                    val body = Json.parseToJsonElement(request.body.toByteArray().decodeToString()).jsonObject
                    val id = if (body["requestId"] == JsonPrimitive("late-copy")) {
                        copying.complete(Unit)
                        releaseCopy.await()
                        "p-late-copy"
                    } else "p-history-copy"
                    respond(
                        """{"id":"$id","name":"Copy","cwd":"/srv/$id","createdAt":"2026-11-20T02:00:00Z","updatedAt":"2026-11-20T02:00:00Z"}""",
                        HttpStatusCode.OK, jsonHeaders,
                    )
                }
                "POST /api/servers/peer-1/sessions" -> respond(
                    """
                    {
                      "session": {
                        "id":"s-created",
                        "projectId":"p-remote-new",
                        "kind":"native",
                        "backendId":"claude",
                        "title":"Hello remote",
                        "tags":[],
                        "mode":"agent",
                        "state":"running",
                        "origin":{"kind":"link","serverId":"self-1"},
                        "createdAt":"2026-11-20T03:00:00Z",
                        "updatedAt":"2026-11-20T03:00:00Z"
                      },
                      "run": {
                        "id":"r-1",
                        "sessionId":"s-created",
                        "commandId":"cmd-1",
                        "prompt":"Hello remote",
                        "state":"running",
                        "createdAt":"2026-11-20T03:00:00Z",
                        "updatedAt":"2026-11-20T03:00:00Z"
                      }
                    }
                    """.trimIndent(),
                    HttpStatusCode.OK,
                    jsonHeaders,
                )
                else -> respond("""{"error":{"code":"NOT_FOUND","message":"unexpected $path"}}""", HttpStatusCode.NotFound, jsonHeaders)
            }
            }
        })

        val http = HttpClient(engine) { installRiffetClient() }
        val api = RiffetApi(http = http, baseUrl = "http://mac.local:4337", parseContext = EmptyCoroutineContext)
        val priorWrite = CompletableDeferred<Unit>()
        val cache = TimelineCache(InMemoryLocalFiles(), api.baseUrl, io = EmptyCoroutineContext, previousWrites = priorWrite)
        val outbox = InMemoryOutboxStore()
        lateinit var window: SessionStore
        val store = SessionStore(
            api = api, scope = storeScope, outboxStore = outbox, background = EmptyCoroutineContext, timelineCache = cache,
            onPeerUnlinked = { window.closeUnlinkedSession(it) },
        )

        store.refresh()
        testScheduler.advanceUntilIdle()

        val state = store.list.value
        // Entry + peer non-system projects; peer's system project & its session are excluded.
        assertEquals(listOf("p-local", "p-remote"), state.projects.map { it.id })
        assertEquals(listOf("s-remote"), state.sessions.map { it.id })
        assertEquals("peer-1", store.serverOf("p-remote"))
        assertEquals("peer-1", store.serverOf("s-remote"))
        assertEquals(LinkedServerStatus.FRESH, state.linkedStatus["peer-1"])

        assertTrue(store.supportsWorkItems(""))
        assertTrue(store.supportsWorkItems("peer-1"))
        assertEquals(listOf("task-local", "task-remote"), state.workItems?.map { it.id })
        assertEquals("peer-1", store.serverOf("task-remote"))
        store.peerListsChanged("peer-1", """{"revision":1,"projects":1,"workItems":2}""")
        testScheduler.advanceUntilIdle()
        assertEquals(listOf("todo", "doing"), store.list.value.workItems?.map { it.status })
        store.updateWorkItemStatus("task-remote", "review")
        assertEquals(listOf("todo", "review"), store.list.value.workItems?.map { it.status })

        val converted = store.convertSessionToWorkItem("s-remote")
        assertEquals("task-converted", converted.workItemId)
        assertEquals("task-converted", store.list.value.sessions.single().workItemId)
        assertEquals("peer-1", store.serverOf("task-converted"))

        // Additional windows share the entry's routing, even though they never bootstrap their own lists.
        fun openWindow() = SessionStore(
            api, storeScope, InMemoryOutboxStore(), background = EmptyCoroutineContext, timelineCache = cache, routingOwner = store,
        ).also { it.select(state.sessions.single()) }
        window = openWindow()
        assertTrue(window.enqueue("reply", emptyList(), emptyList()))
        assertEquals(listOf("POST /api/servers/peer-1/sessions/s-remote/native/send"), paths.filter { it.endsWith("/native/send") })
        window.clear()
        assertEquals("peer-1", store.serverOf("s-remote"))
        window = openWindow()

        // Opening a directory on peer-1 hits `/api/servers/peer-1/projects` and locates it.
        val createdProject = store.openDirectory("/srv/new-repo", serverId = "peer-1")
        assertEquals("p-remote-new", createdProject.id)
        assertEquals("peer-1", store.serverOf("p-remote-new"))
        assertTrue(store.list.value.projects.any { it.id == "p-remote-new" })
        val copy = store.createHistoryProject("p-remote", "v1", "copy", "peer-1")
        assertEquals("p-history-copy", copy.id)
        assertEquals("peer-1", store.serverOf(copy.id))
        assertTrue(store.list.value.projects.any { it.id == copy.id })

        // Creating a session in that remote project automatically routes to `/api/servers/peer-1/sessions`.
        val createdSession = store.createSession(
            projectId = createdProject.id,
            prompt = "Hello remote",
            attachments = emptyList(),
            backendId = NativeBackendId.CLAUDE,
            backendProfileId = null,
            model = null,
            mode = null,
            approval = null,
        )
        assertEquals("s-created", createdSession.id)
        assertEquals("peer-1", store.serverOf("s-created"))
        assertTrue("POST /api/servers/peer-1/projects" in paths)
        assertTrue("POST /api/servers/peer-1/sessions" in paths)

        // Relevant scope includes local sessions and peer sessions started from self-1, excluding peer-native ones.
        val objectServers = store.list.value.objectServers
        assertTrue(inServerScope(createdSession, ServerScopeKind.RELEVANT, null, "self-1", objectServers))
        assertFalse(inServerScope(state.sessions.first(), ServerScopeKind.RELEVANT, null, "self-1", objectServers))
        assertTrue(inServerScope(state.sessions.first(), ServerScopeKind.ALL, null, "self-1", objectServers))

        val entrySeen = "/api/sessions/seen"
        val peerSeen = "/api/servers/peer-1/sessions/seen"
        fun seenRequestsFor(path: String) = seenRequests[path].orEmpty()

        store.markServerScopeSeen(ServerScopeKind.RELEVANT, null)
        assertEquals(listOf(Json.parseToJsonElement("""{"all":true}""")), seenRequestsFor(entrySeen))
        assertEquals(listOf(Json.parseToJsonElement("""{"sessionIds":["s-created"]}""")), seenRequestsFor(peerSeen))
        assertNull(store.list.value.sessions.first { it.id == "s-remote" }.seenActivityAt)

        seenRequests.clear()
        store.markServerScopeSeen(ServerScopeKind.PEER, "peer-1")
        assertTrue(seenRequestsFor(entrySeen).isEmpty())
        val peerIds = seenRequestsFor(peerSeen).single().jsonObject.getValue("sessionIds").jsonArray
        assertEquals(setOf(JsonPrimitive("s-created"), JsonPrimitive("s-remote")), peerIds.toSet())

        seenRequests.clear()
        failEntrySeen = true
        assertFailsWith<RiffetHttpException> { store.markServerScopeSeen(ServerScopeKind.RELEVANT, null) }
        assertEquals(1, seenRequestsFor(peerSeen).size)

        // Block both the open lane and a notification prefetch in the old store's cache handoff.
        val pending = OutboxEntry("s-remote", NativeMessageInput("unsent", "keep me"), "2026-11-20T03:00:00Z", targetServerId = "peer-1")
        outbox.save(pending)
        store.select(state.sessions.single())
        assertEquals("s-remote", store.selected.value?.id)
        val unlinked = async(start = CoroutineStart.UNDISPATCHED) { store.unlinkedSession.first() }
        val reply = async(start = CoroutineStart.UNDISPATCHED) { store.latestReply(createdSession) }
        assertFalse(reply.isCompleted)

        // An HTTP response from an unlinked peer must never fall back to the entry list.
        val edit = async { store.updateSession("s-remote", SessionUpdate(title = "Late edit")) }
        editing.await()
        val lateCopy = async { store.createHistoryProject("p-remote", "v1", "late-copy", "peer-1") }
        copying.await()
        store.refreshServers()
        testScheduler.advanceUntilIdle()
        assertEquals(listOf("task-local"), store.list.value.workItems?.map { it.id })
        assertTrue(store.supportsWorkItems(""))
        assertFalse(store.supportsWorkItems("peer-1"))
        assertNull(store.serverOf("task-remote"))
        assertNull(store.serverOf("s-remote"))
        assertNull(store.selected.value)
        assertNull(window.selected.value)
        assertFalse(window.enqueue("after unlink", emptyList(), emptyList()))
        assertEquals(1, paths.count { it.endsWith("/native/send") })
        assertTrue(unlinked.isCompleted)
        assertEquals("s-remote", unlinked.await())
        priorWrite.complete(Unit)
        assertNull(reply.await())
        assertTrue(paths.none { "/api/v3/sessions/" in it })
        assertEquals(listOf(pending), outbox.list("s-remote"))
        releaseEdit.complete(Unit)
        edit.join()
        assertTrue(edit.isCancelled)
        releaseCopy.complete(Unit)
        lateCopy.join()
        assertTrue(lateCopy.isCancelled)
        assertNull(store.serverOf("p-late-copy"))
        assertFalse(store.list.value.projects.any { it.id == "p-late-copy" })
        val unlinkedCopy = async { store.createHistoryProject("p-remote", "v1", "after-unlink", "peer-1") }
        unlinkedCopy.join()
        assertTrue(unlinkedCopy.isCancelled)
        assertEquals(2, paths.count { it.endsWith("/changes/v1/project") })
        assertTrue(store.list.value.sessions.none { it.id == "s-remote" })

        store.clear()
        http.close()
    }

    @Test
    fun linkedRosterKeepsMembersInTheirOwnServerAndDiscardsAnUnlinkedCreation() = runTest {
        val dispatcher = UnconfinedTestDispatcher(testScheduler)
        val headers = headersOf(HttpHeaders.ContentType, ContentType.Application.Json.toString())
        val stamp = "2026-11-20T00:00:00Z"
        val createStarted = CompletableDeferred<Unit>()
        val releaseCreate = CompletableDeferred<Unit>()
        var createRequests = 0
        val peer = """{"id":"peer","name":"Peer","online":true,"compatible":true,"inbound":false,"outbound":true}"""
        val local = """{"id":"member","name":"Entry member","scope":{"kind":"personal"},"projectId":"local","createdAt":"$stamp","updatedAt":"$stamp"}"""
        val review = """{"id":"review","name":"Review","projectId":"assistant","scope":{"kind":"global"}}"""
        val member = """{"id":"member","name":"Peer member","projectId":"work","scope":{"kind":"project","projectIds":["work"]},"avatar":{"kind":"image","url":"/api/team/members/member/avatar?v=abcdef012345"}}"""
        fun project(id: String, extra: String = "") =
            """{"id":"$id","name":"$id","cwd":"/work/$id","createdAt":"$stamp","updatedAt":"$stamp"$extra}"""
        fun session(id: String, project: String, memberId: String, extra: String = "") =
            """{"id":"$id","projectId":"$project","agentMemberId":"$memberId","kind":"native","title":"$id","tags":[],"mode":"agent","state":"idle","createdAt":"$stamp","updatedAt":"$stamp"$extra}"""
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            this.dispatcher = dispatcher
            addHandler { request ->
                when (request.method.value to request.url.encodedPath) {
                    "GET" to "/api/bootstrap" -> respond(
                        """{"serverId":"entry","servers":[$peer],"projects":[],"sessions":[${session("local-session", "local", "member")}],"terminals":[],"settings":{},"teamMembers":[$local]}""",
                        headers = headers,
                    )
                    "GET" to "/api/servers" -> respond("""{"servers":[]}""", headers = headers)
                    "GET" to "/api/servers/peer/bootstrap" -> {
                        assertTrue(LINKED_TEAM_FEATURE in checkNotNull(request.headers[FeaturesHeader]).split(","))
                        val projects = listOf(
                            project("work"),
                            project("assistant", ""","system":"assistant","agentMemberId":"review""""),
                            project("quick", ""","system":"quick-chat""""),
                            project("unlisted-assistant", ""","system":"assistant","agentMemberId":"absent""""),
                        ).joinToString()
                        val sessions = listOf(
                            session("peer-work", "work", "member"),
                            session("peer-guest", "work", "member", ""","origin":{"kind":"link","serverId":"entry"}"""),
                            session("peer-assistant", "assistant", "review"),
                            session("quick-session", "quick", "member"),
                        ).joinToString()
                        respond("""{"projects":[$projects],"sessions":[$sessions],"terminals":[],"settings":{},"linkedTeamMembers":[$review,$member]}""", headers = headers)
                    }
                    "POST" to "/api/servers/peer/sessions" -> {
                        val id = if (++createRequests == 1) "new" else "late"
                        assertEquals(
                            Json.parseToJsonElement("""{"kind":"native","projectId":"work","agentMemberId":"member","clientSessionId":"$id"}"""),
                            Json.parseToJsonElement(request.body.toByteArray().decodeToString()),
                        )
                        if (id == "late") {
                            createStarted.complete(Unit)
                            releaseCreate.await()
                        }
                        respond(session(id, "work", "member", ""","origin":{"kind":"link","serverId":"entry"}"""), headers = headers)
                    }
                    else -> error("Unexpected request ${request.method} ${request.url.encodedPath}")
                }
            }
        })) { installRiffetClient() }
        try {
            val api = RiffetApi(http, "http://entry.test", config = RiffetClientConfig(features = listOf(LINKED_TEAM_FEATURE)), parseContext = dispatcher)
            val store = SessionStore(api, CoroutineScope(dispatcher), InMemoryOutboxStore(), background = dispatcher)
            store.refresh()
            testScheduler.advanceUntilIdle()
            val list = store.list.value
            val oldPeerIdentity = assertNotNull(store.peerListIdentity("peer"))
            assertEquals(listOf("Entry member"), list.teamMembers.orEmpty().map { it.name })
            val roster = assertNotNull(list.linkedTeamMembersOf("peer"))
            assertEquals(listOf("review", "member"), roster.map { it.id })
            assertNull(roster.last().target)
            assertEquals(setOf("peer-work", "peer-guest"), list.linkedMemberSessions("peer", "member", false).map { it.id }.toSet())
            assertEquals("peer-guest", list.linkedMemberRowState("peer", "member", true)?.session?.id)
            assertEquals(listOf("peer-assistant"), list.linkedMemberSessions("peer", "review", false).map { it.id })
            assertEquals(setOf("work", "assistant"), list.projects.map { it.id }.toSet())
            assertEquals("peer", store.serverOf("assistant"))
            assertEquals("peer", store.serverOf("peer-assistant"))
            assertNull(store.serverOf("quick-session"))
            val avatarApi = api.forServer("peer")
            val avatar = Url(assertNotNull(avatarApi.memberAvatarUrl(roster.last())))
            assertEquals("/api/servers/peer/team/members/member/avatar", avatar.encodedPath)
            assertTrue(LINKED_TEAM_FEATURE in checkNotNull(avatar.parameters["features"]).split(","))
            assertNull(avatarApi.memberAvatarUrl(roster.last().copy(avatar = AgentMemberAvatar("image", url = "/api/files?path=any"))))

            assertFailsWith<CancellationException> { store.createLinkedMemberSession("peer", "member", "assistant", "wrong-project") }
            assertEquals("new", store.createLinkedMemberSession("peer", "member", "work", "new").id)
            assertEquals("peer", store.serverOf("new"))
            assertTrue(store.list.value.linkedMemberSessions("peer", "member", true).any { it.id == "new" })
            val late = async { store.createLinkedMemberSession("peer", "member", "work", "late") }
            createStarted.await()
            store.refreshServers()
            testScheduler.advanceUntilIdle()
            releaseCreate.complete(Unit)
            late.join()
            assertTrue(late.isCancelled)
            store.replaceLinkedTeamMembers("peer", oldPeerIdentity, listOf(LinkedTeamMember("member", "Stale", "work", AgentMemberScope("project"))))
            assertNull(store.list.value.linkedTeamMembersOf("peer"))
            assertNull(store.serverOf("late"))
            assertTrue(store.list.value.sessions.none { it.id == "late" })
            assertEquals(2, createRequests)
            store.clear()
        } finally {
            http.close()
        }
    }

    @Test
    fun ordersHomeServerOptionsSelfThenUsableThenUnavailable() {
        val options = buildHomeServerOptions(
            servers = listOf(
                ServerInfo(id = "offline", name = "Offline Box", online = false, compatible = true, inbound = false, outbound = true),
                ServerInfo(id = "self", name = "My Mac", self = true, online = true, compatible = true, inbound = true, outbound = true),
                ServerInfo(id = "no-out", name = "Readonly", online = true, compatible = true, inbound = false, outbound = false),
                ServerInfo(id = "dev", name = "Devbox", online = true, compatible = true, inbound = false, outbound = true),
            ),
            linkedStatus = mapOf("dev" to LinkedServerStatus.FRESH),
        )
        assertEquals(listOf("", "dev", "offline", "no-out"), options.map { it.id })
        assertTrue(options[0].usable && options[0].self)
        assertTrue(options[1].usable && !options[1].self)
        assertFalse(options[2].usable)
        assertFalse(options[3].usable)
    }
}
