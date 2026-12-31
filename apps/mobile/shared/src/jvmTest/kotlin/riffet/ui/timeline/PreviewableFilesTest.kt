package riffet.ui.timeline

import kotlinx.coroutines.runBlocking
import riffet.shared.RiffetHttpException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TestTimeSource

class PreviewableFilesTest {
    @Test
    fun `resolves existing paths, omits missing ones, and serves subsequent calls from cache`() = runBlocking {
        val clock = TestTimeSource()
        val cache = PreviewableFileCache(clock = clock)
        var calls = 0

        val first = resolvePreviewableBatch(
            projectId = "proj-1",
            candidates = listOf("SettingsScreen.kt", "audit-02-chat.jpg"),
            resolver = { paths ->
                calls += 1
                assertEquals(listOf("SettingsScreen.kt", "audit-02-chat.jpg"), paths)
                mapOf("SettingsScreen.kt" to "apps/mobile/SettingsScreen.kt", "audit-02-chat.jpg" to null)
            },
            cache = cache,
        )
        assertEquals(mapOf("SettingsScreen.kt" to "apps/mobile/SettingsScreen.kt"), first)
        assertEquals(1, calls)

        // Within TTL, cached entries do not hit the server again.
        val second = resolvePreviewableBatch(
            projectId = "proj-1",
            candidates = listOf("SettingsScreen.kt", "audit-02-chat.jpg"),
            resolver = {
                calls += 1
                emptyMap()
            },
            cache = cache,
        )
        assertEquals(mapOf("SettingsScreen.kt" to "apps/mobile/SettingsScreen.kt"), second)
        assertEquals(1, calls)

        // After negative TTL expires, previously missing files are re-checked without re-querying fresh positive hits.
        clock += 6.seconds
        val third = resolvePreviewableBatch(
            projectId = "proj-1",
            candidates = listOf("SettingsScreen.kt", "audit-02-chat.jpg"),
            resolver = { paths ->
                calls += 1
                assertEquals(listOf("audit-02-chat.jpg"), paths)
                mapOf("audit-02-chat.jpg" to "tmp/audit-02-chat.jpg")
            },
            cache = cache,
        )
        assertEquals(
            mapOf("SettingsScreen.kt" to "apps/mobile/SettingsScreen.kt", "audit-02-chat.jpg" to "tmp/audit-02-chat.jpg"),
            third,
        )
        assertEquals(2, calls)
    }

    @Test
    fun `isolates results by projectId and falls back on older servers lacking the resolve route`() = runBlocking {
        val cache = PreviewableFileCache()
        val projA = resolvePreviewableBatch(
            projectId = "proj-a",
            candidates = listOf("README.md"),
            resolver = { mapOf("README.md" to "README.md") },
            cache = cache,
        )
        val projB = resolvePreviewableBatch(
            projectId = "proj-b",
            candidates = listOf("README.md"),
            resolver = { mapOf("README.md" to null) },
            cache = cache,
        )
        assertEquals(mapOf("README.md" to "README.md"), projA)
        assertEquals(emptyMap(), projB)

        val legacy = resolvePreviewableBatch(
            projectId = "proj-old",
            candidates = listOf("src/app.ts"),
            resolver = { throw RiffetHttpException(status = 404, code = null, serverMessage = "Not Found") },
            cache = cache,
        )
        assertEquals(mapOf("src/app.ts" to "src/app.ts"), legacy)
    }
}
