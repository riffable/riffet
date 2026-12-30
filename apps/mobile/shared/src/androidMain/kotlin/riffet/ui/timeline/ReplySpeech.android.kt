package riffet.ui.timeline

import android.content.Context
import android.os.Build
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import org.jetbrains.compose.resources.stringResource
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import riffet.ui.agents.rememberPluginServer
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.platform.ReplyAudioTrack
import riffet.ui.theme.collectAsStateWhileShown
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_speech_failed
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import riffet.contracts.SPEECH_OUTPUT_BUDGET_VOICE_DISCOVERY_MS
import riffet.ui.state.ReplySpeech
import riffet.ui.state.ReplySpeechListener
import riffet.ui.state.SessionStore
import riffet.ui.theme.LocalPageActive
import riffet.ui.theme.LocalPageVisibility
import java.util.Locale

@Composable
internal actual fun rememberReplySpeech(
    store: SessionStore, sessionId: String,
): SpeechMenu? {
    val directory = rememberPluginServer()?.plugins ?: return null
    val inventory by directory.state.collectAsStateWhileShown()
    val output = inventory.plugins.firstNotNullOfOrNull { it.replyOutput } ?: return null
    val context = LocalContext.current.applicationContext
    val scope = rememberCoroutineScope()
    val snackbar = LocalRiffetSnackbar.current
    val failure = stringResource(Res.string.session_speech_failed)
    val report by rememberUpdatedState { snackbar?.show(failure) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val speaker = remember(store, sessionId, lifecycle, output) {
        AndroidSpeaker(store, sessionId, context, scope, output.voice, output.engine == "adaptive") { report() }
    }
    val page = LocalPageActive.current
    val tab = LocalPageVisibility.current
    val visible = page && tab?.active != false
    DisposableEffect(speaker, lifecycle) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_STOP) speaker.reader.stop() }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer); speaker.reader.close() }
    }
    LaunchedEffect(speaker, visible) { if (!visible) speaker.reader.stop() }
    return speaker.menu.takeIf { visible }
}

private const val SAMSUNG_TTS = "com.samsung.SMT"

private fun TextToSpeech.selectLocalVoice(target: Locale, preferredVoice: String?): Boolean {
    // Some engines expose zho_CHN and eng_USA instead of zh_CN and en_US.
    val languages = setOf(target.language, target.getISO3Language())
    val countries = setOf(target.country, target.getISO3Country())
    val candidates = voices.orEmpty().filter {
        !it.isNetworkConnectionRequired && it.locale.language in languages &&
            TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED !in it.features.orEmpty()
    }.sortedWith(compareByDescending<Voice> { it.name == preferredVoice }
        .thenByDescending { it.locale.country in countries }
        .thenByDescending { it.quality })
    // Confirm the installed voice before handing any text to the engine.
    return candidates.any { setVoice(it) == TextToSpeech.SUCCESS && voice == it }
}

private class AndroidSpeaker(
    store: SessionStore,
    sessionId: String,
    private val context: Context,
    private val scope: CoroutineScope,
    private val preferredVoice: String?,
    adaptive: Boolean,
    private val onFailure: () -> Unit,
) : ReplySpeechListener {
    val reader = ReplySpeech(store, sessionId, this)
    val menu = SpeechMenu(reader, adaptive)
    private var playback: ReplyAudioTrack? = null
    private var engine: TextToSpeech? = null
    private var preparing: Job? = null
    private var requestedEngine: String? = null

    override fun speak(id: Long, text: String) {
        preparing = scope.launch {
            val accepted = try {
                val target = when {
                    text.any { it in '\u3400'..'\u9fff' } -> Locale.SIMPLIFIED_CHINESE
                    text.any { it in 'A'..'Z' || it in 'a'..'z' } -> Locale.US
                    else -> Locale.getDefault()
                }
                val tts = speakerFor(target)
                tts != null &&
                    tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, id.toString()) == TextToSpeech.SUCCESS
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                false
            }
            if (!accepted) reader.finished(id, false)
        }
    }

    private suspend fun speakerFor(target: Locale): TextToSpeech? {
        val preferSamsung = target.language == "zh" && Build.MANUFACTURER.equals("samsung", ignoreCase = true)
        val current = engine
        val requested = if (preferSamsung) SAMSUNG_TTS else null
        val tts = if (current != null && (requested == requestedEngine || current.defaultEngine == SAMSUNG_TTS)) {
            current
        } else initialize(requested)
        if (tts?.selectLocalVoice(target, preferredVoice) == true) return tts
        // Try the device default only before any text has been submitted. Keep it for this run.
        if (requested == null || engine?.defaultEngine == SAMSUNG_TTS) return null
        val fallback = initialize(null) ?: return null
        requestedEngine = requested
        return fallback.takeIf { it.selectLocalVoice(target, preferredVoice) }
    }

    private suspend fun initialize(requested: String?): TextToSpeech? {
        release()
        requestedEngine = requested
        val ready = CompletableDeferred<Boolean>()
        val tts = TextToSpeech(context, { ready.complete(it == TextToSpeech.SUCCESS) }, requested)
        engine = tts
        if (withTimeoutOrNull(SPEECH_OUTPUT_BUDGET_VOICE_DISCOVERY_MS.toLong()) { ready.await() } != true) return null
        val status = tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) = Unit
            override fun onDone(utteranceId: String?) = finish(utteranceId, true)
            @Deprecated("Android also delivers errors through this callback")
            override fun onError(utteranceId: String?) = finish(utteranceId, false)
            override fun onStop(utteranceId: String?, interrupted: Boolean) = finish(utteranceId, false)

            private fun finish(key: String?, success: Boolean) {
                val id = key?.toLongOrNull() ?: return
                scope.launch { reader.finished(id, success) }
            }
        })
        return tts.takeIf { status == TextToSpeech.SUCCESS }
    }

    override fun playPcm(id: Long, bytes: ByteArray, sampleRate: Int) {
        val track = playback ?: ReplyAudioTrack(scope, sampleRate, reader::finished).also { playback = it }
        track.enqueue(id, bytes)
    }

    override fun stopSpeaking() {
        playback?.close()
        playback = null
        preparing?.cancel()
        engine?.stop()
        release()
    }

    override fun changed(reading: Boolean) {
        if (!reading) {
            menu.playing = null
            release()
        }
    }

    private fun release() {
        engine?.shutdown()
        engine = null
        requestedEngine = null
    }

    override fun failed() {
        menu.playing = null
        onFailure()
    }
}
