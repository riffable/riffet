package riffet.ui.timeline

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import org.jetbrains.compose.resources.stringResource
import riffet.core.TimelineItem
import riffet.contracts.VoiceMode
import riffet.ui.agents.rememberPluginServer
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.state.ReplySpeech
import riffet.ui.state.SessionStore
import riffet.ui.theme.collectAsStateWhileShown
import riffet.ui.voice.LocalFullDuplexVoice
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
    val speech = LocalReplySpeech.current
    val fullDuplex = LocalFullDuplexVoice.current
    LaunchedEffect(speech, fullDuplex, active) {
        if (speech != null) {
            speech.dictating = active
            if (active) speech.reader.stop()
        }
        if (active && fullDuplex != null && fullDuplex.state.value.active) {
            val state = fullDuplex.state.value
            if (state.mode == VoiceMode.Call) {
                // Keep TEXT_VOICE output subscription alive while composer dictation records:
                // only silence active playback and yield live mic if it was open.
                fullDuplex.stopPlayback("barge_in")
                if (!state.listenOnly && !state.muted) fullDuplex.setMuted(true)
            } else {
                fullDuplex.stopSession()
            }
        }
    }
}

@Composable
internal fun ReplySpeechMenuItem(item: TimelineItem.Assistant, dismiss: () -> Unit) {
    val turn = item.event.turn ?: return
    val directory = rememberPluginServer()?.plugins ?: return
    LaunchedEffect(directory) { directory.ensureLoaded() }
    val speech = LocalReplySpeech.current ?: return
    val fullDuplex = LocalFullDuplexVoice.current
    val fullDuplexState = fullDuplex?.state?.collectAsStateWhileShown()?.value
    if (speech.dictating || !speech.reader.canRead(item.key, turn, item.text)) return
    val fullDuplexPlaying = fullDuplexState?.active == true &&
        fullDuplexState.playingRowKey == item.key &&
        (fullDuplexState.mode == VoiceMode.ReadAloud || (fullDuplexState.mode == VoiceMode.Call && fullDuplexState.playbackGen > 0))
    val playing = fullDuplexPlaying || speech.playing == item.key
    RiffetMenuItem(
        text = stringResource(if (playing) Res.string.session_speech_stop else Res.string.session_speech_read),
        icon = if (playing) RiffetIcons.Stop else RiffetIcons.MessageCircle,
        onClick = {
            dismiss()
            if (fullDuplex != null) {
                speech.reader.stop()
                if (playing) {
                    if (fullDuplex.state.value.mode == VoiceMode.Call) fullDuplex.stopPlayback("user")
                    else fullDuplex.stopSession()
                } else if (!speech.dictating) {
                    fullDuplex.readReply(
                        sessionId = item.event.sessionId,
                        rowKey = item.key,
                        turnId = turn,
                        text = item.text,
                        onUnsupportedFallback = {
                            if (!speech.dictating) {
                                speech.playing = item.key
                                speech.reader.read(item.key, turn, item.text, speech.adaptive)
                            }
                        },
                    )
                }
            } else {
                speech.reader.stop()
                if (!playing && !speech.dictating) {
                    speech.playing = item.key
                    speech.reader.read(item.key, turn, item.text, speech.adaptive)
                }
            }
        },
    )
}
