package riffet.mobile.t2.wireless

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import java.io.DataInputStream
import java.io.IOException
import java.io.PipedInputStream
import java.io.PipedOutputStream
import java.net.ServerSocket
import java.nio.file.Files
import java.security.SecureRandom
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

class WirelessPairingTest {

    @Test
    fun spake25519AliceAndBobDeriveIdenticalKeysAndRejectWrongPassword() {
        val ekm = ByteArray(64).also { SecureRandom().nextBytes(it) }
        val password = "123456".toByteArray(Charsets.US_ASCII) + ekm

        val alice = Spake25519(Spake25519.Role.ALICE)
        val bob = Spake25519(Spake25519.Role.BOB)

        val aliceMsg = alice.generateMessage(password)
        val bobMsg = bob.generateMessage(password)
        assertEquals(32, aliceMsg.size)
        assertEquals(32, bobMsg.size)

        val aliceKey = alice.processMessage(bobMsg)
        val bobKey = bob.processMessage(aliceMsg)
        assertEquals(64, aliceKey.size)
        assertContentEquals(aliceKey, bobKey)
        assertContentEquals(Spake25519.deriveAes128Key(aliceKey), Spake25519.deriveAes128Key(bobKey))

        // Wrong pairing code must derive a completely different key.
        val wrongAlice = Spake25519(Spake25519.Role.ALICE)
        val wrongBob = Spake25519(Spake25519.Role.BOB)
        val wmA = wrongAlice.generateMessage("123456".toByteArray() + ekm)
        val wmB = wrongBob.generateMessage("654321".toByteArray() + ekm)
        assertNotEquals(
            wrongAlice.processMessage(wmB).toList(),
            wrongBob.processMessage(wmA).toList(),
        )
    }

    @Test
    fun adbCryptoGeneratesValidSelfSignedX509MtlsIdentityAndPersists() {
        val dir = Files.createTempDirectory("riffet-adb-id").toFile()
        try {
            val id1 = AdbCrypto.loadOrCreate(dir)
            id1.certificate.verify(id1.publicKey)
            val pubText = id1.adbPublicKeyLine.toString(Charsets.US_ASCII)
            assertTrue(pubText.startsWith("QAAA"), "AOSP 2048-bit RSAPublicKey struct starts with len=64 (QAAA), got ${pubText.take(8)}")
            assertTrue(pubText.endsWith(" riffet@android\u0000"))

            // Builds a valid TLS 1.3 mTLS SSLContext and presents the client certificate unconditionally.
            val sslCtx = AdbCrypto.createMtlsSslContext(id1)
            assertEquals("TLSv1.3", sslCtx.protocol)

            val serverId = AdbCrypto.generateIdentity(commonName = "mock-adbd")
            val serverCtx = javax.net.ssl.SSLContext.getInstance("TLSv1.3").apply {
                val km = object : javax.net.ssl.X509ExtendedKeyManager() {
                    override fun getClientAliases(k: String?, i: Array<out java.security.Principal>?) = null
                    override fun chooseClientAlias(k: Array<out String>?, i: Array<out java.security.Principal>?, s: java.net.Socket?) = null
                    override fun getServerAliases(k: String?, i: Array<out java.security.Principal>?) = arrayOf("srv")
                    override fun chooseServerAlias(k: String?, i: Array<out java.security.Principal>?, s: java.net.Socket?) = "srv"
                    override fun getCertificateChain(a: String?) = arrayOf(serverId.certificate)
                    override fun getPrivateKey(a: String?) = serverId.privateKey
                }
                val tm = object : javax.net.ssl.X509TrustManager {
                    override fun checkClientTrusted(c: Array<java.security.cert.X509Certificate>, a: String) = Unit
                    override fun checkServerTrusted(c: Array<java.security.cert.X509Certificate>, a: String) = Unit
                    // Return an unrelated CA list so default PKIX KeyManager would fail, proving our custom KeyManager succeeds.
                    override fun getAcceptedIssuers() = arrayOf(serverId.certificate)
                }
                init(arrayOf(km), arrayOf(tm), SecureRandom())
            }
            val srv = serverCtx.serverSocketFactory.createServerSocket(0) as javax.net.ssl.SSLServerSocket
            srv.needClientAuth = true
            var peerCerts: Array<java.security.cert.Certificate>? = null
            val srvThread = thread {
                (srv.accept() as javax.net.ssl.SSLSocket).use { s ->
                    s.startHandshake()
                    peerCerts = s.session.peerCertificates
                    s.outputStream.write(42)
                    s.outputStream.flush()
                }
            }
            try {
                (sslCtx.socketFactory.createSocket("127.0.0.1", srv.localPort) as javax.net.ssl.SSLSocket).use { c ->
                    c.startHandshake()
                    assertEquals(42, c.inputStream.read())
                }
                srvThread.join(5_000)
                assertEquals(1, peerCerts?.size)
                assertContentEquals(id1.certificate.encoded, peerCerts!![0].encoded)
            } finally {
                srv.close()
            }

            // Reloading from the same directory returns the persisted keypair.
            val id2 = AdbCrypto.loadOrCreate(dir)
            assertContentEquals(id1.certificate.encoded, id2.certificate.encoded)
            assertContentEquals(id1.adbPublicKeyLine, id2.adbPublicKeyLine)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun adbPairingProtocolExchangesPeerInfoAndRejectsWrongCode() {
        val id = AdbCrypto.generateIdentity()
        val ekm = ByteArray(64).also { SecureRandom().nextBytes(it) }

        val c2sIn = PipedInputStream(32768)
        val c2sOut = PipedOutputStream(c2sIn)
        val s2cIn = PipedInputStream(32768)
        val s2cOut = PipedOutputStream(s2cIn)

        var serverSeen: AdbPairingProtocol.PeerInfo? = null
        val srv = thread {
            serverSeen = AdbPairingProtocol.pairAsServer(
                input = DataInputStream(c2sIn),
                output = s2cOut,
                pairingCode = "482913",
                exportedKeyingMaterial = ekm,
                deviceGuid = "adb-test-phone",
            )
        }
        val clientSeen = AdbPairingProtocol.pairAsClient(
            input = DataInputStream(s2cIn),
            output = c2sOut,
            pairingCode = "482913",
            exportedKeyingMaterial = ekm,
            adbPublicKeyLine = id.adbPublicKeyLine,
        )
        srv.join(5_000)

        assertEquals(AdbPairingProtocol.PEER_TYPE_DEVICE_GUID, clientSeen.type)
        assertEquals("adb-test-phone", clientSeen.text)
        assertEquals(AdbPairingProtocol.PEER_TYPE_RSA_PUB_KEY, serverSeen?.type)
        assertTrue(serverSeen?.text?.startsWith("QAAA") == true)

        // Wrong code must fail AES-GCM authentication.
        val badC2sIn = PipedInputStream(32768)
        val badC2sOut = PipedOutputStream(badC2sIn)
        val badS2cIn = PipedInputStream(32768)
        val badS2cOut = PipedOutputStream(badS2cIn)
        val badSrv = thread {
            runCatching {
                AdbPairingProtocol.pairAsServer(DataInputStream(badC2sIn), badS2cOut, "111111", ekm)
            }
        }
        assertFails {
            AdbPairingProtocol.pairAsClient(DataInputStream(badS2cIn), badC2sOut, "222222", ekm, id.adbPublicKeyLine)
        }
        badSrv.join(2_000)
    }

    @Test
    fun t2LocalClientAuthenticatesAndRoundTripsNdjson() = runBlocking {
        val server = ServerSocket(0)
        val port = server.localPort
        val token = "0123456789abcdef0123456789abcdef"
        val srvThread = thread {
            server.accept().use { sock ->
                val reader = sock.getInputStream().bufferedReader()
                val writer = sock.getOutputStream().bufferedWriter()
                val authLine = reader.readLine()
                assertTrue(authLine.contains(token))
                writer.write("""{"id":1,"ok":true}""" + "\n")
                writer.flush()
                val pingLine = reader.readLine()
                assertTrue(pingLine.contains(""""op":"ping""""))
                writer.write("""{"id":2,"ok":true,"displayId":12,"uptimeMs":42}""" + "\n")
                writer.flush()
                assertTrue(reader.readLine().contains(""""op":"capture""""))
                writer.write("""{"id":3,"ok":false,"code":"NO_FRAME"}""" + "\n")
                writer.flush()
                assertTrue(reader.readLine().contains(""""op":"tap""""))
                // Drop the response after receiving input. Its effect is unknown.
            }
        }
        try {
            val ready = T2DaemonReady(port = port, displayId = 12, width = 1080, height = 2400, dpi = 420, trusted = true, ownFocus = true, frameReady = true, inputReady = true)
            T2LocalClient.connect(ready, token).use { client ->
                val pong = client.request("ping")
                assertEquals(12, (pong["displayId"] as? JsonPrimitive)?.intOrNull)
                assertEquals(42, (pong["uptimeMs"] as? JsonPrimitive)?.intOrNull)
                assertFailsWith<T2LocalClient.T2LocalException> { client.request("capture") }
                assertTrue(client.isOpen)
                assertFailsWith<IOException> { client.request("tap") }
                assertFalse(client.isOpen)
                assertFailsWith<IOException> { client.request("ping") }
            }
            srvThread.join(3_000)
        } finally {
            server.close()
        }
    }
}
