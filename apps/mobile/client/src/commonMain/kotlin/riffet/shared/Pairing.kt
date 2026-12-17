package riffet.shared

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import riffet.contracts.RiffetJson

/**
 * The JSON a pairing QR carries, exactly as `POST /api/pairing/code` builds it:
 * `{"v":1,"host":"…","port":1234,"code":"…","name":"…","fp":"…"}`.
 * Older servers may repeat the primary host in `hosts` or explicitly send the default scheme.
 *
 * The QR contains a short-lived one-time **pairing code**, never the long-lived access token: a
 * screenshot of the code must not become a permanent credential. The code is redeemed at
 * `POST /api/devices/pair`, which is the only place a device token is ever returned.
 *
 * The parser is hand-written over `JsonObject` rather than a strict `@Serializable` decode,
 * because both tolerated conditions are requirements: unknown fields from a newer server must be
 * ignored, and an unknown `v` must produce [PairingPayloadException.UnknownVersion] so the UI can
 * say "update the app" instead of "this code is broken".
 */
data class PairingPayload(
    val v: Int,
    /** Hostname, LAN address or mDNS name; the server's `allowedHosts` accepts all three. */
    val host: String,
    val port: Int,
    val code: String,
    /** The server machine's name; display only. */
    val name: String? = null,
    /** The advertised origin. With a fingerprint, even an HTTP origin uses TLS on that same port. */
    val scheme: String = HTTP,
    /**
     * Every address the server listens on, [host] first. A network can block one of them (Wi-Fi
     * that isolates wireless clients) while another answers, so a scan tries them in order; a QR
     * from an older server carries only [host].
     */
    val hosts: List<String> = listOf(host),
    /**
     * The server's TLS certificate SHA-256 (`fp`, docs/TRANSPORT-SECURITY.md §5). With it the app pairs and talks over TLS
     * on the same port, pinning this certificate; a QR from an older server has none.
     */
    val fingerprint: String? = null,
) {
    private fun url(address: String): String {
        val authority = if (':' in address && !address.startsWith('[')) "[$address]" else address
        return "$scheme://$authority:$port"
    }

    val baseUrl: String get() = url(host)
    val baseUrls: List<String> get() = (listOf(host) + hosts).distinct().map(::url)

    companion object {
        /** The only protocol version this build can redeem. */
        const val CURRENT_VERSION: Int = 1

        const val HTTP: String = "http"
        const val HTTPS: String = "https"

        private const val MAX_HOSTS = 8

        // A host must not supply credentials, its own port, a path, or a query.
        private fun hostOf(value: JsonPrimitive?): String? {
            val text = value?.takeIf { it.isString }?.content?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            if (':' !in text) return text.takeIf { it.all { ch -> ch in 'a'..'z' || ch in 'A'..'Z' || ch in '0'..'9' || ch in ".-_" } }
            val ip = text.removeSurrounding("[", "]")
            return ip.takeIf { it.count { ch -> ch == ':' } >= 2 && it.all { ch -> ch in "0123456789abcdefABCDEF:." } }
        }

        fun parse(json: String): PairingPayload {
            val element = try {
                RiffetJson.instance.parseToJsonElement(json)
            } catch (_: SerializationException) {
                throw PairingPayloadException.Invalid("The pairing code is not valid JSON.")
            }
            val payload = element as? JsonObject
                ?: throw PairingPayloadException.Invalid("The pairing code must be a JSON object.")

            val rawVersion = payload["v"]
            val version = (rawVersion as? JsonPrimitive)?.intOrNull
            if (version != CURRENT_VERSION) throw PairingPayloadException.UnknownVersion(version, rawVersion)

            val host = hostOf(payload["host"] as? JsonPrimitive)
            val port = (payload["port"] as? JsonPrimitive)?.intOrNull
            val code = (payload["code"] as? JsonPrimitive)?.contentOrNull
            if (host.isNullOrBlank() || port == null || port !in 1..65535 || code.isNullOrBlank()) {
                throw PairingPayloadException.Invalid("The pairing code is missing its host, port or code.")
            }
            val name = (payload["name"] as? JsonPrimitive)?.contentOrNull
            val scheme = if ("scheme" !in payload) HTTP else (payload["scheme"] as? JsonPrimitive)?.contentOrNull
                ?.trim()?.lowercase()?.takeIf { it == HTTP || it == HTTPS }
                ?: throw PairingPayloadException.Invalid("Invalid pairing scheme.")
            val hosts = (payload["hosts"] as? JsonArray).orEmpty().asSequence()
                .mapNotNull { hostOf(it as? JsonPrimitive) }.filter { it != host }.distinct().take(MAX_HOSTS - 1)
            val fingerprint = if ("fp" !in payload) null else (payload["fp"] as? JsonPrimitive)
                ?.takeIf { it.isString }?.content?.replace(":", "")?.uppercase()
                ?.takeIf { it.length == 64 && it.all { ch -> ch in "0123456789ABCDEF" } }
                ?: throw PairingPayloadException.Invalid("Invalid pairing fingerprint.")
            return PairingPayload(
                v = version, host = host, port = port, code = code, name = name, scheme = scheme,
                hosts = listOf(host) + hosts, fingerprint = fingerprint,
            )
        }
    }
}
