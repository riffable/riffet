package riffet.ui.app

import androidx.compose.runtime.*
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.text.font.FontFamily
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import riffet.cache.IconPackCache
import riffet.cache.createLocalFiles
import riffet.contracts.AppearanceAsset
import riffet.contracts.AppearanceFont
import riffet.shared.RiffetApi
import riffet.shared.appearance
import riffet.shared.createAppPreferences
import riffet.ui.theme.AppearanceResourcesState
import riffet.ui.theme.AppearanceSelection
import riffet.ui.theme.AppearanceSlot
import riffet.ui.theme.paletteTheme

/** Resolve the live authenticated identity before touching any catalog, choice or asset cache. */
@Composable
fun rememberAppearanceResources(api: RiffetApi?, tempo: Tempo? = null): AppearanceResourcesState? {
    var identity by remember(api) { mutableStateOf<Pair<RiffetApi?, String?>>(api to null) }
    if (api != null && identity.second == null) {
        val focused = LocalWindowInfo.current.isWindowFocused
        var attempted by remember(api) { mutableStateOf(false) }
        LaunchedEffect(api, focused) {
            if (attempted && !focused) return@LaunchedEffect
            attempted = true
            val scope = try { platformAppearanceScope(api) }
            catch (failure: CancellationException) { throw failure }
            catch (_: Exception) { null }
            identity = api to scope
        }
    }
    if (identity.first !== api) return null
    val scope = identity.second ?: return null
    return api?.let { rememberAppearanceResources(it, scope, tempo) }
}

/** [scopeKey] includes the server and pairing/account identity; never share private catalog bytes across accounts. */
@Composable
fun rememberAppearanceResources(api: RiffetApi, scopeKey: String, tempo: Tempo? = null): AppearanceResourcesState {
    val preferences = remember { createAppPreferences() }
    val state = remember(api, scopeKey) { AppearanceResourcesState(preferences, "appearance.selection|$scopeKey") }
    val cache = remember(scopeKey) { IconPackCache(createLocalFiles(), "appearance-resources|$scopeKey") }
    LaunchedEffect(state, tempo, state.refreshVersion) {
        if (state.selection == AppearanceSelection() && state.refreshVersion == 0) {
            tempo?.awaitContent()
            tempo?.work?.checkpoint()
        }
        val owner = state.beginLoad(AppearanceSlot.PRESET)
        try {
            val cached = withContext(Dispatchers.Default) { cache.catalog() }
            if (state.ownsLoad(AppearanceSlot.PRESET, owner) && state.catalog == null) state.catalog = cached
            val next = api.appearance()
            require(next.version == 1) { "Unsupported appearance catalog" }
            withContext(Dispatchers.Default) { cache.saveCatalog(next) }
            if (state.ownsLoad(AppearanceSlot.PRESET, owner)) state.catalog = next
            state.finishLoad(AppearanceSlot.PRESET, owner, failed = false)
        } catch (failure: CancellationException) { throw failure }
        catch (_: Exception) { state.finishLoad(AppearanceSlot.PRESET, owner, failed = true) }
        finally { state.finishLoad(AppearanceSlot.PRESET, owner) }
    }
    val resolved = state.effective
    // Payload keys exclude catalog revisions and unrelated selection/title changes.
    AppearanceResourceEffect(state, AppearanceSlot.PALETTE, resolved.palette?.asset, update = { state.palette = it }) {
        val contribution = requireNotNull(resolved.palette)
        val bytes = appearanceResourceBytes(api, scopeKey, contribution.asset, 512 * 1024L)
        paletteTheme(contribution, bytes)
    }
    AppearanceResourceEffect(state, AppearanceSlot.UI_FONT, resolved.uiFont?.let { it.role to it.files }, update = { state.uiFont = it }) {
        loadAppearanceFont(api, scopeKey, requireNotNull(resolved.uiFont))
    }
    AppearanceResourceEffect(state, AppearanceSlot.MONO_FONT, resolved.monoFont?.let { it.role to it.files }, update = { state.monoFont = it }) {
        loadAppearanceFont(api, scopeKey, requireNotNull(resolved.monoFont))
    }
    AppearanceResourceEffect(state, AppearanceSlot.BACKGROUND, resolved.background?.asset, update = { state.background = it }) {
        loadAppearanceBackground(appearanceResourceBytes(api, scopeKey, requireNotNull(resolved.background).asset, 16 * 1024 * 1024L))
    }
    return state
}

/** Each slot owns its result and pending flag; cancellation cannot publish into a newer request. */
@Composable
private fun <T> AppearanceResourceEffect(
    state: AppearanceResourcesState,
    slot: AppearanceSlot,
    resourceKey: Any?,
    update: (T?) -> Unit,
    load: suspend () -> T,
) {
    var previousKey by remember(state, slot) { mutableStateOf<Any?>(null) }
    LaunchedEffect(state, resourceKey, state.refreshVersion) {
        if (resourceKey == null && previousKey == null) return@LaunchedEffect
        val owner = state.beginLoad(slot)
        // Refresh keeps the already decoded resource visible. A different payload must not inherit it.
        if (resourceKey != previousKey) {
            update(null)
            previousKey = resourceKey
        }
        try {
            val value = if (resourceKey == null) null else load()
            if (state.ownsLoad(slot, owner)) update(value)
            state.finishLoad(slot, owner, failed = false)
        } catch (failure: CancellationException) { throw failure }
        catch (_: Exception) {
            if (state.ownsLoad(slot, owner)) update(null)
            state.finishLoad(slot, owner, failed = true)
        } finally { state.finishLoad(slot, owner) }
    }
}

internal expect suspend fun platformAppearanceScope(api: RiffetApi): String?
internal expect suspend fun appearanceResourceBytes(api: RiffetApi, scopeKey: String, asset: AppearanceAsset, maxBytes: Long): ByteArray
internal expect suspend fun loadAppearanceFont(api: RiffetApi, scopeKey: String, font: AppearanceFont): FontFamily
internal expect suspend fun loadAppearanceBackground(bytes: ByteArray): ImageBitmap
