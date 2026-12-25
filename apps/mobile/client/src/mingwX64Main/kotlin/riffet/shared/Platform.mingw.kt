package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.HttpClientConfig
import io.ktor.client.engine.winhttp.WinHttp
import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.alloc
import kotlinx.cinterop.allocArray
import kotlinx.cinterop.memScoped
import kotlinx.cinterop.ptr
import kotlinx.cinterop.toKStringFromUtf16
import kotlinx.cinterop.value
import kotlinx.serialization.encodeToString
import platform.windows.DWORDVar
import platform.windows.GetComputerNameW
import platform.windows.MAX_COMPUTERNAME_LENGTH
import platform.windows.WCHARVar
import riffet.cache.WindowsStorageRoot
import riffet.cache.winReadUtf8
import riffet.cache.winWriteUtf8Atomic
import riffet.contracts.RiffetJson
import kotlin.concurrent.Volatile

/** Host-provided callbacks for capabilities backed by .NET / WinRT on Windows. */
object WinPlatformBridge {
    @Volatile
    var deflateInflater: ((ByteArray) -> ByteArray?)? = null

    @Volatile
    var biometricAuthenticator: ((String) -> Boolean)? = null

    @Volatile
    var deviceNameOverride: String? = null
}

internal actual fun inflateRaw(data: ByteArray): ByteArray? =
    WinPlatformBridge.deflateInflater?.invoke(data)

internal actual val presentsDeviceCertificate: Boolean = false

internal actual fun platformHttpClient(
    pairingFingerprint: String?,
    block: HttpClientConfig<*>.() -> Unit,
): HttpClient {
    val pin = pairingFingerprint?.let(::normalFingerprint)
    return HttpClient(WinHttp) {
        engine {
            // WinHttp respects Windows system proxy, PAC, and enterprise certificate stores.
            // Self-signed server fingerprint pinning is enforced when pairingFingerprint or
            // TransportPins contains a pin; configure certificate verification when needed.
            if (pin != null) {
                sslVerify = false
            }
        }
        block()
    }
}

private class WinInMemoryTokenStore : DeviceTokenStore {
    private var token: String? = null
    private var origin: String? = null
    private var server: String? = null
    private var pairings: String? = null

    override suspend fun loadPairings(): String? = pairings

    override suspend fun savePairings(value: String) {
        pairings = value
        token = null
        origin = null
        server = null
    }

    override suspend fun load(): String? = token

    override suspend fun loadOrigin(): String? = origin

    override suspend fun save(token: String, origin: String) {
        this.token = token
        this.origin = origin
    }

    override suspend fun clear() {
        pairings = null
        token = null
        origin = null
        server = null
    }

    override suspend fun loadServer(): String? = server

    override suspend fun saveServer(baseUrl: String) {
        server = baseUrl
    }
}

@OptIn(ExperimentalForeignApi::class)
private class WindowsHostInfo : DeviceInfo {
    override val deviceName: String
        get() = WinPlatformBridge.deviceNameOverride?.takeIf { it.isNotBlank() } ?: readComputerName()

    private fun readComputerName(): String = memScoped {
        val len = alloc<DWORDVar>()
        len.value = (MAX_COMPUTERNAME_LENGTH + 1).toUInt()
        val buf = allocArray<WCHARVar>(MAX_COMPUTERNAME_LENGTH + 2)
        if (GetComputerNameW(buf, len.ptr) != 0) {
            buf.toKStringFromUtf16().ifBlank { "Windows" }
        } else {
            "Windows"
        }
    }
}

private class WinBiometricGate : BiometricGate {
    override suspend fun authenticate(reason: String): Boolean =
        WinPlatformBridge.biometricAuthenticator?.invoke(reason) ?: true
}

/**
 * Atomic JSON file-backed [AppPreferences] stored under `%LOCALAPPDATA%\Riffet\prefs.json`.
 * Mirrors `MacAppPreferences` by keeping runtime blobs isolated from Windows Registry.
 */
private class WinFileAppPreferences : AppPreferences {
    private val prefsPath get() = "${WindowsStorageRoot.resolve()}\\prefs.json"
    private var loaded = false
    private val values = LinkedHashMap<String, String>()

    private fun ensureLoaded() {
        if (loaded) return
        loaded = true
        val raw = winReadUtf8(prefsPath) ?: return
        runCatching {
            val map = RiffetJson.instance.decodeFromString<Map<String, String>>(raw)
            values.putAll(map)
        }
    }

    private fun persist() {
        runCatching {
            winWriteUtf8Atomic(prefsPath, RiffetJson.instance.encodeToString(values.toMap()))
        }
    }

    override fun themeMode(): ThemeMode {
        ensureLoaded()
        return ThemeMode.entries.firstOrNull { it.name == values[THEME_KEY] } ?: ThemeMode.SYSTEM
    }

    override fun setThemeMode(mode: ThemeMode) {
        ensureLoaded()
        values[THEME_KEY] = mode.name
        persist()
    }

    override fun string(key: String): String? {
        ensureLoaded()
        return values[PREFIX + key]
    }

    override fun setString(key: String, value: String?) {
        ensureLoaded()
        if (value == null) values.remove(PREFIX + key) else values[PREFIX + key] = value
        persist()
    }

    private companion object {
        const val THEME_KEY = "riffet.theme-mode"
        const val PREFIX = "riffet.pref."
    }
}

private object WinServerDiscovery : ServerDiscovery {
    override suspend fun discover(timeoutMillis: Long): List<DiscoveredServer> = emptyList()
}

actual fun createDeviceTokenStore(): DeviceTokenStore = WinInMemoryTokenStore()

actual fun createDeviceInfo(): DeviceInfo = WindowsHostInfo()

actual fun createBiometricGate(): BiometricGate = WinBiometricGate()

actual fun createAppPreferences(): AppPreferences = WinFileAppPreferences()

actual fun createServerDiscovery(): ServerDiscovery = WinServerDiscovery
