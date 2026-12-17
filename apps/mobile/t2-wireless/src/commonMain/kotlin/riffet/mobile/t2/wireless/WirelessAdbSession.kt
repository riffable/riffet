package riffet.mobile.t2.wireless

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull

private val T2Json = Json { ignoreUnknownKeys = true }

/** Standard Android 11+ Wireless Debugging mDNS service types discovered via `NsdManager`. */
object WirelessAdbMdns {
    const val PAIRING_SERVICE_TYPE = "_adb-tls-pairing._tcp."
    const val CONNECT_SERVICE_TYPE = "_adb-tls-connect._tcp."
}

/** Discovered loopback/LAN Wireless Debugging endpoint on the device. */
@Serializable
data class WirelessAdbEndpoint(
    val host: String,
    val port: Int,
    val serviceName: String,
    val kind: String, // "pairing" | "connect"
) {
    init {
        require(port in 1..65535) { "Invalid port $port" }
    }
}

/** Lifecycle phase of untethered on-device Wireless ADB -> T2 VirtualDisplay bootstrap. */
enum class WirelessT2Phase {
    IDLE,
    DISCOVERING,
    NEEDS_PAIRING,
    PAIRING,
    CONNECTING,
    BOOTSTRAPPING_DAEMON,
    READY,
    FAILED,
}

/** Parsed `RIFFET_T2_READY <json>` handshake returned by `riffet.t2.T2Daemon`. */
@Serializable
data class T2DaemonReady(
    val port: Int,
    val displayId: Int,
    val width: Int,
    val height: Int,
    val dpi: Int,
    val trusted: Boolean = false,
    val ownFocus: Boolean = false,
    val frameReady: Boolean = false,
    val inputReady: Boolean = false,
)

/**
 * Pure Kotlin helper for building fixed, injection-safe shell commands to launch `riffet-t2.dex`
 * over a local Wireless Debugging ADB stream and parsing the `RIFFET_T2_READY` banner.
 */
object T2BootstrapCommands {
    const val REMOTE_DEX_PATH = "/data/local/tmp/riffet-t2.dex"
    const val READY_PREFIX = "RIFFET_T2_READY "
    private val HEX_TOKEN = Regex("^[0-9a-fA-F]{32,128}$")

    /** Builds the fixed `shell:` destination string to start `riffet.t2.T2Daemon` cleanly. */
    fun launchShellCommand(
        dexPath: String = REMOTE_DEX_PATH,
        token: String,
        width: Int = 1080,
        height: Int = 2340,
        dpi: Int = 420,
    ): String {
        require(HEX_TOKEN.matches(token)) { "T2 token must be 32..128 hex characters" }
        require(dexPath.matches(Regex("^/[A-Za-z0-9._/-]{1,200}\\.dex$"))) { "Invalid dexPath: $dexPath" }
        val w = width.coerceIn(360, 2160)
        val h = height.coerceIn(360, 3840)
        val d = dpi.coerceIn(120, 640)
        return "shell:CLASSPATH=$dexPath app_process / riffet.t2.T2Daemon --token $token --width $w --height $h --dpi $d"
    }

    /** Parses the `RIFFET_T2_READY {...}` line emitted by `T2Daemon` on stdout. */
    fun parseReadyLine(line: String): T2DaemonReady? {
        val idx = line.indexOf(READY_PREFIX)
        if (idx < 0) return null
        val jsonText = line.substring(idx + READY_PREFIX.length).trim()
        val obj = runCatching { T2Json.parseToJsonElement(jsonText) as? JsonObject }.getOrNull() ?: return null
        val port = (obj["port"] as? JsonPrimitive)?.intOrNull ?: return null
        val displayId = (obj["displayId"] as? JsonPrimitive)?.intOrNull ?: return null
        val width = (obj["width"] as? JsonPrimitive)?.intOrNull ?: return null
        val height = (obj["height"] as? JsonPrimitive)?.intOrNull ?: return null
        val dpi = (obj["dpi"] as? JsonPrimitive)?.intOrNull ?: return null
        return T2DaemonReady(
            port = port,
            displayId = displayId,
            width = width,
            height = height,
            dpi = dpi,
            trusted = (obj["trusted"] as? JsonPrimitive)?.booleanOrNull ?: false,
            ownFocus = (obj["ownFocus"] as? JsonPrimitive)?.booleanOrNull ?: false,
            frameReady = (obj["frameReady"] as? JsonPrimitive)?.booleanOrNull ?: false,
            inputReady = (obj["inputReady"] as? JsonPrimitive)?.booleanOrNull ?: false,
        )
    }

    /** Validates the 6-digit pairing code shown in Android Developer Options -> Wireless debugging. */
    fun isValidPairingCode(code: String): Boolean = code.trim().matches(Regex("^\\d{6}$"))
}
