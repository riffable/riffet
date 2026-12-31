package riffet.ui.timeline

import riffet.ui.preview.LocalListSettled
import riffet.ui.theme.visualWorkActive
import riffet.ui.theme.visualWorkVisibility

import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.HorizontalDivider
import riffet.ui.icons.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import riffet.contracts.NativeJob
import riffet.contracts.NativeActivityKind
import riffet.i18n.L10n
import riffet.contracts.NativeJobStatus
import riffet.core.TimelineItem
import riffet.core.ToolRowPresentation
import riffet.core.ToolView
import riffet.core.activeToolStates
import riffet.core.describeJobRow
import riffet.core.describeToolRow
import riffet.core.fileDiffs
import riffet.core.isCommandTitle
import riffet.core.splitToolPath
import riffet.core.stripRoot
import riffet.core.toolDiffStats
import riffet.core.toolView
import riffet.ui.icons.RiffetIcons
import riffet_mobile.shared.generated.resources.*
import org.jetbrains.compose.resources.rememberResourceEnvironment
import org.jetbrains.compose.resources.stringResource

/*
 * A tool call, and the background shell job it may actually be.
 *
 * `ToolRow` in Timeline.tsx dispatches on `item.job` first: a background shell is *one row with its
 * own live state*, not a tool call plus a wait, and it keeps ticking after the turn that started
 * it. Everything else is the regular tool row: the kind's icon, the title, `path:line` chips,
 * added/removed counts, images, and the payload behind one expansion.
 */

@Composable
internal fun ToolRow(
    item: TimelineItem.Tool,
    root: String?,
    stale: Boolean,
    onOpenFile: (String, Int?) -> Unit,
) {
    val job = item.job
    if (job != null) {
        JobRow(job, root, onOpenFile)
        return
    }
    if (isAgentCallToolItem(item)) {
        AgentCallCard(item = item, stale = stale)
        return
    }
    RegularToolRow(item, root, stale, onOpenFile)
}

/** Shared 4-slot tool row content: fixed-width monospace verb + left-dark primary + right-muted secondary. */
@Composable
internal fun ToolRowHeaderContent(
    row: ToolRowPresentation,
    secondaryOverride: String? = null,
) {
    val colors = TimelineTheme.colors
    val type = TimelineTheme.type
    val secondary = secondaryOverride ?: row.secondary
    val objectText = remember(row.prefix, row.primary, row.primaryKind, secondary, colors.fg2, colors.fg4, type.codeSmall, type.bodySmall) {
        buildAnnotatedString {
            if (!row.prefix.isNullOrEmpty()) {
                withStyle(type.codeSmall.toSpanStyle().copy(color = colors.fg4)) {
                    append(row.prefix)
                    append(" ")
                }
            }
            when (row.primaryKind) {
                "path" -> {
                    val (name, _) = splitToolPath(row.primary)
                    withStyle(type.codeSmall.toSpanStyle().copy(color = colors.fg2)) {
                        append(name)
                    }
                }
                "prose" -> {
                    withStyle(type.bodySmall.toSpanStyle().copy(color = colors.fg2)) {
                        append(row.primary)
                    }
                }
                else -> {
                    withStyle(type.codeSmall.toSpanStyle().copy(color = colors.fg2)) {
                        append(row.primary)
                    }
                }
            }
            if (!secondary.isNullOrEmpty()) {
                withStyle(type.codeSmall.toSpanStyle().copy(color = colors.fg4)) {
                    append("  ")
                    append(secondary)
                }
            }
        }
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = row.verb,
            style = type.codeSmall.copy(fontWeight = FontWeight.Medium),
            color = colors.fg3,
            maxLines = 1,
            softWrap = false,
            modifier = Modifier.widthIn(min = 36.dp),
        )
        Text(
            text = objectText,
            style = if (row.primaryKind == "prose") type.bodySmall else type.codeSmall,
            color = colors.fg2,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
        )
    }
}

private fun hasToolMeta(
    row: ToolRowPresentation,
    mergedCount: Int,
    showDiffStats: Boolean,
    added: Int,
    removed: Int,
    files: Int,
    outcome: Boolean?,
): Boolean {
    val isMerged = mergedCount > 1
    return (!isMerged && (row.lineRange != null || row.lineCount != null)) ||
        (row.extraFiles ?: 0) > 0 ||
        (row.extraCommands ?: 0) > 0 ||
        isMerged ||
        outcome != null ||
        (showDiffStats && (added > 0 || removed > 0 || (files > 1 && row.extraFiles == null)))
}

@Composable
internal fun ToolMetaBadges(
    row: ToolRowPresentation,
    mergedCount: Int = 1,
    showDiffStats: Boolean = false,
    added: Int = 0,
    removed: Int = 0,
    files: Int = 0,
    outcome: Boolean? = null,
) {
    val colors = TimelineTheme.colors
    val type = TimelineTheme.type
    val isMerged = mergedCount > 1
    val extraFiles = row.extraFiles ?: 0
    val extraCommands = row.extraCommands ?: 0
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (!isMerged) {
            row.lineRange?.let { range ->
                Text(range, style = type.codeSmall, color = colors.fg4, maxLines = 1, softWrap = false)
            }
            row.lineCount?.let { count ->
                Text(stringResource(Res.string.timeline_tool_lines, count), style = type.caption, color = colors.fg4, maxLines = 1, softWrap = false)
            }
        }
        if (extraFiles > 0) {
            Text("+$extraFiles", style = type.codeSmall, color = colors.fg4, maxLines = 1, softWrap = false)
        }
        if (extraCommands > 0) {
            Text("+$extraCommands", style = type.codeSmall, color = colors.fg4, maxLines = 1, softWrap = false)
        }
        if (isMerged) {
            Text("×$mergedCount", style = type.codeSmall.copy(fontWeight = FontWeight.Medium), color = colors.fg3, maxLines = 1, softWrap = false)
        }
        if (showDiffStats) {
            if (files > 1 && row.extraFiles == null) {
                Text(stringResource(Res.string.timeline_file_count, files), style = type.caption, color = colors.fg3, maxLines = 1, softWrap = false)
            }
            if (added > 0) {
                Text("+$added", style = type.codeSmall, color = colors.success, maxLines = 1, softWrap = false)
            }
            if (removed > 0) {
                Text("−$removed", style = type.codeSmall, color = colors.danger, maxLines = 1, softWrap = false)
            }
        }
        if (outcome != null) {
            RowOutcome(outcome)
        }
    }
}

/** A background shell. Driven by the job's live state, not by the tool call that launched it. */
@Composable
internal fun JobRow(job: NativeJob, root: String?, onOpenFile: (String, Int?) -> Unit) {
    val colors = TimelineTheme.colors
    val type = TimelineTheme.type
    var open by rememberSaveable(job.toolCallId) { mutableStateOf(false) }
    val running = job.status == NativeJobStatus.RUNNING
    val failed = job.status == NativeJobStatus.FAILED
    val unknown = job.status == NativeJobStatus.UNKNOWN
    val row = remember(job.title, job.command, root) { jobRowPresentation(job, root) }
    val outcome = if (unknown) false else null
    val hasMeta = hasToolMeta(row, mergedCount = 1, showDiffStats = false, added = 0, removed = 0, files = 0, outcome = outcome)

    val visibility = riffet.ui.theme.rememberVisualWorkVisibility()
    val now = rememberTickingNow(running && open, visible = visibility.visible)
    val startedAt = instantMillis(job.startedAt)
    val elapsedMs = maxOf(
        job.runningMs ?: 0L,
        if (running && startedAt != null) (now - startedAt).coerceAtLeast(0L) else 0L,
    )
    val elapsed = if (elapsedMs / 1_000L <= 0L) null else formatDurationMs(elapsedMs)

    TimelineDisclosure(
        modifier = Modifier.visualWorkVisibility(visibility),
        open = open,
        onToggle = { open = !open },
        danger = failed,
        leading = { RunningMark(running) { ToolIcon(toolIcon(row.icon), tint = if (failed) colors.danger else colors.fg4) } },
        title = { ToolRowHeaderContent(row) },
        inline = if (hasMeta) {
            { ToolMetaBadges(row, outcome = outcome) }
        } else null,
    ) {
        if (job.title.trim() != job.command.trim()) Text(job.title, style = type.label, color = colors.fg2)
        if (job.command.isNotBlank()) CodeBlock(job.command, prefix = "\$ ", foreground = colors.fg)
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            formatDateTime(job.startedAt)?.let { Text(it, style = type.caption, color = colors.fg3) }
            elapsed?.let { Text(it, style = type.caption, color = colors.fg3) }
        }
        val output = job.output
        if (!output.isNullOrEmpty()) {
            CodeBlock(output, maxHeight = 384.dp)
        } else {
            Text(
                text = if (running) stringResource(Res.string.timeline_output_pending) else stringResource(Res.string.timeline_no_output),
                style = type.caption,
                color = colors.fg3,
            )
        }
        Row(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            val id = job.id
            if (id != null) Chip("shell $id", mono = true)
            val exitCode = job.exitCode
            if (exitCode != null && exitCode != 0L) {
                Text("exit $exitCode", style = type.caption, color = colors.fg3)
            }
            val matched = job.matched
            if (matched != null) {
                Text(
                    text = stringResource(Res.string.timeline_matched, matched),
                    style = type.caption,
                    color = colors.fg3,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (job.truncated == true) {
                Text(stringResource(Res.string.timeline_output_truncated), style = type.caption, color = colors.fg3)
            }
            val outputPath = job.outputPath
            if (outputPath != null) {
                Text(
                    text = stringResource(Res.string.timeline_view_full_log),
                    style = type.caption,
                    color = colors.fg3,
                    modifier = Modifier.clickable(role = Role.Button) { onOpenFile(outputPath, null) },
                )
            }
        }
    }
}

/**
 * Opens a subagent's own transcript, provided by the session screen.
 *
 * Null inside a child page (a nested subagent is not listed yet) and outside a session, and a row
 * with no handler behaves exactly as it always did.
 */
internal val LocalSubagentOpen = staticCompositionLocalOf<((toolCallId: String, name: String) -> Unit)?> { null }

/**
 * Rows the server sent cut to its sync budget (`truncated`), by key, and how to fetch one whole. A
 * cut Edit keeps only the start of its old text and none of the new, so it would read as a deletion;
 * opening the row fetches the full one, as the web's 加载全部 does.
 */
internal class TruncatedRows(val keys: State<Map<String, Long>>, val hold: suspend (key: String) -> Unit)

internal val LocalTruncatedRows = staticCompositionLocalOf<TruncatedRows?> { null }

/**
 * Per-timeline bounded LRU cache of `toolView(event.base, root)` and its `toolDiffStats`, so
 * scrolling back and forth across recycled `LazyColumn` tool rows hits O(1) memory instead of
 * re-parsing tool JSON on the main thread.
 */
internal class ToolViewCache(private val maxEntries: Int = 256) {
    private data class Key(val event: riffet.core.ProjectedEvent, val root: String?)
    private var cachedEnvironment: Any? = null
    private val map = LinkedHashMap<Key, Pair<ToolView, riffet.core.ToolDiffStats?>>()

    fun getOrPut(event: riffet.core.ProjectedEvent, root: String?, environment: Any?): Pair<ToolView, riffet.core.ToolDiffStats?> {
        if (cachedEnvironment != environment) {
            map.clear()
            cachedEnvironment = environment
        }
        val key = Key(event, root)
        map.remove(key)?.let { hit ->
            map[key] = hit
            return hit
        }
        val view = toolView(event.base, root)
        val entry = view to toolDiffStats(view)
        map[key] = entry
        while (map.size > maxEntries) {
            val oldest = map.keys.firstOrNull() ?: break
            map.remove(oldest)
        }
        return entry
    }
}

internal val LocalToolViewCache = compositionLocalOf<ToolViewCache?> { null }

/** Wait for idle only on entry. Scrolling must not evict a full result still on screen. */
@Composable
private fun HoldToolDetail(key: String, rows: TruncatedRows) {
    val list = LocalTimelineList.current
    val entry = LocalTimelineEntryKey.current
    val settled = LocalListSettled.current
    val active = visualWorkActive()
    val visible by remember(list, entry) {
        derivedStateOf { list == null || entry == null || list.layoutInfo.visibleItemsInfo.any { it.key == entry } }
    }
    if (active && visible) {
        LaunchedEffect(key, rows, settled) {
            snapshotFlow { settled.value }.first { it }
            rows.hold(key)
        }
    }
}

@Composable
private fun RegularToolRow(
    item: TimelineItem.Tool,
    root: String?,
    stale: Boolean,
    onOpenFile: (String, Int?) -> Unit,
) {
    val colors = TimelineTheme.colors
    val type = TimelineTheme.type
    val environment = rememberResourceEnvironment()
    val cache = LocalToolViewCache.current
    // `toolView` reads the raw event, and `TimelineItem.event` is the projected wrapper around it.
    val (view, stats) = remember(item.event, root, environment, cache) {
        cache?.getOrPut(item.event, root, environment) ?: toolView(item.event.base, root).let { it to toolDiffStats(it) }
    }

    val activity = currentToolActivity(item)
    val actions = LocalActivityActions.current
    var open by rememberSaveable { mutableStateOf(false) }
    val truncated = LocalTruncatedRows.current
    if (open && truncated != null) HoldToolDetail(item.key, truncated)
    // The clock only reads in the open detail; the folded row shows no time.
    val visibility = riffet.ui.theme.rememberVisualWorkVisibility()
    val now = rememberTickingNow(active = activity?.status?.active == true && open, visible = visibility.visible)
    val activityState = activity?.let { activityView(it, stopping = actions?.stopping?.contains(it.id) == true, nowMillis = now) }
    val child = item.subagent
    // A child with no turn markers yet has no status: only its running flag is known, and a stopped
    // one falls through to the activity and then the call itself, which may say it failed.
    val liveStatus = child?.status?.takeUnless { it.wire.isEmpty() }?.wire
        ?: child?.takeIf { it.running }?.let { "running" }
        ?: activity?.status?.takeUnless { it.wire == "unknown" }?.wire
    val status = liveStatus ?: view.status
    val active = status in activeToolStates || status == "running" || status == "stopping"
    val running = active && (liveStatus != null || !stale)
    val dangling = active && !running
    val failed = status == "failed" || (activity != null && activityFailed(activity))
    var confirming by remember { mutableStateOf(false) }
    // Failures are conveyed by the danger-tinted icon alone; only an unfinished call needs a word.
    val outcome = when {
        activity?.kind == NativeActivityKind.BACKGROUND_TASK -> backgroundOutcome(activity)?.takeIf { !it }
        dangling -> false
        else -> null
    }
    val stopping = running && (activityState?.stopping == true || liveStatus == "stopping")
    val stoppable = activity?.takeIf { activityState?.canStop == true && actions != null }

    val isCommand = isCommandTitle(view.title, view.command)
    fun meaningful(value: String?): String? = value?.trim()?.takeIf { it.isNotEmpty() }?.takeUnless {
        it.lowercase().filterNot { char -> char == '-' || char == '_' || char.isWhitespace() } in setOf("generalpurpose", "subagent")
    }
    val subagent = item.event.data["subagent"] as? JsonObject
    val subagentType = meaningful(child?.subagentType ?: jsonText(subagent?.get("type")))
    // Named as `toolPresentation` names it, so every client and the subagent list agree.
    val title = if (view.kind == "agent") meaningful(jsonText(subagent?.get("description")))
        ?: meaningful(child?.title)
        ?: meaningful(jsonText(subagent?.get("prompt"))?.lineSequence()?.firstOrNull { it.isNotBlank() }?.trim())
        ?: subagentType
        ?: meaningful(view.title) ?: L10n.uiText("subagent.title") else view.title
    // A Task row is a conversation of its own: tapping it opens that page rather than unfolding the
    // call's arguments, which is what the web does and what the prompt now has a home for (the page
    // opens on it). Anything else unfolds as before.
    val subagentOpen = LocalSubagentOpen.current
    val opensPage = view.kind == "agent" && subagentOpen != null
    val prologueSkip = LocalRunPrologueSkip.current

    val row = remember(item.event, activity?.kind, activity?.title, activity?.task?.command, view.kind, view.command, title, subagentType, isCommand, root, environment, prologueSkip) {
        when {
            view.kind == "agent" -> ToolRowPresentation(
                icon = "agent",
                verb = "Agent",
                primary = title,
                primaryKind = "prose",
                secondary = subagentType?.takeIf { it != title },
            )
            activity?.kind == NativeActivityKind.BACKGROUND_TASK -> describeJobRow(
                title = if (isCommand) activity.title else title,
                command = view.command ?: activity.task?.command,
                root = root,
            )
            else -> describeToolRow(item.event.data, L10n.uiText("core.tool.call"), root, prologueSkip)
        }
    }
    val showDiffStats = !failed && !dangling && stats != null && truncated?.keys?.value?.containsKey(item.key) != true && (stats.added > 0 || stats.removed > 0 || stats.files > 1)
    val hasMeta = hasToolMeta(
        row = row,
        mergedCount = 1,
        showDiffStats = showDiffStats,
        added = stats?.added ?: 0,
        removed = stats?.removed ?: 0,
        files = stats?.files ?: 0,
        outcome = outcome,
    )

    val images = remember(view, failed) {
        if (failed) emptyList() else view.contents.mapNotNull { entry ->
            (entry["content"] as? JsonObject)?.takeIf { jsonText(it["type"]) == "image" }
        }
    }

    Column(Modifier.visualWorkVisibility(visibility).fillMaxWidth()) {
        TimelineDisclosure(
            // A page, not a fold: the chevron stays pointing right and nothing rotates under the
            // reader's finger.
            open = if (opensPage) false else open,
            onToggle = {
                if (opensPage && subagentOpen != null) {
                    val laneId = item.subagent?.lane?.removePrefix("sub:")?.takeIf { it.isNotEmpty() }
                        ?: view.id.removePrefix("subagent-activity:")
                    subagentOpen(laneId, title)
                } else open = !open
            },
            danger = failed,
            leading = { RunningMark(running) { ToolIcon(toolIcon(row.icon), tint = if (failed) colors.danger else colors.fg4) } },
            title = { ToolRowHeaderContent(row) },
            // Metadata, diff counts, and unexpected outcomes follow the object ahead of the chevron.
            inline = if (hasMeta) {
                {
                    ToolMetaBadges(
                        row = row,
                        showDiffStats = showDiffStats,
                        added = stats?.added ?: 0,
                        removed = stats?.removed ?: 0,
                        files = stats?.files ?: 0,
                        outcome = outcome,
                    )
                }
            } else null,
            // Only what is still going or can be acted on keeps the right edge.
            status = if (stopping || stoppable != null) {
                {
                    if (stopping) StoppingLabel()
                    if (stoppable != null) {
                        TimelineStopAction {
                            if (activityState?.stopWarning != null) confirming = true else actions?.onStop(stoppable.id)
                        }
                    }
                }
            } else null,
        ) {
            if (activity?.kind == NativeActivityKind.BACKGROUND_TASK) {
                activityState?.stats?.let { Text(it, style = type.caption, color = colors.fg3) }
                formatDateTime(activity.endedAt ?: activity.startedAt)?.let { Text(it, style = type.caption, color = colors.fg3) }
            }
            if (truncated?.keys?.value?.containsKey(item.key) == true) {
                Text(stringResource(Res.string.timeline_output_truncated), style = type.caption, color = colors.fg3)
            } else ToolContents(view, root, item.event.sessionId, onOpenFile)
        }
        // A screenshot is the point of the call, so a folded row still shows it (the web's `ml-6`).
        if (images.isNotEmpty() && !open) {
            Column(
                verticalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.padding(start = 24.dp, bottom = 6.dp),
            ) {
                images.forEach { ToolImage(it, root, item.event.sessionId, maxHeight = 192.dp) }
            }
        }
    }
    if (confirming && activity != null && actions != null) StopConfirmation(activityState?.stopWarning, onConfirm = { confirming = false; actions.onStop(activity.id) }, onDismiss = { confirming = false })
}

/** Adjacent tool calls sharing the same `mergeKey`, collapsed into one `×N` row. */
@Composable
internal fun MergedToolRow(
    group: ToolRunGroupEntry.Merged,
    open: Boolean,
    onToggle: () -> Unit,
) {
    val colors = TimelineTheme.colors
    val secondary = group.presentation.mergedSecondary ?: group.presentation.secondary

    TimelineDisclosure(
        open = open,
        onToggle = onToggle,
        hasBody = false,
        danger = group.failed,
        leading = { RunningMark(group.running) { ToolIcon(toolIcon(group.presentation.icon), tint = if (group.failed) colors.danger else colors.fg4) } },
        title = { ToolRowHeaderContent(group.presentation, secondaryOverride = secondary) },
        inline = {
            ToolMetaBadges(
                row = group.presentation,
                mergedCount = group.items.size,
                showDiffStats = group.showsDiffStats,
                added = group.added,
                removed = group.removed,
                files = group.files,
            )
        },
    ) {}
}

/** A merged group only expands truncated output for members that are actually visible. */
@Composable
internal fun MergedToolDetail(
    item: TimelineItem.Tool,
    index: Int,
    root: String?,
    onOpenFile: (String, Int?) -> Unit,
) {
    val truncated = LocalTruncatedRows.current
    if (truncated != null) HoldToolDetail(item.key, truncated)
    val environment = rememberResourceEnvironment()
    val view = remember(item.event, root, environment) { toolView(item.event.base, root) }
    val colors = TimelineTheme.colors
    val type = TimelineTheme.type
    NestedDetail(first = index == 0, last = false) {
        if (index > 0) HorizontalDivider(color = colors.line)
        Text("#${index + 1}", style = type.codeSmall, color = colors.fg4, maxLines = 1)
        if (truncated?.keys?.value?.containsKey(item.key) == true) {
            Text(stringResource(Res.string.timeline_output_truncated), style = type.caption, color = colors.fg3)
        } else ToolContents(view, root, item.event.sessionId, onOpenFile)
    }
}

/** The web's `toolIcons` table, falling back to its wrench. */
internal fun toolIcon(kind: String): ImageVector = when (kind) {
    "read" -> RiffetIcons.FileText
    "edit" -> RiffetIcons.FilePenLine
    "delete" -> RiffetIcons.Trash
    "move" -> RiffetIcons.ArrowRightLeft
    "search" -> RiffetIcons.Search
    "execute" -> RiffetIcons.SquareTerminal
    "git" -> RiffetIcons.Branch
    "think" -> RiffetIcons.Brain
    "fetch" -> RiffetIcons.Globe
    "switch_mode" -> RiffetIcons.Repeat
    "image" -> RiffetIcons.Image
    "agent" -> RiffetIcons.Bot
    "skill" -> RiffetIcons.Zap
    "message" -> RiffetIcons.Send
    "question" -> RiffetIcons.MessageQuestion
    "goal" -> RiffetIcons.Target
    "plan" -> RiffetIcons.ListTodo
    else -> RiffetIcons.Wrench
}

@Composable
internal fun ToolIcon(icon: ImageVector, tint: Color = TimelineTheme.colors.fg4) {
    Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(14.dp))
}

/** Classify a tool image into the right [ImageSource]: session blobs travel as relative `/api/...` paths in [dataUrl]. */
internal fun toolImageSource(
    snapshotPath: String?,
    path: String?,
    dataUrl: String?,
    projectId: String?,
): ImageSource? = when {
    snapshotPath != null -> ImageSource.ServerPath(snapshotPath)
    path != null && projectId != null -> ImageSource.ProjectFile(projectId, path)
    dataUrl != null -> when {
        dataUrl.startsWith("/api/") -> ImageSource.ServerPath(dataUrl)
        dataUrl.startsWith("data:", ignoreCase = true) -> ImageSource.DataUrl(dataUrl)
        dataUrl.startsWith("http://", ignoreCase = true) || dataUrl.startsWith("https://", ignoreCase = true) -> ImageSource.Web(dataUrl)
        else -> ImageSource.DataUrl(dataUrl)
    }
    else -> null
}

/**
 * The web's `ToolImage`: a transcript snapshot, file path, or small inline image. A path outside a
 * project, or bytes left out upstream for size, get a one-line note instead.
 *
 * The reading of the entry — which fields name and size the picture, when there is nothing to draw
 * — is the shared [toolImage] model, so this row, the web and the Swift client say the same thing.
 */
@Composable
private fun ToolImage(content: JsonObject, root: String?, sessionId: String, maxHeight: Dp = 448.dp) {
    rememberResourceEnvironment()
    val colors = TimelineTheme.colors
    val files = LocalFileAccess.current
    val image = toolImage(content, root) ?: return
    val caption = image.caption
    val placeholder = image.placeholder
    val path = image.path
    val dataUrl = image.dataUrl
    val snapshotPath = image.snapshotPath(sessionId)
    val source = toolImageSource(snapshotPath, path, dataUrl, files?.projectId)
    if (source != null) {
        val knownAspect = image.width?.takeIf { it > 0 }?.let { width ->
            image.height?.takeIf { it > 0 }?.let { height -> width.toFloat() / height.toFloat() }
        }
        FlexibleImage(
            source = source,
            label = caption,
            maxHeight = maxHeight,
            detail = image.mimeType,
            initialAspectRatio = knownAspect,
            dimensions = imageDimensions(image.width?.toLong(), image.height?.toLong()),
            bytes = image.bytes,
            onDownload = if (snapshotPath == null && path != null && files?.canDownload == true) ({ files.download(path) }) else null,
        )
        return
    }
    if (path == null && !image.omitted) return
    Row(verticalAlignment = Alignment.CenterVertically) {
        Icon(RiffetIcons.Image, contentDescription = null, tint = colors.fg3, modifier = Modifier.size(14.dp))
        Spacer(Modifier.width(6.dp))
        Text(
            text = if (path != null) stringResource(Res.string.timeline_image_with_caption, caption) else placeholder,
            style = TimelineTheme.type.caption,
            color = colors.fg3,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ToolContents(
    view: ToolView,
    root: String?,
    sessionId: String,
    onOpenFile: (String, Int?) -> Unit,
) {
    val colors = TimelineTheme.colors
    val type = TimelineTheme.type
    view.command?.let { command ->
        CodeBlock(
            text = command,
            prefix = "\$ ",
            textStyle = type.codeSmall,
            foreground = colors.fg,
        )
    }

    // A diff header already carries the path with open/copy/download; a bare chip for it is noise.
    val diffPaths = view.contents
        .filter { jsonText(it["type"]) == "diff" }
        .mapNotNull { item -> jsonText(item["path"])?.let { stripRoot(it, root) } }
        .toSet()
    val locations = view.locations.filterNot { it.line == null && it.path in diffPaths }
    if (locations.isNotEmpty()) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            locations.forEach { location ->
                PathChip(location.path, location.line, onOpenFile)
            }
        }
    }

    // A file's diffs are one card, where the first of them is.
    val files = remember(view.contents) { fileDiffs(view.contents).toMap() }
    view.contents.forEachIndexed { index, item ->
        val file = files[index]
        when {
            file != null -> DiffBlock(file.path?.let { stripRoot(it, root) }, file, onOpenFile)
            jsonText(item["type"]) != "diff" -> ToolContentBlock(item, root, sessionId, onOpenFile)
        }
    }

    val nothingToShow = view.command == null &&
        view.locations.isEmpty() &&
        view.contents.none { renderableContent(it) }
    if (nothingToShow) {
        Text(stringResource(Res.string.timeline_no_more_details), style = type.caption, color = colors.fg3)
    }
}

/** Whether a `content` entry produces anything on screen. Mirrors the web's `filter(Boolean)`. */
private fun renderableContent(item: JsonObject): Boolean = when (jsonText(item["type"])) {
    "question_answer", "diff", "terminal" -> true
    else -> when (jsonText((item["content"] as? JsonObject)?.get("type"))) {
        "text", "image" -> true
        else -> false
    }
}

@Composable
private fun ToolContentBlock(
    item: JsonObject,
    root: String?,
    sessionId: String,
    onOpenFile: (String, Int?) -> Unit,
) {
    val colors = TimelineTheme.colors
    val type = TimelineTheme.type
    when (jsonText(item["type"])) {
        "question_answer" -> {
            val question = jsonText(item["question"])
            val answers = (item["answers"] as? JsonArray)?.mapNotNull { jsonText(it) }.orEmpty()
            val options = (item["options"] as? JsonArray)?.mapNotNull { jsonText(it) }.orEmpty()
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                if (question != null) {
                    Text(question, style = type.label, color = colors.fg3)
                }
                if (options.isNotEmpty()) {
                    Text(
                        stringResource(
                            Res.string.timeline_options,
                            options.joinToString(stringResource(Res.string.timeline_list_separator)),
                        ),
                        style = type.caption,
                        color = colors.fg3,
                    )
                }
                Text(
                    text = answers.joinToString(stringResource(Res.string.timeline_list_separator)).ifEmpty { stringResource(Res.string.timeline_skipped) },
                    style = type.label,
                    color = colors.fg,
                )
            }
        }

        "terminal" -> Text(
            text = stringResource(Res.string.timeline_terminal_output, jsonText(item["terminalId"]).orEmpty()),
            style = type.caption,
            color = colors.fg3,
        )

        else -> {
            val content = item["content"] as? JsonObject
            when (jsonText(content?.get("type"))) {
                "text" -> jsonText(content?.get("text"))?.let { text ->
                    CodeBlock(text)
                }

                "image" -> if (content != null) ToolImage(content, root, sessionId)

                else -> Unit
            }
        }
    }
}
