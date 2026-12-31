package riffet.ui.voice

import android.Manifest
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import riffet.contracts.VoiceMode
import riffet.ui.agents.rememberPluginServer
import riffet.ui.state.SessionStore
import riffet.ui.theme.LocalPageActive
import riffet.ui.theme.LocalPageVisibility

internal actual val fullDuplexVoiceSupported: Boolean = true

@Composable
internal actual fun rememberFullDuplexVoice(
    store: SessionStore,
    sessionId: String,
    alwaysAvailable: Boolean,
): VoiceSessionController? {
    // Project only narrow booleans (never collect raw `store.list` here), otherwise every background
    // session list tick recomposes the entire enclosing SessionScreen.
    if (!alwaysAvailable) {
        val hasStt by remember(store) {
            store.list.map { !it.settings?.voiceInput?.recognizer.isNullOrBlank() }.distinctUntilChanged()
        }.collectAsState(initial = !store.list.value.settings?.voiceInput?.recognizer.isNullOrBlank())
        val directory = rememberPluginServer()?.plugins
        val hasTts by remember(directory) {
            directory?.state?.map { it.plugins.any { p -> p.replyOutput != null } }?.distinctUntilChanged()
                ?: flowOf(false)
        }.collectAsState(initial = directory?.state?.value?.plugins?.any { it.replyOutput != null } == true)
        if (!hasStt && !hasTts) return null
    }

    val context = LocalContext.current.applicationContext
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val pendingMicResume = remember(store, sessionId) { mutableListOf<(Boolean) -> Unit>() }
    val permissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val callbacks = pendingMicResume.toList()
        pendingMicResume.clear()
        callbacks.forEach { it(granted) }
    }

    val holder = remember(store, sessionId) {
        lateinit var controllerRef: VoiceSessionController
        val engine = AndroidVoiceAudioEngine(
            context = context,
            requestMicPermission = {
                val token = controllerRef.beginPermissionRequest(sessionId)
                pendingMicResume.add { granted ->
                    controllerRef.onMicPermissionResult(token, sessionId, granted)
                }
                permissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
            },
        )
        controllerRef = store.voice(scope, engine)
        engine to controllerRef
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
