package riffet.ui.state

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockEngineConfig
import io.ktor.client.engine.mock.respond
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.encodeToString
import riffet.contracts.*
import riffet.shared.*
import kotlin.coroutines.EmptyCoroutineContext
import kotlin.test.*

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class QueuedDraftRecoveryTest {
    private val headers = headersOf(HttpHeaders.ContentType, ContentType.Application.Json.toString())
    private val queued = Run("run-one", "session-one", "command-one", "fallback", RunState.QUEUED,
        native = NativeRunDetails(
            input = NativeRunInput("original queued text", listOf("attachment-one", "attachment-two"), listOf(NativeRunContextReference("src/login.swift", 17))),
            config = NativeRunConfig(mode = "agent"), fingerprint = "original", standing = standingOfStatus(RunStatus.QUEUED), delivery = NativeDeliveryState.QUEUED, attempt = 1, configRevision = 0),
        createdAt = "2026-10-15T08:00:00Z", updatedAt = "2026-10-15T08:00:00Z")
    private val session = Session("session-one", "project-one", SessionKind.NATIVE, "Task", tags = emptyList(), state = SessionState.RUNNING,
        mode = "agent", createdAt = "2026-10-15T08:00:00Z", updatedAt = "2026-10-15T08:00:00Z")

    @Test fun metadataFailureNeverCancelsTheAcceptedQueueEntry() = runTest {
        val dispatcher = UnconfinedTestDispatcher(testScheduler)
        val requests = mutableListOf<String>()
        val requestsLock = Mutex()
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            this.dispatcher = dispatcher
            addHandler { request ->
                requestsLock.withLock { requests += request.url.encodedPath }
                if (request.url.encodedPath.contains("attachment-two")) respond("""{"error":{"code":"READ_FAILED","message":"offline"}}""", HttpStatusCode.ServiceUnavailable, headers)
                else respond("""{"id":"attachment-one","name":"one.png","mimeType":"image/png","size":10,"path":"one.png"}""", headers = headers)
            }
        })) { installRiffetClient() }
        val store = SessionStore(RiffetApi(http, "http://mac:8080", parseContext = dispatcher), CoroutineScope(dispatcher),
            background = EmptyCoroutineContext)
        try {
            store.select(session)
            assertFailsWith<RiffetHttpException> { store.takeBackQueued(queued) }
            // Opening the conversation also dials its sync stream; only the draft's requests count here.
            val snapshot = requestsLock.withLock { requests.toList() }
            assertEquals(listOf("/api/attachments/attachment-one/metadata", "/api/attachments/attachment-two/metadata"), snapshot.filter { it.startsWith("/api/attachments/") || it.endsWith("/cancel") })
            assertFalse(snapshot.any { it.endsWith("/cancel") })
        } finally { store.clear(); http.close() }
    }

    @Test fun resolvesAllAttachmentsBeforeCancellingAndPreservesContext() = runTest {
        val dispatcher = UnconfinedTestDispatcher(testScheduler)
        val requests = mutableListOf<String>()
        val requestsLock = Mutex()
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            this.dispatcher = dispatcher
            addHandler { request ->
                val path = request.url.encodedPath
                requestsLock.withLock { requests += path }
                val json = if (path.endsWith("/cancel")) RiffetJson.instance.encodeToString(queued.copy(state = RunState.CANCELLED, native = queued.native!!.copy(standing = standingOfStatus(RunStatus.CANCELLED))))
                else {
                    val id = if (path.contains("attachment-one")) "attachment-one" else "attachment-two"
                    """{"id":"$id","name":"$id.png","mimeType":"image/png","size":10,"path":"$id.png"}"""
                }
                respond(json, headers = headers)
            }
        })) { installRiffetClient() }
        val store = SessionStore(RiffetApi(http, "http://mac:8080", parseContext = dispatcher), CoroutineScope(dispatcher),
            background = EmptyCoroutineContext)
        try {
            store.select(session)
            val restored = assertNotNull(store.takeBackQueued(queued))
            assertEquals("original queued text", restored.text)
            assertEquals(listOf("attachment-one", "attachment-two"), restored.attachments.map { it.id })
            assertEquals(listOf(PromptContextReference("src/login.swift", 17)), restored.context)
            val snapshot = requestsLock.withLock { requests.toList() }
            assertEquals(listOf("/api/attachments/attachment-one/metadata", "/api/attachments/attachment-two/metadata", "/api/sessions/session-one/native/runs/run-one/cancel"), snapshot.filter { it.startsWith("/api/attachments/") || it.endsWith("/cancel") })
        } finally { store.clear(); http.close() }
    }

    @Test fun aSendStillSubmittingWaitsInTheDockOnlyWhileWorkingAndCannotBeActedOn() = runTest {
        val submitting = queued.copy(id = "command-two", commandId = "command-two",
            native = queued.native!!.copy(fingerprint = "client-pending", stage = HTTP_PENDING, standing = standingOfStatus(RunStatus.SUBMITTING, actions = emptyList())))
        val busy = StoreState(sessionId = "session-one", status = NativeStatus(NativeStatusPhase.BUSY))
            .withDeliveries(mapOf("command-two" to Delivery(submitting)))
        assertEquals(listOf(submitting), busy.queued)
        // The session going idle moves it to the transcript without any delivery changing.
        assertEquals(emptyList(), busy.copy(status = NativeStatus(NativeStatusPhase.IDLE)).queued)

        val requests = mutableListOf<String>()
        val requestsLock = Mutex()
        val dispatcher = UnconfinedTestDispatcher(testScheduler)
        val http = HttpClient(MockEngine(MockEngineConfig().apply {
            this.dispatcher = dispatcher
            addHandler { request ->
                requestsLock.withLock { requests += request.url.encodedPath }
                respond("""{"error":{"code":"RUN_NOT_FOUND","message":"no run"}}""", HttpStatusCode.NotFound, headers)
            }
        })) { installRiffetClient() }
        val store = SessionStore(RiffetApi(http, "http://mac:8080", parseContext = dispatcher), CoroutineScope(dispatcher),
            background = EmptyCoroutineContext)
        try {
            store.select(session)
            // The server has no run by this id yet: nothing is read, cancelled or sent for it.
            assertNull(store.takeBackQueued(submitting))
            assertFalse(store.cancelRun(submitting))
            assertFalse(store.sendQueuedNow(submitting))
            // Stop the background sync/health coroutines before snapshotting so a late decode hop
            // cannot append to the list while the assertion iterates it.
            store.clear()
            val snapshot = requestsLock.withLock { requests.toList() }
            assertEquals(emptyList(), snapshot.filter { it.startsWith("/api/attachments/") || it.contains("/native/runs/") })
        } finally { store.clear(); http.close() }
    }

    @Test
    fun aControlSnapshotQueuesOnlyInboxEntriesPlacedThere() {
        val submitting = queued.copy(
            id = "command-two", commandId = "command-two", prompt = "next",
            native = queued.native!!.copy(fingerprint = "client-pending", stage = HTTP_PENDING, standing = standingOfStatus(RunStatus.SUBMITTING, actions = emptyList())),
            createdAt = "2026-10-15T08:00:01Z",
        )
        val sending = snapshot(placement = "sending", id = "command-first", commandId = "command-first")
        val first = submitting.copy(id = "command-first", commandId = "command-first", prompt = "hello")
        val direct = StoreState(sessionId = "session-one", status = NativeStatus(NativeStatusPhase.BUSY), control = sending)
            .withDeliveries(mapOf(first.key() to Delivery(first)))
        // A brand-new session's first message is `sending`. A busy status must not put it in the dock.
        assertEquals(emptyList(), direct.queued)
        assertEquals(false, direct.canStop)
        assertEquals(emptyList(), direct.actionsForQueued("command-first", "command-first"))
        assertNull(StoreState().actionsForQueued("command-first", "command-first"))
        assertNull(StoreState().canStop)

        val queuedSnapshot = snapshot(
            placement = "queued", id = queued.id, commandId = queued.commandId,
            actions = listOf("send_now", "steer", "edit", "cancel"), active = true,
        )
        val dock = StoreState(sessionId = "session-one", status = NativeStatus(NativeStatusPhase.BUSY), control = queuedSnapshot)
            .withDeliveries(mapOf(queued.key() to Delivery(queued), submitting.key() to Delivery(submitting)))
        assertEquals(listOf(queued.id, submitting.id), dock.queued.map { it.id })
        assertEquals(listOf("send_now", "steer", "edit", "cancel"), dock.actionsForQueued(queued.id, queued.commandId))
        assertEquals(emptyList(), dock.actionsForQueued(submitting.id, submitting.commandId))
        assertEquals(true, dock.canStop)
        assertEquals(true, dock.canSteer)
        assertTrue(allowsQueuedAction(queuedSnapshot, queued.id, queued.commandId, "send_now"))

        val both = direct.withDeliveries(mapOf(first.key() to Delivery(first), submitting.key() to Delivery(submitting)))
        val held = sending.copy(held = NativeQueueHold(NativeQueueHoldReason.WORKSPACE))
        // The inbox already names the first message, so only the unclaimed copy still submitting stays.
        assertEquals(listOf(submitting.id), both.copy(control = held).queued.map { it.id })
        val claimed = sending.copy(activeTurn = ActiveTurnState(phase = "running", canStop = true, canSteer = true))
        assertEquals(listOf(submitting.id), both.copy(control = claimed).queued.map { it.id })

        val unseen = snapshot(placement = "queued", id = "run-x", commandId = "cmd-x", actions = listOf("cancel"))
        val synthetic = StoreState(sessionId = "session-one", control = unseen).queued.single()
        assertEquals("run-x", synthetic.id)
        assertEquals("control-inbox", synthetic.native?.fingerprint)

        // Rapid second send behind an already-sending message docks immediately even before held/activeTurn arrives.
        assertEquals(listOf(submitting.id), both.queued.map { it.id })

        // A fresher cancelled/sending Run drops a stale `placement == "queued"` inbox entry immediately.
        val cancelled = queued.copy(
            state = RunState.CANCELLED,
            native = queued.native!!.copy(
                delivery = NativeDeliveryState.CANCELLED,
                standing = standingOfStatus(RunStatus.CANCELLED, occupying = false),
            ),
        )
        val staleDock = StoreState(sessionId = "session-one", status = NativeStatus(NativeStatusPhase.BUSY), control = queuedSnapshot)
            .withDeliveries(mapOf(cancelled.key() to Delivery(cancelled)))
        assertEquals(emptyList(), staleDock.queued)
        assertFalse(inQueue(cancelled, queuedSnapshot))

        // A stale local unconfirmed placeholder must never hide a server-confirmed queued inbox entry.
        val localUnconfirmed = queued.copy(
            id = queued.commandId,
            state = RunState.INTERRUPTED,
            native = queued.native!!.copy(
                fingerprint = "client-pending",
                delivery = NativeDeliveryState.UNCERTAIN,
                standing = standingOfStatus(RunStatus.UNCONFIRMED),
            ),
        )
        val confirmedDock = StoreState(sessionId = "session-one", status = NativeStatus(NativeStatusPhase.BUSY), control = queuedSnapshot)
            .withDeliveries(mapOf(localUnconfirmed.key() to Delivery(localUnconfirmed)))
        assertEquals(listOf(queued.id), confirmedDock.queued.map { it.id })
    }

    @Test
    fun reconnectingDropsTurnProgressWithoutLosingQueueActions() {
        val detail = "Provider stream closed"
        val progress = TurnProgress("retrying", "2026-10-15T08:00:00Z", detail)
        val snapshot = snapshot("queued", queued.id, queued.commandId, actions = listOf("send_now", "steer", "edit"), active = true)
        val activeTurn = snapshot.activeTurn!!.copy(progress = progress)
        val retry = StoreState(
            sessionId = session.id,
            connection = RiffetConnectionState.Live,
            control = snapshot.copy(activeTurn = activeTurn, notice = detail, noticeLevel = "warning"),
            status = NativeStatus(
                NativeStatusPhase.BUSY,
                turnProgress = NativeTurnProgress("turn-one", progress.kind, progress.since, detail),
                notice = detail,
                noticeLevel = "warning",
            ),
        )

        val disconnected = retry.copy(connection = RiffetConnectionState.Reconnecting).withoutLiveStatus()
        // The transport can become live before the store applies the new hello.
        val beforeHello = disconnected.copy(connection = RiffetConnectionState.Live)
        assertEquals(snapshot, beforeHello.control)
        assertEquals(listOf("send_now", "steer", "edit"), beforeHello.actionsForQueued(queued.id, queued.commandId))
        assertEquals(NativeStatus(NativeStatusPhase.BUSY), beforeHello.status)

        val unrelated = "A separate provider warning"
        val warned = retry.copy(status = retry.status!!.copy(notice = unrelated))
        assertEquals(unrelated, warned.withoutLiveStatus().status?.notice)

        val failed = retry.copy(
            control = retry.control!!.copy(noticeLevel = "error"),
            status = retry.status.copy(noticeLevel = "error"),
        ).withoutLiveStatus()
        assertEquals("error", failed.control?.noticeLevel)
        assertEquals(detail, failed.control?.notice)
        assertEquals("error", failed.status?.noticeLevel)
        assertEquals(detail, failed.status?.notice)

        val statusBeforeControl = retry.status.copy(activeTurn = NativeActiveTurn("native-session", "turn-one"))
        assertNull(statusBeforeControl.withoutLiveDetails().notice)
        val otherTurn = statusBeforeControl.copy(activeTurn = NativeActiveTurn("native-session", "new-turn"))
        assertEquals(detail, otherTurn.withoutLiveDetails().notice)
    }

    private fun entry(id: String, commandId: String, placement: String, actions: List<String> = emptyList()) = InboxEntry(
        id = id, commandId = commandId, kind = "message", placement = placement, status = placement,
        prompt = NativeRunInput("hello", emptyList(), emptyList()),
        createdAt = "2026-10-15T08:00:00Z", updatedAt = "2026-10-15T08:00:00Z", actions = actions,
        standing = standingOfStatus(if (placement == "queued") RunStatus.QUEUED else RunStatus.SENDING),
    )

    private fun snapshot(
        placement: String,
        id: String,
        commandId: String,
        actions: List<String> = emptyList(),
        active: Boolean = false,
    ) = SessionControlSnapshot(
        revision = 1,
        runtime = "ready",
        activeTurn = if (active) ActiveTurnState(phase = "running", canStop = true, canSteer = true) else null,
        inbox = listOf(entry(id, commandId, placement, actions)),
        capabilities = SessionControlCapabilities(canStop = active, canSteer = active, canSendNow = "send_now" in actions),
        activity = NativeActivitySummary(),
    )
}
