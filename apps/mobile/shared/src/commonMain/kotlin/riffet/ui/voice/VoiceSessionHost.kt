package riffet.ui.voice

import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import riffet.ui.state.SessionStore

internal val LocalFullDuplexVoice = compositionLocalOf<VoiceSessionController?> { null }

@Composable
internal expect fun rememberFullDuplexVoice(store: SessionStore, sessionId: String): VoiceSessionController?
