package riffet.ui.terminal

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.TerminalCommandBlock
import riffet.contracts.TerminalSearchMatch
import riffet.shared.RiffetApi
import riffet.shared.listTerminalCommands
import riffet.shared.readTerminalScrollback
import riffet.shared.searchTerminal
import riffet.ui.design.RiffetSearchField
import riffet.ui.design.SegmentedControl
import riffet.ui.design.Spinner
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.PickerOverlay
import riffet.ui.pickers.SheetActionRow
import riffet.ui.pickers.SheetInset
import riffet.ui.settings.SettingsFootnote
import riffet.ui.settings.settingsMessage
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.formatDateTime
import riffet.ui.timeline.formatDurationMs
import riffet.ui.timeline.platformUtcOffsetMillis
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_clear_search
import riffet_mobile.shared.generated.resources.session_refresh
import riffet_mobile.shared.generated.resources.term_history_commands_empty
import riffet_mobile.shared.generated.resources.term_history_commands_failed
import riffet_mobile.shared.generated.resources.term_history_entry
import riffet_mobile.shared.generated.resources.term_history_exit_code
import riffet_mobile.shared.generated.resources.term_history_match_capped
import riffet_mobile.shared.generated.resources.term_history_match_total
import riffet_mobile.shared.generated.resources.term_history_no_matches
import riffet_mobile.shared.generated.resources.term_history_on_screen
import riffet_mobile.shared.generated.resources.term_history_position
import riffet_mobile.shared.generated.resources.term_history_search_failed
import riffet_mobile.shared.generated.resources.term_history_search_placeholder
import riffet_mobile.shared.generated.resources.term_history_status_completed
import riffet_mobile.shared.generated.resources.term_history_status_failed
import riffet_mobile.shared.generated.resources.term_history_status_running
import riffet_mobile.shared.generated.resources.term_history_tab_commands
import riffet_mobile.shared.generated.resources.term_history_tab_search

private const val SEARCH_MAX_MATCHES = 80
private const val COMMAND_LIMIT = 100
private const val SEARCH_DEBOUNCE_MS = 260L
private const val CLUSTER_GAP = 24
private const val ROW_RADIUS = 2
private const val SNIPPET_MAX_CHARS = 140

/**
 * Standalone terminal history: full-scrollback server search with positions and line content, plus
 * the OSC 133 command-block timeline. The passed [api] is already routed to the server that owns
 * [terminalId], so no server lookup happens here.
 */
@Composable
internal fun TerminalHistorySheet(api: RiffetApi, terminalId: String, onDismiss: () -> Unit) {
    val tabs = listOf(
        stringResource(Res.string.term_history_tab_search),
        stringResource(Res.string.term_history_tab_commands),
    )
    var tab by remember { mutableIntStateOf(0) }
    var query by remember { mutableStateOf("") }
    var searching by remember { mutableStateOf(false) }
    var searchError by remember { mutableStateOf<String?>(null) }
    var totalMatches by remember { mutableIntStateOf(0) }
    var truncated by remember { mutableStateOf(false) }
    var matches by remember { mutableStateOf<List<HistoryMatch>>(emptyList()) }
    val searchFailedFallback = stringResource(Res.string.term_history_search_failed)

    LaunchedEffect(query, terminalId) {
        val needle = query.trim()
        if (needle.isEmpty()) {
            searching = false
            searchError = null
            totalMatches = 0
            truncated = false
            matches = emptyList()
            return@LaunchedEffect
        }
        delay(SEARCH_DEBOUNCE_MS)
        searching = true
        searchError = null
        try {
            val result = api.searchTerminal(terminalId, needle, SEARCH_MAX_MATCHES)
            val lines = resolveMatchLines(api, terminalId, result.matches)
            val totalRows = lines.totalRows
            matches = result.matches.map { match ->
                HistoryMatch(
                    startRow = match.startRow,
                    startCol = match.startCol,
                    endRow = match.endRow,
                    endCol = match.endCol,
                    line = lines.byRow[match.startRow],
                    onScreen = totalRows != null && match.startRow >= totalRows,
                )
            }
            totalMatches = result.totalMatches
            truncated = result.truncated
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Throwable) {
            searchError = failure.settingsMessage(searchFailedFallback)
            matches = emptyList()
            totalMatches = 0
            truncated = false
        } finally {
            searching = false
        }
    }

    PickerOverlay(stringResource(Res.string.term_history_entry), onDismiss, fullHeight = true) {
        SegmentedControl(
            options = tabs,
            selected = tab,
            onSelect = { tab = it },
            modifier = Modifier.padding(horizontal = SheetInset, vertical = 4.dp),
        )
        if (tab == 0) {
            TerminalSearchPane(
                query = query,
                onQueryChange = { query = it },
                searching = searching,
                error = searchError,
                totalMatches = totalMatches,
                truncated = truncated,
                shownCount = matches.size,
                matches = matches,
                modifier = Modifier.weight(1f),
            )
        } else {
            TerminalCommandsPane(api = api, terminalId = terminalId, modifier = Modifier.weight(1f))
        }
    }
}

private data class HistoryMatch(
    val startRow: Int,
    val startCol: Int,
    val endRow: Int,
    val endCol: Int,
    val line: String?,
    val onScreen: Boolean,
)

private data class LineResolution(val totalRows: Int?, val byRow: Map<Int, String>)

private data class RowWindow(val start: Int, val count: Int)

/**
 * Fetches only the physical rows that hold matches. Nearby rows are merged into one window so a
 * common query costs a handful of small requests instead of one per hit. Row coordinates from the
 * search are screen coordinates from the oldest scrollback row, matching `startRow` here; the
 * probe's `totalScrollbackRows` separates history rows from the live viewport.
 */
private suspend fun resolveMatchLines(
    api: RiffetApi,
    terminalId: String,
    matches: List<TerminalSearchMatch>,
): LineResolution {
    if (matches.isEmpty()) return LineResolution(0, emptyMap())
    val probe = runCatching {
        api.readTerminalScrollback(terminalId, 0, 0, mode = "plain", unwrap = false)
    }.getOrNull()
    val totalRows = probe?.totalScrollbackRows ?: return LineResolution(null, emptyMap())
    val wanted = matches.map { it.startRow }.filter { it in 0 until totalRows }.distinct().sorted()
    if (wanted.isEmpty()) return LineResolution(totalRows, emptyMap())
    val windows = clusterWindows(wanted, totalRows)
    // A rare query can leave many isolated hits; bound the fan-out instead of firing one request per hit.
    val semaphore = Semaphore(4)
    val maps = coroutineScope {
        windows.map { window ->
            async {
                semaphore.withPermit {
                    runCatching {
                        val range = api.readTerminalScrollback(
                            terminalId, window.start, window.count, mode = "plain", unwrap = false,
                        )
                        val lineCount = range.returnedRows.takeIf { it > 0 } ?: window.count
                        val rows = range.data.replace("\r\n", "\n").replace('\r', '\n').split('\n')
                        buildMap {
                            rows.forEachIndexed { index, line ->
                                if (index < lineCount) {
                                    val row = window.start + index
                                    if (row < totalRows) put(row, line)
                                }
                            }
                        }
                    }.getOrDefault(emptyMap())
                }
            }
        }.awaitAll()
    }
    val merged = mutableMapOf<Int, String>()
    maps.forEach { merged.putAll(it) }
    return LineResolution(totalRows, merged)
}

private fun clusterWindows(rows: List<Int>, totalRows: Int): List<RowWindow> {
    if (rows.isEmpty()) return emptyList()
    val windows = mutableListOf<RowWindow>()
    var clusterStart = rows.first()
    var clusterEnd = rows.first()
    fun flush() {
        val start = (clusterStart - ROW_RADIUS).coerceAtLeast(0)
        val endExclusive = (clusterEnd + ROW_RADIUS + 1).coerceAtMost(totalRows)
        windows.add(RowWindow(start, (endExclusive - start).coerceAtLeast(0)))
    }
    for (row in rows.drop(1)) {
        if (row - clusterEnd <= CLUSTER_GAP) {
            clusterEnd = row
        } else {
            flush()
            clusterStart = row
            clusterEnd = row
        }
    }
    flush()
    return windows.filter { it.count > 0 }
}

@Composable
private fun TerminalSearchPane(
    query: String,
    onQueryChange: (String) -> Unit,
    searching: Boolean,
    error: String?,
    totalMatches: Int,
    truncated: Boolean,
    shownCount: Int,
    matches: List<HistoryMatch>,
    modifier: Modifier = Modifier,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val onScreenLabel = stringResource(Res.string.term_history_on_screen)
    val noMatches = stringResource(Res.string.term_history_no_matches)

    Column(modifier = modifier.fillMaxWidth()) {
        RiffetSearchField(
            query = query,
            onQueryChange = onQueryChange,
            placeholder = stringResource(Res.string.term_history_search_placeholder),
            clearDescription = stringResource(Res.string.session_clear_search),
            modifier = Modifier.padding(horizontal = SheetInset, vertical = 4.dp),
        )
        when {
            error != null -> SettingsFootnote(error)
            query.isNotBlank() && !searching && matches.isEmpty() -> SettingsFootnote(noMatches)
            query.isNotBlank() && !searching && totalMatches > 0 -> {
                SettingsFootnote(stringResource(Res.string.term_history_match_total, totalMatches))
                if (truncated) {
                    SettingsFootnote(stringResource(Res.string.term_history_match_capped, shownCount))
                }
            }
        }
        if (searching && matches.isEmpty()) {
            Box(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) {
                Spinner(size = 20.dp)
            }
            return@Column
        }
        LazyColumn(Modifier.fillMaxWidth().weight(1f)) {
            items(matches, key = { "${it.startRow}:${it.startCol}" }) { match ->
                val position = stringResource(
                    Res.string.term_history_position, match.startRow + 1, match.startCol + 1,
                )
                SearchMatchRow(
                    position = position,
                    onScreen = match.onScreen,
                    onScreenLabel = onScreenLabel,
                    line = match.line,
                    needle = query.trim(),
                    markColor = colors.warningSoft,
                    textColor = colors.fg2,
                    captionColor = colors.fg3,
                    monoStyle = typography.monoSmall,
                )
            }
        }
    }
}

@Composable
private fun SearchMatchRow(
    position: String,
    onScreen: Boolean,
    onScreenLabel: String,
    line: String?,
    needle: String,
    markColor: Color,
    textColor: Color,
    captionColor: Color,
    monoStyle: androidx.compose.ui.text.TextStyle,
) {
    Column(
        Modifier.fillMaxWidth().padding(horizontal = SheetInset, vertical = 7.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                position,
                style = LocalRiffetTypography.current.caption,
                color = captionColor,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (onScreen) {
                Text(
                    onScreenLabel,
                    style = LocalRiffetTypography.current.caption,
                    color = captionColor,
                    maxLines = 1,
                )
            }
        }
        if (!line.isNullOrEmpty()) {
            SelectionContainer {
                Text(
                    text = highlightedSnippet(line, needle, markColor),
                    style = monoStyle,
                    color = textColor,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

/** A window around the first occurrence so the hit stays visible, with every hit marked. */
private fun highlightedSnippet(line: String, needle: String, markColor: Color): AnnotatedString {
    val trimmed = line.trimEnd()
    if (needle.isEmpty()) return AnnotatedString(trimmed)
    val index = findOccurrence(trimmed, needle, 0)
    val window = if (trimmed.length <= SNIPPET_MAX_CHARS) {
        trimmed
    } else {
        val focus = if (index >= 0) index else 0
        val half = SNIPPET_MAX_CHARS / 2
        var start = (focus - half).coerceAtLeast(0)
        var end = (start + SNIPPET_MAX_CHARS).coerceAtMost(trimmed.length)
        start = (end - SNIPPET_MAX_CHARS).coerceAtLeast(0)
        val prefix = if (start > 0) "…" else ""
        val suffix = if (end < trimmed.length) "…" else ""
        prefix + trimmed.substring(start, end) + suffix
    }
    return buildAnnotatedString {
        append(window)
        val ranges = mutableListOf<IntRange>()
        var from = 0
        val target = window.lowercase()
        val key = needle.lowercase()
        while (true) {
            val at = target.indexOf(key, from)
            if (at < 0 || key.isEmpty()) break
            ranges.add(at until at + key.length)
            from = at + key.length
        }
        ranges.forEach { range ->
            addStyle(SpanStyle(background = markColor), range.first, range.last + 1)
        }
    }
}

private fun findOccurrence(text: String, needle: String, start: Int): Int {
    val exact = text.indexOf(needle, start)
    if (exact >= 0) return exact
    return text.lowercase().indexOf(needle.lowercase(), start)
}

@Composable
private fun TerminalCommandsPane(api: RiffetApi, terminalId: String, modifier: Modifier = Modifier) {
    val scope = rememberCoroutineScope()
    var blocks by remember { mutableStateOf<List<TerminalCommandBlock>>(emptyList()) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val fallback = stringResource(Res.string.term_history_commands_failed)
    val refreshLabel = stringResource(Res.string.session_refresh)

    fun load() {
        if (busy) return
        scope.launch {
            busy = true
            error = null
            try {
                // The server returns the newest `limit` blocks oldest-first; drop the idle prompt
                // block (no command yet) and show the executed commands newest first.
                blocks = api.listTerminalCommands(terminalId, COMMAND_LIMIT)
                    .filter { !it.command.isNullOrBlank() }
                    .asReversed()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                error = failure.settingsMessage(fallback)
            } finally {
                busy = false
            }
        }
    }

    LaunchedEffect(api, terminalId) { load() }

    Column(modifier = modifier.fillMaxWidth()) {
        SheetActionRow(refreshLabel, RiffetIcons.Refresh, onClick = { load() }, enabled = !busy)
        error?.let { SettingsFootnote(it) }
        if (busy && blocks.isEmpty()) {
            Box(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) {
                Spinner(size = 20.dp)
            }
            return@Column
        }
        if (blocks.isEmpty() && error == null) {
            SettingsFootnote(stringResource(Res.string.term_history_commands_empty))
        }
        LazyColumn(Modifier.fillMaxWidth().weight(1f)) {
            items(blocks, key = { it.id }) { block ->
                CommandBlockRow(block)
            }
        }
    }
}

@Composable
private fun CommandBlockRow(block: TerminalCommandBlock) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val statusLabel = when (block.status) {
        "completed" -> stringResource(Res.string.term_history_status_completed)
        "failed" -> stringResource(Res.string.term_history_status_failed)
        "running" -> stringResource(Res.string.term_history_status_running)
        else -> block.status
    }
    val statusColor = when (block.status) {
        "completed" -> colors.success
        "failed" -> colors.danger
        "running" -> colors.accent
        else -> colors.fg3
    }
    val time = formatDateTime(block.startedAtMs, platformUtcOffsetMillis(block.startedAtMs))
    val duration = block.durationMs?.let { formatDurationMs(it) }
    val exitCode = block.exitCode?.let { stringResource(Res.string.term_history_exit_code, it) }
    val meta = listOfNotNull(time, duration, exitCode).joinToString(" · ")

    Column(
        Modifier.fillMaxWidth().padding(horizontal = SheetInset, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            SelectionContainer(Modifier.weight(1f)) {
                Text(
                    text = block.command?.takeIf { it.isNotBlank() } ?: block.cwd,
                    style = typography.monoSmall,
                    color = colors.fg,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            StatusBadge(label = statusLabel, color = statusColor)
        }
        if (block.command != null && block.cwd.isNotBlank()) {
            Text(
                block.cwd,
                style = typography.caption,
                color = colors.fg3,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Text(meta, style = typography.caption, color = colors.fg3, maxLines = 1)
    }
}

@Composable
private fun StatusBadge(label: String, color: Color) {
    Box(
        Modifier
            .padding(top = 2.dp)
            .background(color.copy(alpha = 0.14f), androidx.compose.foundation.shape.RoundedCornerShape(6.dp))
            .padding(horizontal = 6.dp, vertical = 2.dp),
    ) {
        Text(label, style = LocalRiffetTypography.current.caption, color = color, maxLines = 1)
    }
}
