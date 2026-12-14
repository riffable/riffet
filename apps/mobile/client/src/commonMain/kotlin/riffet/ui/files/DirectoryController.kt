package riffet.ui.files

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.job
import kotlinx.coroutines.withContext
import riffet.contracts.FileEntry
import riffet.contracts.FileEntryKind
import riffet.contracts.SearchHit
import riffet.shared.RiffetException
import riffet.shared.files
import riffet.shared.find
import riffet.shared.search

data class DirectoryState(
    val listing: FileCache.Listing? = null,
    val loading: Boolean = false,
    val nextOffset: Int? = null,
    val loadMoreFailed: Boolean = false,
    val error: String? = null,
)

data class FileSearchState(
    val busy: Boolean = false,
    val found: List<FileEntry>? = null,
    val hits: List<SearchHit>? = null,
    val error: String? = null,
)

/** One directory visit. The caller owns request jobs and cancels them when the visit ends. */
class DirectoryController(private val project: FileCache.Project, private val path: String) {
    // A cached listing is a placeholder. Only the refreshed first page establishes an offset.
    private val directory = MutableStateFlow(project.listing(path)?.let { DirectoryState(it) } ?: DirectoryState(loading = true))
    val state = directory.asStateFlow()
    private val results = MutableStateFlow(FileSearchState())
    val searchState = results.asStateFlow()
    private var loaded = false
    private var loadJob: Job? = null
    private var searchJob: Job? = null

    suspend fun show() {
        project.checkOwner()
        project.visit(path)
        if (!loaded && loadJob == null) load(refresh = false)
    }

    suspend fun refresh() = load(refresh = true)

    suspend fun loadMore() {
        if (!loaded || loadJob != null || directory.value.loadMoreFailed) return
        val offset = directory.value.nextOffset ?: return
        load(refresh = false, offset = offset)
    }

    private suspend fun load(refresh: Boolean, offset: Int = 0): Unit = coroutineScope {
        project.checkOwner()
        val request = coroutineContext.job
        val previous = loadJob
        loadJob = request
        if (previous !== request) previous?.cancel()
        val before = directory.value.listing
        val append = offset > 0
        if (!append) directory.value = DirectoryState(before, loading = refresh || before == null)
        try {
            val result = withContext(Dispatchers.Default) {
                val page = project.api.files(project.id, path, PAGE, offset)
                val combined = if (append) checkNotNull(before).entries + page else page
                val sorted = combined.distinctBy { it.path }.sortedBy { it.kind != FileEntryKind.DIRECTORY }
                val weight = sorted.sumOf { 2L * (it.path.length + it.name.length + it.modifiedAt.orEmpty().length) + Long.SIZE_BYTES }
                // Offsets count the server's rows, including duplicates at a shifting page boundary.
                DirectoryState(FileCache.Listing(sorted, weight), nextOffset = if (page.size == PAGE) offset + page.size else null)
            }
            request.ensureActive()
            project.checkOwner()
            if (loadJob !== request) return@coroutineScope
            project.cache(path, checkNotNull(result.listing))
            directory.value = result
            loaded = true
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            request.ensureActive()
            if (loadJob === request) directory.value = DirectoryState(before, loadMoreFailed = append, error = (failure as? RiffetException)?.message.orEmpty())
        } finally {
            if (loadJob === request) {
                loadJob = null
                val last = directory.value
                if (last.loading) directory.value = last.copy(loading = false)
            }
        }
    }

    suspend fun search(query: String, content: Boolean): Unit = coroutineScope {
        val request = coroutineContext.job
        val previous = searchJob
        searchJob = request
        if (previous !== request) previous?.cancel()
        val value = query.trim()
        results.value = FileSearchState()
        try {
            if (value.isEmpty()) return@coroutineScope
            delay(300)
            project.checkOwner()
            results.value = FileSearchState(busy = true)
            val result = withContext(Dispatchers.Default) {
                if (content) FileSearchState(hits = project.api.search(project.id, value))
                else FileSearchState(found = project.api.find(project.id, value).sortedBy { it.kind != FileEntryKind.DIRECTORY })
            }
            request.ensureActive()
            project.checkOwner()
            if (searchJob === request) results.value = result
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            request.ensureActive()
            if (searchJob === request) results.value = FileSearchState(error = (failure as? RiffetException)?.message.orEmpty())
        } finally {
            if (searchJob === request) {
                searchJob = null
                if (results.value.busy) results.value = FileSearchState()
            }
        }
    }

    private companion object {
        const val PAGE = 100
    }
}
