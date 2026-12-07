package riffet.ui.home

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import riffet.contracts.Project
import riffet.contracts.ServerInfo
import riffet.contracts.Session
import riffet.shared.DisplaySettings
import riffet.shared.RiffetApi
import riffet.ui.state.SessionListState
import riffet.shared.gitStatus
import riffet.shared.isAssistant
import riffet.ui.sessionlist.activityAt
import riffet.ui.sessionlist.disambiguations
import riffet.ui.sessionlist.isRunningSession
import riffet.ui.theme.placeHue
import riffet.ui.theme.placeVividness
import riffet.ui.timeline.instantMillis
import riffet.ui.timeline.platformNowMillis
import riffet.ui.timeline.platformUtcOffsetMillis

/*
 * 画面's projects (docs/design/system/mobile.md §9.13): one card per project, read from the session list the client
 * already has, and the device's own 「最近」 of up to [RecentPlaceLimit] projects the page swipes between.
 */

/** How many projects 「最近」 keeps: the page dots, one per project. */
internal const val RecentPlaceLimit = 7

/** The days the activity chart covers, today last. */
internal const val PlaceActivityDays = 14

/** One project as 画面 shows it. */
@Immutable
internal class PlaceCard(
    val project: Project,
    /** The server's name; null on a single-server setup. */
    val server: String?,
    /** Sessions running now. */
    val running: Int,
    /** The running sessions' agents, by backend id, oldest first. */
    val marks: List<String>,
    /** The latest activity of any of its sessions, epoch ms. */
    val latestAt: Long?,
    /** Sessions created on each of the last [PlaceActivityDays] local days, today last. */
    val daily: IntArray,
    val hue: Float,
    val vividness: Float,
    /** What tells it apart from a project of the same name (its server, else where it lives); null when the name is its own. */
    val second: String? = null,
) {
    val id: String get() = project.id
    val name: String get() = project.name
}

/** A server's group of the overview, after 「最近」. */
@Immutable
internal class PlaceGroup(val title: String?, val cards: List<PlaceCard>)

/** What 画面 needs from the page: the recent projects it swipes between and the overview's groups. */
@Immutable
internal class PlaceDeck(
    val recent: List<PlaceCard>,
    /** The selected project's card, also in [recent] unless it is somewhere else. */
    val selectedId: String?,
    val groups: List<PlaceGroup>,
    /** Branches the server reported, by project id; a worktree's own branch is on its project. */
    val branches: Map<String, String>,
    /** A swipe landed on a project: it is selected, 「最近」 keeps its order. */
    val onSwipe: (PlaceCard) -> Unit,
    /** The overview picked a project: it is selected and goes to the front of 「最近」. */
    val onPick: (PlaceCard) -> Unit,
)

/** The projects one can start a session in: no archived, assistant, system or worktree ones. */
internal fun placeProjects(projects: List<Project>): List<Project> =
    projects.filter { it.archivedAt == null && !it.isAssistant && it.system == null && it.worktree == null }

/**
 * A card for each of [projects]. A worktree's sessions count for the project it was made from, as the session
 * list's project scope counts them.
 */
internal fun placeCards(
    projects: List<Project>,
    allProjects: List<Project>,
    sessions: List<Session>,
    objectServers: Map<String, String>,
    servers: List<ServerInfo>,
    now: Long,
    utcOffset: (Long) -> Long,
): List<PlaceCard> {
    val origin = allProjects.mapNotNull { project -> project.worktree?.let { project.id to it.originProjectId } }.toMap()
    val byProject = sessions.groupBy { origin[it.projectId] ?: it.projectId }
    val selfId = servers.firstOrNull { it.self == true }?.id
    val names = servers.associate { it.id to it.name }
    val multi = servers.size > 1
    val serverNames = if (!multi) emptyMap() else projects.mapNotNull { project ->
        names[objectServers[project.id].orEmpty().ifEmpty { selfId.orEmpty() }]?.let { project.id to it }
    }.toMap()
    // Only where two share a name, as the session list's project panel does.
    val seconds = disambiguations(projects, serverNames)
    return projects.map { project ->
        val here = byProject[project.id].orEmpty()
        val running = here.filter { it.archivedAt == null && isRunningSession(it) }.sortedBy { it.createdAt }
        val latest = here.mapNotNull { instantMillis(activityAt(it)) }.maxOrNull()
        val serverId = objectServers[project.id].orEmpty().ifEmpty { selfId.orEmpty() }
        PlaceCard(
            project = project,
            server = if (multi) names[serverId] else null,
            running = running.size,
            marks = running.map { it.backendId?.name?.lowercase() ?: "cursor" },
            latestAt = latest,
            daily = dailyCreated(here.mapNotNull { instantMillis(it.createdAt) }, now, utcOffset),
            hue = placeHue(project.name),
            vividness = placeVividness(latest?.let { ((now - it).coerceAtLeast(0L) / DayMillis.toFloat()) }),
            second = seconds[project.id],
        )
    }
}

/** Sessions created on each of the last [days] local days, today last; older ones are left out. */
internal fun dailyCreated(createdAt: List<Long>, now: Long, utcOffset: (Long) -> Long, days: Int = PlaceActivityDays): IntArray {
    val counts = IntArray(days)
    val today = (now + utcOffset(now)).floorDiv(DayMillis)
    for (at in createdAt) {
        val back = today - (at + utcOffset(at)).floorDiv(DayMillis)
        if (back in 0 until days) counts[days - 1 - back.toInt()]++
    }
    return counts
}

/**
 * 「最近」 as the page shows it: the stored ids still listed, in their order, then the most recently active of
 * the rest until there are [RecentPlaceLimit].
 */
internal fun recentPlaces(stored: List<String>, cards: List<PlaceCard>): List<PlaceCard> {
    val byId = cards.associateBy { it.id }
    val kept = stored.mapNotNull { byId[it] }.distinctBy { it.id }.take(RecentPlaceLimit)
    if (kept.size >= RecentPlaceLimit) return kept
    val taken = kept.mapTo(HashSet()) { it.id }
    val rest = cards.filter { it.id !in taken }.sortedByDescending { it.latestAt ?: Long.MIN_VALUE }
    return kept + rest.take(RecentPlaceLimit - kept.size)
}

/**
 * The stored 「最近」 after [id] is selected: picked from the overview ([toFront]) it moves to the front; reached any
 * other way it joins the front only when it is not there yet, so a swipe never reorders the dots. [shown] is the
 * list as the page showed it, so the order the reader saw is the one kept.
 */
internal fun rememberRecentPlace(shown: List<String>, id: String, toFront: Boolean): List<String> = when {
    toFront -> (listOf(id) + shown.filter { it != id }).take(RecentPlaceLimit)
    id in shown -> shown.take(RecentPlaceLimit)
    else -> (listOf(id) + shown).take(RecentPlaceLimit)
}

private const val DayMillis = 86_400_000L

/**
 * 画面's deck for the session list [list], with [selected] the page's project (a worktree stands for its origin).
 * [onSelect] selects a project as the page does elsewhere. 「最近」 is this device's (`DisplaySettings.recentPlaces`):
 * written here only, when a project is selected; the branches are read once per project while the page is up.
 */
@Composable
internal fun rememberPlaceDeck(list: SessionListState, api: RiffetApi?, selected: Project?, serverName: String?, onSelect: (Project) -> Unit): PlaceDeck {
    val cards = remember(list.projects, list.sessions, list.objectServers, list.servers) {
        placeCards(placeProjects(list.projects), list.projects, list.sessions, list.objectServers, list.servers, platformNowMillis(), ::platformUtcOffsetMillis)
    }
    val stored = DisplaySettings.shared.recentPlaces
    val recent = remember(stored, cards) { recentPlaces(stored, cards) }
    val selectedId = selected?.let { it.worktree?.originProjectId ?: it.id }
    // Reached another way (the drawer, a project sheet, a first run): it joins 「最近」 unless it is there.
    LaunchedEffect(selectedId, cards) {
        val id = selectedId?.takeIf { id -> cards.any { it.id == id } } ?: return@LaunchedEffect
        DisplaySettings.shared.changeRecentPlaces(rememberRecentPlace(recent.map { it.id }, id, toFront = false))
    }
    var branches by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    // The branch under each recent name, read once per project (a worktree's own is on its project).
    // Keyed by the ids, not the cards: the cards change with every session-list update.
    val recentIds = remember(recent) { recent.map { it.id } }
    LaunchedEffect(api, recentIds) {
        for (id in recentIds) {
            if (id in branches || api == null) continue
            val server = list.objectServers[id].orEmpty().ifEmpty { null }
            try {
                branches = branches + (id to api.forServer(server).gitStatus(id).branch)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Throwable) {
                // Not a repository, or the server does not answer: the directory stands in.
            }
        }
    }
    val groups = remember(cards, list.servers, list.objectServers, serverName) {
        val selfId = list.servers.firstOrNull { it.self == true }?.id.orEmpty()
        val names = list.servers.associate { it.id to it.name }
        cards.groupBy { list.objectServers[it.id].orEmpty().ifEmpty { selfId } }.entries
            .sortedBy { (id, _) -> if (id == selfId) -1 else list.servers.indexOfFirst { it.id == id } }
            .map { (id, group) -> PlaceGroup(names[id] ?: serverName, group.sortedByDescending { it.latestAt ?: Long.MIN_VALUE }) }
    }
    return PlaceDeck(
        recent = recent,
        selectedId = selectedId,
        groups = groups,
        branches = branches,
        onSwipe = { onSelect(it.project) },
        onPick = { card ->
            DisplaySettings.shared.changeRecentPlaces(rememberRecentPlace(recent.map { it.id }, card.id, toFront = true))
            onSelect(card.project)
        },
    )
}
