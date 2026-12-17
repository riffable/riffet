package riffet.mobile.t2.wireless

import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Clean-room Apache-2.0 implementation of BoringSSL's Ed25519 SPAKE2 (`spake25519`) as used by
 * Android 11+ Wireless Debugging (`adb pair`, AOSP `pairing_auth`).
 *
 * Verified bit-for-bit against AOSP `adb pair`:
 * - Curve: twisted Edwards25519 (`-x^2 + y^2 = 1 + d x^2 y^2 mod (2^255 - 19)`), order `8 * L`.
 * - Generator points `M` and `N` derived from SHA-256 of the standard BoringSSL seeds.
 * - `passwordHash = SHA-512(password)` (64 bytes); `w = (passwordHash mod L)` adjusted by adding
 *   multiples of `L` (`L`, `2L`, `4L`) so `w` is a multiple of 8 without changing `w mod L`.
 * - Private scalar `x = (rand64 mod L) << 3` (multiple of 8 so cofactor is automatically cleared).
 * - Transcript key: `SHA-512(le64(len)||part ...)` over `[aliceName, bobName, aliceMsg, bobMsg, Z, passwordHash]`.
 * - AES-128-GCM key: `HKDF-SHA256(ikm = transcriptKey, salt = empty, info = "adb pairing_auth aes-128-gcm key", len = 16)`.
 */
class Spake25519(
    val role: Role,
    private val myName: ByteArray = if (role == Role.ALICE) CLIENT_NAME else SERVER_NAME,
    private val theirName: ByteArray = if (role == Role.ALICE) SERVER_NAME else CLIENT_NAME,
    private val random: SecureRandom = SecureRandom(),
) {
    enum class Role { ALICE, BOB }

    private var privateScalar: BigInteger? = null
    private var passwordHash: ByteArray? = null
    private var passwordScalar: BigInteger? = null
    private var myMsg: ByteArray? = null

    /** Generates our 32-byte SPAKE2 public share (`x*B + w*M` for Alice, `y*B + w*N` for Bob). */
    fun generateMessage(password: ByteArray): ByteArray {
        check(myMsg == null) { "generateMessage already called" }
        val pwHash = sha512(password)
        val w = makeMultipleOf8ModL(fromLeUnsigned(pwHash).mod(L))

        val randBytes = ByteArray(64).also { random.nextBytes(it) }
        val x = fromLeUnsigned(randBytes).mod(L).shiftLeft(3)

        val blindingPoint = if (role == Role.ALICE) M else N
        val share = encodePoint(add(mul(B, x), mul(blindingPoint, w)))

        privateScalar = x
        passwordHash = pwHash
        passwordScalar = w
        myMsg = share
        return share.copyOf()
    }

    /** Processes the peer's 32-byte SPAKE2 share and returns the 64-byte shared key. */
    fun processMessage(theirMsg: ByteArray): ByteArray {
        require(theirMsg.size == 32) { "SPAKE2 message must be 32 bytes, got ${theirMsg.size}" }
        val x = checkNotNull(privateScalar) { "Call generateMessage first" }
        val pwHash = checkNotNull(passwordHash)
        val w = checkNotNull(passwordScalar)
        val mine = checkNotNull(myMsg)

        val peerPoint = decodePoint(theirMsg)
            ?: throw IllegalArgumentException("Invalid Ed25519 point in SPAKE2 message")
        val peerBlinding = if (role == Role.ALICE) N else M
        val unblinded = add(peerPoint, negate(mul(peerBlinding, w)))
        val sharedPoint = encodePoint(mul(unblinded, x))

        val (aliceName, bobName) = if (role == Role.ALICE) myName to theirName else theirName to myName
        val (aliceMsg, bobMsg) = if (role == Role.ALICE) mine to theirMsg else theirMsg to mine

        val md = MessageDigest.getInstance("SHA-512")
        val lenBuf = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN)
        fun updateWithLen(part: ByteArray) {
            lenBuf.clear()
            lenBuf.putLong(part.size.toLong())
            md.update(lenBuf.array())
            md.update(part)
        }
        updateWithLen(aliceName)
        updateWithLen(bobName)
        updateWithLen(aliceMsg)
        updateWithLen(bobMsg)
        updateWithLen(sharedPoint)
        updateWithLen(pwHash)
        return md.digest()
    }

    private data class Point(val x: BigInteger, val y: BigInteger, val z: BigInteger, val t: BigInteger)

    companion object {
        val CLIENT_NAME: ByteArray = "adb pair client\u0000".toByteArray(Charsets.US_ASCII)
        val SERVER_NAME: ByteArray = "adb pair server\u0000".toByteArray(Charsets.US_ASCII)
        val HKDF_INFO: ByteArray = "adb pairing_auth aes-128-gcm key".toByteArray(Charsets.US_ASCII)
        const val TLS_EXPORTER_LABEL: String = "adb-label\u0000"
        const val TLS_EXPORTER_LENGTH: Int = 64

        private val TWO = BigInteger.valueOf(2)
        private val FOUR = BigInteger.valueOf(4)
        private val FIVE = BigInteger.valueOf(5)
        private val EIGHT = BigInteger.valueOf(8)

        /** Field prime `p = 2^255 - 19`. */
        private val P: BigInteger = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19))

        /** Prime subgroup order `L = 2^252 + 27742317777372353535851937790883648493`. */
        private val L: BigInteger = BigInteger.ONE.shiftLeft(252)
            .add(BigInteger("27742317777372353535851937790883648493"))

        /** Curve constant `d = -121665 / 121666 mod p`. */
        private val D: BigInteger = BigInteger.valueOf(-121665)
            .multiply(BigInteger.valueOf(121666).modInverse(P))
            .mod(P)

        private val TWO_D: BigInteger = D.multiply(TWO).mod(P)
        private val SQRT_M1: BigInteger = TWO.modPow(P.subtract(BigInteger.ONE).divide(FOUR), P)
        private val EXP_P3_8: BigInteger = P.add(BigInteger.valueOf(3)).divide(EIGHT)

        private val IDENTITY = Point(BigInteger.ZERO, BigInteger.ONE, BigInteger.ONE, BigInteger.ZERO)

        private val B: Point by lazy {
            val y = FOUR.multiply(FIVE.modInverse(P)).mod(P)
            val enc = toLe32(y)
            checkNotNull(decodePoint(enc))
        }

        private val M: Point by lazy {
            checkNotNull(decodePoint(sha256("edwards25519 point generation seed (M)".toByteArray(Charsets.US_ASCII))))
        }

        private val N: Point by lazy {
            checkNotNull(decodePoint(sha256("edwards25519 point generation seed (N)".toByteArray(Charsets.US_ASCII))))
        }

        /** Derives the 16-byte AES-128-GCM key from the 64-byte SPAKE2 shared key via HKDF-SHA256. */
        fun deriveAes128Key(spakeKey: ByteArray): ByteArray {
            val prk = hmacSha256(ByteArray(32), spakeKey)
            val infoWithCounter = ByteArray(HKDF_INFO.size + 1)
            HKDF_INFO.copyInto(infoWithCounter)
            infoWithCounter[HKDF_INFO.size] = 1
            return hmacSha256(prk, infoWithCounter).copyOf(16)
        }

        private fun makeMultipleOf8ModL(w0: BigInteger): BigInteger {
            var w = w0
            if (w.testBit(0)) w = w.add(L)
            if (w.testBit(1)) w = w.add(L.shiftLeft(1))
            if (w.testBit(2)) w = w.add(L.shiftLeft(2))
            return w
        }

        private fun decodePoint(bytes: ByteArray): Point? {
            if (bytes.size != 32) return null
            val sign = (bytes[31].toInt() ushr 7) and 1
            val yBytes = bytes.copyOf()
            yBytes[31] = (yBytes[31].toInt() and 0x7F).toByte()
            val y = fromLeUnsigned(yBytes)
            if (y >= P) return null

            val y2 = y.multiply(y).mod(P)
            val u = y2.subtract(BigInteger.ONE).mod(P)
            val v = D.multiply(y2).add(BigInteger.ONE).mod(P)
            val x2 = u.multiply(v.modInverse(P)).mod(P)
            var x = x2.modPow(EXP_P3_8, P)
            if (x.multiply(x).subtract(x2).mod(P) != BigInteger.ZERO) {
                x = x.multiply(SQRT_M1).mod(P)
                if (x.multiply(x).subtract(x2).mod(P) != BigInteger.ZERO) return null
            }
            if (x == BigInteger.ZERO && sign == 1) return null
            if ((if (x.testBit(0)) 1 else 0) != sign) {
                x = P.subtract(x).mod(P)
            }
            return Point(x, y, BigInteger.ONE, x.multiply(y).mod(P))
        }

        private fun encodePoint(pt: Point): ByteArray {
            val zInv = pt.z.modInverse(P)
            val x = pt.x.multiply(zInv).mod(P)
            val y = pt.y.multiply(zInv).mod(P)
            val out = toLe32(y)
            if (x.testBit(0)) {
                out[31] = (out[31].toInt() or 0x80).toByte()
            }
            return out
        }

        private fun add(p1: Point, p2: Point): Point {
            val a = p1.y.subtract(p1.x).multiply(p2.y.subtract(p2.x)).mod(P)
            val b = p1.y.add(p1.x).multiply(p2.y.add(p2.x)).mod(P)
            val c = p1.t.multiply(TWO_D).mod(P).multiply(p2.t).mod(P)
            val d = p1.z.multiply(TWO).multiply(p2.z).mod(P)
            val e = b.subtract(a).mod(P)
            val f = d.subtract(c).mod(P)
            val g = d.add(c).mod(P)
            val h = b.add(a).mod(P)
            return Point(
                x = e.multiply(f).mod(P),
                y = g.multiply(h).mod(P),
                z = f.multiply(g).mod(P),
                t = e.multiply(h).mod(P),
            )
        }

        private fun negate(pt: Point): Point = Point(
            x = P.subtract(pt.x).mod(P),
            y = pt.y,
            z = pt.z,
            t = P.subtract(pt.t).mod(P),
        )

        private fun mul(pt: Point, scalar: BigInteger): Point {
            var r = IDENTITY
            var q = pt
            val bits = scalar.bitLength()
            for (i in 0 until bits) {
                if (scalar.testBit(i)) r = add(r, q)
                q = add(q, q)
            }
            return r
        }

        private fun fromLeUnsigned(bytes: ByteArray): BigInteger {
            val be = ByteArray(bytes.size)
            for (i in bytes.indices) be[bytes.size - 1 - i] = bytes[i]
            return BigInteger(1, be)
        }

        private fun toLe32(v: BigInteger): ByteArray {
            val be = v.toByteArray()
            val out = ByteArray(32)
            var dst = 0
            for (i in be.size - 1 downTo 0) {
                if (dst < 32) out[dst++] = be[i]
            }
            return out
        }

        private fun sha256(data: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(data)
        private fun sha512(data: ByteArray): ByteArray = MessageDigest.getInstance("SHA-512").digest(data)

        private fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
            val mac = Mac.getInstance("HmacSHA256")
            mac.init(SecretKeySpec(key, "HmacSHA256"))
            return mac.doFinal(data)
        }
    }
}
