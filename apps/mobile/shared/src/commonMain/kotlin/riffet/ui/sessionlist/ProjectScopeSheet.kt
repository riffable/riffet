package riffet.ui.sessionlist

import riffet.ui.pickers.PickerAnchor

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.Project
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.RiffetSearchField
import riffet.ui.home.directoryHint
import riffet.ui.pickers.LocalPickerHost
import riffet.ui.pickers.OptionRow
import riffet.ui.pickers.PickerPage
import riffet.ui.pickers.PickerSheetFrame
import riffet.ui.pickers.SectionLabel
import riffet.ui.pickers.SheetInset
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.timeline.instantMillis
import riffet_mobile.shared.generated.resources.*

/** Up to this many projects the sheet is one list by recency, without a search field or sections. */
private const val PlainListMax = 8

/** How many projects 最近 lists. */
private const val RecentCount = 5

/** One project as the session list's scope offers it, with what its listed sessions add up to. */
internal class ProjectScopeEntry(
    val project: Project,
    val sessions: Int,
    val running: Int,
    val waiting: Int,
    /** Newest conversation activity; null for a project without sessions. */
    val lastActivity: Long?,
)

/**
 * The scope's projects, newest activity first. [groups] are the list's own [visibleGroups]: archived
 * and team member sessions are already out and worktree sessions already count for their project,
 * so a project's figures are exactly what choosing it shows. A project without a listed session is
 * left out (there is nothing to narrow the list to) unless it is the current scope.
 */
internal fun projectScopeEntries(groups: List<ProjectGroup>, selectedId: String?): List<ProjectScopeEntry> =
    groups.filter { it.sessions.isNotEmpty() || it.project.id == selectedId }.map { group ->
        ProjectScopeEntry(
            project = group.project,
            sessions = group.sessions.size,
            running = group.sessions.count(::isRunningSession),
            waiting = group.sessions.count(::needsYou),
            lastActivity = group.sessions.maxOfOrNull { instantMillis(activityAt(it)) ?: 0L },
        )
    }.sortedByDescending { it.lastActivity ?: Long.MIN_VALUE }

/**
 * The session list's 项目 scope (mobile.md §2.5「项目范围」): 全部项目, then 最近 (the five with the
 * latest activity, each with its state now) and 全部 (every project by name, with its session
 * count). A few projects are one list by recency; a query is one list of matches by recency.
 * Rows are values: no icons, one line, the check in place of the figure on the current one.
 */
@Composable
internal fun ProjectScopeSheet(
    groups: List<ProjectGroup>,
    selectedId: String?,
    onSelect: (Project?) -> Unit,
    onDismiss: () -> Unit,
    now: Long,
    /** Project id → linked server label when projects from several servers are listed together. */
    serverNames: Map<String, String> = emptyMap(),
    anchor: PickerAnchor? = null,
    extras: (@Composable () -> Unit)? = null,
) {
    PickerSheetFrame(onDismiss = onDismiss, anchor = anchor) {
        val host = LocalPickerHost.current
        val metrics = LocalInterfaceStyle.current.metrics
        val entries = remember(groups, selectedId) { projectScopeEntries(groups, selectedId) }
        val sectioned = entries.size > PlainListMax
        val alphabetical = remember(entries) {
            entries.sortedWith(compareBy<ProjectScopeEntry> { it.project.name.lowercase() }.thenBy { it.project.name })
        }
        // A second line only where two rows would otherwise read the same.
        val seconds = remember(entries, serverNames) { disambiguations(entries.map { it.project }, serverNames) }
        var query by remember { mutableStateOf("") }
        val needle = query.trim()
        val matches = remember(entries, needle) {
            if (needle.isEmpty()) emptyList() else entries.filter { it.project.name.contains(needle, ignoreCase = true) }
        }
        fun pick(project: Project?) {
            onSelect(project)
            host?.dismiss?.invoke()
        }
        val recentLabel = stringResource(Res.string.session_projects_recent)
        val everyLabel = stringResource(Res.string.session_projects_every)
        val allLabel = stringResource(Res.string.session_all_projects)
        // A searchable list keeps its full height, so filtering does not shrink the sheet under the finger.
        PickerPage(title = stringResource(Res.string.session_projects), fullHeight = sectioned) {
            if (sectioned) RiffetSearchField(
                query = query,
                onQueryChange = { query = it },
                placeholder = stringResource(Res.string.session_search_projects),
                clearDescription = stringResource(Res.string.session_clear_search),
                // The field's edge on the rows' text line, as a page's search field: the sheet meets the screen's edges, so
                // a field reaching past that line would sit against the glass. A button's visible height keeps it quieter than the rows.
                modifier = Modifier.padding(start = SheetInset, end = SheetInset,
                    bottom = metrics.controlInset / 2).height(metrics.buttonHeight),
            )
            val row: LazyListScope.(String, List<ProjectScopeEntry>, Boolean) -> Unit = { section, shown, counts ->
                items(shown, key = { "$section:${it.project.id}" }) { entry ->
                    val state = if (counts) null else scopeState(entry, now)
                    OptionRow(
                        label = entry.project.name,
                        description = seconds[entry.project.id],
                        selected = entry.project.id == selectedId,
                        onClick = { pick(entry.project) },
                        value = if (counts) entry.sessions.takeIf { it > 0 }?.toString() else state?.first,
                        valueTone = state?.second,
                        match = needle.takeIf { it.isNotEmpty() },
                    )
                }
            }
            LazyColumn(
                modifier = Modifier.fillMaxWidth().weight(1f, fill = sectioned && anchor == null),
                contentPadding = PaddingValues(bottom = metrics.controlInset / 2),
            ) {
                when {
                    needle.isNotEmpty() -> row("match", matches, false)
                    else -> {
                        item(key = "all") { OptionRow(label = allLabel, selected = selectedId == null, onClick = { pick(null) }) }
                        if (anchor == null) item(key = "divider") { Divider() }
                        if (!sectioned) row("plain", entries, false)
                        else {
                            if (extras == null) {
                                item(key = "recent-label") { SectionLabel(recentLabel, strong = true) }
                                row("recent", entries.filter { it.lastActivity != null }.take(RecentCount), false)
                            }
                            item(key = "every-label") { SectionLabel(everyLabel, strong = true) }
                            row("every", alphabetical, true)
                        }
                    }
                }
                if (extras != null && needle.isEmpty()) item(key = "extras") { extras() }
            }
        }
    }
}

/** What a project is doing now: waiting on you (the one coloured state), running, else when it last moved. */
@Composable
private fun scopeState(entry: ProjectScopeEntry, now: Long): Pair<String, Color?>? {
    val colors = LocalRiffetColors.current
    return when {
        entry.waiting > 0 -> stringResource(Res.string.session_waiting_for_you) to colors.warning
        entry.running > 0 -> stringResource(Res.string.session_projects_running, entry.running) to null
        entry.lastActivity != null -> relativeTimeLabel(entry.lastActivity, now) to null
        else -> null
    }
}

/**
 * A second line for each project whose name another one shares: the server when that alone tells
 * them apart (the same checkout on two linked servers), otherwise where it lives.
 */
internal fun disambiguations(projects: List<Project>, serverNames: Map<String, String>): Map<String, String> =
    projects.groupBy { it.name }.values.filter { it.size > 1 }.flatMap { same ->
        val servers = same.map { serverNames[it.id] }
        val byServer = servers.none { it == null } && servers.distinct().size == same.size
        same.mapNotNull { project ->
            val path = directoryHint(project).takeIf { project.cwd.isNotEmpty() }
            val line = if (byServer) serverNames[project.id] else listOfNotNull(serverNames[project.id], path).joinToString(" · ")
            line?.takeIf { it.isNotEmpty() }?.let { project.id to it }
        }
    }.toMap()

/** Sets 全部项目 apart from the projects. */
@Composable
private fun Divider() {
    val metrics = LocalInterfaceStyle.current.metrics
    Box(Modifier.fillMaxWidth().padding(horizontal = SheetInset, vertical = metrics.controlInset / 3)
        .height(metrics.hairlineWidth).background(LocalRiffetSurfaces.current.hairline))
}
