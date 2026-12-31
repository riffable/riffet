package riffet.ui.timeline

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.referentialEqualityPolicy
import androidx.compose.runtime.remember
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.withContext
import org.jetbrains.compose.resources.rememberResourceEnvironment
import riffet.core.TimelineItem
import riffet.core.runCommonPrologueSegmentCount
import riffet.ui.preview.LocalListSettled
import riffet.ui.state.traced
import riffet.ui.theme.WindowStartedEffect
import riffet.ui.theme.visualWorkActive

/** Published together. A frozen scroll snapshot must not pick up the next frame's tool groups. */
internal class PreparedTimeline<T>(val content: T, val plan: TimelinePlan)

internal class TimelinePlan(
    val runs: Map<String, PreparedRun> = emptyMap(),
    val documents: Map<String, AssistantLayout> = emptyMap(),
) {
    var pageRevision by mutableIntStateOf(0)
        private set

    /** Only the settled viewport may promote a cache miss, before it comes on screen. */
    fun publishPages(row: TimelineRow.Single, pages: List<ProsePage>) {
        val document = documents[row.key] ?: return
        if (document.row.item !== row.item || document.row.footer != row.footer || document.pages.isNotEmpty()) return
        document.pages = pages
        pageRevision++
    }
}

// The collector only carries the slot forward. After publication the UI thread owns its pages.
internal class AssistantLayout(val row: TimelineRow.Single, var pages: List<ProsePage>)

internal class PreparedRun(
    val items: List<TimelineItem>,
    val stale: Boolean,
    val presentations: Map<String, ToolPresentation>,
    val summary: ToolRunSummary,
    val grouped: List<ToolRunGroupEntry>,
    val prologue: Int,
)

/** One collector per page visit. Keep only the preceding window, never a second session cache. */
internal class TimelineLoadCoordinator(private val root: String?) {
    private var previous = TimelinePlan()
    private var previousTools = emptyMap<String, TimelineItem.Tool>()
    private var rows: List<TimelineRow>? = null

    suspend fun prepare(grouping: TimelineGrouping): TimelinePlan {
        if (grouping.rows === rows) return previous
        val context = currentCoroutineContext()
        val next = HashMap<String, PreparedRun>()
        val documents = HashMap<String, AssistantLayout>()
        for (row in grouping.rows) {
            if (row is TimelineRow.Single) {
                val assistant = row.item as? TimelineItem.Assistant ?: continue
                val streaming = row.footer == TurnFooter.HELD
                val prior = previous.documents[row.key]
                // Keep split and unsplit rows stable across streaming chunks, turn completion, and
                // docCache LRU evictions so lazy entry keys never disappear underneath the reader.
                documents[row.key] = when {
                    prior != null && prior.row.item === assistant && prior.row.footer == row.footer -> prior
                    streaming -> AssistantLayout(row, emptyList())
                    prior != null && prior.pages.isEmpty() -> AssistantLayout(row, emptyList())
                    prior != null && prior.pages.isNotEmpty() && (prior.row.item as? TimelineItem.Assistant)?.text == assistant.text ->
                        AssistantLayout(row, prior.pages)
                    else -> AssistantLayout(row, assistantPages(assistant, streaming = false))
                }
                continue
            }
            if (row !is TimelineRow.Process || row.items.size < 2 || row.toolCount == 0) continue
            context.ensureActive()
            val items = row.items
            var start = 0
            while (start < items.size) {
                if (!joinsToolRun(items[start])) {
                    start++
                    continue
                }
                var end = start + 1
                while (end < items.size && joinsToolRun(items[end])) end++
                if (end - start > 1) {
                    val members = items.subList(start, end)
                    val key = items[start].key
                    val old = previous.runs[key]?.takeIf { it.stale != row.turnActive }
                    if (old != null && old.items.size == members.size && members.indices.all { old.items[it] === members[it] }) {
                        next[key] = old
                    } else if (members.any { it is TimelineItem.Tool }) {
                        val tools = members.filterIsInstance<TimelineItem.Tool>()
                        val byKey = HashMap<String, ToolPresentation>(tools.size)
                        val descriptions = tools.map { tool ->
                            context.ensureActive()
                            val prior = old?.presentations?.get(tool.key)
                            val presentation = if (prior != null && previousTools[tool.key] === tool) prior
                                else toolRunPresentation(tool, root, !row.turnActive)
                            byKey[tool.key] = presentation
                            presentation
                        }
                        next[key] = PreparedRun(
                            members.toList(), !row.turnActive, byKey,
                            toolRunSummary(tools, root, !row.turnActive, descriptions),
                            groupAdjacentToolRunEntries(members, root, !row.turnActive, byKey),
                            runCommonPrologueSegmentCount(tools.map { rawToolCommand(it.event.data) }, root),
                        )
                    }
                }
                start = end
            }
        }
        previousTools = grouping.items.filterIsInstance<TimelineItem.Tool>().associateBy { it.key }
        previous = TimelinePlan(next, documents)
        rows = grouping.rows
        return previous
    }
}

/** A presentation already conflates ordinary updates. Backpressure here stays on that collector. */
@Composable
internal fun <T : Any> rememberPreparedTimeline(
    source: Flow<T?>,
    visit: String,
    root: String?,
    grouping: (T) -> TimelineGrouping?,
): State<PreparedTimeline<T>?> {
    val environment = rememberResourceEnvironment()
    val state = remember(source, visit, root, environment) {
        mutableStateOf<PreparedTimeline<T>?>(null, referentialEqualityPolicy())
    }
    WindowStartedEffect(state, shown = true) {
        val coordinator = TimelineLoadCoordinator(root)
        source.collect { value ->
            val rows = value?.let(grouping)
            state.value = if (value == null || rows == null) null else withContext(Dispatchers.Default) { // compose-pitfalls: allow prepare the entire snapshot before publishing any of its rows
                traced("riffet.timeline.prepare") { PreparedTimeline(value, coordinator.prepare(rows)) }
            }
        }
    }
    return state
}

internal val LocalTimelineList = compositionLocalOf<LazyListState?> { null }
internal val LocalTimelineEntryKey = compositionLocalOf<String?> { null }

/** Lazy precomposition and exiting animations can both own rows outside the real viewport. */
@Composable
internal fun rememberTimelineLoadAllowed(): Boolean {
    val list = LocalTimelineList.current ?: return true
    val key = LocalTimelineEntryKey.current ?: return true
    val settled = LocalListSettled.current
    val active = visualWorkActive()
    val ready by remember(list, key, settled) {
        derivedStateOf {
            settled.value && list.layoutInfo.visibleItemsInfo.any { it.key == key }
        }
    }
    return active && ready
}
