package riffet.ui.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import riffet.contracts.ANDROID_TEMPO_CONSTRAINED_RECOVERY_MS
import riffet.contracts.ANDROID_TEMPO_CONSTRAINED_WORKERS
import riffet.contracts.ANDROID_TEMPO_MISSED_FRAMES
import riffet.contracts.ANDROID_TEMPO_RECOVERY_MS
import riffet.contracts.ANDROID_TEMPO_SCROLL_QUIET_MS
import riffet.contracts.ANDROID_TEMPO_WORKERS
import riffet.ui.state.traced
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.TimeSource

/** One window, main thread only. A burst extends an existing deadline rather than
 * posting a timer per frame. No frame polling while the window is idle. */
class TempoLoad(private val clock: TimeSource = TimeSource.Monotonic) {
    val touching = mutableStateOf(false)
    var lowMemory by mutableStateOf(false)
    var thermal by mutableStateOf(Thermal.NORMAL)
    enum class Thermal { NORMAL, MODERATE, SEVERE }

    private var recovering by mutableStateOf(false)
    private var misses = 0
    private var deadline = clock.markNow()
    private var timer: Job? = null

    private val constrained get() = lowMemory || thermal != Thermal.NORMAL
    internal val workers get() = if (constrained) ANDROID_TEMPO_CONSTRAINED_WORKERS else ANDROID_TEMPO_WORKERS
    internal val busy get() = touching.value || recovering || thermal == Thermal.SEVERE
    internal val canWarm get() = !busy && thermal == Thermal.NORMAL

    fun frame(scope: CoroutineScope, totalNs: Long, availableNs: Long) {
        if (totalNs <= 0 || availableNs <= 0) return
        if (totalNs <= availableNs) {
            misses = 0
            return
        }
        misses++
        if (misses < ANDROID_TEMPO_MISSED_FRAMES && totalNs / availableNs < ANDROID_TEMPO_MISSED_FRAMES) return
        misses = 0
        pause(scope, if (constrained) ANDROID_TEMPO_CONSTRAINED_RECOVERY_MS else ANDROID_TEMPO_RECOVERY_MS, "frame")
    }

    internal fun scrolling(scope: CoroutineScope) = pause(scope, ANDROID_TEMPO_SCROLL_QUIET_MS, "scroll")

    private fun pause(scope: CoroutineScope, ms: Int, reason: String) {
        val duration = ms.milliseconds
        if (timer?.isActive == true && -deadline.elapsedNow() >= duration) return
        deadline = clock.markNow() + duration
        if (timer?.isActive == true) return
        // A scroll scope may leave composition in the very same frame. Establish
        // ownership and cleanup before yielding so cancellation cannot strand a pause.
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            val owner = coroutineContext.job
            timer = owner
            try {
                traced("riffet.tempo.pressure.$reason") { recovering = true }
                while (deadline.hasNotPassedNow()) delay(-deadline.elapsedNow())
            } finally {
                if (timer === owner) {
                    timer = null
                    traced("riffet.tempo.pressure.resume") { recovering = false }
                }
            }
        }
    }

    fun reset() {
        timer?.cancel()
        timer = null
        misses = 0
        recovering = false
        touching.value = false
        thermal = Thermal.NORMAL
    }
}
