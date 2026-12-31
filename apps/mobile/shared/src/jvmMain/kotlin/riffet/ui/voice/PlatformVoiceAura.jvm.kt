package riffet.ui.voice

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color

@Composable
internal actual fun PlatformVoiceAura(
    color: Color,
    dark: Boolean,
    uniforms: VoiceAuraUniforms,
    frameTick: () -> Long,
    modifier: Modifier,
) = FallbackVoiceAura(color = color, dark = dark, uniforms = uniforms, frameTick = frameTick, modifier = modifier)
