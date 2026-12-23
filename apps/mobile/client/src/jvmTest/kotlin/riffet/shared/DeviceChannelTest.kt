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
import kotlin.test.assertFalse
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

class DeviceChannelTest {
    @Test
    fun disconnectCancelsConditionalCallsBeforeRedialWhileOtherCallsCanFinish() = runBlocking {
        val frames = LinkedBlockingQueue<Pair<String, String>>()
        val bound = listOf("conditional", "watch_frame", "act_if_unchanged")
        val started = bound.associateWith { CompletableDeferred<Unit>() }
        val ended = bound.associateWith { CompletableDeferred<Unit>() }
        val normalStarted = CompletableDeferred<Unit>()
        val finishNormal = CompletableDeferred<Unit>()
        val normalAnswered = CompletableDeferred<Unit>()
        val conditionalAnswered = CompletableDeferred<Unit>()
        fun call(id: String) = DeviceCall(
            id, "s1", if (id == "conditional") DeviceCapability.SCREEN_ACT_CONDITIONAL else DeviceCapability.PLUGIN_CALL,
            args = buildJsonObject {
                if (id != "conditional") {
                    put("pluginId", "riffet.mobile.screen-agent")
                    put("op", if (id == "cancelled") "act_if_unchanged" else id)
                }
            }, deadline = "2999-01-01T00:00:00Z", createdAt = "2026-11-04T00:00:00Z",
        )
        var cancelledRan = false
        val executor = object : DeviceExecutor {
            override fun capabilities() = listOf(DeviceCapability.SCREEN_ACT_CONDITIONAL, DeviceCapability.PLUGIN_CALL)
            override suspend fun execute(call: DeviceCall, api: RiffetApi): DeviceCallOutcome {
                if (call.callId == "cancelled") cancelledRan = true
                if (call.callId in bound) {
                    try {
                        started.getValue(call.callId).complete(Unit)
                        awaitCancellation()
                    } finally {
                        ended.getValue(call.callId).complete(Unit)
                    }
                }
                normalStarted.complete(Unit)
                finishNormal.await()
                return DeviceCallOutcome.success()
            }
        }
        FakeServer { request ->
            when (request.path) {
                "/api/devices/me" -> FakeResponse.Json("""{"id":"device","name":"Riffet","createdAt":"now","online":true}""")
                "/api/devices/me/stream" -> FakeResponse.SseStream("", frames)
                "/api/devices/me/calls/status/result" -> {
                    normalAnswered.complete(Unit)
                    FakeResponse.Json("{}")
                }
                in bound.map { "/api/devices/me/calls/$it/result" } -> {
                    conditionalAnswered.complete(Unit)
                    FakeResponse.Json("{}")
                }
                else -> FakeResponse.Json("{}", status = 404)
            }
        }.use { server ->
            val config = RiffetClientConfig(retry = RetryPolicy(initialDelay = 1.minutes, maxDelay = 1.minutes, jitter = 0.0))
            val api = RiffetApi(server.http, server.api.baseUrl, config = config)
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
                val gate = DeviceGate(api, executor, DeviceCallJournal(preferences), this, allowed = { true })
                val channel = DeviceChannel(api, executor, gate, leases, "android", "test",
                    allowed = { true }, installationId = { "test" })
                val stream = launch { channel.run() }
                try {
                    gate.handle(call("cancelled"), stream)
                    gate.cancel("cancelled")
                    yield()
                    assertFalse(cancelledRan)
                    for (id in bound + "status") {
                        frames.add("call" to RiffetJson.instance.encodeToString(DeviceCall.serializer(), call(id)))
                    }
                    started.values.forEach { it.await() }
                    normalStarted.await()
                    frames.add("" to "") // End the SSE connection while all calls are waiting.
                    ended.values.forEach { it.await() }
                    finishNormal.complete(Unit)
                    normalAnswered.await()
                    assertFalse(conditionalAnswered.isCompleted)
                } finally {
                    stream.cancelAndJoin()
                }
            }
        }
    }
}
