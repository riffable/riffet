package riffet.ui.files

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.headersOf
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import riffet.contracts.CLIENT_WORK_BUDGET_FILE_CACHE_BYTES
import riffet.contracts.FileEntry
import riffet.contracts.FileEntryKind
import riffet.contracts.RiffetJson
import riffet.shared.RiffetApi
import riffet.shared.installRiffetClient
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class DirectoryControllerTest {
    private val json = headersOf(HttpHeaders.ContentType, "application/json")
    private fun entry(path: String) = FileEntry(path, path, FileEntryKind.FILE)
    private fun entries(vararg path: String) = RiffetJson.instance.encodeToString(path.map(::entry))

    @Test
    fun refreshSupersedesPaginationAndNeverMergesOldRowsIntoTheNewListing() = runTest {
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine { request ->
            val offset = request.url.parameters["offset"]!!.toInt()
            val page = when {
                offset > 0 -> {
                    started.complete(Unit)
                    release.await()
                    entries("late")
                }
                started.isCompleted -> entries("fresh")
                else -> RiffetJson.instance.encodeToString(List(request.url.parameters["limit"]!!.toInt()) { entry("f$it") })
            }
            respond(page, headers = json)
        }) { installRiffetClient() }
        try {
            val project = FileCache().project(RiffetApi(http, "http://localhost"), "p")
            val directory = DirectoryController(project, "")
            directory.show()
            val oldPage = launch { directory.loadMore() }
            started.await()
            directory.refresh()
            release.complete(Unit)
            oldPage.join()
            assertEquals(listOf(entry("fresh")), directory.state.value.listing?.entries)
            assertEquals(listOf(entry("fresh")), project.listing("")?.entries)
        } finally {
            release.complete(Unit)
            http.close()
        }
    }

    @Test
    fun aRetiredPeerCannotPopulateItsReplacementOrTheEntryCache() = runTest {
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine { request ->
            assertEquals("/api/servers/peer/projects/p/files", request.url.encodedPath)
            started.complete(Unit)
            release.await()
            respond(entries("late"), headers = json)
        }) { installRiffetClient() }
        try {
            val api = RiffetApi(http, "http://localhost")
            val cache = FileCache()
            val entry = cache.project(api, "p")
            api.locator.locateOne("p", "peer")
            val directory = DirectoryController(cache.project(api, "p"), "")
            val read = launch { directory.show() }
            started.await()
            cache.forget("peer")
            val replacement = cache.project(api, "p")
            release.complete(Unit)
            read.join()
            assertTrue(read.isCancelled)
            assertEquals(null, directory.state.value.listing)
            assertEquals(null, replacement.listing(""))
            assertEquals(null, entry.listing(""))
            assertEquals(0L, cache.sizeBytes)
            replacement.cache("", FileCache.Listing(emptyList(), CLIENT_WORK_BUDGET_FILE_CACHE_BYTES + 1))
            assertEquals(null, replacement.listing(""))
        } finally {
            release.complete(Unit)
            http.close()
        }
    }

    @Test
    fun aSearchForFileNamesCannotReplaceTheNewerContentSearch() = runTest {
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val http = HttpClient(MockEngine { request ->
            if (request.url.encodedPath.endsWith("/find")) {
                started.complete(Unit)
                release.await()
                respond(entries("late"), headers = json)
            } else {
                respond("""[{"path":"result","line":2,"text":"ok"}]""", headers = json)
            }
        }) { installRiffetClient() }
        try {
            val directory = DirectoryController(FileCache().project(RiffetApi(http, "http://localhost"), "p"), "")
            val old = launch { directory.search("name", content = false) }
            started.await()
            directory.search("ok", content = true)
            release.complete(Unit)
            old.join()
            assertEquals("result", directory.searchState.value.hits?.single()?.path)
            assertEquals(null, directory.searchState.value.found)
        } finally {
            release.complete(Unit)
            http.close()
        }
    }
}
