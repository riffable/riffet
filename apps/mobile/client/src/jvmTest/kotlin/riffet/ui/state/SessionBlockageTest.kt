package riffet.ui.state

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.encodeToString
import riffet.contracts.*
import riffet.sync.FakeServer
import riffet.sync.json
import riffet.sync.sseOpen
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.*

class SessionBlockageTest {
    @Test
    fun lateActionDoesNotSettleANewerRequestAfterTheSameBlockageReturns(): Unit = runBlocking {
        val stamp = "2026-01-01T00:00:00Z"
        val session = Session(id = "s", projectId = "p", kind = SessionKind.NATIVE, title = "Task", tags = emptyList(), state = SessionState.IDLE,
            mode = "agent", createdAt = stamp, updatedAt = stamp)
        val action = SessionBlockageAction("end-runtime", "same-version")
        val blockage = SessionBlockage("b", "release_input", "stop_release_unconfirmed", stamp,
            target = SessionBlockageTarget(runId = "r"), actions = listOf(action))
        val started = List(2) { CompletableDeferred<Unit>() }
        val release = List(2) { CountDownLatch(1) }
        val dials = AtomicInteger()
        val mutations = AtomicInteger()
        val server = FakeServer { request ->
            when (request.path) {
                "/health" -> json("""{"ok":true,"protocol":{"version":3,"features":["sync-v3"]}}""")
                "/api/v3/sessions/s/sync" -> {
                    val dial = dials.incrementAndGet()
                    val control = SessionControlSnapshot(dial.toLong(), "ready", inbox = emptyList(),
                        capabilities = SessionControlCapabilities(false, false, false), activity = NativeActivitySummary(),
                        blockage = blockage.takeUnless { dial == 2 })
                    val hello = SyncFrame.Hello(3, "main", "g$dial", 0, SyncMode.SNAPSHOT, session,
                        NativeStatus(NativeStatusPhase.IDLE), runs = emptyList(), activities = emptyList(),
                        outline = SyncOutline(0, emptyList()), control = control)
                    sseOpen(
                        "hello" to RiffetJson.instance.encodeToString(SyncFrame.serializer(), hello),
                        "snapshot" to RiffetJson.instance.encodeToString(SyncFrame.serializer(), SyncFrame.Snapshot("g$dial", 0, 0, true, emptyList(), false)),
                    )
                }
                "/api/sessions/s/native/runs/r/resolve" -> {
                    val index = mutations.getAndIncrement()
                    if (index >= release.size) json("{}", 500)
                    else { started[index].complete(Unit); release[index].await(); json("{}") }
                }
                else -> json("{}", 404)
            }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = SessionStore(server.api, scope)
        try {
            withTimeout(10_000) {
                store.select(session)
                store.openSession.first { it.connection is RiffetConnectionState.Live && it.control?.blockage == blockage }
                val old = async { store.runBlockageAction(blockage, action) }
                started[0].await()
                store.retry()
                store.openSession.first { it.connection is RiffetConnectionState.Live && it.control != null && it.control.blockage == null }
                store.retry()
                store.openSession.first { it.connection is RiffetConnectionState.Live && it.control?.blockage == blockage }
                val newer = async { store.runBlockageAction(blockage, action) }
                started[1].await()
                release[0].countDown()
                old.await()
                assertTrue(store.blockageActionPending.value)
                assertEquals(2, mutations.get())
                release[1].countDown()
                newer.await()
                assertFalse(store.blockageActionPending.value)
            }
        } finally {
            release.forEach { it.countDown() }
            store.clear()
            scope.cancel()
            server.close()
        }
    }

    @Test
    fun versionedActionsDeduplicateAcrossChecksAndRefreshOnConflict(): Unit = runBlocking {
        val stamp = "2026-01-01T00:00:00Z"
        val session = Session(id = "s", projectId = "p", kind = SessionKind.NATIVE, title = "Task", tags = emptyList(), state = SessionState.IDLE,
            mode = "agent", createdAt = stamp, updatedAt = stamp)
        val action = SessionBlockageAction("end-runtime", "version-one")
        val blockage = SessionBlockage("b", "release_input", "stop_release_unconfirmed", stamp,
            target = SessionBlockageTarget(runId = "r"), actions = listOf(action))
        val snapshot = SessionControlSnapshot(1, "ready", inbox = emptyList(),
            capabilities = SessionControlCapabilities(false, false, false), activity = NativeActivitySummary(), blockage = blockage)
        val next = blockage.copy(actions = listOf(action.copy(token = "retry-version")))
        val started = CompletableDeferred<Unit>()
        val release = CountDownLatch(1)
        val dials = AtomicInteger()
        val mutations = AtomicInteger()
        val checks = AtomicInteger()
        // Reuse the real CIO/SSE transport used by SessionSyncTest. Real clocks keep an idle
        // stream's watchdog from jumping ahead of the test's next HTTP action.
        val server = FakeServer { request ->
            when (request.path) {
                "/health" -> json("""{"ok":true,"protocol":{"version":3,"features":["sync-v3"]}}""")
                "/api/v3/sessions/s/sync" -> {
                    val dial = dials.incrementAndGet()
                    val wait = when (dial) {
                        1 -> blockage
                        2 -> next
                        else -> blockage.copy(actions = listOf(action.copy(token = "version-two")))
                    }
                    val hello = SyncFrame.Hello(3, "main", "g$dial", 0, SyncMode.SNAPSHOT, session,
                        NativeStatus(NativeStatusPhase.IDLE), runs = emptyList(), activities = emptyList(),
                        outline = SyncOutline(0, emptyList()), control = snapshot.copy(revision = dial.toLong(), blockage = wait))
                    sseOpen(
                        "hello" to RiffetJson.instance.encodeToString(SyncFrame.serializer(), hello),
                        "snapshot" to RiffetJson.instance.encodeToString(SyncFrame.serializer(), SyncFrame.Snapshot("g$dial", 0, 0, true, emptyList(), false)),
                    )
                }
                "/api/sessions/s/native/runs/r/resolve" -> {
                    if (mutations.incrementAndGet() == 1) { started.complete(Unit); release.await(); json("{}") }
                    else json("""{"error":{"code":"NATIVE_RECOVERY_BUSY","message":"busy"}}""", 409)
                }
                "/api/sessions/s/native/runs/r/check" -> {
                    checks.incrementAndGet()
                    json("""{"canContinue":false,"queuedRunIds":[],"run":{"id":"r","commandId":"c","sessionId":"s","prompt":"x","state":"interrupted","createdAt":"$stamp","updatedAt":"$stamp"}}""")
                }
                else -> json("{}", 404)
            }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = SessionStore(server.api, scope)
        try {
            withTimeout(10_000) {
                store.select(session)
                store.openSession.first { it.connection is RiffetConnectionState.Live && it.control?.blockage == blockage }
                val pending = async { store.runBlockageAction(blockage, action) }
                started.await()
                store.runBlockageAction(blockage, action)
                assertEquals(1, mutations.get())
                release.countDown()
                pending.await()
                store.runBlockageAction(blockage, SessionBlockageAction("check-status", action.token))
                assertEquals(1, checks.get())
                store.runBlockageAction(blockage, action)
                assertEquals(1, mutations.get())
                // A newly offered token in the same blockage must be allowed; its 409 re-reads the stream.
                store.retry()
                store.openSession.first { it.connection is RiffetConnectionState.Live && it.control?.blockage == next }
                store.runBlockageAction(next, next.actions.single())
                val refreshed = store.openSession.first { it.connection is RiffetConnectionState.Live &&
                    it.control?.blockage?.actions?.singleOrNull()?.token == "version-two" }
                assertFalse(refreshed.blockageActionPending)
                assertEquals(2, mutations.get())
                assertEquals(3, server.dials().size)
            }
        } finally {
            release.countDown()
            store.clear()
            scope.cancel()
            server.close()
        }
    }
}
