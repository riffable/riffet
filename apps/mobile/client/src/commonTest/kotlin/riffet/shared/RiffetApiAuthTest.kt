package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import io.ktor.client.request.HttpRequestData
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import io.ktor.http.URLProtocol
import kotlinx.coroutines.test.runTest
import riffet.i18n.L10n
import riffet.contracts.TerminalAppearance
import riffet.contracts.TextRef
import riffet.contracts.RiffetJson
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertFalse

class RiffetApiAuthTest {

    private val jsonHeaders = headersOf(HttpHeaders.ContentType, ContentType.Application.Json.toString())

    @Test
    fun revealsExactlyOneEntrySecretAndPreservesServerAuthorization() = runTest {
        val expected = listOf(
            """{"kind":"provider","backendId":"test.agent","profileId":"profile"}""",
            """{"kind":"channel","accountId":"account","key":"testField"}""",
        )
        var calls = 0
        val client = HttpClient(MockEngine { request ->
            assertEquals(HttpMethod.Post, request.method)
            assertEquals("/api/settings/secrets/reveal", request.url.encodedPath)
            assertEquals("Bearer mock-device", request.headers[HttpHeaders.Authorization])
            assertEquals(RiffetJson.instance.parseToJsonElement(expected[calls]),
                RiffetJson.instance.parseToJsonElement(request.body.toByteArray().decodeToString()))
            calls++
            if (calls == 1) respond("""{"value":"mock-value"}""", headers = jsonHeaders)
            else respond("""{"error":{"code":"CAPABILITY_REQUIRED","message":"Admin is required"}}""", HttpStatusCode.Forbidden, jsonHeaders)
        }) { installRiffetClient() }
        try {
            val api = RiffetApi(client, "https://entry.example", tokenProvider = { "mock-device" })
            assertEquals("mock-value", api.revealProviderSecret("test.agent", "profile"))
            val denied = assertFailsWith<RiffetHttpException> { api.revealChannelSecret("account", "testField") }
            assertEquals("CAPABILITY_REQUIRED", denied.code)
            assertEquals(2, calls)
        } finally { client.close() }
    }

    @Test
    fun secretRevealRejectsLinkedAndUnencryptedRemoteRoutesAndNeverFollowsRedirects() = runTest {
        var requests = 0
        val client = HttpClient(MockEngine { request ->
            requests++
            assertEquals(URLProtocol.HTTP, request.url.protocol)
            assertEquals("127.0.0.1", request.url.host)
            respond("", HttpStatusCode.TemporaryRedirect, headersOf(HttpHeaders.Location, "https://other.example/"))
        }) { installRiffetClient() }
        val origin = "http://127.0.0.1:3333"
        try {
            val local = RiffetApi(client, origin)
            assertEquals("LINK_FORBIDDEN", assertFailsWith<RiffetHttpException> {
                local.forServer("peer").revealProviderSecret("test.agent", "profile")
            }.code)
            assertEquals(403, assertFailsWith<RiffetHttpException> {
                RiffetApi(client, "http://entry.example").revealChannelSecret("account", "testField")
            }.status)
            ServerRoutes.replace(mapOf(serverOrigin(origin)!! to "http://remote.example:3333"))
            assertEquals(403, assertFailsWith<RiffetHttpException> { local.revealChannelSecret("account", "testField") }.status)
            assertEquals(0, requests)
            ServerRoutes.replace(emptyMap())
            assertEquals(307, assertFailsWith<RiffetHttpException> { local.revealChannelSecret("account", "testField") }.status)
            assertEquals(1, requests)
        } finally {
            ServerRoutes.replace(emptyMap())
            client.close()
        }
    }

    @Test
    fun secretRevealAcceptsThePairedServerTlsUpgrade() = runTest {
        val origin = "http://paired.example:3333"
        val client = HttpClient(MockEngine { request ->
            assertEquals(URLProtocol.HTTPS, request.url.protocol)
            assertEquals("paired.example", request.url.host)
            assertEquals(3333, request.url.port)
            respond("""{"value":"mock-value"}""", headers = jsonHeaders)
        }) { installRiffetClient() }
        try {
            TransportPins.replace(mapOf(serverOrigin(origin)!! to "ab".repeat(32)))
            assertEquals("mock-value", RiffetApi(client, origin).revealChannelSecret("account", "testField"))
        } finally {
            TransportPins.replace(emptyMap())
            client.close()
        }
    }

    @Test
    fun resourceRequestsShareNegotiatedFeaturesAndLiveTokenOnlyOnTheApiOrigin() = runTest {
        val seen = mutableListOf<HttpRequestData>()
        val client = HttpClient(MockEngine { request ->
            seen += request
            respond("[]", HttpStatusCode.OK, jsonHeaders)
        }) { installRiffetClient() }
        var token: String? = "first-token"
        var tokenReads = 0
        val api = RiffetApi(client, "https://riffet.example:8443", tokenProvider = { tokenReads++; token },
            config = RiffetClientConfig(features = listOf("quick-chat", "pi-agent", "projectless-tasks")))
        api.sessions()
        val resource = "https://riffet.example:8443/api/sessions/task/blobs/image"
        val headers = api.resourceHeaders(resource)
        assertEquals(seen.single().headers[FeaturesHeader], headers[FeaturesHeader])
        assertEquals("Bearer first-token", headers[HttpHeaders.Authorization])
        token = "replacement-token"
        assertEquals("Bearer replacement-token", api.resourceHeaders(resource)[HttpHeaders.Authorization])
        val readsBeforeExternal = tokenReads
        assertEquals(emptyMap(), api.resourceHeaders("https://images.example/image.png"))
        assertEquals(emptyMap(), api.resourceHeaders("https://riffet.example/api/image"))
        assertEquals(readsBeforeExternal, tokenReads)
        token = null
        assertNull(api.resourceHeaders(resource)[HttpHeaders.Authorization])
        client.close()
    }

    @Test
    fun terminalLaunchColoursAreReadForEachCreationAndReopenRequest() = runTest {
        val seen = mutableListOf<HttpRequestData>()
        val client = HttpClient(MockEngine { request ->
            seen += request
            respond("{}", HttpStatusCode.OK, jsonHeaders)
        }) { installRiffetClient() }
        val api = RiffetApi(client, "http://127.0.0.1:9")
        api.post("/api/sessions")
        api.terminalAppearance = TerminalAppearance("#252525", "#fafafa")
        api.post("/api/sessions")
        api.terminalAppearance = TerminalAppearance("#d2d4d7", "#141416")
        api.post("/api/sessions/s1/reopen")
        api.terminalAppearance = TerminalAppearance("invalid", "#141416")
        api.post("/api/sessions")
        val name = "X-Riffet-Terminal-Appearance"
        assertNull(seen[0].headers[name])
        assertEquals("#252525;#fafafa", seen[1].headers[name])
        assertEquals("#d2d4d7;#141416", seen[2].headers[name])
        assertNull(seen[3].headers[name])
        client.close()
    }

    @Test
    fun localeHeaderFollowsCurrentL10nLocalePerRequest() = runTest {
        val seen = mutableListOf<HttpRequestData>()
        val client = HttpClient(MockEngine { request ->
            seen += request
            respond("[]", HttpStatusCode.OK, jsonHeaders)
        }) { installRiffetClient() }
        val api = RiffetApi(client, "http://127.0.0.1:9")
        val previous = L10n.locale
        try {
            L10n.locale = "zh-Hans"
            api.sessions()
            L10n.locale = "en"
            api.sessions()
            assertEquals("zh-Hans", seen[0].headers[LocaleHeader])
            assertEquals("en", seen[1].headers[LocaleHeader])
            assertEquals("en", api.resourceHeaders("http://127.0.0.1:9/api/sessions/x/blobs/y")[LocaleHeader])
        } finally {
            L10n.locale = previous
            client.close()
        }
    }

    @Test
    fun bearerTokenAndIdentityEncodingAreAttached() = runTest {
        val seen = mutableListOf<HttpRequestData>()
        val engine = MockEngine { request ->
            seen += request
            respond("[]", HttpStatusCode.OK, jsonHeaders)
        }
        val client = HttpClient(engine) { installRiffetClient() }
        val api = RiffetApi(client, "http://127.0.0.1:9", tokenProvider = { "wkn_0123456789abcdef_secret" })

        assertEquals(0, api.sessions().size)

        val request = seen.single()
        assertEquals("Bearer wkn_0123456789abcdef_secret", request.headers[HttpHeaders.Authorization])
        // The identity encoding escape hatch is on by default; see RiffetClientConfig.
        assertEquals("identity", request.headers[HttpHeaders.AcceptEncoding])
        client.close()
    }

    @Test
    fun conditionalListReadsSendTheValidatorAndTreat304AsUnchanged() = runTest {
        val seen = mutableListOf<HttpRequestData>()
        val engine = MockEngine { request ->
            seen += request
            if (request.headers[HttpHeaders.IfNoneMatch] == "W/\"7\"") respond("", HttpStatusCode.NotModified, headersOf(HttpHeaders.ETag, "W/\"7\""))
            else respond("[]", HttpStatusCode.OK, headersOf(HttpHeaders.ContentType to listOf(ContentType.Application.Json.toString()), HttpHeaders.ETag to listOf("W/\"7\"")))
        }
        val client = HttpClient(engine) { installRiffetClient() }
        val api = RiffetApi(client, "http://127.0.0.1:9")

        val first = api.sessionsIfChanged(null)
        assertEquals(0, first.items?.size)
        assertEquals("W/\"7\"", first.etag)
        assertNull(seen[0].headers[HttpHeaders.IfNoneMatch])

        val again = api.terminalsIfChanged(first.etag)
        assertNull(again.items, "304 keeps the list held")
        assertEquals("W/\"7\"", again.etag)
        client.close()
    }

    @Test
    fun identityEncodingFlagCanBeTurnedOff() = runTest {
        val seen = mutableListOf<HttpRequestData>()
        val engine = MockEngine { request ->
            seen += request
            respond("[]", HttpStatusCode.OK, jsonHeaders)
        }
        val client = HttpClient(engine) { installRiffetClient(RiffetClientConfig(identityEncoding = false)) }
        val api = RiffetApi(client, "http://127.0.0.1:9")

        api.sessions()

        assertNull(seen.single().headers[HttpHeaders.AcceptEncoding])
        client.close()
    }

    @Test
    fun unauthorizedBecomesTypedError() = runTest {
        val engine = MockEngine {
            respond(
                """{"error":{"code":"UNAUTHENTICATED","message":"Sign in with the local access token"}}""",
                HttpStatusCode.Unauthorized,
                jsonHeaders,
            )
        }
        val client = HttpClient(engine) { installRiffetClient() }
        val api = RiffetApi(client, "http://127.0.0.1:9", tokenProvider = { "wkn_0123456789abcdef_revoked" })

        val error = assertFailsWith<RiffetUnauthenticatedException> { api.bootstrap() }

        assertEquals("UNAUTHENTICATED", error.code)
        client.close()
    }

    @Test
    fun otherFailuresCarryTheirServerCode() = runTest {
        val engine = MockEngine {
            respond(
                """{"error":{"code":"ARCHIVED_SESSION","message":"Restore this conversation before running it"}}""",
                HttpStatusCode.Conflict,
                jsonHeaders,
            )
        }
        val client = HttpClient(engine) { installRiffetClient() }
        val api = RiffetApi(client, "http://127.0.0.1:9")

        val error = assertFailsWith<RiffetHttpException> { api.sessions() }

        assertEquals(409, error.status)
        assertEquals("ARCHIVED_SESSION", error.code)
        client.close()
    }

    @Test
    fun serverErrorsReadInTheInterfaceLanguage() = runTest {
        val engine = MockEngine {
            respond(
                """{"error":{"code":"EXTENSION_NOT_FOUND","message":"The skill is not in the current configuration","params":{"subject":"skill"}}}""",
                HttpStatusCode.NotFound,
                jsonHeaders,
            )
        }
        val client = HttpClient(engine) { installRiffetClient() }
        val api = RiffetApi(client, "http://127.0.0.1:9")
        val locale = L10n.locale
        try {
            val error = assertFailsWith<RiffetHttpException> { api.sessions() }
            L10n.locale = "zh-Hans"
            assertEquals("Skill 不在当前配置中", error.message)
            val diagnostic = "The linked server could not answer: socket hang up"
            val link = httpFailure(502, """{"error":{"code":"LINK_FAILED","message":"$diagnostic"}}""", "fallback")
            assertEquals(diagnostic, link.serverMessage)
            assertEquals(L10n.errorText("LINK_FAILED"), link.message)
            assertFalse(link.message.contains("socket hang up"))
            assertEquals(L10n.uiText("sync.serverUnreachable"), httpFailure(502, null, "Bad Gateway").message)
            assertEquals(L10n.errorText("SERVICE_STARTING"), httpFailure(503, """{"error":{"code":"SERVICE_STARTING","message":"starting"}}""", "fallback").message)
            L10n.locale = "en"
            assertEquals("The skill is not in the current configuration", error.message)
            assertEquals(L10n.errorText("LINK_FAILED"), link.message)
            // A code without a text, and a message still worded in Chinese, read as the server sent them.
            assertEquals("No such route", L10n.serverError("UNCATALOGUED_FUTURE_ERROR", emptyMap(), "No such route"))
            assertEquals("会话正在归档", L10n.serverError("ARCHIVED_SESSION", emptyMap(), "会话正在归档"))
            // A stored message is worded by the ref beside it, Chinese or not; without a ref or a text for it, the message stands.
            assertEquals("Can't confirm whether it was sent yet", L10n.storedText(TextRef("RUN_DELIVERY_UNCONFIRMED"), "暂时无法确认是否已发送"))
            assertEquals("CLI busy", L10n.storedText(null, "CLI busy"))
            assertEquals("CLI busy", L10n.storedText(TextRef("NO_SUCH_CODE"), "CLI busy"))
        } finally {
            L10n.locale = locale
            client.close()
        }
    }
}
