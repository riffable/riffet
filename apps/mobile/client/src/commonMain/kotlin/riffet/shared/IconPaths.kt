package riffet.shared

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import riffet.contracts.PLUGIN_VIEW_ICON_BUDGET_ENTRIES

/**
 * Most icons one server's cache keeps (docs/guide/performance.md: a cache has a ceiling and a release time).
 * Mirrors the entry-count budget `docs/design/plugin-clients.md` §4.3 puts in `budgets.ts`; point this at the
 * generated constant once that exists.
 */
const val ICON_PATHS_CACHE_ENTRIES = 128

/**
 * Icon paths and package SVG bytes of one server, by Agent id, view id, or plugin id/version. A known-missing icon
 * (404) is kept as a miss so a list does not ask again for every row; [invalidate] drops everything, and the plugin
 * directory calls it when the server says integrations changed. Least recently used entries go first once the cap
 * is reached.
 */
class IconPathCache(
    private val api: RiffetApi,
    private val maxEntries: Int = ICON_PATHS_CACHE_ENTRIES,
    private val maxSvgEntries: Int = PLUGIN_VIEW_ICON_BUDGET_ENTRIES,
) {
    private sealed interface Slot {
        data class Hit(val icon: IconPaths) : Slot
        data object Miss : Slot
    }

    private sealed interface SvgSlot {
        data class Hit(val bytes: ByteArray) : SvgSlot
        data object Miss : SvgSlot
    }

    private val slots = MutableStateFlow<Map<String, Slot>>(emptyMap())
    private val svgSlots = MutableStateFlow<Map<String, SvgSlot>>(emptyMap())

    /** Bumped by [invalidate]; a fetch started before a bump must not write its (now stale) answer back after it. */
    private var generation = 0

    /** The cached icon, or null when it is not cached or has none. */
    fun cachedAgentIcon(id: String): IconPaths? = (slots.value["agent:$id"] as? Slot.Hit)?.icon

    fun cachedViewIcon(id: String): IconPaths? = (slots.value["view:$id"] as? Slot.Hit)?.icon

    fun cachedPluginIcon(id: String, version: String? = null): ByteArray? =
        (svgSlots.value[pluginKey(id, version)] as? SvgSlot.Hit)?.bytes

    /** Reads (or recalls) an Agent's icon; null means draw the generic icon. A transport failure is not cached. */
    @Throws(Exception::class)
    suspend fun agentIcon(id: String): IconPaths? = load("agent:$id") { api.agentIconPaths(id) }

    @Throws(Exception::class)
    suspend fun viewIcon(id: String): IconPaths? = load("view:$id") { api.viewIconPaths(id) }

    /** Reads (or recalls) a plugin's package icon SVG; null means fall back to Agent/view/letter mark. */
    @Throws(Exception::class)
    suspend fun pluginIcon(id: String, version: String? = null): ByteArray? {
        val key = pluginKey(id, version)
        when (val held = svgSlots.value[key]) {
            is SvgSlot.Hit -> { touchSvg(key, held); return held.bytes }
            SvgSlot.Miss -> { touchSvg(key, held); return null }
            null -> Unit
        }
        val startedAt = generation
        val bytes = api.pluginIconSvg(id, version)
        if (generation == startedAt) touchSvg(key, if (bytes != null && bytes.isNotEmpty()) SvgSlot.Hit(bytes) else SvgSlot.Miss)
        return bytes?.takeIf { it.isNotEmpty() }
    }

    fun invalidate() {
        generation++
        slots.value = emptyMap()
        svgSlots.value = emptyMap()
    }

    private fun pluginKey(id: String, version: String?): String = "$id|${version.orEmpty()}"

    private suspend fun load(key: String, fetch: suspend () -> IconPaths?): IconPaths? {
        when (val held = slots.value[key]) {
            is Slot.Hit -> { touch(key, held); return held.icon }
            Slot.Miss -> { touch(key, held); return null }
            null -> Unit
        }
        val startedAt = generation
        val icon = fetch()
        if (generation == startedAt) touch(key, if (icon != null) Slot.Hit(icon) else Slot.Miss)
        return icon
    }

    private fun touch(key: String, slot: Slot) {
        slots.update { current ->
            val next = LinkedHashMap(current)
            next.remove(key)
            next[key] = slot
            while (next.size > maxEntries) next.remove(next.keys.first())
            next
        }
    }

    private fun touchSvg(key: String, slot: SvgSlot) {
        svgSlots.update { current ->
            val next = LinkedHashMap(current)
            next.remove(key)
            next[key] = slot
            while (next.size > maxSvgEntries) next.remove(next.keys.first())
            next
        }
    }
}
