package riffet.ui.voice

import android.Manifest
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import riffet.contracts.VoiceMode
import riffet.ui.agents.rememberPluginServer
import riffet.ui.state.SessionStore
import riffet.ui.theme.LocalPageActive
import riffet.ui.theme.LocalPageVisibility
import riffet.ui.theme.collectAsStateWhileShown

@Composable
internal actual fun rememberFullDuplexVoice(store: SessionStore, sessionId: String): VoiceSessionController? {
    val list by store.list.collectAsStateWhileShown()
    val directory = rememberPluginServer()?.plugins
    val inventory = directory?.state?.collectAsStateWhileShown()?.value
    val hasStt = !list.settings?.voiceInput?.recognizer.isNullOrBlank()
    val hasTts = inventory?.plugins?.any { it.replyOutput != null } == true
    if (!hasStt && !hasTts) return null

    val context = LocalContext.current.applicationContext
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val permissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { _ ->
        // Permission answer hands control back cleanly; user taps again to begin capture.
    }
    val askPermission by androidx.compose.runtime.rememberUpdatedState {
        permissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
    }

    val holder = remember(store, sessionId) {
        val engine = AndroidVoiceAudioEngine(context, requestMicPermission = { askPermission() })
        val controller = store.voice(scope, engine)
        engine to controller
    }
    val (engine, controller) = holder
    val pageActive = LocalPageActive.current
    val tab = LocalPageVisibility.current
    val visible = pageActive && tab?.active != false

    DisposableEffect(controller, lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) {
                // Keep explicit hands-free `Call` alive in background via VoiceCallService; stop transient modes.
                if (controller.state.value.mode != VoiceMode.Call) {
                    controller.stopSession()
                }
            }
        }
        lifecycle.addObserver(observer)
        onDispose {
            lifecycle.removeObserver(observer)
            controller.close()
            engine.release()
        }
    }
    LaunchedEffect(controller, visible) {
        if (!visible && controller.state.value.mode != VoiceMode.Call) {
            controller.stopSession()
        }
    }
    return controller
}
