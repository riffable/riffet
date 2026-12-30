package riffet.shared

import java.util.concurrent.LinkedBlockingQueue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceCapability
import riffet.contracts.DeviceLease
import riffet.contracts.RiffetJson
import riffet.sync.FakeResponse
import riffet.sync.FakeServer
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertFalse
import kotlin.time.Duration.Companion.seconds

class DeviceChannelTest {
    @Test
    fun disconnectCancelsScreenWritesBeforeRedialWhileOtherCallsCanFinish() = runBlocking {
        val frames = LinkedBlockingQueue<Pair<String, String>>()
        val visual = listOf("act_if_unchanged", "act_and_observe", "entry_if_unchanged", "round_if_unchanged", "exit_if_unchanged", "act_gestures")
        val writes = listOf("act", "launch", "open", "url", "conditional", "virtual-tap") + visual
        val frameReads = listOf("capture_frame", "wait_visual", "watch_frame")
        val realtime = listOf("start", "summary", "intent", "stop")
        val bound = writes + frameReads + realtime
        val started = bound.associateWith { CompletableDeferred<Unit>() }
        val ended = bound.associateWith { CompletableDeferred<Unit>() }
        val keys = mutableMapOf<String, String>()
        val reconnected = CompletableDeferred<String>()
        val reads = listOf("status", "list")
        val captures = listOf("virtual-capture", "decision-watch", "ordinary-watch")
        val captureSent = captures.associate { "/api/devices/me/calls/$it/result" to CompletableDeferred<Unit>() }
        val normalStarted = reads.associateWith { CompletableDeferred<Unit>() }
        val finishNormal = CompletableDeferred<Unit>()
        val normalAnswered = reads.associate { "/api/devices/me/calls/$it/result" to CompletableDeferred<Unit>() }
        val boundAnswered = CompletableDeferred<Unit>()
        fun call(id: String) = DeviceCall(
            id, "s1", when (id) {
                "act" -> DeviceCapability.SCREEN_ACT
                "launch", "list" -> DeviceCapability.APP_LAUNCH
                "open" -> DeviceCapability.APP_OPEN
                "url" -> DeviceCapability.OPEN_URL
                "conditional" -> DeviceCapability.SCREEN_ACT_CONDITIONAL
                else -> DeviceCapability.PLUGIN_CALL
            },
            args = buildJsonObject {
                if (id == "list") put("list", true)
                if (id == "url") put("url", "https://example.org/")
                if (id in realtime) {
                    put("pluginId", "riffet.mobile.realtime-canvas")
                    put("op", id)
                }
                if (id.startsWith("virtual-")) {
                    put("pluginId", "riffet.mobile.virtual-screen")
                    put("op", id.removePrefix("virtual-"))
                }
                if (id == "decision-watch" || id == "ordinary-watch") {
                    put("pluginId", "riffet.mobile.screen-agent")
                    put("op", "watch_frame")
                    put("args", buildJsonObject {
                        put("frameId", "frame")
                        if (id == "decision-watch") put("decisionWatch", true)
                    })
                }
                if (id in visual || id in frameReads || id in listOf("status", "cancelled", "new-write")) {
                    put("pluginId", "riffet.mobile.screen-agent")
                    put("op", if (id in listOf("cancelled", "new-write")) "act_if_unchanged" else id)
                }
            }, deadline = "2999-01-01T00:00:00Z", createdAt = "2026-11-04T00:00:00Z",
        )
        var cancelledRan = false
        var urlLaunches = 0
        val executor = object : DeviceExecutor {
            override fun capabilities() = DeviceCapability.T1 + DeviceCapability.PLUGIN_CALL + DeviceCapability.OPEN_URL
            override suspend fun execute(call: DeviceCall, api: RiffetApi): DeviceCallOutcome {
                val key = screenObservationKey(call.sessionId)
                if (call.callId == "virtual-capture") {
                    return DeviceCallOutcome.success(buildJsonObject { put("jpegBase64", "inline-frame") })
                }
                if (call.callId.endsWith("-watch")) {
                    return DeviceCallOutcome.success(buildJsonObject { put("changed", true) })
                }
                if (call.callId == "new-write") {
                    reconnected.complete(key)
                    awaitCancellation()
                }
                keys[call.callId] = key
                if (call.capability == DeviceCapability.OPEN_URL) urlLaunches++
                if (call.callId == "cancelled") cancelledRan = true
                if (call.callId in bound) {
                    try {
                        started.getValue(call.callId).complete(Unit)
                        awaitCancellation()
                    } finally {
                        ended.getValue(call.callId).complete(Unit)
                    }
                }
                normalStarted.getValue(call.callId).complete(Unit)
                finishNormal.await()
                return DeviceCallOutcome.success()
            }
        }
        FakeServer { request ->
            when (request.path) {
                "/api/devices/me" -> FakeResponse.Json("""{"id":"device","name":"Riffet","createdAt":"now","online":true}""")
                "/api/devices/me/stream" -> FakeResponse.SseStream("", frames)
                in captureSent -> {
                    captureSent.getValue(request.path).complete(Unit)
                    FakeResponse.Json("{}")
                }
                in normalAnswered -> {
                    normalAnswered.getValue(request.path).complete(Unit)
                    FakeResponse.Json("{}")
                }
                in bound.map { "/api/devices/me/calls/$it/result" } -> {
                    boundAnswered.complete(Unit)
                    FakeResponse.Json("{}")
                }
                else -> FakeResponse.Json("{}", status = 404)
            }
        }.use { server ->
            val api = server.api
            val preferences = object : AppPreferences {
                override fun themeMode() = ThemeMode.SYSTEM
                override fun setThemeMode(mode: ThemeMode) {}
                override fun string(key: String): String? = null
                override fun setString(key: String, value: String?) {}
            }
            val leases = object : DeviceLeaseScheduler {
                override fun schedule(lease: DeviceLease) {}
                override fun cancel(id: String) {}
                override fun held() = emptySet<String>()
            }
            withTimeout(5.seconds) {
                val journal = DeviceCallJournal(preferences)
                val gate = DeviceGate(api, executor, journal, this, allowed = { true })
                val channel = DeviceChannel(api, executor, gate, leases, "android", "test",
                    allowed = { true }, installationId = { "test" })
                val stream = launch { channel.run() }
                try {
                    gate.handle(call("cancelled"), DeviceDial(stream))
                    gate.cancel("cancelled")
                    yield()
                    assertFalse(cancelledRan)
                    for (id in captures) {
                        frames.add("call" to RiffetJson.instance.encodeToString(DeviceCall.serializer(), call(id)))
                    }
                    captureSent.values.forEach { it.await() }
                    assertEquals(null, journal.outcome("virtual-capture"))
                    assertEquals(null, journal.outcome("decision-watch"))
                    assertEquals(true, journal.outcome("ordinary-watch")?.ok)
                    for (id in bound + reads) {
                        frames.add("call" to RiffetJson.instance.encodeToString(DeviceCall.serializer(), call(id)))
                    }
                    started.values.forEach { it.await() }
                    normalStarted.values.forEach { it.await() }
                    frames.add("" to "") // End the SSE connection while all calls are waiting.
                    ended.values.forEach { it.await() }
                    for (id in writes + (realtime - "summary")) assertEquals("DEVICE_RESULT_UNKNOWN", journal.outcome(id)?.code)
                    // New call id, same conversation and executor. Neither frames nor snapshots from
                    // the old connection are available to this new write.
                    assertEquals(1, keys.values.toSet().size)
                    frames.add("call" to RiffetJson.instance.encodeToString(DeviceCall.serializer(), call("new-write")))
                    assertNotEquals(keys.getValue("status"), reconnected.await())
                    finishNormal.complete(Unit)
                    normalAnswered.values.forEach { it.await() }
                    assertFalse(boundAnswered.isCompleted)
                    // An old server may replay an interrupted launch. Answer from the journal only.
                    frames.add("call" to RiffetJson.instance.encodeToString(DeviceCall.serializer(), call("url")))
                    boundAnswered.await()
                    assertEquals(1, urlLaunches)
                    assertEquals("DEVICE_RESULT_UNKNOWN", journal.outcome("url")?.code)
                } finally {
                    stream.cancelAndJoin()
                }
            }
        }
    }

    @Test
    fun journalEvictsReadReceiptsBeforeLiveWritesAndDecodesFreshReplay() {
        var persisted: String? = null
        val preferences = object : AppPreferences {
            override fun themeMode() = ThemeMode.SYSTEM
            override fun setThemeMode(mode: ThemeMode) {}
            override fun string(key: String): String? = persisted
            override fun setString(key: String, value: String?) { persisted = value }
        }
        var clock = 10_000L
        val journal = DeviceCallJournal(preferences, now = { clock }).forBinding("server-a")
        val liveWrite = DeviceCallOutcome.success(buildJsonObject { put("step", "written") })
        journal.record("write-1", liveWrite, keepUntil = clock + 60_000L)
        // 120 read receipts (keepUntil = 0L) must not evict a live write receipt.
        for (i in 1..120) {
            clock += 10L
            journal.record("read-$i", DeviceCallOutcome.success(buildJsonObject { put("n", i) }), keepUntil = 0L)
        }
        val replayed = journal.outcome("write-1")
        assertEquals(liveWrite, replayed)
        assertFalse(replayed === liveWrite)
        // Reload from persisted JSON to verify lazy per-entry encoding round-trips cleanly.
        val reloaded = DeviceCallJournal(preferences, now = { clock }).forBinding("server-a")
        assertEquals(liveWrite, reloaded.outcome("write-1"))
    }
}
