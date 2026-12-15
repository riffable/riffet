package riffet.ui.app

import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import kotlinx.coroutines.flow.first
import riffet.shared.appUpdates
import riffet.ui.focus.LocalFocusCoordinator
import riffet.ui.settings.UpdateDialog
import riffet.ui.theme.collectAsStateWhileStarted
import riffet.ui.theme.rememberVisualHostResumed

/** Wait for the home screen. Never take focus from a launch request, a session or another window. */
@Composable
internal fun UpdateReminderHost(navigation: RiffetNavigation, load: TempoLoad) {
    val updates = appUpdates ?: return
    val state by updates.state.collectAsStateWhileStarted()
    val release = state.available ?: return
    var open by remember(release.versionCode) { mutableStateOf(false) }
    val window = LocalWindowInfo.current
    val focus = LocalFocusCoordinator.current
    val ime = WindowInsets.ime
    val density = LocalDensity.current
    val resumed = rememberVisualHostResumed()
    val home = navigation.tab == HomeTab.TASKS || navigation.tab == HomeTab.NEW_SESSION
    if (!home || navigation.requested != null || navigation.session != null || navigation.connectionOperation.value != null) {
        LaunchedEffect(Unit) { open = false }
        return
    }
    if (navigation.pages.current != RiffetPage.Workbench) return
    LaunchedEffect(state.prompt, resumed, open, navigation) {
        if (open || !resumed || state.prompt != release) return@LaunchedEffect
        snapshotFlow {
            // A back action that only switches home tabs is not a covering page.
            val back = navigation.backDispatcher.current
            window.isWindowFocused && (back == null || back is TabBackTarget) &&
                !navigation.drawerOpen && !navigation.detailsOpen && !load.busy && !focus.pressing &&
                !focus.editing && !focus.selecting && ime.getBottom(density) == 0
        }.first { it }
        if (updates.state.value.prompt == release) open = true
    }
    if (open) UpdateDialog(
        updates, state, release,
        onNotes = { navigation.pages.push(RiffetPage.ReleaseNotes) },
        onClose = { open = false },
    )
}
