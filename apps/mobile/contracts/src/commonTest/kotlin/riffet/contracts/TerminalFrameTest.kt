package riffet.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue

/**
 * The terminal WebSocket handler on the server reads `message.type` before anything else and
 * answers `INVALID_MESSAGE` when it is missing. These tests exist because the first version of the
 * hand-written serializers dropped the discriminator on encode: `Claim("c")` became
 * `{"clientId":"c"}` and every claim, keystroke and resize would have failed at runtime while the
 * native-stream tests stayed green.
 */
class TerminalFrameTest {

    private val json = RiffetJson.instance

    @Test
    fun `every terminal client variant keeps its discriminator across a round trip`() {
        val samples: List<Pair<String, TerminalClientMessage>> = listOf(
            "claim" to TerminalClientMessage.Claim(clientId = "c1"),
            "input" to TerminalClientMessage.Input(clientId = "c1", epoch = 3, data = "ls\n"),
            "resize" to TerminalClientMessage.Resize(clientId = "c1", epoch = 3, cols = 120, rows = 40),
            "release" to TerminalClientMessage.Release(clientId = "c1", epoch = 3),
            "ack" to TerminalClientMessage.Ack(chars = TERMINAL_ACK_CHARS.toLong()),
            "paste" to TerminalClientMessage.Paste(clientId = "c1", epoch = 3, data = "a\nb"),
        )
        for ((name, sample) in samples) {
            val encoded = json.encodeToString(TerminalClientMessage.serializer(), sample)
            assertTrue(encoded.contains("\"type\":\"$name\""), "$name lost its type: $encoded")
            val decoded = json.decodeFromString(TerminalClientMessage.serializer(), encoded)
            assertEquals(sample::class, decoded::class, encoded)
            assertEquals(sample, decoded, encoded)
        }
    }

    @Test
    fun `every terminal server variant keeps its discriminator across a round trip`() {
        val terminal = TerminalInfo(
            id = "t1",
            projectId = "p1",
            title = "shell",
            kind = TerminalKind.SHELL,
            state = TerminalState.RUNNING,
            persistent = true,
            epoch = 1,
            cols = 80,
            rows = 24,
            createdAt = "2026-01-01T00:00:00Z",
            appearance = TerminalAppearance("#252525", "#fafafa"),
        )
        val samples: List<Pair<String, TerminalServerMessage>> = listOf(
            "output" to TerminalServerMessage.Output(data = "hi", sequence = 4),
            "snapshot" to TerminalServerMessage.Snapshot(data = "screen", sequence = 5, cols = 100, rows = 40, streamId = "runtime-1"),
            "state" to TerminalServerMessage.State(terminal = terminal),
            "error" to TerminalServerMessage.Error(code = "E", message = "boom"),
            "exit" to TerminalServerMessage.Exit(exitCode = 1),
            "exit" to TerminalServerMessage.Exit(),
            "commandBlock" to TerminalServerMessage.CommandBlock(TerminalCommandBlock(
                id = 1, cwd = "/work", status = "running", startedAtMs = 1,
            )),
            "clipboard" to TerminalServerMessage.Clipboard(text = "hi", byteLen = 2),
            "urlHandoff" to TerminalServerMessage.UrlHandoff(url = "https://github.com/login/device"),
            "deviceAuth" to TerminalServerMessage.DeviceAuth(code = "3A09-3929", verificationUri = "https://github.com/login/device", provider = "github"),
        )
        for ((name, sample) in samples) {
            val encoded = json.encodeToString(TerminalServerMessage.serializer(), sample)
            assertTrue(encoded.contains("\"type\":\"$name\""), "$name lost its type: $encoded")
            val decoded = json.decodeFromString(TerminalServerMessage.serializer(), encoded)
            assertEquals(sample::class, decoded::class, encoded)
            assertEquals(sample, decoded, encoded)
        }
    }

    @Test
    fun `decodes terminal command and clipboard events from the wire`() {
        val command = assertIs<TerminalServerMessage.CommandBlock>(
            json.decodeFromString<TerminalServerMessage>(
                """{"type":"commandBlock","block":{"id":12,"command":"ls","cwd":"/work","status":"failed","startedAtMs":100,"finishedAtMs":120,"durationMs":20,"exitCode":2}}""",
            ),
        )
        assertEquals(TerminalCommandBlock(12, "ls", "/work", "failed", 100, 120, 20, 2), command.block)
        val clipboard = assertIs<TerminalServerMessage.Clipboard>(
            json.decodeFromString<TerminalServerMessage>(
                """{"type":"clipboard","location":"selection","mime":"text/plain","text":"hello","byteLen":10,"truncated":true}""",
            ),
        )
        assertEquals(TerminalServerMessage.Clipboard("selection", "text/plain", "hello", 10, true), clipboard)
        assertEquals(
            TerminalServerMessage.Clipboard(text = "hi", byteLen = 2),
            json.decodeFromString<TerminalServerMessage>("""{"type":"clipboard","text":"hi","byteLen":2}"""),
        )
    }

    @Test
    fun `decodes both legacy and enriched terminal state`() {
        val base = """{"id":"t1","projectId":"p1","title":"shell","kind":"shell","state":"running","persistent":true,"epoch":1,"cols":80,"rows":24,"createdAt":"2026-01-01T00:00:00Z"}"""
        val legacy = json.decodeFromString<TerminalInfo>(base)
        assertEquals(
            TerminalInfo(id = "t1", projectId = "p1", title = "shell", kind = TerminalKind.SHELL,
                state = TerminalState.RUNNING, persistent = true, epoch = 1, cols = 80, rows = 24,
                createdAt = "2026-01-01T00:00:00Z"),
            legacy,
        )
        val enriched = base.dropLast(1) + """,
            "progress":{"state":"set","value":37.5},"passwordInput":true,"lastExitCode":7,
            "customTitle":"build","listeningPorts":[{"port":8080,"pid":9000000000,"processName":"node"}],
            "cgroupOomKills":2,"agentWritable":false,"recording":true}"""
        assertEquals(
            legacy.copy(
                progress = TerminalProgress("set", 37.5), passwordInput = true, lastExitCode = 7,
                customTitle = "build", listeningPorts = listOf(TerminalListeningPort(8080, 9_000_000_000, "node")),
                cgroupOomKills = 2, agentWritable = false, recording = true,
            ),
            json.decodeFromString<TerminalInfo>(enriched),
        )
    }
}
