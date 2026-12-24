package riffet.ui.home

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.Project
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.RiffetSearchField
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.pickers.LocalPickerHost
import riffet.ui.pickers.OptionRow
import riffet.ui.pickers.PickerPage
import riffet.ui.pickers.PickerSheetFrame
import riffet.ui.pickers.PickerAnchor
import riffet.ui.pickers.SheetInset
import riffet_mobile.shared.generated.resources.*

/** Past this many directories the sheet leads with a search field. */
private const val SearchThreshold = 8

/**
 * A directory needs its path only to tell names apart or explain a path match.
 * Worktrees stay out of it unless one is the current choice, nested under its origin. Shared by the home's directory row,
 * a member's project and the first-run setup; the session list's project scope is [riffet.ui.sessionlist.ProjectScopeSheet].
 *
 * @param onChooseDirectory runs once the sheet has slid away, so the directory browser it opens does
 *   not stack on top of this one.
 */
@Composable
internal fun ProjectPickerSheet(
    projects: List<Project>,
    selectedId: String?,
    onSelect: (Project?) -> Unit,
    onDismiss: () -> Unit,
    onChooseDirectory: (() -> Unit)? = null,
    onSelectProjectless: (() -> Unit)? = null,
    projectlessSelected: Boolean = false,
    anchor: PickerAnchor? = null,
) {
    var browse by remember { mutableStateOf(false) }
    PickerSheetFrame(onDismiss = { onDismiss(); if (browse) onChooseDirectory?.invoke() }, anchor = anchor) {
        val host = LocalPickerHost.current
        val metrics = LocalInterfaceStyle.current.metrics
        val colors = LocalRiffetColors.current
        val typography = LocalRiffetTypography.current
        val searchable = projects.count { it.worktree == null } > SearchThreshold
        var query by remember { mutableStateOf("") }
        val needle = query.trim()
        // Worktrees are where sessions ran, not places to start one: only the current one is listed.
        val rows = remember(projects, selectedId) { directoryRows(projects).filter { (project, _) -> project.worktree == null || project.id == selectedId } }
        val hints = remember(rows) { projectDisambiguations(rows.map { it.first }) }
        val shown = remember(rows, needle) {
            if (needle.isEmpty()) rows else rows.filter { (project, _) ->
                project.name.contains(needle, ignoreCase = true) ||
                    project.worktree?.branch?.contains(needle, ignoreCase = true) == true ||
                    project.cwd.contains(needle, ignoreCase = true)
            }
        }
        fun pick(project: Project?) {
            onSelect(project)
            host?.dismiss?.invoke()
        }
        // A searchable list keeps its full height, so filtering does not shrink the sheet under the finger.
        PickerPage(title = stringResource(Res.string.session_projects), fullHeight = searchable) {
            if (searchable) RiffetSearchField(
                query = query,
                onQueryChange = { query = it },
                placeholder = stringResource(Res.string.session_search_projects),
                clearDescription = stringResource(Res.string.session_clear_search),
                modifier = Modifier
                    .padding(start = SheetInset, end = SheetInset, bottom = metrics.controlInset / 2)
                    .height(metrics.buttonHeight),
            )
            Column(
                Modifier
                    .fillMaxWidth()
                    .weight(1f, fill = searchable)
                    .verticalScroll(rememberScrollState())
                    .padding(bottom = metrics.sectionGap),
            ) {
                val hasTopActions = needle.isEmpty() && (onChooseDirectory != null || onSelectProjectless != null)
                if (onChooseDirectory != null && needle.isEmpty()) {
                    OptionRow(
                        label = stringResource(Res.string.session_choose_other_directory),
                        icon = RiffetIcons.FolderPlus,
                        selected = false,
                        tone = colors.accent,
                        onClick = { browse = true; host?.dismiss?.invoke() },
                    )
                }
                if (onSelectProjectless != null && needle.isEmpty()) {
                    OptionRow(
                        label = stringResource(Res.string.session_projectless_task),
                        icon = RiffetIcons.Message,
                        iconTint = colors.fg2,
                        selected = projectlessSelected,
                        onClick = { onSelectProjectless(); host?.dismiss?.invoke() },
                    )
                }
                if (hasTopActions && shown.isNotEmpty()) Separator()
                if (needle.isNotEmpty() && shown.isEmpty()) {
                    Text(
                        text = stringResource(Res.string.files_no_matches),
                        style = typography.bodySmall,
                        color = colors.fg3,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.fillMaxWidth().padding(horizontal = SheetInset, vertical = metrics.sectionGap),
                    )
                }
                shown.forEach { (project, nested) ->
                    val label = project.worktree?.branch?.takeIf { nested } ?: project.name
                    val pathMatch = needle.isNotEmpty() && !label.contains(needle, ignoreCase = true)
                    val description = if (pathMatch) directoryHint(project) else hints[project.id]
                    Box(if (nested && needle.isEmpty()) Modifier.padding(start = metrics.iconSlot) else Modifier) {
                        OptionRow(
                            label = label,
                            description = description,
                            descriptionOverflow = TextOverflow.StartEllipsis,
                            icon = if (nested) RiffetIcons.Branch else RiffetIcons.Folder,
                            iconTint = colors.fg3,
                            selected = project.id == selectedId,
                            match = needle.takeIf { it.isNotEmpty() },
                            onClick = { pick(project) },
                        )
                    }
                }
            }
        }
    }
}

/** Crisp hairline setting top actions apart from the project directory list, matching ProjectScopeSheet. */
@Composable
private fun Separator() {
    val metrics = LocalInterfaceStyle.current.metrics
    Box(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = SheetInset, vertical = metrics.controlInset / 2)
            .height(metrics.hairlineWidth)
            .background(LocalRiffetSurfaces.current.hairline),
    )
}

/** Origins in order, each followed by its worktrees; a worktree whose origin is gone lists on its own. */
internal fun directoryRows(projects: List<Project>): List<Pair<Project, Boolean>> {
    val ids = projects.mapTo(HashSet()) { it.id }
    val byOrigin = projects.filter { it.worktree != null && it.worktree!!.originProjectId in ids }.groupBy { it.worktree!!.originProjectId }
    val nestedIds = byOrigin.values.flatten().mapTo(HashSet()) { it.id }
    return buildList {
        projects.filter { it.id !in nestedIds }.forEach { project ->
            add(project to false)
            byOrigin[project.id]?.forEach { add(it to true) }
        }
    }
}

/**
 * A second line for each project whose name another one shares: the server when that alone tells
 * them apart (the same checkout on two linked servers), otherwise where it lives.
 */
internal fun projectDisambiguations(projects: List<Project>, serverNames: Map<String, String> = emptyMap()): Map<String, String> =
    projects.groupBy { it.name }.values.filter { it.size > 1 }.flatMap { same ->
        val servers = same.map { serverNames[it.id] }
        val byServer = servers.none { it == null } && servers.distinct().size == same.size
        same.mapNotNull { project ->
            val path = directoryHint(project).takeIf { project.cwd.isNotEmpty() }
            val line = if (byServer) serverNames[project.id] else listOfNotNull(serverNames[project.id], path).joinToString(" · ")
            line?.takeIf { it.isNotEmpty() }?.let { project.id to it }
        }
    }.toMap()

/**
 * Where a directory lives, without repeating its name: the parent folder when the last segment is
 * the project's name (the usual case), otherwise the whole path.
 */
private fun directoryHint(project: Project): String {
    val path = tildePath(project.cwd.trimEnd('/'))
    val leaf = path.substringAfterLast('/')
    return if (leaf == project.name && '/' in path) path.substringBeforeLast('/').ifEmpty { "/" } else path
}
