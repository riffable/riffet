package riffet.ui.state

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import java.util.concurrent.LinkedBlockingQueue
import kotlin.coroutines.ContinuationInterceptor
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import riffet.contracts.RiffetJson
import riffet.contracts.SPEECH_OUTPUT_BUDGET_MAX_REPLY_CHARS
import riffet.contracts.SPEECH_OUTPUT_BUDGET_MAX_SEGMENT_SECONDS
import riffet.contracts.Session
import riffet.shared.PluginsResponse
import riffet.shared.RiffetApi
import riffet.shared.installRiffetClient
import riffet.sync.*

class ReplySpeechTest {
    @Test
    fun decodesDeviceSpeechAlongsideOlderPluginDeclarations() {
        val payload = """{"integrations":[{"id":"old","declared":{}},{"id":"reader","enabled":true,
            "declared":{"speechOutput":{"engine":"device","voice":"zh-CN-SMTl02"}}}]}"""
        val plugins = RiffetJson.instance.decodeFromString(PluginsResponse.serializer(), payload).integrations
        val reader = plugins.single { it.replyOutput != null }
        assertEquals("zh-CN-SMTl02", reader.declared?.speechOutput?.voice)
    }

    @Test
    fun negotiatesWithoutTextAndStopsTheEntryStreamOnCancellation() = runBlocking {
        val requests = mutableListOf<String>()
        val http = HttpClient(MockEngine { request ->
            assertEquals("/api/integrations/riffet.speech-output/queries/synthesize", request.url.encodedPath)
            requests.add(request.body.toByteArray().decodeToString())
            respond(when (requests.size) {
                1 -> """{"engine":"device"}"""
                2 -> """{"engine":"server","id":"test"}"""
                3 -> """{"pcm":"","done":false}"""
                4 -> """{"pcm":"AQI=","done":false}"""
                else -> "{}"
            })
        }) { installRiffetClient() }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = SessionStore(RiffetApi(http, "https://entry.example").forServer("peer"), scope)
        try {
            val answer = "第一句。第二句。selected. again."
            assertFalse(store.synthesizeReply(answer) { error("unexpected playback") })
            val received = CompletableDeferred<ByteArray>()
            val playback = launch {
                store.synthesizeReply(answer) { bytes ->
                    received.complete(bytes)
                    awaitCancellation()
                }
            }
            withTimeout(10_000) {
                assertTrue(received.await().contentEquals(byteArrayOf(1, 2)))
                playback.cancelAndJoin()
            }
            val open = """{"params":{"op":"open","mode":"reply"}}"""
            assertEquals(listOf(open, open,
                """{"params":{"op":"read","id":"test","text":"第一句。第二句。selected. again."}}""",
                """{"params":{"op":"read","id":"test"}}""",
                """{"params":{"op":"stop","id":"test"}}"""), requests)
        } finally {
            store.clear()
            scope.cancel()
            http.close()
        }
    }

    @Test
    fun writesOneReplyAcrossUnicodeBoundariesAndReadsUntilDone() = runBlocking {
        val ops = mutableListOf<String>()
        val chunks = mutableListOf<String>()
        val limit = SPEECH_OUTPUT_BUDGET_MAX_REPLY_CHARS / 2
        val second = "A".repeat(64000) // 24 kHz PCM16, Base64
        var seconds = 0
        val http = HttpClient(MockEngine { request ->
            val params = RiffetJson.instance.parseToJsonElement(request.body.toByteArray().decodeToString())
                .jsonObject.getValue("params").jsonObject
            val op = params.getValue("op").jsonPrimitive.content
            ops += op
            if (op == "write") chunks += params.getValue("text").jsonPrimitive.content
            else assertFalse("text" in params)
            respond(when (op) {
                "open" -> """{"engine":"server","id":"test","mode":"reply"}"""
                "read" -> """{"pcm":"$second","done":${++seconds > SPEECH_OUTPUT_BUDGET_MAX_SEGMENT_SECONDS}}"""
                else -> "{}"
            })
        }) { installRiffetClient() }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = SessionStore(RiffetApi(http, "https://entry.example"), scope)
        try {
            val text = "a".repeat(limit - 1) + "😀. Second. 第三句。第四句。"
            var played = 0
            val answer = text + "\n## 性能\n耗时 315 ms。\n~~~\nsecret\n~~~\n" +
                "[查看](https://example.org) server\nlogs  \n再确认。\n- 一\n- 二\n- ```\n  secret\n  ```\nTime 5 ms\n\n结束"
            assertTrue(store.synthesizeReply(answer) { played++ })
            assertEquals(SPEECH_OUTPUT_BUDGET_MAX_SEGMENT_SECONDS + 1, played)
            assertEquals(listOf("open", "write", "write", "flush") + List(played) { "read" } + "stop", ops)
            assertTrue(chunks.all { it.length <= limit && !it.last().isHighSurrogate() })
            assertEquals(text + "\n\n性能\n\n耗时 315毫秒。\n\n查看 server logs\n再确认。\n\n一\n二\n\nTime 5 ms\n\n结束", chunks.joinToString(""))
        } finally {
            store.clear()
            scope.cancel()
            http.close()
        }
    }

    @Test
    fun keepsTechnicalNamesAndExpandsOnlyUnambiguousChineseMeasurements() {
        val text = "# C# 和 C++\n**1,024** KB/s，带宽 125 MB/s，大小 1,024.50 MB。\n" +
            "参数 `args[0]` 和 `List<T>`，原文 `125 MB/s`。\n\nSpeed: 125 MB/s."
        assertEquals("C# 和 C++\n\n每秒1024千字节，带宽 每秒125兆字节，大小 1024.50兆字节。" +
            "参数 args[0] 和 List<T>，原文 125 MB/s。\n\nSpeed: 125 MB/s.",
            SpokenPlan(speechSegments(text, structured = true)).reply())
        val literals = "保留 /125MB/s、125MB/s.txt、A125MB/s、125MB/something、10,24 KB/s、-5 MB/s。"
        assertEquals(literals, SpokenPlan(speechSegments(literals, structured = true)).reply())
        val markup = "查看 <span\n title=\"secret\">[C#](https://example.org/a)</span>，`https://example.org/b`之后继续。"
        assertEquals("查看 C#，之后继续。", SpokenPlan(speechSegments(markup, structured = true)).reply())
        assertEquals(listOf("C# 和 C++，速度 125 MB/s。"), speechSegments("## C# 和 C++，速度 125 MB/s。"))
    }

    @Test
    fun mergesShortSentencesForLegacyStreamsWithoutSendingCodeOrRewritingIdentifiers() = runBlocking {
        val texts = mutableListOf<String>()
        val http = HttpClient(MockEngine { request ->
            val params = RiffetJson.instance.parseToJsonElement(request.body.toByteArray().decodeToString())
                .jsonObject.getValue("params").jsonObject
            respond(when (params.getValue("op").jsonPrimitive.content) {
                "open" -> """{"engine":"server","id":"test","capabilities":{"output":"stream","maxSegmentChars":40}}"""
                "read" -> {
                    texts += params.getValue("text").jsonPrimitive.content
                    """{"pcm":"${"A".repeat(64000)}","done":true}"""
                }
                else -> "{}"
            })
        }) { installRiffetClient() }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = SessionStore(RiffetApi(http, "https://entry.example"), scope)
        try {
            val answer = "上次耗时 315 ms，标识符 `315 ms`。\n~~~\nsecret\n~~~\n" +
                "我们先看配置。再看看日志。最后还需要核对结果。其余代码不用改。"
            store.synthesizeReply(answer, bufferedMs = { if (texts.isEmpty()) 0.0 else 2000.0 }) {}
            assertEquals(listOf("上次耗时 315毫秒，标识符 315 ms。我们先看配置。再看看日志。", "最后还需要核对结果。其余代码不用改。"), texts)
        } finally {
            store.clear()
            scope.cancel()
            http.close()
        }
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun readsOnlyTheSelectedCompletedAnswerAndDiscardsLateReceipts() {
        // Drain cancellation callbacks before restoring Main for other tests.
        try {
            runBlocking {
                Dispatchers.setMain(coroutineContext[ContinuationInterceptor] as CoroutineDispatcher)
                checkSelection()
            }
        } finally {
            Dispatchers.resetMain()
        }
    }

    private suspend fun checkSelection() {
        val first = """{"turn":"run:r1","turnId":"r1","startPos":1,"status":"completed","at":"now","rows":1}"""
        val second = """{"turn":"run:r2","turnId":"r2","startPos":2,"status":"running","at":"now","rows":1}"""
        val messages = LinkedBlockingQueue<Pair<String, String>>()
        val played = Channel<Pair<Long, String>>(Channel.UNLIMITED)
        val selected = "[日志](https://example.org/a?x=1)显示 3.14。第二句。\n~~~ts\n内部内容。"
        val earlier = row("a", 1, 1, selected.replace("\n", "\\n"), extra = ""","phase":"final_answer"""")
        val current = row("b", 2, 2, "新回答。", extra = ""","phase":"final_answer"""").replace("run:r1", "run:r2")
        val audio = LinkedBlockingQueue(listOf(
            """{"engine":"server","id":"test"}""",
            """{"pcm":"AQI=","done":false}""",
            """{"pcm":"AwQ=","done":true}""",
            "{}",
        ))
        val server = FakeServer { request ->
            when {
                request.path.endsWith("/queries/synthesize") -> json(audio.remove())
                request.path == "/health" -> json("""{"protocol":{"version":3,"features":["sync-v3"]}}""")
                request.path.endsWith("/sync") -> sseStream(messages,
                    hello("g", headSeq = 2, turns = "[$first,$second]"), snapshot("g", 2, earlier, current))
                else -> json("{}", 404)
            }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val store = SessionStore(server.api, scope)
        var stops = 0
        val stopped = Channel<Unit>(Channel.UNLIMITED)
        val reader = ReplySpeech(store, "s1", object : ReplySpeechListener {
            override fun speak(id: Long, text: String) { played.trySend(id to text) }
            override fun playPcm(id: Long, bytes: ByteArray, sampleRate: Int) {
                played.trySend(id to bytes.joinToString())
            }
            override fun stopSpeaking() { stops++ }
            override fun changed(reading: Boolean) { if (!reading) stopped.trySend(Unit) }
            override fun failed() { played.trySend(-1L to "failed") }
        })
        try {
            withTimeout(10_000) {
                store.select(RiffetJson.instance.decodeFromString(Session.serializer(), SESSION_JSON))
                store.replyVisit.first { it != null }
                assertFalse(reader.canRead("b", "run:r2", "新回答。"))
                assertFalse(reader.canRead("a", "run:r1", "改过的正文。"))
                assertTrue(reader.canRead("a", "run:r1", selected))
                reader.read("a", "run:r1", selected, adaptive = true)
                val (head, firstBlock) = played.receive()
                val (tail, lastBlock) = played.receive()
                assertEquals("1, 2", firstBlock)
                assertEquals("3, 4", lastBlock)
                reader.finished(head, true)
                assertTrue(stopped.tryReceive().isFailure)
                reader.finished(tail, true)
                stopped.receive()
                reader.read("a", "run:r1", selected)
                reader.finished(tail, false)
                val (old, spoken) = played.receive()
                assertEquals("日志显示 3.14。", spoken)
                reader.stop()
                stopped.receive()
                reader.read("a", "run:r1", selected)
                val (id, repeated) = played.receive()
                assertEquals(spoken, repeated)
                reader.finished(old, false)
                reader.finished(id, true)
                assertEquals("第二句。", played.receive().second)
                messages.put(reset("g"))
                stopped.receive()
                assertEquals(3, stops)
                assertFalse(server.requests.any { it.path.endsWith("/timeline") })
            }
        } finally {
            reader.close()
            store.clear()
            scope.cancel()
            server.close()
        }
    }
}
