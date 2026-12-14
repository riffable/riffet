package riffet.android

import android.app.Activity
import android.app.ActivityManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.view.FrameMetrics
import android.view.Window
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import riffet.contracts.ANDROID_TEMPO_LOW_MEMORY_BYTES
import riffet.shared.AppLog
import riffet.ui.app.TempoLoad
import riffet.ui.state.traced

/** The callback reads only primitive metrics. FrameMetrics itself is reused by the platform. */
internal fun Activity.monitorTempo(load: TempoLoad, scope: CoroutineScope): () -> Unit {
    var attached = true
    val memory = scope.launch {
        val limited = withContext(Dispatchers.IO) {
            signal("memory") {
                val manager = getSystemService(ActivityManager::class.java) ?: return@signal false
                val info = ActivityManager.MemoryInfo()
                manager.getMemoryInfo(info)
                manager.isLowRamDevice || info.totalMem in 1..ANDROID_TEMPO_LOW_MEMORY_BYTES
            }
        } ?: return@launch
        if (attached) traced(if (limited) "riffet.tempo.device.limited" else "riffet.tempo.device.normal") {
            load.lowMemory = limited
        }
    }
    val frames = Window.OnFrameMetricsAvailableListener { _, frame, _ ->
        if (!attached || frame.getMetric(FrameMetrics.FIRST_DRAW_FRAME) == 1L) return@OnFrameMetricsAvailableListener
        val available = if (Build.VERSION.SDK_INT >= 31) frame.getMetric(FrameMetrics.DEADLINE) else -1L
        val deadline = if (available > 0) available else {
            val hz = window.decorView.display?.refreshRate ?: return@OnFrameMetricsAvailableListener
            if (hz <= 0f) return@OnFrameMetricsAvailableListener
            (1_000_000_000.0 / hz).toLong()
        }
        load.frame(scope, frame.getMetric(FrameMetrics.TOTAL_DURATION), deadline)
    }
    val listening = signal("frames") {
        window.addOnFrameMetricsAvailableListener(frames, Handler(Looper.getMainLooper()))
    } != null
    val unregisterThermal: (() -> Unit)? = if (Build.VERSION.SDK_INT >= 29) {
        val power = signal("power") { getSystemService(PowerManager::class.java) }
        val listener = PowerManager.OnThermalStatusChangedListener { status ->
            val thermal = when {
                status >= PowerManager.THERMAL_STATUS_SEVERE -> TempoLoad.Thermal.SEVERE
                status >= PowerManager.THERMAL_STATUS_MODERATE -> TempoLoad.Thermal.MODERATE
                else -> TempoLoad.Thermal.NORMAL
            }
            if (attached) traced("riffet.tempo.thermal.${thermal.name}") { load.thermal = thermal }
        }
        signal("thermal") {
            power?.addThermalStatusListener(listener)
            val remove: () -> Unit = { power?.removeThermalStatusListener(listener) }
            remove
        }
    } else null
    return {
        attached = false
        memory.cancel()
        if (listening) signal("remove frames") { window.removeOnFrameMetricsAvailableListener(frames) }
        signal("remove thermal") { unregisterThermal?.invoke() }
        load.reset()
    }
}

/** A vendor service can disappear between registration and stop. Keep the other
 * signals active and never let an optional signal interrupt the Activity lifecycle. */
private inline fun <T> signal(name: String, call: () -> T): T? = try {
    call()
} catch (cancelled: CancellationException) {
    throw cancelled
} catch (failure: RuntimeException) {
    AppLog.log("tempo", "$name unavailable ${failure::class.simpleName}")
    null
}
