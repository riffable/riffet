package riffet.ui.voice

import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.sin
import kotlin.math.sqrt
import kotlinx.coroutines.delay
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.animatePremultipliedColorAsState
import riffet.ui.theme.rememberReducedMotion
import riffet.ui.theme.rememberVisualWorkVisibility
import riffet.ui.theme.visualWorkActive
import riffet.ui.theme.visualWorkVisibility

/** Visual state rendered by [RiffetVoiceOrb]. */
internal enum class VoiceOrbState {
    Idle,
    Connecting,
    Listening,
    Thinking,
    Speaking,
    Paused,
    Muted,
}

private const val AURA_FRAME_STEP_MS = 16L // ~60 Hz GPU shader tick while active (zero 3:2 judder on 60/120 Hz); 0 Hz at rest

/**
 * Riffet's Jarvis-inspired holographic AI core (`PlatformVoiceAura`).
 * Uses Riffet's theme accent (+ subtle member hue), integrates all shader phases monotonically
 * with a noise-gated voice envelope so quiet rooms stay serenely poised and speech ripples
 * cleanly, and settles to 0 Hz when idle, muted, off-screen, or under reduced motion.
 */
@Composable
internal fun RiffetVoiceOrb(
    state: VoiceOrbState,
    level: Float,
    modifier: Modifier = Modifier,
    size: Dp = 264.dp,
    compact: Boolean = false,
    memberHue: Color? = null,
    syntheticSpeechCadence: Boolean = false,
    actionDescription: String? = null,
    onClick: (() -> Unit)? = null,
) {
    val colors = LocalRiffetColors.current
    val surfaces = LocalRiffetSurfaces.current
    val motion = LocalRiffetMotion.current
    val reduced = rememberReducedMotion()
    val visibility = rememberVisualWorkVisibility()
    val active = visualWorkActive(visibility.visible, decorative = false)
    val dark = surfaces.dark

    val baseAccent = remember(colors.accent, memberHue) {
        if (memberHue != null) lerp(colors.accent, memberHue, 0.30f) else colors.accent
    }
    val targetColor = when (state) {
        VoiceOrbState.Idle -> lerp(baseAccent, colors.fg3, 0.22f)
        VoiceOrbState.Muted -> lerp(baseAccent, colors.fg3, 0.55f)
        VoiceOrbState.Paused -> colors.warning
        else -> baseAccent
    }
    val auraColor by animatePremultipliedColorAsState(targetColor, motion.effects(), label = "voice-aura-color")

    val latestLevel by rememberUpdatedState(level)
    val latestState by rememberUpdatedState(state)
    val latestSynthetic by rememberUpdatedState(syntheticSpeechCadence)

    val uniforms = remember { VoiceAuraUniforms() }
    uniforms.compact = compact
    val frameTick = remember { mutableLongStateOf(0L) }

    // Synchronize resting uniforms immediately when state is static (0 Hz).
    val animating = active && !reduced && state != VoiceOrbState.Idle && state != VoiceOrbState.Muted
    if (!animating) {
        applyStaticUniforms(uniforms, state, compact)
    }

    LaunchedEffect(animating, compact) {
        if (!animating) {
            applyStaticUniforms(uniforms, latestState, compact)
            frameTick.longValue++
            return@LaunchedEffect
        }
        var lastNanos = -1L
        var smoothEnergy = uniforms.energy
        var smoothCoreRate = 0.28f
        var smoothOrbitRate = 0.22f
        while (true) { // compose-pitfalls: allow ~30 Hz GPU voice shader clock gated by visualWorkActive and 0 Hz at rest
            val frameMillis = withFrameNanos { now -> // compose-pitfalls: allow ~30 Hz live voice shader tick gated by visualWorkActive and 0 Hz at rest
                val dt = if (lastNanos < 0L) 0.033f else ((now - lastNanos) / 1_000_000_000f).coerceIn(0f, 0.08f)
                lastNanos = now

                val st = latestState
                // Apply a noise floor gate so ambient room hiss does not make the core jitter while Listening.
                val floor = if (st == VoiceOrbState.Listening) 0.022f else 0.008f
                val gated = ((latestLevel - floor) / (0.28f - floor)).coerceIn(0f, 1f)
                val rawEnergy = gated * (0.45f + 0.55f * sqrt(gated))
                val targetEnergy = when {
                    st == VoiceOrbState.Speaking && latestSynthetic && rawEnergy < 0.06f -> {
                        val b = uniforms.breathPhase
                        (0.28f + 0.24f * sin(b * 4.8f) + 0.16f * sin(b * 8.9f + 0.9f) + 0.08f * cos(b * 2.3f))
                            .coerceIn(0f, 1f)
                    }
                    st == VoiceOrbState.Speaking || st == VoiceOrbState.Listening -> rawEnergy
                    else -> 0f
                }
                // Crisp attack on speech onset, silky exponential release on pauses.
                val energyAlpha = 1f - exp(-dt * if (targetEnergy > smoothEnergy) 14f else 4.5f)
                smoothEnergy += (targetEnergy - smoothEnergy) * energyAlpha

                val targets = coreTargets(state = st, energy = smoothEnergy, compact = compact)
                val blend = 1f - exp(-dt * 5.5f)
                smoothCoreRate += (targets.coreRate - smoothCoreRate) * blend
                smoothOrbitRate += (targets.orbitRate - smoothOrbitRate) * blend
                uniforms.scale += (targets.scale - uniforms.scale) * blend
                uniforms.activeWeight += (targets.activeWeight - uniforms.activeWeight) * blend
                uniforms.thinkWeight += (targets.thinkWeight - uniforms.thinkWeight) * blend
                uniforms.speakWeight += (targets.speakWeight - uniforms.speakWeight) * blend
                uniforms.energy = smoothEnergy

                // Monotonic phase integration: speed transitions glide smoothly and NEVER reverse or jump.
                uniforms.corePhase += dt * smoothCoreRate
                uniforms.orbitPhase += dt * smoothOrbitRate
                uniforms.breathPhase += dt

                frameTick.longValue = now
                now / 1_000_000L
            }
            val rem = ((frameMillis % AURA_FRAME_STEP_MS) + AURA_FRAME_STEP_MS) % AURA_FRAME_STEP_MS
            delay(AURA_FRAME_STEP_MS - rem)
        }
    }

    val interaction = remember { MutableInteractionSource() }
    val clickModifier = if (onClick != null) {
        Modifier
            .clip(CircleShape)
            .clickable(interactionSource = interaction, indication = null, role = Role.Button, onClick = onClick)
    } else Modifier
    val semanticModifier = if (!actionDescription.isNullOrBlank()) {
        Modifier.semantics { contentDescription = actionDescription }
    } else Modifier

    Box(
        modifier = modifier
            .size(size)
            .visualWorkVisibility(visibility)
            .then(semanticModifier)
            .then(clickModifier),
        contentAlignment = Alignment.Center,
    ) {
        PlatformVoiceAura(
            color = auraColor,
            dark = dark,
            uniforms = uniforms,
            frameTick = { frameTick.longValue },
            modifier = Modifier.fillMaxSize(),
        )
    }
}

private data class CoreTargets(
    val coreRate: Float,
    val orbitRate: Float,
    val scale: Float,
    val activeWeight: Float,
    val thinkWeight: Float,
    val speakWeight: Float,
)

private fun coreTargets(state: VoiceOrbState, energy: Float, compact: Boolean): CoreTargets {
    val baseScale = if (compact) 0.27f else 0.225f
    return when (state) {
        VoiceOrbState.Idle -> CoreTargets(
            coreRate = 0f,
            orbitRate = 0f,
            scale = baseScale * 0.94f,
            activeWeight = 0.72f,
            thinkWeight = 0f,
            speakWeight = 0f,
        )
        VoiceOrbState.Muted -> CoreTargets(
            coreRate = 0f,
            orbitRate = 0f,
            scale = baseScale * 0.90f,
            activeWeight = 0.52f,
            thinkWeight = 0f,
            speakWeight = 0f,
        )
        VoiceOrbState.Paused -> CoreTargets(
            coreRate = 0.14f,
            orbitRate = 0.12f,
            scale = baseScale * 0.96f,
            activeWeight = 0.72f,
            thinkWeight = 0.15f,
            speakWeight = 0f,
        )
        VoiceOrbState.Connecting -> CoreTargets(
            coreRate = 0.48f,
            orbitRate = 0.85f,
            scale = baseScale * 0.98f,
            activeWeight = 0.82f,
            thinkWeight = 0.75f,
            speakWeight = 0f,
        )
        VoiceOrbState.Listening -> CoreTargets(
            // Calm, poised vigilance when quiet; smoothly accelerates only when real speech crosses noise floor.
            coreRate = 0.24f + energy * 0.72f,
            orbitRate = 0.18f + energy * 0.48f,
            scale = baseScale,
            activeWeight = 0.90f + energy * 0.10f,
            thinkWeight = 0.10f,
            speakWeight = 0f,
        )
        VoiceOrbState.Thinking -> CoreTargets(
            coreRate = 0.92f,
            orbitRate = 1.25f,
            scale = baseScale * 1.02f,
            activeWeight = 0.96f,
            thinkWeight = 1.0f,
            speakWeight = 0f,
        )
        VoiceOrbState.Speaking -> CoreTargets(
            coreRate = 0.65f + energy * 0.95f,
            orbitRate = 0.42f + energy * 0.55f,
            scale = baseScale * 1.04f,
            activeWeight = 1.0f,
            thinkWeight = 0.25f,
            speakWeight = 1.0f,
        )
    }
}

private fun applyStaticUniforms(uniforms: VoiceAuraUniforms, state: VoiceOrbState, compact: Boolean) {
    val target = coreTargets(state, energy = 0f, compact = compact)
    uniforms.energy = 0f
    uniforms.scale = target.scale
    uniforms.activeWeight = target.activeWeight
    uniforms.thinkWeight = target.thinkWeight
    uniforms.speakWeight = target.speakWeight
}
