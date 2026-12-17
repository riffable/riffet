package riffet.ui.app

import kotlinx.coroutines.CoroutineScope
import riffet.cache.TimelineCache
import riffet.shared.RiffetApi
import riffet.shared.serverOrigin
import riffet.ui.composer.newClientId
import riffet.ui.files.FileCache
import riffet.ui.plugins.PluginHub
import riffet.ui.state.InboxStore
import riffet.ui.state.SessionMarks
import riffet.ui.state.SessionStore
import riffet.ui.timeline.createAndroidTimelinePresenter

/** The host publishes a complete installation. A recreated Activity attaches to the same jobs. */
class InstalledWorkbench(
    val api: RiffetApi,
    val store: SessionStore,
    val scope: CoroutineScope,
    val cache: TimelineCache,
    val tempo: Tempo,
    onRead: (String) -> Unit,
) {
    val origin = serverOrigin(api.baseUrl)
    val marks = SessionMarks(api, scope)
    val plugins = PluginHub(api, scope)
    val inbox = InboxStore(api, scope)
    val fileCache = FileCache()
    internal val themes = StartupThemes()
    val waitingForPalette get() = themes.waitingForPalette
    private val initialPalette by lazy { themes.start(api, tempo) }
    suspend fun attachWindow() {
        // The native restore mark and Compose may observe the same installation.
        // Cancelling either waiter leaves the installation's task running.
        initialPalette?.join()
    }

    internal val imageScope = newClientId()
    internal val presenter by lazy { createAndroidTimelinePresenter(store, scope) }

    // A retiring window can only unregister itself, even when both display the same session.
    private val readers = mutableMapOf<Any, String>()
    internal val onReading: (String) -> (() -> Unit) = { id ->
        val key = Any()
        readers[key] = id
        inbox.markSessionNoticesRead(id)
        onRead(id)
        val remove: () -> Unit = { readers.remove(key) }
        remove
    }

    fun reading(id: String): Boolean = readers.containsValue(id)
}
