package riffet.ui.home

import riffet.ui.theme.collectAsStateWhileShown
import riffet.ui.theme.appearancePageBackground

import riffet.ui.page.LocalTabContentBottomPadding
import riffet.ui.page.LocalRiffetSnackbar

import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.LocalInterfaceStyle
import androidx.compose.foundation.border
import androidx.compose.animation.AnimatedContent
import riffet.ui.theme.LocalRiffetPageMotion
import androidx.compose.runtime.Stable
import androidx.compose.runtime.State
import androidx.compose.ui.unit.Dp
import riffet.ui.page.TabTopBar
import riffet.ui.sessionlist.isRunningSession
import riffet_mobile.shared.generated.resources.onboarding_brand
import riffet.ui.assistant.AssistantEntries
import riffet.ui.assistant.AssistantSheet
import riffet.contracts.AppSettings
import riffet.shared.isStandingMemberBackend
import riffet.shared.assistantSettings
import riffet.shared.withAssistantChoice
import riffet_mobile.shared.generated.resources.assistant_title
import riffet_mobile.shared.generated.resources.assistant_memory
import riffet_mobile.shared.generated.resources.assistant_rules
import riffet_mobile.shared.generated.resources.assistant_abilities
import riffet.ui.page.RiffetPageScaffold
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.material3.MaterialTheme
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.layout.heightIn
import riffet.ui.design.Spinner
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import riffet.ui.design.RiffetTextButton as TextButton
import riffet.ui.icons.Icon
import riffet.ui.design.RiffetIconButton as IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import riffet.ui.composer.ComposerDraft
import riffet.ui.composer.LocalComposerDrafts
import riffet.ui.composer.LocalCreationScope
import riffet.ui.composer.rememberComposerDictation
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.IntState
import androidx.compose.ui.graphics.vector.ImageVector
import riffet.shared.createShellTerminal
import riffet.shared.PrewarmBody
import riffet.ui.theme.LocalPageActive
import riffet.shared.terminals
import riffet.contracts.TerminalState
import riffet.contracts.TerminalKind
import riffet.ui.icons.LiveBrandMark
import androidx.compose.foundation.layout.ime
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.layout
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import riffet.shared.RiffetHttpException
import riffet.ui.timeline.FailureDisplay
import riffet.ui.timeline.FailureNotice
import riffet.ui.timeline.presentCreationFailure
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.supervisorScope
import riffet.contracts.Attachment
import riffet.ui.focus.blurOnTap
import riffet.contracts.ModelInfo
import riffet.contracts.NativeBackendCapabilities
import riffet.contracts.NativeBackendCatalogEntry
import riffet.contracts.NativeBackendId
import androidx.compose.foundation.layout.RowScope
import riffet.contracts.NativeBackendProfile
import riffet.contracts.NativeSlashCatalog
import riffet.ui.composer.SlashSubmission
import riffet.ui.composer.slashSubmission
import riffet.contracts.Project
import riffet.contracts.Session
import riffet.contracts.SessionState
import riffet.shared.AppPreferences
import riffet.shared.ExtensionsOff
import riffet.shared.PreferenceKeys
import riffet.shared.ToolGroups
import riffet.shared.RiffetApi
import riffet.shared.sessionReference
import riffet.ui.composer.ComposerCard
import riffet.ui.composer.rememberComposerUploads
import riffet.ui.composer.MAX_ATTACHMENT_BYTES
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.ApprovalPickerPage
import riffet.ui.pickers.ModePickerPage
import riffet.ui.pickers.ModelPickerGroup
import riffet.ui.pickers.ModelPickerPages
import riffet.ui.pickers.ModelPanelAgents
import riffet.ui.design.ChipItem
import riffet.ui.pickers.PickerSheet
import riffet.ui.pickers.PickerAnchor
import riffet.ui.pickers.pickerAnchor
import riffet.ui.page.LocalTabletPanes
import riffet.ui.pickers.SendSettingRow
import riffet.ui.pickers.ToolsPickerPage
import riffet.ui.pickers.extensionsPick
import riffet.ui.pickers.rememberExtensionsListed
import riffet.ui.pickers.offeredPicks
import riffet.ui.pickers.rememberPluginToolGroups
import riffet.ui.pickers.rememberToolDevices
import riffet.ui.pickers.toolsOffered
import riffet.ui.pickers.toolsSummary
import riffet.ui.composer.ComposerSettings
import riffet.ui.pickers.SendSettingsPage
import riffet.ui.settings.SettingsNoticeKind
import androidx.compose.ui.text.style.TextOverflow
import riffet.ui.pickers.modelLabel
import riffet.ui.pickers.modelSelectionSummary
import riffet.ui.pickers.optionLabelOf
import riffet.ui.sessionlist.compareSessions
import riffet.ui.sessionlist.relativeTimeLabel
import riffet.ui.state.SessionListState
import riffet.ui.state.SessionStore
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.shared.agentCatalog
import riffet.shared.agentUsage
import riffet.shared.agentSlashCatalog
import riffet.contracts.AgentIds
import riffet.shared.updateSettings
import riffet.shared.settings as fetchServerSettings
import riffet.shared.backends
import riffet.shared.isAssistant
import riffet.i18n.L10n
import org.jetbrains.compose.resources.getString
import org.jetbrains.compose.resources.stringResource
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.pickers_catalog_failed
import riffet_mobile.shared.generated.resources.pickers_retry
import riffet_mobile.shared.generated.resources.app_operation_failed
import riffet_mobile.shared.generated.resources.composer_placeholder_online
import riffet_mobile.shared.generated.resources.composer_chat_attachment_limit
import riffet_mobile.shared.generated.resources.pickers_approval_title
import riffet_mobile.shared.generated.resources.pickers_tools_title
import riffet_mobile.shared.generated.resources.session_add_directory
import riffet_mobile.shared.generated.resources.session_cannot_use_directory
import riffet_mobile.shared.generated.resources.session_catalog_read_failed
import riffet_mobile.shared.generated.resources.session_create_session_failed
import riffet_mobile.shared.generated.resources.session_default_model
import riffet_mobile.shared.generated.resources.session_mode
import riffet_mobile.shared.generated.resources.session_model
import riffet_mobile.shared.generated.resources.session_new_session
import riffet_mobile.shared.generated.resources.session_load_projects_failed
import riffet_mobile.shared.generated.resources.session_no_directory
import riffet_mobile.shared.generated.resources.session_permission
import riffet_mobile.shared.generated.resources.session_projectless_task
import riffet_mobile.shared.generated.resources.session_provider_not_read
import riffet_mobile.shared.generated.resources.session_provider_unavailable
import riffet_mobile.shared.generated.resources.session_refresh
import riffet_mobile.shared.generated.resources.session_remove
import riffet_mobile.shared.generated.resources.session_task_placeholder
import riffet_mobile.shared.generated.resources.session_reference_limit
import riffet_mobile.shared.generated.resources.settings_extra_pair_device_revoked_title
import riffet_mobile.shared.generated.resources.settings_pair_again
import riffet.ui.design.agentMarkTint

/*
 * The workbench with no session open: `apps/web/src/app/ProjectHome.tsx`.
 *
 * The run configuration lives above the page ([HomeConfigs]), so leaving the tab reads no catalog
 * again. The agent, model, mode and permission start from the server's saved defaults
 * (`settings.nativeBackendDefaults`) exactly as the web's home does.
 */

/** The page's one draft (the web's `new:home`). */
internal const val HOME_DRAFT_ID = "home"

/** The assistant page's own draft: what is typed there is not 新会话's. */
private const val ASSISTANT_DRAFT_ID = "assistant"


/**
 * 新会话's and the assistant's run configurations. Held by the workbench rather than the page, so a
 * tab switch keeps the loaded catalogs; they reload only when the providers
 * change (`backendRevision`), the saved defaults change, or the reader retries.
 */
@Stable
class HomeConfigs internal constructor(internal val task: HomeConfig, internal val assistant: HomeConfig)

@Composable
fun rememberHomeConfigs(api: RiffetApi?, preferences: AppPreferences? = null): HomeConfigs {
    val scope = rememberCoroutineScope()
    val catalogReadFailed = stringResource(Res.string.session_catalog_read_failed)
    val providerNotRead = stringResource(Res.string.session_provider_not_read)
    return remember(api, preferences, catalogReadFailed, providerNotRead) {
        HomeConfigs(
            task = HomeConfig(api, scope, catalogReadFailed, providerNotRead, preferences = preferences, remembersPicks = true),
            assistant = HomeConfig(api, scope, catalogReadFailed, providerNotRead, membersOnly = true),
        )
    }
}

@Composable
fun ProjectHome(
    store: SessionStore,
    api: RiffetApi?,
    /** 新建任务's project; null while there is none yet. */
    project: Project?,
    onSelectProject: (Project) -> Unit,
    configs: HomeConfigs,
    /** Opens the navigation drawer: the 新会话 tab's top bar leads with it. */
    onOpenMenu: () -> Unit,
    onOpenSession: (Session) -> Unit,
    /** Opens the terminal import picker. */
    onImportSession: () -> Unit,
    /** Shows a terminal by id and title. */
    onOpenTerminal: (String, String) -> Unit,
    /** Opens re-pairing when the paired device token has been revoked. */
    onRepair: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val pageMotion = LocalRiffetPageMotion.current
    val listState = store.list.collectAsStateWhileShown()
    val list by listState
    val signedOut by store.unauthenticated.collectAsStateWhileShown()
    val scope = rememberCoroutineScope()

    // The picker is owned here rather than inside `HomeContent`, because the empty state needs the
    // same one: "add a directory" is how a phone gets its first project, not a follow-up to having
    // one. This mirrors the web, where `Workbench` owns the picker for both callers.
    var pickerOpen by remember { mutableStateOf(false) }
    var projectSheet by remember { mutableStateOf(false) }
    var projectless by rememberSaveable { mutableStateOf(false) }
    var projectAnchor by remember { mutableStateOf<PickerAnchor?>(null) }
    var serverSheet by remember { mutableStateOf(false) }
    var pickedServerId by rememberSaveable { mutableStateOf("") }
    var binding by remember { mutableStateOf(false) }
    var bindError by remember { mutableStateOf<String?>(null) }

    val homeServerOptions = remember(list.servers, list.linkedStatus) {
        buildHomeServerOptions(list.servers, list.linkedStatus)
    }
    val projectServerId = project?.takeIf { it.system == null }?.let { list.objectServers[it.id].orEmpty() }
    val activeServerId = when {
        homeServerOptions.isEmpty() -> ""
        pickedServerId.isNotEmpty() && homeServerOptions.any { it.id == pickedServerId && it.usable } -> pickedServerId
        projectServerId != null -> projectServerId
        else -> ""
    }
    LaunchedEffect(project?.id, list.objectServers, pickedServerId) {
        if (pickedServerId.isNotEmpty() && project != null && list.objectServers[project.id] == pickedServerId) {
            pickedServerId = ""
        }
    }
    LaunchedEffect(homeServerOptions, pickedServerId) {
        if (pickedServerId.isNotEmpty() && homeServerOptions.none { it.id == pickedServerId && it.usable }) {
            pickedServerId = ""
        }
    }
    val activeServer = homeServerOptions.firstOrNull { it.id == activeServerId } ?: homeServerOptions.firstOrNull()
    val activeProject = if (homeServerOptions.isEmpty() || (project != null && (list.objectServers[project.id].orEmpty()) == activeServerId)) {
        project
    } else {
        null
    }
    val needsRemoteDirectory = activeServerId.isNotEmpty() && activeProject == null
    val serverUnavailableReason = activeServer?.takeIf { !it.usable }?.reason

    fun selectHomeServer(targetServerId: String) {
        if (targetServerId == activeServerId) return
        val owned = preferredProjectForServer(list.projects, list.sessions, list.objectServers, targetServerId)
        if (owned != null) {
            pickedServerId = ""
            onSelectProject(owned)
            return
        }
        pickedServerId = targetServerId
        bindError = null
        pickerOpen = true
    }

    /**
     * The web's `startSessionInDirectory`: bind the chosen directory — the server is idempotent per
     * canonical path, so picking an already-registered one just selects it — and land on its
     * composer. Nothing is guessed locally: the project the server returns is what gets selected.
     */
    fun chooseDirectory(path: String) {
        if (api == null || binding) return
        val targetServer = activeServerId.ifEmpty { null }
        scope.launch {
            binding = true
            bindError = null
            try {
                val target = store.openDirectory(path, targetServer)
                pickerOpen = false
                pickedServerId = ""
                onSelectProject(target)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                bindError = failure.message?.takeIf { it.isNotBlank() } ?: getString(Res.string.session_cannot_use_directory)
            } finally {
                binding = false
            }
        }
    }

    // The configuration follows the server's settings while the page is up; an unchanged key reads
    // nothing, so coming back to the tab costs no request.
    val pageActive = LocalPageActive.current
    val shellProject = activeProject?.takeUnless { projectless }
    val shellVisit = remember(api, activeServerId, shellProject?.id, shellProject?.cwd, pageActive) { Any() }
    val currentShellVisit by rememberUpdatedState(shellVisit)
    var openingShell by remember(api) { mutableStateOf(false) }
    val snackbar = LocalRiffetSnackbar.current
    val operationFailed = stringResource(Res.string.app_operation_failed)

    fun openShell() {
        val client = api?.forServer(activeServerId.ifEmpty { null }) ?: return
        val directory = shellProject ?: return
        if (openingShell || !pageActive || serverUnavailableReason != null || list.unreachable) return
        openingShell = true
        scope.launch {
            try {
                val existing = client.terminals().firstOrNull {
                    it.projectId == directory.id && it.cwd == directory.cwd &&
                        it.kind == TerminalKind.SHELL && it.state != TerminalState.EXITED
                }
                if (currentShellVisit !== shellVisit) return@launch
                val terminal = existing ?: client.createShellTerminal(directory.id)
                if (currentShellVisit === shellVisit) onOpenTerminal(terminal.id, terminal.title)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                if (currentShellVisit === shellVisit) snackbar?.show(failure.message?.takeIf { it.isNotBlank() } ?: operationFailed)
            } finally {
                openingShell = false
            }
        }
    }

    LaunchedEffect(pageActive, configs, activeProject?.id, activeProject?.system, projectless) {
        if (!pageActive) return@LaunchedEffect
        configs.task.useServerScope(
            if (projectless) ToolGroups.PROJECTLESS_SCOPE
            else activeProject?.let { if (it.system == "task-workspace") ToolGroups.PROJECTLESS_SCOPE else it.id },
        )
    }
    LaunchedEffect(pageActive, configs, activeProject?.id, list.settings, list.backendRevision, activeServerId, projectless) {
        if (!pageActive) return@LaunchedEffect
        if (projectless || activeProject != null || activeServerId.isNotEmpty()) {
            androidx.compose.runtime.withFrameNanos { } // compose-pitfalls: allow one-frame yield before task config sync
            configs.task.sync(if (projectless) null else activeProject?.id, list.settings, list.backendRevision, activeServerId)
        }
    }

    // The place the scene and the folded top bar show (mobile.md §9.13).
    val serverName = activeServer?.name ?: selfServerName(list) ?: api?.baseUrl?.substringAfter("://")?.substringBefore('/')
    val serverError = signedOut || (activeServerId.isEmpty() && list.error != null && !list.unreachable)
    val serverOffline = !serverError && (activeServer?.takeIf { !it.self }?.online == false || (activeServerId.isEmpty() && list.unreachable))
    val serverOnline = !serverError && !serverOffline
    val running = remember(list.sessions, activeProject?.id) {
        val projectId = activeProject?.id
        if (projectId == null) 0 else list.sessions.count {
            it.projectId == projectId && it.archivedAt == null && isRunningSession(it)
        }
    }
    val openServers: (() -> Unit)? = if (homeServerOptions.isNotEmpty()) ({ serverSheet = true }) else null
    val openPicker: (() -> Unit)? = if (api != null) ({ bindError = null; pickerOpen = true }) else null
    // What the composer was last showing: while it fades out after the project is gone, it still has something to draw.
    val last = remember { arrayOfNulls<Project>(1) }
    activeProject?.let { last[0] = it }
    val shown = when {
        signedOut -> HomeShown.Failed
        projectless || activeProject != null || needsRemoteDirectory -> HomeShown.Composer
        !list.loaded -> HomeShown.Loading
        list.error != null -> HomeShown.Failed
        else -> HomeShown.Setup
    }
    val brand = stringResource(Res.string.onboarding_brand)
    val projectlessTitle = stringResource(Res.string.session_projectless_task)
    val place = when (shown) {
        HomeShown.Composer -> if (projectless) NewSessionPlace(
            title = projectlessTitle,
            onTitle = { anchor -> projectAnchor = anchor; projectSheet = true },
            server = serverName, online = serverOnline, error = serverError, offline = serverOffline, running = 0, onServer = openServers,
        ) else if (needsRemoteDirectory) NewSessionPlace(
            title = stringResource(Res.string.session_add_directory), onTitle = openPicker?.let { open -> { _ -> open() } },
            server = serverName, online = serverOnline, error = serverError, offline = serverOffline, onServer = openServers,
        ) else NewSessionPlace(
            title = (activeProject ?: last[0])?.name,
            onTitle = { anchor -> projectAnchor = anchor; projectSheet = true },
            server = serverName, online = serverOnline, error = serverError, offline = serverOffline, running = running, onServer = openServers,
        )
        HomeShown.Loading -> NewSessionPlace(title = null, onTitle = null, server = null, online = false)
        HomeShown.Failed, HomeShown.Setup -> NewSessionPlace(
            title = brand, onTitle = null, server = serverName, online = serverOnline,
            error = serverError, offline = serverOffline, onServer = openServers,
        )
    }

    // A Box, so the sheets emitted after the page cover the header too.
    Box(
        modifier = modifier
            .fillMaxSize()
            .appearancePageBackground(LocalRiffetSurfaces.current.page)
            // The composer's ring goes away the way the session screen's does: a tap on the page ends its focus, a
            // tap on the composer card is its own (`keepsFocusOnTap`).
            .blurOnTap(),
    ) {
        NewSessionPage(place = place, onOpenMenu = onOpenMenu,
            onOpenTerminal = if (api != null && shellProject != null && !signedOut) ::openShell else null,
            terminalEnabled = !openingShell && serverUnavailableReason == null && !list.unreachable && !signedOut,
        ) {
            AnimatedContent(
                targetState = shown,
                transitionSpec = { pageMotion.revealTransition() using null },
                label = "homeContent",
            ) { state ->
                when (state) {
                    // The scene already shows the mark; nothing is docked until the projects are known.
                    HomeShown.Loading -> Box(Modifier)
                    HomeShown.Failed -> HomeEmptyState(
                        error = list.error ?: if (signedOut) L10n.uiText("auth.unauthenticated") else null,
                        signedOut = signedOut,
                        unreachable = list.unreachable,
                        canAdd = api != null && !signedOut,
                        onAdd = { openPicker?.invoke() },
                        onRefresh = { store.refresh() },
                        onRepair = onRepair,
                    )
                    HomeShown.Setup -> riffet.ui.onboarding.HomeSetupCard(
                        api = api,
                        projects = list.projects,
                        onSelectProject = onSelectProject,
                        onAddDirectory = openPicker,
                    )
                    HomeShown.Composer -> HomeContent(
                        store = store,
                        listState = listState,
                        api = api,
                        target = if (projectless || needsRemoteDirectory) null else (activeProject ?: last[0]),
                        projectless = projectless,
                        config = configs.task,
                        slot = {},
                        onOpenSession = onOpenSession,
                        onImport = if (api != null && activeServerId.isEmpty()) onImportSession else null,
                        activeServerId = activeServerId,
                        activeServerName = activeServer?.takeIf { !it.self }?.name,
                        serverUnavailableReason = serverUnavailableReason,
                        newSession = true,
                    )
                }
            }
        }

        if (serverSheet && homeServerOptions.isNotEmpty()) {
            ServerPickerSheet(
                options = homeServerOptions,
                selectedId = activeServerId,
                onSelect = ::selectHomeServer,
                onDismiss = { serverSheet = false },
            )
        }

        if (projectSheet && (activeProject != null || projectless)) {
            val scopedProjects = remember(list.projects, list.objectServers, activeServerId, homeServerOptions.isNotEmpty()) {
                if (homeServerOptions.isNotEmpty()) projectsForServer(list.projects, list.objectServers, activeServerId)
                else list.projects.filter { it.archivedAt == null && !it.isAssistant && it.system != "task-workspace" }
            }
            ProjectPickerSheet(
                projects = scopedProjects,
                selectedId = if (projectless) null else activeProject?.id,
                onSelect = { picked ->
                    projectless = false
                    if (picked != null && picked.id != activeProject?.id) onSelectProject(picked)
                },
                onSelectProjectless = { projectless = true },
                projectlessSelected = projectless,
                onDismiss = { projectSheet = false },
                anchor = projectAnchor,
                onChooseDirectory = if (api != null) ({
                    projectless = false
                    bindError = null
                    pickerOpen = true
                }) else null,
            )
        }

        if (pickerOpen && api != null) {
            DirectoryPickerSheet(
                api = api.forServer(activeServerId.ifEmpty { null }),
                initialPath = activeProject?.cwd,
                busy = binding,
                error = bindError,
                onDismiss = { pickerOpen = false },
                onPick = ::chooseDirectory,
                showFavorites = activeServerId.isEmpty(),
                serverLabel = activeServer?.takeIf { !it.self }?.name,
            )
        }
    }
}

/** The projects could not be read: why, and the ways on, docked where the composer goes. */
@Composable
private fun HomeEmptyState(
    error: String?,
    signedOut: Boolean,
    unreachable: Boolean,
    canAdd: Boolean,
    onAdd: () -> Unit,
    onRefresh: () -> Unit,
    onRepair: (() -> Unit)?,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val icon = when {
        signedOut -> RiffetIcons.Error
        unreachable -> RiffetIcons.ServerOff
        error != null -> RiffetIcons.Refresh
        else -> RiffetIcons.Folder
    }
    val iconTint = when {
        signedOut -> colors.danger
        unreachable -> colors.warning
        else -> colors.fg3
    }
    val title = when {
        signedOut -> stringResource(Res.string.settings_extra_pair_device_revoked_title)
        error != null -> stringResource(Res.string.session_load_projects_failed)
        else -> stringResource(Res.string.session_no_directory)
    }
    // NewSessionStage already insets this docked slot by pageInset on each side, so keep inner
    // horizontal padding compact and use balanced line-breaking to avoid dangling orphan glyphs.
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = metrics.rowPadding, vertical = metrics.sectionGap),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(icon, contentDescription = null, tint = iconTint, modifier = Modifier.size(metrics.iconSize * 4 / 3))
        Spacer(Modifier.height(metrics.controlInset))
        Text(title, style = type.headline, color = colors.fg, textAlign = TextAlign.Center)
        if (!error.isNullOrBlank()) {
            Spacer(Modifier.height(metrics.hairlineWidth * 4))
            Text(
                error,
                style = type.bodySmall.copy(lineBreak = LineBreak.Heading),
                color = colors.fg3,
                textAlign = TextAlign.Center,
            )
        }
        Spacer(Modifier.height(metrics.rowPadding))
        Row(horizontalArrangement = Arrangement.spacedBy(metrics.controlInset), verticalAlignment = Alignment.CenterVertically) {
            if (signedOut && onRepair != null) {
                riffet.ui.design.RiffetButton(
                    stringResource(Res.string.settings_pair_again),
                    onRepair,
                    primary = true,
                )
            } else {
                riffet.ui.design.RiffetButton(
                    stringResource(if (error != null) Res.string.session_refresh else Res.string.session_add_directory),
                    if (error != null) onRefresh else onAdd,
                    enabled = error != null || canAdd,
                    primary = true,
                )
                if (error != null && canAdd) {
                    riffet.ui.design.RiffetButton(stringResource(Res.string.session_add_directory), onAdd)
                } else if (error == null) {
                    riffet.ui.design.RiffetButton(stringResource(Res.string.session_refresh), onRefresh)
                }
            }
        }
    }
}

/**
 * A home-screen action. It is the same shape as the settings screens' button — this app has one
 * button treatment, and two files drawing it slightly differently is how a design system drifts.
 */
@Composable
internal fun HomeActionButton(
    label: String,
    onClick: () -> Unit,
    enabled: Boolean = true,
    primary: Boolean = false,
) {
    riffet.ui.design.RiffetButton(label, onClick, enabled, primary)
}

/** The mark's size when the page has room for it, and the room below which it gives way. */
private val HomeMarkSize = 104.dp
private val HomeMarkMinRoom = 56.dp

/**
 * One of the terminal tools under the composer: an icon and a name in an outline, no fill. The
 * composer is the page's one filled card; the tools are secondary and read so (Material's filled
 * versus outlined emphasis).
 */
@Composable
private fun HomeToolCard(icon: ImageVector, title: String, onClick: () -> Unit, modifier: Modifier = Modifier) {
    val style = LocalInterfaceStyle.current
    val metrics = style.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val shape = RoundedCornerShape(metrics.controlRadius)
    // Where tone separates surfaces, the card is the quiet fill a filter chip rests on, not one more outline.
    val frame = if (style.components.surfaces.softLines) Modifier.background(LocalRiffetSurfaces.current.press)
        else Modifier.border(metrics.hairlineWidth, colors.line, shape)
    Row(
        modifier = modifier
            .clip(shape)
            .then(frame)
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = metrics.rowHeight)
            .padding(horizontal = metrics.rowPadding),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
    ) {
        Icon(icon, contentDescription = null, tint = colors.fg2, modifier = Modifier.size(metrics.smallIconSize))
        Text(title, style = typography.bodySmall, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f))
    }
}

/**
 * The page's three bands: the living mark, the form (the line and the composer) and what hangs under
 * it. The form is centred in [viewport], the height the page is shown in, less [verticalPadding], on
 * its own, so it stays put across 新建任务 and 快速对话; the mark takes the room above it. A page taller than the viewport scrolls.
 * The keyboard folds the mark away; its height and the sizes are read in the layout pass only, so
 * none of it recomposes.
 */
@Composable
internal fun HomeBands(
    viewport: IntState,
    verticalPadding: Dp,
    mark: @Composable () -> Unit,
    form: @Composable () -> Unit,
    tools: @Composable () -> Unit,
) {
    val ime = WindowInsets.ime
    // Each band is one child even when it draws nothing, so the three are always there to measure.
    Layout(content = { Box { mark() }; Box { form() }; Box { tools() } }, modifier = Modifier.fillMaxWidth()) { measurables, constraints ->
        val loose = constraints.copy(minWidth = constraints.maxWidth, minHeight = 0, maxHeight = Constraints.Infinity)
        val form = measurables[1].measure(loose)
        val tools = measurables[2].measure(loose)
        val avail = (viewport.intValue - verticalPadding.roundToPx()).coerceAtLeast(0)
        val edge = 8.dp.roundToPx()
        // The form alone decides where it sits, so what hangs below (it differs by mode) never moves it.
        val top = maxOf((avail - form.height) / 2, edge)
        val room = top - 2 * edge
        val folded = (1f - ime.getBottom(this) / (HomeMarkSize.roundToPx() * 1.2f)).coerceIn(0f, 1f)
        val size = if (room < HomeMarkMinRoom.roundToPx()) 0 else minOf(HomeMarkSize.roundToPx(), room)
        val shown = (size * folded).toInt()
        val mark = measurables[0].measure(Constraints.fixed(shown, shown))
        val height = maxOf(avail, top + form.height + tools.height)
        layout(constraints.maxWidth, height) {
            mark.placeRelativeWithLayer((constraints.maxWidth - shown) / 2, (top - shown) / 2) { alpha = folded }
            form.placeRelative(0, top)
            tools.placeRelative(0, top + form.height)
        }
    }
}

@Composable
private fun HomeContent(
    store: SessionStore,
    listState: State<SessionListState>,
    api: RiffetApi?,
    /** The project the next session starts in; null while a newly picked linked server has no project yet or for projectless tasks. */
    target: Project?,
    projectless: Boolean = false,
    config: HomeConfig,
    /** Above the composer: where the session starts. */
    slot: @Composable () -> Unit,
    onOpenSession: (Session) -> Unit,
    /** Continue a terminal conversation; null where the server cannot import. */
    onImport: (() -> Unit)?,
    contentPadding: PaddingValues = PaddingValues(),
    /** The assistant's page: its own draft, no terminal tools, the setup cards in their place. */
    assistant: AssistantHomeParts? = null,
    activeServerId: String = "",
    activeServerName: String? = null,
    serverUnavailableReason: String? = null,
    /** Uses the docked composer and its attachment panel. */
    newSession: Boolean = false,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val dictation = rememberComposerDictation(store)
    val list by listState
    val scope = rememberCoroutineScope()
    val pageActive = LocalPageActive.current
    val docked = assistant?.docked
    val modelAnchor = if (LocalTabletPanes.current != null) remember { PickerAnchor() } else null
    val targetApi = remember(api, activeServerId) { api?.forServer(activeServerId.ifEmpty { null }) }
    val remoteServer = activeServerId.isNotEmpty()

    val draftId = assistant?.member?.let { "member:${it.id}" } ?: if (assistant != null) ASSISTANT_DRAFT_ID else HOME_DRAFT_ID
    val drafts = LocalComposerDrafts.current
    val draft = remember(drafts, draftId) { drafts?.draftFor(draftId) ?: ComposerDraft() }
    val visit = remember(store, draft, target?.id, activeServerId, pageActive) { Any() }
    val currentVisit by rememberUpdatedState(visit)
    var text by draft.text
    var attachments by draft.attachments
    var references by draft.references
    SideEffect { drafts?.save(draftId, draft) }
    DisposableEffect(drafts, draftId) {
        onDispose { drafts?.save(draftId, draft) }
    }
    val composerFocus = remember { androidx.compose.ui.focus.FocusRequester() }
    val focusRequest = riffet.ui.composer.LocalComposerFocusRequest.current
    val focusAsked = focusRequest?.pending == true
    LaunchedEffect(focusAsked) {
        if (!focusAsked) return@LaunchedEffect
        focusRequest?.pending = false
        androidx.compose.runtime.withFrameNanos { } // compose-pitfalls: allow one-frame focus yield
        composerFocus.requestFocus()
    }
    var thumbnails by remember { mutableStateOf<Map<String, ImageBitmap>>(emptyMap()) }
    val creationScope = LocalCreationScope.current ?: scope
    var creating by draft.creating
    var creationError by draft.creationError
    var error by remember(draft) { mutableStateOf<String?>(null) }
    // One sheet for the settings → agent / model / mode / tools hop: the scrim and the sheet stay up
    // and only the page changes, so the pickers never tear down and remount.
    var sheet by remember { mutableStateOf<HomeSheet?>(null) }
    var plusOpen by remember { mutableStateOf(false) }
    val catalogReady = config.capabilities != null
    // Regular conversations start from the last pick on this device; a team member (including the
    // default assistant) starts from its own configured defaults (`member.toolGroups`) without
    // overwriting the regular local preference.
    val member = assistant?.member
    val isMemberComposer = member != null || assistant != null
    val memberToolsKey = remember(member?.id, member?.toolGroups, isMemberComposer) {
        member?.let { "${it.id}\u0000${it.toolGroups.orEmpty().joinToString(",")}" }
            ?: if (isMemberComposer) "assistant" else null
    }
    var memberToolGroups by remember(memberToolsKey) { mutableStateOf(ToolGroups.picks(member?.toolGroups)) }
    var memberToolGroupsEdited by remember(memberToolsKey) { mutableStateOf(false) }
    val rawToolGroups = if (isMemberComposer) memberToolGroups else config.toolGroups
    val changeToolGroups: (List<String>) -> Unit = { next ->
        if (isMemberComposer) {
            memberToolGroups = ToolGroups.picks(next)
            memberToolGroupsEdited = true
        } else {
            config.pickToolGroups(next)
        }
    }
    // Phone, plugin and linked-server tools belong to the entry server only (`docs/SERVER-LINKS.md §3`);
    // calling other Agents / messaging conversations is offered wherever the backend takes Riffet tools.
    val offersTools = config.agent != "chat" && config.capabilities?.supportsRiffetTools == true
    val localToolsSupported = !remoteServer && offersTools
    val callsOffered = offersTools
    val allowServers = localToolsSupported
    val toolDevices = rememberToolDevices(api, enabled = localToolsSupported)
    val pluginTools = rememberPluginToolGroups(api, enabled = localToolsSupported, value = if (isMemberComposer) rawToolGroups else emptyList())
    val activeDevices = if (localToolsSupported) toolDevices else null
    val activePlugins = if (localToolsSupported) pluginTools else null
    val activeServers = if (allowServers) list.servers else emptyList()
    val pickedTools = offeredPicks(
        devices = activeDevices,
        value = rawToolGroups,
        plugins = activePlugins,
        servers = activeServers,
        linkedStatus = list.linkedStatus,
        agents = callsOffered,
        allowServers = allowServers,
        keepSelectedUnavailable = isMemberComposer,
    )
    val phonesShown = offersTools && toolsOffered(
        devices = activeDevices,
        value = if (isMemberComposer) pickedTools else emptyList(),
        plugins = activePlugins,
        servers = activeServers,
        linkedStatus = list.linkedStatus,
        agents = callsOffered,
        allowServers = allowServers,
    )
    // MCP servers and Skills switched off for this conversation only; a new one starts with everything on.
    var extensionsOff by remember(config.agent, config.profileId, target?.id, activeServerId) { mutableStateOf(emptyList<String>()) }
    val extensions = extensionsPick(
        targetApi, allowed = target != null, capabilities = config.capabilities, agent = config.agent, profileId = config.profileId,
        projectId = target?.id, off = extensionsOff, onChange = { extensionsOff = ExtensionsOff.clean(it) },
    )
    // Nothing to switch, nothing to show: the row waits only on a list it cannot read yet.
    val extensionsListed = rememberExtensionsListed(extensions)
    val toolsShown = phonesShown || (extensions != null && extensionsListed != false)
    LaunchedEffect(pageActive, config, target?.id, config.agent, config.profileId, catalogReady, activeServerId) {
        if (pageActive && catalogReady) config.loadSlash(target?.id, activeServerId)
    }

    val (picker, upload) = rememberComposerUploads(
        store, draft, target?.id, activeServerId,
        enabled = target != null || (projectless && activeServerId.isEmpty()),
        inlineOnly = config.agent == "chat",
        onError = { error = it },
    ) {
        thumbnails = thumbnails + it
        drafts?.save(draftId, draft)
    }
    val uploading = upload != null

    // While the page shows an Agent that keeps a warm CLI (`supportsPrewarm`), one is held for its choice;
    // skipped on linked servers (`ProjectHome.tsx:436`).
    val prewarm = remember { PrewarmLease() }
    val prewarmHeld = remember { booleanArrayOf(false) }
    val prewarmBody = if (!remoteServer && target != null && pageActive && assistant == null && config.capabilities?.supportsPrewarm == true) PrewarmBody(
        projectId = target.id, backendId = config.backendId, backendProfileId = config.profileId,
        model = config.model.takeIf { it.isNotBlank() }, mode = config.mode, approval = config.approval,
        agentId = config.agent.takeIf { config.backendId == null },
    ) else null
    LaunchedEffect(api, prewarmBody) {
        if (prewarmBody != null) {
            prewarmHeld[0] = true
            prewarm.hold(api, prewarmBody)
        } else if (prewarmHeld[0]) {
            prewarmHeld[0] = false
            prewarm.close()
        }
    }
    DisposableEffect(prewarm) {
        onDispose {
            if (prewarmHeld[0]) {
                prewarmHeld[0] = false
                prewarm.close()
            }
        }
    }

    val inlineLimit = stringResource(Res.string.composer_chat_attachment_limit)
    val focusManager = androidx.compose.ui.platform.LocalFocusManager.current
    val keyboard = androidx.compose.ui.platform.LocalSoftwareKeyboardController.current
    fun create() {
        val project = target
        if (project == null && !projectless) return
        val prompt = text.trim()
        if (prompt.isEmpty() || creating || uploading || serverUnavailableReason != null) return
        if (config.agent == "chat" && attachments.any { it.size > MAX_ATTACHMENT_BYTES }) {
            creationError = FailureDisplay(inlineLimit)
            return
        }
        if (slashSubmission(prompt, config.slashFor(project?.id, activeServerId), config.capabilities) == SlashSubmission.REJECT) {
            creationError = L10n.errorText("COMMAND_UNAVAILABLE")?.let { FailureDisplay(it) }
            return
        }
        // Dismiss the soft keyboard as soon as creation starts so the session never opens with a
        // dangling keyboard that later collapses mid-return on NewSessionPage.
        focusManager.clearFocus()
        keyboard?.hide()
        creating = true
        creationError = null
        error = null
        prewarm.sent()
        val unchanged = draft.captureRevision()
        val submittedText = text
        val submittedFiles = attachments
        val submittedReferences = if (project == null) references.filter { it.kind == "session" } else references
        val agent = config.agent
        val profile = config.profileId
        val model = config.model
        // Freeze picks and input before dispatch. Repeating this submission after restart uses the
        // saved session and command ids. A new prompt or a different project owns a different request.
        fun stillHere() = scope.isActive && pageActive && visit === currentVisit
        creationScope.launch(start = CoroutineStart.UNDISPATCHED) {
            try {
                drafts?.save(draftId, draft)
                val request = store.prepareDraftCreation(
                    draftId = if (drafts?.temporary == true) "external:$draftId" else draftId,
                    serverId = activeServerId,
                    agentMemberId = member?.id,
                    projectId = project?.id,
                    prompt = prompt,
                    attachments = submittedFiles,
                    backendId = config.backendId,
                    backendProfileId = profile,
                    model = model,
                    mode = config.mode,
                    approval = config.approval,
                    context = submittedReferences,
                    agentId = agent,
                    toolGroups = pickedTools.takeIf { phonesShown && (!isMemberComposer || memberToolGroupsEdited) },
                    extensionsOff = extensionsOff.takeIf { extensions != null && it.isNotEmpty() },
                )
                val session = try {
                    store.createPreparedSession(request)
                } catch (failure: RiffetHttpException) {
                    if (failure.creationRejectedBeforeAcceptance) store.finishDraftCreation(request)
                    throw failure
                }
                val clear = unchanged()
                if (clear) {
                    text = ""
                    attachments = emptyList()
                    references = emptyList()
                }
                val settled = draft.captureRevision()
                drafts?.save(draftId, draft)
                if (drafts?.flush() == false) {
                    // The receipt exists but its request must survive until the draft is durable.
                    // Restore the original input for an idempotent retry unless the user has typed.
                    if (clear && settled()) {
                        text = submittedText
                        attachments = submittedFiles
                        references = submittedReferences
                        drafts.save(draftId, draft)
                    }
                    error(getString(Res.string.session_create_session_failed))
                }
                store.finishDraftCreation(request)
                if (stillHere() && clear && settled()) {
                    thumbnails = emptyMap()
                    config.clearTransientPicks()
                    assistant?.onStarted?.invoke(agent, profile, model)
                    onOpenSession(session)
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                if (stillHere()) prewarm.sendFailed()
                if (unchanged() || stillHere()) {
                    creationError = (failure as? RiffetHttpException)?.let(::presentCreationFailure)
                        ?: FailureDisplay(failure.message?.takeIf { it.isNotBlank() } ?: getString(Res.string.session_create_session_failed))
                }
            } finally {
                creating = false
            }
        }
    }

    val currentModelLabel = modelLabel(config.catalog, config.model).ifEmpty { config.model.ifEmpty { stringResource(Res.string.session_default_model) } }
    val referenceLimitText = stringResource(Res.string.session_reference_limit)
    val caps = config.capabilities
    val controlsEnabled = api != null && !creating && serverUnavailableReason == null
    val roster = riffet.ui.agents.LocalAgentRoster.current
    val agentName = config.backends.firstOrNull { it.agent == config.agent }?.label?.takeIf { it.isNotBlank() } ?: roster.label(config.agent)
    val agentIcon = riffet.ui.agents.rememberAgentVector(config.agent, activeServerId)
    val creationFailure = creationError?.takeIf { error == null && (it.code != null || it.detail != null) }
    val composerError = error ?: creationError?.message
    val noticeText = composerError
        ?: serverUnavailableReason?.let { activeServerName?.let { name -> "$name · $it" } ?: it }
        ?: if (target == null && activeServerName != null) L10n.uiText("servers.needDirectory", activeServerName) else null
    val noticeColor = if (composerError != null || serverUnavailableReason != null) colors.danger else colors.fg3
    // Local objects have no locator entry. Reuse the published list on a standalone server.
    val sameServerSessions = when {
        caps?.supportsSessionReferences != true -> emptyList()
        !remoteServer && list.objectServers.isEmpty() -> list.sessions
        else -> remember(list.sessions, list.objectServers, activeServerId) {
            list.sessions.filter { list.objectServers[it.id].orEmpty() == activeServerId }
        }
    }

    // The viewport's height, written by the layout above the scroll and read only while the bands
    // inside it measure: a new height remeasures them, and composition never reads it.
    val viewport = remember { mutableIntStateOf(0) }
    val topPadding = contentPadding.calculateTopPadding()
    val bottomPadding = if (newSession) 0.dp else contentPadding.calculateBottomPadding() + LocalTabContentBottomPadding.current
    val toolsSlot: @Composable () -> Unit = {
                Column {
                    Spacer(Modifier.height(10.dp))
                    HomeCreationNotice(creationFailure, noticeText, noticeColor,
                        messageModifier = Modifier.padding(start = 4.dp, end = 4.dp, bottom = 8.dp))
                    if (assistant != null) {
                        Row(Modifier.padding(top = 2.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) { assistant.cards(this) }
                    }
                }
    }
    val formSlot: @Composable () -> Unit = {
                Column {
                    if (!newSession) {
                        slot()
                        Spacer(Modifier.height(metrics.controlInset / 2))
                    }
                    ComposerCard(
                        text = text,
                        onTextChange = { text = it },
                        placeholder = if (assistant != null) stringResource(Res.string.composer_placeholder_online) else stringResource(Res.string.session_task_placeholder),
                        attachments = attachments,
                        thumbnails = thumbnails,
                        upload = upload,
                        onRemoveAttachment = { id ->
                            attachments = attachments.filterNot { it.id == id }
                            thumbnails = thumbnails - id
                        },
                        onAttach = when {
                            target == null && !(projectless && activeServerId.isEmpty()) && !newSession -> null
                            // The 新会话 tab's `+` opens the attachment panel.
                            newSession -> ({ plusOpen = true })
                            picker.available -> ({ picker.launch() })
                            else -> null
                        },
                        settings = ComposerSettings(
                            label = currentModelLabel,
                            agent = if (newSession) agentName else null,
                            icon = agentIcon,
                            iconTint = colors.agentMarkTint(config.agent) ?: colors.fg2.takeIf { config.backendId == null },
                            enabled = controlsEnabled,
                            onOpen = { sheet = HomeSheet.Model },
                            loading = config.catalogLoading,
                            error = config.catalogError != null,
                            anchorModifier = Modifier.pickerAnchor(modelAnchor),
                        ),
                        sendEnabled = api != null && (target != null || projectless) && serverUnavailableReason == null && text.isNotBlank() && !uploading && !creating && !config.catalogLoading,
                        sendBusy = creating,
                        onSend = ::create,
                        dictation = dictation,
                        hero = true,
                        heroMinLines = if (docked != null || newSession) 1 else 4,
                        slash = config.slashFor(target?.id, activeServerId),
                        sessionCandidates = sameServerSessions,
                        sessionProjects = list.projects,
                        referenceProjectId = target?.id,
                        sessionReferences = references.filter { it.kind == "session" },
                        onReferenceSession = if (caps?.supportsSessionReferences == true) ({ selected ->
                            if (references.count { it.kind == "session" } >= 5) error = referenceLimitText
                            else if (references.none { it.sessionId == selected.id }) references = references + sessionReference(selected)
                        }) else null,
                        onOpenSessionReference = { reference ->
                            drafts?.save(draftId, draft)
                            list.sessions.firstOrNull { it.id == reference.sessionId }?.let(onOpenSession)
                        },
                        onRemoveSessionReference = { reference -> references = references - reference },
                        focusRequester = composerFocus,
                    )
                }
    }
    if (newSession) {
        // The 新会话 tab: the page docks this column above the tab bar; the scene above it is the page's.
        Column(Modifier.fillMaxWidth()) {
            HomeCreationNotice(creationFailure, noticeText, noticeColor,
                modifier = Modifier.padding(horizontal = metrics.inputInset, vertical = metrics.controlInset / 2))
            formSlot()
        }
    } else if (docked != null) {
        // A member's own page: its conversations above, the composer docked below them.
        Column(Modifier.fillMaxSize()) {
            Box(Modifier.weight(1f).fillMaxWidth()) { docked(PaddingValues(top = topPadding)) }
            Column(
                Modifier.fillMaxWidth().padding(horizontal = metrics.pageInset)
                    // Above the tab bar too, now that a member's page is the 团队 tab's root.
                    // In the 团队 tab's dock the card itself runs on behind the bar, so it stands right on it.
                    .padding(top = metrics.controlInset / 2, bottom = bottomPadding + if (riffet.ui.page.LocalTabDockMerge.current != null) 0.dp else metrics.controlInset / 2),
            ) {
                if (creationFailure != null) FailureNotice(creationFailure)
                else if (composerError != null) Text(text = composerError, style = typography.caption, color = colors.danger,
                    modifier = Modifier.padding(horizontal = 4.dp, vertical = 4.dp))
                formSlot()
            }
        }
    } else Box(
        Modifier.fillMaxSize().layout { measurable, constraints ->
            viewport.intValue = constraints.maxHeight
            val placeable = measurable.measure(constraints)
            layout(placeable.width, placeable.height) { placeable.place(0, 0) }
        }.verticalScroll(rememberScrollState())
            .padding(start = metrics.pageInset, end = metrics.pageInset)
            .padding(top = topPadding, bottom = bottomPadding),
    ) {
        HomeBands(
            viewport = viewport,
            verticalPadding = topPadding + bottomPadding,
            mark = { LiveBrandMark(modifier = Modifier.fillMaxSize(), fg = colors.fg, accent = colors.accent) },
            tools = toolsSlot,
            form = formSlot,
        )
    }

    // Quick Chat requires a project (`SessionStore.prepareDraftCreation`), so switch away from it in projectless mode.
    LaunchedEffect(projectless, config.backendId, config.backends) {
        if (projectless && config.backendId == NativeBackendId.CHAT) {
            config.backends.firstOrNull { it.available && it.backendId != NativeBackendId.CHAT }?.let {
                config.selectAgent(it.agent, target?.id, list.settings, activeServerId)
            }
        }
    }

    val canAttach = target != null || (projectless && activeServerId.isEmpty())
    if (plusOpen && newSession) HomePlusSheet(
        title = member?.name ?: target?.name ?: stringResource(Res.string.session_projectless_task),
        onDismiss = { plusOpen = false },
        onPhotos = if (picker.available && canAttach) picker::launchMedia else null,
        onFiles = if (picker.available && canAttach) picker::launch else null,
        uploading = uploading,
        onImport = onImport,
    )

    sheet?.let { page ->
        // What the model panel's 更多设置 opens: the settings the panel leaves out.
        val rows = buildList {
            caps?.modes?.takeIf { it.size > 1 }?.let { modes ->
                add(SendSettingRow(label = stringResource(Res.string.session_mode), value = optionLabelOf(modes, config.mode, stringResource(Res.string.session_mode))) { sheet = HomeSheet.Mode })
            }
            caps?.permissions?.takeIf { it.isNotEmpty() }?.let { permissions ->
                add(SendSettingRow(label = stringResource(Res.string.session_permission), value = optionLabelOf(permissions, config.approval, stringResource(Res.string.pickers_approval_title))) { sheet = HomeSheet.Approval })
            }
            if (toolsShown) {
                add(SendSettingRow(label = stringResource(Res.string.pickers_tools_title), value = toolsSummary(pickedTools, if (extensions != null) extensionsOff else emptyList(), switches = extensions != null), icon = RiffetIcons.Puzzle) { sheet = HomeSheet.Tools })
            }
        }
        val selectableBackends = if (projectless) config.backends.filterNot { it.backendId == NativeBackendId.CHAT } else config.backends
        val agents = ModelPanelAgents(
            items = agentChips(selectableBackends, activeServerId),
            selected = config.agent,
            onSelect = { name ->
                selectableBackends.firstOrNull { it.agent == name && it.available }?.let { config.selectAgent(it.agent, target?.id, list.settings, activeServerId) }
            },
        )
        // A pick applies its choice first and the sheet then slides away on its own
        // (`PickerHost.dismiss`), so nothing below closes the sheet by hand.
        // The model panel is the root; 更多设置 opens the rest a level down, and each of those a level further.
        PickerSheet(page = page, onDismiss = { sheet = null }, depth = { it.ordinal }, anchor = modelAnchor) { shown ->
            val back = { sheet = HomeSheet.Settings }
            when (shown) {
                HomeSheet.Settings -> SendSettingsPage(
                    notice = config.catalogError?.let { stringResource(Res.string.pickers_catalog_failed, it) },
                    noticeKind = SettingsNoticeKind.ERROR,
                    noticeAction = stringResource(Res.string.pickers_retry) to { config.load(target?.id, list.settings, force = true, serverId = activeServerId) },
                    rows = rows,
                    onBack = { sheet = HomeSheet.Model },
                )
                HomeSheet.Model -> {
                    LaunchedEffect(config, target?.id, activeServerId, config.agent, config.catalogLoading, config.knownProfiles, config.providerCatalogsLoaded) {
                        config.ensureProviderCatalogsLoaded(target?.id, activeServerId)
                    }
                    ModelPickerPages(
                        catalog = config.catalog,
                        catalogLoading = config.catalogLoading,
                        catalogError = config.catalogError,
                        selection = config.model,
                        disabledReason = serverUnavailableReason,
                        onSelect = { config.model = it; config.rememberPick(store::applySavedSettings) },
                        onParamChange = { config.model = it; config.rememberPick(store::applySavedSettings) },
                        onRetryCatalog = { config.load(target?.id, list.settings, force = true, serverId = activeServerId) },
                        loadUsage = config.usageLoader(target?.id),
                        remembered = config.rememberedModels,
                        groups = config.providerGroups(),
                        activeProfileId = config.profileId,
                        usageScopeKey = "${api?.baseUrl}|$activeServerId|${config.agent}|${target?.id.orEmpty()}|${config.profileId.orEmpty()}",
                        usageServerId = activeServerId,
                        usageAvailable = serverUnavailableReason == null,
                        usageRevision = list.backendRevision,
                        onSelectChoice = { profileId, selection -> config.selectProviderModel(profileId, selection); config.rememberPick(store::applySavedSettings) },
                        onRetryGroup = { profileId -> config.retryProviderCatalog(target?.id, profileId) },
                        agents = agents,
                        onMore = if (rows.isNotEmpty()) ({ sheet = HomeSheet.Settings }) else null,
                        sourceLabel = activeServerName?.let { L10n.uiText("servers.fromServer", it) },
                    )
                }
                HomeSheet.Mode -> caps?.let {
                    ModePickerPage(
                        options = it.modes,
                        value = config.mode,
                        currentLabel = optionLabelOf(it.modes, config.mode, stringResource(Res.string.session_mode)),
                        disabledReason = null,
                        onSelect = { mode -> config.mode = mode },
                        onBack = back,
                    )
                }
                HomeSheet.Tools -> ToolsPickerPage(
                    value = pickedTools,
                    devices = activeDevices,
                    plugins = activePlugins,
                    servers = activeServers,
                    linkedStatus = list.linkedStatus,
                    agents = callsOffered,
                    allowServers = allowServers,
                    onChange = changeToolGroups,
                    extensions = extensions,
                    enabled = api != null,
                    onBack = back,
                )
                HomeSheet.Approval -> caps?.let {
                    ApprovalPickerPage(
                        options = it.permissions,
                        value = config.approval,
                        currentLabel = optionLabelOf(it.permissions, config.approval, stringResource(Res.string.pickers_approval_title)),
                        disabledReason = null,
                        onSelect = { approval ->
                            config.approval = approval
                            config.rememberApproval(approval, store::applySavedSettings)
                        },
                        onBack = back,
                    )
                }
            }
        }
    }
}

/** What the new-session page shows: the projects being read, failing to be, the setup steps, or the composer. */
private enum class HomeShown { Loading, Failed, Setup, Composer }

/** The pages of the composer's one sheet, by depth: the model panel, its 更多设置, and what those rows open. */
private enum class HomeSheet { Model, Settings, Mode, Approval, Tools }

/** What the assistant's page adds to the home composer: the setup cards under it, and what to do once the first message is sent. */
internal class AssistantHomeParts(
    val cards: @Composable RowScope.() -> Unit,
    /** The Agent (raw id), provider and model the first message went out with. */
    val onStarted: ((String, String?, String) -> Unit)?,
    val packs: List<riffet.contracts.AssistantPack> = emptyList(),
    /** A team member's page: its conversations start as this member's. */
    val member: riffet.contracts.AgentMember? = null,
    /** The member's own conversations above the composer, which docks below them instead of scrolling with the hero. */
    val docked: (@Composable (PaddingValues) -> Unit)? = null,
)

/**
 * The assistant before it has a conversation (`apps/web/src/app/ProjectHome.tsx`): the home composer
 * in the assistant's project with 记忆 / 规则 / 能力 under it. The agent and model start from the
 * assistant's own choice; the first message makes the conversation, which the workbench then shows.
 */
@Composable
internal fun AssistantHome(
    store: SessionStore,
    api: RiffetApi?,
    project: Project,
    configs: HomeConfigs,
    entries: AssistantEntries,
    onOpenMenu: () -> Unit,
    onOpenSession: (Session) -> Unit,
    onStarted: (String, String?, String) -> Unit,
) {
    val listState = store.list.collectAsStateWhileShown()
    val list by listState
    val config = configs.assistant
    val defaultMember = remember(list.teamMembers) { list.teamMembers?.firstOrNull { it.isDefault } }
    val settings = remember(list.settings, config.backends, defaultMember?.target) { assistantSettings(list.settings, config.backends, defaultMember) }
    val pageActive = LocalPageActive.current
    LaunchedEffect(pageActive, configs, project.id, settings, list.backendRevision) {
        if (!pageActive) return@LaunchedEffect
        androidx.compose.runtime.withFrameNanos { } // compose-pitfalls: allow one-frame yield before assistant config sync
        config.sync(project.id, settings, list.backendRevision)
    }
    Box(Modifier.fillMaxSize().appearancePageBackground(LocalRiffetSurfaces.current.page).blurOnTap()) {
        RiffetPageScaffold(
            modifier = Modifier.fillMaxSize(),
            topBar = { TabTopBar(title = stringResource(Res.string.assistant_title), onOpenMenu = onOpenMenu) },
        ) { contentInsets ->
            HomeContent(
                store = store, listState = listState, api = api, target = project, config = config, slot = {},
                onOpenSession = onOpenSession, onImport = null,
                contentPadding = contentInsets,
                assistant = AssistantHomeParts(
                    cards = {
                        HomeToolCard(RiffetIcons.Brain, stringResource(Res.string.assistant_memory), { entries.onSheet(AssistantSheet.MEMORY) }, Modifier.weight(1f))
                        HomeToolCard(RiffetIcons.FileText, stringResource(Res.string.assistant_rules), { entries.onSheet(AssistantSheet.RULES) }, Modifier.weight(1f))
                        HomeToolCard(RiffetIcons.Puzzle, stringResource(Res.string.assistant_abilities), entries.onAbilities, Modifier.weight(1f))
                    },
                    onStarted = onStarted,
                    packs = entries.setup.packs.orEmpty(),
                    member = defaultMember,
                ),
            )
        }
    }
}

/** A run configuration for one member's page: the Agents the assistant runs on, with picks that stay on this page. */
@Composable
internal fun rememberMemberConfig(api: RiffetApi?, key: Any?): HomeConfig {
    val scope = rememberCoroutineScope()
    val catalogReadFailed = stringResource(Res.string.session_catalog_read_failed)
    val providerNotRead = stringResource(Res.string.session_provider_not_read)
    return remember(api, key, catalogReadFailed, providerNotRead) {
        HomeConfig(api, scope, catalogReadFailed, providerNotRead, membersOnly = true)
    }
}

/** The settings a member's composer opens from: its own Agent, provider and model where it names an offered one, else the assistant's. */
internal fun memberSettings(settings: riffet.contracts.AppSettings?, member: riffet.contracts.AgentMember, defaultMember: riffet.contracts.AgentMember?, backends: List<riffet.contracts.NativeBackendCatalogEntry>): riffet.contracts.AppSettings? {
    val target = member.target
    if (target?.backendId == "traex") return (settings ?: AppSettings()).withAssistantChoice(
        riffet.shared.AssistantChoice(NativeBackendId.TRAEX, target.profileId, target.model),
    )
    val base = assistantSettings(settings, backends, defaultMember) ?: return null
    target ?: return base
    val backend = backends.firstOrNull { it.agent == target.backendId && isStandingMemberBackend(it) }?.agent ?: return base
    return base.withAssistantChoice(riffet.shared.AssistantChoice.of(backend, target.profileId, target.model))
}

/** A member's composer: isomorphic with the new-session composer, started in the member's project. */
@Composable
internal fun MemberComposer(
    store: SessionStore,
    api: RiffetApi?,
    project: Project,
    config: HomeConfig,
    parts: AssistantHomeParts,
    onOpenSession: (Session) -> Unit,
    contentPadding: PaddingValues,
) {
    HomeContent(
        store = store, listState = store.list.collectAsStateWhileShown(), api = api, target = project, config = config, slot = {},
        onOpenSession = onOpenSession, onImport = null,
        contentPadding = contentPadding, assistant = parts,
        newSession = true,
    )
}

/** The model row's value: the model's name, else the default. */
@Composable
internal fun homeConfigSummary(config: HomeConfig): String =
    modelSelectionSummary(config.catalog, config.model).ifEmpty { config.model.ifEmpty { stringResource(Res.string.session_default_model) } }

/** The Agent and model panel for [config] alone, without the settings behind 更多设置: what a page that only picks them opens. */
@Composable
internal fun HomeConfigModelSheet(config: HomeConfig, projectId: String, settings: riffet.contracts.AppSettings?, onDismiss: () -> Unit) {
    LaunchedEffect(config, projectId, config.agent, config.catalogLoading, config.knownProfiles, config.providerCatalogsLoaded) {
        config.ensureProviderCatalogsLoaded(projectId)
    }
    val agents = ModelPanelAgents(
        items = agentChips(config.backends),
        selected = config.agent,
        onSelect = { name ->
            config.backends.firstOrNull { it.agent == name && it.available }?.let { config.selectAgent(it.agent, projectId, settings) }
        },
    )
    PickerSheet(page = HomeSheet.Model, onDismiss = onDismiss, depth = { it.ordinal }) {
        ModelPickerPages(
            catalog = config.catalog,
            catalogLoading = config.catalogLoading,
            catalogError = config.catalogError,
            selection = config.model,
            disabledReason = null,
            onSelect = { config.model = it },
            onParamChange = { config.model = it },
            onRetryCatalog = { config.load(projectId, settings, force = true) },
            loadUsage = config.usageLoader(projectId),
            remembered = config.rememberedModels,
            groups = config.providerGroups(),
            activeProfileId = config.profileId,
            usageScopeKey = "${config.usageServerKey()}|${config.agent}|$projectId|${config.profileId.orEmpty()}",
            onSelectChoice = { profileId, selection -> config.selectProviderModel(profileId, selection) },
            onRetryGroup = { profileId -> config.retryProviderCatalog(projectId, profileId) },
            agents = agents,
        )
    }
}

/** The web's `tildePath`, also covering Linux homes (`/home/x`, `/<mount>/home/x`, `/root`). */
internal fun tildePath(path: String): String =
    path.replace(Regex("^(/Users/[^/]+|(/[^/]+)?/home/[^/]+|/root)(?=/|$)"), "~")

/**
 * One provider's catalog, as loaded for the new-session model picker.
 *
 * [error] is a failed read. The other providers still list, and this one can be retried on its own.
 */
internal data class ProviderCatalog(
    val profile: NativeBackendProfile,
    val models: List<ModelInfo>,
    val available: Boolean,
    val reason: String?,
    val error: String?,
    /** The provider's whole catalog entry; its capabilities replace the composer's when it is picked. */
    val entry: NativeBackendCatalogEntry? = null,
)

/**
 * The home composer's run configuration: which CLI, profile, model, mode and permission the next
 * session starts with. Defaults come from the server's saved settings, the same precedence as the
 * web's `ProjectHome` (saved backend defaults, then the global default model for Cursor's default
 * profile, then the backend's own default).
 *
 * When the agent has several providers, each one's catalog is loaded and the model sheet groups by
 * provider. Picking a model from another provider points the next session at that provider. On the
 * task composer a pick is also saved as the agent's default (`rememberPick`), as on the web, so the
 * server keeps each provider's last model. An open session keeps the provider it was created with.
 */
internal class HomeConfig(
    private val api: RiffetApi?,
    private val scope: kotlinx.coroutines.CoroutineScope,
    private val catalogReadFailed: String = "",
    private val providerNotRead: String = "",
    /** Keeps the last tool pick, so the next new conversation starts from it. */
    private val preferences: AppPreferences? = null,
    /** The agents this composer offers; the assistant's are only those that isolate it. */
    private val membersOnly: Boolean = false,
    /** Saves a pick as the agent's default so the next conversation starts on it; only the task composer does. */
    private val remembersPicks: Boolean = false,
) {
    private var serverScope: String? = null

    /** The phones the next session may control: what the last one on this device was given, read before the first frame. */
    var toolGroups by mutableStateOf(ToolGroups.decode(preferences?.string(PreferenceKeys.TOOL_GROUPS)))
        private set

    /** The composer's project changed: the linked servers last picked there replace the previous project's. */
    fun useServerScope(next: String?) {
        if (preferences == null || next == serverScope) return
        serverScope = next
        toolGroups = ToolGroups.picks(
            toolGroups.filterNot { it.startsWith(ToolGroups.SERVER_PREFIX) } +
                ToolGroups.decodeServers(preferences.string(PreferenceKeys.TOOL_SERVERS), next),
        )
    }

    fun pickToolGroups(groups: List<String>) {
        toolGroups = ToolGroups.picks(groups)
        preferences?.setString(PreferenceKeys.TOOL_GROUPS, ToolGroups.encode(groups))
        serverScope?.let { scope ->
            preferences?.setString(PreferenceKeys.TOOL_SERVERS, ToolGroups.encodeServers(preferences.string(PreferenceKeys.TOOL_SERVERS), scope, groups))
        }
    }

    var backends by mutableStateOf<List<NativeBackendCatalogEntry>>(emptyList())

    /** The Agent the next conversation starts on, as its raw id: built-in or a plugin's (plugin-clients.md §5.2). */
    var agent by mutableStateOf("claude")
        private set

    /** [agent] when it is a built-in one; null for a plugin's Agent, which the typed APIs cannot name. */
    val backendId: NativeBackendId? get() = AgentIds.builtin(agent)
    var catalog by mutableStateOf<List<ModelInfo>>(emptyList())
    var capabilities by mutableStateOf<NativeBackendCapabilities?>(null)
    var catalogLoading by mutableStateOf(false)
    var catalogError by mutableStateOf<String?>(null)

    /** The reader's own picks; the defaults are never written into them, see [NewSessionDraft]. */
    private var picks by mutableStateOf(NewSessionDraft())
    private var picksBackend: String? = null
    private var choice by mutableStateOf(NewSessionChoice(null, "", null, null))
    private var source: NativeBackendCatalogEntry? = null
    private var listed: NativeBackendCatalogEntry? = null
    private var settings: riffet.contracts.AppSettings? = null

    val profileId: String? get() = choice.profileId
    var model: String
        get() = choice.model
        set(value) = pick(picks.copy(model = value))
    var mode: String
        get() = choice.mode ?: "agent"
        set(value) = pick(picks.copy(mode = value))
    var approval: String
        get() = choice.approval ?: ""
        set(value) = pick(picks.copy(approval = value))

    private fun pick(next: NewSessionDraft) {
        picks = next
        settle()
    }

    /** The last selection picked on each provider of this agent (`""` for an agent without providers). */
    val rememberedModels: Map<String, String>
        get() = settings?.defaultsFor(agent)?.profileModels.orEmpty()

    private val remoteHome = preferences?.let(::RemoteHomeStore)
    private var activeServerId: String = ""
    private val localBackends = mutableListOf<NativeBackendCatalogEntry>()
    private val remoteBackends = mutableMapOf<String, List<NativeBackendCatalogEntry>>()
    private val remoteSettings = mutableMapOf<String, riffet.contracts.AppSettings>()
    private var loadedServerId: String = ""

    private fun serverApi(serverId: String = activeServerId): RiffetApi? =
        api?.forServer(serverId.ifEmpty { null })

    /**
     * Saves the provider and full selection now in force as the agent's default, through the same
     * settings write as the settings page; on a linked server the pick stays local on this device
     * (`docs/SERVER-LINKS.md §5`) so it never overwrites the entry server's defaults.
     */
    fun rememberPick(onSaved: (riffet.contracts.AppSettings) -> Unit) {
        if (!remembersPicks) return
        if (activeServerId.isNotEmpty()) {
            remoteHome?.set(activeServerId, agent, choice.profileId)
            return
        }
        val api = api ?: return
        val backend = agent
        val profile = choice.profileId
        val model = choice.model
        if (model.isBlank()) return
        val previous = settings?.defaultsFor(backend)
        if (previous?.model == model && previous.profileId == profile) return
        val update = withAgentDefaults(settings, backend, (previous ?: riffet.contracts.NativeBackendDefaults()).copy(profileId = profile, model = model, profileModels = null))
        scope.launch {
            try { onSaved(api.updateSettings(update)) }
            catch (cancellation: CancellationException) { throw cancellation }
            catch (_: Throwable) { }
        }
    }

    private var approvalWriteVersion = 0
    private var approvalWritesPending = 0

    /**
     * Saves the permission mode picked on the new-session page as the agent's default so Settings
     * and future new sessions share one source of truth; linked servers and member composers stay local.
     */
    fun rememberApproval(approval: String, onSaved: (riffet.contracts.AppSettings) -> Unit) {
        if (!remembersPicks || activeServerId.isNotEmpty() || approval.isBlank()) return
        val api = api ?: return
        val backend = agent
        val previous = settings?.defaultsFor(backend)
        if (previous?.approval == approval && approvalWritesPending == 0) {
            if (picks.approval == approval) pick(picks.copy(approval = null))
            return
        }
        val version = ++approvalWriteVersion
        approvalWritesPending += 1
        val update = withAgentDefaults(settings, backend, (previous ?: riffet.contracts.NativeBackendDefaults()).copy(approval = approval, profileModels = null))
        scope.launch {
            try {
                val saved = api.updateSettings(update)
                if (version != approvalWriteVersion) return@launch
                if (activeServerId.isEmpty()) {
                    // Invalidate the old defaults even if the next settings update restores them.
                    loadedKey = null
                    settings = saved
                    if (agent == backend && picks.approval == approval) pick(picks.copy(approval = null))
                }
                onSaved(saved)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Throwable) {
            } finally {
                approvalWritesPending -= 1
            }
        }
    }

    /** Clears per-session composer overrides after starting a conversation so the next one follows saved defaults. */
    fun clearTransientPicks() {
        if (picks.mode != null || picks.approval != null) pick(picks.copy(mode = null, approval = null))
    }

    /** Resolves the picks against the loaded catalog: a pick it still offers stays, the rest follow the defaults. */
    private fun settle() {
        val catalog = source
        choice = if (catalog != null) picks.resolve(catalog, settings?.defaultsFor(catalog.agent), settings?.defaultModel, listed)
        else NewSessionChoice(picks.profileId, picks.model.orEmpty(), picks.mode, picks.approval)
    }

    private var loadedKey: String? = null

    /** What one successful read left on screen, kept per key so coming back to it applies at once. */
    private data class LoadedConfig(
        val backends: List<NativeBackendCatalogEntry>,
        val catalog: NativeBackendCatalogEntry,
        val listed: NativeBackendCatalogEntry?,
        val profiles: List<NativeBackendProfile>,
        val providerCatalogs: List<ProviderCatalog>,
        val providerCatalogsLoaded: Boolean,
    )
    private val loadedConfigs = mutableMapOf<String, LoadedConfig>()

    /** The profile is part of the key: a read answers for the provider the picks asked for. */
    private fun cacheKey(key: String) = "$key|${picks.profileId.orEmpty()}"

    /** Shows a remembered read in the same pass; the caller still reads again without a loading state. */
    private fun apply(cached: LoadedConfig, settings: riffet.contracts.AppSettings?, serverId: String, projectId: String?) {
        backends = cached.backends
        catalog = cached.catalog.models
        capabilities = cached.catalog.capabilities
        source = cached.catalog
        listed = cached.listed
        this.settings = settings
        catalogError = null
        settle()
        knownProfiles = cached.profiles
        providerCatalogs = cached.providerCatalogs
        providerCatalogsLoaded = cached.providerCatalogsLoaded
        loadedBackend = cached.catalog.agent
        loadedServerId = serverId
        loadedProjectId = projectId
    }
    private var loadedBackend: String? = null
    private var loadedProjectId: String? = null
    private var userChoseBackend = false
    private var defaultAgent: String? = null
    private var requestVersion = 0L
    private var providerFetch = 0L
    internal var knownProfiles by mutableStateOf<List<NativeBackendProfile>>(emptyList())
        private set
    private var providerCatalogs by mutableStateOf<List<ProviderCatalog>>(emptyList())
    private var providerCatalogsLoading by mutableStateOf(false)
    internal var providerCatalogsLoaded by mutableStateOf(false)
        private set

    /** Headings for the model sheet. Empty when this agent has fewer than two providers. */
    fun providerGroups(): List<ModelPickerGroup> {
        if (knownProfiles.size < 2) return emptyList()
        return knownProfiles.map { profile ->
            val loaded = providerCatalogs.firstOrNull { it.profile.id == profile.id }
            val active = profile.id == profileId
            when {
                loaded != null -> ModelPickerGroup(
                    profileId = profile.id,
                    name = profile.name.ifBlank { profile.id },
                    models = if (active && catalog.isNotEmpty()) catalog else loaded.models,
                    available = loaded.available,
                    unavailableReason = loaded.reason,
                    error = loaded.error,
                    loading = loaded.error == null && loaded.models.isEmpty() && providerCatalogsLoading,
                )
                active -> ModelPickerGroup(
                    profileId = profile.id,
                    name = profile.name.ifBlank { profile.id },
                    models = catalog,
                    error = catalogError,
                    loading = catalogLoading,
                )
                else -> ModelPickerGroup(
                    profileId = profile.id,
                    name = profile.name.ifBlank { profile.id },
                    models = emptyList(),
                    loading = providerCatalogsLoading || !providerCatalogsLoaded,
                    error = if (providerCatalogsLoading || !providerCatalogsLoaded) null else providerNotRead,
                )
            }
        }
    }

    /**
     * Applies a model from [profileId]. A different provider replaces the catalog the parameters
     * and the usage read are taken from, and is the profile [createSession] will start.
     *
     * A provider whose catalog failed or is empty is left unselected: there is no model to start
     * with, and the current provider stays in place.
     */
    fun selectProviderModel(profileId: String, selection: String) {
        if (profileId == this.profileId) {
            model = selection
            return
        }
        val chosen = providerCatalogs.firstOrNull { it.profile.id == profileId } ?: return
        if (!chosen.available || chosen.error != null || chosen.models.isEmpty()) return
        catalog = chosen.models
        // The other provider's capabilities decide which modes and permissions are valid for it.
        chosen.entry?.let { entry ->
            capabilities = entry.capabilities
            source = entry
        }
        pick(picks.withModel(profileId, selection))
    }

    /** Reloads one provider's catalog without moving the composer back to the saved default. */
    fun retryProviderCatalog(projectId: String?, profileId: String) {
        val targetApi = serverApi() ?: return
        val profile = knownProfiles.firstOrNull { it.id == profileId } ?: return
        val fetch = ++providerFetch
        val version = requestVersion
        val backend = agent
        scope.launch {
            providerCatalogsLoading = true
            providerCatalogs = providerCatalogs.map { current ->
                if (current.profile.id == profileId) current.copy(models = emptyList(), available = true, reason = null, error = null) else current
            }
            try {
                val result = readProviderCatalog(targetApi, backend, projectId, profile, catalogReadFailed)
                if (fetch != providerFetch || version != requestVersion || backend != agent) return@launch
                providerCatalogs = knownProfiles.map { known ->
                    when (known.id) {
                        profileId -> result
                        else -> providerCatalogs.firstOrNull { it.profile.id == known.id }
                            ?: ProviderCatalog(known, emptyList(), true, null, providerNotRead)
                    }
                }
                if (profileId == this@HomeConfig.profileId && result.error == null) {
                    catalog = result.models
                    result.entry?.let { source = it }
                    settle()
                }
            } finally {
                if (fetch == providerFetch && version == requestVersion) providerCatalogsLoading = false
            }
        }
    }

    fun usageServerKey(): String = serverApi()?.baseUrl.orEmpty()

    /** Reads quota and load for the backend and profile this composer is on, or null without an API. */
    fun usageLoader(projectId: String?): (suspend () -> riffet.contracts.NativeBackendUsage)? {
        val targetApi = serverApi() ?: return null
        val backend = agent
        val profile = profileId
        return { targetApi.agentUsage(backend, projectId = projectId, profileId = profile, global = projectId == null) }
    }

    private var seenRevision: Long? = null

    /**
     * Follows the list's settings and provider revision: an unchanged key reads nothing, a new
     * [backendRevision] (providers edited) reads the catalog again.
     */
    fun sync(projectId: String?, settings: riffet.contracts.AppSettings?, backendRevision: Long, serverId: String = "") {
        val providersChanged = seenRevision != null && seenRevision != backendRevision
        seenRevision = backendRevision
        load(projectId, settings, force = providersChanged, serverId = serverId, includeSecondaryProviders = false)
    }

    /** The slash commands for the current backend and profile in the last project asked for. */
    private var slash by mutableStateOf<Pair<String, NativeSlashCatalog>?>(null)

    private fun slashScope(projectId: String?, serverId: String) = "$serverId|${projectId.orEmpty()}|$agent|${profileId.orEmpty()}"

    fun slashFor(projectId: String?, serverId: String): NativeSlashCatalog? =
        slash?.takeIf { it.first == slashScope(projectId, serverId) }?.second

    suspend fun loadSlash(projectId: String?, serverId: String = activeServerId) {
        val targetApi = serverApi(serverId) ?: return
        val backend = agent
        val profile = profileId
        val key = slashScope(projectId, serverId)
        if (key == slash?.first) return
        slash = null
        val loaded = try {
            targetApi.agentSlashCatalog(backend, projectId = projectId, profileId = profile, global = projectId == null)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Throwable) {
            return
        }
        currentCoroutineContext().ensureActive()
        slash = key to loaded
    }

    fun load(
        projectId: String?,
        settings: riffet.contracts.AppSettings?,
        force: Boolean = false,
        serverId: String = activeServerId,
        includeSecondaryProviders: Boolean = true,
    ) {
        val targetApi = serverApi(serverId) ?: return
        val serverSwitched = serverId != activeServerId
        activeServerId = serverId
        if (serverSwitched) {
            userChoseBackend = false
            picks = NewSessionDraft()
            picksBackend = null
            slash = null
        }
        val effectiveSettings = if (serverId.isNotEmpty()) remoteSettings[serverId] else settings
        val rememberedRemote = if (serverId.isNotEmpty()) remoteHome?.get(serverId) else null
        if (serverId.isEmpty()) {
            if (defaultAgent != effectiveSettings?.defaultAgent) userChoseBackend = false
            defaultAgent = effectiveSettings?.defaultAgent
            if (!userChoseBackend) {
                agent = effectiveSettings?.defaultAgent ?: localBackends.firstOrNull { it.available }?.agent ?: "claude"
            }
        } else if (!userChoseBackend) {
            val cachedRemoteBackends = remoteBackends[serverId].orEmpty()
            val validRemembered = rememberedRemote?.takeIf { choice ->
                cachedRemoteBackends.isEmpty() || cachedRemoteBackends.any { it.agent == choice.agent }
            }
            val initial = validRemembered ?: initialRemoteHomeChoice(cachedRemoteBackends, effectiveSettings)
            if (initial != null) {
                agent = initial.agent
                if (initial.profileId != null && picks.profileId == null) picks = picks.copy(profileId = initial.profileId)
            }
        }
        // Another backend has other providers, models and permissions: its picks start over.
        if (agent != picksBackend) {
            picks = NewSessionDraft()
            if (serverId.isNotEmpty() && rememberedRemote?.agent == agent && rememberedRemote.profileId != null) {
                picks = picks.copy(profileId = rememberedRemote.profileId)
            }
            picksBackend = agent
        }
        val key = "$serverId@${projectId.orEmpty()}:$agent:${effectiveSettings?.defaultsFor(agent)}:${if (agent == "cursor") effectiveSettings?.defaultModel else null}"
        if (!force && loadedKey == key) return
        loadedKey = key
        val version = ++requestVersion
        val fetch = ++providerFetch
        var requestedBackend = agent
        if (force) {
            loadedConfigs.clear()
            providerCatalogsLoaded = false
        }
        val cached = loadedConfigs[cacheKey(key)]
        if (cached != null) apply(cached, effectiveSettings, serverId, projectId)
        else if (loadedBackend != requestedBackend || loadedServerId != serverId) {
            knownProfiles = emptyList()
            providerCatalogs = emptyList()
            providerCatalogsLoaded = false
            catalog = emptyList()
            catalogLoading = true
        } else if (loadedProjectId != projectId) {
            providerCatalogs = emptyList()
            providerCatalogsLoaded = false
        }
        scope.launch {
            if (version != requestVersion) return@launch
            if (cached == null) catalogLoading = true
            catalogError = null
            providerCatalogsLoading = false
            try {
                var resolvedSettings = effectiveSettings
                val choices = if (serverId.isNotEmpty()) {
                    val existing = remoteBackends[serverId]
                    if (existing == null || force) {
                        val fetchedBackends = targetApi.backends().filter { !membersOnly || isStandingMemberBackend(it) }
                        val fetchedSettings = runCatching { targetApi.fetchServerSettings() }.getOrNull()
                        if (version != requestVersion) return@launch
                        remoteBackends[serverId] = fetchedBackends
                        if (fetchedSettings != null) {
                            remoteSettings[serverId] = fetchedSettings
                            resolvedSettings = fetchedSettings
                        }
                        if (!userChoseBackend) {
                            val saved = remoteHome?.get(serverId)?.takeIf { choice -> fetchedBackends.any { it.agent == choice.agent } }
                            val initial = saved ?: initialRemoteHomeChoice(fetchedBackends, resolvedSettings)
                            if (initial != null) {
                                requestedBackend = initial.agent
                                agent = requestedBackend
                                picksBackend = requestedBackend
                                if (initial.profileId != null) picks = picks.copy(profileId = initial.profileId)
                            }
                        }
                        fetchedBackends
                    } else existing
                } else {
                    if (localBackends.isEmpty() || force) {
                        try {
                            targetApi.backends().filter { !membersOnly || isStandingMemberBackend(it) }.also {
                                localBackends.clear()
                                localBackends.addAll(it)
                            }
                        } catch (cancellation: CancellationException) {
                            throw cancellation
                        } catch (_: Throwable) {
                            localBackends.toList()
                        }
                    } else localBackends.toList()
                }
                val keepSelected = membersOnly && requestedBackend == "traex"
                val entry = choices.firstOrNull { it.agent == requestedBackend } ?: choices.firstOrNull()?.takeUnless { keepSelected }
                if (entry == null) {
                    if (version != requestVersion) return@launch
                    backends = choices
                    catalog = emptyList()
                    capabilities = null
                    source = null
                    listed = null
                    this@HomeConfig.settings = resolvedSettings
                    loadedBackend = requestedBackend
                    loadedServerId = serverId
                    loadedProjectId = projectId
                    return@launch
                }
                if (entry.agent != requestedBackend) {
                    requestedBackend = entry.agent
                    agent = entry.agent
                    picksBackend = entry.agent
                }
                val defaults = resolvedSettings?.defaultsFor(requestedBackend)
                val requestedProfile = picks.requestedProfile(entry, defaults)
                val loaded = targetApi.agentCatalog(
                    agentId = requestedBackend,
                    profileId = requestedProfile,
                    projectId = projectId,
                    global = projectId == null,
                )
                if (version != requestVersion) return@launch
                backends = choices
                catalog = loaded.models
                capabilities = loaded.capabilities
                source = loaded
                listed = entry
                this@HomeConfig.settings = resolvedSettings
                settle()
                val profiles = entry.profiles
                knownProfiles = profiles
                if (profiles.size < 2) {
                    providerCatalogs = emptyList()
                    providerCatalogsLoaded = true
                } else {
                    val activeProfile = profiles.firstOrNull { it.id == profileId } ?: profiles.firstOrNull { it.isDefault == true }
                    val active = activeProfile?.let { ProviderCatalog(it, loaded.models, loaded.available, loaded.reason, null, loaded) }
                    if (includeSecondaryProviders) {
                        loadProviderCatalogs(targetApi, requestedBackend, projectId, profiles, active, version, fetch)
                        if (version == requestVersion && fetch == providerFetch) providerCatalogsLoaded = true
                    } else {
                        val sameScope = loadedBackend == requestedBackend && loadedServerId == serverId && loadedProjectId == projectId
                        val preserved = if (force || !sameScope) emptyList() else providerCatalogs.filter { prev ->
                            profiles.any { it.id == prev.profile.id } && prev.profile.id != activeProfile?.id
                        }
                        providerCatalogs = profiles.mapNotNull { profile ->
                            if (profile.id == activeProfile?.id) active else preserved.firstOrNull { it.profile.id == profile.id }
                        }
                        val secondaryCount = profiles.count { it.id != activeProfile?.id }
                        providerCatalogsLoaded = !force && sameScope && providerCatalogsLoaded && preserved.size == secondaryCount
                    }
                }
                if (version == requestVersion) {
                    loadedBackend = requestedBackend
                    loadedServerId = serverId
                    loadedProjectId = projectId
                    loadedConfigs[cacheKey(key)] = LoadedConfig(choices, loaded, entry, profiles, providerCatalogs, providerCatalogsLoaded)
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                if (version == requestVersion) {
                    catalogError = failure.message ?: catalogReadFailed
                    loadedKey = null
                }
            } finally {
                if (version == requestVersion) catalogLoading = false
            }
        }
    }

    /** Lazily loads secondary provider catalogs when the model picker opens; reuses cached results once loaded. */
    fun ensureProviderCatalogsLoaded(projectId: String?, serverId: String = activeServerId) {
        if (catalogLoading || catalogError != null || loadedKey == null || providerCatalogsLoaded || providerCatalogsLoading) return
        if (serverId != activeServerId) return
        val profiles = knownProfiles
        if (profiles.size < 2) {
            providerCatalogsLoaded = true
            return
        }
        val targetApi = serverApi(serverId) ?: return
        val backend = agent
        val version = requestVersion
        val fetch = ++providerFetch
        val loadedEntry = source
        val activeProfile = profiles.firstOrNull { it.id == profileId } ?: profiles.firstOrNull { it.isDefault == true }
        val active = if (activeProfile != null && loadedEntry != null) {
            ProviderCatalog(activeProfile, loadedEntry.models, loadedEntry.available, loadedEntry.reason, null, loadedEntry)
        } else null
        val cacheEntryKey = loadedKey?.let(::cacheKey)
        scope.launch {
            loadProviderCatalogs(targetApi, backend, projectId, profiles, active, version, fetch)
            if (version == requestVersion && fetch == providerFetch) {
                providerCatalogsLoaded = true
                if (cacheEntryKey != null) {
                    loadedConfigs[cacheEntryKey]?.let { existing ->
                        loadedConfigs[cacheEntryKey] = existing.copy(providerCatalogs = providerCatalogs, providerCatalogsLoaded = true)
                    }
                }
            }
        }
    }

    fun selectBackend(id: NativeBackendId, projectId: String?, settings: riffet.contracts.AppSettings?, serverId: String = activeServerId) =
        selectAgent(AgentIds.wire(id), projectId, settings, serverId)

    /** Starts the next conversation on [id], a built-in or a plugin's Agent. */
    fun selectAgent(id: String, projectId: String?, settings: riffet.contracts.AppSettings?, serverId: String = activeServerId) {
        if (id == agent && serverId == activeServerId) return
        userChoseBackend = true
        agent = id
        if (serverId.isNotEmpty()) {
            val savedProfile = remoteSettings[serverId]?.defaultsFor(id)?.profileId
            remoteHome?.set(serverId, id, savedProfile)
        }
        load(projectId, settings, serverId = serverId, includeSecondaryProviders = false)
    }

    private suspend fun loadProviderCatalogs(
        api: RiffetApi,
        backend: String,
        projectId: String?,
        profiles: List<NativeBackendProfile>,
        active: ProviderCatalog?,
        version: Long,
        fetch: Long,
    ) {
        providerCatalogsLoading = true
        val read = mutableMapOf<String, ProviderCatalog>()
        providerCatalogs.forEach { previous -> if (profiles.any { it.id == previous.profile.id }) read[previous.profile.id] = previous }
        if (active != null) read[active.profile.id] = active
        providerCatalogs = profiles.mapNotNull { read[it.id] }
        try {
            supervisorScope {
                profiles.filter { it.id != active?.profile?.id }.map { profile ->
                    async {
                        val catalog = readProviderCatalog(api, backend, projectId, profile, catalogReadFailed)
                        if (version == requestVersion && fetch == providerFetch) {
                            read[profile.id] = catalog
                            providerCatalogs = profiles.mapNotNull { read[it.id] }
                        }
                    }
                }.awaitAll()
            }
        } finally {
            if (version == requestVersion && fetch == providerFetch) providerCatalogsLoading = false
        }
    }
}

private suspend fun readProviderCatalog(
    api: RiffetApi,
    backend: String,
    projectId: String?,
    profile: NativeBackendProfile,
    readFailed: String,
): ProviderCatalog = try {
    val entry = api.agentCatalog(agentId = backend, profileId = profile.id, projectId = projectId, global = projectId == null)
    ProviderCatalog(profile, entry.models, entry.available, entry.reason, null, entry)
} catch (cancellation: CancellationException) {
    throw cancellation
} catch (failure: Throwable) {
    ProviderCatalog(profile, emptyList(), false, null, failure.message ?: readFailed)
}

/**
 * A settings write that saves [defaults] for [agent], keeping what every other Agent has saved: the server replaces
 * the map it is sent, and a plugin's entry travels in the sidecar map that the request layer folds back into it.
 */
internal fun withAgentDefaults(settings: riffet.contracts.AppSettings?, agent: String, defaults: riffet.contracts.NativeBackendDefaults): riffet.contracts.AppSettingsUpdate {
    val builtin = AgentIds.builtin(agent)
    val builtins = settings?.nativeBackendDefaults.orEmpty().let { if (builtin != null) it + (builtin to defaults) else it }
    val plugins = settings?.agentDefaults.orEmpty().let { if (builtin == null) it + (agent to defaults) else it }
    return riffet.contracts.AppSettingsUpdate(nativeBackendDefaults = builtins, agentDefaults = plugins.takeIf { it.isNotEmpty() })
}

/**
 * One chip per Agent [backends] offers, keyed by raw id: the catalog's name (the roster's for a plugin's Agent that
 * names none) and its mark, a plugin's icon included (plugin-clients.md §5.2).
 */
@Composable
internal fun agentChips(backends: List<NativeBackendCatalogEntry>, serverId: String = ""): List<ChipItem> {
    val colors = LocalRiffetColors.current
    val roster = riffet.ui.agents.LocalAgentRoster.current
    return backends.map { entry ->
        val id = entry.agent
        val icon = androidx.compose.runtime.key(id) { riffet.ui.agents.rememberAgentVector(id, serverId) }
        ChipItem(id, entry.label.ifBlank { roster.label(id) }, icon = icon,
            iconTint = colors.agentMarkTint(id) ?: colors.fg2.takeIf { AgentIds.builtin(id) == null }, enabled = entry.available)
    }
}
