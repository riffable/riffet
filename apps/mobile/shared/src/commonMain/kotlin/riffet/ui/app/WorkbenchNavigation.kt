package riffet.ui.app

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.jetbrains.compose.resources.getString
import riffet.contracts.AgentMember
import riffet.contracts.Project
import riffet.contracts.Session
import riffet.shared.AppPreferences
import riffet.shared.DisplaySettings
import riffet.shared.PreferenceKeys
import riffet.shared.archiveTeamMember
import riffet.shared.deleteTeamMember
import riffet.shared.isAssistant
import riffet.shared.reportAssistantContext
import riffet.shared.setTeamMemberPinned
import riffet.ui.assistant.AssistantSetup
import riffet.ui.assistant.AssistantSheet
import riffet.ui.composer.LocalComposerDrafts
import riffet.ui.home.HOME_DRAFT_ID
import riffet.ui.page.RegisterPageBackTarget
import riffet.ui.sessionlist.visibleGroups
import riffet.ui.state.SessionListPresentation
import riffet.ui.state.SessionStore
import riffet.ui.team.MemberPaneEntries
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.app_operation_failed

/** Restoration and persistence belong to this mounted workbench. They survive window stop/start. */
@Composable
internal fun RestoreWorkbenchNavigation(
    navigation: RiffetNavigation,
    store: SessionStore,
    prepared: SessionListPresentation,
    preferences: AppPreferences,
) {
    val list = prepared.list
    // A launch opens the tab chosen in 设置 (新会话 until then); the tab picked since stays for the run.
    if (!navigation.tabRestored) {
        navigation.tabRestored = true
        navigation.tab = homeTab(DisplaySettings.shared.launchTab)
    }

    // Reopen where the reader left off (the web's persisted `KEYS.session`), once the list is in.
    LaunchedEffect(list.loaded) {
        if (!list.loaded || navigation.restored || store.unauthenticated.value) return@LaunchedEffect
        navigation.restored = true
        if (navigation.session != null || navigation.requested != null || navigation.pages.canPop) return@LaunchedEffect
        // The last conversation belongs to 任务; a launch on another tab stays there.
        if (navigation.tab != HomeTab.TASKS) return@LaunchedEffect
        val last = preferences.string(PreferenceKeys.SESSION)?.let(prepared::sessionById)
        if (last != null) {
            store.select(last)
            navigation.open(last)
        }
    }
    val sessionId = navigation.session?.id
    LaunchedEffect(sessionId) {
        if (navigation.focus?.sessionId != sessionId) navigation.focus = null
        if (navigation.restored && navigation.session?.id == sessionId) preferences.setString(PreferenceKeys.SESSION, sessionId)
    }

    // A scope whose project left a confirmed server list falls back to every project; a missing
    // project in the device copy or a failed read is not an authoritative removal.
    val current = navigation.scope
    if (current != null && list.loaded && !list.loading && list.cachedAt == null && list.error == null) {
        LaunchedEffect(current, list.projects, list.sessions) {
            val exists = withContext(Dispatchers.Default) {
                visibleGroups(list.projects, list.sessions, "", false).any { it.project.id == current }
            }
            if (!exists && navigation.scope == current) navigation.scope = null
        }
    }
}

/** A link waiting for a missing session retries only while that exact request is pending. */
@Composable
internal fun ResolveWorkbenchRequest(
    navigation: RiffetNavigation,
    store: SessionStore,
    prepared: SessionListPresentation,
    switchMember: (AgentMember, String?) -> Unit,
    openSession: (Session) -> Unit,
) {
    val requested = navigation.requested
    if (requested !is StartRequest && requested !is SessionRequest) return
    val drafts = LocalComposerDrafts.current
    LaunchedEffect(requested, prepared) {
        if (requested !== navigation.requested || store.unauthenticated.value) return@LaunchedEffect
        when (requested) {
            is SessionRequest -> navigation.openRequestedSession(requested, prepared, switchMember, openSession)
            is StartRequest -> {
                navigation.restored = true
                navigation.openStart()
                if (!requested.text.isNullOrBlank()) navigation.linkDraft = drafts?.forPrompt(HOME_DRAFT_ID, requested.text)
            }
            is FavoriteRequest, is LaunchRequest -> Unit // Waiting for the directory or host.
        }
    }
}

/** Isolated tab-back registration so flipping off/on TASKS does not recompose Workbench root. */
@Composable
internal fun RegisterTabBackTarget(navigation: RiffetNavigation, target: TabBackTarget) {
    val offTasks by remember(navigation) { derivedStateOf { navigation.tab != HomeTab.TASKS } }
    RegisterPageBackTarget(target, enabled = offTasks)
}

/** Isolated tab-chrome wrapper so reading `navigation.tab` does not recompose Workbench body or pages. */
@Composable
internal fun WorkbenchTabChrome(
    navigation: RiffetNavigation,
    onTab: (HomeTab) -> Unit,
    waiting: Int,
    teamWaiting: Int,
    rail: Boolean,
    dockTab: HomeTab?,
    mergedTabs: Set<HomeTab>,
    position: () -> Float,
    heading: () -> HomeTab,
    isSwiping: () -> Boolean,
    content: @Composable () -> Unit,
) {
    HomeShell(
        tab = navigation.tab,
        onTab = onTab,
        waiting = waiting,
        teamWaiting = teamWaiting,
        rail = rail,
        dockTab = dockTab,
        mergedTabs = mergedTabs,
        position = position,
        heading = heading,
        isSwiping = isSwiping,
        content = content,
    )
}

/**
 * 新建任务's project: the one asked for, else the last used, else the busiest.
 */
@Composable
internal fun rememberHomeProject(list: riffet.ui.state.SessionListState, navigation: RiffetNavigation, preferences: AppPreferences): Project? {
    val project: Project? = remember(list.projects, list.sessions, navigation.projectId) {
        homeProjectOf(list, navigation.projectId, preferences.string(PreferenceKeys.PROJECT))
    }
    LaunchedEffect(project?.id) {
        project?.id?.let { preferences.setString(PreferenceKeys.PROJECT, it) }
    }
    return project
}

/** The project the new-session page opens on: the one asked for, else the last used, else the busiest. */
private fun homeProjectOf(list: riffet.ui.state.SessionListState, requested: String?, saved: String?): Project? {
    val live = list.projects.filter { it.archivedAt == null && !it.isAssistant && it.system != "task-workspace" }
    return live.firstOrNull { it.id == requested }
        ?: live.firstOrNull { it.id == saved }
        ?: visibleGroups(live, list.sessions, "", false).firstOrNull()?.project
        ?: live.firstOrNull()
}

/** The team tab root selection and catalog load, isolated from Workbench's top scope so tab switches never recompose Workbench. */
@Composable
internal fun BindAssistantTab(
    installed: InstalledWorkbench,
    navigation: RiffetNavigation,
    savedZone: String?,
    savedLocale: String? = null,
    teamCurrentPresent: Boolean,
    teamPageOpen: Boolean,
    teamMain: Session?,
    teamController: riffet.ui.session.SessionDetailController?,
    isSwiping: () -> Boolean = { false },
) {
    val onTeamRoot by androidx.compose.runtime.remember(navigation, teamCurrentPresent, teamPageOpen) {
        androidx.compose.runtime.derivedStateOf {
            teamCurrentPresent && !teamPageOpen && navigation.tab == HomeTab.ASSISTANT && navigation.session == null
        }
    }
    val main = teamMain.takeIf { onTeamRoot } ?: return
    val store = installed.store
    val latestSwiping by rememberUpdatedState(isSwiping)
    LaunchedEffect(store, main.id) {
        if (latestSwiping()) {
            androidx.compose.runtime.snapshotFlow { !latestSwiping() }.first { it }
        }
        androidx.compose.runtime.withFrameNanos { } // compose-pitfalls: allow one-frame assistant selection yield
        if (navigation.tab != HomeTab.ASSISTANT || navigation.session != null || store.unauthenticated.value) return@LaunchedEffect
        if (store.selected.value?.id != main.id) store.select(main)
    }
    LaunchedEffect(teamController, main.id, main.agent, main.backendProfileId, main.projectId) {
        if (latestSwiping()) {
            androidx.compose.runtime.snapshotFlow { !latestSwiping() }.first { it }
        }
        teamController?.load(main.agent ?: "cursor", main.backendProfileId, main.projectId)
    }
    val zone = riffet.ui.timeline.platformTimeZoneId()
    val locale = riffet.i18n.L10n.changes.collectAsState().value
    val nextZone = zone.takeIf { savedZone != it }
    val nextLocale = locale.takeIf { savedLocale != it }
    if (nextZone != null || nextLocale != null) LaunchedEffect(store, main.id, nextZone, nextLocale) {
        runCatching { installed.api.reportAssistantContext(timeZone = nextZone, locale = nextLocale) }
            .getOrNull()?.let(store::applySavedSettings)
    }
}

/** Writes finish on the installed server. Closing a panel also requires the same member and visit. */
@Composable
internal fun memberPaneEntries(
    installed: InstalledWorkbench,
    navigation: RiffetNavigation,
    member: AgentMember?,
    setup: AssistantSetup,
    currentSessionId: String?,
    onSheet: (AssistantSheet) -> Unit,
    openSession: (Session) -> Unit,
): MemberPaneEntries? {
    val currentMemberId by rememberUpdatedState(member?.id)
    if (member == null) return null
    val store = installed.store
    val api = installed.api
    fun write(action: suspend () -> Unit) {
        installed.scope.launch {
            try {
                action()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                store.reportListError(failure.message?.takeIf { it.isNotBlank() } ?: getString(Res.string.app_operation_failed))
            }
        }
    }
    return MemberPaneEntries(
        member = member,
        setup = setup,
        onSheet = onSheet,
        onAbilities = {
            navigation.detailsOpen = false
            navigation.abilitiesProject = member.projectId
            navigation.abilitiesOpen = true
        },
        currentSessionId = currentSessionId,
        onOpenSession = { target ->
            navigation.detailsOpen = false
            if (target.id != currentSessionId) openSession(target)
        },
        onEdit = {
            navigation.detailsOpen = false
            navigation.pages.push(RiffetPage.EditMember(member))
        },
        onPin = { pinned -> write { store.applyTeamMember(api.setTeamMemberPinned(member.id, pinned)) } },
        onArchive = {
            val visit = navigation.visit
            write {
                store.applyTeamMember(api.archiveTeamMember(member.id))
                if (navigation.visit == visit && currentMemberId == member.id) navigation.detailsOpen = false
            }
        },
        onDelete = {
            val visit = navigation.visit
            write {
                api.deleteTeamMember(member.id)
                store.removeTeamMember(member.id)
                if (navigation.visit == visit && currentMemberId == member.id) {
                    navigation.detailsOpen = false
                    if (navigation.session?.agentMemberId == member.id) navigation.close()
                }
            }
        },
    )
}

/**
 * Isolated phone drawer host so tab-heading flips update [SideDrawers]' swipe gates without
 * recomposing `AdaptiveWorkbench` or recreating `Workbench`'s `stableBody` lambda.
 */
@Composable
internal fun PhoneWorkbenchDrawers(
    navigation: RiffetNavigation,
    tabSwipe: TabSwipe,
    closeLeft: Boolean,
    closeRight: Boolean,
    covering: Boolean,
    overTabs: Boolean,
    hasTeamInspector: Boolean,
    drawerBackTarget: riffet.ui.page.PageBackTarget,
    startDrawer: @Composable () -> Unit,
    endDrawer: @Composable () -> Unit,
    content: @Composable () -> Unit,
) {
    val onFirstTab by remember(tabSwipe) { derivedStateOf { tabSwipe.heading == HomeTab.NEW_SESSION.ordinal } }
    val onTeamTab by remember(tabSwipe) { derivedStateOf { tabSwipe.heading == HomeTab.ASSISTANT.ordinal } }
    SideDrawers(
        startOpen = navigation.drawerOpen && !closeLeft,
        onStartOpenChange = { open ->
            if (open) navigation.detailsOpen = false
            navigation.drawerOpen = open
        },
        endOpen = navigation.detailsOpen && !closeRight,
        onEndOpenChange = { open ->
            if (open) navigation.drawerOpen = false
            navigation.detailsOpen = open
        },
        endEnabled = covering || (onTeamTab && hasTeamInspector),
        startEnabled = !overTabs && onFirstTab,
        backSwipe = { navigation.backSwipeFor(drawerBackTarget) },
        startDrawer = startDrawer,
        endDrawer = endDrawer,
        content = content,
    )
}
