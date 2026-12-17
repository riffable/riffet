package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.HttpClientConfig
import io.ktor.util.sha256
import kotlin.concurrent.Volatile

/**
 * Paired servers whose TLS certificate this app pinned (docs/TRANSPORT-SECURITY.md §3). Credentials, caches and
 * notifications stay keyed by the origin a server was paired at; [ServerRouting] sends a pinned server's requests over
 * TLS to the same host and port, and the platform engine accepts a certificate no CA signed only when it is one of
 * these. A certificate a CA did sign (a `tailscale serve` front door) is checked as usual.
 */
object TransportPins {
    @Volatile
    private var byOrigin: Map<String, String> = emptyMap()

    @Volatile
    private var fingerprints: Set<String> = emptySet()

    /** Replaces every pin: origin → certificate SHA-256 (hex, any case or separators). */
    internal fun replace(next: Map<String, String>) {
        val normal = next.mapValues { (_, value) -> normalFingerprint(value) }
        byOrigin = normal
        fingerprints = normal.values.toSet()
    }

    fun fingerprintFor(origin: String?): String? = origin?.let { byOrigin[it] }

    /** A scan accepts only its normalized [pairingFingerprint]. Ordinary connections use the saved pins. */
    fun trusts(certificate: ByteArray, pairingFingerprint: String? = null): Boolean {
        val fingerprint = hex(sha256(certificate))
        return if (pairingFingerprint == null) fingerprint in fingerprints else fingerprint == pairingFingerprint
    }
}

/** Uppercase hex without separators, the form pins are compared in. */
fun normalFingerprint(value: String): String = value.filter { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }.uppercase()

internal fun hex(bytes: ByteArray): String = bytes.joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }.uppercase()

/** Whether this platform's engine presents a device certificate of its own on TLS (docs/TRANSPORT-SECURITY.md §2). */
internal expect val presentsDeviceCertificate: Boolean

/**
 * The platform's client with [TransportPins] in its TLS trust decision. A [pairingFingerprint] isolates trust and
 * connections for one pairing attempt. Its caller owns closing the client.
 */
internal expect fun platformHttpClient(
    pairingFingerprint: String? = null,
    block: HttpClientConfig<*>.() -> Unit,
): HttpClient

/**
 * [url] as it goes out, as [ServerRouting] sends the client's own requests: over TLS when its server's certificate is
 * pinned, and to the address that last reached its server ([ServerRoutes]) when that is not the paired one. For native
 * code that loads a paired server's resources itself; the credentials stay those of the paired origin.
 */
fun transportUrl(url: String): String {
    val origin = serverOrigin(url) ?: return url
    val pinned = TransportPins.fingerprintFor(origin) != null
    val route = ServerRoutes.routeFor(origin)
    if (!pinned && route == null) return url
    val schemeEnd = url.indexOf("://")
    val scheme = url.substring(0, schemeEnd).lowercase()
    val authorityEnd = url.indexOfAny(charArrayOf('/', '?', '#'), schemeEnd + 3).let { if (it < 0) url.length else it }
    val sent = if (!pinned) scheme else when (scheme) {
        "http" -> "https"
        "ws" -> "wss"
        else -> scheme
    }
    // The port stays explicit: a pinned server keeps its port when it moves to TLS.
    // Ktor keeps an IPv6 host's brackets in `host`; one parsed without them gets them here.
    val authority = route?.let { (if (':' in it.host && !it.host.startsWith("[")) "[${it.host}]" else it.host) + ":" + it.port }
        ?: url.substring(schemeEnd + 3, authorityEnd)
    return sent + "://" + authority + url.substring(authorityEnd)
}
