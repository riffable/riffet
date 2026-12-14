package riffet.ui.icons

import androidx.compose.runtime.*
import androidx.compose.ui.graphics.vector.ImageVector
import io.ktor.util.sha256
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.IO
import kotlinx.coroutines.withContext
import riffet.cache.IconPackCache
import riffet.cache.createLocalFiles
import riffet.contracts.AppearancePalette
import riffet.contracts.IconPackDocument
import riffet.shared.AppPreferences
import riffet.shared.RiffetApi
import riffet.shared.appearance
import riffet.shared.appearanceAsset
import riffet.ui.app.Tempo

data class IconPackChoice(val id: String, val title: Map<String, String>)

internal const val LUCIDE_PACK_ID = "lucide"
private val lucideChoice = IconPackChoice(LUCIDE_PACK_ID, mapOf("en" to "Lucide"))
private val removedBuiltinPacks = setOf("phosphor", "tabler", "material-symbols", "fluent", "octicons", "mdi", "remix")

class IconPackState internal constructor(private val preferences: AppPreferences, server: String?) {
    private val preferenceKey = "icon-pack:${server.orEmpty()}"
    internal val cache by lazy { server?.let { IconPackCache(createLocalFiles(), it) } }
    var selected by mutableStateOf(preferences.string(preferenceKey)?.takeUnless { it in removedBuiltinPacks } ?: LUCIDE_PACK_ID)
        private set
    var permissionStyle by mutableStateOf(PermissionIconStyle.fromId(preferences.string("riffet.permission-icons")))
        private set
    // Only a selected plugin can affect first draw. Lucide needs no catalog or cache directory.
    internal var catalog by mutableStateOf(if (selected == LUCIDE_PACK_ID) null else cache?.catalog())
    internal var revision by mutableIntStateOf(0)
    private class Loaded(val id: String, val hash: String, val vectors: Map<String, ImageVector>)
    private var loaded by mutableStateOf<Loaded?>(null)
    internal val entry get() = if (selected == LUCIDE_PACK_ID) null else catalog?.iconPacks?.firstOrNull { it.id == selected }
    var loading by mutableStateOf(false)
        internal set
    var unavailable by mutableStateOf(false)
        internal set

    init {
        PermissionIcons.currentStyle = permissionStyle
        entry?.let { pack ->
            cache?.pack(pack.asset.sha256)?.let { install(pack, it.vectors(pack.id)) }
        }
    }
    internal fun install(pack: AppearancePalette, vectors: Map<String, ImageVector>) {
        loaded = Loaded(pack.id, pack.asset.sha256, vectors)
    }
    val choices: List<IconPackChoice> get() = listOf(lucideChoice) + catalog?.iconPacks.orEmpty().map { IconPackChoice(it.id, it.title) }
    val vectors: Map<String, ImageVector> get() =
        loaded?.takeIf { it.id == selected && it.hash == entry?.asset?.sha256 }?.vectors.orEmpty()
    fun select(id: String) {
        if (choices.none { it.id == id }) return
        preferences.setString(preferenceKey, id)
        selected = id
    }
    fun selectPermissionStyle(style: PermissionIconStyle) {
        preferences.setString("riffet.permission-icons", style.id)
        permissionStyle = style
        PermissionIcons.currentStyle = style
    }
    fun refresh() { revision++ }
}

@Composable
fun rememberIconPacks(api: RiffetApi?, preferences: AppPreferences, tempo: Tempo?): IconPackState {
    // Plugin ids are only meaningful on their own server. A choice survives temporary disablement.
    val state = remember(preferences, api) { IconPackState(preferences, api?.baseUrl) }
    LaunchedEffect(state, tempo, state.revision) {
        if (api == null) return@LaunchedEffect
        try {
            // Opening the picker explicitly refreshes even while automatic work is paused.
            if (state.selected == LUCIDE_PACK_ID) {
                if (state.revision == 0) {
                    tempo?.awaitContent()
                    tempo?.work?.checkpoint()
                }
                if (state.catalog == null) state.catalog = withContext(Dispatchers.IO) { state.cache?.catalog() }
            }
            val catalog = withContext(Dispatchers.Default) { api.appearance() }
            if (catalog.version != 1) return@LaunchedEffect
            state.catalog = catalog
            withContext(Dispatchers.IO) { runCatching { state.cache?.saveCatalog(catalog) } }
        } catch (cancel: CancellationException) { throw cancel }
        catch (_: Exception) { /* Offline/older server: retain the last good catalog. */ }
    }
    val entry = state.entry
    LaunchedEffect(state, state.selected, entry, state.revision) {
        state.unavailable = false
        state.loading = false
        if (state.selected == LUCIDE_PACK_ID) return@LaunchedEffect
        if (entry == null) { state.unavailable = true; return@LaunchedEffect }
        if (state.vectors.isNotEmpty()) return@LaunchedEffect
        state.loading = true
        try {
            val cached = withContext(Dispatchers.IO) { state.cache?.pack(entry.asset.sha256) }
            val document = cached ?: run {
                require(entry.asset.size in 1..IconPackDocument.MAX_BYTES.toLong())
                require(entry.asset.url == "/api/appearance/assets/${entry.plugin}/${entry.asset.sha256}")
                val bytes = requireNotNull(api).appearanceAsset(entry.asset.url, entry.asset.size)
                require(bytes.size.toLong() == entry.asset.size)
                withContext(Dispatchers.Default) {
                    require(sha256(bytes).toHexString() == entry.asset.sha256) { "Icon pack asset hash mismatch" }
                    IconPackDocument.parse(bytes.decodeToString())
                }
            }
            val vectors = withContext(Dispatchers.Default) { document.vectors(entry.id) }
            require(vectors.isNotEmpty())
            state.install(entry, vectors)
            if (cached == null) withContext(Dispatchers.IO) { runCatching { state.cache?.savePack(entry.asset.sha256, document) } }
        } catch (cancel: CancellationException) { throw cancel }
        catch (_: Exception) { state.unavailable = true }
        finally { state.loading = false }
    }
    return state
}
