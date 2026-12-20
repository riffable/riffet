package riffet.ui.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import riffet.contracts.ANDROID_TEMPO_CONSTRAINED_RECOVERY_MS
import riffet.contracts.ANDROID_TEMPO_CONSTRAINED_WORKERS
import riffet.contracts.ANDROID_TEMPO_MISSED_FRAMES
import riffet.contracts.ANDROID_TEMPO_RECOVERY_MS
import riffet.contracts.ANDROID_TEMPO_SCROLL_QUIET_MS
import riffet.contracts.ANDROID_TEMPO_WORKERS
import riffet.ui.design.TempoCapabilities
import riffet.ui.state.traceAsyncBegin
import riffet.ui.state.traceAsyncEnd
import riffet.ui.state.traced
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.TimeSource

private const val TAB_SWITCH_QUIET_MS = 600
private const val MOTION_RESTORE_QUIET_MS = 180

/** One window, main thread only. A burst extends an existing deadline rather than
 * posting a timer per frame. No frame polling while the window is idle. */
class TempoLoad(private val clock: TimeSource = TimeSource.Monotonic) {
    val touching = mutableStateOf(false)
    var lowMemory by mutableStateOf(false)
    private var _thermal by mutableStateOf(Thermal.NORMAL)
    var thermal: Thermal
        get() = _thermal
        set(value) {
            _thermal = value
            capabilities.updateSeverePressure(value == Thermal.SEVERE)
        }
    enum class Thermal { NORMAL, MODERATE, SEVERE }

    /** Unified visual/UI capability gate: keeps non-main-flow enhancements off during cold start
     * frame 1 and full-screen interactive motion, then restores them once the window settles. */
    val capabilities = TempoCapabilities(initialMainFlowSettled = false)

    internal var tabSwitching by mutableStateOf(false)
        private set
    private var recovering by mutableStateOf(false)
    private var misses = 0
    private var deadline = clock.markNow()
    private var timer: Job? = null
    private var tabDeadline = clock.markNow()
    private var tabTimer: Job? = null
    private var tabTraceCookie = 0
    private var motionActive = false
    private var motionRestoreTimer: Job? = null
    private var motionRestoreDeadline = clock.markNow()

    private val constrained get() = lowMemory || thermal != Thermal.NORMAL
    internal val workers get() = if (constrained) ANDROID_TEMPO_CONSTRAINED_WORKERS else ANDROID_TEMPO_WORKERS
    internal val busy get() = touching.value || recovering || tabSwitching || thermal == Thermal.SEVERE
    internal val canWarm get() = !busy && thermal == Thermal.NORMAL && !capabilities.interactiveMotion

    internal fun markMainFlowSettled() {
        capabilities.updateMainFlowSettled(true)
    }

    /**
     * Brief cooldown pulse for instant bottom-bar taps: defers [TempoCapability.LIVE_MATERIAL]
     * (`HazeSource.record`) off the tap frame while keeping [TempoCapability.DEFERRED_CONTENT]
     * open so an unvisited tapped tab hydrates immediately.
     */
    internal fun pulseInteractiveMotion(scope: CoroutineScope, durationMs: Int = MOTION_RESTORE_QUIET_MS) {
        if (motionActive) return
        capabilities.updateMotionCooldown(true)
        scheduleCooldownRestore(scope, durationMs)
    }

    /**
     * Suspends non-main-flow visual capabilities immediately while full-screen interactive motion
     * (such as horizontal tab swiping) is active. On settle (`active = false`), `inMotion` clears
     * immediately so [TempoCapability.DEFERRED_CONTENT] hydrates on the very next frame, while
     * `motionCooldown` holds [TempoCapability.LIVE_MATERIAL] and [TempoCapability.BACKGROUND_WARMUP]
     * for [restoreDelayMs] of quiet so rapid consecutive gestures never flap live shaders.
     */
    internal fun setInteractiveMotion(
        scope: CoroutineScope,
        active: Boolean,
        restoreDelayMs: Int = MOTION_RESTORE_QUIET_MS,
    ) {
        motionActive = active
        if (active) {
            motionRestoreTimer?.cancel()
            motionRestoreTimer = null
            capabilities.updateInMotion(true)
            capabilities.updateMotionCooldown(true)
            return
        }
        capabilities.updateInMotion(false)
        if (!capabilities.motionCooldown) return
        if (restoreDelayMs <= 0) {
            motionRestoreTimer?.cancel()
            motionRestoreTimer = null
            capabilities.updateMotionCooldown(false)
            return
        }
        scheduleCooldownRestore(scope, restoreDelayMs)
    }

    private fun scheduleCooldownRestore(scope: CoroutineScope, restoreDelayMs: Int) {
        motionRestoreDeadline = clock.markNow() + restoreDelayMs.milliseconds
        if (motionRestoreTimer?.isActive == true) return
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            val owner = coroutineContext.job
            motionRestoreTimer = owner
            try {
                while (!motionActive) {
                    if (motionRestoreDeadline.hasNotPassedNow()) {
                        delay(-motionRestoreDeadline.elapsedNow())
                        continue
                    }
                    if (touching.value) {
                        snapshotFlow { !touching.value || motionActive }.first { it }
                        continue
                    }
                    break
                }
                if (!motionActive) {
                    capabilities.updateMotionCooldown(false)
                }
            } finally {
                if (motionRestoreTimer === owner) {
                    motionRestoreTimer = null
                    if (!motionActive && !touching.value) {
                        capabilities.updateMotionCooldown(false)
                    }
                }
            }
        }
    }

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

    internal fun tabSwitching(scope: CoroutineScope, durationMs: Int = TAB_SWITCH_QUIET_MS) {
        if (durationMs <= 0) return
        val duration = durationMs.milliseconds
        if (tabTimer?.isActive == true && -tabDeadline.elapsedNow() >= duration) return
        tabDeadline = clock.markNow() + duration
        if (tabTimer?.isActive == true) return
        val cookie = hashCode() xor ++tabTraceCookie
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            val owner = coroutineContext.job
            tabTimer = owner
            traceAsyncBegin("riffet.tempo.tabSwitching", cookie)
            try {
                tabSwitching = true
                while (tabDeadline.hasNotPassedNow()) delay(-tabDeadline.elapsedNow())
            } finally {
                traceAsyncEnd("riffet.tempo.tabSwitching", cookie)
                if (tabTimer === owner) {
                    tabTimer = null
                    tabSwitching = false
                }
            }
        }
    }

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
        tabTimer?.cancel()
        tabTimer = null
        motionRestoreTimer?.cancel()
        motionRestoreTimer = null
        motionActive = false
        tabDeadline = clock.markNow()
        misses = 0
        recovering = false
        tabSwitching = false
        touching.value = false
        thermal = Thermal.NORMAL
        capabilities.updateInMotion(false)
        capabilities.updateMotionCooldown(false)
    }
}
