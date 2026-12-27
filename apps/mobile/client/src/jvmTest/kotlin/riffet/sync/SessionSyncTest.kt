package riffet.sync

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.headersOf
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.single
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import riffet.cache.InMemoryLocalFiles
import riffet.cache.LocalFiles
import riffet.cache.SyncWindow
import riffet.cache.TimelineCache
import riffet.cache.TimelineSnapshot
import riffet.contracts.LinkedServerStatus
import riffet.contracts.NativeInteraction
import riffet.contracts.NativeInteractionAction
import riffet.contracts.NativeInteractionKind
import riffet.contracts.NativeInteractionOption
import riffet.contracts.NativeInteractionResponse
import riffet.contracts.NativeInteractionResultStatus
import riffet.contracts.NativeStatusPhase
import riffet.contracts.RunState
import riffet.contracts.Session
import riffet.contracts.SyncFrame
import riffet.contracts.TimelineRow
import riffet.contracts.RiffetJson
import riffet.core.PENDING_ROW_POS
import riffet.core.TimelineItem
import riffet.ui.composer.InMemoryOutboxStore
import riffet.ui.composer.OutboxEntry
import riffet.ui.composer.OutboxStore
import riffet.ui.composer.NativeSessionCreationOutbox
import riffet.ui.composer.NativeSendOutbox
import riffet.shared.NativeStopRequest
import riffet.ui.state.SERVER_TOO_OLD_REASON
import riffet.ui.state.SessionStore
import riffet.ui.timeline.TimelinePresenter
import riffet.ui.timeline.toolHeaderPresentation
import riffet.ui.state.RiffetConnectionState
import riffet.ui.state.SessionInteractions
import riffet.ui.state.StateStore
import riffet.ui.state.messageRecovery
import riffet.shared.NativeMessageInput
import riffet.shared.RiffetApi
import riffet.shared.SyncCursor
import riffet.shared.SyncQueueBudget
import riffet.shared.installRiffetClient
import riffet.shared.syncStream
import riffet.ui.state.collectBounded

/**
 * A v3 [SessionStore] against a fake server: what the existing screens read (timeline, status, runs,
 * history, connection) comes from the lane's frames, the device copy resumes the stream, and the v2
 * routes are never called.
 */
class SessionSyncTest {
    private val servers = mutableListOf<FakeServer>()
    private val scopes = mutableListOf<CoroutineScope>()
    private val session: Session = RiffetJson.instance.decodeFromString(Session.serializer(), SESSION_JSON)

    private fun serve(route: (FakeRequest) -> FakeResponse) = FakeServer { request ->
        if (request.path == "/health") json(HEALTH_V3) else route(request)
    }.also { servers += it }

    private fun store(server: FakeServer, cache: TimelineCache? = null, outbox: OutboxStore = InMemoryOutboxStore()): SessionStore {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default).also { scopes += it }
        return SessionStore(
            api = server.api,
            scope = scope,
            outboxStore = outbox,
            creationOutbox = NativeSessionCreationOutbox(InMemoryLocalFiles(), server.api.baseUrl),
            timelineCache = cache,
        )
    }

    @AfterTest
    fun tearDown() {
        scopes.forEach { it.cancel() }
        servers.forEach { it.close() }
    }

    private fun FakeServer.v2Calls() = requests.filter { "/native/" in it.path || it.path.endsWith("/stream") }

    private fun metric(key: Int, value: Int, native: Boolean = false): Pair<String, String> {
        val id = if (native) "nativeMessageId" else "runId"
        return "metrics" to """{"type":"metrics","$id":"$key",
            "metrics":{"stepId":"s","outputTokens":$value,"tokens":"provider","durationMs":100,"window":"stream","live":true},
            "run":{"outputTokens":$value,"durationMs":100,"tokens":"provider","window":"stream","steps":1}}"""
            .replace("\n", "")
    }

    @Test
    fun firstReadPublishesOnlyAfterBothTheControlFrameAndItsRows(): Unit = runBlocking {
        val opening = hello("g1", catchingUp = true)
        val done = "caughtUp" to """{"type":"caughtUp","generation":"g1","headSeq":2}"""
        val stale = "caughtUp" to """{"type":"caughtUp","generation":"old","headSeq":1}"""
        val last = rows("g1", 2, 2, row("b", 2, 2))
        for (controlFirst in listOf(true, false)) {
            val queue = java.util.concurrent.LinkedBlockingQueue<Pair<String, String>>()
            val server = serve { sseStream(queue, opening, if (controlFirst) done else stale,
                snapshot("g1", 1, row("a", 1, 1)),
                "runs" to """{"type":"runs","runs":[${runJson("r1", "c1", state = "completed")}]}""",
            ) }
            val cache = TimelineCache(InMemoryLocalFiles(), server.api.baseUrl, window = SyncWindow.PHONE)
            if (!controlFirst) cache.save(TimelineSnapshot("s1", generation = "g1", lastSeq = 0, hasBefore = false, rows = emptyList()))
            val store = store(server, cache)
            store.select(session)
            if (!controlFirst) queue.put(last)
            queue.put(status("busy")) // Ordered after all frames above.
            withTimeout(5_000) { store.status.first { it?.phase == NativeStatusPhase.BUSY } }
            assertFalse(store.loaded.value)
            assertTrue(store.timeline.value.isEmpty())
            queue.put(if (controlFirst) last else done)
            val first = withTimeout(5_000) { store.openedTimeline.first { it.loaded } }
            assertEquals(listOf("a", "b"), first.timeline.map { it.key })
            store.clear()
        }
    }

    @Test
    fun anInterruptedFirstReadReleasesTheRowsAlreadyReceived(): Unit = runBlocking {
        val failure = "status" to """{"type":"status","status":{"phase":"idle","history":{"state":"error"}}}"""
        for (interrupt in listOf(status("attention"), failure, "" to "")) {
            val queue = java.util.concurrent.LinkedBlockingQueue<Pair<String, String>>()
            val server = serve { sseStream(queue, hello("g1", catchingUp = true),
                snapshot("g1", 1, row("a", 1, 1)), status("busy"),
            ) }
            val store = store(server)
            store.select(session)
            withTimeout(5_000) { store.status.first { it?.phase == NativeStatusPhase.BUSY } }
            assertFalse(store.loaded.value)
            queue.put(interrupt)
            val first = withTimeout(5_000) { store.openedTimeline.first { it.loaded } }
            assertEquals("a", first.timeline.single().key)
            store.clear()
        }
    }

    @Test
    fun aMetricReplayFillingTheQueueWaitsForTheConsumerBeforeResumingRows(): Unit = runBlocking {
        val replay = Array(319) { metric(it, it) }
        val server = serve { sseOpen(
            hello("g1", mode = "delta", headSeq = 6), *replay, rows("g1", 6, 6, row("b", 2, 6)),
        ) }
        val stream = server.api.syncStream("s1", "main", SyncWindow.PHONE, SyncCursor("g1", 5))
        val budget = SyncQueueBudget()
        var count = 0
        val overflowed = withTimeout(5_000) {
            stream.sized(budget).take(replay.size + 2).collectBounded(budget, weigh = { it.bytes }) { item ->
                // Hold hello while the real producer fills all available slots with metrics.
                if (item.frame is SyncFrame.Hello) while (!budget.full) yield()
                if (item.frame is SyncFrame.Metrics) count++
            }
        }
        assertFalse(overflowed)
        assertEquals(replay.size, count)
        assertEquals(SyncCursor("g1", 6), stream.cursor)
        assertEquals(1, server.dials().size)
    }

    @Test
    fun replaysPublishTheLastValueOfEachRunAndReceiptBeforeTheNextRow(): Unit = runBlocking {
        val replay = Array(319) { metric(it, it) }
        val server = serve { sseOpen(
            hello("g1"), *replay, metric(1, 111), metric(1, 222, native = true),
            snapshot("g1", 1, row("a", 1, 1)),
        ) }
        val scope = CoroutineScope(coroutineContext + SupervisorJob()).also { scopes += it }
        val store = SessionStore(server.api, scope, InMemoryOutboxStore())
        store.select(session)
        withTimeout(5_000) { store.timeline.first { it.singleOrNull()?.key == "a" } }
        val seen = store.liveMetrics.value
        assertEquals(replay.size + 1, seen.size)
        assertEquals(111L, seen["1"]?.outputTokens)
        assertEquals(222L, seen["native:1"]?.outputTokens)
        assertEquals(318L, seen["318"]?.outputTokens)
        assertEquals(1, server.dials().size)
    }

    @Test
    fun closingTheLastSubscriberSuspendsPreparationAndReopeningTheSameIdDropsItsPreviousFrame(): Unit = runBlocking {
        val dial = java.util.concurrent.atomic.AtomicInteger()
        val server = serve { request ->
            if (request.path.endsWith("/sync")) {
                val turn = dial.incrementAndGet()
                sseOpen(hello("g$turn"), snapshot("g$turn", 1, row("answer$turn", 1, 1)))
            } else json("{}", 404)
        }
        val owner = StandardTestDispatcher()
        val scope = CoroutineScope(SupervisorJob() + owner)
        val store = SessionStore(server.api, scope, InMemoryOutboxStore())
        var prepares = 0
        val presenter = TimelinePresenter(store, scope, context = owner, whileSubscribed = true, prepare = { prepares++ })
        suspend fun settleUntil(ready: () -> Boolean) = withTimeout(5_000) {
            do {
                owner.scheduler.runCurrent()
                delay(5)
            } while (!ready())
        }
        fun shown() = presenter.content.value?.grouping?.items?.lastOrNull()?.key
        try {
            val visible = scope.launch { presenter.content.collect {} }
            store.select(session)
            settleUntil { shown() == "answer1" }
            visible.cancel()
            owner.scheduler.runCurrent()
            val before = prepares
            store.retry()
            settleUntil { store.timeline.value.lastOrNull()?.key == "answer2" }
            assertEquals(before, prepares)
            assertEquals("answer1", shown())
            val resumed = scope.launch { presenter.content.collect {} }
            settleUntil { shown() == "answer2" }
            resumed.cancel()
            owner.scheduler.runCurrent()
            store.clear()
            store.select(session)
            assertNull(presenter.content.value)
            scope.launch { presenter.content.collect {} }
            settleUntil { shown() == "answer3" }
        } finally {
            scope.cancel()
            owner.scheduler.runCurrent()
        }
    }

    @Test
    fun returningDuringAnAutomaticRedialKeepsItsSocketAndQueuedDelta(): Unit = runBlocking {
        val second = CompletableDeferred<FakeRequest>()
        val release = java.util.concurrent.CountDownLatch(1)
        val server = serve { request ->
            when {
                request.path == "/api/bootstrap" -> json("""{"projects":[],"sessions":[$SESSION_JSON],"terminals":[],"settings":{}}""")
                request.path != "/api/v3/sessions/s1/sync" -> json("{}", 404)
                request.query["after"] == null -> sse(hello("g1"), snapshot("g1", 1, row("a", 1, 1)))
                else -> {
                    second.complete(request)
                    release.await()
                    sseOpen(hello("g1", mode = "delta", headSeq = 2), rows("g1", 2, 2, row("b", 2, 2)))
                }
            }
        }
        val scope = CoroutineScope(coroutineContext + SupervisorJob()).also { scopes += it }
        val store = SessionStore(server.api, scope, InMemoryOutboxStore(), probe = { false })
        try {
            store.select(session)
            assertEquals("1", withTimeout(5_000) { second.await() }.query["after"])
            withTimeout(5_000) { store.connection.first { it is RiffetConnectionState.Reconnecting } }
            repeat(3) { store.wake() }
            release.countDown()
            withTimeout(5_000) { store.timeline.first { it.lastOrNull()?.key == "b" } }
            store.wake()
            assertEquals(listOf("a", "b"), store.timeline.value.map { it.key })
            assertEquals(2, server.dials().size)
        } finally {
            release.countDown()
        }
    }

    @Test
    fun lateRecoveryCannotReopenThePausedStore(): Unit = runBlocking {
        val client = HttpClient(MockEngine { awaitCancellation() }) { installRiffetClient() }
        val owner = StandardTestDispatcher()
        val scope = CoroutineScope(SupervisorJob() + owner)
        val store = SessionStore(RiffetApi(client, "http://localhost"), scope, InMemoryOutboxStore(),
            background = owner, probe = { awaitCancellation() })
        try {
            // A list response enqueues recovery just before the app goes to sleep.
            store.reachability.failed("list")
            store.reachability.reached()
            store.pause()
            owner.scheduler.runCurrent()
            assertFalse(store.list.value.loading)
            store.wake()
            owner.scheduler.runCurrent()
            assertTrue(store.list.value.loading)
        } finally {
            scope.cancel()
            owner.scheduler.runCurrent()
            client.close()
        }
    }

    @Test
    fun aVisibleChildResumesAlongsideItsParentAfterSleepAndNetworkSwitch(): Unit = runBlocking {
        val server = serve { request ->
            val g = if (request.query["lane"] == "sub:child") "c" else "m"
            val after = request.query["after"]?.toLongOrNull()
            when {
                !request.path.endsWith("/sync") -> json("{}", 404)
                after == null -> sseOpen(hello(g), snapshot(g, 1, row(g + 1, 1, 1)))
                else -> sseOpen(hello(g, mode = "delta", headSeq = after + 1),
                    rows(g, after + 1, after + 1, row(g + (after + 1), after + 1, after + 1)))
            }
        }
        val store = store(server)
        store.select(session)
        val visible = launch(start = CoroutineStart.UNDISPATCHED) { store.lane("child").collect {} }
        try {
            withTimeout(5_000) {
                store.timeline.first { it.isNotEmpty() }
                store.lane("child").first { it.loaded }
            }
            store.pause()
            assertEquals("m1", store.timeline.value.single().key)
            assertEquals("c1", store.lane("child").first().items.single().key)
            store.wake()
            withTimeout(3_000) {
                store.timeline.first { it.size == 2 }
                store.lane("child").first { it.items.size == 2 }
            }
            store.wake(networkChanged = true)
            withTimeout(3_000) {
                store.timeline.first { it.size == 3 }
                store.lane("child").first { it.items.size == 3 }
            }
            val dials = server.dials().filter { it.query["lane"] == "sub:child" }
            assertEquals(listOf(null, "1", "2"), dials.map { it.query["after"] })
        } finally {
            visible.cancelAndJoin()
        }
    }

    @Test
    fun aRedialPublishesTheLastAppliedRowEvenWhenTheServerHasNothingLeftToSend(): Unit = runBlocking {
        val server = serve { request ->
            when {
                request.path != "/api/v3/sessions/s1/sync" -> json("{}", 404)
                request.query["after"] != null -> sseOpen(hello("g1", mode = "delta", headSeq = 2))
                else -> sseOpen(hello("g1"), snapshot("g1", 1, row("a", 1, 1)), rows("g1", 2, 2, row("b", 2, 2)))
            }
        }
        val owner = StandardTestDispatcher()
        val worker = StandardTestDispatcher()
        val scope = CoroutineScope(SupervisorJob() + owner).also { scopes += it }
        val store = SessionStore(server.api, scope, InMemoryOutboxStore(), background = worker)
        suspend fun stepUntil(ready: () -> Boolean) = withTimeout(5_000) {
            while (!ready()) {
                owner.scheduler.runCurrent()
                worker.scheduler.runCurrent()
                delay(5)
            }
        }
        try {
            store.select(session)
            // The owner published the snapshot and dispatched the next row. Its background
            // application finished, but the owner has not yet received the resulting view.
            stepUntil { store.timeline.value.singleOrNull()?.key == "a" }
            store.retry()
            stepUntil { server.dials().size >= 2 && store.connection.value is RiffetConnectionState.Live }
            assertEquals("2", server.dials()[1].query["after"])
            assertEquals(listOf("a", "b"), store.timeline.value.map { it.key })
        } finally {
            scope.cancel()
            worker.scheduler.runCurrent()
            owner.scheduler.runCurrent()
        }
    }

    @Test
    fun aColdOpenDrawsTheSnapshotItsRowsAndItsControlState(): Unit = runBlocking {
        val server = serve { request ->
            when (request.path) {
                "/api/v3/sessions/s1/sync" -> sseOpen(
                    hello("g1", runs = "[${runJson("r1", "c1", state = "completed")}]"),
                    snapshot("g1", 2, userRow("user:c1", 1, 1, "hi", runId = "r1"), row("a1", 2, 2, "answer")),
                    status("busy"),
                    rows("g1", 3, 3, row("a1", 2, 3, "answer more")),
                )
                else -> json("""{"error":{"code":"NOT_FOUND","message":"no"}}""", 404)
            }
        }
        val store = store(server)
        store.select(session)
        val timeline = withTimeout(5_000) { store.timeline.first { (it.lastOrNull() as? TimelineItem.Assistant)?.text == "answer more" } }
        assertEquals(listOf("user:c1", "a1"), timeline.map { it.key })
        assertEquals("r1", assertIs<TimelineItem.User>(timeline[0]).run?.id)
        withTimeout(5_000) { store.status.first { it?.phase == NativeStatusPhase.BUSY } }
        withTimeout(5_000) { store.connection.first { it is RiffetConnectionState.Live } }
        assertNull(store.cachedAt.value)
        assertTrue(store.loaded.value)
        assertEquals(emptyList(), server.v2Calls())
    }

    @Test
    fun helloControlBeatsABusyQueueGuessAndALowerRevision(): Unit = runBlocking {
        val server = serve { request ->
            when (request.path) {
                "/api/v3/sessions/s1/sync" -> sseOpen(
                    hello(
                        "g1",
                        phase = "busy",
                        runs = "[${runJson("r1", "c1", state = "queued")}]",
                        control = controlSnapshotJson(revision = 5, placement = "sending"),
                    ),
                    controlFrame(controlSnapshotJson(revision = 4, runtime = "failed", placement = "queued", actions = """["send_now"]""", canStop = true, active = true)),
                    status("idle"),
                )
                else -> json("""{"error":{"code":"NOT_FOUND","message":"no"}}""", 404)
            }
        }
        val store = store(server)
        store.select(session)
        withTimeout(5_000) { store.status.first { it?.phase == NativeStatusPhase.IDLE } }
        assertEquals(5L, store.control.value?.revision)
        assertEquals("ready", store.control.value?.runtime)
        assertNull(store.control.value?.activeTurn)
        assertEquals(emptyList(), store.queued.value)
        assertEquals(emptyList(), store.actionsForQueued("r1", "c1"))
    }

    @Test
    fun durableStopsSettleFromHelloOnColdOpenOrRedial(): Unit = runBlocking {
        for (result in listOf("stopped", "input_retracted", "already_ended", "unconfirmed", "rejected", "future_state")) {
            val durable = InMemoryOutboxStore()
            val outbox = NativeSendOutbox(durable)
            val original = outbox.persistStop("s1", NativeStopRequest("stop-id", "thread", "turn"), streamed = true)
            val request = CompletableDeferred<Unit>()
            val dials = java.util.concurrent.atomic.AtomicInteger()
            // A producer may drop the first HTTP answer. A cold open with an empty receipt window
            // replays that exact stop, and the next hello brings the result without a control delta.
            val server = serve { call ->
                when (call.path) {
                    "/api/v3/sessions/s1/sync" -> {
                        val dial = dials.incrementAndGet()
                        val stops = if (dial == 1) "[]" else """[{"requestId":"stop-id","state":"$result"}]"""
                        val control = controlSnapshotJson(revision = dial.toLong()).dropLast(1) + ""","stops":$stops}"""
                        sseOpen(hello("g$dial", control = control), snapshot("g$dial", 1, row("start", 1, 1)))
                    }
                    "/api/sessions/s1/cancel" -> {
                        assertEquals("stream", call.query["delivery"])
                        assertEquals(original, outbox.pendingInterrupt("s1"))
                        request.complete(Unit)
                        json("""{"accepted":true,"requestId":"stop-id"}""", 202)
                    }
                    else -> json("{}", 404)
                }
            }
            val store = store(server, outbox = durable)
            store.select(session)
            withTimeout(5_000) { request.await() }
            assertTrue(store.sendState.value.interrupting)
            store.retry()
            withTimeout(5_000) { store.control.first { it?.stops?.singleOrNull()?.state == result } }
            val settled = withTimeout(5_000) { store.sendState.first { !it.interrupting } }
            assertEquals(result in listOf("unconfirmed", "rejected", "future_state"), settled.error != null, result)
            assertNull(outbox.pendingInterrupt("s1"))
            assertEquals(1, server.requests.count { it.path.endsWith("/cancel") })
        }
    }

    @Test
    fun aLaterControlRevisionReplacesTheHelloSnapshot(): Unit = runBlocking {
        val server = serve { request ->
            when (request.path) {
                "/api/v3/sessions/s1/sync" -> sseOpen(
                    hello("g1", phase = "busy", runs = "[${runJson("r1", "c1", state = "queued")}]"),
                    controlFrame(controlSnapshotJson(revision = 1, placement = "queued", actions = """["edit","cancel"]""", active = true, canStop = true)),
                    controlFrame(controlSnapshotJson(revision = 2, placement = "sending")),
                    status("idle"),
                )
                else -> json("""{"error":{"code":"NOT_FOUND","message":"no"}}""", 404)
            }
        }
        val store = store(server)
        store.select(session)
        withTimeout(5_000) { store.status.first { it?.phase == NativeStatusPhase.IDLE } }
        assertEquals(2L, store.control.value?.revision)
        assertEquals("sending", store.control.value?.inbox?.single()?.placement)
        assertEquals(emptyList(), store.queued.value)
    }

    @Test
    fun revocationDuringAnOutboxWriteStopsTheNotificationReplyBeforePosting(): Unit = runBlocking {
        val server = serve { request ->
            when (request.path) {
                "/api/sessions" -> json("[$SESSION_JSON]")
                else -> json("""{"error":{"code":"UNAUTHENTICATED","message":"no"}}""", 401)
            }
        }
        val saved = CompletableDeferred<Unit>()
        val release = java.util.concurrent.CountDownLatch(1)
        val memory = InMemoryOutboxStore()
        val outbox = object : OutboxStore by memory {
            override fun save(entry: OutboxEntry) {
                memory.save(entry)
                saved.complete(Unit)
                check(release.await(10, java.util.concurrent.TimeUnit.SECONDS))
            }
        }
        val store = store(server, TimelineCache(InMemoryLocalFiles(), server.api.baseUrl), outbox)
        val reply = async { assertFailsWith<IllegalStateException> { store.replyFor(session.id, "reply") } }
        try {
            withTimeout(5_000) { saved.await() }
            assertNull(store.latestReply(session))
            assertTrue(store.unauthenticated.value)
        } finally {
            release.countDown()
        }
        reply.await()
        assertTrue(server.requests.none { it.path.endsWith("/native/send") })
        assertTrue(memory.list(session.id).isEmpty())
    }

    @Test
    fun aLinkedRejectionFailsOnlyThePeerAndAnEntryRejectionStopsFurtherReads(): Unit = runBlocking {
        val peer = SESSION_JSON.replace("s1", "remote")
        val server = serve { request ->
            when (request.path) {
                "/api/bootstrap" -> json("""{"projects":[],"sessions":[],"terminals":[],"settings":{},"serverId":"self",
                    "servers":[{"id":"peer","name":"P","online":true,"compatible":true,"inbound":false,"outbound":true}]}""")
                "/api/servers/peer/bootstrap" -> json("""{"projects":[],"sessions":[$peer],"terminals":[],"settings":{}}""")
                else -> json("""{"error":{"code":"UNAUTHENTICATED","message":"no"}}""", 401)
            }
        }
        val store = store(server, TimelineCache(InMemoryLocalFiles(), server.api.baseUrl))
        store.refresh()
        val remote = withTimeout(5_000) { store.list.first { it.sessions.isNotEmpty() }.sessions.single() }
        assertNull(store.latestReply(remote))
        assertFalse(store.unauthenticated.value)
        store.select(remote)
        withTimeout(5_000) { store.connection.first { it is RiffetConnectionState.Failed } }
        assertFalse(store.unauthenticated.value)
        store.peerListsChanged("peer", null)
        withTimeout(5_000) { store.list.first { it.linkedStatus["peer"] == LinkedServerStatus.OFFLINE } }
        assertFalse(store.unauthenticated.value)
        assertNull(store.latestReply(session))
        assertTrue(store.unauthenticated.value)
        assertNull(store.latestReply(session))
        assertEquals(listOf("/api/servers/peer/v3/sessions/remote/timeline/changes", "/api/v3/sessions/s1/timeline/changes"),
            server.requests.map { it.path }.filter { it.endsWith("/timeline/changes") })
    }

    @Test
    fun revocationStopsAnObservedChildRedialAndPageAndKeepsTheVisibleWindow(): Unit = runBlocking {
        val redial = CompletableDeferred<Job>()
        val page = CompletableDeferred<Job>()
        val blockNext = java.util.concurrent.atomic.AtomicReference<CompletableDeferred<Job>?>()
        val server = serve { request ->
            when (request.query["lane"]) {
                "sub:visible" -> {
                    // End this stream so its redial waits in the token provider.
                    blockNext.set(redial)
                    sse(hello("g", headSeq = 2), snapshot("g", 2, row("child", 2, 2), hasBefore = true))
                }
                "sub:revoked" -> json("""{"error":{"code":"UNAUTHENTICATED","message":"no"}}""", 401)
                else -> sseOpen(hello("g", headSeq = 2), snapshot("g", 2, row("held", 2, 2), hasBefore = true))
            }
        }
        val api = RiffetApi(server.http, server.api.baseUrl, tokenProvider = {
            blockNext.getAndSet(null)?.let { waiting ->
                waiting.complete(currentCoroutineContext().job)
                awaitCancellation()
            }
            null
        }, config = server.config)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default).also { scopes += it }
        val store = SessionStore(api, scope, InMemoryOutboxStore(),
            creationOutbox = NativeSessionCreationOutbox(InMemoryLocalFiles(), api.baseUrl))
        store.select(session)
        withTimeout(5_000) {
            store.timeline.first { it.isNotEmpty() }
            // Both initial requests must have consumed their tokens before gating the next dial.
            while (server.requests.none { it.path == "/health" }) delay(1)
        }
        val visible = launch(start = CoroutineStart.UNDISPATCHED) { store.lane("visible").collect {} }
        try {
            withTimeout(5_000) {
                store.lane("visible").first { it.hasBefore }
                val streamJob = redial.await()
                blockNext.set(page)
                store.loadOlderSubagent("visible")
                val pageJob = page.await()
                store.lane("revoked").first { it.error != null }
                store.unauthenticated.first { it }
                streamJob.join()
                pageJob.join()
                assertTrue(streamJob.isCancelled && pageJob.isCancelled)
                assertTrue(visible.isActive)
                assertNull(store.loadingSubagent.value)
                store.loadOlder()
                store.loadOlderSubagent("visible")
                assertFalse(store.loadingHistory.value)
                assertNull(store.loadingSubagent.value)
                assertFalse(store.lane("new").single().loaded)
                assertEquals("held", store.timeline.value.single().key)
                assertEquals(3, server.dials().size)
            }
        } finally {
            visible.cancelAndJoin()
        }
    }

    @Test
    fun closingTheLastLaneCollectorCancelsItsPendingPageBeforeReopening(): Unit = runBlocking {
        val entered = CompletableDeferred<Unit>()
        val release = java.util.concurrent.CountDownLatch(1)
        val server = serve { request ->
            when {
                request.path.endsWith("/sync") ->
                    sseOpen(hello("g", headSeq = 2), snapshot("g", 2, row("a", 2, 2), hasBefore = true))
                request.path.endsWith("/timeline") && entered.complete(Unit) -> {
                    release.await(5, java.util.concurrent.TimeUnit.SECONDS)
                    json("""{"error":{"code":"UNAUTHENTICATED","message":"old"}}""", 401)
                }
                else -> json("""{"generation":"g","rows":[${row("older", 1, 1)}],"hasBefore":false,"hasAfter":true}""")
            }
        }
        val store = store(server)
        store.select(session)
        val first = launch { store.lane("t").collect {} }
        try {
            withTimeout(5_000) { store.lane("t").first { it.hasBefore } }
            store.loadOlderSubagent("t")
            withTimeout(5_000) { entered.await() }
            first.cancelAndJoin()
            assertNull(store.loadingSubagent.value)
            release.countDown()
            val next = launch { store.lane("t").collect {} }
            try {
                withTimeout(5_000) { store.lane("t").first { it.hasBefore } }
                store.loadOlderSubagent("t")
                withTimeout(5_000) { store.lane("t").first { it.items.size == 2 } }
                assertNull(store.subagentError.value)
                assertFalse(store.unauthenticated.value)
            } finally {
                next.cancelAndJoin()
            }
        } finally {
            release.countDown()
            first.cancelAndJoin()
        }
    }

    @Test
    fun theDeviceCopyIsDrawnFirstAndResumedFromThenPagedUp(): Unit = runBlocking {
        val server = serve { request ->
            when {
                request.path == "/api/v3/sessions/s1/sync" && request.query["after"] == "5" && request.query["generation"] == "g1" ->
                    sseOpen(hello("g1", mode = "delta", headSeq = 6, catchingUp = true), rows("g1", 6, 6, row("c", 3, 6, "new")))
                request.path == "/api/v3/sessions/s1/timeline" && request.query["before"] == "1" ->
                    json("""{"generation":"g1","rows":[${row("z", 0, 1, "oldest")}],"hasBefore":false,"hasAfter":true}""")
                else -> json("""{"error":{"code":"UNEXPECTED","message":"${request.path} ${request.query}"}}""", 400)
            }
        }
        val cache = TimelineCache(InMemoryLocalFiles(), server.api.baseUrl)
        val held = listOf(row("a", 1, 4), row("b", 2, 5)).map { RiffetJson.instance.decodeFromString(TimelineRow.serializer(), it) }
        cache.save(TimelineSnapshot("s1", generation = "g1", lastSeq = 5, hasBefore = true, rows = held))
        val store = store(server, cache)
        store.select(session)
        // Drawn from the device before the server answers, marked as the stored copy until it does.
        val resumed = withTimeout(5_000) { store.timeline.first { it.size == 3 } }
        assertEquals(listOf("a", "b", "c"), resumed.map { it.key })
        withTimeout(5_000) { store.cachedAt.first { it == null } }
        assertEquals(true, store.history.value?.hasMore)

        store.loadOlder()
        val paged = withTimeout(5_000) { store.timeline.first { it.size == 4 } }
        assertEquals("z", paged.first().key)
        withTimeout(5_000) { store.history.first { it?.hasMore == false } }

        store.flush()
        withTimeout(5_000) {
            while (cache.meta("s1")?.lastSeq != 6L || cache.meta("s1")?.rows != 4) delay(20)
        }
        assertEquals(emptyList(), server.v2Calls())
    }

    @Test
    fun aCacheMissDialsWhileTheOwnerIsBusyAndAppliesRejectionOnlyOnTheOwner(): Unit = runBlocking {
        val dial = CompletableDeferred<FakeRequest>()
        val server = serve { request ->
            dial.complete(request)
            json("""{"error":{"code":"UNAUTHENTICATED","message":"no"}}""", 401)
        }
        val owner = StandardTestDispatcher()
        val scope = CoroutineScope(SupervisorJob() + owner)
        val writes = CompletableDeferred<Unit>()
        val cache = TimelineCache(InMemoryLocalFiles(), server.api.baseUrl, previousWrites = writes)
        val store = SessionStore(server.api, scope, InMemoryOutboxStore(), timelineCache = cache,
            creationOutbox = NativeSessionCreationOutbox(InMemoryLocalFiles(), server.api.baseUrl))
        try {
            owner.scheduler.runCurrent()
            store.select(session)
            owner.scheduler.runCurrent()
            // The disk can now return a miss, but the UI dispatcher is occupied by navigation.
            writes.complete(Unit)
            val request = withTimeout(5_000) { dial.await() }
            assertEquals("/api/v3/sessions/s1/sync", request.path)
            assertNull(request.query["after"])
            assertFalse(store.unauthenticated.value)
            withTimeout(5_000) {
                while (!store.unauthenticated.value) {
                    owner.scheduler.runCurrent()
                    delay(10)
                }
            }
            assertIs<RiffetConnectionState.Failed>(store.connection.value)
            assertEquals(1, server.dials().size)
        } finally {
            scope.cancel()
            owner.scheduler.runCurrent()
        }
    }

    @Test
    fun switchingDuringCacheReadPublishesAndResumesOnlyTheNewLane(): Unit = runBlocking {
        val dial = CompletableDeferred<FakeRequest>()
        val server = serve { request ->
            dial.complete(request)
            sseOpen(hello("g2", mode = "delta", headSeq = 2))
        }
        val reading = CompletableDeferred<Unit>()
        val release = java.util.concurrent.CountDownLatch(1)
        val backing = InMemoryLocalFiles()
        val files = object : LocalFiles by backing {
            override fun read(path: String): String? {
                if (path.endsWith(".log") && reading.complete(Unit)) release.await()
                return backing.read(path)
            }
        }
        val cache = TimelineCache(files, server.api.baseUrl)
        for (seq in 1L..2L) {
            val item = RiffetJson.instance.decodeFromString(TimelineRow.serializer(), row("answer$seq", 1, seq))
            cache.save(TimelineSnapshot("s$seq", generation = "g$seq", lastSeq = seq, hasBefore = false, rows = listOf(item)))
        }
        val store = store(server, cache)
        try {
            store.select(session)
            withTimeout(5_000) { reading.await() }
            store.select(session.copy(id = "s2"))
        } finally {
            release.countDown()
        }
        val request = withTimeout(5_000) { dial.await() }
        assertEquals("/api/v3/sessions/s2/sync", request.path)
        assertEquals("g2", request.query["generation"])
        assertEquals("2", request.query["after"])
        val restored = withTimeout(5_000) { store.timeline.first { it.isNotEmpty() } }
        assertEquals(listOf("answer2"), restored.map { it.key })
    }

    @Test
    fun aLegacyCursorAheadOfItsAnswerRefreshesTheWholeWindow(): Unit = runBlocking {
        val server = serve { request ->
            when {
                request.path == "/api/v3/sessions/s1/sync" && request.query["after"] == null ->
                    sseOpen(
                        hello("g1", headSeq = 3),
                        snapshot("g1", 3, row("old", 1, 2), row("answer", 2, 3, "final reply", extra = ",\"phase\":\"final_answer\"")),
                    )
                else -> json("""{"error":{"code":"UNEXPECTED","message":"${request.path} ${request.query}"}}""", 400)
            }
        }
        val files = InMemoryLocalFiles()
        val cache = TimelineCache(files, server.api.baseUrl)
        val old = RiffetJson.instance.decodeFromString(TimelineRow.serializer(), row("old", 1, 2))
        cache.save(TimelineSnapshot("s1", generation = "g1", lastSeq = 3, hasBefore = false, rows = listOf(old)))
        val meta = assertNotNull(cache.meta("s1")).copy(version = 1)
        val path = "servers/${riffet.cache.safeName(server.api.baseUrl)}/v3/${riffet.cache.safeName("s1")}.meta"
        files.write(path, RiffetJson.instance.encodeToString(riffet.cache.TimelineMeta.serializer(), meta))

        val store = store(server, TimelineCache(files, server.api.baseUrl))
        store.select(session)
        val answer = withTimeout(5_000) { store.timeline.first { it.lastOrNull()?.key == "answer" } }
        assertEquals("final reply", assertIs<TimelineItem.Assistant>(answer.last()).text)
        assertNull(server.dials().first().query["after"])
    }

    @Test
    fun aCancelledFlushCannotLoseTheAnswerBeforeTheNextFlush(): Unit = runBlocking {
        val server = serve { request ->
            when (request.path) {
                "/api/v3/sessions/s1/sync" -> sseOpen(
                    hello("g1", mode = "delta", headSeq = 2),
                    rows("g1", 2, 2, row("answer", 2, 2, "final reply", extra = ",\"phase\":\"final_answer\"")),
                )
                else -> json("""{"error":{"code":"UNEXPECTED","message":"${request.path}"}}""", 400)
            }
        }
        val backing = InMemoryLocalFiles()
        val appendEntered = java.util.concurrent.CountDownLatch(1)
        val releaseAppend = java.util.concurrent.CountDownLatch(1)
        val failFirstAppend = java.util.concurrent.atomic.AtomicBoolean(true)
        val files = object : LocalFiles by backing {
            override fun append(path: String, text: String) {
                if (failFirstAppend.compareAndSet(true, false)) {
                    appendEntered.countDown()
                    releaseAppend.await()
                    throw IllegalStateException("interrupted append")
                }
                backing.append(path, text)
            }
        }
        val cache = TimelineCache(files, server.api.baseUrl)
        val old = RiffetJson.instance.decodeFromString(TimelineRow.serializer(), row("old", 1, 1))
        cache.save(TimelineSnapshot("s1", generation = "g1", lastSeq = 1, hasBefore = false, rows = listOf(old)))
        val store = store(server, cache)
        try {
            store.select(session)
            withTimeout(5_000) { store.timeline.first { it.lastOrNull()?.key == "answer" } }
            store.flush()
            assertTrue(withContext(Dispatchers.IO) { appendEntered.await(5, java.util.concurrent.TimeUnit.SECONDS) })
            store.flush()
            delay(100)
        } finally {
            releaseAppend.countDown()
        }
        withTimeout(5_000) {
            while (cache.meta("s1")?.lastSeq != 2L) delay(20)
        }
        val stored = assertNotNull(cache.load("s1"))
        assertEquals("final reply", assertIs<TimelineRow.Body.Assistant>(stored.rows.last().body).text)
    }

    @Test
    fun returningToLatestRestoresACappedWindowAndRejectsAnOvertakenOlderPage(): Unit = runBlocking {
        for (reopen in listOf(false, true)) {
            val pageEntered = CompletableDeferred<Unit>()
            val releasePage = java.util.concurrent.CountDownLatch(1)
            val dials = java.util.concurrent.atomic.AtomicInteger()
            val latestCalls = java.util.concurrent.atomic.AtomicInteger()
            val server = serve { request ->
                when {
                    request.path.endsWith("/sync") -> if (dials.incrementAndGet() == 1) {
                        sseOpen(hello("g1"), snapshot("g1", 5, row("c", 3, 3), row("d", 4, 4), row("e", 5, 5), hasBefore = true))
                    } else {
                        sseOpen(hello("g1"), snapshot("g1", 6, row("d", 4, 4), row("e", 5, 5), row("f", 6, 6), hasBefore = true))
                    }
                    request.query["before"] == "3" ->
                        json("""{"generation":"g1","rows":[${row("a", 1, 1)},${row("b", 2, 2)}],"hasBefore":true,"hasAfter":true}""")
                    request.query["before"] == "1" -> {
                        pageEntered.complete(Unit)
                        releasePage.await()
                        json("""{"generation":"g1","rows":[${row("z", 0, 1)}],"hasBefore":false,"hasAfter":true}""")
                    }
                    request.query["before"] == "9007199254740991" -> {
                        latestCalls.incrementAndGet()
                        json("""{"generation":"g1","rows":[${row("d", 4, 4)},${row("e", 5, 5)},${row("f", 6, 6)}],"hasBefore":true,"hasAfter":false}""")
                    }
                    else -> json("""{"error":{"code":"UNEXPECTED","message":"${request.path} ${request.query}"}}""", 400)
                }
            }
            val cache = TimelineCache(InMemoryLocalFiles(), server.api.baseUrl, window = SyncWindow(rows = 3, bytes = 1_048_576))
            val store = store(server, cache)
            try {
                store.select(session)
                withTimeout(5_000) { store.timeline.first { it.lastOrNull()?.key == "e" } }
                store.flush()
                withTimeout(5_000) {
                    while (cache.meta("s1")?.lastSeq != 5L) delay(20)
                }

                store.loadOlder()
                withTimeout(5_000) { store.hasNewerHistory.first { it } }
                assertEquals(listOf("a", "b", "c"), store.timeline.value.map { it.key }, "reopen=$reopen")
                withTimeout(5_000) { store.loadingHistory.first { !it } }
                // Flushing while away from the head (`hasAfter = true`) must NOT overwrite the resumable live-tail cache.
                store.flush()
                delay(50)
                val storedWhileAway = assertNotNull(cache.load("s1"))
                assertFalse(storedWhileAway.meta.hasAfter, "Live-tail cache must not be overwritten by an evicted older window")
                assertEquals(5L, storedWhileAway.meta.lastSeq)
                assertEquals(listOf("c", "d", "e"), storedWhileAway.rows.map { it.key })

                store.loadOlder()
                withTimeout(5_000) { pageEntered.await() }
                if (reopen) store.select(session) else store.jumpToLatest()
                withTimeout(5_000) { store.timeline.first { it.lastOrNull()?.key == "f" } }
                withTimeout(5_000) { store.hasNewerHistory.first { !it } }
                releasePage.countDown()
                delay(50)
                assertEquals(listOf("d", "e", "f"), store.timeline.value.map { it.key }, "reopen=$reopen")
                assertEquals(1, latestCalls.get(), "Returning to latest uses HTTP without tearing down the live stream")
                assertEquals(1, dials.get(), "Live SSE stream stays open across jumpToLatest (reopen=$reopen)")
                assertEquals(emptyList(), server.v2Calls())
            } finally {
                releasePage.countDown()
            }
        }
    }

    @Test
    fun reopeningWhileAnOlderPageIsInFlightKeepsTheNewestRows(): Unit = runBlocking {
        val pageEntered = CompletableDeferred<Unit>()
        val releasePage = java.util.concurrent.CountDownLatch(1)
        val dials = java.util.concurrent.atomic.AtomicInteger()
        val server = serve { request ->
            when {
                request.path.endsWith("/sync") -> {
                    dials.incrementAndGet()
                    sseOpen(hello("g1"), snapshot("g1", 3, row("a", 1, 1), row("b", 2, 2), row("c", 3, 3), hasBefore = true))
                }
                request.query["before"] == "1" -> {
                    pageEntered.complete(Unit)
                    releasePage.await()
                    json("""{"generation":"g1","rows":[${row("z", 0, 1)}],"hasBefore":false,"hasAfter":true}""")
                }
                else -> json("""{"error":{"code":"UNEXPECTED","message":"${request.path} ${request.query}"}}""", 400)
            }
        }
        val cache = TimelineCache(InMemoryLocalFiles(), server.api.baseUrl, window = SyncWindow(rows = 3, bytes = 1_048_576))
        val store = store(server, cache)
        try {
            store.select(session)
            withTimeout(5_000) { store.timeline.first { it.lastOrNull()?.key == "c" } }
            store.loadOlder()
            withTimeout(5_000) { pageEntered.await() }
            store.select(session)
            releasePage.countDown()
            withTimeout(5_000) { store.loadingHistory.first { !it } }
            delay(50)
            assertEquals(listOf("a", "b", "c"), store.timeline.value.map { it.key })
            assertEquals(false, store.hasNewerHistory.value)
            assertEquals(1, dials.get())
        } finally {
            releasePage.countDown()
        }
    }

    @Test
    fun aServerWithoutV3IsReportedAsTooOld(): Unit = runBlocking {
        val server = FakeServer { request ->
            when (request.path) {
                "/health" -> json("""{"ok":true,"protocol":{"version":2,"features":["list-etag"]}}""")
                else -> json("""{"error":{"code":"NOT_FOUND","message":"Route not found"}}""", 404)
            }
        }.also { servers += it }
        val store = store(server)
        store.select(session)
        withTimeout(5_000) { store.serverTooOld.first { it } }
        assertEquals(RiffetConnectionState.Failed(SERVER_TOO_OLD_REASON), withTimeout(5_000) { store.connection.first { it is RiffetConnectionState.Failed } })
        assertEquals(emptyList(), server.v2Calls())
    }

    @Test
    fun aCompletedSendOutsideTheSnapshotOnlyAppearsOnItsHistoryPage(): Unit = runBlocking {
        val outbox = InMemoryOutboxStore().apply {
            save(OutboxEntry("s1", NativeMessageInput("lost", "retry me"), "2026-10-25T00:00:01.500Z"))
        }
        val command = runJson("old", "command", state = "completed", delivery = "input_sent")
        val pending = runJson("new", "current", state = "running", delivery = "dispatching", at = "2026-10-25T00:00:05Z")
        val steer = runJson("steer", "guidance", state = "running", delivery = "dispatching", at = "2026-10-25T00:00:03.500Z", intent = "steer")
        val uncertain = runJson("retry", "unconfirmed", state = "interrupted", delivery = "uncertain", at = "2026-10-25T00:00:02.500Z")
        val server = serve { request ->
            when {
                request.path.endsWith("/sync") -> sseOpen(
                    hello("g1", runs = "[$command,$pending,$uncertain,$steer]"),
                    snapshot("g1", 3, row("answer", 3, 3, lastAt = "2026-10-25T00:00:03.800Z"), hasBefore = true),
                    rows("g1", 4, 4, row("latest", 4, 4)),
                )
                request.query["before"] == "3" -> json("""{"generation":"g1","rows":[${userRow("user:command", 1, 1, "/summarize", runId = "old")},${row("compressed", 2, 2, lastAt = "2026-10-25T00:00:02.800Z")}],"hasBefore":false,"hasAfter":true}""")
                else -> json("{}", 404)
            }
        }
        val cache = TimelineCache(InMemoryLocalFiles(), server.api.baseUrl, window = SyncWindow(rows = 3, bytes = 1_048_576))
        val store = store(server, cache, outbox)
        store.select(session)
        val latest = withTimeout(5_000) { store.timeline.first { items -> items.any { it.key == "latest" } } }
        assertEquals(listOf("user:lost", "user:guidance", "answer", "latest", "user:current"), latest.map { it.key })
        val recovered = assertIs<TimelineItem.User>(latest.first())
        assertTrue(messageRecovery(assertNotNull(recovered.run)).canRetry)
        store.loadOlder()
        val history = withTimeout(5_000) { store.timeline.first { items -> items.any { it.key == "compressed" } } }
        assertEquals(listOf("user:command", "user:lost", "user:unconfirmed", "compressed", "user:guidance", "answer"), history.map { it.key })
        store.jumpToLatest()
        val returned = withTimeout(5_000) { store.timeline.first { items -> items.any { it.key == "latest" } } }
        assertEquals(latest.map { it.key }, returned.map { it.key })
    }

    @Test
    fun aSendWithoutARowIsDrawnUntilTheServerRowWithItsKeyReplacesIt(): Unit = runBlocking {
        val server = serve { request ->
            when (request.path) {
                "/api/v3/sessions/s1/sync" -> sseOpen(
                    hello("g1", runs = "[${runJson("r2", "c2", state = "running", delivery = "dispatching")}]"),
                    snapshot("g1", 1, row("a1", 1, 1, "earlier")),
                    ping,
                )
                else -> json("""{"error":{"code":"NOT_FOUND","message":"no"}}""", 404)
            }
        }
        val store = store(server)
        store.select(session)
        val local = withTimeout(5_000) { store.timeline.first { it.size == 2 } }
        val pending = assertIs<TimelineItem.User>(local[1])
        assertEquals("user:c2", pending.key)
        assertEquals("r2", pending.run?.id)
        assertEquals("pending:r2", pending.event.projectionKey)

        val echoed = serve { request ->
            when (request.path) {
                "/api/v3/sessions/s1/sync" -> sseOpen(
                    hello("g1", runs = "[${runJson("r2", "c2", state = "running", delivery = "dispatching")}]"),
                    snapshot("g1", 1, row("a1", 1, 1, "earlier")),
                    rows("g1", 2, 2, userRow("user:c2", PENDING_ROW_POS, 2, "hi r2", runId = "r2", pending = "preparing")),
                    rows("g1", 3, 3, row("a2", 2, 3, "answer")),
                )
                else -> json("""{"error":{"code":"NOT_FOUND","message":"no"}}""", 404)
            }
        }
        val next = store(echoed)
        next.select(session)
        val timeline = withTimeout(5_000) { next.timeline.first { items -> items.any { it.key == "a2" } } }
        assertEquals(listOf("a1", "a2", "user:c2"), timeline.map { it.key })
        assertEquals("user:c2", timeline.last().event.projectionKey)
        assertEquals("r2", assertIs<TimelineItem.User>(timeline.last()).run?.id)
    }

    @Test
    fun expandedChildRowsAreScopedToTheOpenLaneEvenWhenMainUsesTheSameKey(): Unit = runBlocking {
        fun preview(blob: String) = row("same", 1, 1, blob, kind = "tool", extra = ""","truncated":{"blobRef":"$blob","bytes":9000}""")
            .replace(""""data":{}""", """"data":{"kind":"read","truncated":true}""")
        val server = serve { request ->
            when {
                request.path.endsWith("/sync") -> {
                    val blob = if (request.query["lane"] == "sub:child") "child" else "main"
                    sseOpen(hello("g"), snapshot("g", 1, preview(blob)))
                }
                request.path.endsWith("/blobs/child") -> json(row("same", 1, 1, kind = "tool")
                    .replace(""""data":{}""", """"data":{"kind":"read","output":"child full"}"""))
                else -> json("{}", 404)
            }
        }
        val store = store(server)
        store.select(session)
        withTimeout(5_000) {
            store.truncatedRows.first { "same" in it }
            val subscription = launch { store.lane("child").collect {} }
            val before = store.lane("child").first { it.loaded }
            val header = toolHeaderPresentation(assertIs<TimelineItem.Tool>(before.items.single()), null, false)
            assertTrue(header.truncated && header.hasDetails)
            store.holdExpandedSubagentRow("absent", "same")
            store.pause()
            assertFalse(store.expandRow("same"))
            val detail = launch(start = CoroutineStart.UNDISPATCHED) { store.holdExpandedSubagentRow("child", "same") }
            assertTrue(server.requests.none { "/blobs/" in it.path })
            store.wake()
            store.lane("child").first { it.items.singleOrNull()?.event?.data?.get("output") == JsonPrimitive("child full") }
            assertEquals(setOf("same"), store.truncatedRows.value.keys)
            assertEquals(JsonPrimitive(true), store.timeline.value.single().event.data["truncated"])
            assertEquals(listOf("child"), server.requests.filter { "/blobs/" in it.path }.map { it.path.substringAfterLast('/') })
            detail.cancelAndJoin()
            subscription.cancelAndJoin()
        }
    }

    @Test
    fun visibleFullRowsShareTheWindowUntilTheReaderLeaves(): Unit = runBlocking {
        fun preview(key: String, pos: Long) = row(key, pos, pos, extra = ""","truncated":{"blobRef":"$key","bytes":9000}""")
        val server = serve { request ->
            when {
                request.path.endsWith("/sync") -> sseOpen(hello("g1"), snapshot("g1", 2, preview("a", 1), preview("b", 2)))
                request.path.endsWith("/blobs/a") -> json(row("a", 1, 1, "a full"))
                request.path.endsWith("/blobs/b") -> json(row("b", 2, 2, "b full"))
                else -> json("{}", 404)
            }
        }
        val cache = TimelineCache(InMemoryLocalFiles(), server.api.baseUrl, window = SyncWindow(8, 12_000))
        val store = store(server, cache)
        store.select(session)
        withTimeout(5_000) {
            store.truncatedRows.first { it.size == 2 }
            val first = launch { store.holdExpandedRow("a") }
            val second = launch { store.holdExpandedRow("b") }
            store.timeline.first { rows -> rows.map { (it as TimelineItem.Assistant).text } == listOf("a full", "b full") }
            first.cancelAndJoin()
            assertEquals(setOf("a"), store.truncatedRows.value.keys)
            assertEquals(2, server.requests.count { "/blobs/" in it.path })
            store.clear()
            second.join()
        }
    }

    @Test
    fun aSharedExpansionCannotOverwriteAResetThatReusesTheRowKeyAndSeq(): Unit = runBlocking {
        val queue = java.util.concurrent.LinkedBlockingQueue<Pair<String, String>>()
        val entered = CompletableDeferred<Unit>()
        val release = java.util.concurrent.CountDownLatch(1)
        fun preview(blob: String) = row("a", 1, 1, blob, extra = ""","truncated":{"blobRef":"$blob","bytes":9000}""")
        val server = serve { request ->
            when {
                request.path.endsWith("/sync") -> sseStream(queue, hello("g1"), snapshot("g1", 1, preview("old")))
                request.path.endsWith("/blobs/old") -> {
                    entered.complete(Unit)
                    release.await(5, java.util.concurrent.TimeUnit.SECONDS)
                    json(row("a", 1, 1, "old full"))
                }
                request.path.endsWith("/blobs/new") -> json(row("a", 1, 1, "new full"))
                else -> json("{}", 404)
            }
        }
        val store = store(server)
        store.select(session)
        withTimeout(5_000) {
            store.truncatedRows.first { "a" in it }
            val first = async { store.expandRow("a") }
            entered.await()
            val second = async(start = CoroutineStart.UNDISPATCHED) { store.expandRow("a") }
            try {
                queue.put(reset("g2"))
                queue.put(snapshot("g2", 1, preview("new")))
                store.timeline.first { (it.singleOrNull() as? TimelineItem.Assistant)?.text == "new" }
                assertTrue(store.expandRow("a"))
            } finally {
                release.countDown()
            }
            assertFalse(first.await())
            assertFalse(second.await())
            assertTrue(store.expandRow("a"))
            assertEquals("new full", assertIs<TimelineItem.Assistant>(store.timeline.value.single()).text)
            assertEquals(2, server.requests.count { "/blobs/" in it.path })
        }
    }

    @Test
    fun aResetKeepsTheRowsOnScreenUntilItsSnapshotReplacesThem(): Unit = runBlocking {
        val server = serve { request ->
            when (request.path) {
                "/api/v3/sessions/s1/sync" -> sseOpen(
                    hello("g1"),
                    snapshot("g1", 1, row("a1", 1, 1, "earlier")),
                    reset("g2"),
                    snapshot("g2", 1, row("b1", 1, 1, "rebuilt")),
                )
                else -> json("""{"error":{"code":"NOT_FOUND","message":"no"}}""", 404)
            }
        }
        val store = store(server)
        store.select(session)
        val rebuilt = withTimeout(5_000) { store.timeline.first { it.firstOrNull()?.key == "b1" } }
        assertEquals(listOf("b1"), rebuilt.map { it.key })
        assertEquals("g2", store.history.value?.generation)
    }

    @Test
    fun overtakenHttpObservationsDoNotSettleOrReplaceAStillPendingProtocolRequest(): Unit = runBlocking {
        val pending = NativeInteraction(id = "A", revision = "R", kind = NativeInteractionKind.PERMISSION, title = "Approve",
            options = listOf(NativeInteractionOption("one", "One", false)),
            actions = listOf(NativeInteractionAction("approve", "Approve")), transport = "protocol")
        val changed = pending.copy(options = listOf(NativeInteractionOption("one", "One", true)))
        val opened = session.copy(nativeSessionId = "T1")
        for (mutation in listOf("content", "content ABA", "thread ABA")) {
            for (get in listOf(false, true)) {
                val core = StateStore().also { store ->
                    store.update { it.copy(epoch = 7, dial = 1, sessionId = opened.id, selected = opened).withInteraction(pending) }
                }
                val client = HttpClient(MockEngine {
                    when (mutation) {
                        "thread ABA" -> {
                            core.replaceSelected(opened.copy(nativeSessionId = "T2"))
                            core.replaceSelected(opened)
                        }
                        else -> {
                            core.reduceDial(1) { it.withInteraction(changed) }
                            if (mutation == "content ABA") core.reduceDial(1) { it.withInteraction(pending) }
                        }
                    }
                    respond(if (get) "null" else """{"status":"completed"}""",
                        headers = headersOf(HttpHeaders.ContentType, "application/json"))
                }) { installRiffetClient() }
                try {
                    val transport = SessionInteractions(RiffetApi(client, "http://localhost"), core)
                    val current = if (mutation == "content") changed else pending
                    if (get) assertEquals(current, transport.syncInteraction(), mutation)
                    else {
                        val result = transport.respondInteraction(NativeInteractionResponse("A", "R", "request-one", "approve"))
                        assertEquals(NativeInteractionResultStatus.UNCERTAIN, result.status, mutation)
                        assertEquals(current, result.interaction, "must return the store's observation, not an alleged fresh card")
                    }
                    assertEquals(current, core.value.interaction, mutation)
                    assertEquals(current, core.value.status?.interaction, mutation)
                    assertEquals(7, core.value.epoch)
                    assertEquals(1, core.value.dial)
                } finally { client.close() }
            }
        }
    }

    @Test
    fun nativeContextFramesFenceHttpButRepeatedHelloAndTheLiveStreamRemainValid(): Unit = runBlocking {
        val pending = NativeInteraction(id = "A", revision = "R", kind = NativeInteractionKind.PERMISSION, title = "Approve",
            actions = listOf(NativeInteractionAction("approve", "Approve")), transport = "protocol")
        val interaction = RiffetJson.instance.encodeToString(NativeInteraction.serializer(), pending)
        val opened = session.copy(nativeSessionId = "T1")
        val sessionJson = RiffetJson.instance.encodeToString(Session.serializer(), opened)
        fun greeting(generation: String) = hello(generation, phase = "attention", interaction = interaction)
            .let { (event, data) -> event to data.replace(SESSION_JSON, sessionJson) }
        for (change in listOf("same hello", "generation", "reset", "same generation reset", "thread")) {
            for (get in if (change == "same hello") listOf(false) else listOf(false, true)) {
                val entered = CompletableDeferred<Unit>()
                val release = java.util.concurrent.CountDownLatch(1)
                val dials = java.util.concurrent.atomic.AtomicInteger()
                val generation = if (change == "generation" || change == "reset") "g2" else "g1"
                val frames = when (change) {
                    "thread" -> arrayOf("session" to """{"session":${RiffetJson.instance.encodeToString(Session.serializer(), opened.copy(nativeSessionId = "T2"))}}""")
                    "reset", "same generation reset" -> arrayOf(reset(generation))
                    else -> arrayOf(greeting(generation), greeting(generation))
                }
                val server = serve { request ->
                    when (request.path) {
                        "/api/v3/sessions/s1/sync" -> if (dials.incrementAndGet() == 1) {
                            sseOpen(greeting("g1"), snapshot("g1", 1, row("initial", 1, 1)))
                        } else {
                            // The frames after the fence must still be handled by this same SSE.
                            sseOpen(*frames, "interaction" to """{"interaction":$interaction}""",
                                snapshot(generation, 2, row("after-context", 1, 2)),
                                rows(generation, 3, 3, row("still-live", 2, 3)))
                        }
                        "/api/sessions/s1/native/interaction" -> {
                            entered.complete(Unit)
                            release.await()
                            json(if (get) "null" else """{"status":"completed"}""")
                        }
                        else -> error("Unexpected request: ${request.path}")
                    }
                }
                val store = store(server)
                try {
                    store.select(opened)
                    withTimeout(5_000) { store.timeline.first { it.singleOrNull()?.key == "initial" } }
                    val epoch = store.openSession.value.epoch
                    val post = if (get) null else async { store.respondInteraction(NativeInteractionResponse("A", "R", "request-one", "approve")) }
                    val read = if (get) async { store.syncInteraction() } else null
                    withTimeout(5_000) { entered.await() }
                    store.retry()
                    withTimeout(5_000) { store.timeline.first { it.any { item -> item.key == "still-live" } } }
                    release.countDown()
                    if (post != null) assertEquals(if (change == "same hello") NativeInteractionResultStatus.COMPLETED else NativeInteractionResultStatus.UNCERTAIN,
                        withTimeout(5_000) { post.await() }.status, change)
                    if (read != null) assertEquals(pending, withTimeout(5_000) { read.await() }, change)
                    assertEquals(if (change == "same hello") null else pending, store.interaction.value, change)
                    assertEquals(store.interaction.value, store.status.value?.interaction, change)
                    assertEquals(epoch, store.openSession.value.epoch, change)
                    assertEquals(2, dials.get(), "observation changes must not invalidate or redial the live stream")
                } finally {
                    release.countDown()
                    store.clear()
                }
            }
        }
    }

    @Test
    fun aLocalSendStaysDrawnAcrossFastObservedAndCompletedControlFramesUntilServerRowLands(): Unit = runBlocking {
        val outbox = InMemoryOutboxStore().apply {
            save(OutboxEntry("s1", NativeMessageInput("fast-cmd", "hi fast"), "2026-10-25T00:00:05Z"))
        }
        val observedRun = """{"id":"r-fast","sessionId":"s1","commandId":"fast-cmd","prompt":"hi fast","state":"completed","createdAt":"2026-10-25T00:00:05Z","updatedAt":"2026-10-25T00:00:06Z","native":{"input":{"text":"hi fast","attachmentIds":[],"context":[]},"config":{"mode":"agent"},"fingerprint":"f","delivery":"observed","nativeMessageId":"native-u-fast","attempt":1,"configRevision":1}}"""
        val server = serve { request ->
            when (request.path) {
                "/api/v3/sessions/s1/sync" -> sseOpen(
                    hello("g1", catchingUp = true),
                    snapshot("g1", 1, row("a1", 1, 1, "earlier")),
                    "run" to """{"type":"run","run":$observedRun}""",
                    ping,
                )
                else -> json("""{"error":{"code":"NOT_FOUND","message":"no"}}""", 404)
            }
        }
        val store = store(server, outbox = outbox)
        try {
            store.select(session)
            withTimeout(5_000) {
                store.runs.first { list -> list.any { it.id == "r-fast" && it.state == RunState.COMPLETED } }
            }
            val settledWithoutRow = withTimeout(5_000) {
                store.timeline.first { items ->
                    val user = items.lastOrNull() as? TimelineItem.User
                    user?.key == "user:fast-cmd" && user.run?.id == "r-fast" && user.run?.state == RunState.COMPLETED
                }
            }
            assertEquals(listOf("a1", "user:fast-cmd"), settledWithoutRow.map { it.key })
        } finally {
            store.clear()
        }

        // Once the server user row lands, it replaces the local placeholder in place with no duplicates.
        val outbox2 = InMemoryOutboxStore().apply {
            save(OutboxEntry("s1", NativeMessageInput("fast-cmd", "hi fast"), "2026-10-25T00:00:05Z"))
        }
        val landedServer = serve { request ->
            when (request.path) {
                "/api/v3/sessions/s1/sync" -> sseOpen(
                    hello("g1", catchingUp = true),
                    snapshot("g1", 1, row("a1", 1, 1, "earlier")),
                    "run" to """{"type":"run","run":$observedRun}""",
                    rows("g1", 2, 2, userRow("user:fast-cmd", 2, 2, "hi fast", runId = "r-fast")),
                    ping,
                )
                else -> json("""{"error":{"code":"NOT_FOUND","message":"no"}}""", 404)
            }
        }
        val store2 = store(landedServer, outbox = outbox2)
        try {
            store2.select(session)
            val landed = withTimeout(5_000) {
                store2.timeline.first { items ->
                    val user = items.lastOrNull() as? TimelineItem.User
                    user?.key == "user:fast-cmd" && user.event.projectionKey == "user:fast-cmd"
                }
            }
            assertEquals(listOf("a1", "user:fast-cmd"), landed.map { it.key })
        } finally {
            store2.clear()
        }
    }

    @Test
    fun cachedQueuedRowNeverLeaksIntoTranscriptBeforeOrAfterHello(): Unit = runBlocking {
        val dialEntered = CompletableDeferred<Unit>()
        val releaseDial = java.util.concurrent.CountDownLatch(1)
        val queuedRun = runJson("r-queued", "c-queued", state = "queued", delivery = "queued")
        val control = controlSnapshotJson(
            revision = 1,
            placement = "queued",
            id = "r-queued",
            commandId = "c-queued",
            actions = """["edit","cancel"]""",
            canStop = true,
            active = true,
        )
        val server = serve { request ->
            when (request.path) {
                "/api/v3/sessions/s1/sync" -> {
                    dialEntered.complete(Unit)
                    releaseDial.await()
                    sseOpen(
                        hello("g1", mode = "delta", headSeq = 2, phase = "busy", runs = "[$queuedRun]", control = control),
                        ping,
                    )
                }
                else -> json("{}", 404)
            }
        }
        val cache = TimelineCache(InMemoryLocalFiles(), server.api.baseUrl)
        val cachedRows = listOf(
            RiffetJson.instance.decodeFromString(TimelineRow.serializer(), row("a1", 1, 1, "already sent")),
            RiffetJson.instance.decodeFromString(
                TimelineRow.serializer(),
                userRow("user:c-queued", PENDING_ROW_POS, 2, "still queued", runId = "r-queued", pending = "queued"),
            ),
        )
        cache.save(
            TimelineSnapshot(
                sessionId = "s1",
                generation = "g1",
                lastSeq = 2,
                hasBefore = false,
                hasAfter = false,
                rows = cachedRows,
                synced = true,
            ),
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default).also { scopes += it }
        val store = SessionStore(
            api = server.api,
            scope = scope,
            outboxStore = InMemoryOutboxStore(),
            creationOutbox = NativeSessionCreationOutbox(InMemoryLocalFiles(), server.api.baseUrl),
            timelineCache = cache,
        )
        val presenter = TimelinePresenter(store, scope)
        val seenKeys = java.util.Collections.synchronizedList(mutableListOf<List<String>>())
        val collectJob = scope.launch {
            presenter.content.collect { frame ->
                if (frame != null) seenKeys += frame.grouping.items.map { it.key }
            }
        }
        try {
            store.select(session)
            withTimeout(5_000) { dialEntered.await() }
            // Restored cache published while SSE Hello has not arrived yet: queued row stays out of the transcript.
            val cachedFrame = withTimeout(5_000) { presenter.content.first { it != null && it.loaded } }
            assertEquals(listOf("a1"), cachedFrame!!.grouping.items.map { it.key })
            assertEquals(listOf("a1"), store.timeline.value.map { it.key })

            releaseDial.countDown()
            withTimeout(5_000) { store.queued.first { list -> list.map { it.id } == listOf("r-queued") } }
            withTimeout(5_000) { store.connection.first { it is RiffetConnectionState.Live } }
            delay(100)
            // After Hello + delta caught up, queued message lives strictly in the queue dock, never in the transcript.
            assertEquals(listOf("r-queued"), store.queued.value.map { it.id })
            assertEquals(listOf("a1"), presenter.content.value?.grouping?.items?.map { it.key })
            assertTrue(
                seenKeys.none { "user:c-queued" in it },
                "Queued row must never appear in any presented frame, saw: $seenKeys",
            )
        } finally {
            releaseDial.countDown()
            collectJob.cancel()
            store.clear()
        }
    }

    @Test
    fun withdrawnQueuedRowNeverFlashesIntoTranscriptBeforeRowDeleteArrives(): Unit = runBlocking {
        val queuedRun = runJson("r-q1", "c-q1", state = "queued", delivery = "queued")
        val withdrawnRun = runJson("r-q1", "c-q1", state = "cancelled", delivery = "cancelled")
        val controlQueued = controlSnapshotJson(
            revision = 1,
            placement = "queued",
            id = "r-q1",
            commandId = "c-q1",
            actions = """["edit","cancel"]""",
            canStop = true,
            active = true,
        )
        val controlEmpty = """{"revision":2,"runtime":"ready","activeTurn":{"phase":"running","canStop":true,"canSteer":false},"inbox":[],"capabilities":{"canStop":true,"canSteer":false,"canSendNow":false},"activity":{}}"""
        val server = serve { request ->
            when (request.path) {
                "/api/v3/sessions/s1/sync" -> sseOpen(
                    hello("g1", phase = "busy", runs = "[$queuedRun]", control = controlQueued),
                    snapshot(
                        "g1",
                        2,
                        row("a1", 1, 1, "working"),
                        userRow("user:c-q1", PENDING_ROW_POS, 2, "withdraw me", runId = "r-q1", pending = "queued"),
                    ),
                    "run" to """{"type":"run","run":$withdrawnRun}""",
                    controlFrame(controlEmpty),
                    ping,
                )
                else -> json("{}", 404)
            }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default).also { scopes += it }
        val store = SessionStore(
            api = server.api,
            scope = scope,
            outboxStore = InMemoryOutboxStore(),
            creationOutbox = NativeSessionCreationOutbox(InMemoryLocalFiles(), server.api.baseUrl),
        )
        val presenter = TimelinePresenter(store, scope)
        val seenKeys = java.util.Collections.synchronizedList(mutableListOf<List<String>>())
        val collectJob = scope.launch {
            presenter.content.collect { frame ->
                if (frame != null) seenKeys += frame.grouping.items.map { it.key }
            }
        }
        try {
            store.select(session)
            withTimeout(5_000) { store.control.first { it?.revision == 2L } }
            delay(100)
            assertEquals(emptyList(), store.queued.value)
            assertEquals(listOf("a1"), store.timeline.value.map { it.key })
            assertEquals(listOf("a1"), presenter.content.value?.grouping?.items?.map { it.key })
            assertTrue(
                seenKeys.none { "user:c-q1" in it },
                "Withdrawn queued row must never flash into any presented frame, saw: $seenKeys",
            )
        } finally {
            collectJob.cancel()
            store.clear()
        }
    }

    @Test
    fun earlierSubagentOutsideMainWindowStreamsContentWithoutStoredTranscript(): Unit = runBlocking {
        val server = serve { request ->
            when {
                request.path == "/api/v3/sessions/s1/sync" && request.query["lane"] == "main" -> sseOpen(
                    hello("g1"),
                    snapshot("g1", 1, row("recent", 1, 1, "main tail"), hasBefore = true),
                    ping,
                )
                request.path == "/api/v3/sessions/s1/sync" && request.query["lane"] == "sub:call-old" -> sseOpen(
                    hello("g1"),
                    snapshot("g1", 2, userRow("user:child", 1, 1, "inspect code"), row("child-answer", 2, 2, "found root cause")),
                    ping,
                )
                request.path == "/api/sessions/s1/trace" -> json(
                    """{"lanes":[{"lane":"sub:call-old","toolCallId":"call-old","title":"Audit parity","subagentType":"Explore","count":2}]}""",
                )
                else -> json("{}", 404)
            }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default).also { scopes += it }
        val store = SessionStore(
            api = server.api,
            scope = scope,
            outboxStore = InMemoryOutboxStore(),
            creationOutbox = NativeSessionCreationOutbox(InMemoryLocalFiles(), server.api.baseUrl),
        )
        try {
            store.select(session)
            withTimeout(5_000) { store.timeline.first { it.singleOrNull()?.key == "recent" } }
            store.refreshSubagentLanes()
            withTimeout(5_000) { store.subagentLanes.first { it?.lanes?.size == 1 } }
            assertTrue(store.subagents.value.isEmpty(), "Earlier subagent is outside the main window")

            val page = withTimeout(5_000) {
                riffet.ui.timeline.subagentPresentation(store, "call-old").first { it.loaded && it.items.size == 2 }
            }
            assertNull(page.transcript)
            assertEquals(listOf("user:child", "child-answer"), page.items.map { it.key })
            assertEquals("Audit parity", page.info?.title)
            assertEquals("Explore", page.info?.type)
        } finally {
            store.clear()
        }
    }

    @Test
    fun bidirectionalPagingLoadsNewerAdvancesPastOversizedInclusiveRowAndPreservesWholePosGroups(): Unit = runBlocking {
        val fromQueries = mutableListOf<String>()
        val server = serve { request ->
            when {
                request.path.endsWith("/sync") -> sseOpen(
                    hello("g1"),
                    // Cap = 4: initial window holds pos 200 (2 rows sharing pos 200) and pos 300 (2 rows).
                    snapshot(
                        "g1", 4,
                        row("b1", 200, 1), row("b2", 200, 2),
                        row("c1", 300, 3), row("c2", 300, 4),
                        hasBefore = true,
                    ),
                    ping,
                )
                request.query["before"] == "200" -> json(
                    """{"generation":"g1","rows":[${row("a1", 100, 1)},${row("a2", 100, 2)}],"hasBefore":false,"hasAfter":true}""",
                )
                request.query["from"] == "200" -> {
                    fromQueries += "200"
                    // Simulate oversized exempt row at pos 200 stalling inclusive `from=200`.
                    json("""{"generation":"g1","rows":[${row("b1", 200, 1)},${row("b2", 200, 2)}],"hasBefore":true,"hasAfter":true}""")
                }
                request.query["from"] == "201" -> {
                    fromQueries += "201"
                    json("""{"generation":"g1","rows":[${row("c1", 300, 3)},${row("c2", 300, 4)}],"hasBefore":true,"hasAfter":false}""")
                }
                else -> json("""{"error":{"code":"UNEXPECTED","message":"${request.path} ${request.query}"}}""", 400)
            }
        }
        val cache = TimelineCache(InMemoryLocalFiles(), server.api.baseUrl, window = SyncWindow(rows = 4, bytes = 1_048_576))
        val store = store(server, cache)
        try {
            store.select(session)
            withTimeout(5_000) { store.timeline.first { it.size == 4 } }
            // Reader scrolled up: loadOlder prepends pos 100 (2 rows) and evicts WHOLE pos 300 group (2 rows).
            store.setReaderAtEnd(false)
            store.loadOlder()
            withTimeout(5_000) { store.hasNewerHistory.first { it } }
            assertEquals(listOf("a1", "a2", "b1", "b2"), store.timeline.value.map { it.key })

            // Reader scrolls back down: loadNewer detects inclusive stall at from=200 and advances to from=201.
            store.setReaderAtEnd(true)
            store.loadNewer()
            withTimeout(5_000) { store.hasNewerHistory.first { !it } }
            assertEquals(listOf("b1", "b2", "c1", "c2"), store.timeline.value.map { it.key })
            assertEquals(listOf("200", "201"), fromQueries)
        } finally {
            store.clear()
        }
    }

    @Test
    fun inFlightPageReconcilesConcurrentSseDeletesAndUpdatesAndFencesStaleEdge(): Unit = runBlocking {
        val pageStarted = CompletableDeferred<Unit>()
        val releasePage = java.util.concurrent.CountDownLatch(1)
        val sseQueue = java.util.concurrent.LinkedBlockingQueue<Pair<String, String>>()
        val server = serve { request ->
            when {
                request.path.endsWith("/sync") -> sseStream(
                    sseQueue,
                    hello("g1"),
                    snapshot("g1", 3, row("c", 30, 3), row("d", 40, 3), hasBefore = true),
                )
                request.query["before"] == "30" -> {
                    pageStarted.complete(Unit)
                    releasePage.await()
                    // Stale HTTP page cut before SSE seq 4..5 deleted "a" and updated "b" to seq 5.
                    json("""{"generation":"g1","rows":[${row("a", 10, 1, "stale-deleted")},${row("b", 20, 2, "old-text")}],"hasBefore":false,"hasAfter":true}""")
                }
                else -> json("""{"error":{"code":"UNEXPECTED","message":"${request.path} ${request.query}"}}""", 400)
            }
        }
        val cache = TimelineCache(InMemoryLocalFiles(), server.api.baseUrl, window = SyncWindow(rows = 10, bytes = 1_048_576))
        val store = store(server, cache)
        try {
            store.select(session)
            withTimeout(5_000) { store.timeline.first { it.map { row -> row.key } == listOf("c", "d") } }
            store.setReaderAtEnd(false)
            store.loadOlder()
            withTimeout(5_000) { pageStarted.await() }
            // While `before=30` is in flight, SSE deletes "a" (pos 10) and updates "b" (pos 20, seq 5).
            sseQueue.put("rows" to """{"type":"rows","generation":"g1","from":4,"to":5,"upserts":[${row("b", 20, 5, "fresh-text")}],"deletes":["a"]}""")
            delay(100)
            releasePage.countDown()
            withTimeout(5_000) { store.timeline.first { it.any { item -> item.key == "b" } } }
            assertEquals(listOf("b", "c", "d"), store.timeline.value.map { it.key }, "Deleted row 'a' must not resurrect")
            val updated = store.timeline.value.first { it.key == "b" } as TimelineItem.Assistant
            assertEquals("fresh-text", updated.text, "Newer SSE version of 'b' must beat stale HTTP page")
        } finally {
            releasePage.countDown()
            sseQueue.put("" to "")
            store.clear()
        }
    }

    @Test
    fun readerAtTopProtectsTopRowsFromLiveEvictionAndPendingRowsNeverCauseFalseHasAfter(): Unit = runBlocking {
        val sseQueue = java.util.concurrent.LinkedBlockingQueue<Pair<String, String>>()
        val pendingPos = PENDING_ROW_POS
        val server = serve { request ->
            when {
                request.path.endsWith("/sync") -> sseStream(
                    sseQueue,
                    hello("g1"),
                    snapshot(
                        "g1", 3,
                        row("a", 10, 1), row("b", 20, 2),
                        userRow("user:pending", pendingPos, 3, "queued-next"),
                        hasBefore = true,
                    ),
                )
                request.query["before"] == "10" -> json(
                    """{"generation":"g1","rows":[${row("z", 5, 1)}],"hasBefore":false,"hasAfter":true}""",
                )
                else -> json("""{"error":{"code":"UNEXPECTED","message":"${request.path} ${request.query}"}}""", 400)
            }
        }
        // Cap = 4: 2 placed + 1 pending + 1 prepended = 4 (all fit without evicting pending or setting hasAfter!).
        val cache = TimelineCache(InMemoryLocalFiles(), server.api.baseUrl, window = SyncWindow(rows = 4, bytes = 1_048_576))
        val store = store(server, cache)
        try {
            store.select(session)
            withTimeout(5_000) { store.timeline.first { it.size == 3 } }
            store.setReaderAtEnd(false)
            store.loadOlder()
            withTimeout(5_000) { store.timeline.first { it.firstOrNull()?.key == "z" } }
            assertFalse(store.hasNewerHistory.value, "Pending row must not trigger premature bottom eviction when window fits")
            assertEquals(listOf("z", "a", "b", "user:pending"), store.timeline.value.map { it.key })

            // Live SSE adds new row "c" pushing past cap=4 while reader is at top (`readerAtEnd = false`):
            // eviction must drop from BOTTOM (protecting "z" at top!) and flip hasNewerHistory = true.
            sseQueue.put("rows" to """{"type":"rows","generation":"g1","from":4,"to":4,"upserts":[${row("c", 30, 4)}]}""")
            withTimeout(5_000) { store.hasNewerHistory.first { it } }
            assertEquals("z", store.timeline.value.first().key, "Top row under reader must survive live SSE eviction")
        } finally {
            sseQueue.put("" to "")
            store.clear()
        }
    }

    @Test
    fun outlineJumpRequiresTheExactTurnAndCancellationKeepsTheOldWindow(): Unit = runBlocking {
        val entered = CompletableDeferred<Unit>()
        val superseded = CompletableDeferred<Unit>()
        val attempts = java.util.concurrent.atomic.AtomicInteger()
        val release = java.util.concurrent.CountDownLatch(1)
        val server = serve { request ->
            when {
                request.path.endsWith("/sync") -> sseOpen(
                    hello("g1"), snapshot("g1", 5, row("e", 50, 5), hasBefore = true), ping,
                )
                request.query["around"] == "20" -> {
                    entered.complete(Unit)
                    release.await()
                    json("""{"generation":"g1","rows":[${row("b", 20, 2)}],"hasBefore":true,"hasAfter":true}""")
                }
                request.query["around"] == "21" -> {
                    superseded.complete(Unit)
                    release.await()
                    json("""{"generation":"g1","rows":[${row("c", 21, 3)}],"hasBefore":true,"hasAfter":true}""")
                }
                request.query["around"] == "12" -> if (attempts.incrementAndGet() == 1) json("{}", 503)
                    else json("""{"generation":"g1","rows":[${row("retry", 12, 2)}],"hasBefore":true,"hasAfter":true}""")
                request.query["around"] == "30" ->
                    json("""{"error":{"code":"SYNC_GENERATION_CHANGED","message":"rotated"}}""", 409)
                else -> json("""{"generation":"g1","rows":[${row("a", 10, 1)}],"hasBefore":false,"hasAfter":true}""")
            }
        }
        val store = store(server)
        try {
            store.select(session)
            withTimeout(5_000) { store.timeline.first { it.singleOrNull()?.key == "e" } }
            assertFalse(store.jumpToTurn("another", "run:r1", 10))
            assertFalse(store.jumpToTurn("s1", "different", 10))
            assertFalse(store.jumpToTurn("s1", "run:r1", 9))
            assertEquals("e", store.timeline.value.single().key)

            val cancelled = async { store.jumpToTurn("s1", "run:r1", 20) }
            withTimeout(5_000) { entered.await() }
            cancelled.cancelAndJoin()
            withTimeout(5_000) { store.loadingHistory.first { !it } }
            assertEquals("e", store.timeline.value.single().key)

            val old = assertNotNull(store.startTurnJump("s1", "run:r1", 21))
            withTimeout(5_000) { superseded.await() }
            val retry = assertNotNull(store.startTurnJump("s1", "run:r1", 12))
            release.countDown()
            assertFalse(old.result())
            old.cancel()
            assertTrue(retry.result())
            assertEquals(2, attempts.get())
            assertEquals("retry", store.timeline.value.single().key)

            assertTrue(store.jumpToTurn("s1", "run:r1", 10))
            assertFalse(retry.succeeded)
            assertFalse(store.jumpToTurn("s1", "run:r1", 30))
            assertEquals("a", store.timeline.value.single().key)
        } finally {
            release.countDown()
            store.clear()
        }
    }

    @Test
    fun jumpToPreemptsInFlightLoadOlderAnd409DoesNotRetryOrSetHistoryError(): Unit = runBlocking {
        val olderEntered = CompletableDeferred<Unit>()
        val releaseOlder = java.util.concurrent.CountDownLatch(1)
        val conflictCalls = java.util.concurrent.atomic.AtomicInteger()
        val server = serve { request ->
            when {
                request.path.endsWith("/sync") -> sseOpen(
                    hello("g1"),
                    snapshot("g1", 5, row("d", 40, 4), row("e", 50, 5), hasBefore = true),
                    ping,
                )
                request.query["before"] == "40" -> {
                    olderEntered.complete(Unit)
                    releaseOlder.await()
                    json("""{"generation":"g1","rows":[${row("c", 30, 3)}],"hasBefore":true,"hasAfter":true}""")
                }
                request.query["around"] == "10" -> json(
                    """{"generation":"g1","rows":[${row("a", 10, 1)},${row("b", 20, 2)}],"hasBefore":false,"hasAfter":true}""",
                )
                else -> json("""{"error":{"code":"UNEXPECTED","message":"${request.path} ${request.query}"}}""", 400)
            }
        }
        val store = store(server)
        try {
            store.select(session)
            withTimeout(5_000) { store.timeline.first { it.lastOrNull()?.key == "e" } }
            store.loadOlder()
            withTimeout(5_000) { olderEntered.await() }
            // jumpTo must cancel the in-flight loadOlder instead of being dropped.
            store.jumpTo(10)
            withTimeout(5_000) { store.timeline.first { it.map { r -> r.key } == listOf("a", "b") } }
            releaseOlder.countDown()
            delay(50)
            assertEquals(listOf("a", "b"), store.timeline.value.map { it.key })

            // Verify 409 aborts immediately without 3x retry or error banner.
            val server409 = serve { req ->
                when {
                    req.path.endsWith("/sync") -> sseOpen(hello("g1"), snapshot("g1", 1, row("x", 10, 1), hasBefore = true), ping)
                    req.query["before"] == "10" -> {
                        conflictCalls.incrementAndGet()
                        json("""{"error":{"code":"SYNC_GENERATION_CHANGED","message":"rotated"}}""", 409)
                    }
                    else -> json("{}", 404)
                }
            }
            val store409 = store(server409)
            try {
                store409.select(session)
                withTimeout(5_000) { store409.timeline.first { it.singleOrNull()?.key == "x" } }
                store409.loadOlder()
                withTimeout(5_000) { store409.loadingHistory.first { !it } }
                assertEquals(1, conflictCalls.get(), "409 SYNC_GENERATION_CHANGED must not retry")
                assertNull(store409.historyError.value, "409 SYNC_GENERATION_CHANGED must not set historyError")
            } finally {
                store409.clear()
            }
        } finally {
            releaseOlder.countDown()
            store.clear()
        }
    }

    @Test
    fun helloWithTruncatedOutlineFetchesFullOutlineFromServer(): Unit = runBlocking {
        val outlineCalls = java.util.concurrent.atomic.AtomicInteger()
        val server = serve { request ->
            when (request.path) {
                "/api/v3/sessions/s1/sync" -> sseOpen(
                    "hello" to """{"type":"hello","protocol":3,"lane":"main","generation":"g1","headSeq":2,"mode":"snapshot","session":$SESSION_JSON,"status":{"phase":"idle"},"runs":[],"activities":[],"outline":{"turnCount":3,"turns":[{"turn":"t3","turnId":"id3","startPos":300,"endPos":350,"status":"completed","at":"2026-01-01T00:02:00Z","preview":"Third","rows":2}]}}""",
                    snapshot("g1", 2, row("r3", 300, 2)),
                    ping,
                )
                "/api/v3/sessions/s1/outline" -> {
                    outlineCalls.incrementAndGet()
                    assertEquals("g1", request.query["generation"])
                    json(
                        """{"turnCount":3,"turns":[
                            {"turn":"t1","turnId":"id1","startPos":100,"endPos":150,"status":"completed","at":"2026-01-01T00:00:00Z","preview":"First","rows":2},
                            {"turn":"t2","turnId":"id2","startPos":200,"endPos":250,"status":"completed","at":"2026-01-01T00:01:00Z","preview":"Second","rows":2},
                            {"turn":"t3","turnId":"id3","startPos":300,"endPos":350,"status":"completed","at":"2026-01-01T00:02:00Z","preview":"Third","rows":2}
                        ]}""",
                    )
                }
                else -> json("{}", 404)
            }
        }
        val store = store(server)
        try {
            store.select(session)
            val full = withTimeout(5_000) { store.outline.first { it != null && it.turns.size == 3 } }
            assertEquals(3L, full?.turnCount)
            assertEquals(listOf("t1", "t2", "t3"), full?.turns?.map { it.turn })
            assertEquals(1, outlineCalls.get())
        } finally {
            store.clear()
        }
    }

    private companion object {
        const val HEALTH_V3 = """{"ok":true,"version":"1.0.0","protocol":{"version":3,"features":["sync-v3"]}}"""
    }
}
