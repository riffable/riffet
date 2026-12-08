package riffet.shared

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update

/**
 * Most icons one server's cache keeps (docs/guide/performance.md: a cache has a ceiling and a release time).
 * Mirrors the entry-count budget `docs/design/plugin-clients.md` §4.3 puts in `budgets.ts`; point this at the
 * generated constant once that exists.
 */
const val ICON_PATHS_CACHE_ENTRIES = 128

/**
 * Icon paths of one server, by Agent id and view id. A known-missing icon (404) is kept as a miss so a list
 * does not ask again for every row; [invalidate] drops everything, and the plugin directory calls it when the
 * server says integrations changed. Least recently used entries go first once [maxEntries] is reached.
 */
class IconPathCache(private val api: RiffetApi, private val maxEntries: Int = ICON_PATHS_CACHE_ENTRIES) {
    private sealed interface Slot {
        data class Hit(val icon: IconPaths) : Slot
        data object Miss : Slot
    }

    private val slots = MutableStateFlow<Map<String, Slot>>(emptyMap())

    /** Bumped by [invalidate]; a fetch started before a bump must not write its (now stale) answer back after it. */
    private var generation = 0

    /** The cached icon, or null when it is not cached or has none. */
    fun cachedAgentIcon(id: String): IconPaths? = (slots.value["agent:$id"] as? Slot.Hit)?.icon

    fun cachedViewIcon(id: String): IconPaths? = (slots.value["view:$id"] as? Slot.Hit)?.icon

    /** Reads (or recalls) an Agent's icon; null means draw the generic icon. A transport failure is not cached. */
    @Throws(Exception::class)
    suspend fun agentIcon(id: String): IconPaths? = load("agent:$id") { api.agentIconPaths(id) }

    @Throws(Exception::class)
    suspend fun viewIcon(id: String): IconPaths? = load("view:$id") { api.viewIconPaths(id) }

    fun invalidate() {
        generation++
        slots.value = emptyMap()
    }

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
}
