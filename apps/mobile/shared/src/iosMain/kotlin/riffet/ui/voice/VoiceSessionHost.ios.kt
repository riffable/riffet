package riffet.ui.voice

import androidx.compose.runtime.Composable
import riffet.ui.state.SessionStore

internal actual val fullDuplexVoiceSupported: Boolean = false

@Composable
internal actual fun rememberFullDuplexVoice(
    store: SessionStore,
    sessionId: String,
    alwaysAvailable: Boolean,
): VoiceSessionController? = null
