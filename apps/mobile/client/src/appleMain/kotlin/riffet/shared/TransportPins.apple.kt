package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.HttpClientConfig
import io.ktor.client.engine.darwin.Darwin
import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.addressOf
import kotlinx.cinterop.usePinned
import platform.CoreFoundation.CFDataGetBytePtr
import platform.CoreFoundation.CFDataGetLength
import platform.CoreFoundation.CFRelease
import platform.Foundation.NSURLAuthenticationMethodClientCertificate
import platform.Foundation.NSURLAuthenticationMethodServerTrust
import platform.Foundation.NSURLCredential
import platform.Foundation.NSURLSessionAuthChallengeCancelAuthenticationChallenge
import platform.Foundation.NSURLSessionAuthChallengePerformDefaultHandling
import platform.Foundation.NSURLSessionAuthChallengeUseCredential
import platform.Foundation.credentialForTrust
import platform.Foundation.serverTrust
import platform.Security.SecCertificateCopyData
import platform.Security.SecTrustGetCertificateAtIndex
import platform.Security.SecTrustRef
import platform.posix.memcpy
import kotlin.concurrent.Volatile

/** The app's own device identity (docs/TRANSPORT-SECURITY.md §2): Swift builds the `SecIdentity` the Security framework needs. */
interface DeviceCredentialProvider {
    /** The credential answering a server's client-certificate request; null when the identity cannot be made. */
    fun credential(): NSURLCredential?
}

/** Set once by the app at launch. The Mac app sets none, and so presents no certificate. */
object DeviceCredentials {
    @Volatile
    var provider: DeviceCredentialProvider? = null
}

internal actual val presentsDeviceCertificate: Boolean get() = DeviceCredentials.provider != null

@OptIn(ExperimentalForeignApi::class)
internal actual fun platformHttpClient(
    pairingFingerprint: String?,
    block: HttpClientConfig<*>.() -> Unit,
): HttpClient {
    val pin = pairingFingerprint?.let(::normalFingerprint)
    return HttpClient(Darwin) {
        engine {
            configureSession {
                // Default per-host limit is 6 on macOS and 4 on iOS; entry + peer lists SSE,
                // device SSE and session sync SSE easily exhaust it and starve REST requests.
                setHTTPMaximumConnectionsPerHost(64)
                // Optional in-app network channel (userspace tunnel). CFNetwork proxy dictionary
                // keys are stable string values; absent descriptor => direct connection.
                AppleNetworkProxy.current()?.let { proxy ->
                    setConnectionProxyDictionary(
                        mapOf<Any?, Any>(
                            "HTTPEnable" to 1,
                            "HTTPProxy" to proxy.host,
                            "HTTPPort" to proxy.port,
                            "HTTPSEnable" to 1,
                            "HTTPSProxy" to proxy.host,
                            "HTTPSPort" to proxy.port,
                        ),
                    )
                }
                if (pin != null) {
                    setURLCache(null)
                    setURLCredentialStorage(null)
                }
            }
            handleChallenge { _, _, challenge, completionHandler ->
                val space = challenge.protectionSpace
                val trust = space.serverTrust
                val serverChallenge = space.authenticationMethod == NSURLAuthenticationMethodServerTrust
                val device = if (space.authenticationMethod == NSURLAuthenticationMethodClientCertificate) DeviceCredentials.provider?.credential() else null
                when {
                    serverChallenge && trust != null && pinned(trust, pin) ->
                        completionHandler(NSURLSessionAuthChallengeUseCredential, NSURLCredential.credentialForTrust(trust))
                    serverChallenge && pin != null ->
                        completionHandler(NSURLSessionAuthChallengeCancelAuthenticationChallenge, null)
                    device != null ->
                        completionHandler(NSURLSessionAuthChallengeUseCredential, device)
                    else -> completionHandler(NSURLSessionAuthChallengePerformDefaultHandling, null)
                }
            }
        }
        block()
    }
}

/** Whether the leaf certificate of [trust] is a paired server's pinned one. */
@OptIn(ExperimentalForeignApi::class)
internal fun pinned(trust: SecTrustRef, pairingFingerprint: String? = null): Boolean {
    @Suppress("DEPRECATION")
    val leaf = SecTrustGetCertificateAtIndex(trust, 0) ?: return false
    val data = SecCertificateCopyData(leaf) ?: return false
    try {
        val length = CFDataGetLength(data).toInt()
        val bytes = ByteArray(length)
        if (length > 0) bytes.usePinned { memcpy(it.addressOf(0), CFDataGetBytePtr(data), length.toULong()) }
        return TransportPins.trusts(bytes, pairingFingerprint)
    } finally {
        CFRelease(data)
    }
}
