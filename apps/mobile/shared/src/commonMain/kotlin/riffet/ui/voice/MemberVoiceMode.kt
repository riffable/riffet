package riffet.ui.voice

import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import org.jetbrains.compose.resources.stringResource
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetIconButton
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.LocalRiffetColors
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.team_voice_mode_hybrid
import riffet_mobile.shared.generated.resources.team_voice_mode_text
import riffet_mobile.shared.generated.resources.team_voice_mode_voice

/**
 * Per-member output & presentation mode on Android (orthogonal to how the user inputs messages):
 * - [TEXT]: existing text-only transcript & silent replies (default on cold launch).
 * - [TEXT_VOICE]: transcript & composer stay visible while every Member reply speaks aloud live,
 *   whether prompted by keyboard typing or composer voice dictation.
 * - [VOICE_ONLY]: calm full-screen GPU Aura voice stage with hands-free full-duplex mic.
 */
enum class MemberVoiceMode {
    TEXT,
    TEXT_VOICE,
    VOICE_ONLY,
}

/**
 * Process-scoped per-member mode holder keyed by `(serverId, memberId)`.
 * Kept in memory rather than persisted to disk so cold launch never silently opens audio sessions,
 * while switching topics within one member preserves its chosen mode and isolates other members.
 */
internal object MemberVoiceModeStore {
    private val modes = mutableStateMapOf<String, MemberVoiceMode>()

    private fun key(serverId: String?, memberId: String): String = "${serverId.orEmpty()}:$memberId"

    fun modeFor(serverId: String?, memberId: String): MemberVoiceMode =
        modes[key(serverId, memberId)] ?: MemberVoiceMode.TEXT

    fun setMode(serverId: String?, memberId: String, mode: MemberVoiceMode) {
        val k = key(serverId, memberId)
        if (mode == MemberVoiceMode.TEXT) modes.remove(k) else modes[k] = mode
    }

    fun clear() {
        modes.clear()
    }
}

@Composable
internal fun memberVoiceModeLabel(mode: MemberVoiceMode): String = when (mode) {
    MemberVoiceMode.TEXT -> stringResource(Res.string.team_voice_mode_text)
    MemberVoiceMode.TEXT_VOICE -> stringResource(Res.string.team_voice_mode_hybrid)
    MemberVoiceMode.VOICE_ONLY -> stringResource(Res.string.team_voice_mode_voice)
}

/**
 * Bare 1-tap voice output entry placed at the composer's trailing edge in [MemberVoiceMode.TEXT].
 * Tapping enters [MemberVoiceMode.TEXT_VOICE] directly without hijacking the microphone;
 * the slim dock above the composer then offers 1-tap expand to [MemberVoiceMode.VOICE_ONLY] or close.
 */
@Composable
internal fun MemberVoiceOutputButton(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tint: Color? = null,
) {
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    RiffetIconButton(onClick = onClick, modifier = modifier) {
        Icon(
            RiffetIcons.AudioLines,
            contentDescription = stringResource(Res.string.team_voice_mode_hybrid),
            tint = tint ?: colors.fg2,
            modifier = Modifier.size(metrics.iconSize),
        )
    }
}
