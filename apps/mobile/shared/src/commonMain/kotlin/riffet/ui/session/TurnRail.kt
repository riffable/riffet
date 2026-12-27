package riffet.ui.session

import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.animation.core.animateFloatAsState
import kotlinx.coroutines.delay
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.MaterialRole
import riffet.ui.design.floatingShadow
import riffet.ui.design.riffetMaterial
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetProgressIndicator
import riffet.ui.pickers.RiffetMenuText
import riffet.contracts.TurnOutlineV3
import riffet.ui.state.SyncOutlineState
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import riffet.ui.page.LocalRiffetSnackbar
import androidx.compose.foundation.shape.RoundedCornerShape
import riffet.ui.icons.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.core.PENDING_ROW_POS
import riffet.core.TimelineItem
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.RiffetDropdownMenu
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.pickers.RiffetMenuLabel
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.timeline.StatusDot
import riffet.ui.timeline.TimelineRow
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_jump_messages
import riffet_mobile.shared.generated.resources.reading_save
import riffet_mobile.shared.generated.resources.reading_saved
import riffet_mobile.shared.generated.resources.reading_resume
import riffet_mobile.shared.generated.resources.reading_clear
import riffet_mobile.shared.generated.resources.reading_cleared
import riffet_mobile.shared.generated.resources.reading_missing
import riffet_mobile.shared.generated.resources.reading_failed
import riffet_mobile.shared.generated.resources.session_older_failed
import riffet_mobile.shared.generated.resources.session_retry
import riffet_mobile.shared.generated.resources.session_turn_locator
import riffet_mobile.shared.generated.resources.session_turn_user

/*
 * ============================================================================================
 * Turn navigation - `apps/web/src/app/session/TurnRail.tsx`, as a phone affordance
 * ============================================================================================
 *
 * The web's rail is one tick per turn on the right edge of the transcript, with a hover preview of
 * each turn's prompt. A phone has neither the spare width for a permanent strip nor hover, so the
 * same information becomes a small floating pill that opens the list of turns, prompts included.
 *
 * Turns are never re-derived here. [buildTurnTicks] reads the `turnKey` that `buildTimelineRows`
 * already stamped on each row (which comes from `core.timelineTurnKeys`), so this file and the
 * transcript can never disagree about where a turn starts.
 */

/** How long the turn pill stays after the transcript stops moving (mobile.md §1.2). */
private const val PILL_LINGER_MS = 800L

/**
 * One tick: the transcript entry index to jump to ([index] is -1 when the turn lies outside the
 * resident window and must be fetched via [pos]), and what the turn is. [startLoaded] is false when
 * the turn is only partially loaded at the top window seam, so tapping it jumps to [pos] instead of
 * landing on its trailing answer.
 */
internal data class TurnTick(
    val key: String,
    val index: Int,
    val label: String,
    val running: Boolean,
    val pos: Long? = null,
    val startLoaded: Boolean = true,
)

/**
 * Builds session-wide turn ticks from Sync v3's [outline] so the counter (`current / total`) never
 * shifts as older/newer pages load, mapping loaded turns to their flattened entry index via
 * [rowStart] and leaving unloaded/split turns jumpable by `startPos`.
 */
internal fun buildOutlineTurnTicks(
    outline: SyncOutlineState,
    rows: List<TimelineRow>,
    rowStart: IntArray,
    activeTurns: Set<String>,
    labels: TurnLabels,
    queuedRunIds: Set<String> = emptySet(),
    hasOlderHistory: Boolean = false,
): List<TurnTick> {
    val firstByLaneTurn = HashMap<String, Int>()
    val rowBounds = ArrayList<Pair<Long, Int>>(rows.size)
    rows.forEachIndexed { rowIndex, row ->
        if (row is TimelineRow.Single && row.item is TimelineItem.Activity) return@forEachIndexed
        val laneTurn = row.laneTurn
        if (laneTurn != null) firstByLaneTurn.putIfAbsent(laneTurn, rowIndex)
        row.firstPos()?.takeIf { it < PENDING_ROW_POS }?.let { pos -> rowBounds.add(pos to rowIndex) }
    }
    val visibleTurns = outline.turns.filter { turn ->
        turn.rows > 0L && turn.startPos < PENDING_ROW_POS && (turn.runId == null || turn.runId !in queuedRunIds)
    }
    val ticks = ArrayList<TurnTick>(visibleTurns.size)
    visibleTurns.forEachIndexed { turnIdx, turn ->
        val nextStart = visibleTurns.getOrNull(turnIdx + 1)?.startPos
        val rangeEnd = turn.endPos ?: (nextStart?.minus(1L) ?: (PENDING_ROW_POS - 1L))
        val residentRowIdx = firstByLaneTurn[turn.turn]
            ?: rowBounds.firstOrNull { (pos, _) -> pos in turn.startPos..rangeEnd }?.second
        val entryIndex = residentRowIdx?.let { rowStart.getOrElse(it) { it } } ?: -1
        val residentRow = residentRowIdx?.let { rows.getOrNull(it) }
        val residentFirstPos = residentRow?.firstPos()
        val startLoaded = entryIndex >= 0 && (!hasOlderHistory || (residentFirstPos != null && residentFirstPos <= turn.startPos))
        val label = turn.preview?.let(::firstLine)?.takeIf { it.isNotEmpty() }
            ?: residentRow?.let { turnLabel(it, labels) }?.takeIf { it.isNotEmpty() }
            ?: labels.user
        val running = turn.status == TurnOutlineV3.Status.RUNNING ||
            (residentRow != null && residentRow.turnKey in activeTurns)
        ticks.add(
            TurnTick(
                key = turn.turn,
                index = entryIndex,
                label = label,
                running = running,
                pos = turn.startPos,
                startLoaded = startLoaded,
            ),
        )
    }
    return ticks
}

private val TimelineRow.laneTurn: String?
    get() = when (this) {
        is TimelineRow.Process -> items.firstOrNull()?.event?.turn?.takeIf { it.isNotEmpty() }
        is TimelineRow.Single -> item.event.turn?.takeIf { it.isNotEmpty() }
        is TimelineRow.Trigger -> notices.firstOrNull()?.event?.turn?.takeIf { it.isNotEmpty() }
    }

private fun TimelineRow.firstPos(): Long? = when (this) {
    is TimelineRow.Process -> items.firstOrNull()?.event?.sequence
    is TimelineRow.Single -> item.event.sequence
    is TimelineRow.Trigger -> notices.firstOrNull()?.event?.sequence
}

/** The row a turn's first row is, in order. Rows are already grouped, so this cannot split a turn. */
internal fun buildTurnTicks(
    rows: List<TimelineRow>,
    activeTurns: Set<String>,
    labels: TurnLabels,
): List<TurnTick> {
    val seen = HashSet<String>()
    val ticks = mutableListOf<TurnTick>()
    rows.forEachIndexed { index, row ->
        // A system activity sits inside a turn without being one.
        if (row is TimelineRow.Single && row.item is TimelineItem.Activity) return@forEachIndexed
        val key = row.turnKey
        if (key.isEmpty() || !seen.add(key)) return@forEachIndexed
        ticks.add(
            TurnTick(
                key = key,
                index = index,
                label = turnLabel(row, labels),
                running = key in activeTurns,
            ),
        )
    }
    return ticks
}

/** The localized names a turn falls back to when it has no prompt of its own. */
internal data class TurnLabels(
    val user: String,
    val thought: String,
    val tool: String,
    val plan: String,
    val image: String,
)

private val TimelineRow.turnKey: String
    get() = when (this) {
        is TimelineRow.Process -> turnKey
        is TimelineRow.Single -> turnKey
        is TimelineRow.Trigger -> ""
    }

/** The turn's prompt, or its first structured row when it has no prompt of its own. */
private fun turnLabel(row: TimelineRow, labels: TurnLabels): String = when (row) {
    is TimelineRow.Process -> row.items.firstNotNullOfOrNull { userText(it) }
        ?: row.items.firstOrNull()?.let { kindLabel(it, labels) }
        ?: ""

    is TimelineRow.Single -> userText(row.item) ?: kindLabel(row.item, labels)
    is TimelineRow.Trigger -> row.notices.firstOrNull()?.title.orEmpty()
}

private fun userText(item: TimelineItem): String? =
    (item as? TimelineItem.User)?.text?.let { firstLine(it) }?.takeIf { it.isNotEmpty() }

private fun kindLabel(item: TimelineItem, labels: TurnLabels): String = when (item) {
    is TimelineItem.User -> labels.user
    is TimelineItem.Assistant -> firstLine(item.text)
    is TimelineItem.Thought -> labels.thought
    is TimelineItem.Tool -> labels.tool
    is TimelineItem.Plan -> labels.plan
    is TimelineItem.Image -> labels.image
    is TimelineItem.Status -> firstLine(item.text)
    is TimelineItem.TaskNotification -> item.title
    is TimelineItem.Activity -> item.activity.title
}

private fun firstLine(text: String): String =
    text.split('\n').firstOrNull { it.isNotBlank() }?.trim().orEmpty()

/**
 * The navigator: a small "current / total" pill floating just under the header's right end. It
 * takes no width from the transcript and stays clear of the composer; tapping it opens the turn
 * list (each turn's prompt), scrolled to the turn on screen, and picking one scrolls there.
 *
 * Fewer than two turns is not a long transcript, so nothing renders at all (the web's
 * `turns.length < 2` rule). [onJump] receives the turn's **position** in [ticks].
 */
@Composable
internal fun TurnNavigator(
    ticks: List<TurnTick>,
    activeIndex: Int,
    savedTurn: String?,
    saveTurn: suspend (String) -> String?,
    onJump: (Int) -> Unit,
    modifier: Modifier = Modifier,
    /** The transcript is moving. The pill shows where you are while it does and leaves the text alone at rest. */
    scrolling: Boolean = true,
) {
    if (ticks.size < 2) return
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    var open by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val snackbar = LocalRiffetSnackbar.current
    var saving by remember { mutableStateOf(false) }
    val failed = stringResource(Res.string.reading_failed)
    val saved = stringResource(Res.string.reading_saved)
    val cleared = stringResource(Res.string.reading_cleared)
    fun save(turn: String) {
        open = false
        if (saving) return
        saving = true
        scope.launch {
            try {
                val confirmed = saveTurn(turn).orEmpty() == turn
                snackbar?.show(if (!confirmed) failed else if (turn.isEmpty()) cleared else saved)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                snackbar?.show(failed)
            } finally {
                saving = false
            }
        }
    }
    // Like a scroll indicator: there while the transcript moves or its list is open, gone a moment after.
    var shown by remember { mutableStateOf(scrolling || savedTurn != null) }
    LaunchedEffect(scrolling, open) {
        if (scrolling || open) shown = true else {
            delay(PILL_LINGER_MS)
            shown = false
        }
    }
    val presence = animateFloatAsState(if (shown) 1f else 0f, LocalRiffetMotion.current.effects(), label = "turn-pill")
    val pill = RoundedCornerShape(LocalInterfaceStyle.current.selectionRadius)
    // Tabular figures, so the counter does not shift sideways as the turn changes.
    val figures = remember(typography) { typography.label.copy(fontFeatureSettings = "tnum") }
    Box(modifier) {
        // The pill is only 28dp tall; the interactive size around it is the touch target.
        Box(Modifier.padding(horizontal = 6.dp).minimumInteractiveComponentSize()
            .graphicsLayer { alpha = presence.value; translationY = (presence.value - 1f) * 6.dp.toPx() }) {
            Row(
                modifier = Modifier
                    .height(28.dp)
                    .floatingShadow(pill)
                    .clip(pill)
                    .riffetMaterial(MaterialRole.CONTROL, pill, LocalRiffetSurfaces.current.floating)
                    .clickable(enabled = shown, role = Role.Button, onClickLabel = stringResource(Res.string.session_turn_locator)) { open = true }
                    .padding(start = 12.dp, end = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "${activeIndex + 1}",
                    style = figures,
                    color = colors.accent,
                )
                Text(
                    text = " / ${ticks.size}",
                    style = figures,
                    color = colors.fg3,
                )
                Spacer(Modifier.width(4.dp))
                Icon(RiffetIcons.ChevronDown, contentDescription = null, tint = colors.fg3, modifier = Modifier.size(16.dp))
            }
        }
        RiffetDropdownMenu(
            expanded = open,
            onDismissRequest = { open = false },
            modifier = Modifier.heightIn(max = 380.dp),
            panelWidth = 280.dp,
            scrollContent = false,
        ) {
            // Only outline ticks carry the server's stable turn key, including unloaded turns.
            val active = ticks.getOrNull(activeIndex)?.takeIf { it.pos != null }
            if (savedTurn != null) {
                val target = ticks.indexOfFirst { it.key == savedTurn && it.pos != null }
                val missing = stringResource(Res.string.reading_missing)
                RiffetMenuItem(
                    text = stringResource(Res.string.reading_resume),
                    value = if (target >= 0) (target + 1).toString() else null,
                    onClick = {
                        open = false
                        if (target >= 0) onJump(target) else snackbar?.show(missing)
                    },
                )
            }
            if (active != null && active.key != savedTurn) {
                RiffetMenuItem(stringResource(Res.string.reading_save), { save(active.key) }, enabled = !saving)
            }
            if (savedTurn != null) {
                RiffetMenuItem(stringResource(Res.string.reading_clear), { save("") }, enabled = !saving)
            }
            RiffetMenuLabel(stringResource(Res.string.session_jump_messages))
            val menuState = rememberLazyListState((activeIndex - 2).coerceAtLeast(0))
            LazyColumn(state = menuState, modifier = Modifier.weight(1f, fill = false)) {
                items(ticks.size) { position ->
                    val tick = ticks[position]
                    val current = position == activeIndex
                    RiffetMenuItem(
                        onClick = {
                            open = false
                            onJump(position)
                        },
                        highlighted = current,
                    ) {
                        Text(
                            text = "${position + 1}",
                            style = typography.monoSmall,
                            color = colors.fg4,
                            modifier = Modifier.width(26.dp),
                        )
                        if (tick.running) {
                            StatusDot(color = colors.accent, size = 6.dp)
                            Spacer(Modifier.width(8.dp))
                        }
                        Text(
                            text = tick.label.ifEmpty { stringResource(Res.string.session_turn_user) },
                            style = RiffetMenuText,
                            color = if (current) colors.fg else colors.fg2,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
    }
}

/**
 * Floating history status pill over the top of the transcript: shows an error + retry button when
 * paging fails, or a subtle spinner pill when an older/newer page takes longer than a brief grace
 * period (no layout shift to the transcript below).
 */
@Composable
internal fun HistoryPill(
    error: String?,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
    loading: Boolean = false,
) {
    if (error == null) {
        HistoryLoading(loading, modifier)
        return
    }
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val pill = RoundedCornerShape(LocalInterfaceStyle.current.selectionRadius)
    Row(
        modifier = modifier
            .height(28.dp)
            .floatingShadow(pill)
            .clip(pill)
            .riffetMaterial(MaterialRole.CONTROL, pill, LocalRiffetSurfaces.current.floating)
            .clickable(onClickLabel = stringResource(Res.string.session_retry), role = Role.Button, onClick = onRetry)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(RiffetIcons.Refresh, contentDescription = null, tint = colors.danger, modifier = Modifier.size(12.dp))
        Spacer(Modifier.width(6.dp))
        Text(
            text = stringResource(Res.string.session_older_failed),
            style = typography.caption,
            color = colors.danger,
        )
    }
}

@Composable
internal fun HistoryLoading(loading: Boolean, modifier: Modifier) {
    if (!loading) return
    var showLoading by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        delay(LOADING_PILL_DELAY_MS)
        showLoading = true
    }
    if (!showLoading) return
    val pill = RoundedCornerShape(LocalInterfaceStyle.current.selectionRadius)
    Box(
        modifier = modifier
            .height(28.dp)
            .floatingShadow(pill)
            .clip(pill)
            .riffetMaterial(MaterialRole.CONTROL, pill, LocalRiffetSurfaces.current.floating)
            .padding(horizontal = 12.dp),
        contentAlignment = Alignment.Center,
    ) {
        RiffetProgressIndicator(strokeWidth = 1.5.dp, modifier = Modifier.size(14.dp))
    }
}

private const val LOADING_PILL_DELAY_MS = 250L
