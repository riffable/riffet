package riffet.shared

import io.ktor.http.decodeURLPart
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update

/**
 * Tracks which linked server owns each work object (`projectId`, `sessionId`, `terminalId`,
 * `attemptGroupId`, `attachmentId`), mirroring `apps/web/src/lib/server-routing.ts`.
 *
 * Objects belonging to the entry server are absent from the map. Entries survive removal from a
 * list so follow-up calls (deletion confirmation, terminal close) still reach their server, and
 * are dropped per server when its link closes ([forgetServer]).
 */
class ObjectServerLocator {
    private val located = MutableStateFlow<Map<String, String>>(emptyMap())

    fun locate(ids: Iterable<String>, serverId: String?) = locate(ids, serverId, projectId = null)

    /** A late task response must not restore routes removed when a project was unlinked. */
    internal fun locate(ids: Iterable<String>, serverId: String?, projectId: String?) {
        val idList = if (ids is Collection<String>) ids else ids.toList()
        if (idList.isEmpty()) return
        val normalized = serverId?.takeIf { it.isNotEmpty() }
        located.update { current ->
            if (projectId != null && current[projectId] != serverId) return@update current
            // Fast path: avoid copying the map and hashing thousands of unchanged routes on every poll tick.
            var next: MutableMap<String, String>? = null
            for (id in idList) {
                val unchanged = if (normalized != null) current[id] == normalized else id !in current
                if (unchanged) continue
                val map = next ?: current.toMutableMap().also { next = it }
                if (normalized != null) map[id] = normalized else map.remove(id)
            }
            next ?: current
        }
    }

    fun locateOne(id: String?, serverId: String?) {
        if (id.isNullOrEmpty()) return
        val normalized = serverId?.takeIf { it.isNotEmpty() }
        located.update { current ->
            if (normalized != null) {
                if (current[id] == normalized) current else current + (id to normalized)
            } else {
                if (id !in current) current else current - id
            }
        }
    }

    fun forgetServer(serverId: String) {
        if (serverId.isEmpty()) return
        located.update { current ->
            if (current.values.none { it == serverId }) current
            else current.filterValues { it != serverId }
        }
    }

    fun serverOf(id: String?): String? = id?.takeIf { it.isNotEmpty() }?.let { located.value[it] }

    fun snapshot(): Map<String, String> = located.value

    fun clear() {
        located.value = emptyMap()
    }
}

private val OBJECT_PATH = Regex("^/api/(?:v3/)?(?:sessions|projects|terminals|attempts|attachments|tasks)/([^/?#]+)")
private val OBJECT_QUERY = listOf("sessionId", "projectId")

private const val LINK_PREFIX = "/api/servers/"

internal fun isLinkedServerPath(path: String): Boolean = path.startsWith(LINK_PREFIX)

/**
 * Rewrites `/api/<rest>` to `/api/servers/<serverId>/<rest>` when addressed to a linked peer
 * explicitly ([targetServerId]) or through a located object id in [path] or [query].
 */
internal fun resolveServerPath(
    path: String,
    query: List<Pair<String, String>> = emptyList(),
    targetServerId: String? = null,
    locator: ObjectServerLocator? = null,
): String {
    if (!path.startsWith("/api/") || isLinkedServerPath(path)) return path
    val target = targetServerId?.takeIf { it.isNotEmpty() }
        ?: locator?.let { objectServerOf(path, query, it) }
        ?: return path
    return "$LINK_PREFIX${target.enc()}/${path.removePrefix("/api/")}"
}

private fun objectServerOf(
    path: String,
    query: List<Pair<String, String>>,
    locator: ObjectServerLocator,
): String? {
    OBJECT_PATH.find(path)?.groupValues?.getOrNull(1)?.let { encoded ->
        val id = runCatching { encoded.decodeURLPart() }.getOrDefault(encoded)
        locator.serverOf(id)?.let { return it }
    }
    for ((key, value) in query) {
        if (key in OBJECT_QUERY) {
            locator.serverOf(value)?.let { return it }
        }
    }
    val qIndex = path.indexOf('?')
    if (qIndex < 0) return null
    val rawQuery = path.substring(qIndex + 1).substringBefore('#')
    for (pair in rawQuery.split('&')) {
        val eq = pair.indexOf('=')
        if (eq <= 0) continue
        val key = pair.substring(0, eq)
        if (key !in OBJECT_QUERY) continue
        val rawValue = pair.substring(eq + 1)
        val value = runCatching { rawValue.decodeURLPart() }.getOrDefault(rawValue)
        locator.serverOf(value)?.let { return it }
    }
    return null
}
