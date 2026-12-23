package riffet.netcap

import kotlinx.cinterop.ByteVar
import kotlinx.cinterop.CPointer
import kotlinx.cinterop.CFunction
import kotlinx.cinterop.COpaquePointer
import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.cstr
import kotlinx.cinterop.memScoped
import kotlinx.cinterop.staticCFunction
import kotlinx.cinterop.toKString
import riffet.netcap.native.riffet_wg_port
import riffet.netcap.native.riffet_wg_set_down_callback
import riffet.netcap.native.riffet_wg_start
import riffet.netcap.native.riffet_wg_stop
import riffet.netcap.native.riffet_wg_version

/**
 * iOS/macOS binding to `RiffetWg.xcframework` (`crates/riffet-wg` C ABI).
 *
 * Unlike Android there is no runtime `System.loadLibrary`: the static slices are linked into
 * RiffetKit, so [available] is always true once the framework is linked. The C ABI exposes a
 * single process-wide down callback; Riffet runs at most one active network channel, so the
 * active plane registers one listener here.
 */
@OptIn(ExperimentalForeignApi::class)
object WgNative {
    val available: Boolean = true

    @kotlin.concurrent.Volatile
    private var downListener: ((Long, String) -> Unit)? = null
    @kotlin.concurrent.Volatile
    private var callbackInstalled = false

    private val cDownCallback: CPointer<CFunction<(ULong, CPointer<ByteVar>?, COpaquePointer?) -> Unit>> =
        staticCFunction { handle, reason, _ ->
            val text = reason?.toKString() ?: "unknown"
            downListener?.invoke(handle.toLong(), text)
        }

    internal fun installDownCallback() {
        if (callbackInstalled) return
        riffet_wg_set_down_callback(cDownCallback, null)
        callbackInstalled = true
    }

    internal fun setDownListener(listener: ((Long, String) -> Unit)?) {
        installDownCallback()
        downListener = listener
    }

    fun nativeStartProxy(configJson: String): Long = memScoped {
        riffet_wg_start(configJson.cstr).toLong()
    }

    fun nativeProxyPort(handle: Long): Int = riffet_wg_port(handle.toULong()).toInt()

    fun nativeStop(handle: Long) {
        riffet_wg_stop(handle.toULong())
    }

    fun nativeVersion(): String = riffet_wg_version()?.toKString() ?: "unknown"
}

/** Lifecycle manager for one userspace WireGuard loopback proxy instance (Apple). */
class WgProxyDataPlane(
    private val onDown: (handle: Long, reason: String) -> Unit = { _, _ -> },
) {
    @kotlin.concurrent.Volatile
    private var handle: Long = 0L

    fun activeHandle(): Long = handle

    fun start(config: WgTunnelConfig): WgProxyResult {
        stop()
        return try {
            val nativeHandle = WgNative.nativeStartProxy(config.toJson())
            if (nativeHandle == 0L) {
                WgProxyResult.Failed("native_start_rejected")
            } else {
                val port = WgNative.nativeProxyPort(nativeHandle)
                if (port <= 0) {
                    WgNative.nativeStop(nativeHandle)
                    WgProxyResult.Failed("native_proxy_port_invalid")
                } else {
                    handle = nativeHandle
                    WgNative.setDownListener { h, reason -> onDown(h, reason) }
                    WgProxyResult.Started(nativeHandle, port)
                }
            }
        } catch (t: Throwable) {
            WgProxyResult.Failed(t.message?.takeIf { it.isNotBlank() } ?: t::class.simpleName ?: "native_error")
        }
    }

    fun stop() {
        val current = handle
        handle = 0L
        if (current != 0L) {
            WgNative.setDownListener(null)
            WgNative.nativeStop(current)
        }
    }
}
