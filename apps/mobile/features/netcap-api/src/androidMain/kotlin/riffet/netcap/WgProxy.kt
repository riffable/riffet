package riffet.netcap

import android.util.Log
import java.util.concurrent.ConcurrentHashMap

// WgTunnelConfig / WgProxyResult live in commonMain so Apple providers share the same contract.

/**
 * JNI bridge to the generic `libriffet_wg.so` userspace WireGuard + `smoltcp` loopback proxy.
 * Kept by `apps/mobile/androidApp/proguard-rules.pro`.
 */
object WgNative {
    private const val LIB_NAME = "riffet_wg"
    private const val TAG = "riffet-wg"

    private val downListeners = ConcurrentHashMap<Long, (Long, String) -> Unit>()

    val available: Boolean by lazy {
        try {
            System.loadLibrary(LIB_NAME)
            val version = runCatching { nativeVersion() }.getOrDefault("unknown")
            Log.i(TAG, "loaded lib$LIB_NAME.so ($version)")
            true
        } catch (t: Throwable) {
            Log.w(TAG, "lib$LIB_NAME.so unavailable: ${t.javaClass.simpleName}: ${t.message}")
            false
        }
    }

    internal fun registerDownListener(handle: Long, listener: (Long, String) -> Unit) {
        downListeners[handle] = listener
    }

    internal fun unregisterDownListener(handle: Long) {
        downListeners.remove(handle)
    }

    /** Invoked from Rust on abnormal transport termination. */
    @JvmStatic
    fun onNativeDown(handle: Long, reason: String?) {
        val text = reason.orEmpty()
        Log.w(TAG, "native proxy down handle=$handle reason=${text.ifBlank { "unknown" }}")
        val listener = downListeners.remove(handle) ?: return
        runCatching { listener(handle, text) }
            .onFailure { Log.e(TAG, "onNativeDown listener failed", it) }
    }

    external fun nativeStartProxy(configJson: String): Long
    external fun nativeProxyPort(handle: Long): Int
    external fun nativeStop(handle: Long)
    external fun nativeVersion(): String
}

/** Lifecycle manager for one userspace WireGuard loopback proxy instance. */
class WgProxyDataPlane(
    private val onDown: (handle: Long, reason: String) -> Unit = { _, _ -> },
) {
    @Volatile
    private var handle: Long = 0L

    fun activeHandle(): Long = handle

    fun start(config: WgTunnelConfig): WgProxyResult {
        if (!WgNative.available) return WgProxyResult.Unavailable
        stop()
        return try {
            val nativeHandle = WgNative.nativeStartProxy(config.toJson())
            if (nativeHandle == 0L) {
                WgProxyResult.Failed("native_start_rejected")
            } else {
                val port = WgNative.nativeProxyPort(nativeHandle)
                if (port <= 0) {
                    runCatching { WgNative.nativeStop(nativeHandle) }
                    WgProxyResult.Failed("native_proxy_port_invalid")
                } else {
                    handle = nativeHandle
                    WgNative.registerDownListener(nativeHandle, onDown)
                    WgProxyResult.Started(nativeHandle, port)
                }
            }
        } catch (t: Throwable) {
            Log.e(TAG, "nativeStartProxy failed", t)
            WgProxyResult.Failed(t.message?.takeIf { it.isNotBlank() } ?: t.javaClass.simpleName)
        }
    }

    fun stop() {
        val current = handle
        handle = 0L
        if (current != 0L) {
            WgNative.unregisterDownListener(current)
            if (WgNative.available) {
                runCatching { WgNative.nativeStop(current) }
                    .onFailure { Log.w(TAG, "nativeStop failed handle=$current", it) }
            }
        }
    }

    companion object {
        private const val TAG = "riffet-wg"
    }
}
