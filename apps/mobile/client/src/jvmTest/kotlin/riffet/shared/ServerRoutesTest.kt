package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import riffet.contracts.RiffetJson
import java.security.MessageDigest
import java.util.Base64
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ServerRoutesTest {
    private val jsonHeaders = headersOf(HttpHeaders.ContentType, ContentType.Application.Json.toString())
    private val token = "wkn_0123456789abcdef_c2VjcmV0LXRoYXQtbXVzdC1zdGF5"

    @AfterTest
    fun reset() {
        ServerRoutes.replace(emptyMap())
        TransportPins.replace(emptyMap())
    }

    /** What `Auth.proveDevice` answers: HMAC-SHA256 keyed by the stored hash, base64url(sha256(token)). */
    private fun serverProof(token: String, nonce: String): String {
        val url = Base64.getUrlEncoder().withoutPadding()
        val key = url.encodeToString(MessageDigest.getInstance("SHA-256").digest(token.toByteArray()))
        val mac = Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(key.toByteArray(), "HmacSHA256")) }
        return url.encodeToString(mac.doFinal(nonce.toByteArray()))
    }

    @Test
    fun aScanTrustsOnlyItsOwnCertificateAndLeavesSavedTrustUntouched() {
        val saved = "saved".encodeToByteArray()
        val scanned = "scanned".encodeToByteArray()
        fun fingerprint(bytes: ByteArray) = hex(MessageDigest.getInstance("SHA-256").digest(bytes))
        TransportPins.replace(mapOf("http://10.0.0.5:4337" to fingerprint(saved)))
        assertTrue(TransportPins.trusts(scanned, fingerprint(scanned)))
        assertFalse(TransportPins.trusts(saved, fingerprint(scanned)))
        assertFalse(TransportPins.trusts(scanned))
        assertTrue(TransportPins.trusts(saved))
    }

    @Test
    fun aProofVouchesForTheServersCertificateAndAPinnedServerIsReachedOverTls() = runTest {
        val fingerprint = "AB".repeat(32)
        var vouched = fingerprint
        val seen = mutableListOf<HttpRequestData>()
        val client = HttpClient(MockEngine { request ->
            seen += request
            val nonce = (request.body as? TextContent)?.let { RiffetJson.instance.parseToJsonElement(it.text).jsonObject["nonce"]!!.jsonPrimitive.content }
                ?: return@MockEngine respond("{}", HttpStatusCode.OK, jsonHeaders)
            respond("""{"proof":"${serverProof(token, nonce)}","tls":{"fingerprint":"$fingerprint","proof":"${serverProof(token, "riffet-tls\n$nonce\n$vouched")}"}}""", HttpStatusCode.OK, jsonHeaders)
        }) { installRiffetClient() }
        assertEquals(fingerprint, client.proveDevice("http://10.0.0.5:4337", token)?.tlsFingerprint)
        // A fingerprint the proof does not cover is not one to pin.
        vouched = "CD".repeat(32)
        assertEquals(null, client.proveDevice("http://10.0.0.5:4337", token)?.tlsFingerprint)
        TransportPins.replace(mapOf("http://10.0.0.5:4337" to fingerprint))
        RiffetApi(client, "http://10.0.0.5:4337", tokenProvider = { token }).get("/api/sessions")
        assertEquals("https://10.0.0.5:4337/api/sessions", seen.last().url.toString())
        client.close()
    }

    @Test
    fun aCandidateProvesItHoldsTheRecordWithoutTheTokenBeingSent() = runTest {
        val bodies = mutableListOf<String>()
        var holder = token
        val client = HttpClient(MockEngine { request ->
            val body = (request.body as TextContent).text
            bodies += body
            val fields = RiffetJson.instance.parseToJsonElement(body).jsonObject
            assertEquals("0123456789abcdef", fields["device"]?.jsonPrimitive?.content)
            respond("""{"proof":"${serverProof(holder, fields["nonce"]!!.jsonPrimitive.content)}"}""", HttpStatusCode.OK, jsonHeaders)
        }) { installRiffetClient() }
        assertTrue(client.provesDevice("http://192.168.1.229:4337", token))
        holder = "wkn_0123456789abcdef_another-record"
        assertFalse(client.provesDevice("http://192.168.1.229:4337", token))
        assertTrue(bodies.none { "c2VjcmV0" in it })
        client.close()
    }

    @Test
    fun requestsForAPairedOriginGoToItsRouteUnlessDirect() = runTest {
        val seen = mutableListOf<HttpRequestData>()
        val client = HttpClient(MockEngine { request ->
            seen += request
            respond("""{"proof":"x"}""", HttpStatusCode.OK, jsonHeaders)
        }) { installRiffetClient() }
        ServerRoutes.replace(mapOf("http://10.0.0.5:4337" to "http://192.168.1.229:4337"))
        val api = RiffetApi(client, "http://10.0.0.5:4337", tokenProvider = { token })
        api.get("/api/sessions")
        client.provesDevice("http://10.0.0.5:4337", token)
        assertEquals("http://192.168.1.229:4337/api/sessions", seen[0].url.toString())
        assertEquals("Bearer $token", seen[0].headers[HttpHeaders.Authorization])
        assertEquals("10.0.0.5", seen[1].url.host)
        // Native resource loaders (iPhone's avatars and attachments) go where the client's own requests go.
        assertEquals("http://192.168.1.229:4337/api/owner/avatar/abc?v=1", transportUrl("http://10.0.0.5:4337/api/owner/avatar/abc?v=1"))
        TransportPins.replace(mapOf("http://10.0.0.5:4337" to "AB".repeat(32)))
        assertEquals("https://192.168.1.229:4337/api/owner/avatar/abc", transportUrl("http://10.0.0.5:4337/api/owner/avatar/abc"))
        assertEquals("http://10.0.0.9:4337/x", transportUrl("http://10.0.0.9:4337/x"))
        ServerRoutes.replace(mapOf("http://10.0.0.5:4337" to "http://[fd00::5]:4337"))
        assertEquals("https://[fd00::5]:4337/api/owner/avatar/abc", transportUrl("http://10.0.0.5:4337/api/owner/avatar/abc"))
        client.close()
    }
}
