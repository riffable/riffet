package riffet.ui.timeline

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import org.jetbrains.compose.resources.stringResource
import riffet.core.TimelineItem
import riffet.ui.agents.rememberPluginServer
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.state.ReplySpeech
import riffet.ui.state.SessionStore
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_speech_read
import riffet_mobile.shared.generated.resources.session_speech_stop

internal class SpeechMenu(val reader: ReplySpeech, val adaptive: Boolean) {
    var playing by mutableStateOf<String?>(null)
    var dictating by mutableStateOf(false)
}

internal val LocalReplySpeech = compositionLocalOf<SpeechMenu?> { null }

@Composable
internal expect fun rememberReplySpeech(store: SessionStore, sessionId: String): SpeechMenu?

@Composable
internal fun ReplyDictationEffect(active: Boolean) {
    val speech = LocalReplySpeech.current ?: return
    LaunchedEffect(speech, active) {
        speech.dictating = active
        if (active) speech.reader.stop()
    }
}

@Composable
internal fun ReplySpeechMenuItem(item: TimelineItem.Assistant, dismiss: () -> Unit) {
    val turn = item.event.turn ?: return
    val directory = rememberPluginServer()?.plugins ?: return
    LaunchedEffect(directory) { directory.ensureLoaded() }
    val speech = LocalReplySpeech.current ?: return
    if (speech.dictating || !speech.reader.canRead(item.key, turn, item.text)) return
    val playing = speech.playing == item.key
    RiffetMenuItem(
        text = stringResource(if (playing) Res.string.session_speech_stop else Res.string.session_speech_read),
        icon = if (playing) RiffetIcons.Stop else RiffetIcons.MessageCircle,
        onClick = {
            dismiss()
            speech.reader.stop()
            if (!playing && !speech.dictating) {
                speech.playing = item.key
                speech.reader.read(item.key, turn, item.text, speech.adaptive)
            }
        },
    )
}
