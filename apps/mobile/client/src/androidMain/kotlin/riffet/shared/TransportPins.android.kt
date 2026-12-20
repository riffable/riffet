package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.HttpClientConfig
import io.ktor.client.engine.okhttp.OkHttp
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.IOException
import java.lang.ref.WeakReference
import java.net.Inet4Address
import java.net.InetAddress
import java.net.Proxy
import java.net.ProxySelector
import java.net.Socket
import java.net.SocketAddress
import java.net.URI
import java.net.UnknownHostException
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.Principal
import java.security.PrivateKey
import java.security.spec.ECGenParameterSpec
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.security.cert.CertificateException
import javax.net.ssl.X509KeyManager
import javax.security.auth.x500.X500Principal
import java.security.cert.X509Certificate
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.Dns

// Process-wide pool shared by normal verified clients (RiffetConnection, Coil images, file sites)
// so HTTP/1.1 keep-alive sockets are reused instead of multiplying 5-minute idle pools per client.
// Unverified QR pairing probes (pin != null) stay on a short-lived isolated pool.
private val sharedConnectionPool: ConnectionPool by lazy {
    ConnectionPool(3, 45L, TimeUnit.SECONDS).also { RiffetNetworkProxy.trackPool(it) }
}

internal actual fun platformHttpClient(
    pairingFingerprint: String?,
    block: HttpClientConfig<*>.() -> Unit,
): HttpClient {
    val pin = pairingFingerprint?.let(::normalFingerprint)
    val pool = if (pin == null) {
        sharedConnectionPool
    } else {
        ConnectionPool(1, 15L, TimeUnit.SECONDS).also { RiffetNetworkProxy.trackPool(it) }
    }
    return HttpClient(OkHttp) {
        engine {
            config {
                dns(RiffetAndroidDns)
                proxySelector(RiffetProxySelector)
                connectionPool(pool)
                // OkHttp's default maxRequestsPerHost is 5; multi-peer lists SSE + sync SSE starve REST calls.
                dispatcher(Dispatcher().apply {
                    maxRequests = 128
                    maxRequestsPerHost = 64
                })
                val trust = PinnedTrustManager(systemTrustManager(), pin)
                // The device's own key, which never leaves the Keystore, answers a server that asks for a certificate.
                val context = SSLContext.getInstance("TLS").apply { init(arrayOf(DeviceKeyManager), arrayOf(trust), null) }
                sslSocketFactory(context.socketFactory, trust)
                // A pinned certificate names no host. Ordinary CA-signed certificates must match the host.
                val system = HttpsURLConnection.getDefaultHostnameVerifier()
                hostnameVerifier { host, session ->
                    val leaf = runCatching { session.peerCertificates.firstOrNull()?.encoded }.getOrNull()
                    (leaf != null && TransportPins.trusts(leaf, pin)) || (pin == null && system.verify(host, session))
                }
            }
        }
        block()
    }
}

/**
 * Neutral app-internal proxy hook for optional Android network channels (e.g. userspace tunnels).
 * Default open-source builds never register a resolver, so OkHttp connects directly with zero overhead.
 */
object RiffetNetworkProxy {
    @Volatile
    private var resolver: ((host: String) -> Proxy?)? = null
    private val pools = CopyOnWriteArrayList<WeakReference<ConnectionPool>>()

    fun install(proxyForHost: (host: String) -> Proxy?) {
        resolver = proxyForHost
        evictIdleConnections()
    }

    fun evictIdleConnections() {
        pools.removeIf { ref ->
            val pool = ref.get()
            if (pool == null) {
                true
            } else {
                runCatching { pool.evictAll() }
                false
            }
        }
    }

    internal fun trackPool(pool: ConnectionPool) {
        pools.add(WeakReference(pool))
    }

    internal fun select(uri: URI?): List<Proxy> {
        val host = uri?.host ?: return listOf(Proxy.NO_PROXY)
        if (host.isBlank() || host == "localhost" || host == "127.0.0.1" || host == "::1") {
            return listOf(Proxy.NO_PROXY)
        }
        val proxy = resolver?.invoke(host) ?: return listOf(Proxy.NO_PROXY)
        return listOf(proxy)
    }
}

private object RiffetProxySelector : ProxySelector() {
    override fun select(uri: URI?): List<Proxy> = RiffetNetworkProxy.select(uri)
    override fun connectFailed(uri: URI?, sa: SocketAddress?, ioe: IOException?) = Unit
}

/** Clears cached `.local` IPv4 resolutions when the device changes or loses its default network. */
fun clearLocalDnsCache() {
    RiffetAndroidDns.clearLocalCache()
}

/**
 * Prefers IPv4 over IPv6 and skips unreachable IPv6 link-local (`fe80::`) addresses whenever any
 * routable address is available. For `.local` mDNS hostnames, caches the last seen IPv4 addresses
 * on the current network: Android's `netd` mDNS resolver frequently alternates between returning
 * only link-local AAAA records (or `UnknownHostException`) and A records while Riffet listens on
 * IPv4 (`0.0.0.0`), causing newly opened SSE streams to fail 1-2 dials before hitting IPv4.
 */
private object RiffetAndroidDns : Dns {
    private const val MAX_LOCAL_HOSTS = 16
    private val localIpv4 = ConcurrentHashMap<String, List<InetAddress>>()

    fun clearLocalCache() {
        localIpv4.clear()
    }

    override fun lookup(hostname: String): List<InetAddress> {
        val trimmed = hostname.trimEnd('.')
        val mdns = trimmed.endsWith(".local", ignoreCase = true)
        val key = if (mdns) trimmed.lowercase() else ""
        val cached = if (mdns) localIpv4[key]?.takeIf { it.isNotEmpty() } else null
        val system = try {
            Dns.SYSTEM.lookup(hostname)
        } catch (error: UnknownHostException) {
            if (cached != null) return cached
            throw error
        }
        val ipv4 = system.filterIsInstance<Inet4Address>()
        val otherRoutable = system.filter { it !is Inet4Address && !it.isLinkLocalAddress }
        val linkLocal = system.filter { it !is Inet4Address && it.isLinkLocalAddress }
        if (mdns && ipv4.isNotEmpty()) {
            if (localIpv4.size >= MAX_LOCAL_HOSTS && !localIpv4.containsKey(key)) localIpv4.clear()
            localIpv4[key] = ipv4
        }
        val preferred = when {
            ipv4.isNotEmpty() -> ipv4 + otherRoutable
            cached != null -> cached + otherRoutable + linkLocal
            otherRoutable.isNotEmpty() -> otherRoutable + linkLocal
            else -> system
        }
        return preferred.ifEmpty { system }
    }
}

internal actual val presentsDeviceCertificate: Boolean = true

/**
 * This device's TLS identity (docs/TRANSPORT-SECURITY.md §2): a P-256 key made in the Android Keystore, in StrongBox
 * where there is one, never exportable, with the self-signed certificate the Keystore issues for it.
 */
private object DeviceKeyManager : X509KeyManager {
    private const val ALIAS = "riffet.device.tls"

    private val keyStore: KeyStore by lazy { KeyStore.getInstance("AndroidKeyStore").apply { load(null) } }

    @Synchronized
    private fun ensure() {
        if (keyStore.containsAlias(ALIAS)) return
        fun spec(strongBox: Boolean) = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_NONE, KeyProperties.DIGEST_SHA256)
            .setCertificateSubject(X500Principal("CN=Riffet device"))
            .setIsStrongBoxBacked(strongBox)
            .build()
        val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
        try {
            generator.initialize(spec(strongBox = android.os.Build.VERSION.SDK_INT >= 28))
            generator.generateKeyPair()
        } catch (_: Exception) {
            // No StrongBox on this device: the TEE-backed Keystore is the next best.
            generator.initialize(spec(strongBox = false))
            generator.generateKeyPair()
        }
    }

    private fun offered(keyTypes: Array<out String>?): String? =
        if (keyTypes == null || keyTypes.any { it.startsWith("EC") }) runCatching { ensure(); ALIAS }.getOrNull() else null

    override fun chooseClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?): String? = offered(keyType)

    override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? =
        offered(keyType?.let { arrayOf(it) })?.let { arrayOf(it) }

    override fun getCertificateChain(alias: String?): Array<X509Certificate>? =
        if (alias != ALIAS) null else keyStore.getCertificateChain(ALIAS)?.map { it as X509Certificate }?.toTypedArray()

    override fun getPrivateKey(alias: String?): PrivateKey? = if (alias != ALIAS) null else keyStore.getKey(ALIAS, null) as? PrivateKey

    override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? = null

    override fun chooseServerAlias(keyType: String?, issuers: Array<out Principal>?, socket: Socket?): String? = null
}

private fun systemTrustManager(): X509TrustManager {
    val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
    factory.init(null as KeyStore?)
    return factory.trustManagers.filterIsInstance<X509TrustManager>().first()
}

/** When scanning, the QR supplies the one allowed certificate. Otherwise the saved pins and system CAs apply. */
private class PinnedTrustManager(
    private val system: X509TrustManager,
    private val pairingFingerprint: String?,
) : X509TrustManager {
    override fun checkServerTrusted(chain: Array<out X509Certificate>, authType: String) {
        val leaf = chain.firstOrNull()
        if (leaf != null && TransportPins.trusts(leaf.encoded, pairingFingerprint)) return
        if (pairingFingerprint != null) throw CertificateException("Server certificate does not match the pairing code")
        system.checkServerTrusted(chain, authType)
    }

    override fun checkClientTrusted(chain: Array<out X509Certificate>, authType: String) = system.checkClientTrusted(chain, authType)

    override fun getAcceptedIssuers(): Array<X509Certificate> = system.acceptedIssuers
}
