package riffet.ui.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.IO
import kotlinx.coroutines.withContext
import riffet.cache.ThemeLibraryCache
import riffet.cache.createLocalFiles
import riffet.ui.theme.ThemeEntry
import riffet.ui.theme.themeCatalog
import riffet.shared.PreferenceKeys
import riffet.shared.RiffetApi
import riffet.shared.createAppPreferences
import riffet.shared.themes

/** Server-local palette data, retained across window recreation. Selection still belongs to RiffetApp. */
internal class StartupThemes {
    private val custom by lazy {
        createAppPreferences().string(PreferenceKeys.THEME_ID)?.startsWith("custom-") == true
    }
    private var loaded by mutableStateOf(false)
    val waitingForPalette get() = custom && !loaded
    var entries by mutableStateOf<List<ThemeEntry>?>(null)
        private set
    var synced by mutableStateOf(false)
        private set

    fun start(api: RiffetApi, tempo: Tempo) {
        val cache by lazy { ThemeLibraryCache(createLocalFiles(), api.baseUrl) }
        tempo.submit(Tempo.Task.THEME_CACHE, requiredForDraw = custom) {
            try {
                entries = withContext(Dispatchers.IO) { cache.load()?.let(::themeCatalog) }
            } finally {
                // Missing or corrupt local data must never hold the starting window open.
                loaded = true
            }
        }
        tempo.submit(Tempo.Task.THEME_SYNC) {
            val remote = withContext(Dispatchers.Default) { api.themes() }
            if (remote.version != 1) return@submit
            entries = withContext(Dispatchers.Default) { themeCatalog(remote) }
            synced = true
            withContext(Dispatchers.IO) { cache.save(remote) }
        }
    }
}
