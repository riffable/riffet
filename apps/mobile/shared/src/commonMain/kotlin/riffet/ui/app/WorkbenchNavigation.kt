package riffet.ui.app

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import riffet.contracts.AgentMember
import riffet.contracts.Session
import riffet.shared.AppPreferences
import riffet.shared.DisplaySettings
import riffet.shared.PreferenceKeys
import riffet.ui.composer.LocalComposerDrafts
import riffet.ui.home.HOME_DRAFT_ID
import riffet.ui.sessionlist.visibleGroups
import riffet.ui.state.SessionListPresentation
import riffet.ui.state.SessionStore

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
    assistantMain: Session?,
    switchMember: (AgentMember) -> Unit,
    openSession: (Session) -> Unit,
) {
    val requested = navigation.requested
    if (requested !is StartRequest && requested !is SessionRequest) return
    val drafts = LocalComposerDrafts.current
    LaunchedEffect(requested, prepared) {
        if (requested !== navigation.requested || store.unauthenticated.value) return@LaunchedEffect
        when (requested) {
            is SessionRequest -> navigation.openRequestedSession(requested, prepared, assistantMain, switchMember, openSession)
            is StartRequest -> {
                navigation.restored = true
                navigation.openStart()
                if (!requested.text.isNullOrBlank()) navigation.linkDraft = drafts?.forPrompt(HOME_DRAFT_ID, requested.text)
            }
            is FavoriteRequest, is LaunchRequest -> Unit // Waiting for the directory or host.
        }
    }
}
