package riffet.ui.plugins

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import riffet.contracts.RiffetJson
import riffet.shared.PluginCommandResult
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class PluginBridgeDispatcherTest {
    private class FakeServices(
        var activeState: Boolean = true,
        val onQuery: suspend (String, JsonObject?) -> JsonElement = { _, _ -> buildJsonObject { put("ok", JsonPrimitive(true)) } },
        val onCommand: suspend (String, Map<String, JsonElement>) -> PluginCommandResult = { _, _ -> PluginCommandResult(kind = "done") },
    ) : PluginBridgeServices {
        val notices = mutableListOf<Pair<String, String>>()
        val openedUrls = mutableListOf<String>()
        override fun context() = PluginBridgeContext(serviceId = "srv-1", instanceId = "inst-1", visible = true, locale = "zh-Hans")
        override fun theme() = PluginBridgeTheme(scheme = "dark", vars = mapOf("--bg" to "#111111", "--fg" to "#eeeeee"))
        override fun active() = activeState
        override fun notify(tone: String, text: String) { notices += tone to text }
        override fun openExternal(url: String) { openedUrls += url }
        override suspend fun executeCommand(commandId: String, args: Map<String, JsonElement>) = onCommand(commandId, args)
        override suspend fun queryPlugin(queryId: String, params: JsonObject?) = onQuery(queryId, params)
    }

    private fun grant(externalLinks: Boolean = false) = PluginBridgeGrant(
        pluginId = "bytedance.kaboo-usage",
        capabilities = emptySet(),
        commands = setOf("bytedance.kaboo-usage/refresh"),
        queries = setOf("bytedance.kaboo-usage/overview"),
        externalLinks = externalLinks,
    )

    private fun parse(raw: String): JsonObject = RiffetJson.instance.parseToJsonElement(raw).jsonObject

    @Test
    fun answersHandshakeMethodsAndCarriesViewportMetadata() = runTest {
        val sent = mutableListOf<String>()
        val dispatcher = PluginBridgeDispatcher(this, grant(), FakeServices(), baseStyleVersion = 3, send = sent::add)

        dispatcher.onMessage("""{"id":1,"method":"host.info"}""")
        dispatcher.onMessage("""{"id":2,"method":"context.get"}""")
        dispatcher.onMessage("""{"id":3,"method":"theme.get"}""")
        advanceUntilIdle()

        assertEquals(3, sent.size)
        val info = parse(sent[0])["result"]!!.jsonObject
        assertEquals("web", info["platform"]!!.jsonPrimitive.content)
        assertEquals("compact", info["viewport"]!!.jsonPrimitive.content)
        assertEquals("coarse", info["pointer"]!!.jsonPrimitive.content)
        assertTrue(info["methods"]!!.jsonArray.any { it.jsonPrimitive.content == "plugin.query" })
        assertEquals("srv-1", parse(sent[1])["result"]!!.jsonObject["serviceId"]!!.jsonPrimitive.content)
        assertEquals("dark", parse(sent[2])["result"]!!.jsonObject["scheme"]!!.jsonPrimitive.content)
        dispatcher.close()
    }

    @Test
    fun enforcesQueryAndCommandGrants() = runTest {
        val sent = mutableListOf<String>()
        val dispatcher = PluginBridgeDispatcher(this, grant(), FakeServices(), baseStyleVersion = 3, send = sent::add)

        dispatcher.onMessage("""{"id":1,"method":"plugin.query","params":{"id":"bytedance.kaboo-usage/overview","params":{"period":"day"}}}""")
        dispatcher.onMessage("""{"id":2,"method":"plugin.query","params":{"id":"other.plugin/secret"}}""")
        dispatcher.onMessage("""{"id":3,"method":"commands.execute","params":{"id":"bytedance.kaboo-usage/refresh","args":{"period":"day"}}}""")
        dispatcher.onMessage("""{"id":4,"method":"commands.execute","params":{"id":"bytedance.kaboo-usage/undeclared"}}""")
        advanceUntilIdle()

        assertEquals(true, parse(sent[0])["result"]!!.jsonObject["ok"]!!.jsonPrimitive.content.toBoolean())
        assertEquals("forbidden", parse(sent[1])["error"]!!.jsonObject["code"]!!.jsonPrimitive.content)
        assertEquals("done", parse(sent[2])["result"]!!.jsonObject["kind"]!!.jsonPrimitive.content)
        assertEquals("forbidden", parse(sent[3])["error"]!!.jsonObject["code"]!!.jsonPrimitive.content)
        dispatcher.close()
    }

    @Test
    fun guardsExternalLinksAndForwardsOwnPluginDataEventsOnly() = runTest {
        val sent = mutableListOf<String>()
        val services = FakeServices(activeState = true)
        val dataEvents = MutableSharedFlow<String>(extraBufferCapacity = 4)
        val dispatcher = PluginBridgeDispatcher(this, grant(externalLinks = true), services, baseStyleVersion = 3, send = sent::add, dataEvents = dataEvents)
        runCurrent()

        dispatcher.onMessage("""{"id":1,"method":"navigation.openExternal","params":{"url":"https://user:pass@example.com"}}""")
        dispatcher.onMessage("""{"id":2,"method":"navigation.openExternal","params":{"url":"https://example.com/docs"}}""")
        dataEvents.emit("""{"pluginId":"other.plugin","topic":"x"}""")
        dataEvents.emit("""{"pluginId":"bytedance.kaboo-usage","topic":"overview"}""")
        advanceUntilIdle()

        val badUrlReply = sent.map(::parse).firstOrNull { it["id"]?.jsonPrimitive?.content == "1" }
        assertNotNull(badUrlReply)
        assertEquals("invalid_params", badUrlReply["error"]!!.jsonObject["code"]!!.jsonPrimitive.content)
        assertEquals(listOf("https://example.com/docs"), services.openedUrls)
        val pushed = sent.map(::parse).filter { it["event"]?.jsonPrimitive?.content == "plugin.data" }
        assertEquals(1, pushed.size)
        assertEquals("overview", pushed[0]["data"]!!.jsonObject["topic"]!!.jsonPrimitive.content)
        dispatcher.close()
    }

    @Test
    fun supportsCancellationAndRateLimiting() = runTest {
        val gate = CompletableDeferred<JsonElement>()
        val sent = mutableListOf<String>()
        val services = FakeServices(onQuery = { _, _ -> gate.await() })
        val dispatcher = PluginBridgeDispatcher(this, grant(), services, baseStyleVersion = 3, send = sent::add, nowMillis = { 1_000L })

        dispatcher.onMessage("""{"id":1,"method":"plugin.query","params":{"id":"bytedance.kaboo-usage/overview"}}""")
        dispatcher.onMessage("""{"cancel":1}""")
        for (i in 2..(PluginBridgeLimits.PENDING + 2)) {
            dispatcher.onMessage("""{"id":$i,"method":"plugin.query","params":{"id":"bytedance.kaboo-usage/overview"}}""")
        }
        advanceUntilIdle()

        val cancelled = sent.map(::parse).firstOrNull { it["id"]?.jsonPrimitive?.content == "1" }
        assertNotNull(cancelled)
        assertEquals("aborted", cancelled["error"]!!.jsonObject["code"]!!.jsonPrimitive.content)
        val limited = sent.map(::parse).firstOrNull { it["id"]?.jsonPrimitive?.content == "${PluginBridgeLimits.PENDING + 2}" }
        assertNotNull(limited)
        assertEquals("rate_limited", limited["error"]!!.jsonObject["code"]!!.jsonPrimitive.content)
        dispatcher.close()
    }

    @Test
    fun ignoresMalformedNonPrimitiveFramesWithoutCrashing() = runTest {
        val sent = mutableListOf<String>()
        val dataEvents = MutableSharedFlow<String>(extraBufferCapacity = 4)
        val dispatcher = PluginBridgeDispatcher(this, grant(), FakeServices(), baseStyleVersion = 3, send = sent::add, dataEvents = dataEvents)
        runCurrent()

        dispatcher.onMessage("""{"id":{},"close":[],"cancel":{}}""")
        dispatcher.onMessage("""{"close":{"bad":true}}""")
        dispatcher.onMessage("""{"cancel":[1,2]}""")
        dataEvents.emit("""{"pluginId":{"bad":1},"topic":[2]}""")
        dispatcher.onMessage("""{"id":7,"method":"context.get"}""")
        dataEvents.emit("""{"pluginId":"bytedance.kaboo-usage","topic":"overview"}""")
        advanceUntilIdle()

        val reply = sent.map(::parse).firstOrNull { it["id"]?.jsonPrimitive?.content == "7" }
        assertNotNull(reply)
        assertEquals("srv-1", reply["result"]!!.jsonObject["serviceId"]!!.jsonPrimitive.content)
        assertTrue(sent.map(::parse).any { it["event"]?.jsonPrimitive?.content == "plugin.data" })
        dispatcher.close()
    }

    @Test
    fun doesNotLeakPendingSlotsOnUnconfinedDispatcher() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val sent = mutableListOf<String>()
        val dispatcher = PluginBridgeDispatcher(scope, grant(), FakeServices(), baseStyleVersion = 3, send = sent::add)
        try {
            for (i in 1..25) {
                dispatcher.onMessage("""{"id":$i,"method":"host.info"}""")
            }
            assertEquals(25, sent.size)
            assertTrue(sent.map(::parse).all { it["result"] != null })
        } finally {
            dispatcher.close()
            scope.cancel()
        }
    }
}
