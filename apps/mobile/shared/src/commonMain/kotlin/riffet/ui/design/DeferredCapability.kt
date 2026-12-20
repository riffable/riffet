package riffet.ui.design

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import riffet.ui.state.traced

/**
 * Non-main-flow UI capabilities governed by Tempo's main-flow-first staging architecture.
 *
 * Main-flow work (layout, cached content, navigation chrome, input, solid/tinted fallback fills)
 * always runs immediately on frame 0/1. Capabilities listed here wait for the main flow to draw
 * and settle, and automatically yield during full-screen interactive motion or thermal pressure.
 */
enum class TempoCapability {
    /** Real-time backdrop blur & glass refraction (Haze source recording + RenderEffect). */
    LIVE_MATERIAL,

    /** Background pre-warming of unvisited tabs and speculative secondary panes. */
    BACKGROUND_WARMUP,

    /** Heavy first-time subtree hydration inside a newly revealed tab (defers until swipe settles). */
    DEFERRED_CONTENT,
}

/**
 * Window-scoped mutable holder backing [LocalTempoCapabilities]. Because one stable instance is
 * provided for the lifetime of the window, toggling capabilities only invalidates the tiny leaf
 * composables that opt in, never the root workbench or enclosing `SubcomposeLayout`s.
 */
@Stable
class TempoCapabilities(initialMainFlowSettled: Boolean = true) {
    var mainFlowSettled: Boolean by mutableStateOf(initialMainFlowSettled)
        private set

    /** True strictly while an active full-screen drag/settle animation is running (0 ms release). */
    var inMotion: Boolean by mutableStateOf(false)
        private set

    /** True during active motion plus a short post-motion quiet cooldown (prevents shader flapping). */
    var motionCooldown: Boolean by mutableStateOf(false)
        private set

    val interactiveMotion: Boolean get() = inMotion || motionCooldown

    var severePressure: Boolean by mutableStateOf(false)
        private set

    fun isAllowed(capability: TempoCapability): Boolean = when (capability) {
        TempoCapability.LIVE_MATERIAL -> mainFlowSettled && !inMotion && !motionCooldown && !severePressure
        TempoCapability.BACKGROUND_WARMUP -> mainFlowSettled && !inMotion && !motionCooldown && !severePressure
        // Content hydrates on the first frame after settle (or immediately on a tab tap),
        // without waiting for LIVE_MATERIAL's 180 ms shader cooldown.
        TempoCapability.DEFERRED_CONTENT -> !inMotion
    }

    fun updateMainFlowSettled(settled: Boolean) {
        if (mainFlowSettled == settled) return
        traced(if (settled) "riffet.tempo.stage.enhanced" else "riffet.tempo.stage.mainFlow") {
            mainFlowSettled = settled
        }
    }

    fun updateInMotion(active: Boolean) {
        if (inMotion == active) return
        traced(if (active) "riffet.tempo.motion.start" else "riffet.tempo.motion.end") {
            inMotion = active
        }
    }

    fun updateMotionCooldown(active: Boolean) {
        if (motionCooldown == active) return
        traced(if (active) "riffet.tempo.cooldown.start" else "riffet.tempo.cooldown.end") {
            motionCooldown = active
        }
    }

    fun updateSeverePressure(severe: Boolean) {
        if (severePressure == severe) return
        traced(if (severe) "riffet.tempo.cap.pressure.severe" else "riffet.tempo.cap.pressure.normal") {
            severePressure = severe
        }
    }
}

val LocalTempoCapabilities = compositionLocalOf { TempoCapabilities(initialMainFlowSettled = true) }

/**
 * Defers mounting heavy non-main-flow [content] while [capability] is gated off (for example, when
 * a never-visited tab is first dragged into view right after cold start). When [sticky] is true,
 * once mounted [content] stays retained without observing future capability toggles.
 *
 * Passing [active] prevents offscreen slots that were only swiped past from hydrating in a single
 * stampede frame when interactive motion ends: only the active tab hydrates immediately, while
 * other unhydrated slots wait until they become active or are warmed one by one.
 */
@Composable
internal fun TempoDeferred(
    capability: TempoCapability = TempoCapability.DEFERRED_CONTENT,
    active: () -> Boolean = { true },
    sticky: Boolean = true,
    placeholder: @Composable () -> Unit = {},
    content: @Composable () -> Unit,
) {
    val capabilities = LocalTempoCapabilities.current
    var mounted by remember(capabilities, capability, sticky) {
        mutableStateOf(Snapshot.withoutReadObservation { capabilities.isAllowed(capability) })
    }
    if (sticky && mounted) {
        content()
        return
    }
    val allowed = capabilities.isAllowed(capability) && active()
    if (allowed) {
        if (sticky && !mounted) mounted = true
        content()
    } else {
        placeholder()
    }
}
