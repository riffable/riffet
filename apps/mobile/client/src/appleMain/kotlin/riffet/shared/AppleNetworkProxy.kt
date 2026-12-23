package riffet.shared

/**
 * Apple-side proxy seam for optional network channels, mirroring the Android `RiffetNetworkProxy`.
 *
 * `NSURLSessionConfiguration.connectionProxyDictionary` is fixed when a session is created, so
 * the active descriptor is read while building each Ktor Darwin client. A channel that connects
 * after the client exists takes effect for subsequently created clients (the app recreates its
 * HTTP clients on server/network changes). Split-host routing on Apple is expressed via a PAC URL
 * by the provider; this descriptor covers the global-proxy case.
 */
object AppleNetworkProxy {
    data class Descriptor(val host: String, val port: Int)

    @kotlin.concurrent.Volatile
    private var descriptor: Descriptor? = null

    fun install(descriptor: Descriptor?) {
        this.descriptor = descriptor
    }

    fun current(): Descriptor? = descriptor
}
