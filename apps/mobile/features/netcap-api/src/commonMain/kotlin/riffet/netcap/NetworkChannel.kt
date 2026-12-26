package riffet.netcap

import androidx.compose.runtime.Composable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

enum class NetworkChannelStatus {
    Disconnected,
    Connecting,
    Reconnecting,
    Connected,
    Error,
}

data class NetworkChannelState(
    val status: NetworkChannelStatus = NetworkChannelStatus.Disconnected,
    val summary: String? = null,
)

/**
 * Local in-process HTTP/CONNECT proxy exposed by an active [NetworkChannel] so the app routes its
 * own traffic through the channel without a system VpnService.
 */
data class NetworkProxyConfig(
    val host: String = "127.0.0.1",
    val port: Int,
    /** When true, every non-loopback host routes through this proxy; otherwise only [matches]. */
    val routeAll: Boolean = false,
    /** Split-mode host matcher (IP literal or hostname). */
    val matches: (host: String) -> Boolean = { true },
)

/**
 * A pluggable client-side network channel (userspace tunnel / zero-trust proxy).
 *
 * Implementations live in optional extension modules and register via standard
 * `META-INF/services/riffet.netcap.NetworkChannel`. In the default open-source build no providers
 * are packaged and [NetworkChannels.all] is empty.
 */
interface NetworkChannel {
    val id: String
    val title: String
    val state: StateFlow<NetworkChannelState>

    /** Active in-app local proxy configuration, or null when disconnected. */
    val proxy: StateFlow<NetworkProxyConfig?> get() = NoProxy

    /** Called once on host startup (Android passes Application Context). Must not auto-connect. */
    fun initialize(context: Any)

    /** Optional actions in the management page's top bar. */
    @Composable
    fun Actions() {}

    /** Renders the channel's management screen inside Riffet's Settings PageHost. */
    @Composable
    fun Content(onBack: () -> Unit)

    private companion object {
        val NoProxy: StateFlow<NetworkProxyConfig?> = MutableStateFlow<NetworkProxyConfig?>(null).asStateFlow()
    }
}

/** Process-wide registry of discovered [NetworkChannel] providers. */
object NetworkChannels {
    @kotlin.concurrent.Volatile
    private var installed = false
    @kotlin.concurrent.Volatile
    private var providers: List<NetworkChannel> = emptyList()
    @kotlin.concurrent.Volatile
    private var proxyChangeListeners: List<() -> Unit> = emptyList()

    // Platforms without ServiceLoader (iOS) register providers explicitly from the app/bootstrap.
    private val manualProviders = mutableListOf<NetworkChannel>()

    val all: List<NetworkChannel> get() = providers

    /**
     * Adds a provider before [install]. Used by Apple hosts where `META-INF/services` discovery
     * is unavailable; no-op after install (providers must be registered at startup).
     */
    fun register(channel: NetworkChannel) {
        if (installed) return
        manualProviders.add(channel)
    }

    fun find(id: String): NetworkChannel? = providers.firstOrNull { it.id == id }

    /** Returns the active in-app proxy for [host], or null to connect directly. */
    fun proxyFor(host: String): NetworkProxyConfig? {
        if (host.isBlank() || host == "localhost" || host == "127.0.0.1" || host == "::1") return null
        for (channel in providers) {
            val cfg = channel.proxy.value ?: continue
            if (cfg.routeAll || cfg.matches(host)) return cfg
        }
        return null
    }

    /** Register a callback fired whenever any channel activates, updates, or clears its proxy. */
    fun onProxyChanged(listener: () -> Unit) {
        proxyChangeListeners = proxyChangeListeners + listener
    }

    /** Called by providers when their [NetworkChannel.proxy] changes so pools can evict stale sockets. */
    fun notifyProxyChanged() {
        proxyChangeListeners.forEach { listener -> runCatching { listener() } }
    }

    /** Discover providers via platform mechanism and initialize them once. */
    fun install(context: Any) {
        if (installed) return
        installed = true
        val discovered = (discoverNetworkChannels() + manualProviders).distinctBy { it.id }
        discovered.forEach { channel ->
            runCatching { channel.initialize(context) }
        }
        providers = discovered
    }
}

internal expect fun discoverNetworkChannels(): List<NetworkChannel>
