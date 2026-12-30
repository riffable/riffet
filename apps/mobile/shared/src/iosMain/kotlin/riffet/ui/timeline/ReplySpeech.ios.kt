package riffet.ui.timeline

import androidx.compose.runtime.Composable
import riffet.ui.state.SessionStore

@Composable
internal actual fun rememberReplySpeech(
    store: SessionStore, sessionId: String,
): SpeechMenu? = null
