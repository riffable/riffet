package riffet.ui.voice

import androidx.compose.runtime.Composable
import riffet.ui.state.SessionStore

@Composable
internal actual fun rememberFullDuplexVoice(store: SessionStore, sessionId: String): VoiceSessionController? = null
