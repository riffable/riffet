package riffet.ui.timeline

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import riffet.shared.RiffetHttpException
import kotlin.time.TimeMark
import kotlin.time.TimeSource

/**
 * Bounded per-project cache of file-mention previewability results returned by
 * `POST /api/projects/:id/file/resolve`. Unverified or missing paths stay non-clickable so inline
 * code and file links never show a clickable affordance that only opens "file does not exist".
 */
internal class PreviewableFileCache(
    private val maxEntries: Int = 1000,
    private val positiveTtlMs: Long = 30_000L,
    private val negativeTtlMs: Long = 5_000L,
    private val clock: TimeSource = TimeSource.Monotonic,
) {
    private data class Entry(val resolved: String?, val storedAt: TimeMark)

    private val entries = LinkedHashMap<String, Entry>()
    private val unsupportedProjects = HashSet<String>()

    private fun key(projectId: String, candidate: String): String = "$projectId\u0000$candidate"

    private fun isFresh(entry: Entry): Boolean {
        val elapsedMs = entry.storedAt.elapsedNow().inWholeMilliseconds
        return elapsedMs < if (entry.resolved != null) positiveTtlMs else negativeTtlMs
    }

    fun isUnsupported(projectId: String): Boolean = projectId in unsupportedProjects

    fun markUnsupported(projectId: String) {
        unsupportedProjects.add(projectId)
    }

    /** Returns the cached positive resolution if present (even if stale, to avoid blinking during refresh). */
    fun peekPositive(projectId: String, candidate: String): String? {
        if (projectId in unsupportedProjects) return candidate
        val k = key(projectId, candidate)
        val entry = entries.remove(k) ?: return null
        entries[k] = entry
        return entry.resolved
    }

    fun needsFetch(projectId: String, candidate: String): Boolean {
        if (projectId in unsupportedProjects) return false
        val entry = entries[key(projectId, candidate)] ?: return true
        return !isFresh(entry)
    }

    fun put(projectId: String, candidate: String, resolved: String?) {
        val k = key(projectId, candidate)
        entries.remove(k)
        entries[k] = Entry(resolved, clock.markNow())
        while (entries.size > maxEntries) {
            val oldest = entries.keys.firstOrNull() ?: break
            entries.remove(oldest)
        }
    }

    fun clear() {
        entries.clear()
        unsupportedProjects.clear()
    }
}

internal val sharedPreviewableFileCache = PreviewableFileCache()

private const val RESOLVE_BATCH_SIZE = 64

/**
 * Resolves [candidates] for [files] using [cache], returning a map of `candidate -> resolvedPath`
 * containing only paths confirmed previewable. Returns immediately from cache on hit and batches
 * uncached paths into a single server call.
 */
internal suspend fun resolvePreviewableBatch(
    projectId: String,
    candidates: List<String>,
    resolver: suspend (List<String>) -> Map<String, String?>,
    cache: PreviewableFileCache = sharedPreviewableFileCache,
): Map<String, String> {
    if (candidates.isEmpty()) return emptyMap()
    if (cache.isUnsupported(projectId)) return candidates.associateWith { it }

    val missing = candidates.filter { cache.needsFetch(projectId, it) }.distinct()
    if (missing.isNotEmpty()) {
        for (chunk in missing.chunked(RESOLVE_BATCH_SIZE)) {
            try {
                val resolved = resolver(chunk)
                for (candidate in chunk) {
                    val target = resolved[candidate]?.takeIf { it.isNotEmpty() }
                    cache.put(projectId, candidate, target)
                }
            } catch (error: RiffetHttpException) {
                if ((error.status == 404 && error.code.isNullOrBlank()) || error.status == 405) {
                    cache.markUnsupported(projectId)
                    return candidates.associateWith { it }
                }
                if (error.status == 404 && error.code == "PROJECT_NOT_FOUND") {
                    for (candidate in chunk) cache.put(projectId, candidate, null)
                }
            } catch (_: Throwable) {
                // Transient network error: do not poison cache; keep unverified paths non-clickable.
            }
        }
    }
    return buildMap {
        for (candidate in candidates) {
            cache.peekPositive(projectId, candidate)?.let { put(candidate, it) }
        }
    }
}

@Composable
internal fun rememberPreviewableFiles(
    files: FileAccess?,
    candidates: List<String>,
): Map<String, String> {
    if (files == null || candidates.isEmpty()) return emptyMap()
    val resolver = files.resolvePreviewable
    if (resolver == null) return remember(candidates) { candidates.associateWith { it } }

    val initial = remember(files.projectId, candidates) {
        buildMap {
            for (candidate in candidates) {
                sharedPreviewableFileCache.peekPositive(files.projectId, candidate)?.let { put(candidate, it) }
            }
        }
    }
    var resolved by remember(files.projectId, candidates) { mutableStateOf(initial) }
    val needsFetch = remember(files.projectId, candidates) {
        candidates.any { sharedPreviewableFileCache.needsFetch(files.projectId, it) }
    }

    LaunchedEffect(files.projectId, candidates, resolver, needsFetch) {
        if (!needsFetch) return@LaunchedEffect
        resolved = resolvePreviewableBatch(files.projectId, candidates, resolver)
    }

    return resolved
}
