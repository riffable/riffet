package riffet.ui.timeline

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.yield
import riffet.contracts.ANDROID_TEMPO_MARKDOWN_TAIL_CHARS
import riffet.contracts.ANDROID_TEMPO_MARKDOWN_TAIL_DOCS
import riffet.core.ReasoningChannel
import riffet.core.TimelineItem
import riffet.prose.ProseEngine
import riffet.ui.state.SessionStore
import riffet.ui.state.traced
import riffet.ui.theme.LocalWarmupAllowed
import riffet.ui.theme.visualWorkActive

/** The host supplies the installed store's scope, never a window or the process write scope. */
internal fun createAndroidTimelinePresenter(store: SessionStore, scope: CoroutineScope): TimelinePresenter =
    TimelinePresenter(store, scope, prepare = { prepareTail(it) { scope.isActive } }, whileSubscribed = true)

/** A child lane's collector owns its preparation. No process-wide history queue survives it. */
internal fun prepareTranscriptMarkdown(grouping: TimelineGrouping) = prepareTail(grouping) { true }

private class Document(val row: MarkdownRow, val text: String, val streaming: Boolean) {
    fun prepare(active: () -> Boolean) {
        if (!active()) return
        val normalised = normaliseNewlines(text)
        if (ProseEngine.isAvailable) {
            ProseEngine.parseCached(normalised, proseFlagsFor(streaming))
        } else {
            MarkdownCache.prepare(normalised, row, streaming, active)
        }
    }
}

private fun TimelineItem.document(streaming: Boolean): Document? = when (this) {
    is TimelineItem.Assistant -> Document(MarkdownRow(this), text, streaming)
    is TimelineItem.Thought -> if (channel == ReasoningChannel.NARRATION) Document(MarkdownRow(this), text, streaming) else null
    else -> null
}

private fun TimelineRow.Single.document(): Document? = item.document(footer == TurnFooter.HELD)

private fun TimelineItem.processDocument(turnActive: Boolean) = document(this is TimelineItem.Assistant || turnActive)

/** Include the whole document that crosses the opening budget, even a very long live answer.
 * Short replies can fill the screen up to the document cap. Cache the newest one last. */
private fun prepareTail(grouping: TimelineGrouping, active: () -> Boolean) {
    val tail = ArrayList<Document>()
    var chars = 0
    fun add(document: Document?): Boolean {
        if (document == null) return false
        tail += document
        chars += document.text.length
        return tail.size >= ANDROID_TEMPO_MARKDOWN_TAIL_DOCS || chars >= ANDROID_TEMPO_MARKDOWN_TAIL_CHARS
    }
    rows@ for (row in grouping.rows.asReversed()) {
        when (row) {
            is TimelineRow.Single -> if (add(row.document())) break
            is TimelineRow.Process -> if (!row.canAutoFold) {
                for (item in row.items.asReversed()) if (add(item.processDocument(row.turnActive))) break@rows
            }
            is TimelineRow.Trigger -> Unit
        }
    }
    traced("riffet.markdown.prepare") { tail.asReversed().forEach { it.prepare(active) } }
}

/**
 * A mounted list owns only its visible entries and one viewport ahead in the reading direction.
 * The real flattened entries already include the reader's fold choices. Ignore pixel movement,
 * cancel obsolete work on direction/viewport changes and pause the whole walk on hidden pages.
 */
@Composable
internal fun WarmTranscriptViewport(state: LazyListState, layout: TimelineLayout, following: Boolean = true) {
    val latest by rememberUpdatedState(layout)
    val followingNow by rememberUpdatedState(following)
    val shown = visualWorkActive()
    val allowed = LocalWarmupAllowed.current
    LaunchedEffect(state, shown, allowed) {
        if (!shown) return@LaunchedEffect
        snapshotFlow {
            if (state.isScrollInProgress) return@snapshotFlow null
            val visible = state.layoutInfo.visibleItemsInfo
            val first = visible.firstOrNull()
            val last = visible.lastOrNull()
            if (first == null || last == null) null
            else Triple(first.index..last.index, state.lastScrolledForward, first.key to last.key)
        }.collectLatest { viewport ->
            if (viewport == null) return@collectLatest
            val (range, forward) = viewport
            val current = latest.entries
            val count = range.last - range.first + 1
            // Pinning to the tail scrolls forward, but only older messages remain to read.
            // A working footer can sit one index past the final entry.
            val ahead = if (range.last < current.lastIndex && (forward || range.first == 0)) {
                (range.last + 1)..minOf(current.lastIndex, range.last + count)
            } else {
                (range.first - 1) downTo maxOf(0, range.first - count)
            }
            val warmed = withContext(Dispatchers.Default) { // compose-pitfalls: allow prefetch runs outside row composition
                val pages = mutableListOf<Pair<TimelineEntry.Row, List<ProsePage>>>()
                val seen = HashSet<MarkdownRow>()
                var chars = 0
                for (index in range + ahead) {
                    val entry = current.getOrNull(index)
                    val document = when (entry) {
                        is TimelineEntry.Row -> (entry.row as? TimelineRow.Single)?.document()
                        is TimelineEntry.ProcessChild -> entry.item.processDocument(entry.turnActive)
                        else -> null
                    } ?: continue
                    // The presenter owns live prefixes. An old viewport must not replace a newer one.
                    if (document.streaming || !seen.add(document.row)) continue
                    if (index !in range) {
                        if (seen.size > ANDROID_TEMPO_MARKDOWN_TAIL_DOCS || chars >= ANDROID_TEMPO_MARKDOWN_TAIL_CHARS) break
                        chars += document.text.length
                    }
                    // Visible rows have priority. A newer viewport still cancels this wait.
                    if (index !in range && !allowed()) snapshotFlow(allowed).first { it }
                    document.prepare { isActive }
                    if (index !in range && entry is TimelineEntry.Row && entry.page == null) {
                        val assistant = (entry.row as? TimelineRow.Single)?.item as? TimelineItem.Assistant
                        if (assistant != null) {
                            val parts = assistantPages(assistant, streaming = false)
                            if (parts.isNotEmpty()) pages += entry to parts
                        }
                    }
                    yield()
                }
                pages
            }
            if (warmed.isEmpty() || state.isScrollInProgress) return@collectLatest
            val visible = state.layoutInfo.visibleItemsInfo
            val firstVisible = state.firstVisibleItemIndex
            val entriesNow = latest.entries
            for ((entry, pages) in warmed) {
                val row = entry.row as? TimelineRow.Single ?: continue
                if (visible.any { it.key == entry.key }) continue
                // Never insert new lazy page entries above the reader's current reading anchor while off-tail.
                if (!followingNow) {
                    val idx = entriesNow.indexOfFirst { it.key == entry.key }
                    if (idx in 0 until firstVisible) continue
                }
                latest.plan?.publishPages(row, pages)
            }
        }
    }
}
