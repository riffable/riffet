package riffet.mobile.t2.wireless

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.math.BigInteger
import java.net.Socket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.Principal
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.Signature
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.interfaces.RSAPublicKey
import java.security.spec.PKCS8EncodedKeySpec
import java.text.SimpleDateFormat
import java.util.Base64
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import javax.net.ssl.KeyManager
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.TrustManager
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.X509TrustManager

/**
 * Persistent RSA-2048 identity, pure ASN.1 DER self-signed X.509 v3 certificate generator,
 * AOSP 524-byte `RSAPublicKey` Base64 encoder, and loopback mTLS `SSLContext` builder.
 *
 * Zero external crypto dependencies (no BouncyCastle); compiles cleanly on JVM 17 and Android API 26+.
 */
data class AdbIdentity(
    val privateKey: PrivateKey,
    val publicKey: RSAPublicKey,
    val certificate: X509Certificate,
    val adbPublicKeyLine: ByteArray,
)

object AdbCrypto {
    private const val RSA_BITS = 2048
    private const val ANDROID_PUBKEY_MODULUS_WORDS = 64 // 2048 / 32
    private const val ANDROID_PUBKEY_STRUCT_BYTES = 524

    /** Generates a fresh RSA-2048 keypair and self-signed X.509 certificate for Wireless ADB mTLS. */
    fun generateIdentity(
        commonName: String = "riffet-wireless",
        userLabel: String = "riffet@android",
    ): AdbIdentity {
        val kpg = KeyPairGenerator.getInstance("RSA").apply { initialize(RSA_BITS, SecureRandom()) }
        val kp = kpg.generateKeyPair()
        val pub = kp.public as RSAPublicKey
        val certDer = buildSelfSignedX509Der(kp.private, pub, commonName)
        val cert = CertificateFactory.getInstance("X.509")
            .generateCertificate(ByteArrayInputStream(certDer)) as X509Certificate
        val adbPub = encodeAdbPublicKey(pub, userLabel)
        return AdbIdentity(kp.private, pub, cert, adbPub)
    }

    /** Loads an existing identity from [dir], or creates and persists one there. */
    fun loadOrCreate(
        dir: File,
        commonName: String = "riffet-wireless",
        userLabel: String = "riffet@android",
    ): AdbIdentity {
        val keyFile = File(dir, "adb-key.pk8")
        val certFile = File(dir, "adb-cert.der")
        if (keyFile.isFile && certFile.isFile) {
            runCatching {
                val priv = KeyFactory.getInstance("RSA").generatePrivate(PKCS8EncodedKeySpec(keyFile.readBytes()))
                val cert = CertificateFactory.getInstance("X.509")
                    .generateCertificate(ByteArrayInputStream(certFile.readBytes())) as X509Certificate
                val pub = cert.publicKey as RSAPublicKey
                return AdbIdentity(priv, pub, cert, encodeAdbPublicKey(pub, userLabel))
            }
        }
        val fresh = generateIdentity(commonName, userLabel)
        dir.mkdirs()
        keyFile.writeBytes(fresh.privateKey.encoded)
        certFile.writeBytes(fresh.certificate.encoded)
        return fresh
    }

    /**
     * Builds an `SSLContext` that unconditionally presents [identity]'s self-signed X.509 client
     * certificate during TLS 1.3 mTLS (`_adb-tls-connect._tcp`).
     *
     * Android Conscrypt's default `KeyManagerFactory` filters out self-signed client certificates
     * whose issuer does not match `adbd`'s `CertificateRequest` authorities, causing `adbd` to
     * abort with `TLSV1_ALERT_CERTIFICATE_REQUIRED`. Returning our alias unconditionally from a
     * custom [X509ExtendedKeyManager] ensures the paired certificate is always sent.
     */
    fun createMtlsSslContext(identity: AdbIdentity): SSLContext {
        val keyManagers = arrayOf<KeyManager>(object : X509ExtendedKeyManager() {
            override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?): Array<String> = arrayOf("adb")
            override fun chooseClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?): String = "adb"
            override fun chooseEngineClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, engine: SSLEngine?): String = "adb"
            override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? = null
            override fun chooseServerAlias(keyType: String?, issuers: Array<out Principal>?, socket: Socket?): String? = null
            override fun getCertificateChain(alias: String?): Array<X509Certificate> = arrayOf(identity.certificate)
            override fun getPrivateKey(alias: String?): PrivateKey = identity.privateKey
        })
        val trustLoopback = arrayOf<TrustManager>(object : X509TrustManager {
            override fun checkClientTrusted(c: Array<X509Certificate>, a: String) = Unit
            override fun checkServerTrusted(c: Array<X509Certificate>, a: String) = Unit
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        })
        return SSLContext.getInstance("TLSv1.3").apply {
            init(keyManagers, trustLoopback, SecureRandom())
        }
    }

    /**
     * Encodes an RSA-2048 public key into AOSP's classic 524-byte `RSAPublicKey` binary struct,
     * Base64-encoded and suffixed with `" <userLabel>\0"` for `PeerInfo(ADB_RSA_PUB_KEY)`.
     */
    fun encodeAdbPublicKey(pub: RSAPublicKey, userLabel: String = "riffet@android"): ByteArray {
        val n = pub.modulus
        require(n.bitLength() == RSA_BITS) { "Expected $RSA_BITS-bit RSA key, got ${n.bitLength()}" }
        val r32 = BigInteger.ONE.shiftLeft(32)
        val n0inv = r32.subtract(n.mod(r32).modInverse(r32)).mod(r32)
        val r = BigInteger.ONE.shiftLeft(RSA_BITS)
        val rr = r.multiply(r).mod(n)

        val buf = ByteBuffer.allocate(ANDROID_PUBKEY_STRUCT_BYTES).order(ByteOrder.LITTLE_ENDIAN)
        buf.putInt(ANDROID_PUBKEY_MODULUS_WORDS)
        buf.putInt(n0inv.toInt())
        putWords(buf, n, ANDROID_PUBKEY_MODULUS_WORDS)
        putWords(buf, rr, ANDROID_PUBKEY_MODULUS_WORDS)
        buf.putInt(pub.publicExponent.toInt())

        val b64 = Base64.getEncoder().encodeToString(buf.array())
        return "$b64 $userLabel\u0000".toByteArray(Charsets.US_ASCII)
    }

    private fun putWords(buf: ByteBuffer, value: BigInteger, words: Int) {
        var cur = value
        val mask = BigInteger.ONE.shiftLeft(32).subtract(BigInteger.ONE)
        repeat(words) {
            buf.putInt(cur.and(mask).toInt())
            cur = cur.shiftRight(32)
        }
    }

    // ---- Minimal ASN.1 DER X.509 v3 self-signed certificate builder ----------------------------

    private fun buildSelfSignedX509Der(privateKey: PrivateKey, publicKey: RSAPublicKey, cn: String): ByteArray {
        // OID sha256WithRSAEncryption: 1.2.840.113549.1.1.11
        val sigAlgId = derSeq(
            derOid(byteArrayOf(0x2a, 0x86.toByte(), 0x48, 0x86.toByte(), 0xf7.toByte(), 0x0d, 0x01, 0x01, 0x0b)),
            byteArrayOf(0x05, 0x00), // NULL
        )
        // Version v3 = [0] EXPLICIT INTEGER 2
        val version = derTag(0xA0, derInt(BigInteger.TWO))
        val serialBytes = ByteArray(16).also { SecureRandom().nextBytes(it); it[0] = (it[0].toInt() and 0x7F).toByte() }
        val serial = derInt(BigInteger(1, serialBytes).max(BigInteger.ONE))

        // Subject / Issuer: CN=<cn> (OID 2.5.4.3)
        val cnAttr = derSeq(
            derOid(byteArrayOf(0x55, 0x04, 0x03)),
            derTag(0x0C, cn.toByteArray(Charsets.UTF_8)), // UTF8String
        )
        val name = derSeq(derTag(0x31, cnAttr)) // SET { SEQUENCE { OID, UTF8String } }

        val now = System.currentTimeMillis()
        val notBefore = derUtcTime(Date(now - 24L * 3600_000L))
        val notAfter = derUtcTime(Date(now + 10L * 365L * 24L * 3600_000L))
        val validity = derSeq(notBefore, notAfter)

        val spki = publicKey.encoded // already SubjectPublicKeyInfo DER

        val tbsCertificate = derSeq(version, serial, sigAlgId, name, validity, name, spki)

        val sig = Signature.getInstance("SHA256withRSA").apply {
            initSign(privateKey)
            update(tbsCertificate)
        }.sign()

        val sigBitString = derTag(0x03, byteArrayOf(0x00) + sig)
        return derSeq(tbsCertificate, sigAlgId, sigBitString)
    }

    private fun derSeq(vararg parts: ByteArray): ByteArray {
        val body = ByteArrayOutputStream()
        for (p in parts) body.write(p)
        return derTag(0x30, body.toByteArray())
    }

    private fun derOid(encodedOid: ByteArray): ByteArray = derTag(0x06, encodedOid)

    private fun derInt(v: BigInteger): ByteArray = derTag(0x02, v.toByteArray())

    private fun derUtcTime(date: Date): ByteArray {
        val fmt = SimpleDateFormat("yyMMddHHmmss'Z'", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }
        return derTag(0x17, fmt.format(date).toByteArray(Charsets.US_ASCII))
    }

    private fun derTag(tag: Int, content: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(tag)
        val len = content.size
        when {
            len < 128 -> out.write(len)
            len < 256 -> { out.write(0x81); out.write(len) }
            len < 65536 -> { out.write(0x82); out.write((len ushr 8) and 0xFF); out.write(len and 0xFF) }
            else -> {
                out.write(0x83)
                out.write((len ushr 16) and 0xFF)
                out.write((len ushr 8) and 0xFF)
                out.write(len and 0xFF)
            }
        }
        out.write(content)
        return out.toByteArray()
    }
}
