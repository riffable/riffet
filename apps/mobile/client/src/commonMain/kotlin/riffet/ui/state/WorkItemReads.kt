package riffet.ui.state

import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import riffet.contracts.WorkItemSummary
import riffet.shared.RiffetApi

/** The task summaries and their revision for one server's list lifetime. */
internal class WorkItemReads(
    private val scope: CoroutineScope,
    private val api: RiffetApi,
    private val background: CoroutineContext,
    private val enabled: () -> Boolean,
    private val bootstrap: () -> Job?,
    private val onChange: () -> Unit,
    private val onFailure: (Throwable) -> Unit = {},
) {
    var items: List<WorkItemSummary>? = null
        private set
    private var revision: Long? = null
    private var issued = 0L
    private var requestedRevision: Long? = null
    private var job: Job? = null

    fun begin(): Long = ++issued

    fun accept(read: Long, next: List<WorkItemSummary>?, revision: Long?) {
        if (read != issued || next == null || !enabled()) return
        items = next
        this.revision = revision
    }

    fun changed(revision: Long?) {
        if (revision == null || revision == this.revision || !enabled()) return
        if (job?.isActive == true && requestedRevision == revision) return
        job?.cancel()
        requestedRevision = revision
        val refresh = scope.launch(start = CoroutineStart.LAZY) {
            bootstrap()?.join()
            if (!enabled() || revision == this@WorkItemReads.revision) return@launch
            val read = begin()
            try {
                val next = withContext(background) { api.workItemSummaries() }
                if (read != issued || !enabled()) return@launch
                accept(read, next, revision)
                onChange()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                if (read == issued && enabled()) onFailure(error)
            }
        }
        job = refresh
        refresh.start()
    }

    fun apply(updated: WorkItemSummary) {
        val pending = requestedRevision.takeIf { job?.isActive == true }
        cancelRead()
        val current = items.orEmpty()
        val index = current.indexOfFirst { it.id == updated.id }
        items = if (index < 0) current + updated else current.toMutableList().also { it[index] = updated }
        changed(pending)
    }

    fun cancelRead() {
        job?.cancel()
        job = null
        begin()
        revision = null
    }
}
