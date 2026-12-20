package riffet.netcap

import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress

/**
 * Reusable split-mode host matcher for in-app userspace network channels.
 *
 * Matches IPv4/IPv6 literals against CIDR blocks and hostnames against domain suffixes
 * (supporting exact matches and leading `*.`/`.` wildcard forms).
 */
class SplitRouteMatcher(
    cidrs: List<String>,
    domains: List<String>,
) {
    private data class V4Cidr(val network: Int, val mask: Int)
    private data class V6Cidr(val bytes: ByteArray, val prefix: Int)

    private val v4Cidrs: List<V4Cidr>
    private val v6Cidrs: List<V6Cidr>
    private val domainSuffixes: List<String>

    init {
        val v4 = ArrayList<V4Cidr>()
        val v6 = ArrayList<V6Cidr>()
        for (raw in cidrs) {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) continue
            val parts = trimmed.split('/', limit = 2)
            val ipText = parts[0].trim()
            val prefix = parts.getOrNull(1)?.trim()?.toIntOrNull()
            val parsed = parseIpLiteral(ipText) ?: continue
            when (parsed) {
                is Inet4Address -> {
                    val p = (prefix ?: 32).coerceIn(0, 32)
                    val mask = if (p == 0) 0 else (-1 shl (32 - p))
                    val addrInt = ipv4ToInt(parsed.address)
                    v4.add(V4Cidr(addrInt and mask, mask))
                }
                is Inet6Address -> {
                    val p = (prefix ?: 128).coerceIn(0, 128)
                    v6.add(V6Cidr(parsed.address, p))
                }
            }
        }
        v4Cidrs = v4
        v6Cidrs = v6

        domainSuffixes = domains
            .mapNotNull { raw ->
                raw.trim()
                    .lowercase()
                    .removePrefix("*.")
                    .removePrefix(".")
                    .trimEnd('.')
                    .takeIf { it.isNotEmpty() }
            }
            .distinct()
    }

    fun matches(rawHost: String): Boolean {
        val host = rawHost.trim()
            .removePrefix("[")
            .removeSuffix("]")
            .trimEnd('.')
            .lowercase()
        if (host.isEmpty()) return false

        val ip = parseIpLiteral(host)
        if (ip != null) {
            return when (ip) {
                is Inet4Address -> {
                    val value = ipv4ToInt(ip.address)
                    v4Cidrs.any { (value and it.mask) == it.network }
                }
                is Inet6Address -> v6Cidrs.any { matchesV6(ip.address, it) }
                else -> false
            }
        }

        return domainSuffixes.any { suffix ->
            host == suffix || host.endsWith(".$suffix")
        }
    }

    private fun matchesV6(addr: ByteArray, cidr: V6Cidr): Boolean {
        val fullBytes = cidr.prefix / 8
        for (i in 0 until fullBytes) {
            if (addr[i] != cidr.bytes[i]) return false
        }
        val remBits = cidr.prefix % 8
        if (remBits > 0) {
            val mask = (0xFF shl (8 - remBits)) and 0xFF
            if ((addr[fullBytes].toInt() and mask) != (cidr.bytes[fullBytes].toInt() and mask)) {
                return false
            }
        }
        return true
    }

    companion object {
        private val IPV4_REGEX = Regex("^\\d{1,3}(\\.\\d{1,3}){3}$")

        private fun ipv4ToInt(b: ByteArray): Int =
            ((b[0].toInt() and 0xFF) shl 24) or
                ((b[1].toInt() and 0xFF) shl 16) or
                ((b[2].toInt() and 0xFF) shl 8) or
                (b[3].toInt() and 0xFF)

        private fun parseIpLiteral(text: String): InetAddress? {
            if (!IPV4_REGEX.matches(text) && !text.contains(':')) return null
            return runCatching { InetAddress.getByName(text) }.getOrNull()
        }
    }
}
