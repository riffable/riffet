package riffet.ui.timeline

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import riffet.core.ReasoningChannel
import riffet.core.TimelineItem

/*
 * ============================================================================================
 * Rows to lazy entries
 * ============================================================================================
 *
 * A turn's process block (reasoning, every tool call, the plan) used to be one `LazyColumn` item.
 * A long turn is dozens of tool rows plus markdown, and a lazy list composes and measures an item
 * whole: scrolling onto one meant building all of it inside a single frame. That is the jank.
 *
 * So an open block is flattened here into a header entry, one entry per child and a footer, each
 * its own lazy item with its own `contentType`. The list then composes only what is on screen and
 * reuses compositions between rows of the same shape. The grouping itself (`buildTimelineGrouping`)
 * is unchanged; this only decides how a grouped row is laid out.
 *
 * The run header and its children use the same lazy list. A collapsed run costs one entry.
 */

/** One lazy item of the transcript. */
internal sealed interface TimelineEntry {
    val key: String
    val contentType: Int

    /** The space above this entry; the container owns the rhythm, rows add none of their own. */
    val gap: Dp

    /** A prompt, an answer, a notification batch: a grouped row that is a single item. */
    data class Row(val row: TimelineRow, override val key: String, override val gap: Dp, val page: ProsePage? = null) : TimelineEntry {
        override val contentType: Int get() = when (row) {
            is TimelineRow.Single -> when (row.item) {
                is TimelineItem.User -> TYPE_USER
                is TimelineItem.Assistant -> TYPE_ASSISTANT
                else -> TYPE_OTHER
            }
            is TimelineRow.Trigger -> TYPE_TRIGGER
            is TimelineRow.Process -> TYPE_PROCESS_HEADER
        }
    }

    /** The "Working · 1m 2s · 6 tools" line that folds a turn's process away. */
    data class ProcessHeader(
        val row: TimelineRow.Process,
        val open: Boolean,
        override val key: String,
        override val gap: Dp,
    ) : TimelineEntry {
        override val contentType: Int get() = TYPE_PROCESS_HEADER
    }

    /** One reasoning block, intermediate prose, tool call, plan, image or status line inside an open turn. */
    data class ProcessChild(
        val turnActive: Boolean,
        val item: TimelineItem,
        val nesting: RunNesting? = null,
        val merged: ToolRunGroupEntry.Merged? = null,
        val mergedOpen: Boolean = false,
        val detailIndex: Int? = null,
        override val key: String,
        override val gap: Dp,
    ) : TimelineEntry {
        override val contentType: Int get() = if (detailIndex != null) TYPE_MERGED_DETAIL else if (merged != null) TYPE_MERGED else when (item) {
            is TimelineItem.Assistant -> TYPE_ASSISTANT
            is TimelineItem.Thought -> TYPE_THOUGHT
            is TimelineItem.Tool -> TYPE_TOOL
            is TimelineItem.Plan -> TYPE_PLAN
            is TimelineItem.Image -> TYPE_IMAGE
            else -> TYPE_OTHER
        }
    }

    /** A collapsed run owns its children for navigation until the reader unfolds it. */
    data class ToolRun(
        val plan: PreparedRun,
        val open: Boolean,
        override val key: String,
        override val gap: Dp,
    ) : TimelineEntry {
        override val contentType: Int get() = TYPE_TOOL_RUN
    }

    /** A settled turn's copy action and end time, shown whether or not the block is open. */
    data class ProcessFooter(
        val row: TimelineRow.Process,
        override val key: String,
        override val gap: Dp,
    ) : TimelineEntry {
        override val contentType: Int get() = TYPE_PROCESS_FOOTER
    }
}

private const val TYPE_USER = 1
private const val TYPE_ASSISTANT = 2
private const val TYPE_TRIGGER = 3
private const val TYPE_PROCESS_HEADER = 4
private const val TYPE_PROCESS_FOOTER = 5
private const val TYPE_THOUGHT = 6
private const val TYPE_TOOL = 7
private const val TYPE_PLAN = 8
private const val TYPE_IMAGE = 9
private const val TYPE_OTHER = 10
private const val TYPE_TOOL_RUN = 11
private const val TYPE_MERGED = 12
private const val TYPE_MERGED_DETAIL = 13

internal data class RunNesting(val first: Boolean, val prologue: Int)

/** Gap between the process header and its first child, and between two children. */
private val CHILD_FIRST_GAP = 4.dp
private val CHILD_COMPACT_GAP = 0.dp
// Layout baseline; Timeline applies the theme's rowPadding scale to every entry.gap once.
private val CHILD_GAP get() = 10.dp * TimelineRhythm.scale
private val FOOTER_GAP = 2.dp

/**
 * The flattened transcript, plus where each grouped row starts in it so the turn rail can jump to
 * a row's first entry.
 */
internal class TimelineLayout(
    val entries: List<TimelineEntry>,
    val rowStart: IntArray,
    val plan: TimelinePlan? = null,
)

/**
 * Lays [rows] out as lazy entries. Keys are made unique here, because a duplicate key is not a
 * rendering glitch in a `LazyColumn` but an `IllegalArgumentException` that takes the app down;
 * the projection is not supposed to produce one, and this guarantees a slip there costs nothing.
 *
 * An entry that would come out the same as in [previous] — same row instance, same item, same
 * gap and fold — is that previous instance. The lazy list compares entries by identity, so this is
 * what keeps a streamed chunk from recomposing every row on screen.
 */
internal fun layoutTimeline(
    rows: List<TimelineRow>,
    previous: TimelineLayout? = null,
    folds: ProcessFolds,
    plan: TimelinePlan?,
    hasOlderHistory: Boolean = false,
    allowAutoFold: Boolean = true,
): TimelineLayout {
    folds.syncAutoFold(allowAutoFold)
    val entries = ArrayList<TimelineEntry>(rows.size * 2)
    val rowStart = IntArray(rows.size)
    val seen = HashSet<String>(rows.size * 2)
    val earlier = previous?.entries.orEmpty()
    var earlierByKey: HashMap<String, TimelineEntry>? = null
    fun push(entry: TimelineEntry) {
        // Positions only shift when rows are added or removed, so the same index is tried first.
        val atIndex = earlier.getOrNull(entries.size)
        val old = if (atIndex?.key == entry.key) {
            atIndex
        } else {
            val byKey = earlierByKey ?: HashMap<String, TimelineEntry>(earlier.size * 2).also { map ->
                earlier.forEach { map[it.key] = it }
                earlierByKey = map
            }
            byKey[entry.key]
        }
        entries.add(if (old != null && sameEntry(old, entry)) old else entry)
    }
    fun unique(key: String): String {
        if (seen.add(key)) return key
        var suffix = 1
        while (true) {
            val candidate = "$key#$suffix"
            if (seen.add(candidate)) return candidate
            suffix += 1
        }
    }

    rows.forEachIndexed { index, row ->
        rowStart[index] = entries.size
        // When older rows still exist above the resident window, keep the standard row gap on index 0
        // so prepending an older page above it does not shift its top padding from 0.dp to 16.dp.
        val gap = if (index == 0 && hasOlderHistory) TimelineRhythm.row else rowGap(rows.getOrNull(index - 1), row)
        when (row) {
            is TimelineRow.Process -> {
                val open = folds.isOpen(row)
                push(TimelineEntry.ProcessHeader(row, open, unique(row.key), gap))
                // Charge trailing space to the following group or footer, never to a growing
                // run's current last tool. Appending a sibling must not resize a settled row.
                var afterRun = 0.dp
                if (open) {
                    val items = row.items
                    var childIndex = 0
                    while (childIndex < items.size) {
                        val item = items[childIndex]
                        val before = items.getOrNull(childIndex - 1)
                        val childGap = afterRun + when {
                            before == null -> CHILD_FIRST_GAP
                            isCompactItem(before) && isCompactItem(item) -> CHILD_COMPACT_GAP
                            before is TimelineItem.Tool && item is TimelineItem.Tool &&
                                isAgentCallToolItem(before) && isAgentCallToolItem(item) -> TimelineRhythm.cardGap
                            else -> CHILD_GAP
                        }
                        afterRun = 0.dp
                        val run = plan?.runs?.get(item.key)
                        if (run != null) {
                            val end = childIndex + run.items.size
                            val headerKey = unique("${row.key}/run/${item.key}")
                            val expanded = folds.open(headerKey, !row.canAutoFold && end == items.size)
                            push(TimelineEntry.ToolRun(run, expanded, headerKey, childGap))
                            if (expanded) {
                                for ((index, group) in run.grouped.withIndex()) {
                                    val first = index == 0
                                    val merged = group as? ToolRunGroupEntry.Merged
                                    val member = merged?.items?.first() ?: (group as ToolRunGroupEntry.Single).item
                                    val key = unique("${row.key}/${member.key}")
                                    val showDetails = merged != null && folds.open(key, false)
                                    push(TimelineEntry.ProcessChild(
                                        row.turnActive, member, RunNesting(first, run.prologue),
                                        merged, showDetails, key = key, gap = afterRun,
                                    ))
                                    afterRun = if (showDetails) NESTED_DETAIL_BOTTOM else 0.dp
                                    if (merged != null && showDetails) {
                                        merged.items.forEachIndexed { detail, tool ->
                                            push(TimelineEntry.ProcessChild(
                                                row.turnActive, tool,
                                                RunNesting(false, run.prologue),
                                                detailIndex = detail, key = unique("${row.key}/detail/${tool.key}"),
                                                gap = CHILD_COMPACT_GAP,
                                            ))
                                        }
                                    }
                                }
                                afterRun += NESTED_DETAIL_BOTTOM
                            }
                            childIndex = end
                            continue
                        }
                        push(TimelineEntry.ProcessChild(row.turnActive, item, key = unique("${row.key}/${item.key}"), gap = childGap))
                        childIndex += 1
                    }
                }
                if (row.settled) {
                    push(TimelineEntry.ProcessFooter(row, unique("${row.key}/footer"), FOOTER_GAP + afterRun))
                }
            }

            else -> {
                val pages = plan?.documents?.get(row.key)?.pages.orEmpty()
                if (pages.isEmpty()) push(TimelineEntry.Row(row, unique(row.key), gap))
                else pages.forEach { page ->
                    val first = page.index == 0
                    push(TimelineEntry.Row(row, unique(if (first) row.key else "${row.key}/prose:${page.index}"),
                        if (first) gap else CHILD_COMPACT_GAP, page))
                }
            }
        }
    }
    return TimelineLayout(entries, rowStart, plan)
}

private fun sameEntry(old: TimelineEntry, new: TimelineEntry): Boolean = when (new) {
    is TimelineEntry.Row -> old is TimelineEntry.Row && old.row === new.row && old.gap == new.gap && old.page === new.page
    is TimelineEntry.ProcessHeader ->
        old is TimelineEntry.ProcessHeader && old.row === new.row && old.open == new.open && old.gap == new.gap
    is TimelineEntry.ProcessChild -> old is TimelineEntry.ProcessChild && old.item === new.item &&
        old.gap == new.gap && old.turnActive == new.turnActive && old.nesting == new.nesting &&
        old.merged === new.merged && old.mergedOpen == new.mergedOpen && old.detailIndex == new.detailIndex
    is TimelineEntry.ToolRun -> old is TimelineEntry.ToolRun && old.gap == new.gap &&
        old.open == new.open && old.plan === new.plan
    is TimelineEntry.ProcessFooter -> old is TimelineEntry.ProcessFooter && old.row === new.row && old.gap == new.gap
}

internal fun joinsToolRun(item: TimelineItem): Boolean =
    isToolRunItem(item) || (item is TimelineItem.Thought && item.channel == ReasoningChannel.THINKING)

/**
 * Which turns and tool runs are open, kept per visit and outliving lazy item composition.
 *
 * A block stays open until it may fold itself (`TimelineRow.Process.canAutoFold`, the web's rule):
 * running, stopped, steered, failed or unknown turns, unfinished tools and work with no answer stay
 * open. Only the reader's explicit choice is remembered; everything else follows the grouping.
 *
 * While the reader is browsing off-tail (`layoutTimeline(..., allowAutoFold = false)`), automatic
 * collapses of blocks that were already rendered open are deferred so turn completion or a trailing
 * narration never collapses dozens of rows above the reader's viewport. Deferred folds release as
 * soon as the reader returns to following (`allowAutoFold = true`).
 */
@Stable
internal class ProcessFolds {
    private val choices = HashMap<String, Boolean>()
    private val seenOpen = HashSet<String>()
    private var autoFoldAllowed: Boolean = true

    /** Bumped on every manual toggle so a layout keyed on it is rebuilt. */
    var version by mutableIntStateOf(0)
        private set

    internal fun syncAutoFold(allowed: Boolean) {
        autoFoldAllowed = allowed
    }

    fun open(key: String, default: Boolean): Boolean {
        choices[key]?.let { return it }
        if (default) {
            seenOpen.add(key)
            return true
        }
        if (!autoFoldAllowed && key in seenOpen) {
            return true
        }
        return false
    }

    fun isOpen(row: TimelineRow.Process): Boolean = open(row.key, !row.canAutoFold)

    fun setOpen(key: String, value: Boolean) {
        if (value) seenOpen.add(key)
        if (choices.put(key, value) != value) version += 1
    }

    fun toggle(row: TimelineRow.Process) {
        setOpen(row.key, !isOpen(row))
    }
}

/** Underlying server item keys carried by [this] entry, for fallback scroll re-anchoring if a synthetic wrapper key changes. */
internal fun TimelineEntry.anchorItemKeys(): List<String> = when (this) {
    is TimelineEntry.Row -> when (val r = row) {
        is TimelineRow.Single -> listOf(r.item.key)
        is TimelineRow.Trigger -> r.notices.map { it.key }
        is TimelineRow.Process -> r.items.map { it.key }
    }
    // Only claim child keys while collapsed; when open, ProcessChild / ToolRun / ProcessFooter own their own keys.
    // Claim every child item (not just first/last) so reading anywhere inside a collapsed turn anchors to its header.
    is TimelineEntry.ProcessHeader -> if (open) emptyList() else row.items.map { it.key }
    is TimelineEntry.ProcessChild -> if (merged != null && !mergedOpen) merged.items.map { it.key } else listOf(item.key)
    is TimelineEntry.ToolRun -> if (open) emptyList() else plan.items.map { it.key }
    is TimelineEntry.ProcessFooter -> listOfNotNull(row.items.lastOrNull()?.key)
}
