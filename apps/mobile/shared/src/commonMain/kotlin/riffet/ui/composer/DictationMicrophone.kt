package riffet.ui.composer

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import riffet.ui.state.SessionStore

/**
 * The microphone a composer's [DictationController] records with (docs/VOICE.md §7); null where this host cannot record.
 * The level a frame reports is its RMS, as the web's capture worklet measures it.
 */
@Composable
expect fun rememberDictationMicrophone(): DictationMicrophone?

/**
 * A composer's voice input: one controller per composer, offered once voice input is on in settings (docs/VOICE.md §6), and
 * kept while a dictation is under way even if voice input is turned off meanwhile. Null where this host cannot record.
 */
@Composable
internal fun rememberComposerDictation(store: SessionStore): DictationController? {
    val scope = rememberCoroutineScope()
    val microphone = rememberDictationMicrophone()
    val dictation = remember(store, microphone) { microphone?.let { store.dictation(scope, it) } }
    DisposableEffect(dictation) { onDispose { dictation?.close() } }
    val active = dictationActive(dictation)
    val list by store.list.collectAsState() // compose-pitfalls: allow active composer dictation config
    return dictation?.takeIf { list.settings?.voiceInput?.recognizer != null || active }
}

/** Only the bar and overlay need meter updates. */
@Composable
internal fun dictationActive(controller: DictationController?): Boolean {
    if (controller == null) return false
    val state = controller.state.collectAsState()
    val active by remember(state) { derivedStateOf { state.value.active } }
    return active
}
