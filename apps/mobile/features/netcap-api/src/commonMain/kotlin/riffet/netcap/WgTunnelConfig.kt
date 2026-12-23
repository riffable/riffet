package riffet.netcap

/** Outcome of starting the userspace WireGuard + smoltcp loopback proxy. */
sealed interface WgProxyResult {
    data class Started(val handle: Long, val port: Int) : WgProxyResult
    data object Unavailable : WgProxyResult
    data class Failed(val reason: String) : WgProxyResult
}

/**
 * Generic tunnel configuration passed across the native boundary
 * (`libriffet_wg.so` JNI on Android, `RiffetWg.xcframework` C ABI on Apple).
 *
 * Defaults to standard WireGuard (UDP, stock Noise handshake identifier). Providers that require
 * TCP length framing or a custom Noise identifier supply [protocol] / [handshakeIdentifier].
 *
 * This lives in commonMain so the same config is built by Android and Apple providers; the JSON
 * encoding is hand-rolled to avoid an `org.json`/serialization dependency in the SPI module.
 */
data class WgTunnelConfig(
    val privateKey: String,
    val peerPublicKey: String,
    val presharedKey: String? = null,
    val endpointHost: String,
    val endpointPort: Int,
    val protocol: String = "udp",
    val protocolMode: Int? = null,
    val mtu: Int = 1280,
    val dns: List<String> = emptyList(),
    val allowedCidrs: List<String> = emptyList(),
    val addresses: List<String> = emptyList(),
    val handshakeIdentifier: String? = null,
    val persistentKeepalive: Int = 10,
) {
    fun toJson(): String = buildString {
        append('{')
        jsonField("privateKey", privateKey, first = true)
        jsonField("peerPublicKey", peerPublicKey)
        if (presharedKey == null) append(",\"presharedKey\":null") else jsonField("presharedKey", presharedKey)
        jsonField("endpointHost", endpointHost)
        append(",\"endpointPort\":").append(endpointPort)
        jsonField("protocol", protocol)
        if (protocolMode == null) append(",\"protocolMode\":null") else append(",\"protocolMode\":").append(protocolMode)
        append(",\"mtu\":").append(mtu)
        jsonStringList("dns", dns)
        jsonStringList("allowedCidrs", allowedCidrs)
        jsonStringList("addresses", addresses)
        if (handshakeIdentifier == null) append(",\"handshakeIdentifier\":null") else jsonField("handshakeIdentifier", handshakeIdentifier)
        append(",\"persistentKeepalive\":").append(persistentKeepalive)
        append('}')
    }

    private fun StringBuilder.jsonField(name: String, value: String, first: Boolean = false) {
        if (!first) append(',')
        append('"').append(name).append("\":").append(jsonQuote(value))
    }

    private fun StringBuilder.jsonStringList(name: String, values: List<String>) {
        append(",\"").append(name).append("\":[")
        values.forEachIndexed { index, value ->
            if (index > 0) append(',')
            append(jsonQuote(value))
        }
        append(']')
    }

    private fun jsonQuote(value: String): String {
        val out = StringBuilder(value.length + 2).append('"')
        for (ch in value) {
            when (ch) {
                '"' -> out.append("\\\"")
                '\\' -> out.append("\\\\")
                '\b' -> out.append("\\b")
                '\u000C' -> out.append("\\f")
                '\n' -> out.append("\\n")
                '\r' -> out.append("\\r")
                '\t' -> out.append("\\t")
                else -> if (ch.code < 0x20) out.append(hexUnicodeEscape(ch.code)) else out.append(ch)
            }
        }
        return out.append('"').toString()
    }

    private fun hexUnicodeEscape(code: Int): String {
        val digits = "0123456789abcdef"
        return buildString {
            append("\\u")
            append(digits[(code ushr 12) and 0x0F])
            append(digits[(code ushr 8) and 0x0F])
            append(digits[(code ushr 4) and 0x0F])
            append(digits[code and 0x0F])
        }
    }
}
