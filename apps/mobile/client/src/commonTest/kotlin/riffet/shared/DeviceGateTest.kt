package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.test.runTest
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceCapability
import riffet.contracts.DeviceErrorCode
import riffet.contracts.DeviceLease
import riffet.contracts.DeviceReport
import riffet.contracts.RiffetJson
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** The device's single entry point (docs/DEVICES.md §3, §5): side effects happen once per call id. */
class DeviceGateTest {
    private class MemoryPreferences : AppPreferences {
        private val values = mutableMapOf<String, String>()
        override fun themeMode() = ThemeMode.SYSTEM
        override fun setThemeMode(mode: ThemeMode) {}
        override fun string(key: String) = values[key]
        override fun setString(key: String, value: String?) {
            if (value == null) values.remove(key) else values[key] = value
        }
    }

    private class CountingExecutor(private val block: suspend () -> DeviceCallOutcome = { DeviceCallOutcome.success() }) : DeviceExecutor {
        var runs = 0
        override fun capabilities() = listOf(DeviceCapability.NOTIFY)
        override suspend fun execute(call: DeviceCall, api: RiffetApi): DeviceCallOutcome {
            runs++
            return block()
        }
    }

    private val answers = mutableListOf<Pair<String, DeviceCallOutcome>>()
    private val client = HttpClient(MockEngine { request ->
        val callId = request.url.encodedPath.removePrefix("/api/devices/me/calls/").removeSuffix("/result")
        answers += callId to RiffetJson.instance.decodeFromString(DeviceCallOutcome.serializer(), (request.body as TextContent).text)
        respond("{}", headers = headersOf(HttpHeaders.ContentType, "application/json"))
    }) { installRiffetClient() }
    private val api = RiffetApi(client, "http://localhost", { "wkn_0123456789abcdef_secret" })

    /** The answers go out on the mock engine's own threads; wait for them in real time. */
    private suspend fun until(done: () -> Boolean) = withContext(Dispatchers.Default) { withTimeout(5_000) { while (!done()) delay(5) } }

    private suspend fun settle() = withContext(Dispatchers.Default) { delay(200) }

    private fun call(id: String, capability: String = DeviceCapability.NOTIFY) =
        DeviceCall(id, "s1", capability, deadline = "2999-01-01T00:00:00Z", createdAt = "2026-11-04T00:00:00Z")

    @Test
    fun aReplayedCallIsAnsweredAgainWithoutRunningTwice() = runTest {
        val executor = CountingExecutor()
        val gate = DeviceGate(api, executor, DeviceCallJournal(MemoryPreferences()), backgroundScope, allowed = { true })
        gate.handle(call("c1"))
        until { answers.size == 1 }
        gate.handle(call("c1"))
        until { answers.size == 2 }
        assertEquals(1, executor.runs)
        assertEquals(listOf("c1" to DeviceCallOutcome.success(), "c1" to DeviceCallOutcome.success()), answers)
    }

    @Test
    fun aReplayedCallOnlyUsesReceiptsFromTheSamePairing() = runTest {
        val preferences = MemoryPreferences()
        val journal = DeviceCallJournal(preferences)
        val first = PairedCredential("https://a:443", "https://a", "one", deviceId = "device")
        val second = first.copy(origin = "https://b:443", baseUrl = "https://b")
        val old = DeviceCallOutcome.failure(DeviceErrorCode.DENIED)
        journal.forBinding(first.deviceBinding()).record("shared", old)
        val executor = CountingExecutor()
        val gate = DeviceGate(api, executor, journal.forBinding(second.deviceBinding()), backgroundScope, allowed = { true })
        gate.handle(call("shared"))
        until { answers.size == 1 }
        assertEquals(1, executor.runs)
        val restored = DeviceCallJournal(preferences)
        assertEquals(old, restored.forBinding(first.copy(route = "https://moved").deviceBinding()).outcome("shared"))
        assertEquals(null, restored.forBinding(first.copy(deviceId = "new").deviceBinding()).outcome("shared"))
        restored.retainBindings(setOf(first.copy(deviceId = "new").deviceBinding(), second.deviceBinding()))
        val reopened = DeviceCallJournal(preferences)
        assertEquals(null, reopened.forBinding(first.deviceBinding()).outcome("shared"))
        assertEquals(DeviceCallOutcome.success(), reopened.forBinding(second.deviceBinding()).outcome("shared"))
    }

    @Test
    fun unscopedReceiptsCannotLeakOrRepeatTheAction() = runTest {
        val preferences = MemoryPreferences()
        DeviceCallJournal(preferences).record("legacy", DeviceCallOutcome.success())
        val executor = CountingExecutor()
        val gate = DeviceGate(api, executor, DeviceCallJournal(preferences).forBinding("current"), backgroundScope, allowed = { true })
        gate.handle(call("legacy"))
        until { answers.size == 1 }
        assertEquals(0, executor.runs)
        assertEquals(DeviceErrorCode.NOT_ALLOWED, answers.single().second.code)
    }

    @Test
    fun aWakeupMustMatchTheCurrentPairingAndTheLatestUnspentLease() {
        val preferences = MemoryPreferences()
        val armed = mutableSetOf<Pair<String, DeviceLease>>()
        var now = 0L
        fun open() = DeviceLeaseBook(preferences,
            arm = { key, lease, _ -> armed.add(key to lease) },
            disarm = { key, lease -> armed.remove(key to lease) },
            now = { now },
        )
        val first = open()
        val original = DeviceLease("shared", "session", "2030-03-01T00:00:00Z")
        val later = original.copy(at = "2030-03-02T00:00:00Z")
        var active = "a"
        val a = first.forBinding("a") { active == "a" }
        a.schedule(original)
        first.pause("a")
        active = "b"
        val b = first.forBinding("b") { active == "b" }
        assertTrue(b.held().isEmpty())
        b.schedule(original)
        b.schedule(later)
        a.cancel(original.id)
        assertEquals(setOf("b" to later), armed)
        val restored = open()
        assertFalse(restored.consume("b", original.id, original.at))
        assertTrue(restored.consume("b", original.id, later.at))
        assertFalse(restored.consume("b", original.id, later.at))
        restored.restore("a")
        assertTrue("a" to original in armed)
        restored.retainBindings(setOf("b"))
        assertFalse("a" to original in armed)
        assertFalse(open().consume("a", original.id, original.at))

        val live = restored.forBinding("b") { active == "b" }
        val cancelled = original.copy(id = "cancelled")
        live.schedule(original)
        live.schedule(cancelled)
        live.cancel(cancelled.id)
        now = Long.MAX_VALUE // The OS delivered an inexact alarm after the scheduled time.
        val late = open()
        assertFalse(late.consume("b", cancelled.id, cancelled.at))
        assertTrue(late.consume("b", original.id, original.at))
        assertFalse(open().consume("b", original.id, original.at))
    }

    @Test
    fun theDeviceSwitchAndMissingCapabilitiesRefuseWithoutRunning() = runTest {
        val executor = CountingExecutor()
        var allowed = false
        val gate = DeviceGate(api, executor, DeviceCallJournal(MemoryPreferences()), backgroundScope, allowed = { allowed })
        gate.handle(call("off"))
        until { answers.size == 1 }
        allowed = true
        gate.handle(call("missing", DeviceCapability.LOCATION))
        until { answers.size == 2 }
        assertEquals(0, executor.runs)
        assertEquals(listOf("off" to DeviceErrorCode.NOT_ALLOWED, "missing" to DeviceErrorCode.CAPABILITY_MISSING), answers.map { it.first to it.second.code })
    }

    @Test
    fun aDuplicateWhileRunningIsIgnoredAndACancelSendsNothing() = runTest {
        val started = CompletableDeferred<Unit>()
        val executor = CountingExecutor { started.complete(Unit); awaitCancellation() }
        val gate = DeviceGate(api, executor, DeviceCallJournal(MemoryPreferences()), backgroundScope, allowed = { true })
        gate.handle(call("c2"))
        started.await()
        gate.handle(call("c2"))
        gate.cancel("c2")
        settle()
        assertEquals(1, executor.runs)
        assertEquals(emptyList(), answers)
    }
    @Test
    fun capabilityReportsFollowTheLatestForegroundState() = runTest {
        val offlineStarted = CompletableDeferred<Unit>()
        val finishOffline = CompletableDeferred<Unit>()
        val reports = mutableListOf<List<String>>()
        val http = HttpClient(MockEngine { request ->
            val report = RiffetJson.instance.decodeFromString(DeviceReport.serializer(), (request.body as TextContent).text)
            reports += report.capabilities
            if (report.capabilities.isEmpty()) {
                offlineStarted.complete(Unit)
                finishOffline.await()
            }
            respond("""{"id":"device","name":"Riffet","createdAt":"now","online":true}""",
                headers = headersOf(HttpHeaders.ContentType, "application/json"))
        }) { installRiffetClient() }
        try {
            val on = listOf(DeviceCapability.RIFFET_APPEARANCE)
            var capabilities = on
            val deviceApi = RiffetApi(http, "http://localhost", { "wkn_0123456789abcdef_secret" })
            val executor = object : DeviceExecutor {
                override fun capabilities() = capabilities
                override suspend fun execute(call: DeviceCall, api: RiffetApi) = DeviceCallOutcome.success()
            }
            val gate = DeviceGate(deviceApi, executor, DeviceCallJournal(MemoryPreferences()), backgroundScope)
            val leases = object : DeviceLeaseScheduler {
                override fun schedule(lease: DeviceLease) {}
                override fun cancel(id: String) {}
                override fun held() = emptySet<String>()
            }
            val channel = DeviceChannel(deviceApi, executor, gate, leases, "android", "test",
                allowed = { true }, installationId = { "test" })
            channel.report()
            capabilities = emptyList()
            val leaving = launch { channel.reportIfChanged() }
            offlineStarted.await()
            capabilities = on
            val returning = launch(start = CoroutineStart.UNDISPATCHED) { channel.reportIfChanged() }
            finishOffline.complete(Unit)
            leaving.join()
            returning.join()
            assertEquals(listOf(on, emptyList(), on), reports)
        } finally {
            http.close()
        }
    }

}
